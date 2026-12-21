const StudentModel = require('../models/student.model');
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
const { resolveActiveStudentRecord } = require('../utils/studentSession.util');

/**
 * Generate all common Date of Birth string representations.
 * Ensures consistent matching across ISO (YYYY-MM-DD), Indian standard (DD-MM-YYYY),
 * slash notation (DD/MM/YYYY), and compact digit strings (DDMMYYYY).
 */
function getDobVariations(dobRaw) {
  if (!dobRaw) return [];
  let yyyy, mm, dd;
  if (typeof dobRaw === 'string') {
    const match = dobRaw.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
    if (match) {
      yyyy = match[1];
      mm = match[2].padStart(2, '0');
      dd = match[3].padStart(2, '0');
    }
  }
  if (!yyyy && dobRaw) {
    const d = new Date(dobRaw);
    if (!isNaN(d.getTime())) {
      yyyy = String(d.getFullYear());
      mm = String(d.getMonth() + 1).padStart(2, '0');
      dd = String(d.getDate()).padStart(2, '0');
    }
  }
  if (!yyyy || !mm || !dd) return [];

  const nDd = String(Number(dd));
  const nMm = String(Number(mm));

  return [
    `${yyyy}-${mm}-${dd}`,
    `${dd}-${mm}-${yyyy}`,
    `${dd}/${mm}/${yyyy}`,
    `${yyyy}/${mm}/${dd}`,
    `${dd}${mm}${yyyy}`,
    `${yyyy}${mm}${dd}`,
    `${nDd}-${nMm}-${yyyy}`,
    `${nDd}/${nMm}/${yyyy}`,
    `${nDd}${nMm}${yyyy}`,
    `${nDd}${mm}${yyyy}`,
    `${dd}${nMm}${yyyy}`,
    `${yyyy}-${nMm}-${nDd}`,
    `${yyyy}/${nMm}/${nDd}`,
    `${dd}.${mm}.${yyyy}`,
    `${yyyy}.${mm}.${dd}`,
  ];
}

/**
 * Verify candidate credential against a student record safely and efficiently.
 * Supports:
 * 1. Direct password hash match (bcrypt or legacy MD5).
 * 2. Equivalent Date of Birth formats ONLY when the entered input actually matches one
 *    of the student's DOB formats (O(1) string check first — prevents 15x bcrypt CPU DoS).
 */
async function verifyStudentCredential(candidatePassword, student) {
  if (!candidatePassword || !student) return false;
  const cleanInput = String(candidatePassword).trim();
  if (!cleanInput) return false;

  // 1. Direct password match (handles custom passwords, bcrypt, or legacy MD5)
  if (student.password) {
    const isDirectMatch = await comparePassword(cleanInput, student.password);
    if (isDirectMatch) return true;
  }

  // 2. Date of Birth format normalization (only runs bcrypt if input IS a valid DOB string)
  if (student.date_of_birth) {
    const variations = getDobVariations(student.date_of_birth);
    const cleanNoDelim = cleanInput.replace(/[\/\-\s.]/g, '');
    const inputMatchesDob = variations.some(
      (v) => cleanInput === v || cleanNoDelim === v.replace(/[\/\-\s.]/g, '')
    );

    if (inputMatchesDob) {
      if (!student.password) {
        return true;
      }
      for (const v of variations) {
        if (await comparePassword(v, student.password)) {
          return true;
        }
      }
    }
  }

  return false;
}

class StudentAuthController {
  static _parseRememberMe(body = {}) {
    const raw = body?.rememberMe ?? body?.remember_me;
    return raw === true || raw === 'true' || raw === 1 || raw === '1';
  }

  static _isWebClient(req) {
    if (!req) return false;
    const headerVal = String(req.headers?.['x-client-type'] || '').trim().toLowerCase();
    const bodyVal = String(req.body?.clientType || req.body?.client_type || '').trim().toLowerCase();
    return headerVal === 'web' || bodyVal === 'web';
  }

  static _getBaseCookieOptions() {
    return {
      httpOnly: true,
      secure: config.nodeEnv === 'production',
      sameSite: config.nodeEnv === 'production' ? 'none' : 'lax',
    };
  }

  static _clearStudentCookies(res) {
    const refreshCookieName = config.refreshToken?.studentCookieName || 'growvidya_student_refresh';
    const refreshCookiePath = config.refreshToken?.cookiePath || '/api';
    const baseOpts = StudentAuthController._getBaseCookieOptions();

    res.clearCookie('growvidya_student_session', { ...baseOpts, path: '/' });
    res.clearCookie(refreshCookieName, { ...baseOpts, path: refreshCookiePath });
  }

