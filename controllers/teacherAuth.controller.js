const TeacherModel = require('../models/teacher.model');
const { comparePassword, hashPassword, isLegacyMd5Hash } = require('../utils/password.util');
const {
  generateToken,
  generateAccessToken,
  verifyToken,
  decodeTokenUnsafe,
  resolveAccessTokenSeconds,
} = require('../utils/jwt.util');
const config = require('../config/app.config');
const ApiResponse = require('../utils/api.response');
const { pool } = require('../config/db.config');
const PasscodeService = require('../services/passcode.service');
const SessionRevocationService = require('../services/sessionRevocation.service');
const RefreshTokenModel = require('../models/refreshToken.model');

class TeacherAuthController {
  static _parseRememberMe(body = {}) {
    const raw = body?.rememberMe ?? body?.remember_me;
    return raw === true || raw === 'true' || raw === 1 || raw === '1';
  }

  static _getBaseCookieOptions() {
    return {
      httpOnly: true,
      secure: config.nodeEnv === 'production',
      sameSite: config.nodeEnv === 'production' ? 'none' : 'lax',
    };
  }

  static _clearTeacherCookies(res) {
    const refreshCookieName = config.refreshToken?.teacherCookieName || 'growvidya_teacher_refresh';
    const refreshCookiePath = config.refreshToken?.cookiePath || '/api';
    const baseOpts = TeacherAuthController._getBaseCookieOptions();

    res.clearCookie('growvidya_teacher_session', { ...baseOpts, path: '/' });
    res.clearCookie(refreshCookieName, { ...baseOpts, path: refreshCookiePath });
  }

  /**
   * Helper to issue session cookie & JWT token for teacher.
   * Web sessions receive a short-lived access JWT (15m) + rotating HttpOnly refresh token
   * (30d when rememberMe=true, 1d when rememberMe=false).
   * Mobile /staff-app/auth/* callers pass legacyLongLived=true for Bearer compatibility.
   */
  static async _issueSession(teacher, res, message = 'Teacher authentication successful.', options = {}) {
    const { rememberMe = false, req = null, legacyLongLived = false } = options || {};
    if (teacher.school_id) {
      const [sRows] = await pool.query('SELECT status FROM school_master WHERE id = ? LIMIT 1', [teacher.school_id]);
      if (sRows.length > 0 && Number(sRows[0].status) !== 1) {
        return ApiResponse.error(res, 'Your school account has been marked inactive by the Super Admin. Login is disabled until reactivated.', null, 403);
      }
      const SubscriptionModel = require('../models/subscription.model');
      const sub = await SubscriptionModel.getSchoolSubscription(teacher.school_id);
      if (sub && (sub.status === 'suspended' || sub.liveStatus === 'suspended')) {
        return ApiResponse.error(res, 'Your school subscription has been marked inactive / suspended by the Super Admin. Login is disabled until reactivated.', null, 403);
      }
      if (sub && (sub.liveStatus === 'pending' || (sub.status === 'pending' && !sub.isTrial))) {
        return ApiResponse.error(res, 'School portal services are awaiting initial activation. Please contact your School Administration.', null, 403);
      }
    }

    const tokenPayload = {
      userId: teacher.id,
      teacherId: teacher.id,
      schoolId: teacher.school_id || null,
      branchId: teacher.branch_id || null,
      branch_id: teacher.branch_id || null,
      schoolName: teacher.school_name || null,
      schoolLogo: teacher.school_logo || null,
      email: teacher.email_address,
      teacherCode: teacher.teacher_id,
      firstName: teacher.first_name,
      lastName: teacher.last_name,
      roleName: 'Teacher',
      portalType: 'TeacherPortal',
    };

    // Fetch full teacher profile including joined relations
    const fullTeacher = (await TeacherModel.findAuthProfileById(teacher.id)) || teacher;
    const { password: _, passcode: __, otp: ___, ...safeTeacher } = fullTeacher;
    const formattedTeacher = TeacherAuthController._formatTeacherResponse(safeTeacher);
    const baseCookieOpts = TeacherAuthController._getBaseCookieOptions();

    if (legacyLongLived) {
      const token = generateToken(tokenPayload);
      res.cookie('growvidya_teacher_session', token, {
        ...baseCookieOpts,
        maxAge: config.cookie?.maxAge || 30 * 24 * 60 * 60 * 1000,
        path: '/',
      });

      return ApiResponse.success(res, message, {
        authType: 'hybrid (session + token)',
        accountType: 'teacher',
        portalType: 'TeacherPortal',
        token,
        teacher: formattedTeacher,
      });
    }

    const refreshRecord = await RefreshTokenModel.createToken({
      portalType: 'TeacherPortal',
      userId: teacher.id,
      schoolId: teacher.school_id || null,
      rememberMe: Boolean(rememberMe),
      req,
    });

    const accessSeconds = resolveAccessTokenSeconds(refreshRecord.lifetimeSeconds);
    const token = generateAccessToken(
      { ...tokenPayload, sid: refreshRecord.familyId },
      { maxRemainingSeconds: refreshRecord.lifetimeSeconds }
    );

    const refreshCookieName = config.refreshToken?.teacherCookieName || 'growvidya_teacher_refresh';
    res.cookie('growvidya_teacher_session', token, {
      ...baseCookieOpts,
      maxAge: accessSeconds * 1000,
      path: '/',
    });
    res.cookie(refreshCookieName, refreshRecord.rawToken, {
      ...baseCookieOpts,
      maxAge: refreshRecord.maxAgeMs,
      path: config.refreshToken?.cookiePath || '/api',
    });

    return ApiResponse.success(res, message, {
      authType: 'hybrid (session + rotating refresh token)',
      accountType: 'teacher',
      portalType: 'TeacherPortal',
      token,
      expiresIn: accessSeconds,
      rememberMe: refreshRecord.rememberMe,
      sessionExpiresAt: refreshRecord.expiresAt.toISOString(),
      teacher: formattedTeacher,
    });
  }

  /**
   * Check whether a teacher record has active status (status = 1 or 'active')
   */
  static _isTeacherActive(teacher) {
    if (!teacher) return false;
    const status = teacher.status;
    if (typeof status === 'string' && status.trim().toLowerCase() === 'active') {
      return true;
    }
    return Number(status) === 1;
  }

