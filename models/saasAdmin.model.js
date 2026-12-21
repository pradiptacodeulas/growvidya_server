const { pool } = require('../config/db.config');
const SubscriptionItemModel = require('./subscriptionItem.model');
const SaasRoleModel = require('./saasRole.model');
const CouponModel = require('./coupon.model');
const NotificationRecordModel = require('./notificationRecord.model');
const FileStorageLedgerModel = require('./fileStorageLedger.model');
const SubscriptionSchemaModel = require('./subscriptionSchema.model');
const SubscriptionFulfillmentService = require('../services/subscriptionFulfillment.service');
const StorageQuotaService = require('../services/storageQuota.service');
const { parsePagination, buildPagination } = require('../utils/pagination.util');
const {
  BILLING_CYCLES,
  getBillingCycleMeta,
  getCycleMeta,
  getActiveBillingCycles,
  addCycleDuration,
  getTodayIST,
  parseDateParts,
  formatDateParts,
} = require('../constants/subscriptionModules.constant');

function normalizeSubDateStr(val) {
  if (!val) return null;
  return formatDateParts(parseDateParts(val));
}

function enrichSubscriptionRow(sub, todayStr) {
  if (!sub) return null;
  const endDateStr = normalizeSubDateStr(sub.end_date);
  const rawStatus = String(sub.status || '').toLowerCase();
  const effectiveStatus =
    (rawStatus === 'active' || rawStatus === 'trial') && endDateStr && endDateStr < todayStr
      ? 'expired'
      : sub.status;
  const effectiveCycle = sub.snapshot_billing_cycle || sub.billing_cycle || '';
  const isTrialCycle = String(effectiveCycle).toLowerCase() === 'trial' || effectiveStatus === 'trial';
  return {
    ...sub,
    status: effectiveStatus,
    billing_cycle: effectiveCycle,
    tier_rank: isTrialCycle ? 0 : (Number(sub.snapshot_tier_rank ?? sub.tier_rank) || 1),
    cycle_meta: getBillingCycleMeta(effectiveCycle, sub.free_trial_days),
  };
}

function normalizePlanItems(items = []) {
  return (Array.isArray(items) ? items : []).filter(
    (it) => it && it.item_name && String(it.item_name).trim()
  );
}

function enrichPackageRow(pkg) {
  if (!pkg) return null;
  const featuresMap = {};

  if (pkg.features_json) {
    let parsed = pkg.features_json;
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed);
      } catch (_) {
        parsed = null;
      }
    }
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (k && Boolean(v)) featuresMap[String(k).toLowerCase()] = true;
      }
    }
  }

  for (const it of pkg.items || []) {
    if (it?.item_code && Number(it.status) === 1) {
      featuresMap[String(it.item_code).trim().toLowerCase()] = true;
    }
  }

  const sellingPrice = parseFloat(pkg.price) || 0;
  const rawOriginal =
    pkg.original_price !== null && pkg.original_price !== undefined && pkg.original_price !== ''
      ? parseFloat(pkg.original_price)
      : null;
  const validOriginal =
    rawOriginal !== null && !isNaN(rawOriginal) && rawOriginal > sellingPrice
      ? Number(rawOriginal.toFixed(2))
      : null;

  const isTrialCycle = String(pkg.billing_cycle || '').toLowerCase() === 'trial';
  pkg.original_price = isTrialCycle ? null : validOriginal;
  pkg.discount_amount = !isTrialCycle && validOriginal ? Number((validOriginal - sellingPrice).toFixed(2)) : 0;
  pkg.discount_percent = !isTrialCycle && validOriginal
    ? Math.round(((validOriginal - sellingPrice) / validOriginal) * 100)
    : 0;
  pkg.tier_rank = isTrialCycle ? 0 : (Number(pkg.tier_rank) || 1);
  pkg.included_storage_gb = Math.max(0, parseInt(pkg.included_storage_gb, 10) || 0);
  pkg.included_sms_credits = Math.max(0, parseInt(pkg.included_sms_credits, 10) || 0);
  pkg.is_popular = Number(pkg.is_popular) === 1 ? 1 : 0;
  pkg.max_students = Number(pkg.max_students) || 0;
  pkg.max_teachers = 0;
  pkg.max_branches = 0;
  pkg.features = featuresMap;
  pkg.cycle_meta = getBillingCycleMeta(pkg.billing_cycle, pkg.free_trial_days);
  return pkg;
}

class SaasAdminModel {
  // ========================================================
  // 1. AUTHENTICATION & ADMIN USERS
  // ========================================================
  static async findByEmail(email) {
    const [rows] = await pool.query(
      `SELECT 
        sau.*, 
        sau.gender AS gender_id, 
        gm.gender AS gender_name,
        sr.status AS role_status,
        COALESCE(sr.role_name, IF(sau.role = 'superadmin', 'Super Admin', 'Sub Admin')) AS role_name
      FROM saas_admin_users sau 
      LEFT JOIN gender_master gm ON sau.gender = gm.id 
      LEFT JOIN saas_roles sr ON sau.role_id = sr.id
      WHERE sau.email = ? AND sau.status != 4
      LIMIT 1`,
      [email.toLowerCase().trim()]
    );
    if (rows.length === 0) return null;
    const user = rows[0];
    user.permissions = await SaasRoleModel.resolveEffectivePermissions(user);
    return user;
  }

  static async findById(id) {
    const [rows] = await pool.query(
      `SELECT 
        sau.id, 
        sau.first_name, 
        sau.last_name, 
        sau.gender, 
        sau.gender AS gender_id, 
        gm.gender AS gender_name, 
        sau.profile_image, 
        sau.phone_number, 
        sau.email, 
        sau.role, 
        sau.role_id,
        COALESCE(sr.role_name, IF(sau.role = 'superadmin', 'Super Admin', 'Sub Admin')) AS role_name,
        sau.status, 
        sau.created_at, 
        sau.updated_at 
      FROM saas_admin_users sau 
      LEFT JOIN gender_master gm ON sau.gender = gm.id 
      LEFT JOIN saas_roles sr ON sau.role_id = sr.id
      WHERE sau.id = ? AND sau.status != 4
      LIMIT 1`,
      [id]
    );
    if (rows.length === 0) return null;
    const user = rows[0];
    user.permissions = await SaasRoleModel.resolveEffectivePermissions(user);
    return user;
  }

  static async getGenders() {
    const [rows] = await pool.query(
      'SELECT id, gender, gender AS name FROM gender_master ORDER BY id ASC'
    );
    return rows;
  }

