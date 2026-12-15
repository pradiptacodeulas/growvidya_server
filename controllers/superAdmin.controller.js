const SuperAdminModel = require('../models/superAdmin.model');
const ApiResponse = require('../utils/api.response');

class SuperAdminController {
  /**
   * Get Super Admin Organization Dashboard Stats
   * Supports optional ?branch_id= query or X-Branch-Id header to filter stats to a specific campus
   */
  static async getDashboard(req, res, next) {
    try {
      const schoolId = req.user?.schoolId || req.user?.school_id;
      if (!schoolId) {
        return ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      }

      const rawQueryBranch = req.query.branch_id ?? req.query.branchId;
      let branchId = null;
      if (rawQueryBranch !== undefined && rawQueryBranch !== null && rawQueryBranch !== '') {
        branchId = rawQueryBranch === 'all' || rawQueryBranch === '0' ? null : Number(rawQueryBranch) || null;
      } else {
        branchId = req.branchId || req.user?.branchId || req.user?.branch_id || null;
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
      const schoolId = req.user?.schoolId || req.user?.school_id;
      if (!schoolId) {
        return ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      }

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
      const schoolId = req.user?.schoolId || req.user?.school_id;
      if (!schoolId) {
        return ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      }

      const branchId = req.params.id;
      if (!branchId || !Number.isInteger(Number(branchId)) || Number(branchId) <= 0) {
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
      const schoolId = req.user?.schoolId || req.user?.school_id;
      if (!schoolId) {
        return ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      }

      const branchId = req.params.id;
      if (!branchId || !Number.isInteger(Number(branchId)) || Number(branchId) <= 0) {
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
      const schoolId = req.user?.schoolId || req.user?.school_id;
      if (!schoolId) {
        return ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      }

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
      const schoolId = req.user?.schoolId || req.user?.school_id;
      if (!schoolId) {
        return ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      }

      const subscription = await SuperAdminModel.getSubscriptionUsage(schoolId);
      return ApiResponse.success(res, 'Subscription usage metrics fetched successfully.', subscription);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = SuperAdminController;
