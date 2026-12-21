const SalaryDateModel = require('../models/salaryDate.model');
const ApiResponse = require('../utils/api.response');
const DataScope = require('../utils/dataScope.util');

class AdminSalaryDateController {
  static async getSalaryDates(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { page = 1, limit = 10, search = '', salary_month = null } = req.query;
      const offset = (Number(page) - 1) * Number(limit);

      const [{ total, rows }, activeSetting] = await Promise.all([
        SalaryDateModel.getAllSalaryDates(schoolId, {
          search,
          limit,
          offset,
          branchId,
        }),
        SalaryDateModel.getActiveSalaryDateSetting(schoolId, branchId, salary_month),
      ]);

      return ApiResponse.success(res, 'Salary dates fetched successfully.', {
        salaryDates: rows,
        activeSalaryDate: activeSetting,
        configured_salary_date: activeSetting?.configured_salary_date || null,
        pagination: {
          total,
          page: Number(page),
          limit: Number(limit),
          totalPages: Math.ceil(total / Number(limit)) || 1,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async createSalaryDate(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      let branchId;
      if (scope.isSuperAdmin) {
        const rawBodyBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
        if (rawBodyBranch !== undefined) {
          const parsed = DataScope.parseBranchId(rawBodyBranch);
          branchId = parsed ? await scope.resolveBranchForCreate(parsed) : null;
        } else {
          branchId = scope.branchId;
        }
      } else {
        branchId = await scope.resolveBranchForCreate();
      }
      const { salary_date, status = 1 } = req.body;
      if (!salary_date) {
        return ApiResponse.error(res, 'Salary date is required.', null, 400);
      }

      const newId = await SalaryDateModel.createSalaryDate(schoolId, { branch_id: branchId, salary_date, status });
      const activeSetting = await SalaryDateModel.getActiveSalaryDateSetting(schoolId, branchId);
      return ApiResponse.success(res, 'Salary date added successfully.', {
        id: newId,
        activeSalaryDate: activeSetting,
        configured_salary_date: activeSetting?.configured_salary_date || salary_date,
      }, 201);
    } catch (error) {
      next(error);
    }
  }

  static async updateSalaryDate(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const callerBranchId = scope.isSuperAdmin ? null : scope.branchId;
      const { id } = req.params;
      const { salary_date, status = 1, branch_id, branchId: camelBranchId } = req.body;
      if (!salary_date) {
        return ApiResponse.error(res, 'Salary date is required.', null, 400);
      }

      const existing = await SalaryDateModel.getSalaryDateById(id, schoolId, null);
      if (!existing) {
        return ApiResponse.error(res, 'Salary date record not found.', null, 404);
      }
      if (!scope.isSuperAdmin && (!existing.branch_id || Number(existing.branch_id) !== Number(scope.branchId))) {
        return ApiResponse.error(
          res,
          !existing.branch_id
            ? 'Only Super Admins can modify school-wide salary dates.'
            : 'You do not have permission to modify salary dates from another branch.',
          null,
          403
        );
      }

      let targetBranchId = undefined;
      if (scope.isSuperAdmin) {
        const rawBodyBranch = branch_id !== undefined ? branch_id : camelBranchId;
        if (rawBodyBranch !== undefined) {
          const parsed = DataScope.parseBranchId(rawBodyBranch);
          targetBranchId = parsed ? await scope.resolveBranchForCreate(parsed) : null;
        }
      }

      const updated = await SalaryDateModel.updateSalaryDate(
        id,
        schoolId,
        { branch_id: targetBranchId, salary_date, status },
        callerBranchId
      );
      if (!updated) {
        return ApiResponse.error(res, 'Salary date record not found.', null, 404);
      }
      const activeSetting = await SalaryDateModel.getActiveSalaryDateSetting(schoolId, scope.branchId);
      return ApiResponse.success(res, 'Salary date updated successfully.', {
        activeSalaryDate: activeSetting,
        configured_salary_date: activeSetting?.configured_salary_date || salary_date,
      });
    } catch (error) {
      next(error);
    }
  }

  static async deleteSalaryDate(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const callerBranchId = scope.isSuperAdmin ? null : scope.branchId;
      const { id } = req.params;

      const existing = await SalaryDateModel.getSalaryDateById(id, schoolId, null);
      if (!existing) {
        return ApiResponse.error(res, 'Salary date record not found.', null, 404);
      }
      if (!scope.isSuperAdmin && (!existing.branch_id || Number(existing.branch_id) !== Number(scope.branchId))) {
        return ApiResponse.error(
          res,
          !existing.branch_id
            ? 'Only Super Admins can delete school-wide salary dates.'
            : 'You do not have permission to delete salary dates from another branch.',
          null,
          403
        );
      }

      const deleted = await SalaryDateModel.deleteSalaryDate(id, schoolId, callerBranchId);
      if (!deleted) {
        return ApiResponse.error(res, 'Salary date record not found.', null, 404);
      }
      return ApiResponse.success(res, 'Salary date deleted successfully.');
    } catch (error) {
      next(error);
    }
  }
}

module.exports = AdminSalaryDateController;
