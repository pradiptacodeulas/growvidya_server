const ApiResponse = require('../utils/api.response');
const { resolveParentChildContext } = require('../utils/studentContext.util');
const InventoryCatalogModel = require('../models/inventoryCatalog.model');
const InventoryIssueModel = require('../models/inventoryIssue.model');

class ParentInventoryController {
  static async getChildKitsAndIssues(req, res, next) {
    try {
      const ctx = await resolveParentChildContext(req);
      const [issues, applicableKits, noDues] = await Promise.all([
        InventoryIssueModel.getIssues(ctx.schoolId, ctx.branchId, {
          recipientType: 'STUDENT',
          studentId: ctx.studentId,
        }),
        InventoryCatalogModel.getKitBundles(ctx.schoolId, ctx.branchId, {
          classId: ctx.classId,
          status: 1,
        }),
        InventoryIssueModel.checkNoDues(
          ctx.schoolId,
          {
            recipientType: 'STUDENT',
            recipientId: ctx.studentId,
          },
          ctx.branchId
        ),
      ]);

      return ApiResponse.success(res, 'Child inventory kits, issuances, and dues loaded.', {
        studentId: ctx.studentId,
        issues,
        applicableKits,
        noDues,
      });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = ParentInventoryController;
