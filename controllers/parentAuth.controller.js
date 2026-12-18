const ParentModel = require('../models/parent.model');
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

class ParentAuthController {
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

  static _clearParentCookies(res) {
    const refreshCookieName = config.refreshToken?.parentCookieName || 'growvidya_parent_refresh';
    const refreshCookiePath = config.refreshToken?.cookiePath || '/api';
    const baseOpts = ParentAuthController._getBaseCookieOptions();

    res.clearCookie('growvidya_parent_session', { ...baseOpts, path: '/' });
    res.clearCookie(refreshCookieName, { ...baseOpts, path: refreshCookiePath });
  }
  /**
   * Check whether a school's status and subscription permit Parent App access.
   */
  static async _checkSchoolAccessible(schoolId, knownSchoolStatus = null) {
    const numericSchoolId = Number(schoolId);
    if (!numericSchoolId) {
      return {
        accessible: false,
        reason: 'Account configuration error: No school associated with this parent profile.',
      };
    }

    let schoolStatus = knownSchoolStatus;
    if (schoolStatus === null || schoolStatus === undefined) {
      const [sRows] = await pool.query('SELECT status FROM school_master WHERE id = ? LIMIT 1', [numericSchoolId]);
      schoolStatus = sRows.length > 0 ? Number(sRows[0].status) : 0;
    }

    if (Number(schoolStatus) !== 1) {
      return {
        accessible: false,
        reason:
          'Your school account has been marked inactive by the Super Admin. Login is disabled until reactivated.',
      };
    }

    const SubscriptionModel = require('../models/subscription.model');
    const sub = await SubscriptionModel.getSchoolSubscription(numericSchoolId);
    if (sub && (sub.status === 'suspended' || sub.liveStatus === 'suspended')) {
      return {
        accessible: false,
        reason:
          'Your school subscription has been marked inactive / suspended by the Super Admin. Login is disabled until reactivated.',
      };
    }
    if (sub && (sub.liveStatus === 'pending' || (sub.status === 'pending' && !sub.isTrial))) {
      return {
        accessible: false,
        reason: 'School portal services are awaiting initial activation. Please contact your School Administration.',
      };
    }

    return { accessible: true, reason: null };
  }

  /**
   * Resolve all accessible school/branch parent_info profiles, schools[], and children[]
   * belonging to a global parent_master account.
   */
  static async _loadAccessibleContext(accountId) {
    const profiles = await ParentModel.getProfilesByAccountId(accountId);
    if (!profiles || profiles.length === 0) {
      return {
        profiles: [],
        accessibleProfiles: [],
        schools: [],
        children: [],
        blockedReasonsBySchool: new Map(),
        blockedReason: 'Your parent account is inactive or has no active school profiles. Please contact your school administrator.',
      };
    }

    const schoolCheckCache = new Map();
    const blockedReasonsBySchool = new Map();
    const accessibleProfiles = [];

    for (const profile of profiles) {
      const sId = Number(profile.school_id);
      if (!schoolCheckCache.has(sId)) {
        const check = await ParentAuthController._checkSchoolAccessible(sId, profile.school_status);
        schoolCheckCache.set(sId, check);
        if (!check.accessible) {
          blockedReasonsBySchool.set(sId, check.reason);
        }
      }
      if (schoolCheckCache.get(sId).accessible) {
        accessibleProfiles.push(profile);
      }
    }

    if (accessibleProfiles.length === 0) {
      const firstReason =
        blockedReasonsBySchool.values().next().value ||
        'Your school account is currently inactive. Please contact your school administrator.';
      return {
        profiles,
        accessibleProfiles: [],
        schools: [],
        children: [],
        blockedReasonsBySchool,
        blockedReason: firstReason,
      };
    }

    // Build distinct accessible schools[] list with their linked branches
    const schoolMap = new Map();
    for (const p of accessibleProfiles) {
      const sId = Number(p.school_id);
      if (!schoolMap.has(sId)) {
        schoolMap.set(sId, {
          schoolId: sId,
          schoolName: p.school_name || null,
          schoolCode: p.school_code || null,
          schoolLogo: p.school_logo || null,
          branches: [],
        });
      }
      if (p.branch_id) {
        const entry = schoolMap.get(sId);
        if (!entry.branches.some((b) => Number(b.branchId) === Number(p.branch_id))) {
          entry.branches.push({
            branchId: Number(p.branch_id),
            branchName: p.branch_name || null,
            branchCode: p.branch_code || null,
            profileId: Number(p.id),
          });
        }
      }
    }

    const accessibleProfileIds = accessibleProfiles.map((p) => Number(p.id));
    const children = await ParentModel.getChildrenByAccountId(accountId, accessibleProfileIds);

    // Ensure branches from linked children are also reflected on their parent school entry
    for (const c of children || []) {
      const sId = Number(c.school_id);
      if (!sId || !c.branch_id || !schoolMap.has(sId)) continue;
      const entry = schoolMap.get(sId);
      if (!entry.branches.some((b) => Number(b.branchId) === Number(c.branch_id))) {
        entry.branches.push({
          branchId: Number(c.branch_id),
          branchName: c.branch_name || null,
          branchCode: c.branch_code || null,
          profileId: Number(c.parent_profile_id || accessibleProfileIds[0]),
        });
      }
    }

    return {
      profiles,
      accessibleProfiles,
      schools: Array.from(schoolMap.values()),
      children,
      blockedReasonsBySchool,
      blockedReason: null,
    };
  }

  /**
   * Resolve the canonical (primary) parent_info row for a parent_master account.
   * Always pins to the earliest active parent_info row (ORDER BY p.id ASC) unless
   * a valid preferredPrimaryProfileId is already active on the account.
   */
  static _resolvePrimaryProfile(accessibleProfiles = [], preferredPrimaryProfileId = null) {
    if (!Array.isArray(accessibleProfiles) || accessibleProfiles.length === 0) return null;
    const preferredId = Number(preferredPrimaryProfileId) || null;
    if (preferredId) {
      const matched = accessibleProfiles.find((p) => Number(p.id) === preferredId);
      if (matched) return matched;
    }
    return accessibleProfiles[0];
  }

