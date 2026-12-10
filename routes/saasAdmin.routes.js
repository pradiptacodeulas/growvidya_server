const express = require('express');
const path = require('path');
const router = express.Router();
const SaasAdminController = require('../controllers/saasAdmin.controller');
const StorageMasterController = require('../controllers/storageMaster.controller');
const RfidCardMasterController = require('../controllers/rfidCardMaster.controller');
const AttendanceMachineMasterController = require('../controllers/attendanceMachineMaster.controller');
const BankAccountMasterController = require('../controllers/bankAccountMaster.controller');
const SupportTicketController = require('../controllers/supportTicket.controller');
const NotificationController = require('../controllers/notification.controller');
const WebhookController = require('../controllers/webhook.controller');
const saasAdminAuthMiddleware = require('../middlewares/saasAdminAuth.middleware');
const { checkPermission } = require('../middlewares/saasPermission.middleware');
const { authLoginLimiter } = require('../middlewares/rateLimit.middleware');
const { upload, machineImageMiddleware, rfidImageMiddleware, bankImageMiddleware, supportTicketAttachmentMiddleware } = require('../middlewares/upload.middleware');

// ==========================================
// 1. PUBLIC SAAS ADMIN ROUTES
// ==========================================
router.post('/login', authLoginLimiter, SaasAdminController.login);
router.post('/validate-coupon', SaasAdminController.validateCoupon);
router.get('/genders', SaasAdminController.getGenders);
router.get('/notifications/vapid-public-key', NotificationController.getVapidPublicKey);

// ==========================================
// 2. PROTECTED SAAS ADMIN ROUTES
// ==========================================
router.use(saasAdminAuthMiddleware);

// Profile & Session (Any authenticated admin can access their own profile)
router.get('/profile', SaasAdminController.getProfile);
router.put('/profile', upload.single('profile_image'), SaasAdminController.updateProfile);
router.post('/logout', SaasAdminController.logout);

// Web Push Notification Token Registration & Self-Test (SaaS Admin Portal)
router.post('/notifications/device-token', NotificationController.registerDeviceToken);
router.delete('/notifications/device-token', NotificationController.unregisterDeviceToken);
router.post('/notifications/test', NotificationController.sendTestPush);

// Modules Lookup
router.get('/modules', SaasAdminController.getModules);

// Dashboard
router.get('/dashboard/stats', checkPermission('dashboard', 'can_view'), SaasAdminController.getDashboardStats);

// School Management
router.get('/schools', checkPermission('schools', 'can_view'), SaasAdminController.getSchools);
router.get('/schools/:id', checkPermission('schools', 'can_view'), SaasAdminController.getSchoolById);
router.patch('/schools/:id/status', checkPermission('schools', 'can_manage'), SaasAdminController.updateSchoolStatus);
router.put('/schools/:id', checkPermission('schools', 'can_edit'), SaasAdminController.updateSchool);

// Subscription & Payment Verification
router.get('/subscriptions', checkPermission(['subscriptions', 'schools'], 'can_view'), SaasAdminController.getSubscriptions);
router.get('/subscriptions/assign-options', checkPermission(['subscriptions', 'schools'], ['can_manage', 'can_view']), SaasAdminController.getAssignSubscriptionOptions);
router.post('/subscriptions/manual-assign', checkPermission(['subscriptions', 'schools'], 'can_manage'), SaasAdminController.manualAssignSubscription);
router.get('/subscriptions/orders/:orderNo/invoice', checkPermission(['subscriptions', 'schools'], 'can_view'), SaasAdminController.getSubscriptionInvoice);
router.get('/subscriptions/orders/:orderNo/invoice-pdf', checkPermission(['subscriptions', 'schools'], 'can_view'), SaasAdminController.getSubscriptionInvoicePdf);
router.get('/subscriptions/:id', checkPermission(['subscriptions', 'schools'], 'can_view'), SaasAdminController.getSubscriptionById);
router.post('/subscriptions/:id/approve', checkPermission(['subscriptions', 'schools'], 'can_manage'), SaasAdminController.approveSubscription);
router.post('/subscriptions/:id/reject', checkPermission(['subscriptions', 'schools'], 'can_manage'), SaasAdminController.rejectSubscription);
router.post('/subscriptions/:id/verify', checkPermission(['subscriptions', 'schools'], 'can_manage'), SaasAdminController.verifySubscriptionPayment);
router.patch('/subscriptions/:id/status', checkPermission(['subscriptions', 'schools'], 'can_manage'), SaasAdminController.updateSubscriptionStatus);
router.post('/subscriptions/:id/extend', checkPermission(['subscriptions', 'schools'], 'can_manage'), SaasAdminController.extendSubscription);
router.get('/webhooks/logs', checkPermission('subscriptions', 'can_view'), WebhookController.getWebhookLogs);

