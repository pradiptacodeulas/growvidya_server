const express = require('express');
const router = express.Router();
const authenticateToken = require('../middlewares/auth.middleware');
const { requireParentRole } = require('../utils/studentContext.util');
const ParentInventoryController = require('../controllers/parentInventory.controller');

router.use(authenticateToken);
router.use(requireParentRole);

router.get('/child-kits', ParentInventoryController.getChildKitsAndIssues);

module.exports = router;
