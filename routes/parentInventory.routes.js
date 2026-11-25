const express = require('express');
const router = express.Router();
const authenticateToken = require('../middlewares/auth.middleware');
const rbacMiddleware = require('../middlewares/rbac.middleware');
const StudentInventoryController = require('../controllers/studentInventory.controller');

router.use(authenticateToken);
router.use(rbacMiddleware(['Parent', 'Student', 'Admin', 'Super Admin']));

router.get('/child-kits', StudentInventoryController.getMyKitsAndIssues);

module.exports = router;