// Package / Subscription Plan Management
router.get('/packages/meta', checkPermission('packages', 'can_view'), SaasAdminController.getPackageMeta);
router.get('/packages', checkPermission('packages', 'can_view'), SaasAdminController.getPackages);
router.get('/packages/:id', checkPermission('packages', 'can_view'), SaasAdminController.getPackageById);
router.post('/packages', checkPermission('packages', 'can_add'), SaasAdminController.createPackage);
router.put('/packages/:id', checkPermission('packages', 'can_edit'), SaasAdminController.updatePackage);
router.delete('/packages/:id', checkPermission('packages', 'can_delete'), SaasAdminController.deletePackage);
router.patch('/packages/:id/status', checkPermission('packages', 'can_manage'), SaasAdminController.togglePackageStatus);

// Package Items & Add-ons
router.get('/packages/:id/items', checkPermission('packages', 'can_view'), SaasAdminController.getPackageItems);
router.post('/packages/:id/items', checkPermission('packages', 'can_edit'), SaasAdminController.addPackageItem);
router.put('/packages/items/:itemId', checkPermission('packages', 'can_edit'), SaasAdminController.updatePackageItem);
router.delete('/packages/items/:itemId', checkPermission('packages', 'can_delete'), SaasAdminController.deletePackageItem);
router.patch('/packages/items/:itemId/status', checkPermission('packages', 'can_manage'), SaasAdminController.togglePackageItemStatus);

// Coupon Management
router.get('/coupons', checkPermission('coupons', 'can_view'), SaasAdminController.getCoupons);
router.get('/coupons/:id', checkPermission('coupons', 'can_view'), SaasAdminController.getCouponById);
router.post('/coupons', checkPermission('coupons', 'can_add'), SaasAdminController.createCoupon);
router.put('/coupons/:id', checkPermission('coupons', 'can_edit'), SaasAdminController.updateCoupon);
router.delete('/coupons/:id', checkPermission('coupons', 'can_delete'), SaasAdminController.deleteCoupon);
router.patch('/coupons/:id/status', checkPermission('coupons', 'can_manage'), SaasAdminController.toggleCouponStatus);
router.post('/coupons/validate', checkPermission('coupons', 'can_view'), SaasAdminController.validateCoupon);

