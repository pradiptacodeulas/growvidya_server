const express = require('express');
const router = express.Router();
const StaffAppAuthController = require('../controllers/staffAppAuth.controller');
const { authLoginLimiter, otpRequestLimiter, otpVerifyLimiter } = require('../middlewares/rateLimit.middleware');

// Unified Staff App Authentication (Teachers + School Admins + Non-Teaching Staff)
router.post('/login', authLoginLimiter, StaffAppAuthController.login);

router.post('/request-passcode', otpRequestLimiter, StaffAppAuthController.requestPasscode);
router.post('/request-otp', otpRequestLimiter, StaffAppAuthController.requestPasscode);

router.post('/verify-passcode', otpVerifyLimiter, StaffAppAuthController.verifyPasscode);
router.post('/verify-otp', otpVerifyLimiter, StaffAppAuthController.verifyPasscode);

router.post('/forgot-password/request-otp', otpRequestLimiter, StaffAppAuthController.requestForgotPasswordOtp);
router.post('/forgot-password/verify-otp', otpVerifyLimiter, StaffAppAuthController.verifyForgotPasswordOtp);
router.post('/forgot-password/reset', otpVerifyLimiter, StaffAppAuthController.resetPassword);

module.exports = router;
