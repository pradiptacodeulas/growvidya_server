const AdminUserModel = require('../models/adminUser.model');
const StaffModel = require('../models/staff.model');
const PermissionModel = require('../models/permission.model');
const SubscriptionModel = require('../models/subscription.model');
const { pool } = require('../config/db.config');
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
const PasscodeService = require('../services/passcode.service');
const SessionRevocationService = require('../services/sessionRevocation.service');
const RefreshTokenModel = require('../models/refreshToken.model');

class AdminAuthController {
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

  static _clearAdminCookies(res) {
    const cookieName = config.cookie?.name || 'growvidya_session';
    const refreshCookieName = config.refreshToken?.adminCookieName || 'growvidya_admin_refresh';
    const refreshCookiePath = config.refreshToken?.cookiePath || '/api';
    const baseOpts = AdminAuthController._getBaseCookieOptions();

    res.clearCookie('growvidya_admin_session', { ...baseOpts, path: '/' });
    res.clearCookie(cookieName, { ...baseOpts, path: '/' });
    res.clearCookie(refreshCookieName, { ...baseOpts, path: refreshCookiePath });
  }

  static _buildAdminUserPayload(user, { adminType, isSuperAdmin, roleName, sub, permissions }) {
    return {
      id: user.id,
      staff_code: user.staff_code || null,
      staffCode: user.staff_code || null,
      status: user.status,
      schoolId: user.school_id,
      schoolName: user.school_name || '',
      schoolLogo: user.school_logo || null,
      registrationType: user.registration_type || 'single',
      branchId: user.branch_id || null,
      branch_id: user.branch_id || null,
      branchName: user.branch_name || null,
      branchCode: user.branch_code || null,
      firstName: user.first_name,
      lastName: user.last_name,
      email: user.email,
      phone: user.phone,
      picture: user.picture,
      roleId: user.role_id,
      roleName,
      adminType: adminType,
      admin_type: adminType,
      isSuperAdmin: Boolean(isSuperAdmin),
      isTrial: Boolean(sub?.isTrial),
      isExpired: Boolean(sub?.isExpired),
      subscription: sub,
      permissions,
    };
  }

  /**
   * Helper to issue hybrid session cookie & JWT token for Admin / Staff.
   * Web sessions receive a short-lived access JWT (15m) + rotating HttpOnly refresh token
   * (30d when rememberMe=true, 1d when rememberMe=false).
   * Mobile /staff-app/auth/* callers pass legacyLongLived=true to keep single-token Bearer compatibility.
   */
  static async _issueAdminSession(user, res, message = 'Admin authentication successful.', options = {}) {
    const { rememberMe = false, req = null, legacyLongLived = false } = options || {};
    const adminType = Number(user.admin_type);
    const isSuperAdmin = adminType === 1;
    const roleName = isSuperAdmin ? 'Super Admin' : (user.role_name || null);
    const registrationType = String(user.registration_type || 'single').toLowerCase();

    if (!isSuperAdmin) {
      if (registrationType === 'multiple' && !user.branch_id) {
        return ApiResponse.error(
          res,
          'Your staff account is not assigned to an active campus branch. Please contact your Super Admin.',
          null,
          403
        );
      }
      if (user.branch_id && user.branch_status !== undefined && user.branch_status !== null && Number(user.branch_status) !== 1) {
        return ApiResponse.error(
          res,
          'Your assigned campus branch is currently inactive. Please contact your Super Admin.',
          null,
          403
        );
      }
    }

    const permissions = isSuperAdmin ? {} : await PermissionModel.getUserPermissionMap(user.role_id);
    const sub = await SubscriptionModel.getSchoolSubscription(user.school_id);

    if (!isSuperAdmin) {
      if (sub && (sub.liveStatus === 'pending' || (sub.status === 'pending' && !sub.isTrial))) {
        return ApiResponse.error(
          res,
          `Your subscription plan "${sub.plan_name}" is currently awaiting review and approval by the Super Admin. You will be able to log in once your subscription is approved and activated.`,
          {
            subscription_id: sub.subscription_id,
            plan_name: sub.plan_name,
            status: 'pending',
            is_pending: true,
            is_trial: false,
          },
          403
        );
      }

      if (sub && (sub.status === 'suspended' || sub.liveStatus === 'suspended')) {
        return ApiResponse.error(
          res,
          `Your school subscription for "${sub.plan_name}" has been marked inactive / suspended by the Super Admin. You cannot log in until your account is reactivated.`,
          {
            subscription_id: sub.subscription_id,
            plan_name: sub.plan_name,
            status: 'suspended',
            is_suspended: true,
          },
          403
        );
      }
    }

    const tokenPayload = {
      userId: user.id,
      schoolId: user.school_id,
      branchId: user.branch_id || null,
      branchName: user.branch_name || null,
      branchCode: user.branch_code || null,
      schoolName: user.school_name,
      schoolLogo: user.school_logo,
      registrationType: user.registration_type || 'single',
      email: user.email,
      roleId: user.role_id,
      adminType: adminType,
      isSuperAdmin: Boolean(isSuperAdmin),
      roleName,
      portalType: 'AdminPortal',
    };

    const baseCookieOpts = AdminAuthController._getBaseCookieOptions();
    const cookieName = config.cookie?.name || 'growvidya_session';
    const userPayload = AdminAuthController._buildAdminUserPayload(user, {
      adminType,
      isSuperAdmin,
      roleName,
      sub,
      permissions,
    });

    if (legacyLongLived) {
      const token = generateToken(tokenPayload);
      const legacyCookieOptions = {
        ...baseCookieOpts,
        maxAge: config.cookie?.maxAge || 30 * 24 * 60 * 60 * 1000,
        path: '/',
      };
      res.cookie('growvidya_admin_session', token, legacyCookieOptions);
      res.cookie(cookieName, token, legacyCookieOptions);

      return ApiResponse.success(res, message, {
        authType: 'hybrid (session + token)',
        accountType: 'admin',
        portalType: 'AdminPortal',
        token,
        user: userPayload,
      });
    }

    const refreshRecord = await RefreshTokenModel.createToken({
      portalType: 'AdminPortal',
      userId: user.id,
      schoolId: user.school_id,
      rememberMe: Boolean(rememberMe),
      req,
    });

    const accessSeconds = resolveAccessTokenSeconds(refreshRecord.lifetimeSeconds);
    const token = generateAccessToken(
      { ...tokenPayload, sid: refreshRecord.familyId },
      { maxRemainingSeconds: refreshRecord.lifetimeSeconds }
    );

    const sessionCookieOptions = {
      ...baseCookieOpts,
      maxAge: accessSeconds * 1000,
      path: '/',
    };
    const refreshCookieName = config.refreshToken?.adminCookieName || 'growvidya_admin_refresh';
    const refreshCookieOptions = {
      ...baseCookieOpts,
      maxAge: refreshRecord.maxAgeMs,
      path: config.refreshToken?.cookiePath || '/api',
    };

    res.cookie('growvidya_admin_session', token, sessionCookieOptions);
    res.cookie(cookieName, token, sessionCookieOptions);
    res.cookie(refreshCookieName, refreshRecord.rawToken, refreshCookieOptions);

    return ApiResponse.success(res, message, {
      authType: 'hybrid (session + rotating refresh token)',
      accountType: 'admin',
      portalType: 'AdminPortal',
      token,
      expiresIn: accessSeconds,
      rememberMe: refreshRecord.rememberMe,
      sessionExpiresAt: refreshRecord.expiresAt.toISOString(),
      user: userPayload,
    });
  }

