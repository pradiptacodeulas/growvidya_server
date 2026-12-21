const { pool } = require('../config/db.config');

let _cachedRates = null;
let _cachedAt = 0;
const RATE_CACHE_TTL_MS = 60 * 1000;

class NotificationRecordModel {
  /**
   * Clear in-memory pricing cache whenever Super Admin updates `notification_pricing_master`
   */
  static invalidateRateCache() {
    _cachedRates = null;
    _cachedAt = 0;
  }

  /**
   * Dynamically resolve per-unit SMS rate strictly from `notification_pricing_master`
   */
  static async getDynamicRates() {
    const now = Date.now();
    if (_cachedRates && now - _cachedAt < RATE_CACHE_TTL_MS) {
      return _cachedRates;
    }

    const rates = { SMS: 0 };
    try {
      const [rows] = await pool.query(
        "SELECT channel, unit_price FROM notification_pricing_master WHERE status = 1 AND LOWER(channel) = 'sms'"
      );
      for (const r of rows) {
        const ch = String(r.channel || '').toUpperCase();
        if (ch === 'SMS') {
          rates.SMS = parseFloat(r.unit_price) || 0;
        }
      }
      _cachedRates = rates;
      _cachedAt = now;
    } catch (_) {}

    return rates;
  }

  /**
   * Check whether a school's SMS wallet has sufficient prepaid credits
   */
  static async checkWalletCredits(schoolId, channel = 'sms', requiredUnits = 1) {
    const parsedSchoolId = parseInt(schoolId, 10);
    const ch = String(channel || 'sms').toLowerCase();
    const units = Math.max(1, parseInt(requiredUnits, 10) || 1);
    if (!parsedSchoolId || ch !== 'sms') {
      return { allowed: true, balance: 0 };
    }

    const [rows] = await pool.query(
      'SELECT sms_balance FROM school_notification_wallets WHERE school_id = ? LIMIT 1',
      [parsedSchoolId]
    );
    const balance = rows.length > 0 ? parseInt(rows[0].sms_balance, 10) || 0 : 0;

    return {
      allowed: balance >= units,
      balance,
      required: units,
      channel: 'sms',
    };
  }