  /**
   * Resolve the tenant-scoped parent_info row for school-bound foreign keys (chat, push, auth checks).
   * In the primary profile's own school, always stays on primaryProfile; in another school,
   * selects the earliest active parent_info profile in that school.
   */
  static _resolveSchoolProfile(accessibleProfiles = [], targetSchoolId, primaryProfile = null) {
    const numericSchoolId = Number(targetSchoolId) || null;
    if (primaryProfile && numericSchoolId && Number(primaryProfile.school_id) === numericSchoolId) {
      return primaryProfile;
    }
    if (numericSchoolId && Array.isArray(accessibleProfiles)) {
      const inSchool = accessibleProfiles.find((p) => Number(p.school_id) === numericSchoolId);
      if (inSchool) return inSchool;
    }
    return primaryProfile || (Array.isArray(accessibleProfiles) ? accessibleProfiles[0] : null) || null;
  }

  static _resolveActiveSchool(schools = [], targetSchoolId, fallbackProfile = null, activeChild = null) {
    const numericSchoolId = Number(targetSchoolId) || Number(fallbackProfile?.school_id) || null;
    return (
      (Array.isArray(schools) && schools.find((s) => Number(s.schoolId) === numericSchoolId)) || {
        schoolId: numericSchoolId,
        schoolName: activeChild?.school_name || fallbackProfile?.school_name || null,
        schoolCode: activeChild?.school_code || fallbackProfile?.school_code || null,
        schoolLogo: activeChild?.school_logo || fallbackProfile?.school_logo || null,
      }
    );
  }

  static _buildProfileSummary(
    profile,
    accountEmail,
    { schoolProfile = null, activeSchool = null, activeChild = null } = {}
  ) {
    const contextProfile = schoolProfile || profile;
    const resolvedSchoolId =
      Number(activeSchool?.schoolId) ||
      Number(activeChild?.school_id) ||
      Number(contextProfile?.school_id) ||
      Number(profile.school_id);
    const sameSchoolAsPrimary = Number(profile.school_id) === resolvedSchoolId;
    const resolvedBranchId = activeChild?.branch_id
      ? Number(activeChild.branch_id)
      : contextProfile?.branch_id
      ? Number(contextProfile.branch_id)
      : sameSchoolAsPrimary && profile.branch_id
      ? Number(profile.branch_id)
      : null;

    return {
      id: Number(profile.id),
      schoolProfileId: Number(contextProfile?.id || profile.id),
      accountId: Number(profile.parent_account_id || profile.parent_id),
      firstName: profile.first_name || '',
      lastName: profile.last_name || '',
      name: `${profile.first_name || ''} ${profile.last_name || ''}`.trim(),
      email: accountEmail || profile.email || '',
      phone: profile.phone || null,
      occupation: profile.occupation || null,
      relation: profile.relation || null,
      picture: profile.picture || null,
      schoolId: resolvedSchoolId,
      schoolName:
        activeSchool?.schoolName ||
        activeChild?.school_name ||
        contextProfile?.school_name ||
        profile.school_name ||
        null,
      schoolCode:
        activeSchool?.schoolCode ||
        activeChild?.school_code ||
        contextProfile?.school_code ||
        profile.school_code ||
        null,
      schoolLogo:
        activeSchool?.schoolLogo ||
        activeChild?.school_logo ||
        contextProfile?.school_logo ||
        profile.school_logo ||
        null,
      branchId: resolvedBranchId,
      branchName:
        activeChild?.branch_name ||
        contextProfile?.branch_name ||
        (sameSchoolAsPrimary ? profile.branch_name : null) ||
        null,
    };
  }

  /**
   * Helper to issue session for Parent Portal (Web: 15m JWT + 30d/1d rotating refresh cookie)
   * or Parent App (Mobile: legacy long-lived Bearer token).
   */
  static async _issueSession(
    account,
    res,
    message = 'Parent authentication successful.',
    {
      preferredStudentId = null,
      preferredProfileId = null,
      rememberMe = false,
      req = null,
      isWebClient = undefined,
    } = {}
  ) {
    const context = await ParentAuthController._loadAccessibleContext(account.id);
    if (context.accessibleProfiles.length === 0) {
      return ApiResponse.error(res, context.blockedReason, null, 403);
    }

    const { accessibleProfiles, schools, children } = context;

    // Canonical parent identity always pins to the primary (earliest active) parent_info row
    const primaryProfile = ParentAuthController._resolvePrimaryProfile(
      accessibleProfiles,
      preferredProfileId
    );

    const activeChild =
      (preferredStudentId && children.find((c) => Number(c.id) === Number(preferredStudentId))) ||
      children.find(
        (c) => Number(c.parent_profile_id) === Number(primaryProfile.id) && Number(c.status) === 1
      ) ||
      children.find((c) => Number(c.parent_profile_id) === Number(primaryProfile.id)) ||
      children.find((c) => Number(c.status) === 1) ||
      (children.length > 0 ? children[0] : null);

    const targetSchoolId = Number(activeChild?.school_id || primaryProfile.school_id);
    const schoolProfile = ParentAuthController._resolveSchoolProfile(
      accessibleProfiles,
      targetSchoolId,
      primaryProfile
    );
    const activeSchool = ParentAuthController._resolveActiveSchool(
      schools,
      targetSchoolId,
      schoolProfile,
      activeChild
    );

    const resolvedBranchId = activeChild?.branch_id
      ? Number(activeChild.branch_id)
      : schoolProfile?.branch_id
      ? Number(schoolProfile.branch_id)
      : null;

    const tokenPayload = {
      parentAccountId: Number(account.id),
      primaryProfileId: Number(primaryProfile.id),
      userId: Number(schoolProfile.id),
      parentId: Number(schoolProfile.id),
      studentId: activeChild ? Number(activeChild.id) : null,
      branchId: resolvedBranchId,
      branch_id: resolvedBranchId,
      schoolId: targetSchoolId,
      schoolName: activeSchool.schoolName || null,
      schoolLogo: activeSchool.schoolLogo || null,
      email: account.email,
      phone: primaryProfile.phone || null,
      firstName: primaryProfile.first_name || '',
      lastName: primaryProfile.last_name || '',
      roleName: 'Parent',
      portalType: 'ParentPortal',
    };

    const profileSummary = ParentAuthController._buildProfileSummary(primaryProfile, account.email, {
      schoolProfile,
      activeSchool,
      activeChild,
    });
    const parentResponsePayload = {
      ...profileSummary,
      roleName: 'Parent',
      portalType: 'ParentPortal',
      schools,
      activeSchool,
      children,
      activeChild,
    };

    const webSession =
      isWebClient !== undefined ? Boolean(isWebClient) : ParentAuthController._isWebClient(req);

    if (!webSession) {
      const token = generateToken(tokenPayload);
      return ApiResponse.success(res, message, {
        authType: 'bearer_token',
        token,
        parent: parentResponsePayload,
      });
    }

    const refreshRecord = await RefreshTokenModel.createToken({
      portalType: 'ParentPortal',
      userId: Number(account.id),
      schoolId: targetSchoolId,
      activeStudentId: activeChild ? Number(activeChild.id) : null,
      rememberMe: Boolean(rememberMe),
      req,
    });

    const accessSeconds = resolveAccessTokenSeconds(refreshRecord.lifetimeSeconds);
    const token = generateAccessToken(
      { ...tokenPayload, sid: refreshRecord.familyId },
      { maxRemainingSeconds: refreshRecord.lifetimeSeconds }
    );

    const baseCookieOpts = ParentAuthController._getBaseCookieOptions();
    const refreshCookieName = config.refreshToken?.parentCookieName || 'growvidya_parent_refresh';

    res.cookie('growvidya_parent_session', token, {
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
      portalType: 'ParentPortal',
      token,
      expiresIn: accessSeconds,
      rememberMe: refreshRecord.rememberMe,
      sessionExpiresAt: refreshRecord.expiresAt.toISOString(),
      parent: parentResponsePayload,
    });
  }

