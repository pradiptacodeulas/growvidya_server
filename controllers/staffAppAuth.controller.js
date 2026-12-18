const TeacherModel = require('../models/teacher.model');
const AdminUserModel = require('../models/adminUser.model');
const TeacherAuthController = require('./teacherAuth.controller');
const AdminAuthController = require('./adminAuth.controller');
const { pool } = require('../config/db.config');
const { comparePassword, hashPassword, isLegacyMd5Hash } = require('../utils/password.util');
const { verifyToken, verifyScopedToken } = require('../utils/jwt.util');
const ApiResponse = require('../utils/api.response');

function formatRoleName(candidate) {
  if (candidate.accountType === 'teacher') return 'Teacher';
  return Number(candidate.admin_type) === 1 ? 'Super Admin' : (candidate.role_name || 'Admin / Staff');
}

function isCandidateActive(candidate) {
  if (!candidate) return false;
  if (candidate.accountType === 'teacher') {
    return TeacherAuthController._isTeacherActive(candidate);
  }
  return Number(candidate.status) === 1;
}

function isEligibleAdminCandidate(user) {
  const adminType = Number(user?.admin_type);
  return adminType === 1 || adminType === 2 || Boolean(user?.role_id);
}

function formatMultipleAccountsPayload(accounts) {
  return {
    code: 'MULTIPLE_ACCOUNTS_FOUND',
    accounts: accounts.map((m) => ({
      schoolId: m.school_id,
      schoolCode: m.school_code || null,
      schoolName: m.school_name || '',
      accountType: m.accountType,
      roleName: formatRoleName(m),
    })),
  };
}

function validateStaffIdentifier(rawInput) {
  const cleanIdent = String(rawInput || '').trim();
  if (!cleanIdent) {
    return { valid: false, message: 'Email address or Staff ID is required.' };
  }
  if (!cleanIdent.includes('@') && /^[+]?[\d\s\-()]{7,15}$/.test(cleanIdent)) {
    return {
      valid: false,
      message: 'Phone number login is not supported. Please enter your registered Email Address or Staff ID.',
    };
  }
  return { valid: true, identifier: cleanIdent };
}

async function findCandidates(cleanIdent, schoolFilter, requestedType) {
  const [teacherRows, adminRows] = await Promise.all([
    requestedType === 'admin'
      ? Promise.resolve([])
      : TeacherModel.findAllByLoginIdentifier(cleanIdent, schoolFilter),
    requestedType === 'teacher'
      ? Promise.resolve([])
      : AdminUserModel.findAllByLoginIdentifier(cleanIdent, schoolFilter),
  ]);

  const taggedTeachers = (teacherRows || []).map((row) => ({
    ...row,
    accountType: 'teacher',
  }));
  const taggedAdmins = (adminRows || [])
    .filter(isEligibleAdminCandidate)
    .map((row) => ({
      ...row,
      accountType: 'admin',
    }));

  return [...taggedTeachers, ...taggedAdmins];
}

/**
 * Delegate to an existing auth controller method while merging extra fields
 * (accountType, schoolId, schoolName, roleName) into successful JSON `data` payloads.
 */
async function delegateWithEnrichedData(handler, req, res, next, extraData) {
  const originalJson = res.json.bind(res);
  res.json = (payload) => {
    res.json = originalJson;
    if (
      payload &&
      typeof payload === 'object' &&
      payload.success === true &&
      payload.data &&
      typeof payload.data === 'object' &&
      !Array.isArray(payload.data)
    ) {
      payload = {
        ...payload,
        data: {
          ...payload.data,
          ...extraData,
        },
      };
    }
    return originalJson(payload);
  };

  try {
    return await handler(req, res, next);
  } finally {
    res.json = originalJson;
  }
}

