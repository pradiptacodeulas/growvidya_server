const express = require('express');
const router = express.Router();
const authMiddleware = require('../middlewares/auth.middleware');
const rbacMiddleware = require('../middlewares/rbac.middleware');
const multiBranchGuard = require('../middlewares/multiBranchGuard.middleware');
const { otpRequestLimiter } = require('../middlewares/rateLimit.middleware');
const BranchController = require('../controllers/branch.controller');

// Require authentication for all branch routes
router.use(authMiddleware);

// Get list of branches (available to authenticated users for branch info/selection)
router.get('/', BranchController.getBranches);

// Get branches summary with student & teacher statistics (Super Admin campus management)
router.get('/summary', rbacMiddleware('settings/branches', 'view'), BranchController.getBranchesSummary);

// Location Lookups (using countries)
router.get('/locations/countries', BranchController.getCountries);
router.get('/locations/states', BranchController.getStates);
router.get('/locations/cities', BranchController.getCities);

// Eligible staff candidates for branch head (Super Admin campus management)
router.get('/head-candidates', rbacMiddleware('settings/branches', 'view'), BranchController.getBranchHeadCandidates);

// Get single branch details
router.get('/:id', BranchController.getBranchById);

// Create a new branch (Super Admin campus management)
router.post('/', rbacMiddleware('settings/branches', 'add'), multiBranchGuard, BranchController.createBranch);

// Update branch details (Super Admin campus management)
router.put('/:id', rbacMiddleware('settings/branches', 'edit'), BranchController.updateBranch);

// Set branch as main campus (Super Admin campus management)
router.patch('/:id/set-main', rbacMiddleware('settings/branches', 'edit'), multiBranchGuard, BranchController.setMainBranch);

// Update attendance location / geofence for Teacher App attendance (Super Admin campus management)
router.patch('/:id/attendance-location', rbacMiddleware('settings/branches', 'edit'), BranchController.updateAttendanceLocation);

// Request 6-digit OTP after password verification for permanent branch deletion (Super Admin only)
router.post('/:id/request-delete-otp', rbacMiddleware('settings/branches', 'delete'), multiBranchGuard, otpRequestLimiter, BranchController.requestDeleteBranchOtp);

// Delete branch after 6-digit OTP verification (Super Admin only)
router.delete('/:id', rbacMiddleware('settings/branches', 'delete'), multiBranchGuard, BranchController.deleteBranch);

module.exports = router;