  /**
   * Validate Email-Only Identifier for Parent App
   */
  static _validateParentEmail(rawInput) {
    const cleanEmail = String(rawInput || '').trim().toLowerCase();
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
   * Parent Login Controller (Email + Password against global parent_master)
   */
  static async login(req, res, next) {
    try {
      const rawIdentifier = req.body.email || req.body.identifier || req.body.login;
      const { password } = req.body;

      if (!rawIdentifier || !password) {
        return ApiResponse.error(res, 'Email address and password are required.', null, 400);
      }

      const emailCheck = ParentAuthController._validateParentEmail(rawIdentifier);
      if (!emailCheck.valid) {
        return ApiResponse.error(res, emailCheck.message, null, 400);
      }

      const account = await ParentModel.findAccountByEmail(emailCheck.email);
      if (!account) {
        return ApiResponse.error(res, 'Invalid credentials. Parent account not found or inactive.', null, 401);
      }

      // Zero default password policy: guide first-time parents to Email OTP setup
      if (!account.password || !String(account.password).trim()) {
        return ApiResponse.error(
          res,
          'Your password has not been set yet. Please sign in with Email OTP first to set your password.',
          { code: 'PASSWORD_NOT_SET' },
          403
        );
      }

      const isPasswordValid = await comparePassword(password, account.password);
      if (!isPasswordValid) {
        return ApiResponse.error(res, 'Invalid credentials. Incorrect password.', null, 401);
      }

      if (isLegacyMd5Hash(account.password)) {
        hashPassword(password)
          .then((bcryptHash) =>
            pool.query('UPDATE parent_master SET password = ? WHERE id = ?', [bcryptHash, account.id])
          )
          .catch(() => {});
      }

      return await ParentAuthController._issueSession(account, res, 'Parent authentication successful.', {
        rememberMe: ParentAuthController._parseRememberMe(req.body),
        req,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Request 6-digit OTP for Parent Login
   */
  static async requestPasscode(req, res, next) {
    try {
      const rawIdentifier = req.body.email || req.body.identifier || req.body.login;
      const emailCheck = ParentAuthController._validateParentEmail(rawIdentifier);
      if (!emailCheck.valid) {
        return ApiResponse.error(res, emailCheck.message, null, 400);
      }

      const cleanEmail = emailCheck.email;
      const account = await ParentModel.findAccountByEmail(cleanEmail);
      if (!account) {
        return ApiResponse.error(res, 'Parent account not found with this email address or is inactive.', null, 404);
      }

      const context = await ParentAuthController._loadAccessibleContext(account.id);
      if (context.accessibleProfiles.length === 0) {
        return ApiResponse.error(res, context.blockedReason, null, 403);
      }

      const targetEmail = String(account.email || '').trim();
      const firstProfile = context.accessibleProfiles[0];
      const parentName = [firstProfile?.first_name, firstProfile?.last_name].filter(Boolean).join(' ').trim();

      const passcode = PasscodeService.generatePasscode();
      const expiresInMinutes = 10;

      await PasscodeService.storePasscode('parent_master', account.id, passcode, expiresInMinutes, 'login');

      try {
        await PasscodeService.sendOtpEmail({
          toEmail: targetEmail,
          toName: parentName,
          otpCode: passcode,
          portalName: ParentAuthController._isWebClient(req) ? 'Parent Portal' : 'Parent App',
          expiresInMinutes,
        });
      } catch (emailErr) {
        console.error('[ParentAuth.requestPasscode] Email dispatch failed:', emailErr);
        await PasscodeService.clearPasscode('parent_master', account.id).catch(() => {});
        return ApiResponse.error(
          res,
          'Unable to send verification code at the moment. Please try again shortly.',
          null,
          502
        );
      }

      return ApiResponse.success(res, 'A 6-digit OTP has been sent to your registered email address.', {
        identifier: cleanEmail,
        maskedIdentifier: PasscodeService.maskIdentifier(targetEmail),
        expiresInMinutes,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Verify 6-digit OTP for Parent Login.
   * If the parent has not yet set a password (parent_master.password IS NULL), returns
   * { requiresPasswordSetup: true, setupToken, email } without issuing a full session.
   */
  static async verifyPasscode(req, res, next) {
    try {
      const rawIdentifier = req.body.email || req.body.identifier || req.body.login;
      const passcode = req.body.passcode || req.body.otp || req.body.code;

      const emailCheck = ParentAuthController._validateParentEmail(rawIdentifier);
      if (!emailCheck.valid) {
        return ApiResponse.error(res, emailCheck.message, null, 400);
      }
      if (!passcode || !String(passcode).trim()) {
        return ApiResponse.error(res, '6-digit OTP is required.', null, 400);
      }

      const account = await ParentModel.findAccountByEmail(emailCheck.email);
      if (!account) {
        return ApiResponse.error(res, 'Parent account not found or is inactive.', null, 401);
      }

      const context = await ParentAuthController._loadAccessibleContext(account.id);
      if (context.accessibleProfiles.length === 0) {
        return ApiResponse.error(res, context.blockedReason, null, 403);
      }

      const verifyResult = await PasscodeService.verifyPasscode('parent_master', account.id, passcode, 'login');
      if (!verifyResult.valid) {
        return ApiResponse.error(res, verifyResult.message, null, 401);
      }

      // First-time onboarding: require parent to set their own password before entering the app
      if (!account.password || !String(account.password).trim()) {
        const setupToken = PasscodeService.issueInitialPasswordToken({
          userId: account.id,
          portalType: 'ParentPortal',
          identifier: account.email,
        });

        return ApiResponse.success(
          res,
          'OTP verified. Please set a password to complete your first-time sign-in.',
          {
            requiresPasswordSetup: true,
            setupToken,
            email: account.email,
          }
        );
      }

      return await ParentAuthController._issueSession(account, res, 'Parent authenticated successfully via OTP.', {
        rememberMe: ParentAuthController._parseRememberMe(req.body),
        req,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Complete First-Time Password Setup right after OTP verification and issue a full session
   * POST /api/v1/parent/auth/set-initial-password
   */
  static async setInitialPassword(req, res, next) {
    try {
      const { setupToken, newPassword, confirmPassword, password } = req.body || {};
      const candidatePassword = String(newPassword || password || '').trim();

      const tokenVerify = PasscodeService.verifyInitialPasswordToken(setupToken, 'ParentPortal');
      if (!tokenVerify.valid) {
        return ApiResponse.error(res, tokenVerify.message, null, 401);
      }

      if (!candidatePassword || candidatePassword.length < 6) {
        return ApiResponse.error(res, 'Password must be at least 6 characters long.', null, 400);
      }
      if (confirmPassword !== undefined && String(confirmPassword).trim() !== candidatePassword) {
        return ApiResponse.error(res, 'Password and confirm password do not match.', null, 400);
      }

      const accountId = Number(tokenVerify.payload.userId);
      const account = await ParentModel.findAccountById(accountId);
      if (!account) {
        return ApiResponse.error(res, 'Parent account not found.', null, 404);
      }
      if (account.password && String(account.password).trim()) {
        return ApiResponse.error(
          res,
          'Password has already been set for this account. Please sign in normally.',
          null,
          400
        );
      }

      const context = await ParentAuthController._loadAccessibleContext(account.id);
      if (context.accessibleProfiles.length === 0) {
        return ApiResponse.error(res, context.blockedReason, null, 403);
      }

      const hashedPwd = await hashPassword(candidatePassword);
      await pool.query(
        'UPDATE parent_master SET password = ?, otp = NULL, otp_expires_at = NULL WHERE id = ?',
        [hashedPwd, account.id]
      );
      PasscodeService.consumeInitialPasswordToken(tokenVerify.payload);

      const updatedAccount = { ...account, password: hashedPwd };
      return await ParentAuthController._issueSession(
        updatedAccount,
        res,
        'Password set and signed in successfully.',
        {
          rememberMe: ParentAuthController._parseRememberMe(req.body),
          req,
        }
      );
    } catch (error) {
      next(error);
    }
  }

  /**
   * Step 1 of Forgot Password: Request 6-digit Password Reset OTP via Email
   */
  static async requestForgotPasswordOtp(req, res, next) {
    try {
      const rawIdentifier = req.body.email || req.body.identifier || req.body.login;
      const emailCheck = ParentAuthController._validateParentEmail(rawIdentifier);
      if (!emailCheck.valid) {
        return ApiResponse.error(res, emailCheck.message, null, 400);
      }

      const cleanEmail = emailCheck.email;
      const account = await ParentModel.findAccountByEmail(cleanEmail);
      if (!account) {
        return ApiResponse.error(res, 'No active parent account found with this email address.', null, 404);
      }

      const context = await ParentAuthController._loadAccessibleContext(account.id);
      if (context.accessibleProfiles.length === 0) {
        return ApiResponse.error(res, context.blockedReason, null, 403);
      }

      const targetEmail = String(account.email || '').trim();
      const firstProfile = context.accessibleProfiles[0];
      const parentName = [firstProfile?.first_name, firstProfile?.last_name].filter(Boolean).join(' ').trim();

      const otpCode = PasscodeService.generatePasscode();
      const expiresInMinutes = 10;

      await PasscodeService.storePasscode('parent_master', account.id, otpCode, expiresInMinutes, 'forgot_password');

      try {
        await PasscodeService.sendForgotPasswordOtpEmail({
          toEmail: targetEmail,
          toName: parentName,
          otpCode,
          portalName: ParentAuthController._isWebClient(req) ? 'Parent Portal' : 'Parent App',
          expiresInMinutes,
        });
      } catch (emailErr) {
        console.error('[ParentAuth.requestForgotPasswordOtp] Email dispatch failed:', emailErr);
        await PasscodeService.clearPasscode('parent_master', account.id).catch(() => {});
        return ApiResponse.error(
          res,
          'Unable to send verification code at the moment. Please try again shortly.',
          null,
          502
        );
      }

      return ApiResponse.success(res, 'A 6-digit password reset OTP has been sent to your registered email address.', {
        identifier: cleanEmail,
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
      const rawIdentifier = req.body.email || req.body.identifier || req.body.login;
      const otpCode = req.body.otp || req.body.passcode || req.body.code;

      const emailCheck = ParentAuthController._validateParentEmail(rawIdentifier);
      if (!emailCheck.valid) {
        return ApiResponse.error(res, emailCheck.message, null, 400);
      }
      if (!otpCode || !String(otpCode).trim()) {
        return ApiResponse.error(res, '6-digit OTP is required.', null, 400);
      }

      const cleanEmail = emailCheck.email;
      const account = await ParentModel.findAccountByEmail(cleanEmail);
      if (!account) {
        return ApiResponse.error(res, 'Parent account not found or inactive.', null, 404);
      }

      const verifyResult = await PasscodeService.verifyPasscode('parent_master', account.id, otpCode, 'forgot_password');
      if (!verifyResult.valid) {
        return ApiResponse.error(res, verifyResult.message, null, 401);
      }

      const resetToken = PasscodeService.issuePasswordResetToken({
        userId: account.id,
        portalType: 'ParentPortal',
        identifier: cleanEmail,
      });

      return ApiResponse.success(res, 'OTP verified. Please enter your new password.', {
        resetToken,
        identifier: cleanEmail,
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

      const tokenVerify = PasscodeService.verifyPasswordResetToken(resetToken, 'ParentPortal');
      if (!tokenVerify.valid) {
        return ApiResponse.error(res, tokenVerify.message, null, 401);
      }

      if (!candidatePassword || candidatePassword.length < 6) {
        return ApiResponse.error(res, 'New password must be at least 6 characters long.', null, 400);
      }
      if (confirmPassword !== undefined && String(confirmPassword).trim() !== candidatePassword) {
        return ApiResponse.error(res, 'New password and confirm password do not match.', null, 400);
      }

      const accountId = Number(tokenVerify.payload.userId);
      const account = await ParentModel.findAccountById(accountId);
      if (!account) {
        return ApiResponse.error(res, 'Parent account not found or inactive.', null, 404);
      }

      const hashedPwd = await hashPassword(candidatePassword);
      await pool.query(
        'UPDATE parent_master SET password = ?, otp = NULL, otp_expires_at = NULL WHERE id = ?',
        [hashedPwd, accountId]
      );
      PasscodeService.consumePasswordResetToken(tokenVerify.payload);
      SessionRevocationService.revokeUserSessions('ParentPortal', accountId);
      await RefreshTokenModel.revokeAllForUser('ParentPortal', accountId).catch(() => {});

      return ApiResponse.success(res, 'Your password has been reset successfully. Please sign in with your new password.');
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Current Parent Profile, Cross-School Schools/Children & Active Child
   */
  static async getProfile(req, res, next) {
    try {
      if (req.user.portalType && req.user.portalType !== 'ParentPortal') {
        return ApiResponse.error(res, 'Access denied. Not a parent session.', null, 401);
      }
      if (req.user.roleName !== 'Parent' && !req.user.parentId) {
        return ApiResponse.error(res, 'Access denied. Not a parent session.', null, 401);
      }

      const parentAccountId = Number(req.user.parentAccountId) || null;
      const profileId = Number(req.user.parentId || req.user.userId);
      const tokenPrimaryProfileId = Number(req.user.primaryProfileId) || null;

      let resolvedAccountId = parentAccountId;
      let fallbackProfile = null;
      if (!resolvedAccountId && profileId) {
        fallbackProfile = await ParentModel.findAuthProfileById(profileId, null);
        resolvedAccountId = Number(fallbackProfile?.parent_account_id || fallbackProfile?.parent_id) || null;
      }

      const context = resolvedAccountId
        ? await ParentAuthController._loadAccessibleContext(resolvedAccountId)
        : { accessibleProfiles: [], schools: [], children: [], blockedReason: 'Parent profile not found.' };

      const primarySummary = ParentAuthController._resolvePrimaryProfile(
        context.accessibleProfiles,
        tokenPrimaryProfileId
      );
      let parent = primarySummary
        ? await ParentModel.findAuthProfileById(primarySummary.id, resolvedAccountId)
        : fallbackProfile || (await ParentModel.findAuthProfileById(profileId, resolvedAccountId));

      if (!parent && context.accessibleProfiles.length > 0) {
        parent = await ParentModel.findAuthProfileById(context.accessibleProfiles[0].id, resolvedAccountId);
      }

      if (!parent || Number(parent.status) !== 1) {
        return ApiResponse.error(res, 'Parent profile not found or account is inactive.', null, 401);
      }

      const children = context.children || parent.children || [];
      const schools = context.schools || [];
      const sessionSchoolId = Number(req.user.schoolId || parent.school_id);

      const requestedStudentId = req.query.student_id ? Number(req.query.student_id) : Number(req.user.studentId || 0);
      const activeStudent =
        children.find((c) => Number(c.id) === requestedStudentId) ||
        children.find(
          (c) =>
            Number(c.school_id) === sessionSchoolId &&
            Number(c.parent_profile_id) === Number(parent.id) &&
            Number(c.status) === 1
        ) ||
        children.find((c) => Number(c.school_id) === sessionSchoolId && Number(c.status) === 1) ||
        children.find((c) => Number(c.status) === 1) ||
        (children.length > 0 ? children[0] : null);

      const activeSchoolId = Number(activeStudent?.school_id || sessionSchoolId || parent.school_id);
      const schoolProfile = ParentAuthController._resolveSchoolProfile(
        context.accessibleProfiles,
        activeSchoolId,
        parent
      );
      const activeSchool = ParentAuthController._resolveActiveSchool(
        schools,
        activeSchoolId,
        schoolProfile,
        activeStudent
      );

      const { password: _, otp: __, ...safeParent } = parent;
      const profileSummary = ParentAuthController._buildProfileSummary(safeParent, safeParent.email, {
        schoolProfile,
        activeSchool,
        activeChild: activeStudent,
      });

      return ApiResponse.success(res, 'Parent profile fetched successfully.', {
        authSource: req.authSource || 'authenticated',
        parent: {
          ...profileSummary,
          address1: safeParent.address1 || '',
          address2: safeParent.address2 || '',
          country: safeParent.country || null,
          countryName: safeParent.country_name || '',
          state: safeParent.state || null,
          stateName: safeParent.state_name || '',
          city: safeParent.city || null,
          cityName: safeParent.city_name || '',
          postalCode: safeParent.postal_code || '',
          roleName: 'Parent',
          portalType: 'ParentPortal',
          schools,
          activeSchool,
          children,
          activeChild: activeStudent,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Switch Active Child in Session (supports switching across schools AND branches seamlessly)
   */
  static async switchStudent(req, res, next) {
    try {
      const parentAccountId = Number(req.user.parentAccountId) || null;
      const currentProfileId = Number(req.user.parentId || req.user.userId);
      const studentId = Number(req.body.student_id || req.body.studentId);

      if (!studentId) {
        return ApiResponse.error(res, 'Student ID is required.', null, 400);
      }

      let resolvedAccountId = parentAccountId;
      if (!resolvedAccountId && currentProfileId) {
        const [pRows] = await pool.query('SELECT parent_id FROM parent_info WHERE id = ? LIMIT 1', [currentProfileId]);
        resolvedAccountId = pRows?.[0]?.parent_id ? Number(pRows[0].parent_id) : null;
      }

      if (!resolvedAccountId) {
        return ApiResponse.error(res, 'Parent account session is invalid. Please sign in again.', null, 401);
      }

      const account = await ParentModel.findAccountById(resolvedAccountId);
      if (!account) {
        return ApiResponse.error(res, 'Parent account not found.', null, 401);
      }

      const context = await ParentAuthController._loadAccessibleContext(resolvedAccountId);
      const { accessibleProfiles, schools, children, profiles, blockedReasonsBySchool } = context;

      const matchedChild = children.find((c) => Number(c.id) === studentId);
      if (!matchedChild) {
        // Check if this child belongs to a suspended/inactive school linked to the parent so we give an exact message
        if (profiles.length > accessibleProfiles.length) {
          const allLinkedChildren = await ParentModel.getChildrenByAccountId(
            resolvedAccountId,
            profiles.map((p) => Number(p.id))
          );
          const blockedChild = allLinkedChildren.find((c) => Number(c.id) === studentId);
          if (blockedChild) {
            const reason =
              blockedReasonsBySchool.get(Number(blockedChild.school_id)) ||
              'The school for this child is currently inactive or suspended.';
            return ApiResponse.error(res, reason, null, 403);
          }
        }
        return ApiResponse.error(res, 'Invalid child selection. Student not linked to this parent.', null, 403);
      }

      const primaryProfile = ParentAuthController._resolvePrimaryProfile(
        accessibleProfiles,
        req.user.primaryProfileId
      );
      const targetSchoolId = Number(matchedChild.school_id);
      const schoolProfile = ParentAuthController._resolveSchoolProfile(
        accessibleProfiles,
        targetSchoolId,
        primaryProfile
      );

      if (!primaryProfile || !schoolProfile || !targetSchoolId) {
        return ApiResponse.error(
          res,
          'Account configuration error: No active school profile associated with this child.',
          null,
          400
        );
      }

      const targetBranchId = matchedChild.branch_id
        ? Number(matchedChild.branch_id)
        : schoolProfile.branch_id
        ? Number(schoolProfile.branch_id)
        : null;
      const switchedSchool = targetSchoolId !== Number(req.user.schoolId);

      const activeSchool = ParentAuthController._resolveActiveSchool(
        schools,
        targetSchoolId,
        schoolProfile,
        matchedChild
      );

      const tokenPayload = {
        parentAccountId: Number(account.id),
        primaryProfileId: Number(primaryProfile.id),
        userId: Number(schoolProfile.id),
        parentId: Number(schoolProfile.id),
        studentId: Number(matchedChild.id),
        branchId: targetBranchId,
        branch_id: targetBranchId,
        schoolId: targetSchoolId,
        schoolName: activeSchool.schoolName || null,
        schoolLogo: activeSchool.schoolLogo || null,
        email: account.email,
        phone: primaryProfile.phone || null,
        firstName: primaryProfile.first_name || '',
        lastName: primaryProfile.last_name || '',
        roleName: 'Parent',
        portalType: 'ParentPortal',
      };

      const isWebSession =
        Boolean(req.user?.sid) ||
        ParentAuthController._isWebClient(req) ||
        Boolean(req.cookies?.growvidya_parent_session || req.signedCookies?.growvidya_parent_session);

      let token;
      let expiresIn;
      if (isWebSession) {
        if (req.user?.sid) {
          tokenPayload.sid = req.user.sid;
          await RefreshTokenModel.updateFamilyContext(req.user.sid, {
            schoolId: targetSchoolId,
            activeStudentId: Number(matchedChild.id),
          }).catch(() => {});
        }
        expiresIn = resolveAccessTokenSeconds();
        token = generateAccessToken(tokenPayload);
        res.cookie('growvidya_parent_session', token, {
          ...ParentAuthController._getBaseCookieOptions(),
          maxAge: expiresIn * 1000,
          path: '/',
        });
      } else {
        token = generateToken(tokenPayload);
      }

      const activeProfile = ParentAuthController._buildProfileSummary(primaryProfile, account.email, {
        schoolProfile,
        activeSchool,
        activeChild: matchedChild,
      });

      return ApiResponse.success(res, 'Active student switched successfully.', {
        token,
        ...(expiresIn ? { expiresIn } : {}),
        activeChild: matchedChild,
        activeSchool,
        activeProfile,
        schools,
        children,
        switchedSchool,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Request 6-digit Email OTP for Parent Password Change
   * POST /api/v1/parent/auth/profile/request-otp
   */
  static async requestProfileOtp(req, res, next) {
    try {
      const parentAccountId = Number(req.user.parentAccountId) || null;
      const profileId = Number(req.user.parentId || req.user.userId);
      const tokenPrimaryProfileId = Number(req.user.primaryProfileId) || null;

      let resolvedAccountId = parentAccountId;
      let targetProfileId = profileId;
      if (resolvedAccountId) {
        const ctx = await ParentAuthController._loadAccessibleContext(resolvedAccountId);
        const primarySummary = ParentAuthController._resolvePrimaryProfile(
          ctx.accessibleProfiles,
          tokenPrimaryProfileId
        );
        if (primarySummary) targetProfileId = Number(primarySummary.id);
      }

      const existingParent = await ParentModel.findAuthProfileById(targetProfileId, resolvedAccountId);
      if (!existingParent) {
        return ApiResponse.error(res, 'Parent profile not found.', null, 404);
      }

      resolvedAccountId =
        resolvedAccountId || Number(existingParent.parent_account_id || existingParent.parent_id);
      if (!resolvedAccountId) {
        return ApiResponse.error(res, 'Parent credential account not found.', null, 404);
      }

      const data = req.body || {};
      const currentPassword = String(data.current_password || '');
      const candidateNewPassword = String(data.new_password || '').trim();

      if (!currentPassword) {
        return ApiResponse.error(res, 'Current password is required to change password.', null, 400);
      }
      if (!candidateNewPassword || candidateNewPassword.length < 6) {
        return ApiResponse.error(res, 'New password must be at least 6 characters long.', null, 400);
      }

      let isCurrentValid = false;
      if (existingParent.password) {
        isCurrentValid = await comparePassword(currentPassword, existingParent.password);
      }
      if (!isCurrentValid) {
        return ApiResponse.error(res, 'Current password is incorrect.', null, 400);
      }

      const targetEmail = String(existingParent.email || '').trim();
      if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
        return ApiResponse.error(
          res,
          'No email address is registered with your Parent profile. Please contact your school administrator to link your email address.',
          { emailMissing: true },
          400
        );
      }

      const otpCode = PasscodeService.generatePasscode();
      await PasscodeService.storePasscode('parent_master', resolvedAccountId, otpCode, 10, 'change_password');

      const fullName =
        [existingParent.first_name, existingParent.last_name].filter(Boolean).join(' ').trim() ||
        'Parent';

      try {
        await PasscodeService.sendActionOtpEmail({
          toEmail: targetEmail,
          toName: fullName,
          otpCode,
          actionTitle: 'Parent Password Change Verification',
          actionWarning: 'Use this one-time passcode to confirm changing your Parent App password.',
          expiresInMinutes: 10,
        });
      } catch (emailErr) {
        console.error('[ParentAuth.requestProfileOtp] Email dispatch failed:', emailErr);
        await PasscodeService.clearPasscode('parent_master', resolvedAccountId);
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
   * Update Parent Profile (writes profile/address to active parent_info, password to global parent_master)
   */
  static async updateProfile(req, res, next) {
    try {
      const parentAccountId = Number(req.user.parentAccountId) || null;
      const profileId = Number(req.user.parentId || req.user.userId);
      const tokenPrimaryProfileId = Number(req.user.primaryProfileId) || null;
      const sessionSchoolId = Number(req.user?.schoolId) || null;

      const {
        first_name,
        last_name,
        occupation,
        picture,
        current_password,
        new_password,
        address1,
        address2,
        country,
        state,
        city,
        postal_code,
        otp,
      } = req.body;

      let resolvedAccountId = parentAccountId;
      let preContext = null;
      if (resolvedAccountId) {
        preContext = await ParentAuthController._loadAccessibleContext(resolvedAccountId);
      }
      const primarySummary = ParentAuthController._resolvePrimaryProfile(
        preContext?.accessibleProfiles || [],
        tokenPrimaryProfileId
      );
      const targetProfileId = primarySummary ? Number(primarySummary.id) : profileId;

      const existingParent = await ParentModel.findAuthProfileById(targetProfileId, resolvedAccountId);
      if (!existingParent) {
        return ApiResponse.error(res, 'Parent profile not found.', null, 404);
      }

      resolvedAccountId =
        resolvedAccountId || Number(existingParent.parent_account_id || existingParent.parent_id);

      let hashedPassword = undefined;
      if (new_password) {
        const cleanOtp = String(otp || '').trim();
        if (!cleanOtp) {
          return ApiResponse.error(
            res,
            'A 6-digit email verification OTP is required to change your password.',
            null,
            400
          );
        }
        if (!current_password) {
          return ApiResponse.error(res, 'Current password is required to change password.', null, 400);
        }
        if (String(new_password).trim().length < 6) {
          return ApiResponse.error(res, 'New password must be at least 6 characters long.', null, 400);
        }

        let isCurrentValid = false;
        if (existingParent.password) {
          isCurrentValid = await comparePassword(current_password, existingParent.password);
        }

        if (!isCurrentValid) {
          return ApiResponse.error(res, 'Current password is incorrect.', null, 400);
        }

        const verification = await PasscodeService.verifyPasscode(
          'parent_master',
          resolvedAccountId,
          cleanOtp,
          'change_password'
        );
        if (!verification.valid) {
          return ApiResponse.error(res, verification.message || verification.reason || 'Invalid or expired OTP.', null, 400);
        }

        hashedPassword = await hashPassword(String(new_password).trim());
      }

      // Always write profile edits to the canonical primary parent_info row in its own school_id
      const updatedParent = await ParentModel.updateParentProfile(
        Number(existingParent.id),
        resolvedAccountId,
        Number(existingParent.school_id),
        {
          first_name,
          last_name,
          phone: existingParent.phone,
          occupation,
          picture,
          password: hashedPassword,
          address1,
          address2,
          country,
          state,
          city,
          postal_code,
        }
      );

      if (hashedPassword && resolvedAccountId) {
        await RefreshTokenModel.revokeAllForUser('ParentPortal', resolvedAccountId, {
          exceptFamilyId: req.user?.sid || null,
        }).catch(() => {});
      }

      const context = resolvedAccountId
        ? await ParentAuthController._loadAccessibleContext(resolvedAccountId)
        : { accessibleProfiles: [], schools: [], children: updatedParent.children || [] };
      const schools = context.schools || [];
      const children = context.children || updatedParent.children || [];
      const activeStudentId = Number(req.user.studentId || 0);
      const activeChild =
        (activeStudentId && children.find((c) => Number(c.id) === activeStudentId)) ||
        children.find(
          (c) => Number(c.school_id) === Number(sessionSchoolId || updatedParent.school_id) && Number(c.status) === 1
        ) ||
        children[0] ||
        null;
      const activeSchoolId = Number(activeChild?.school_id || sessionSchoolId || updatedParent.school_id);
      const schoolProfile = ParentAuthController._resolveSchoolProfile(
        context.accessibleProfiles,
        activeSchoolId,
        updatedParent
      );
      const activeSchool = ParentAuthController._resolveActiveSchool(
        schools,
        activeSchoolId,
        schoolProfile,
        activeChild
      );

      const { password: _, otp: __, ...safeParent } = updatedParent;
      const profileSummary = ParentAuthController._buildProfileSummary(safeParent, safeParent.email, {
        schoolProfile,
        activeSchool,
        activeChild,
      });

      return ApiResponse.success(res, 'Profile updated successfully.', {
        parent: {
          ...profileSummary,
          address1: safeParent.address1 || '',
          address2: safeParent.address2 || '',
          country: safeParent.country || null,
          countryName: safeParent.country_name || '',
          state: safeParent.state || null,
          stateName: safeParent.state_name || '',
          city: safeParent.city || null,
          cityName: safeParent.city_name || '',
          postalCode: safeParent.postal_code || '',
          roleName: 'Parent',
          portalType: 'ParentPortal',
          schools,
          activeSchool,
          children,
          ...(activeChild ? { activeChild } : {}),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Silent Session Refresh Controller (Web)
   * Rotates the HttpOnly `growvidya_parent_refresh` cookie, preserves active child/school
   * context, and issues a fresh short-lived access JWT.
   */
  static async refresh(req, res, next) {
    try {
      const refreshCookieName = config.refreshToken?.parentCookieName || 'growvidya_parent_refresh';
      const rawRefreshToken =
        req.cookies?.[refreshCookieName] ||
        req.signedCookies?.[refreshCookieName] ||
        req.body?.refreshToken ||
        null;

      if (!rawRefreshToken) {
        ParentAuthController._clearParentCookies(res);
        return ApiResponse.error(res, 'Session expired. Please sign in again.', { code: 'REFRESH_MISSING' }, 401);
      }

      const rotated = await RefreshTokenModel.rotateToken(rawRefreshToken, 'ParentPortal', { req });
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
        ParentAuthController._clearParentCookies(res);
        return ApiResponse.error(
          res,
          'Your parent session has expired or been revoked. Please sign in again.',
          { code: rotated.reason === 'reuse_detected' ? 'REFRESH_REUSE_DETECTED' : 'REFRESH_INVALID' },
          401
        );
      }

      const account = await ParentModel.findAccountById(rotated.userId);
      if (!account) {
        await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
        SessionRevocationService.revokeSessionFamily(rotated.familyId);
        ParentAuthController._clearParentCookies(res);
        return ApiResponse.error(res, 'Parent account not found or inactive.', null, 401);
      }

      const context = await ParentAuthController._loadAccessibleContext(account.id);
      if (context.accessibleProfiles.length === 0) {
        await RefreshTokenModel.revokeFamily(rotated.familyId).catch(() => {});
        SessionRevocationService.revokeSessionFamily(rotated.familyId);
        ParentAuthController._clearParentCookies(res);
        return ApiResponse.error(res, context.blockedReason, null, 403);
      }

      const { accessibleProfiles, schools, children } = context;

      const primaryProfile = ParentAuthController._resolvePrimaryProfile(accessibleProfiles);

      const activeChild =
        (rotated.activeStudentId && children.find((c) => Number(c.id) === Number(rotated.activeStudentId))) ||
        (rotated.schoolId &&
          children.find((c) => Number(c.school_id) === Number(rotated.schoolId) && Number(c.status) === 1)) ||
        children.find(
          (c) => Number(c.parent_profile_id) === Number(primaryProfile.id) && Number(c.status) === 1
        ) ||
        children.find((c) => Number(c.status) === 1) ||
        (children.length > 0 ? children[0] : null);

      const targetSchoolId = Number(activeChild?.school_id || rotated.schoolId || primaryProfile.school_id);
      const schoolProfile = ParentAuthController._resolveSchoolProfile(
        accessibleProfiles,
        targetSchoolId,
        primaryProfile
      );
      const activeSchool = ParentAuthController._resolveActiveSchool(
        schools,
        targetSchoolId,
        schoolProfile,
        activeChild
      );

      const resolvedBranchId = activeChild?.branch_id
        ? Number(activeChild.branch_id)
        : schoolProfile?.branch_id
        ? Number(schoolProfile.branch_id)
        : null;

      const tokenPayload = {
        parentAccountId: Number(account.id),
        primaryProfileId: Number(primaryProfile.id),
        userId: Number(schoolProfile.id),
        parentId: Number(schoolProfile.id),
        studentId: activeChild ? Number(activeChild.id) : null,
        branchId: resolvedBranchId,
        branch_id: resolvedBranchId,
        schoolId: targetSchoolId,
        schoolName: activeSchool.schoolName || null,
        schoolLogo: activeSchool.schoolLogo || null,
        email: account.email,
        phone: primaryProfile.phone || null,
        firstName: primaryProfile.first_name || '',
        lastName: primaryProfile.last_name || '',
        roleName: 'Parent',
        portalType: 'ParentPortal',
        sid: rotated.familyId,
      };

      const accessSeconds = resolveAccessTokenSeconds(rotated.remainingSeconds);
      const token = generateAccessToken(tokenPayload, {
        maxRemainingSeconds: rotated.remainingSeconds,
      });

      const baseCookieOpts = ParentAuthController._getBaseCookieOptions();
      res.cookie('growvidya_parent_session', token, {
        ...baseCookieOpts,
        maxAge: accessSeconds * 1000,
        path: '/',
      });
      res.cookie(refreshCookieName, rotated.rawToken, {
        ...baseCookieOpts,
        maxAge: rotated.remainingMs,
        path: config.refreshToken?.cookiePath || '/api',
      });

      const profileSummary = ParentAuthController._buildProfileSummary(primaryProfile, account.email, {
        schoolProfile,
        activeSchool,
        activeChild,
      });
      return ApiResponse.success(res, 'Parent session refreshed successfully.', {
        token,
        expiresIn: accessSeconds,
        rememberMe: rotated.rememberMe,
        sessionExpiresAt: rotated.expiresAt.toISOString(),
        parent: {
          ...profileSummary,
          roleName: 'Parent',
          portalType: 'ParentPortal',
          schools,
          activeSchool,
          children,
          activeChild,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Parent Logout
   * Invalidates persisted refresh token family + active access token `sid` and clears all cookies.
   */
  static async logout(req, res) {
    try {
      const refreshCookieName = config.refreshToken?.parentCookieName || 'growvidya_parent_refresh';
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
          req.cookies?.growvidya_parent_session ||
          req.signedCookies?.growvidya_parent_session ||
          null;
      }

      const decodedAccess = accessToken ? verifyToken(accessToken) || decodeTokenUnsafe(accessToken) : null;
      const accessSid = decodedAccess?.sid || null;
      const accessExp = decodedAccess?.exp || null;

      let revokedFamilyId = null;
      if (rawRefreshToken) {
        const revokeRes = await RefreshTokenModel.revokeByRawToken(rawRefreshToken, 'ParentPortal').catch(() => ({}));
        revokedFamilyId = revokeRes?.familyId || null;
      }

      if (revokedFamilyId) {
        SessionRevocationService.revokeSessionFamily(revokedFamilyId, accessExp);
      }

      if (accessSid && accessSid !== revokedFamilyId) {
        await RefreshTokenModel.revokeFamily(accessSid).catch(() => {});
        SessionRevocationService.revokeSessionFamily(accessSid, accessExp);
      }

      ParentAuthController._clearParentCookies(res);

      return ApiResponse.success(res, 'Parent logged out successfully. Session and refresh token invalidated.', null);
    } catch (error) {
      ParentAuthController._clearParentCookies(res);
      return ApiResponse.error(res, 'Logout encountered an error.', error.message, 500);
    }
  }
}

module.exports = ParentAuthController;