class StaffAppAuthController {
  /**
   * POST /api/v1/staff-app/auth/login
   * Unified auto-detected login for Teachers (`teacher_master`) and Admin / Non-Teaching Staff (`user_master`).
   */
  static async login(req, res, next) {
    try {
      const body = req.body || {};
      const rawIdentifier = body.identifier || body.email || body.staff_code || body.teacher_id || body.login;
      const password = body.password;

      const identCheck = validateStaffIdentifier(rawIdentifier);
      if (!identCheck.valid) {
        return ApiResponse.error(res, identCheck.message, null, 400);
      }
      if (!password) {
        return ApiResponse.error(res, 'Password is required.', null, 400);
      }

      const cleanIdent = identCheck.identifier;
      const schoolFilter = body.school_id || body.schoolId || body.school_code || body.schoolCode || null;
      const requestedType = String(body.account_type || body.accountType || '').trim().toLowerCase();

      const candidates = await findCandidates(cleanIdent, schoolFilter, requestedType);
      if (candidates.length === 0) {
        return ApiResponse.error(res, 'Invalid credentials. Account not found.', null, 401);
      }

      const matchedActive = [];
      let matchedInactive = null;

      for (const candidate of candidates) {
        if (candidate.password && (await comparePassword(password, candidate.password))) {
          if (isCandidateActive(candidate)) {
            matchedActive.push(candidate);
          } else if (!matchedInactive) {
            matchedInactive = candidate;
          }
        }
      }

      if (matchedActive.length > 1) {
        return ApiResponse.error(
          res,
          'Multiple accounts match this identifier. Please select your account.',
          formatMultipleAccountsPayload(matchedActive),
          409
        );
      }

      if (matchedActive.length === 1) {
        const record = matchedActive[0];

        if (record.accountType === 'teacher') {
          if (isLegacyMd5Hash(record.password)) {
            hashPassword(password)
              .then((bcryptHash) =>
                pool.query('UPDATE teacher_master SET password = ? WHERE id = ?', [bcryptHash, record.id])
              )
              .catch(() => {});
          }
          return await TeacherAuthController._issueSession(record, res, 'Signed in successfully.', {
            req,
            legacyLongLived: true,
          });
        }

        // Admin / Non-Teaching Staff (`user_master`)
        if (record.school_status !== undefined && record.school_status !== null && Number(record.school_status) !== 1) {
          return ApiResponse.error(
            res,
            'Your school account has been marked inactive by the Super Admin. Please contact support.',
            null,
            403
          );
        }

        if (isLegacyMd5Hash(record.password)) {
          hashPassword(password)
            .then((bcryptHash) =>
              pool.execute('UPDATE user_master SET password = ? WHERE id = ?', [bcryptHash, record.id])
            )
            .catch(() => {});
        }
        return await AdminAuthController._issueAdminSession(record, res, 'Signed in successfully.', {
          req,
          legacyLongLived: true,
        });
      }

      if (matchedInactive) {
        return ApiResponse.error(
          res,
          'Your account is currently inactive. Please contact your school administrator.',
          null,
          403
        );
      }

      return ApiResponse.error(res, 'Invalid credentials. Incorrect password.', null, 401);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Shared handler for Login OTP request and Forgot Password OTP request
   */
  static async _handleOtpRequest(req, res, next, mode) {
    try {
      const body = req.body || {};
      const rawIdentifier = body.identifier || body.email || body.staff_code || body.teacher_id || body.login;

      const identCheck = validateStaffIdentifier(rawIdentifier);
      if (!identCheck.valid) {
        return ApiResponse.error(res, identCheck.message, null, 400);
      }

      const cleanIdent = identCheck.identifier;
      const schoolFilter = body.school_id || body.schoolId || body.school_code || body.schoolCode || null;
      const requestedType = String(body.account_type || body.accountType || '').trim().toLowerCase();

      const candidates = await findCandidates(cleanIdent, schoolFilter, requestedType);
      if (candidates.length === 0) {
        return ApiResponse.error(res, 'Account not found with this Email Address or Staff ID.', null, 404);
      }

      const activeCandidates = candidates.filter(isCandidateActive);
      if (activeCandidates.length === 0) {
        return ApiResponse.error(
          res,
          'Your account is currently inactive. Please contact your school administrator.',
          null,
          403
        );
      }

      if (activeCandidates.length > 1) {
        return ApiResponse.error(
          res,
          'Multiple accounts match this identifier. Please select your account.',
          formatMultipleAccountsPayload(activeCandidates),
          409
        );
      }

      const candidate = activeCandidates[0];
      req.body = {
        ...body,
        identifier: cleanIdent,
        email: cleanIdent,
        school_id: candidate.school_id,
      };

      const extraData = {
        accountType: candidate.accountType,
        schoolId: candidate.school_id,
        schoolName: candidate.school_name || '',
        roleName: formatRoleName(candidate),
      };

      const handler =
        candidate.accountType === 'teacher'
          ? mode === 'login'
            ? TeacherAuthController.requestPasscode
            : TeacherAuthController.requestForgotPasswordOtp
          : mode === 'login'
            ? AdminAuthController.requestOtp
            : AdminAuthController.requestForgotPasswordOtp;

      return await delegateWithEnrichedData(handler, req, res, next, extraData);
    } catch (error) {
      next(error);
    }
  }

  static async requestPasscode(req, res, next) {
    return StaffAppAuthController._handleOtpRequest(req, res, next, 'login');
  }

  static async requestForgotPasswordOtp(req, res, next) {
    return StaffAppAuthController._handleOtpRequest(req, res, next, 'forgot_password');
  }

  /**
   * Shared handler for Login OTP verify and Forgot Password OTP verify
   */
  static async _handleOtpVerify(req, res, next, mode) {
    try {
      // Mobile staff-app OTP login uses legacy long-lived Bearer sessions until mobile refresh interceptor is added
      if (mode === 'login') {
        req._legacyLongLivedSession = true;
      }
      const body = req.body || {};
      const rawIdentifier = body.identifier || body.email || body.staff_code || body.teacher_id || body.login;
      const requestedType = String(body.account_type || body.accountType || '').trim().toLowerCase();
      const schoolFilter = body.school_id || body.schoolId || body.school_code || body.schoolCode || null;

      if (requestedType === 'teacher') {
        const handler =
          mode === 'login'
            ? TeacherAuthController.verifyPasscode
            : TeacherAuthController.verifyForgotPasswordOtp;
        if (mode === 'forgot_password') {
          return await delegateWithEnrichedData(handler, req, res, next, { accountType: 'teacher' });
        }
        return await handler(req, res, next);
      }

      if (requestedType === 'admin') {
        const handler =
          mode === 'login'
            ? AdminAuthController.verifyOtp
            : AdminAuthController.verifyForgotPasswordOtp;
        if (mode === 'forgot_password') {
          return await delegateWithEnrichedData(handler, req, res, next, { accountType: 'admin' });
        }
        return await handler(req, res, next);
      }

      const identCheck = validateStaffIdentifier(rawIdentifier);
      if (!identCheck.valid) {
        return ApiResponse.error(res, identCheck.message, null, 400);
      }

      const cleanIdent = identCheck.identifier;
      const candidates = await findCandidates(cleanIdent, schoolFilter, '');
      if (candidates.length === 0) {
        return ApiResponse.error(
          res,
          'Account not found with this Email Address or Staff ID.',
          null,
          mode === 'login' ? 401 : 404
        );
      }

      const activeCandidates = candidates.filter(isCandidateActive);
      if (activeCandidates.length > 1) {
        return ApiResponse.error(
          res,
          'Multiple accounts match this identifier. Please select your account.',
          formatMultipleAccountsPayload(activeCandidates),
          409
        );
      }

      const candidate = activeCandidates[0] || candidates[0];
      req.body = {
        ...body,
        identifier: cleanIdent,
        email: cleanIdent,
        school_id: candidate.school_id,
      };

      const handler =
        candidate.accountType === 'teacher'
          ? mode === 'login'
            ? TeacherAuthController.verifyPasscode
            : TeacherAuthController.verifyForgotPasswordOtp
          : mode === 'login'
            ? AdminAuthController.verifyOtp
            : AdminAuthController.verifyForgotPasswordOtp;

      if (mode === 'forgot_password') {
        return await delegateWithEnrichedData(handler, req, res, next, {
          accountType: candidate.accountType,
          schoolId: candidate.school_id,
          schoolName: candidate.school_name || '',
          roleName: formatRoleName(candidate),
        });
      }

      return await handler(req, res, next);
    } catch (error) {
      next(error);
    }
  }

  static async verifyPasscode(req, res, next) {
    return StaffAppAuthController._handleOtpVerify(req, res, next, 'login');
  }

  static async verifyForgotPasswordOtp(req, res, next) {
    return StaffAppAuthController._handleOtpVerify(req, res, next, 'forgot_password');
  }

  /**
   * POST /api/v1/staff-app/auth/forgot-password/reset
   */
  static async resetPassword(req, res, next) {
    try {
      const body = req.body || {};
      const requestedType = String(body.account_type || body.accountType || '').trim().toLowerCase();

      if (requestedType === 'admin') {
        return await AdminAuthController.resetPassword(req, res, next);
      }
      if (requestedType === 'teacher') {
        return await TeacherAuthController.resetPassword(req, res, next);
      }

      const resetToken = String(body.resetToken || '').trim();
      if (!resetToken) {
        return ApiResponse.error(
          res,
          'Password reset session token is missing. Please verify your OTP again.',
          null,
          401
        );
      }

      // PasscodeService signs password reset tokens with scope 'password_reset';
      // fall back to standard verifyToken for defensive compatibility.
      const decoded = verifyScopedToken(resetToken, 'password_reset') || verifyToken(resetToken);
      if (!decoded) {
        return ApiResponse.error(
          res,
          'Your password reset session has expired or is invalid. Please request a new OTP.',
          null,
          401
        );
      }

      if (decoded.portalType === 'AdminPortal') {
        return await AdminAuthController.resetPassword(req, res, next);
      }
      if (decoded.portalType === 'TeacherPortal' || decoded.teacherId) {
        return await TeacherAuthController.resetPassword(req, res, next);
      }

      return ApiResponse.error(
        res,
        'Your password reset session is invalid. Please request a new OTP.',
        null,
        401
      );
    } catch (error) {
      next(error);
    }
  }
}

module.exports = StaffAppAuthController;
