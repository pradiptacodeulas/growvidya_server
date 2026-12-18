const express = require('express');
const router = express.Router();
const AdminStudentController = require('../controllers/adminStudent.controller');
const authMiddleware = require('../middlewares/auth.middleware');
const rbacMiddleware = require('../middlewares/rbac.middleware');

// All student admin routes require JWT authentication
router.use(authMiddleware);

// Read-only queries (Accessible by Super Admin, Admin, Teacher, and Fees Management staff)
const studentViewModules = [
  'ward/students',
  'feesmanagement/invoices',
  'feesmanagement/payments',
  'feesmanagement/allocations',
  'feesmanagement/structures',
];
router.get('/', rbacMiddleware(['Super Admin', 'Admin', 'Teacher'], studentViewModules, 'view'), AdminStudentController.getAllStudents);
router.post('/filter', rbacMiddleware(['Super Admin', 'Admin', 'Teacher'], studentViewModules, 'view'), AdminStudentController.getAllStudents);
router.post('/search', rbacMiddleware(['Super Admin', 'Admin', 'Teacher'], studentViewModules, 'view'), AdminStudentController.getAllStudents);

// Check email, admission number, and roll number duplicate availability
router.get('/check-email', rbacMiddleware(['Super Admin', 'Admin'], 'ward/students', 'view'), AdminStudentController.checkEmail);
router.get('/check-admission-number', rbacMiddleware(['Super Admin', 'Admin'], 'ward/students', 'view'), AdminStudentController.checkAdmissionNumber);
router.get('/check-roll-number', rbacMiddleware(['Super Admin', 'Admin'], 'ward/students', 'view'), AdminStudentController.checkRollNumber);
router.get('/search-siblings', rbacMiddleware(['Super Admin', 'Admin'], 'ward/students', 'view'), AdminStudentController.searchSiblingCandidates);

// Student activities management (Accessible by Super Admin, Admin, Teacher)
router.get('/activities/list', rbacMiddleware(['Super Admin', 'Admin', 'Teacher'], 'ward/students', 'view'), AdminStudentController.getActivitiesList);
router.post('/activities/bulk', rbacMiddleware(['Super Admin', 'Admin', 'Teacher'], 'ward/students', 'edit'), AdminStudentController.bulkAddActivities);
router.post('/promote', rbacMiddleware(['Super Admin', 'Admin'], 'ward/students', 'edit'), AdminStudentController.promoteStudents);
router.get('/promotion-target-status', rbacMiddleware(['Super Admin', 'Admin', 'Teacher'], 'ward/students', 'view'), AdminStudentController.getPromotionTargetStatus);
router.get('/promotion-history', rbacMiddleware(['Super Admin', 'Admin', 'Teacher'], 'ward/students', 'view'), AdminStudentController.getPromotionHistory);
router.post('/:id/activity', rbacMiddleware(['Super Admin', 'Admin', 'Teacher'], 'ward/students', 'edit'), AdminStudentController.addActivity);
router.put('/activity/:activityId', rbacMiddleware(['Super Admin', 'Admin', 'Teacher'], 'ward/students', 'edit'), AdminStudentController.updateActivity);
router.delete('/activity/:activityId', rbacMiddleware(['Super Admin', 'Admin', 'Teacher'], 'ward/students', 'delete'), AdminStudentController.deleteActivity);

// Student details view (Accessible by Super Admin, Admin, Teacher)
router.get('/:id', rbacMiddleware(['Super Admin', 'Admin', 'Teacher'], 'ward/students', 'view'), AdminStudentController.getStudentById);

// Student core record mutations (Strictly Super Admin & Admin - Teachers cannot create, edit details, or delete students)
router.post('/', rbacMiddleware(['Super Admin', 'Admin'], 'ward/students', 'add'), AdminStudentController.createStudent);
router.put('/:id', rbacMiddleware(['Super Admin', 'Admin'], 'ward/students', 'edit'), AdminStudentController.updateStudent);
router.delete('/:id', rbacMiddleware(['Super Admin', 'Admin'], 'ward/students', 'delete'), AdminStudentController.deleteStudent);

module.exports = router;
