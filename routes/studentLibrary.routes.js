const express = require('express');
const router = express.Router();
const authenticateToken = require('../middlewares/auth.middleware');
const { requireStudentRole } = require('../utils/studentContext.util');
const StudentLibraryController = require('../controllers/studentLibrary.controller');

router.use(authenticateToken);
router.use(requireStudentRole);

router.get('/overview', StudentLibraryController.getMyLibraryOverview);

module.exports = router;