  /**
   * Teacher Login Controller (Password-based fallback — accepts Email or Teacher ID)
   */
  static async login(req, res, next) {
    try {
      const emailOrIdentifier = req.body.email || req.body.identifier || req.body.teacher_id || req.body.login;
      const { password } = req.body;

      if (!emailOrIdentifier || !String(emailOrIdentifier).trim() || !password) {
        return ApiResponse.error(res, 'Email address or Teacher ID and password are required.', null, 400);
      }

      const cleanIdent = String(emailOrIdentifier).trim();
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const candidates = await TeacherModel.findAllByLoginIdentifier(cleanIdent, schoolFilter);

      if (candidates.length === 0) {
        return ApiResponse.error(res, 'Invalid credentials. Teacher account not found.', null, 401);
      }

      const matchedActive = [];
      let matchedInactive = null;
      for (const candidate of candidates) {
        if (candidate.password && (await comparePassword(password, candidate.password))) {
          if (TeacherAuthController._isTeacherActive(candidate)) {
            matchedActive.push(candidate);
          } else if (!matchedInactive) {
            matchedInactive = candidate;
          }
        }
      }

      if (matchedActive.length > 1) {
        return ApiResponse.error(
          res,
          'Multiple teacher accounts match this ID/email across schools. Please select your school.',
          {
            code: 'MULTIPLE_SCHOOLS_FOUND',
            schools: matchedActive.map((c) => ({
              schoolId: c.school_id,
              schoolCode: c.school_code || null,
              schoolName: c.school_name || '',
            })),
          },
          409
        );
      }

      if (matchedActive.length === 0) {
        if (matchedInactive || (candidates.length === 1 && !TeacherAuthController._isTeacherActive(candidates[0]))) {
          return ApiResponse.error(
            res,
            'Your account is currently inactive. Please contact the school administrator.',
            null,
            403
          );
        }
        return ApiResponse.error(res, 'Invalid credentials. Incorrect password.', null, 401);
      }

      const teacher = matchedActive[0];
      if (isLegacyMd5Hash(teacher.password)) {
        hashPassword(password)
          .then((bcryptHash) =>
            pool.query('UPDATE teacher_master SET password = ? WHERE id = ?', [bcryptHash, teacher.id])
          )
          .catch(() => {});
      }

      return await TeacherAuthController._issueSession(teacher, res, 'Teacher authentication successful.', {
        rememberMe: TeacherAuthController._parseRememberMe(req.body),
        req,
        legacyLongLived: Boolean(req._legacyLongLivedSession),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Request 6-digit Passcode for Teacher Login (accepts Email or Teacher ID)
   */
  static async requestPasscode(req, res, next) {
    try {
      const emailOrIdentifier = req.body.email || req.body.identifier || req.body.teacher_id || req.body.login;

      if (!emailOrIdentifier || !String(emailOrIdentifier).trim()) {
        return ApiResponse.error(res, 'Email address or Teacher ID is required.', null, 400);
      }

      const cleanIdent = String(emailOrIdentifier).trim();
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const candidates = await TeacherModel.findAllByLoginIdentifier(cleanIdent, schoolFilter);
      if (candidates.length === 0) {
        return ApiResponse.error(res, 'Teacher account not found with this Email or Teacher ID.', null, 404);
      }
      const activeCandidates = candidates.filter((c) => TeacherAuthController._isTeacherActive(c));
      if (activeCandidates.length > 1) {
        return ApiResponse.error(
          res,
          'Multiple teacher accounts match this ID/email across schools. Please select your school.',
          {
            code: 'MULTIPLE_SCHOOLS_FOUND',
            schools: activeCandidates.map((c) => ({
              schoolId: c.school_id,
              schoolCode: c.school_code || null,
              schoolName: c.school_name || '',
            })),
          },
          409
        );
      }
      const teacher = activeCandidates[0] || candidates[0];

      if (!TeacherAuthController._isTeacherActive(teacher)) {
        return ApiResponse.error(
          res,
          'Your account is currently inactive. Please contact the school administrator.',
          null,
          403
        );
      }

      const targetEmail = String(teacher.email_address || '').trim();
      if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
        return ApiResponse.error(
          res,
          `No email address is registered for Teacher ID "${teacher.teacher_id || cleanIdent}". Please contact your School Administrator to link an email address to your profile, or sign in using your password.`,
          { emailMissing: true, identifier: cleanIdent },
          400
        );
      }

      const passcode = PasscodeService.generatePasscode();
      const expiresInMinutes = 10;

      await PasscodeService.storePasscode('teacher_master', teacher.id, passcode, expiresInMinutes, 'login');
      const teacherName = [teacher.first_name, teacher.last_name].filter(Boolean).join(' ');

      try {
        await PasscodeService.sendOtpEmail({
          toEmail: targetEmail,
          toName: teacherName,
          otpCode: passcode,
          portalName: 'Teacher Portal',
          expiresInMinutes,
        });
      } catch (emailErr) {
        console.error('[TeacherAuth.requestPasscode] Email dispatch failed:', emailErr);
        await PasscodeService.clearPasscode('teacher_master', teacher.id).catch(() => {});
        return ApiResponse.error(
          res,
          'Unable to send verification code at the moment. Please try again shortly.',
          null,
          502
        );
      }

      return ApiResponse.success(res, 'A 6-digit OTP has been sent to your registered email address.', {
        identifier: cleanIdent,
        maskedIdentifier: PasscodeService.maskIdentifier(targetEmail),
        expiresInMinutes,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Verify 6-digit Passcode for Teacher Login
   */
  static async verifyPasscode(req, res, next) {
    try {
      const emailOrIdentifier = req.body.email || req.body.identifier || req.body.teacher_id || req.body.login;
      const passcode = req.body.passcode || req.body.otp || req.body.code;

      if (!emailOrIdentifier || !String(emailOrIdentifier).trim()) {
        return ApiResponse.error(res, 'Email address or Teacher ID is required.', null, 400);
      }
      if (!passcode || !String(passcode).trim()) {
        return ApiResponse.error(res, '6-digit OTP is required.', null, 400);
      }

      const cleanIdent = String(emailOrIdentifier).trim();
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const candidates = await TeacherModel.findAllByLoginIdentifier(cleanIdent, schoolFilter);
      const teacher = candidates.find((c) => TeacherAuthController._isTeacherActive(c)) || candidates[0] || null;

      if (!teacher || Number(teacher.status) === 4) {
        return ApiResponse.error(res, 'Teacher account not found.', null, 401);
      }

      if (!TeacherAuthController._isTeacherActive(teacher)) {
        return ApiResponse.error(
          res,
          'Your account is currently inactive. Please contact the school administrator.',
          null,
          403
        );
      }

      const verifyResult = await PasscodeService.verifyPasscode('teacher_master', teacher.id, passcode, 'login');

      if (!verifyResult.valid) {
        return ApiResponse.error(res, verifyResult.message, null, 401);
      }

      return await TeacherAuthController._issueSession(teacher, res, 'Teacher authenticated successfully via OTP.', {
        rememberMe: TeacherAuthController._parseRememberMe(req.body),
        req,
        legacyLongLived: Boolean(req._legacyLongLivedSession),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Step 1 of Forgot Password: Request 6-digit Password Reset OTP via Email (accepts Email or Teacher ID)
   */
  static async requestForgotPasswordOtp(req, res, next) {
    try {
      const emailOrIdentifier = req.body.email || req.body.identifier || req.body.teacher_id || req.body.login;
      if (!emailOrIdentifier || !String(emailOrIdentifier).trim()) {
        return ApiResponse.error(res, 'Email address or Teacher ID is required.', null, 400);
      }

      const cleanIdent = String(emailOrIdentifier).trim();
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const candidates = await TeacherModel.findAllByLoginIdentifier(cleanIdent, schoolFilter);
      const teacher = candidates.find((c) => TeacherAuthController._isTeacherActive(c)) || candidates[0] || null;

      if (!teacher || Number(teacher.status) === 4) {
        return ApiResponse.error(res, 'No teacher account found with this Email or Teacher ID.', null, 404);
      }

      if (!TeacherAuthController._isTeacherActive(teacher)) {
        return ApiResponse.error(
          res,
          'Your account is currently inactive. Please contact the school administrator.',
          null,
          403
        );
      }

      const targetEmail = String(teacher.email_address || '').trim();
      if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
        return ApiResponse.error(
          res,
          `No email address is registered for Teacher ID "${teacher.teacher_id || cleanIdent}". Please contact your School Administrator to reset your password or link an email address.`,
          { emailMissing: true, identifier: cleanIdent },
          400
        );
      }

      const otpCode = PasscodeService.generatePasscode();
      const expiresInMinutes = 10;

      await PasscodeService.storePasscode('teacher_master', teacher.id, otpCode, expiresInMinutes, 'forgot_password');
      const teacherName = [teacher.first_name, teacher.last_name].filter(Boolean).join(' ');

      try {
        await PasscodeService.sendForgotPasswordOtpEmail({
          toEmail: targetEmail,
          toName: teacherName,
          otpCode,
          portalName: 'Teacher Portal',
          expiresInMinutes,
        });
      } catch (emailErr) {
        console.error('[TeacherAuth.requestForgotPasswordOtp] Email dispatch failed:', emailErr);
        await PasscodeService.clearPasscode('teacher_master', teacher.id).catch(() => {});
        return ApiResponse.error(
          res,
          'Unable to send verification code at the moment. Please try again shortly.',
          null,
          502
        );
      }

      return ApiResponse.success(res, 'A 6-digit password reset OTP has been sent to your registered email address.', {
        identifier: cleanIdent,
        maskedIdentifier: PasscodeService.maskIdentifier(targetEmail),
        expiresInMinutes,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Step 2 of Forgot Password: Verify 6-digit OTP and issue short-lived resetToken
   */
  static async verifyForgotPasswordOtp(req, res, next) {
    try {
      const emailOrIdentifier = req.body.email || req.body.identifier || req.body.teacher_id || req.body.login;
      const otpCode = req.body.otp || req.body.passcode || req.body.code;

      if (!emailOrIdentifier || !String(emailOrIdentifier).trim()) {
        return ApiResponse.error(res, 'Email address or Teacher ID is required.', null, 400);
      }
      if (!otpCode || !String(otpCode).trim()) {
        return ApiResponse.error(res, '6-digit OTP is required.', null, 400);
      }

      const cleanIdent = String(emailOrIdentifier).trim();
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const candidates = await TeacherModel.findAllByLoginIdentifier(cleanIdent, schoolFilter);
      const teacher = candidates.find((c) => TeacherAuthController._isTeacherActive(c)) || candidates[0] || null;
      if (!teacher || !TeacherAuthController._isTeacherActive(teacher)) {
        return ApiResponse.error(res, 'Teacher account not found or inactive.', null, 404);
      }

      const verifyResult = await PasscodeService.verifyPasscode('teacher_master', teacher.id, otpCode, 'forgot_password');
      if (!verifyResult.valid) {
        return ApiResponse.error(res, verifyResult.message, null, 401);
      }

      const resetToken = PasscodeService.issuePasswordResetToken({
        userId: teacher.id,
        portalType: 'TeacherPortal',
        identifier: cleanIdent,
      });

      return ApiResponse.success(res, 'OTP verified. Please enter your new password.', {
        resetToken,
        identifier: cleanIdent,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Step 3 of Forgot Password: Set new password using verified resetToken
   */
  static async resetPassword(req, res, next) {
    try {
      const { resetToken, newPassword, confirmPassword, password } = req.body || {};
      const candidatePassword = String(newPassword || password || '').trim();

      const tokenVerify = PasscodeService.verifyPasswordResetToken(resetToken, 'TeacherPortal');
      if (!tokenVerify.valid) {
        return ApiResponse.error(res, tokenVerify.message, null, 401);
      }

      if (!candidatePassword || candidatePassword.length < 6) {
        return ApiResponse.error(res, 'New password must be at least 6 characters long.', null, 400);
      }
      if (confirmPassword !== undefined && String(confirmPassword).trim() !== candidatePassword) {
        return ApiResponse.error(res, 'New password and confirm password do not match.', null, 400);
      }

      const teacherId = Number(tokenVerify.payload.userId);
      const teacher = await TeacherModel.findAuthProfileById(teacherId);
      if (!teacher || !TeacherAuthController._isTeacherActive(teacher)) {
        return ApiResponse.error(res, 'Teacher account not found or inactive.', null, 404);
      }

      const hashedPwd = await hashPassword(candidatePassword);
      await pool.query(
        'UPDATE teacher_master SET password = ?, otp = NULL, otp_expires_at = NULL WHERE id = ? AND status != 4',
        [hashedPwd, teacherId]
      );
      PasscodeService.consumePasswordResetToken(tokenVerify.payload);
      SessionRevocationService.revokeUserSessions('TeacherPortal', teacherId);
      await RefreshTokenModel.revokeAllForUser('TeacherPortal', teacherId).catch(() => {});

      return ApiResponse.success(res, 'Your password has been reset successfully. Please sign in with your new password.');
    } catch (error) {
      next(error);
    }
  }

  static _formatTeacherResponse(safeTeacher) {
    const rawAddresses =
      safeTeacher.address_list && safeTeacher.address_list.length > 0
        ? safeTeacher.address_list
        : safeTeacher.address_info
        ? [safeTeacher.address_info]
        : [];

    const addresses =
      rawAddresses.length > 0
        ? rawAddresses.map((addr, idx) => ({
            id: String(addr.id || idx + 1),
            school_id: String(addr.school_id || safeTeacher.school_id || ''),
            teacher_id: String(safeTeacher.id || ''),
            address1: addr.address1 || '',
            address2: addr.address2 || '',
            country: addr.country || '',
            country_name: addr.country_name || '',
            state: addr.state || '',
            state_name: addr.state_name || '',
            city: addr.city || '',
            city_name: addr.city_name || '',
            postal_code: addr.postal_code ? String(addr.postal_code) : '',
            address_type: addr.address_type !== undefined ? Number(addr.address_type) : idx + 1,
            same_permanent: addr.same_permanent !== undefined ? Number(addr.same_permanent) : 1,
            status: addr.status !== undefined ? Number(addr.status) : 1,
          }))
        : [
            {
              id: String(safeTeacher.id || 1),
              school_id: String(safeTeacher.school_id || ''),
              teacher_id: String(safeTeacher.id || ''),
              address1: safeTeacher.address1 || '',
              address2: safeTeacher.address2 || '',
              country: safeTeacher.country || '',
              country_name: safeTeacher.country_name || '',
              state: safeTeacher.state || '',
              state_name: safeTeacher.state_name || '',
              city: safeTeacher.city || '',
              city_name: safeTeacher.city_name || '',
              postal_code: safeTeacher.postal_code ? String(safeTeacher.postal_code) : '',
              address_type: 1,
              same_permanent: 1,
              status: 1,
            },
          ];

    const presentAddressParts = [safeTeacher.address1, safeTeacher.city_name, safeTeacher.state_name, safeTeacher.country_name].filter(Boolean);
    const presentAddressStr = presentAddressParts.length > 0 ? presentAddressParts.join(', ') : null;

    return {
      id: safeTeacher.id,
      teacherId: safeTeacher.teacher_id,
      teacher_id: safeTeacher.teacher_id,
      firstName: safeTeacher.first_name,
      first_name: safeTeacher.first_name,
      lastName: safeTeacher.last_name,
      last_name: safeTeacher.last_name,
      name: `${safeTeacher.first_name || ''} ${safeTeacher.last_name || ''}`.trim(),
      email: safeTeacher.email_address,
      email_address: safeTeacher.email_address,
      phone: safeTeacher.primary_contact_number,
      primary_contact_number: safeTeacher.primary_contact_number,
      gender: safeTeacher.gender,
      gender_name: safeTeacher.gender === 2 || String(safeTeacher.gender) === '2' ? 'Female' : (safeTeacher.gender === 3 || String(safeTeacher.gender) === '3' ? 'Other' : 'Male'),
      picture: safeTeacher.picture,
      schoolId: safeTeacher.school_id,
      school_id: safeTeacher.school_id,
      branchId: safeTeacher.branch_id || null,
      branch_id: safeTeacher.branch_id || null,
      branchName: safeTeacher.branch_name || null,
      branch_name: safeTeacher.branch_name || null,
      branchCode: safeTeacher.branch_code || null,
      branch_code: safeTeacher.branch_code || null,
      schoolName: safeTeacher.school_name || null,
      school_name: safeTeacher.school_name || null,
      schoolLogo: safeTeacher.school_logo || null,
      className: safeTeacher.class_name || null,
      class_name: safeTeacher.class_name || null,
      assignedClasses: safeTeacher.assigned_classes || safeTeacher.class_name || null,
      assigned_classes: safeTeacher.assigned_classes || safeTeacher.class_name || null,
      sectionName: safeTeacher.section_name || null,
      section_name: safeTeacher.section_name || null,
      subjectName: safeTeacher.subject_name || null,
      subject_name: safeTeacher.subject_name || null,
      classAssignments: safeTeacher.class_assignments || [],
      class_assignments: safeTeacher.class_assignments || [],
      classSubjectAssignments: safeTeacher.class_subject_assignments || [],
      class_subject_assignments: safeTeacher.class_subject_assignments || [],
      qualification: safeTeacher.qualification || '',
      workExperience: safeTeacher.work_experience || '',
      work_experience: safeTeacher.work_experience || '',
      dateOfBirth: safeTeacher.date_of_birth,
      date_of_birth: safeTeacher.date_of_birth,
      dob: safeTeacher.date_of_birth,
      dateOfJoining: safeTeacher.date_of_joining,
      date_of_joining: safeTeacher.date_of_joining,
      joining_date: safeTeacher.date_of_joining,
      bloodGroup: safeTeacher.blood_group,
      blood_group: safeTeacher.blood_group,
      bloodGroupName: safeTeacher.blood_group_name || null,
      blood_group_name: safeTeacher.blood_group_name || null,
      maritalStatus: safeTeacher.marital_status,
      marital_status: safeTeacher.marital_status,
      maritalStatusName: safeTeacher.marital_status_name || null,
      marital_status_name: safeTeacher.marital_status_name || null,
      father_name: safeTeacher.father_name || '',
      mother_name: safeTeacher.mother_name || '',
      pan_number: safeTeacher.pan_number || '',
      language_known: safeTeacher.language_known || '',
      notes: safeTeacher.notes || '',
      previous_school_name: safeTeacher.previous_school_name || '',
      previous_school_address: safeTeacher.previous_school_address || '',
      previous_school_phone: safeTeacher.previous_school_phone || '',
      address1: safeTeacher.address1 || '',
      address2: safeTeacher.address2 || '',
      address: addresses,
      present_address: presentAddressStr,
      permanent_address: presentAddressStr,
      country: safeTeacher.country,
      countryName: safeTeacher.country_name,
      country_name: safeTeacher.country_name,
      state: safeTeacher.state,
      stateName: safeTeacher.state_name,
      state_name: safeTeacher.state_name,
      city: safeTeacher.city,
      cityName: safeTeacher.city_name,
      city_name: safeTeacher.city_name,
      postalCode: safeTeacher.postal_code,
      postal_code: safeTeacher.postal_code,
      status: safeTeacher.status !== undefined ? safeTeacher.status : 1,
      roleName: 'Teacher',
      role_name: 'Teacher',
      portalType: 'TeacherPortal',
    };
  }

  /**
   * Get Current Teacher Profile
   */
  static async getProfile(req, res, next) {
    try {
      if (req.user.portalType && req.user.portalType !== 'TeacherPortal') {
        return ApiResponse.error(res, 'Access denied. Not a teacher session.', null, 401);
      }
      if (req.user.roleName !== 'Teacher' && !req.user.teacherId) {
        return ApiResponse.error(res, 'Access denied. Not a teacher session.', null, 401);
      }

      const teacherId = req.user.teacherId || req.user.userId;
      const teacher = await TeacherModel.findAuthProfileById(teacherId);

      if (!teacher || Number(teacher.status) === 4) {
        return ApiResponse.error(res, 'Teacher profile not found.', null, 404);
      }

      if (!TeacherAuthController._isTeacherActive(teacher)) {
        return ApiResponse.error(
          res,
          'Your account is currently inactive. Please contact the school administrator.',
          null,
          403
        );
      }

      const { password: _, passcode: __, otp: ___, ...safeTeacher } = teacher;

      return ApiResponse.success(res, 'Teacher profile retrieved successfully.', {
        teacher: TeacherAuthController._formatTeacherResponse(safeTeacher),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Request 6-digit Email OTP for Teacher Password Change
   * POST /api/teacher/auth/profile/request-otp
   */
  static async requestProfileOtp(req, res, next) {
    try {
      const teacherId = req.user.teacherId || req.user.userId;
      const existingTeacher = await TeacherModel.findAuthProfileById(teacherId);
      if (!existingTeacher || Number(existingTeacher.status) === 4) {
        return ApiResponse.error(res, 'Teacher profile not found.', null, 404);
      }

      if (!TeacherAuthController._isTeacherActive(existingTeacher)) {
        return ApiResponse.error(
          res,
          'Your account is currently inactive. Please contact the school administrator.',
          null,
          403
        );
      }

      const data = req.body || {};
      const currentPassword = String(data.current_password || '');
      const candidateNewPassword = String(data.new_password || '').trim();

      if (!currentPassword) {
        return ApiResponse.error(res, 'Current password is required to set a new password.', null, 400);
      }
      if (!candidateNewPassword || candidateNewPassword.length < 6) {
        return ApiResponse.error(res, 'New password must be at least 6 characters long.', null, 400);
      }

      const isMatch = await comparePassword(currentPassword, existingTeacher.password);
      if (!isMatch) {
        return ApiResponse.error(res, 'Current password is incorrect.', null, 400);
      }

      const targetEmail = String(
        existingTeacher.email_address || data.email_address || data.email || ''
      ).trim();

      if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
        return ApiResponse.error(
          res,
          'No email address is registered with your Teacher profile. Please contact your school administrator to link your email address before changing your password.',
          { emailMissing: true },
          400
        );
      }

      const otpCode = PasscodeService.generatePasscode();
      await PasscodeService.storePasscode('teacher_master', teacherId, otpCode, 10, 'change_password');

      const fullName =
        [existingTeacher.first_name, existingTeacher.last_name].filter(Boolean).join(' ').trim() ||
        'Teacher';

      try {
        await PasscodeService.sendActionOtpEmail({
          toEmail: targetEmail,
          toName: fullName,
          otpCode,
          actionTitle: 'Teacher Password Change Verification',
          actionWarning: 'Use this one-time passcode to confirm changing your Teacher Portal password.',
          expiresInMinutes: 10,
        });
      } catch (emailErr) {
        console.error('[TeacherAuth.requestProfileOtp] Email dispatch failed:', emailErr);
        await PasscodeService.clearPasscode('teacher_master', teacherId);
        return ApiResponse.error(
          res,
          'Unable to send verification code at the moment. Please try again shortly.',
          null,
          502
        );
      }

      const maskedEmail = PasscodeService.maskIdentifier(targetEmail);
      return ApiResponse.success(
        res,
        `A 6-digit verification code has been sent to ${maskedEmail}.`,
        {
          maskedEmail,
          expiresInMinutes: 10,
        }
      );
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update Current Teacher Profile
   */
  static async updateProfile(req, res, next) {
    try {
      const teacherId = req.user.teacherId || req.user.userId;
      const schoolId = req.user?.schoolId;

      const first_name = req.body.first_name !== undefined ? req.body.first_name : req.body.firstName;
      const last_name = req.body.last_name !== undefined ? req.body.last_name : req.body.lastName;
      const primary_contact_number = req.body.primary_contact_number !== undefined ? req.body.primary_contact_number : (req.body.phone !== undefined ? req.body.phone : req.body.mobile);
      const email_address = req.body.email_address !== undefined ? req.body.email_address : req.body.email;
      const gender = req.body.gender;
      const date_of_birth = req.body.date_of_birth !== undefined ? req.body.date_of_birth : (req.body.dateOfBirth !== undefined ? req.body.dateOfBirth : req.body.dob);
      const blood_group = req.body.blood_group !== undefined ? req.body.blood_group : req.body.bloodGroup;
      const marital_status = req.body.marital_status !== undefined ? req.body.marital_status : req.body.maritalStatus;
      const qualification = req.body.qualification;
      const work_experience = req.body.work_experience !== undefined ? req.body.work_experience : req.body.workExperience;
      const father_name = req.body.father_name;
      const mother_name = req.body.mother_name;
      const pan_number = req.body.pan_number;
      const language_known = req.body.language_known;
      const address1 = req.body.address1 !== undefined ? req.body.address1 : (req.body.current_address_1 !== undefined ? req.body.current_address_1 : req.body.address);
      const address2 = req.body.address2 !== undefined ? req.body.address2 : req.body.current_address_2;
      const country = req.body.country !== undefined ? req.body.country : req.body.current_country;
      const state = req.body.state !== undefined ? req.body.state : req.body.current_state;
      const city = req.body.city !== undefined ? req.body.city : req.body.current_city;
      const postal_code = req.body.postal_code !== undefined ? req.body.postal_code : (req.body.current_postal_code !== undefined ? req.body.current_postal_code : req.body.postalCode);
      const permAddress1 = req.body.permanent_address_1 !== undefined ? req.body.permanent_address_1 : req.body.parmanent_address_1;
      const permAddress2 = req.body.permanent_address_2 !== undefined ? req.body.permanent_address_2 : req.body.parmanent_address_2;
      const permCountry = req.body.permanent_country !== undefined ? req.body.permanent_country : req.body.parmanent_country;
      const permState = req.body.permanent_state !== undefined ? req.body.permanent_state : req.body.parmanent_state;
      const permCity = req.body.permanent_city !== undefined ? req.body.permanent_city : req.body.parmanent_city;
      const permPostal = req.body.permanent_postal_code !== undefined ? req.body.permanent_postal_code : req.body.parmanent_postal_code;
      const samePermanent = req.body.same_permanent !== undefined ? (Number(req.body.same_permanent) === 0 ? 0 : 1) : 1;
      const picture = req.body.picture;
      const current_password = req.body.current_password;
      const new_password = req.body.new_password;

      const existingTeacher = await TeacherModel.findAuthProfileById(teacherId);
      if (!existingTeacher || Number(existingTeacher.status) === 4) {
        return ApiResponse.error(res, 'Teacher profile not found.', null, 404);
      }

      if (!TeacherAuthController._isTeacherActive(existingTeacher)) {
        return ApiResponse.error(
          res,
          'Your account is currently inactive. Please contact the school administrator.',
          null,
          403
        );
      }

      const updates = [];
      const params = [];

      if (first_name !== undefined) {
        updates.push('first_name = ?');
        params.push(first_name ? String(first_name).trim() : null);
      }
      if (last_name !== undefined) {
        updates.push('last_name = ?');
        params.push(last_name ? String(last_name).trim() : null);
      }
      if (primary_contact_number !== undefined) {
        updates.push('primary_contact_number = ?');
        params.push(primary_contact_number ? String(primary_contact_number).trim() : null);
      }
      if (email_address !== undefined) {
        updates.push('email_address = ?');
        params.push(email_address ? String(email_address).trim() : null);
      }
      if (gender !== undefined) {
        let normalizedGender = null;
        if (gender !== null && String(gender).trim() !== '') {
          const genStr = String(gender).toLowerCase();
          if (gender === 2 || gender === '2' || genStr.includes('fem')) {
            normalizedGender = 2;
          } else if (gender === 3 || gender === '3' || genStr.includes('oth')) {
            normalizedGender = 3;
          } else {
            normalizedGender = 1;
          }
        }
        updates.push('gender = ?');
        params.push(normalizedGender);
      }
      if (date_of_birth !== undefined) {
        let cleanDob = null;
        if (date_of_birth && String(date_of_birth).trim() !== '' && String(date_of_birth).trim() !== 'N/A') {
          const strDob = String(date_of_birth).trim().split(' ')[0].split('T')[0];
          if (/^\d{4}-\d{2}-\d{2}$/.test(strDob)) {
            cleanDob = `${strDob} 00:00:00`;
          } else {
            const parsed = new Date(date_of_birth);
            if (!isNaN(parsed.getTime())) {
              cleanDob = `${parsed.toISOString().slice(0, 10)} 00:00:00`;
            }
          }
        }
        updates.push('date_of_birth = ?');
        params.push(cleanDob);
      }
      if (blood_group !== undefined) {
        let normalizedBloodGroup = null;
        if (blood_group !== null && String(blood_group).trim() !== '' && String(blood_group).trim() !== 'N/A') {
          const bgStr = String(blood_group).trim();
          if (/^\d+$/.test(bgStr)) {
            normalizedBloodGroup = parseInt(bgStr, 10);
          } else {
            const [bgRows] = await pool.query(
              'SELECT id FROM blood_group_master WHERE blood_group = ? OR blood_group LIKE ? LIMIT 1',
              [bgStr, `%${bgStr}%`]
            );
            if (bgRows && bgRows.length > 0) {
              normalizedBloodGroup = bgRows[0].id;
            }
          }
        }
        updates.push('blood_group = ?');
        params.push(normalizedBloodGroup);
      }
      if (marital_status !== undefined) {
        let normalizedMarital = null;
        if (marital_status !== null && String(marital_status).trim() !== '' && String(marital_status).trim() !== 'N/A') {
          const marStr = String(marital_status).trim();
          if (/^\d+$/.test(marStr)) {
            normalizedMarital = parseInt(marStr, 10);
          } else {
            const [marRows] = await pool.query(
              'SELECT id FROM marital_master WHERE marital_status = ? OR marital_status LIKE ? LIMIT 1',
              [marStr, `%${marStr}%`]
            );
            if (marRows && marRows.length > 0) {
              normalizedMarital = marRows[0].id;
            } else {
              const lower = marStr.toLowerCase();
              if (lower.includes('single')) normalizedMarital = 1;
              else if (lower.includes('married')) normalizedMarital = 2;
              else if (lower.includes('divorced')) normalizedMarital = 3;
              else if (lower.includes('widow')) normalizedMarital = 4;
              else if (lower.includes('separat')) normalizedMarital = 5;
            }
          }
        }
        updates.push('marital_status = ?');
        params.push(normalizedMarital);
      }
      if (qualification !== undefined) {
        updates.push('qualification = ?');
        params.push(qualification ? String(qualification).trim() : null);
      }
      if (work_experience !== undefined) {
        updates.push('work_experience = ?');
        params.push(work_experience ? String(work_experience).trim() : null);
      }
      if (father_name !== undefined) {
        updates.push('father_name = ?');
        params.push(father_name ? String(father_name).trim() : null);
      }
      if (mother_name !== undefined) {
        updates.push('mother_name = ?');
        params.push(mother_name ? String(mother_name).trim() : null);
      }
      if (pan_number !== undefined) {
        updates.push('pan_number = ?');
        params.push(pan_number ? String(pan_number).trim() : null);
      }
      if (language_known !== undefined) {
        updates.push('language_known = ?');
        params.push(language_known ? String(language_known).trim() : null);
      }
      if (address1 !== undefined) {
        updates.push('address1 = ?');
        params.push(address1 ? String(address1).trim() : null);
      }
      if (address2 !== undefined) {
        updates.push('address2 = ?');
        params.push(address2 ? String(address2).trim() : null);
      }

      // Helper to resolve location ID
      const resolveLocationId = async (table, idCol, nameCol, value) => {
        if (value === undefined || value === null || value === '' || value === 'N/A') return null;
        const strVal = String(value).trim();
        if (/^\d+$/.test(strVal)) {
          const num = parseInt(strVal, 10);
          return num > 0 ? num : null;
        }
        try {
          const [rows] = await pool.query(
            `SELECT ${idCol} AS loc_id FROM ${table} WHERE ${nameCol} = ? OR ${nameCol} LIKE ? LIMIT 1`,
            [strVal, `%${strVal}%`]
          );
          if (rows && rows.length > 0) {
            return rows[0].loc_id;
          }
        } catch (err) {
          console.error(`Error resolving location for ${table}:`, err.message);
        }
        return null;
      };

      let cleanCountry = null;
      if (country !== undefined) {
        cleanCountry = await resolveLocationId('countries', 'id', 'name', country);
        updates.push('country = ?');
        params.push(cleanCountry);
      }
      let cleanState = null;
      if (state !== undefined) {
        cleanState = await resolveLocationId('states', 'id_state', 'state', state);
        updates.push('state = ?');
        params.push(cleanState);
      }
      let cleanCity = null;
      if (city !== undefined) {
        cleanCity = await resolveLocationId('cities', 'id', 'name', city);
        updates.push('city = ?');
        params.push(cleanCity);
      }

      let cleanPostalMaster = null;
      let cleanPostalAddress = null;
      if (postal_code !== undefined && postal_code !== null) {
        const pStr = String(postal_code).trim();
        if (pStr && pStr !== 'N/A' && pStr !== 'null') {
          cleanPostalMaster = pStr;
          const digits = pStr.replace(/\D/g, '');
          if (digits) {
            const num = parseInt(digits.slice(0, 9), 10);
            if (!isNaN(num) && num > 0) {
              cleanPostalAddress = num;
            }
          }
        }
      }

      if (postal_code !== undefined) {
        updates.push('postal_code = ?');
        params.push(cleanPostalMaster);
      }
      if (picture !== undefined) {
        updates.push('picture = ?');
        params.push(picture || null);
      }

      // Handle Password Change if requested (requires 6-digit OTP)
      if (new_password) {
        const otp = String(req.body.otp || '').trim();
        if (!otp) {
          return ApiResponse.error(
            res,
            'A 6-digit email verification OTP is required to change your password.',
            null,
            400
          );
        }
        if (!current_password) {
          return ApiResponse.error(res, 'Current password is required to set a new password.', null, 400);
        }
        if (String(new_password).trim().length < 6) {
          return ApiResponse.error(res, 'New password must be at least 6 characters long.', null, 400);
        }
        const isMatch = await comparePassword(current_password, existingTeacher.password);
        if (!isMatch) {
          return ApiResponse.error(res, 'Current password is incorrect.', null, 400);
        }

        const verification = await PasscodeService.verifyPasscode('teacher_master', teacherId, otp, 'change_password');
        if (!verification.valid) {
          return ApiResponse.error(res, verification.message || verification.reason || 'Invalid or expired OTP.', null, 400);
        }

        const hashedPassword = await hashPassword(String(new_password).trim());
        updates.push('password = ?');
        params.push(hashedPassword);
      }

      if (updates.length > 0) {
        params.push(teacherId);
        await pool.query(`UPDATE teacher_master SET ${updates.join(', ')} WHERE id = ?`, params);
        if (new_password) {
          await RefreshTokenModel.revokeAllForUser('TeacherPortal', teacherId, {
            exceptFamilyId: req.user?.sid || null,
          }).catch(() => {});
        }
        if (picture !== undefined && existingTeacher.picture && existingTeacher.picture !== (picture || null)) {
          const { hardDeleteFile } = require('../utils/file.util');
          await hardDeleteFile(existingTeacher.picture, { schoolId: existingTeacher.school_id || schoolId });
        }
      }

      // Sync teacher_address table
      if (
        country !== undefined ||
        state !== undefined ||
        city !== undefined ||
        postal_code !== undefined ||
        address1 !== undefined ||
        address2 !== undefined
      ) {
        try {
          const [addrRows] = await pool.query(
            'SELECT id FROM teacher_address WHERE teacher_id = ? AND address_type = 1 LIMIT 1',
            [teacherId]
          );

          const addrCountry = cleanCountry !== null ? cleanCountry : (existingTeacher.country || null);
          const addrState = cleanState !== null ? cleanState : (existingTeacher.state || null);
          const addrCity = cleanCity !== null ? cleanCity : (existingTeacher.city || null);
          const addrPostal = cleanPostalAddress !== null ? cleanPostalAddress : (existingTeacher.postal_code && !isNaN(parseInt(existingTeacher.postal_code, 10)) ? parseInt(existingTeacher.postal_code, 10) : null);
          const addr1 = address1 !== undefined ? (address1 ? String(address1).trim() : '') : (existingTeacher.address1 || '');
          const addr2 = address2 !== undefined ? (address2 ? String(address2).trim() : '') : (existingTeacher.address2 || '');
          const samePermanent = req.body.same_permanent !== undefined ? (Number(req.body.same_permanent) === 0 ? 0 : 1) : 1;

          const teacherBranchId = req.user?.branch_id || req.user?.branchId || existingTeacher.branch_id || null;

          if (addrRows && addrRows.length > 0) {
            const addrUpdates = [];
            const addrParams = [];

            if (address1 !== undefined) {
              addrUpdates.push('address1 = ?');
              addrParams.push(addr1);
            }
            if (address2 !== undefined) {
              addrUpdates.push('address2 = ?');
              addrParams.push(addr2);
            }
            if (country !== undefined) {
              addrUpdates.push('country = ?');
              addrParams.push(addrCountry);
            }
            if (state !== undefined) {
              addrUpdates.push('state = ?');
              addrParams.push(addrState);
            }
            if (city !== undefined) {
              addrUpdates.push('city = ?');
              addrParams.push(addrCity);
            }
            if (postal_code !== undefined) {
              addrUpdates.push('postal_code = ?');
              addrParams.push(addrPostal);
            }
            if (req.body.same_permanent !== undefined) {
              addrUpdates.push('same_permanent = ?');
              addrParams.push(samePermanent);
            }

            if (addrUpdates.length > 0) {
              addrParams.push(teacherId);
              await pool.query(
                `UPDATE teacher_address SET ${addrUpdates.join(', ')} WHERE teacher_id = ? AND address_type = 1`,
                addrParams
              );
            }
          } else {
            await pool.query(
              `INSERT INTO teacher_address 
               (school_id, branch_id, teacher_id, address1, address2, country, state, city, postal_code, same_permanent, address_type, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
              [
                schoolId || existingTeacher.school_id,
                teacherBranchId,
                teacherId,
                addr1,
                addr2,
                addrCountry,
                addrState,
                addrCity,
                addrPostal,
                samePermanent,
              ]
            );
          }

          // Sync permanent address (address_type = 2) if samePermanent is 0
          if (samePermanent === 0) {
            const cleanPermCountry = permCountry !== undefined ? await resolveLocationId('countries', 'id', 'name', permCountry) : addrCountry;
            const cleanPermState = permState !== undefined ? await resolveLocationId('states', 'id_state', 'state', permState) : addrState;
            const cleanPermCity = permCity !== undefined ? await resolveLocationId('cities', 'id', 'name', permCity) : addrCity;
            let cleanPermPostal = addrPostal;
            if (permPostal !== undefined && permPostal !== null) {
              const pDigits = String(permPostal).replace(/\D/g, '');
              if (pDigits) cleanPermPostal = parseInt(pDigits.slice(0, 9), 10);
            }
            const pAddr1 = permAddress1 !== undefined ? (permAddress1 ? String(permAddress1).trim() : '') : addr1;
            const pAddr2 = permAddress2 !== undefined ? (permAddress2 ? String(permAddress2).trim() : '') : addr2;

            const [permRows] = await pool.query(
              'SELECT id FROM teacher_address WHERE teacher_id = ? AND address_type = 2 LIMIT 1',
              [teacherId]
            );
            if (permRows && permRows.length > 0) {
              await pool.query(
                `UPDATE teacher_address SET address1 = ?, address2 = ?, country = ?, state = ?, city = ?, postal_code = ?, same_permanent = 0 WHERE id = ?`,
                [pAddr1, pAddr2, cleanPermCountry, cleanPermState, cleanPermCity, cleanPermPostal, permRows[0].id]
              );
            } else {
              await pool.query(
                `INSERT INTO teacher_address (school_id, branch_id, teacher_id, address1, address2, country, state, city, postal_code, same_permanent, address_type, status)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 2, 1)`,
                [schoolId || existingTeacher.school_id, teacherBranchId, teacherId, pAddr1, pAddr2, cleanPermCountry, cleanPermState, cleanPermCity, cleanPermPostal]
              );
            }
          }
        } catch (addrErr) {
          console.error('Error updating teacher_address:', addrErr.message);
        }
      }

      // Fetch refreshed teacher profile
      const updatedTeacher = await TeacherModel.findAuthProfileById(teacherId);
      const { password: _, passcode: __, otp: ___, ...safeTeacher } = updatedTeacher;

      return ApiResponse.success(res, 'Teacher profile updated successfully.', {
        teacher: TeacherAuthController._formatTeacherResponse(safeTeacher),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Refresh Teacher Web Session
   * Rotates the HttpOnly refresh token while preserving the original 30d / 1d ceiling
   * and issues a fresh short-lived access JWT.
   */
  static async refresh(req, res, next) {
    try {
      const refreshCookieName = config.refreshToken?.teacherCookieName || 'growvidya_teacher_refresh';
      const rawRefreshToken =
        req.cookies?.[refreshCookieName] ||
        req.signedCookies?.[refreshCookieName] ||
        req.body?.refreshToken ||
        null;

      if (!rawRefreshToken) {
        TeacherAuthController._clearTeacherCookies(res);
        return ApiResponse.error(res, 'Session expired. Please sign in again.', { code: 'REFRESH_MISSING' }, 401);
      }

      const rotated = await RefreshTokenModel.rotateToken(rawRefreshToken, 'TeacherPortal', { req });
      if (!rotated.valid) {
        if (rotated.reason === 'concurrent_rotation') {
          return ApiResponse.error(
            res,
            'Session was just refreshed in another request.',
            { code: 'REFRESH_CONCURRENT' },
            401
          );
        }
        if (rotated.familyId) {
          SessionRevocationService.revokeSessionFamily(rotated.familyId);
        }
        TeacherAuthController._clearTeacherCookies(res);
        return ApiResponse.error(
          res,
          'Your teacher session has expired or been revoked. Please sign in again.',
          { code: rotated.reason === 'reuse_detected' ? 'REFRESH_REUSE_DETECTED' : 'REFRESH_INVALID' },
          401
        );
      }

      const teacher = await TeacherModel.findAuthProfileById(rotated.userId);
      if (!teacher || Number(teacher.status) === 4 || !TeacherAuthController._isTeacherActive(teacher)) {
        await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
        SessionRevocationService.revokeSessionFamily(rotated.familyId);
        TeacherAuthController._clearTeacherCookies(res);
        return ApiResponse.error(
          res,
          'Your teacher account is inactive or has been removed. Please contact the school administrator.',
          null,
          401
        );
      }

      if (teacher.school_id) {
        const [sRows] = await pool.query('SELECT status FROM school_master WHERE id = ? LIMIT 1', [teacher.school_id]);
        if (sRows.length > 0 && Number(sRows[0].status) !== 1) {
          await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
          SessionRevocationService.revokeSessionFamily(rotated.familyId);
          TeacherAuthController._clearTeacherCookies(res);
          return ApiResponse.error(
            res,
            'Your school account has been marked inactive by the Super Admin.',
            null,
            403
          );
        }
        const SubscriptionModel = require('../models/subscription.model');
        const sub = await SubscriptionModel.getSchoolSubscription(teacher.school_id);
        if (sub && (sub.status === 'suspended' || sub.liveStatus === 'suspended')) {
          await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
          SessionRevocationService.revokeSessionFamily(rotated.familyId);
          TeacherAuthController._clearTeacherCookies(res);
          return ApiResponse.error(
            res,
            'Your school subscription has been suspended.',
            null,
            403
          );
        }
        if (sub && (sub.liveStatus === 'pending' || (sub.status === 'pending' && !sub.isTrial))) {
          await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
          SessionRevocationService.revokeSessionFamily(rotated.familyId);
          TeacherAuthController._clearTeacherCookies(res);
          return ApiResponse.error(
            res,
            'School portal services are awaiting initial activation.',
            null,
            403
          );
        }
      }

      const tokenPayload = {
        userId: teacher.id,
        teacherId: teacher.id,
        schoolId: teacher.school_id || null,
        branchId: teacher.branch_id || null,
        branch_id: teacher.branch_id || null,
        schoolName: teacher.school_name || null,
        schoolLogo: teacher.school_logo || null,
        email: teacher.email_address,
        teacherCode: teacher.teacher_id,
        firstName: teacher.first_name,
        lastName: teacher.last_name,
        roleName: 'Teacher',
        portalType: 'TeacherPortal',
        sid: rotated.familyId,
      };

      const accessSeconds = resolveAccessTokenSeconds(rotated.remainingSeconds);
      const token = generateAccessToken(tokenPayload, {
        maxRemainingSeconds: rotated.remainingSeconds,
      });

      const baseCookieOpts = TeacherAuthController._getBaseCookieOptions();
      res.cookie('growvidya_teacher_session', token, {
        ...baseCookieOpts,
        maxAge: accessSeconds * 1000,
        path: '/',
      });
      res.cookie(refreshCookieName, rotated.rawToken, {
        ...baseCookieOpts,
        maxAge: rotated.remainingMs,
        path: config.refreshToken?.cookiePath || '/api',
      });

      const { password: _, passcode: __, otp: ___, ...safeTeacher } = teacher;
      return ApiResponse.success(res, 'Teacher session refreshed successfully.', {
        token,
        expiresIn: accessSeconds,
        rememberMe: rotated.rememberMe,
        sessionExpiresAt: rotated.expiresAt.toISOString(),
        teacher: TeacherAuthController._formatTeacherResponse(safeTeacher),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Teacher Logout Controller
   * Invalidates the persisted refresh token family + active access token `sid` and clears all cookies.
   */
  static async logout(req, res) {
    try {
      const refreshCookieName = config.refreshToken?.teacherCookieName || 'growvidya_teacher_refresh';
      const rawRefreshToken =
        req.cookies?.[refreshCookieName] ||
        req.signedCookies?.[refreshCookieName] ||
        req.body?.refreshToken ||
        null;

      let accessToken = null;
      if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
        accessToken = req.headers.authorization.split(' ')[1];
      } else {
        accessToken =
          req.cookies?.growvidya_teacher_session ||
          req.signedCookies?.growvidya_teacher_session ||
          null;
      }

      const decodedAccess = accessToken ? verifyToken(accessToken) || decodeTokenUnsafe(accessToken) : null;
      const accessSid = decodedAccess?.sid || null;
      const accessExp = decodedAccess?.exp || null;

      let revokedFamilyId = null;
      if (rawRefreshToken) {
        const revokeRes = await RefreshTokenModel.revokeByRawToken(rawRefreshToken, 'TeacherPortal').catch(() => ({}));
        revokedFamilyId = revokeRes?.familyId || null;
      }

      if (revokedFamilyId) {
        SessionRevocationService.revokeSessionFamily(revokedFamilyId, accessExp);
      }

      if (accessSid && accessSid !== revokedFamilyId) {
        await RefreshTokenModel.revokeFamily(accessSid).catch(() => {});
        SessionRevocationService.revokeSessionFamily(accessSid, accessExp);
      }

      TeacherAuthController._clearTeacherCookies(res);

      return ApiResponse.success(res, 'Teacher logged out successfully. Session and refresh token invalidated.');
    } catch (error) {
      TeacherAuthController._clearTeacherCookies(res);
      return ApiResponse.error(res, 'Failed to logout cleanly.', error.message, 500);
    }
  }
}

module.exports = TeacherAuthController;
