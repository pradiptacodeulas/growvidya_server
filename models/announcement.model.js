const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');
const {
  normalizeNoticeRoles,
  mapRoleToLegacyMessageToCode,
} = require('../utils/noticeAudience.util');

const normalizeStatus = (status) => {
  if (status === undefined || status === null) return 1;
  const parsed = parseInt(status, 10);
  if (parsed === 4) return 4;
  if (parsed === 3) return 3; // Scheduled (future publish_on)
  if (parsed === 2 || parsed === 0) return 2; // Inactive / Draft
  return 1; // Active (Published)
};

const AnnouncementModel = {
  // Helper to enrich raw notice rows with message_to, parsed JSON fields, and class/section names in batch (no N+1 queries)
  async _enrichNoticeRows(notices, schoolId) {
    if (!Array.isArray(notices) || notices.length === 0) return [];

    const noticeIds = notices.map((n) => n.id);

    const [
      [allMessages],
      [allClasses],
      [allSections],
    ] = await Promise.all([
      pool
        .query(
          `SELECT notice_id, message_to FROM notice_message WHERE notice_id IN (${noticeIds
            .map(() => '?')
            .join(',')})`,
          noticeIds
        )
        .catch(() => [[]]),
      pool
        .query(`SELECT id, class_name FROM class_master WHERE school_id = ?`, [schoolId])
        .catch(() => [[]]),
      pool
        .query(`SELECT id, section_name, class_id FROM section_master WHERE school_id = ?`, [
          schoolId,
        ])
        .catch(() => [[]]),
    ]);

    const messageMap = new Map();
    for (const m of allMessages || []) {
      // Ignore corrupt legacy 0 rows caused when string role names were inserted into INT message_to
      if (m.message_to === null || m.message_to === undefined || String(m.message_to).trim() === '0') {
        continue;
      }
      const list = messageMap.get(m.notice_id) || [];
      list.push(m.message_to);
      messageMap.set(m.notice_id, list);
    }

    const classMap = new Map((allClasses || []).map((c) => [Number(c.id), c.class_name]));
    const sectionMap = new Map((allSections || []).map((s) => [Number(s.id), s.section_name]));

    const parseJson = (val) => {
      if (!val) return [];
      if (Array.isArray(val)) return val;
      try {
        const parsed = JSON.parse(val);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };

    for (const n of notices) {
      const legacyMsgTo = normalizeNoticeRoles(messageMap.get(n.id) || []);
      const cleanTargetRoles = normalizeNoticeRoles(parseJson(n.target_roles));

      // `notice.target_roles` (JSON) is the authoritative source of truth (supports dynamic custom staff roles).
      // Fall back to clean non-zero legacy `notice_message` rows only for pre-JSON historical records.
      n.target_roles = cleanTargetRoles.length > 0 ? cleanTargetRoles : legacyMsgTo;
      n.message_to = n.target_roles;
      n.target_type = n.target_type || 'all';
      n.target_classes = parseJson(n.target_classes);
      n.target_sections = parseJson(n.target_sections);
      n.target_user_ids = parseJson(n.target_user_ids);

      n.target_class_names = n.target_classes.map(
        (cid) => classMap.get(Number(cid)) || `Class ${cid}`
      );
      n.target_section_names = n.target_sections.map(
        (sid) => sectionMap.get(Number(sid)) || `Sec ${sid}`
      );
    }

    return notices;
  },

  // --- Notice Operations ---
  async getAllNotices(schoolId, branchId = null, onlyActive = false) {
    let query = `
      SELECT n.*, bm.branch_name, bm.branch_code
      FROM notice n
      LEFT JOIN branch_master bm ON n.branch_id = bm.id
      WHERE n.school_id = ? AND n.status != 4
    `;
    const params = [schoolId];
    if (onlyActive) {
      query += ` AND n.status = 1`;
    }
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND (n.branch_id = ? OR n.branch_id IS NULL)`;
      params.push(cleanBranchId);
    }
    query += ` ORDER BY COALESCE(n.publish_on, n.notice_date, n.created_at) DESC, n.id DESC`;
    const [notices] = await pool.query(query, params);

    return AnnouncementModel._enrichNoticeRows(notices, schoolId);
  },

  async getNoticesPaginated(schoolId, branchId = null, filters = {}) {
    const page = Math.max(1, parseInt(filters.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(filters.limit, 10) || 10));
    const offset = (page - 1) * limit;

    const search = String(filters.search || '').trim();
    const statusFilter =
      filters.status !== undefined && filters.status !== '' && filters.status !== 'all'
        ? Number(filters.status)
        : null;
    const targetType =
      filters.target_type && filters.target_type !== 'all_scopes'
        ? String(filters.target_type).trim()
        : '';
    const recipient =
      filters.recipient && filters.recipient !== 'Select' && filters.recipient !== 'all'
        ? String(filters.recipient).trim().toLowerCase()
        : '';
    const startDate = filters.start_date ? String(filters.start_date).trim() : '';
    const endDate = filters.end_date ? String(filters.end_date).trim() : '';

    // Base school + branch scope (for summary counts)
    let baseWhere = `WHERE n.school_id = ? AND n.status != 4`;
    const baseParams = [schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      baseWhere += ` AND (n.branch_id = ? OR n.branch_id IS NULL)`;
      baseParams.push(cleanBranchId);
    }

    // Filtered WHERE clause
    let filterWhere = baseWhere;
    const filterParams = [...baseParams];

    if (statusFilter === 1) {
      filterWhere += ` AND n.status = 1`;
    } else if (statusFilter === 2) {
      filterWhere += ` AND (n.status = 2 OR n.status = 0)`;
    } else if (statusFilter === 3) {
      filterWhere += ` AND n.status = 3`;
    }

    if (targetType) {
      if (targetType === 'all') {
        filterWhere += ` AND (n.target_type = 'all' OR n.target_type IS NULL OR n.target_type = '')`;
      } else {
        filterWhere += ` AND n.target_type = ?`;
        filterParams.push(targetType);
      }
    }

    if (search) {
      const likeTerm = `%${search}%`;
      filterWhere += ` AND (n.title LIKE ? OR n.message LIKE ?)`;
      filterParams.push(likeTerm, likeTerm);
    }

    if (recipient) {
      const roleCodeMap = {
        student: 1,
        parent: 2,
        teacher: 3,
        admin: 4,
        'super admin': 5,
        super_admin: 5,
        staff: 6,
      };
      const mappedCode = roleCodeMap[recipient] || null;

      if (recipient === 'staff') {
        // Match generic "Staff", "Admin", "Super Admin", legacy codes 4/5/6,
        // or any dynamic custom role defined in role_master for this school.
        filterWhere += ` AND (
          LOWER(COALESCE(n.target_roles, '')) LIKE '%"staff"%'
          OR LOWER(COALESCE(n.target_roles, '')) LIKE '%admin%'
          OR EXISTS (
            SELECT 1 FROM notice_message nm
            WHERE nm.notice_id = n.id AND nm.message_to IN (4, 5, 6)
          )
          OR EXISTS (
            SELECT 1 FROM role_master rm
            WHERE rm.school_id = n.school_id
              AND COALESCE(rm.status, 1) != 4
              AND LOWER(COALESCE(n.target_roles, '')) LIKE CONCAT('%"', LOWER(TRIM(rm.role_name)), '"%')
          )
        )`;
      } else {
        const likeRole = `%"${recipient}"%`;
        if (mappedCode) {
          filterWhere += ` AND (
            LOWER(COALESCE(n.target_roles, '')) LIKE ?
            OR EXISTS (
              SELECT 1 FROM notice_message nm
              WHERE nm.notice_id = n.id AND nm.message_to = ?
            )
          )`;
          filterParams.push(likeRole, mappedCode);
        } else {
          filterWhere += ` AND LOWER(COALESCE(n.target_roles, '')) LIKE ?`;
          filterParams.push(likeRole);
        }
      }
    }

    if (startDate) {
      filterWhere += ` AND DATE(COALESCE(n.publish_on, n.notice_date, n.created_at)) >= ?`;
      filterParams.push(startDate);
    }

    if (endDate) {
      filterWhere += ` AND DATE(COALESCE(n.publish_on, n.notice_date, n.created_at)) <= ?`;
      filterParams.push(endDate);
    }

    const [
      [countRows],
      [summaryRows],
      [noticeRows],
    ] = await Promise.all([
      pool.query(`SELECT COUNT(*) AS total FROM notice n ${filterWhere}`, filterParams),
      pool.query(
        `SELECT
          COUNT(*) AS totalNotices,
          SUM(CASE WHEN n.status = 1 THEN 1 ELSE 0 END) AS activeCount,
          SUM(CASE WHEN n.status = 2 OR n.status = 0 THEN 1 ELSE 0 END) AS inactiveCount,
          SUM(CASE WHEN n.status = 3 THEN 1 ELSE 0 END) AS scheduledCount,
          SUM(CASE WHEN n.target_type = 'class_section' THEN 1 ELSE 0 END) AS classTargetedCount,
          SUM(CASE WHEN n.target_type = 'specific_users' THEN 1 ELSE 0 END) AS specificUsersCount,
          SUM(CASE WHEN n.target_type = 'all' OR n.target_type IS NULL OR n.target_type = '' THEN 1 ELSE 0 END) AS branchWideCount
         FROM notice n
         ${baseWhere}`,
        baseParams
      ),
      pool.query(
        `SELECT n.*, bm.branch_name, bm.branch_code
         FROM notice n
         LEFT JOIN branch_master bm ON n.branch_id = bm.id
         ${filterWhere}
         ORDER BY COALESCE(n.publish_on, n.notice_date, n.created_at) DESC, n.id DESC
         LIMIT ? OFFSET ?`,
        [...filterParams, limit, offset]
      ),
    ]);

    const total = Number(countRows?.[0]?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const enrichedNotices = await AnnouncementModel._enrichNoticeRows(noticeRows, schoolId);

    const rawSummary = summaryRows?.[0] || {};
    const summary = {
      totalNotices: Number(rawSummary.totalNotices || 0),
      activeCount: Number(rawSummary.activeCount || 0),
      inactiveCount: Number(rawSummary.inactiveCount || 0),
      scheduledCount: Number(rawSummary.scheduledCount || 0),
      classTargetedCount: Number(rawSummary.classTargetedCount || 0),
      specificUsersCount: Number(rawSummary.specificUsersCount || 0),
      branchWideCount: Number(rawSummary.branchWideCount || 0),
    };

    return {
      notices: enrichedNotices,
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
      summary,
    };
  },

  async getNoticeById(id, schoolId, branchId = null) {
    let sql = `
      SELECT n.*, bm.branch_name, bm.branch_code
      FROM notice n
      LEFT JOIN branch_master bm ON n.branch_id = bm.id
      WHERE n.id = ? AND n.school_id = ? AND n.status != 4
    `;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND (n.branch_id = ? OR n.branch_id IS NULL)`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    if (!rows[0]) return null;
    const enriched = await AnnouncementModel._enrichNoticeRows([rows[0]], schoolId);
    return enriched[0] || null;
  },

  async createNotice({
    school_id,
    branch_id,
    title,
    notice_date,
    publish_on,
    message,
    message_to,
    status,
    target_type = 'all',
    target_classes = [],
    target_sections = [],
    target_roles = [],
    target_user_ids = [],
  }) {
    const branchVal = DataScope.parseBranchId(branch_id);
    const normalizedType = ['all', 'class_section', 'specific_users'].includes(target_type)
      ? target_type
      : 'all';

    // Clean inactive targeting fields so stale data from other UI tabs is never persisted
    const cleanClasses = normalizedType === 'class_section' ? (target_classes || []).map(Number).filter(Boolean) : [];
    const cleanSections = normalizedType === 'class_section' ? (target_sections || []).map(Number).filter(Boolean) : [];
    const cleanUsers = normalizedType === 'specific_users' && Array.isArray(target_user_ids) ? target_user_ids : [];
    const rawCombinedRoles =
      Array.isArray(target_roles) && target_roles.length > 0
        ? target_roles
        : Array.isArray(message_to)
        ? message_to
        : [];
    const cleanRoles = normalizedType === 'specific_users' ? [] : normalizeNoticeRoles(rawCombinedRoles);

    const [result] = await pool.query(
      `INSERT INTO notice (
        school_id, branch_id, title, notice_date, publish_on, message, status,
        target_type, target_classes, target_sections, target_roles, target_user_ids
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        school_id,
        branchVal,
        title,
        notice_date || null,
        publish_on || null,
        message || null,
        normalizeStatus(status),
        normalizedType,
        JSON.stringify(cleanClasses),
        JSON.stringify(cleanSections),
        JSON.stringify(cleanRoles),
        JSON.stringify(cleanUsers),
      ]
    );
    const noticeId = result.insertId;

    // Write only valid legacy integer role codes (1..6) into notice_message.message_to (INT)
    // so MySQL NEVER silently coerces string role names into 0.
    const legacyCodes = Array.from(
      new Set(cleanRoles.map((r) => mapRoleToLegacyMessageToCode(r)).filter(Boolean))
    );
    for (const code of legacyCodes) {
      await pool.query(
        `INSERT INTO notice_message (branch_id, notice_id, message_to) VALUES (?, ?, ?)`,
        [branchVal, noticeId, code]
      );
    }
    return noticeId;
  },

  async updateNotice(
    id,
    schoolId,
    {
      branch_id,
      update_branch = false,
      title,
      notice_date,
      publish_on,
      message,
      message_to,
      status,
      target_type = 'all',
      target_classes = [],
      target_sections = [],
      target_roles = [],
      target_user_ids = [],
    },
    branchId = null
  ) {
    const cleanScopeBranch = DataScope.parseBranchId(branchId);
    const branchVal = DataScope.parseBranchId(branch_id);
    const allowBranchUpdate = Boolean(update_branch) && !cleanScopeBranch;
    const normalizedType = ['all', 'class_section', 'specific_users'].includes(target_type)
      ? target_type
      : 'all';

    const cleanClasses = normalizedType === 'class_section' ? (target_classes || []).map(Number).filter(Boolean) : [];
    const cleanSections = normalizedType === 'class_section' ? (target_sections || []).map(Number).filter(Boolean) : [];
    const cleanUsers = normalizedType === 'specific_users' && Array.isArray(target_user_ids) ? target_user_ids : [];
    const rawCombinedRoles =
      Array.isArray(target_roles) && target_roles.length > 0
        ? target_roles
        : Array.isArray(message_to)
        ? message_to
        : [];
    const cleanRoles = normalizedType === 'specific_users' ? [] : normalizeNoticeRoles(rawCombinedRoles);

    // Only SuperAdmin (no caller branch scope) may change branch_id (including setting NULL for All Campuses)
    let sql = `UPDATE notice
       SET title = ?, notice_date = ?, publish_on = ?, message = ?, status = ?,
           target_type = ?, target_classes = ?, target_sections = ?, target_roles = ?, target_user_ids = ?`;
    const params = [
      title,
      notice_date || null,
      publish_on || null,
      message || null,
      normalizeStatus(status),
      normalizedType,
      JSON.stringify(cleanClasses),
      JSON.stringify(cleanSections),
      JSON.stringify(cleanRoles),
      JSON.stringify(cleanUsers),
    ];

    if (allowBranchUpdate) {
      sql += `, branch_id = ?`;
      params.push(branchVal);
    }

    sql += ` WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, schoolId);

    // Strict branch ownership check on UPDATE: blocks non-SuperAdmins from editing NULL (All Campuses) notices
    if (cleanScopeBranch) {
      sql += ` AND branch_id = ?`;
      params.push(cleanScopeBranch);
    }

    const [result] = await pool.query(sql, params);
    if (!result || result.affectedRows === 0) {
      return false;
    }

    await pool.query(`DELETE FROM notice_message WHERE notice_id = ?`, [id]);
    let msgBranchId = allowBranchUpdate ? branchVal : cleanScopeBranch;
    if (!allowBranchUpdate && !msgBranchId) {
      const [nRows] = await pool.query(`SELECT branch_id FROM notice WHERE id = ? AND school_id = ? LIMIT 1`, [id, schoolId]);
      msgBranchId = DataScope.parseBranchId(nRows?.[0]?.branch_id);
    }

    const legacyCodes = Array.from(
      new Set(cleanRoles.map((r) => mapRoleToLegacyMessageToCode(r)).filter(Boolean))
    );
    for (const code of legacyCodes) {
      await pool.query(
        `INSERT INTO notice_message (branch_id, notice_id, message_to) VALUES (?, ?, ?)`,
        [msgBranchId, id, code]
      );
    }
    return true;
  },

  async deleteNotice(id, schoolId, branchId = null) {
    const cleanScopeBranch = DataScope.parseBranchId(branchId);
    let sql = `UPDATE notice SET status = 4 WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    // Strict branch ownership check on DELETE: blocks non-SuperAdmins from deleting NULL (All Campuses) notices
    if (cleanScopeBranch) {
      sql += ` AND branch_id = ?`;
      params.push(cleanScopeBranch);
    }
    const [result] = await pool.query(sql, params);
    return Boolean(result && result.affectedRows > 0);
  },

  // --- Event Operations ---
  async getAllEvents(schoolId, branchId = null) {
    let query = `
      SELECT e.*,
             DATE_FORMAT(e.from_date, '%Y-%m-%d') AS from_ymd,
             DATE_FORMAT(COALESCE(e.to_date, e.from_date), '%Y-%m-%d') AS to_ymd,
             bm.branch_name, bm.branch_code 
      FROM event e 
      LEFT JOIN branch_master bm ON e.branch_id = bm.id 
      WHERE e.school_id = ? AND e.status != 4
    `;
    const params = [schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND (e.branch_id = ? OR e.branch_id IS NULL)`;
      params.push(cleanBranchId);
    }
    query += ` ORDER BY e.from_date DESC, e.id DESC`;
    const [rows] = await pool.query(query, params);
    return rows;
  },

  async getEventsPaginated(schoolId, branchId = null, filters = {}) {
    const page = Math.max(1, parseInt(filters.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(filters.limit, 10) || 10));
    const offset = (page - 1) * limit;

    const search = String(filters.search || '').trim();
    const statusFilter =
      filters.status !== undefined && filters.status !== '' && filters.status !== 'all'
        ? Number(filters.status)
        : null;
    const timelineFilter =
      filters.timeline_status && filters.timeline_status !== 'all'
        ? String(filters.timeline_status).trim().toLowerCase()
        : '';
    const yearFilter =
      filters.year && filters.year !== 'all' ? parseInt(filters.year, 10) : null;
    const monthFilter =
      filters.month !== undefined && filters.month !== '' && filters.month !== 'all'
        ? parseInt(filters.month, 10) // 1-12
        : null;
    const startDate = filters.start_date ? String(filters.start_date).trim() : '';
    const endDate = filters.end_date ? String(filters.end_date).trim() : '';

    let baseWhere = `WHERE e.school_id = ? AND e.status != 4`;
    const baseParams = [schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      baseWhere += ` AND (e.branch_id = ? OR e.branch_id IS NULL)`;
      baseParams.push(cleanBranchId);
    }

    let filterWhere = baseWhere;
    const filterParams = [...baseParams];

    if (statusFilter === 1) {
      filterWhere += ` AND e.status = 1`;
    } else if (statusFilter === 2) {
      filterWhere += ` AND (e.status = 2 OR e.status = 0)`;
    }

    if (timelineFilter === 'ongoing') {
      filterWhere += ` AND CURDATE() BETWEEN DATE(e.from_date) AND DATE(COALESCE(e.to_date, e.from_date))`;
    } else if (timelineFilter === 'upcoming') {
      filterWhere += ` AND DATE(e.from_date) > CURDATE()`;
    } else if (timelineFilter === 'completed') {
      filterWhere += ` AND DATE(COALESCE(e.to_date, e.from_date)) < CURDATE()`;
    }

    if (yearFilter) {
      filterWhere += ` AND (YEAR(e.from_date) = ? OR YEAR(COALESCE(e.to_date, e.from_date)) = ?)`;
      filterParams.push(yearFilter, yearFilter);
    }

    if (monthFilter && monthFilter >= 1 && monthFilter <= 12) {
      filterWhere += ` AND (MONTH(e.from_date) = ? OR MONTH(COALESCE(e.to_date, e.from_date)) = ?)`;
      filterParams.push(monthFilter, monthFilter);
    }

    if (search) {
      const likeTerm = `%${search}%`;
      filterWhere += ` AND (e.title LIKE ? OR e.details LIKE ?)`;
      filterParams.push(likeTerm, likeTerm);
    }

    if (startDate) {
      filterWhere += ` AND DATE(COALESCE(e.to_date, e.from_date)) >= ?`;
      filterParams.push(startDate);
    }
    if (endDate) {
      filterWhere += ` AND DATE(e.from_date) <= ?`;
      filterParams.push(endDate);
    }

    const [
      [countRows],
      [summaryRows],
      [eventRows],
    ] = await Promise.all([
      pool.query(`SELECT COUNT(*) AS total FROM event e ${filterWhere}`, filterParams),
      pool.query(
        `SELECT
          COUNT(*) AS totalEvents,
          SUM(CASE WHEN e.status = 1 THEN 1 ELSE 0 END) AS activeCount,
          SUM(CASE WHEN CURDATE() BETWEEN DATE(e.from_date) AND DATE(COALESCE(e.to_date, e.from_date)) THEN 1 ELSE 0 END) AS ongoingCount,
          SUM(CASE WHEN DATE(e.from_date) > CURDATE() THEN 1 ELSE 0 END) AS upcomingCount,
          SUM(CASE WHEN DATE(COALESCE(e.to_date, e.from_date)) < CURDATE() THEN 1 ELSE 0 END) AS completedCount
         FROM event e
         ${baseWhere}`,
        baseParams
      ),
      pool.query(
        `SELECT e.*,
                DATE_FORMAT(e.from_date, '%Y-%m-%d') AS from_ymd,
                DATE_FORMAT(COALESCE(e.to_date, e.from_date), '%Y-%m-%d') AS to_ymd,
                bm.branch_name, bm.branch_code
         FROM event e
         LEFT JOIN branch_master bm ON e.branch_id = bm.id
         ${filterWhere}
         ORDER BY e.from_date DESC, e.id DESC
         LIMIT ? OFFSET ?`,
        [...filterParams, limit, offset]
      ),
    ]);

    const total = Number(countRows?.[0]?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const rawSummary = summaryRows?.[0] || {};

    return {
      events: eventRows,
      pagination: { page, limit, total, totalPages },
      summary: {
        totalEvents: Number(rawSummary.totalEvents || 0),
        activeCount: Number(rawSummary.activeCount || 0),
        ongoingCount: Number(rawSummary.ongoingCount || 0),
        upcomingCount: Number(rawSummary.upcomingCount || 0),
        completedCount: Number(rawSummary.completedCount || 0),
      },
    };
  },

  async getEventById(id, schoolId, branchId = null) {
    let sql = `
      SELECT e.*,
             DATE_FORMAT(e.from_date, '%Y-%m-%d') AS from_ymd,
             DATE_FORMAT(COALESCE(e.to_date, e.from_date), '%Y-%m-%d') AS to_ymd,
             bm.branch_name, bm.branch_code 
      FROM event e 
      LEFT JOIN branch_master bm ON e.branch_id = bm.id 
      WHERE e.id = ? AND e.school_id = ? AND e.status != 4
    `;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND (e.branch_id = ? OR e.branch_id IS NULL)`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows[0] || null;
  },

  async createEvent({ school_id, branch_id = null, title, from_date, to_date, details, status }) {
    const resolvedBranchId = DataScope.parseBranchId(branch_id);
    const [result] = await pool.query(
      `INSERT INTO event (school_id, branch_id, title, from_date, to_date, details, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        school_id,
        resolvedBranchId,
        title,
        from_date || null,
        to_date || null,
        details || null,
        normalizeStatus(status),
      ]
    );
    return result.insertId;
  },

  async updateEvent(id, schoolId, { branch_id, update_branch = false, title, from_date, to_date, details, status }, branchId = null) {
    const cleanScopeBranch = DataScope.parseBranchId(branchId);
    const resolvedBranchId = DataScope.parseBranchId(branch_id);
    const allowBranchUpdate = Boolean(update_branch) && !cleanScopeBranch;

    let sql = `UPDATE event
       SET title = ?, from_date = ?, to_date = ?, details = ?, status = ?`;
    const params = [
      title,
      from_date || null,
      to_date || null,
      details || null,
      normalizeStatus(status),
    ];

    if (allowBranchUpdate) {
      sql += `, branch_id = ?`;
      params.push(resolvedBranchId);
    }

    sql += ` WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, schoolId);

    // Strict branch ownership check on UPDATE: blocks non-SuperAdmins from editing NULL (All Campuses) events
    if (cleanScopeBranch) {
      sql += ` AND branch_id = ?`;
      params.push(cleanScopeBranch);
    }

    const [result] = await pool.query(sql, params);
    return Boolean(result && result.affectedRows > 0);
  },

  async deleteEvent(id, schoolId, branchId = null) {
    const cleanScopeBranch = DataScope.parseBranchId(branchId);
    let sql = `UPDATE event SET status = 4 WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    // Strict branch ownership check on DELETE: blocks non-SuperAdmins from deleting NULL (All Campuses) events
    if (cleanScopeBranch) {
      sql += ` AND branch_id = ?`;
      params.push(cleanScopeBranch);
    }
    const [result] = await pool.query(sql, params);
    return Boolean(result && result.affectedRows > 0);
  },

  // --- Holiday Operations ---
  async getAllHolidays(schoolId, branchId = null) {
    let query = `
      SELECT h.*,
             DATE_FORMAT(h.from_date, '%Y-%m-%d') AS from_ymd,
             DATE_FORMAT(COALESCE(h.to_date, h.from_date), '%Y-%m-%d') AS to_ymd,
             bm.branch_name, bm.branch_code 
      FROM holiday h 
      LEFT JOIN branch_master bm ON h.branch_id = bm.id 
      WHERE h.school_id = ? AND h.status != 4
    `;
    const params = [schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND (h.branch_id = ? OR h.branch_id IS NULL)`;
      params.push(cleanBranchId);
    }
    query += ` ORDER BY h.from_date DESC, h.id DESC`;
    const [rows] = await pool.query(query, params);
    return rows;
  },

  async getHolidayById(id, schoolId, branchId = null) {
    let sql = `
      SELECT h.*,
             DATE_FORMAT(h.from_date, '%Y-%m-%d') AS from_ymd,
             DATE_FORMAT(COALESCE(h.to_date, h.from_date), '%Y-%m-%d') AS to_ymd,
             bm.branch_name, bm.branch_code 
      FROM holiday h 
      LEFT JOIN branch_master bm ON h.branch_id = bm.id 
      WHERE h.id = ? AND h.school_id = ? AND h.status != 4
    `;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND (h.branch_id = ? OR h.branch_id IS NULL)`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows[0] || null;
  },

  async createHoliday({ school_id, branch_id = null, title, from_date, to_date, details, status }) {
    const resolvedBranchId = DataScope.parseBranchId(branch_id);
    const [result] = await pool.query(
      `INSERT INTO holiday (school_id, branch_id, title, from_date, to_date, details, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        school_id,
        resolvedBranchId,
        title,
        from_date || null,
        to_date || null,
        details || null,
        normalizeStatus(status),
      ]
    );
    return result.insertId;
  },

  async updateHoliday(id, schoolId, { branch_id, update_branch = false, title, from_date, to_date, details, status }, branchId = null) {
    const cleanScopeBranch = DataScope.parseBranchId(branchId);
    const resolvedBranchId = DataScope.parseBranchId(branch_id);
    const allowBranchUpdate = Boolean(update_branch) && !cleanScopeBranch;

    let sql = `UPDATE holiday
       SET title = ?, from_date = ?, to_date = ?, details = ?, status = ?`;
    const params = [
      title,
      from_date || null,
      to_date || null,
      details || null,
      normalizeStatus(status),
    ];

    if (allowBranchUpdate) {
      sql += `, branch_id = ?`;
      params.push(resolvedBranchId);
    }

    sql += ` WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, schoolId);

    // Strict branch ownership check on UPDATE: blocks non-SuperAdmins from editing NULL (All Campuses) holidays
    if (cleanScopeBranch) {
      sql += ` AND branch_id = ?`;
      params.push(cleanScopeBranch);
    }

    const [result] = await pool.query(sql, params);
    return Boolean(result && result.affectedRows > 0);
  },

  async deleteHoliday(id, schoolId, branchId = null) {
    const cleanScopeBranch = DataScope.parseBranchId(branchId);
    let sql = `UPDATE holiday SET status = 4 WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    // Strict branch ownership check on DELETE: blocks non-SuperAdmins from deleting NULL (All Campuses) holidays
    if (cleanScopeBranch) {
      sql += ` AND branch_id = ?`;
      params.push(cleanScopeBranch);
    }
    const [result] = await pool.query(sql, params);
    return Boolean(result && result.affectedRows > 0);
  },
};

module.exports = AnnouncementModel;
