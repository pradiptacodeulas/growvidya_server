const express = require('express');
const router = express.Router();
const config = require('../config/app.config');
const ApiResponse = require('../utils/api.response');
const subscriptionGuard = require('../middlewares/subscriptionGuard.middleware');

// Route Modules
const adminAuthRoutes = require('./adminAuth.routes');
const adminSubscriptionRoutes = require('./adminSubscription.routes');
const supportTicketRoutes = require('./supportTicket.routes');
const adminAcademicRoutes = require('./adminAcademic.routes');
const adminTeacherRoutes = require('./adminTeacher.routes');
const adminStudentRoutes = require('./adminStudent.routes');
const adminParentRoutes = require('./adminParent.routes');
const adminStaffRoutes = require('./adminStaff.routes');
const adminAttendanceRoutes = require('./adminAttendance.routes');
const adminLeaveRoutes = require('./adminLeave.routes');
const adminTransportRoutes = require('./adminTransport.routes');
const adminPermissionRoutes = require('./adminPermission.routes');
const adminExaminationRoutes = require('./adminExamination.routes');
const adminFeesRoutes = require('./adminFees.routes');
const adminPayrollRoutes = require('./adminPayroll.routes');
const adminHostelRoutes = require('./adminHostel.routes');
const adminAnnouncementRoutes = require('./adminAnnouncement.routes');
const adminCertificateRoutes = require('./adminCertificate.routes');
const adminReportRoutes = require('./adminReport.routes');
const adminMiscSettingRoutes = require('./adminMiscSetting.routes');
const adminIdCardRoutes = require('./adminIdCard.routes');
const adminDashboardRoutes = require('./adminDashboard.routes');
const superAdminRoutes = require('./superAdmin.routes');
const adminInventoryRoutes = require('./adminInventory.routes');
const teacherInventoryRoutes = require('./teacherInventory.routes');
const parentInventoryRoutes = require('./parentInventory.routes');
const adminLibraryRoutes = require('./adminLibrary.routes');
const teacherLibraryRoutes = require('./teacherLibrary.routes');
const parentLibraryRoutes = require('./parentLibrary.routes');
const studentLibraryRoutes = require('./studentLibrary.routes');

const teacherAuthRoutes = require('./teacherAuth.routes');
const staffAppAuthRoutes = require('./staffAppAuth.routes');
const teacherDashboardRoutes = require('./teacherDashboard.routes');
const teacherAcademicRoutes = require('./teacherAcademic.routes');
const teacherAttendanceRoutes = require('./teacherAttendance.routes');
const teacherAnnouncementRoutes = require('./teacherAnnouncement.routes');
const teacherHostelRoutes = require('./teacherHostel.routes');
const teacherTransportRoutes = require('./teacherTransport.routes');
const teacherLeaveRoutes = require('./teacherLeave.routes');
const teacherPayrollRoutes = require('./teacherPayroll.routes');

const parentAuthRoutes = require('./parentAuth.routes');
const parentDashboardRoutes = require('./parentDashboard.routes');
const parentChildRoutes = require('./parentChild.routes');

const studentAuthRoutes = require('./studentAuth.routes');
const studentPortalRoutes = require('./studentPortal.routes');
const attendanceDeviceRoutes = require('./attendanceDevice.routes');

const uploadRoutes = require('./upload.routes');
const commonOptionsRoutes = require('./commonOptions.routes');
const saasRoutes = require('./saas.routes');
const saasAdminRoutes = require('./saasAdmin.routes');
const storageMasterRoutes = require('./storageMaster.routes');
const rfidCardMasterRoutes = require('./rfidCardMaster.routes');
const attendanceMachineMasterRoutes = require('./attendanceMachineMaster.routes');
const bankAccountMasterRoutes = require('./bankAccountMaster.routes');
const couponRoutes = require('./coupon.routes');
const webhookRoutes = require('./webhook.routes');
const messageRoutes = require('./message.routes');
const schoolRoutes = require('./school.routes');
const branchRoutes = require('./branch.routes');
const notificationRoutes = require('./notification.routes');

// ==========================================
// 1. Unprotected / System Routes
// ==========================================

// Health Check
router.get('/health', (req, res) => {
  return ApiResponse.success(res, 'Growvidya REST API Server is online and healthy.', {
    timestamp: new Date().toISOString(),
    environment: config.nodeEnv,
  });
});

// School Public Config
router.use('/v1/school', schoolRoutes);

// Webhooks
router.use('/v1/webhooks', webhookRoutes);
router.use('/webhooks', webhookRoutes);

// Storage Master Plans (Public endpoints & Direct API)
router.use('/v1/storage-plans', storageMasterRoutes);
router.use('/storage-plans', storageMasterRoutes);

// RFID Cards Master (Public endpoints & Direct API)
router.use('/v1/rfid-cards', rfidCardMasterRoutes);
router.use('/rfid-cards', rfidCardMasterRoutes);

