const express = require('express');
const router = express.Router();
const authMiddleware = require('../middlewares/auth.middleware');
const subscriptionGuard = require('../middlewares/subscriptionGuard.middleware');
const { authLoginLimiter } = require('../middlewares/rateLimit.middleware');
const AttendanceDeviceController = require('../controllers/attendanceDevice.controller');

// Lightweight Sign-In for external attendance devices / kiosks (enforces active subscription inside controller)
router.post('/auth/signin', authLoginLimiter, AttendanceDeviceController.signin);

// Batch attendance upload for external attendance devices / kiosks (mixed Students, Teachers, Staff)
router.post(
  '/attendance/batch',
  authMiddleware,
  subscriptionGuard,
  AttendanceDeviceController.uploadBatchAttendance
);

module.exports = router;