// Storage Master Plan Management & Buyers
router.get('/storage-plans', checkPermission('storage_plans', 'can_view'), StorageMasterController.getAll);
router.get('/storage-plans/analytics', checkPermission(['storage_plans', 'storage_buyers'], 'can_view'), StorageMasterController.getStorageAnalytics);
router.get('/storage-analytics', checkPermission(['storage_plans', 'storage_buyers', 'dashboard', 'schools'], 'can_view'), StorageMasterController.getStorageAnalytics);
router.get('/storage-plans/units', checkPermission('storage_plans', 'can_view'), StorageMasterController.getCapacityUnits);
router.get('/capacity-units', checkPermission('storage_plans', 'can_view'), StorageMasterController.getCapacityUnits);
router.get('/storage-plans/buyers', checkPermission(['storage_plans', 'storage_buyers'], 'can_view'), StorageMasterController.getBuyers);
router.patch('/storage-plans/buyers/:id', checkPermission(['storage_plans', 'storage_buyers'], ['can_manage', 'can_edit']), StorageMasterController.updateBuyerOrder);
router.get('/storage-plans/:id', checkPermission('storage_plans', 'can_view'), StorageMasterController.getById);
router.post('/storage-plans', checkPermission('storage_plans', 'can_add'), StorageMasterController.create);
router.put('/storage-plans/:id', checkPermission('storage_plans', 'can_edit'), StorageMasterController.update);
router.put('/storage-plans', checkPermission('storage_plans', 'can_edit'), StorageMasterController.update);
router.delete('/storage-plans/:id', checkPermission('storage_plans', 'can_delete'), StorageMasterController.delete);
router.delete('/storage-plans', checkPermission('storage_plans', 'can_delete'), StorageMasterController.delete);
router.patch('/storage-plans/:id/status', checkPermission('storage_plans', 'can_manage'), StorageMasterController.toggleStatus);
router.patch('/storage-plans/status', checkPermission('storage_plans', 'can_manage'), StorageMasterController.toggleStatus);

// RFID Card Master Management & Buyers
router.get('/rfid-cards', checkPermission('rfid_cards', 'can_view'), RfidCardMasterController.getAll);
router.get('/rfid-cards/active', checkPermission(['rfid_cards', 'rfid_buyers'], 'can_view'), RfidCardMasterController.getActive);
router.get('/rfid-cards/buyers', checkPermission(['rfid_cards', 'rfid_buyers'], 'can_view'), RfidCardMasterController.getBuyers);
router.patch('/rfid-cards/buyers/:id', checkPermission(['rfid_cards', 'rfid_buyers'], ['can_manage', 'can_edit']), RfidCardMasterController.updateBuyerOrder);
router.get('/rfid-cards/:id', checkPermission('rfid_cards', 'can_view'), RfidCardMasterController.getById);
router.post('/rfid-cards', checkPermission('rfid_cards', 'can_add'), rfidImageMiddleware, RfidCardMasterController.create);
router.put('/rfid-cards/:id', checkPermission('rfid_cards', 'can_edit'), rfidImageMiddleware, RfidCardMasterController.update);
router.put('/rfid-cards', checkPermission('rfid_cards', 'can_edit'), rfidImageMiddleware, RfidCardMasterController.update);
router.post('/rfid-cards/:id/image', checkPermission('rfid_cards', 'can_edit'), rfidImageMiddleware, RfidCardMasterController.uploadImage);
router.post('/rfid-cards/image', checkPermission('rfid_cards', 'can_edit'), rfidImageMiddleware, RfidCardMasterController.uploadImage);
router.delete('/rfid-cards/:id/image', checkPermission('rfid_cards', 'can_edit'), RfidCardMasterController.deleteImage);
router.delete('/rfid-cards/image', checkPermission('rfid_cards', 'can_edit'), RfidCardMasterController.deleteImage);
router.delete('/rfid-cards/:id', checkPermission('rfid_cards', 'can_delete'), RfidCardMasterController.delete);
router.delete('/rfid-cards', checkPermission('rfid_cards', 'can_delete'), RfidCardMasterController.delete);
router.patch('/rfid-cards/:id/status', checkPermission('rfid_cards', 'can_manage'), RfidCardMasterController.toggleStatus);
router.patch('/rfid-cards/status', checkPermission('rfid_cards', 'can_manage'), RfidCardMasterController.toggleStatus);

