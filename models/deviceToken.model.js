const { pool } = require('../config/db.config');
const crypto = require('crypto');
const DataScope = require('../utils/dataScope.util');

class DeviceTokenModel {
  /**
   * Ensure user_device_tokens supports role = 'saas_admin'
   */
  static async initTable() {
    try {
      const [dtCols] = await pool.query("SHOW COLUMNS FROM user_device_tokens LIKE 'role'");
      if (dtCols[0] && !String(dtCols[0].Type).includes('saas_admin')) {
        await pool.query(
          "ALTER TABLE user_device_tokens MODIFY COLUMN role ENUM('student','parent','teacher','admin','staff','saas_admin','other') NOT NULL COMMENT 'User role'"
        );
      }
    } catch (err) {
      console.error('Error initializing deviceToken ENUM columns:', err.message);
    }
  }

  /**
   * Expand logical user roles to the stored ENUM roles used in `user_device_tokens`.
   * School staff, admins, and drivers authenticate via the Admin/Staff portal and
   * are stored under 'admin' or 'staff'.
   */
  static expandRoleAliases(role) {
    const normalized = String(role || '').toLowerCase().trim();
    if (!normalized) return [];
    if (['admin', 'staff', 'user', 'driver'].includes(normalized)) {
      return ['admin', 'staff'];
    }
    return [normalized];
  }

  /**
   * Prune revoked/expired device tokens older than `olderThanDays` to prevent table bloat.
   */
  static async pruneInactiveTokens(olderThanDays = 30) {
    const days = Math.max(1, Number(olderThanDays) || 30);
    const [result] = await pool.query(
      `DELETE FROM user_device_tokens
       WHERE is_active = 0
         AND updated_at < DATE_SUB(NOW(), INTERVAL ? DAY)`,
      [days]
    );
    return { deletedRows: result.affectedRows || 0 };
  }

  /**
   * Helper to compute a consistent SHA-256 hash for a token or web push subscription endpoint
   */
  static computeHash(tokenInput) {
    let raw = '';
    if (typeof tokenInput === 'string') {
      try {
        const parsed = JSON.parse(tokenInput);
        raw = parsed.endpoint || tokenInput;
      } catch {
        raw = tokenInput;
      }
    } else if (tokenInput && typeof tokenInput === 'object') {
      raw = tokenInput.endpoint || JSON.stringify(tokenInput);
    }
    return crypto.createHash('sha256').update(String(raw).trim()).digest('hex');
  }

  /**
   * Register or update a device token (upserts based on unique endpoint_hash)
   */
  static async registerToken({
    school_id,
    user_id,
    role,
    branch_id = null,
    device_type,
    token,
    device_name = null,
    user_agent = null,
  }) {
    const normalizedRole = String(role || '').toLowerCase();
    const resolvedSchoolId = normalizedRole === 'saas_admin' ? 0 : Number(school_id);

    if ((normalizedRole !== 'saas_admin' && !resolvedSchoolId) || !user_id || !normalizedRole || !device_type || !token) {
      throw new Error('school_id, user_id, role, device_type, and token are required.');
    }

    const tokenStr = typeof token === 'object' ? JSON.stringify(token) : String(token).trim();
    const endpointHash = this.computeHash(token);
    const normalizedDeviceType = String(device_type).toLowerCase();

    let resolvedBranchId = DataScope.parseBranchId(branch_id);
    if (!resolvedBranchId && user_id && resolvedSchoolId && normalizedRole !== 'saas_admin') {
      if (normalizedRole === 'student') {
        try {
          const [sRow] = await pool.query('SELECT branch_id FROM student_master WHERE id = ? AND school_id = ? LIMIT 1', [user_id, resolvedSchoolId]);
          if (sRow.length && sRow[0].branch_id) resolvedBranchId = sRow[0].branch_id;
        } catch (e) {}
      } else if (normalizedRole === 'teacher') {
        try {
          const [tRow] = await pool.query('SELECT branch_id FROM teacher_master WHERE id = ? AND school_id = ? LIMIT 1', [user_id, resolvedSchoolId]);
          if (tRow.length && tRow[0].branch_id) resolvedBranchId = tRow[0].branch_id;
        } catch (e) {}
      } else if (normalizedRole === 'parent') {
        try {
          const [pRow] = await pool.query('SELECT branch_id FROM parent_info WHERE id = ? AND school_id = ? LIMIT 1', [user_id, resolvedSchoolId]);
          if (pRow.length && pRow[0].branch_id) resolvedBranchId = pRow[0].branch_id;
        } catch (e) {}
      } else {
        try {
          const [uRow] = await pool.query('SELECT branch_id FROM user_master WHERE id = ? AND school_id = ? LIMIT 1', [user_id, resolvedSchoolId]);
          if (uRow.length && uRow[0].branch_id) resolvedBranchId = uRow[0].branch_id;
        } catch (e) {}
      }
    }

    // Deactivate any other user session registered on this physical browser endpoint
    await pool.query(
      `UPDATE user_device_tokens 
       SET is_active = 0 
       WHERE endpoint_hash = ? AND (user_id != ? OR role != ?)`,
      [endpointHash, user_id, normalizedRole]
    );

    const query = `
      INSERT INTO user_device_tokens (
        school_id, branch_id, user_id, role, device_type, token, endpoint_hash,
        device_name, user_agent, is_active, last_used_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP)
      ON DUPLICATE KEY UPDATE
        school_id = VALUES(school_id),
        branch_id = VALUES(branch_id),
        device_type = VALUES(device_type),
        token = VALUES(token),
        device_name = COALESCE(VALUES(device_name), device_name),
        user_agent = COALESCE(VALUES(user_agent), user_agent),
        is_active = 1,
        last_used_at = CURRENT_TIMESTAMP
    `;

    const [result] = await pool.query(query, [
      resolvedSchoolId,
      resolvedBranchId,
      user_id,
      normalizedRole,
      normalizedDeviceType,
      tokenStr,
      endpointHash,
      device_name,
      user_agent ? String(user_agent).substring(0, 255) : null,
    ]);

    return { success: true, endpointHash, affectedRows: result.affectedRows };
  }