  static async updateProfile(id, { first_name, last_name, gender, gender_id, profile_image, phone_number, email, name }) {
    const updates = [];
    const params = [];

    let fName = first_name;
    let lName = last_name;
    if (fName === undefined && lName === undefined && name !== undefined) {
      const parts = String(name).trim().split(/\s+/);
      fName = parts[0] || '';
      lName = parts.slice(1).join(' ') || '';
    }

    if (fName !== undefined) {
      updates.push('first_name = ?');
      params.push(fName ? String(fName).trim() : null);
    }

    if (lName !== undefined) {
      updates.push('last_name = ?');
      params.push(lName ? String(lName).trim() : null);
    }

    const genderInput = gender_id !== undefined ? gender_id : gender;
    if (genderInput !== undefined) {
      let resolvedGenderId = null;
      if (genderInput !== null && String(genderInput).trim() !== '') {
        const rawStr = String(genderInput).trim();
        if (/^\d+$/.test(rawStr)) {
          const [gmRows] = await pool.query('SELECT id, gender FROM gender_master WHERE id = ? LIMIT 1', [Number(rawStr)]);
          if (gmRows.length === 0) {
            const err = new Error(`Invalid gender ID '${genderInput}'. Please provide a valid ID from gender_master.`);
            err.statusCode = 400;
            throw err;
          }
          resolvedGenderId = gmRows[0].id;
        } else {
          const [gmRows] = await pool.query(
            'SELECT id, gender FROM gender_master WHERE LOWER(gender) = LOWER(?) OR (LOWER(?) = "other" AND LOWER(gender) = "others") LIMIT 1',
            [rawStr, rawStr]
          );
          if (gmRows.length === 0) {
            const err = new Error(`Invalid gender '${genderInput}'. Please provide a valid gender ID or name from gender_master.`);
            err.statusCode = 400;
            throw err;
          }
          resolvedGenderId = gmRows[0].id;
        }
      }
      updates.push('gender = ?');
      params.push(resolvedGenderId);
    }

    if (profile_image !== undefined) {
      let imagePath = profile_image;
      if (imagePath && imagePath.startsWith('data:')) {
        const { saveBase64File } = require('../utils/file.util');
        imagePath = await saveBase64File(imagePath, 'admin/profile_pic', 'SaasAdmin', {
          skipQuotaCheck: true,
        });
      }
      updates.push('profile_image = ?');
      params.push(imagePath || null);
    }

    if (phone_number !== undefined) {
      updates.push('phone_number = ?');
      params.push(phone_number ? String(phone_number).trim() : null);
    }

    if (email !== undefined && email.trim()) {
      updates.push('email = ?');
      params.push(String(email).toLowerCase().trim());
    }

    if (updates.length === 0) return false;

    params.push(id);
    const query = `UPDATE saas_admin_users SET ${updates.join(', ')}, updated_at = NOW() WHERE id = ?`;
    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  // ========================================================
  // 2. DASHBOARD & ANALYTICS (Zero Double-Counting!)
  // ========================================================
  static async getDashboardStats() {
    const todayStr = getTodayIST();
    const [
      [schoolRows],
      [subRows],
      [planRows],
      [couponRows],
      [storageRows],
      [machineRows],
      [rfidRows],
      [bankRows],
      [storageOrderRows],
      [machineOrderRows],
      [rfidOrderRows],
      [notifCreditRows],
      [ticketSummaryRows],
      [planDistRows],
      [monthlySubRows],
      [monthlyStorageRows],
      [monthlyMachineRows],
      [monthlyRfidRows],
      [monthlyNotifRows],
      [monthlySchoolRows],
      [recentSchools],
      [pendingSubs],
      [recentTickets],
    ] = await Promise.all([
      pool.query(`
        SELECT 
          COUNT(*) AS total_schools,
          COALESCE(SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END), 0) AS active_schools,
          COALESCE(SUM(CASE WHEN status = 2 THEN 1 ELSE 0 END), 0) AS inactive_schools,
          COALESCE(SUM(CASE WHEN YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) THEN 1 ELSE 0 END), 0) AS this_month_schools
        FROM school_master
        WHERE status IN (1, 2)
      `),

      // Software subscription revenue uses plan_amount when linked to payment_order_id so bundled add-ons are NEVER double-counted!
      pool.query(
        `
        SELECT 
          COUNT(*) AS total_subscriptions,
          COALESCE(SUM(CASE WHEN status = 'active' AND DATE(end_date) >= ? THEN 1 ELSE 0 END), 0) AS active_subscriptions,
          COALESCE(SUM(CASE WHEN status = 'trial' AND DATE(end_date) >= ? THEN 1 ELSE 0 END), 0) AS trial_subscriptions,
          COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_subscriptions,
          COALESCE(SUM(CASE WHEN status = 'expired' OR (status IN ('active', 'trial') AND DATE(end_date) < ?) THEN 1 ELSE 0 END), 0) AS expired_subscriptions,
          COALESCE(SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END), 0) AS suspended_subscriptions,
          COALESCE(SUM(CASE WHEN payment_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_payments,
          COALESCE(SUM(CASE WHEN payment_status = 'completed' THEN (CASE WHEN payment_order_id IS NOT NULL THEN plan_amount ELSE amount_paid END) ELSE 0 END), 0) AS total_revenue,
          COALESCE(SUM(CASE WHEN payment_status = 'completed' AND YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) THEN (CASE WHEN payment_order_id IS NOT NULL THEN plan_amount ELSE amount_paid END) ELSE 0 END), 0) AS this_month_revenue,
          COALESCE(SUM(CASE WHEN payment_status = 'completed' THEN discount_amount ELSE 0 END), 0) AS total_discount
        FROM school_subscriptions
      `,
        [todayStr, todayStr, todayStr]
      ),

      pool.query(`
        SELECT COUNT(*) AS total_packages, COALESCE(SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END), 0) AS active_packages
        FROM subscription_plans
        WHERE status IN (1, 2)
      `),

      pool.query(`
        SELECT 
          COUNT(*) AS total_coupons,
          COALESCE(SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END), 0) AS active_coupons,
          COALESCE(SUM(used_count), 0) AS total_usages
        FROM coupons
        WHERE status IN (1, 2)
      `),

      pool.query(`
        SELECT COUNT(*) AS total_storage, COALESCE(SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END), 0) AS active_storage
        FROM storage_master
        WHERE status IN (1, 2)
      `),

      pool.query(`
        SELECT COUNT(*) AS total_machines, COALESCE(SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END), 0) AS active_machines
        FROM attendance_machine_master
        WHERE status IN (1, 2)
      `),

      pool.query(`
        SELECT COUNT(*) AS total_rfid, COALESCE(SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END), 0) AS active_rfid
        FROM rfid_card_master
        WHERE status IN (1, 2)
      `),

      pool.query(`
        SELECT COUNT(*) AS total_banks, COALESCE(SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END), 0) AS active_banks
        FROM bank_account_master
        WHERE status IN (1, 2)
      `),

      pool.query(`
        SELECT
          COUNT(*) AS total_orders,
          COALESCE(SUM(quantity), 0) AS total_quantity,
          COALESCE(SUM(CASE WHEN order_status NOT IN ('cancelled', 'pending') THEN total_amount ELSE 0 END), 0) AS total_revenue,
          COALESCE(SUM(CASE WHEN order_status NOT IN ('cancelled', 'pending') AND YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) THEN total_amount ELSE 0 END), 0) AS this_month_revenue,
          COALESCE(SUM(CASE WHEN order_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
          COALESCE(SUM(CASE WHEN order_status = 'active' THEN 1 ELSE 0 END), 0) AS active_count,
          COALESCE(SUM(CASE WHEN order_status = 'expired' THEN 1 ELSE 0 END), 0) AS expired_count,
          COALESCE(SUM(CASE WHEN order_status = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_count
        FROM school_storage_orders
      `),

      pool.query(`
        SELECT
          COUNT(*) AS total_orders,
          COALESCE(SUM(quantity), 0) AS total_quantity,
          COALESCE(SUM(CASE WHEN order_status NOT IN ('cancelled', 'pending') THEN total_amount ELSE 0 END), 0) AS total_revenue,
          COALESCE(SUM(CASE WHEN order_status NOT IN ('cancelled', 'pending') AND YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) THEN total_amount ELSE 0 END), 0) AS this_month_revenue,
          COALESCE(SUM(CASE WHEN order_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
          COALESCE(SUM(CASE WHEN order_status = 'approved' THEN 1 ELSE 0 END), 0) AS approved_count,
          COALESCE(SUM(CASE WHEN order_status = 'dispatched' THEN 1 ELSE 0 END), 0) AS dispatched_count,
          COALESCE(SUM(CASE WHEN order_status = 'delivered' THEN 1 ELSE 0 END), 0) AS delivered_count,
          COALESCE(SUM(CASE WHEN order_status = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_count
        FROM school_attendance_machines
      `),

      pool.query(`
        SELECT
          COUNT(*) AS total_orders,
          COALESCE(SUM(quantity), 0) AS total_quantity,
          COALESCE(SUM(CASE WHEN order_status NOT IN ('cancelled', 'pending') THEN total_amount ELSE 0 END), 0) AS total_revenue,
          COALESCE(SUM(CASE WHEN order_status NOT IN ('cancelled', 'pending') AND YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) THEN total_amount ELSE 0 END), 0) AS this_month_revenue,
          COALESCE(SUM(CASE WHEN order_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
          COALESCE(SUM(CASE WHEN order_status = 'approved' THEN 1 ELSE 0 END), 0) AS approved_count,
          COALESCE(SUM(CASE WHEN order_status = 'dispatched' THEN 1 ELSE 0 END), 0) AS dispatched_count,
          COALESCE(SUM(CASE WHEN order_status = 'delivered' THEN 1 ELSE 0 END), 0) AS delivered_count,
          COALESCE(SUM(CASE WHEN order_status = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_count
        FROM school_rfid_orders
      `),

      pool.query(`
        SELECT
          COUNT(CASE WHEN entry_type = 'credit' AND (unit_price > 0 OR total_amount > 0) THEN 1 END) AS total_orders,
          COALESCE(SUM(CASE WHEN entry_type = 'credit' AND (unit_price > 0 OR total_amount > 0) THEN units ELSE 0 END), 0) AS total_quantity,
          COALESCE(SUM(CASE WHEN entry_type = 'credit' THEN total_amount ELSE 0 END), 0) AS total_revenue,
          COALESCE(SUM(CASE WHEN entry_type = 'credit' AND YEAR(created_at) = YEAR(CURDATE()) AND MONTH(created_at) = MONTH(CURDATE()) THEN total_amount ELSE 0 END), 0) AS this_month_revenue
        FROM school_notification_ledger
        WHERE LOWER(channel) = 'sms'
      `),

      pool.query(`
        SELECT
          COUNT(*) AS total_tickets,
          COALESCE(SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END), 0) AS open_tickets,
          COALESCE(SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END), 0) AS in_progress_tickets,
          COALESCE(SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END), 0) AS resolved_tickets,
          COALESCE(SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END), 0) AS closed_tickets,
          COALESCE(SUM(CASE WHEN status IN ('open', 'in_progress') AND priority IN ('urgent', 'high') THEN 1 ELSE 0 END), 0) AS urgent_open_tickets,
          COALESCE(SUM(CASE WHEN priority = 'urgent' THEN 1 ELSE 0 END), 0) AS priority_urgent,
          COALESCE(SUM(CASE WHEN priority = 'high' THEN 1 ELSE 0 END), 0) AS priority_high,
          COALESCE(SUM(CASE WHEN priority = 'medium' THEN 1 ELSE 0 END), 0) AS priority_medium,
          COALESCE(SUM(CASE WHEN priority = 'low' THEN 1 ELSE 0 END), 0) AS priority_low
        FROM support_tickets
      `),

      pool.query(
        `
        SELECT
          sp.id,
          sp.plan_name,
          sp.plan_code,
          sp.billing_cycle,
          sp.tier_rank,
          sp.price,
          COUNT(ss.id) AS total_subscribers,
          COALESCE(SUM(CASE WHEN ss.status = 'active' AND DATE(ss.end_date) >= ? THEN 1 ELSE 0 END), 0) AS active_subscribers,
          COALESCE(SUM(CASE WHEN ss.payment_status = 'completed' THEN (CASE WHEN ss.payment_order_id IS NOT NULL THEN ss.plan_amount ELSE ss.amount_paid END) ELSE 0 END), 0) AS total_revenue
        FROM subscription_plans sp
        LEFT JOIN school_subscriptions ss ON ss.plan_id = sp.id AND ss.status != 'rejected'
        WHERE sp.status IN (1, 2)
        GROUP BY sp.id, sp.plan_name, sp.plan_code, sp.billing_cycle, sp.tier_rank, sp.price
        ORDER BY total_revenue DESC, total_subscribers DESC, sp.id ASC
      `,
        [todayStr]
      ),

      pool.query(`
        SELECT
          DATE_FORMAT(created_at, '%Y-%m') AS ym,
          COUNT(*) AS sub_count,
          COALESCE(SUM(CASE WHEN payment_status = 'completed' THEN (CASE WHEN payment_order_id IS NOT NULL THEN plan_amount ELSE amount_paid END) ELSE 0 END), 0) AS revenue
        FROM school_subscriptions
        WHERE created_at >= DATE_SUB(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL 5 MONTH)
        GROUP BY DATE_FORMAT(created_at, '%Y-%m')
      `),

      pool.query(`
        SELECT
          DATE_FORMAT(created_at, '%Y-%m') AS ym,
          COALESCE(SUM(CASE WHEN order_status NOT IN ('cancelled', 'pending') THEN total_amount ELSE 0 END), 0) AS revenue
        FROM school_storage_orders
        WHERE created_at >= DATE_SUB(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL 5 MONTH)
        GROUP BY DATE_FORMAT(created_at, '%Y-%m')
      `),

      pool.query(`
        SELECT
          DATE_FORMAT(created_at, '%Y-%m') AS ym,
          COALESCE(SUM(CASE WHEN order_status NOT IN ('cancelled', 'pending') THEN total_amount ELSE 0 END), 0) AS revenue
        FROM school_attendance_machines
        WHERE created_at >= DATE_SUB(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL 5 MONTH)
        GROUP BY DATE_FORMAT(created_at, '%Y-%m')
      `),

      pool.query(`
        SELECT
          DATE_FORMAT(created_at, '%Y-%m') AS ym,
          COALESCE(SUM(CASE WHEN order_status NOT IN ('cancelled', 'pending') THEN total_amount ELSE 0 END), 0) AS revenue
        FROM school_rfid_orders
        WHERE created_at >= DATE_SUB(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL 5 MONTH)
        GROUP BY DATE_FORMAT(created_at, '%Y-%m')
      `),

      pool.query(`
        SELECT
          DATE_FORMAT(created_at, '%Y-%m') AS ym,
          COALESCE(SUM(CASE WHEN entry_type = 'credit' THEN total_amount ELSE 0 END), 0) AS revenue
        FROM school_notification_ledger
        WHERE LOWER(channel) = 'sms'
          AND created_at >= DATE_SUB(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL 5 MONTH)
        GROUP BY DATE_FORMAT(created_at, '%Y-%m')
      `),

      pool.query(`
        SELECT
          DATE_FORMAT(created_at, '%Y-%m') AS ym,
          COUNT(*) AS new_schools
        FROM school_master
        WHERE status IN (1, 2) AND created_at >= DATE_SUB(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL 5 MONTH)
        GROUP BY DATE_FORMAT(created_at, '%Y-%m')
      `),

      pool.query(
        `
        SELECT 
          s.id, s.school_name, s.school_code, s.email, s.phone_number, s.status, s.created_at,
          CASE
            WHEN ss.status IN ('active', 'trial') AND DATE(ss.end_date) < ? THEN 'expired'
            ELSE ss.status
          END AS subscription_status,
          ss.payment_status, sp.plan_name
        FROM school_master s
        LEFT JOIN school_subscriptions ss ON ss.id = (
          SELECT id FROM school_subscriptions
          WHERE school_id = s.id AND status NOT IN ('rejected', 'superseded')
          ORDER BY FIELD(status, 'active', 'trial', 'suspended', 'expired', 'pending'), id DESC
          LIMIT 1
        )
        LEFT JOIN subscription_plans sp ON ss.plan_id = sp.id
        WHERE s.status IN (1, 2)
        ORDER BY s.id DESC
        LIMIT 5
      `,
        [todayStr]
      ),

      pool.query(`
        SELECT 
          ss.*, s.school_name, s.school_code, s.email AS school_email, sp.plan_name, sp.price AS plan_price
        FROM school_subscriptions ss
        JOIN school_master s ON ss.school_id = s.id
        LEFT JOIN subscription_plans sp ON ss.plan_id = sp.id
        WHERE ss.status = 'pending'
        ORDER BY ss.id DESC
        LIMIT 5
      `),

      pool.query(`
        SELECT
          st.id,
          st.ticket_number,
          st.subject,
          st.category,
          st.priority,
          st.status,
          st.created_at,
          s.school_name,
          s.school_code
        FROM support_tickets st
        LEFT JOIN school_master s ON st.school_id = s.id
        ORDER BY
          CASE WHEN st.status IN ('open', 'in_progress') THEN 0 ELSE 1 END ASC,
          st.id DESC
        LIMIT 5
      `),
    ]);

    const subscriptionRevenue = parseFloat(subRows[0]?.total_revenue || 0);
    const thisMonthSubscriptionRevenue = parseFloat(subRows[0]?.this_month_revenue || 0);
    const storageRevenue = parseFloat(storageOrderRows[0]?.total_revenue || 0);
    const thisMonthStorageRevenue = parseFloat(storageOrderRows[0]?.this_month_revenue || 0);
    const machineRevenue = parseFloat(machineOrderRows[0]?.total_revenue || 0);
    const thisMonthMachineRevenue = parseFloat(machineOrderRows[0]?.this_month_revenue || 0);
    const rfidRevenue = parseFloat(rfidOrderRows[0]?.total_revenue || 0);
    const thisMonthRfidRevenue = parseFloat(rfidOrderRows[0]?.this_month_revenue || 0);
    const notificationRevenue = parseFloat(notifCreditRows[0]?.total_revenue || 0);
    const thisMonthNotificationRevenue = parseFloat(notifCreditRows[0]?.this_month_revenue || 0);

    const addonRevenue = storageRevenue + machineRevenue + rfidRevenue + notificationRevenue;
    const totalPlatformRevenue = subscriptionRevenue + addonRevenue;
    const thisMonthPlatformRevenue =
      thisMonthSubscriptionRevenue +
      thisMonthStorageRevenue +
      thisMonthMachineRevenue +
      thisMonthRfidRevenue +
      thisMonthNotificationRevenue;

    const subByMonth = new Map(monthlySubRows.map((r) => [r.ym, r]));
    const storageByMonth = new Map(monthlyStorageRows.map((r) => [r.ym, r]));
    const machineByMonth = new Map(monthlyMachineRows.map((r) => [r.ym, r]));
    const rfidByMonth = new Map(monthlyRfidRows.map((r) => [r.ym, r]));
    const notifByMonth = new Map(monthlyNotifRows.map((r) => [r.ym, r]));
    const schoolByMonth = new Map(monthlySchoolRows.map((r) => [r.ym, r]));

    const monthlyTrends = [];
    const now = new Date();
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const label = d.toLocaleDateString('en-IN', { month: 'short', year: '2-digit' });

      const subRev = parseFloat(subByMonth.get(ym)?.revenue || 0);
      const storRev = parseFloat(storageByMonth.get(ym)?.revenue || 0);
      const machRev = parseFloat(machineByMonth.get(ym)?.revenue || 0);
      const rfidRev = parseFloat(rfidByMonth.get(ym)?.revenue || 0);
      const notRev = parseFloat(notifByMonth.get(ym)?.revenue || 0);
      const addRev = storRev + machRev + rfidRev + notRev;

      monthlyTrends.push({
        monthKey: ym,
        label,
        subscriptionRevenue: subRev,
        addonRevenue: addRev,
        totalRevenue: subRev + addRev,
        newSchools: Number(schoolByMonth.get(ym)?.new_schools || 0),
        newSubscriptions: Number(subByMonth.get(ym)?.sub_count || 0),
      });
    }

    const b2StorageOverview = await FileStorageLedgerModel.getAdminStorageOverview();

    return {
      cloudStorage: b2StorageOverview,
      schools: {
        total: Number(schoolRows[0]?.total_schools || 0),
        active: Number(schoolRows[0]?.active_schools || 0),
        inactive: Number(schoolRows[0]?.inactive_schools || 0),
        thisMonth: Number(schoolRows[0]?.this_month_schools || 0),
      },
      subscriptions: {
        total: Number(subRows[0]?.total_subscriptions || 0),
        active: Number(subRows[0]?.active_subscriptions || 0),
        trial: Number(subRows[0]?.trial_subscriptions || 0),
        pending: Number(subRows[0]?.pending_subscriptions || 0),
        expired: Number(subRows[0]?.expired_subscriptions || 0),
        suspended: Number(subRows[0]?.suspended_subscriptions || 0),
        pendingPayments: Number(subRows[0]?.pending_payments || 0),
        totalRevenue: subscriptionRevenue,
        thisMonthRevenue: thisMonthSubscriptionRevenue,
        totalDiscount: parseFloat(subRows[0]?.total_discount || 0),
      },
      revenueSummary: {
        totalPlatformRevenue,
        thisMonthPlatformRevenue,
        subscriptionRevenue,
        addonRevenue,
        storageRevenue,
        machineRevenue,
        rfidRevenue,
        notificationRevenue,
      },
      addonBuyers: {
        storage: {
          totalOrders: Number(storageOrderRows[0]?.total_orders || 0),
          totalQuantity: Number(storageOrderRows[0]?.total_quantity || 0),
          totalRevenue: storageRevenue,
          pendingCount: Number(storageOrderRows[0]?.pending_count || 0),
          activeCount: Number(storageOrderRows[0]?.active_count || 0),
          expiredCount: Number(storageOrderRows[0]?.expired_count || 0),
          cancelledCount: Number(storageOrderRows[0]?.cancelled_count || 0),
        },
        attendanceMachines: {
          totalOrders: Number(machineOrderRows[0]?.total_orders || 0),
          totalQuantity: Number(machineOrderRows[0]?.total_quantity || 0),
          totalRevenue: machineRevenue,
          pendingCount: Number(machineOrderRows[0]?.pending_count || 0),
          approvedCount: Number(machineOrderRows[0]?.approved_count || 0),
          dispatchedCount: Number(machineOrderRows[0]?.dispatched_count || 0),
          deliveredCount: Number(machineOrderRows[0]?.delivered_count || 0),
          cancelledCount: Number(machineOrderRows[0]?.cancelled_count || 0),
        },
        rfidCards: {
          totalOrders: Number(rfidOrderRows[0]?.total_orders || 0),
          totalQuantity: Number(rfidOrderRows[0]?.total_quantity || 0),
          totalRevenue: rfidRevenue,
          pendingCount: Number(rfidOrderRows[0]?.pending_count || 0),
          approvedCount: Number(rfidOrderRows[0]?.approved_count || 0),
          dispatchedCount: Number(rfidOrderRows[0]?.dispatched_count || 0),
          deliveredCount: Number(rfidOrderRows[0]?.delivered_count || 0),
          cancelledCount: Number(rfidOrderRows[0]?.cancelled_count || 0),
        },
        notifications: {
          totalOrders: Number(notifCreditRows[0]?.total_orders || 0),
          totalQuantity: Number(notifCreditRows[0]?.total_quantity || 0),
          totalRevenue: notificationRevenue,
        },
      },
      supportTickets: {
        total: Number(ticketSummaryRows[0]?.total_tickets || 0),
        open: Number(ticketSummaryRows[0]?.open_tickets || 0),
        inProgress: Number(ticketSummaryRows[0]?.in_progress_tickets || 0),
        resolved: Number(ticketSummaryRows[0]?.resolved_tickets || 0),
        closed: Number(ticketSummaryRows[0]?.closed_tickets || 0),
        urgentOpen: Number(ticketSummaryRows[0]?.urgent_open_tickets || 0),
        priorities: {
          urgent: Number(ticketSummaryRows[0]?.priority_urgent || 0),
          high: Number(ticketSummaryRows[0]?.priority_high || 0),
          medium: Number(ticketSummaryRows[0]?.priority_medium || 0),
          low: Number(ticketSummaryRows[0]?.priority_low || 0),
        },
      },
      planDistribution: planDistRows.map((p) => ({
        id: p.id,
        plan_name: p.plan_name,
        plan_code: p.plan_code,
        billing_cycle: p.billing_cycle,
        tier_rank: Number(p.tier_rank) || 1,
        price: parseFloat(p.price || 0),
        total_subscribers: Number(p.total_subscribers || 0),
        active_subscribers: Number(p.active_subscribers || 0),
        total_revenue: parseFloat(p.total_revenue || 0),
      })),
      monthlyTrends,
      packages: {
        total: Number(planRows[0]?.total_packages || 0),
        active: Number(planRows[0]?.active_packages || 0),
      },
      coupons: {
        total: Number(couponRows[0]?.total_coupons || 0),
        active: Number(couponRows[0]?.active_coupons || 0),
        totalUsages: Number(couponRows[0]?.total_usages || 0),
      },
      storagePlans: {
        total: Number(storageRows[0]?.total_storage || 0),
        active: Number(storageRows[0]?.active_storage || 0),
      },
      attendanceMachines: {
        total: Number(machineRows[0]?.total_machines || 0),
        active: Number(machineRows[0]?.active_machines || 0),
      },
      rfidCards: {
        total: Number(rfidRows[0]?.total_rfid || 0),
        active: Number(rfidRows[0]?.active_rfid || 0),
      },
      bankAccounts: {
        total: Number(bankRows[0]?.total_banks || 0),
        active: Number(bankRows[0]?.active_banks || 0),
      },
      recentSchools,
      pendingSubscriptions: pendingSubs,
      recentTickets,
    };
  }