  static _formatSafeStudent(student) {
    const { password: _, passcode: __, otp: ___, ...safeStudent } = student;
    const derivedFullName =
      safeStudent.full_name ||
      `${safeStudent.first_name || ''} ${safeStudent.last_name || ''}`.trim() ||
      safeStudent.name ||
      '';
    safeStudent.full_name = derivedFullName;
    safeStudent.fullName = derivedFullName;
    safeStudent.admissionNumber = safeStudent.admission_number || safeStudent.roll_number || '';
    return safeStudent;
  }

  /**
   * Lookup ALL active student matches by Email Address or Admission Number,
   * optionally scoped by school_code or school_id (prevents multi-tenant collisions).
   */
  static async _findStudentsByEmailOrId(rawIdent, schoolFilter = null) {
    const cleanIdent = String(rawIdent || '').trim();
    if (!cleanIdent) return [];
    let sql = `SELECT 
        s.*,
        cm.class_name,
        sec.section_name,
        sch.school_name,
        sch.school_code,
        sch.school_logo
       FROM student_master s
       LEFT JOIN class_master cm ON s.class = cm.id
       LEFT JOIN section_master sec ON s.section = sec.id
       LEFT JOIN school_master sch ON s.school_id = sch.id
       WHERE (
         s.admission_number = ? OR 
         s.email_address = ?
       ) AND s.status = 1`;
    const params = [cleanIdent, cleanIdent];
    if (schoolFilter) {
      const numericId = Number(schoolFilter);
      if (Number.isInteger(numericId) && numericId > 0) {
        sql += ` AND s.school_id = ?`;
        params.push(numericId);
      } else {
        sql += ` AND UPPER(sch.school_code) = ?`;
        params.push(String(schoolFilter).trim().toUpperCase());
      }
    }
    sql += ` ORDER BY s.id DESC LIMIT 10`;
    const [students] = await pool.query(sql, params);
    return students || [];
  }

  static async _findStudentByEmailOrId(rawIdent, schoolFilter = null) {
    const students = await StudentAuthController._findStudentsByEmailOrId(rawIdent, schoolFilter);
    return students.length > 0 ? students[0] : null;
  }
  /**
   * Helper to issue session for Student Portal (Web: 15m JWT + 30d/1d rotating refresh cookie)
   * or Student App (Mobile: legacy long-lived Bearer token).
   */
  static async _issueSession(student, res, message = 'Student login successful.', options = {}) {
    const { rememberMe = false, req = null, isWebClient = undefined } = options || {};
    if (!student.school_id) {
      return ApiResponse.error(res, 'Account configuration error: No school associated with this student account.', null, 400);
    }

    const [sRows] = await pool.query('SELECT status FROM school_master WHERE id = ? LIMIT 1', [student.school_id]);
    if (sRows.length > 0 && Number(sRows[0].status) !== 1) {
      return ApiResponse.error(res, 'Your school account has been marked inactive by the Super Admin. Login is disabled until reactivated.', null, 403);
    }
    const SubscriptionModel = require('../models/subscription.model');
    const sub = await SubscriptionModel.getSchoolSubscription(student.school_id);
    if (sub && (sub.status === 'suspended' || sub.liveStatus === 'suspended')) {
      return ApiResponse.error(res, 'Your school subscription has been marked inactive / suspended by the Super Admin. Login is disabled until reactivated.', null, 403);
    }
    if (sub && (sub.liveStatus === 'pending' || (sub.status === 'pending' && !sub.isTrial))) {
      return ApiResponse.error(res, 'School portal services are awaiting initial activation. Please contact your School Administration.', null, 403);
    }

    const tokenPayload = {
      userId: student.id,
      studentId: student.id,
      schoolId: Number(student.school_id),
      branchId: student.branch_id || null,
      branch_id: student.branch_id || null,
      schoolName: student.school_name || null,
      schoolLogo: student.school_logo || null,
      email: student.email_address,
      admissionNumber: student.admission_number,
      classId: student.class,
      sectionId: student.section,
      className: student.class_name,
      sectionName: student.section_name,
      firstName: student.first_name,
      lastName: student.last_name,
      fullName: `${student.first_name || ''} ${student.last_name || ''}`.trim(),
      roleName: 'Student',
      portalType: 'StudentPortal',
    };

    const safeStudent = StudentAuthController._formatSafeStudent(student);
    const schoolSummary = {
      id: student.school_id,
      name: student.school_name || null,
      logo: student.school_logo || null,
    };

    const webSession =
      isWebClient !== undefined ? Boolean(isWebClient) : StudentAuthController._isWebClient(req);

    if (!webSession) {
      const token = generateToken(tokenPayload);
      return ApiResponse.success(res, message, {
        authType: 'bearer_token',
        student: safeStudent,
        token,
        school: schoolSummary,
      });
    }

    const refreshRecord = await RefreshTokenModel.createToken({
      portalType: 'StudentPortal',
      userId: Number(student.id),
      schoolId: Number(student.school_id),
      rememberMe: Boolean(rememberMe),
      req,
    });

    const accessSeconds = resolveAccessTokenSeconds(refreshRecord.lifetimeSeconds);
    const token = generateAccessToken(
      { ...tokenPayload, sid: refreshRecord.familyId },
      { maxRemainingSeconds: refreshRecord.lifetimeSeconds }
    );

    const baseCookieOpts = StudentAuthController._getBaseCookieOptions();
    const refreshCookieName = config.refreshToken?.studentCookieName || 'growvidya_student_refresh';

    res.cookie('growvidya_student_session', token, {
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
      portalType: 'StudentPortal',
      student: safeStudent,
      token,
      expiresIn: accessSeconds,
      rememberMe: refreshRecord.rememberMe,
      sessionExpiresAt: refreshRecord.expiresAt.toISOString(),
      school: schoolSummary,
    });
  }

