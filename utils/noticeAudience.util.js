const { pool } = require('../config/db.config');
const { nowInTz, DEFAULT_TZ } = require('./schoolTime.util');
const DataScope = require('./dataScope.util');

/**
 * Centralized Notice Audience & Scheduling Utilities
 *
 * Single source of truth used across:
 * - AnnouncementModel (create/update/enrich/paginate)
 * - AdminAnnouncementController (create/update/push & socket dispatch)
 * - NoticeSchedulerJob (scheduled status=3 -> status=1 activation)
 * - Teacher, Parent, and Student portal notice & dashboard controllers
 *
 * Notice Status Codes (notice.status INT):
 *   1 = Active (Published & visible to targeted audience)
 *   2 = Inactive / Draft (Hidden, will NOT auto-publish)
 *   3 = Scheduled (Future publish_on; auto-publishes via NoticeSchedulerJob when due)
 *   4 = Deleted (Soft-deleted)
 */

const LEGACY_CODE_TO_ROLE = {
  '1': 'Student',
  '2': 'Parent',
  '3': 'Teacher',
  '4': 'Admin',
  '5': 'Super Admin',
  '6': 'Staff',
};

const STANDARD_ROLE_CANONICAL = {
  student: 'Student',
  parent: 'Parent',
  teacher: 'Teacher',
  admin: 'Admin',
  'super admin': 'Super Admin',
  super_admin: 'Super Admin',
  staff: 'Staff',
};

const ROLE_TO_LEGACY_INT_CODE = {
  student: 1,
  parent: 2,
  teacher: 3,
  admin: 4,
  'super admin': 5,
  super_admin: 5,
  staff: 6,
};

/**
 * Normalize a single role token into a clean label.
 * Drops corrupt '0' / 0 / empty values (caused historically when strings were inserted into
 * legacy INT column `notice_message.message_to`), while preserving dynamic custom staff roles
 * from `role_master` (e.g. 'Accountant', 'Librarian', 'Receptionist').
 */
function normalizeRoleToken(raw) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === '0') return null;

  if (LEGACY_CODE_TO_ROLE[trimmed]) {
    return LEGACY_CODE_TO_ROLE[trimmed];
  }

  const lower = trimmed.toLowerCase();
  if (STANDARD_ROLE_CANONICAL[lower]) {
    return STANDARD_ROLE_CANONICAL[lower];
  }

  return trimmed;
}

/**
 * Normalize & deduplicate an array of role tokens cleanly.
 */
function normalizeNoticeRoles(rawRoles = []) {
  const list = Array.isArray(rawRoles) ? rawRoles : rawRoles ? [rawRoles] : [];
  const seen = new Set();
  const result = [];

  for (const item of list) {
    const label = normalizeRoleToken(item);
    if (!label) continue;
    const key = label.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(label);
    }
  }
  return result;
}

/**
 * Map a role token to its legacy integer code (1..6) for `notice_message.message_to` (INT).
 * Returns null for custom staff role names so MySQL NEVER coerces a string into `0`.
 */
function mapRoleToLegacyMessageToCode(raw) {
  const label = normalizeRoleToken(raw);
  if (!label) return null;
  const lower = label.toLowerCase();
  return ROLE_TO_LEGACY_INT_CODE[lower] || null;
}

/**
 * Format a client publish_on string ('YYYY-MM-DDTHH:mm' or 'YYYY-MM-DD HH:mm:ss')
 * into a clean MySQL DATETIME string ('YYYY-MM-DD HH:mm:ss') without UTC shifting.
 */
function formatPublishOnDateTime(rawPublishOn) {
  if (!rawPublishOn) return null;
  const cleaned = String(rawPublishOn).trim().replace('T', ' ');
  // Append ':00' if client sent 'YYYY-MM-DD HH:mm'
  if (/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}$/.test(cleaned)) {
    return `${cleaned}:00`;
  }
  if (/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2}/.test(cleaned)) {
    return cleaned.slice(0, 19);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) {
    return `${cleaned} 00:00:00`;
  }
  return cleaned.slice(0, 19);
}

/**
 * Determine whether a formatted 'YYYY-MM-DD HH:mm:ss' publish_on timestamp is strictly
 * in the future relative to school timezone (with a 60-second grace window so immediate
 * "publish now" submissions do not accidentally become scheduled).
 */