// Attendance Machine Master Management & Buyers
router.get('/attendance-machines', checkPermission('attendance_machines', 'can_view'), AttendanceMachineMasterController.getAll);
router.get('/attendance-machines/active', checkPermission(['attendance_machines', 'machines_buyers'], 'can_view'), AttendanceMachineMasterController.getActive);
router.get('/attendance-machines/buyers', checkPermission(['attendance_machines', 'machines_buyers'], 'can_view'), AttendanceMachineMasterController.getBuyers);
router.patch('/attendance-machines/buyers/:id', checkPermission(['attendance_machines', 'machines_buyers'], ['can_manage', 'can_edit']), AttendanceMachineMasterController.updateBuyerOrder);
router.get('/attendance-machines/:id', checkPermission('attendance_machines', 'can_view'), AttendanceMachineMasterController.getById);
router.post('/attendance-machines', checkPermission('attendance_machines', 'can_add'), machineImageMiddleware, AttendanceMachineMasterController.create);
router.put('/attendance-machines/:id', checkPermission('attendance_machines', 'can_edit'), machineImageMiddleware, AttendanceMachineMasterController.update);
router.put('/attendance-machines', checkPermission('attendance_machines', 'can_edit'), machineImageMiddleware, AttendanceMachineMasterController.update);
router.post('/attendance-machines/:id/image', checkPermission('attendance_machines', 'can_edit'), machineImageMiddleware, AttendanceMachineMasterController.uploadImage);
router.post('/attendance-machines/image', checkPermission('attendance_machines', 'can_edit'), machineImageMiddleware, AttendanceMachineMasterController.uploadImage);
router.delete('/attendance-machines/:id/image', checkPermission('attendance_machines', 'can_edit'), AttendanceMachineMasterController.deleteImage);
router.delete('/attendance-machines/image', checkPermission('attendance_machines', 'can_edit'), AttendanceMachineMasterController.deleteImage);
router.delete('/attendance-machines/:id', checkPermission('attendance_machines', 'can_delete'), AttendanceMachineMasterController.delete);
router.delete('/attendance-machines', checkPermission('attendance_machines', 'can_delete'), AttendanceMachineMasterController.delete);
router.patch('/attendance-machines/:id/status', checkPermission('attendance_machines', 'can_manage'), AttendanceMachineMasterController.toggleStatus);
router.patch('/attendance-machines/status', checkPermission('attendance_machines', 'can_manage'), AttendanceMachineMasterController.toggleStatus);

// Bank Account Master Management (Super Admin)
router.get('/bank-accounts', checkPermission('bank_accounts', 'can_view'), BankAccountMasterController.getAll);
router.get('/bank-accounts/active', checkPermission('bank_accounts', 'can_view'), BankAccountMasterController.getActive);
router.get('/bank-accounts/:id', checkPermission('bank_accounts', 'can_view'), BankAccountMasterController.getById);
router.post('/bank-accounts', checkPermission('bank_accounts', 'can_add'), bankImageMiddleware, BankAccountMasterController.create);
router.put('/bank-accounts/:id', checkPermission('bank_accounts', 'can_edit'), bankImageMiddleware, BankAccountMasterController.update);
router.put('/bank-accounts', checkPermission('bank_accounts', 'can_edit'), bankImageMiddleware, BankAccountMasterController.update);
router.delete('/bank-accounts/:id', checkPermission('bank_accounts', 'can_delete'), BankAccountMasterController.delete);
router.delete('/bank-accounts', checkPermission('bank_accounts', 'can_delete'), BankAccountMasterController.delete);
router.patch('/bank-accounts/:id/status', checkPermission('bank_accounts', 'can_manage'), BankAccountMasterController.toggleStatus);
router.patch('/bank-accounts/status', checkPermission('bank_accounts', 'can_manage'), BankAccountMasterController.toggleStatus);
router.patch('/bank-accounts/:id/default', checkPermission('bank_accounts', 'can_manage'), BankAccountMasterController.setDefault);
router.patch('/bank-accounts/default', checkPermission('bank_accounts', 'can_manage'), BankAccountMasterController.setDefault);

