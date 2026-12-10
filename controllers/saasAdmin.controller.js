const path = require('path');
const SaasAdminModel = require('../models/saasAdmin.model');
const SaasRoleModel = require('../models/saasRole.model');
const CouponModel = require('../models/coupon.model');
const SubscriptionItemModel = require('../models/subscriptionItem.model');
const RazorpayCredentialModel = require('../models/razorpayCredential.model');
const EmailCredentialModel = require('../models/emailCredential.model');
const FooterSettingModel = require('../models/footerSetting.model');
const GstSettingModel = require('../models/gstSetting.model');
const SaasModel = require('../models/saas.model');
const { buildSubscriptionInvoicePayload } = require('../utils/pdfAsset.util');
const EmailService = require('../services/email.service');
const SubscriptionFulfillmentService = require('../services/subscriptionFulfillment.service');
const SubscriptionAlertService = require('../services/subscriptionAlert.service');
const { BILLING_CYCLES, getActiveBillingCycles } = require('../constants/subscriptionModules.constant');
const ApiResponse = require('../utils/api.response');
const { generateToken } = require('../utils/jwt.util');
const { comparePassword, hashPassword, isLegacyMd5Hash } = require('../utils/password.util');
const { pool } = require('../config/db.config');
const { parsePagination } = require('../utils/pagination.util');