  /**
   * Validate Email OR non-phone Staff ID / staff_code Identifier for School Admin / Staff.
   * Phone number login remains explicitly disabled.
   */
  static _validateAdminIdentifier(rawInput) {
    const cleanIdent = String(rawInput || '').trim();
    if (!cleanIdent) {
      return { valid: false, message: 'Email address or Staff ID is required.' };
    }
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanIdent);
    if (isEmail) {
      return { valid: true, identifier: cleanIdent, email: cleanIdent, isEmail: true };
    }
    if (/^[+]?[\d\s\-()]{7,15}$/.test(cleanIdent)) {
      return {
        valid: false,
        message: 'Phone number login is not supported. Please enter your registered email address or Staff ID.',
      };
    }
    if (cleanIdent.includes('@')) {
      return {
        valid: false,
        message: 'Please enter a valid registered email address or Staff ID.',
      };
    }
    return { valid: true, identifier: cleanIdent, email: cleanIdent, isEmail: false };
  }

  /**
   * Validate Email-Only Identifier for School Admin / Staff
   */
  static _validateAdminEmail(rawInput) {
    const cleanEmail = String(rawInput || '').trim();
    if (!cleanEmail) {
      return { valid: false, message: 'Email address is required.' };
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return {
        valid: false,
        message: 'Please enter a valid registered email address. Phone number login is not supported.',
      };
    }
    return { valid: true, email: cleanEmail };
  }

  /**
   * Request 6-digit OTP for School Admin / Staff Login (accepts Email or Staff ID / staff_code)
   */
  static async requestOtp(req, res, next) {
    try {
      const rawIdentifier = req.body.email || req.body.identifier || req.body.staff_code || req.body.login;
      const identCheck = AdminAuthController._validateAdminIdentifier(rawIdentifier);
      if (!identCheck.valid) {
        return ApiResponse.error(res, identCheck.message, null, 400);
      }

      const cleanIdent = identCheck.identifier;
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const candidates = await AdminUserModel.findAllByLoginIdentifier(cleanIdent, schoolFilter);
      if (candidates.length === 0) {
        return ApiResponse.error(res, 'Admin or staff account not found with this Email Address or Staff ID.', null, 404);
      }
      const activeCandidates = candidates.filter((c) => Number(c.status) === 1);
      if (activeCandidates.length > 1) {
        return ApiResponse.error(
          res,
          'Multiple school accounts exist for this identifier. Please select your school.',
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
      const user = activeCandidates[0] || candidates[0];

      if (Number(user.status) !== 1) {
        return ApiResponse.error(
          res,
          'Your account has been deactivated / marked inactive. Please contact your administrator.',
          null,
          403
        );
      }

      if (user.school_status !== undefined && user.school_status !== null && Number(user.school_status) !== 1) {
        return ApiResponse.error(
          res,
          'Your school account has been marked inactive by the Super Admin. Please contact support.',
          null,
          403
        );
      }

      const adminType = Number(user.admin_type);
      const isSuperAdmin = adminType === 1;
      const isAdmin = isSuperAdmin || adminType === 2 || Boolean(user.role_id);

      if (!isAdmin) {
        return ApiResponse.error(res, 'Access denied. Account does not have administrative privileges.', null, 403);
      }

      const sub = await SubscriptionModel.getSchoolSubscription(user.school_id);
      if (!isSuperAdmin) {
        if (sub && (sub.liveStatus === 'pending' || (sub.status === 'pending' && !sub.isTrial))) {
          return ApiResponse.error(
            res,
            `Your subscription plan "${sub.plan_name}" is currently awaiting review and approval by the Super Admin. You will be able to log in once your subscription is approved and activated.`,
            {
              subscription_id: sub.subscription_id,
              plan_name: sub.plan_name,
              status: 'pending',
              is_pending: true,
              is_trial: false,
            },
            403
          );
        }

        if (sub && (sub.status === 'suspended' || sub.liveStatus === 'suspended')) {
          return ApiResponse.error(
            res,
            `Your school subscription for "${sub.plan_name}" has been marked inactive / suspended by the Super Admin. You cannot log in until your account is reactivated.`,
            {
              subscription_id: sub.subscription_id,
              plan_name: sub.plan_name,
              status: 'suspended',
              is_suspended: true,
            },
            403
          );
        }
      }

      const targetEmail = String(user.email || '').trim();
      if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
        return ApiResponse.error(
          res,
          'No valid email address is registered for this account to receive the OTP. Please contact your School Administrator or sign in using your password.',
          { emailMissing: true, identifier: cleanIdent },
          400
        );
      }

      const otpCode = PasscodeService.generatePasscode();
      const expiresInMinutes = 10;

      await PasscodeService.storePasscode('user_master', user.id, otpCode, expiresInMinutes, 'login');
      const adminName = [user.first_name, user.last_name].filter(Boolean).join(' ');

      try {
        await PasscodeService.sendOtpEmail({
          toEmail: targetEmail,
          toName: adminName,
          otpCode,
          portalName: isSuperAdmin ? 'School Admin Portal' : 'Staff Portal',
          expiresInMinutes,
        });
      } catch (emailErr) {
        console.error('[AdminAuth.requestOtp] Email dispatch failed:', emailErr);
        await PasscodeService.clearPasscode('user_master', user.id).catch(() => {});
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
   * Verify 6-digit OTP for School Admin / Staff Login
   */
  static async verifyOtp(req, res, next) {
    try {
      const rawIdentifier = req.body.email || req.body.identifier || req.body.staff_code || req.body.login;
      const otpCode = req.body.otp || req.body.passcode || req.body.code;

      const identCheck = AdminAuthController._validateAdminIdentifier(rawIdentifier);
      if (!identCheck.valid) {
        return ApiResponse.error(res, identCheck.message, null, 400);
      }
      if (!otpCode || !String(otpCode).trim()) {
        return ApiResponse.error(res, '6-digit OTP is required.', null, 400);
      }

      const cleanIdent = identCheck.identifier;
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const candidates = await AdminUserModel.findAllByLoginIdentifier(cleanIdent, schoolFilter);
      const user = candidates.find((c) => Number(c.status) === 1) || candidates[0] || null;

      if (!user) {
        return ApiResponse.error(res, 'Admin account not found.', null, 401);
      }

      if (Number(user.status) !== 1) {
        return ApiResponse.error(
          res,
          'Your account has been deactivated / marked inactive. Please contact your administrator.',
          null,
          403
        );
      }

      if (user.school_status !== undefined && user.school_status !== null && Number(user.school_status) !== 1) {
        return ApiResponse.error(
          res,
          'Your school account has been marked inactive by the Super Admin. Please contact support.',
          null,
          403
        );
      }

      const adminType = Number(user.admin_type);
      const isSuperAdmin = adminType === 1;
      const isAdmin = isSuperAdmin || adminType === 2 || Boolean(user.role_id);

      if (!isAdmin) {
        return ApiResponse.error(res, 'Access denied. Account does not have administrative privileges.', null, 403);
      }

      const verifyResult = await PasscodeService.verifyPasscode('user_master', user.id, otpCode, 'login');
      if (!verifyResult.valid) {
        return ApiResponse.error(res, verifyResult.message, null, 401);
      }

      return await AdminAuthController._issueAdminSession(
        user,
        res,
        isSuperAdmin
          ? 'Admin authenticated successfully via OTP.'
          : 'Staff authenticated successfully via OTP.',
        {
          rememberMe: AdminAuthController._parseRememberMe(req.body),
          req,
          legacyLongLived: Boolean(req._legacyLongLivedSession),
        }
      );
    } catch (error) {
      next(error);
    }
  }

  /**
   * Step 1 of Forgot Password: Request 6-digit Password Reset OTP via Email (accepts Email or Staff ID / staff_code)
   */
  static async requestForgotPasswordOtp(req, res, next) {
    try {
      const rawIdentifier = req.body.email || req.body.identifier || req.body.staff_code || req.body.login;
      const identCheck = AdminAuthController._validateAdminIdentifier(rawIdentifier);
      if (!identCheck.valid) {
        return ApiResponse.error(res, identCheck.message, null, 400);
      }

      const cleanIdent = identCheck.identifier;
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const candidates = await AdminUserModel.findAllByLoginIdentifier(cleanIdent, schoolFilter);

      if (candidates.length === 0) {
        return ApiResponse.error(res, 'No admin or staff account found with this Email Address or Staff ID.', null, 404);
      }

      const activeCandidates = candidates.filter((c) => Number(c.status) === 1);
      if (activeCandidates.length > 1) {
        return ApiResponse.error(
          res,
          'Multiple school accounts exist for this identifier. Please select your school.',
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
      const user = activeCandidates[0] || candidates[0];

      if (Number(user.status) !== 1) {
        return ApiResponse.error(
          res,
          'Your account has been deactivated / marked inactive. Please contact your administrator.',
          null,
          403
        );
      }

      if (user.school_status !== undefined && user.school_status !== null && Number(user.school_status) !== 1) {
        return ApiResponse.error(
          res,
          'Your school account has been marked inactive by the Super Admin. Please contact support.',
          null,
          403
        );
      }

      const adminType = Number(user.admin_type);
      const isSuperAdmin = adminType === 1;
      const isAdmin = isSuperAdmin || adminType === 2 || Boolean(user.role_id);
      if (!isAdmin) {
        return ApiResponse.error(res, 'Access denied. Account does not have administrative privileges.', null, 403);
      }

      const targetEmail = String(user.email || '').trim();
      if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
        return ApiResponse.error(
          res,
          'No valid email address is registered for this account to receive the password reset OTP. Please contact your School Administrator.',
          { emailMissing: true, identifier: cleanIdent },
          400
        );
      }

      const otpCode = PasscodeService.generatePasscode();
      const expiresInMinutes = 10;

      await PasscodeService.storePasscode('user_master', user.id, otpCode, expiresInMinutes, 'forgot_password');
      const adminName = [user.first_name, user.last_name].filter(Boolean).join(' ');

      try {
        await PasscodeService.sendForgotPasswordOtpEmail({
          toEmail: targetEmail,
          toName: adminName,
          otpCode,
          portalName: isSuperAdmin ? 'School Admin Portal' : 'Staff Portal',
          expiresInMinutes,
        });
      } catch (emailErr) {
        console.error('[AdminAuth.requestForgotPasswordOtp] Email dispatch failed:', emailErr);
        await PasscodeService.clearPasscode('user_master', user.id).catch(() => {});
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
      const rawIdentifier = req.body.email || req.body.identifier || req.body.staff_code || req.body.login;
      const otpCode = req.body.otp || req.body.passcode || req.body.code;

      const identCheck = AdminAuthController._validateAdminIdentifier(rawIdentifier);
      if (!identCheck.valid) {
        return ApiResponse.error(res, identCheck.message, null, 400);
      }
      if (!otpCode || !String(otpCode).trim()) {
        return ApiResponse.error(res, '6-digit OTP is required.', null, 400);
      }

      const cleanIdent = identCheck.identifier;
      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const candidates = await AdminUserModel.findAllByLoginIdentifier(cleanIdent, schoolFilter);
      const user = candidates.find((c) => Number(c.status) === 1) || candidates[0] || null;

      if (!user || Number(user.status) !== 1) {
        return ApiResponse.error(res, 'Admin account not found or inactive.', null, 404);
      }

      const verifyResult = await PasscodeService.verifyPasscode('user_master', user.id, otpCode, 'forgot_password');
      if (!verifyResult.valid) {
        return ApiResponse.error(res, verifyResult.message, null, 401);
      }

      const resetToken = PasscodeService.issuePasswordResetToken({
        userId: user.id,
        portalType: 'AdminPortal',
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

      const tokenVerify = PasscodeService.verifyPasswordResetToken(resetToken, 'AdminPortal');
      if (!tokenVerify.valid) {
        return ApiResponse.error(res, tokenVerify.message, null, 401);
      }

      if (!candidatePassword || candidatePassword.length < 6) {
        return ApiResponse.error(res, 'New password must be at least 6 characters long.', null, 400);
      }
      if (confirmPassword !== undefined && String(confirmPassword).trim() !== candidatePassword) {
        return ApiResponse.error(res, 'New password and confirm password do not match.', null, 400);
      }

      const userId = Number(tokenVerify.payload.userId);
      const user = await AdminUserModel.findById(userId);
      if (!user) {
        return ApiResponse.error(res, 'Admin account not found or inactive.', null, 404);
      }

      const hashedPwd = await hashPassword(candidatePassword);
      await pool.execute(
        'UPDATE user_master SET password = ?, otp = NULL, otp_expires_at = NULL WHERE id = ? AND status = 1',
        [hashedPwd, userId]
      );
      PasscodeService.consumePasswordResetToken(tokenVerify.payload);
      SessionRevocationService.revokeUserSessions('AdminPortal', userId);
      await RefreshTokenModel.revokeAllForUser('AdminPortal', userId).catch(() => {});

      return ApiResponse.success(res, 'Your password has been reset successfully. Please sign in with your new password.');
    } catch (error) {
      next(error);
    }
  }

  /**
   * Admin Login Controller
   * Hybrid Authentication:
   * - Web: Issues secure HTTP-Only session cookies
   * - Mobile / API: Returns Bearer JWT token in response body
   */
  static async login(req, res, next) {
    try {
      const rawIdentifier = req.body.email || req.body.identifier || req.body.staff_code || req.body.login;
      const { password } = req.body;

      if (!rawIdentifier || !password) {
        return ApiResponse.error(res, 'Email address or Staff ID and password are required.', null, 400);
      }

      const identCheck = AdminAuthController._validateAdminIdentifier(rawIdentifier);
      if (!identCheck.valid) {
        return ApiResponse.error(res, identCheck.message, null, 400);
      }

      const schoolFilter = req.body.school_code || req.body.schoolCode || req.body.school_id || req.body.schoolId || null;
      const candidates = await AdminUserModel.findAllByLoginIdentifier(identCheck.identifier, schoolFilter);

      if (candidates.length === 0) {
        return ApiResponse.error(res, 'Invalid credentials. User not found or inactive.', null, 401);
      }

      let matchedInactiveUser = null;
      const matchedActiveUsers = [];
      for (const candidate of candidates) {
        if (candidate.password && (await comparePassword(password, candidate.password))) {
          if (Number(candidate.status) === 1) {
            matchedActiveUsers.push(candidate);
          } else if (!matchedInactiveUser) {
            matchedInactiveUser = candidate;
          }
        }
      }

      if (matchedActiveUsers.length > 1) {
        return ApiResponse.error(
          res,
          'Multiple school accounts match these credentials. Please select your school.',
          {
            code: 'MULTIPLE_SCHOOLS_FOUND',
            schools: matchedActiveUsers.map((c) => ({
              schoolId: c.school_id,
              schoolCode: c.school_code || null,
              schoolName: c.school_name || '',
            })),
          },
          409
        );
      }

      const user = matchedActiveUsers[0] || matchedInactiveUser || (candidates.length === 1 ? candidates[0] : null);
      if (!user) {
        return ApiResponse.error(res, 'Invalid credentials. Incorrect password.', null, 401);
      }

      if (Number(user.status) !== 1) {
        return ApiResponse.error(
          res,
          'Your account has been deactivated / marked inactive. Please contact your administrator.',
          null,
          403
        );
      }

      if (user.school_status !== undefined && user.school_status !== null && Number(user.school_status) !== 1) {
        return ApiResponse.error(
          res,
          'Your school account has been marked inactive by the Super Admin. Please contact support.',
          null,
          403
        );
      }

      // Verify admin role access:
      // admin_type: 1 = Super Admin, 2 = Staff
      const adminType = Number(user.admin_type);
      const isSuperAdmin = adminType === 1;
      const isAdmin = isSuperAdmin || adminType === 2 || Boolean(user.role_id);

      if (!isAdmin) {
        return ApiResponse.error(res, 'Access denied. Account does not have administrative privileges.', null, 403);
      }

      if (matchedActiveUsers.length === 0) {
        return ApiResponse.error(res, 'Invalid credentials. Incorrect password.', null, 401);
      }

      // Transparently upgrade legacy MD5 password hash to bcrypt upon successful login
      if (isLegacyMd5Hash(user.password)) {
        hashPassword(password)
          .then((bcryptHash) =>
            pool.execute('UPDATE user_master SET password = ? WHERE id = ?', [bcryptHash, user.id])
          )
          .catch(() => {});
      }

      return await AdminAuthController._issueAdminSession(
        user,
        res,
        isSuperAdmin ? 'Admin authentication successful.' : 'Staff authentication successful.',
        {
          rememberMe: AdminAuthController._parseRememberMe(req.body),
          req,
          legacyLongLived: Boolean(req._legacyLongLivedSession),
        }
      );
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Current Admin Profile
   * Works for both Session Cookie and Bearer Token clients
   */
  static async getProfile(req, res, next) {
    try {
      if (req.user.portalType && req.user.portalType !== 'AdminPortal') {
        return ApiResponse.error(res, 'Access denied. Not an administrative session.', null, 401);
      }
      if (req.user.roleName === 'Teacher' || req.user.roleName === 'Parent') {
        return ApiResponse.error(res, 'Access denied. Not an administrative session.', null, 401);
      }

      const userId = req.user.userId;
      const user = await AdminUserModel.findById(userId);

      if (!user) {
        return ApiResponse.error(res, 'Admin profile not found.', null, 404);
      }

      if (Number(user.status) !== 1) {
        return ApiResponse.error(res, 'Your account has been marked inactive.', null, 403);
      }

      if (user.school_status !== undefined && user.school_status !== null && Number(user.school_status) !== 1) {
        return ApiResponse.error(res, 'Your school account has been marked inactive by the Super Admin.', null, 403);
      }

      const adminType = Number(user.admin_type);
      const isSuperAdmin = adminType === 1;
      const roleName = isSuperAdmin ? 'Super Admin' : (user.role_name || null);
      const permissions = isSuperAdmin ? {} : await PermissionModel.getUserPermissionMap(user.role_id);
      const sub = await SubscriptionModel.getSchoolSubscription(user.school_id);

      if (!isSuperAdmin) {
        if (sub && (sub.liveStatus === 'pending' || (sub.status === 'pending' && !sub.isTrial))) {
          return ApiResponse.error(
            res,
            `Your subscription plan "${sub.plan_name}" is currently awaiting review and approval by the Super Admin.`,
            {
              subscription_id: sub.subscription_id,
              plan_name: sub.plan_name,
              status: 'pending',
              is_pending: true,
              is_trial: false,
            },
            403
          );
        }

        if (sub && (sub.status === 'suspended' || sub.liveStatus === 'suspended')) {
          return ApiResponse.error(
            res,
            `Your school subscription for "${sub.plan_name}" has been marked inactive / suspended by the Super Admin.`,
            {
              subscription_id: sub.subscription_id,
              plan_name: sub.plan_name,
              status: 'suspended',
              is_suspended: true,
            },
            403
          );
        }
      }

      return ApiResponse.success(res, 'Admin profile fetched successfully.', {
        authSource: req.authSource || 'authenticated',
        user: {
          id: user.id,
          schoolId: user.school_id,
          schoolName: user.school_name || '',
          schoolLogo: user.school_logo || null,
          registrationType: user.registration_type || 'single',
          branchId: user.branch_id || null,
          branch_id: user.branch_id || null,
          branchName: user.branch_name || null,
          branchCode: user.branch_code || null,
          firstName: user.first_name,
          lastName: user.last_name,
          email: user.email,
          phone: user.phone,
          picture: user.picture,
          roleId: user.role_id,
          roleName,
          adminType: adminType,
          admin_type: adminType,
          isSuperAdmin: Boolean(isSuperAdmin),
          isTrial: Boolean(sub?.isTrial),
          isExpired: Boolean(sub?.isExpired),
          subscription: sub,
          permissions,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Full Admin Profile Details (including address, bank, transport, hostel, documents)
   */
  static async getFullProfile(req, res, next) {
    try {
      const userId = req.user.userId;
      const user = await AdminUserModel.findById(userId);
      if (!user) {
        return ApiResponse.error(res, 'Admin profile not found.', null, 404);
      }

      const fullProfile = await StaffModel.getById(userId, user.school_id);
      if (!fullProfile) {
        return ApiResponse.error(res, 'Admin profile record not found.', null, 404);
      }

      return ApiResponse.success(res, 'Admin profile details fetched successfully.', {
        profile: {
          ...fullProfile,
          school_name: user.school_name || '',
          school_logo: user.school_logo || null,
          registration_type: user.registration_type || 'single',
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Request 6-digit Email OTP for Admin Password Change
   * POST /api/admin/auth/profile/request-otp
   */
  static async requestProfileOtp(req, res, next) {
    try {
      const userId = req.user.userId;
      const user = await AdminUserModel.findById(userId);
      if (!user) {
        return ApiResponse.error(res, 'Admin profile not found.', null, 404);
      }

      const data = req.body || {};
      const currentPassword = String(data.current_password || '');
      const candidateNewPassword = String(data.new_password || data.password || '').trim();

      if (!currentPassword) {
        return ApiResponse.error(res, 'Current password is required to change your password.', null, 400);
      }
      if (!candidateNewPassword || candidateNewPassword.length < 6) {
        return ApiResponse.error(res, 'New password must be at least 6 characters long.', null, 400);
      }

      const [pwdRows] = await pool.execute('SELECT password FROM user_master WHERE id = ? LIMIT 1', [userId]);
      const currentHash = pwdRows[0]?.password;
      if (!currentHash) {
        return ApiResponse.error(res, 'Unable to verify current password.', null, 400);
      }
      const isCurrentValid = await comparePassword(currentPassword, currentHash);
      if (!isCurrentValid) {
        return ApiResponse.error(res, 'Current password is incorrect.', null, 400);
      }

      const targetEmail = (user.email || '').trim();
      if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
        return ApiResponse.error(
          res,
          'No valid email address is linked to your profile. Please contact the administrator.',
          { emailMissing: true },
          400
        );
      }

      const otpCode = PasscodeService.generatePasscode();
      await PasscodeService.storePasscode('user_master', userId, otpCode, 10, 'change_password');

      const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ').trim() || 'Admin';
      try {
        await PasscodeService.sendActionOtpEmail({
          toEmail: targetEmail,
          toName: fullName,
          otpCode,
          actionTitle: 'Admin Password Change Verification',
          actionWarning: 'Use this one-time passcode to confirm changing your School Admin account password.',
          expiresInMinutes: 10,
        });
      } catch (emailErr) {
        console.error('[AdminAuth.requestProfileOtp] Email dispatch failed:', emailErr);
        await PasscodeService.clearPasscode('user_master', userId);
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
   * Step 1 of Admin Email Change: Send a 6-digit verification OTP to the NEW email address.
   * Does NOT update the email in the database until OTP verification succeeds.
   */
  static async requestEmailChangeOtp(req, res, next) {
    try {
      const userId = req.user.userId;
      const user = await AdminUserModel.findById(userId);
      if (!user) {
        return ApiResponse.error(res, 'Admin profile not found.', null, 404);
      }

      const rawNewEmail = req.body?.new_email ?? req.body?.newEmail ?? req.body?.email ?? '';
      const cleanNewEmail = String(rawNewEmail).trim();
      if (!cleanNewEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanNewEmail)) {
        return ApiResponse.error(res, 'Please enter a valid new email address.', null, 400);
      }

      const currentEmail = String(user.email || '').trim();
      if (currentEmail && cleanNewEmail.toLowerCase() === currentEmail.toLowerCase()) {
        return ApiResponse.error(
          res,
          'The new email address is the same as your current email address.',
          null,
          400
        );
      }

      const isDuplicate = await StaffModel.checkEmail(
        user.school_id,
        cleanNewEmail,
        userId,
        null
      );
      if (isDuplicate) {
        return ApiResponse.error(
          res,
          'A staff member or admin with this email address already exists.',
          null,
          409
        );
      }

      const otpCode = PasscodeService.generatePasscode();
      PasscodeService.storeEmailChangeOtp('user_master', userId, cleanNewEmail, otpCode, 10);

      const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ').trim() || 'Admin';
      try {
        await PasscodeService.sendActionOtpEmail({
          toEmail: cleanNewEmail,
          toName: fullName,
          otpCode,
          actionTitle: 'Admin Email Address Change Verification',
          actionWarning: `Use this one-time passcode to verify ownership of ${cleanNewEmail} and confirm changing your School Admin account email address.`,
          expiresInMinutes: 10,
        });
      } catch (emailErr) {
        console.error('[AdminAuth.requestEmailChangeOtp] Email dispatch failed:', emailErr);
        PasscodeService.clearEmailChangeOtp('user_master', userId);
        return ApiResponse.error(
          res,
          'Unable to send verification OTP to the new email address at the moment. Please try again shortly.',
          null,
          502
        );
      }

      const maskedEmail = PasscodeService.maskIdentifier(cleanNewEmail);
      return ApiResponse.success(
        res,
        `A 6-digit verification OTP has been sent to ${maskedEmail}.`,
        {
          maskedEmail,
          newEmail: cleanNewEmail,
          expiresInMinutes: 10,
        }
      );
    } catch (error) {
      next(error);
    }
  }

  /**
   * Step 2 of Admin Email Change: Verify the 6-digit OTP sent to the NEW email address
   * and issue a single-use verification token required by PUT /profile to persist the new email.
   */
  static async verifyEmailChangeOtp(req, res, next) {
    try {
      const userId = req.user.userId;
      const user = await AdminUserModel.findById(userId);
      if (!user) {
        return ApiResponse.error(res, 'Admin profile not found.', null, 404);
      }

      const rawNewEmail = req.body?.new_email ?? req.body?.newEmail ?? req.body?.email ?? '';
      const cleanNewEmail = String(rawNewEmail).trim();
      const otpCode = String(req.body?.otp ?? req.body?.code ?? '').trim();

      if (!cleanNewEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanNewEmail)) {
        return ApiResponse.error(res, 'Please enter a valid new email address.', null, 400);
      }
      if (!otpCode || otpCode.length !== 6 || !/^\d{6}$/.test(otpCode)) {
        return ApiResponse.error(res, 'Please enter a valid 6-digit verification OTP.', null, 400);
      }

      const verification = PasscodeService.verifyEmailChangeOtp(
        'user_master',
        userId,
        cleanNewEmail,
        otpCode
      );
      if (!verification.valid) {
        return ApiResponse.error(res, verification.message || 'Invalid or expired OTP.', null, 400);
      }

      const isDuplicate = await StaffModel.checkEmail(
        user.school_id,
        cleanNewEmail,
        userId,
        null
      );
      if (isDuplicate) {
        return ApiResponse.error(
          res,
          'A staff member or admin with this email address already exists.',
          null,
          409
        );
      }

      const emailChangeToken = PasscodeService.issueEmailChangeToken({
        userId,
        portalType: 'AdminPortal',
        oldEmail: user.email || '',
        newEmail: cleanNewEmail,
      });

      return ApiResponse.success(
        res,
        'New email address verified successfully.',
        {
          verified: true,
          newEmail: cleanNewEmail,
          emailChangeToken,
          expiresInMinutes: 15,
        }
      );
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update Current Admin Profile (Self-Service)
   */
  static async updateProfile(req, res, next) {
    try {
      const userId = req.user.userId;
      const user = await AdminUserModel.findById(userId);
      if (!user) {
        return ApiResponse.error(res, 'Admin profile not found.', null, 404);
      }

      const data = req.body || {};

      if (data.gender !== undefined) {
        const parsedGender = Number(data.gender);
        if (!parsedGender || Number.isNaN(parsedGender)) {
          return ApiResponse.error(res, 'Gender is required.', null, 400);
        }
      }

      // Enforce mandatory OTP verification when changing email address (never save unverified new email)
      const currentEmail = String(user.email || '').trim();
      const hasEmailField = data.email !== undefined;
      const requestedEmail = hasEmailField ? String(data.email || '').trim() : currentEmail;

      if (hasEmailField && !requestedEmail) {
        return ApiResponse.error(res, 'Email address is required.', null, 400);
      }
      if (hasEmailField && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(requestedEmail)) {
        return ApiResponse.error(res, 'Please enter a valid email address.', null, 400);
      }

      const isEmailChanging =
        hasEmailField && requestedEmail.toLowerCase() !== currentEmail.toLowerCase();
      let verifiedEmailTokenPayload = null;

      if (isEmailChanging) {
        const isDuplicate = await StaffModel.checkEmail(
          user.school_id,
          requestedEmail,
          userId,
          null
        );
        if (isDuplicate) {
          return ApiResponse.error(
            res,
            'A staff member or admin with this email address already exists.',
            null,
            409
          );
        }

        const emailChangeToken = data.email_change_token || data.emailChangeToken || '';
        const directEmailOtp = String(data.email_otp || data.emailOtp || '').trim();

        if (emailChangeToken) {
          const tokenCheck = PasscodeService.verifyEmailChangeToken(emailChangeToken, {
            expectedPortalType: 'AdminPortal',
            expectedUserId: userId,
            expectedNewEmail: requestedEmail,
          });
          if (!tokenCheck.valid) {
            return ApiResponse.error(
              res,
              tokenCheck.message || 'Email verification failed. Please verify the OTP sent to your new email.',
              { emailVerificationRequired: true },
              400
            );
          }
          verifiedEmailTokenPayload = tokenCheck.payload;
        } else if (directEmailOtp) {
          const otpCheck = PasscodeService.verifyEmailChangeOtp(
            'user_master',
            userId,
            requestedEmail,
            directEmailOtp
          );
          if (!otpCheck.valid) {
            return ApiResponse.error(
              res,
              otpCheck.message || 'Invalid or expired email verification OTP.',
              { emailVerificationRequired: true },
              400
            );
          }
        } else {
          return ApiResponse.error(
            res,
            'Please verify the 6-digit OTP sent to your new email address before updating your email.',
            { emailVerificationRequired: true },
            400
          );
        }
      }

      // Handle password change if current_password or new_password is provided (requires 6-digit OTP)
      let passwordToUpdate = undefined;
      if (data.new_password || data.password) {
        const candidateNewPassword = String(data.new_password || data.password || '').trim();
        if (candidateNewPassword) {
          const otp = String(data.otp || '').trim();
          if (!otp) {
            return ApiResponse.error(
              res,
              'A 6-digit email verification OTP is required to change your password.',
              null,
              400
            );
          }
          if (candidateNewPassword.length < 6) {
            return ApiResponse.error(res, 'New password must be at least 6 characters long.', null, 400);
          }
          if (!data.current_password) {
            return ApiResponse.error(res, 'Current password is required to set a new password.', null, 400);
          }
          const [pwdRows] = await pool.execute('SELECT password FROM user_master WHERE id = ? LIMIT 1', [userId]);
          const currentHash = pwdRows[0]?.password;
          if (!currentHash) {
            return ApiResponse.error(res, 'Unable to verify current password.', null, 400);
          }
          const isCurrentValid = await comparePassword(String(data.current_password), currentHash);
          if (!isCurrentValid) {
            return ApiResponse.error(res, 'Current password is incorrect.', null, 400);
          }

          const verification = await PasscodeService.verifyPasscode('user_master', userId, otp, 'change_password');
          if (!verification.valid) {
            return ApiResponse.error(res, verification.message || verification.reason || 'Invalid or expired OTP.', null, 400);
          }

          passwordToUpdate = candidateNewPassword;
        }
      }

      // Prevent self-modification of role or account status; preserve current email unless verified
      const safeUpdatePayload = {
        ...data,
        email: isEmailChanging ? requestedEmail : currentEmail,
        role: user.role_id,
        status: user.status,
        branch_id: user.branch_id || null,
        password: passwordToUpdate,
      };

      const updatedProfile = await StaffModel.update(userId, user.school_id, safeUpdatePayload);
      if (!updatedProfile) {
        return ApiResponse.error(res, 'Failed to update admin profile.', null, 404);
      }

      if (verifiedEmailTokenPayload) {
        PasscodeService.consumeEmailChangeToken(verifiedEmailTokenPayload);
      }

      if (passwordToUpdate) {
        await RefreshTokenModel.revokeAllForUser('AdminPortal', userId, {
          exceptFamilyId: req.user?.sid || null,
        }).catch(() => {});
      }

      const refreshedUser = await AdminUserModel.findById(userId);
      const adminType = Number(refreshedUser.admin_type);
      const isSuperAdmin = adminType === 1;
      const roleName = isSuperAdmin ? 'Super Admin' : (refreshedUser.role_name || null);
      const permissions = isSuperAdmin ? {} : await PermissionModel.getUserPermissionMap(refreshedUser.role_id);
      const sub = await SubscriptionModel.getSchoolSubscription(refreshedUser.school_id);

      return ApiResponse.success(res, 'Profile updated successfully.', {
        profile: {
          ...updatedProfile,
          school_name: refreshedUser.school_name || '',
          school_logo: refreshedUser.school_logo || null,
          registration_type: refreshedUser.registration_type || 'single',
        },
        user: {
          id: refreshedUser.id,
          schoolId: refreshedUser.school_id,
          schoolName: refreshedUser.school_name || '',
          schoolLogo: refreshedUser.school_logo || null,
          registrationType: refreshedUser.registration_type || 'single',
          branchId: refreshedUser.branch_id || null,
          branch_id: refreshedUser.branch_id || null,
          branchName: refreshedUser.branch_name || null,
          branchCode: refreshedUser.branch_code || null,
          firstName: refreshedUser.first_name,
          lastName: refreshedUser.last_name,
          email: refreshedUser.email,
          phone: refreshedUser.phone,
          picture: refreshedUser.picture,
          roleId: refreshedUser.role_id,
          roleName,
          adminType: adminType,
          admin_type: adminType,
          isSuperAdmin: Boolean(isSuperAdmin),
          isTrial: Boolean(sub?.isTrial),
          isExpired: Boolean(sub?.isExpired),
          subscription: sub,
          permissions,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Refresh Admin / Staff Web Session
   * Rotates the HttpOnly refresh token while preserving the original 30d / 1d ceiling
   * and issues a fresh short-lived access JWT.
   */
  static async refresh(req, res, next) {
    try {
      const refreshCookieName = config.refreshToken?.adminCookieName || 'growvidya_admin_refresh';
      const rawRefreshToken =
        req.cookies?.[refreshCookieName] ||
        req.signedCookies?.[refreshCookieName] ||
        req.body?.refreshToken ||
        null;

      if (!rawRefreshToken) {
        AdminAuthController._clearAdminCookies(res);
        return ApiResponse.error(res, 'Session expired. Please sign in again.', { code: 'REFRESH_MISSING' }, 401);
      }

      const rotated = await RefreshTokenModel.rotateToken(rawRefreshToken, 'AdminPortal', { req });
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
        AdminAuthController._clearAdminCookies(res);
        return ApiResponse.error(
          res,
          'Your session has expired or been revoked. Please sign in again.',
          { code: rotated.reason === 'reuse_detected' ? 'REFRESH_REUSE_DETECTED' : 'REFRESH_INVALID' },
          401
        );
      }

      const user = await AdminUserModel.findById(rotated.userId);
      if (!user || Number(user.status) !== 1) {
        await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
        SessionRevocationService.revokeSessionFamily(rotated.familyId);
        AdminAuthController._clearAdminCookies(res);
        return ApiResponse.error(
          res,
          'Your account has been deactivated or removed. Please contact your administrator.',
          null,
          401
        );
      }

      if (user.school_status !== undefined && user.school_status !== null && Number(user.school_status) !== 1) {
        await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
        SessionRevocationService.revokeSessionFamily(rotated.familyId);
        AdminAuthController._clearAdminCookies(res);
        return ApiResponse.error(
          res,
          'Your school account has been marked inactive by the Super Admin.',
          null,
          403
        );
      }

      const adminType = Number(user.admin_type);
      const isSuperAdmin = adminType === 1;
      const roleName = isSuperAdmin ? 'Super Admin' : (user.role_name || null);
      const registrationType = String(user.registration_type || 'single').toLowerCase();

      if (!isSuperAdmin) {
        if (
          (registrationType === 'multiple' && !user.branch_id) ||
          (user.branch_id && user.branch_status !== undefined && user.branch_status !== null && Number(user.branch_status) !== 1)
        ) {
          await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
          SessionRevocationService.revokeSessionFamily(rotated.familyId);
          AdminAuthController._clearAdminCookies(res);
          return ApiResponse.error(
            res,
            'Your assigned campus branch is inactive or unassigned. Please contact your Super Admin.',
            null,
            403
          );
        }
      }

      const permissions = isSuperAdmin ? {} : await PermissionModel.getUserPermissionMap(user.role_id);
      const sub = await SubscriptionModel.getSchoolSubscription(user.school_id);

      if (!isSuperAdmin) {
        if (sub && (sub.liveStatus === 'pending' || (sub.status === 'pending' && !sub.isTrial))) {
          await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
          SessionRevocationService.revokeSessionFamily(rotated.familyId);
          AdminAuthController._clearAdminCookies(res);
          return ApiResponse.error(
            res,
            `Your subscription plan "${sub.plan_name}" is currently awaiting approval.`,
            { status: 'pending', is_pending: true },
            403
          );
        }
        if (sub && (sub.status === 'suspended' || sub.liveStatus === 'suspended')) {
          await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
          SessionRevocationService.revokeSessionFamily(rotated.familyId);
          AdminAuthController._clearAdminCookies(res);
          return ApiResponse.error(
            res,
            `Your school subscription for "${sub.plan_name}" has been suspended.`,
            { status: 'suspended', is_suspended: true },
            403
          );
        }
      }

      const tokenPayload = {
        userId: user.id,
        schoolId: user.school_id,
        branchId: user.branch_id || null,
        branchName: user.branch_name || null,
        branchCode: user.branch_code || null,
        schoolName: user.school_name,
        schoolLogo: user.school_logo,
        registrationType: user.registration_type || 'single',
        email: user.email,
        roleId: user.role_id,
        adminType: adminType,
        isSuperAdmin: Boolean(isSuperAdmin),
        roleName,
        portalType: 'AdminPortal',
        sid: rotated.familyId,
      };

      const accessSeconds = resolveAccessTokenSeconds(rotated.remainingSeconds);
      const token = generateAccessToken(tokenPayload, {
        maxRemainingSeconds: rotated.remainingSeconds,
      });

      const baseCookieOpts = AdminAuthController._getBaseCookieOptions();
      const cookieName = config.cookie?.name || 'growvidya_session';

      res.cookie('growvidya_admin_session', token, {
        ...baseCookieOpts,
        maxAge: accessSeconds * 1000,
        path: '/',
      });
      res.cookie(cookieName, token, {
        ...baseCookieOpts,
        maxAge: accessSeconds * 1000,
        path: '/',
      });
      res.cookie(refreshCookieName, rotated.rawToken, {
        ...baseCookieOpts,
        maxAge: rotated.remainingMs,
        path: config.refreshToken?.cookiePath || '/api',
      });

      return ApiResponse.success(res, 'Session refreshed successfully.', {
        token,
        expiresIn: accessSeconds,
        rememberMe: rotated.rememberMe,
        sessionExpiresAt: rotated.expiresAt.toISOString(),
        user: AdminAuthController._buildAdminUserPayload(user, {
          adminType,
          isSuperAdmin,
          roleName,
          sub,
          permissions,
        }),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Admin Logout Controller
   * Invalidates the persisted refresh token family + active access token `sid` and clears all cookies.
   */
  static async logout(req, res) {
    try {
      const refreshCookieName = config.refreshToken?.adminCookieName || 'growvidya_admin_refresh';
      const cookieName = config.cookie?.name || 'growvidya_session';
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
          req.cookies?.growvidya_admin_session ||
          req.signedCookies?.growvidya_admin_session ||
          req.cookies?.[cookieName] ||
          req.signedCookies?.[cookieName] ||
          null;
      }

      const decodedAccess = accessToken ? verifyToken(accessToken) || decodeTokenUnsafe(accessToken) : null;
      const accessSid = decodedAccess?.sid || null;
      const accessExp = decodedAccess?.exp || null;

      let revokedFamilyId = null;
      if (rawRefreshToken) {
        const revokeRes = await RefreshTokenModel.revokeByRawToken(rawRefreshToken, 'AdminPortal').catch(() => ({}));
        revokedFamilyId = revokeRes?.familyId || null;
      }

      if (revokedFamilyId) {
        SessionRevocationService.revokeSessionFamily(revokedFamilyId, accessExp);
      }

      if (accessSid && accessSid !== revokedFamilyId) {
        await RefreshTokenModel.revokeFamily(accessSid).catch(() => {});
        SessionRevocationService.revokeSessionFamily(accessSid, accessExp);
      }

      AdminAuthController._clearAdminCookies(res);

      return ApiResponse.success(res, 'Admin logged out successfully. Session and refresh token invalidated.');
    } catch (error) {
      AdminAuthController._clearAdminCookies(res);
      return ApiResponse.error(res, 'Failed to logout cleanly.', error.message, 500);
    }
  }
}

module.exports = AdminAuthController;