// Roles & Permissions Management
router.get('/roles', checkPermission(['roles', 'sub_admins'], ['can_view', 'can_add', 'can_edit']), SaasAdminController.getRoles);
router.get('/roles/:id', checkPermission('roles', 'can_view'), SaasAdminController.getRoleById);
router.post('/roles', checkPermission('roles', 'can_add'), SaasAdminController.createRole);
router.put('/roles/:id', checkPermission('roles', 'can_edit'), SaasAdminController.updateRole);
router.patch('/roles/:id/status', checkPermission('roles', ['can_manage', 'can_edit']), SaasAdminController.toggleRoleStatus);
router.delete('/roles/:id', checkPermission('roles', 'can_delete'), SaasAdminController.deleteRole);

// Sub Admin Users Management
router.get('/sub-admins', checkPermission('sub_admins', 'can_view'), SaasAdminController.getSubAdmins);
router.get('/sub-admins/:id', checkPermission('sub_admins', 'can_view'), SaasAdminController.getSubAdminById);
router.post('/sub-admins', checkPermission('sub_admins', 'can_add'), upload.single('profile_image'), SaasAdminController.createSubAdmin);
router.put('/sub-admins/:id', checkPermission('sub_admins', 'can_edit'), upload.single('profile_image'), SaasAdminController.updateSubAdmin);
router.delete('/sub-admins/:id', checkPermission('sub_admins', 'can_delete'), SaasAdminController.deleteSubAdmin);
router.patch('/sub-admins/:id/status', checkPermission('sub_admins', 'can_manage'), SaasAdminController.toggleSubAdminStatus);

// Settings — Payment Gateway (Razorpay) Credentials Management
router.get('/settings/razorpay', checkPermission('payment_gateway', 'can_view'), SaasAdminController.getRazorpayCredentials);
router.get('/settings/payment-gateway', checkPermission('payment_gateway', 'can_view'), SaasAdminController.getRazorpayCredentials);
router.post('/settings/razorpay', checkPermission('payment_gateway', 'can_edit'), SaasAdminController.saveRazorpayCredentials);
router.post('/settings/payment-gateway', checkPermission('payment_gateway', 'can_edit'), SaasAdminController.saveRazorpayCredentials);
router.put('/settings/razorpay/:id', checkPermission('payment_gateway', 'can_edit'), SaasAdminController.updateRazorpayCredentials);
router.put('/settings/razorpay', checkPermission('payment_gateway', 'can_edit'), SaasAdminController.updateRazorpayCredentials);
router.put('/settings/payment-gateway/:id', checkPermission('payment_gateway', 'can_edit'), SaasAdminController.updateRazorpayCredentials);
router.put('/settings/payment-gateway', checkPermission('payment_gateway', 'can_edit'), SaasAdminController.updateRazorpayCredentials);
router.delete('/settings/razorpay/:id', checkPermission('payment_gateway', 'can_delete'), SaasAdminController.deleteRazorpayCredentials);
router.delete('/settings/razorpay', checkPermission('payment_gateway', 'can_delete'), SaasAdminController.deleteRazorpayCredentials);
router.delete('/settings/payment-gateway/:id', checkPermission('payment_gateway', 'can_delete'), SaasAdminController.deleteRazorpayCredentials);
router.delete('/settings/payment-gateway', checkPermission('payment_gateway', 'can_delete'), SaasAdminController.deleteRazorpayCredentials);

