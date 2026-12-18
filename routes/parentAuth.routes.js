const express = require('express');
const router = express.Router();
const ParentAuthController = require('../controllers/parentAuth.controller');
const authMiddleware = require('../middlewares/auth.middleware');
const {
  authLoginLimiter,
  otpRequestLimiter,
  otpVerifyLimiter,
  refreshTokenLimiter,
} = require('../middlewares/rateLimit.middleware');

router.post('/login', authLoginLimiter, ParentAuthController.login);
router.post('/request-passcode', otpRequestLimiter, ParentAuthController.requestPasscode);
router.post('/verify-passcode', otpVerifyLimiter, ParentAuthController.verifyPasscode);
router.post('/request-otp', otpRequestLimiter, ParentAuthController.requestPasscode);
router.post('/verify-otp', otpVerifyLimiter, ParentAuthController.verifyPasscode);
router.post('/set-initial-password', otpVerifyLimiter, ParentAuthController.setInitialPassword);
router.post('/forgot-password/request-otp', otpRequestLimiter, ParentAuthController.requestForgotPasswordOtp);
router.post('/forgot-password/verify-otp', otpVerifyLimiter, ParentAuthController.verifyForgotPasswordOtp);
router.post('/forgot-password/reset', otpVerifyLimiter, ParentAuthController.resetPassword);
router.post('/refresh', refreshTokenLimiter, ParentAuthController.refresh);
router.post('/logout', ParentAuthController.logout);

// Protected routes
router.use(authMiddleware);
router.get('/profile', ParentAuthController.getProfile);
router.post('/profile/request-otp', otpRequestLimiter, ParentAuthController.requestProfileOtp);
router.put('/profile', ParentAuthController.updateProfile);
router.patch('/profile', ParentAuthController.updateProfile);
router.post('/switch-student', ParentAuthController.switchStudent);

module.exports = router;
