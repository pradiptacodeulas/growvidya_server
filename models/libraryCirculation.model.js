const { pool } = require('../config/db.config');
const LibrarySettingModel = require('./librarySetting.model');
const LibraryFineAuditReportModel = require('./libraryFineAuditReport.model');
const LibraryLookupModel = require('./libraryLookup.model');

const VALID_MEMBER_TYPES = ['STUDENT', 'TEACHER', 'STAFF'];
const VALID_MEMBERSHIP_STATUSES = ['ACTIVE', 'SUSPENDED', 'CLEARED'];
const VALID_RETURN_CONDITIONS = ['GOOD', 'FAIR', 'DAMAGED', 'LOST'];

const createValidationError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const getLocalTodayDateStr = () => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

const parseStrictDateStr = (raw, label = 'Date') => {
  const str = String(raw || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    throw createValidationError(`${label} must be in YYYY-MM-DD format.`);
  }
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw createValidationError(`${label} is not a valid calendar date.`);
  }
  return str;
};

const addDaysToDateStr = (dateStr, days) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + Number(days || 0));
  const ry = dt.getUTCFullYear();
  const rm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const rd = String(dt.getUTCDate()).padStart(2, '0');
  return `${ry}-${rm}-${rd}`;
};

const requireValidBranchForSchool = async (db, schoolId, rawBranchId) => {
  const parsedBranchId = Number(rawBranchId);
  if (!Number.isInteger(parsedBranchId) || parsedBranchId <= 0) {
    throw createValidationError('A valid branch must be selected for this library operation.');
  }
  const [[branch]] = await db.query(
    `SELECT id FROM branch_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
    [parsedBranchId, Number(schoolId)]
  );
  if (!branch) {
    throw createValidationError('Selected branch does not belong to this school.');
  }
  return parsedBranchId;
};

class LibraryCirculationModel {
  // =========================================================
  // 1. LIBRARY MEMBERS (lib_members)
  // =========================================================
  static async getMembers(
    schoolId,
    {
      branchId = null,
      memberType = null,
      membershipStatus = null,
      policyId = null,
      classId = null,
      sectionId = null,
      search = null,
      page = null,
      limit = null,
    } = {}
  ) {
    const whereParts = ['m.school_id = ?', 'm.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('m.branch_id = ?');
      whereParams.push(Number(branchId));
    }
    if (memberType) {
      whereParts.push('m.member_type = ?');
      whereParams.push(String(memberType).trim().toUpperCase());
    }
    if (membershipStatus) {
      whereParts.push('m.membership_status = ?');
      whereParams.push(String(membershipStatus).trim().toUpperCase());
    }
    if (policyId) {
      whereParts.push('m.policy_id = ?');
      whereParams.push(Number(policyId));
    }
    if (classId) {
      whereParts.push('sm.class = ?');
      whereParams.push(Number(classId));
    }
    if (sectionId) {
      whereParts.push('sm.section = ?');
      whereParams.push(Number(sectionId));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereParts.push(
        `(m.library_card_no LIKE ?
          OR CONCAT_WS(' ', sm.first_name, sm.last_name) LIKE ?
          OR sm.admission_number LIKE ?
          OR CONCAT_WS(' ', tm.first_name, tm.last_name) LIKE ?
          OR tm.email_address LIKE ?
          OR CONCAT_WS(' ', um.first_name, um.last_name) LIKE ?
          OR um.email LIKE ?)`
      );
      whereParams.push(q, q, q, q, q, q, q);
    }

    const whereSql = whereParts.join(' AND ');
    const isPaginated =
      (page !== null && page !== undefined && page !== '') ||
      (limit !== null && limit !== undefined && limit !== '');

    let total = 0;
    let safePage = 1;
    let safeLimit = 10;
    let limitSql = '';
    const queryParams = [...whereParams];

    if (isPaginated) {
      safePage = Math.max(1, Number.parseInt(page, 10) || 1);
      safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10));
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM lib_members m
         INNER JOIN lib_member_policies p ON m.policy_id = p.id
         LEFT JOIN student_master sm ON m.student_id = sm.id
         LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
         LEFT JOIN user_master um ON m.user_id = um.id
         WHERE ${whereSql}`,
        whereParams
      );
      total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / safeLimit));
      if (safePage > totalPages) safePage = totalPages;
      const offset = (safePage - 1) * safeLimit;
      limitSql = ' LIMIT ? OFFSET ?';
      queryParams.push(safeLimit, offset);
    }

    const [rows] = await pool.query(
      `SELECT m.*,
              b.branch_name,
              p.policy_name,
              p.max_books_allowed,
              p.loan_duration_days AS max_loan_days,
              p.max_renewals,
              p.renewal_extension_days,
              p.fine_per_day,
              p.max_active_reservations,
              TRIM(CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT_WS(' ', sm.first_name, sm.last_name)
                WHEN m.member_type = 'TEACHER' THEN CONCAT_WS(' ', tm.first_name, tm.last_name)
                ELSE CONCAT_WS(' ', um.first_name, um.last_name)
              END) AS member_name,
              CASE
                WHEN m.member_type = 'STUDENT' THEN sm.admission_number
                WHEN m.member_type = 'TEACHER' THEN tm.email_address
                ELSE um.email
              END AS identifier_info,
              CASE
                WHEN m.member_type = 'STUDENT' THEN sm.primary_contact_number
                WHEN m.member_type = 'TEACHER' THEN tm.primary_contact_number
                ELSE um.phone
              END AS member_phone,
              cm.class_name,
              sec.section_name,
              (SELECT COUNT(*)
               FROM lib_active_loans al
               WHERE al.member_id = m.id AND al.school_id = m.school_id) AS active_loans_count,
              (SELECT COALESCE(SUM(f.balance_amount), 0)
               FROM lib_fines f
               WHERE f.member_id = m.id
                 AND f.school_id = m.school_id
                 AND f.status != 4
                 AND f.fine_status IN ('UNPAID', 'PARTIAL')) AS unpaid_fine_balance
       FROM lib_members m
       INNER JOIN lib_member_policies p ON m.policy_id = p.id
       LEFT JOIN branch_master b ON m.branch_id = b.id AND b.school_id = m.school_id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN class_master cm ON sm.class = cm.id
       LEFT JOIN section_master sec ON sm.section = sec.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       WHERE ${whereSql}
       ORDER BY m.id DESC${limitSql}`,
      queryParams
    );

    if (isPaginated) {
      return {
        items: rows,
        pagination: {
          total,
          page: safePage,
          limit: safeLimit,
          totalPages: Math.max(1, Math.ceil(total / safeLimit)),
        },
      };
    }
    return rows;
  }

  static async getMemberById(schoolId, id, scopedBranchId = null, { includeIdCardMeta = false } = {}) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (scopedBranchId) {
      branchSql = ' AND m.branch_id = ?';
      params.push(Number(scopedBranchId));
    }

    const idCardSelectSql = includeIdCardMeta
      ? `,
              sch.school_name,
              sch.school_code,
              sch.school_logo,
              sch.city AS school_city,
              sch.phone_number AS school_phone,
              CASE
                WHEN m.member_type = 'STUDENT' THEN sm.picture
                WHEN m.member_type = 'TEACHER' THEN tm.picture
                ELSE um.picture
              END AS member_picture,
              CASE
                WHEN m.member_type = 'STUDENT' THEN (
                  SELECT CONCAT_WS(', ',
                    NULLIF(TRIM(sa.address1), ''),
                    NULLIF(TRIM(sa.address2), ''),
                    ct.name,
                    st.state,
                    CASE WHEN NULLIF(TRIM(sa.postal_code), '') IS NOT NULL THEN CONCAT('PIN - ', TRIM(sa.postal_code)) ELSE NULL END
                  )
                  FROM student_address sa
                  LEFT JOIN cities ct ON sa.city = ct.id
                  LEFT JOIN states st ON sa.state = st.id_state AND (sa.country IS NULL OR st.country_id = sa.country)
                  WHERE sa.student_id = m.student_id
                  ORDER BY sa.id ASC
                  LIMIT 1
                )
                WHEN m.member_type = 'TEACHER' THEN COALESCE(
                  (
                    SELECT CONCAT_WS(', ',
                      NULLIF(TRIM(ta.address1), ''),
                      NULLIF(TRIM(ta.address2), ''),
                      ct.name,
                      st.state,
                      CASE WHEN NULLIF(TRIM(ta.postal_code), '') IS NOT NULL THEN CONCAT('PIN - ', TRIM(ta.postal_code)) ELSE NULL END
                    )
                    FROM teacher_address ta
                    LEFT JOIN cities ct ON ta.city = ct.id
                    LEFT JOIN states st ON ta.state = st.id_state AND (ta.country IS NULL OR st.country_id = ta.country)
                    WHERE ta.teacher_id = m.teacher_id AND ta.status != 4
                    ORDER BY ta.id ASC
                    LIMIT 1
                  ),
                  CONCAT_WS(', ',
                    NULLIF(TRIM(tm.address1), ''),
                    NULLIF(TRIM(tm.address2), ''),
                    CASE WHEN NULLIF(TRIM(tm.postal_code), '') IS NOT NULL THEN CONCAT('PIN - ', TRIM(tm.postal_code)) ELSE NULL END
                  )
                )
                ELSE (
                  SELECT CONCAT_WS(', ', ct.name, st.state)
                  FROM user_master um2
                  LEFT JOIN cities ct ON um2.city = ct.id
                  LEFT JOIN states st ON um2.state_id = st.id_state AND (um2.country_id IS NULL OR st.country_id = um2.country_id)
                  WHERE um2.id = m.user_id
                  LIMIT 1
                )
              END AS member_address,
              CASE
                WHEN m.member_type = 'STUDENT' THEN (
                  SELECT COALESCE(
                    NULLIF(TRIM(pg.phone), ''),
                    NULLIF(TRIM(pf.phone), ''),
                    NULLIF(TRIM(pm.phone), '')
                  )
                  FROM student_to_parent stp
                  LEFT JOIN parent_info pg ON stp.guardian_id = pg.id
                  LEFT JOIN parent_info pf ON stp.father_id = pf.id
                  LEFT JOIN parent_info pm ON stp.mother_id = pm.id
                  WHERE stp.student_id = m.student_id AND stp.status != 4
                  ORDER BY stp.id ASC
                  LIMIT 1
                )
                ELSE NULL
              END AS guardian_phone`
      : `,
              sch.school_name,
              sch.school_code`;

    const [[row]] = await pool.query(
      `SELECT m.*,
              b.branch_name,
              p.policy_name,
              p.max_books_allowed,
              p.loan_duration_days AS max_loan_days,
              p.max_renewals,
              p.renewal_extension_days,
              p.fine_per_day,
              p.grace_period_days,
              p.max_fine_cap,
              p.max_active_reservations,
              TRIM(CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT_WS(' ', sm.first_name, sm.last_name)
                WHEN m.member_type = 'TEACHER' THEN CONCAT_WS(' ', tm.first_name, tm.last_name)
                ELSE CONCAT_WS(' ', um.first_name, um.last_name)
              END) AS member_name,
              CASE
                WHEN m.member_type = 'STUDENT' THEN sm.admission_number
                WHEN m.member_type = 'TEACHER' THEN tm.email_address
                ELSE um.email
              END AS identifier_info,
              CASE
                WHEN m.member_type = 'STUDENT' THEN sm.primary_contact_number
                WHEN m.member_type = 'TEACHER' THEN tm.primary_contact_number
                ELSE um.phone
              END AS member_phone,
              cm.class_name,
              sec.section_name,
              (SELECT COUNT(*)
               FROM lib_active_loans al
               WHERE al.member_id = m.id AND al.school_id = m.school_id) AS active_loans_count,
              (SELECT COALESCE(SUM(f.balance_amount), 0)
               FROM lib_fines f
               WHERE f.member_id = m.id
                 AND f.school_id = m.school_id
                 AND f.status != 4
                 AND f.fine_status IN ('UNPAID', 'PARTIAL')) AS unpaid_fine_balance
              ${idCardSelectSql}
       FROM lib_members m
       INNER JOIN lib_member_policies p ON m.policy_id = p.id
       LEFT JOIN branch_master b ON m.branch_id = b.id AND b.school_id = m.school_id
       LEFT JOIN school_master sch ON m.school_id = sch.id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN class_master cm ON sm.class = cm.id
       LEFT JOIN section_master sec ON sm.section = sec.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       WHERE m.id = ? AND m.school_id = ? AND m.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );

    return row || null;
  }

  static async searchMemberCandidates(
    schoolId,
    { branchId = null, memberType = 'STUDENT', classId = null, sectionId = null, search = '', limit = 50 } = {}
  ) {
    const parsedSchoolId = Number(schoolId);
    const type = String(memberType || 'STUDENT').trim().toUpperCase();
    if (!VALID_MEMBER_TYPES.includes(type)) {
      throw createValidationError('member_type must be STUDENT, TEACHER, or STAFF.');
    }
    const safeLimit = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));
    const qStr = String(search || '').trim();
    const like = qStr ? `%${qStr}%` : null;

    if (type === 'STUDENT') {
      const ayFilter = await LibraryLookupModel.resolveCurrentAcademicYearFilter(
        parsedSchoolId,
        branchId,
        's'
      );
      if (!ayFilter.hasCurrentYear) {
        return [];
      }

      const whereParts = ['s.school_id = ?', 's.status = 1', ayFilter.clause];
      const params = [parsedSchoolId, ...ayFilter.params];

      if (branchId) {
        whereParts.push('s.branch_id = ?');
        params.push(Number(branchId));
      }
      if (classId) {
        whereParts.push('s.class = ?');
        params.push(Number(classId));
      }
      if (sectionId) {
        whereParts.push('s.section = ?');
        params.push(Number(sectionId));
      }
      if (like) {
        whereParts.push(
          `(CONCAT_WS(' ', s.first_name, s.last_name) LIKE ? OR s.admission_number LIKE ? OR s.primary_contact_number LIKE ?)`
        );
        params.push(like, like, like);
      }

      params.push(safeLimit);
      const [rows] = await pool.query(
        `SELECT s.id,
                s.branch_id,
                TRIM(CONCAT_WS(' ', s.first_name, s.last_name)) AS display_name,
                s.admission_number AS identifier,
                s.primary_contact_number AS phone,
                cm.class_name,
                sec.section_name,
                lm.id AS existing_member_id,
                lm.library_card_no AS existing_card_no
         FROM student_master s
         LEFT JOIN class_master cm ON s.class = cm.id
         LEFT JOIN section_master sec ON s.section = sec.id
         LEFT JOIN lib_members lm
           ON lm.school_id = s.school_id AND lm.student_id = s.id AND lm.status != 4
         WHERE ${whereParts.join(' AND ')}
         ORDER BY (lm.id IS NOT NULL) ASC, s.first_name ASC, s.last_name ASC, s.id DESC
         LIMIT ?`,
        params
      );
      return rows;
    }

    if (type === 'TEACHER') {
      const whereParts = ['t.school_id = ?', 't.status != 4'];
      const params = [parsedSchoolId];

      if (branchId) {
        whereParts.push('t.branch_id = ?');
        params.push(Number(branchId));
      }
      if (like) {
        whereParts.push(
          `(CONCAT_WS(' ', t.first_name, t.last_name) LIKE ? OR t.email_address LIKE ? OR t.primary_contact_number LIKE ?)`
        );
        params.push(like, like, like);
      }

      params.push(safeLimit);
      const [rows] = await pool.query(
        `SELECT t.id,
                t.branch_id,
                TRIM(CONCAT_WS(' ', t.first_name, t.last_name)) AS display_name,
                t.email_address AS identifier,
                t.primary_contact_number AS phone,
                lm.id AS existing_member_id,
                lm.library_card_no AS existing_card_no
         FROM teacher_master t
         LEFT JOIN lib_members lm
           ON lm.school_id = t.school_id AND lm.teacher_id = t.id AND lm.status != 4
         WHERE ${whereParts.join(' AND ')}
         ORDER BY (lm.id IS NOT NULL) ASC, t.first_name ASC, t.last_name ASC, t.id DESC
         LIMIT ?`,
        params
      );
      return rows;
    }

    // STAFF (user_master)
    const whereParts = ['u.school_id = ?', 'u.status != 4'];
    const params = [parsedSchoolId];

    if (branchId) {
      whereParts.push('u.branch_id = ?');
      params.push(Number(branchId));
    }
    if (like) {
      whereParts.push(
        `(CONCAT_WS(' ', u.first_name, u.last_name) LIKE ? OR u.email LIKE ? OR u.phone LIKE ?)`
      );
      params.push(like, like, like);
    }

    params.push(safeLimit);
    const [rows] = await pool.query(
      `SELECT u.id,
              u.branch_id,
              TRIM(CONCAT_WS(' ', u.first_name, u.last_name)) AS display_name,
              u.email AS identifier,
              u.phone AS phone,
              lm.id AS existing_member_id,
              lm.library_card_no AS existing_card_no
       FROM user_master u
       LEFT JOIN lib_members lm
         ON lm.school_id = u.school_id AND lm.user_id = u.id AND lm.status != 4
       WHERE ${whereParts.join(' AND ')}
       ORDER BY (lm.id IS NOT NULL) ASC, u.first_name ASC, u.last_name ASC, u.id DESC
       LIMIT ?`,
      params
    );
    return rows;
  }

  static async enrollMember(schoolId, data) {
    const parsedSchoolId = Number(schoolId);
    const memberType = String(data.member_type || '').trim().toUpperCase();
    if (!VALID_MEMBER_TYPES.includes(memberType)) {
      throw createValidationError('member_type must be STUDENT, TEACHER, or STAFF.');
    }

    const branchId = await requireValidBranchForSchool(pool, parsedSchoolId, data.branch_id);

    let studentId = null;
    let teacherId = null;
    let userId = null;
    let refId = null;
    let identityCol = '';

    let studentClassId = null;
    if (memberType === 'STUDENT') {
      studentId = Number(data.student_id || data.member_ref_id);
      refId = studentId;
      identityCol = 'student_id';
      if (!Number.isInteger(studentId) || studentId <= 0) {
        throw createValidationError('Please select a student to enroll.');
      }
      const [[stu]] = await pool.query(
        `SELECT id, branch_id, class, academic_year, status FROM student_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
        [studentId, parsedSchoolId]
      );
      if (!stu) {
        throw createValidationError('Selected student was not found in this school.');
      }
      if (Number(stu.status) !== 1) {
        throw createValidationError('Only active students can be enrolled as library members.');
      }
      if (!stu.branch_id || Number(stu.branch_id) !== branchId) {
        throw createValidationError('Selected student belongs to a different branch.');
      }
      const ayFilter = await LibraryLookupModel.resolveCurrentAcademicYearFilter(
        parsedSchoolId,
        stu.branch_id || branchId,
        's'
      );
      if (!ayFilter.hasCurrentYear || Number(stu.academic_year) !== Number(ayFilter.currentYearId)) {
        throw createValidationError(
          'Only students belonging to the currently active academic year can be enrolled as library members.'
        );
      }
      studentClassId = stu.class ? Number(stu.class) : null;
    } else if (memberType === 'TEACHER') {
      teacherId = Number(data.teacher_id || data.member_ref_id);
      refId = teacherId;
      identityCol = 'teacher_id';
      if (!Number.isInteger(teacherId) || teacherId <= 0) {
        throw createValidationError('Please select a teacher to enroll.');
      }
      const [[tch]] = await pool.query(
        `SELECT id, branch_id FROM teacher_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
        [teacherId, parsedSchoolId]
      );
      if (!tch) {
        throw createValidationError('Selected teacher was not found in this school.');
      }
      if (!tch.branch_id || Number(tch.branch_id) !== branchId) {
        throw createValidationError('Selected teacher belongs to a different branch.');
      }
    } else {
      userId = Number(data.user_id || data.member_ref_id);
      refId = userId;
      identityCol = 'user_id';
      if (!Number.isInteger(userId) || userId <= 0) {
        throw createValidationError('Please select a staff member to enroll.');
      }
      const [[usr]] = await pool.query(
        `SELECT id, branch_id FROM user_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
        [userId, parsedSchoolId]
      );
      if (!usr) {
        throw createValidationError('Selected staff member was not found in this school.');
      }
      if (!usr.branch_id || Number(usr.branch_id) !== branchId) {
        throw createValidationError('Selected staff member belongs to a different branch.');
      }
    }

    const policyId = Number(data.policy_id);
    if (!Number.isInteger(policyId) || policyId <= 0) {
      throw createValidationError('Please select a borrowing policy.');
    }
    const [[policy]] = await pool.query(
      `SELECT id, member_type, branch_id, class_id, status FROM lib_member_policies
       WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
      [policyId, parsedSchoolId]
    );
    if (!policy) {
      throw createValidationError('Selected borrowing policy was not found.');
    }
    if (Number(policy.status) !== 1) {
      throw createValidationError('Selected borrowing policy is inactive.');
    }
    if (Number(policy.branch_id) !== branchId) {
      throw createValidationError('Selected borrowing policy belongs to a different branch.');
    }
    if (String(policy.member_type).toUpperCase() !== memberType) {
      throw createValidationError(
        `Selected policy is for ${policy.member_type} members and cannot be assigned to a ${memberType}.`
      );
    }
    if (
      memberType === 'STUDENT' &&
      policy.class_id &&
      studentClassId &&
      Number(policy.class_id) !== studentClassId
    ) {
      throw createValidationError(
        'Selected borrowing policy is restricted to a different class and cannot be assigned to this student.'
      );
    }

    const membershipStatus = data.membership_status
      ? String(data.membership_status).trim().toUpperCase()
      : 'ACTIVE';
    if (!VALID_MEMBERSHIP_STATUSES.includes(membershipStatus)) {
      throw createValidationError('membership_status must be ACTIVE, SUSPENDED, or CLEARED.');
    }

    const joinedDate = data.joined_date
      ? parseStrictDateStr(data.joined_date, 'Joined date')
      : getLocalTodayDateStr();

    const prefix = memberType === 'STUDENT' ? 'LIB-STU' : memberType === 'TEACHER' ? 'LIB-TCH' : 'LIB-STF';
    const hasCustomCardNo = Boolean(data.library_card_no && String(data.library_card_no).trim());
    let cardNo = hasCustomCardNo
      ? String(data.library_card_no).trim().toUpperCase()
      : `${prefix}-${parsedSchoolId}-${String(refId).padStart(5, '0')}`;

    if (cardNo.length > 50) {
      throw createValidationError('Library card number must be 50 characters or fewer.');
    }

    // Check if person already has an active/non-deleted member row
    const [[existingActive]] = await pool.query(
      `SELECT id, status, library_card_no
       FROM lib_members
       WHERE school_id = ? AND ${identityCol} = ? AND status != 4
       LIMIT 1`,
      [parsedSchoolId, refId]
    );

    if (existingActive) {
      throw createValidationError(
        `This ${memberType.toLowerCase()} is already enrolled in the library (Card No: ${existingActive.library_card_no}).`
      );
    }

    // Check duplicate card number among non-deleted members; disambiguate auto-generated cards
    if (hasCustomCardNo) {
      const [[dupCard]] = await pool.query(
        `SELECT id FROM lib_members WHERE school_id = ? AND library_card_no = ? AND status != 4 LIMIT 1`,
        [parsedSchoolId, cardNo]
      );
      if (dupCard) {
        throw createValidationError(`Library card number "${cardNo}" is already assigned to another member.`);
      }
    } else {
      const baseCardNo = cardNo;
      for (let suffix = 2; suffix <= 50; suffix++) {
        const [[dupCard]] = await pool.query(
          `SELECT id FROM lib_members WHERE school_id = ? AND library_card_no = ? AND status != 4 LIMIT 1`,
          [parsedSchoolId, cardNo]
        );
        if (!dupCard) break;
        cardNo = `${baseCardNo}-${suffix}`;
      }
    }

    const [result] = await pool.query(
      `INSERT INTO lib_members
        (school_id, branch_id, policy_id, member_type, student_id, teacher_id, user_id,
         library_card_no, joined_date, membership_status, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        parsedSchoolId,
        branchId,
        policyId,
        memberType,
        studentId,
        teacherId,
        userId,
        cardNo,
        joinedDate,
        membershipStatus,
      ]
    );
    return result.insertId;
  }

  static async updateMember(schoolId, id, data, scopedBranchId = null) {
    const parsedSchoolId = Number(schoolId);
    const parsedId = Number(id);

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const findParams = [parsedId, parsedSchoolId];
      let branchSql = '';
      if (scopedBranchId) {
        branchSql = ' AND branch_id = ?';
        findParams.push(Number(scopedBranchId));
      }

      const [[existing]] = await conn.query(
        `SELECT * FROM lib_members WHERE id = ? AND school_id = ? AND status != 4 ${branchSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      let nextPolicyId = existing.policy_id;
      if (data.policy_id !== undefined && data.policy_id !== null && data.policy_id !== '') {
        const parsedPolicyId = Number(data.policy_id);
        if (!Number.isInteger(parsedPolicyId) || parsedPolicyId <= 0) {
          throw createValidationError('Selected borrowing policy is invalid.');
        }
        const [[policy]] = await conn.query(
          `SELECT id, member_type, branch_id, class_id, status FROM lib_member_policies
           WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
          [parsedPolicyId, parsedSchoolId]
        );
        if (!policy) {
          throw createValidationError('Selected borrowing policy was not found.');
        }
        if (Number(policy.status) !== 1) {
          throw createValidationError('Selected borrowing policy is inactive.');
        }
        if (Number(policy.branch_id) !== Number(existing.branch_id)) {
          throw createValidationError('Selected borrowing policy belongs to a different branch.');
        }
        if (String(policy.member_type).toUpperCase() !== String(existing.member_type).toUpperCase()) {
          throw createValidationError(
            `Selected policy is for ${policy.member_type} members and cannot be assigned to a ${existing.member_type}.`
          );
        }
        if (String(existing.member_type).toUpperCase() === 'STUDENT' && policy.class_id && existing.student_id) {
          const [[stu]] = await conn.query(
            `SELECT class FROM student_master WHERE id = ? AND school_id = ? LIMIT 1`,
            [existing.student_id, parsedSchoolId]
          );
          if (stu?.class && Number(stu.class) !== Number(policy.class_id)) {
            throw createValidationError(
              'Selected borrowing policy is restricted to a different class and cannot be assigned to this student.'
            );
          }
        }
        nextPolicyId = parsedPolicyId;
      }

      let nextStatus = existing.membership_status;
      if (data.membership_status !== undefined && data.membership_status !== null && data.membership_status !== '') {
        const candidateStatus = String(data.membership_status).trim().toUpperCase();
        if (!VALID_MEMBERSHIP_STATUSES.includes(candidateStatus)) {
          throw createValidationError('membership_status must be ACTIVE, SUSPENDED, or CLEARED.');
        }
        if (candidateStatus === 'CLEARED') {
          const [[loanRow]] = await conn.query(
            `SELECT COUNT(*) AS cnt FROM lib_active_loans WHERE school_id = ? AND member_id = ?`,
            [parsedSchoolId, parsedId]
          );
          if (Number(loanRow?.cnt || 0) > 0) {
            throw createValidationError(
              `Cannot mark member as CLEARED while ${loanRow.cnt} book(s) are still unreturned.`
            );
          }
          const [[resRow]] = await conn.query(
            `SELECT COUNT(*) AS cnt FROM lib_reservations
             WHERE school_id = ? AND member_id = ? AND status != 4 AND reservation_status IN ('QUEUED', 'READY_FOR_PICKUP')`,
            [parsedSchoolId, parsedId]
          );
          if (Number(resRow?.cnt || 0) > 0) {
            throw createValidationError(
              `Cannot mark member as CLEARED while ${resRow.cnt} active reservation(s) exist. Please cancel them first.`
            );
          }
          const [[fineRow]] = await conn.query(
            `SELECT COALESCE(SUM(balance_amount), 0) AS bal
             FROM lib_fines
             WHERE school_id = ? AND member_id = ? AND status != 4 AND fine_status IN ('UNPAID', 'PARTIAL')`,
            [parsedSchoolId, parsedId]
          );
          if (Number(fineRow?.bal || 0) > 0) {
            throw createValidationError(
              `Cannot mark member as CLEARED while unpaid fines of ₹${Number(fineRow.bal).toFixed(2)} remain.`
            );
          }
        }
        nextStatus = candidateStatus;
      }

      let nextCardNo = existing.library_card_no;
      if (data.library_card_no !== undefined && String(data.library_card_no).trim()) {
        const candidateCardNo = String(data.library_card_no).trim().toUpperCase();
        if (candidateCardNo.length > 50) {
          throw createValidationError('Library card number must be 50 characters or fewer.');
        }
        if (candidateCardNo !== existing.library_card_no) {
          const [[dupCard]] = await conn.query(
            `SELECT id FROM lib_members WHERE school_id = ? AND library_card_no = ? AND id != ? AND status != 4 LIMIT 1`,
            [parsedSchoolId, candidateCardNo, parsedId]
          );
          if (dupCard) {
            throw createValidationError(
              `Library card number "${candidateCardNo}" is already assigned to another member.`
            );
          }
          nextCardNo = candidateCardNo;
        }
      }

      const updParams = [nextPolicyId, nextStatus, nextCardNo, parsedId, parsedSchoolId];
      if (scopedBranchId) updParams.push(Number(scopedBranchId));

      const [result] = await conn.query(
        `UPDATE lib_members
         SET policy_id = ?,
             membership_status = ?,
             library_card_no = ?
         WHERE id = ? AND school_id = ? AND status != 4 ${branchSql}`,
        updParams
      );
      await conn.commit();
      return result.affectedRows > 0;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async deleteMember(schoolId, id, scopedBranchId = null) {
    const parsedSchoolId = Number(schoolId);
    const parsedId = Number(id);

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const findParams = [parsedId, parsedSchoolId];
      let branchSql = '';
      if (scopedBranchId) {
        branchSql = ' AND branch_id = ?';
        findParams.push(Number(scopedBranchId));
      }

      const [[existing]] = await conn.query(
        `SELECT id, library_card_no FROM lib_members WHERE id = ? AND school_id = ? AND status != 4 ${branchSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const [[loanRow]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM lib_active_loans WHERE school_id = ? AND member_id = ?`,
        [parsedSchoolId, parsedId]
      );
      if (Number(loanRow?.cnt || 0) > 0) {
        throw createValidationError(
          `Cannot delete member ${existing.library_card_no} while ${loanRow.cnt} active loan(s) are unreturned.`
        );
      }

      const [[resRow]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM lib_reservations
         WHERE school_id = ? AND member_id = ? AND status != 4 AND reservation_status IN ('QUEUED', 'READY_FOR_PICKUP')`,
        [parsedSchoolId, parsedId]
      );
      if (Number(resRow?.cnt || 0) > 0) {
        throw createValidationError(
          `Cannot delete member ${existing.library_card_no} while ${resRow.cnt} active reservation(s) exist.`
        );
      }

      const [[fineRow]] = await conn.query(
        `SELECT COALESCE(SUM(balance_amount), 0) AS bal
         FROM lib_fines
         WHERE school_id = ? AND member_id = ? AND status != 4 AND fine_status IN ('UNPAID', 'PARTIAL')`,
        [parsedSchoolId, parsedId]
      );
      if (Number(fineRow?.bal || 0) > 0) {
        throw createValidationError(
          `Cannot delete member ${existing.library_card_no} while unpaid fines of ₹${Number(fineRow.bal).toFixed(2)} remain.`
        );
      }

      const [res] = await conn.query(
        `UPDATE lib_members SET status = 4 WHERE id = ? AND school_id = ? AND status != 4 ${branchSql}`,
        findParams
      );
      await conn.commit();
      return res.affectedRows > 0;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  // =========================================================
  // 2. CIRCULATIONS: ISSUE, RENEW, RETURN (lib_circulations)
  // =========================================================
  static async getCirculations(
    schoolId,
    {
      branchId = null,
      libraryId = null,
      bookId = null,
      memberId = null,
      loanStatus = null,
      search = null,
      page = null,
      limit = null,
    } = {}
  ) {
    const whereParts = ['c.school_id = ?', 'c.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('c.branch_id = ?');
      whereParams.push(Number(branchId));
    }
    if (libraryId) {
      whereParts.push('c.library_id = ?');
      whereParams.push(Number(libraryId));
    }
    if (bookId) {
      whereParts.push('bc.book_id = ?');
      whereParams.push(Number(bookId));
    }
    if (memberId) {
      whereParts.push('c.member_id = ?');
      whereParams.push(Number(memberId));
    }
    if (loanStatus) {
      const statusNorm = String(loanStatus).trim().toUpperCase();
      if (statusNorm === 'OVERDUE') {
        whereParts.push(`(c.loan_status = 'OVERDUE' OR (c.loan_status = 'ISSUED' AND c.due_date < CURDATE()))`);
      } else if (statusNorm === 'ISSUED') {
        whereParts.push(`(c.loan_status = 'ISSUED' AND c.due_date >= CURDATE())`);
      } else {
        whereParts.push('c.loan_status = ?');
        whereParams.push(statusNorm);
      }
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereParts.push(
        `(c.loan_no LIKE ? OR bc.accession_no LIKE ? OR bc.barcode_code LIKE ?
          OR bk.title LIKE ? OR m.library_card_no LIKE ?
          OR CONCAT_WS(' ', sm.first_name, sm.last_name) LIKE ?
          OR CONCAT_WS(' ', tm.first_name, tm.last_name) LIKE ?
          OR CONCAT_WS(' ', um.first_name, um.last_name) LIKE ?)`
      );
      whereParams.push(q, q, q, q, q, q, q, q);
    }

    const whereSql = whereParts.join(' AND ');
    const isPaginated =
      (page !== null && page !== undefined && page !== '') ||
      (limit !== null && limit !== undefined && limit !== '');

    let total = 0;
    let safePage = 1;
    let safeLimit = 10;
    let limitSql = '';
    const queryParams = [...whereParams];

    if (isPaginated) {
      safePage = Math.max(1, Number.parseInt(page, 10) || 1);
      safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10));
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM lib_circulations c
         INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
         INNER JOIN lib_books bk ON bc.book_id = bk.id
         INNER JOIN lib_libraries l ON c.library_id = l.id
         INNER JOIN lib_members m ON c.member_id = m.id
         INNER JOIN lib_member_policies p ON m.policy_id = p.id
         LEFT JOIN student_master sm ON m.student_id = sm.id
         LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
         LEFT JOIN user_master um ON m.user_id = um.id
         WHERE ${whereSql}`,
        whereParams
      );
      total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / safeLimit));
      if (safePage > totalPages) safePage = totalPages;
      const offset = (safePage - 1) * safeLimit;
      limitSql = ' LIMIT ? OFFSET ?';
      queryParams.push(safeLimit, offset);
    }

    const [rows] = await pool.query(
      `SELECT c.*,
              c.loan_no AS circulation_no,
              c.issued_at AS issue_date,
              c.returned_at AS return_date,
              CASE
                WHEN c.loan_status = 'ISSUED' AND c.due_date < CURDATE() THEN 'OVERDUE'
                ELSE c.loan_status
              END AS effective_loan_status,
              b.branch_name,
              bc.accession_no, bc.barcode_code, bc.copy_condition,
              bk.id AS book_id, bk.title AS book_title, bk.isbn_13,
              l.library_name,
              m.library_card_no, m.member_type, m.membership_status,
              p.policy_name, p.max_renewals, p.renewal_extension_days AS renewal_days, p.fine_per_day,
              TRIM(CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT_WS(' ', sm.first_name, sm.last_name)
                WHEN m.member_type = 'TEACHER' THEN CONCAT_WS(' ', tm.first_name, tm.last_name)
                ELSE CONCAT_WS(' ', um.first_name, um.last_name)
              END) AS member_name,
              TRIM(CONCAT_WS(' ', issuer.first_name, issuer.last_name)) AS issued_by_name,
              TRIM(CONCAT_WS(' ', receiver.first_name, receiver.last_name)) AS returned_to_name,
              CASE
                WHEN c.returned_at IS NOT NULL THEN GREATEST(0, DATEDIFF(DATE(c.returned_at), c.due_date))
                ELSE DATEDIFF(CURDATE(), c.due_date)
              END AS current_days_past_due,
              (SELECT COALESCE(SUM(f.assessed_amount), 0)
               FROM lib_fines f
               WHERE f.circulation_id = c.id AND f.school_id = c.school_id AND f.status != 4) AS fine_amount
       FROM lib_circulations c
       INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
       INNER JOIN lib_books bk ON bc.book_id = bk.id
       INNER JOIN lib_libraries l ON c.library_id = l.id
       INNER JOIN lib_members m ON c.member_id = m.id
       INNER JOIN lib_member_policies p ON m.policy_id = p.id
       LEFT JOIN branch_master b ON c.branch_id = b.id AND b.school_id = c.school_id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       LEFT JOIN user_master issuer ON c.issued_by = issuer.id
       LEFT JOIN user_master receiver ON c.returned_to = receiver.id
       WHERE ${whereSql}
       ORDER BY c.id DESC${limitSql}`,
      queryParams
    );

    if (isPaginated) {
      return {
        items: rows,
        pagination: {
          total,
          page: safePage,
          limit: safeLimit,
          totalPages: Math.max(1, Math.ceil(total / safeLimit)),
        },
      };
    }
    return rows;
  }

  static async getCirculationById(schoolId, id, scopedBranchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (scopedBranchId) {
      branchSql = ' AND c.branch_id = ?';
      params.push(Number(scopedBranchId));
    }

    const [[row]] = await pool.query(
      `SELECT c.*,
              c.loan_no AS circulation_no,
              c.issued_at AS issue_date,
              c.returned_at AS return_date,
              DATE_FORMAT(c.due_date, '%Y-%m-%d') AS due_date_str,
              DATE_FORMAT(c.returned_at, '%Y-%m-%d') AS returned_date_str,
              CASE
                WHEN c.loan_status = 'ISSUED' AND c.due_date < CURDATE() THEN 'OVERDUE'
                ELSE c.loan_status
              END AS effective_loan_status,
              b.branch_name,
              bc.accession_no, bc.barcode_code, bc.copy_condition, bc.availability_status, bc.purchase_price,
              bk.id AS book_id, bk.title AS book_title, bk.isbn_13, bk.replacement_price,
              l.library_name,
              m.library_card_no, m.member_type, m.membership_status,
              p.policy_name, p.max_renewals, p.renewal_extension_days AS renewal_days,
              p.fine_per_day, p.grace_period_days, p.max_fine_cap,
              TRIM(CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT_WS(' ', sm.first_name, sm.last_name)
                WHEN m.member_type = 'TEACHER' THEN CONCAT_WS(' ', tm.first_name, tm.last_name)
                ELSE CONCAT_WS(' ', um.first_name, um.last_name)
              END) AS member_name,
              TRIM(CONCAT_WS(' ', issuer.first_name, issuer.last_name)) AS issued_by_name,
              TRIM(CONCAT_WS(' ', receiver.first_name, receiver.last_name)) AS returned_to_name,
              CASE
                WHEN c.returned_at IS NOT NULL THEN GREATEST(0, DATEDIFF(DATE(c.returned_at), c.due_date))
                ELSE DATEDIFF(CURDATE(), c.due_date)
              END AS current_days_past_due
       FROM lib_circulations c
       INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
       INNER JOIN lib_books bk ON bc.book_id = bk.id
       INNER JOIN lib_libraries l ON c.library_id = l.id
       INNER JOIN lib_members m ON c.member_id = m.id
       INNER JOIN lib_member_policies p ON m.policy_id = p.id
       LEFT JOIN branch_master b ON c.branch_id = b.id AND b.school_id = c.school_id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       LEFT JOIN user_master issuer ON c.issued_by = issuer.id
       LEFT JOIN user_master receiver ON c.returned_to = receiver.id
       WHERE c.id = ? AND c.school_id = ? AND c.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );

    if (!row) return null;

    const [[renewals], [fines], settings] = await Promise.all([
      pool.query(
        `SELECT r.*, TRIM(CONCAT_WS(' ', u.first_name, u.last_name)) AS renewed_by_name
         FROM lib_renewals r
         LEFT JOIN user_master u ON r.renewed_by_user_id = u.id
         WHERE r.circulation_id = ? AND r.school_id = ?
         ORDER BY r.id DESC`,
        [row.id, Number(schoolId)]
      ),
      pool.query(
        `SELECT f.*
         FROM lib_fines f
         WHERE f.circulation_id = ? AND f.school_id = ? AND f.status != 4
         ORDER BY f.id DESC`,
        [row.id, Number(schoolId)]
      ),
      LibrarySettingModel.getSettings(Number(schoolId), row.branch_id),
    ]);

    const refDateStr = row.returned_date_str || getLocalTodayDateStr();
    const estimatedOverdueDays = row.due_date_str
      ? await this.calculateChargeableOverdueDays(
          pool,
          Number(schoolId),
          row.branch_id,
          row.due_date_str,
          refDateStr,
          settings,
          row.grace_period_days
        )
      : 0;
    let estimatedOverdueFine = Number(
      (estimatedOverdueDays * Number(row.fine_per_day || 0)).toFixed(2)
    );
    if (Number(row.max_fine_cap || 0) > 0 && estimatedOverdueFine > Number(row.max_fine_cap)) {
      estimatedOverdueFine = Number(row.max_fine_cap);
    }
    const purchasePriceNum = Number(row.purchase_price || 0);
    const replacementPriceNum = Number(row.replacement_price || 0);
    const lostBookReplacementAmount = Number(
      (purchasePriceNum > 0 ? purchasePriceNum : replacementPriceNum).toFixed(2)
    );

    return {
      ...row,
      fine_amount: fines.reduce((sum, f) => sum + Number(f.assessed_amount || 0), 0),
      estimated_overdue_days: estimatedOverdueDays,
      estimated_overdue_fine: estimatedOverdueFine,
      lost_book_replacement_amount: lostBookReplacementAmount,
      renewals,
      fines,
    };
  }

  static async issueBookInTransaction(conn, parsedSchoolId, data) {
    const targetBranchId = await requireValidBranchForSchool(conn, parsedSchoolId, data.branch_id);

    // 1. Validate inputs & lock Member (read policy separately to avoid serializing all members on shared policy row)
    if (
      data.member_id === undefined ||
      data.member_id === null ||
      data.member_id === '' ||
      typeof data.member_id === 'boolean'
    ) {
      throw createValidationError('Please select a library member to issue a book.');
    }
    const parsedMemberId = Number(data.member_id);
    if (!Number.isInteger(parsedMemberId) || parsedMemberId <= 0) {
      throw createValidationError('Selected library member ID is invalid.');
    }
    if (
      data.copy_id !== undefined &&
      data.copy_id !== null &&
      data.copy_id !== '' &&
      (typeof data.copy_id === 'boolean' || !Number.isInteger(Number(data.copy_id)) || Number(data.copy_id) <= 0)
    ) {
      throw createValidationError('Selected physical copy ID is invalid.');
    }
    const [[memberRow]] = await conn.query(
      `SELECT * FROM lib_members WHERE id = ? AND school_id = ? AND status != 4 FOR UPDATE`,
      [parsedMemberId, parsedSchoolId]
    );
    if (!memberRow) throw createValidationError('Library member not found.', 404);
    const [[policyRow]] = await conn.query(
      `SELECT max_books_allowed, loan_duration_days FROM lib_member_policies WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
      [Number(memberRow.policy_id), parsedSchoolId]
    );
    if (!policyRow) throw createValidationError('Assigned borrowing policy was not found.', 404);
    const member = { ...memberRow, ...policyRow };
    if (Number(member.branch_id) !== targetBranchId) {
      throw createValidationError('Selected library member belongs to a different branch.');
    }
    if (member.membership_status !== 'ACTIVE') {
      throw createValidationError(
        `Member status is ${member.membership_status}. Only ACTIVE members can borrow books.`
      );
    }

    // Validate optional academic_year_id belongs to school
    let validAcademicYearId = null;
    if (data.academic_year_id !== undefined && data.academic_year_id !== null && data.academic_year_id !== '') {
      const parsedAyId = Number(data.academic_year_id);
      if (!Number.isInteger(parsedAyId) || parsedAyId <= 0) {
        throw createValidationError('Selected academic year is invalid.');
      }
      const [[ayRow]] = await conn.query(
        `SELECT id FROM academic_year_master WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
        [parsedAyId, parsedSchoolId, targetBranchId]
      );
      if (!ayRow) {
        throw createValidationError('Selected academic year does not belong to this branch.');
      }
      validAcademicYearId = parsedAyId;
    }

    // 2. Locate copy -> lock lib_books first (canonical lock order: lib_books -> lib_book_copies -> lib_reservations)
    const scannedCode = data.accession_no_or_barcode
      ? String(data.accession_no_or_barcode).trim()
      : '';
    let copyLookupSql = `SELECT bc.id, bc.book_id FROM lib_book_copies bc
                         INNER JOIN lib_books bk ON bc.book_id = bk.id AND bk.status != 4
                         WHERE bc.school_id = ? AND bc.status = 1 `;
    const copyLookupParams = [parsedSchoolId];

    if (scannedCode) {
      copyLookupSql += `AND (bc.accession_no = ? OR bc.barcode_code = ?) LIMIT 1`;
      copyLookupParams.push(scannedCode, scannedCode);
    } else if (data.copy_id) {
      copyLookupSql += `AND bc.id = ? LIMIT 1`;
      copyLookupParams.push(Number(data.copy_id));
    } else {
      throw createValidationError(
        'Please select an available physical copy or enter/scan an Accession No. or Barcode.'
      );
    }

    const [[copyRef]] = await conn.query(copyLookupSql, copyLookupParams);
    if (!copyRef) {
      if (scannedCode) {
        throw createValidationError(
          `No physical book copy found with Accession No. or Barcode "${scannedCode}". Please check the code and try again.`
        );
      }
      throw createValidationError('Physical book copy not found.', 404);
    }

    // Lock parent book row first to prevent AB-BA deadlocks across concurrent circulation/reservation operations
    await conn.query(
      `SELECT id FROM lib_books WHERE id = ? AND school_id = ? AND status != 4 FOR UPDATE`,
      [copyRef.book_id, parsedSchoolId]
    );

    const [[copy]] = await conn.query(
      `SELECT bc.*, bk.title
       FROM lib_book_copies bc
       INNER JOIN lib_books bk ON bc.book_id = bk.id AND bk.status != 4
       WHERE bc.id = ? AND bc.school_id = ? AND bc.status = 1 FOR UPDATE`,
      [copyRef.id, parsedSchoolId]
    );
    if (!copy) {
      throw createValidationError('Physical book copy not found.', 404);
    }

    if (Number(copy.branch_id) !== targetBranchId) {
      throw createValidationError(
        `Book copy "${copy.accession_no}" belongs to a different branch and cannot be issued here.`
      );
    }

    if (Number(copy.is_reference_only) === 1) {
      throw createValidationError(
        `Book copy "${copy.accession_no}" (${copy.title}) is a reference-only copy and cannot be issued out of the library.`
      );
    }

    // Check if this copy is already issued in lib_active_loans or marked ISSUED
    const [[activeLoan]] = await conn.query(
      `SELECT al.circulation_id, al.member_id, al.due_date, c.loan_no, m.library_card_no
       FROM lib_active_loans al
       LEFT JOIN lib_circulations c ON al.circulation_id = c.id
       LEFT JOIN lib_members m ON al.member_id = m.id
       WHERE al.school_id = ? AND al.copy_id = ?
       LIMIT 1 FOR UPDATE`,
      [parsedSchoolId, copy.id]
    );

    if (activeLoan || copy.availability_status === 'ISSUED') {
      if (activeLoan && Number(activeLoan.member_id) === Number(member.id)) {
        throw createValidationError(
          `Book copy "${copy.accession_no}" (${copy.title}) is already issued to this member${
            activeLoan.loan_no ? ` (Voucher: ${activeLoan.loan_no})` : ''
          } and has not been returned yet.`
        );
      }
      throw createValidationError(
        `Book copy "${copy.accession_no}" (${copy.title}) is already issued${
          activeLoan?.library_card_no ? ` to member ${activeLoan.library_card_no}` : ''
        }${activeLoan?.loan_no ? ` (Voucher: ${activeLoan.loan_no})` : ''} and cannot be issued again until it is returned.`
      );
    }

    if (copy.availability_status === 'RESERVED_HOLD') {
      const [[holdRes]] = await conn.query(
        `SELECT id, hold_expires_at,
                (hold_expires_at IS NOT NULL AND hold_expires_at < NOW()) AS is_expired
         FROM lib_reservations
         WHERE school_id = ? AND branch_id = ? AND assigned_copy_id = ? AND member_id = ?
           AND reservation_status = 'READY_FOR_PICKUP' AND status != 4
         LIMIT 1 FOR UPDATE`,
        [parsedSchoolId, targetBranchId, copy.id, member.id]
      );
      if (!holdRes) {
        throw createValidationError(
          `Book copy "${copy.accession_no}" (${copy.title}) is currently on reservation hold for another library member.`
        );
      }
      if (Number(holdRes.is_expired) === 1) {
        throw createValidationError(
          'This reservation pickup hold has expired. Please release/re-allocate the reservation before issuing.'
        );
      }
      await conn.query(
        `UPDATE lib_reservations SET reservation_status = 'FULFILLED' WHERE id = ?`,
        [holdRes.id]
      );
    } else if (copy.availability_status !== 'AVAILABLE') {
      throw createValidationError(
        `Book copy "${copy.accession_no}" (${copy.title}) is currently marked as ${copy.availability_status} and cannot be issued.`
      );
    }

    // 3. Check active loans quota for the member
    const [[loanCountRow]] = await conn.query(
      `SELECT COUNT(*) AS cnt FROM lib_active_loans WHERE school_id = ? AND member_id = ?`,
      [parsedSchoolId, Number(member.id)]
    );
    if (Number(loanCountRow?.cnt || 0) >= Number(member.max_books_allowed)) {
      throw createValidationError(
        `Borrowing limit reached (${member.max_books_allowed} books max allowed for this member's policy).`
      );
    }

    // Handle any open reservations for this same member & book — release any DIFFERENT held copy so it isn't orphaned!
    const [memberBookRes] = await conn.query(
      `SELECT id, assigned_copy_id, reservation_status
       FROM lib_reservations
       WHERE school_id = ? AND branch_id = ? AND book_id = ? AND member_id = ?
         AND reservation_status IN ('QUEUED', 'READY_FOR_PICKUP') AND status != 4
       FOR UPDATE`,
      [parsedSchoolId, targetBranchId, copy.book_id, member.id]
    );

    for (const existingRes of memberBookRes) {
      const otherCopyId =
        existingRes.assigned_copy_id && Number(existingRes.assigned_copy_id) !== Number(copy.id)
          ? Number(existingRes.assigned_copy_id)
          : null;

      await conn.query(
        `UPDATE lib_reservations
         SET reservation_status = 'FULFILLED', assigned_copy_id = ?
         WHERE id = ? AND school_id = ?`,
        [copy.id, existingRes.id, parsedSchoolId]
      );

      if (otherCopyId) {
        const [relUpd] = await conn.query(
          `UPDATE lib_book_copies
           SET availability_status = 'AVAILABLE'
           WHERE id = ? AND school_id = ? AND branch_id = ? AND availability_status = 'RESERVED_HOLD'`,
          [otherCopyId, parsedSchoolId, targetBranchId]
        );
        if (relUpd.affectedRows > 0) {
          const [[releasedCopy]] = await conn.query(
            `SELECT id, book_id, library_id, branch_id, accession_no, availability_status, is_reference_only
             FROM lib_book_copies WHERE id = ? AND school_id = ? LIMIT 1`,
            [otherCopyId, parsedSchoolId]
          );
          if (releasedCopy) {
            await LibraryCirculationModel.allocateCopyToNextQueuedReservation(
              conn,
              parsedSchoolId,
              releasedCopy
            );
          }
        }
      }
    }

    // 4. Calculate issue & due dates (preserve backdated issue_date in issued_at)
    const todayStr = getLocalTodayDateStr();
    const issueDateStr = data.issue_date
      ? parseStrictDateStr(data.issue_date, 'Issue date')
      : todayStr;
    let dueDateStr;
    if (data.due_date) {
      dueDateStr = parseStrictDateStr(data.due_date, 'Due date');
      if (dueDateStr < issueDateStr) {
        throw createValidationError('Due date cannot be earlier than the issue date.');
      }
    } else {
      dueDateStr = addDaysToDateStr(issueDateStr, Number(member.loan_duration_days || 14));
    }

    const nowObj = new Date();
    const localTimeStr = `${String(nowObj.getHours()).padStart(2, '0')}:${String(nowObj.getMinutes()).padStart(2, '0')}:${String(nowObj.getSeconds()).padStart(2, '0')}`;
    const issuedAtVal = data.issue_date ? `${issueDateStr} ${localTimeStr}` : null;
    const initialLoanStatus = dueDateStr < todayStr ? 'OVERDUE' : 'ISSUED';

    const loanNo = await LibrarySettingModel.generateVoucherNumber(
      parsedSchoolId,
      'lib_circulations',
      'loan_no',
      'loan_prefix',
      'LOAN',
      conn,
      targetBranchId
    );

    // 5. Insert into lib_circulations
    const [circRes] = await conn.query(
      `INSERT INTO lib_circulations
        (school_id, branch_id, library_id, loan_no, book_id, copy_id, member_id,
         academic_year_id, issued_at, due_date, loan_status, issued_by, remarks, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, NOW()), ?, ?, ?, ?, 1)`,
      [
        parsedSchoolId,
        targetBranchId,
        Number(copy.library_id),
        loanNo,
        copy.book_id,
        copy.id,
        member.id,
        validAcademicYearId,
        issuedAtVal,
        dueDateStr,
        initialLoanStatus,
        data.issued_by ? Number(data.issued_by) : null,
        data.remarks ? String(data.remarks).trim() : null,
      ]
    );
    const circulationId = circRes.insertId;

    // 6. Insert into lib_active_loans
    await conn.query(
      `INSERT INTO lib_active_loans (copy_id, school_id, circulation_id, member_id, due_date)
       VALUES (?, ?, ?, ?, ?)`,
      [copy.id, parsedSchoolId, circulationId, member.id, dueDateStr]
    );

    // 7. Update copy availability_status
    await conn.query(
      `UPDATE lib_book_copies SET availability_status = 'ISSUED' WHERE id = ? AND school_id = ?`,
      [copy.id, parsedSchoolId]
    );

    return {
      id: circulationId,
      circulation_no: loanNo,
      due_date: dueDateStr,
      accession_no: copy.accession_no,
    };
  }

  static async issueBook(schoolId, data) {
    const parsedSchoolId = Number(schoolId);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const result = await LibraryCirculationModel.issueBookInTransaction(conn, parsedSchoolId, data);
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async renewLoan(
    schoolId,
    circulationId,
    {
      renewedByUserId = null,
      isSelfRenewal = false,
      expectedMemberId = null,
      remarks = null,
      scopedBranchId = null,
    } = {}
  ) {
    const parsedSchoolId = Number(schoolId);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const findParams = [Number(circulationId), parsedSchoolId];
      let branchSql = '';
      if (scopedBranchId) {
        branchSql = ' AND c.branch_id = ?';
        findParams.push(Number(scopedBranchId));
      }

      const [[circ]] = await conn.query(
        `SELECT c.*,
                DATE_FORMAT(c.due_date, '%Y-%m-%d') AS due_date_str,
                DATE_FORMAT(DATE_ADD(GREATEST(c.due_date, CURDATE()), INTERVAL p.renewal_extension_days DAY), '%Y-%m-%d') AS computed_new_due_date,
                m.membership_status,
                p.max_renewals,
                p.renewal_extension_days,
                p.allow_self_renewal
         FROM lib_circulations c
         INNER JOIN lib_members m ON c.member_id = m.id
         INNER JOIN lib_member_policies p ON m.policy_id = p.id
         WHERE c.id = ? AND c.school_id = ? AND c.status != 4 ${branchSql} FOR UPDATE`,
        findParams
      );
      if (!circ) throw createValidationError('Circulation loan record not found.', 404);
      if (expectedMemberId && Number(circ.member_id) !== Number(expectedMemberId)) {
        throw createValidationError('Forbidden: You can only renew your own borrowed books.', 403);
      }
      if (isSelfRenewal && !Number(circ.allow_self_renewal)) {
        throw createValidationError(
          'Self-renewal is not enabled for your borrowing policy. Please contact the Librarian.',
          403
        );
      }
      if (!['ISSUED', 'OVERDUE'].includes(circ.loan_status)) {
        throw createValidationError(`Cannot renew a loan with status ${circ.loan_status}.`);
      }
      const todayStr = getLocalTodayDateStr();
      if (circ.loan_status === 'OVERDUE' || (circ.due_date_str && circ.due_date_str < todayStr)) {
        throw createValidationError(
          'Cannot renew an overdue loan. Please return the book to the library desk first.'
        );
      }
      if (circ.membership_status !== 'ACTIVE') {
        throw createValidationError(
          `Cannot renew loan: member status is ${circ.membership_status}. Only ACTIVE members can renew.`
        );
      }
      if (Number(circ.renewal_count) >= Number(circ.max_renewals)) {
        throw createValidationError(
          `Maximum renewals limit (${circ.max_renewals}) already reached for this loan.`
        );
      }

      const [[queuedRow]] = await conn.query(
        `SELECT COUNT(*) AS cnt
         FROM lib_reservations r
         INNER JOIN lib_members m ON r.member_id = m.id AND m.membership_status = 'ACTIVE' AND m.status != 4
         WHERE r.school_id = ? AND r.branch_id = ? AND r.book_id = ? AND r.member_id != ?
           AND r.reservation_status = 'QUEUED' AND r.status != 4`,
        [parsedSchoolId, Number(circ.branch_id), circ.book_id, circ.member_id]
      );
      if (Number(queuedRow?.cnt || 0) > 0) {
        throw createValidationError(
          'Renewal denied: Another active member is waiting in the reservation queue for this book.'
        );
      }

      const newDueDate = circ.computed_new_due_date;
      const oldDueDate = circ.due_date_str;
      const nextRenewalNo = Number(circ.renewal_count) + 1;

      await conn.query(
        `UPDATE lib_circulations
         SET due_date = ?, renewal_count = ?, loan_status = 'ISSUED'
         WHERE id = ? AND school_id = ?`,
        [newDueDate, nextRenewalNo, circ.id, parsedSchoolId]
      );

      await conn.query(
        `UPDATE lib_active_loans SET due_date = ? WHERE circulation_id = ? AND school_id = ?`,
        [newDueDate, circ.id, parsedSchoolId]
      );

      await conn.query(
        `INSERT INTO lib_renewals
          (school_id, circulation_id, old_due_date, new_due_date, renewal_channel, renewed_by_user_id, remarks)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          parsedSchoolId,
          circ.id,
          oldDueDate,
          newDueDate,
          isSelfRenewal ? 'SELF_PORTAL' : 'DESK',
          renewedByUserId ? Number(renewedByUserId) : null,
          remarks ? String(remarks).trim() : null,
        ]
      );

      await conn.commit();
      return { id: circ.id, renewal_count: nextRenewalNo, new_due_date: newDueDate };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async calculateChargeableOverdueDays(conn, schoolId, branchId, dueDateStr, returnDateStr, settings, graceDays) {
    const due = new Date(`${dueDateStr}T00:00:00Z`);
    const ret = new Date(`${returnDateStr}T00:00:00Z`);

    const rawDiffDays = Math.floor((ret - due) / (1000 * 60 * 60 * 24));
    if (rawDiffDays <= Number(graceDays || 0)) {
      return 0;
    }

    const weekendSet = new Set();
    if (settings?.exclude_weekends_in_fine) {
      let wRows = [];
      if (branchId) {
        const [branchWRows] = await conn.query(
          `SELECT weekends FROM weekends
           WHERE school_id = ? AND branch_id = ?
           ORDER BY id ASC
           LIMIT 1`,
          [Number(schoolId), Number(branchId)]
        );
        wRows = branchWRows;
      }
      if (!wRows || wRows.length === 0) {
        const [fallbackWRows] = await conn.query(
          `SELECT weekends FROM weekends
           WHERE school_id = ? AND branch_id IS NULL
           ORDER BY id ASC
           LIMIT 1`,
          [Number(schoolId)]
        );
        wRows = fallbackWRows;
      }
      const wStr = String(wRows[0]?.weekends || '').toLowerCase();
      const dayMap = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
      for (const [name, idx] of Object.entries(dayMap)) {
        if (wStr.includes(name)) weekendSet.add(idx);
      }
    }

    let holidays = [];
    if (settings?.exclude_holidays_in_fine) {
      const [hRows] = await conn.query(
        `SELECT DATE_FORMAT(from_date, '%Y-%m-%d') AS from_str,
                DATE_FORMAT(to_date, '%Y-%m-%d') AS to_str
         FROM holiday
         WHERE school_id = ? AND status = 1
           AND (branch_id = ? OR branch_id IS NULL)
           AND to_date >= ? AND from_date <= ?`,
        [Number(schoolId), branchId ? Number(branchId) : null, dueDateStr, returnDateStr]
      );
      holidays = hRows
        .filter((h) => h.from_str && h.to_str)
        .map((h) => ({
          from: new Date(`${h.from_str}T00:00:00Z`).getTime(),
          to: new Date(`${h.to_str}T00:00:00Z`).getTime(),
        }));
    }

    let chargeable = 0;
    const cursor = new Date(due);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    while (cursor <= ret) {
      const ts = cursor.getTime();
      const dow = cursor.getUTCDay();
      const isWeekend = weekendSet.has(dow);
      const isHoliday = holidays.some((h) => ts >= h.from && ts <= h.to);
      if (!isWeekend && !isHoliday) {
        chargeable += 1;
      }
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    return chargeable > Number(graceDays || 0) ? chargeable : 0;
  }

  static async returnBook(schoolId, circulationId, data = {}, scopedBranchId = null) {
    const parsedSchoolId = Number(schoolId);
    const returnCondition = data.return_condition
      ? String(data.return_condition).trim().toUpperCase()
      : 'GOOD';
    if (!VALID_RETURN_CONDITIONS.includes(returnCondition)) {
      throw createValidationError(
        `return_condition must be one of: ${VALID_RETURN_CONDITIONS.join(', ')}.`
      );
    }

    let explicitDamageFine = null;
    if (data.damage_fine_amount !== undefined && data.damage_fine_amount !== null && data.damage_fine_amount !== '') {
      if (typeof data.damage_fine_amount === 'boolean') {
        throw createValidationError('Damage/lost fine amount must be a valid non-negative number.');
      }
      const parsedFine = Number(data.damage_fine_amount);
      if (!Number.isFinite(parsedFine) || parsedFine < 0) {
        throw createValidationError('Damage/lost fine amount must be a valid non-negative number.');
      }
      explicitDamageFine = parsedFine;
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const findParams = [Number(circulationId), parsedSchoolId];
      let branchSql = '';
      if (scopedBranchId) {
        branchSql = ' AND c.branch_id = ?';
        findParams.push(Number(scopedBranchId));
      }

      const [[circ]] = await conn.query(
        `SELECT c.*,
                DATE_FORMAT(c.due_date, '%Y-%m-%d') AS due_date_str,
                DATE_FORMAT(c.issued_at, '%Y-%m-%d') AS issued_date_str,
                bc.book_id, bc.accession_no, bc.purchase_price,
                bk.replacement_price, bk.title AS book_title,
                m.member_type, m.student_id, m.teacher_id, m.user_id,
                p.fine_per_day, p.grace_period_days, p.max_fine_cap
         FROM lib_circulations c
         INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
         INNER JOIN lib_books bk ON bc.book_id = bk.id
         INNER JOIN lib_members m ON c.member_id = m.id
         INNER JOIN lib_member_policies p ON m.policy_id = p.id
         WHERE c.id = ? AND c.school_id = ? AND c.status != 4 ${branchSql} FOR UPDATE`,
        findParams
      );
      if (!circ) throw createValidationError('Circulation loan record not found.', 404);
      if (!['ISSUED', 'OVERDUE'].includes(circ.loan_status)) {
        throw createValidationError(`This loan is already marked as ${circ.loan_status}.`);
      }

      const returnDateStr = data.return_date
        ? parseStrictDateStr(data.return_date, 'Return date')
        : getLocalTodayDateStr();
      if (circ.issued_date_str && returnDateStr < circ.issued_date_str) {
        throw createValidationError(
          `Return date (${returnDateStr}) cannot be earlier than the issue date (${circ.issued_date_str}).`
        );
      }

      // Load branch-scoped governance settings AFTER locking circ so circ.branch_id is used!
      const settings = await LibrarySettingModel.getSettings(parsedSchoolId, circ.branch_id, conn);

      await conn.query(
        `DELETE FROM lib_active_loans WHERE circulation_id = ? AND school_id = ?`,
        [circ.id, parsedSchoolId]
      );

      const dueDateStr = circ.due_date_str;

      const overdueDays = await this.calculateChargeableOverdueDays(
        conn,
        parsedSchoolId,
        circ.branch_id,
        dueDateStr,
        returnDateStr,
        settings,
        circ.grace_period_days
      );

      let overdueFine = Number((overdueDays * Number(circ.fine_per_day || 0)).toFixed(2));
      if (Number(circ.max_fine_cap || 0) > 0 && overdueFine > Number(circ.max_fine_cap)) {
        overdueFine = Number(circ.max_fine_cap);
      }

      // Only assess damage/lost penalties when condition is DAMAGED or LOST (never on GOOD/FAIR)
      let damageOrLostFine = 0;
      if (returnCondition === 'DAMAGED' || returnCondition === 'LOST') {
        if (explicitDamageFine !== null && explicitDamageFine > 0) {
          damageOrLostFine = explicitDamageFine;
        } else if (returnCondition === 'LOST' && explicitDamageFine === null) {
          const purchasePriceNum = Number(circ.purchase_price || 0);
          const replacementPriceNum = Number(circ.replacement_price || 0);
          damageOrLostFine = purchasePriceNum > 0 ? purchasePriceNum : replacementPriceNum;
        }
      }

      const finalLoanStatus =
        returnCondition === 'LOST'
          ? 'LOST_REPORTED'
          : returnCondition === 'DAMAGED'
          ? 'DAMAGED_RETURN'
          : 'RETURNED';

      const nowObj = new Date();
      const localTimeStr = `${String(nowObj.getHours()).padStart(2, '0')}:${String(nowObj.getMinutes()).padStart(2, '0')}:${String(nowObj.getSeconds()).padStart(2, '0')}`;
      const returnedAtVal = data.return_date ? `${returnDateStr} ${localTimeStr}` : null;

      await conn.query(
        `UPDATE lib_circulations
         SET returned_at = COALESCE(?, NOW()),
             return_condition = ?,
             loan_status = ?,
             returned_to = ?,
             remarks = COALESCE(?, remarks)
         WHERE id = ? AND school_id = ?`,
        [
          returnedAtVal,
          returnCondition,
          finalLoanStatus,
          data.returned_to ? Number(data.returned_to) : null,
          data.remarks ? String(data.remarks).trim() : null,
          circ.id,
          parsedSchoolId,
        ]
      );

      const [existingFineRows] = await conn.query(
        `SELECT DISTINCT fine_type
         FROM lib_fines
         WHERE school_id = ? AND circulation_id = ? AND status != 4`,
        [parsedSchoolId, circ.id]
      );
      const existingFineTypes = new Set(
        existingFineRows.map((r) => String(r.fine_type || '').toUpperCase())
      );

      const createdFineIds = [];
      let newlyAssessedFine = 0;
      const createFineRecord = async (fineType, amount, reasonText) => {
        if (amount <= 0) return;
        const fineNo = await LibrarySettingModel.generateVoucherNumber(
          parsedSchoolId,
          'lib_fines',
          'fine_no',
          'fine_prefix',
          'FINE',
          conn,
          circ.branch_id
        );
        let feeInvoiceId = null;

        if (circ.member_type === 'STUDENT' && circ.student_id && settings?.auto_create_student_fee_invoice) {
          feeInvoiceId = await LibraryFineAuditReportModel.createStudentFineInvoice(conn, {
            schoolId: parsedSchoolId,
            branchId: circ.branch_id,
            studentId: circ.student_id,
            academicYearId: circ.academic_year_id,
            fineNo,
            fineType,
            accessionNo: circ.accession_no,
            amount,
            issueDate: returnDateStr,
            dueDate: returnDateStr,
          });
        }

        const [fRes] = await conn.query(
          `INSERT INTO lib_fines
            (school_id, branch_id, fine_no, circulation_id, member_id, fine_type,
             overdue_days, assessed_amount, waived_amount, paid_amount, fine_status,
             fee_invoice_id, remarks, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'UNPAID', ?, ?, 1)`,
          [
            parsedSchoolId,
            circ.branch_id,
            fineNo,
            circ.id,
            circ.member_id,
            fineType,
            fineType === 'OVERDUE' ? overdueDays : 0,
            amount,
            feeInvoiceId,
            reasonText,
          ]
        );
        createdFineIds.push(fRes.insertId);
        newlyAssessedFine = Number((newlyAssessedFine + amount).toFixed(2));
      };

      if (overdueFine > 0 && !existingFineTypes.has('OVERDUE')) {
        await createFineRecord('OVERDUE', overdueFine, `Overdue by ${overdueDays} chargeable day(s)`);
      }
      if (damageOrLostFine > 0) {
        const fType = returnCondition === 'LOST' ? 'LOST_BOOK' : 'DAMAGE';
        if (!existingFineTypes.has(fType)) {
          await createFineRecord(fType, damageOrLostFine, `${fType} penalty on copy ${circ.accession_no}`);
        }
      }

      let nextAvailability = 'AVAILABLE';
      let nextCondition = returnCondition === 'FAIR' ? 'FAIR' : 'GOOD';
      let promotedReservationId = null;

      if (returnCondition === 'LOST') {
        nextAvailability = 'LOST';
        nextCondition = 'DAMAGED';
      } else if (returnCondition === 'DAMAGED') {
        nextAvailability = 'UNDER_REPAIR';
        nextCondition = 'DAMAGED';
      }

      await conn.query(
        `UPDATE lib_book_copies
         SET availability_status = ?, copy_condition = ?
         WHERE id = ? AND school_id = ?`,
        [nextAvailability, nextCondition, circ.copy_id, parsedSchoolId]
      );

      if (nextAvailability === 'AVAILABLE') {
        const [[copyMeta]] = await conn.query(
          `SELECT id, book_id, library_id, branch_id, accession_no, availability_status, is_reference_only
           FROM lib_book_copies
           WHERE id = ? AND school_id = ? LIMIT 1`,
          [circ.copy_id, parsedSchoolId]
        );
        if (copyMeta) {
          const alloc = await LibraryCirculationModel.allocateCopyToNextQueuedReservation(
            conn,
            parsedSchoolId,
            copyMeta
          );
          if (alloc.allocated) {
            nextAvailability = 'RESERVED_HOLD';
            promotedReservationId = alloc.reservation_id;
          }
        }
      }

      await conn.commit();
      return {
        id: circ.id,
        loan_status: finalLoanStatus,
        overdue_days: overdueDays,
        fine_amount: newlyAssessedFine,
        created_fine_ids: createdFineIds,
        copy_availability_status: nextAvailability,
        promoted_reservation_id: promotedReservationId,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  // =========================================================
  // 3. RESERVATIONS HOLD QUEUE (lib_reservations)
  // =========================================================

  /**
   * Shared transactional helper: given an AVAILABLE non-reference physical copy,
   * allocate it to the next FIFO QUEUED reservation for the same book & branch (preferring same library).
   */
  static async allocateCopyToNextQueuedReservation(conn, schoolId, copy) {
    if (!copy || !copy.id || !copy.book_id || !copy.branch_id) return { allocated: false };
    if (copy.availability_status && copy.availability_status !== 'AVAILABLE') {
      return { allocated: false };
    }
    if (Number(copy.is_reference_only) === 1) {
      return { allocated: false };
    }

    const parsedSchoolId = Number(schoolId);
    const parsedBranchId = Number(copy.branch_id);

    const [[bookRow]] = await conn.query(
      `SELECT id FROM lib_books WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
      [Number(copy.book_id), parsedSchoolId, parsedBranchId]
    );
    if (!bookRow) {
      return { allocated: false };
    }

    const [[nextRes]] = await conn.query(
      `SELECT r.id, r.reservation_no, r.member_id, r.library_id, r.queue_position
       FROM lib_reservations r
       INNER JOIN lib_members m ON r.member_id = m.id AND m.membership_status = 'ACTIVE' AND m.status != 4
       WHERE r.school_id = ?
         AND r.branch_id = ?
         AND r.book_id = ?
         AND r.reservation_status = 'QUEUED'
         AND r.status != 4
       ORDER BY (r.library_id = ?) DESC, r.queue_position ASC, r.id ASC
       LIMIT 1 FOR UPDATE`,
      [parsedSchoolId, parsedBranchId, Number(copy.book_id), Number(copy.library_id || 0)]
    );

    if (!nextRes) {
      return { allocated: false };
    }

    const settings = await LibrarySettingModel.getSettings(parsedSchoolId, parsedBranchId, conn);
    const holdHours = Number(settings?.reservation_hold_hours || 48);

    await conn.query(
      `UPDATE lib_reservations
       SET reservation_status = 'READY_FOR_PICKUP',
           library_id = COALESCE(?, library_id),
           assigned_copy_id = ?,
           ready_at = NOW(),
           hold_expires_at = DATE_ADD(NOW(), INTERVAL ? HOUR)
       WHERE id = ? AND school_id = ?`,
      [copy.library_id ? Number(copy.library_id) : null, Number(copy.id), holdHours, nextRes.id, parsedSchoolId]
    );

    await conn.query(
      `UPDATE lib_book_copies
       SET availability_status = 'RESERVED_HOLD'
       WHERE id = ? AND school_id = ?`,
      [Number(copy.id), parsedSchoolId]
    );

    return {
      allocated: true,
      reservation_id: nextRes.id,
      reservation_no: nextRes.reservation_no,
      member_id: nextRes.member_id,
      copy_id: Number(copy.id),
      accession_no: copy.accession_no || null,
      hold_hours: holdHours,
    };
  }

  static async getReservations(
    schoolId,
    { branchId = null, libraryId = null, memberId = null, status = null, search = null, page = null, limit = null } = {}
  ) {
    const whereParts = ['r.school_id = ?', 'r.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('r.branch_id = ?');
      whereParams.push(Number(branchId));
    }
    if (libraryId) {
      whereParts.push('r.library_id = ?');
      whereParams.push(Number(libraryId));
    }
    if (memberId) {
      whereParts.push('r.member_id = ?');
      whereParams.push(Number(memberId));
    }
    if (status) {
      whereParts.push('r.reservation_status = ?');
      whereParams.push(String(status).trim().toUpperCase());
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereParts.push(
        `(r.reservation_no LIKE ? OR bk.title LIKE ? OR m.library_card_no LIKE ?
          OR bc.accession_no LIKE ?
          OR CONCAT_WS(' ', sm.first_name, sm.last_name) LIKE ?
          OR CONCAT_WS(' ', tm.first_name, tm.last_name) LIKE ?
          OR CONCAT_WS(' ', um.first_name, um.last_name) LIKE ?)`
      );
      whereParams.push(q, q, q, q, q, q, q);
    }

    const whereSql = whereParts.join(' AND ');
    const isPaginated =
      (page !== null && page !== undefined && page !== '') ||
      (limit !== null && limit !== undefined && limit !== '');

    let total = 0;
    let safePage = 1;
    let safeLimit = 10;
    let limitSql = '';
    const queryParams = [...whereParams];

    if (isPaginated) {
      safePage = Math.max(1, Number.parseInt(page, 10) || 1);
      safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10));
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM lib_reservations r
         INNER JOIN lib_books bk ON r.book_id = bk.id
         INNER JOIN lib_libraries l ON r.library_id = l.id
         INNER JOIN lib_members m ON r.member_id = m.id
         LEFT JOIN lib_book_copies bc ON r.assigned_copy_id = bc.id
         LEFT JOIN student_master sm ON m.student_id = sm.id
         LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
         LEFT JOIN user_master um ON m.user_id = um.id
         WHERE ${whereSql}`,
        whereParams
      );
      total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / safeLimit));
      if (safePage > totalPages) safePage = totalPages;
      const offset = (safePage - 1) * safeLimit;
      limitSql = ' LIMIT ? OFFSET ?';
      queryParams.push(safeLimit, offset);
    }

    const [rows] = await pool.query(
      `SELECT r.*,
              b.branch_name,
              bk.title AS book_title, bk.isbn_13,
              l.library_name,
              bc.accession_no AS allocated_accession_no,
              m.library_card_no, m.member_type,
              TRIM(CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT_WS(' ', sm.first_name, sm.last_name)
                WHEN m.member_type = 'TEACHER' THEN CONCAT_WS(' ', tm.first_name, tm.last_name)
                ELSE CONCAT_WS(' ', um.first_name, um.last_name)
              END) AS member_name,
              (SELECT COUNT(*)
               FROM lib_book_copies bc_av
               WHERE bc_av.school_id = r.school_id
                 AND bc_av.branch_id = r.branch_id
                 AND bc_av.book_id = r.book_id
                 AND bc_av.availability_status = 'AVAILABLE'
                 AND bc_av.is_reference_only = 0
                 AND bc_av.status = 1
              ) AS available_copies_count
       FROM lib_reservations r
       INNER JOIN lib_books bk ON r.book_id = bk.id
       INNER JOIN lib_libraries l ON r.library_id = l.id
       INNER JOIN lib_members m ON r.member_id = m.id
       LEFT JOIN branch_master b ON r.branch_id = b.id AND b.school_id = r.school_id
       LEFT JOIN lib_book_copies bc ON r.assigned_copy_id = bc.id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       WHERE ${whereSql}
       ORDER BY r.id DESC${limitSql}`,
      queryParams
    );

    if (isPaginated) {
      return {
        items: rows,
        pagination: {
          total,
          page: safePage,
          limit: safeLimit,
          totalPages: Math.max(1, Math.ceil(total / safeLimit)),
        },
      };
    }
    return rows;
  }

  static async getReservationById(schoolId, id, scopedBranchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (scopedBranchId) {
      branchSql = ' AND r.branch_id = ?';
      params.push(Number(scopedBranchId));
    }

    const [[row]] = await pool.query(
      `SELECT r.*,
              b.branch_name,
              bk.title AS book_title, bk.isbn_13,
              l.library_name,
              bc.accession_no AS allocated_accession_no,
              bc.barcode_code AS allocated_barcode_code,
              m.library_card_no, m.member_type, m.membership_status,
              TRIM(CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT_WS(' ', sm.first_name, sm.last_name)
                WHEN m.member_type = 'TEACHER' THEN CONCAT_WS(' ', tm.first_name, tm.last_name)
                ELSE CONCAT_WS(' ', um.first_name, um.last_name)
              END) AS member_name,
              (SELECT COUNT(*)
               FROM lib_book_copies bc_av
               WHERE bc_av.school_id = r.school_id
                 AND bc_av.branch_id = r.branch_id
                 AND bc_av.book_id = r.book_id
                 AND bc_av.availability_status = 'AVAILABLE'
                 AND bc_av.is_reference_only = 0
                 AND bc_av.status = 1
              ) AS available_copies_count
       FROM lib_reservations r
       INNER JOIN lib_books bk ON r.book_id = bk.id
       INNER JOIN lib_libraries l ON r.library_id = l.id
       INNER JOIN lib_members m ON r.member_id = m.id
       LEFT JOIN branch_master b ON r.branch_id = b.id AND b.school_id = r.school_id
       LEFT JOIN lib_book_copies bc ON r.assigned_copy_id = bc.id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       WHERE r.id = ? AND r.school_id = ? AND r.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );
    return row || null;
  }

  static async createReservation(schoolId, data) {
    const parsedSchoolId = Number(schoolId);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const resolvedBranchId = await requireValidBranchForSchool(conn, parsedSchoolId, data.branch_id);

      const memberId = Number(data.member_id);
      const bookId = Number(data.book_id);
      const libraryId = Number(data.library_id);

      if (!Number.isInteger(memberId) || memberId <= 0) {
        throw createValidationError('Please select a library member.');
      }
      if (!Number.isInteger(bookId) || bookId <= 0) {
        throw createValidationError('Please select a book title.');
      }
      if (!Number.isInteger(libraryId) || libraryId <= 0) {
        throw createValidationError('Please select a campus library.');
      }

      const [[member]] = await conn.query(
        `SELECT m.*, p.max_active_reservations
         FROM lib_members m
         INNER JOIN lib_member_policies p ON m.policy_id = p.id
         WHERE m.id = ? AND m.school_id = ? AND m.status != 4 FOR UPDATE`,
        [memberId, parsedSchoolId]
      );
      if (!member) throw createValidationError('Library member not found.', 404);
      if (Number(member.branch_id) !== resolvedBranchId) {
        throw createValidationError('Selected library member belongs to a different branch.');
      }
      if (member.membership_status !== 'ACTIVE') {
        throw createValidationError('Only ACTIVE library members can reserve books.');
      }

      const [[libRow]] = await conn.query(
        `SELECT id, branch_id FROM lib_libraries WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
        [libraryId, parsedSchoolId]
      );
      if (!libRow) throw createValidationError('Selected campus library was not found.');
      if (Number(libRow.branch_id) !== resolvedBranchId) {
        throw createValidationError('Selected campus library belongs to a different branch.');
      }

      // Lock parent book row FIRST (canonical order: lib_books -> lib_book_copies -> lib_reservations)
      // to eliminate insert-intention gap-lock deadlocks when 0 queued reservations exist
      const [[bookRow]] = await conn.query(
        `SELECT id, branch_id, title FROM lib_books WHERE id = ? AND school_id = ? AND status != 4 FOR UPDATE`,
        [bookId, parsedSchoolId]
      );
      if (!bookRow) throw createValidationError('Selected book title was not found.');
      if (Number(bookRow.branch_id) !== resolvedBranchId) {
        throw createValidationError('Selected book title belongs to a different branch.');
      }

      // Ensure at least one circulatable copy exists for this book in the branch
      const [[circCopyRow]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM lib_book_copies
         WHERE school_id = ? AND branch_id = ? AND book_id = ?
           AND status = 1 AND is_reference_only = 0
           AND availability_status NOT IN ('LOST', 'WEEDED')`,
        [parsedSchoolId, resolvedBranchId, bookId]
      );
      if (Number(circCopyRow?.cnt || 0) === 0) {
        throw createValidationError(
          `Cannot reserve "${bookRow.title}": no borrowable physical copies exist in this branch.`
        );
      }

      // Prevent duplicate active reservation for the same book by the same member
      const [[dupRes]] = await conn.query(
        `SELECT reservation_no, reservation_status
         FROM lib_reservations
         WHERE school_id = ? AND branch_id = ? AND member_id = ? AND book_id = ?
           AND reservation_status IN ('QUEUED', 'READY_FOR_PICKUP') AND status != 4
         LIMIT 1`,
        [parsedSchoolId, resolvedBranchId, member.id, bookId]
      );
      if (dupRes) {
        throw createValidationError(
          `This member already has an active reservation (${dupRes.reservation_no} — ${dupRes.reservation_status}) for "${bookRow.title}".`
        );
      }

      // Prevent reserving a book the member currently has borrowed
      const [[alreadyBorrowed]] = await conn.query(
        `SELECT al.circulation_id, c.loan_no
         FROM lib_active_loans al
         INNER JOIN lib_book_copies bc ON al.copy_id = bc.id
         INNER JOIN lib_circulations c ON al.circulation_id = c.id
         WHERE al.school_id = ? AND al.member_id = ? AND bc.book_id = ?
         LIMIT 1`,
        [parsedSchoolId, member.id, bookId]
      );
      if (alreadyBorrowed) {
        throw createValidationError(
          `This member currently has a copy of "${bookRow.title}" checked out (Loan: ${alreadyBorrowed.loan_no}).`
        );
      }

      const [[activeResCount]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM lib_reservations
         WHERE school_id = ? AND member_id = ? AND reservation_status IN ('QUEUED', 'READY_FOR_PICKUP') AND status != 4`,
        [parsedSchoolId, member.id]
      );
      if (Number(activeResCount?.cnt || 0) >= Number(member.max_active_reservations)) {
        throw createValidationError(
          `Maximum active reservations limit (${member.max_active_reservations}) reached for this member.`
        );
      }

      const [[queuePosRow]] = await conn.query(
        `SELECT COALESCE(MAX(queue_position), 0) + 1 AS next_pos, COUNT(*) AS queued_cnt
         FROM lib_reservations
         WHERE school_id = ? AND branch_id = ? AND book_id = ? AND reservation_status = 'QUEUED' AND status != 4`,
        [parsedSchoolId, resolvedBranchId, bookId]
      );
      const nextPos = Number(queuePosRow?.next_pos || 1);
      const existingQueuedCount = Number(queuePosRow?.queued_cnt || 0);

      const reservationNo = await LibrarySettingModel.generateVoucherNumber(
        parsedSchoolId,
        'lib_reservations',
        'reservation_no',
        'res_prefix',
        'RES',
        conn,
        resolvedBranchId
      );

      // If no one is currently waiting ahead in the queue, check if an AVAILABLE non-reference copy exists right now
      let allocatedCopy = null;
      if (existingQueuedCount === 0) {
        const [[availCopy]] = await conn.query(
          `SELECT bc.id, bc.accession_no, bc.library_id, bc.branch_id
           FROM lib_book_copies bc
           WHERE bc.school_id = ?
             AND bc.branch_id = ?
             AND bc.book_id = ?
             AND bc.availability_status = 'AVAILABLE'
             AND bc.is_reference_only = 0
             AND bc.status = 1
           ORDER BY (bc.library_id = ?) DESC, bc.id ASC
           LIMIT 1 FOR UPDATE`,
          [parsedSchoolId, resolvedBranchId, bookId, libraryId]
        );
        if (availCopy) {
          allocatedCopy = availCopy;
        }
      }

      const cleanRemarks = data.notes || data.remarks ? String(data.notes || data.remarks).trim() : null;

      if (allocatedCopy) {
        const settings = await LibrarySettingModel.getSettings(parsedSchoolId, resolvedBranchId, conn);
        const holdHours = Number(settings?.reservation_hold_hours || 48);
        const assignedCopyId = allocatedCopy.id;
        const pickupLibraryId = Number(allocatedCopy.library_id || libraryId);

        const [result] = await conn.query(
          `INSERT INTO lib_reservations
            (school_id, branch_id, library_id, reservation_no, book_id, member_id,
             assigned_copy_id, queue_position, ready_at, hold_expires_at,
             reservation_status, remarks, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW(), DATE_ADD(NOW(), INTERVAL ? HOUR), 'READY_FOR_PICKUP', ?, 1)`,
          [
            parsedSchoolId,
            resolvedBranchId,
            pickupLibraryId,
            reservationNo,
            bookId,
            member.id,
            assignedCopyId,
            nextPos,
            holdHours,
            cleanRemarks,
          ]
        );

        await conn.query(
          `UPDATE lib_book_copies SET availability_status = 'RESERVED_HOLD' WHERE id = ? AND school_id = ?`,
          [assignedCopyId, parsedSchoolId]
        );

        await conn.commit();
        return {
          id: result.insertId,
          reservation_no: reservationNo,
          queue_position: nextPos,
          reservation_status: 'READY_FOR_PICKUP',
          assigned_copy_id: assignedCopyId,
          allocated_accession_no: allocatedCopy.accession_no,
        };
      }

      const [result] = await conn.query(
        `INSERT INTO lib_reservations
          (school_id, branch_id, library_id, reservation_no, book_id, member_id,
           queue_position, reservation_status, remarks, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, 1)`,
        [
          parsedSchoolId,
          resolvedBranchId,
          libraryId,
          reservationNo,
          bookId,
          member.id,
          nextPos,
          cleanRemarks,
        ]
      );

      await conn.commit();
      return {
        id: result.insertId,
        reservation_no: reservationNo,
        queue_position: nextPos,
        reservation_status: 'QUEUED',
        assigned_copy_id: null,
        allocated_accession_no: null,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async allocateCopyForReservationInTransaction(conn, parsedSchoolId, reservationId, scopedBranchId = null) {
    const findParams = [Number(reservationId), parsedSchoolId];
    let branchSql = '';
    if (scopedBranchId) {
      branchSql = ' AND r.branch_id = ?';
      findParams.push(Number(scopedBranchId));
    }

    const [[resLookup]] = await conn.query(
      `SELECT r.id, r.book_id FROM lib_reservations r WHERE r.id = ? AND r.school_id = ? AND r.status != 4 ${branchSql} LIMIT 1`,
      findParams
    );
    if (!resLookup) throw createValidationError('Reservation not found.', 404);

    // Canonical lock order: lib_books -> lib_book_copies -> lib_reservations
    await conn.query(
      `SELECT id FROM lib_books WHERE id = ? AND school_id = ? AND status != 4 FOR UPDATE`,
      [resLookup.book_id, parsedSchoolId]
    );

    const [[resRow]] = await conn.query(
      `SELECT r.*, m.membership_status, m.status AS member_row_status
       FROM lib_reservations r
       INNER JOIN lib_members m ON r.member_id = m.id
       WHERE r.id = ? AND r.school_id = ? AND r.status != 4 ${branchSql} FOR UPDATE`,
      findParams
    );
    if (!resRow) throw createValidationError('Reservation not found.', 404);

    if (Number(resRow.member_row_status) === 4 || resRow.membership_status !== 'ACTIVE') {
      throw createValidationError(
        `Cannot allocate a copy: member status is ${resRow.membership_status}. Only ACTIVE members can hold reservations.`
      );
    }

    if (resRow.reservation_status === 'READY_FOR_PICKUP' && resRow.assigned_copy_id) {
      const [[cp]] = await conn.query(
        `SELECT id, accession_no, availability_status FROM lib_book_copies WHERE id = ? AND school_id = ? FOR UPDATE`,
        [resRow.assigned_copy_id, parsedSchoolId]
      );
      const isHoldExpired =
        resRow.hold_expires_at && new Date(resRow.hold_expires_at).getTime() < Date.now();
      if (cp && cp.availability_status === 'RESERVED_HOLD' && isHoldExpired) {
        // Refresh the expired pickup hold window on-demand so librarians can re-allocate & issue cleanly without a cron job
        const settings = await LibrarySettingModel.getSettings(parsedSchoolId, resRow.branch_id, conn);
        const holdHours = Number(settings?.reservation_hold_hours || 48);
        await conn.query(
          `UPDATE lib_reservations
           SET ready_at = NOW(),
               hold_expires_at = DATE_ADD(NOW(), INTERVAL ? HOUR)
           WHERE id = ? AND school_id = ?`,
          [holdHours, resRow.id, parsedSchoolId]
        );
      }
      return {
        id: resRow.id,
        reservation_no: resRow.reservation_no,
        branch_id: resRow.branch_id,
        member_id: resRow.member_id,
        reservation_status: 'READY_FOR_PICKUP',
        assigned_copy_id: resRow.assigned_copy_id,
        allocated_accession_no: cp?.accession_no || null,
      };
    }

    if (resRow.reservation_status !== 'QUEUED') {
      throw createValidationError(
        `Cannot allocate a copy to a reservation with status ${resRow.reservation_status}.`
      );
    }

    const [[availCopy]] = await conn.query(
      `SELECT bc.id, bc.accession_no, bc.library_id, bc.branch_id
       FROM lib_book_copies bc
       INNER JOIN lib_books bk ON bc.book_id = bk.id
       WHERE bc.school_id = ?
         AND bc.branch_id = ?
         AND bc.book_id = ?
         AND bc.availability_status = 'AVAILABLE'
         AND bc.is_reference_only = 0
         AND bk.status != 4
         AND bc.status = 1
       ORDER BY (bc.library_id = ?) DESC, bc.id ASC
       LIMIT 1 FOR UPDATE`,
      [parsedSchoolId, Number(resRow.branch_id), Number(resRow.book_id), Number(resRow.library_id || 0)]
    );

    if (!availCopy) {
      throw createValidationError(
        'No available physical copy found for this book right now. Add a new copy or return a borrowed copy first.'
      );
    }

    const settings = await LibrarySettingModel.getSettings(parsedSchoolId, resRow.branch_id, conn);
    const holdHours = Number(settings?.reservation_hold_hours || 48);

    await conn.query(
      `UPDATE lib_reservations
       SET reservation_status = 'READY_FOR_PICKUP',
           library_id = ?,
           assigned_copy_id = ?,
           ready_at = NOW(),
           hold_expires_at = DATE_ADD(NOW(), INTERVAL ? HOUR)
       WHERE id = ? AND school_id = ?`,
      [Number(availCopy.library_id), availCopy.id, holdHours, resRow.id, parsedSchoolId]
    );

    await conn.query(
      `UPDATE lib_book_copies
       SET availability_status = 'RESERVED_HOLD'
       WHERE id = ? AND school_id = ?`,
      [availCopy.id, parsedSchoolId]
    );

    return {
      id: resRow.id,
      reservation_no: resRow.reservation_no,
      branch_id: resRow.branch_id,
      member_id: resRow.member_id,
      reservation_status: 'READY_FOR_PICKUP',
      assigned_copy_id: availCopy.id,
      allocated_accession_no: availCopy.accession_no,
    };
  }

  static async allocateAvailableCopyToReservation(schoolId, reservationId, scopedBranchId = null) {
    const parsedSchoolId = Number(schoolId);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const result = await LibraryCirculationModel.allocateCopyForReservationInTransaction(
        conn,
        parsedSchoolId,
        reservationId,
        scopedBranchId
      );
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async fulfillReservation(
    schoolId,
    reservationId,
    { issued_by = null, due_date = null, remarks = null } = {},
    scopedBranchId = null
  ) {
    const parsedSchoolId = Number(schoolId);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // Atomic allocation + loan issue inside ONE single transaction (if issueBook fails, allocation rolls back cleanly)
      const allocated = await LibraryCirculationModel.allocateCopyForReservationInTransaction(
        conn,
        parsedSchoolId,
        reservationId,
        scopedBranchId
      );

      const loanResult = await LibraryCirculationModel.issueBookInTransaction(conn, parsedSchoolId, {
        branch_id: allocated.branch_id,
        member_id: allocated.member_id,
        copy_id: allocated.assigned_copy_id,
        due_date: due_date || undefined,
        issued_by: issued_by || null,
        remarks: remarks || `Fulfilled reservation ${allocated.reservation_no}`,
      });

      await conn.commit();
      return {
        reservation_id: allocated.id,
        reservation_no: allocated.reservation_no,
        reservation_status: 'FULFILLED',
        ...loanResult,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async cancelReservation(schoolId, id, scopedBranchId = null) {
    const parsedSchoolId = Number(schoolId);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const findParams = [Number(id), parsedSchoolId];
      let branchSql = '';
      if (scopedBranchId) {
        branchSql = ' AND branch_id = ?';
        findParams.push(Number(scopedBranchId));
      }

      const [[resLookup]] = await conn.query(
        `SELECT id, book_id FROM lib_reservations WHERE id = ? AND school_id = ? AND status != 4 ${branchSql} LIMIT 1`,
        findParams
      );
      if (!resLookup) throw createValidationError('Reservation not found.', 404);

      // Canonical lock order: lib_books -> lib_book_copies -> lib_reservations
      await conn.query(
        `SELECT id FROM lib_books WHERE id = ? AND school_id = ? AND status != 4 FOR UPDATE`,
        [resLookup.book_id, parsedSchoolId]
      );

      const [[resRow]] = await conn.query(
        `SELECT * FROM lib_reservations WHERE id = ? AND school_id = ? AND status != 4 ${branchSql} FOR UPDATE`,
        findParams
      );
      if (!resRow) throw createValidationError('Reservation not found.', 404);

      if (!['QUEUED', 'READY_FOR_PICKUP'].includes(resRow.reservation_status)) {
        throw createValidationError(
          `Cannot cancel a reservation with status ${resRow.reservation_status}.`
        );
      }

      await conn.query(
        `UPDATE lib_reservations SET reservation_status = 'CANCELLED' WHERE id = ? AND school_id = ?`,
        [Number(id), parsedSchoolId]
      );

      let reassigned = null;
      if (resRow.assigned_copy_id && resRow.reservation_status === 'READY_FOR_PICKUP') {
        const [releaseRes] = await conn.query(
          `UPDATE lib_book_copies SET availability_status = 'AVAILABLE'
           WHERE id = ? AND school_id = ? AND branch_id = ? AND availability_status = 'RESERVED_HOLD'`,
          [resRow.assigned_copy_id, parsedSchoolId, Number(resRow.branch_id)]
        );
        if (releaseRes.affectedRows > 0) {
          const [[releasedCopy]] = await conn.query(
            `SELECT id, book_id, library_id, branch_id, accession_no, availability_status, is_reference_only
             FROM lib_book_copies WHERE id = ? AND school_id = ? LIMIT 1`,
            [resRow.assigned_copy_id, parsedSchoolId]
          );
          if (releasedCopy) {
            const alloc = await LibraryCirculationModel.allocateCopyToNextQueuedReservation(
              conn,
              parsedSchoolId,
              releasedCopy
            );
            if (alloc.allocated) {
              reassigned = alloc;
            }
          }
        }
      }

      await conn.commit();
      return { cancelled: true, reassigned_reservation: reassigned };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }
}

module.exports = LibraryCirculationModel;
