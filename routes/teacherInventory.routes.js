const express = require('express');
const router = express.Router();
const authenticateToken = require('../middlewares/auth.middleware');
const rbacMiddleware = require('../middlewares/rbac.middleware');
const TeacherInventoryController = require('../controllers/teacherInventory.controller');

router.use(authenticateToken);
router.use(rbacMiddleware(['Teacher', 'Admin', 'Super Admin']));

router.get('/catalog', TeacherInventoryController.getCatalogAndStores);
router.get('/requisitions', TeacherInventoryController.getMyRequisitions);
router.post('/requisitions', TeacherInventoryController.createRequisition);
router.get('/custody', TeacherInventoryController.getMyCustodyAndIssues);

module.exports = router;
