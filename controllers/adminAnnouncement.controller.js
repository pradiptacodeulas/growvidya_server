const AnnouncementModel = require('../models/announcement.model');
const PushNotificationService = require('../services/pushNotification.service');
const {
  getIO,
  getUserRoom,
  getRoleRoom,
  getBranchRoom,
  getBranchRoleRoom,
  getSuperAdminRoom,
} = require('../services/socket.service');
const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');
const {
  normalizeNoticeRoles,
  formatPublishOnDateTime,
  resolveEffectiveNoticeStatus,
  resolveDynamicAnnouncementBranchId,
} = require('../utils/noticeAudience.util');

const getSchoolScope = (req) => DataScope.getDataScope(req);

/**
 * Resolve branch_id for Announcement CREATE/UPDATE operations:
 * - Non-SuperAdmins are STRICTLY pinned to their assigned branch (cannot create NULL "All Campuses"
 *   or target another campus branch).
 * - SuperAdmins may target a specific validated branch or "All Campuses" (null on multi-branch schools).
 */
async function resolveAnnouncementWriteBranch(scope, body = {}, { isUpdate = false, existingBranchId = null } = {}) {
  const hasExplicitBodyBranch =
    Object.prototype.hasOwnProperty.call(body || {}, 'branch_id') ||
    Object.prototype.hasOwnProperty.call(body || {}, 'branchId');
  const rawBodyBranch = hasExplicitBodyBranch
    ? (body.branch_id !== undefined ? body.branch_id : body.branchId)
    : undefined;

  if (!scope.isSuperAdmin) {
    const pinnedBranchId = scope.branchId || (await scope.resolveBranchForCreate(null));
    if (!pinnedBranchId) {
      const err = new Error('Access denied: Your account must be assigned to an active branch to manage announcements.');
      err.statusCode = 403;
      throw err;
    }

    if (hasExplicitBodyBranch && rawBodyBranch !== undefined && rawBodyBranch !== '') {
      const lowerRaw = rawBodyBranch === null ? 'null' : String(rawBodyBranch).trim().toLowerCase();
      if (lowerRaw === 'all' || lowerRaw === '0') {
        const err = new Error('Access denied: Only Super Admin can publish school-wide (All Campuses) announcements.');
        err.statusCode = 403;
        throw err;
      }
      const parsedBodyBranch = DataScope.parseBranchId(rawBodyBranch);
      if (parsedBodyBranch && parsedBodyBranch !== pinnedBranchId) {
        const err = new Error('Access denied: You cannot create or modify announcements for another branch.');
        err.statusCode = 403;
        throw err;
      }
    }

    return {
      branchId: pinnedBranchId,
      updateBranchExplicitly: false,
    };
  }

  // SuperAdmin path
  if (isUpdate && !hasExplicitBodyBranch) {
    return {
      branchId: DataScope.parseBranchId(existingBranchId),
      updateBranchExplicitly: false,
    };
  }

  const rawRequested = hasExplicitBodyBranch ? rawBodyBranch : scope.branchId;
  const resolved = await resolveDynamicAnnouncementBranchId(scope.schoolId, rawRequested);
  return {
    branchId: resolved,
    updateBranchExplicitly: isUpdate && hasExplicitBodyBranch,
  };
}

/**
 * Validate that every targeted class, section, or specific user belongs to (schoolId, branchId).
 * Throws 400/403 if any target belongs to another school or branch.
 */