  /**
   * Student Login (Password-based fallback — accepts Email or Student ID / Admission Number)
   */
  static async login(req, res, next) {
    try {
      const emailOrAdmNo = req.body.email || req.body.admission_number || req.body.student_id || req.body.identifier || req.body.login;
      const { password } = req.body;

      if (!emailOrAdmNo || !String(emailOrAdmNo).trim() || !password) {
        return ApiResponse.error(res, 'Email address or Student ID (Admission No.) and password are required.', null, 400);
      }

      const cleanIdent = String(emailOrAdmNo).trim();
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const candidates = await StudentAuthController._findStudentsByEmailOrId(cleanIdent, schoolFilter);
      if (candidates.length === 0) {
        return ApiResponse.error(res, 'Student account not found with this Email or Student ID, or is inactive.', null, 401);
      }

      // Test password across all matching active accounts so multi-tenant Admission No. collisions never lock out a school
      const matchedStudents = [];
      for (const candidate of candidates) {
        if (await verifyStudentCredential(password, candidate)) {
          matchedStudents.push(candidate);
        }
      }

      if (matchedStudents.length > 1) {
        return ApiResponse.error(
          res,
          'Multiple student accounts match these credentials across schools. Please select your school.',
          {
            code: 'MULTIPLE_SCHOOLS_FOUND',
            schools: matchedStudents.map((s) => ({
              schoolId: s.school_id,
              schoolCode: s.school_code || null,
              schoolName: s.school_name || '',
            })),
          },
          409
        );
      }

      if (matchedStudents.length === 0) {
        return ApiResponse.error(res, 'Invalid credentials. Please check your password or Date of Birth.', null, 401);
      }

      const student = matchedStudents[0];
      if (isLegacyMd5Hash(student.password)) {
        hashPassword(String(password).trim())
          .then((bcryptHash) =>
            pool.query('UPDATE student_master SET password = ? WHERE id = ?', [bcryptHash, student.id])
          )
          .catch(() => {});
      }

      return await StudentAuthController._issueSession(student, res, 'Student login successful.', {
        rememberMe: StudentAuthController._parseRememberMe(req.body),
        req,
      });
    } catch (error) {
      console.error('Error in StudentAuthController.login:', error);
      next(error);
    }
  }