// Settings & Notification Credit Pricing / Buyers
router.get('/settings/communication', checkPermission(['email_delivery', 'email_settings', 'packages'], 'can_view'), SaasAdminController.getCommunicationSettings);
router.put('/settings/communication', checkPermission(['email_delivery', 'email_settings', 'packages'], ['can_edit', 'can_manage', 'can_add']), SaasAdminController.updateCommunicationSettings);
router.get('/settings/notification-pricing', checkPermission(['email_delivery', 'email_settings', 'packages'], 'can_view'), SaasAdminController.getNotificationPricing);
router.put('/settings/notification-pricing', checkPermission(['email_delivery', 'email_settings', 'packages'], ['can_edit', 'can_manage', 'can_add']), SaasAdminController.updateNotificationPricing);
router.patch('/settings/notification-pricing/:id/status', checkPermission(['email_delivery', 'email_settings', 'packages'], ['can_edit', 'can_manage', 'can_add']), SaasAdminController.toggleNotificationPricingStatus);
router.patch('/settings/notification-pricing/status', checkPermission(['email_delivery', 'email_settings', 'packages'], ['can_edit', 'can_manage', 'can_add']), SaasAdminController.toggleNotificationPricingStatus);
router.get('/notifications/pricing', checkPermission(['email_delivery', 'email_settings', 'packages'], 'can_view'), SaasAdminController.getNotificationPricing);
router.put('/notifications/pricing', checkPermission(['email_delivery', 'email_settings', 'packages'], ['can_edit', 'can_manage', 'can_add']), SaasAdminController.updateNotificationPricing);
router.patch('/notifications/pricing/:id/status', checkPermission(['email_delivery', 'email_settings', 'packages'], ['can_edit', 'can_manage', 'can_add']), SaasAdminController.toggleNotificationPricingStatus);
router.patch('/notifications/pricing/status', checkPermission(['email_delivery', 'email_settings', 'packages'], ['can_edit', 'can_manage', 'can_add']), SaasAdminController.toggleNotificationPricingStatus);
router.patch('/notifications/:id/status', checkPermission(['email_delivery', 'email_settings', 'packages'], ['can_edit', 'can_manage', 'can_add']), SaasAdminController.toggleNotificationPricingStatus);
router.get('/notifications/buyers', checkPermission(['email_delivery', 'packages', 'subscriptions', 'schools'], 'can_view'), SaasAdminController.getNotificationBuyers);
router.get('/notifications/buyers/:schoolId/ledger', checkPermission(['email_delivery', 'packages', 'subscriptions', 'schools'], 'can_view'), SaasAdminController.getNotificationBuyerLedger);
router.post('/notifications/orders/:orderId/approve', checkPermission(['email_delivery', 'packages', 'subscriptions', 'schools'], ['can_manage', 'can_edit']), SaasAdminController.approveAddonOrder);
router.post('/notifications/orders/:orderId/reject', checkPermission(['email_delivery', 'packages', 'subscriptions', 'schools'], ['can_manage', 'can_edit']), SaasAdminController.rejectAddonOrder);
router.post('/payment-orders/:orderId/approve', checkPermission(['subscriptions', 'schools', 'storage_plans', 'storage_buyers', 'attendance_machines', 'machines_buyers', 'rfid_cards', 'rfid_buyers', 'email_delivery', 'packages'], ['can_manage', 'can_edit']), SaasAdminController.approveAddonOrder);
router.post('/payment-orders/:orderId/reject', checkPermission(['subscriptions', 'schools', 'storage_plans', 'storage_buyers', 'attendance_machines', 'machines_buyers', 'rfid_cards', 'rfid_buyers', 'email_delivery', 'packages'], ['can_manage', 'can_edit']), SaasAdminController.rejectAddonOrder);