async function validateNoticeTargets(
  schoolId,
  branchId,
  { target_type = 'all', target_classes = [], target_sections = [], target_user_ids = [] } = {}
) {
  const cleanBranchId = DataScope.parseBranchId(branchId);

  if (target_type === 'class_section') {
    const classIds = Array.from(new Set((target_classes || []).map(Number).filter((x) => Number.isInteger(x) && x > 0)));
    const sectionIds = Array.from(new Set((target_sections || []).map(Number).filter((x) => Number.isInteger(x) && x > 0)));

    if (classIds.length > 0) {
      let cSql = `SELECT id FROM class_master WHERE school_id = ? AND status != 4 AND id IN (${classIds.map(() => '?').join(',')})`;
      const cParams = [schoolId, ...classIds];
      if (cleanBranchId) {
        cSql += ` AND branch_id = ?`;
        cParams.push(cleanBranchId);
      }
      const [cRows] = await pool.query(cSql, cParams);
      if (!cRows || cRows.length !== classIds.length) {
        const err = new Error('One or more selected classes do not belong to the selected branch/school.');
        err.statusCode = 403;
        throw err;
      }
    }

    if (sectionIds.length > 0) {
      let sSql = `
        SELECT sec.id
        FROM section_master sec
        LEFT JOIN class_master c ON sec.class_id = c.id
        WHERE sec.school_id = ? AND sec.status != 4 AND sec.id IN (${sectionIds.map(() => '?').join(',')})
      `;
      const sParams = [schoolId, ...sectionIds];
      if (cleanBranchId) {
        sSql += ` AND COALESCE(sec.branch_id, c.branch_id) = ?`;
        sParams.push(cleanBranchId);
      }
      const [sRows] = await pool.query(sSql, sParams);
      if (!sRows || sRows.length !== sectionIds.length) {
        const err = new Error('One or more selected sections do not belong to the selected branch/school.');
        err.statusCode = 403;
        throw err;
      }
    }
  } else if (target_type === 'specific_users' && Array.isArray(target_user_ids) && target_user_ids.length > 0) {
    const byRole = { teacher: new Set(), student: new Set(), parent: new Set(), admin: new Set() };
    for (const u of target_user_ids) {
      const uid = Number(typeof u === 'object' && u !== null ? u.id : u);
      const rawRole = String(typeof u === 'object' && u !== null ? (u.role || 'teacher') : 'teacher').toLowerCase().trim();
      if (!Number.isInteger(uid) || uid <= 0) {
        const err = new Error('Invalid recipient ID in target_user_ids.');
        err.statusCode = 400;
        throw err;
      }
      if (rawRole === 'teacher') byRole.teacher.add(uid);
      else if (rawRole === 'student') byRole.student.add(uid);
      else if (rawRole === 'parent') byRole.parent.add(uid);
      else if (['admin', 'staff', 'user', 'driver'].includes(rawRole)) byRole.admin.add(uid);
      else {
        const err = new Error(`Invalid recipient role "${rawRole}" in target_user_ids.`);
        err.statusCode = 400;
        throw err;
      }
    }

    if (byRole.teacher.size > 0) {
      const ids = Array.from(byRole.teacher);
      let sql = `SELECT id FROM teacher_master WHERE school_id = ? AND status != 4 AND id IN (${ids.map(() => '?').join(',')})`;
      const params = [schoolId, ...ids];
      if (cleanBranchId) {
        sql += ` AND branch_id = ?`;
        params.push(cleanBranchId);
      }
      const [rows] = await pool.query(sql, params);
      if (!rows || rows.length !== ids.length) {
        const err = new Error('One or more selected teachers do not belong to the selected branch/school.');
        err.statusCode = 403;
        throw err;
      }
    }

    if (byRole.student.size > 0) {
      const ids = Array.from(byRole.student);
      let sql = `SELECT id FROM student_master WHERE school_id = ? AND status != 4 AND id IN (${ids.map(() => '?').join(',')})`;
      const params = [schoolId, ...ids];
      if (cleanBranchId) {
        sql += ` AND branch_id = ?`;
        params.push(cleanBranchId);
      }
      const [rows] = await pool.query(sql, params);
      if (!rows || rows.length !== ids.length) {
        const err = new Error('One or more selected students do not belong to the selected branch/school.');
        err.statusCode = 403;
        throw err;
      }
    }

    if (byRole.parent.size > 0) {
      const ids = Array.from(byRole.parent);
      let sql = `SELECT p.id FROM parent_info p WHERE p.school_id = ? AND p.status != 4 AND p.id IN (${ids.map(() => '?').join(',')})`;
      const params = [schoolId, ...ids];
      if (cleanBranchId) {
        sql += ` AND (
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
        params.push(cleanBranchId, cleanBranchId);
      }
      const [rows] = await pool.query(sql, params);
      if (!rows || rows.length !== ids.length) {
        const err = new Error('One or more selected parents do not belong to the selected branch/school.');
        err.statusCode = 403;
        throw err;
      }
    }

    if (byRole.admin.size > 0) {
      const ids = Array.from(byRole.admin);
      let sql = `SELECT id FROM user_master WHERE school_id = ? AND status != 4 AND id IN (${ids.map(() => '?').join(',')})`;
      const params = [schoolId, ...ids];
      if (cleanBranchId) {
        sql += ` AND (branch_id = ? OR admin_type = 1)`;
        params.push(cleanBranchId);
      }
      const [rows] = await pool.query(sql, params);
      if (!rows || rows.length !== ids.length) {
        const err = new Error('One or more selected staff members do not belong to the selected branch/school.');
        err.statusCode = 403;
        throw err;
      }
    }
  }
}

/**
 * Filter a list of specific-user recipients to only verified members of (schoolId, branchId).
 * Defense-in-depth guard for dispatchNoticeNotifications (including scheduled jobs).
 */
async function filterRecipientsForScope(schoolId, branchId, recipients = []) {
  if (!Array.isArray(recipients) || recipients.length === 0) return [];
  const cleanBranchId = DataScope.parseBranchId(branchId);

  const byRole = { teacher: new Set(), student: new Set(), parent: new Set(), admin: new Set() };
  for (const r of recipients) {
    const uid = Number(r.id);
    if (!Number.isInteger(uid) || uid <= 0) continue;
    const roleLower = String(r.role || '').toLowerCase();
    if (roleLower === 'teacher') byRole.teacher.add(uid);
    else if (roleLower === 'student') byRole.student.add(uid);
    else if (roleLower === 'parent') byRole.parent.add(uid);
    else if (['admin', 'staff', 'user', 'driver'].includes(roleLower)) byRole.admin.add(uid);
  }

  const validKeys = new Set();

  if (byRole.teacher.size > 0) {
    const ids = Array.from(byRole.teacher);
    let sql = `SELECT id FROM teacher_master WHERE school_id = ? AND status != 4 AND id IN (${ids.map(() => '?').join(',')})`;
    const params = [schoolId, ...ids];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params).catch(() => [[]]);
    for (const row of rows || []) validKeys.add(`teacher_${Number(row.id)}`);
  }

  if (byRole.student.size > 0) {
    const ids = Array.from(byRole.student);
    let sql = `SELECT id FROM student_master WHERE school_id = ? AND status != 4 AND id IN (${ids.map(() => '?').join(',')})`;
    const params = [schoolId, ...ids];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params).catch(() => [[]]);
    for (const row of rows || []) validKeys.add(`student_${Number(row.id)}`);
  }

  if (byRole.parent.size > 0) {
    const ids = Array.from(byRole.parent);
    let sql = `SELECT p.id FROM parent_info p WHERE p.school_id = ? AND p.status != 4 AND p.id IN (${ids.map(() => '?').join(',')})`;
    const params = [schoolId, ...ids];
    if (cleanBranchId) {
      sql += ` AND (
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
      params.push(cleanBranchId, cleanBranchId);
    }
    const [rows] = await pool.query(sql, params).catch(() => [[]]);
    for (const row of rows || []) validKeys.add(`parent_${Number(row.id)}`);
  }

  if (byRole.admin.size > 0) {
    const ids = Array.from(byRole.admin);
    let sql = `SELECT id FROM user_master WHERE school_id = ? AND status != 4 AND id IN (${ids.map(() => '?').join(',')})`;
    const params = [schoolId, ...ids];
    if (cleanBranchId) {
      sql += ` AND (branch_id = ? OR admin_type = 1)`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params).catch(() => [[]]);
    for (const row of rows || []) validKeys.add(`admin_${Number(row.id)}`);
  }

  return recipients.filter((r) => {
    const roleLower = String(r.role || '').toLowerCase();
    const mapped = ['staff', 'user', 'driver'].includes(roleLower) ? 'admin' : roleLower;
    return validKeys.has(`${mapped}_${Number(r.id)}`);
  });
}

/**
 * Determine whether the authenticated caller belongs to the Admin/Staff portal.
 * Non-admin portals (Teacher, Parent, Student) must only ever see active (status = 1)
 * public announcements when hitting shared GET endpoints.
 */
const isAdminPortalCaller = (req) => {
  const portalType = String(req.user?.portalType || '');
  const roleStr = String(req.user?.roleName || req.user?.role || '').toLowerCase();
  if (portalType === 'TeacherPortal' || portalType === 'ParentPortal' || portalType === 'StudentPortal') {
    return false;
  }
  if (['teacher', 'parent', 'student'].includes(roleStr)) {
    return false;
  }
  return Boolean(
    req.user?.isSuperAdmin ||
    Number(req.user?.adminType ?? req.user?.admin_type) === 1 ||
    Number(req.user?.adminType ?? req.user?.admin_type) === 2 ||
    portalType === 'AdminPortal' ||
    req.user?.roleId
  );
};

const stripHtmlPreview = (raw, maxLen = 120) => {
  const clean = raw
    ? String(raw)
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : '';
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.substring(0, maxLen - 3)}...` : clean;
};

/**
 * Shared notification dispatcher for newly published notices (both on create and when
 * a previously inactive draft notice is activated via update).
 */
async function dispatchNoticeNotifications({
  noticeId,
  schoolId,
  branchId,
  title,
  message,
  notice_date,
  publish_on,
  message_to = [],
  target_type = 'all',
  target_classes = [],
  target_sections = [],
  target_roles = [],
  target_user_ids = [],
}) {
  try {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const noticeTitle = `Notice: ${title.trim()}`;
    const noticeBody = stripHtmlPreview(message, 120) || 'A new school notice has been published.';
    const eventKey = `notice_${noticeId}`;

    const pushPayloadData = {
      type: 'notice',
      noticeId,
      eventKey,
      url: '/admin/announcement/notice',
    };

    // Collect targeted recipients or role rooms so both Push Notification and real-time Socket.IO
    // reach ONLY the intended audience (never leaking staff-only or cross-branch notices).
    let socketTargetedRecipients = null;
    let socketRoleRooms = null;

    if (target_type === 'class_section') {
      const classIds = (target_classes || []).map(Number).filter(Boolean);
      const sectionIds = (target_sections || []).map(Number).filter(Boolean);
      const rolesInClass = (target_roles || []).map((r) => String(r).toLowerCase());
      const effectiveRoles = rolesInClass.length > 0 ? rolesInClass : ['student', 'parent', 'teacher'];

      const targetedRecipients = [];

      if (effectiveRoles.includes('student') && classIds.length > 0) {
        let studentQuery = `SELECT id FROM student_master WHERE school_id = ? AND status = 1 AND class IN (${classIds.map(() => '?').join(',')})`;
        const studentParams = [schoolId, ...classIds];
        if (cleanBranchId) {
          studentQuery += ` AND branch_id = ?`;
          studentParams.push(cleanBranchId);
        }
        if (sectionIds.length > 0) {
          studentQuery += ` AND section IN (${sectionIds.map(() => '?').join(',')})`;
          studentParams.push(...sectionIds);
        }
        const [students] = await pool.query(studentQuery, studentParams);
        for (const s of students) {
          targetedRecipients.push({ id: Number(s.id), role: 'student' });
        }
      }

      if (effectiveRoles.includes('parent') && classIds.length > 0) {
        let parentQuery = `
          SELECT DISTINCT sp.father_id, sp.mother_id, sp.guardian_id
          FROM student_to_parent sp
          JOIN student_master s ON sp.student_id = s.id
          WHERE sp.school_id = ? AND sp.status = 1 AND s.school_id = ? AND s.status = 1 AND s.class IN (${classIds.map(() => '?').join(',')})
        `;
        const parentParams = [schoolId, schoolId, ...classIds];
        if (cleanBranchId) {
          parentQuery += ` AND s.branch_id = ?`;
          parentParams.push(cleanBranchId);
        }
        if (sectionIds.length > 0) {
          parentQuery += ` AND s.section IN (${sectionIds.map(() => '?').join(',')})`;
          parentParams.push(...sectionIds);
        }
        const [parentRows] = await pool.query(parentQuery, parentParams);
        const parentIdSet = new Set();
        for (const p of parentRows) {
          if (p.father_id) parentIdSet.add(Number(p.father_id));
          if (p.mother_id) parentIdSet.add(Number(p.mother_id));
          if (p.guardian_id) parentIdSet.add(Number(p.guardian_id));
        }
        for (const pid of parentIdSet) {
          targetedRecipients.push({ id: pid, role: 'parent' });
        }
      }

      if (effectiveRoles.includes('teacher') && classIds.length > 0) {
        const classPlaceholders = classIds.map(() => '?').join(',');
        // 1. Subject teachers assigned in teacher_class_assign (respecting sectionIds when selected)
        let assignQuery = `SELECT DISTINCT teacher_id FROM teacher_class_assign
          WHERE school_id = ? AND (status = 1 OR status IS NULL) AND class_id IN (${classPlaceholders})`;
        const assignParams = [schoolId, ...classIds];
        if (cleanBranchId) {
          assignQuery += ` AND branch_id = ?`;
          assignParams.push(cleanBranchId);
        }
        if (sectionIds.length > 0) {
          assignQuery += ` AND (section_id IN (${sectionIds.map(() => '?').join(',')}) OR section_id IS NULL)`;
          assignParams.push(...sectionIds);
        }

        // 2. Class teachers assigned directly on teacher_master.class / section
        let classTeacherQuery = `SELECT DISTINCT id AS teacher_id FROM teacher_master
          WHERE school_id = ? AND status = 1 AND class IN (${classPlaceholders})`;
        const classTeacherParams = [schoolId, ...classIds];
        if (cleanBranchId) {
          classTeacherQuery += ` AND branch_id = ?`;
          classTeacherParams.push(cleanBranchId);
        }
        if (sectionIds.length > 0) {
          classTeacherQuery += ` AND (section IN (${sectionIds.map(() => '?').join(',')}) OR section IS NULL)`;
          classTeacherParams.push(...sectionIds);
        }

        const [[assignRows], [classTeacherRows]] = await Promise.all([
          pool.query(assignQuery, assignParams).catch(() => [[]]),
          pool.query(classTeacherQuery, classTeacherParams).catch(() => [[]]),
        ]);

        const teacherIdSet = new Set();
        for (const t of [...(assignRows || []), ...(classTeacherRows || [])]) {
          if (t.teacher_id) teacherIdSet.add(Number(t.teacher_id));
        }
        for (const tid of teacherIdSet) {
          targetedRecipients.push({ id: tid, role: 'teacher' });
        }
      }

      socketTargetedRecipients = targetedRecipients;

      if (targetedRecipients.length > 0) {
        PushNotificationService.sendToTargetedRecipients({
          recipients: targetedRecipients,
          school_id: schoolId,
          branch_id: cleanBranchId,
          title: noticeTitle,
          body: noticeBody,
          data: pushPayloadData,
          category: 'notice',
        }).catch((pushErr) => console.warn('[Targeted Notice Push Error]:', pushErr?.message));
      }
    } else if (target_type === 'specific_users') {
      const rawRecipients = (target_user_ids || [])
        .map((u) => {
          if (typeof u === 'object' && u !== null) {
            return { id: Number(u.id), role: String(u.role || 'teacher').toLowerCase() };
          }
          return { id: Number(u), role: 'teacher' };
        })
        .filter((u) => u.id);

      const recipients = await filterRecipientsForScope(schoolId, cleanBranchId, rawRecipients);
      socketTargetedRecipients = recipients;

      if (recipients.length > 0) {
        PushNotificationService.sendToTargetedRecipients({
          recipients,
          school_id: schoolId,
          branch_id: cleanBranchId,
          title: noticeTitle,
          body: noticeBody,
          data: pushPayloadData,
          category: 'notice',
        }).catch((pushErr) => console.warn('[Specific Users Notice Push Error]:', pushErr?.message));
      }
    } else {
      const rawRoles =
        target_roles && target_roles.length > 0
          ? target_roles
          : Array.isArray(message_to)
          ? message_to
          : ['all'];

      const normalizedRoles = normalizeNoticeRoles(rawRoles).map((r) => r.toLowerCase());

      if (normalizedRoles.length === 0 || normalizedRoles.includes('all')) {
        PushNotificationService.sendToRoles({
          roles: null,
          school_id: schoolId,
          branch_id: cleanBranchId,
          title: noticeTitle,
          body: noticeBody,
          data: pushPayloadData,
          category: 'notice',
        }).catch((pushErr) => console.warn('[Notice Push Error]:', pushErr?.message));
      } else {
        const portalRoles = normalizedRoles.filter((r) => ['student', 'parent', 'teacher'].includes(r));
        const customOrStaffRoles = normalizedRoles.filter((r) => !['student', 'parent', 'teacher'].includes(r));

        socketRoleRooms = [];

        if (portalRoles.length > 0) {
          for (const pr of portalRoles) {
            socketRoleRooms.push(
              cleanBranchId
                ? getBranchRoleRoom(schoolId, cleanBranchId, pr)
                : getRoleRoom(schoolId, pr)
            );
          }
          PushNotificationService.sendToRoles({
            roles: portalRoles,
            school_id: schoolId,
            branch_id: cleanBranchId,
            title: noticeTitle,
            body: noticeBody,
            data: pushPayloadData,
            category: 'notice',
          }).catch((pushErr) => console.warn('[Notice Portal Roles Push Error]:', pushErr?.message));
        }

        if (customOrStaffRoles.length > 0) {
          if (customOrStaffRoles.includes('staff') || customOrStaffRoles.includes('admin')) {
            if (cleanBranchId) {
              socketRoleRooms.push(getBranchRoleRoom(schoolId, cleanBranchId, 'admin'));
              socketRoleRooms.push(getSuperAdminRoom(schoolId));
            } else {
              socketRoleRooms.push(getRoleRoom(schoolId, 'admin'));
            }
            PushNotificationService.sendToRoles({
              roles: ['admin', 'staff'],
              school_id: schoolId,
              branch_id: cleanBranchId,
              title: noticeTitle,
              body: noticeBody,
              data: pushPayloadData,
              category: 'notice',
            }).catch((pushErr) => console.warn('[Notice Staff Push Error]:', pushErr?.message));
          } else {
            let userRoleQuery = `
              SELECT DISTINCT u.id
              FROM user_master u
              LEFT JOIN role_master r ON u.role = r.id
              WHERE u.school_id = ? AND (u.status = 1 OR u.status IS NULL)
            `;
            const userRoleParams = [schoolId];
            if (cleanBranchId) {
              userRoleQuery += ` AND (u.branch_id = ? OR u.admin_type = 1)`;
              userRoleParams.push(cleanBranchId);
            }

            const rolePlaceholders = customOrStaffRoles.map(() => '?').join(',');
            const includeSuperAdmin =
              customOrStaffRoles.includes('super admin') || customOrStaffRoles.includes('super_admin');
            userRoleQuery += ` AND (
              LOWER(TRIM(COALESCE(r.role_name, ''))) IN (${rolePlaceholders})
              OR CAST(u.role AS CHAR) IN (${rolePlaceholders})
              ${includeSuperAdmin ? 'OR u.admin_type = 1' : ''}
            )`;
            userRoleParams.push(...customOrStaffRoles, ...customOrStaffRoles);

            const [matchedUsers] = await pool.query(userRoleQuery, userRoleParams).catch(() => [[]]);
            const staffRecipients = matchedUsers.map((u) => ({ id: Number(u.id), role: 'admin' }));
            if (staffRecipients.length > 0) {
              socketTargetedRecipients = staffRecipients;
              PushNotificationService.sendToTargetedRecipients({
                recipients: staffRecipients,
                school_id: schoolId,
                branch_id: cleanBranchId,
                title: noticeTitle,
                body: noticeBody,
                data: pushPayloadData,
                category: 'notice',
              }).catch((pushErr) => console.warn('[Notice Dynamic Role Push Error]:', pushErr?.message));
            }
          }
        }
      }
    }

    // Real-time Socket.IO broadcast strictly scoped to the targeted users or branch/role rooms
    try {
      const io = getIO();
      if (io) {
        const socketNotice = {
          id: noticeId,
          eventKey,
          school_id: schoolId,
          branch_id: cleanBranchId,
          title: title.trim(),
          message,
          notice_date,
          publish_on,
          target_type,
          target_classes,
          target_sections,
          target_roles,
        };
        const targetRooms = new Set();
        const hasExplicitTargets =
          Array.isArray(socketTargetedRecipients) || Array.isArray(socketRoleRooms);

        if (hasExplicitTargets) {
          if (Array.isArray(socketRoleRooms)) {
            for (const room of socketRoleRooms) {
              targetRooms.add(room);
            }
          }
          if (Array.isArray(socketTargetedRecipients)) {
            for (const r of socketTargetedRecipients) {
              const roomRole = ['staff', 'driver', 'user'].includes(String(r.role).toLowerCase()) ? 'admin' : r.role;
              targetRooms.add(getUserRoom(schoolId, roomRole, r.id));
            }
          }
        } else if (cleanBranchId) {
          // Branch-scoped all-roles notice -> branch room + SuperAdmin room ONLY
          targetRooms.add(getBranchRoom(schoolId, cleanBranchId));
          targetRooms.add(getSuperAdminRoom(schoolId));
        } else {
          // Truly school-wide (All Campuses) broadcast
          targetRooms.add(`school_${schoolId}`);
        }

        if (targetRooms.size > 0) {
          let emitter = io;
          for (const room of targetRooms) {
            emitter = emitter.to(room);
          }
          emitter.emit('new_notice', socketNotice);
        }
      }
    } catch (socketErr) {
      console.warn('[Notice Socket Broadcast Error]:', socketErr?.message);
    }
  } catch (err) {
    console.warn('[dispatchNoticeNotifications Error]:', err?.message);
  }
}

async function dispatchEventNotifications({ eventId, schoolId, branchId, title, from_date, to_date, details }) {
  try {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const cleanDetails = stripHtmlPreview(details, 120);
    const dateStr = from_date
      ? to_date && to_date !== from_date
        ? ` (${from_date} to ${to_date})`
        : ` (${from_date})`
      : '';
    const eventBody = cleanDetails || `New school event scheduled${dateStr}.`;
    const eventKey = `event_${eventId}`;

    PushNotificationService.sendToRoles({
      school_id: schoolId,
      branch_id: cleanBranchId,
      title: `Event: ${title.trim()}`,
      body: eventBody,
      data: {
        type: 'event',
        eventId,
        eventKey,
        url: '/admin/announcement/event',
      },
      category: 'event',
    }).catch((pushErr) => console.warn('[Event Push Error]:', pushErr?.message));

    try {
      const io = getIO();
      if (io) {
        const eventPayload = {
          id: eventId,
          eventKey,
          school_id: schoolId,
          branch_id: cleanBranchId,
          title: title.trim(),
          from_date,
          to_date,
          details: details || null,
        };
        if (cleanBranchId) {
          io.to(getBranchRoom(schoolId, cleanBranchId))
            .to(getSuperAdminRoom(schoolId))
            .emit('new_event', eventPayload);
        } else {
          io.to(`school_${schoolId}`).emit('new_event', eventPayload);
        }
      }
    } catch (socketErr) {
      console.warn('[Event Socket Broadcast Error]:', socketErr?.message);
    }
  } catch (err) {
    console.warn('[dispatchEventNotifications Error]:', err?.message);
  }
}

async function dispatchHolidayNotifications({ holidayId, schoolId, branchId, title, from_date, to_date, details }) {
  try {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const cleanDetails = stripHtmlPreview(details, 120);
    const dateStr = from_date
      ? to_date && to_date !== from_date
        ? ` (${from_date} to ${to_date})`
        : ` (${from_date})`
      : '';
    const holidayBody = cleanDetails || `School holiday announced${dateStr}.`;
    const eventKey = `holiday_${holidayId}`;

    PushNotificationService.sendToRoles({
      school_id: schoolId,
      branch_id: cleanBranchId,
      title: `Holiday: ${title.trim()}`,
      body: holidayBody,
      data: {
        type: 'holiday',
        holidayId,
        eventKey,
        url: '/admin/announcement/holiday',
      },
      category: 'holiday',
    }).catch((pushErr) => console.warn('[Holiday Push Error]:', pushErr?.message));

    try {
      const io = getIO();
      if (io) {
        const holidayPayload = {
          id: holidayId,
          eventKey,
          school_id: schoolId,
          branch_id: cleanBranchId,
          title: title.trim(),
          from_date,
          to_date,
          details: details || null,
        };
        if (cleanBranchId) {
          io.to(getBranchRoom(schoolId, cleanBranchId))
            .to(getSuperAdminRoom(schoolId))
            .emit('new_holiday', holidayPayload);
        } else {
          io.to(`school_${schoolId}`).emit('new_holiday', holidayPayload);
        }
      }
    } catch (socketErr) {
      console.warn('[Holiday Socket Broadcast Error]:', socketErr?.message);
    }
  } catch (err) {
    console.warn('[dispatchHolidayNotifications Error]:', err?.message);
  }
}

// ================= NOTICE CONTROLLERS =================
exports.getAllNotices = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.branchId;
    const isAdmin = isAdminPortalCaller(req);
    const effectiveQuery = isAdmin ? req.query : { ...req.query, status: '1' };

    const hasPaginationOrFilter =
      effectiveQuery.page !== undefined ||
      effectiveQuery.limit !== undefined ||
      effectiveQuery.search !== undefined ||
      effectiveQuery.status !== undefined ||
      effectiveQuery.target_type !== undefined ||
      effectiveQuery.recipient !== undefined ||
      effectiveQuery.start_date !== undefined ||
      effectiveQuery.end_date !== undefined;

    if (hasPaginationOrFilter) {
      const result = await AnnouncementModel.getNoticesPaginated(schoolId, branchId, effectiveQuery);
      return res.status(200).json({
        success: true,
        data: result.notices,
        notices: result.notices,
        pagination: result.pagination,
        summary: result.summary,
      });
    }

    const notices = await AnnouncementModel.getAllNotices(schoolId, branchId, !isAdmin);
    return res.status(200).json({ success: true, data: notices, notices });
  } catch (err) {
    console.error('Error in getAllNotices:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.getNoticeById = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.branchId;
    const { id } = req.params;
    const notice = await AnnouncementModel.getNoticeById(id, schoolId, branchId);
    if (!notice || (!isAdminPortalCaller(req) && Number(notice.status ?? 1) !== 1)) {
      return res.status(404).json({ success: false, message: 'Notice not found' });
    }
    return res.status(200).json({ success: true, data: notice });
  } catch (err) {
    console.error('Error in getNoticeById:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.createNotice = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const { branchId } = await resolveAnnouncementWriteBranch(scope, req.body, { isUpdate: false });

    const {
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
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: 'Notice title is required' });
    }

    await validateNoticeTargets(schoolId, branchId, {
      target_type,
      target_classes,
      target_sections,
      target_user_ids,
    });

    const formattedPublishOn = formatPublishOnDateTime(publish_on);
    const formattedNoticeDate = notice_date || (formattedPublishOn ? formattedPublishOn.split(' ')[0] : null);
    // Active + future publish_on -> status 3 (Scheduled); Draft -> 2; Active now/past -> 1
    const effectiveStatus = resolveEffectiveNoticeStatus(status, formattedPublishOn);

    const insertId = await AnnouncementModel.createNotice({
      school_id: schoolId,
      branch_id: branchId,
      title: title.trim(),
      notice_date: formattedNoticeDate,
      publish_on: formattedPublishOn,
      message,
      message_to: Array.isArray(message_to) ? message_to : (message_to ? [message_to] : []),
      status: effectiveStatus,
      target_type,
      target_classes,
      target_sections,
      target_roles,
      target_user_ids,
    });

    // Dispatch targeted push & real-time socket notification immediately ONLY when Active (status === 1).
    // Scheduled notices (status === 3) are published automatically by NoticeSchedulerJob at publish_on.
    if (effectiveStatus === 1) {
      await dispatchNoticeNotifications({
        noticeId: insertId,
        schoolId,
        branchId,
        title: title.trim(),
        message,
        notice_date: formattedNoticeDate,
        publish_on: formattedPublishOn,
        message_to: Array.isArray(message_to) ? message_to : (message_to ? [message_to] : []),
        target_type,
        target_classes,
        target_sections,
        target_roles,
        target_user_ids,
      });
    }

    return res.status(201).json({
      success: true,
      message:
        effectiveStatus === 3
          ? 'Notice scheduled successfully. It will publish automatically at the scheduled time.'
          : 'Notice added successfully',
      id: insertId,
      status: effectiveStatus,
      scheduled: effectiveStatus === 3,
      branch_id: branchId,
    });
  } catch (err) {
    console.error('Error in createNotice:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.updateNotice = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const { id } = req.params;
    const callerBranchScope = scope.isSuperAdmin ? null : scope.branchId;

    const {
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
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: 'Notice title is required' });
    }

    const existingNotice = await AnnouncementModel.getNoticeById(id, schoolId, callerBranchScope);
    if (!existingNotice) {
      return res.status(404).json({ success: false, message: 'Notice not found' });
    }

    // Block non-SuperAdmins from editing school-wide (NULL branch) or other-branch notices
    if (!scope.isSuperAdmin && (!existingNotice.branch_id || Number(existingNotice.branch_id) !== Number(callerBranchScope))) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: You can only edit notices belonging to your own branch.',
      });
    }

    const { branchId: finalBranchId, updateBranchExplicitly } = await resolveAnnouncementWriteBranch(
      scope,
      req.body,
      { isUpdate: true, existingBranchId: existingNotice.branch_id }
    );

    await validateNoticeTargets(schoolId, finalBranchId, {
      target_type,
      target_classes,
      target_sections,
      target_user_ids,
    });

    const wasNotPublished = Number(existingNotice.status ?? 1) !== 1;
    const formattedPublishOn = formatPublishOnDateTime(publish_on);
    const formattedNoticeDate = notice_date || (formattedPublishOn ? formattedPublishOn.split(' ')[0] : null);
    const effectiveStatus = resolveEffectiveNoticeStatus(status, formattedPublishOn);

    const updated = await AnnouncementModel.updateNotice(
      id,
      schoolId,
      {
        branch_id: finalBranchId,
        update_branch: updateBranchExplicitly,
        title: title.trim(),
        notice_date: formattedNoticeDate,
        publish_on: formattedPublishOn,
        message,
        message_to: Array.isArray(message_to) ? message_to : (message_to ? [message_to] : []),
        status: effectiveStatus,
        target_type,
        target_classes,
        target_sections,
        target_roles,
        target_user_ids,
      },
      callerBranchScope
    );

    if (!updated) {
      return res.status(404).json({ success: false, message: 'Notice not found' });
    }

    // If a Draft (2) or Scheduled (3) notice just became Active (1), dispatch notifications now
    if (wasNotPublished && effectiveStatus === 1) {
      await dispatchNoticeNotifications({
        noticeId: Number(id),
        schoolId,
        branchId: finalBranchId,
        title: title.trim(),
        message,
        notice_date: formattedNoticeDate,
        publish_on: formattedPublishOn,
        message_to: Array.isArray(message_to) ? message_to : (message_to ? [message_to] : []),
        target_type,
        target_classes,
        target_sections,
        target_roles,
        target_user_ids,
      });
    }

    return res.status(200).json({
      success: true,
      message:
        effectiveStatus === 3
          ? 'Notice updated and scheduled successfully'
          : 'Notice updated successfully',
      status: effectiveStatus,
      scheduled: effectiveStatus === 3,
      branch_id: finalBranchId,
    });
  } catch (err) {
    console.error('Error in updateNotice:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.deleteNotice = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.isSuperAdmin ? null : scope.branchId;
    const { id } = req.params;
    const deleted = await AnnouncementModel.deleteNotice(id, schoolId, branchId);
    if (!deleted) {
      return res.status(404).json({
        success: false,
        message: 'Notice not found or cannot be deleted from your branch',
      });
    }
    return res.status(200).json({
      success: true,
      message: 'Notice deleted successfully',
    });
  } catch (err) {
    console.error('Error in deleteNotice:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

const normalizeSqlDate = (raw) => {
  if (!raw) return null;
  const str = String(raw).trim();
  if (!str) return null;
  // Match DD/MM/YYYY
  const dmy = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (dmy) {
    const d = String(dmy[1]).padStart(2, '0');
    const m = String(dmy[2]).padStart(2, '0');
    const y = dmy[3];
    return `${y}-${m}-${d}`;
  }
  // Match YYYY-MM-DD at start
  const ymd = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (ymd) {
    const y = ymd[1];
    const m = String(ymd[2]).padStart(2, '0');
    const d = String(ymd[3]).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const d = String(parsed.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return null;
};

// ================= EVENT CONTROLLERS =================
exports.getAllEvents = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.branchId;

    const hasPaginationOrFilter =
      req.query.page !== undefined ||
      req.query.limit !== undefined ||
      req.query.search !== undefined ||
      req.query.status !== undefined ||
      req.query.timeline_status !== undefined ||
      req.query.year !== undefined ||
      req.query.month !== undefined ||
      req.query.start_date !== undefined ||
      req.query.end_date !== undefined;

    if (hasPaginationOrFilter) {
      const result = await AnnouncementModel.getEventsPaginated(schoolId, branchId, req.query);
      return res.status(200).json({
        success: true,
        data: result.events,
        events: result.events,
        pagination: result.pagination,
        summary: result.summary,
      });
    }

    const events = await AnnouncementModel.getAllEvents(schoolId, branchId);
    return res.status(200).json({ success: true, data: events, events });
  } catch (err) {
    console.error('Error in getAllEvents:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.getEventById = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.branchId;
    const { id } = req.params;
    const event = await AnnouncementModel.getEventById(id, schoolId, branchId);
    if (!event) {
      return res.status(404).json({ success: false, message: 'Event not found' });
    }
    return res.status(200).json({ success: true, data: event });
  } catch (err) {
    console.error('Error in getEventById:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.createEvent = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    let { title, from_date, to_date, daterange, details, status } = req.body;
    const { branchId } = await resolveAnnouncementWriteBranch(scope, req.body, { isUpdate: false });

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: 'Event title is required' });
    }

    if (!from_date && daterange) {
      const parts = daterange.split(' - ');
      if (parts.length === 2) {
        from_date = parts[0].trim();
        to_date = parts[1].trim();
      } else {
        from_date = daterange.trim();
        to_date = from_date;
      }
    }

    const normalizedFrom = normalizeSqlDate(from_date);
    const normalizedTo = normalizeSqlDate(to_date) || normalizedFrom;

    const insertId = await AnnouncementModel.createEvent({
      school_id: schoolId,
      branch_id: branchId,
      title: title.trim(),
      from_date: normalizedFrom,
      to_date: normalizedTo,
      details: details || null,
      status: status !== undefined ? status : 1,
    });

    // Dispatch branch-scoped push notification & real-time socket broadcast
    if (Number(status ?? 1) === 1) {
      await dispatchEventNotifications({
        eventId: insertId,
        schoolId,
        branchId,
        title: title.trim(),
        from_date: normalizedFrom,
        to_date: normalizedTo,
        details: details || null,
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Event added successfully',
      id: insertId,
      branch_id: branchId,
    });
  } catch (err) {
    console.error('Error in createEvent:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.updateEvent = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const callerBranchScope = scope.isSuperAdmin ? null : scope.branchId;
    const { id } = req.params;
    let { title, from_date, to_date, daterange, details, status } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: 'Event title is required' });
    }

    if (!from_date && daterange) {
      const parts = daterange.split(' - ');
      if (parts.length === 2) {
        from_date = parts[0].trim();
        to_date = parts[1].trim();
      } else {
        from_date = daterange.trim();
        to_date = from_date;
      }
    }

    const existingEvent = await AnnouncementModel.getEventById(id, schoolId, callerBranchScope);
    if (!existingEvent) {
      return res.status(404).json({ success: false, message: 'Event not found' });
    }

    if (!scope.isSuperAdmin && (!existingEvent.branch_id || Number(existingEvent.branch_id) !== Number(callerBranchScope))) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: You can only edit events belonging to your own branch.',
      });
    }

    const { branchId: finalBranchId, updateBranchExplicitly } = await resolveAnnouncementWriteBranch(
      scope,
      req.body,
      { isUpdate: true, existingBranchId: existingEvent.branch_id }
    );

    const wasInactive = Number(existingEvent.status ?? 1) !== 1;
    const finalStatus = status !== undefined ? status : 1;

    const normalizedFrom = normalizeSqlDate(from_date);
    const normalizedTo = normalizeSqlDate(to_date) || normalizedFrom;

    const updated = await AnnouncementModel.updateEvent(
      id,
      schoolId,
      {
        branch_id: finalBranchId,
        update_branch: updateBranchExplicitly,
        title: title.trim(),
        from_date: normalizedFrom,
        to_date: normalizedTo,
        details: details || null,
        status: finalStatus,
      },
      callerBranchScope
    );

    if (!updated) {
      return res.status(404).json({ success: false, message: 'Event not found' });
    }

    if (wasInactive && Number(finalStatus) === 1) {
      await dispatchEventNotifications({
        eventId: Number(id),
        schoolId,
        branchId: finalBranchId,
        title: title.trim(),
        from_date: normalizedFrom,
        to_date: normalizedTo,
        details: details || null,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Event updated successfully',
      branch_id: finalBranchId,
    });
  } catch (err) {
    console.error('Error in updateEvent:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.deleteEvent = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.isSuperAdmin ? null : scope.branchId;
    const { id } = req.params;
    const deleted = await AnnouncementModel.deleteEvent(id, schoolId, branchId);
    if (!deleted) {
      return res.status(404).json({
        success: false,
        message: 'Event not found or cannot be deleted from your branch',
      });
    }
    return res.status(200).json({
      success: true,
      message: 'Event deleted successfully',
    });
  } catch (err) {
    console.error('Error in deleteEvent:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

// ================= HOLIDAY CONTROLLERS =================
exports.getAllHolidays = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.branchId;
    const holidays = await AnnouncementModel.getAllHolidays(schoolId, branchId);
    return res.status(200).json({ success: true, data: holidays, holidays });
  } catch (err) {
    console.error('Error in getAllHolidays:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.getHolidayById = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.branchId;
    const { id } = req.params;
    const holiday = await AnnouncementModel.getHolidayById(id, schoolId, branchId);
    if (!holiday) {
      return res.status(404).json({ success: false, message: 'Holiday not found' });
    }
    return res.status(200).json({ success: true, data: holiday });
  } catch (err) {
    console.error('Error in getHolidayById:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.createHoliday = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    let { title, from_date, to_date, daterange, details, status } = req.body;
    const { branchId } = await resolveAnnouncementWriteBranch(scope, req.body, { isUpdate: false });

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: 'Holiday title is required' });
    }

    if (!from_date && daterange) {
      const parts = daterange.split(' - ');
      if (parts.length === 2) {
        from_date = parts[0].trim();
        to_date = parts[1].trim();
      } else {
        from_date = daterange.trim();
        to_date = from_date;
      }
    }

    const normalizedFrom = normalizeSqlDate(from_date);
    const normalizedTo = normalizeSqlDate(to_date) || normalizedFrom;

    const insertId = await AnnouncementModel.createHoliday({
      school_id: schoolId,
      branch_id: branchId,
      title: title.trim(),
      from_date: normalizedFrom,
      to_date: normalizedTo,
      details: details || null,
      status: status !== undefined ? status : 1,
    });

    // Dispatch branch-wide push notification & real-time socket broadcast
    if (Number(status ?? 1) === 1) {
      await dispatchHolidayNotifications({
        holidayId: insertId,
        schoolId,
        branchId,
        title: title.trim(),
        from_date: normalizedFrom,
        to_date: normalizedTo,
        details: details || null,
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Holiday added successfully',
      id: insertId,
      branch_id: branchId,
    });
  } catch (err) {
    console.error('Error in createHoliday:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.updateHoliday = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const callerBranchScope = scope.isSuperAdmin ? null : scope.branchId;
    const { id } = req.params;
    let { title, from_date, to_date, daterange, details, status } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: 'Holiday title is required' });
    }

    if (!from_date && daterange) {
      const parts = daterange.split(' - ');
      if (parts.length === 2) {
        from_date = parts[0].trim();
        to_date = parts[1].trim();
      } else {
        from_date = daterange.trim();
        to_date = from_date;
      }
    }

    const existingHoliday = await AnnouncementModel.getHolidayById(id, schoolId, callerBranchScope);
    if (!existingHoliday) {
      return res.status(404).json({ success: false, message: 'Holiday not found' });
    }

    if (!scope.isSuperAdmin && (!existingHoliday.branch_id || Number(existingHoliday.branch_id) !== Number(callerBranchScope))) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: You can only edit holidays belonging to your own branch.',
      });
    }

    const { branchId: finalBranchId, updateBranchExplicitly } = await resolveAnnouncementWriteBranch(
      scope,
      req.body,
      { isUpdate: true, existingBranchId: existingHoliday.branch_id }
    );

    const wasInactive = Number(existingHoliday.status ?? 1) !== 1;
    const finalStatus = status !== undefined ? status : 1;

    const normalizedFrom = normalizeSqlDate(from_date);
    const normalizedTo = normalizeSqlDate(to_date) || normalizedFrom;

    const updated = await AnnouncementModel.updateHoliday(
      id,
      schoolId,
      {
        branch_id: finalBranchId,
        update_branch: updateBranchExplicitly,
        title: title.trim(),
        from_date: normalizedFrom,
        to_date: normalizedTo,
        details: details || null,
        status: finalStatus,
      },
      callerBranchScope
    );

    if (!updated) {
      return res.status(404).json({ success: false, message: 'Holiday not found' });
    }

    if (wasInactive && Number(finalStatus) === 1) {
      await dispatchHolidayNotifications({
        holidayId: Number(id),
        schoolId,
        branchId: finalBranchId,
        title: title.trim(),
        from_date: normalizedFrom,
        to_date: normalizedTo,
        details: details || null,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Holiday updated successfully',
      branch_id: finalBranchId,
    });
  } catch (err) {
    console.error('Error in updateHoliday:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.deleteHoliday = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.isSuperAdmin ? null : scope.branchId;
    const { id } = req.params;
    const deleted = await AnnouncementModel.deleteHoliday(id, schoolId, branchId);
    if (!deleted) {
      return res.status(404).json({
        success: false,
        message: 'Holiday not found or cannot be deleted from your branch',
      });
    }
    return res.status(200).json({
      success: true,
      message: 'Holiday deleted successfully',
    });
  } catch (err) {
    console.error('Error in deleteHoliday:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

// ================= SEARCH USERS (FOR TARGETED NOTICES) =================
exports.searchUsers = async (req, res) => {
  try {
    const scope = getSchoolScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.branchId;
    const query = String(req.query.q || '').trim();
    const filterRole = String(req.query.role || '').toLowerCase();

    const searchParam = `%${query}%`;
    const results = [];

    // 1. Search Teachers
    if (!filterRole || filterRole === 'teacher') {
      let teacherSql = `
        SELECT 
          t.id,
          CONCAT(TRIM(COALESCE(t.first_name, '')), ' ', TRIM(COALESCE(t.last_name, ''))) AS name,
          'teacher' AS role,
          t.picture,
          t.email_address AS email,
          t.primary_contact_number AS phone,
          t.teacher_id AS code,
          COALESCE(cm.class_name, '') AS class_name,
          COALESCE(sec.section_name, '') AS section_name
        FROM teacher_master t
        LEFT JOIN class_master cm ON t.class = cm.id
        LEFT JOIN section_master sec ON t.section = sec.id
        WHERE t.school_id = ? AND (t.status = 1 OR t.status IS NULL)
      `;
      const teacherParams = [schoolId];
      if (branchId) {
        teacherSql += ` AND t.branch_id = ?`;
        teacherParams.push(branchId);
      }
      if (query) {
        teacherSql += ` AND (t.first_name LIKE ? OR t.last_name LIKE ? OR t.teacher_id LIKE ? OR t.primary_contact_number LIKE ? OR t.email_address LIKE ?)`;
        teacherParams.push(searchParam, searchParam, searchParam, searchParam, searchParam);
      }
      teacherSql += ` ORDER BY t.first_name ASC LIMIT 20`;
      const [teachers] = await pool.query(teacherSql, teacherParams).catch(() => [[]]);
      for (const t of teachers) {
        results.push({
          id: t.id,
          name: t.name.trim(),
          role: 'teacher',
          role_label: 'Teacher',
          code: t.code,
          info: t.code ? `Teacher ID: ${t.code}` : (t.phone ? `Phone: ${t.phone}` : ''),
          picture: t.picture,
        });
      }
    }

    // 2. Search Students
    if (!filterRole || filterRole === 'student') {
      let studentSql = `
        SELECT 
          s.id,
          CONCAT(TRIM(COALESCE(s.first_name, '')), ' ', TRIM(COALESCE(s.last_name, ''))) AS name,
          'student' AS role,
          s.picture,
          s.email_address AS email,
          s.primary_contact_number AS phone,
          s.admission_number AS code,
          COALESCE(cm.class_name, '') AS class_name,
          COALESCE(sec.section_name, '') AS section_name
        FROM student_master s
        LEFT JOIN class_master cm ON s.class = cm.id
        LEFT JOIN section_master sec ON s.section = sec.id
        WHERE s.school_id = ? AND (s.status = 1 OR s.status = '1' OR s.status IS NULL)
      `;
      const studentParams = [schoolId];
      if (branchId) {
        studentSql += ` AND s.branch_id = ?`;
        studentParams.push(branchId);
      }
      if (query) {
        studentSql += ` AND (s.first_name LIKE ? OR s.last_name LIKE ? OR s.admission_number LIKE ? OR s.primary_contact_number LIKE ?)`;
        studentParams.push(searchParam, searchParam, searchParam, searchParam);
      }
      studentSql += ` ORDER BY s.first_name ASC LIMIT 20`;
      const [students] = await pool.query(studentSql, studentParams).catch(() => [[]]);
      for (const s of students) {
        let classSectionInfo = '';
        if (s.class_name) {
          classSectionInfo = `Class ${s.class_name}${s.section_name ? ` (${s.section_name})` : ''}`;
        }
        results.push({
          id: s.id,
          name: s.name.trim(),
          role: 'student',
          role_label: 'Student',
          code: s.code,
          info: classSectionInfo ? `${classSectionInfo}${s.code ? ` • Adm: ${s.code}` : ''}` : (s.code ? `Adm: ${s.code}` : ''),
          picture: s.picture,
        });
      }
    }

    // 3. Search Parents
    if (!filterRole || filterRole === 'parent') {
      let parentSql = `
        SELECT 
          p.id,
          CONCAT(TRIM(COALESCE(p.first_name, '')), ' ', TRIM(COALESCE(p.last_name, ''))) AS name,
          'parent' AS role,
          p.picture,
          pm.email AS email,
          p.phone
        FROM parent_info p
        LEFT JOIN parent_master pm ON p.parent_id = pm.id
        WHERE p.school_id = ? AND (p.status = 1 OR p.status IS NULL)
      `;
      const parentParams = [schoolId];
      if (branchId) {
        parentSql += ` AND (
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
        parentParams.push(branchId, branchId);
      }
      if (query) {
        parentSql += ` AND (p.first_name LIKE ? OR p.last_name LIKE ? OR p.phone LIKE ? OR pm.email LIKE ?)`;
        parentParams.push(searchParam, searchParam, searchParam, searchParam);
      }
      parentSql += ` ORDER BY p.first_name ASC LIMIT 20`;
      const [parents] = await pool.query(parentSql, parentParams).catch(() => [[]]);
      for (const p of parents) {
        results.push({
          id: p.id,
          name: p.name.trim(),
          role: 'parent',
          role_label: 'Parent',
          info: p.phone ? `Phone: ${p.phone}` : (p.email ? `Email: ${p.email}` : ''),
          picture: p.picture,
        });
      }
    }

    // 4. Search Staff / Admins
    if (!filterRole || filterRole === 'admin' || filterRole === 'staff') {
      let userSql = `
        SELECT 
          u.id,
          CONCAT(TRIM(COALESCE(u.first_name, '')), ' ', TRIM(COALESCE(u.last_name, ''))) AS name,
          'admin' AS role,
          u.picture,
          u.email,
          u.phone,
          CASE 
            WHEN u.admin_type = 1 THEN 'Super Admin'
            ELSE r.role_name
          END AS designation
        FROM user_master u
        LEFT JOIN role_master r ON u.role = r.id
        WHERE u.school_id = ? AND (u.status = 1 OR u.status IS NULL)
      `;
      const userParams = [schoolId];
      if (branchId) {
        userSql += ` AND (u.branch_id = ? OR u.admin_type = 1)`;
        userParams.push(branchId);
      }
      if (query) {
        userSql += ` AND (u.first_name LIKE ? OR u.last_name LIKE ? OR u.phone LIKE ? OR u.email LIKE ?)`;
        userParams.push(searchParam, searchParam, searchParam, searchParam);
      }
      userSql += ` ORDER BY u.first_name ASC LIMIT 20`;
      const [users] = await pool.query(userSql, userParams).catch(() => [[]]);
      for (const u of users) {
        results.push({
          id: u.id,
          name: u.name.trim(),
          role: 'admin',
          role_label: u.designation || 'Staff',
          info: u.email ? u.email : (u.phone ? `Phone: ${u.phone}` : ''),
          picture: u.picture,
        });
      }
    }

    return res.status(200).json({ success: true, data: results });
  } catch (err) {
    console.error('Error in searchUsers:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.dispatchNoticeNotifications = dispatchNoticeNotifications;
