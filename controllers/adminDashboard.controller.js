const DashboardModel = require('../models/dashboard.model');
const ApiResponse = require('../utils/api.response');
const DataScope = require('../utils/dataScope.util');

class AdminDashboardController {
  static async getStats(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const stats = await DashboardModel.getDashboardStats(scope.schoolId, scope.branchId);
      return ApiResponse.success(res, 'Dashboard stats fetched successfully.', stats);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = AdminDashboardController;
