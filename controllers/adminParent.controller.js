const ParentModel = require('../models/parent.model');
const ApiResponse = require('../utils/api.response');
const DataScope = require('../utils/dataScope.util');

class AdminParentController {
  static async getAllParents(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const paramsSrc = { ...req.query, ...req.body };

      const search = paramsSrc.search || '';
      const name = paramsSrc.name || '';
      const email = paramsSrc.email || '';
      const classId = paramsSrc.classId || paramsSrc.class || paramsSrc.class_id || '';
      const sectionId = paramsSrc.sectionId || paramsSrc.section || paramsSrc.section_id || '';
      const status = paramsSrc.status !== undefined ? paramsSrc.status : '';
      const page = Math.max(1, parseInt(paramsSrc.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(paramsSrc.limit, 10) || 12));
      const offset = (page - 1) * limit;

      const branchId = scope.branchId;

      const { parents, total } = await ParentModel.getAll(schoolId, {
        search: String(search).trim(),
        name: String(name).trim(),
        email: String(email).trim(),
        classId,
        sectionId,
        status,
        branchId,
        limit,
        offset,
      });

      const totalPages = Math.ceil(total / limit) || 1;

      return ApiResponse.success(res, 'Parents fetched successfully.', {
        parents,
        pagination: {
          total,
          page,
          limit,
          totalPages,
          hasMore: page < totalPages,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getParentById(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      const parentId = req.params.id;

      const parent = await ParentModel.getById(parentId, schoolId, branchId);

      if (!parent) {
        return ApiResponse.error(res, 'Parent record not found.', null, 404);
      }

      return ApiResponse.success(res, 'Parent details fetched successfully.', { parent });
    } catch (error) {
      next(error);
    }
  }

  static async checkDuplicate(req, res, next) {
    try {
      DataScope.getDataScope(req);
      const email = req.body?.email || req.query?.email || '';
      const existingAccount = email ? await ParentModel.findAccountByEmail(email) : null;

      return ApiResponse.success(res, 'Duplicate check completed.', {
        isEmailDuplicate: false,
        isPhoneDuplicate: false,
        linkedExistingAccount: Boolean(existingAccount),
        message: '',
      });
    } catch (error) {
      next(error);
    }
  }

  static async checkEmail(req, res, next) {
    try {
      DataScope.getDataScope(req);
      const email = req.body?.email || req.query?.email || '';
      const existingAccount = email ? await ParentModel.findAccountByEmail(email) : null;
      return ApiResponse.success(res, 'Email is available.', {
        exists: false,
        linkedExistingAccount: Boolean(existingAccount),
        message: '',
      });
    } catch (error) {
      next(error);
    }
  }

  static async checkPhone(req, res, next) {
    try {
      DataScope.getDataScope(req);
      return ApiResponse.success(res, 'Mobile number is available.', {
        exists: false,
        message: '',
      });
    } catch (error) {
      next(error);
    }
  }

  static async createParent(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const { first_name } = req.body || {};

      if (!first_name) {
        return ApiResponse.error(res, 'First name is required.', null, 400);
      }

      const branchId = await scope.resolveBranchForCreate(req.body?.branch_id || req.body?.branchId);
      const insertId = await ParentModel.create(schoolId, { ...(req.body || {}), branch_id: branchId }, branchId);

      return ApiResponse.success(res, 'Parent registered successfully.', { id: insertId }, 201);
    } catch (error) {
      next(error);
    }
  }

  static async updateParent(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      const parentId = req.params.id;
      const { first_name } = req.body || {};

      if (!first_name) {
        return ApiResponse.error(res, 'First name is required.', null, 400);
      }

      const updated = await ParentModel.update(parentId, schoolId, req.body, branchId);

      if (!updated) {
        return ApiResponse.error(res, 'Parent record update failed or not found.', null, 404);
      }

      return ApiResponse.success(res, 'Parent profile updated successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async deleteParent(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      const parentId = req.params.id;

      const deleted = await ParentModel.delete(parentId, schoolId, branchId);

      if (!deleted) {
        return ApiResponse.error(res, 'Parent record delete failed or not found.', null, 404);
      }

      return ApiResponse.success(res, 'Parent record deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async linkStudentParent(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      const { student_id, father_id, mother_id, guardian_id } = req.body || {};

      if (!student_id) {
        return ApiResponse.error(res, 'Student selection is required.', null, 400);
      }

      await ParentModel.linkStudentToParent(schoolId, {
        student_id,
        father_id,
        mother_id,
        guardian_id,
        branch_id: branchId,
      });

      return ApiResponse.success(res, 'Student parent link updated successfully.');
    } catch (error) {
      next(error);
    }
  }
}

module.exports = AdminParentController;