  /**
   * Revoke/deactivate a token on user logout
   */
  static async unregisterToken({ user_id, role, token = null, endpoint_hash = null }) {
    let hash = endpoint_hash;
    if (!hash && token) {
      hash = this.computeHash(token);
    }

    if (hash) {
      const query = `
        UPDATE user_device_tokens
        SET is_active = 0
        WHERE endpoint_hash = ? AND user_id = ? AND role = ?
      `;
      const [result] = await pool.query(query, [hash, user_id, String(role).toLowerCase()]);
      return { success: true, affectedRows: result.affectedRows };
    }

    // Fallback: unregister all tokens for user on this role
    const query = `
      UPDATE user_device_tokens
      SET is_active = 0
      WHERE user_id = ? AND role = ?
    `;
    const [result] = await pool.query(query, [user_id, String(role).toLowerCase()]);
    return { success: true, affectedRows: result.affectedRows };
  }

  /**
   * Expand parent_info.id values across all active sibling parent_info profiles sharing
   * the same global parent_master.id so cross-school/cross-branch push alerts reach the
   * parent's registered mobile device even while another school is selected.
   */
  static async expandSiblingParentProfileIds(profileIds = []) {
    const cleanIds = Array.from(
      new Set((profileIds || []).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))
    );
    if (cleanIds.length === 0) return [];

