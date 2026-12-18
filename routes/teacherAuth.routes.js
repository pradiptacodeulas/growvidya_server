const express = require('express');
const router = express.Router();
const TeacherAuthController = require('../controllers/teacherAuth.controller');
const authMiddleware = require('../middlewares/auth.middleware');
const {
  authLoginLimiter,
  otpRequestLimiter,
  otpVerifyLimiter,
  refreshTokenLimiter,
} = require('../middlewares/rateLimit.middleware');

router.post('/login', authLoginLimiter, TeacherAuthController.login);
router.post('/request-passcode', otpRequestLimiter, TeacherAuthController.requestPasscode);
router.post('/verify-passcode', otpVerifyLimiter, TeacherAuthController.verifyPasscode);
router.post('/request-otp', otpRequestLimiter, TeacherAuthController.requestPasscode);
router.post('/verify-otp', otpVerifyLimiter, TeacherAuthController.verifyPasscode);
router.post('/forgot-password/request-otp', otpRequestLimiter, TeacherAuthController.requestForgotPasswordOtp);
router.post('/forgot-password/verify-otp', otpVerifyLimiter, TeacherAuthController.verifyForgotPasswordOtp);
router.post('/forgot-password/reset', otpVerifyLimiter, TeacherAuthController.resetPassword);
router.get('/profile', authMiddleware, TeacherAuthController.getProfile);
router.post('/profile/request-otp', authMiddleware, otpRequestLimiter, TeacherAuthController.requestProfileOtp);
router.put('/profile', authMiddleware, TeacherAuthController.updateProfile);
router.patch('/profile', authMiddleware, TeacherAuthController.updateProfile);
router.post('/refresh', refreshTokenLimiter, TeacherAuthController.refresh);
router.post('/logout', TeacherAuthController.logout);

module.exports = router;