  /**
   * Request 6-digit Passcode for Student Login (accepts Email or Student ID / Admission Number)
   */
  static async requestPasscode(req, res, next) {
    try {
      const emailOrAdmNo = req.body.email || req.body.admission_number || req.body.student_id || req.body.identifier || req.body.login;

      if (!emailOrAdmNo || !String(emailOrAdmNo).trim()) {
        return ApiResponse.error(res, 'Email address or Student ID (Admission No.) is required.', null, 400);
      }

      const cleanIdent = String(emailOrAdmNo).trim();
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const candidates = await StudentAuthController._findStudentsByEmailOrId(cleanIdent, schoolFilter);
      if (candidates.length === 0) {
        return ApiResponse.error(res, 'Student account not found with this Email or Student ID, or is inactive.', null, 404);
      }
      if (candidates.length > 1) {
        return ApiResponse.error(
          res,
          'Multiple student accounts match this ID/email across schools. Please select your school.',
          {
            code: 'MULTIPLE_SCHOOLS_FOUND',
            schools: candidates.map((s) => ({
              schoolId: s.school_id,
              schoolCode: s.school_code || null,
              schoolName: s.school_name || '',
            })),
          },
          409
        );
      }
      const student = candidates[0];

      const targetEmail = String(student.email_address || '').trim();
      if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
        return ApiResponse.error(
          res,
          `No email address is registered for Student ID "${student.admission_number || cleanIdent}". Please contact your School Administrator to link an email address to your profile, or sign in using your password.`,
          { emailMissing: true, identifier: cleanIdent },
          400
        );
      }

      const passcode = PasscodeService.generatePasscode();
      const expiresInMinutes = 10;

      await PasscodeService.storePasscode('student_master', student.id, passcode, expiresInMinutes, 'login');
      const studentName = [student.first_name, student.last_name].filter(Boolean).join(' ');

      try {
        await PasscodeService.sendOtpEmail({
          toEmail: targetEmail,
          toName: studentName,
          otpCode: passcode,
          portalName: StudentAuthController._isWebClient(req) ? 'Student Portal' : 'Student App',
          expiresInMinutes,
        });
      } catch (emailErr) {
        console.error('[StudentAuth.requestPasscode] Email dispatch failed:', emailErr);
        await PasscodeService.clearPasscode('student_master', student.id).catch(() => {});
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
      console.error('Error in StudentAuthController.requestPasscode:', error);
      next(error);
    }
  }

  /**
   * Verify 6-digit Passcode for Student Login
   */
  static async verifyPasscode(req, res, next) {
    try {
      const emailOrAdmNo = req.body.email || req.body.admission_number || req.body.student_id || req.body.identifier || req.body.login;
      const passcode = req.body.passcode || req.body.otp || req.body.code;

      if (!emailOrAdmNo || !String(emailOrAdmNo).trim()) {
        return ApiResponse.error(res, 'Email address or Student ID (Admission No.) is required.', null, 400);
      }
      if (!passcode || !String(passcode).trim()) {
        return ApiResponse.error(res, '6-digit OTP is required.', null, 400);
      }

      const cleanIdent = String(emailOrAdmNo).trim();
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const student = await StudentAuthController._findStudentByEmailOrId(cleanIdent, schoolFilter);
      if (!student) {
        return ApiResponse.error(res, 'Student account not found or is inactive.', null, 401);
      }

      const verifyResult = await PasscodeService.verifyPasscode('student_master', student.id, passcode, 'login');

      if (!verifyResult.valid) {
        return ApiResponse.error(res, verifyResult.message, null, 401);
      }

      return await StudentAuthController._issueSession(student, res, 'Student login successful via OTP.', {
        rememberMe: StudentAuthController._parseRememberMe(req.body),
        req,
      });
    } catch (error) {
      console.error('Error in StudentAuthController.verifyPasscode:', error);
      next(error);
    }
  }