// Settings — Email Delivery (Mailjet & SMTP) Credentials Management
router.get('/settings/email', checkPermission('email_delivery', 'can_view'), SaasAdminController.getEmailCredentials);
router.get('/settings/email-delivery', checkPermission('email_delivery', 'can_view'), SaasAdminController.getEmailCredentials);
router.post('/settings/email', checkPermission('email_delivery', 'can_edit'), SaasAdminController.saveEmailCredentials);
router.post('/settings/email-delivery', checkPermission('email_delivery', 'can_edit'), SaasAdminController.saveEmailCredentials);
router.put('/settings/email/:id', checkPermission('email_delivery', 'can_edit'), SaasAdminController.updateEmailCredentials);
router.put('/settings/email', checkPermission('email_delivery', 'can_edit'), SaasAdminController.updateEmailCredentials);
router.put('/settings/email-delivery/:id', checkPermission('email_delivery', 'can_edit'), SaasAdminController.updateEmailCredentials);
router.put('/settings/email-delivery', checkPermission('email_delivery', 'can_edit'), SaasAdminController.updateEmailCredentials);
router.patch('/settings/email/:id/default', checkPermission('email_delivery', 'can_edit'), SaasAdminController.setDefaultEmailProvider);
router.patch('/settings/email-delivery/:id/default', checkPermission('email_delivery', 'can_edit'), SaasAdminController.setDefaultEmailProvider);
router.patch('/settings/email/:id/status', checkPermission('email_delivery', 'can_edit'), SaasAdminController.toggleEmailCredentialStatus);
router.patch('/settings/email-delivery/:id/status', checkPermission('email_delivery', 'can_edit'), SaasAdminController.toggleEmailCredentialStatus);
router.delete('/settings/email/:id', checkPermission('email_delivery', 'can_delete'), SaasAdminController.deleteEmailCredentials);
router.delete('/settings/email-delivery/:id', checkPermission('email_delivery', 'can_delete'), SaasAdminController.deleteEmailCredentials);
router.post('/settings/email/test', checkPermission('email_delivery', 'can_edit'), SaasAdminController.sendTestEmail);
router.post('/settings/email-delivery/test', checkPermission('email_delivery', 'can_edit'), SaasAdminController.sendTestEmail);
router.patch('/settings/email/active-provider', checkPermission('email_delivery', 'can_edit'), SaasAdminController.setActiveEmailProvider);
router.patch('/settings/email-delivery/active-provider', checkPermission('email_delivery', 'can_edit'), SaasAdminController.setActiveEmailProvider);

// Settings — Platform Footer Configuration
router.get('/settings/footer', checkPermission(['footer_settings', 'payment_gateway', 'email_delivery', 'email_settings'], 'can_view'), SaasAdminController.getFooterSetting);
router.put('/settings/footer', checkPermission(['footer_settings', 'payment_gateway', 'email_delivery', 'email_settings'], ['can_edit', 'can_manage', 'can_add']), SaasAdminController.updateFooterSetting);

// Settings — Platform GST & Tax Configuration
router.get('/settings/gst', checkPermission(['gst_settings', 'footer_settings', 'payment_gateway', 'email_delivery', 'email_settings'], 'can_view'), SaasAdminController.getGstSetting);
router.put('/settings/gst', checkPermission(['gst_settings', 'footer_settings', 'payment_gateway', 'email_delivery', 'email_settings'], ['can_edit', 'can_manage', 'can_add']), SaasAdminController.updateGstSetting);
router.get('/locations/countries', SaasAdminController.getCountries);
router.get('/locations/states/:countryId', SaasAdminController.getStates);

// Help & Support Tickets Management
router.get('/support-tickets', checkPermission('support_tickets', 'can_view'), SupportTicketController.getSaasTickets);
router.get('/support-tickets/assignees', checkPermission('support_tickets', 'can_view'), SupportTicketController.getSaasAssignees);
router.get('/support-tickets/:id', checkPermission('support_tickets', 'can_view'), SupportTicketController.getSaasTicketById);
router.post('/support-tickets/:id/reply', checkPermission('support_tickets', ['can_edit', 'can_manage', 'can_add']), supportTicketAttachmentMiddleware, SupportTicketController.addSaasReply);
router.patch('/support-tickets/:id', checkPermission('support_tickets', ['can_edit', 'can_manage']), SupportTicketController.updateSaasTicket);
router.patch('/support-tickets/:id/status', checkPermission('support_tickets', ['can_edit', 'can_manage']), SupportTicketController.updateSaasTicket);

module.exports = router;