  /**
   * Atomically reserve SMS credits up-front using a single row-locked transaction.
   * Caps reservation up to available sms_balance (concurrency-safe for bulk SMS dispatch).
   */
  static async reserveSmsCredits({
    schoolId,
    requestedUnits = 1,
    referenceNote = null,
  }) {
    const parsedSchoolId = parseInt(schoolId, 10);
    const reqUnits = Math.max(1, parseInt(requestedUnits, 10) || 1);
    if (!parsedSchoolId) {
      return { allowed: false, reservedUnits: 0, balanceBefore: 0, balanceAfter: 0, unitCost: 0 };
    }

    const rates = await NotificationRecordModel.getDynamicRates();
    const unitCost = parseFloat(rates.SMS) || 0;

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [rows] = await conn.query(
        'SELECT * FROM school_notification_wallets WHERE school_id = ? LIMIT 1 FOR UPDATE',
        [parsedSchoolId]
      );
      if (rows.length === 0) {
        await conn.commit();
        return { allowed: false, reservedUnits: 0, balanceBefore: 0, balanceAfter: 0, unitCost };
      }

      const wallet = rows[0];
      const currentBalance = parseInt(wallet.sms_balance, 10) || 0;
      const reservedUnits = Math.min(currentBalance, reqUnits);
      if (reservedUnits <= 0) {
        await conn.commit();
        return {
          allowed: false,
          reservedUnits: 0,
          balanceBefore: currentBalance,
          balanceAfter: currentBalance,
          unitCost,
        };
      }

      const balanceAfter = currentBalance - reservedUnits;
      await conn.query(
        `UPDATE school_notification_wallets
         SET sms_balance = ?, total_sms_used = total_sms_used + ?
         WHERE school_id = ?`,
        [balanceAfter, reservedUnits, parsedSchoolId]
      );

      const totalAmt = Math.round(reservedUnits * unitCost * 100) / 100;
      await conn.query(
        `INSERT INTO school_notification_ledger
           (school_id, channel, entry_type, units, balance_after, unit_price, total_amount, reference_note)
         VALUES (?, 'sms', 'debit', ?, ?, ?, ?, ?)`,
        [
          parsedSchoolId,
          reservedUnits,
          balanceAfter,
          unitCost,
          totalAmt,
          referenceNote || `Reserved ${reservedUnits} SMS unit(s)`,
        ]
      );

      await conn.commit();
      return {
        allowed: true,
        reservedUnits,
        balanceBefore: currentBalance,
        balanceAfter,
        unitCost,
      };
    } catch (err) {
      await conn.rollback();
      console.error('[NotificationRecordModel.reserveSmsCredits Error]:', err.message);
      return { allowed: false, reservedUnits: 0, balanceBefore: 0, balanceAfter: 0, unitCost };
    } finally {
      conn.release();
    }
  }

  /**
   * Atomically refund unused/failed reserved SMS credits back to `school_notification_wallets`
   * and record an adjustment entry in `school_notification_ledger`.
   */
  static async refundUnusedSmsCredits({
    schoolId,
    refundUnits = 0,
    unitCost = null,
    referenceNote = null,
  }) {
    const parsedSchoolId = parseInt(schoolId, 10);
    const unitsToRefund = parseInt(refundUnits, 10) || 0;
    if (!parsedSchoolId || unitsToRefund <= 0) {
      return { refunded: false, refundedUnits: 0 };
    }

    const resolvedUnitCost =
      unitCost !== null && unitCost !== undefined
        ? parseFloat(unitCost) || 0
        : parseFloat((await NotificationRecordModel.getDynamicRates()).SMS) || 0;

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [rows] = await conn.query(
        'SELECT * FROM school_notification_wallets WHERE school_id = ? LIMIT 1 FOR UPDATE',
        [parsedSchoolId]
      );
      if (rows.length === 0) {
        await conn.commit();
        return { refunded: false, refundedUnits: 0 };
      }

      const wallet = rows[0];
      const currentBalance = parseInt(wallet.sms_balance, 10) || 0;
      const balanceAfter = currentBalance + unitsToRefund;

      await conn.query(
        `UPDATE school_notification_wallets
         SET sms_balance = ?, total_sms_used = GREATEST(0, total_sms_used - ?)
         WHERE school_id = ?`,
        [balanceAfter, unitsToRefund, parsedSchoolId]
      );

      const totalAmt = Math.round(unitsToRefund * resolvedUnitCost * 100) / 100;
      await conn.query(
        `INSERT INTO school_notification_ledger
           (school_id, channel, entry_type, units, balance_after, unit_price, total_amount, reference_note)
         VALUES (?, 'sms', 'adjustment', ?, ?, ?, ?, ?)`,
        [
          parsedSchoolId,
          unitsToRefund,
          balanceAfter,
          resolvedUnitCost,
          totalAmt,
          referenceNote || `Refunded ${unitsToRefund} failed SMS unit(s)`,
        ]
      );

      await conn.commit();
      return { refunded: true, refundedUnits: unitsToRefund, balanceAfter };
    } catch (err) {
      await conn.rollback();
      console.error('[NotificationRecordModel.refundUnusedSmsCredits Error]:', err.message);
      return { refunded: false, refundedUnits: 0 };
    } finally {
      conn.release();
    }
  }

  /**
   * Atomically debit sent SMS units from `school_notification_wallets` and record in `school_notification_ledger`
   */
  static async debitWalletCredits({
    schoolId,
    channel = 'sms',
    units = 1,
    unitCost = 0,
    referenceNote = null,
  }) {
    const parsedSchoolId = parseInt(schoolId, 10);
    const ch = String(channel || 'sms').toLowerCase();
    const deductUnits = Math.max(1, parseInt(units, 10) || 1);
    if (!parsedSchoolId || ch !== 'sms') {
      return { debited: false };
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [rows] = await conn.query(
        'SELECT * FROM school_notification_wallets WHERE school_id = ? LIMIT 1 FOR UPDATE',
        [parsedSchoolId]
      );
      if (rows.length === 0) {
        await conn.commit();
        return { debited: false, balance_after: 0 };
      }

      const wallet = rows[0];
      const currentBalance = parseInt(wallet.sms_balance, 10) || 0;
      const actualDebit = Math.min(currentBalance, deductUnits);
      if (actualDebit <= 0) {
        await conn.commit();
        return { debited: false, balance_after: currentBalance };
      }

      const balanceAfter = currentBalance - actualDebit;
      await conn.query(
        `UPDATE school_notification_wallets
         SET sms_balance = ?, total_sms_used = total_sms_used + ?
         WHERE school_id = ?`,
        [balanceAfter, actualDebit, parsedSchoolId]
      );

      const totalAmt = Math.round(actualDebit * (parseFloat(unitCost) || 0) * 10000) / 10000;
      await conn.query(
        `INSERT INTO school_notification_ledger
           (school_id, channel, entry_type, units, balance_after, unit_price, total_amount, reference_note)
         VALUES (?, 'sms', 'debit', ?, ?, ?, ?, ?)`,
        [
          parsedSchoolId,
          actualDebit,
          balanceAfter,
          parseFloat(unitCost) || 0,
          totalAmt,
          referenceNote || `Sent ${actualDebit} SMS unit(s)`,
        ]
      );

      await conn.commit();
      return { debited: true, debited_units: actualDebit, balance_after: balanceAfter };
    } catch (err) {
      await conn.rollback();
      console.error('[NotificationRecordModel.debitWalletCredits Error]:', err.message);
      return { debited: false };
    } finally {
      conn.release();
    }
  }

  /**
   * Log an SMS notification record (using dynamic rate from `notification_pricing_master` + optional atomic wallet deduction)
   */
  static async logSms({
    school_id = null,
    branch_id = null,
    recipient_phone,
    message,
    recipient_name = null,
    recipient_role = 'other',
    recipient_id = null,
    category = 'general',
    title = null,
    status = 'pending',
    units_count = 1,
    provider = null,
    provider_message_id = null,
    provider_response = null,
    dlt_template_id = null,
    dlt_entity_id = null,
    sender_id = null,
    sender_role = 'system',
    error_message = null,
    billable = true,
    skipWalletDebit = false,
    unitCostOverride = null,
  }) {
    const rates = unitCostOverride === null ? await NotificationRecordModel.getDynamicRates() : null;
    const unit_cost = billable
      ? unitCostOverride !== null
        ? parseFloat(unitCostOverride) || 0
        : rates.SMS
      : 0;
    const normalizedUnits = Math.max(1, parseInt(units_count, 10) || 1);
    const isBillable = Boolean(billable) && ['sent', 'delivered'].includes(status);
    const total_cost = isBillable ? unit_cost * normalizedUnits : 0.0000;
    const sent_at = ['sent', 'delivered'].includes(status) ? new Date() : null;

    const query = `
      INSERT INTO notification_records (
        school_id, branch_id, channel, category, title, message,
        recipient_role, recipient_id, recipient_name, recipient_phone,
        units_count, unit_cost, total_cost, currency, status,
        provider, provider_message_id, provider_response, error_message,
        dlt_template_id, dlt_entity_id, sender_id, sender_role, sent_at
      ) VALUES (?, ?, 'sms', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    const [result] = await pool.query(query, [
      school_id,
      branch_id,
      category,
      title,
      message,
      recipient_role,
      recipient_id,
      recipient_name,
      recipient_phone,
      normalizedUnits,
      unit_cost,
      total_cost,
      status,
      provider,
      provider_message_id,
      provider_response ? JSON.stringify(provider_response) : null,
      error_message,
      dlt_template_id,
      dlt_entity_id,
      sender_id,
      sender_role,
      sent_at,
    ]);

    if (isBillable && school_id && !skipWalletDebit) {
      await NotificationRecordModel.debitWalletCredits({
        schoolId: school_id,
        channel: 'sms',
        units: normalizedUnits,
        unitCost: unit_cost,
        referenceNote: `SMS #${result.insertId} (${category})`,
      });
    }

    return { id: result.insertId, channel: 'sms', unit_cost, total_cost, status };
  }

  /**
   * Update status of an existing SMS record (e.g. from gateway webhook callback)
   */
  static async updateStatus(id, {
    status,
    provider_message_id = null,
    provider_response = null,
    error_message = null,
    delivered_at = null,
  }) {
    const existing = await this.getById(id);
    const isSms = existing && String(existing.channel || '').toLowerCase() === 'sms';
    const wasBillable = isSms && ['sent', 'delivered'].includes(existing.status);
    const becomesBillable = isSms && !wasBillable && ['sent', 'delivered'].includes(status);

    const updates = ['status = ?'];
    const params = [status];

    if (becomesBillable) {
      const rates = await NotificationRecordModel.getDynamicRates();
      const unitCost = rates.SMS ?? (parseFloat(existing.unit_cost) || 0);
      const units = Math.max(1, parseInt(existing.units_count, 10) || 1);
      updates.push('unit_cost = ?', 'total_cost = ?', 'sent_at = COALESCE(sent_at, NOW())');
      params.push(unitCost, unitCost * units);
    }

    if (provider_message_id) {
      updates.push('provider_message_id = ?');
      params.push(provider_message_id);
    }
    if (provider_response) {
      updates.push('provider_response = ?');
      params.push(typeof provider_response === 'string' ? provider_response : JSON.stringify(provider_response));
    }
    if (error_message !== undefined) {
      updates.push('error_message = ?');
      params.push(error_message);
    }
    if (status === 'delivered') {
      updates.push('delivered_at = COALESCE(?, NOW())');
      params.push(delivered_at);
    }

    params.push(id);
    const query = `UPDATE notification_records SET ${updates.join(', ')} WHERE id = ?`;
    await pool.query(query, params);

    if (becomesBillable && existing?.school_id) {
      const rates = await NotificationRecordModel.getDynamicRates();
      await NotificationRecordModel.debitWalletCredits({
        schoolId: existing.school_id,
        channel: 'sms',
        units: Math.max(1, parseInt(existing.units_count, 10) || 1),
        unitCost: rates.SMS || 0,
        referenceNote: `SMS #${id} delivered`,
      });
    }

    return this.getById(id);
  }

  /**
   * Get single SMS notification record by ID
   */
  static async getById(id) {
    const [rows] = await pool.query('SELECT * FROM notification_records WHERE id = ?', [id]);
    return rows[0] || null;
  }

  /**
   * List SMS records with filters and pagination
   */
  static async list({
    school_id = null,
    branch_id = null,
    category = null,
    status = null,
    recipient_role = null,
    search = '',
    start_date = null,
    end_date = null,
    page = 1,
    limit = 20,
  } = {}) {
    const conditions = ["LOWER(channel) = 'sms'"];
    const params = [];

    if (school_id) {
      conditions.push('school_id = ?');
      params.push(parseInt(school_id, 10));
    }
    if (branch_id && Number(branch_id) > 0) {
      conditions.push('branch_id = ?');
      params.push(parseInt(branch_id, 10));
    }
    if (category) {
      conditions.push('category = ?');
      params.push(category);
    }
    if (status) {
      conditions.push('status = ?');
      params.push(status);
    }
    if (recipient_role) {
      conditions.push('recipient_role = ?');
      params.push(recipient_role);
    }
    if (start_date) {
      conditions.push('created_at >= ?');
      params.push(`${start_date} 00:00:00`);
    }
    if (end_date) {
      conditions.push('created_at <= ?');
      params.push(`${end_date} 23:59:59`);
    }
    if (search && search.trim()) {
      const term = `%${search.trim()}%`;
      conditions.push('(recipient_name LIKE ? OR recipient_phone LIKE ? OR title LIKE ? OR message LIKE ?)');
      params.push(term, term, term, term);
    }

    const where = `WHERE ${conditions.join(' AND ')}`;
    const offset = (Math.max(1, parseInt(page, 10)) - 1) * parseInt(limit, 10);

    const [countResult] = await pool.query(`SELECT COUNT(*) AS total FROM notification_records ${where}`, params);
    const total = countResult[0].total;

    const listQuery = `
      SELECT * FROM notification_records
      ${where}
      ORDER BY id DESC
      LIMIT ? OFFSET ?
    `;
    const [rows] = await pool.query(listQuery, [...params, parseInt(limit, 10), offset]);

    return {
      total,
      page: parseInt(page, 10),
      limit: parseInt(limit, 10),
      totalPages: Math.ceil(total / limit),
      data: rows,
    };
  }

  /**
   * Summary of SMS costs and delivery counts
   */
  static async getCostSummary({ school_id = null, branch_id = null, start_date = null, end_date = null } = {}) {
    const conditions = ["LOWER(channel) = 'sms'"];
    const params = [];

    if (school_id) {
      conditions.push('school_id = ?');
      params.push(parseInt(school_id, 10));
    }
    if (branch_id && Number(branch_id) > 0) {
      conditions.push('branch_id = ?');
      params.push(parseInt(branch_id, 10));
    }
    if (start_date) {
      conditions.push('created_at >= ?');
      params.push(`${start_date} 00:00:00`);
    }
    if (end_date) {
      conditions.push('created_at <= ?');
      params.push(`${end_date} 23:59:59`);
    }

    const where = `WHERE ${conditions.join(' AND ')}`;

    const query = `
      SELECT
        COUNT(*) AS total_records,
        SUM(CASE WHEN status IN ('sent', 'delivered') THEN 1 ELSE 0 END) AS total_sent,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS total_failed,
        SUM(CASE WHEN status IN ('pending', 'queued') THEN 1 ELSE 0 END) AS total_pending,
        SUM(CASE WHEN status IN ('sent', 'delivered') THEN units_count ELSE 0 END) AS billable_units,
        COALESCE(SUM(total_cost), 0.0000) AS total_cost_inr
      FROM notification_records
      ${where}
    `;

    const [rows] = await pool.query(query, params);
    const dynamicRates = await NotificationRecordModel.getDynamicRates();
    const r = rows[0] || {};

    const smsStats = {
      total_records: Number(r.total_records || 0),
      total_sent: Number(r.total_sent || 0),
      total_failed: Number(r.total_failed || 0),
      total_pending: Number(r.total_pending || 0),
      billable_units: Number(r.billable_units || 0),
      total_cost_inr: Number(Number(r.total_cost_inr || 0).toFixed(4)),
    };

    return {
      rates: dynamicRates,
      sms: smsStats,
      overall: {
        total_records: smsStats.total_records,
        total_sent: smsStats.total_sent,
        total_failed: smsStats.total_failed,
        total_cost_inr: smsStats.total_cost_inr,
        currency: 'INR',
      },
    };
  }
}

module.exports = NotificationRecordModel;
