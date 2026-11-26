const express = require('express');
const router = express.Router();
const authenticateToken = require('../middlewares/auth.middleware');
const rbacMiddleware = require('../middlewares/rbac.middleware');
const StudentLibraryController = require('../controllers/studentLibrary.controller');

router.use(authenticateToken);
router.use(rbacMiddleware(['Student', 'Parent', 'Admin', 'Super Admin']));

router.get('/overview', StudentLibraryController.getMyLibraryOverview);
router.put('/circulations/:id/renew', StudentLibraryController.selfRenewLoan);
router.post('/reservations', StudentLibraryController.createReservation);

module.exports = router;
