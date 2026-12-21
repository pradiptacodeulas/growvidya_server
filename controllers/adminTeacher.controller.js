const TeacherModel = require('../models/teacher.model');
const SubscriptionModel = require('../models/subscription.model');
const ApiResponse = require('../utils/api.response');
const DataScope = require('../utils/dataScope.util');

class AdminTeacherController {
  static async getAllTeachers(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const paramsSrc = { ...req.query, ...req.body };

      const search = paramsSrc.search || paramsSrc.name || '';
      const email = paramsSrc.email || '';
      const status = paramsSrc.status !== undefined ? paramsSrc.status : '';
      const branchId = scope.branchId;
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
      const scope = DataScope.getDataScope(req);
      const options = await TeacherModel.getTeacherOptions(scope.schoolId, scope.branchId);
      return ApiResponse.success(res, 'Teacher options retrieved successfully.', options);
    } catch (error) {
      next(error);
    }
  }

  static async checkEmail(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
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
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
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
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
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
      const scope = DataScope.getDataScope(req);
      const teacher = await TeacherModel.getTeacherById(req.params.id, scope.schoolId, scope.branchId);
      if (!teacher) return ApiResponse.error(res, 'Teacher not found.', null, 404);
      return ApiResponse.success(res, 'Teacher details retrieved.', teacher);
    } catch (error) {
      next(error);
    }
  }

  static async createTeacher(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;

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

      const branchId = await scope.resolveBranchForCreate(req.body?.branch_id ?? req.body?.branchId);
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
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const filterBranchId = scope.branchId;
      const { branch_id: rawBodyBranchId, branchId: rawBodyBranchIdCamel, ...cleanBody } = req.body || {};

      let targetBranchId = undefined;
      if (rawBodyBranchId !== undefined || rawBodyBranchIdCamel !== undefined) {
        const rawCandidate = rawBodyBranchId !== undefined ? rawBodyBranchId : rawBodyBranchIdCamel;
        const parsedCandidate = DataScope.parseBranchId(rawCandidate);
        if (!scope.isSuperAdmin) {
          if (parsedCandidate && filterBranchId && parsedCandidate !== Number(filterBranchId)) {
            return ApiResponse.error(res, 'Only Super Admin can reassign a teacher to a different branch.', null, 403);
          }
        } else if (rawCandidate !== null && String(rawCandidate).trim() !== '') {
          if (!parsedCandidate) {
            return ApiResponse.error(res, 'Invalid branch selected for this school.', null, 400);
          }
          targetBranchId = await scope.resolveBranchForCreate(parsedCandidate);
        }
      }

      const updated = await TeacherModel.updateTeacher(
        req.params.id,
        schoolId,
        {
          ...cleanBody,
          ...(targetBranchId !== undefined ? { branch_id: targetBranchId } : {}),
        },
        filterBranchId,
        { isSuperAdmin: scope.isSuperAdmin }
      );
      if (!updated) return ApiResponse.error(res, 'Teacher record not found.', null, 404);
      return ApiResponse.success(res, 'Teacher updated successfully.', null);
    } catch (error) {
      next(error);
    }
  }

  static async deleteTeacher(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const deleted = await TeacherModel.deleteTeacher(req.params.id, scope.schoolId, scope.branchId);
      if (!deleted) return ApiResponse.error(res, 'Teacher record not found.', null, 404);
      return ApiResponse.success(res, 'Teacher deleted successfully.', null);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = AdminTeacherController;
