const express = require('express');
const router = express.Router();
const authenticateToken = require('../middlewares/auth.middleware');
const rbacMiddleware = require('../middlewares/rbac.middleware');
const AdminInventoryController = require('../controllers/adminInventory.controller');

router.use(authenticateToken);

// 0. Dynamic Schema Options for All Inventory Dropdowns
router.get('/options', AdminInventoryController.getOptions);

// 1. Tenant Inventory Settings
router.get('/settings', rbacMiddleware('inventory/settings', 'view'), AdminInventoryController.getSettings);
router.put('/settings', rbacMiddleware('inventory/settings', 'edit'), AdminInventoryController.updateSettings);

// 2. Masters: Categories, Units, Stores, Items
router.get('/categories', rbacMiddleware(['inventory/masters', 'inventory/stock', 'inventory/issuance', 'inventory/requisitions', 'inventory/purchaseOrders'], 'view'), AdminInventoryController.getCategories);
router.post('/categories', rbacMiddleware('inventory/masters', 'add'), AdminInventoryController.createCategory);
router.put('/categories/:id', rbacMiddleware('inventory/masters', 'edit'), AdminInventoryController.updateCategory);
router.delete('/categories/:id', rbacMiddleware('inventory/masters', 'delete'), AdminInventoryController.deleteCategory);

router.get('/units', rbacMiddleware(['inventory/masters', 'inventory/stock'], 'view'), AdminInventoryController.getUnits);
router.post('/units', rbacMiddleware('inventory/masters', 'add'), AdminInventoryController.createUnit);
router.put('/units/:id', rbacMiddleware('inventory/masters', 'edit'), AdminInventoryController.updateUnit);
router.delete('/units/:id', rbacMiddleware('inventory/masters', 'delete'), AdminInventoryController.deleteUnit);

router.get('/store-types', rbacMiddleware(['inventory/masters', 'inventory/stock', 'inventory/issuance', 'inventory/transfers', 'inventory/audits', 'inventory/grn'], 'view'), AdminInventoryController.getStoreTypes);
router.post('/store-types', rbacMiddleware('inventory/masters', 'add'), AdminInventoryController.createStoreType);
router.put('/store-types/:id', rbacMiddleware('inventory/masters', 'edit'), AdminInventoryController.updateStoreType);
router.delete('/store-types/:id', rbacMiddleware('inventory/masters', 'delete'), AdminInventoryController.deleteStoreType);

router.get('/item-types', rbacMiddleware(['inventory/masters', 'inventory/stock', 'inventory/issuance', 'inventory/purchaseOrders', 'inventory/grn', 'inventory/kits', 'inventory/reports'], 'view'), AdminInventoryController.getItemTypes);
router.post('/item-types', rbacMiddleware('inventory/masters', 'add'), AdminInventoryController.createItemType);
router.put('/item-types/:id', rbacMiddleware('inventory/masters', 'edit'), AdminInventoryController.updateItemType);
router.delete('/item-types/:id', rbacMiddleware('inventory/masters', 'delete'), AdminInventoryController.deleteItemType);

router.get('/store-keepers', rbacMiddleware(['inventory/masters', 'inventory/stock'], 'view'), AdminInventoryController.getStoreKeepers);

router.get('/stores', rbacMiddleware(['inventory/masters', 'inventory/stock', 'inventory/issuance', 'inventory/requisitions', 'inventory/transfers', 'inventory/audits', 'inventory/grn'], 'view'), AdminInventoryController.getStores);
router.post('/stores', rbacMiddleware('inventory/masters', 'add'), AdminInventoryController.createStore);
router.put('/stores/:id', rbacMiddleware('inventory/masters', 'edit'), AdminInventoryController.updateStore);
router.delete('/stores/:id', rbacMiddleware('inventory/masters', 'delete'), AdminInventoryController.deleteStore);

router.get('/items', rbacMiddleware(['inventory/masters', 'inventory/stock', 'inventory/issuance', 'inventory/requisitions', 'inventory/purchaseOrders', 'inventory/grn', 'inventory/kits'], 'view'), AdminInventoryController.getItems);
router.get('/items/:id', rbacMiddleware(['inventory/masters', 'inventory/stock', 'inventory/issuance', 'inventory/purchaseOrders', 'inventory/grn', 'inventory/kits'], 'view'), AdminInventoryController.getItemById);
router.post('/items', rbacMiddleware('inventory/masters', 'add'), AdminInventoryController.createItem);
router.put('/items/:id', rbacMiddleware('inventory/masters', 'edit'), AdminInventoryController.updateItem);
router.delete('/items/:id', rbacMiddleware('inventory/masters', 'delete'), AdminInventoryController.deleteItem);

// 3. Suppliers & Rate Cards
router.get('/suppliers', rbacMiddleware(['inventory/suppliers', 'inventory/purchaseOrders', 'inventory/grn'], 'view'), AdminInventoryController.getSuppliers);
router.post('/suppliers', rbacMiddleware('inventory/suppliers', 'add'), AdminInventoryController.createSupplier);
router.put('/suppliers/:id', rbacMiddleware('inventory/suppliers', 'edit'), AdminInventoryController.updateSupplier);
router.delete('/suppliers/:id', rbacMiddleware('inventory/suppliers', 'delete'), AdminInventoryController.deleteSupplier);

