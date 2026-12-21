const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');

class AdminIdCardModel {
  static _idCardTableReady = false;

  static async ensureIdCardRecordsTable() {
    if (AdminIdCardModel._idCardTableReady) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`id_card_records\` (
        \`id\` INT(11) NOT NULL AUTO_INCREMENT,
        \`school_id\` INT(11) NOT NULL,
        \`branch_id\` INT(11) DEFAULT NULL,
        \`candidate_type\` VARCHAR(20) NOT NULL DEFAULT 'student' COMMENT 'student, teacher, staff',
        \`academic_year_id\` INT(11) NOT NULL DEFAULT 0 COMMENT '0 for teacher/staff, academic_year_master.id for student',
        \`class_id\` INT(11) DEFAULT NULL,
        \`section_id\` INT(11) DEFAULT NULL,
        \`candidate_id\` INT(11) NOT NULL,
        \`identifier_code\` VARCHAR(100) DEFAULT NULL COMMENT 'admission_number, teacher_id, or staff_code',
        \`roll_number\` VARCHAR(50) DEFAULT NULL,
        \`generated_by\` INT(11) DEFAULT NULL,
        \`generated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        \`status\` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1=Active, 4=Deleted',
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_id_card_school_type_year_candidate\` (\`school_id\`, \`candidate_type\`, \`academic_year_id\`, \`candidate_id\`),
        KEY \`idx_id_card_school_year\` (\`school_id\`, \`academic_year_id\`, \`status\`),
        KEY \`idx_id_card_type_class\` (\`candidate_type\`, \`class_id\`, \`section_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    AdminIdCardModel._idCardTableReady = true;
  }

  /**
   * Fetch school branding info
   */
  static async getSchoolInfo(schoolId) {
    const [rows] = await pool.query(
      `SELECT 
        id, 
        school_name, 
        school_name AS school_title, 
        school_code, 
        school_logo, 
        address, 
        city, 
        state, 
        postal_code, 
        phone_number AS phone, 
        email, 
        website, 
        affiliation_board 
       FROM school_master 
       WHERE id = ?`,
      [schoolId]
    );
    return rows[0] || null;
  }

  /**
   * Fetch Blood Group Dictionary
   */
  static async getBloodGroupMap() {
    try {
      const [rows] = await pool.query('SELECT id, blood_group FROM blood_group_master');
      const map = {};
      rows.forEach((r) => {
        map[String(r.id)] = r.blood_group;
        map[r.blood_group] = r.blood_group;
      });
      return map;
    } catch {
      return {};
    }
  }

  /**
   * Fetch paginated students for a selected academic year (including promoted status=3 and graduated status=5)
   * so students from previous academic years remain available for ID Card generation and history tracking.
   */
  static async getIdCardStudentsPaginated({
    schoolId,
    academicYearId = null,
    shiftId = null,
    classId = null,
    sectionId = null,
    search = '',
    page = 1,
    limit = 10,
    branchId = null,
  }) {
    await AdminIdCardModel.ensureIdCardRecordsTable();
    const p = Math.max(1, parseInt(page, 10) || 1);
    const l = Math.max(1, parseInt(limit, 10) || 10);
    const offset = (p - 1) * l;

    let whereClause = `WHERE s.school_id = ?`;
    const params = [Number(schoolId)];

    if (academicYearId) {
      // Include active (1), inactive (2), promoted/archived (3), and graduated (5) rows belonging to that academic year
      whereClause += ` AND s.status IN (1, 2, 3, 5) AND s.academic_year = ?`;
      params.push(Number(academicYearId));
    } else {
      whereClause += ` AND s.status = 1`;
    }

    if (classId) {
      whereClause += ` AND s.class = ?`;
      params.push(Number(classId));
    }
    if (sectionId) {
      whereClause += ` AND s.section = ?`;
      params.push(Number(sectionId));
    }
    if (shiftId) {
      whereClause += ` AND c.shift_id = ?`;
      params.push(Number(shiftId));
    }
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      whereClause += ` AND s.branch_id = ?`;
      params.push(cleanBranchId);
    }
    if (search && search.trim()) {
      whereClause += ` AND (
        s.first_name LIKE ? OR
        s.last_name LIKE ? OR
        CONCAT(COALESCE(s.first_name, ''), ' ', COALESCE(s.last_name, '')) LIKE ? OR
        s.admission_number LIKE ? OR
        s.roll_number LIKE ? OR
        s.primary_contact_number LIKE ? OR
        s.email_address LIKE ?
      )`;
      const term = `%${search.trim()}%`;
      params.push(term, term, term, term, term, term, term);
    }

    const [countRows] = await pool.query(
      `SELECT COUNT(DISTINCT s.id) AS total
       FROM student_master s
       LEFT JOIN class_master c ON c.id = s.class
       ${whereClause}`,
      params
    );
    const total = Number(countRows[0]?.total || 0);

    const joinParams = [Number(schoolId), academicYearId ? Number(academicYearId) : 0];
    const [rows] = await pool.query(
      `SELECT
        s.id,
        s.first_name,
        s.last_name,
        s.admission_number,
        s.student_code,
        s.roll_number,
        s.date_of_birth,
        COALESCE(g.gender, s.gender) AS gender,
        s.picture,
        s.primary_contact_number,
        s.email_address,
        s.status,
        s.academic_year,
        s.class,
        s.section,
        c.class_name,
        sec.section_name,
        ay.academic_year AS academic_year_name,
        ay.start_date AS academic_year_start_date,
        ay.end_date AS academic_year_end_date,
        icr.id AS id_card_record_id,
        icr.generated_at AS id_card_generated_at
       FROM student_master s
       LEFT JOIN class_master c ON c.id = s.class
       LEFT JOIN section_master sec ON sec.id = s.section
       LEFT JOIN gender_master g ON g.id = s.gender
       LEFT JOIN academic_year_master ay ON ay.id = s.academic_year
       LEFT JOIN id_card_records icr
         ON icr.school_id = ?
        AND icr.candidate_type = 'student'
        AND icr.academic_year_id = COALESCE(NULLIF(?, 0), COALESCE(s.academic_year, 0))
        AND icr.candidate_id = s.id
        AND icr.status = 1
       ${whereClause}
       GROUP BY s.id
       ORDER BY CAST(s.roll_number AS UNSIGNED) ASC, s.roll_number ASC, s.first_name ASC
       LIMIT ? OFFSET ?`,
      [...joinParams, ...params, l, offset]
    );

    return {
      students: rows || [],
      pagination: {
        page: p,
        limit: l,
        total,
        totalPages: Math.ceil(total / l) || 1,
      },
    };
  }

  /**
   * Persist generated ID card records per (school_id, candidate_type, academic_year_id, candidate_id).
   * Records from previous academic years are preserved and never overwritten.
   */
  static async recordIdCardGeneration({
    schoolId,
    branchId = null,
    type = 'student',
    academicYearId = null,
    items = [],
    generatedBy = null,
  }) {
    await AdminIdCardModel.ensureIdCardRecordsTable();
    if (!schoolId || !Array.isArray(items) || items.length === 0) return 0;

    const cleanBranchId = DataScope.parseBranchId(branchId);
    let saved = 0;
    for (const item of items) {
      const person = item?.candidate || item?.student || item?.teacher || item?.staff;
      const candidateId = Number(person?.id || 0);
      if (!candidateId) continue;

      const resolvedYearId =
        type === 'student'
          ? Number(academicYearId || item?.academic_year_id || person?.academic_year_id || person?.academic_year || 0)
          : 0;

      const resolvedBranchId = DataScope.parseBranchId(person?.branch_id) || cleanBranchId;

      const identifierCode =
        type === 'student'
          ? person?.admission_number || person?.student_code || null
          : type === 'teacher'
            ? person?.teacher_id || person?.teacher_code || null
            : person?.staff_code || person?.employee_id || null;

      await pool.query(
        `INSERT INTO id_card_records (
           school_id, branch_id, candidate_type, academic_year_id, class_id, section_id,
           candidate_id, identifier_code, roll_number, generated_by, generated_at, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), 1)
         ON DUPLICATE KEY UPDATE
           branch_id = COALESCE(VALUES(branch_id), branch_id),
           class_id = COALESCE(VALUES(class_id), class_id),
           section_id = COALESCE(VALUES(section_id), section_id),
           identifier_code = COALESCE(VALUES(identifier_code), identifier_code),
           roll_number = COALESCE(VALUES(roll_number), roll_number),
           generated_by = COALESCE(VALUES(generated_by), generated_by),
           generated_at = NOW(),
           status = 1`,
        [
          Number(schoolId),
          resolvedBranchId,
          String(type || 'student'),
          resolvedYearId,
          type === 'student' && (person?.class_id || person?.class)
            ? Number(person.class_id || person.class)
            : null,
          type === 'student' && (person?.section_id || person?.section)
            ? Number(person.section_id || person.section)
            : null,
          candidateId,
          identifierCode,
          type === 'student' ? person?.roll_number || person?.roll_no || null : null,
          generatedBy ? Number(generatedBy) : null,
        ]
      );
      saved += 1;
    }

    return saved;
  }

  /**
   * Fetch paginated ID Card Record History across all academic years (with academic-year-wise filtering).
   * Preserves access to students from previous academic years even after promotion (status = 3) or graduation (status = 5).
   */
  static async getIdCardHistoryPaginated({
    schoolId,
    type = '',
    academicYearId = null,
    classId = null,
    sectionId = null,
    search = '',
    page = 1,
    limit = 10,
    branchId = null,
  }) {
    await AdminIdCardModel.ensureIdCardRecordsTable();
    const p = Math.max(1, parseInt(page, 10) || 1);
    const l = Math.max(1, parseInt(limit, 10) || 10);
    const offset = (p - 1) * l;

    let whereClause = `WHERE icr.school_id = ? AND icr.status = 1
      AND (
        (icr.candidate_type = 'student' AND (s.status IS NULL OR s.status != 4)) OR
        (icr.candidate_type = 'teacher' AND (t.status IS NULL OR t.status != 4)) OR
        (icr.candidate_type = 'staff' AND (u.status IS NULL OR u.status != 4))
      )`;
    const params = [Number(schoolId)];

    const cleanType = String(type || '').trim().toLowerCase();
    if (cleanType && cleanType !== 'all') {
      whereClause += ` AND icr.candidate_type = ?`;
      params.push(cleanType);
    }

    if (
      academicYearId !== undefined &&
      academicYearId !== null &&
      String(academicYearId).trim() !== '' &&
      String(academicYearId).trim().toLowerCase() !== 'all'
    ) {
      whereClause += ` AND icr.academic_year_id = ?`;
      params.push(Number(academicYearId));
    }

    if (classId) {
      whereClause += ` AND COALESCE(icr.class_id, s.class) = ?`;
      params.push(Number(classId));
    }

    if (sectionId) {
      whereClause += ` AND COALESCE(icr.section_id, s.section) = ?`;
      params.push(Number(sectionId));
    }

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      whereClause += ` AND COALESCE(
        icr.branch_id,
        CASE icr.candidate_type
          WHEN 'student' THEN s.branch_id
          WHEN 'teacher' THEN t.branch_id
          ELSE u.branch_id
        END
      ) = ?`;
      params.push(cleanBranchId);
    }

    if (search && search.trim()) {
      whereClause += ` AND (
        COALESCE(s.first_name, t.first_name, u.first_name, '') LIKE ? OR
        COALESCE(s.last_name, t.last_name, u.last_name, '') LIKE ? OR
        CONCAT(COALESCE(s.first_name, t.first_name, u.first_name, ''), ' ', COALESCE(s.last_name, t.last_name, u.last_name, '')) LIKE ? OR
        COALESCE(icr.identifier_code, s.admission_number, t.teacher_id, u.staff_code, '') LIKE ? OR
        COALESCE(icr.roll_number, s.roll_number, '') LIKE ?
      )`;
      const term = `%${search.trim()}%`;
      params.push(term, term, term, term, term);
    }

    const fromJoin = `
      FROM id_card_records icr
      LEFT JOIN student_master s ON icr.candidate_type = 'student' AND s.id = icr.candidate_id
      LEFT JOIN teacher_master t ON icr.candidate_type = 'teacher' AND t.id = icr.candidate_id
      LEFT JOIN user_master u ON icr.candidate_type = 'staff' AND u.id = icr.candidate_id
      LEFT JOIN academic_year_master ay ON ay.id = icr.academic_year_id
      LEFT JOIN class_master c ON c.id = COALESCE(icr.class_id, s.class)
      LEFT JOIN section_master sec ON sec.id = COALESCE(icr.section_id, s.section)
      LEFT JOIN role_master r ON r.id = u.role
      LEFT JOIN gender_master g ON g.id = COALESCE(s.gender, t.gender, u.gender)
    `;

    const [countRows] = await pool.query(
      `SELECT COUNT(DISTINCT icr.id) AS total ${fromJoin} ${whereClause}`,
      params
    );
    const total = Number(countRows[0]?.total || 0);

    const [rows] = await pool.query(
      `SELECT
        icr.id,
        icr.candidate_type,
        icr.academic_year_id,
        COALESCE(icr.class_id, s.class) AS class_id,
        COALESCE(icr.section_id, s.section) AS section_id,
        icr.candidate_id,
        COALESCE(icr.identifier_code, s.admission_number, t.teacher_id, u.staff_code) AS identifier_code,
        COALESCE(icr.roll_number, s.roll_number) AS roll_number,
        icr.generated_at,
        COALESCE(s.first_name, t.first_name, u.first_name) AS first_name,
        COALESCE(s.last_name, t.last_name, u.last_name) AS last_name,
        COALESCE(s.picture, t.picture, u.picture) AS picture,
        COALESCE(s.primary_contact_number, t.primary_contact_number, u.phone) AS phone,
        COALESCE(s.email_address, t.email_address, u.email) AS email,
        COALESCE(g.gender, s.gender, t.gender, u.gender) AS gender,
        CASE
          WHEN icr.candidate_type = 'student' THEN s.status
          WHEN icr.candidate_type = 'teacher' THEN t.status
          ELSE u.status
        END AS candidate_status,
        ay.academic_year AS academic_year_name,
        ay.start_date AS academic_year_start_date,
        ay.end_date AS academic_year_end_date,
        c.class_name,
        sec.section_name,
        t.qualification,
        r.role_name
       ${fromJoin}
       ${whereClause}
       ORDER BY icr.generated_at DESC, icr.id DESC
       LIMIT ? OFFSET ?`,
      [...params, l, offset]
    );

    return {
      records: rows || [],
      pagination: {
        page: p,
        limit: l,
        total,
        totalPages: Math.ceil(total / l) || 1,
      },
    };
  }

  /**
   * Fetch Student ID Card Data (supports both active students and historical promoted/graduated students)
   */
  static async getStudentIdCardData({
    schoolId,
    studentIds = [],
    classId = null,
    sectionId = null,
    academicYearId = null,
    branchId = null,
  }) {
    const school = await AdminIdCardModel.getSchoolInfo(schoolId);

    // Resolve academic year label strictly from requested academicYearId when provided
    let academicYearLabel = '';
    if (academicYearId) {
      const [yRows] = await pool.query(
        `SELECT id, academic_year, start_date, end_date FROM academic_year_master WHERE id = ? AND school_id = ? LIMIT 1`,
        [Number(academicYearId), schoolId]
      );
      if (yRows.length > 0) {
        academicYearLabel = yRows[0].academic_year || '';
      }
    }

    let query = `
      SELECT 
        s.id,
        s.school_id,
        s.branch_id,
        s.academic_year AS academic_year_id,
        s.first_name,
        s.last_name,
        s.admission_number,
        s.student_code,
        s.roll_number,
        COALESCE(g.gender, s.gender) AS gender,
        s.blood_group,
        bg.blood_group AS blood_group_name,
        s.primary_contact_number,
        s.date_of_birth,
        s.picture,
        s.class AS class_id,
        s.section AS section_id,
        c.class_name,
        sec.section_name,
        CONCAT(COALESCE(pf.first_name, ''), ' ', COALESCE(pf.last_name, '')) AS father_name,
        ay.academic_year
      FROM student_master s
      LEFT JOIN class_master c ON c.id = s.class
      LEFT JOIN section_master sec ON sec.id = s.section
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN student_to_parent stp ON stp.student_id = s.id
      LEFT JOIN parent_info pf ON pf.id = stp.father_id
      LEFT JOIN academic_year_master ay ON ay.id = s.academic_year
      LEFT JOIN blood_group_master bg ON bg.id = s.blood_group
      WHERE s.school_id = ?
    `;

    const params = [schoolId];

    if (Array.isArray(studentIds) && studentIds.length > 0) {
      // Allow viewing/regenerating ID cards for active, inactive, promoted (3), and graduated (5) historical students
      const placeholders = studentIds.map(() => '?').join(',');
      query += ` AND s.status IN (1, 2, 3, 5) AND s.id IN (${placeholders})`;
      params.push(...studentIds);
    } else {
      if (academicYearId) {
        query += ` AND s.status IN (1, 2, 3, 5) AND s.academic_year = ?`;
        params.push(Number(academicYearId));
      } else {
        query += ` AND s.status = 1`;
      }
      if (classId) {
        query += ` AND s.class = ?`;
        params.push(Number(classId));
      }
      if (sectionId) {
        query += ` AND s.section = ?`;
        params.push(Number(sectionId));
      }
    }

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND s.branch_id = ?`;
      params.push(cleanBranchId);
    }

    query += ` GROUP BY s.id ORDER BY CAST(s.roll_number AS UNSIGNED) ASC, s.roll_number ASC, s.first_name ASC`;

    const [rows] = await pool.query(query, params);
    const bgMap = await AdminIdCardModel.getBloodGroupMap();

    return rows.map((student) => {
      const bg = student.blood_group_name || bgMap[String(student.blood_group)] || student.blood_group || '';
      return {
        candidate: {
          ...student,
          blood_group: String(bg).match(/^\d+$/) ? (bgMap[String(bg)] || '—') : (bg || '—'),
        },
        school,
        academic_year_id: student.academic_year_id || (academicYearId ? Number(academicYearId) : null),
        academic_year: student.academic_year || academicYearLabel,
      };
    });
  }

  /**
   * Fetch Teacher ID Card Data
   */
  static async getTeacherIdCardData({ schoolId, teacherIds = [], branchId = null }) {
    const school = await AdminIdCardModel.getSchoolInfo(schoolId);

    let query = `
      SELECT 
        t.id,
        t.school_id,
        t.branch_id,
        t.teacher_id,
        t.teacher_code,
        t.first_name,
        t.last_name,
        t.gender,
        t.primary_contact_number,
        t.email_address,
        t.blood_group,
        bg.blood_group AS blood_group_name,
        COALESCE(t.date_of_joining, t.created_on) AS date_of_joining,
        t.created_on,
        t.date_of_birth,
        t.qualification,
        t.subject,
        t.picture,
        t.status
      FROM teacher_master t
      LEFT JOIN blood_group_master bg ON bg.id = t.blood_group
      WHERE t.school_id = ?
    `;
    const params = [schoolId];

    if (Array.isArray(teacherIds) && teacherIds.length > 0) {
      const placeholders = teacherIds.map(() => '?').join(',');
      query += ` AND t.status != 4 AND t.id IN (${placeholders})`;
      params.push(...teacherIds);
    } else {
      query += ` AND (t.status = '1' OR t.status = 1)`;
    }

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND t.branch_id = ?`;
      params.push(cleanBranchId);
    }

    query += ` ORDER BY t.first_name ASC, t.id ASC`;

    const [rows] = await pool.query(query, params);
    const bgMap = await AdminIdCardModel.getBloodGroupMap();

    return rows.map((teacher) => {
      const bg = teacher.blood_group_name || bgMap[String(teacher.blood_group)] || teacher.blood_group || '';
      return {
        candidate: {
          ...teacher,
          blood_group: String(bg).match(/^\d+$/) ? (bgMap[String(bg)] || '—') : (bg || '—'),
        },
        school,
      };
    });
  }

  /**
   * Fetch Staff ID Card Data
   */
  static async getStaffIdCardData({ schoolId, staffIds = [], roleId = null, branchId = null }) {
    const school = await AdminIdCardModel.getSchoolInfo(schoolId);

    let query = `
      SELECT 
        u.id,
        u.staff_code,
        u.school_id,
        u.branch_id,
        u.first_name,
        u.last_name,
        u.email,
        u.phone,
        u.gender,
        u.blood_group,
        bg.blood_group AS blood_group_name,
        u.picture,
        u.role,
        r.role_name
      FROM user_master u
      LEFT JOIN role_master r ON r.id = u.role
      LEFT JOIN blood_group_master bg ON bg.id = u.blood_group
      WHERE u.school_id = ?
    `;
    const params = [schoolId];

    if (Array.isArray(staffIds) && staffIds.length > 0) {
      const placeholders = staffIds.map(() => '?').join(',');
      query += ` AND u.status != 4 AND u.id IN (${placeholders})`;
      params.push(...staffIds);
    } else {
      query += ` AND u.status = 1`;
      if (roleId) {
        query += ` AND u.role = ?`;
        params.push(roleId);
      }
    }

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND u.branch_id = ?`;
      params.push(cleanBranchId);
    }

    query += ` ORDER BY u.first_name ASC, u.id ASC`;

    const [rows] = await pool.query(query, params);
    const bgMap = await AdminIdCardModel.getBloodGroupMap();

    return rows.map((staff) => {
      const bg = staff.blood_group_name || bgMap[String(staff.blood_group)] || staff.blood_group || '';
      return {
        candidate: {
          ...staff,
          blood_group: String(bg).match(/^\d+$/) ? (bgMap[String(bg)] || '—') : (bg || '—'),
        },
        school,
      };
    });
  }
}

module.exports = AdminIdCardModel;
