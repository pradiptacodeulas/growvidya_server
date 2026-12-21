const AdminUserModel = require('../models/adminUser.model');
const SubscriptionModel = require('../models/subscription.model');
const subscriptionGuard = require('../middlewares/subscriptionGuard.middleware');
const { AttendanceDeviceModel } = require('../models/attendanceDevice.model');
const { comparePassword, hashPassword, isLegacyMd5Hash } = require('../utils/password.util');
const { pool } = require('../config/db.config');
const { generateToken } = require('../utils/jwt.util');
const ApiResponse = require('../utils/api.response');

const MAX_BATCH_SIZE = 500;

class AttendanceDeviceController {
  /**
   * Lightweight Sign-In for external attendance devices / kiosks.
   * POST /api/v1/attendance-device/auth/signin
   */
  static async signin(req, res, next) {
    try {
      const rawIdentifier = req.body.email || req.body.identifier || req.body.login;
      const { password } = req.body;

      if (!rawIdentifier || !password) {
        return ApiResponse.error(res, 'Email address and password are required.', null, 400);
      }

      const cleanEmail = String(rawIdentifier).trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return ApiResponse.error(
          res,
          'Please enter a valid registered email address.',
          null,
          400
        );
      }

      const user = await AdminUserModel.findByLoginIdentifier(cleanEmail);
      if (!user) {
        return ApiResponse.error(
          res,
          'Invalid credentials. User not found or inactive.',
          null,
          401
        );
      }

      if (Number(user.status) !== 1) {
        return ApiResponse.error(
          res,
          'Your account has been deactivated / marked inactive. Please contact your administrator.',
          null,
          403
        );
      }

      if (
        user.school_status !== undefined &&
        user.school_status !== null &&
        Number(user.school_status) !== 1
      ) {
        return ApiResponse.error(
          res,
          'Your school account has been marked inactive. Please contact support.',
          null,
          403
        );
      }

      const adminType = Number(user.admin_type);
      const isSuperAdmin = adminType === 1;
      const hasAdminAccess = isSuperAdmin || adminType === 2 || Boolean(user.role_id);

      if (!hasAdminAccess) {
        return ApiResponse.error(
          res,
          'Access denied. Account does not have administrative privileges.',
          null,
          403
        );
      }

      const isPasswordValid = await comparePassword(password, user.password);
      if (!isPasswordValid) {
        return ApiResponse.error(res, 'Invalid credentials. Incorrect password.', null, 401);
      }

      // Transparently upgrade legacy MD5 password hash to bcrypt upon successful login
      if (isLegacyMd5Hash(user.password)) {
        hashPassword(password)
          .then((bcryptHash) =>
            pool.query('UPDATE user_master SET password = ? WHERE id = ?', [bcryptHash, user.id])
          )
          .catch(() => {});
      }

      // Strictly enforce active/trial subscription for ALL accounts (including Super Admin)
      const sub = await SubscriptionModel.getSchoolSubscription(user.school_id);
      const subBlocked = subscriptionGuard.evaluateSubscriptionAccess(sub, {
        schoolId: user.school_id,
        isAttendanceDevice: true,
      });
      if (subBlocked) {
        return res.status(subBlocked.statusCode).json(subBlocked.body);
      }

      const roleName = isSuperAdmin ? 'Super Admin' : user.role_name || null;
      const fullName = `${String(user.first_name || '').trim()} ${String(
        user.last_name || ''
      ).trim()}`.trim();

      const tokenPayload = {
        userId: user.id,
        schoolId: user.school_id,
        branchId: user.branch_id || null,
        branchName: user.branch_name || null,
        branchCode: user.branch_code || null,
        email: user.email,
        roleId: user.role_id,
        adminType,
        isSuperAdmin: Boolean(isSuperAdmin),
        roleName,
        portalType: 'AttendanceDevice',
      };

      const token = generateToken(tokenPayload);

      return ApiResponse.success(res, 'Sign in successful.', {
        token,
        user: {
          id: user.id,
          name: fullName,
          email: user.email,
          roleName,
          schoolId: user.school_id,
          schoolName: user.school_name || '',
          branchId: user.branch_id || null,
          branchName: user.branch_name || null,
          schoolImage: user.school_logo || null,
          profileImage: user.picture || null,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Batch Attendance Upload for external attendance devices / kiosks.
   * POST /api/v1/attendance-device/attendance/batch
   */
  static async uploadBatchAttendance(req, res, next) {
    try {
      const user = req.user || {};
      const portalType = String(user.portalType || '');
      const roleLower = String(user.roleName || user.role_name || user.role || '').toLowerCase();

      if (
        ['StudentPortal', 'TeacherPortal', 'ParentPortal'].includes(portalType) ||
        ['student', 'teacher', 'parent'].includes(roleLower)
      ) {
        return ApiResponse.error(
          res,
          'Access denied. Administrative or attendance device credentials are required.',
          null,
          403
        );
      }

      const tokenSchoolId = Number(user.schoolId || user.school_id || 0);
      if (!tokenSchoolId || !Number.isInteger(tokenSchoolId) || tokenSchoolId <= 0) {
        return ApiResponse.error(res, 'School context missing in authentication token.', null, 401);
      }

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const rawBodySchoolId = body.schoolId ?? body.school_id;
      const bodySchoolId = Number(rawBodySchoolId);
      if (
        rawBodySchoolId === undefined ||
        rawBodySchoolId === null ||
        String(rawBodySchoolId).trim() === '' ||
        !Number.isInteger(bodySchoolId) ||
        bodySchoolId <= 0
      ) {
        return ApiResponse.error(res, 'schoolId is required and must be a valid positive integer.', null, 400);
      }

      if (bodySchoolId !== tokenSchoolId) {
        return ApiResponse.error(
          res,
          'School ID mismatch. You are not authorized to upload attendance for another school.',
          null,
          403
        );
      }

      const rawBodyBranchId = body.branchId ?? body.branch_id;
      const bodyBranchId = Number(rawBodyBranchId);
      if (
        rawBodyBranchId === undefined ||
        rawBodyBranchId === null ||
        String(rawBodyBranchId).trim() === '' ||
        !Number.isInteger(bodyBranchId) ||
        bodyBranchId <= 0
      ) {
        return ApiResponse.error(
          res,
          'branchId is required and must be a valid positive integer.',
          null,
          400
        );
      }

      // Fail-closed defense-in-depth subscription verification on batch attendance upload
      const activeSub =
        req.subscription && req._subscriptionGuardVerified
          ? req.subscription
          : await SubscriptionModel.getSchoolSubscription(tokenSchoolId);
      const subBlocked = subscriptionGuard.evaluateSubscriptionAccess(activeSub, {
        schoolId: tokenSchoolId,
        isAttendanceDevice: true,
      });
      if (subBlocked) {
        return res.status(subBlocked.statusCode).json(subBlocked.body);
      }

      const { records } = body;
      if (!Array.isArray(records) || records.length === 0) {
        return ApiResponse.error(res, 'records must be a non-empty array of attendance entries.', null, 400);
      }

      if (records.length > MAX_BATCH_SIZE) {
        return ApiResponse.error(
          res,
          `Batch size exceeds the maximum limit of ${MAX_BATCH_SIZE} records per request.`,
          null,
          400
        );
      }

      const isSuperAdmin =
        req.isSuperAdmin !== undefined
          ? Boolean(req.isSuperAdmin)
          : Boolean(user.isSuperAdmin) ||
            Number(user.adminType ?? user.admin_type) === 1 ||
            roleLower === 'super admin' ||
            roleLower === 'superadmin';
      const tokenBranchId =
        req.branchId !== undefined
          ? Number(req.branchId) || null
          : Number(user.branchId ?? user.branch_id) || null;
      const markedBy = Number(user.userId || user.id) || null;

      if (!isSuperAdmin && (!tokenBranchId || bodyBranchId !== tokenBranchId)) {
        return ApiResponse.error(
          res,
          'Branch ID mismatch. You are not authorized to upload attendance for another branch.',
          null,
          403
        );
      }

      const branch = await AttendanceDeviceModel.getBranchForSchool(bodyBranchId, tokenSchoolId);
      if (!branch) {
        return ApiResponse.error(
          res,
          'Invalid branchId. Branch not found for this school.',
          null,
          404
        );
      }

      if (Number(branch.status) !== 1) {
        return ApiResponse.error(
          res,
          'Selected branch is inactive. Cannot upload attendance.',
          null,
          403
        );
      }

      const deviceId = body.deviceId || body.deviceSerial || body.device_id || null;
      const deviceName = body.deviceName || body.deviceLocation || body.device_name || null;

      const result = await AttendanceDeviceModel.processBatchUpload({
        schoolId: tokenSchoolId,
        branchId: bodyBranchId,
        isSuperAdmin,
        markedBy,
        deviceId,
        deviceName,
        records,
      });

      const { summary } = result;
      const message = `Batch processed: ${summary.saved} saved, ${summary.skipped} skipped, ${summary.failed} failed.`;
      return ApiResponse.success(res, message, result);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = AttendanceDeviceController;
