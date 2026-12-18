const express = require('express');
const router = express.Router();
const AdminAuthController = require('../controllers/adminAuth.controller');
const authMiddleware = require('../middlewares/auth.middleware');
const rbacMiddleware = require('../middlewares/rbac.middleware');
const {
  authLoginLimiter,
  otpRequestLimiter,
  otpVerifyLimiter,
  refreshTokenLimiter,
} = require('../middlewares/rateLimit.middleware');

// Public / Session-management routes (protected with brute-force & OTP rate limits)
router.post('/login', authLoginLimiter, AdminAuthController.login);
router.post('/request-otp', otpRequestLimiter, AdminAuthController.requestOtp);
router.post('/verify-otp', otpVerifyLimiter, AdminAuthController.verifyOtp);
router.post('/request-passcode', otpRequestLimiter, AdminAuthController.requestOtp);
router.post('/verify-passcode', otpVerifyLimiter, AdminAuthController.verifyOtp);
router.post('/forgot-password/request-otp', otpRequestLimiter, AdminAuthController.requestForgotPasswordOtp);
router.post('/forgot-password/verify-otp', otpVerifyLimiter, AdminAuthController.verifyForgotPasswordOtp);
router.post('/forgot-password/reset', otpVerifyLimiter, AdminAuthController.resetPassword);
router.post('/refresh', refreshTokenLimiter, AdminAuthController.refresh);
router.post('/logout', AdminAuthController.logout);

// Protected routes (Super Admin & Admin)
router.get('/me', authMiddleware, rbacMiddleware(['Super Admin', 'Admin']), AdminAuthController.getProfile);
router.get('/profile', authMiddleware, rbacMiddleware(['Super Admin', 'Admin']), AdminAuthController.getFullProfile);
router.post('/profile/request-otp', authMiddleware, rbacMiddleware(['Super Admin', 'Admin']), otpRequestLimiter, AdminAuthController.requestProfileOtp);
router.post('/profile/email-change/request-otp', authMiddleware, rbacMiddleware(['Super Admin', 'Admin']), otpRequestLimiter, AdminAuthController.requestEmailChangeOtp);
router.post('/profile/email-change/verify-otp', authMiddleware, rbacMiddleware(['Super Admin', 'Admin']), otpVerifyLimiter, AdminAuthController.verifyEmailChangeOtp);
router.put('/profile', authMiddleware, rbacMiddleware(['Super Admin', 'Admin']), AdminAuthController.updateProfile);

module.exports = router;
