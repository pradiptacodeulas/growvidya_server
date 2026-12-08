const DataScope = require('../utils/dataScope.util');
const ApiResponse = require('../utils/api.response');
const InventorySettingModel = require('../models/inventorySetting.model');
const InventoryCatalogModel = require('../models/inventoryCatalog.model');
const InventoryStockModel = require('../models/inventoryStock.model');
const InventoryProcurementModel = require('../models/inventoryProcurement.model');
const InventoryIssueModel = require('../models/inventoryIssue.model');
const InventoryTransferModel = require('../models/inventoryTransfer.model');
const InventoryAuditReportModel = require('../models/inventoryAuditReport.model');

const getActorUserId = (req) => Number(req.user?.id || req.user?.userId || req.user?.staff_id) || null;

class AdminInventoryController {
  // =========================================================
  // 1. TENANT SETTINGS & DYNAMIC SCHEMA OPTIONS
  // =========================================================
  static async getOptions(req, res, next) {
    try {
      DataScope.getDataScope(req);
      const options = await InventorySettingModel.getDynamicDropdownOptions();
      return ApiResponse.success(res, 'Inventory dynamic dropdown options fetched successfully.', options);
    } catch (err) {
      next(err);
    }
  }

  static async getSettings(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const settings = await InventorySettingModel.getSettings(scope.schoolId);
      return ApiResponse.success(res, 'Inventory settings fetched successfully.', settings);
    } catch (err) {
      next(err);
    }
  }

  static async updateSettings(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const updated = await InventorySettingModel.updateSettings(scope.schoolId, req.body);
      return ApiResponse.success(res, 'Inventory settings updated successfully.', updated);
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 2. MASTER CATALOG (Categories, UOMs, Stores, Items)
  // =========================================================
  static async getCategories(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryCatalogModel.getCategories(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Categories fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createCategory(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const branchId = req.body.branch_id ? await scope.resolveBranchForCreate(req.body.branch_id) : scope.branchId;
      const id = await InventoryCatalogModel.createCategory(scope.schoolId, {
        ...req.body,
        branch_id: req.body.is_school_wide ? null : branchId,
      });
      return ApiResponse.success(res, 'Category created successfully.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateCategory(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const branchId = req.body.branch_id ? await scope.resolveBranchForCreate(req.body.branch_id) : scope.branchId;
      await InventoryCatalogModel.updateCategory(req.params.id, scope.schoolId, {
        ...req.body,
        branch_id: req.body.is_school_wide ? null : branchId,
      });
      return ApiResponse.success(res, 'Category updated successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteCategory(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await InventoryCatalogModel.deleteCategory(req.params.id, scope.schoolId);
      return ApiResponse.success(res, 'Category deleted successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async getUnits(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryCatalogModel.getUnits(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Units of measure fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createUnit(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const branchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const id = await InventoryCatalogModel.createUnit(scope.schoolId, {
        ...req.body,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Unit of measure created successfully.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateUnit(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await InventoryCatalogModel.updateUnit(req.params.id, scope.schoolId, req.body);
      return ApiResponse.success(res, 'Unit of measure updated successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteUnit(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await InventoryCatalogModel.deleteUnit(req.params.id, scope.schoolId);
      return ApiResponse.success(res, 'Unit of measure deleted successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async getStoreTypes(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryCatalogModel.getStoreTypes(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Store types fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createStoreType(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const isSchoolWide = scope.isSuperAdmin && (Boolean(req.body.is_school_wide) || !scope.branchId);
      const branchId = isSchoolWide
        ? null
        : req.body.branch_id
        ? await scope.resolveBranchForCreate(req.body.branch_id)
        : scope.branchId;
      const id = await InventoryCatalogModel.createStoreType(scope.schoolId, {
        ...req.body,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Store type created successfully.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateStoreType(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const isSchoolWide = scope.isSuperAdmin && (Boolean(req.body.is_school_wide) || !scope.branchId);
      const branchId = isSchoolWide
        ? null
        : req.body.branch_id
        ? await scope.resolveBranchForCreate(req.body.branch_id)
        : scope.branchId;
      await InventoryCatalogModel.updateStoreType(req.params.id, scope.schoolId, {
        ...req.body,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Store type updated successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteStoreType(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await InventoryCatalogModel.deleteStoreType(req.params.id, scope.schoolId);
      return ApiResponse.success(res, 'Store type deleted successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async getItemTypes(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryCatalogModel.getItemTypes(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Item types fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createItemType(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const isSchoolWide = scope.isSuperAdmin && (Boolean(req.body.is_school_wide) || !scope.branchId);
      const branchId = isSchoolWide
        ? null
        : req.body.branch_id
        ? await scope.resolveBranchForCreate(req.body.branch_id)
        : scope.branchId;
      const id = await InventoryCatalogModel.createItemType(scope.schoolId, {
        ...req.body,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Item type created successfully.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateItemType(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const isSchoolWide = scope.isSuperAdmin && (Boolean(req.body.is_school_wide) || !scope.branchId);
      const branchId = isSchoolWide
        ? null
        : req.body.branch_id
        ? await scope.resolveBranchForCreate(req.body.branch_id)
        : scope.branchId;
      await InventoryCatalogModel.updateItemType(req.params.id, scope.schoolId, {
        ...req.body,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Item type updated successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteItemType(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await InventoryCatalogModel.deleteItemType(req.params.id, scope.schoolId);
      return ApiResponse.success(res, 'Item type deleted successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async getStoreKeepers(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryCatalogModel.getStoreKeepers(scope.schoolId, scope.branchId);
      return ApiResponse.success(res, 'Store keepers fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async getStores(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryCatalogModel.getStores(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Stores fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createStore(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const id = await InventoryCatalogModel.createStore(scope.schoolId, resolvedBranchId, req.body);
      return ApiResponse.success(res, 'Store created successfully.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateStore(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      await InventoryCatalogModel.updateStore(req.params.id, scope.schoolId, resolvedBranchId, req.body);
      return ApiResponse.success(res, 'Store updated successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteStore(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await InventoryCatalogModel.deleteStore(req.params.id, scope.schoolId);
      return ApiResponse.success(res, 'Store deleted successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async getItems(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryCatalogModel.getItems(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Items catalog fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async getItemById(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const item = await InventoryCatalogModel.getItemById(req.params.id, scope.schoolId, scope.branchId);
      if (!item) {
        return ApiResponse.notFound(res, 'Catalog item not found.');
      }
      return ApiResponse.success(res, 'Catalog item fetched successfully.', item);
    } catch (err) {
      next(err);
    }
  }

  static async createItem(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const branchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const id = await InventoryCatalogModel.createItem(scope.schoolId, {
        ...req.body,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Catalog item created successfully.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateItem(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const branchId = await scope.resolveBranchForCreate(req.body.branch_id);
      await InventoryCatalogModel.updateItem(req.params.id, scope.schoolId, {
        ...req.body,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Catalog item updated successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteItem(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await InventoryCatalogModel.deleteItem(req.params.id, scope.schoolId);
      return ApiResponse.success(res, 'Catalog item deleted successfully.');
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 3. SUPPLIERS & RATE CARDS
  // =========================================================
  static async getSuppliers(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryCatalogModel.getSuppliers(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Suppliers fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createSupplier(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const branchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const id = await InventoryCatalogModel.createSupplier(scope.schoolId, {
        ...req.body,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Supplier created successfully.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateSupplier(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const branchId = await scope.resolveBranchForCreate(req.body.branch_id);
      await InventoryCatalogModel.updateSupplier(req.params.id, scope.schoolId, {
        ...req.body,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Supplier updated successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteSupplier(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await InventoryCatalogModel.deleteSupplier(req.params.id, scope.schoolId);
      return ApiResponse.success(res, 'Supplier deleted successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async getItemSuppliers(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryCatalogModel.getItemSuppliers(scope.schoolId, req.query);
      return ApiResponse.success(res, 'Vendor rate cards fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async upsertItemSupplier(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const id = await InventoryCatalogModel.upsertItemSupplier(scope.schoolId, req.body);
      return ApiResponse.success(res, 'Vendor rate card saved successfully.', { id });
    } catch (err) {
      next(err);
    }
  }

  static async deleteItemSupplier(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await InventoryCatalogModel.deleteItemSupplier(req.params.id, scope.schoolId);
      return ApiResponse.success(res, 'Vendor rate card removed successfully.');
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 4. ACADEMIC KIT BUNDLES
  // =========================================================
  static async getKitBundles(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryCatalogModel.getKitBundles(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Academic kit bundles fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async getKitBundleById(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const bundle = await InventoryCatalogModel.getKitBundleById(req.params.id, scope.schoolId, scope.branchId);
      if (!bundle) {
        return ApiResponse.notFound(res, 'Academic kit bundle not found.');
      }
      return ApiResponse.success(res, 'Academic kit bundle fetched successfully.', bundle);
    } catch (err) {
      next(err);
    }
  }

  static async createKitBundle(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const branchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const id = await InventoryCatalogModel.saveKitBundle(scope.schoolId, {
        ...req.body,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Academic kit bundle created successfully.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateKitBundle(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const branchId = await scope.resolveBranchForCreate(req.body.branch_id);
      await InventoryCatalogModel.saveKitBundle(
        scope.schoolId,
        { ...req.body, branch_id: branchId },
        req.params.id
      );
      return ApiResponse.success(res, 'Academic kit bundle updated successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteKitBundle(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await InventoryCatalogModel.deleteKitBundle(req.params.id, scope.schoolId);
      return ApiResponse.success(res, 'Academic kit bundle deleted successfully.');
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 5. STOCK BALANCES, BATCHES, SERIALS & OPENING STOCK
  // =========================================================
  static async getStockBalances(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryStockModel.getStockBalances(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Live stock balances fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async getStockBatches(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryStockModel.getStockBatches(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Stock batches fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async getAssetSerials(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryStockModel.getAssetSerials(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Serialized assets fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async postOpeningStock(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const actorUserId = getActorUserId(req);
      const result = await InventoryStockModel.postOpeningStock(scope.schoolId, actorUserId, req.body);
      return ApiResponse.success(res, 'Opening stock posted successfully.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 6. PROCUREMENT (Requisitions -> PO -> GRN)
  // =========================================================
  static async getRequisitions(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryProcurementModel.getRequisitions(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Requisitions fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createRequisition(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const result = await InventoryProcurementModel.createRequisition(
        scope.schoolId,
        resolvedBranchId,
        { roleType: 'ADMIN_USER', userId: getActorUserId(req) },
        req.body
      );
      return ApiResponse.success(res, 'Requisition created successfully.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async reviewRequisition(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await InventoryProcurementModel.reviewRequisition(
        req.params.id,
        scope.schoolId,
        getActorUserId(req),
        req.body
      );
      return ApiResponse.success(res, 'Requisition review updated successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async getPurchaseOrders(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryProcurementModel.getPurchaseOrders(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Purchase orders fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createPurchaseOrder(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const result = await InventoryProcurementModel.createPurchaseOrder(
        scope.schoolId,
        resolvedBranchId,
        getActorUserId(req),
        req.body
      );
      return ApiResponse.success(res, 'Purchase order created successfully.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updatePurchaseOrderStatus(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await InventoryProcurementModel.updatePurchaseOrderStatus(
        req.params.id,
        scope.schoolId,
        getActorUserId(req),
        scope.isSuperAdmin,
        req.body
      );
      return ApiResponse.success(res, 'Purchase order status updated successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async getGrns(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryProcurementModel.getGrns(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Goods receipt notes fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async postGrn(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const idempotencyKey = req.headers['x-idempotency-key'] || req.body.idempotency_key || null;
      const result = await InventoryProcurementModel.postGrn(
        scope.schoolId,
        resolvedBranchId,
        getActorUserId(req),
        { ...req.body, idempotency_key: idempotencyKey }
      );
      return ApiResponse.success(res, 'Goods Receipt Note (GRN) posted and stock updated.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 7. ISSUANCE, RETURNS & NO-DUES CLEARANCE
  // =========================================================
  static async getIssues(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryIssueModel.getIssues(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Stock issuances fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createIssue(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const idempotencyKey = req.headers['x-idempotency-key'] || req.body.idempotency_key || null;
      const result = await InventoryIssueModel.createIssue(
        scope.schoolId,
        resolvedBranchId,
        getActorUserId(req),
        { ...req.body, idempotency_key: idempotencyKey }
      );
      return ApiResponse.success(res, 'Stock issued successfully.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async getReturns(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryIssueModel.getReturns(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Stock returns fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async processReturn(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const result = await InventoryIssueModel.processReturn(
        scope.schoolId,
        resolvedBranchId,
        getActorUserId(req),
        req.body
      );
      return ApiResponse.success(res, 'Return processed successfully.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async checkNoDues(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const result = await InventoryIssueModel.checkNoDues(scope.schoolId, {
        recipientType: req.query.recipient_type || 'STUDENT',
        recipientId: req.query.recipient_id || req.params.recipientId,
      });
      return ApiResponse.success(res, 'No-Dues status checked successfully.', result);
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 8. TWO-PHASE STOCK TRANSFERS
  // =========================================================
  static async getTransfers(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryTransferModel.getTransfers(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Stock transfers fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createTransfer(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const result = await InventoryTransferModel.createTransfer(
        scope.schoolId,
        getActorUserId(req),
        req.body
      );
      return ApiResponse.success(res, 'Stock transfer created and reserved.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async dispatchTransfer(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const result = await InventoryTransferModel.dispatchTransfer(
        req.params.id,
        scope.schoolId,
        getActorUserId(req),
        req.body
      );
      return ApiResponse.success(res, 'Stock transfer dispatched (IN_TRANSIT).', result);
    } catch (err) {
      next(err);
    }
  }

  static async receiveTransfer(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const result = await InventoryTransferModel.receiveTransfer(
        req.params.id,
        scope.schoolId,
        getActorUserId(req),
        req.body
      );
      return ApiResponse.success(res, 'Stock transfer received at destination store.', result);
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 9. PHYSICAL STOCK AUDITS & REPORTS
  // =========================================================
  static async getAudits(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryAuditReportModel.getAudits(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Physical stock audits fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createAudit(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const result = await InventoryAuditReportModel.createAudit(
        scope.schoolId,
        resolvedBranchId,
        getActorUserId(req),
        req.body
      );
      return ApiResponse.success(res, 'Physical stock audit recorded.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async approveAudit(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const result = await InventoryAuditReportModel.approveAndPostAudit(
        req.params.id,
        scope.schoolId,
        getActorUserId(req),
        scope.isSuperAdmin
      );
      return ApiResponse.success(res, 'Physical stock audit approved and reconciled to ledger.', result);
    } catch (err) {
      next(err);
    }
  }

  static async getStockLedger(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await InventoryAuditReportModel.getStockLedger(scope.schoolId, scope.branchId, req.query);
      return ApiResponse.success(res, 'Bin card stock ledger fetched successfully.', list);
    } catch (err) {
      next(err);
    }
  }

  static async getOverviewMetrics(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const metrics = await InventoryAuditReportModel.getInventoryOverviewMetrics(
        scope.schoolId,
        scope.branchId
      );
      return ApiResponse.success(res, 'Inventory overview metrics fetched successfully.', metrics);
    } catch (err) {
      next(err);
    }
  }
}

module.exports = AdminInventoryController;