function isScheduledInFuture(rawOrFormattedPublishOn, graceSeconds = 60, nowDate = new Date()) {
  const formatted = formatPublishOnDateTime(rawOrFormattedPublishOn);
  if (!formatted || !/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2}$/.test(formatted)) {
    return false;
  }
  const cutoffStr = nowInTz(DEFAULT_TZ, new Date(nowDate.getTime() + graceSeconds * 1000)).dateTimeStr;
  return formatted > cutoffStr;
}

/**
 * Resolve final persisted notice status:
 * - Draft/Inactive (2 or 0) -> 2 (never auto-publishes)
 * - Active (1) + future publish_on -> 3 (Scheduled)
 * - Active (1) + current/past publish_on -> 1 (Published immediately)
 */
function resolveEffectiveNoticeStatus(requestedStatus, formattedPublishOn, nowDate = new Date()) {
  const parsed = Number(requestedStatus);
  if (parsed === 4) return 4;
  if (parsed === 2 || parsed === 0) return 2;
  if (isScheduledInFuture(formattedPublishOn, 60, nowDate)) {
    return 3;
  }
  return 1;
}

/**
 * Dynamically resolve the branch_id to store for an announcement:
 * - If a specific valid branch_id belonging to `schoolId` is provided -> return that branch_id.
 * - If `requestedBranchId` is null/'all' -> inspect `branch_master` for `schoolId`:
 *     * 1 active branch -> auto-assign that single branch's ID (prevents needless NULLs).
 *     * >1 active branches -> return null (genuine All-Campuses / School-Wide announcement).
 */
