const express = require('express');
const router = express.Router();
const TeacherDashboardController = require('../controllers/teacherDashboard.controller');
const authMiddleware = require('../middlewares/auth.middleware');
const authorizeRoles = require('../middlewares/rbac.middleware');

router.get('/', authMiddleware, authorizeRoles('Teacher', 'Super Admin', 'Admin'), TeacherDashboardController.getDashboardData);

module.exports = router;