router.get('/item-suppliers', rbacMiddleware(['inventory/suppliers', 'inventory/purchaseOrders'], 'view'), AdminInventoryController.getItemSuppliers);
router.post('/item-suppliers', rbacMiddleware('inventory/suppliers', 'add'), AdminInventoryController.upsertItemSupplier);
router.delete('/item-suppliers/:id', rbacMiddleware('inventory/suppliers', 'delete'), AdminInventoryController.deleteItemSupplier);

// 4. Academic Kit Bundles
router.get('/kits', rbacMiddleware(['inventory/kits', 'inventory/issuance', 'feesmanagement/structures'], 'view'), AdminInventoryController.getKitBundles);
router.get('/kits/:id', rbacMiddleware(['inventory/kits', 'inventory/issuance', 'feesmanagement/structures'], 'view'), AdminInventoryController.getKitBundleById);
router.post('/kits', rbacMiddleware('inventory/kits', 'add'), AdminInventoryController.createKitBundle);
router.put('/kits/:id', rbacMiddleware('inventory/kits', 'edit'), AdminInventoryController.updateKitBundle);
router.delete('/kits/:id', rbacMiddleware('inventory/kits', 'delete'), AdminInventoryController.deleteKitBundle);

// 5. Batches & Serialized Assets
router.get('/batches', rbacMiddleware(['inventory/stock', 'inventory/masters', 'inventory/issuance'], 'view'), AdminInventoryController.getStockBatches);
router.get('/serials', rbacMiddleware(['inventory/stock', 'inventory/masters', 'inventory/issuance'], 'view'), AdminInventoryController.getAssetSerials);

// 6. Procurement (Requisitions -> PO -> GRN)
router.get('/requisitions', rbacMiddleware(['inventory/requisitions', 'inventory/purchaseOrders', 'inventory/issuance'], 'view'), AdminInventoryController.getRequisitions);
router.get('/requisitions/:id', rbacMiddleware(['inventory/requisitions', 'inventory/purchaseOrders', 'inventory/issuance'], 'view'), AdminInventoryController.getRequisitionById);
router.post('/requisitions', rbacMiddleware('inventory/requisitions', 'add'), AdminInventoryController.createRequisition);
router.put('/requisitions/:id', rbacMiddleware('inventory/requisitions', 'edit'), AdminInventoryController.updateRequisition);
router.put('/requisitions/:id/review', rbacMiddleware('inventory/requisitions', 'edit'), AdminInventoryController.reviewRequisition);

router.get('/purchase-orders', rbacMiddleware(['inventory/purchaseOrders', 'inventory/grn'], 'view'), AdminInventoryController.getPurchaseOrders);
router.get('/purchase-orders/:id', rbacMiddleware(['inventory/purchaseOrders', 'inventory/grn'], 'view'), AdminInventoryController.getPurchaseOrderById);
router.post('/purchase-orders', rbacMiddleware('inventory/purchaseOrders', 'add'), AdminInventoryController.createPurchaseOrder);
router.put('/purchase-orders/:id/status', rbacMiddleware('inventory/purchaseOrders', 'edit'), AdminInventoryController.updatePurchaseOrderStatus);

router.get('/grn', rbacMiddleware('inventory/grn', 'view'), AdminInventoryController.getGrns);
router.post('/grn', rbacMiddleware('inventory/grn', 'add'), AdminInventoryController.postGrn);

// 7. Issuance, Returns & No-Dues Check
router.get('/issues', rbacMiddleware(['inventory/issuance', 'inventory/returns'], 'view'), AdminInventoryController.getIssues);
router.post('/issues', rbacMiddleware('inventory/issuance', 'add'), AdminInventoryController.createIssue);

router.get('/returns', rbacMiddleware('inventory/returns', 'view'), AdminInventoryController.getReturns);
router.post('/returns', rbacMiddleware('inventory/returns', 'add'), AdminInventoryController.processReturn);

router.get('/no-dues', rbacMiddleware(['inventory/returns', 'inventory/issuance', 'certificate/certificatecreate'], 'view'), AdminInventoryController.checkNoDues);

// 8. Two-Phase Stock Transfers
router.get('/transfers', rbacMiddleware('inventory/transfers', 'view'), AdminInventoryController.getTransfers);
router.post('/transfers', rbacMiddleware('inventory/transfers', 'add'), AdminInventoryController.createTransfer);
router.put('/transfers/:id/dispatch', rbacMiddleware('inventory/transfers', 'edit'), AdminInventoryController.dispatchTransfer);
router.put('/transfers/:id/receive', rbacMiddleware('inventory/transfers', 'edit'), AdminInventoryController.receiveTransfer);

// 9. Physical Audits, Bin Card Ledger & Reports
router.get('/audits', rbacMiddleware('inventory/audits', 'view'), AdminInventoryController.getAudits);
router.post('/audits', rbacMiddleware('inventory/audits', 'add'), AdminInventoryController.createAudit);
router.put('/audits/:id/approve', rbacMiddleware('inventory/audits', 'edit'), AdminInventoryController.approveAudit);

router.get('/ledger', rbacMiddleware(['inventory/reports', 'inventory/stock'], 'view'), AdminInventoryController.getStockLedger);
router.get('/overview', rbacMiddleware(['inventory/reports', 'inventory/stock', 'inventory/masters'], 'view'), AdminInventoryController.getOverviewMetrics);

module.exports = router;