    try {
      const ph = cleanIds.map(() => '?').join(',');
      const [accRows] = await pool.query(
        `SELECT DISTINCT parent_id FROM parent_info WHERE id IN (${ph}) AND parent_id IS NOT NULL`,
        cleanIds
      );
      const accountIds = (accRows || []).map((r) => Number(r.parent_id)).filter((x) => x > 0);
      if (accountIds.length === 0) return cleanIds;

      const accPh = accountIds.map(() => '?').join(',');
      const [siblingRows] = await pool.query(
        `SELECT DISTINCT id FROM parent_info WHERE parent_id IN (${accPh}) AND status = 1`,
        accountIds
      );
      const expanded = new Set(cleanIds);
      for (const r of siblingRows || []) {
        if (r.id) expanded.add(Number(r.id));
      }
      return Array.from(expanded);
    } catch (_) {
      return cleanIds;
    }
  }

  static _dedupeDeviceRows(rows = []) {
    const seen = new Set();
    const out = [];
    for (const r of rows || []) {
      const key = r.endpoint_hash || `${r.role}_${r.user_id}_${r.token}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(r);
      }
    }
    return out;
  }

  /**
   * Fetch all active device tokens for a specific user
   */
  static async getActiveTokensForUser(userId, role, schoolId = null) {
    const resolvedRoles = this.expandRoleAliases(role);
    if (resolvedRoles.length === 0) return [];

    // Multi-school parent expansion: deliver pushes regardless of which school profile is currently selected
    if (resolvedRoles.includes('parent')) {
      const siblingIds = await this.expandSiblingParentProfileIds([userId]);
      if (siblingIds.length === 0) return [];
      const ph = siblingIds.map(() => '?').join(',');
      const [rows] = await pool.query(
        `SELECT id, school_id, branch_id, user_id, role, device_type, token, endpoint_hash, device_name, last_used_at
         FROM user_device_tokens
         WHERE user_id IN (${ph}) AND role = 'parent' AND is_active = 1`,
        siblingIds
      );
      return this._dedupeDeviceRows(rows);
    }

    const roleClause =
      resolvedRoles.length === 1
        ? 'role = ?'
        : `role IN (${resolvedRoles.map(() => '?').join(', ')})`;

    let query = `
      SELECT id, school_id, branch_id, user_id, role, device_type, token, endpoint_hash, device_name, last_used_at
      FROM user_device_tokens
      WHERE user_id = ? AND ${roleClause} AND is_active = 1
    `;
    const params = [userId, ...resolvedRoles];

    if (schoolId !== null && schoolId !== undefined) {
      query += ` AND school_id = ?`;
      params.push(schoolId);
    }

    const [rows] = await pool.query(query, params);
    return rows;
  }

  /**
   * Fetch active web push tokens for SaaS Super Admins & permitted Sub-Admins
   */
  static async getActiveWebTokensForSaasAdmins(targetAdminIds = null, includeSuperAdmins = true) {
    let adminIds = [];

    if (Array.isArray(targetAdminIds) && targetAdminIds.length > 0) {
      const explicitIds = targetAdminIds.map((id) => Number(id)).filter(Boolean);
      if (includeSuperAdmins) {
        const [superRows] = await pool.query(
          `SELECT id FROM saas_admin_users WHERE status = 1 AND role = 'superadmin'`
        );
        const superIds = superRows.map((r) => Number(r.id)).filter(Boolean);
        adminIds = Array.from(new Set([...explicitIds, ...superIds]));
      } else {
        adminIds = explicitIds;
      }
    } else {
      const [adminRows] = await pool.query(`
        SELECT DISTINCT sau.id
        FROM saas_admin_users sau
        LEFT JOIN saas_roles sr ON sau.role_id = sr.id
        LEFT JOIN saas_role_permissions srp
          ON srp.role_id = sr.id AND srp.module_key = 'support_tickets'
        WHERE sau.status = 1
          AND (
            sau.role = 'superadmin'
            OR (sr.status = 1 AND (srp.can_view = 1 OR srp.can_manage = 1 OR srp.can_edit = 1))
          )
      `);
      adminIds = adminRows.map((r) => Number(r.id)).filter(Boolean);
    }

    if (adminIds.length === 0) return [];

    const placeholders = adminIds.map(() => '?').join(',');
    const [rows] = await pool.query(
      `SELECT id, school_id, user_id, role, device_type, token, endpoint_hash, device_name, last_used_at
       FROM user_device_tokens
       WHERE role = 'saas_admin'
         AND device_type = 'web'
         AND is_active = 1
         AND user_id IN (${placeholders})`,
      adminIds
    );
    return rows;
  }

  /**
   * Fetch all active device tokens for a school/branch, optionally filtered by target roles
   */
  static async getActiveTokensForRoles(roles = null, schoolId = null, branchId = null) {
    const normalizedRoles = Array.isArray(roles)
      ? roles.map((r) => String(r).toLowerCase().trim()).filter(Boolean)
      : [];
    const filterByRole = normalizedRoles.length > 0 && !normalizedRoles.includes('all');

    let query = `
      SELECT udt.id, udt.school_id, udt.branch_id, udt.user_id, udt.role, udt.device_type, udt.token, udt.endpoint_hash, udt.device_name, udt.last_used_at
      FROM user_device_tokens udt
      LEFT JOIN user_master um
        ON udt.role = 'admin'
       AND um.id = udt.user_id
       AND um.school_id = udt.school_id
       AND um.status = 1
      WHERE udt.is_active = 1 AND udt.role != 'saas_admin'
    `;
    const params = [];

    if (filterByRole) {
      const placeholders = normalizedRoles.map(() => '?').join(',');
      query += ` AND udt.role IN (${placeholders})`;
      params.push(...normalizedRoles);
    }

    if (schoolId) {
      query += ` AND udt.school_id = ?`;
      params.push(schoolId);
    }

    const parsedBranchId = DataScope.parseBranchId(branchId);
    if (parsedBranchId) {
      // Only verified Super Admins (role = 'admin' AND user_master.admin_type = 1) with NULL branch_id
      // receive cross-branch broadcasts; all non-SuperAdmin devices are strictly isolated by branch_id.
      query += ` AND (udt.branch_id = ? OR (udt.branch_id IS NULL AND udt.role = 'admin' AND um.admin_type = 1))`;
      params.push(parsedBranchId);
    }

    const [rows] = await pool.query(query, params);

    // Also include active mobile devices of parents belonging to this school/branch whose device
    // token is currently registered under a sibling parent_info profile in another school/branch.
    const includesParents = !filterByRole || normalizedRoles.includes('parent');
    if (includesParents && schoolId) {
      try {
        let pSql = `SELECT p.id FROM parent_info p WHERE p.school_id = ? AND p.status = 1`;
        const pParams = [schoolId];
        if (parsedBranchId) {
          pSql += ` AND (
            p.branch_id = ?
            OR EXISTS (
              SELECT 1 FROM student_to_parent stp
              JOIN student_master s ON stp.student_id = s.id
              WHERE (stp.father_id = p.id OR stp.mother_id = p.id OR stp.guardian_id = p.id)
                AND s.school_id = p.school_id
                AND (s.status = 1 OR s.status = '1')
                AND s.branch_id = ?
            )
          )`;
          pParams.push(parsedBranchId, parsedBranchId);
        }
        const [schoolParentRows] = await pool.query(pSql, pParams);
        const schoolParentIds = (schoolParentRows || []).map((r) => Number(r.id)).filter((x) => x > 0);
        if (schoolParentIds.length > 0) {
          const siblingIds = await this.expandSiblingParentProfileIds(schoolParentIds);
          if (siblingIds.length > 0) {
            const ph = siblingIds.map(() => '?').join(',');
            const [parentTokens] = await pool.query(
              `SELECT id, school_id, branch_id, user_id, role, device_type, token, endpoint_hash, device_name, last_used_at
               FROM user_device_tokens
               WHERE is_active = 1 AND role = 'parent' AND user_id IN (${ph})`,
              siblingIds
            );
            return this._dedupeDeviceRows([...(rows || []), ...(parentTokens || [])]);
          }
        }
      } catch (_) {}
    }

    return rows;
  }

  /**
   * Fetch active device tokens for a targeted list of recipients ({ id, role })
   */
  static async getActiveTokensForTargetedRecipients(recipients = [], schoolId = null, branchId = null) {
    if (!recipients || recipients.length === 0) return [];

    const roleMap = {};
    for (const r of recipients) {
      const id = Number(r.id);
      if (!id) continue;
      for (const mappedRole of this.expandRoleAliases(r.role)) {
        if (!roleMap[mappedRole]) roleMap[mappedRole] = new Set();
        roleMap[mappedRole].add(id);
      }
    }

    const parentIds = roleMap.parent ? Array.from(roleMap.parent) : [];
    delete roleMap.parent;

    const allRows = [];

    // 1. Non-parent recipients remain strictly scoped to schoolId & branchId
    const nonParentRoles = Object.keys(roleMap);
    if (nonParentRoles.length > 0) {
      const clauses = [];
      const params = [];
      for (const role of nonParentRoles) {
        const ids = Array.from(roleMap[role]);
        clauses.push(`(udt.role = ? AND udt.user_id IN (${ids.map(() => '?').join(',')}))`);
        params.push(role, ...ids);
      }

      let query = `
        SELECT udt.id, udt.school_id, udt.branch_id, udt.user_id, udt.role, udt.device_type, udt.token, udt.endpoint_hash, udt.device_name, udt.last_used_at
        FROM user_device_tokens udt
        LEFT JOIN user_master um
          ON udt.role = 'admin'
         AND um.id = udt.user_id
         AND um.school_id = udt.school_id
         AND um.status = 1
        WHERE udt.is_active = 1 AND (${clauses.join(' OR ')})
      `;
      if (schoolId) {
        query += ` AND udt.school_id = ?`;
        params.push(schoolId);
      }

      const parsedBranchId = DataScope.parseBranchId(branchId);
      if (parsedBranchId) {
        query += ` AND (udt.branch_id = ? OR (udt.branch_id IS NULL AND udt.role = 'admin' AND um.admin_type = 1))`;
        params.push(parsedBranchId);
      }

      const [rows] = await pool.query(query, params);
      if (rows && rows.length > 0) allRows.push(...rows);
    }

    // 2. Parent recipients expand across sibling parent_info profiles sharing the same global parent_master
    if (parentIds.length > 0) {
      const siblingIds = await this.expandSiblingParentProfileIds(parentIds);
      if (siblingIds.length > 0) {
        const ph = siblingIds.map(() => '?').join(',');
        const [pRows] = await pool.query(
          `SELECT id, school_id, branch_id, user_id, role, device_type, token, endpoint_hash, device_name, last_used_at
           FROM user_device_tokens
           WHERE is_active = 1 AND role = 'parent' AND user_id IN (${ph})`,
          siblingIds
        );
        if (pRows && pRows.length > 0) allRows.push(...pRows);
      }
    }

    return this._dedupeDeviceRows(allRows);
  }

  /**
   * Deactivate an expired or invalid token reported by push gateways (FCM/Expo/WebPush 410)
   */
  static async deactivateToken(endpointHash) {
    if (!endpointHash) return;
    await pool.query(
      `UPDATE user_device_tokens SET is_active = 0 WHERE endpoint_hash = ?`,
      [endpointHash]
    );
  }
}

module.exports = DeviceTokenModel;
