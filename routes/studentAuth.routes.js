const express = require('express');
const router = express.Router();
const StudentAuthController = require('../controllers/studentAuth.controller');
const authMiddleware = require('../middlewares/auth.middleware');
const {
  authLoginLimiter,
  otpRequestLimiter,
  otpVerifyLimiter,
  refreshTokenLimiter,
} = require('../middlewares/rateLimit.middleware');

router.post('/login', authLoginLimiter, StudentAuthController.login);
router.post('/studentlogin', authLoginLimiter, StudentAuthController.login);
router.post('/request-passcode', otpRequestLimiter, StudentAuthController.requestPasscode);
router.post('/verify-passcode', otpVerifyLimiter, StudentAuthController.verifyPasscode);
router.post('/request-otp', otpRequestLimiter, StudentAuthController.requestPasscode);
router.post('/verify-otp', otpVerifyLimiter, StudentAuthController.verifyPasscode);
router.post('/forgot-password/request-otp', otpRequestLimiter, StudentAuthController.requestForgotPasswordOtp);
router.post('/forgot-password/verify-otp', otpVerifyLimiter, StudentAuthController.verifyForgotPasswordOtp);
router.post('/forgot-password/reset', otpVerifyLimiter, StudentAuthController.resetPassword);
router.post('/refresh', refreshTokenLimiter, StudentAuthController.refresh);
router.post('/logout', StudentAuthController.logout);

router.get('/me', authMiddleware, StudentAuthController.getMe);
router.post('/change-password/request-otp', authMiddleware, otpRequestLimiter, StudentAuthController.requestChangePasswordOtp);
router.post('/change-password', authMiddleware, StudentAuthController.changePassword);

module.exports = router;