  // ========================================================
  // 3. SCHOOL MANAGEMENT
  // ========================================================
  static async getSchools({ search = '', status = '', subscriptionStatus = '', page = 1, limit = 10 } = {}) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit, 10) || 10);
    const offset = (pageNum - 1) * limitNum;
    const todayStr = getTodayIST();

    const whereConditions = ['s.status IN (1, 2)'];
    const params = [];

    if (status !== '' && status !== undefined && status !== 'all') {
      whereConditions.push('s.status = ?');
      params.push(parseInt(status, 10));
    }

    if (search && search.trim()) {
      const term = `%${search.trim()}%`;
      whereConditions.push('(s.school_name LIKE ? OR s.school_code LIKE ? OR s.email LIKE ? OR s.phone_number LIKE ?)');
      params.push(term, term, term, term);
    }

    if (subscriptionStatus && subscriptionStatus !== 'all') {
      whereConditions.push(
        "(CASE WHEN latest_sub.status IN ('active', 'trial') AND DATE(latest_sub.end_date) < ? THEN 'expired' ELSE latest_sub.status END) = ?"
      );
      params.push(todayStr, subscriptionStatus);
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    // Prioritize active/trial subscription over pending/rejected rows per school
    const prioritizedSubJoin = `
      LEFT JOIN school_subscriptions latest_sub ON latest_sub.id = (
        SELECT ss_inner.id
        FROM school_subscriptions ss_inner
        WHERE ss_inner.school_id = s.id
          AND ss_inner.status != 'superseded'
        ORDER BY FIELD(ss_inner.status, 'active', 'trial', 'suspended', 'expired', 'pending', 'rejected'), ss_inner.id DESC
        LIMIT 1
      )
    `;

    const countQuery = `
      SELECT COUNT(DISTINCT s.id) AS total
      FROM school_master s
      ${prioritizedSubJoin}
      ${whereClause}
    `;

    const selectQuery = `
      SELECT 
        s.*,
        latest_sub.id AS current_subscription_id,
        latest_sub.plan_id,
        CASE
          WHEN latest_sub.status IN ('active', 'trial') AND DATE(latest_sub.end_date) < ? THEN 'expired'
          ELSE latest_sub.status
        END AS subscription_status,
        latest_sub.payment_status,
        latest_sub.amount_paid,
        latest_sub.plan_amount,
        latest_sub.addons_amount,
        latest_sub.invoice_no,
        latest_sub.start_date AS subscription_start,
        latest_sub.end_date AS subscription_end,
        sp.plan_name,
        COALESCE(latest_sub.snapshot_billing_cycle, sp.billing_cycle) AS billing_cycle,
        COALESCE(latest_sub.snapshot_tier_rank, sp.tier_rank) AS tier_rank,
        (SELECT COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(sm.admission_number)), ''), CAST(sm.id AS CHAR))) FROM student_master sm WHERE sm.school_id = s.id AND sm.status != 4) AS student_count,
        (SELECT COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(sm.admission_number)), ''), CAST(sm.id AS CHAR))) FROM student_master sm WHERE sm.school_id = s.id AND sm.status = 1) AS active_students,
        (SELECT COUNT(*) FROM teacher_master tm WHERE tm.school_id = s.id AND tm.status != 4) AS teacher_count,
        (SELECT COUNT(*) FROM teacher_master tm WHERE tm.school_id = s.id AND tm.status = 1) AS active_teachers,
        (SELECT COUNT(*) FROM user_master um WHERE um.school_id = s.id AND COALESCE(um.admin_type, 2) != 1 AND um.status != 4) AS staff_count,
        (SELECT COUNT(*) FROM user_master um WHERE um.school_id = s.id AND COALESCE(um.admin_type, 2) != 1 AND um.status = 1) AS active_staff,
        (SELECT COUNT(*) FROM branch_master bm WHERE bm.school_id = s.id AND bm.status != 4) AS branch_count,
        (SELECT COUNT(*) FROM branch_master bm WHERE bm.school_id = s.id AND bm.status = 1) AS active_branches,
        (SELECT COALESCE(SUM(fsl.size_bytes), 0) FROM file_storage_ledger fsl WHERE fsl.school_id = s.id AND fsl.status = 1) AS used_storage_bytes
      FROM school_master s
      ${prioritizedSubJoin}
      LEFT JOIN subscription_plans sp ON latest_sub.plan_id = sp.id
      ${whereClause}
      ORDER BY s.id DESC
      LIMIT ? OFFSET ?
    `;

    await FileStorageLedgerModel.initTable();
    const [countRows] = await pool.query(countQuery, params);
    const total = countRows[0]?.total || 0;

    const queryParams = [todayStr, ...params, limitNum, offset];
    const [schools] = await pool.query(selectQuery, queryParams);

    const enrichedSchools = schools.map((s) => ({
      ...s,
      used_storage_bytes: Number(s.used_storage_bytes || 0),
      used_storage_formatted: FileStorageLedgerModel.formatBytes(s.used_storage_bytes || 0),
    }));

    return {
      schools: enrichedSchools,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    };
  }

  static async getSchoolById(id) {
    await Promise.all([SubscriptionSchemaModel.initTable(), FileStorageLedgerModel.initTable()]);
    const [rows] = await pool.query(
      `SELECT s.*,
              (SELECT COUNT(*) FROM student_master sm WHERE sm.school_id = s.id AND sm.status != 4) AS total_students,
              (SELECT COUNT(*) FROM student_master sm WHERE sm.school_id = s.id AND sm.status = 1) AS active_students,
              (SELECT COUNT(*) FROM teacher_master tm WHERE tm.school_id = s.id AND tm.status != 4) AS total_teachers,
              (SELECT COUNT(*) FROM teacher_master tm WHERE tm.school_id = s.id AND tm.status = 1) AS active_teachers,
              (SELECT COUNT(*) FROM user_master um WHERE um.school_id = s.id AND COALESCE(um.admin_type, 2) != 1 AND um.status != 4) AS total_staff,
              (SELECT COUNT(*) FROM user_master um WHERE um.school_id = s.id AND COALESCE(um.admin_type, 2) != 1 AND um.status = 1) AS active_staff,
              (SELECT COUNT(*) FROM class_master cm WHERE cm.school_id = s.id AND cm.status != 4) AS total_classes,
              (SELECT COUNT(*) FROM class_master cm WHERE cm.school_id = s.id AND cm.status = 1) AS active_classes,
              (SELECT COUNT(*) FROM branch_master bm WHERE bm.school_id = s.id AND bm.status != 4) AS total_branches,
              (SELECT COUNT(*) FROM branch_master bm WHERE bm.school_id = s.id AND bm.status = 1) AS active_branches
       FROM school_master s
       WHERE s.id = ? AND s.status IN (1, 2) LIMIT 1`,
      [id]
    );

    if (rows.length === 0) return null;
    const school = rows[0];
    school.storage_usage = await FileStorageLedgerModel.calculateSchoolStorage(id);

    const [adminRows] = await pool.query(
      'SELECT id, first_name, last_name, email, phone, status, date AS created_at, date FROM user_master WHERE school_id = ? AND admin_type = 1 AND status != 4 LIMIT 1',
      [id]
    );
    school.admin_user = adminRows[0] || null;

    const [branches] = await pool.query(
      'SELECT * FROM branch_master WHERE school_id = ? AND status != 4 ORDER BY id ASC',
      [id]
    );
    school.branches = branches;

    const [subs] = await pool.query(
      `SELECT ss.*, sp.plan_name, sp.plan_code, sp.price AS plan_price, sp.billing_cycle, sp.tier_rank, sp.free_trial_days,
              o.order_no, o.utr_number, o.bank_account_id,
              bam.bank_name AS company_bank_name, bam.account_title AS company_bank_title,
              bam.beneficiary_name AS company_bank_beneficiary, bam.account_number AS company_account_number,
              bam.ifsc_code AS company_ifsc_code,
              c.code AS coupon_code, c.discount_type AS coupon_discount_type,
              CONCAT_WS(' ', sau.first_name, sau.last_name) AS verified_by_name
       FROM school_subscriptions ss
       LEFT JOIN subscription_plans sp ON ss.plan_id = sp.id
       LEFT JOIN subscription_payment_orders o ON ss.payment_order_id = o.id
       LEFT JOIN bank_account_master bam ON o.bank_account_id = bam.id
       LEFT JOIN coupons c ON ss.coupon_id = c.id
       LEFT JOIN saas_admin_users sau ON ss.verified_by = sau.id
       WHERE ss.school_id = ?
       ORDER BY ss.id DESC`,
      [id]
    );
    const todayStr = getTodayIST();
    const enrichedSubs = subs.map((r) => enrichSubscriptionRow(r, todayStr));
    school.subscriptions = enrichedSubs;
    school.current_subscription =
      enrichedSubs.find((r) => r.status === 'active' || r.status === 'trial') ||
      enrichedSubs.find((r) => r.status !== 'rejected' && r.status !== 'superseded') ||
      enrichedSubs[0] ||
      null;

    const [walletRows] = await pool.query(
      'SELECT sms_balance, total_sms_purchased, total_sms_used FROM school_notification_wallets WHERE school_id = ? LIMIT 1',
      [id]
    );
    school.notification_wallet = walletRows[0] || {
      sms_balance: 0,
      total_sms_purchased: 0,
      total_sms_used: 0,
    };

    const [auditLogs] = await pool.query(
      'SELECT * FROM subscription_audit_logs WHERE school_id = ? ORDER BY id DESC LIMIT 30',
      [id]
    );
    school.subscription_audit_logs = auditLogs || [];

    return school;
  }

  static async updateSchoolStatus(id, status) {
    const numStatus = parseInt(status, 10);
    const [result] = await pool.query(
      'UPDATE school_master SET status = ?, updated_at = NOW() WHERE id = ? AND status != 4',
      [numStatus, id]
    );
    await pool.query(
      'UPDATE user_master SET status = ? WHERE school_id = ? AND admin_type = 1 AND status != 4',
      [numStatus, id]
    );
    return result.affectedRows > 0;
  }

  static async updateSchool(id, data) {
    const allowed = [
      'school_name', 'school_code', 'phone_number', 'email', 'website',
      'address', 'postal_code', 'established_year', 'school_type',
      'affiliation_board', 'medium_of_instruction', 'status'
    ];

    const updates = [];
    const params = [];

    for (const key of allowed) {
      if (data[key] !== undefined) {
        updates.push(`${key} = ?`);
        params.push(data[key]);
      }
    }

    if (updates.length === 0) return false;

    params.push(id);
    const query = `UPDATE school_master SET ${updates.join(', ')}, updated_at = NOW() WHERE id = ?`;
    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  // ========================================================
  // 4. SUBSCRIPTION & PAYMENT VERIFICATION
  // ========================================================
  static async getSubscriptions({ search = '', status = '', paymentStatus = '', planId = '', page = 1, limit = 10 } = {}) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit, 10) || 10);
    const offset = (pageNum - 1) * limitNum;
    const todayStr = getTodayIST();

    const whereConditions = [];
    const params = [];

    if (status && status !== 'all') {
      whereConditions.push(
        "(CASE WHEN ss.status IN ('active', 'trial') AND DATE(ss.end_date) < ? THEN 'expired' ELSE ss.status END) = ?"
      );
      params.push(todayStr, status);
    } else {
      // Hide historical superseded rows in default view unless explicitly filtered
      whereConditions.push("ss.status != 'superseded'");
    }

    if (paymentStatus && paymentStatus !== 'all') {
      whereConditions.push('ss.payment_status = ?');
      params.push(paymentStatus);
    }

    if (planId && planId !== 'all') {
      whereConditions.push('ss.plan_id = ?');
      params.push(parseInt(planId, 10));
    }

    if (search && search.trim()) {
      const term = `%${search.trim()}%`;
      whereConditions.push('(s.school_name LIKE ? OR s.school_code LIKE ? OR ss.payment_transaction_id LIKE ? OR ss.invoice_no LIKE ? OR c.code LIKE ?)');
      params.push(term, term, term, term, term);
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    const countQuery = `
      SELECT COUNT(*) AS total
      FROM school_subscriptions ss
      JOIN school_master s ON ss.school_id = s.id
      LEFT JOIN coupons c ON ss.coupon_id = c.id
      ${whereClause}
    `;

    await SubscriptionSchemaModel.initTable();

    const selectQuery = `
      SELECT 
        ss.*,
        s.school_name,
        s.school_code,
        s.email AS school_email,
        s.phone_number AS school_phone,
        sp.plan_name,
        sp.plan_code,
        sp.tier_rank,
        sp.included_storage_gb,
        sp.price AS plan_price,
        sp.billing_cycle,
        sp.free_trial_days,
        o.order_no,
        o.utr_number,
        o.bank_account_id,
        bam.bank_name AS company_bank_name,
        bam.account_title AS company_bank_title,
        bam.beneficiary_name AS company_bank_beneficiary,
        bam.account_number AS company_account_number,
        bam.ifsc_code AS company_ifsc_code,
        c.code AS coupon_code,
        c.discount_type AS coupon_discount_type,
        CONCAT_WS(' ', sau.first_name, sau.last_name) AS verified_by_name
      FROM school_subscriptions ss
      JOIN school_master s ON ss.school_id = s.id
      LEFT JOIN subscription_plans sp ON ss.plan_id = sp.id
      LEFT JOIN subscription_payment_orders o ON ss.payment_order_id = o.id
      LEFT JOIN bank_account_master bam ON o.bank_account_id = bam.id
      LEFT JOIN coupons c ON ss.coupon_id = c.id
      LEFT JOIN saas_admin_users sau ON ss.verified_by = sau.id
      ${whereClause}
      ORDER BY FIELD(
        (CASE WHEN ss.status IN ('active', 'trial') AND DATE(ss.end_date) < ? THEN 'expired' ELSE ss.status END),
        'pending', 'active', 'trial', 'expired', 'suspended', 'rejected', 'superseded'
      ), ss.id DESC
      LIMIT ? OFFSET ?
    `;

    const [countRows] = await pool.query(countQuery, params);
    const total = countRows[0]?.total || 0;

    const queryParams = [...params, todayStr, limitNum, offset];
    const [subscriptions] = await pool.query(selectQuery, queryParams);
    const enrichedSubscriptions = subscriptions.map((r) => enrichSubscriptionRow(r, todayStr));

    const [countsResult] = await pool.query(
      `
      SELECT 
        SUM(CASE WHEN ss.status != 'superseded' THEN 1 ELSE 0 END) AS total,
        SUM(CASE WHEN ss.status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN ss.status = 'active' AND DATE(ss.end_date) >= ? THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN ss.status = 'expired' OR (ss.status IN ('active', 'trial') AND DATE(ss.end_date) < ?) THEN 1 ELSE 0 END) AS expired,
        SUM(CASE WHEN ss.status = 'suspended' THEN 1 ELSE 0 END) AS suspended,
        SUM(CASE WHEN ss.status = 'trial' AND DATE(ss.end_date) >= ? THEN 1 ELSE 0 END) AS trial,
        SUM(CASE WHEN ss.status = 'rejected' THEN 1 ELSE 0 END) AS rejected
      FROM school_subscriptions ss
      JOIN school_master s ON ss.school_id = s.id
    `,
      [todayStr, todayStr, todayStr]
    );
    const counts = countsResult[0] || {};

    return {
      subscriptions: enrichedSubscriptions,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
      counts: {
        total: Number(counts.total || 0),
        pending: Number(counts.pending || 0),
        active: Number(counts.active || 0),
        expired: Number(counts.expired || 0),
        suspended: Number(counts.suspended || 0),
        trial: Number(counts.trial || 0),
        rejected: Number(counts.rejected || 0),
      },
      meta: {
        billing_cycles: getActiveBillingCycles(),
      },
    };
  }

  static async getSubscriptionById(id) {
    await SubscriptionSchemaModel.initTable();
    const numericId = Number(id);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      return null;
    }
    const [rows] = await pool.query(
      `SELECT ss.*,
              s.school_name, s.school_code, s.email AS school_email, s.phone_number AS school_phone, s.address AS school_address,
              s.registration_type, s.status AS school_status, s.website AS school_website,
              s.school_type, s.affiliation_board, s.medium_of_instruction, s.established_year,
              s.created_at AS school_created_at,
              sp.plan_name, sp.plan_code, sp.tier_rank,
              COALESCE(ss.snapshot_storage_gb, sp.included_storage_gb) AS included_storage_gb,
              sp.price AS plan_price, sp.billing_cycle, sp.free_trial_days,
              COALESCE(ss.snapshot_max_students, sp.max_students) AS max_students,
              o.order_no, o.utr_number, o.bank_account_id,
              bam.bank_name AS company_bank_name, bam.account_title AS company_bank_title,
              bam.beneficiary_name AS company_bank_beneficiary, bam.account_number AS company_account_number,
              bam.ifsc_code AS company_ifsc_code,
              c.code AS coupon_code, c.discount_type AS coupon_discount_type, c.discount_value AS coupon_discount_val,
              CONCAT_WS(' ', sau.first_name, sau.last_name) AS verified_by_name
       FROM school_subscriptions ss
       JOIN school_master s ON ss.school_id = s.id
       LEFT JOIN subscription_plans sp ON ss.plan_id = sp.id
       LEFT JOIN subscription_payment_orders o ON ss.payment_order_id = o.id
       LEFT JOIN bank_account_master bam ON o.bank_account_id = bam.id
       LEFT JOIN coupons c ON ss.coupon_id = c.id
       LEFT JOIN saas_admin_users sau ON ss.verified_by = sau.id
       WHERE ss.id = ? LIMIT 1`,
      [numericId]
    );
    if (!rows[0]) return null;
    const sub = enrichSubscriptionRow(rows[0], getTodayIST());

    if (sub.payment_order_id) {
      sub.order_details = await SubscriptionFulfillmentService.getOrderWithInvoice(sub.payment_order_id);
    } else {
      sub.order_details = null;
    }

    const [auditLogs] = await pool.query(
      'SELECT * FROM subscription_audit_logs WHERE subscription_id = ? OR (school_id = ? AND subscription_id IS NULL) ORDER BY id DESC LIMIT 20',
      [sub.id, sub.school_id]
    );
    const parseJsonSafe = (raw) => {
      if (!raw) return null;
      if (typeof raw === 'object') return raw;
      try {
        return JSON.parse(raw);
      } catch (_) {
        return null;
      }
    };
    sub.audit_logs = (auditLogs || []).map((log) => {
      const prev = parseJsonSafe(log.previous_state_json);
      const next = parseJsonSafe(log.new_state_json);
      const inferredNewStatus =
        next?.status ||
        (log.action === 'OFFLINE_ORDER_REJECTED'
          ? 'rejected'
          : log.action && String(log.action).includes('APPROVED')
            ? sub.status
            : null);
      return {
        ...log,
        old_plan_id: prev?.plan_id ?? null,
        new_plan_id: next?.plan_id ?? null,
        old_status: prev?.status ?? null,
        new_status: inferredNewStatus,
        old_end_date: prev?.end_date ? normalizeSubDateStr(prev.end_date) : null,
        new_end_date: next?.end_date ? normalizeSubDateStr(next.end_date) : null,
        amount: next?.amount_paid ?? next?.grand_total ?? null,
        notes: log.reason || log.notes || null,
      };
    });

    // Fetch complete live school resource usage summary & school renewal history
    const [
      storageQuota,
      studentStatsResult,
      branchStudentsResult,
      branchTeachersResult,
      branchStaffResult,
      branchClassesResult,
      parentStatsResult,
      branchesResult,
      schoolAdminResult,
      smsWalletResult,
      schoolHistoryResult,
    ] = await Promise.all([
      StorageQuotaService.getSchoolStorageQuota(sub.school_id),
      pool.query(
        `SELECT
           COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(admission_number)), ''), CAST(id AS CHAR))) AS registered_count,
           COUNT(DISTINCT CASE WHEN status = 1 THEN COALESCE(NULLIF(LOWER(TRIM(admission_number)), ''), CAST(id AS CHAR)) END) AS active_count
         FROM student_master
         WHERE school_id = ? AND status IN (1, 2)`,
        [sub.school_id]
      ),
      pool.query(
        `SELECT
           branch_id,
           COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(admission_number)), ''), CAST(id AS CHAR))) AS student_count,
           COUNT(DISTINCT CASE WHEN status = 1 THEN COALESCE(NULLIF(LOWER(TRIM(admission_number)), ''), CAST(id AS CHAR)) END) AS active_students
         FROM student_master
         WHERE school_id = ? AND status IN (1, 2)
         GROUP BY branch_id`,
        [sub.school_id]
      ),
      pool.query(
        `SELECT
           branch_id,
           COUNT(*) AS teacher_count,
           SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS active_teachers
         FROM teacher_master
         WHERE school_id = ? AND status IN (1, 2)
         GROUP BY branch_id`,
        [sub.school_id]
      ),
      pool.query(
        `SELECT
           branch_id,
           COUNT(*) AS staff_count,
           SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS active_staff
         FROM user_master
         WHERE school_id = ? AND COALESCE(admin_type, 2) != 1 AND status IN (1, 2)
         GROUP BY branch_id`,
        [sub.school_id]
      ),
      pool.query(
        `SELECT
           branch_id,
           COUNT(*) AS class_count,
           SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS active_classes
         FROM class_master
         WHERE school_id = ? AND status IN (1, 2)
         GROUP BY branch_id`,
        [sub.school_id]
      ),
      pool.query(
        `SELECT
           COUNT(DISTINCT COALESCE(parent_id, id)) AS total_count,
           COUNT(DISTINCT CASE WHEN status = 1 THEN COALESCE(parent_id, id) END) AS active_count
         FROM parent_info
         WHERE school_id = ? AND status IN (1, 2)`,
        [sub.school_id]
      ),
      pool.query(
        `SELECT
           bm.id, bm.branch_name, bm.branch_code, bm.head_user_id,
           bm.principal_name, bm.phone, bm.email, bm.address,
           bm.is_main_branch, bm.status, bm.created_at,
           hu.first_name AS head_first_name,
           hu.last_name AS head_last_name,
           hu.email AS head_email,
           hu.phone AS head_phone
         FROM branch_master bm
         LEFT JOIN user_master hu ON bm.head_user_id = hu.id AND hu.status != 4
         WHERE bm.school_id = ? AND bm.status != 4
         ORDER BY bm.is_main_branch DESC, bm.id ASC`,
        [sub.school_id]
      ),
      pool.query(
        `SELECT id, first_name, last_name, email, phone, status
         FROM user_master
         WHERE school_id = ? AND admin_type = 1 AND status != 4
         ORDER BY id ASC
         LIMIT 1`,
        [sub.school_id]
      ),
      pool.query(
        `SELECT sms_balance, total_sms_purchased, total_sms_used
         FROM school_notification_wallets
         WHERE school_id = ?
         LIMIT 1`,
        [sub.school_id]
      ),
      pool.query(
        `SELECT ss.id,
                ss.plan_id,
                sp.plan_name,
                sp.plan_code,
                COALESCE(ss.snapshot_billing_cycle, sp.billing_cycle) AS billing_cycle,
                ss.action_type,
                ss.status,
                ss.payment_status,
                ss.plan_amount,
                ss.addons_amount,
                ss.amount_paid,
                ss.original_amount,
                ss.discount_amount,
                c.code AS coupon_code,
                ss.payment_gateway,
                ss.payment_transaction_id,
                ss.invoice_no,
                o.order_no,
                bam.bank_name AS company_bank_name,
                bam.account_number AS company_account_number,
                bam.ifsc_code AS company_ifsc_code,
                ss.start_date,
                ss.end_date,
                ss.verified_at,
                ss.created_at
         FROM school_subscriptions ss
         LEFT JOIN subscription_plans sp ON ss.plan_id = sp.id
         LEFT JOIN subscription_payment_orders o ON ss.payment_order_id = o.id
         LEFT JOIN bank_account_master bam ON o.bank_account_id = bam.id
         LEFT JOIN coupons c ON ss.coupon_id = c.id
         WHERE ss.school_id = ?
         ORDER BY ss.created_at ASC, ss.id ASC`,
        [sub.school_id]
      ),
    ]);

    const studentStatsRow = studentStatsResult[0]?.[0] || {};
    const registeredStudents = Number(studentStatsRow.registered_count || 0);
    const activeStudents = Number(studentStatsRow.active_count || 0);
    const inactiveStudents = Math.max(0, registeredStudents - activeStudents);
    const maxStudents = Math.max(0, Number(sub.max_students || 0));

    // Per-branch lookup maps & school-wide totals
    const branchStudentMap = new Map();
    for (const r of branchStudentsResult[0] || []) {
      branchStudentMap.set(Number(r.branch_id || 0), {
        student_count: Number(r.student_count || 0),
        active_students: Number(r.active_students || 0),
      });
    }

    let totalTeachers = 0;
    let activeTeachers = 0;
    const branchTeacherMap = new Map();
    for (const r of branchTeachersResult[0] || []) {
      const tc = Number(r.teacher_count || 0);
      const at = Number(r.active_teachers || 0);
      totalTeachers += tc;
      activeTeachers += at;
      branchTeacherMap.set(Number(r.branch_id || 0), { teacher_count: tc, active_teachers: at });
    }

    let totalStaff = 0;
    let activeStaff = 0;
    const branchStaffMap = new Map();
    for (const r of branchStaffResult[0] || []) {
      const sc = Number(r.staff_count || 0);
      const as = Number(r.active_staff || 0);
      totalStaff += sc;
      activeStaff += as;
      branchStaffMap.set(Number(r.branch_id || 0), { staff_count: sc, active_staff: as });
    }

    let totalClasses = 0;
    let activeClasses = 0;
    const branchClassMap = new Map();
    for (const r of branchClassesResult[0] || []) {
      const cc = Number(r.class_count || 0);
      const ac = Number(r.active_classes || 0);
      totalClasses += cc;
      activeClasses += ac;
      branchClassMap.set(Number(r.branch_id || 0), { class_count: cc, active_classes: ac });
    }

    const parentStatsRow = parentStatsResult[0]?.[0] || {};
    const totalParents = Number(parentStatsRow.total_count || 0);
    const activeParents = Number(parentStatsRow.active_count || 0);

    const branchStorageMap = new Map();
    for (const bs of storageQuota.branchesUsage || []) {
      branchStorageMap.set(Number(bs.branch_id || 0), bs);
    }

    const rawBranches = branchesResult[0] || [];
    const branchItems = rawBranches.map((b) => {
      const bId = Number(b.id);
      const st = branchStudentMap.get(bId) || { student_count: 0, active_students: 0 };
      const tc = branchTeacherMap.get(bId) || { teacher_count: 0, active_teachers: 0 };
      const sf = branchStaffMap.get(bId) || { staff_count: 0, active_staff: 0 };
      const cl = branchClassMap.get(bId) || { class_count: 0, active_classes: 0 };
      const stor = branchStorageMap.get(bId) || {
        bytes: 0,
        formatted: '0 B',
        mbFormatted: '0.00 MB',
        files_count: 0,
        materials_count: 0,
        documents_count: 0,
      };
      const headFullName = [b.head_first_name, b.head_last_name].filter(Boolean).join(' ').trim();
      return {
        id: bId,
        branch_name: b.branch_name,
        branch_code: b.branch_code || '',
        is_main_branch: Number(b.is_main_branch || 0),
        status: Number(b.status || 1),
        principal_name: b.principal_name || null,
        head_name: headFullName || b.principal_name || null,
        head_email: b.head_email || b.email || null,
        head_phone: b.head_phone || b.phone || null,
        phone: b.phone || null,
        email: b.email || null,
        address: b.address || null,
        created_at: b.created_at || null,
        student_count: st.student_count,
        active_students: st.active_students,
        teacher_count: tc.teacher_count,
        active_teachers: tc.active_teachers,
        staff_count: sf.staff_count,
        active_staff: sf.active_staff,
        class_count: cl.class_count,
        active_classes: cl.active_classes,
        used_storage_bytes: Number(stor.bytes || 0),
        used_storage_formatted: stor.formatted || FileStorageLedgerModel.formatBytes(stor.bytes || 0),
        used_storage_mb_formatted: stor.mbFormatted || FileStorageLedgerModel.formatMB(stor.bytes || 0),
        files_count: Number(stor.files_count || 0),
        materials_count: Number(stor.materials_count || 0),
        documents_count: Number(stor.documents_count || 0),
      };
    });

    const totalBranches = branchItems.length;
    const activeBranches = branchItems.filter((b) => b.status === 1).length;
    const inactiveBranches = Math.max(0, totalBranches - activeBranches);

    const adminRow = schoolAdminResult[0]?.[0] || null;
    sub.school_admin = adminRow
      ? {
          id: Number(adminRow.id),
          name: [adminRow.first_name, adminRow.last_name].filter(Boolean).join(' ').trim(),
          email: adminRow.email || null,
          phone: adminRow.phone || null,
          status: Number(adminRow.status || 1),
        }
      : null;

    const walletRow = smsWalletResult[0]?.[0] || null;

    const planStorageGb = Math.max(0, parseInt(sub.included_storage_gb, 10) || 0);
    const effectiveBaseStorageGb =
      storageQuota.baseStorageGb > 0 ? storageQuota.baseStorageGb : planStorageGb;
    const addonStorageMb = Number(storageQuota.addonStorageMb || 0);
    const addonStorageGb = Number(storageQuota.addonStorageGb || 0);
    const allocatedBytes =
      effectiveBaseStorageGb * 1024 * 1024 * 1024 + addonStorageMb * 1024 * 1024;
    const totalAllocatedGb = Number((effectiveBaseStorageGb + addonStorageGb).toFixed(2));
    const usedBytes = Number(storageQuota.usedBytes || 0);
    const remainingBytes = Math.max(0, allocatedBytes - usedBytes);
    const rawStoragePercent = allocatedBytes > 0 ? (usedBytes / allocatedBytes) * 100 : 0;
    const storageUsagePercent =
      rawStoragePercent > 0 && rawStoragePercent < 0.1
        ? Number(rawStoragePercent.toFixed(2))
        : Math.min(100, Number(rawStoragePercent.toFixed(1)));

    const studentUsagePercent =
      maxStudents > 0
        ? Math.min(100, Number(((registeredStudents / maxStudents) * 100).toFixed(1)))
        : null;

    const schoolWideUsage = storageQuota.schoolWideUsage || {
      bytes: 0,
      files_count: 0,
      materials_count: 0,
      documents_count: 0,
      mb: 0,
      mbFormatted: '0.00 MB',
      formatted: '0 B',
    };

    sub.usage_summary = {
      registration_type: sub.registration_type || (totalBranches > 1 ? 'multiple' : 'single'),
      branches: {
        total_count: totalBranches,
        active_count: activeBranches,
        inactive_count: inactiveBranches,
        items: branchItems,
      },
      storage: {
        base_storage_gb: effectiveBaseStorageGb,
        addon_storage_gb: addonStorageGb,
        addon_storage_mb: addonStorageMb,
        allocated_gb: totalAllocatedGb,
        allocated_bytes: allocatedBytes,
        allocated_formatted:
          allocatedBytes > 0 ? FileStorageLedgerModel.formatBytes(allocatedBytes) : '0 GB',
        used_bytes: usedBytes,
        used_formatted: usedBytes > 0 ? FileStorageLedgerModel.formatBytes(usedBytes) : '0 B',
        used_mb_formatted: storageQuota.usedMBFormatted || FileStorageLedgerModel.formatMB(usedBytes),
        remaining_bytes: remainingBytes,
        remaining_formatted:
          remainingBytes > 0
            ? FileStorageLedgerModel.formatBytes(remainingBytes)
            : allocatedBytes > 0
              ? '0 B'
              : '0 GB',
        usage_percent: storageUsagePercent,
        is_over_limit: allocatedBytes > 0 && usedBytes > allocatedBytes,
        total_files_count: Number(storageQuota.totalFilesCount || 0),
        active_addons: Array.isArray(storageQuota.activeAddons) ? storageQuota.activeAddons : [],
        categories_breakdown: Array.isArray(storageQuota.categoriesBreakdown)
          ? storageQuota.categoriesBreakdown
          : [],
        school_wide_usage: {
          bytes: Number(schoolWideUsage.bytes || 0),
          formatted: schoolWideUsage.formatted || '0 B',
          mb_formatted: schoolWideUsage.mbFormatted || '0.00 MB',
          files_count: Number(schoolWideUsage.files_count || 0),
          materials_count: Number(schoolWideUsage.materials_count || 0),
          documents_count: Number(schoolWideUsage.documents_count || 0),
        },
      },
      students: {
        registered_count: registeredStudents,
        active_count: activeStudents,
        inactive_count: inactiveStudents,
        max_limit: maxStudents,
        is_unlimited: maxStudents <= 0,
        remaining_slots: maxStudents > 0 ? Math.max(0, maxStudents - registeredStudents) : null,
        usage_percent: studentUsagePercent,
        is_over_limit: maxStudents > 0 && registeredStudents >= maxStudents,
      },
      teachers: {
        total_count: totalTeachers,
        active_count: activeTeachers,
      },
      staff: {
        total_count: totalStaff,
        active_count: activeStaff,
      },
      classes: {
        total_count: totalClasses,
        active_count: activeClasses,
      },
      parents: {
        total_count: totalParents,
        active_count: activeParents,
      },
      sms_wallet: {
        sms_balance: Number(walletRow?.sms_balance || 0),
        total_sms_purchased: Number(walletRow?.total_sms_purchased || 0),
        total_sms_used: Number(walletRow?.total_sms_used || 0),
      },
    };

    const rawHistoryRows = schoolHistoryResult[0] || [];
    let completedRenewalSeq = 0;
    const completedRenewals = [];
    let pendingRenewalsCount = 0;

    sub.subscription_history = rawHistoryRows.map((r) => {
      const normalizedStatus = String(r.status || '').toLowerCase();
      const isRenewalAction = r.action_type === 'renewal';
      const isCompletedRenewal =
        isRenewalAction &&
        r.payment_status === 'completed' &&
        !['pending', 'rejected'].includes(normalizedStatus);

      if (isRenewalAction && normalizedStatus === 'pending') {
        pendingRenewalsCount += 1;
      }

      let renewalNumber = null;
      if (isCompletedRenewal) {
        completedRenewalSeq += 1;
        renewalNumber = completedRenewalSeq;
      }

      const entry = {
        id: Number(r.id),
        plan_id: Number(r.plan_id),
        plan_name: r.plan_name || null,
        plan_code: r.plan_code || null,
        billing_cycle: r.billing_cycle || null,
        action_type: r.action_type || null,
        renewal_number: renewalNumber,
        status: r.status,
        payment_status: r.payment_status,
        plan_amount: r.plan_amount,
        addons_amount: r.addons_amount,
        amount_paid: r.amount_paid,
        original_amount: r.original_amount,
        discount_amount: r.discount_amount,
        coupon_code: r.coupon_code || null,
        payment_gateway: r.payment_gateway || null,
        payment_transaction_id: r.payment_transaction_id || null,
        invoice_no: r.invoice_no || null,
        order_no: r.order_no || null,
        company_bank_name: r.company_bank_name || null,
        company_account_number: r.company_account_number || null,
        company_ifsc_code: r.company_ifsc_code || null,
        start_date: r.start_date ? normalizeSubDateStr(r.start_date) : null,
        end_date: r.end_date ? normalizeSubDateStr(r.end_date) : null,
        purchase_date: r.created_at || null,
        renewal_date: isRenewalAction ? (r.verified_at || r.created_at || null) : null,
        verified_at: r.verified_at || null,
        created_at: r.created_at || null,
      };

      if (isCompletedRenewal) {
        completedRenewals.push(entry);
      }

      return entry;
    });

    const latestRenewal = completedRenewals.length > 0 ? completedRenewals[completedRenewals.length - 1] : null;
    sub.renewal_count = completedRenewals.length;
    sub.renewal_summary = {
      renewal_count: completedRenewals.length,
      pending_renewal_count: pendingRenewalsCount,
      last_renewed_at: latestRenewal ? latestRenewal.renewal_date || latestRenewal.created_at || null : null,
      renewals: [...completedRenewals].reverse().map((r) => ({
        id: r.id,
        plan_id: r.plan_id,
        plan_name: r.plan_name,
        plan_code: r.plan_code,
        billing_cycle: r.billing_cycle,
        status: r.status,
        payment_status: r.payment_status,
        amount_paid: r.amount_paid,
        start_date: r.start_date,
        end_date: r.end_date,
        invoice_no: r.invoice_no,
        payment_gateway: r.payment_gateway,
        renewed_at: r.renewal_date,
        created_at: r.created_at,
      })),
    };

    return sub;
  }

  /**
   * Approve a pending Offline Bank Transfer subscription (and atomically activate all bundled add-ons, SMS wallet, date stacking & Zero-GST Invoice)
   */
  static async approveSubscription(id, { verifiedBy = null, verificationNotes = '', startDate = null, endDate = null } = {}) {
    const [subRows] = await pool.query(
      `SELECT ss.*, sp.billing_cycle, sp.plan_name, sp.free_trial_days
       FROM school_subscriptions ss
       JOIN subscription_plans sp ON ss.plan_id = sp.id
       WHERE ss.id = ? LIMIT 1`,
      [id]
    );

    if (subRows.length === 0) {
      const err = new Error('Subscription record not found.');
      err.statusCode = 404;
      throw err;
    }

    const sub = subRows[0];
    if (sub.status === 'rejected') {
      const err = new Error(
        'Cannot approve an already rejected subscription order because its bundled items and coupons were cancelled. Ask the school to submit a fresh order with a valid UTR.'
      );
      err.statusCode = 400;
      throw err;
    }
    const schoolId = sub.school_id;
    const notes = verificationNotes || `Approved by Super Admin on ${getTodayIST()}`;

    if (sub.payment_order_id) {
      await SubscriptionFulfillmentService.fulfillPaidOrder({
        orderId: sub.payment_order_id,
        actorType: 'saas_super_admin',
        actorId: verifiedBy,
        verificationNotes: notes,
        startDateOverride: startDate || null,
        endDateOverride: endDate || null,
      });
    } else {
      // Legacy fallback for rows created prior to subscription_payment_orders
      const todayStr = getTodayIST();
      const startStr = startDate || todayStr;
      const effectiveCycle = String(sub.snapshot_billing_cycle || sub.billing_cycle || '').toLowerCase();
      const isTrialLegacy = effectiveCycle === 'trial' || sub.payment_gateway === 'free_trial';
      const targetStatus = isTrialLegacy ? 'trial' : 'active';
      const endStr = endDate || addCycleDuration(startStr, sub.snapshot_billing_cycle || sub.billing_cycle, sub.free_trial_days);

      await pool.query(
        "UPDATE school_subscriptions SET status = 'superseded', superseded_by_id = ? WHERE school_id = ? AND id != ? AND status IN ('active', 'trial')",
        [id, schoolId, id]
      );

      await pool.query(
        `UPDATE school_subscriptions SET
          status = ?,
          payment_status = 'completed',
          start_date = ?,
          end_date = ?,
          verified_by = ?,
          verified_at = NOW(),
          verification_notes = ?
         WHERE id = ?`,
        [targetStatus, startStr, endStr, verifiedBy, notes, id]
      );

      if (sub.coupon_id && parseFloat(sub.discount_amount) > 0) {
        try {
          const [cuExists] = await pool.query('SELECT id FROM coupon_usages WHERE subscription_id = ? LIMIT 1', [id]);
          if (cuExists.length === 0) {
            await CouponModel.recordCouponUsage(sub.coupon_id, schoolId, id, sub.discount_amount);
          }
        } catch (_) {}
      }
    }

    await pool.query('UPDATE school_master SET status = 1, updated_at = NOW() WHERE id = ?', [schoolId]);
    await pool.query('UPDATE user_master SET status = 1 WHERE school_id = ? AND admin_type = 1', [schoolId]);

    return await this.getSubscriptionById(id);
  }

  /**
   * Reject a pending Offline Bank Transfer subscription without suspending any existing active subscription!
   */
  static async rejectSubscription(id, { verifiedBy = null, rejectionReason = '' } = {}) {
    await SubscriptionFulfillmentService.rejectOfflineSubscription({
      subscriptionId: id,
      adminId: verifiedBy,
      reason: rejectionReason,
    });
    return await this.getSubscriptionById(id);
  }

  static async verifySubscriptionPayment(id, { paymentStatus = 'completed', status = 'active', verificationNotes = '', verifiedBy = null, startDate = null, endDate = null }) {
    if (status === 'active' && paymentStatus === 'completed') {
      const approved = await this.approveSubscription(id, {
        verifiedBy,
        verificationNotes,
        startDate,
        endDate,
      });
      return Boolean(approved);
    }

    if (paymentStatus === 'failed' || status === 'rejected') {
      await this.rejectSubscription(id, {
        verifiedBy,
        rejectionReason: verificationNotes || 'Payment verification failed',
      });
      return true;
    }

    let query = `
      UPDATE school_subscriptions SET
        payment_status = ?,
        status = ?,
        verification_notes = ?,
        verified_by = ?,
        verified_at = NOW()
    `;
    const params = [paymentStatus, status, verificationNotes, verifiedBy];

    if (startDate) {
      query += ', start_date = ?';
      params.push(startDate);
    }
    if (endDate) {
      query += ', end_date = ?';
      params.push(endDate);
    }

    query += ' WHERE id = ?';
    params.push(id);

    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  static async updateSubscriptionStatus(id, status, notes = '', verifiedBy = null) {
    const [rows] = await pool.query(
      `SELECT ss.school_id, ss.end_date, ss.status AS prev_status, ss.snapshot_billing_cycle, ss.payment_gateway,
              sp.billing_cycle
       FROM school_subscriptions ss
       LEFT JOIN subscription_plans sp ON ss.plan_id = sp.id
       WHERE ss.id = ? LIMIT 1`,
      [id]
    );
    const sub = rows[0] || null;
    if (!sub) return false;

    const isTrialRow =
      String(sub.snapshot_billing_cycle || sub.billing_cycle || '').toLowerCase() === 'trial' ||
      sub.payment_gateway === 'free_trial';
    const effectiveStatus = status === 'active' && isTrialRow ? 'trial' : status;

    let query = 'UPDATE school_subscriptions SET status = ?';
    const params = [effectiveStatus];

    if (notes) {
      query += ', verification_notes = CONCAT(IFNULL(verification_notes, ""), "\n[Status Update] ", ?)';
      params.push(notes);
    }
    if (verifiedBy) {
      query += ', verified_by = ?, verified_at = NOW()';
      params.push(verifiedBy);
    }

    query += ' WHERE id = ?';
    params.push(id);

    const [result] = await pool.query(query, params);

    if (result.affectedRows > 0) {
      if (effectiveStatus === 'active' || effectiveStatus === 'trial') {
        await pool.query(
          "UPDATE school_subscriptions SET status = 'superseded', superseded_by_id = ? WHERE school_id = ? AND id != ? AND status IN ('active', 'trial')",
          [id, sub.school_id, id]
        );
        await pool.query('UPDATE school_master SET status = 1, updated_at = NOW() WHERE id = ?', [sub.school_id]);
        await pool.query('UPDATE user_master SET status = 1 WHERE school_id = ? AND admin_type = 1', [sub.school_id]);
      } else if (effectiveStatus === 'suspended') {
        await pool.query(
          "UPDATE school_subscriptions SET status = 'suspended' WHERE school_id = ? AND id != ? AND status IN ('active', 'trial')",
          [sub.school_id, id]
        );
      }

      await pool.query(
        `INSERT INTO subscription_audit_logs
           (school_id, subscription_id, actor_type, actor_id, action, previous_state_json, new_state_json, reason)
         VALUES (?, ?, 'saas_super_admin', ?, 'STATUS_UPDATED', ?, ?, ?)`,
        [
          sub.school_id,
          id,
          verifiedBy || null,
          JSON.stringify({ status: sub.prev_status }),
          JSON.stringify({ status: effectiveStatus }),
          notes || `Status changed to ${effectiveStatus}`,
        ]
      );
    }

    return result.affectedRows > 0 ? effectiveStatus : false;
  }

  static async extendSubscription(id, { endDate, notes = '', verifiedBy = null }) {
    const [rows] = await pool.query(
      `SELECT ss.school_id, ss.end_date, ss.status, ss.snapshot_billing_cycle, ss.payment_gateway,
              sp.billing_cycle
       FROM school_subscriptions ss
       LEFT JOIN subscription_plans sp ON ss.plan_id = sp.id
       WHERE ss.id = ? LIMIT 1`,
      [id]
    );
    const sub = rows[0] || null;
    if (!sub) return false;

    const isTrialRow =
      String(sub.snapshot_billing_cycle || sub.billing_cycle || '').toLowerCase() === 'trial' ||
      sub.payment_gateway === 'free_trial';
    const normalizedEnd = normalizeSubDateStr(endDate);
    const todayStr = getTodayIST();
    const nextStatus =
      normalizedEnd && normalizedEnd < todayStr
        ? 'expired'
        : isTrialRow
          ? 'trial'
          : 'active';

    let query = 'UPDATE school_subscriptions SET end_date = ?, status = ?';
    const params = [endDate, nextStatus];

    if (notes) {
      query += ', verification_notes = CONCAT(IFNULL(verification_notes, ""), "\n[Extension] ", ?)';
      params.push(notes);
    }
    if (verifiedBy) {
      query += ', verified_by = ?, verified_at = NOW()';
      params.push(verifiedBy);
    }

    query += ' WHERE id = ?';
    params.push(id);

    const [result] = await pool.query(query, params);
    if (result.affectedRows > 0) {
      if (nextStatus === 'active' || nextStatus === 'trial') {
        await pool.query(
          "UPDATE school_subscriptions SET status = 'superseded', superseded_by_id = ? WHERE school_id = ? AND id != ? AND status IN ('active', 'trial')",
          [id, sub.school_id, id]
        );
        await pool.query('UPDATE school_master SET status = 1, updated_at = NOW() WHERE id = ?', [sub.school_id]);
        await pool.query('UPDATE user_master SET status = 1 WHERE school_id = ? AND admin_type = 1', [sub.school_id]);
      }
      await pool.query(
        `INSERT INTO subscription_audit_logs
           (school_id, subscription_id, actor_type, actor_id, action, previous_state_json, new_state_json, reason)
         VALUES (?, ?, 'saas_super_admin', ?, 'EXPIRY_EXTENDED', ?, ?, ?)`,
        [
          sub.school_id,
          id,
          verifiedBy || null,
          JSON.stringify({ end_date: sub.end_date, status: sub.status }),
          JSON.stringify({ end_date: endDate, status: nextStatus }),
          notes || `Extended to ${endDate}`,
        ]
      );
    }
    return result.affectedRows > 0;
  }

  /**
   * Lookup options (active/inactive schools, active packages, billing cycles) for Manual Plan Assignment
   */
  static async getAssignSubscriptionOptions({ search = '' } = {}) {
    await SubscriptionSchemaModel.initTable();
    const todayStr = getTodayIST();

    const schoolConditions = ['s.status IN (1, 2)'];
    const schoolParams = [];
    if (search && search.trim()) {
      const term = `%${search.trim()}%`;
      schoolConditions.push(
        '(s.school_name LIKE ? OR s.school_code LIKE ? OR s.email LIKE ? OR s.phone_number LIKE ?)'
      );
      schoolParams.push(term, term, term, term);
    }

    const schoolQuery = `
      SELECT
        s.id,
        s.school_name,
        s.school_code,
        s.email,
        s.phone_number,
        sp.plan_name,
        CASE
          WHEN latest_sub.status IN ('active', 'trial') AND DATE(latest_sub.end_date) < ? THEN 'expired'
          ELSE latest_sub.status
        END AS subscription_status,
        (SELECT COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(sm.admission_number)), ''), CAST(sm.id AS CHAR))) FROM student_master sm WHERE sm.school_id = s.id AND sm.status != 4) AS student_count,
        (SELECT COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(sm.admission_number)), ''), CAST(sm.id AS CHAR))) FROM student_master sm WHERE sm.school_id = s.id AND sm.status = 1) AS active_students,
        (SELECT COUNT(*) FROM teacher_master tm WHERE tm.school_id = s.id AND tm.status != 4) AS teacher_count,
        (SELECT COUNT(*) FROM teacher_master tm WHERE tm.school_id = s.id AND tm.status = 1) AS active_teachers,
        (SELECT COUNT(*) FROM user_master um WHERE um.school_id = s.id AND COALESCE(um.admin_type, 2) != 1 AND um.status != 4) AS staff_count,
        (SELECT COUNT(*) FROM user_master um WHERE um.school_id = s.id AND COALESCE(um.admin_type, 2) != 1 AND um.status = 1) AS active_staff,
        (SELECT COUNT(*) FROM branch_master bm WHERE bm.school_id = s.id AND bm.status != 4) AS branch_count,
        (SELECT COUNT(*) FROM branch_master bm WHERE bm.school_id = s.id AND bm.status = 1) AS active_branches
      FROM school_master s
      LEFT JOIN school_subscriptions latest_sub ON latest_sub.id = (
        SELECT ss_inner.id
        FROM school_subscriptions ss_inner
        WHERE ss_inner.school_id = s.id
          AND ss_inner.status != 'superseded'
        ORDER BY FIELD(ss_inner.status, 'active', 'trial', 'suspended', 'expired', 'pending', 'rejected'), ss_inner.id DESC
        LIMIT 1
      )
      LEFT JOIN subscription_plans sp ON latest_sub.plan_id = sp.id
      WHERE ${schoolConditions.join(' AND ')}
      ORDER BY s.school_name ASC, s.id DESC
      LIMIT 100
    `;

    const [[schools], [pkgRows]] = await Promise.all([
      pool.query(schoolQuery, [todayStr, ...schoolParams]),
      pool.query(
        `SELECT sp.*
         FROM subscription_plans sp
         WHERE sp.status = 1
         ORDER BY sp.tier_rank ASC, sp.price ASC, sp.id ASC`
      ),
    ]);

    for (const pkg of pkgRows) {
      pkg.items = [];
      enrichPackageRow(pkg);
    }

    return {
      schools,
      packages: pkgRows,
      billing_cycles: getActiveBillingCycles(),
    };
  }

  /**
   * Super Admin Manual Plan Assignment / Enterprise Override
   */
  static async manualAssignPlan({ schoolId, planId, customEndDate = null, amountPaid = 0, reason = '', adminId = null }) {
    const assigned = await SubscriptionFulfillmentService.manualAssignPlan({
      schoolId,
      planId,
      customEndDate,
      amountPaid,
      reason: reason || 'Manual plan assignment by SaaS Super Admin',
      adminId,
    });

    await pool.query('UPDATE school_master SET status = 1, updated_at = NOW() WHERE id = ?', [schoolId]);
    await pool.query('UPDATE user_master SET status = 1 WHERE school_id = ? AND admin_type = 1', [schoolId]);

    return await this.getSubscriptionById(assigned.subscriptionId);
  }

  // ========================================================
  // 5. PACKAGE / SUBSCRIPTION PLAN MANAGEMENT
  // ========================================================
  static async getAllPackages({ search = '', status = '', billing_cycle = '', page, limit } = {}) {
    const { page: pageNum, limit: pageSize, offset } = parsePagination({ page, limit });
    const conditions = ['sp.status IN (1, 2)'];
    const params = [];

    if (status !== '' && status !== undefined && status !== 'all') {
      conditions.push('sp.status = ?');
      params.push(parseInt(status, 10));
    }

    if (billing_cycle && billing_cycle !== 'all') {
      conditions.push('sp.billing_cycle = ?');
      params.push(billing_cycle.trim());
    }

    if (search && search.trim()) {
      conditions.push('(sp.plan_name LIKE ? OR sp.plan_code LIKE ? OR sp.description LIKE ?)');
      const term = `%${search.trim()}%`;
      params.push(term, term, term);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const query = `
      SELECT sp.*,
             (SELECT COUNT(*) FROM school_subscriptions ss WHERE ss.plan_id = sp.id AND ss.status != 'rejected') AS subscriber_count,
             (SELECT COUNT(*) FROM subscription_items si WHERE si.sub_id = sp.id AND si.status = 1) AS items_count
      FROM subscription_plans sp
      ${where}
      ORDER BY sp.tier_rank ASC, sp.price ASC, sp.id ASC
      LIMIT ? OFFSET ?
    `;
    const countQuery = `SELECT COUNT(*) AS total FROM subscription_plans sp ${where}`;

    const [[rows], [[countRow]], counts] = await Promise.all([
      pool.query(query, [...params, pageSize, offset]),
      pool.query(countQuery, params),
      SaasAdminModel.getPackageCounts(),
    ]);

    for (const pkg of rows) pkg.items = [];
    if (rows.length > 0) {
      const ids = rows.map((pkg) => pkg.id);
      const [items] = await pool.query(
        'SELECT * FROM subscription_items WHERE sub_id IN (?) AND status IN (1, 2) ORDER BY FIELD(item_type, "module", "feature"), id ASC',
        [ids]
      );
      const itemsByPackage = new Map();
      for (const item of items) {
        const key = String(item.sub_id);
        if (!itemsByPackage.has(key)) itemsByPackage.set(key, []);
        itemsByPackage.get(key).push(item);
      }
      for (const pkg of rows) {
        pkg.items = itemsByPackage.get(String(pkg.id)) || [];
        enrichPackageRow(pkg);
      }
    }

    return {
      packages: rows,
      pagination: buildPagination(countRow.total, pageNum, pageSize),
      counts,
      meta: {
        billing_cycles: getActiveBillingCycles(),
      },
    };
  }

  static async getPackageCounts() {
    const [[[planRow]], [[itemRow]]] = await Promise.all([
      pool.query(`
        SELECT
          COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END), 0) AS active,
          COALESCE(SUM(CASE WHEN status = 2 THEN 1 ELSE 0 END), 0) AS inactive
        FROM subscription_plans
        WHERE status IN (1, 2)
      `),
      pool.query(`
        SELECT
          COUNT(*) AS total_items,
          COALESCE(SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END), 0) AS active_items
        FROM subscription_items
        WHERE status IN (1, 2)
      `),
    ]);
    const total = Number(planRow.total) || 0;
    const active = Number(planRow.active) || 0;
    const inactive = Number(planRow.inactive) || 0;
    return {
      total,
      active,
      inactive,
      total_items: Number(itemRow.total_items) || 0,
      active_items: Number(itemRow.active_items) || 0,
    };
  }

  static async getPackageById(id) {
    const [rows] = await pool.query(
      `SELECT sp.*,
              (SELECT COUNT(*) FROM school_subscriptions ss WHERE ss.plan_id = sp.id AND ss.status != 'rejected') AS subscriber_count
       FROM subscription_plans sp
       WHERE sp.id = ? AND sp.status IN (1, 2) LIMIT 1`,
      [id]
    );
    if (!rows[0]) return null;
    const pkg = rows[0];
    const [items] = await pool.query(
      'SELECT * FROM subscription_items WHERE sub_id = ? AND status IN (1, 2) ORDER BY FIELD(item_type, "module", "feature"), id ASC',
      [id]
    );
    pkg.items = items || [];
    return enrichPackageRow(pkg);
  }

  static async createPackage({
    plan_name,
    plan_code,
    plan_group,
    tier_rank = 1,
    description,
    price,
    original_price = null,
    billing_cycle,
    free_trial_days = 0,
    max_students = 0,
    included_storage_gb = 0,
    included_sms_credits = 0,
    is_popular = 0,
    status = 1,
    items = [],
  }) {
    if (!billing_cycle) {
      throw new Error('billing_cycle is required.');
    }
    const cycleMeta = getCycleMeta(billing_cycle);
    if (!cycleMeta || Number(cycleMeta.status) !== 1) {
      throw new Error(`Invalid or inactive billing_cycle '${billing_cycle}'. It must be an active cycle in billing_cycle_master.`);
    }
    const normalizedCycle = cycleMeta.code;

    const cleanCode = (plan_code || plan_name.toLowerCase().replace(/[^a-z0-9]/g, '_')).trim();
    const cleanGroup = (
      plan_group ||
      plan_name
        .toLowerCase()
        .replace(/\b(monthly|quarterly|half[\s_-]*yearly|annual|yearly|trial|plan|package)\b/gi, '')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') ||
      cleanCode
    ).trim();

    const isTrialCycle = String(normalizedCycle).toLowerCase() === 'trial';
    const parsedPrice = isTrialCycle ? 0 : (parseFloat(price) || 0);
    const rawOriginal =
      !isTrialCycle && original_price !== null && original_price !== undefined && original_price !== ''
        ? parseFloat(original_price)
        : null;
    const normalizedOriginalPrice =
      rawOriginal !== null && !isNaN(rawOriginal) && rawOriginal > parsedPrice
        ? Number(rawOriginal.toFixed(2))
        : null;
    const normalizedTierRank = isTrialCycle ? 0 : Math.max(1, parseInt(tier_rank, 10) || 1);

    const mergedItems = normalizePlanItems(items);

    const [result] = await pool.query(
      `INSERT INTO subscription_plans
         (plan_name, plan_code, plan_group, tier_rank, description, price, original_price, billing_cycle, free_trial_days, max_students, max_teachers, included_storage_gb, included_sms_credits, is_popular, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, NOW())`,
      [
        plan_name.trim(),
        cleanCode,
        cleanGroup,
        normalizedTierRank,
        description || '',
        parsedPrice,
        normalizedOriginalPrice,
        normalizedCycle,
        Math.max(0, parseInt(free_trial_days, 10) || 0),
        Math.max(0, parseInt(max_students, 10) || 0),
        Math.max(0, parseInt(included_storage_gb, 10) || 0),
        Math.max(0, parseInt(included_sms_credits, 10) || 0),
        Number(is_popular) ? 1 : 0,
        parseInt(status, 10) === 2 ? 2 : 1,
      ]
    );
    const newId = result.insertId;

    if (mergedItems.length > 0) {
      await SubscriptionItemModel.syncItemsForPlan(newId, mergedItems);
    }

    return newId;
  }

  static async updatePackage(id, data = {}) {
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
    } = data;

    const updates = ['max_teachers = 0'];
    const params = [];

    if (plan_name !== undefined) { updates.push('plan_name = ?'); params.push(plan_name.trim()); }
    if (plan_code !== undefined) { updates.push('plan_code = ?'); params.push(plan_code.trim()); }
    if (plan_group !== undefined && String(plan_group).trim() !== '') {
      updates.push('plan_group = ?');
      params.push(String(plan_group).trim());
    } else if (plan_name !== undefined) {
      const autoGroup = (
        plan_name
          .toLowerCase()
          .replace(/\b(monthly|quarterly|half[\s_-]*yearly|annual|yearly|trial|plan|package)\b/gi, '')
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '') ||
        (plan_code || plan_name).toLowerCase().replace(/[^a-z0-9]+/g, '_')
      ).trim();
      updates.push('plan_group = ?');
      params.push(autoGroup);
    }
    const [[existingRow]] = await pool.query(
      'SELECT billing_cycle, price FROM subscription_plans WHERE id = ? LIMIT 1',
      [id]
    );

    let effectiveCycleCode = String(existingRow?.billing_cycle || '').toLowerCase();
    if (billing_cycle !== undefined) {
      const cycleMeta = getCycleMeta(billing_cycle);
      if (!cycleMeta || Number(cycleMeta.status) === 4) {
        throw new Error(`Invalid billing_cycle '${billing_cycle}'. It does not exist in billing_cycle_master.`);
      }
      effectiveCycleCode = String(cycleMeta.code).toLowerCase();
      updates.push('billing_cycle = ?');
      params.push(cycleMeta.code);
    }

    const isTrialCycle = effectiveCycleCode === 'trial';

    if (isTrialCycle) {
      updates.push('tier_rank = ?', 'price = ?', 'original_price = ?');
      params.push(0, 0, null);
    } else {
      if (tier_rank !== undefined) {
        updates.push('tier_rank = ?');
        params.push(Math.max(1, parseInt(tier_rank, 10) || 1));
      }
      if (price !== undefined) {
        updates.push('price = ?');
        params.push(parseFloat(price) || 0);
      }
      if (original_price !== undefined) {
        let normalizedOriginal = null;
        if (original_price !== null && original_price !== '') {
          const parsedOrig = parseFloat(original_price);
          const comparePrice =
            price !== undefined ? parseFloat(price) || 0 : parseFloat(existingRow?.price) || 0;
          if (!isNaN(parsedOrig) && parsedOrig > comparePrice) {
            normalizedOriginal = Number(parsedOrig.toFixed(2));
          }
        }
        updates.push('original_price = ?');
        params.push(normalizedOriginal);
      }
    }
    if (description !== undefined) { updates.push('description = ?'); params.push(description); }
    if (free_trial_days !== undefined) { updates.push('free_trial_days = ?'); params.push(Math.max(0, parseInt(free_trial_days, 10) || 0)); }
    if (max_students !== undefined) { updates.push('max_students = ?'); params.push(Math.max(0, parseInt(max_students, 10) || 0)); }
    if (included_storage_gb !== undefined) { updates.push('included_storage_gb = ?'); params.push(Math.max(0, parseInt(included_storage_gb, 10) || 0)); }
    if (included_sms_credits !== undefined) { updates.push('included_sms_credits = ?'); params.push(Math.max(0, parseInt(included_sms_credits, 10) || 0)); }
    if (is_popular !== undefined) { updates.push('is_popular = ?'); params.push(Number(is_popular) ? 1 : 0); }
    if (status !== undefined) {
      updates.push('status = ?');
      params.push(parseInt(status, 10));
    }

    const shouldSyncItems = items !== undefined;
    const mergedItemsToSync = shouldSyncItems ? normalizePlanItems(items) : [];

    if (updates.length > 0) {
      params.push(id);
      await pool.query(`UPDATE subscription_plans SET ${updates.join(', ')}, updated_at = NOW() WHERE id = ? AND status != 4`, params);
    }

    if (shouldSyncItems) {
      await SubscriptionItemModel.syncItemsForPlan(id, mergedItemsToSync);
    }

    return true;
  }

  static async deletePackage(id) {
    await pool.query('UPDATE subscription_items SET status = 4, updated_at = NOW() WHERE sub_id = ? AND status != 4', [id]);
    const [res] = await pool.query('UPDATE subscription_plans SET status = 4, updated_at = NOW() WHERE id = ? AND status != 4', [id]);
    return { softDeleted: true, affectedRows: res.affectedRows };
  }

  static async togglePackageStatus(id, status) {
    const [result] = await pool.query(
      'UPDATE subscription_plans SET status = ?, updated_at = NOW() WHERE id = ? AND status != 4',
      [parseInt(status, 10), id]
    );
    return result.affectedRows > 0;
  }

  // ========================================================
  // 6. SMS CREDIT PRICING SETTINGS
  // ========================================================
  static async getNotificationPricing() {
    const [rows] = await pool.query(
      "SELECT * FROM notification_pricing_master WHERE status IN (1, 2) AND LOWER(channel) = 'sms' ORDER BY id ASC"
    );
    return rows || [];
  }

  static async updateNotificationPricing(items = []) {
    if (!Array.isArray(items)) return await this.getNotificationPricing();

    for (const entry of items) {
      const ch = String(entry.channel || '').toLowerCase();
      if (ch !== 'sms') continue;

      const unitPrice = Math.max(0, parseFloat(entry.unit_price) || 0);
      const minQty = Math.max(1, parseInt(entry.min_qty, 10) || 1);
      const packName = String(entry.pack_name || '').trim();
      const desc = entry.description !== undefined ? String(entry.description || '') : null;
      const parsedStatus = Number(entry.status);
      const status = [1, 2, 4].includes(parsedStatus) ? parsedStatus : 1;

      await pool.query(
        `INSERT INTO notification_pricing_master (channel, pack_name, unit_price, min_qty, description, status)
         VALUES (?, ?, ?, ?, COALESCE(?, ''), ?)
         ON DUPLICATE KEY UPDATE
           pack_name = VALUES(pack_name),
           unit_price = VALUES(unit_price),
           min_qty = VALUES(min_qty),
           description = COALESCE(?, description),
           status = VALUES(status)`,
        [ch, packName, unitPrice, minQty, desc, status, desc]
      );
    }

    NotificationRecordModel.invalidateRateCache();
    return await this.getNotificationPricing();
  }

  static async toggleNotificationPricingStatus(idOrChannel, rawStatus) {
    const parsedId = parseInt(idOrChannel, 10);
    const channel = String(idOrChannel || '').trim().toLowerCase();

    if (!(parsedId > 0) && channel !== 'sms') {
      return null;
    }

    const [existingRows] = await pool.query(
      parsedId > 0
        ? "SELECT * FROM notification_pricing_master WHERE id = ? AND LOWER(channel) = 'sms' AND status != 4 LIMIT 1"
        : "SELECT * FROM notification_pricing_master WHERE LOWER(channel) = 'sms' AND status != 4 LIMIT 1",
      parsedId > 0 ? [parsedId] : []
    );

    if (!existingRows.length) return null;
    const existing = existingRows[0];

    const parsedStatus = Number(rawStatus);
    const nextStatus = [1, 2, 4].includes(parsedStatus)
      ? parsedStatus
      : Number(existing.status) === 1
      ? 2
      : 1;

    await pool.query(
      'UPDATE notification_pricing_master SET status = ? WHERE id = ?',
      [nextStatus, existing.id]
    );

    NotificationRecordModel.invalidateRateCache();

    const [updatedRows] = await pool.query(
      'SELECT * FROM notification_pricing_master WHERE id = ? LIMIT 1',
      [existing.id]
    );
    return updatedRows[0] || null;
  }

  static async getNotificationBuyers(options = {}) {
    const search = options.search ? String(options.search).trim() : '';
    const page = Math.max(1, parseInt(options.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(options.limit, 10) || 10));
    const offset = (page - 1) * limit;

    const smsWalletFilter = '(w.sms_balance > 0 OR w.total_sms_purchased > 0 OR w.total_sms_used > 0)';
    const whereClauses = ['sm.status IN (1, 2)', smsWalletFilter];
    const params = [];

    if (search) {
      whereClauses.push(
        '(sm.school_name LIKE ? OR sm.email LIKE ? OR sm.phone_number LIKE ? OR sm.school_code LIKE ?)'
      );
      const likeTerm = `%${search}%`;
      params.push(likeTerm, likeTerm, likeTerm, likeTerm);
    }

    const whereSql = `WHERE ${whereClauses.join(' AND ')}`;

    const [[summary]] = await pool.query(
      `SELECT
         COUNT(w.id) AS total_schools,
         COALESCE(SUM(w.sms_balance), 0) AS total_sms_balance,
         COALESCE(SUM(w.total_sms_purchased), 0) AS total_sms_purchased,
         COALESCE(SUM(w.total_sms_used), 0) AS total_sms_used
       FROM school_notification_wallets w
       JOIN school_master sm ON sm.id = w.school_id
       WHERE sm.status IN (1, 2) AND ${smsWalletFilter}`
    );

    const [[revRow]] = await pool.query(
      `SELECT COALESCE(SUM(l.total_amount), 0) AS total_revenue
       FROM school_notification_ledger l
       JOIN school_master sm ON sm.id = l.school_id
       WHERE sm.status IN (1, 2) AND l.entry_type = 'credit' AND LOWER(l.channel) = 'sms'`
    );

    const [[countRow]] = await pool.query(
      `SELECT COUNT(w.id) AS total
       FROM school_notification_wallets w
       JOIN school_master sm ON sm.id = w.school_id
       ${whereSql}`,
      params
    );

    const totalItems = Number(countRow?.total) || 0;
    const totalPages = Math.max(1, Math.ceil(totalItems / limit));

    const [rows] = await pool.query(
      `SELECT
         w.id,
         w.school_id,
         sm.school_name,
         sm.school_code,
         sm.email AS school_email,
         sm.phone_number AS school_phone,
         sm.status AS school_status,
         w.sms_balance,
         w.total_sms_purchased,
         w.total_sms_used,
         w.updated_at,
         COALESCE((
           SELECT SUM(l.total_amount)
           FROM school_notification_ledger l
           WHERE l.school_id = w.school_id AND l.entry_type = 'credit' AND LOWER(l.channel) = 'sms'
         ), 0) AS total_amount_spent
       FROM school_notification_wallets w
       JOIN school_master sm ON sm.id = w.school_id
       ${whereSql}
       ORDER BY w.updated_at DESC, w.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    await SubscriptionSchemaModel.initTable();

    const [pendingOrderRows] = await pool.query(
      `SELECT
         o.id,
         o.order_no,
         o.school_id,
         sm.school_name,
         sm.school_code,
         sm.email AS school_email,
         sm.phone_number AS school_phone,
         o.notifications_amount,
         o.subtotal_amount,
         o.discount_amount,
         o.coupon_code,
         o.grand_total,
         o.payment_method,
         o.utr_number,
         o.bank_account_id,
         bam.bank_name AS company_bank_name,
         bam.account_title AS company_bank_title,
         bam.beneficiary_name AS company_bank_beneficiary,
         bam.account_number AS company_account_number,
         bam.ifsc_code AS company_ifsc_code,
         o.payload_snapshot_json,
         o.status,
         o.created_at
       FROM subscription_payment_orders o
       JOIN school_master sm ON sm.id = o.school_id
       LEFT JOIN bank_account_master bam ON o.bank_account_id = bam.id
       WHERE o.order_type = 'addon_only'
         AND o.notifications_amount > 0
         AND o.status = 'pending_verification'
       ORDER BY o.id DESC`
    );

    const pendingOrders = (pendingOrderRows || [])
      .map((po) => {
        let smsUnits = 0;
        try {
          const snap = po.payload_snapshot_json ? JSON.parse(po.payload_snapshot_json) : {};
          const notifs = snap?.breakdown?.notifications || [];
          for (const n of notifs) {
            const ch = String(n.channel || n.type || '').toLowerCase();
            if (ch === 'sms') smsUnits += parseInt(n.quantity, 10) || 0;
          }
        } catch (_) {}
        return {
          id: po.id,
          order_no: po.order_no,
          school_id: po.school_id,
          school_name: po.school_name,
          school_code: po.school_code,
          school_email: po.school_email,
          school_phone: po.school_phone,
          sms_units: smsUnits,
          sms_qty: smsUnits,
          notifications_amount: parseFloat(po.notifications_amount) || 0,
          discount_amount: parseFloat(po.discount_amount) || 0,
          coupon_code: po.coupon_code || null,
          grand_total: parseFloat(po.grand_total) || 0,
          payment_method: po.payment_method,
          utr_number: po.utr_number,
          offline_transaction_ref: po.utr_number,
          bank_account_id: po.bank_account_id || null,
          company_bank_name: po.company_bank_name || null,
          company_bank_title: po.company_bank_title || null,
          company_bank_beneficiary: po.company_bank_beneficiary || null,
          company_account_number: po.company_account_number || null,
          company_ifsc_code: po.company_ifsc_code || null,
          status: po.status,
          created_at: po.created_at,
        };
      })
      .filter((po) => po.sms_units > 0);

    return {
      buyers: rows || [],
      pending_orders: pendingOrders,
      counts: {
        total_schools: Number(summary?.total_schools) || 0,
        total_sms_balance: Number(summary?.total_sms_balance) || 0,
        total_sms_purchased: Number(summary?.total_sms_purchased) || 0,
        total_sms_used: Number(summary?.total_sms_used) || 0,
        total_revenue: Number(revRow?.total_revenue) || 0,
        pending_orders_count: pendingOrders.length,
      },
      pagination: {
        total: totalItems,
        page,
        limit,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
        total_items: totalItems,
        total_pages: totalPages,
        current_page: page,
        per_page: limit,
        has_next_page: page < totalPages,
        has_prev_page: page > 1,
      },
    };
  }

  static async approveAddonOrder(orderId, { verifiedBy = null, verificationNotes = '' } = {}) {
    await SubscriptionSchemaModel.initTable();
    const [ordRows] = await pool.query(
      'SELECT id, order_type, status, activated_subscription_id FROM subscription_payment_orders WHERE id = ? LIMIT 1',
      [orderId]
    );
    const ord = ordRows[0];
    if (!ord) {
      const err = new Error('Payment order record not found.');
      err.statusCode = 404;
      throw err;
    }
    if (ord.status === 'rejected') {
      const err = new Error(
        'Cannot approve an already rejected payment order because its bundled items and coupons were cancelled. Ask the school to submit a fresh order with a valid UTR.'
      );
      err.statusCode = 400;
      throw err;
    }
    if (ord && ord.order_type !== 'addon_only' && ord.activated_subscription_id) {
      return await this.approveSubscription(ord.activated_subscription_id, {
        verifiedBy,
        verificationNotes,
      });
    }
    return await SubscriptionFulfillmentService.approveOfflineAddonOrder({
      orderId,
      adminId: verifiedBy,
      verificationNotes,
    });
  }

  static async rejectAddonOrder(orderId, { verifiedBy = null, rejectionReason = '' } = {}) {
    await SubscriptionSchemaModel.initTable();
    const [ordRows] = await pool.query(
      'SELECT id, order_type, activated_subscription_id FROM subscription_payment_orders WHERE id = ? LIMIT 1',
      [orderId]
    );
    const ord = ordRows[0];
    if (ord && ord.order_type !== 'addon_only' && ord.activated_subscription_id) {
      return await this.rejectSubscription(ord.activated_subscription_id, {
        verifiedBy,
        rejectionReason,
      });
    }
    return await SubscriptionFulfillmentService.rejectOfflineAddonOrder({
      orderId,
      adminId: verifiedBy,
      reason: rejectionReason,
    });
  }

  static async getNotificationBuyerLedger(schoolId) {
    const [rows] = await pool.query(
      `SELECT id, school_id, channel, entry_type, units, balance_after, unit_price, total_amount, payment_order_id, reference_note, created_at
       FROM school_notification_ledger
       WHERE school_id = ? AND LOWER(channel) = 'sms'
       ORDER BY created_at DESC, id DESC
       LIMIT 50`,
      [schoolId]
    );
    return rows || [];
  }

  // ========================================================
  // 7. COUPON MANAGEMENT (Delegates to CouponModel)
  // ========================================================
  static async getAllCoupons(options = {}) {
    return await CouponModel.getAll(options);
  }

  static async getCouponById(id) {
    return await CouponModel.getById(id);
  }

  static async createCoupon(data) {
    return await CouponModel.create(data);
  }

  static async updateCoupon(id, data) {
    return await CouponModel.update(id, data);
  }

  static async deleteCoupon(id) {
    return await CouponModel.delete(id);
  }

  static async toggleCouponStatus(id, status) {
    return await CouponModel.toggleStatus(id, status);
  }

  static async validateCoupon(code, orderAmount, schoolId = null, options = {}) {
    return await CouponModel.validateCoupon(code, orderAmount, schoolId, options);
  }

  static async recordCouponUsage(couponId, schoolId, subscriptionId, discountAmount) {
    return await CouponModel.recordCouponUsage(couponId, schoolId, subscriptionId, discountAmount);
  }
}

module.exports = SaasAdminModel;
