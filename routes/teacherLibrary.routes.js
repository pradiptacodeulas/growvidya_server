const express = require('express');
const router = express.Router();
const authenticateToken = require('../middlewares/auth.middleware');
const rbacMiddleware = require('../middlewares/rbac.middleware');
const TeacherLibraryController = require('../controllers/teacherLibrary.controller');

router.use(authenticateToken);
router.use(rbacMiddleware(['Teacher', 'Admin', 'Super Admin']));

router.get('/overview', TeacherLibraryController.getCatalogAndMyLibrary);
router.put('/circulations/:id/renew', TeacherLibraryController.selfRenewLoan);
router.post('/reservations', TeacherLibraryController.createReservation);

module.exports = router;
