const express = require('express');
const router = express.Router();
const authenticateToken = require('../middlewares/auth.middleware');
const { requireParentRole } = require('../utils/studentContext.util');
const ParentLibraryController = require('../controllers/parentLibrary.controller');

router.use(authenticateToken);
router.use(requireParentRole);

router.get('/overview', ParentLibraryController.getChildLibraryOverview);

module.exports = router;