// Attendance Machines Master (Public endpoints & Direct API)
router.use('/v1/attendance-machines', attendanceMachineMasterRoutes);
router.use('/attendance-machines', attendanceMachineMasterRoutes);

// Bank Account Master (Public endpoints & Direct API)
router.use('/v1/bank-accounts', bankAccountMasterRoutes);
router.use('/bank-accounts', bankAccountMasterRoutes);

// Coupons (Direct / Public API)
router.use('/v1/coupons', couponRoutes);
router.use('/coupons', couponRoutes);

// SaaS Pricing & Registration Onboarding
router.use('/v1/saas', saasRoutes);
router.use('/saas', saasRoutes);

// SaaS Platform Master Admin
router.use('/v1/saas-admin', saasAdminRoutes);
router.use('/saas-admin', saasAdminRoutes);

// ==========================================
// 2. Subscription & Trial Guard
// ==========================================
router.use(subscriptionGuard);

// ==========================================
// 3. Admin Portal Routes
// ==========================================
router.use('/v1/admin/auth', adminAuthRoutes);
router.use('/v1/admin/subscription', adminSubscriptionRoutes);
router.use('/v1/admin/support-tickets', supportTicketRoutes);
router.use('/v1/admin/academics', adminAcademicRoutes);
router.use('/v1/admin/teachers', adminTeacherRoutes);
router.use('/v1/admin/students', adminStudentRoutes);
router.use('/v1/admin/parents', adminParentRoutes);
router.use('/v1/admin/staff', adminStaffRoutes);
router.use('/v1/admin/attendance', adminAttendanceRoutes);
router.use('/v1/admin/leaves', adminLeaveRoutes);
router.use('/v1/admin/transport', adminTransportRoutes);
router.use('/v1/admin/permissions', adminPermissionRoutes);
router.use('/v1/admin/examinations', adminExaminationRoutes);
router.use('/v1/admin/fees', adminFeesRoutes);
router.use('/v1/admin/payroll', adminPayrollRoutes);
router.use('/v1/admin/hostel', adminHostelRoutes);
router.use('/v1/admin/announcement', adminAnnouncementRoutes);
router.use('/v1/admin/certificates', adminCertificateRoutes);
router.use('/v1/admin/reports', adminReportRoutes);
router.use('/v1/admin/settings', adminMiscSettingRoutes);
router.use('/v1/admin/idcards', adminIdCardRoutes);
router.use('/v1/admin/records/idcards', adminIdCardRoutes);
router.use('/v1/admin/branches', branchRoutes);
router.use('/v1/branches', branchRoutes);
router.use('/v1/admin/dashboard', adminDashboardRoutes);
router.use('/v1/admin/super-admin', superAdminRoutes);
router.use('/v1/admin/inventory', adminInventoryRoutes);
router.use('/v1/admin/library', adminLibraryRoutes);

// ==========================================
// 4. Teacher Portal Routes
// ==========================================
router.use('/v1/teacher/auth', teacherAuthRoutes);
router.use('/v1/staff-app/auth', staffAppAuthRoutes);
router.use('/v1/teacher/dashboard', teacherDashboardRoutes);
router.use('/v1/teacher/academics', teacherAcademicRoutes);
router.use('/v1/teacher/attendance', teacherAttendanceRoutes);
router.use('/v1/teacher/announcements', teacherAnnouncementRoutes);
router.use('/v1/teacher/hostel', teacherHostelRoutes);
router.use('/v1/teacher/transport', teacherTransportRoutes);
router.use('/v1/teacher/leaves', teacherLeaveRoutes);
router.use('/v1/teacher/payroll', teacherPayrollRoutes);
router.use('/v1/teacher/inventory', teacherInventoryRoutes);
router.use('/v1/teacher/library', teacherLibraryRoutes);

// ==========================================
// 5. Parent Portal & Mobile App Routes
// ==========================================
router.use('/v1/parent/auth', parentAuthRoutes);
router.use('/v1/parent/dashboard', parentDashboardRoutes);
router.use('/v1/parent/child', parentChildRoutes);
router.use('/v1/parent/inventory', parentInventoryRoutes);
router.use('/v1/parent/library', parentLibraryRoutes);

// ==========================================
// 6. Student Portal & Mobile App Routes
// ==========================================
router.use('/v1/student/auth', studentAuthRoutes);
router.use('/v1/student/library', studentLibraryRoutes);
router.use('/v1/student/portal', studentPortalRoutes);
router.use('/v1/student', studentPortalRoutes);

// ==========================================
// 7. Attendance Device API Routes
// ==========================================
router.use('/v1/attendance-device', attendanceDeviceRoutes);

// ==========================================
// 8. Common & Shared Routes
// ==========================================
router.use('/v1/upload', uploadRoutes);
router.use('/upload', uploadRoutes);
router.use('/v1/common/options', commonOptionsRoutes);
router.use('/v1/messages', messageRoutes);
router.use('/messages', messageRoutes);
router.use('/v1/notifications', notificationRoutes);
router.use('/notifications', notificationRoutes);

module.exports = router;