class SaasAdminController {
  // ========================================================
  // 1. AUTHENTICATION & PROFILE
  // ========================================================
  static async login(req, res, next) {
    try {
      const { email, password } = req.body || {};

      if (!email || !password) {
        return ApiResponse.error(res, 'Email and password are required.', null, 400);
      }

      const user = await SaasAdminModel.findByEmail(email);
      if (!user) {
        return ApiResponse.error(res, 'Invalid email or password.', null, 401);
      }

      if (Number(user.status) !== 1) {
        return ApiResponse.error(res, 'Your SaaS Admin account has been deactivated. Please contact the administrator.', null, 403);
      }

      if (user.role !== 'superadmin' && user.role_id && user.role_status !== null && user.role_status !== undefined && Number(user.role_status) !== 1) {
        return ApiResponse.error(res, 'Your assigned role has been deactivated. Please contact the Super Admin.', null, 403);
      }

      const isMatch = await comparePassword(password, user.password);
      if (!isMatch) {
        return ApiResponse.error(res, 'Invalid email or password.', null, 401);
      }

      // Transparently upgrade legacy MD5 password hash to bcrypt upon successful login
      if (isLegacyMd5Hash(user.password)) {
        hashPassword(password)
          .then((bcryptHash) =>
            pool.query('UPDATE saas_admin_users SET password = ? WHERE id = ?', [bcryptHash, user.id])
          )
          .catch(() => {});
      }

      // Generate token specifically for SaaSAdminPortal
      const token = generateToken({
        userId: user.id,
        email: user.email,
        role: user.role,
        roleId: user.role_id || null,
        portalType: 'SaaSAdminPortal',
      });

      // Set cookie with cross-subdomain compatible flags in production
      const isProd = process.env.NODE_ENV === 'production';
      const cookieOptions = {
        httpOnly: true,
        secure: isProd,
        sameSite: isProd ? 'none' : 'lax',
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
        path: '/',
      };
      res.cookie('saas_admin_token', token, cookieOptions);
      res.cookie('growvidya_saas_admin_session', token, cookieOptions);

      return ApiResponse.success(res, 'Login successful.', {
        token,
        user: {
          id: user.id,
          first_name: user.first_name || null,
          last_name: user.last_name || null,
          gender: user.gender !== null && user.gender !== undefined ? Number(user.gender) : null,
          gender_id: user.gender !== null && user.gender !== undefined ? Number(user.gender) : null,
          gender_name: user.gender_name || null,
          profile_image: user.profile_image || null,
          phone_number: user.phone_number || null,
          email: user.email,
          role: user.role,
          role_id: user.role_id || null,
          role_name: user.role_name || null,
          status: user.status,
          permissions: user.permissions || [],
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getProfile(req, res, next) {
    try {
      const user = await SaasAdminModel.findById(req.saasAdmin.id);
      if (!user) {
        return ApiResponse.notFound(res, 'Admin user not found.');
      }
      return ApiResponse.success(res, 'Profile fetched successfully.', user);
    } catch (error) {
      next(error);
    }
  }

  static async getGenders(req, res, next) {
    try {
      const genders = await SaasAdminModel.getGenders();
      return ApiResponse.success(res, 'Genders retrieved successfully.', genders);
    } catch (error) {
      next(error);
    }
  }

  static async logout(req, res, next) {
    try {
      const isProd = process.env.NODE_ENV === 'production';
      const clearOptions = {
        httpOnly: true,
        secure: isProd,
        sameSite: isProd ? 'none' : 'lax',
        path: '/',
      };
      res.clearCookie('saas_admin_token', clearOptions);
      res.clearCookie('growvidya_saas_admin_session', clearOptions);
      return ApiResponse.success(res, 'Logged out successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async updateProfile(req, res, next) {
    try {
      const body = req.body || {};
      let profile_image = body.profile_image;
      if (req.file) {
        profile_image = `/${req.file.filePath.replace(/^\/+/, '')}`;
      }

      const { first_name, last_name, gender, gender_id, phone_number, email, name } = body;

      const hasFields =
        first_name !== undefined ||
        last_name !== undefined ||
        gender !== undefined ||
        gender_id !== undefined ||
        profile_image !== undefined ||
        phone_number !== undefined ||
        email !== undefined ||
        name !== undefined;

      if (!hasFields) {
        return ApiResponse.error(res, 'Request body is required and must contain at least one field to update.', null, 400);
      }

      if (first_name !== undefined && (!first_name || String(first_name).trim() === '')) {
        return ApiResponse.error(res, 'First name cannot be empty.', null, 400);
      }

      if (email !== undefined) {
        if (!email || !email.includes('@') || !email.includes('.')) {
          return ApiResponse.error(res, 'Please provide a valid email address.', null, 400);
        }
        if (email.toLowerCase().trim() !== req.saasAdmin.email.toLowerCase().trim()) {
          const existing = await SaasAdminModel.findByEmail(email);
          if (existing && existing.id !== req.saasAdmin.id) {
            return ApiResponse.error(res, 'This email address is already in use by another admin.', null, 400);
          }
        }
      }

      if (phone_number !== undefined && phone_number !== null && String(phone_number).trim() !== '') {
        const cleanPhone = String(phone_number).replace(/[\s\-\(\)]/g, '');
        if (!/^\+?[0-9]{7,15}$/.test(cleanPhone)) {
          return ApiResponse.error(res, 'Please provide a valid phone number (7 to 15 digits).', null, 400);
        }
      }

      const updated = await SaasAdminModel.updateProfile(req.saasAdmin.id, {
        first_name,
        last_name,
        gender,
        gender_id,
        profile_image,
        phone_number,
        email,
        name,
      });

      if (!updated) {
        return ApiResponse.error(res, 'No changes made or update failed.', null, 400);
      }

      const user = await SaasAdminModel.findById(req.saasAdmin.id);
      return ApiResponse.success(res, 'Profile updated successfully.', user);
    } catch (error) {
      if (error.statusCode === 400 || (error.message && error.message.includes('Invalid gender'))) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  // ========================================================
  // 2. DASHBOARD & ANALYTICS
  // ========================================================
  static async getDashboardStats(req, res, next) {
    try {
      const stats = await SaasAdminModel.getDashboardStats();
      return ApiResponse.success(res, 'Dashboard statistics fetched successfully.', stats);
    } catch (error) {
      next(error);
    }
  }

  // ========================================================
  // 3. SCHOOL MANAGEMENT
  // ========================================================
  static async getSchools(req, res, next) {
    try {
      const { search, status, subscriptionStatus, page, limit } = req.query;
      const result = await SaasAdminModel.getSchools({
        search,
        status,
        subscriptionStatus,
        page,
        limit,
      });
      return ApiResponse.success(res, 'Schools retrieved successfully.', result);
    } catch (error) {
      next(error);
    }
  }

  static async getSchoolById(req, res, next) {
    try {
      const { id } = req.params;
      const school = await SaasAdminModel.getSchoolById(id);
      if (!school) {
        return ApiResponse.notFound(res, 'School not found.');
      }
      return ApiResponse.success(res, 'School details fetched successfully.', school);
    } catch (error) {
      next(error);
    }
  }

  static async updateSchoolStatus(req, res, next) {
    try {
      const { id } = req.params;
      const { status } = req.body;

      if (status === undefined || (parseInt(status, 10) !== 1 && parseInt(status, 10) !== 2)) {
        return ApiResponse.error(res, 'Status must be 1 (active) or 2 (inactive).', null, 400);
      }

      const success = await SaasAdminModel.updateSchoolStatus(id, status);
      if (!success) {
        return ApiResponse.notFound(res, 'School not found or status already updated.');
      }

      return ApiResponse.success(res, `School status successfully updated to ${parseInt(status, 10) === 1 ? 'Active' : 'Inactive'}.`);
    } catch (error) {
      next(error);
    }
  }

  static async updateSchool(req, res, next) {
    try {
      const { id } = req.params;
      const success = await SaasAdminModel.updateSchool(id, req.body);
      if (!success) {
        return ApiResponse.error(res, 'Failed to update school or no changes made.', null, 400);
      }
      const updatedSchool = await SaasAdminModel.getSchoolById(id);
      return ApiResponse.success(res, 'School details updated successfully.', updatedSchool);
    } catch (error) {
      next(error);
    }
  }

  // ========================================================
  // 4. SUBSCRIPTION & PAYMENT VERIFICATION
  // ========================================================
  static async getSubscriptions(req, res, next) {
    try {
      const { search, status, paymentStatus, planId, page, limit } = req.query;
      const result = await SaasAdminModel.getSubscriptions({
        search,
        status,
        paymentStatus,
        planId,
        page,
        limit,
      });
      return ApiResponse.success(res, 'Subscriptions retrieved successfully.', result);
    } catch (error) {
      next(error);
    }
  }

  static async getSubscriptionById(req, res, next) {
    try {
      const { id } = req.params;
      const subscription = await SaasAdminModel.getSubscriptionById(id);
      if (!subscription) {
        return ApiResponse.notFound(res, 'Subscription record not found.');
      }
      return ApiResponse.success(res, 'Subscription details fetched successfully.', subscription);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Fetch Zero-GST Printable Invoice / Order receipt by orderNo, invoiceNo, or ID
   */
  static async getSubscriptionInvoice(req, res, next) {
    try {
      const { orderNo } = req.params;
      const order = await SubscriptionFulfillmentService.getOrderWithInvoice(orderNo);
      if (!order) {
        return ApiResponse.notFound(res, 'Order / Invoice record not found.');
      }
      return ApiResponse.success(res, 'Invoice details fetched successfully.', order);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Stream Official A4 Tax Invoice PDF by orderNo, invoiceNo, or ID
   */
  static async getSubscriptionInvoicePdf(req, res, next) {
    try {
      const { orderNo } = req.params;
      const order = await SubscriptionFulfillmentService.getOrderWithInvoice(orderNo);
      if (!order) {
        return ApiResponse.notFound(res, 'Order / Invoice record not found.');
      }

      const payload = await buildSubscriptionInvoicePayload(order);
      return ApiResponse.success(res, 'Tax invoice payload retrieved successfully.', payload);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Lookup options (active schools, active packages, billing cycles) for Manual Plan Assignment
   * Permitted for admins with subscriptions OR schools management permission.
   */
  static async getAssignSubscriptionOptions(req, res, next) {
    try {
      const search = req.query.search ? String(req.query.search).trim() : '';
      const options = await SaasAdminModel.getAssignSubscriptionOptions({ search });
      return ApiResponse.success(res, 'Manual assignment options fetched successfully.', options);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Super Admin Manual Plan Assignment / Enterprise Override (Audit-logged)
   */
  static async manualAssignSubscription(req, res, next) {
    try {
      const body = req.body || {};
      const schoolId = body.school_id || body.schoolId;
      const planId = body.plan_id || body.planId;
      const customEndDate = body.custom_end_date || body.customEndDate || body.end_date || body.endDate || null;
      const amountPaid = body.amount_paid !== undefined ? body.amount_paid : body.amountPaid || 0;
      const reason = body.reason || body.notes || 'Manual plan assignment by SaaS Super Admin';

      if (!schoolId || !planId) {
        return ApiResponse.error(res, 'Both school_id and plan_id are required.', null, 400);
      }

      const assigned = await SaasAdminModel.manualAssignPlan({
        schoolId: parseInt(schoolId, 10),
        planId: parseInt(planId, 10),
        customEndDate,
        amountPaid: parseFloat(amountPaid) || 0,
        reason,
        adminId: req.saasAdmin?.id || null,
      });

      return ApiResponse.success(
        res,
        `Plan "${assigned?.plan_name || 'Assigned Plan'}" has been manually assigned and activated for ${assigned?.school_name || 'the school'}.`,
        assigned
      );
    } catch (error) {
      if (error.statusCode) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  /**
   * Approve a school's pending subscription plan (Offline Bank Transfer)
   */
  static async approveSubscription(req, res, next) {
    try {
      const { id } = req.params;
      const { verificationNotes, startDate, endDate } = req.body;

      const existing = await SaasAdminModel.getSubscriptionById(id);
      if (!existing) {
        return ApiResponse.notFound(res, 'Subscription record not found.');
      }

      const approved = await SaasAdminModel.approveSubscription(id, {
        verifiedBy: req.saasAdmin?.id || null,
        verificationNotes,
        startDate,
        endDate,
      });

      return ApiResponse.success(
        res,
        `Plan "${approved.plan_name}" for ${approved.school_name} has been approved and is now active!`,
        approved
      );
    } catch (error) {
      if (error.statusCode) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  /**
   * Reject a school's pending subscription plan (Offline Bank Transfer)
   */
  static async rejectSubscription(req, res, next) {
    try {
      const { id } = req.params;
      const { rejectionReason, notes } = req.body;

      const existing = await SaasAdminModel.getSubscriptionById(id);
      if (!existing) {
        return ApiResponse.notFound(res, 'Subscription record not found.');
      }

      const rejected = await SaasAdminModel.rejectSubscription(id, {
        verifiedBy: req.saasAdmin?.id || null,
        rejectionReason: rejectionReason || notes || 'Rejected by Super Admin',
      });

      return ApiResponse.success(
        res,
        `Plan request for ${rejected.school_name} has been rejected.`,
        rejected
      );
    } catch (error) {
      if (error.statusCode) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async verifySubscriptionPayment(req, res, next) {
    try {
      const { id } = req.params;
      const { paymentStatus, status, verificationNotes, startDate, endDate } = req.body;

      if (!paymentStatus) {
        return ApiResponse.error(res, 'Payment status is required (completed, pending, or failed).', null, 400);
      }

      const existing = await SaasAdminModel.getSubscriptionById(id);
      if (!existing) {
        return ApiResponse.notFound(res, 'Subscription not found.');
      }

      const success = await SaasAdminModel.verifySubscriptionPayment(id, {
        paymentStatus,
        status: status || (paymentStatus === 'completed' ? 'active' : 'suspended'),
        verificationNotes: verificationNotes || '',
        verifiedBy: req.saasAdmin.id,
        startDate,
        endDate,
      });

      if (!success) {
        return ApiResponse.error(res, 'Failed to verify subscription payment.', null, 400);
      }

      const updated = await SaasAdminModel.getSubscriptionById(id);
      return ApiResponse.success(res, 'Subscription payment verification updated successfully.', updated);
    } catch (error) {
      next(error);
    }
  }

  static async updateSubscriptionStatus(req, res, next) {
    try {
      const { id } = req.params;
      let { status, notes } = req.body;

      // Map 'inactive' alias to 'suspended'
      if (status === 'inactive') {
        status = 'suspended';
      }

      if (!status || !['trial', 'active', 'expired', 'suspended'].includes(status)) {
        return ApiResponse.error(res, 'Invalid status. Allowed: trial, active, expired, suspended (or inactive).', null, 400);
      }

      const verifiedBy = req.saasAdmin?.id || null;
      const updatedStatus = await SaasAdminModel.updateSubscriptionStatus(id, status, notes, verifiedBy);
      if (!updatedStatus) {
        return ApiResponse.notFound(res, 'Subscription not found.');
      }

      const effectiveStatus = typeof updatedStatus === 'string' ? updatedStatus : status;
      const friendlyName = effectiveStatus === 'suspended' ? 'Inactive' : effectiveStatus;
      return ApiResponse.success(res, `Subscription status updated to '${friendlyName}'.`);
    } catch (error) {
      next(error);
    }
  }

  static async extendSubscription(req, res, next) {
    try {
      const { id } = req.params;
      const { endDate, notes } = req.body;

      if (!endDate) {
        return ApiResponse.error(res, 'New expiry date (endDate) is required.', null, 400);
      }

      const success = await SaasAdminModel.extendSubscription(id, {
        endDate,
        notes,
        verifiedBy: req.saasAdmin.id,
      });

      if (!success) {
        return ApiResponse.notFound(res, 'Subscription not found.');
      }

      const updated = await SaasAdminModel.getSubscriptionById(id);
      return ApiResponse.success(res, 'Subscription expiry extended successfully.', updated);
    } catch (error) {
      next(error);
    }
  }

  // ========================================================
  // 5. PACKAGE / SUBSCRIPTION PLAN MANAGEMENT
  // ========================================================
  static async getPackageMeta(req, res, next) {
    try {
      return ApiResponse.success(res, 'Package configuration metadata retrieved successfully.', {
        billing_cycles: getActiveBillingCycles(),
        unlimited_quotas: ['max_teachers', 'max_branches'],
      });
    } catch (error) {
      next(error);
    }
  }

  static async getPackages(req, res, next) {
    try {
      const { search, status, billing_cycle } = req.query;
      const { page, limit } = parsePagination(req.query);
      const result = await SaasAdminModel.getAllPackages({ search, status, billing_cycle, page, limit });
      return ApiResponse.success(res, 'Subscription packages retrieved successfully.', result);
    } catch (error) {
      next(error);
    }
  }

  static async getPackageById(req, res, next) {
    try {
      const { id } = req.params;
      const pkg = await SaasAdminModel.getPackageById(id);
      if (!pkg) {
        return ApiResponse.notFound(res, 'Package not found.');
      }
      return ApiResponse.success(res, 'Package details fetched successfully.', pkg);
    } catch (error) {
      next(error);
    }
  }

  static async createPackage(req, res, next) {
    try {
      const {
        plan_name,
        plan_code,
        plan_group,
        tier_rank,
        description,
        price,
        original_price,
        billing_cycle,
        free_trial_days,
        max_students,
        included_storage_gb,
        included_sms_credits,
        is_popular,
        status,
        items,
      } = req.body;

      if (!plan_name || plan_name.trim() === '') {
        return ApiResponse.error(res, 'Plan name is required.', null, 400);
      }

      if (price === undefined || price === null || isNaN(price)) {
        return ApiResponse.error(res, 'Valid plan price is required.', null, 400);
      }

      const parsedPrice = parseFloat(price) || 0;
      if (original_price !== undefined && original_price !== null && original_price !== '') {
        const parsedOrig = parseFloat(original_price);
        if (isNaN(parsedOrig) || parsedOrig < 0) {
          return ApiResponse.error(res, 'Actual / Regular price must be a valid non-negative amount.', null, 400);
        }
        if (parsedOrig > 0 && parsedOrig < parsedPrice) {
          return ApiResponse.error(
            res,
            'Actual / Regular price cannot be lower than the Net Selling price.',
            null,
            400
          );
        }
      }

      const newId = await SaasAdminModel.createPackage({
        plan_name,
        plan_code,
        plan_group,
        tier_rank,
        description,
        price: parsedPrice,
        original_price,
        billing_cycle,
        free_trial_days,
        max_students,
        included_storage_gb,
        included_sms_credits,
        is_popular,
        status: status !== undefined ? status : 1,
        items: items || [],
      });

      const pkg = await SaasAdminModel.getPackageById(newId);
      return ApiResponse.created(res, 'Package created successfully.', pkg);
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') {
        return ApiResponse.error(res, 'A package with this plan code already exists.', null, 400);
      }
      next(error);
    }
  }

  static async updatePackage(req, res, next) {
    try {
      const { id } = req.params;
      const pkg = await SaasAdminModel.getPackageById(id);
      if (!pkg) {
        return ApiResponse.notFound(res, 'Package not found.');
      }

      const effectivePrice =
        req.body.price !== undefined && req.body.price !== null && req.body.price !== ''
          ? parseFloat(req.body.price) || 0
          : parseFloat(pkg.price) || 0;

      if (
        req.body.original_price !== undefined &&
        req.body.original_price !== null &&
        req.body.original_price !== ''
      ) {
        const parsedOrig = parseFloat(req.body.original_price);
        if (isNaN(parsedOrig) || parsedOrig < 0) {
          return ApiResponse.error(res, 'Actual / Regular price must be a valid non-negative amount.', null, 400);
        }
        if (parsedOrig > 0 && parsedOrig < effectivePrice) {
          return ApiResponse.error(
            res,
            'Actual / Regular price cannot be lower than the Net Selling price.',
            null,
            400
          );
        }
      }

      const success = await SaasAdminModel.updatePackage(id, req.body);
      if (!success) {
        return ApiResponse.error(res, 'No changes made or update failed.', null, 400);
      }

      const updated = await SaasAdminModel.getPackageById(id);
      return ApiResponse.success(res, 'Package updated successfully.', updated);
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') {
        return ApiResponse.error(res, 'A package with this plan code already exists.', null, 400);
      }
      next(error);
    }
  }

  static async deletePackage(req, res, next) {
    try {
      const { id } = req.params;
      const pkg = await SaasAdminModel.getPackageById(id);
      if (!pkg) {
        return ApiResponse.notFound(res, 'Package not found.');
      }

      await SaasAdminModel.deletePackage(id);
      return ApiResponse.success(res, 'Package deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async togglePackageStatus(req, res, next) {
    try {
      const { id } = req.params;
      const { status } = req.body;
      if (status === undefined || (parseInt(status, 10) !== 1 && parseInt(status, 10) !== 2)) {
        return ApiResponse.error(res, 'Status must be 1 (active) or 2 (inactive).', null, 400);
      }

      const success = await SaasAdminModel.togglePackageStatus(id, status);
      if (!success) {
        return ApiResponse.notFound(res, 'Package not found.');
      }

      return ApiResponse.success(res, `Package ${parseInt(status, 10) === 1 ? 'activated' : 'deactivated'} successfully.`);
    } catch (error) {
      next(error);
    }
  }

  // ========================================================
  // 5b. SUBSCRIPTION ITEMS / ADD-ONS MANAGEMENT
  // ========================================================
  static async getPackageItems(req, res, next) {
    try {
      const { id } = req.params;
      const { status } = req.query;
      const items = await SubscriptionItemModel.getByPlanId(id, { status });
      return ApiResponse.success(res, 'Subscription items retrieved successfully.', items);
    } catch (error) {
      next(error);
    }
  }

  static async addPackageItem(req, res, next) {
    try {
      const { id } = req.params;
      const { item_name, item_code, item_type, description, status } = req.body;

      if (!item_name || !item_name.trim()) {
        return ApiResponse.error(res, 'Item name is required.', null, 400);
      }

      const newItemId = await SubscriptionItemModel.create({
        sub_id: id,
        item_name,
        item_code,
        item_type,
        description,
        status,
      });

      const newItem = await SubscriptionItemModel.getById(newItemId);
      return ApiResponse.created(res, 'Subscription item added successfully.', newItem);
    } catch (error) {
      next(error);
    }
  }

  static async updatePackageItem(req, res, next) {
    try {
      const { itemId } = req.params;
      const existing = await SubscriptionItemModel.getById(itemId);
      if (!existing) {
        return ApiResponse.notFound(res, 'Subscription item not found.');
      }

      await SubscriptionItemModel.update(itemId, req.body);
      const updated = await SubscriptionItemModel.getById(itemId);
      return ApiResponse.success(res, 'Subscription item updated successfully.', updated);
    } catch (error) {
      next(error);
    }
  }

  static async deletePackageItem(req, res, next) {
    try {
      const { itemId } = req.params;
      const existing = await SubscriptionItemModel.getById(itemId);
      if (!existing) {
        return ApiResponse.notFound(res, 'Subscription item not found.');
      }

      await SubscriptionItemModel.delete(itemId);
      return ApiResponse.success(res, 'Subscription item deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async togglePackageItemStatus(req, res, next) {
    try {
      const { itemId } = req.params;
      const { status } = req.body;

      if (status === undefined || (parseInt(status, 10) !== 1 && parseInt(status, 10) !== 2)) {
        return ApiResponse.error(res, 'Status must be 1 (active) or 2 (inactive).', null, 400);
      }

      const existing = await SubscriptionItemModel.getById(itemId);
      if (!existing) {
        return ApiResponse.notFound(res, 'Subscription item not found.');
      }

      await SubscriptionItemModel.toggleStatus(itemId, status);
      return ApiResponse.success(res, `Subscription item ${parseInt(status, 10) === 1 ? 'activated' : 'deactivated'} successfully.`);
    } catch (error) {
      next(error);
    }
  }

  // ========================================================
  // 6. COUPON MANAGEMENT
  // ========================================================
  static async getCoupons(req, res, next) {
    try {
      const { search, status, discount_type, discountType, page, limit, id, coupon_id, couponId, code } = req.query;

      const targetId =
        id ||
        coupon_id ||
        couponId ||
        code ||
        req.body?.id ||
        req.body?.coupon_id ||
        req.body?.code ||
        req.headers['x-coupon-id'];
      if (targetId && targetId !== ':id') {
        req.params.id = targetId;
        return SaasAdminController.getCouponById(req, res, next);
      }

      const result = await SaasAdminModel.getAllCoupons({
        search,
        status,
        discount_type: discount_type || discountType,
        page,
        limit,
      });
      return ApiResponse.success(res, 'Coupons retrieved successfully.', result);
    } catch (error) {
      next(error);
    }
  }

  static async getCouponById(req, res, next) {
    try {
      let { id } = req.params;

      if (!id || id === ':id' || String(id).trim() === '') {
        id =
          req.query?.id ||
          req.query?.coupon_id ||
          req.query?.couponId ||
          req.query?.code ||
          req.body?.id ||
          req.body?.coupon_id ||
          req.body?.code ||
          req.headers['x-coupon-id'];
      }

      if (!id || id === ':id' || String(id).trim() === '') {
        return ApiResponse.error(res, 'Coupon ID is required.', null, 400);
      }

      const trimmedId = String(id).trim();
      let coupon = null;
      if (/^\d+$/.test(trimmedId)) {
        coupon = await SaasAdminModel.getCouponById(Number(trimmedId));
      } else {
        coupon = await CouponModel.getByCode(trimmedId);
        if (coupon && coupon.id) {
          coupon = await SaasAdminModel.getCouponById(coupon.id);
        }
      }

      if (!coupon) {
        return ApiResponse.notFound(res, 'Coupon not found.');
      }
      return ApiResponse.success(res, 'Coupon details fetched successfully.', coupon);
    } catch (error) {
      next(error);
    }
  }

  static async createCoupon(req, res, next) {
    try {
      const {
        code,
        description,
        discount_type,
        discount_value,
        applicable_scope,
        applicableScope,
        min_order_amount,
        max_discount_amount,
        start_date,
        end_date,
        max_uses,
        max_uses_per_user,
        maxUsesPerUser,
        status,
      } = req.body;

      if (!code || !code.trim()) {
        return ApiResponse.error(res, 'Coupon code is required.', null, 400);
      }

      if (!discount_value || isNaN(discount_value) || parseFloat(discount_value) <= 0) {
        return ApiResponse.error(res, 'Valid discount value is required.', null, 400);
      }

      const resolvedDiscType = discount_type || 'percentage';
      if (!['percentage', 'fixed'].includes(resolvedDiscType)) {
        return ApiResponse.error(res, 'Discount type must be percentage or fixed.', null, 400);
      }

      if (resolvedDiscType === 'percentage' && parseFloat(discount_value) > 100) {
        return ApiResponse.error(res, 'Percentage discount cannot exceed 100%.', null, 400);
      }

      if (start_date && end_date && String(start_date).slice(0, 10) > String(end_date).slice(0, 10)) {
        return ApiResponse.error(res, 'Coupon start_date cannot be after end_date.', null, 400);
      }

      const rawScope = applicable_scope !== undefined ? applicable_scope : applicableScope;
      if (rawScope && !['plan_only', 'software_and_storage', 'all'].includes(rawScope)) {
        return ApiResponse.error(
          res,
          'applicable_scope must be plan_only, software_and_storage, or all.',
          null,
          400
        );
      }

      const rawPerUser = max_uses_per_user !== undefined ? max_uses_per_user : maxUsesPerUser;
      const parsedPerUser = parseInt(rawPerUser, 10);
      if (
        rawPerUser === undefined ||
        rawPerUser === null ||
        String(rawPerUser).trim() === '' ||
        isNaN(parsedPerUser) ||
        parsedPerUser < 1
      ) {
        return ApiResponse.error(
          res,
          'A valid positive integer count (>= 1) is required for max_uses_per_user (Usage Limit Per User).',
          null,
          400
        );
      }

      const parsedMaxUses =
        max_uses !== undefined && max_uses !== null && String(max_uses).trim() !== ''
          ? parseInt(max_uses, 10)
          : null;

      if (parsedMaxUses !== null && (isNaN(parsedMaxUses) || parsedMaxUses < 1)) {
        return ApiResponse.error(res, 'Total usage limit (max_uses) must be a positive integer.', null, 400);
      }

      if (parsedMaxUses !== null && parsedPerUser > parsedMaxUses) {
        return ApiResponse.error(
          res,
          'Per-user usage limit (max_uses_per_user) cannot exceed the total usage limit (max_uses).',
          null,
          400
        );
      }

      const newId = await SaasAdminModel.createCoupon({
        code,
        description,
        discount_type: discount_type || 'percentage',
        discount_value,
        applicable_scope: rawScope || 'plan_only',
        min_order_amount,
        max_discount_amount,
        start_date,
        end_date,
        max_uses: parsedMaxUses,
        max_uses_per_user: parsedPerUser,
        status: status !== undefined ? status : 1,
      });

      const created = await SaasAdminModel.getCouponById(newId);
      return ApiResponse.created(res, 'Coupon created successfully.', created);
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') {
        return ApiResponse.error(res, 'A coupon with this code already exists.', null, 400);
      }
      next(error);
    }
  }

  static async updateCoupon(req, res, next) {
    try {
      const { id } = req.params;
      const coupon = await SaasAdminModel.getCouponById(id);
      if (!coupon) {
        return ApiResponse.notFound(res, 'Coupon not found.');
      }

      const payload = { ...req.body };
      if (payload.applicableScope !== undefined && payload.applicable_scope === undefined) {
        payload.applicable_scope = payload.applicableScope;
      }
      if (
        payload.applicable_scope !== undefined &&
        !['plan_only', 'software_and_storage', 'all'].includes(payload.applicable_scope)
      ) {
        return ApiResponse.error(
          res,
          'applicable_scope must be plan_only, software_and_storage, or all.',
          null,
          400
        );
      }

      const rawPerUser =
        payload.max_uses_per_user !== undefined ? payload.max_uses_per_user : payload.maxUsesPerUser;
      if (rawPerUser !== undefined) {
        const parsedPerUser = parseInt(rawPerUser, 10);
        if (
          rawPerUser === null ||
          String(rawPerUser).trim() === '' ||
          isNaN(parsedPerUser) ||
          parsedPerUser < 1
        ) {
          return ApiResponse.error(
            res,
            'max_uses_per_user must be a valid positive integer (>= 1) and cannot be null.',
            null,
            400
          );
        }
        payload.max_uses_per_user = parsedPerUser;
      }

      const effectivePerUser =
        payload.max_uses_per_user !== undefined
          ? payload.max_uses_per_user
          : Math.max(1, parseInt(coupon.max_uses_per_user, 10) || 1);
      const effectiveMaxUses =
        payload.max_uses !== undefined
          ? payload.max_uses !== null && String(payload.max_uses).trim() !== ''
            ? parseInt(payload.max_uses, 10)
            : null
          : coupon.max_uses
          ? parseInt(coupon.max_uses, 10)
          : null;

      if (effectiveMaxUses !== null && (isNaN(effectiveMaxUses) || effectiveMaxUses < 1)) {
        return ApiResponse.error(res, 'Total usage limit (max_uses) must be a positive integer.', null, 400);
      }

      const currentUsed = Number(coupon.used_count || 0);
      if (effectiveMaxUses !== null && effectiveMaxUses < currentUsed) {
        return ApiResponse.error(
          res,
          `Total usage limit (${effectiveMaxUses}) cannot be lower than already redeemed count (${currentUsed}).`,
          null,
          400
        );
      }

      if (effectiveMaxUses !== null && effectivePerUser > effectiveMaxUses) {
        return ApiResponse.error(
          res,
          'Per-user usage limit (max_uses_per_user) cannot exceed the total usage limit (max_uses).',
          null,
          400
        );
      }

      const effectiveDiscType = payload.discount_type || payload.discountType || coupon.discount_type;
      if (!['percentage', 'fixed'].includes(effectiveDiscType)) {
        return ApiResponse.error(res, 'Discount type must be percentage or fixed.', null, 400);
      }
      const effectiveDiscVal =
        payload.discount_value !== undefined
          ? parseFloat(payload.discount_value)
          : payload.discountValue !== undefined
          ? parseFloat(payload.discountValue)
          : parseFloat(coupon.discount_value);
      if (isNaN(effectiveDiscVal) || effectiveDiscVal <= 0) {
        return ApiResponse.error(res, 'Valid positive discount value is required.', null, 400);
      }
      if (effectiveDiscType === 'percentage' && effectiveDiscVal > 100) {
        return ApiResponse.error(res, 'Percentage discount cannot exceed 100%.', null, 400);
      }

      const effectiveStart =
        payload.start_date !== undefined
          ? payload.start_date
          : payload.startDate !== undefined
          ? payload.startDate
          : coupon.start_date;
      const effectiveEnd =
        payload.end_date !== undefined
          ? payload.end_date
          : payload.endDate !== undefined
          ? payload.endDate
          : coupon.end_date;
      if (
        effectiveStart &&
        effectiveEnd &&
        String(effectiveStart).slice(0, 10) > String(effectiveEnd).slice(0, 10)
      ) {
        return ApiResponse.error(res, 'Coupon start_date cannot be after end_date.', null, 400);
      }

      const success = await SaasAdminModel.updateCoupon(id, payload);
      if (!success) {
        return ApiResponse.error(res, 'No changes made or update failed.', null, 400);
      }

      const updated = await SaasAdminModel.getCouponById(id);
      return ApiResponse.success(res, 'Coupon updated successfully.', updated);
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') {
        return ApiResponse.error(res, 'A coupon with this code already exists.', null, 400);
      }
      next(error);
    }
  }

  static async deleteCoupon(req, res, next) {
    try {
      const { id } = req.params;
      const coupon = await SaasAdminModel.getCouponById(id);
      if (!coupon) {
        return ApiResponse.notFound(res, 'Coupon not found.');
      }

      await SaasAdminModel.deleteCoupon(id);
      return ApiResponse.success(res, 'Coupon deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async toggleCouponStatus(req, res, next) {
    try {
      const { id } = req.params;
      const { status } = req.body;
      if (status === undefined || (parseInt(status, 10) !== 1 && parseInt(status, 10) !== 2)) {
        return ApiResponse.error(res, 'Status must be 1 (active) or 2 (inactive).', null, 400);
      }

      const success = await SaasAdminModel.toggleCouponStatus(id, status);
      if (!success) {
        return ApiResponse.notFound(res, 'Coupon not found.');
      }

      return ApiResponse.success(res, `Coupon ${parseInt(status, 10) === 1 ? 'activated' : 'deactivated'} successfully.`);
    } catch (error) {
      next(error);
    }
  }

  // ========================================================
  // 7. COUPON VALIDATION ENGINE
  // ========================================================
  static async validateCoupon(req, res, next) {
    try {
      const {
        code,
        amount,
        order_amount,
        orderAmount,
        plan_amount,
        planAmount,
        storage_amount,
        storageAmount,
        schoolId,
        school_id,
        email,
        phone,
      } = req.body;
      if (!code) {
        return ApiResponse.error(res, 'Coupon code is required.', null, 400);
      }

      const targetAmount =
        amount !== undefined ? amount : order_amount !== undefined ? order_amount : orderAmount || 0;
      const targetSchoolId =
        schoolId || school_id || req.user?.school_id || req.user?.schoolId || null;

      const options = {};
      if (plan_amount !== undefined || planAmount !== undefined) {
        options.planAmount = parseFloat(plan_amount !== undefined ? plan_amount : planAmount) || 0;
      }
      if (storage_amount !== undefined || storageAmount !== undefined) {
        options.storageAmount = parseFloat(storage_amount !== undefined ? storage_amount : storageAmount) || 0;
      }
      if (email) options.email = email;
      if (phone) options.phone = phone;

      const result = await SaasAdminModel.validateCoupon(code, targetAmount, targetSchoolId, options);
      if (!result.valid) {
        return ApiResponse.error(res, result.message, null, 400);
      }

      return ApiResponse.success(res, result.message, result.coupon);
    } catch (error) {
      next(error);
    }
  }

  // ========================================================
  // 8. MODULES & ROLES MANAGEMENT
  // ========================================================
  static async getModules(req, res, next) {
    try {
      const modules = await SaasRoleModel.getModules();
      return ApiResponse.success(res, 'SaaS modules retrieved successfully.', modules);
    } catch (error) {
      next(error);
    }
  }

  static async getRoles(req, res, next) {
    try {
      const { search, status } = req.query;
      const roles = await SaasRoleModel.getAllRoles({ search, status });
      return ApiResponse.success(res, 'SaaS roles retrieved successfully.', roles);
    } catch (error) {
      next(error);
    }
  }

  static async getRoleById(req, res, next) {
    try {
      const { id } = req.params;
      const role = await SaasRoleModel.getRoleById(id);
      if (!role) {
        return ApiResponse.notFound(res, 'Role not found.');
      }
      return ApiResponse.success(res, 'Role details retrieved successfully.', role);
    } catch (error) {
      next(error);
    }
  }

  static async createRole(req, res, next) {
    try {
      const { role_name, slug, description, status, permissions } = req.body;
      if (!role_name || !String(role_name).trim()) {
        return ApiResponse.error(res, 'Role name is required.', null, 400);
      }

      const role = await SaasRoleModel.createRole({
        role_name,
        slug,
        description,
        status,
        permissions,
      });
      return ApiResponse.success(res, 'Role created successfully.', role, 201);
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 403) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async updateRole(req, res, next) {
    try {
      const { id } = req.params;
      const { role_name, slug, description, status, permissions } = req.body;

      const role = await SaasRoleModel.updateRole(id, {
        role_name,
        slug,
        description,
        status,
        permissions,
      });
      if (!role) {
        return ApiResponse.notFound(res, 'Role not found.');
      }
      return ApiResponse.success(res, 'Role updated successfully.', role);
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 403) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async toggleRoleStatus(req, res, next) {
    try {
      const { id } = req.params;
      const { status } = req.body || {};
      if (status === undefined || (Number(status) !== 1 && Number(status) !== 2)) {
        return ApiResponse.error(res, 'Status must be 1 (active) or 2 (inactive).', null, 400);
      }

      const role = await SaasRoleModel.toggleRoleStatus(id, status);
      if (!role) {
        return ApiResponse.notFound(res, 'Role not found.');
      }
      return ApiResponse.success(
        res,
        `Role ${Number(status) === 1 ? 'activated' : 'deactivated'} successfully.`,
        role
      );
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 403) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async deleteRole(req, res, next) {
    try {
      const { id } = req.params;
      const result = await SaasRoleModel.deleteRole(id);
      if (result.notFound) {
        return ApiResponse.notFound(res, 'Role not found.');
      }
      return ApiResponse.success(res, 'Role deleted successfully.');
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 403) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  // ========================================================
  // 9. SUB ADMIN USERS MANAGEMENT
  // ========================================================
  static async getSubAdmins(req, res, next) {
    try {
      const { search, status, role_id, page, limit } = req.query;
      const result = await SaasRoleModel.getAllSubAdmins({
        search,
        status,
        role_id,
        page,
        limit,
      });
      return ApiResponse.success(res, 'Sub-admin users retrieved successfully.', result);
    } catch (error) {
      next(error);
    }
  }

  static async getSubAdminById(req, res, next) {
    try {
      const { id } = req.params;
      const subAdmin = await SaasRoleModel.getSubAdminById(id);
      if (!subAdmin) {
        return ApiResponse.notFound(res, 'Sub-admin user not found.');
      }
      return ApiResponse.success(res, 'Sub-admin details retrieved successfully.', subAdmin);
    } catch (error) {
      next(error);
    }
  }

  static async createSubAdmin(req, res, next) {
    try {
      const body = req.body || {};
      let profile_image = body.profile_image;
      if (req.file) {
        profile_image = `/${req.file.filePath.replace(/^\/+/, '')}`;
      }

      const {
        first_name,
        last_name,
        email,
        password,
        gender,
        gender_id,
        phone_number,
        role_id,
        status,
      } = body;

      if (!first_name || !String(first_name).trim()) {
        return ApiResponse.error(res, 'First name is required.', null, 400);
      }
      if (!email || !email.includes('@') || !email.includes('.')) {
        return ApiResponse.error(res, 'A valid email address is required.', null, 400);
      }
      if (!password || password.length < 6) {
        return ApiResponse.error(res, 'Password is required and must be at least 6 characters.', null, 400);
      }
      if (!role_id) {
        return ApiResponse.error(res, 'A valid role_id is required.', null, 400);
      }

      if (phone_number && !/^\+?[0-9]{7,15}$/.test(String(phone_number).replace(/[\s\-\(\)]/g, ''))) {
        return ApiResponse.error(res, 'Please provide a valid phone number (7 to 15 digits).', null, 400);
      }

      const subAdmin = await SaasRoleModel.createSubAdmin({
        first_name,
        last_name,
        email,
        password,
        gender: gender_id !== undefined ? gender_id : gender,
        phone_number,
        profile_image,
        role_id,
        status,
        actor: req.saasAdmin,
      });

      return ApiResponse.success(res, 'Sub-admin user created successfully.', subAdmin, 201);
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 403) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async updateSubAdmin(req, res, next) {
    try {
      const { id } = req.params;
      const body = req.body || {};
      let profile_image = body.profile_image;
      if (req.file) {
        profile_image = `/${req.file.filePath.replace(/^\/+/, '')}`;
      }

      const {
        first_name,
        last_name,
        email,
        password,
        gender,
        gender_id,
        phone_number,
        role_id,
        status,
      } = body;

      if (first_name !== undefined && String(first_name).trim() === '') {
        return ApiResponse.error(res, 'First name cannot be empty.', null, 400);
      }
      if (email !== undefined && (!email.includes('@') || !email.includes('.'))) {
        return ApiResponse.error(res, 'Please provide a valid email address.', null, 400);
      }
      if (password !== undefined && password && password.length < 6) {
        return ApiResponse.error(res, 'Password must be at least 6 characters long.', null, 400);
      }
      if (phone_number !== undefined && phone_number !== null && String(phone_number).trim() !== '') {
        if (!/^\+?[0-9]{7,15}$/.test(String(phone_number).replace(/[\s\-\(\)]/g, ''))) {
          return ApiResponse.error(res, 'Please provide a valid phone number (7 to 15 digits).', null, 400);
        }
      }

      const updated = await SaasRoleModel.updateSubAdmin(id, {
        first_name,
        last_name,
        email,
        password,
        gender,
        gender_id,
        phone_number,
        profile_image,
        role_id,
        status,
        actor: req.saasAdmin,
      });

      if (!updated) {
        return ApiResponse.notFound(res, 'Sub-admin user not found.');
      }

      return ApiResponse.success(res, 'Sub-admin user updated successfully.', updated);
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 403) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async deleteSubAdmin(req, res, next) {
    try {
      const { id } = req.params;
      const result = await SaasRoleModel.deleteSubAdmin(id, req.saasAdmin);
      if (result.notFound) {
        return ApiResponse.notFound(res, 'Sub-admin user not found.');
      }
      return ApiResponse.success(res, 'Sub-admin user deleted successfully.');
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 403) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async toggleSubAdminStatus(req, res, next) {
    try {
      const { id } = req.params;
      const body = req.body || {};
      const { status } = body;
      if (status === undefined || (Number(status) !== 1 && Number(status) !== 2)) {
        return ApiResponse.error(res, 'Status must be 1 (active) or 2 (inactive).', null, 400);
      }

      const updated = await SaasRoleModel.toggleSubAdminStatus(id, status, req.saasAdmin);
      if (!updated) {
        return ApiResponse.notFound(res, 'Sub-admin user not found.');
      }

      const user = await SaasRoleModel.getSubAdminById(id);
      return ApiResponse.success(res, `Sub-admin status updated to ${status == 1 ? 'active' : 'inactive'}.`, user);
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 403) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  // ========================================================
  // 10. SETTINGS — RAZORPAY CREDENTIALS MANAGEMENT
  // ========================================================
  static async getRazorpayCredentials(req, res, next) {
    try {
      const credentials = await RazorpayCredentialModel.getCurrent();
      if (!credentials) {
        return ApiResponse.success(res, 'No Razorpay credentials configured.', null);
      }
      return ApiResponse.success(res, 'Razorpay credentials retrieved successfully.', credentials);
    } catch (error) {
      next(error);
    }
  }

  static async saveRazorpayCredentials(req, res, next) {
    try {
      const body = req.body || {};
      const key_id = body.key_id !== undefined ? body.key_id : body.keyId;
      const key_secret = body.key_secret !== undefined ? body.key_secret : body.keySecret;
      const webhook_secret = body.webhook_secret !== undefined ? body.webhook_secret : body.webhookSecret;
      const { status } = body;

      const saved = await RazorpayCredentialModel.create({
        key_id,
        key_secret,
        webhook_secret,
        status,
      });

      return ApiResponse.created(res, 'Razorpay credentials saved successfully.', saved);
    } catch (error) {
      if (error.statusCode === 400) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  static async updateRazorpayCredentials(req, res, next) {
    try {
      const body = req.body || {};
      const id = req.params?.id || body.id || req.query?.id || null;
      const key_id = body.key_id !== undefined ? body.key_id : body.keyId;
      const key_secret = body.key_secret !== undefined ? body.key_secret : body.keySecret;
      const webhook_secret = body.webhook_secret !== undefined ? body.webhook_secret : body.webhookSecret;
      const clear_webhook_secret = Boolean(body.clear_webhook_secret || body.clearWebhookSecret);
      const { status } = body;

      const updated = await RazorpayCredentialModel.update(id, {
        key_id,
        key_secret,
        webhook_secret,
        clear_webhook_secret,
        status,
      });

      if (!updated) {
        return ApiResponse.notFound(res, 'Razorpay credentials not found.');
      }

      return ApiResponse.success(res, 'Razorpay credentials updated successfully.', updated);
    } catch (error) {
      if (error.statusCode === 400) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  static async deleteRazorpayCredentials(req, res, next) {
    try {
      const body = req.body || {};
      const id = req.params?.id || body.id || req.query?.id || null;

      const deleted = await RazorpayCredentialModel.delete(id);
      if (!deleted) {
        return ApiResponse.notFound(res, 'Razorpay credentials not found.');
      }

      return ApiResponse.success(res, 'Razorpay credentials deleted successfully.', null);
    } catch (error) {
      next(error);
    }
  }

  // ========================================================
  // 11. SETTINGS — EMAIL CREDENTIALS (MAILJET & SMTP) & OPTIONAL COMMUNICATION TOGGLES
  // ========================================================
  static async getCommunicationSettings(req, res, next) {
    try {
      const settings = await SubscriptionAlertService.getSettings();
      return ApiResponse.success(res, 'Subscription alert & communication settings retrieved successfully.', settings);
    } catch (error) {
      next(error);
    }
  }

  static async updateCommunicationSettings(req, res, next) {
    try {
      const updated = await SubscriptionAlertService.updateSettings(req.body || {}, req.saasAdmin?.id || null);
      return ApiResponse.success(res, 'Subscription alert & communication settings updated successfully.', updated);
    } catch (error) {
      next(error);
    }
  }

  static async getNotificationPricing(req, res, next) {
    try {
      const items = await SaasAdminModel.getNotificationPricing();
      return ApiResponse.success(res, 'SMS credit pricing retrieved successfully.', items);
    } catch (error) {
      next(error);
    }
  }

  static async updateNotificationPricing(req, res, next) {
    try {
      const rawItems = Array.isArray(req.body) ? req.body : req.body?.items;
      if (!Array.isArray(rawItems)) {
        return ApiResponse.error(res, 'An items array of SMS pricing entries is required.', null, 400);
      }
      const updated = await SaasAdminModel.updateNotificationPricing(rawItems);
      return ApiResponse.success(res, 'SMS credit pricing updated successfully.', updated);
    } catch (error) {
      next(error);
    }
  }

  static async toggleNotificationPricingStatus(req, res, next) {
    try {
      const idOrChannel = req.params.id || req.body?.id || req.body?.channel;
      if (!idOrChannel) {
        return ApiResponse.error(res, 'SMS pricing ID or channel is required.', null, 400);
      }
      const rawStatus = req.body?.status;
      if (rawStatus !== undefined && ![1, 2, 4].includes(Number(rawStatus))) {
        return ApiResponse.error(res, 'Status must be 1 (Active), 2 (Inactive), or 4 (Soft Delete).', null, 400);
      }
      const updated = await SaasAdminModel.toggleNotificationPricingStatus(idOrChannel, rawStatus);
      if (!updated) {
        return ApiResponse.error(res, 'SMS pricing record not found.', null, 404);
      }
      return ApiResponse.success(res, 'SMS pricing status updated successfully.', updated);
    } catch (error) {
      next(error);
    }
  }

  static async getNotificationBuyers(req, res, next) {
    try {
      const { search, page, limit } = req.query;
      const result = await SaasAdminModel.getNotificationBuyers({ search, page, limit });
      return ApiResponse.success(res, 'SMS credit buyers retrieved successfully.', result);
    } catch (error) {
      next(error);
    }
  }

  static async getNotificationBuyerLedger(req, res, next) {
    try {
      const schoolId = parseInt(req.params.schoolId, 10);
      if (isNaN(schoolId)) {
        return ApiResponse.error(res, 'Valid school ID is required.', null, 400);
      }
      const ledger = await SaasAdminModel.getNotificationBuyerLedger(schoolId);
      return ApiResponse.success(res, 'SMS wallet ledger retrieved successfully.', ledger);
    } catch (error) {
      next(error);
    }
  }

  static async approveAddonOrder(req, res, next) {
    try {
      const orderId = parseInt(req.params.orderId || req.params.id, 10);
      if (isNaN(orderId) || orderId <= 0) {
        return ApiResponse.error(res, 'Valid order ID is required.', null, 400);
      }
      const { verification_notes, verificationNotes, notes } = req.body || {};
      const result = await SaasAdminModel.approveAddonOrder(orderId, {
        verifiedBy: req.saasAdmin?.id || null,
        verificationNotes: verification_notes || verificationNotes || notes || 'Verified and approved by Super Admin',
      });
      return ApiResponse.success(res, 'Offline add-on order approved and fulfilled successfully.', result);
    } catch (error) {
      if (error.statusCode) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async rejectAddonOrder(req, res, next) {
    try {
      const orderId = parseInt(req.params.orderId || req.params.id, 10);
      if (isNaN(orderId) || orderId <= 0) {
        return ApiResponse.error(res, 'Valid order ID is required.', null, 400);
      }
      const { rejection_reason, rejectionReason, reason, notes } = req.body || {};
      await SaasAdminModel.rejectAddonOrder(orderId, {
        verifiedBy: req.saasAdmin?.id || null,
        rejectionReason: rejection_reason || rejectionReason || reason || notes || 'Rejected by Super Admin',
      });
      return ApiResponse.success(res, 'Offline add-on order rejected.', null);
    } catch (error) {
      if (error.statusCode) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async getEmailCredentials(req, res, next) {
    try {
      const credentials = await EmailCredentialModel.getAll();
      return ApiResponse.success(
        res,
        'Email provider credentials retrieved successfully.',
        credentials
      );
    } catch (error) {
      next(error);
    }
  }

  static async saveEmailCredentials(req, res, next) {
    try {
      const body = req.body || {};
      const saved = await EmailCredentialModel.save(body);
      const label = EmailCredentialModel.getProviderLabel(saved.provider);
      return ApiResponse.created(
        res,
        `${label} credentials saved successfully.`,
        saved
      );
    } catch (error) {
      if (error.statusCode === 400) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  static async updateEmailCredentials(req, res, next) {
    try {
      const body = req.body || {};
      const id = req.params?.id || body.id || req.query?.id || null;
      if (!id) {
        const saved = await EmailCredentialModel.save(body);
        return ApiResponse.success(res, 'Email credentials updated successfully.', saved);
      }

      const updated = await EmailCredentialModel.update(id, body);
      if (!updated) {
        return ApiResponse.notFound(res, 'Email credential configuration not found.');
      }

      const label = EmailCredentialModel.getProviderLabel(updated.provider);
      return ApiResponse.success(
        res,
        `${label} credentials updated successfully.`,
        updated
      );
    } catch (error) {
      if (error.statusCode === 400) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  static async setDefaultEmailProvider(req, res, next) {
    try {
      const body = req.body || {};
      const id = req.params?.id || body.id || req.query?.id;
      if (!id) {
        return ApiResponse.error(res, 'Credential ID is required.', null, 400);
      }

      const updated = await EmailCredentialModel.setDefault(id);
      if (!updated) {
        return ApiResponse.notFound(res, 'Email credential configuration not found.');
      }

      const label = EmailCredentialModel.getProviderLabel(updated.provider);
      return ApiResponse.success(
        res,
        `${label} is now set as the active OTP & email delivery provider.`,
        updated
      );
    } catch (error) {
      next(error);
    }
  }

  static async setActiveEmailProvider(req, res, next) {
    try {
      const { provider } = req.body || {};
      const updated = await EmailCredentialModel.setActiveProviderByType(provider);
      const label = EmailCredentialModel.getProviderLabel(updated.provider);
      return ApiResponse.success(
        res,
        `${label} is now active for all OTP & system email delivery.`,
        updated
      );
    } catch (error) {
      if (error.statusCode === 400) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  static async toggleEmailCredentialStatus(req, res, next) {
    try {
      const body = req.body || {};
      const id = req.params?.id || body.id || req.query?.id;
      const { status } = body;

      if (!id) {
        return ApiResponse.error(res, 'Credential ID is required.', null, 400);
      }
      if (status === undefined || (Number(status) !== 1 && Number(status) !== 2)) {
        return ApiResponse.error(res, 'Status must be 1 (active) or 2 (inactive).', null, 400);
      }

      const updated = await EmailCredentialModel.toggleStatus(id, status);
      if (!updated) {
        return ApiResponse.notFound(res, 'Email credential configuration not found.');
      }

      const label = EmailCredentialModel.getProviderLabel(updated.provider);
      return ApiResponse.success(
        res,
        `${label} status updated to ${Number(status) === 1 ? 'Active' : 'Inactive'}.`,
        updated
      );
    } catch (error) {
      next(error);
    }
  }

  static async deleteEmailCredentials(req, res, next) {
    try {
      const body = req.body || {};
      const id = req.params?.id || body.id || req.query?.id;
      if (!id) {
        return ApiResponse.error(res, 'Credential ID is required.', null, 400);
      }

      const deleted = await EmailCredentialModel.delete(id);
      if (!deleted) {
        return ApiResponse.notFound(res, 'Email credential configuration not found.');
      }

      return ApiResponse.success(res, 'Email credentials deleted successfully.', null);
    } catch (error) {
      next(error);
    }
  }

  static async sendTestEmail(req, res, next) {
    try {
      const body = req.body || {};
      const toEmail = body.to_email || body.toEmail || body.email;
      const credentialId = body.credential_id || body.credentialId || body.id || null;

      const result = await EmailService.sendTestEmail({
        toEmail,
        credentialId,
      });

      const label = EmailCredentialModel.getProviderLabel(result.provider);
      return ApiResponse.success(
        res,
        `Test email sent successfully to ${toEmail} via ${label}.`,
        result
      );
    } catch (error) {
      if (error.statusCode === 400) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  // ========================================================
  // 12. SETTINGS — PLATFORM FOOTER CONFIGURATION
  // ========================================================
  static async getFooterSetting(req, res, next) {
    try {
      const setting = await FooterSettingModel.getCurrent();
      return ApiResponse.success(res, 'Footer setting retrieved successfully.', setting);
    } catch (error) {
      next(error);
    }
  }

  static async updateFooterSetting(req, res, next) {
    try {
      const body = req.body || {};
      const footer_text = body.footer_text !== undefined ? body.footer_text : body.footerText;

      const updated = await FooterSettingModel.upsert({
        footer_text,
        updated_by: req.saasAdmin?.id || null,
      });

      return ApiResponse.success(res, 'Footer setting updated successfully.', updated);
    } catch (error) {
      if (error.statusCode === 400) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  // ========================================================
  // 13. SETTINGS — PLATFORM GST & TAX CONFIGURATION
  // ========================================================
  static async getGstSetting(req, res, next) {
    try {
      const setting = await GstSettingModel.getCurrent();
      return ApiResponse.success(res, 'GST setting retrieved successfully.', setting);
    } catch (error) {
      next(error);
    }
  }

  static async updateGstSetting(req, res, next) {
    try {
      const updated = await GstSettingModel.upsert(req.body || {}, req.saasAdmin?.id || null);
      return ApiResponse.success(res, 'GST setting updated successfully.', updated);
    } catch (error) {
      if (error.statusCode === 400) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  static async getCountries(req, res, next) {
    try {
      const countries = await SaasModel.getCountries();
      return ApiResponse.success(res, 'Countries fetched successfully.', countries);
    } catch (error) {
      next(error);
    }
  }

  static async getStates(req, res, next) {
    try {
      const { countryId } = req.params;
      const states = await SaasModel.getStates(countryId);
      return ApiResponse.success(res, 'States fetched successfully.', states);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = SaasAdminController;
