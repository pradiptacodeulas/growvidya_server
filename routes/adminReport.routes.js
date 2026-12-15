const express = require('express');
const router = express.Router();
const AdminReportController = require('../controllers/adminReport.controller');
const authMiddleware = require('../middlewares/auth.middleware');

const rbacMiddleware = require('../middlewares/rbac.middleware');

// All report routes require JWT authentication
router.use(authMiddleware);

// Dynamic module & action RBAC middleware for report routes
router.use((req, res, next) => {
  if (req.path.includes('/options')) return next();

  let targetModule = ['report/classReport', 'report/studentReport'];
  const path = req.path.toLowerCase();

  if (path.includes('academic-report')) {
    targetModule = ['report/classReport', 'report/studentReport'];
  } else if (path.includes('promotion-report')) {
    targetModule = ['report/promotionReport', 'report/studentReport'];
  } else if (path.includes('attendance-report')) {
    targetModule = 'report/attendanceReport';
  } else if (path.includes('calendar')) {
    targetModule = 'report/calendarReport';
  }

  return rbacMiddleware(targetModule, 'view')(req, res, next);
});

// Options for dropdown filter
router.get('/academic-report/options', AdminReportController.getClassReportOptions);
router.get('/promotion-report/options', AdminReportController.getClassReportOptions);
router.get('/options', AdminReportController.getClassReportOptions);

// Academic Report queries (GET and POST)
router.get('/academic-report', AdminReportController.getAcademicReport);
router.post('/academic-report', AdminReportController.getAcademicReport);

// Promotion & Graduation Report queries (GET and POST)
router.get('/promotion-report', AdminReportController.getPromotionReport);
router.post('/promotion-report', AdminReportController.getPromotionReport);

// Attendance Report queries (GET and POST)
router.get('/attendance-report', AdminReportController.getAttendanceReport);
router.post('/attendance-report', AdminReportController.getAttendanceReport);

// Calendar Events queries (GET and POST)
router.get('/calendar-events', AdminReportController.getCalendarEvents);
router.post('/calendar-events', AdminReportController.getCalendarEvents);
router.get('/calendar-report', AdminReportController.getCalendarEvents);

module.exports = router;