  /**
   * Step 1 of Forgot Password: Request 6-digit Password Reset OTP via Email (accepts Email or Student ID)
   */
  static async requestForgotPasswordOtp(req, res, next) {
    try {
      const emailOrAdmNo = req.body.email || req.body.admission_number || req.body.student_id || req.body.identifier || req.body.login;
      if (!emailOrAdmNo || !String(emailOrAdmNo).trim()) {
        return ApiResponse.error(res, 'Email address or Student ID (Admission No.) is required.', null, 400);
      }

      const cleanIdent = String(emailOrAdmNo).trim();
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const candidates = await StudentAuthController._findStudentsByEmailOrId(cleanIdent, schoolFilter);
      if (candidates.length === 0) {
        return ApiResponse.error(res, 'No active student account found with this Email or Student ID.', null, 404);
      }
      if (candidates.length > 1) {
        return ApiResponse.error(
          res,
          'Multiple student accounts match this ID/email across schools. Please select your school.',
          {
            code: 'MULTIPLE_SCHOOLS_FOUND',
            schools: candidates.map((s) => ({
              schoolId: s.school_id,
              schoolCode: s.school_code || null,
              schoolName: s.school_name || '',
            })),
          },
          409
        );
      }
      const student = candidates[0];

      const targetEmail = String(student.email_address || '').trim();
      if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
        return ApiResponse.error(
          res,
          `No email address is registered for Student ID "${student.admission_number || cleanIdent}". Please contact your School Administrator to reset your password or link an email address.`,
          { emailMissing: true, identifier: cleanIdent },
          400
        );
      }

      const otpCode = PasscodeService.generatePasscode();
      const expiresInMinutes = 10;

      await PasscodeService.storePasscode('student_master', student.id, otpCode, expiresInMinutes, 'forgot_password');
      const studentName = [student.first_name, student.last_name].filter(Boolean).join(' ');

      try {
        await PasscodeService.sendForgotPasswordOtpEmail({
          toEmail: targetEmail,
          toName: studentName,
          otpCode,
          portalName: StudentAuthController._isWebClient(req) ? 'Student Portal' : 'Student App',
          expiresInMinutes,
        });
      } catch (emailErr) {
        console.error('[StudentAuth.requestForgotPasswordOtp] Email dispatch failed:', emailErr);
        await PasscodeService.clearPasscode('student_master', student.id).catch(() => {});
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
      const emailOrAdmNo = req.body.email || req.body.admission_number || req.body.student_id || req.body.identifier || req.body.login;
      const otpCode = req.body.otp || req.body.passcode || req.body.code;

      if (!emailOrAdmNo || !String(emailOrAdmNo).trim()) {
        return ApiResponse.error(res, 'Email address or Student ID (Admission No.) is required.', null, 400);
      }
      if (!otpCode || !String(otpCode).trim()) {
        return ApiResponse.error(res, '6-digit OTP is required.', null, 400);
      }

      const cleanIdent = String(emailOrAdmNo).trim();
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const student = await StudentAuthController._findStudentByEmailOrId(cleanIdent, schoolFilter);
      if (!student) {
        return ApiResponse.error(res, 'Student account not found or inactive.', null, 404);
      }

      const verifyResult = await PasscodeService.verifyPasscode('student_master', student.id, otpCode, 'forgot_password');
      if (!verifyResult.valid) {
        return ApiResponse.error(res, verifyResult.message, null, 401);
      }

      const resetToken = PasscodeService.issuePasswordResetToken({
        userId: student.id,
        portalType: 'StudentPortal',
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

      const tokenVerify = PasscodeService.verifyPasswordResetToken(resetToken, 'StudentPortal');
      if (!tokenVerify.valid) {
        return ApiResponse.error(res, tokenVerify.message, null, 401);
      }

      if (!candidatePassword || candidatePassword.length < 6) {
        return ApiResponse.error(res, 'New password must be at least 6 characters long.', null, 400);
      }
      if (confirmPassword !== undefined && String(confirmPassword).trim() !== candidatePassword) {
        return ApiResponse.error(res, 'New password and confirm password do not match.', null, 400);
      }

      const studentId = Number(tokenVerify.payload.userId);
      const [rows] = await pool.query('SELECT id FROM student_master WHERE id = ? AND status = 1 LIMIT 1', [studentId]);
      if (!rows || rows.length === 0) {
        return ApiResponse.error(res, 'Student account not found or inactive.', null, 404);
      }

      const hashedPwd = await hashPassword(candidatePassword);
      await pool.query(
        'UPDATE student_master SET password = ?, otp = NULL, otp_expires_at = NULL WHERE id = ? AND status = 1',
        [hashedPwd, studentId]
      );
      PasscodeService.consumePasswordResetToken(tokenVerify.payload);
      SessionRevocationService.revokeUserSessions('StudentPortal', studentId);
      await RefreshTokenModel.revokeAllForUser('StudentPortal', studentId).catch(() => {});

      return ApiResponse.success(res, 'Your password has been reset successfully. Please sign in with your new password.');
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Current Authenticated Student
   */
  static async getMe(req, res, next) {
    try {
      const studentId = req.user?.studentId || req.user?.userId || req.user?.id;
      const schoolId = req.user?.schoolId || req.user?.school_id;

      if (!studentId || !schoolId) {
        return ApiResponse.error(res, 'Not authenticated as a student.', null, 401);
      }

      const StudentModel = require('../models/student.model');
      const resolved = await resolveActiveStudentRecord(
        studentId,
        schoolId,
        req.user?.admissionNumber || req.user?.admission_number || null
      );
      const activeId = resolved.status === 'active' && resolved.student ? resolved.student.id : studentId;
      const student = await StudentModel.getById(activeId, schoolId);

      if (!student || Number(student.status) !== 1) {
        return ApiResponse.error(res, 'Student account not found or is inactive.', null, 401);
      }

      const safeStudent = StudentAuthController._formatSafeStudent(student);

      return ApiResponse.success(res, 'Student session verified.', {
        student: safeStudent,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Silent Session Refresh Controller (Web)
   * Rotates the HttpOnly `growvidya_student_refresh` cookie and issues a fresh short-lived access JWT.
   */
  static async refresh(req, res, next) {
    try {
      const refreshCookieName = config.refreshToken?.studentCookieName || 'growvidya_student_refresh';
      const rawRefreshToken =
        req.cookies?.[refreshCookieName] ||
        req.signedCookies?.[refreshCookieName] ||
        req.body?.refreshToken ||
        null;

      if (!rawRefreshToken) {
        StudentAuthController._clearStudentCookies(res);
        return ApiResponse.error(res, 'Session expired. Please sign in again.', { code: 'REFRESH_MISSING' }, 401);
      }

      const rotated = await RefreshTokenModel.rotateToken(rawRefreshToken, 'StudentPortal', { req });
      if (!rotated.valid) {
        if (rotated.reason === 'concurrent_rotation') {
          return ApiResponse.error(
            res,
            'Session was just refreshed in another request.',
            { code: 'REFRESH_CONCURRENT' },
            409
          );
        }
        if (rotated.familyId) {
          SessionRevocationService.revokeSessionFamily(rotated.familyId);
        }
        StudentAuthController._clearStudentCookies(res);
        return ApiResponse.error(
          res,
          'Your student session has expired or been revoked. Please sign in again.',
          { code: rotated.reason === 'reuse_detected' ? 'REFRESH_REUSE_DETECTED' : 'REFRESH_INVALID' },
          401
        );
      }

      const [rows] = await pool.query(
        `SELECT
            s.*,
            cm.class_name,
            sec.section_name,
            sch.school_name,
            sch.school_code,
            sch.school_logo
         FROM student_master s
         LEFT JOIN class_master cm ON s.class = cm.id
         LEFT JOIN section_master sec ON s.section = sec.id
         LEFT JOIN school_master sch ON s.school_id = sch.id
         WHERE s.id = ?
         LIMIT 1`,
        [rotated.userId]
      );

      let student = rows && rows.length > 0 ? rows[0] : null;
      if (student && Number(student.status) !== 1 && student.school_id) {
        const resolved = await resolveActiveStudentRecord(
          student.id,
          student.school_id,
          student.admission_number || null
        );
        if (resolved.status === 'active' && resolved.student) {
          const [activeRows] = await pool.query(
            `SELECT
                s.*,
                cm.class_name,
                sec.section_name,
                sch.school_name,
                sch.school_code,
                sch.school_logo
             FROM student_master s
             LEFT JOIN class_master cm ON s.class = cm.id
             LEFT JOIN section_master sec ON s.section = sec.id
             LEFT JOIN school_master sch ON s.school_id = sch.id
             WHERE s.id = ?
             LIMIT 1`,
            [resolved.student.id]
          );
          student = activeRows && activeRows.length > 0 ? activeRows[0] : null;
        }
      }

      if (!student || Number(student.status) !== 1 || !student.school_id) {
        await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
        SessionRevocationService.revokeSessionFamily(rotated.familyId);
        StudentAuthController._clearStudentCookies(res);
        return ApiResponse.error(res, 'Student account not found or is inactive.', null, 401);
      }

      const [sRows] = await pool.query('SELECT status FROM school_master WHERE id = ? LIMIT 1', [student.school_id]);
      if (sRows.length > 0 && Number(sRows[0].status) !== 1) {
        await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
        SessionRevocationService.revokeSessionFamily(rotated.familyId);
        StudentAuthController._clearStudentCookies(res);
        return ApiResponse.error(
          res,
          'Your school account has been marked inactive by the Super Admin.',
          null,
          403
        );
      }

      const SubscriptionModel = require('../models/subscription.model');
      const sub = await SubscriptionModel.getSchoolSubscription(student.school_id);
      if (sub && (sub.status === 'suspended' || sub.liveStatus === 'suspended')) {
        await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
        SessionRevocationService.revokeSessionFamily(rotated.familyId);
        StudentAuthController._clearStudentCookies(res);
        return ApiResponse.error(res, 'Your school subscription has been suspended.', null, 403);
      }
      if (sub && (sub.liveStatus === 'pending' || (sub.status === 'pending' && !sub.isTrial))) {
        await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
        SessionRevocationService.revokeSessionFamily(rotated.familyId);
        StudentAuthController._clearStudentCookies(res);
        return ApiResponse.error(res, 'School portal services are awaiting initial activation.', null, 403);
      }

      const tokenPayload = {
        userId: student.id,
        studentId: student.id,
        schoolId: Number(student.school_id),
        branchId: student.branch_id || null,
        branch_id: student.branch_id || null,
        schoolName: student.school_name || null,
        schoolLogo: student.school_logo || null,
        email: student.email_address,
        admissionNumber: student.admission_number,
        classId: student.class,
        sectionId: student.section,
        className: student.class_name,
        sectionName: student.section_name,
        firstName: student.first_name,
        lastName: student.last_name,
        fullName: `${student.first_name || ''} ${student.last_name || ''}`.trim(),
        roleName: 'Student',
        portalType: 'StudentPortal',
        sid: rotated.familyId,
      };

      const accessSeconds = resolveAccessTokenSeconds(rotated.remainingSeconds);
      const token = generateAccessToken(tokenPayload, {
        maxRemainingSeconds: rotated.remainingSeconds,
      });

      const baseCookieOpts = StudentAuthController._getBaseCookieOptions();
      res.cookie('growvidya_student_session', token, {
        ...baseCookieOpts,
        maxAge: accessSeconds * 1000,
        path: '/',
      });
      res.cookie(refreshCookieName, rotated.rawToken, {
        ...baseCookieOpts,
        maxAge: rotated.remainingMs,
        path: config.refreshToken?.cookiePath || '/api',
      });

      return ApiResponse.success(res, 'Student session refreshed successfully.', {
        token,
        expiresIn: accessSeconds,
        rememberMe: rotated.rememberMe,
        sessionExpiresAt: rotated.expiresAt.toISOString(),
        student: StudentAuthController._formatSafeStudent(student),
        school: {
          id: student.school_id,
          name: student.school_name || null,
          logo: student.school_logo || null,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Student Logout
   * Invalidates persisted refresh token family + active access token `sid` and clears all cookies.
   */
  static async logout(req, res) {
    try {
      const refreshCookieName = config.refreshToken?.studentCookieName || 'growvidya_student_refresh';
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
          req.cookies?.growvidya_student_session ||
          req.signedCookies?.growvidya_student_session ||
          null;
      }

      const decodedAccess = accessToken ? verifyToken(accessToken) || decodeTokenUnsafe(accessToken) : null;
      const accessSid = decodedAccess?.sid || null;
      const accessExp = decodedAccess?.exp || null;

      let revokedFamilyId = null;
      if (rawRefreshToken) {
        const revokeRes = await RefreshTokenModel.revokeByRawToken(rawRefreshToken, 'StudentPortal').catch(() => ({}));
        revokedFamilyId = revokeRes?.familyId || null;
      }

      if (revokedFamilyId) {
        SessionRevocationService.revokeSessionFamily(revokedFamilyId, accessExp);
      }

      if (accessSid && accessSid !== revokedFamilyId) {
        await RefreshTokenModel.revokeFamily(accessSid).catch(() => {});
        SessionRevocationService.revokeSessionFamily(accessSid, accessExp);
      }

      StudentAuthController._clearStudentCookies(res);

      return ApiResponse.success(res, 'Student logged out successfully. Session and refresh token invalidated.');
    } catch (error) {
      StudentAuthController._clearStudentCookies(res);
      return ApiResponse.error(res, 'Failed to logout cleanly.', error.message, 500);
    }
  }

  /**
   * Request 6-digit Email OTP for Student Change Password
   * POST /api/student/auth/change-password/request-otp
   */
  static async requestChangePasswordOtp(req, res, next) {
    try {
      const studentId = req.user?.studentId || req.user?.userId || req.user?.id;
      const schoolId = req.user?.schoolId || req.user?.school_id;

      if (!studentId || !schoolId) {
        return ApiResponse.error(res, 'Authentication required: session or school ID missing.', null, 401);
      }

      const oldPassword = req.body.oldPassword || req.body.currentPassword || req.body.cur_pass || req.body.current_password;
      const newPassword = req.body.newPassword || req.body.new_password || req.body.new_pass;

      if (!oldPassword || !String(oldPassword).trim()) {
        return ApiResponse.error(res, 'Current password is required to set a new password.', null, 400);
      }

      if (!newPassword || String(newPassword).trim().length < 4) {
        return ApiResponse.error(res, 'New password must be at least 4 characters.', null, 400);
      }

      const [rows] = await pool.query(
        `SELECT id, first_name, last_name, email_address, password, passcode, date_of_birth, admission_number, primary_contact_number 
         FROM student_master 
         WHERE id = ? AND (school_id = ? OR ? IS NULL) 
         LIMIT 1`,
        [studentId, schoolId, schoolId]
      );

      const student = rows && rows.length > 0 ? rows[0] : null;
      if (!student) {
        return ApiResponse.error(res, 'Student account not found.', null, 404);
      }

      const isValid = await verifyStudentCredential(oldPassword, student);
      if (!isValid) {
        return ApiResponse.error(res, 'Current password does not match.', null, 400);
      }

      const targetEmail = String(student.email_address || '').trim();
      if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
        return ApiResponse.error(
          res,
          'No email address is linked to your Student profile. Please contact your school administrator to register your email address before changing your password.',
          { emailMissing: true },
          400
        );
      }

      const otpCode = PasscodeService.generatePasscode();
      await PasscodeService.storePasscode('student_master', studentId, otpCode, 10, 'change_password');

      const fullName =
        [student.first_name, student.last_name].filter(Boolean).join(' ').trim() || 'Student';

      try {
        await PasscodeService.sendActionOtpEmail({
          toEmail: targetEmail,
          toName: fullName,
          otpCode,
          actionTitle: 'Student Password Change Verification',
          actionWarning: 'Use this one-time passcode to confirm changing your Student App password.',
          expiresInMinutes: 10,
        });
      } catch (emailErr) {
        console.error('[StudentAuth.requestChangePasswordOtp] Email dispatch failed:', emailErr);
        await PasscodeService.clearPasscode('student_master', studentId);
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
   * Change Student Password
   */
  static async changePassword(req, res, next) {
    try {
      const studentId = req.user?.studentId || req.user?.userId || req.user?.id;
      const schoolId = req.user?.schoolId || req.user?.school_id;

      if (!studentId || !schoolId) {
        return ApiResponse.error(res, 'Authentication required: session or school ID missing.', null, 401);
      }
      const oldPassword = req.body.oldPassword || req.body.currentPassword || req.body.cur_pass || req.body.current_password;
      const newPassword = req.body.newPassword || req.body.new_password || req.body.new_pass;
      const otp = String(req.body.otp || '').trim();

      if (!otp) {
        return ApiResponse.error(res, 'A 6-digit email verification OTP is required to confirm changing your password.', null, 400);
      }

      if (!newPassword || String(newPassword).trim().length < 4) {
        return ApiResponse.error(res, 'New password must be at least 4 characters.', null, 400);
      }

      if (!oldPassword || !String(oldPassword).trim()) {
        return ApiResponse.error(res, 'Current password is required to set a new password.', null, 400);
      }

      const [rows] = await pool.query(
        `SELECT id, password, passcode, date_of_birth, admission_number, primary_contact_number 
         FROM student_master 
         WHERE id = ? AND (school_id = ? OR ? IS NULL) 
         LIMIT 1`,
        [studentId, schoolId, schoolId]
      );

      const student = rows && rows.length > 0 ? rows[0] : null;
      if (!student) {
        return ApiResponse.error(res, 'Student account not found.', null, 404);
      }

      const isValid = await verifyStudentCredential(oldPassword, student);
      if (!isValid) {
        return ApiResponse.error(res, 'Current password does not match.', null, 400);
      }

      const verification = await PasscodeService.verifyPasscode('student_master', studentId, otp, 'change_password');
      if (!verification.valid) {
        return ApiResponse.error(res, verification.message || verification.reason || 'Invalid or expired OTP.', null, 400);
      }

      const hashed = await hashPassword(String(newPassword).trim());
      await pool.query(
        `UPDATE student_master SET password = ? WHERE id = ? AND (school_id = ? OR ? IS NULL)`,
        [hashed, studentId, schoolId, schoolId]
      );
      await RefreshTokenModel.revokeAllForUser('StudentPortal', studentId, {
        exceptFamilyId: req.user?.sid || null,
      }).catch(() => {});

      return ApiResponse.success(res, 'Password changed successfully.');
    } catch (error) {
      next(error);
    }
  }
}

module.exports = StudentAuthController;
