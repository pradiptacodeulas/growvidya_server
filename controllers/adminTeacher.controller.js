const TeacherModel = require('../models/teacher.model');
const SubscriptionModel = require('../models/subscription.model');
const ApiResponse = require('../utils/api.response');

class AdminTeacherController {
  static getSchoolId(req) {
    return req.user?.schoolId;
  }

  static async getAllTeachers(req, res, next) {
    try {
      const schoolId = AdminTeacherController.getSchoolId(req);
      const paramsSrc = { ...req.query, ...req.body };

      const search = paramsSrc.search || paramsSrc.name || '';
      const email = paramsSrc.email || '';
      const status = paramsSrc.status !== undefined ? paramsSrc.status : '';
      const branchId = req.branchId || paramsSrc.branch_id || paramsSrc.branchId || null;
      const page = Math.max(1, parseInt(paramsSrc.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(paramsSrc.limit, 10) || 12));
      const offset = (page - 1) * limit;

      const { teachers, total } = await TeacherModel.getAllTeachers(schoolId, {
        search: String(search).trim(),
        email: String(email).trim(),
        status,
        branchId,
        limit,
        offset,
      });

      const totalPages = Math.ceil(total / limit) || 1;
      const hasMore = page < totalPages;

      return ApiResponse.success(res, 'Teachers retrieved successfully.', {
        teachers,
        total,
        page,
        limit,
        totalPages,
        hasMore,
      });
    } catch (error) {
      next(error);
    }
  }

  static async getTeacherOptions(req, res, next) {
    try {
      const schoolId = AdminTeacherController.getSchoolId(req);
      const branchId = req.query.branch_id || req.query.branchId || req.branchId || null;
      const options = await TeacherModel.getTeacherOptions(schoolId, branchId);
      return ApiResponse.success(res, 'Teacher options retrieved successfully.', options);
    } catch (error) {
      next(error);
    }
  }

  static async checkEmail(req, res, next) {
    try {
      const schoolId = AdminTeacherController.getSchoolId(req);
      const branchId = req.body?.branch_id || req.body?.branchId || req.query?.branch_id || req.query?.branchId || req.branchId || null;
      const email = req.body?.email || req.query?.email || '';
      const excludeId = req.body?.exclude_id || req.query?.exclude_id || null;
      if (!email) {
        return ApiResponse.success(res, 'Email is valid.', { exists: false });
      }
      const exists = await TeacherModel.checkEmail(schoolId, email, excludeId, branchId);
      return ApiResponse.success(res, exists ? 'Email address already exists.' : 'Email is available.', {
        exists,
        message: exists ? 'Email address already registered' : '',
      });
    } catch (error) {
      next(error);
    }
  }

  static async checkPhone(req, res, next) {
    try {
      const schoolId = AdminTeacherController.getSchoolId(req);
      const branchId = req.body?.branch_id || req.body?.branchId || req.query?.branch_id || req.query?.branchId || req.branchId || null;
      const phone = req.body?.phone || req.query?.phone || '';
      const excludeId = req.body?.exclude_id || req.query?.exclude_id || null;
      if (!phone) {
        return ApiResponse.success(res, 'Phone is valid.', { exists: false });
      }
      const exists = await TeacherModel.checkPhone(schoolId, phone, excludeId, branchId);
      return ApiResponse.success(res, exists ? 'Mobile number already exists.' : 'Mobile number is available.', {
        exists,
        message: exists ? 'Mobile number already registered' : '',
      });
    } catch (error) {
      next(error);
    }
  }

  static async checkDuplicate(req, res, next) {
    try {
      const schoolId = AdminTeacherController.getSchoolId(req);
      const branchId = req.body?.branch_id || req.body?.branchId || req.query?.branch_id || req.query?.branchId || req.branchId || null;
      const email = req.body?.email || req.query?.email || '';
      const phone = req.body?.phone || req.query?.phone || '';
      const excludeId = req.body?.exclude_id || req.query?.exclude_id || null;

      const { isEmailDuplicate, isPhoneDuplicate } = await TeacherModel.checkDuplicate(
        schoolId,
        { email, phone },
        excludeId,
        branchId
      );

      return ApiResponse.success(res, 'Duplicate check completed.', {
        isEmailDuplicate,
        isPhoneDuplicate,
        message: isEmailDuplicate
          ? 'Email address already registered'
          : isPhoneDuplicate
          ? 'Mobile number already registered'
          : '',
      });
    } catch (error) {
      next(error);
    }
  }

  static async getTeacherById(req, res, next) {
    try {
      const schoolId = AdminTeacherController.getSchoolId(req);
      const branchId = req.branchId || req.query.branch_id || req.query.branchId || null;
      const teacher = await TeacherModel.getTeacherById(req.params.id, schoolId, branchId);
      if (!teacher) return ApiResponse.error(res, 'Teacher not found.', null, 404);
      return ApiResponse.success(res, 'Teacher details retrieved.', teacher);
    } catch (error) {
      next(error);
    }
  }

  static async createTeacher(req, res, next) {
    try {
      const schoolId = AdminTeacherController.getSchoolId(req);

      // Enforce subscription plan teacher/staff quota
      const quotaCheck = await SubscriptionModel.checkQuota(schoolId, 'teachers');
      if (!quotaCheck.allowed) {
        return ApiResponse.error(
          res,
          quotaCheck.message,
          {
            code: 'TEACHER_QUOTA_EXCEEDED',
            quota: quotaCheck,
          },
          403
        );
      }

      const branchId = req.body.branch_id || req.body.branchId || req.branchId || req.user?.branch_id || req.user?.branchId || null;
      const insertId = await TeacherModel.createTeacher(schoolId, {
        ...req.body,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Teacher registered successfully.', { id: insertId }, 201);
    } catch (error) {
      next(error);
    }
  }

  static async updateTeacher(req, res, next) {
    try {
      const schoolId = AdminTeacherController.getSchoolId(req);
      const adminType = Number(req.user?.adminType ?? req.user?.admin_type);
      const roleStr = String(req.user?.roleName || req.user?.role_name || req.user?.role || '').toLowerCase();
      const isSuperAdmin =
        Boolean(req.user?.isSuperAdmin) ||
        adminType === 1 ||
        roleStr === 'super admin' ||
        roleStr === 'superadmin';

      const headerBranch = req.headers['x-branch-id'] || req.headers['x-branch'] || req.query?.branch_id || req.query?.branchId || null;
      const filterBranchId = isSuperAdmin ? headerBranch : (req.branchId || req.user?.branch_id || req.user?.branchId || null);
      const targetBranchId = req.body.branch_id || req.body.branchId || filterBranchId || undefined;

      const updated = await TeacherModel.updateTeacher(
        req.params.id,
        schoolId,
        {
          ...req.body,
          ...(targetBranchId !== undefined ? { branch_id: targetBranchId } : {}),
        },
        filterBranchId
      );
      if (!updated) return ApiResponse.error(res, 'Teacher record not found.', null, 404);
      return ApiResponse.success(res, 'Teacher updated successfully.', null);
    } catch (error) {
      next(error);
    }
  }

  static async deleteTeacher(req, res, next) {
    try {
      const schoolId = AdminTeacherController.getSchoolId(req);
      const branchId = req.branchId || req.query.branch_id || req.query.branchId || null;
      const deleted = await TeacherModel.deleteTeacher(req.params.id, schoolId, branchId);
      if (!deleted) return ApiResponse.error(res, 'Teacher record not found.', null, 404);
      return ApiResponse.success(res, 'Teacher deleted successfully.', null);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = AdminTeacherController;
