const { pool } = require('../config/db.config');

const createBadRequestError = (message) => {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
};

const parseOptionalPositiveInt = (rawVal) => {
  if (rawVal === undefined || rawVal === null || rawVal === '' || typeof rawVal === 'boolean') {
    return null;
  }
  const n = Number(rawVal);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/**
 * Zero-cache, lightweight indexed lookup queries for all Library module
 * synchronous dropdowns (<LibrarySelect>). No COUNT(*), no heavy joins,
 * no 25-row pagination truncation.
 */
class LibraryLookupModel {
  static async getLibrariesLookup(schoolId, branchId = null) {
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND l.branch_id = ?';
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT l.id,
              l.library_name,
              l.library_code,
              l.branch_id,
              l.is_default_library,
              b.branch_name
       FROM lib_libraries l
       LEFT JOIN branch_master b ON l.branch_id = b.id AND b.school_id = l.school_id
       WHERE l.school_id = ? AND l.status = 1 ${branchSql}
       ORDER BY l.is_default_library DESC, l.library_name ASC`,
      params
    );
    return rows;
  }

  static async getRacksLookup(schoolId, branchId = null, libraryId = null) {
    const parsedLibId = parseOptionalPositiveInt(libraryId);
    if (!parsedLibId) return [];
    const params = [Number(schoolId), parsedLibId];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND r.branch_id = ?';
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT r.id,
              r.library_id,
              r.rack_code,
              r.shelf_label,
              r.ddc_range_start,
              r.ddc_range_end,
              r.capacity_books
       FROM lib_racks_shelves r
       WHERE r.school_id = ? AND r.library_id = ? AND r.status = 1 ${branchSql}
       ORDER BY r.rack_code ASC, r.shelf_label ASC`,
      params
    );
    return rows;
  }

  static async getCategoriesLookup(schoolId, branchId = null) {
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND c.branch_id = ?';
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT c.id,
              c.category_name,
              c.category_code,
              c.ddc_prefix,
              c.branch_id
       FROM lib_categories c
       WHERE c.school_id = ? AND c.status = 1 ${branchSql}
       ORDER BY c.category_name ASC`,
      params
    );
    return rows;
  }

  static async getAuthorsLookup(schoolId, branchId = null) {
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND a.branch_id = ?';
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT a.id,
              a.author_name,
              a.nationality,
              a.branch_id
       FROM lib_authors a
       WHERE a.school_id = ? AND a.status = 1 ${branchSql}
       ORDER BY a.author_name ASC`,
      params
    );
    return rows;
  }

  static async getPublishersLookup(schoolId, branchId = null) {
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND p.branch_id = ?';
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT p.id,
              p.publisher_name,
              p.city,
              p.branch_id
       FROM lib_publishers p
       WHERE p.school_id = ? AND p.status = 1 ${branchSql}
       ORDER BY p.publisher_name ASC`,
      params
    );
    return rows;
  }

  static async getPoliciesLookup(schoolId, branchId = null, memberType = null) {
    const params = [Number(schoolId)];
    let extraSql = '';
    if (branchId) {
      extraSql += ' AND p.branch_id = ?';
      params.push(Number(branchId));
    }
    const cleanType = String(memberType || '').trim().toUpperCase();
    if (cleanType && ['STUDENT', 'TEACHER', 'STAFF'].includes(cleanType)) {
      extraSql += ' AND p.member_type = ?';
      params.push(cleanType);
    }
    const [rows] = await pool.query(
      `SELECT p.id,
              p.policy_name,
              p.member_type,
              p.class_id,
              p.max_books_allowed,
              p.loan_duration_days,
              p.branch_id
       FROM lib_member_policies p
       WHERE p.school_id = ? AND p.status = 1 ${extraSql}
       ORDER BY p.policy_name ASC`,
      params
    );
    return rows;
  }

  static async getVendorsLookup(schoolId, branchId = null) {
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND v.branch_id = ?';
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT v.id,
              v.vendor_name,
              v.vendor_code,
              v.branch_id
       FROM lib_vendors v
       WHERE v.school_id = ? AND v.status = 1 ${branchSql}
       ORDER BY v.vendor_name ASC`,
      params
    );
    return rows;
  }

  static async getBooksLookup(schoolId, branchId = null, libraryId = null) {
    const parsedLibId = parseOptionalPositiveInt(libraryId);
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND b.branch_id = ?';
      params.push(Number(branchId));
    }
    let joinSql = '';
    if (parsedLibId) {
      joinSql = `INNER JOIN (
        SELECT DISTINCT book_id
        FROM lib_book_copies
        WHERE school_id = ? AND library_id = ? AND status = 1
      ) lc ON lc.book_id = b.id`;
      params.unshift(Number(schoolId), parsedLibId);
    }
    const [rows] = await pool.query(
      `SELECT b.id,
              b.title,
              b.subtitle,
              b.isbn_13,
              b.ddc_call_number,
              b.replacement_price,
              b.branch_id
       FROM lib_books b
       ${joinSql}
       WHERE b.school_id = ? AND b.status = 1 ${branchSql}
       ORDER BY b.title ASC`,
      params
    );
    return rows;
  }

  static async getAvailableCopiesLookup(schoolId, branchId = null, { libraryId = null, bookId = null } = {}) {
    const params = [Number(schoolId)];
    let extraSql = '';
    if (branchId) {
      extraSql += ' AND c.branch_id = ?';
      params.push(Number(branchId));
    }
    const parsedLibId = parseOptionalPositiveInt(libraryId);
    if (parsedLibId) {
      extraSql += ' AND c.library_id = ?';
      params.push(parsedLibId);
    }
    const parsedBookId = parseOptionalPositiveInt(bookId);
    if (parsedBookId) {
      extraSql += ' AND c.book_id = ?';
      params.push(parsedBookId);
    }
    const [rows] = await pool.query(
      `SELECT c.id,
              c.accession_no,
              c.barcode_code,
              c.book_id,
              c.library_id,
              c.copy_condition,
              b.title AS book_title,
              l.library_name
       FROM lib_book_copies c
       INNER JOIN lib_books b ON c.book_id = b.id
       INNER JOIN lib_libraries l ON c.library_id = l.id
       WHERE c.school_id = ?
         AND c.status = 1
         AND c.availability_status = 'AVAILABLE'
         AND c.is_reference_only = 0
         ${extraSql}
       ORDER BY c.accession_no ASC`,
      params
    );
    return rows;
  }

  static async getMembersLookup(
    schoolId,
    branchId = null,
    { memberType = null, classId = null, sectionId = null, membershipStatus = null } = {}
  ) {
    const params = [Number(schoolId)];
    let extraSql = '';
    if (branchId) {
      extraSql += ' AND m.branch_id = ?';
      params.push(Number(branchId));
    }
    const cleanType = String(memberType || '').trim().toUpperCase();
    if (cleanType && ['STUDENT', 'TEACHER', 'STAFF'].includes(cleanType)) {
      extraSql += ' AND m.member_type = ?';
      params.push(cleanType);
    }
    const cleanStatus = String(membershipStatus || '').trim().toUpperCase();
    if (cleanStatus && ['ACTIVE', 'SUSPENDED', 'CLEARED'].includes(cleanStatus)) {
      extraSql += ' AND m.membership_status = ?';
      params.push(cleanStatus);
    }
    const parsedClassId = parseOptionalPositiveInt(classId);
    if (parsedClassId) {
      extraSql += ' AND sm.class = ?';
      params.push(parsedClassId);
    }
    const parsedSectionId = parseOptionalPositiveInt(sectionId);
    if (parsedSectionId) {
      extraSql += ' AND sm.section = ?';
      params.push(parsedSectionId);
    }

    const [rows] = await pool.query(
      `SELECT m.id,
              m.library_card_no,
              m.member_type,
              m.membership_status,
              m.policy_id,
              m.branch_id,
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
              cm.class_name,
              sec.section_name
       FROM lib_members m
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN class_master cm ON sm.class = cm.id
       LEFT JOIN section_master sec ON sm.section = sec.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       WHERE m.school_id = ? AND m.status = 1 ${extraSql}
       ORDER BY member_name ASC, m.library_card_no ASC`,
      params
    );
    return rows;
  }

  static async resolveCurrentAcademicYearFilter(schoolId, branchId = null, alias = 's') {
    const parsedSchoolId = Number(schoolId);
    const parsedBranchId = parseOptionalPositiveInt(branchId);

    if (parsedBranchId) {
      const [ayRows] = await pool.query(
        `SELECT id
         FROM academic_year_master
         WHERE school_id = ?
           AND is_current = 1
           AND status = 1
           AND branch_id = ?
         ORDER BY id DESC
         LIMIT 1`,
        [parsedSchoolId, parsedBranchId]
      );
      const currentYearId = ayRows[0]?.id ? Number(ayRows[0].id) : null;
      if (!currentYearId) {
        return { hasCurrentYear: false, currentYearId: null, clause: '1 = 0', params: [] };
      }
      return {
        hasCurrentYear: true,
        currentYearId,
        clause: `${alias}.academic_year = ?`,
        params: [currentYearId],
      };
    }

    // All-branches scope: resolve the latest active current academic year per branch
    const [ayRows] = await pool.query(
      `SELECT id, branch_id
       FROM academic_year_master
       WHERE school_id = ?
         AND is_current = 1
         AND status = 1
       ORDER BY id DESC`,
      [parsedSchoolId]
    );

    if (!ayRows || ayRows.length === 0) {
      return { hasCurrentYear: false, currentYearId: null, clause: '1 = 0', params: [] };
    }

    const branchYearMap = new Map();
    let schoolDefaultYearId = null;
    for (const row of ayRows) {
      const yId = Number(row.id);
      if (row.branch_id != null && Number(row.branch_id) > 0) {
        const bId = Number(row.branch_id);
        if (!branchYearMap.has(bId)) {
          branchYearMap.set(bId, yId);
        }
      } else if (!schoolDefaultYearId) {
        schoolDefaultYearId = yId;
      }
    }

    const orParts = [];
    const params = [];
    for (const [bId, yId] of branchYearMap.entries()) {
      orParts.push(`(${alias}.branch_id = ? AND ${alias}.academic_year = ?)`);
      params.push(bId, yId);
    }
    if (schoolDefaultYearId) {
      if (branchYearMap.size > 0) {
        const configuredBranches = Array.from(branchYearMap.keys());
        orParts.push(
          `((${alias}.branch_id IS NULL OR ${alias}.branch_id NOT IN (${configuredBranches
            .map(() => '?')
            .join(',')})) AND ${alias}.academic_year = ?)`
        );
        params.push(...configuredBranches, schoolDefaultYearId);
      } else {
        orParts.push(`${alias}.academic_year = ?`);
        params.push(schoolDefaultYearId);
      }
    }

    if (orParts.length === 0) {
      return { hasCurrentYear: false, currentYearId: null, clause: '1 = 0', params: [] };
    }

    return {
      hasCurrentYear: true,
      currentYearId: schoolDefaultYearId,
      clause: `(${orParts.join(' OR ')})`,
      params,
    };
  }

  static async getMemberCandidatesLookup(
    schoolId,
    branchId = null,
    { memberType = 'STUDENT', classId = null, sectionId = null } = {}
  ) {
    const parsedSchoolId = Number(schoolId);
    const type = String(memberType || 'STUDENT').trim().toUpperCase();
    if (!['STUDENT', 'TEACHER', 'STAFF'].includes(type)) {
      throw createBadRequestError('member_type must be STUDENT, TEACHER, or STAFF.');
    }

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
      const parsedClassId = parseOptionalPositiveInt(classId);
      if (parsedClassId) {
        whereParts.push('s.class = ?');
        params.push(parsedClassId);
      }
      const parsedSectionId = parseOptionalPositiveInt(sectionId);
      if (parsedSectionId) {
        whereParts.push('s.section = ?');
        params.push(parsedSectionId);
      }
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
         ORDER BY (lm.id IS NOT NULL) ASC, s.first_name ASC, s.last_name ASC`,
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
         ORDER BY (lm.id IS NOT NULL) ASC, t.first_name ASC, t.last_name ASC`,
        params
      );
      return rows;
    }

    const whereParts = ['u.school_id = ?', 'u.status != 4'];
    const params = [parsedSchoolId];
    if (branchId) {
      whereParts.push('u.branch_id = ?');
      whereParts.push('(u.admin_type IS NULL OR u.admin_type != 1)');
      params.push(Number(branchId));
    }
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
       ORDER BY (lm.id IS NOT NULL) ASC, u.first_name ASC, u.last_name ASC`,
      params
    );
    return rows;
  }

  static async getNoDuesCandidatesLookup(
    schoolId,
    branchId = null,
    { targetType = 'STUDENT', classId = null, sectionId = null } = {}
  ) {
    const cleanType = String(targetType || 'STUDENT').trim().toUpperCase();
    if (!['STUDENT', 'TEACHER', 'STAFF'].includes(cleanType)) {
      throw createBadRequestError('target_type must be STUDENT, TEACHER, or STAFF.');
    }

    if (cleanType === 'STUDENT') {
      const whereParts = ['s.school_id = ?', 's.status = 1'];
      const params = [Number(schoolId)];
      if (branchId) {
        whereParts.push('s.branch_id = ?');
        params.push(Number(branchId));
      }
      const parsedClassId = parseOptionalPositiveInt(classId);
      if (parsedClassId) {
        whereParts.push('s.class = ?');
        params.push(parsedClassId);
      }
      const parsedSectionId = parseOptionalPositiveInt(sectionId);
      if (parsedSectionId) {
        whereParts.push('s.section = ?');
        params.push(parsedSectionId);
      }
      const [rows] = await pool.query(
        `SELECT s.id,
                NULLIF(TRIM(CONCAT_WS(' ', s.first_name, s.last_name)), '') AS name,
                s.admission_number AS identifier,
                cm.class_name,
                sec.section_name,
                b.branch_name,
                m.id AS member_id,
                m.library_card_no
         FROM student_master s
         LEFT JOIN class_master cm ON s.class = cm.id
         LEFT JOIN section_master sec ON s.section = sec.id
         LEFT JOIN branch_master b ON s.branch_id = b.id
         LEFT JOIN lib_members m ON m.student_id = s.id AND m.school_id = s.school_id AND m.member_type = 'STUDENT' AND m.status != 4
         WHERE ${whereParts.join(' AND ')}
         ORDER BY s.first_name ASC, s.last_name ASC`,
        params
      );
      return rows;
    }

    if (cleanType === 'TEACHER') {
      const whereParts = ['t.school_id = ?', 't.status = 1'];
      const params = [Number(schoolId)];
      if (branchId) {
        whereParts.push('t.branch_id = ?');
        params.push(Number(branchId));
      }
      const [rows] = await pool.query(
        `SELECT t.id,
                NULLIF(TRIM(CONCAT_WS(' ', t.first_name, t.last_name)), '') AS name,
                COALESCE(NULLIF(t.teacher_id, ''), t.email_address) AS identifier,
                b.branch_name,
                m.id AS member_id,
                m.library_card_no
         FROM teacher_master t
         LEFT JOIN branch_master b ON t.branch_id = b.id
         LEFT JOIN lib_members m ON m.teacher_id = t.id AND m.school_id = t.school_id AND m.member_type = 'TEACHER' AND m.status != 4
         WHERE ${whereParts.join(' AND ')}
         ORDER BY t.first_name ASC, t.last_name ASC`,
        params
      );
      return rows;
    }

    const whereParts = ['u.school_id = ?', 'u.status = 1'];
    const params = [Number(schoolId)];
    if (branchId) {
      whereParts.push('u.branch_id = ?');
      whereParts.push('(u.admin_type IS NULL OR u.admin_type != 1)');
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT u.id,
              NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS name,
              u.email AS identifier,
              b.branch_name,
              m.id AS member_id,
              m.library_card_no
       FROM user_master u
       LEFT JOIN branch_master b ON u.branch_id = b.id
       LEFT JOIN lib_members m ON m.user_id = u.id AND m.school_id = u.school_id AND m.member_type = 'STAFF' AND m.status != 4
       WHERE ${whereParts.join(' AND ')}
       ORDER BY u.first_name ASC, u.last_name ASC`,
      params
    );
    return rows;
  }

  static async getLibrarianCandidatesLookup(schoolId, branchId = null, { roleType = 'STAFF' } = {}) {
    const cleanRole = String(roleType || 'STAFF').trim().toUpperCase();
    if (!['TEACHER', 'STAFF'].includes(cleanRole)) {
      throw createBadRequestError('role_type must be TEACHER or STAFF.');
    }
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql =
        cleanRole === 'TEACHER'
          ? ' AND t.branch_id = ?'
          : ' AND t.branch_id = ? AND (t.admin_type IS NULL OR t.admin_type != 1)';
      params.push(Number(branchId));
    }

    if (cleanRole === 'TEACHER') {
      const [rows] = await pool.query(
        `SELECT t.id, t.first_name, t.last_name, t.teacher_id, t.email_address, t.branch_id, bm.branch_name
         FROM teacher_master t
         LEFT JOIN branch_master bm ON t.branch_id = bm.id AND bm.school_id = t.school_id AND bm.status != 4
         WHERE t.school_id = ? AND t.status = 1 ${branchSql}
         ORDER BY t.first_name ASC, t.last_name ASC`,
        params
      );
      return rows.map((r) => ({
        id: Number(r.id),
        first_name: r.first_name,
        last_name: r.last_name,
        name: [r.first_name, r.last_name].filter(Boolean).join(' ').trim(),
        teacher_id: r.teacher_id || null,
        email_address: r.email_address || null,
        role_type: 'TEACHER',
        branch_id: r.branch_id ? Number(r.branch_id) : null,
        branch_name: r.branch_name || null,
      }));
    }

    const [rows] = await pool.query(
      `SELECT t.id, t.first_name, t.last_name, t.email, t.phone, t.branch_id, bm.branch_name
       FROM user_master t
       LEFT JOIN branch_master bm ON t.branch_id = bm.id AND bm.school_id = t.school_id AND bm.status != 4
       WHERE t.school_id = ? AND t.status = 1 ${branchSql}
       ORDER BY t.first_name ASC, t.last_name ASC`,
      params
    );
    return rows.map((r) => ({
      id: Number(r.id),
      first_name: r.first_name,
      last_name: r.last_name,
      name: [r.first_name, r.last_name].filter(Boolean).join(' ').trim(),
      email: r.email || null,
      phone: r.phone || null,
      role_type: 'STAFF',
      branch_id: r.branch_id ? Number(r.branch_id) : null,
      branch_name: r.branch_name || null,
    }));
  }

  static async getCountriesLookup() {
    const [rows] = await pool.query(
      `SELECT id, name, name AS country_name, shortname AS country_code
       FROM countries
       WHERE status = 1 OR status IS NULL
       ORDER BY name ASC`
    );
    return rows;
  }

  static async getStatesLookup(countryId) {
    const parsedCountryId = parseOptionalPositiveInt(countryId);
    if (!parsedCountryId) return [];
    const [rows] = await pool.query(
      `SELECT id_state AS id, state AS name, state AS state_name, country_id
       FROM states
       WHERE country_id = ? AND (is_active = 1 OR is_active IS NULL)
       ORDER BY state ASC`,
      [parsedCountryId]
    );
    return rows;
  }

  static async getCitiesLookup(stateId) {
    const parsedStateId = parseOptionalPositiveInt(stateId);
    if (!parsedStateId) return [];
    const [rows] = await pool.query(
      `SELECT id, name, name AS city_name, state_id
       FROM cities
       WHERE state_id = ?
       ORDER BY name ASC`,
      [parsedStateId]
    );
    return rows;
  }
}

module.exports = LibraryLookupModel;
