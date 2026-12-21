const SuperAdminModel = require('../models/superAdmin.model');
const ApiResponse = require('../utils/api.response');
const DataScope = require('../utils/dataScope.util');
const { pool } = require('../config/db.config');

class SuperAdminController {
  static verifySuperAdminContext(req, res) {
    const schoolId = req.user?.schoolId || req.user?.school_id;
    if (!schoolId) {
      ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      return null;
    }
    const adminType = Number(req.user?.adminType ?? req.user?.admin_type);
    const isSuperAdmin = req.isSuperAdmin === true || adminType === 1;
    if (!isSuperAdmin) {
      ApiResponse.error(res, 'Access denied. Only School Super Admin can access organization analytics.', null, 403);
      return null;
    }
    return Number(schoolId);
  }

  /**
   * Get Super Admin Organization Dashboard Stats
   * Always returns consolidated organization-wide metrics unless an explicit ?branch_id= query param is provided.
   * Ignores X-Branch-Id header so always-selected navbar branch never narrows Organization Dashboard.
   */
  static async getDashboard(req, res, next) {
    try {
      const schoolId = SuperAdminController.verifySuperAdminContext(req, res);
      if (!schoolId) return;

      const rawQueryBranch = req.query.branch_id ?? req.query.branchId;
      let branchId = null;

      if (rawQueryBranch !== undefined && rawQueryBranch !== null && String(rawQueryBranch).trim() !== '') {
        const trimmed = String(rawQueryBranch).trim().toLowerCase();
        if (trimmed !== 'all' && trimmed !== '0') {
          const parsed = DataScope.parseBranchId(rawQueryBranch);
          if (!parsed) {
            return ApiResponse.error(res, 'Valid Branch ID parameter is required.', null, 400);
          }
          const [bRows] = await pool.query(
            'SELECT id FROM branch_master WHERE id = ? AND school_id = ? AND status IN (1, 2) LIMIT 1',
            [parsed, schoolId]
          );
          if (!bRows || bRows.length === 0) {
            return ApiResponse.error(res, 'Branch not found or access denied.', null, 404);
          }
          branchId = Number(bRows[0].id);
        }
      }

      const stats = await SuperAdminModel.getOrganizationStats(schoolId, branchId);
      return ApiResponse.success(res, 'Organization dashboard stats fetched successfully.', stats);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Branch Performance List for Organization
   */
  static async getBranches(req, res, next) {
    try {
      const schoolId = SuperAdminController.verifySuperAdminContext(req, res);
      if (!schoolId) return;

      const branches = await SuperAdminModel.getBranchesPerformance(schoolId);
      return ApiResponse.success(res, 'Branches performance retrieved successfully.', branches);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Branch Details for Drill-down View
   */
  static async getBranchById(req, res, next) {
    try {
      const schoolId = SuperAdminController.verifySuperAdminContext(req, res);
      if (!schoolId) return;

      const branchId = DataScope.parseBranchId(req.params.id);
      if (!branchId) {
        return ApiResponse.error(res, 'Valid Branch ID parameter is required.', null, 400);
      }

      const teachersPage = req.query.teachersPage ?? req.query.page ?? 1;
      const teachersLimit = req.query.teachersLimit ?? req.query.limit ?? 10;

      const details = await SuperAdminModel.getBranchDetails(schoolId, branchId, {
        teachersPage,
        teachersLimit,
      });
      if (!details) {
        return ApiResponse.error(res, 'Branch not found or access denied.', null, 404);
      }

      return ApiResponse.success(res, 'Branch details retrieved successfully.', details);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Paginated Faculty Members Assigned to a Branch
   */
  static async getBranchTeachers(req, res, next) {
    try {
      const schoolId = SuperAdminController.verifySuperAdminContext(req, res);
      if (!schoolId) return;

      const branchId = DataScope.parseBranchId(req.params.id);
      if (!branchId) {
        return ApiResponse.error(res, 'Valid Branch ID parameter is required.', null, 400);
      }

      const page = req.query.page ?? 1;
      const limit = req.query.limit ?? 10;

      const result = await SuperAdminModel.getBranchTeachers(schoolId, branchId, { page, limit });
      if (!result) {
        return ApiResponse.error(res, 'Branch not found or access denied.', null, 404);
      }

      return ApiResponse.success(res, 'Branch faculty members retrieved successfully.', result);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Consolidated Storage Breakdown
   */
  static async getStorage(req, res, next) {
    try {
      const schoolId = SuperAdminController.verifySuperAdminContext(req, res);
      if (!schoolId) return;

      const storage = await SuperAdminModel.getStorageBreakdown(schoolId);
      return ApiResponse.success(res, 'Organization storage metrics fetched successfully.', storage);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Subscription Limits and Usage
   */
  static async getSubscription(req, res, next) {
    try {
      const schoolId = SuperAdminController.verifySuperAdminContext(req, res);
      if (!schoolId) return;

      const subscription = await SuperAdminModel.getSubscriptionUsage(schoolId);
      return ApiResponse.success(res, 'Subscription usage metrics fetched successfully.', subscription);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = SuperAdminController;
