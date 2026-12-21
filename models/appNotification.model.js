const { pool } = require('../config/db.config');

const EFFECTIVE_IS_READ_SQL =
  '(CASE WHEN r.id IS NOT NULL THEN r.is_read = 1 ELSE n.id <= COALESCE(s.last_read_all_id, 0) END)';

function safeParseDataJson(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function normalizeBranchId(branchId) {
  if (branchId === null || branchId === undefined || branchId === '') return null;
  if (String(branchId).trim().toLowerCase() === 'all') return null;
  const parsed = Number(branchId);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function formatNotificationRow(row) {
  return {
    id: Number(row.id),
    school_id: Number(row.school_id),
    branch_id: row.branch_id !== null && row.branch_id !== undefined ? Number(row.branch_id) : null,
    scope: row.scope,
    title: row.title,
    body: row.body ?? '',
    category: row.category || 'general',
    event_key: row.event_key || null,
    data: safeParseDataJson(row.data_json),
    is_read: Boolean(Number(row.is_read)),
    read_at: row.read_at || null,
    created_at: row.created_at,
  };
}

/**
 * In-App Notification Model
 * Supports user-targeted notifications, multi-recipient notifications, and role/branch broadcasts
 * with strict school_id tenant isolation, per-user read/unread overrides, mark-all watermark,
 * and per-user dismissal.
 */
class AppNotificationModel {
  /**
   * Canonicalize school portal roles:
   * - 'staff', 'user', 'driver' -> 'admin'
   * - 'admin', 'teacher', 'parent', 'student' -> lowercase
   */
  static normalizeRole(role) {
    const raw = String(role || '').trim().toLowerCase();
    if (!raw) return 'admin';
    if (raw === 'admin' || raw === 'staff' || raw === 'user' || raw === 'driver') return 'admin';
    if (raw === 'teacher' || raw === 'parent' || raw === 'student') return raw;
    if (raw.includes('teacher')) return 'teacher';
    if (raw.includes('parent') || raw.includes('guardian')) return 'parent';
    if (raw.includes('student')) return 'student';
    return 'admin';
  }

  /**
   * Normalize a target roles list for role-broadcast notifications.
   * Returns `null` when roles is null/empty or contains 'all' (school-wide broadcast).
   * Otherwise returns a deduplicated, sorted array of canonical roles (e.g. ['admin', 'teacher']).
   */
  static normalizeRolesList(roles) {
    if (roles === null || roles === undefined) return null;

    const rawList = Array.isArray(roles)
      ? roles
      : typeof roles === 'string'
        ? roles.split(',')
        : [roles];

    const cleaned = rawList
      .map((r) => String(r || '').trim().toLowerCase())
      .filter(Boolean);

    if (cleaned.length === 0 || cleaned.includes('all')) {
      return null;
    }

    const normalizedSet = new Set(cleaned.map((r) => this.normalizeRole(r)));
    const sorted = Array.from(normalizedSet).sort();
    return sorted.length > 0 ? sorted : null;
  }

  /**
   * Idempotent startup guard for the 3 in-app notification tables.
   */
  static async initTable() {
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS app_notifications (
          id BIGINT(20) UNSIGNED NOT NULL AUTO_INCREMENT,
          school_id INT(11) NOT NULL,
          branch_id INT(11) DEFAULT NULL,
          scope ENUM('user','roles') NOT NULL DEFAULT 'user',
          target_user_id INT(11) DEFAULT NULL,
          target_role VARCHAR(32) DEFAULT NULL,
          target_roles VARCHAR(128) DEFAULT NULL,
          title VARCHAR(255) NOT NULL,
          body TEXT DEFAULT NULL,
          category VARCHAR(50) NOT NULL DEFAULT 'general',
          event_key VARCHAR(128) DEFAULT NULL,
          data_json LONGTEXT DEFAULT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          KEY idx_app_notif_user (school_id, scope, target_user_id, target_role, id),
          KEY idx_app_notif_roles (school_id, scope, branch_id, id),
          KEY idx_app_notif_category (school_id, category, id),
          KEY idx_app_notif_event_key (school_id, event_key)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS app_notification_reads (
          id BIGINT(20) UNSIGNED NOT NULL AUTO_INCREMENT,
          notification_id BIGINT(20) UNSIGNED NOT NULL,
          school_id INT(11) NOT NULL,
          user_id INT(11) NOT NULL,
          role VARCHAR(32) NOT NULL,
          is_read TINYINT(1) NOT NULL DEFAULT 1,
          is_dismissed TINYINT(1) NOT NULL DEFAULT 0,
          read_at TIMESTAMP NULL DEFAULT NULL,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uniq_notif_user (notification_id, school_id, user_id, role),
          KEY idx_notif_reads_actor (school_id, user_id, role, is_read, is_dismissed)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      await pool.query(`
        CREATE TABLE IF NOT EXISTS app_notification_user_state (
          school_id INT(11) NOT NULL,
          user_id INT(11) NOT NULL,
          role VARCHAR(32) NOT NULL,
          last_read_all_id BIGINT(20) UNSIGNED NOT NULL DEFAULT 0,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (school_id, user_id, role)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
    } catch (err) {
      console.error('[AppNotificationModel] Error ensuring notification tables:', err.message);
    }
  }

  /**
   * Resolve canonical state user ID and all target user IDs for an actor.
   * For parents, expands all active sibling `parent_info.id` profiles belonging to the
   * same `parent_master.id` (`parent_id`) within the same `school_id`, using the lowest
   * ID as `canonicalUserId` so read/dismiss/watermark state stays unified across profiles.
   */
  static async resolveActorUserIds({ school_id, user_id, role, parentAccountId = null }) {
    const sid = Number(school_id);
    const uid = Number(user_id);
    if (!sid || !uid) {
      throw new Error('Valid school_id and user_id are required');
    }
    const normRole = this.normalizeRole(role);
    if (normRole !== 'parent') {
      return { canonicalUserId: uid, targetUserIds: [uid] };
    }

    let accountId = Number(parentAccountId) || null;
    if (!accountId) {
      const [rows] = await pool.query(
        'SELECT parent_id FROM parent_info WHERE id = ? AND school_id = ? LIMIT 1',
        [uid, sid]
      );
      accountId = rows?.[0]?.parent_id ? Number(rows[0].parent_id) : null;
    }

    const idSet = new Set([uid]);
    if (accountId && accountId > 0) {
      const [sibRows] = await pool.query(
        'SELECT id FROM parent_info WHERE parent_id = ? AND school_id = ? AND status = 1 ORDER BY id ASC',
        [accountId, sid]
      );
      for (const row of sibRows || []) {
        const pid = Number(row.id);
        if (pid > 0) {
          idSet.add(pid);
        }
      }
    }

    const targetUserIds = Array.from(idSet).sort((a, b) => a - b);
    return {
      canonicalUserId: targetUserIds[0],
      targetUserIds,
    };
  }

  /**
   * Build reusable FROM/JOIN/WHERE visibility clause & parameters for an actor.
   * Wildcard visibility across all branches (`branch_id IS NULL`) is ONLY granted when `isSuperAdmin === true`.
   * For non-SuperAdmins without a branch, only school-wide (`n.branch_id IS NULL`) role broadcasts are visible.
   */
  static _buildVisibilityQueryParts({
    school_id,
    branch_id = null,
    user_id,
    role,
    isSuperAdmin = false,
    is_super_admin = false,
    targetUserIds = null,
    stateUserId = null,
  }) {
    const sid = Number(school_id);
    const uid = Number(user_id);
    if (!sid || !uid) {
      throw new Error('Valid school_id and user_id are required');
    }
    const normRole = this.normalizeRole(role);
    const bid = normalizeBranchId(branch_id);
    const isSuper = Boolean(isSuperAdmin || is_super_admin);
    const effectiveStateUserId = Number(stateUserId || uid);
    const cleanedTargetIds =
      Array.isArray(targetUserIds) && targetUserIds.length > 0
        ? Array.from(
            new Set(
              targetUserIds
                .map((id) => Number(id))
                .filter((id) => Number.isFinite(id) && id > 0)
            )
          )
        : [uid];
    const effectiveTargetIds = cleanedTargetIds.length > 0 ? cleanedTargetIds : [uid];
    const targetPlaceholders = effectiveTargetIds.map(() => '?').join(',');

    let roleBranchClause;
    const roleBranchParams = [];
    if (isSuper && bid === null) {
      roleBranchClause = '1 = 1';
    } else if (bid !== null) {
      roleBranchClause = '(n.branch_id IS NULL OR n.branch_id = ?)';
      roleBranchParams.push(bid);
    } else {
      roleBranchClause = 'n.branch_id IS NULL';
    }

    const fromJoinWhere = `
      FROM app_notifications n
      LEFT JOIN app_notification_reads r
        ON r.notification_id = n.id
       AND r.school_id = ?
       AND r.user_id = ?
       AND r.role = ?
      LEFT JOIN app_notification_user_state s
        ON s.school_id = ?
       AND s.user_id = ?
       AND s.role = ?
      WHERE n.school_id = ?
        AND COALESCE(r.is_dismissed, 0) = 0
        AND (
          (n.scope = 'user' AND n.target_user_id IN (${targetPlaceholders}) AND n.target_role = ?)
          OR
          (
            n.scope = 'roles'
            AND (n.target_roles IS NULL OR FIND_IN_SET(?, n.target_roles) > 0)
            AND ${roleBranchClause}
          )
        )
    `;

    const params = [
      sid,
      effectiveStateUserId,
      normRole,
      sid,
      effectiveStateUserId,
      normRole,
      sid,
      ...effectiveTargetIds,
      normRole,
      normRole,
      ...roleBranchParams,
    ];

    return {
      sid,
      uid: effectiveStateUserId,
      normRole,
      bid,
      isSuperAdmin: isSuper,
      targetUserIds: effectiveTargetIds,
      stateUserId: effectiveStateUserId,
      fromJoinWhere,
      params,
    };
  }

  /**
   * Insert a single user-scoped notification.
   */
  static async createUserNotification({
    school_id,
    branch_id = null,
    user_id,
    role,
    title,
    body = '',
    category = 'general',
    event_key = null,
    data = {},
  }) {
    const sid = Number(school_id);
    const uid = Number(user_id);
    if (!sid || !uid) {
      throw new Error('Valid school_id and user_id are required to create user notification');
    }

    const normRole = this.normalizeRole(role);
    const bid = normalizeBranchId(branch_id);
    const safeTitle = String(title || 'Notification').trim().slice(0, 255);
    const safeBody = body !== null && body !== undefined ? String(body) : '';
    const safeCategory = String(category || 'general').trim().slice(0, 50) || 'general';
    const safeEventKey = event_key ? String(event_key).trim().slice(0, 128) : null;
    const safeData = data && typeof data === 'object' ? data : {};
    const dataJson = JSON.stringify(safeData);

    const [result] = await pool.execute(
      `INSERT INTO app_notifications (
        school_id, branch_id, scope, target_user_id, target_role, target_roles,
        title, body, category, event_key, data_json
      ) VALUES (?, ?, 'user', ?, ?, NULL, ?, ?, ?, ?, ?)`,
      [sid, bid, uid, normRole, safeTitle, safeBody, safeCategory, safeEventKey, dataJson]
    );

    return {
      id: Number(result.insertId),
      school_id: sid,
      branch_id: bid,
      scope: 'user',
      title: safeTitle,
      body: safeBody,
      category: safeCategory,
      event_key: safeEventKey,
      data: safeData,
      is_read: false,
      read_at: null,
      created_at: new Date().toISOString(),
    };
  }

  /**
   * Deduplicate recipients by `${normalizeRole(r.role)}_${Number(r.id)}` and bulk-insert
   * user-scoped notification rows.
   * Returns array of `{ user_id, role, notification }`.
   */
  static async createTargetedNotifications({
    school_id,
    branch_id = null,
    recipients = [],
    title,
    body = '',
    category = 'general',
    event_key = null,
    data = {},
  }) {
    const sid = Number(school_id);
    if (!sid) {
      throw new Error('Valid school_id is required to create targeted notifications');
    }
    if (!Array.isArray(recipients) || recipients.length === 0) {
      return [];
    }

    const seen = new Set();
    const uniqueRecipients = [];
    for (const r of recipients) {
      const uid = Number(r?.id ?? r?.user_id ?? r?.userId);
      if (!uid || !Number.isFinite(uid)) continue;
      const normRole = this.normalizeRole(r?.role);
      const key = `${normRole}_${uid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueRecipients.push({ user_id: uid, role: normRole });
    }

    if (uniqueRecipients.length === 0) {
      return [];
    }

    // Collapse sibling parent_info profiles sharing the same non-null parent_id
    // so one parent account never receives duplicate inbox rows for a single event.
    let dedupedRecipients = uniqueRecipients;
    const parentRecipients = uniqueRecipients.filter((rec) => rec.role === 'parent');
    if (parentRecipients.length > 1) {
      const parentProfileIds = parentRecipients.map((rec) => rec.user_id);
      const placeholders = parentProfileIds.map(() => '?').join(',');
      const [pRows] = await pool.query(
        `SELECT id, parent_id FROM parent_info WHERE school_id = ? AND id IN (${placeholders})`,
        [sid, ...parentProfileIds]
      );
      const profileToAccount = new Map();
      for (const row of pRows || []) {
        const pid = Number(row.id);
        const accId = row.parent_id ? Number(row.parent_id) : null;
        if (pid > 0 && accId && accId > 0) {
          profileToAccount.set(pid, accId);
        }
      }

      const seenParentAccounts = new Set();
      dedupedRecipients = [];
      for (const rec of uniqueRecipients) {
        if (rec.role === 'parent') {
          const accId = profileToAccount.get(rec.user_id);
          if (accId) {
            if (seenParentAccounts.has(accId)) continue;
            seenParentAccounts.add(accId);
          }
        }
        dedupedRecipients.push(rec);
      }
    }

    const bid = normalizeBranchId(branch_id);
    const safeTitle = String(title || 'Notification').trim().slice(0, 255);
    const safeBody = body !== null && body !== undefined ? String(body) : '';
    const safeCategory = String(category || 'general').trim().slice(0, 50) || 'general';
    const safeEventKey = event_key ? String(event_key).trim().slice(0, 128) : null;
    const safeData = data && typeof data === 'object' ? data : {};
    const dataJson = JSON.stringify(safeData);
    const createdAt = new Date().toISOString();

    const results = [];
    const CHUNK_SIZE = 500;

    for (let i = 0; i < dedupedRecipients.length; i += CHUNK_SIZE) {
      const chunk = dedupedRecipients.slice(i, i + CHUNK_SIZE);
      const values = chunk.map((rec) => [
        sid,
        bid,
        'user',
        rec.user_id,
        rec.role,
        null,
        safeTitle,
        safeBody,
        safeCategory,
        safeEventKey,
        dataJson,
      ]);

      const [insertRes] = await pool.query(
        `INSERT INTO app_notifications (
          school_id, branch_id, scope, target_user_id, target_role, target_roles,
          title, body, category, event_key, data_json
        ) VALUES ?`,
        [values]
      );

      const firstId = Number(insertRes.insertId);
      chunk.forEach((rec, idx) => {
        results.push({
          user_id: rec.user_id,
          role: rec.role,
          notification: {
            id: firstId + idx,
            school_id: sid,
            branch_id: bid,
            scope: 'user',
            title: safeTitle,
            body: safeBody,
            category: safeCategory,
            event_key: safeEventKey,
            data: safeData,
            is_read: false,
            read_at: null,
            created_at: createdAt,
          },
        });
      });
    }

    return results;
  }

  /**
   * Insert a single role-broadcast notification (school-wide if roles is null/all,
   * or scoped to specific canonical roles + optional branch_id).
   */
  static async createRoleBroadcastNotification({
    school_id,
    branch_id = null,
    roles = null,
    title,
    body = '',
    category = 'general',
    event_key = null,
    data = {},
  }) {
    const sid = Number(school_id);
    if (!sid) {
      throw new Error('Valid school_id is required to create role broadcast notification');
    }

    const normalizedRoles = this.normalizeRolesList(roles);
    const targetRolesCsv = normalizedRoles ? normalizedRoles.join(',') : null;
    const bid = normalizeBranchId(branch_id);
    const safeTitle = String(title || 'Notification').trim().slice(0, 255);
    const safeBody = body !== null && body !== undefined ? String(body) : '';
    const safeCategory = String(category || 'general').trim().slice(0, 50) || 'general';
    const safeEventKey = event_key ? String(event_key).trim().slice(0, 128) : null;
    const safeData = data && typeof data === 'object' ? data : {};
    const dataJson = JSON.stringify(safeData);

    const [result] = await pool.execute(
      `INSERT INTO app_notifications (
        school_id, branch_id, scope, target_user_id, target_role, target_roles,
        title, body, category, event_key, data_json
      ) VALUES (?, ?, 'roles', NULL, NULL, ?, ?, ?, ?, ?, ?)`,
      [sid, bid, targetRolesCsv, safeTitle, safeBody, safeCategory, safeEventKey, dataJson]
    );

    const notification = {
      id: Number(result.insertId),
      school_id: sid,
      branch_id: bid,
      scope: 'roles',
      title: safeTitle,
      body: safeBody,
      category: safeCategory,
      event_key: safeEventKey,
      data: safeData,
      is_read: false,
      read_at: null,
      created_at: new Date().toISOString(),
    };

    return { notification, normalizedRoles };
  }

  /**
   * Get integer count of visible unread notifications for a user.
   */
  static async getUnreadCount({
    school_id,
    branch_id = null,
    user_id,
    role,
    isSuperAdmin = false,
    parentAccountId = null,
  }) {
    const { canonicalUserId, targetUserIds } = await this.resolveActorUserIds({
      school_id,
      user_id,
      role,
      parentAccountId,
    });

    const { fromJoinWhere, params } = this._buildVisibilityQueryParts({
      school_id,
      branch_id,
      user_id,
      role,
      isSuperAdmin,
      targetUserIds,
      stateUserId: canonicalUserId,
    });

    const [rows] = await pool.query(
      `SELECT COUNT(*) AS unreadCount
       ${fromJoinWhere}
       AND NOT ${EFFECTIVE_IS_READ_SQL}`,
      params
    );

    return Number(rows[0]?.unreadCount || 0);
  }

  /**
   * Paginated list of visible notifications with read state and total unread badge count.
   */
  static async listNotifications({
    school_id,
    branch_id = null,
    user_id,
    role,
    isSuperAdmin = false,
    parentAccountId = null,
    page = 1,
    limit = 20,
    filter = 'all',
    category = null,
  }) {
    const parsedPage = Math.max(1, Number(page) || 1);
    const parsedLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    const offset = (parsedPage - 1) * parsedLimit;
    const normFilter = String(filter || 'all').trim().toLowerCase();
    const normCategory =
      category && String(category).trim() && String(category).trim().toLowerCase() !== 'all'
        ? String(category).trim()
        : null;

    const { canonicalUserId, targetUserIds } = await this.resolveActorUserIds({
      school_id,
      user_id,
      role,
      parentAccountId,
    });

    const { fromJoinWhere, params } = this._buildVisibilityQueryParts({
      school_id,
      branch_id,
      user_id,
      role,
      isSuperAdmin,
      targetUserIds,
      stateUserId: canonicalUserId,
    });

    let extraWhere = '';
    const extraParams = [];

    if (normFilter === 'unread') {
      extraWhere += ` AND NOT ${EFFECTIVE_IS_READ_SQL}`;
    } else if (normFilter === 'read') {
      extraWhere += ` AND ${EFFECTIVE_IS_READ_SQL}`;
    }

    if (normCategory) {
      extraWhere += ` AND n.category = ?`;
      extraParams.push(normCategory);
    }

    const baseParams = [...params, ...extraParams];

    const [countRes, rowsRes, unreadCount] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) AS total ${fromJoinWhere} ${extraWhere}`,
        baseParams
      ),
      pool.query(
        `SELECT
          n.id,
          n.school_id,
          n.branch_id,
          n.scope,
          n.title,
          n.body,
          n.category,
          n.event_key,
          n.data_json,
          n.created_at,
          ${EFFECTIVE_IS_READ_SQL} AS is_read,
          CASE WHEN r.id IS NOT NULL THEN r.read_at ELSE NULL END AS read_at
         ${fromJoinWhere}
         ${extraWhere}
         ORDER BY n.id DESC
         LIMIT ? OFFSET ?`,
        [...baseParams, parsedLimit, offset]
      ),
      this.getUnreadCount({ school_id, branch_id, user_id, role, isSuperAdmin, parentAccountId }),
    ]);

    const total = Number(countRes[0][0]?.total || 0);
    const rows = rowsRes[0] || [];

    return {
      notifications: rows.map(formatNotificationRow),
      unreadCount,
      pagination: {
        page: parsedPage,
        limit: parsedLimit,
        total,
        hasMore: offset + rows.length < total,
      },
    };
  }

  /**
   * Verify a specific notification ID is visible to the actor (tenant + scope + branch + not dismissed).
   */
  static async isNotificationVisibleToUser({
    notification_id,
    school_id,
    branch_id = null,
    user_id,
    role,
    isSuperAdmin = false,
    parentAccountId = null,
  }) {
    const nid = Number(notification_id);
    if (!nid || !Number.isFinite(nid)) return false;

    const { canonicalUserId, targetUserIds } = await this.resolveActorUserIds({
      school_id,
      user_id,
      role,
      parentAccountId,
    });

    const { fromJoinWhere, params } = this._buildVisibilityQueryParts({
      school_id,
      branch_id,
      user_id,
      role,
      isSuperAdmin,
      targetUserIds,
      stateUserId: canonicalUserId,
    });

    const [rows] = await pool.query(
      `SELECT n.id ${fromJoinWhere} AND n.id = ? LIMIT 1`,
      [...params, nid]
    );

    return rows.length > 0;
  }

  /**
   * Mark a single visible notification as read for the actor.
   */
  static async markAsRead({
    notification_id,
    school_id,
    branch_id = null,
    user_id,
    role,
    isSuperAdmin = false,
    parentAccountId = null,
  }) {
    const nid = Number(notification_id);
    const sid = Number(school_id);
    const uid = Number(user_id);
    const normRole = this.normalizeRole(role);

    const { canonicalUserId } = await this.resolveActorUserIds({
      school_id: sid,
      user_id: uid,
      role: normRole,
      parentAccountId,
    });

    const visible = await this.isNotificationVisibleToUser({
      notification_id: nid,
      school_id: sid,
      branch_id,
      user_id: uid,
      role: normRole,
      isSuperAdmin,
      parentAccountId,
    });

    if (!visible) {
      return { found: false, unreadCount: null };
    }

    await pool.execute(
      `INSERT INTO app_notification_reads (
        notification_id, school_id, user_id, role, is_read, is_dismissed, read_at
      ) VALUES (?, ?, ?, ?, 1, 0, NOW())
      ON DUPLICATE KEY UPDATE is_read = 1, read_at = NOW()`,
      [nid, sid, canonicalUserId, normRole]
    );

    const unreadCount = await this.getUnreadCount({
      school_id: sid,
      branch_id,
      user_id: uid,
      role: normRole,
      isSuperAdmin,
      parentAccountId,
    });

    return { found: true, unreadCount };
  }

  /**
   * Mark a single visible notification as unread for the actor (cleanly overrides last_read_all_id).
   */
  static async markAsUnread({
    notification_id,
    school_id,
    branch_id = null,
    user_id,
    role,
    isSuperAdmin = false,
    parentAccountId = null,
  }) {
    const nid = Number(notification_id);
    const sid = Number(school_id);
    const uid = Number(user_id);
    const normRole = this.normalizeRole(role);

    const { canonicalUserId } = await this.resolveActorUserIds({
      school_id: sid,
      user_id: uid,
      role: normRole,
      parentAccountId,
    });

    const visible = await this.isNotificationVisibleToUser({
      notification_id: nid,
      school_id: sid,
      branch_id,
      user_id: uid,
      role: normRole,
      isSuperAdmin,
      parentAccountId,
    });

    if (!visible) {
      return { found: false, unreadCount: null };
    }

    await pool.execute(
      `INSERT INTO app_notification_reads (
        notification_id, school_id, user_id, role, is_read, is_dismissed, read_at
      ) VALUES (?, ?, ?, ?, 0, 0, NULL)
      ON DUPLICATE KEY UPDATE is_read = 0, read_at = NULL`,
      [nid, sid, canonicalUserId, normRole]
    );

    const unreadCount = await this.getUnreadCount({
      school_id: sid,
      branch_id,
      user_id: uid,
      role: normRole,
      isSuperAdmin,
      parentAccountId,
    });

    return { found: true, unreadCount };
  }

  /**
   * Mark all currently visible notifications as read for the actor.
   */
  static async markAllAsRead({
    school_id,
    branch_id = null,
    user_id,
    role,
    isSuperAdmin = false,
    parentAccountId = null,
  }) {
    const { canonicalUserId, targetUserIds } = await this.resolveActorUserIds({
      school_id,
      user_id,
      role,
      parentAccountId,
    });

    const { sid, normRole, fromJoinWhere, params } = this._buildVisibilityQueryParts({
      school_id,
      branch_id,
      user_id,
      role,
      isSuperAdmin,
      targetUserIds,
      stateUserId: canonicalUserId,
    });

    const [maxRows] = await pool.query(
      `SELECT COALESCE(MAX(n.id), 0) AS maxId ${fromJoinWhere}`,
      params
    );
    const maxId = Number(maxRows[0]?.maxId || 0);

    await pool.execute(
      `INSERT INTO app_notification_user_state (school_id, user_id, role, last_read_all_id)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE last_read_all_id = GREATEST(last_read_all_id, VALUES(last_read_all_id))`,
      [sid, canonicalUserId, normRole, maxId]
    );

    // Remove explicit unread overrides (preserve dismissed rows)
    await pool.execute(
      `DELETE FROM app_notification_reads
       WHERE school_id = ? AND user_id = ? AND role = ? AND is_read = 0 AND is_dismissed = 0`,
      [sid, canonicalUserId, normRole]
    );

    return { unreadCount: 0 };
  }

  /**
   * Dismiss (hide) a visible notification for the actor.
   */
  static async dismissNotification({
    notification_id,
    school_id,
    branch_id = null,
    user_id,
    role,
    isSuperAdmin = false,
    parentAccountId = null,
  }) {
    const nid = Number(notification_id);
    const sid = Number(school_id);
    const uid = Number(user_id);
    const normRole = this.normalizeRole(role);

    const { canonicalUserId } = await this.resolveActorUserIds({
      school_id: sid,
      user_id: uid,
      role: normRole,
      parentAccountId,
    });

    const visible = await this.isNotificationVisibleToUser({
      notification_id: nid,
      school_id: sid,
      branch_id,
      user_id: uid,
      role: normRole,
      isSuperAdmin,
      parentAccountId,
    });

    if (!visible) {
      return { found: false, unreadCount: null };
    }

    await pool.execute(
      `INSERT INTO app_notification_reads (
        notification_id, school_id, user_id, role, is_read, is_dismissed, read_at
      ) VALUES (?, ?, ?, ?, 1, 1, NOW())
      ON DUPLICATE KEY UPDATE is_dismissed = 1, is_read = 1, read_at = COALESCE(read_at, NOW())`,
      [nid, sid, canonicalUserId, normRole]
    );

    const unreadCount = await this.getUnreadCount({
      school_id: sid,
      branch_id,
      user_id: uid,
      role: normRole,
      isSuperAdmin,
      parentAccountId,
    });

    return { found: true, unreadCount };
  }
}

module.exports = AppNotificationModel;
