const express = require('express');
const router = express.Router();
const authMiddleware = require('../middlewares/auth.middleware');
const AttendanceDeviceController = require('../controllers/attendanceDevice.controller');

// Lightweight Sign-In for external attendance devices / kiosks
router.post('/auth/signin', AttendanceDeviceController.signin);

// Batch attendance upload for external attendance devices / kiosks (mixed Students, Teachers, Staff)
router.post('/attendance/batch', authMiddleware, AttendanceDeviceController.uploadBatchAttendance);

module.exports = router;
