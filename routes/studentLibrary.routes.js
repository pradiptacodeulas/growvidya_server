const express = require('express');
const router = express.Router();
const authenticateToken = require('../middlewares/auth.middleware');
const rbacMiddleware = require('../middlewares/rbac.middleware');
const StudentLibraryController = require('../controllers/studentLibrary.controller');

router.use(authenticateToken);
router.use(
  rbacMiddleware(
    ['Student', 'Parent', 'Admin', 'Super Admin'],
    ['library/members', 'library/circulation', 'library/fines'],
    'view'
  )
);

router.get('/overview', StudentLibraryController.getMyLibraryOverview);

module.exports = router;
