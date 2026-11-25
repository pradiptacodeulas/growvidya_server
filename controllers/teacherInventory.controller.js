const DataScope = require('../utils/dataScope.util');
const ApiResponse = require('../utils/api.response');
const InventoryCatalogModel = require('../models/inventoryCatalog.model');
const InventoryProcurementModel = require('../models/inventoryProcurement.model');
const InventoryIssueModel = require('../models/inventoryIssue.model');
const InventorySettingModel = require('../models/inventorySetting.model');

class TeacherInventoryController {
  static getTeacherId(req) {
    return Number(req.user?.teacherId || req.user?.userId || req.user?.id) || null;
  }

  static async getCatalogAndStores(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const [stores, items, options] = await Promise.all([
        InventoryCatalogModel.getStores(scope.schoolId, scope.branchId, { status: 1 }),
        InventoryCatalogModel.getItems(scope.schoolId, scope.branchId, { status: 1 }),
        InventorySettingModel.getDynamicDropdownOptions(),
      ]);
      return ApiResponse.success(res, 'Inventory stores, items, and options loaded.', {
        stores,
        items,
        options,
      });
    } catch (err) {
      next(err);
    }
  }

  static async getMyRequisitions(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const teacherId = TeacherInventoryController.getTeacherId(req);
      const list = await InventoryProcurementModel.getRequisitions(scope.schoolId, scope.branchId, {
        requesterTeacherId: teacherId,
      });
      return ApiResponse.success(res, 'Your requisitions fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createRequisition(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const teacherId = TeacherInventoryController.getTeacherId(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const result = await InventoryProcurementModel.createRequisition(
        scope.schoolId,
        resolvedBranchId,
        { roleType: 'TEACHER', teacherId },
        req.body
      );
      return ApiResponse.success(res, 'Requisition submitted successfully.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async getMyCustodyAndIssues(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const teacherId = TeacherInventoryController.getTeacherId(req);
      const [issues, noDues] = await Promise.all([
        InventoryIssueModel.getIssues(scope.schoolId, scope.branchId, {
          recipientType: 'TEACHER',
          teacherId,
        }),
        InventoryIssueModel.checkNoDues(scope.schoolId, {
          recipientType: 'TEACHER',
          recipientId: teacherId,
        }),
      ]);
      return ApiResponse.success(res, 'Your issued items and active custody loaded.', {
        issues,
        noDues,
      });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = TeacherInventoryController;
