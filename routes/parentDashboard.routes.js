const express = require('express');
const router = express.Router();
const ParentDashboardController = require('../controllers/parentDashboard.controller');
const authMiddleware = require('../middlewares/auth.middleware');
const { requireParentRole } = require('../utils/studentContext.util');

router.use(authMiddleware);
router.use(requireParentRole);
router.get('/', ParentDashboardController.getDashboardData);

module.exports = router;