async function resolveDynamicAnnouncementBranchId(schoolId, requestedBranchId) {
  const parsedSchoolId = Number(schoolId);
  if (!parsedSchoolId) return null;

  const trimmed =
    requestedBranchId !== null && requestedBranchId !== undefined
      ? String(requestedBranchId).trim().toLowerCase()
      : '';

  const isExplicitAll =
    requestedBranchId === null ||
    requestedBranchId === undefined ||
    trimmed === '' ||
    trimmed === 'all' ||
    trimmed === '0' ||
    Number(requestedBranchId) === 0;

  if (!isExplicitAll) {
    const candidateId = DataScope.parseBranchId(requestedBranchId);
    if (!candidateId) {
      const err = new Error('Invalid branch selected for announcement.');
      err.statusCode = 400;
      throw err;
    }

    const [validRows] = await pool.query(
      `SELECT id FROM branch_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
      [candidateId, parsedSchoolId]
    );
    if (!validRows || validRows.length === 0) {
      const err = new Error('Selected campus branch does not exist in this school.');
      err.statusCode = 403;
      throw err;
    }
    return Number(validRows[0].id);
  }

  // Dynamic check: if the school only has a single active branch, store its real branch_id
  const [activeBranches] = await pool
    .query(
      `SELECT id FROM branch_master WHERE school_id = ? AND status = 1 ORDER BY is_main_branch DESC, id ASC LIMIT 2`,
      [parsedSchoolId]
    )
    .catch(() => [[]]);

  if (activeBranches && activeBranches.length === 1) {
    return Number(activeBranches[0].id);
  }

  // Multi-branch school with "All Campuses" selected -> null means visible to all campuses
  return null;
}

/**
 * Extract clean lowercase roles from a notice row (always prefers target_roles JSON,
 * falls back to clean non-zero message_to entries only for legacy rows).
 */
function getEffectiveLowerRoles(notice) {
  const targetRoles = normalizeNoticeRoles(notice?.target_roles);
  if (targetRoles.length > 0) {
    return targetRoles.map((r) => r.toLowerCase());
  }
  const msgTo = normalizeNoticeRoles(notice?.message_to);
  return msgTo.map((r) => r.toLowerCase());
}

/**
 * Fetch all class and (class, section) assignments for a teacher dynamically from BOTH
 * `teacher_class_assign` (subject teachers) AND `teacher_master` (class teachers).
 */
async function getTeacherClassSectionScope(schoolId, branchId, teacherId) {
  const assignedClassIds = new Set();
  const assignedClassSections = new Set(); // `${classId}:${sectionId}`

  const parsedSchoolId = Number(schoolId);
  const parsedTeacherId = Number(teacherId);
  if (!parsedSchoolId || !parsedTeacherId) {
    return { assignedClassIds, assignedClassSections };
  }

  const cleanBranchId = DataScope.parseBranchId(branchId);

  let assignQuery = `
    SELECT DISTINCT class_id, section_id
    FROM teacher_class_assign
    WHERE teacher_id = ? AND school_id = ? AND (status = 1 OR status IS NULL)
  `;
  const assignParams = [parsedTeacherId, parsedSchoolId];
  if (cleanBranchId) {
    assignQuery += ` AND branch_id = ?`;
    assignParams.push(cleanBranchId);
  }

  let teacherQuery = `
    SELECT class AS class_id, section AS section_id
    FROM teacher_master
    WHERE id = ? AND school_id = ? AND status != 4
  `;
  const teacherParams = [parsedTeacherId, parsedSchoolId];
  if (cleanBranchId) {
    teacherQuery += ` AND branch_id = ?`;
    teacherParams.push(cleanBranchId);
  }
  teacherQuery += ` LIMIT 1`;

  const [[assignRows], [teacherRows]] = await Promise.all([
    pool.query(assignQuery, assignParams).catch(() => [[]]),
    pool.query(teacherQuery, teacherParams).catch(() => [[]]),
  ]);

  for (const row of [...(assignRows || []), ...(teacherRows || [])]) {
    const cid = Number(row.class_id);
    const sid = Number(row.section_id);
    if (cid > 0) {
      assignedClassIds.add(cid);
      if (sid > 0) {
        assignedClassSections.add(`${cid}:${sid}`);
      }
    }
  }

  return { assignedClassIds, assignedClassSections };
}

/**
 * Defense-in-depth branch compatibility check for notices:
 * - School-wide notices (`branch_id IS NULL`) are visible to all branches.
 * - Branch-specific notices (`branch_id > 0`) are only visible when matching the actor's branchId / branchIds.
 */
function isNoticeBranchCompatible(notice, branchId, branchIds = undefined) {
  const noticeBranchId = DataScope.parseBranchId(notice?.branch_id);
  if (noticeBranchId === null) return true;

  if (Array.isArray(branchIds)) {
    const allowed = new Set(branchIds.map((b) => DataScope.parseBranchId(b)).filter(Boolean));
    if (branchId !== undefined) {
      const single = DataScope.parseBranchId(branchId);
      if (single) allowed.add(single);
    }
    return allowed.has(noticeBranchId);
  }

  if (branchId === undefined) return true;
  const actorBranchId = DataScope.parseBranchId(branchId);
  if (actorBranchId === null) return false;
  return noticeBranchId === actorBranchId;
}

/**
 * Check whether an Active (status = 1) notice is visible to a specific Teacher.
 */
function isNoticeVisibleToTeacher(notice, { teacherId, assignedClassIds, assignedClassSections, branchId, branch_id } = {}) {
  if (!notice || Number(notice.status ?? 1) !== 1) return false;
  const effectiveBranch = branchId !== undefined ? branchId : branch_id;
  if (!isNoticeBranchCompatible(notice, effectiveBranch)) return false;

  const type = notice.target_type || 'all';

  if (type === 'class_section') {
    const roles = getEffectiveLowerRoles(notice);
    const isTeacherTargeted = roles.length === 0 || roles.includes('teacher') || roles.includes('all');
    if (!isTeacherTargeted) return false;

    const noticeClasses = (notice.target_classes || []).map(Number).filter(Boolean);
    const noticeSections = (notice.target_sections || []).map(Number).filter(Boolean);

    if (noticeClasses.length === 0) return true;

    const matchesClass = noticeClasses.some((cid) => assignedClassIds?.has(cid));
    if (!matchesClass) return false;

    // If specific sections were targeted AND the teacher has section-level assignments, verify section match
    if (noticeSections.length > 0 && assignedClassSections && assignedClassSections.size > 0) {
      const matchesSection = noticeClasses.some((cid) =>
        noticeSections.some((sid) => assignedClassSections.has(`${cid}:${sid}`))
      );
      return matchesSection;
    }

    return true;
  }

  if (type === 'specific_users') {
    const tId = Number(teacherId);
    if (!tId) return false;
    return (notice.target_user_ids || []).some((u) => {
      if (typeof u === 'object' && u !== null) {
        const uRole = String(u.role || '').toLowerCase();
        return Number(u.id) === tId && (!uRole || uRole === 'teacher');
      }
      return false;
    });
  }

  // Default: target_type === 'all' (By Role)
  const roles = getEffectiveLowerRoles(notice);
  if (roles.length === 0) return true;
  return roles.includes('teacher') || roles.includes('all');
}

/**
 * Check whether an Active (status = 1) notice is visible to a specific Student.
 */
function isNoticeVisibleToStudent(notice, { studentId, classId, sectionId, branchId, branch_id } = {}) {
  if (!notice || Number(notice.status ?? 1) !== 1) return false;
  const effectiveBranch = branchId !== undefined ? branchId : branch_id;
  if (!isNoticeBranchCompatible(notice, effectiveBranch)) return false;

  const type = notice.target_type || 'all';

  if (type === 'class_section') {
    const roles = getEffectiveLowerRoles(notice);
    const isTargetedRole = roles.length === 0 || roles.includes('student') || roles.includes('all');
    if (!isTargetedRole) return false;

    const noticeClasses = (notice.target_classes || []).map(Number).filter(Boolean);
    const noticeSections = (notice.target_sections || []).map(Number).filter(Boolean);

    if (noticeClasses.length > 0 && (!classId || !noticeClasses.includes(Number(classId)))) {
      return false;
    }
    if (noticeSections.length > 0 && (!sectionId || !noticeSections.includes(Number(sectionId)))) {
      return false;
    }
    return true;
  }

  if (type === 'specific_users') {
    const sId = Number(studentId);
    if (!sId) return false;
    return (notice.target_user_ids || []).some((u) => {
      if (typeof u === 'object' && u !== null) {
        const uRole = String(u.role || '').toLowerCase();
        return Number(u.id) === sId && (!uRole || uRole === 'student');
      }
      return false;
    });
  }

  const roles = getEffectiveLowerRoles(notice);
  if (roles.length === 0) return true;
  return roles.includes('student') || roles.includes('all');
}

/**
 * Check whether an Active (status = 1) notice is visible to a specific Parent.
 * Strictly honors the Parent role selection (Student-only notices do NOT bleed into Parent portal).
 */
function isNoticeVisibleToParent(notice, { parentId, parentIds, classId, sectionId, branchId, branch_id, branchIds } = {}) {
  if (!notice || Number(notice.status ?? 1) !== 1) return false;
  const effectiveBranch = branchId !== undefined ? branchId : branch_id;
  if (!isNoticeBranchCompatible(notice, effectiveBranch, branchIds)) return false;

  const type = notice.target_type || 'all';

  if (type === 'class_section') {
    const roles = getEffectiveLowerRoles(notice);
    const isTargetedRole = roles.length === 0 || roles.includes('parent') || roles.includes('all');
    if (!isTargetedRole) return false;

    const noticeClasses = (notice.target_classes || []).map(Number).filter(Boolean);
    const noticeSections = (notice.target_sections || []).map(Number).filter(Boolean);

    if (noticeClasses.length > 0 && (!classId || !noticeClasses.includes(Number(classId)))) {
      return false;
    }
    if (noticeSections.length > 0 && (!sectionId || !noticeSections.includes(Number(sectionId)))) {
      return false;
    }
    return true;
  }

  if (type === 'specific_users') {
    const allowedParentIds = new Set();
    if (Array.isArray(parentIds)) {
      for (const id of parentIds) {
        const n = Number(id);
        if (Number.isInteger(n) && n > 0) allowedParentIds.add(n);
      }
    }
    const pId = Number(parentId);
    if (Number.isInteger(pId) && pId > 0) allowedParentIds.add(pId);
    if (allowedParentIds.size === 0) return false;
    return (notice.target_user_ids || []).some((u) => {
      if (typeof u === 'object' && u !== null) {
        const uRole = String(u.role || '').toLowerCase();
        return uRole === 'parent' && allowedParentIds.has(Number(u.id));
      }
      return false;
    });
  }

  const roles = getEffectiveLowerRoles(notice);
  if (roles.length === 0) return true;
  return roles.includes('parent') || roles.includes('all');
}

module.exports = {
  normalizeRoleToken,
  normalizeNoticeRoles,
  mapRoleToLegacyMessageToCode,
  formatPublishOnDateTime,
  isScheduledInFuture,
  resolveEffectiveNoticeStatus,
  resolveDynamicAnnouncementBranchId,
  getEffectiveLowerRoles,
  getTeacherClassSectionScope,
  isNoticeVisibleToTeacher,
  isNoticeVisibleToStudent,
  isNoticeVisibleToParent,
};
