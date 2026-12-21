const { pool } = require('../config/db.config');
const {
  nowInTz,
  toSchoolIso,
  toSchoolDateTimeStr,
  diffMinutes,
  diffSeconds,
  normalizeTime,
} = require('../utils/schoolTime.util');

class AttendanceModel {
  /**
   * Safely decode numeric or base64-encoded numeric IDs from web/mobile clients
   */
  static decodeNumericId(rawId) {
    if (rawId === undefined || rawId === null || rawId === '') return null;
    if (typeof rawId === 'number') {
      return Number.isInteger(rawId) && rawId > 0 ? rawId : null;
    }
    const str = String(rawId).trim();
    if (/^\d+$/.test(str)) {
      const n = Number(str);
      return Number.isInteger(n) && n > 0 ? n : null;
    }
    try {
      const decoded = Buffer.from(str, 'base64').toString('utf-8').trim();
      if (/^\d+$/.test(decoded)) {
        const n = Number(decoded);
        return Number.isInteger(n) && n > 0 ? n : null;
      }
    } catch (_) {}
    return null;
  }

  /**
   * Helper to format academic year into standard year range (e.g. '2025 - 2026')
   */
  static formatAcademicYearRange(row) {
    if (!row) return '';
    let startY = null;
    let endY = null;
    if (row.start_date) {
      const match = String(row.start_date).match(/^(\d{4})/);
      if (match) startY = parseInt(match[1], 10);
    }
    if (row.end_date) {
      const match = String(row.end_date).match(/^(\d{4})/);
      if (match) endY = parseInt(match[1], 10);
    }
    if (!startY && row.academic_year) {
      const match = String(row.academic_year).match(/^(\d{4})/);
      if (match) startY = parseInt(match[1], 10);
    }
    if (startY) {
      if (endY && endY > startY) {
        return `${startY} - ${endY}`;
      }
      return `${startY} - ${startY + 1}`;
    }
    return row.academic_year || String(row.id);
  }

  /**
   * Helper to safely sanitize and convert branch_id to a valid positive integer or null
   */
  static cleanBranchId(branchId) {
    if (branchId === null || branchId === undefined || branchId === '' || branchId === 'all' || branchId === 0 || branchId === '0') {
      return null;
    }
    const num = Number(branchId);
    return !isNaN(num) && num > 0 ? num : null;
  }

  /**
   * Resolve an academic year input (ID or label) to a strict numeric academic_year_master.id.
   * When fallbackToCurrent is true and no academicYear is provided, resolves the active/current academic year.
   */
  static async resolveAcademicYearId(schoolId, academicYear, branchId = null, { fallbackToCurrent = false } = {}) {
    const cleanBranch = AttendanceModel.cleanBranchId(branchId);
    const hasExplicitYear =
      academicYear !== null &&
      academicYear !== undefined &&
      String(academicYear).trim() !== '' &&
      String(academicYear).trim().toLowerCase() !== 'all';

    if (hasExplicitYear) {
      const cleanYear = String(academicYear).trim();
      if (/^\d+$/.test(cleanYear)) {
        const parsedId = Number(cleanYear);
        if (parsedId <= 0) return null;
        let idSql = `
          SELECT id
          FROM academic_year_master
          WHERE id = ?
            AND school_id = ?
            AND (status != 4 OR status IS NULL)
        `;
        const idParams = [parsedId, schoolId];
        if (cleanBranch) {
          idSql += ` AND branch_id = ?`;
          idParams.push(cleanBranch);
        }
        idSql += ` LIMIT 1`;
        const [idRows] = await pool.query(idSql, idParams);
        return idRows && idRows.length > 0 ? Number(idRows[0].id) : null;
      }

      let lookupSql = `
        SELECT id
        FROM academic_year_master
        WHERE school_id = ?
          AND TRIM(academic_year) = ?
          AND (status != 4 OR status IS NULL)
      `;
      const lookupParams = [schoolId, cleanYear];
      if (cleanBranch) {
        lookupSql += ` AND branch_id = ? ORDER BY id DESC LIMIT 1`;
        lookupParams.push(cleanBranch);
      } else {
        lookupSql += ` ORDER BY id DESC LIMIT 1`;
      }
      const [rows] = await pool.query(lookupSql, lookupParams);
      return rows && rows.length > 0 ? Number(rows[0].id) : null;
    }

    if (!fallbackToCurrent) {
      return null;
    }

    let currentSql = `
      SELECT id
      FROM academic_year_master
      WHERE school_id = ?
        AND (status != 4 OR status IS NULL)
    `;
    const currentParams = [schoolId];
    if (cleanBranch) {
      currentSql += ` AND branch_id = ? ORDER BY is_current DESC, id DESC LIMIT 1`;
      currentParams.push(cleanBranch);
    } else {
      currentSql += ` ORDER BY is_current DESC, id DESC LIMIT 1`;
    }
    const [currentRows] = await pool.query(currentSql, currentParams);
    return currentRows && currentRows.length > 0 ? Number(currentRows[0].id) : null;
  }

  /**
   * Fetch meta options for Attendance (Classes, Sections, Academic Years)
   */
  static async getMetaOptions(schoolId, teacherId = null, branchId = null) {
    const cleanBranch = AttendanceModel.cleanBranchId(branchId);

    let classSql = `SELECT id, class_name FROM class_master c WHERE c.school_id = ? AND c.status = 1`;
    const classParams = [schoolId];
    if (cleanBranch) {
      classSql += ` AND c.branch_id = ?`;
      classParams.push(cleanBranch);
    }
    if (teacherId) {
      classSql += ` AND (
        EXISTS (SELECT 1 FROM teacher_class_assign tca WHERE tca.teacher_id = ? AND tca.class_id = c.id AND tca.school_id = c.school_id AND tca.status = 1)
        OR EXISTS (SELECT 1 FROM teacher_master tm WHERE tm.id = ? AND tm.class = c.id AND tm.school_id = c.school_id AND tm.status = 1)
      )`;
      classParams.push(teacherId, teacherId);
    }
    classSql += ` ORDER BY c.sort_order ASC, c.id ASC`;

    const [classes] = await pool.query(classSql, classParams);

    let secSql = `SELECT id, class_id, section_name FROM section_master WHERE school_id = ? AND status = 1`;
    const secParams = [schoolId];
    if (cleanBranch) {
      secSql += ` AND branch_id = ?`;
      secParams.push(cleanBranch);
    }
    secSql += ` ORDER BY sort_order ASC, id ASC`;
    const [sections] = await pool.query(secSql, secParams);

    let yearSql = `SELECT id, academic_year, start_date, end_date, is_current FROM academic_year_master WHERE school_id = ? AND (status = 1 OR status IS NULL)`;
    const yearParams = [schoolId];
    if (cleanBranch) {
      yearSql += ` AND branch_id = ?`;
      yearParams.push(cleanBranch);
    }
    yearSql += ` ORDER BY id ASC`;
    const [academicYears] = await pool.query(yearSql, yearParams);

    const formattedYears = (academicYears || []).map((ay) => {
      const isCurrent = Number(ay.is_current) === 1;
      const formattedRange = AttendanceModel.formatAcademicYearRange(ay);
      const displayName = isCurrent ? `${formattedRange} (current)` : formattedRange;
      return {
        ...ay,
        academic_year: formattedRange,
        raw_academic_year: ay.academic_year,
        name: displayName,
        title: displayName,
        is_current: isCurrent ? 1 : 0,
        isCurrent: isCurrent,
      };
    });

    return {
      classes: classes || [],
      sections: sections || [],
      academicYears: formattedYears || [],
    };
  }

  /* =========================================================================
   * 1. STUDENT ATTENDANCE
   * ========================================================================= */

  /**
   * Get Student Attendance Log list for a specific class, section, date, and academic year
   */
  static async getStudentAttendanceList(schoolId, { class_id, section_id, academic_year, date, branch_id = null, page = 1, limit = 10, search = '' }) {
    const formattedDate = String(date || '').split('T')[0].trim();
    const cleanBranch = AttendanceModel.cleanBranchId(branch_id);
    const hasExplicitYear =
      academic_year !== null &&
      academic_year !== undefined &&
      String(academic_year).trim() !== '' &&
      String(academic_year).trim().toLowerCase() !== 'all';

    const resolvedYearId = hasExplicitYear
      ? await AttendanceModel.resolveAcademicYearId(schoolId, academic_year, cleanBranch)
      : null;

    if (hasExplicitYear && !resolvedYearId) {
      const parsedLimit = Number(limit);
      const parsedPage = Number(page) || 1;
      return {
        students: [],
        total: 0,
        page: parsedPage,
        limit: parsedLimit > 0 ? parsedLimit : 0,
        totalPages: 1,
      };
    }

    const joinConditions = [
      `sa.student_id = s.id`,
      `(sa.date = ? OR DATE(sa.date) = ?)`,
      `sa.status = 1`,
      `sa.attendance IS NOT NULL`,
    ];
    const joinParams = [formattedDate, formattedDate];
    if (resolvedYearId) {
      joinConditions.push(`(sa.academic_year = ? OR sa.academic_year IS NULL)`);
      joinParams.push(resolvedYearId);
    }

    const whereConditions = [
      `s.school_id = ?`,
      // Include active (1), inactive (2), promoted/archived (3), and graduated (5) rows
      // so historical attendance logs for a past academic year remain viewable.
      `s.status IN (1, 2, 3, 5)`,
    ];
    const whereParams = [schoolId];

    if (cleanBranch) {
      whereConditions.push(`s.branch_id = ?`);
      whereParams.push(cleanBranch);
    }

    if (class_id) {
      whereConditions.push(`s.class = ?`);
      whereParams.push(Number(class_id));
    }
    if (section_id) {
      whereConditions.push(`s.section = ?`);
      whereParams.push(Number(section_id));
    }
    if (resolvedYearId) {
      whereConditions.push(`s.academic_year = ?`);
      whereParams.push(resolvedYearId);
    }
    if (search) {
      whereConditions.push(
        `(s.first_name LIKE ? OR s.last_name LIKE ? OR s.admission_number LIKE ? OR s.roll_number LIKE ? OR CONCAT(IFNULL(s.first_name, ''), ' ', IFNULL(s.last_name, '')) LIKE ?)`
      );
      const searchWildcard = `%${search}%`;
      whereParams.push(searchWildcard, searchWildcard, searchWildcard, searchWildcard, searchWildcard);
    }

    const baseFrom = `
      FROM student_master s
      INNER JOIN student_attendance sa ON (${joinConditions.join(' AND ')})
      LEFT JOIN class_master cm ON s.class = cm.id
      LEFT JOIN section_master sm ON s.section = sm.id
      LEFT JOIN gender_master g ON g.id = s.gender
      WHERE ${whereConditions.join(' AND ')}
    `;

    const countParams = [...joinParams, ...whereParams];
    const countSql = `SELECT COUNT(DISTINCT s.id) AS total ${baseFrom}`;
    const [countRows] = await pool.query(countSql, countParams);
    const total = countRows[0]?.total || 0;

    let sql = `
      SELECT 
        s.id,
        s.id AS student_id,
        s.admission_number,
        s.roll_number,
        s.first_name,
        s.last_name,
        CONCAT(IFNULL(s.first_name, ''), ' ', IFNULL(s.last_name, '')) AS full_name,
        s.gender,
        g.gender AS gender_name,
        s.picture,
        s.academic_year,
        s.class AS class_id,
        cm.class_name,
        s.section AS section_id,
        sm.section_name,
        sa.id AS attendance_id,
        sa.attendance,
        CASE 
          WHEN sa.attendance IN (1, 2, 3) THEN 'Present'
          WHEN sa.attendance = 0 THEN 'Absent'
          ELSE 'Not Marked'
        END AS attendance_status_label,
        sa.notes,
        sa.date AS attendance_date,
        sa.source,
        sa.check_in_time,
        sa.check_out_time,
        sa.check_out_source,
        CASE
          WHEN sa.check_in_time IS NOT NULL AND sa.check_out_time IS NOT NULL AND sa.check_out_time >= sa.check_in_time
          THEN TIMESTAMPDIFF(MINUTE, sa.check_in_time, sa.check_out_time)
          ELSE NULL
        END AS working_minutes
      ${baseFrom}
      ORDER BY s.roll_number ASC, s.first_name ASC
    `;

    const dataParams = [...joinParams, ...whereParams];
    const parsedLimit = Number(limit);
    const parsedPage = Number(page) || 1;
    if (parsedLimit > 0) {
      const offset = (parsedPage - 1) * parsedLimit;
      sql += ` LIMIT ? OFFSET ?`;
      dataParams.push(parsedLimit, offset);
    }

    const [rows] = await pool.query(sql, dataParams);
    const enrichedRows = (rows || []).map((r) => ({
      ...r,
      is_checked_out: Boolean(r.check_out_time),
      can_check_out: Boolean([1, 2, 3].includes(Number(r.attendance)) && !r.check_out_time),
    }));
    return {
      students: enrichedRows,
      total,
      page: parsedPage,
      limit: parsedLimit > 0 ? parsedLimit : total,
      totalPages: parsedLimit > 0 ? Math.ceil(total / parsedLimit) || 1 : 1,
    };
  }

  /**
   * Get Students roster ready to mark attendance for a specific date with pagination & search
   */
  static async getStudentsForAttendance(schoolId, { class_id, section_id, academic_year, date, branch_id = null, page = 1, limit = 10, search = '' }) {
    const formattedDate = String(date || '').split('T')[0].trim();
    const cleanBranch = AttendanceModel.cleanBranchId(branch_id);
    const hasExplicitYear =
      academic_year !== null &&
      academic_year !== undefined &&
      String(academic_year).trim() !== '' &&
      String(academic_year).trim().toLowerCase() !== 'all';

    const resolvedYearId = await AttendanceModel.resolveAcademicYearId(schoolId, academic_year, cleanBranch, {
      fallbackToCurrent: !hasExplicitYear,
    });

    if (hasExplicitYear && !resolvedYearId) {
      const parsedLimit = Number(limit);
      const parsedPage = Number(page) || 1;
      return {
        students: [],
        total: 0,
        page: parsedPage,
        limit: parsedLimit > 0 ? parsedLimit : 0,
        totalPages: 1,
      };
    }

    const joinConditions = [
      `sa.student_id = s.id`,
      `(sa.date = ? OR DATE(sa.date) = ?)`,
      `sa.status = 1`,
    ];
    const joinParams = [formattedDate, formattedDate];
    if (resolvedYearId) {
      joinConditions.push(`(sa.academic_year = ? OR sa.academic_year IS NULL)`);
      joinParams.push(resolvedYearId);
    }

    const whereConditions = [
      `s.school_id = ?`,
      // Strictly active (1) students only for the Attendance Add Form;
      // excludes Inactive (2), Promoted/Archived (3), Deleted (4), and Graduated (5).
      `s.status = 1`,
      // Defense-in-depth: exclude any student row that already has a cross-year promotion/graduation out of its academic year
      `NOT EXISTS (
        SELECT 1
        FROM student_promotion_history sph
        WHERE sph.school_id = s.school_id
          AND sph.student_id = s.id
          AND sph.from_academic_year = s.academic_year
          AND sph.to_academic_year IS NOT NULL
          AND sph.to_academic_year != s.academic_year
          AND sph.promotion_status IN (1, 2, 3, 4)
      )`,
    ];
    const whereParams = [schoolId];

    if (cleanBranch) {
      whereConditions.push(`s.branch_id = ?`);
      whereParams.push(cleanBranch);
    }

    if (resolvedYearId) {
      whereConditions.push(`s.academic_year = ?`);
      whereParams.push(resolvedYearId);
    }

    if (class_id) {
      whereConditions.push(`s.class = ?`);
      whereParams.push(Number(class_id));
    }
    if (section_id) {
      whereConditions.push(`s.section = ?`);
      whereParams.push(Number(section_id));
    }
    if (search) {
      whereConditions.push(
        `(s.first_name LIKE ? OR s.last_name LIKE ? OR s.admission_number LIKE ? OR s.roll_number LIKE ? OR CONCAT(IFNULL(s.first_name, ''), ' ', IFNULL(s.last_name, '')) LIKE ?)`
      );
      const searchWildcard = `%${search}%`;
      whereParams.push(searchWildcard, searchWildcard, searchWildcard, searchWildcard, searchWildcard);
    }

    const baseFrom = `
      FROM student_master s
      LEFT JOIN class_master cm ON s.class = cm.id
      LEFT JOIN section_master sm ON s.section = sm.id
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN student_attendance sa ON (${joinConditions.join(' AND ')})
      WHERE ${whereConditions.join(' AND ')}
    `;

    const countParams = [...joinParams, ...whereParams];
    const countSql = `SELECT COUNT(DISTINCT s.id) AS total ${baseFrom}`;
    const [countRows] = await pool.query(countSql, countParams);
    const total = countRows[0]?.total || 0;

    let sql = `
      SELECT 
        s.id,
        s.id AS student_id,
        s.admission_number,
        s.roll_number,
        s.first_name,
        s.last_name,
        s.gender,
        g.gender AS gender_name,
        s.picture,
        s.academic_year,
        s.class AS class_id,
        cm.class_name,
        s.section AS section_id,
        sm.section_name,
        sa.attendance,
        sa.notes,
        sa.source,
        sa.check_in_time,
        sa.check_out_time,
        sa.check_out_source,
        CASE
          WHEN sa.check_in_time IS NOT NULL AND sa.check_out_time IS NOT NULL AND sa.check_out_time >= sa.check_in_time
          THEN TIMESTAMPDIFF(MINUTE, sa.check_in_time, sa.check_out_time)
          ELSE NULL
        END AS working_minutes
      ${baseFrom}
      ORDER BY s.roll_number ASC, s.first_name ASC
    `;

    const dataParams = [...joinParams, ...whereParams];
    const parsedLimit = Number(limit);
    const parsedPage = Number(page) || 1;
    if (parsedLimit > 0) {
      const offset = (parsedPage - 1) * parsedLimit;
      sql += ` LIMIT ? OFFSET ?`;
      dataParams.push(parsedLimit, offset);
    }

    const [rows] = await pool.query(sql, dataParams);
    const enrichedRows = (rows || []).map((r) => ({
      ...r,
      is_checked_out: Boolean(r.check_out_time),
      can_check_out: Boolean([1, 2, 3].includes(Number(r.attendance)) && !r.check_out_time),
    }));
    return {
      students: enrichedRows,
      total,
      page: parsedPage,
      limit: parsedLimit > 0 ? parsedLimit : total,
      totalPages: parsedLimit > 0 ? Math.ceil(total / parsedLimit) || 1 : 1,
    };
  }

  /**
   * Helper to get server current date string in YYYY-MM-DD format
   */
  static getTodayDateStr() {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  /**
   * Validate that attendance date is strictly the current date (no past date modification)
   */
  static validateAttendanceDate(attendanceDate, entityType = 'student') {
    const formattedDate = String(attendanceDate || '').split('T')[0].trim();
    const todayStr = AttendanceModel.getTodayDateStr();

    if (!formattedDate) {
      const err = new Error('Attendance date is required.');
      err.statusCode = 400;
      throw err;
    }

    if (formattedDate < todayStr) {
      const err = new Error(
        `Previous ${entityType} attendance cannot be modified. Only current date (${todayStr}) attendance can be marked or updated.`
      );
      err.statusCode = 403;
      throw err;
    }

    if (formattedDate > todayStr) {
      const err = new Error('Future date attendance cannot be submitted.');
      err.statusCode = 400;
      throw err;
    }

    return formattedDate;
  }

  /**
   * Batch Save / Upsert Student Attendance
   */
  static async saveStudentAttendance(schoolId, { attendanceDate, academic_year, attendanceRecords = [], branch_id = null, marked_by = null }) {
    const validDate = AttendanceModel.validateAttendanceDate(attendanceDate, 'student');
    const now = nowInTz();
    const isToday = validDate === now.dateStr;
    const cleanBranch = AttendanceModel.cleanBranchId(branch_id);
    const resolvedYearId = academic_year
      ? await AttendanceModel.resolveAcademicYearId(schoolId, academic_year, cleanBranch)
      : null;

    for (const record of attendanceRecords) {
      const studentId = AttendanceModel.decodeNumericId(record.student_id);
      if (!studentId) continue;
      // Students strictly support Present (1) or Absent (0) only
      const attendance = Number(record.attendance) === 0 ? 0 : 1;
      const notes = record.notes || '';

      // Verify student belongs to this school, is active, and matches branch & academic year
      const [stRows] = await pool.query(
        `SELECT id, branch_id, academic_year, status FROM student_master WHERE id = ? AND school_id = ? LIMIT 1`,
        [studentId, schoolId]
      );
      const studentRow = stRows && stRows[0];
      if (!studentRow || Number(studentRow.status) !== 1) {
        continue;
      }
      const studentBranchId = studentRow.branch_id ? Number(studentRow.branch_id) : null;
      if (cleanBranch && studentBranchId !== cleanBranch) {
        continue;
      }
      const studentYearId = studentRow.academic_year ? Number(studentRow.academic_year) : null;
      if (resolvedYearId && studentYearId && studentYearId !== resolvedYearId) {
        continue;
      }

      const recBranchId = studentBranchId || cleanBranch || null;
      const effectiveAcademicYear = studentYearId || resolvedYearId || null;

      // Check existing record scoped to school & branch
      let existSql = `SELECT id, attendance, notes, source, check_in_time FROM student_attendance WHERE student_id = ? AND date = ? AND school_id = ?`;
      const existParams = [studentId, validDate, schoolId];
      if (recBranchId) {
        existSql += ` AND branch_id = ?`;
        existParams.push(recBranchId);
      }
      const [existing] = await pool.query(existSql, existParams);

      if (existing && existing.length > 0) {
        const prev = existing[0];
        const shouldSetAdminSource =
          String(prev.source || '').toLowerCase() === 'system' ||
          Number(prev.attendance) !== attendance ||
          String(prev.notes || '') !== String(notes);

        if (attendance === 0) {
          // Switching to Absent clears stale check-in / check-out timestamps
          await pool.query(
            `UPDATE student_attendance
             SET attendance = 0, notes = ?, academic_year = ?, status = 1,
                 source = ${shouldSetAdminSource ? "'admin'" : 'source'},
                 check_in_time = NULL,
                 check_out_time = NULL,
                 check_out_source = NULL,
                 check_out_marked_by = NULL,
                 branch_id = COALESCE(?, branch_id)
             WHERE id = ? AND school_id = ?`,
            [notes, effectiveAcademicYear, recBranchId, prev.id, schoolId]
          );
        } else {
          const fallbackCheckIn = !prev.check_in_time && isToday ? now.dateTimeStr : null;
          await pool.query(
            `UPDATE student_attendance
             SET attendance = 1, notes = ?, academic_year = ?, status = 1,
                 source = ${shouldSetAdminSource ? "'admin'" : 'source'},
                 check_in_time = COALESCE(check_in_time, ?),
                 branch_id = COALESCE(?, branch_id)
             WHERE id = ? AND school_id = ?`,
            [notes, effectiveAcademicYear, fallbackCheckIn, recBranchId, prev.id, schoolId]
          );
        }
      } else {
        const initialCheckIn = attendance === 1 && isToday ? now.dateTimeStr : null;
        await pool.query(
          `INSERT INTO student_attendance (school_id, branch_id, student_id, attendance, academic_year, notes, date, status, source, check_in_time, marked_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'admin', ?, ?)`,
          [schoolId, recBranchId, studentId, attendance, effectiveAcademicYear, notes, validDate, initialCheckIn, marked_by || null]
        );
      }
    }
    return true;
  }

  /* =========================================================================
   * 2. TEACHER ATTENDANCE
   * ========================================================================= */

  /**
   * Get Teacher Attendance Log list for a specific date
   */
  static async getTeacherAttendanceList(schoolId, { date, branch_id = null, page = 1, limit = 10, search = '' }) {
    const formattedDate = String(date || '').split('T')[0].trim();
    const joinConditions = [
      `ta.teacher_id = t.id`,
      `(ta.date = ? OR DATE(ta.date) = ?)`,
      `ta.status = 1`,
      `ta.attendance IS NOT NULL`,
    ];
    const joinParams = [formattedDate, formattedDate];

    const whereConditions = [
      `t.school_id = ?`,
      `t.status != 4`,
    ];
    const whereParams = [schoolId];

    const cleanBranch = AttendanceModel.cleanBranchId(branch_id);
    if (cleanBranch) {
      whereConditions.push(`t.branch_id = ?`);
      whereParams.push(cleanBranch);
    }

    if (search) {
      whereConditions.push(
        `(t.first_name LIKE ? OR t.last_name LIKE ? OR t.teacher_id LIKE ? OR t.email_address LIKE ? OR t.primary_contact_number LIKE ? OR CONCAT(IFNULL(t.first_name, ''), ' ', IFNULL(t.last_name, '')) LIKE ?)`
      );
      const searchWildcard = `%${search}%`;
      whereParams.push(searchWildcard, searchWildcard, searchWildcard, searchWildcard, searchWildcard, searchWildcard);
    }

    const baseFrom = `
      FROM teacher_master t
      INNER JOIN teacher_attendance ta ON (${joinConditions.join(' AND ')})
      LEFT JOIN gender_master g ON g.id = t.gender
      WHERE ${whereConditions.join(' AND ')}
    `;

    const countParams = [...joinParams, ...whereParams];
    const countSql = `SELECT COUNT(DISTINCT t.id) AS total ${baseFrom}`;
    const [countRows] = await pool.query(countSql, countParams);
    const total = countRows[0]?.total || 0;

    let sql = `
      SELECT 
        t.id AS teacher_id,
        t.teacher_id AS teacher_code,
        t.first_name,
        t.last_name,
        CONCAT(IFNULL(t.first_name, ''), ' ', IFNULL(t.last_name, '')) AS full_name,
        t.email_address AS email,
        t.primary_contact_number AS phone_number,
        t.gender,
        g.gender AS gender_name,
        t.picture,
        ta.id AS attendance_id,
        ta.attendance,
        CASE 
          WHEN ta.attendance = 1 THEN 'Present'
          WHEN ta.attendance = 2 THEN 'Late'
          WHEN ta.attendance = 0 THEN 'Absent'
          WHEN ta.attendance = 3 THEN 'Halfday'
          ELSE 'Not Marked'
        END AS attendance_status_label,
        ta.notes,
        ta.date AS attendance_date,
        ta.source,
        ta.check_in_time,
        ta.check_out_time,
        ta.check_out_source,
        ta.distance_m,
        ta.latitude,
        ta.longitude,
        ta.check_out_distance_m,
        ta.check_out_latitude,
        ta.check_out_longitude,
        CASE
          WHEN ta.check_in_time IS NOT NULL AND ta.check_out_time IS NOT NULL AND ta.check_out_time >= ta.check_in_time
          THEN TIMESTAMPDIFF(MINUTE, ta.check_in_time, ta.check_out_time)
          ELSE NULL
        END AS working_minutes
      ${baseFrom}
      ORDER BY t.id ASC
    `;

    const dataParams = [...joinParams, ...whereParams];
    const parsedLimit = Number(limit);
    const parsedPage = Number(page) || 1;
    if (parsedLimit > 0) {
      const offset = (parsedPage - 1) * parsedLimit;
      sql += ` LIMIT ? OFFSET ?`;
      dataParams.push(parsedLimit, offset);
    }

    const [rows] = await pool.query(sql, dataParams);
    return {
      teachers: rows || [],
      total,
      page: parsedPage,
      limit: parsedLimit > 0 ? parsedLimit : total,
      totalPages: parsedLimit > 0 ? Math.ceil(total / parsedLimit) || 1 : 1,
    };
  }

  /**
   * Get Teachers roster ready to mark attendance for a specific date
   */
  static async getTeachersForAttendance(schoolId, { date, branch_id = null, page = 1, limit = 10, search = '' }) {
    const formattedDate = String(date || '').split('T')[0].trim();
    const joinConditions = [
      `ta.teacher_id = t.id`,
      `(ta.date = ? OR DATE(ta.date) = ?)`,
      `ta.status = 1`,
    ];
    const joinParams = [formattedDate, formattedDate];

    const whereConditions = [
      `t.school_id = ?`,
      `t.status = 1`,
    ];
    const whereParams = [schoolId];

    const cleanBranch = AttendanceModel.cleanBranchId(branch_id);
    if (cleanBranch) {
      whereConditions.push(`t.branch_id = ?`);
      whereParams.push(cleanBranch);
    }

    if (search) {
      whereConditions.push(
        `(t.first_name LIKE ? OR t.last_name LIKE ? OR t.teacher_id LIKE ? OR t.email_address LIKE ? OR t.primary_contact_number LIKE ? OR CONCAT(IFNULL(t.first_name, ''), ' ', IFNULL(t.last_name, '')) LIKE ?)`
      );
      const searchWildcard = `%${search}%`;
      whereParams.push(searchWildcard, searchWildcard, searchWildcard, searchWildcard, searchWildcard, searchWildcard);
    }

    const baseFrom = `
      FROM teacher_master t
      LEFT JOIN gender_master g ON g.id = t.gender
      LEFT JOIN class_master cm ON t.class = cm.id
      LEFT JOIN section_master sm ON t.section = sm.id
      LEFT JOIN teacher_attendance ta ON (${joinConditions.join(' AND ')})
      WHERE ${whereConditions.join(' AND ')}
    `;

    const countParams = [...joinParams, ...whereParams];
    const countSql = `SELECT COUNT(DISTINCT t.id) AS total ${baseFrom}`;
    const [countRows] = await pool.query(countSql, countParams);
    const total = countRows[0]?.total || 0;

    let sql = `
      SELECT 
        t.id,
        t.id AS teacher_id,
        t.teacher_id AS teacher_code,
        t.first_name,
        t.last_name,
        t.email_address AS email,
        t.primary_contact_number AS phone_number,
        t.gender,
        g.gender AS gender_name,
        t.picture,
        cm.class_name,
        sm.section_name,
        ta.attendance,
        ta.notes,
        ta.source,
        ta.check_in_time,
        ta.check_out_time,
        ta.check_out_source,
        ta.distance_m,
        ta.latitude,
        ta.longitude,
        ta.check_out_distance_m,
        ta.check_out_latitude,
        ta.check_out_longitude,
        CASE
          WHEN ta.check_in_time IS NOT NULL AND ta.check_out_time IS NOT NULL AND ta.check_out_time >= ta.check_in_time
          THEN TIMESTAMPDIFF(MINUTE, ta.check_in_time, ta.check_out_time)
          ELSE NULL
        END AS working_minutes
      ${baseFrom}
      ORDER BY t.id ASC
    `;

    const dataParams = [...joinParams, ...whereParams];
    const parsedLimit = Number(limit);
    const parsedPage = Number(page) || 1;
    if (parsedLimit > 0) {
      const offset = (parsedPage - 1) * parsedLimit;
      sql += ` LIMIT ? OFFSET ?`;
      dataParams.push(parsedLimit, offset);
    }

    const [rows] = await pool.query(sql, dataParams);
    return {
      teachers: rows || [],
      total,
      page: parsedPage,
      limit: parsedLimit > 0 ? parsedLimit : total,
      totalPages: parsedLimit > 0 ? Math.ceil(total / parsedLimit) || 1 : 1,
    };
  }

  /**
   * Batch Save / Upsert Teacher Attendance
   */
  static async saveTeacherAttendance(schoolId, { attendanceDate, attendanceRecords = [], branch_id = null, marked_by = null }) {
    const validDate = AttendanceModel.validateAttendanceDate(attendanceDate, 'teacher');
    const cleanBranch = AttendanceModel.cleanBranchId(branch_id);

    for (const record of attendanceRecords) {
      const teacherId = AttendanceModel.decodeNumericId(record.teacher_id);
      if (!teacherId) continue;
      const attendance = record.attendance !== undefined ? Number(record.attendance) : 1;
      const notes = record.notes || '';

      // Strictly verify teacher exists in this school (& branch when scoped)
      let tmSql = `SELECT id, branch_id FROM teacher_master WHERE id = ? AND school_id = ? AND status != 4`;
      const tmParams = [teacherId, schoolId];
      if (cleanBranch) {
        tmSql += ` AND branch_id = ?`;
        tmParams.push(cleanBranch);
      }
      const [tmRows] = await pool.query(`${tmSql} LIMIT 1`, tmParams);
      if (!tmRows || tmRows.length === 0) {
        continue;
      }
      const recBranchId = tmRows[0].branch_id ? Number(tmRows[0].branch_id) : cleanBranch;

      let existSql = `SELECT id, attendance, notes, status FROM teacher_attendance WHERE teacher_id = ? AND date = ? AND school_id = ?`;
      const existParams = [teacherId, validDate, schoolId];
      if (recBranchId) {
        existSql += ` AND branch_id = ?`;
        existParams.push(recBranchId);
      }
      const [existing] = await pool.query(existSql, existParams);

      if (existing && existing.length > 0) {
        const prev = existing[0];
        // Only flag as an admin override when something actually changed,
        // so batch-saving the roster does not overwrite Teacher App check-ins' source.
        const changed =
          Number(prev.attendance) !== attendance || String(prev.notes || '') !== String(notes) || Number(prev.status) !== 1;
        if (changed) {
          let updSql = `UPDATE teacher_attendance SET attendance = ?, notes = ?, status = 1, branch_id = COALESCE(?, branch_id), source = 'admin', marked_by = ? WHERE id = ? AND school_id = ?`;
          const updParams = [attendance, notes, recBranchId, marked_by, prev.id, schoolId];
          if (cleanBranch) {
            updSql += ` AND branch_id = ?`;
            updParams.push(cleanBranch);
          }
          await pool.query(updSql, updParams);
        }
      } else {
        await pool.query(
          `INSERT INTO teacher_attendance (school_id, branch_id, teacher_id, attendance, notes, date, status, source, marked_by)
           VALUES (?, ?, ?, ?, ?, ?, 1, 'admin', ?)`,
          [schoolId, recBranchId, teacherId, attendance, notes, validDate, marked_by]
        );
      }
    }
    return true;
  }

  /* =========================================================================
   * 3. STAFF ATTENDANCE
   * ========================================================================= */

  /**
   * Get Staff Attendance Log list for a specific date
   */
  static async getStaffAttendanceList(schoolId, { date, branch_id = null, page = 1, limit = 10, search = '' }) {
    const formattedDate = String(date || '').split('T')[0].trim();
    const joinConditions = [
      `uma.user_master_id = u.id`,
      `(uma.date = ? OR DATE(uma.date) = ?)`,
      `uma.status = 1`,
      `uma.attendance IS NOT NULL`,
    ];
    const joinParams = [formattedDate, formattedDate];

    const whereConditions = [
      `u.school_id = ?`,
      `u.status = 1`,
    ];
    const whereParams = [schoolId];

    const cleanBranch = AttendanceModel.cleanBranchId(branch_id);
    if (cleanBranch) {
      whereConditions.push(`u.branch_id = ?`);
      whereParams.push(cleanBranch);
    }

    if (search) {
      whereConditions.push(
        `(u.first_name LIKE ? OR u.last_name LIKE ? OR u.email LIKE ? OR u.phone LIKE ? OR r.role_name LIKE ? OR CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, '')) LIKE ?)`
      );
      const searchWildcard = `%${search}%`;
      whereParams.push(searchWildcard, searchWildcard, searchWildcard, searchWildcard, searchWildcard, searchWildcard);
    }

    const baseFrom = `
      FROM user_master u
      INNER JOIN user_master_attendance uma ON (${joinConditions.join(' AND ')})
      LEFT JOIN role_master r ON u.role = r.id
      LEFT JOIN gender_master g ON g.id = u.gender
      WHERE ${whereConditions.join(' AND ')}
    `;

    const countParams = [...joinParams, ...whereParams];
    const countSql = `SELECT COUNT(DISTINCT u.id) AS total ${baseFrom}`;
    const [countRows] = await pool.query(countSql, countParams);
    const total = countRows[0]?.total || 0;

    let sql = `
      SELECT 
        u.id AS user_id,
        u.first_name,
        u.last_name,
        CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, '')) AS full_name,
        u.email,
        u.phone,
        u.gender,
        g.gender AS gender_name,
        u.picture,
        CASE 
          WHEN u.admin_type = 1 THEN 'Super Admin'
          ELSE r.role_name
        END AS role_name,
        uma.id AS attendance_id,
        uma.attendance,
        CASE 
          WHEN uma.attendance = 1 THEN 'Present'
          WHEN uma.attendance = 2 THEN 'Late'
          WHEN uma.attendance = 0 THEN 'Absent'
          WHEN uma.attendance = 3 THEN 'Halfday'
          ELSE 'Not Marked'
        END AS attendance_status_label,
        uma.notes,
        uma.date AS attendance_date,
        uma.source,
        uma.check_in_time,
        uma.check_out_time,
        uma.check_out_source,
        CASE
          WHEN uma.check_in_time IS NOT NULL AND uma.check_out_time IS NOT NULL AND uma.check_out_time >= uma.check_in_time
          THEN TIMESTAMPDIFF(MINUTE, uma.check_in_time, uma.check_out_time)
          ELSE NULL
        END AS working_minutes
      ${baseFrom}
      ORDER BY u.id ASC
    `;

    const dataParams = [...joinParams, ...whereParams];
    const parsedLimit = Number(limit);
    const parsedPage = Number(page) || 1;
    if (parsedLimit > 0) {
      const offset = (parsedPage - 1) * parsedLimit;
      sql += ` LIMIT ? OFFSET ?`;
      dataParams.push(parsedLimit, offset);
    }

    const [rows] = await pool.query(sql, dataParams);
    return {
      staffs: rows || [],
      total,
      page: parsedPage,
      limit: parsedLimit > 0 ? parsedLimit : total,
      totalPages: parsedLimit > 0 ? Math.ceil(total / parsedLimit) || 1 : 1,
    };
  }

  /**
   * Get Staff roster ready to mark attendance for a specific date
   */
  static async getStaffForAttendance(schoolId, { date, branch_id = null, page = 1, limit = 10, search = '' }) {
    const formattedDate = String(date || '').split('T')[0].trim();
    const joinConditions = [
      `uma.user_master_id = u.id`,
      `(uma.date = ? OR DATE(uma.date) = ?)`,
      `uma.status = 1`,
    ];
    const joinParams = [formattedDate, formattedDate];

    const whereConditions = [
      `u.school_id = ?`,
      `u.status = 1`,
    ];
    const whereParams = [schoolId];

    const cleanBranch = AttendanceModel.cleanBranchId(branch_id);
    if (cleanBranch) {
      whereConditions.push(`u.branch_id = ?`);
      whereParams.push(cleanBranch);
    }

    if (search) {
      whereConditions.push(
        `(u.first_name LIKE ? OR u.last_name LIKE ? OR u.email LIKE ? OR u.phone LIKE ? OR r.role_name LIKE ? OR CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, '')) LIKE ?)`
      );
      const searchWildcard = `%${search}%`;
      whereParams.push(searchWildcard, searchWildcard, searchWildcard, searchWildcard, searchWildcard, searchWildcard);
    }

    const baseFrom = `
      FROM user_master u
      LEFT JOIN role_master r ON u.role = r.id
      LEFT JOIN gender_master g ON g.id = u.gender
      LEFT JOIN user_master_attendance uma ON (${joinConditions.join(' AND ')})
      WHERE ${whereConditions.join(' AND ')}
    `;

    const countParams = [...joinParams, ...whereParams];
    const countSql = `SELECT COUNT(DISTINCT u.id) AS total ${baseFrom}`;
    const [countRows] = await pool.query(countSql, countParams);
    const total = countRows[0]?.total || 0;

    let sql = `
      SELECT 
        u.id,
        u.id AS user_id,
        u.first_name,
        u.last_name,
        u.email,
        u.phone,
        u.gender,
        g.gender AS gender_name,
        u.picture,
        CASE 
          WHEN u.admin_type = 1 THEN 'Super Admin'
          ELSE r.role_name
        END AS role_name,
        uma.attendance,
        uma.notes,
        uma.source,
        uma.check_in_time,
        uma.check_out_time,
        uma.check_out_source,
        CASE
          WHEN uma.check_in_time IS NOT NULL AND uma.check_out_time IS NOT NULL AND uma.check_out_time >= uma.check_in_time
          THEN TIMESTAMPDIFF(MINUTE, uma.check_in_time, uma.check_out_time)
          ELSE NULL
        END AS working_minutes
      ${baseFrom}
      ORDER BY u.id ASC
    `;

    const dataParams = [...joinParams, ...whereParams];
    const parsedLimit = Number(limit);
    const parsedPage = Number(page) || 1;
    if (parsedLimit > 0) {
      const offset = (parsedPage - 1) * parsedLimit;
      sql += ` LIMIT ? OFFSET ?`;
      dataParams.push(parsedLimit, offset);
    }

    const [rows] = await pool.query(sql, dataParams);
    return {
      staffs: rows || [],
      total,
      page: parsedPage,
      limit: parsedLimit > 0 ? parsedLimit : total,
      totalPages: parsedLimit > 0 ? Math.ceil(total / parsedLimit) || 1 : 1,
    };
  }

  /**
   * Batch Save / Upsert Staff Attendance
   */
  static async saveStaffAttendance(schoolId, { attendanceDate, attendanceRecords = [], branch_id = null }) {
    const validDate = AttendanceModel.validateAttendanceDate(attendanceDate, 'staff');
    const cleanBranch = AttendanceModel.cleanBranchId(branch_id);

    for (const record of attendanceRecords) {
      const userId = AttendanceModel.decodeNumericId(record.user_id);
      if (!userId) continue;
      const attendance = record.attendance !== undefined ? Number(record.attendance) : 1;
      const notes = record.notes || '';

      // Strictly verify staff user exists in this school (& branch when scoped)
      let umSql = `SELECT id, branch_id FROM user_master WHERE id = ? AND school_id = ? AND status != 4`;
      const umParams = [userId, schoolId];
      if (cleanBranch) {
        umSql += ` AND branch_id = ?`;
        umParams.push(cleanBranch);
      }
      const [umRows] = await pool.query(`${umSql} LIMIT 1`, umParams);
      if (!umRows || umRows.length === 0) {
        continue;
      }
      const recBranchId = umRows[0].branch_id ? Number(umRows[0].branch_id) : cleanBranch;

      let existSql = `SELECT id, attendance, notes, source FROM user_master_attendance WHERE user_master_id = ? AND date = ? AND school_id = ?`;
      const existParams = [userId, validDate, schoolId];
      if (recBranchId) {
        existSql += ` AND branch_id = ?`;
        existParams.push(recBranchId);
      }
      const [existing] = await pool.query(existSql, existParams);

      if (existing && existing.length > 0) {
        const prev = existing[0];
        const shouldSetAdminSource =
          String(prev.source || '').toLowerCase() === 'system' ||
          Number(prev.attendance) !== attendance ||
          String(prev.notes || '') !== String(notes);
        let updSql = `UPDATE user_master_attendance
           SET attendance = ?, notes = ?, status = 1,
               source = ${shouldSetAdminSource ? "'admin'" : 'source'},
               branch_id = COALESCE(?, branch_id)
           WHERE id = ? AND school_id = ?`;
        const updParams = [attendance, notes, recBranchId, prev.id, schoolId];
        if (cleanBranch) {
          updSql += ` AND branch_id = ?`;
          updParams.push(cleanBranch);
        }
        await pool.query(updSql, updParams);
      } else {
        await pool.query(
          `INSERT INTO user_master_attendance (school_id, branch_id, user_master_id, attendance, notes, date, status, source)
           VALUES (?, ?, ?, ?, ?, ?, 1, 'admin')`,
          [schoolId, recBranchId, userId, attendance, notes, validDate]
        );
      }
    }
    return true;
  }

  /* =========================================================================
   * 4. QR CODE ATTENDANCE (1st Scan = Check-In, 2nd Scan = Check-Out)
   * ========================================================================= */

  static formatTime12h(hhmmss) {
    if (!hhmmss) return '';
    const [h, m] = String(hhmmss).split(':').map(Number);
    const suffix = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${suffix}`;
  }

  /**
   * Mark Attendance (Check-In & 2nd-Scan Check-Out) via Student ID Card QR Code.
   * mode: 'auto' (default: 1st scan check-in, 2nd scan check-out) | 'check_in' | 'check_out'
   * Multi-tenant: strictly scoped to schoolId.
   */
  static async markStudentAttendanceByQr(
    schoolId,
    { admission_number, teacherId = null, branchId = null, notes = '', mode = 'auto' }
  ) {
    const cleanAdmissionNo = String(admission_number || '').trim();
    if (!cleanAdmissionNo) {
      const err = new Error('Student admission number is required.');
      err.statusCode = 400;
      throw err;
    }

    const normalizedMode = ['check_in', 'check_out', 'auto'].includes(String(mode || 'auto').toLowerCase().trim())
      ? String(mode || 'auto').toLowerCase().trim()
      : 'auto';

    // 1. Find active student by admission_number scoped to this school (& branch when scoped)
    const cleanBranch = AttendanceModel.cleanBranchId(branchId);
    let stuSql = `SELECT 
         s.id,
         s.id AS student_id,
         s.school_id,
         s.branch_id,
         s.admission_number,
         s.roll_number,
         s.first_name,
         s.last_name,
         s.picture,
         s.gender,
         s.class AS class_id,
         cm.class_name,
         s.section AS section_id,
         sm.section_name,
         s.academic_year,
         s.status
       FROM student_master s
       LEFT JOIN class_master cm ON s.class = cm.id
       LEFT JOIN section_master sm ON s.section = sm.id
       WHERE (s.admission_number = ? OR TRIM(LOWER(s.admission_number)) = TRIM(LOWER(?)))
         AND s.school_id = ?
         AND s.status = 1`;
    const stuParams = [cleanAdmissionNo, cleanAdmissionNo, schoolId];
    if (cleanBranch) {
      stuSql += ` AND s.branch_id = ?`;
      stuParams.push(cleanBranch);
    }
    stuSql += ` LIMIT 1`;
    const [students] = await pool.query(stuSql, stuParams);

    if (!students || students.length === 0) {
      const err = new Error(
        cleanBranch
          ? `Student with Admission No "${cleanAdmissionNo}" was not found in this campus branch.`
          : `Student with Admission No "${cleanAdmissionNo}" was not found in this institution.`
      );
      err.statusCode = 404;
      throw err;
    }

    const student = students[0];
    const targetBranchId = student.branch_id ? Number(student.branch_id) : cleanBranch;
    const now = nowInTz();
    const todayStr = now.dateStr;
    const timeStr = AttendanceModel.formatTime12h(now.timeStr);

    const scanNote = notes && String(notes).trim()
      ? String(notes).trim()
      : `Scanned via QR Code at ${timeStr}`;

    // 2. Check existing attendance record for today
    const [existing] = await pool.query(
      `SELECT id, attendance, notes, date, source, check_in_time, check_out_time, status
       FROM student_attendance 
       WHERE student_id = ? 
         AND (date = ? OR DATE(date) = ?) 
         AND school_id = ? 
       ORDER BY (status = 1) DESC, id DESC
       LIMIT 1`,
      [student.id, todayStr, todayStr, schoolId]
    );

    let isAlreadyMarked = false;
    let isCheckedOut = false;
    let action = 'checked_in';
    let scanType = 'check_in';
    let checkInIso = null;
    let checkOutIso = null;
    let workingMinutes = null;

    const rec = existing && existing.length > 0 ? existing[0] : null;
    const isActivePresent = Boolean(rec && Number(rec.status) === 1 && [1, 2, 3].includes(Number(rec.attendance)));

    if (isActivePresent) {
      checkInIso = toSchoolIso(rec.check_in_time);

      if (rec.check_out_time) {
        // 3rd+ scan -> already checked out today
        isAlreadyMarked = true;
        isCheckedOut = true;
        action = 'already_checked_out';
        scanType = 'none';
        checkOutIso = toSchoolIso(rec.check_out_time);
        workingMinutes = rec.check_in_time ? diffMinutes(rec.check_in_time, rec.check_out_time) : null;
      } else if (normalizedMode === 'check_in') {
        // Scanner locked to Check-In only -> do not check out
        isAlreadyMarked = true;
        isCheckedOut = false;
        action = 'already_marked';
        scanType = 'none';
      } else {
        // 2nd scan ('auto' or 'check_out') -> atomically record Check-Out
        const [updateRes] = await pool.query(
          `UPDATE student_attendance
           SET check_out_time = ?,
               check_out_source = 'qr',
               check_out_marked_by = ?
           WHERE id = ? AND status = 1 AND check_out_time IS NULL`,
          [now.dateTimeStr, teacherId || null, rec.id]
        );

        if (Number(updateRes?.affectedRows || 0) === 0) {
          isAlreadyMarked = true;
          isCheckedOut = true;
          action = 'already_checked_out';
          scanType = 'none';
        } else {
          isAlreadyMarked = false;
          isCheckedOut = true;
          action = 'checked_out';
          scanType = 'check_out';
          checkOutIso = now.iso;
          workingMinutes = rec.check_in_time ? diffMinutes(rec.check_in_time, now.dateTimeStr) : null;
        }
      }
    } else if (normalizedMode === 'check_out') {
      // Scanner locked to Check-Out only -> student has not checked in yet
      isAlreadyMarked = false;
      isCheckedOut = false;
      action = 'not_checked_in';
      scanType = 'none';
    } else if (rec) {
      // Existing row was Absent (0) or inactive -> Upgrade to Present Check-In
      await pool.query(
        `UPDATE student_attendance 
         SET attendance = 1, 
             notes = ?, 
             status = 1,
             source = 'qr',
             check_in_time = ?,
             marked_by = ?,
             check_out_time = NULL,
             check_out_source = NULL,
             check_out_marked_by = NULL,
             branch_id = COALESCE(?, branch_id), 
             academic_year = COALESCE(?, academic_year)
         WHERE id = ?`,
        [scanNote, now.dateTimeStr, teacherId || null, targetBranchId, student.academic_year, rec.id]
      );
      action = 'checked_in';
      scanType = 'check_in';
      checkInIso = now.iso;
    } else {
      // 3. Insert new attendance check-in record
      await pool.query(
        `INSERT INTO student_attendance 
          (school_id, branch_id, student_id, attendance, academic_year, notes, date, status, source, check_in_time, marked_by)
         VALUES (?, ?, ?, 1, ?, ?, ?, 1, 'qr', ?, ?)`,
        [
          schoolId,
          targetBranchId,
          student.id,
          student.academic_year || null,
          scanNote,
          todayStr,
          now.dateTimeStr,
          teacherId || null,
        ]
      );
      action = 'checked_in';
      scanType = 'check_in';
      checkInIso = now.iso;
    }

    return {
      student: {
        id: student.id,
        admission_number: student.admission_number,
        roll_number: student.roll_number,
        full_name: `${student.first_name || ''} ${student.last_name || ''}`.trim(),
        first_name: student.first_name,
        last_name: student.last_name,
        class_id: student.class_id,
        class_name: student.class_name || 'N/A',
        section_id: student.section_id,
        section_name: student.section_name || 'N/A',
        picture: student.picture,
        gender: student.gender,
        school_id: student.school_id,
        branch_id: targetBranchId,
        academic_year: student.academic_year,
      },
      attendance: {
        date: todayStr,
        time: timeStr,
        status: action === 'not_checked_in' ? 0 : 1,
        status_text: action === 'not_checked_in' ? 'Not Checked In' : 'Present',
        action,
        scan_type: scanType,
        mode: normalizedMode,
        is_already_marked: isAlreadyMarked,
        is_checked_out: isCheckedOut,
        check_in_time: checkInIso,
        check_out_time: checkOutIso,
        working_minutes: workingMinutes,
      },
    };
  }

  /* =========================================================================
   * 5. MANUAL CHECK-OUT (Admin & Teacher — Single & Bulk + Parent Push Alerts)
   * ========================================================================= */

  static async notifyParentsOnStudentCheckOut(schoolId, branchId, entries = []) {
    try {
      if (!Array.isArray(entries) || entries.length === 0) {
        return { pushSent: false, notifiedParentsCount: 0, totalDevicesSent: 0 };
      }

      const PushNotificationService = require('../services/pushNotification.service');
      const { getIO, getUserRoom } = require('../services/socket.service');

      const studentIds = [...new Set(entries.map((e) => Number(e.student_id)).filter((id) => id > 0))];
      if (studentIds.length === 0) {
        return { pushSent: false, notifiedParentsCount: 0, totalDevicesSent: 0 };
      }

      const [rows] = await pool.query(
        `
        SELECT
          s.id AS student_id,
          s.first_name,
          s.last_name,
          s.branch_id,
          sp.father_id,
          sp.mother_id,
          sp.guardian_id
        FROM student_master s
        LEFT JOIN student_to_parent sp
          ON sp.student_id = s.id AND sp.school_id = s.school_id AND sp.status = 1
        WHERE s.school_id = ? AND s.status = 1 AND s.id IN (${studentIds.map(() => '?').join(',')})
        `,
        [schoolId, ...studentIds]
      );

      if (!rows || rows.length === 0) {
        return { pushSent: false, notifiedParentsCount: 0, totalDevicesSent: 0 };
      }

      const studentMap = new Map();
      for (const r of rows) {
        const sid = Number(r.student_id);
        if (!studentMap.has(sid)) {
          const fullName = `${r.first_name || ''} ${r.last_name || ''}`.trim() || 'Student';
          studentMap.set(sid, {
            id: sid,
            name: fullName,
            branch_id: r.branch_id ? Number(r.branch_id) : (branchId ? Number(branchId) : null),
            parentIds: new Set(),
          });
        }
        const info = studentMap.get(sid);
        if (r.father_id) info.parentIds.add(Number(r.father_id));
        if (r.mother_id) info.parentIds.add(Number(r.mother_id));
        if (r.guardian_id) info.parentIds.add(Number(r.guardian_id));
      }

      let io = null;
      try {
        io = getIO();
      } catch (_) {
        io = null;
      }

      let totalDevicesSent = 0;
      const notifiedParentSet = new Set();

      for (const entry of entries) {
        const sid = Number(entry.student_id);
        const sInfo = studentMap.get(sid);
        if (!sInfo || sInfo.parentIds.size === 0) continue;

        const dateStr = String(entry.date || '').split('T')[0];
        const rawTimePart = String(entry.check_out_time || '').includes(' ')
          ? String(entry.check_out_time).split(' ')[1]
          : String(entry.check_out_time || '');
        const formattedTime = AttendanceModel.formatTime12h(rawTimePart) || rawTimePart || 'now';

        const title = `Student Checked Out: ${sInfo.name}`;
        const body = `${sInfo.name} checked out at ${formattedTime} on ${dateStr}.`;
        const parentList = Array.from(sInfo.parentIds);
        const recipients = parentList.map((pid) => ({ id: pid, role: 'parent' }));
        const eventKey = `attendance_checkout_${dateStr}_${sid}_${Date.now()}`;

        const pushPayload = {
          type: 'attendance',
          category: 'attendance',
          action: 'check_out',
          eventKey,
          student_id: String(sid),
          date: dateStr,
          check_out_time: entry.check_out_iso || entry.check_out_time || '',
          url: '/parent/attendance',
        };

        const pushRes = await PushNotificationService.sendToTargetedRecipients({
          recipients,
          school_id: schoolId,
          branch_id: sInfo.branch_id,
          title,
          body,
          data: pushPayload,
          category: 'attendance',
        });

        totalDevicesSent += Number(pushRes?.sentCount || 0);

        if (io) {
          const socketPayload = {
            id: eventKey,
            eventKey,
            type: 'attendance',
            category: 'attendance',
            action: 'check_out',
            title,
            message: body,
            student_id: sid,
            student_name: sInfo.name,
            date: dateStr,
            check_out_time: entry.check_out_iso || entry.check_out_time || null,
            url: '/parent/attendance',
          };
          for (const pid of parentList) {
            notifiedParentSet.add(pid);
            const parentRoom = getUserRoom(schoolId, 'parent', pid);
            io.to(parentRoom).emit('student_attendance_checkout', socketPayload);
          }
        } else {
          for (const pid of parentList) {
            notifiedParentSet.add(pid);
          }
        }
      }

      return {
        pushSent: notifiedParentSet.size > 0 || totalDevicesSent > 0,
        notifiedParentsCount: notifiedParentSet.size,
        totalDevicesSent,
      };
    } catch (err) {
      console.error('[Student Check-Out Parent Push Notification Error]:', err.message);
      return { pushSent: false, notifiedParentsCount: 0, totalDevicesSent: 0 };
    }
  }

  static resolveManualCheckOutDateTime(date, checkOutTime = null) {
    const now = nowInTz();
    const dateStr = String(date || now.dateStr).split('T')[0].trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      const err = new Error('Valid attendance date (YYYY-MM-DD) is required.');
      err.statusCode = 400;
      throw err;
    }

    if (dateStr > now.dateStr) {
      const err = new Error('Future date check-out is not allowed.');
      err.statusCode = 400;
      throw err;
    }

    const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const ninetyDaysAgoStr = nowInTz(undefined, ninetyDaysAgo).dateStr;
    if (dateStr < ninetyDaysAgoStr) {
      const err = new Error('Attendance records older than 90 days cannot be modified.');
      err.statusCode = 400;
      throw err;
    }

    let checkOutDateTimeStr = null;
    if (checkOutTime === null || checkOutTime === undefined || String(checkOutTime).trim() === '') {
      if (dateStr !== now.dateStr) {
        const err = new Error('check_out_time (HH:mm) is required when recording check-out for a past date.');
        err.statusCode = 400;
        throw err;
      }
      checkOutDateTimeStr = now.dateTimeStr;
    } else {
      const raw = String(checkOutTime).trim();
      const timeOnly = normalizeTime(raw);
      if (timeOnly) {
        checkOutDateTimeStr = `${dateStr} ${timeOnly}`;
      } else {
        const full = toSchoolDateTimeStr(raw);
        if (!full || !full.startsWith(dateStr)) {
          const err = new Error('check_out_time must be a valid time (HH:mm) matching the attendance date.');
          err.statusCode = 400;
          throw err;
        }
        checkOutDateTimeStr = full;
      }
    }

    // Prevent future check-out time on today's date (2-minute tolerance for client/server clock drift)
    if (dateStr === now.dateStr && diffSeconds(now.dateTimeStr, checkOutDateTimeStr) > 120) {
      const err = new Error('Check-out time cannot be in the future.');
      err.statusCode = 400;
      throw err;
    }

    return { now, dateStr, checkOutDateTimeStr };
  }

  static async recordManualCheckOut(
    schoolId,
    {
      entityType,
      entityId,
      date,
      checkOutTime = null,
      markedBy = null,
      branchId = null,
      checkOutSource = 'admin',
      notes = null,
      allowOverwrite = true,
      notifyParents = true,
    }
  ) {
    const tableMeta = {
      student: { table: 'student_attendance', fkCol: 'student_id', label: 'student' },
      teacher: { table: 'teacher_attendance', fkCol: 'teacher_id', label: 'teacher' },
      staff: { table: 'user_master_attendance', fkCol: 'user_master_id', label: 'staff' },
    }[entityType];

    if (!tableMeta) {
      const err = new Error('Invalid entity type for check-out.');
      err.statusCode = 400;
      throw err;
    }

    const parsedEntityId = AttendanceModel.decodeNumericId(entityId);
    if (!parsedEntityId) {
      const err = new Error(`Valid ${tableMeta.label} ID is required.`);
      err.statusCode = 400;
      throw err;
    }

    const { dateStr, checkOutDateTimeStr } = AttendanceModel.resolveManualCheckOutDateTime(
      date,
      checkOutTime
    );

    const safeSource = ['admin', 'teacher', 'app', 'qr', 'machine'].includes(
      String(checkOutSource || '').toLowerCase()
    )
      ? String(checkOutSource).toLowerCase()
      : 'admin';

    const cleanBranch = AttendanceModel.cleanBranchId(branchId);
    const whereSql = cleanBranch
      ? `school_id = ? AND \`${tableMeta.fkCol}\` = ? AND (date = ? OR DATE(date) = ?) AND status = 1 AND branch_id = ?`
      : `school_id = ? AND \`${tableMeta.fkCol}\` = ? AND (date = ? OR DATE(date) = ?) AND status = 1`;
    const whereParams = cleanBranch
      ? [schoolId, parsedEntityId, dateStr, dateStr, cleanBranch]
      : [schoolId, parsedEntityId, dateStr, dateStr];

    const [rows] = await pool.query(
      `SELECT id, attendance, check_in_time, check_out_time, check_out_source, notes
       FROM \`${tableMeta.table}\`
       WHERE ${whereSql}
       ORDER BY id DESC
       LIMIT 1`,
      whereParams
    );

    if (!rows || rows.length === 0) {
      const err = new Error(`No attendance record found for this ${tableMeta.label} on ${dateStr}.`);
      err.statusCode = 404;
      throw err;
    }

    const existing = rows[0];
    if (Number(existing.attendance) === 0) {
      const err = new Error(`Cannot record check-out because this ${tableMeta.label} is marked Absent.`);
      err.statusCode = 400;
      throw err;
    }

    const checkInStr = toSchoolDateTimeStr(existing.check_in_time);

    if (!allowOverwrite && existing.check_out_time) {
      const existingOutStr = toSchoolDateTimeStr(existing.check_out_time);
      const existingMinutes = checkInStr && existingOutStr ? diffMinutes(checkInStr, existingOutStr) : null;
      return {
        id: existing.id,
        entity_type: entityType,
        entity_id: parsedEntityId,
        ...(entityType === 'student' ? { student_id: parsedEntityId } : {}),
        date: dateStr,
        check_in_time: toSchoolIso(existing.check_in_time),
        check_out_time: toSchoolIso(existing.check_out_time),
        check_out_source: existing.check_out_source || safeSource,
        working_minutes: existingMinutes,
        is_checked_out: true,
        already_checked_out: true,
      };
    }

    if (checkInStr && diffSeconds(checkInStr, checkOutDateTimeStr) < 0) {
      const err = new Error('Check-out time cannot be earlier than check-in time.');
      err.statusCode = 400;
      throw err;
    }

    const cleanNote = notes !== null && notes !== undefined && String(notes).trim() !== ''
      ? String(notes).trim()
      : null;

    if (cleanNote) {
      const updatedNotes = existing.notes
        ? `${String(existing.notes).trim()} | ${cleanNote}`
        : cleanNote;
      await pool.query(
        `UPDATE \`${tableMeta.table}\`
         SET check_out_time = ?,
             check_out_source = ?,
             check_out_marked_by = ?,
             notes = ?
         WHERE id = ?`,
        [checkOutDateTimeStr, safeSource, markedBy || null, updatedNotes, existing.id]
      );
    } else {
      await pool.query(
        `UPDATE \`${tableMeta.table}\`
         SET check_out_time = ?,
             check_out_source = ?,
             check_out_marked_by = ?
         WHERE id = ?`,
        [checkOutDateTimeStr, safeSource, markedBy || null, existing.id]
      );
    }

    const workingMinutes = checkInStr ? diffMinutes(checkInStr, checkOutDateTimeStr) : null;
    const checkOutIso = toSchoolIso(checkOutDateTimeStr);

    let notification = null;
    if (entityType === 'student' && notifyParents) {
      notification = await AttendanceModel.notifyParentsOnStudentCheckOut(schoolId, cleanBranch, [
        {
          student_id: parsedEntityId,
          date: dateStr,
          check_out_time: checkOutDateTimeStr,
          check_out_iso: checkOutIso,
        },
      ]);
    }

    return {
      id: existing.id,
      entity_type: entityType,
      entity_id: parsedEntityId,
      ...(entityType === 'student' ? { student_id: parsedEntityId } : {}),
      date: dateStr,
      check_in_time: toSchoolIso(existing.check_in_time),
      check_out_time: checkOutIso,
      check_out_source: safeSource,
      working_minutes: workingMinutes,
      is_checked_out: true,
      already_checked_out: false,
      ...(notification ? { notification } : {}),
    };
  }

  static async recordBulkManualCheckOut(
    schoolId,
    {
      entityType = 'student',
      studentIds = [],
      date,
      checkOutTime = null,
      markedBy = null,
      branchId = null,
      checkOutSource = 'admin',
      notes = null,
      allowOverwrite = false,
      notifyParents = true,
    }
  ) {
    if (entityType !== 'student') {
      const err = new Error('Bulk manual check-out is currently supported for students only.');
      err.statusCode = 400;
      throw err;
    }

    const rawIds = Array.isArray(studentIds) ? studentIds : [];
    const parsedIds = [
      ...new Set(rawIds.map((id) => AttendanceModel.decodeNumericId(id)).filter((n) => n > 0)),
    ];

    if (parsedIds.length === 0) {
      const err = new Error('At least one valid student ID is required for bulk check-out.');
      err.statusCode = 400;
      throw err;
    }

    if (parsedIds.length > 500) {
      const err = new Error('Bulk check-out is limited to at most 500 students per request.');
      err.statusCode = 400;
      throw err;
    }

    const { dateStr, checkOutDateTimeStr } = AttendanceModel.resolveManualCheckOutDateTime(
      date,
      checkOutTime
    );
    const checkOutIso = toSchoolIso(checkOutDateTimeStr);
    const safeSource = ['admin', 'teacher', 'app', 'qr', 'machine'].includes(
      String(checkOutSource || '').toLowerCase()
    )
      ? String(checkOutSource).toLowerCase()
      : 'admin';
    const cleanBranch = AttendanceModel.cleanBranchId(branchId);
    const cleanNote = notes !== null && notes !== undefined && String(notes).trim() !== ''
      ? String(notes).trim()
      : null;

    const placeholders = parsedIds.map(() => '?').join(',');
    const branchSql = cleanBranch ? ' AND branch_id = ?' : '';
    const queryParams = cleanBranch
      ? [schoolId, ...parsedIds, dateStr, dateStr, cleanBranch]
      : [schoolId, ...parsedIds, dateStr, dateStr];

    const [attRows] = await pool.query(
      `SELECT id, student_id, attendance, check_in_time, check_out_time, check_out_source, notes
       FROM student_attendance
       WHERE school_id = ? AND student_id IN (${placeholders})
         AND (date = ? OR DATE(date) = ?) AND status = 1${branchSql}
       ORDER BY id DESC`,
      queryParams
    );

    const latestByStudent = new Map();
    for (const row of attRows || []) {
      const sid = Number(row.student_id);
      if (!latestByStudent.has(sid)) {
        latestByStudent.set(sid, row);
      }
    }

    const summary = {
      total: parsedIds.length,
      checked_out: 0,
      skipped_already_checked_out: 0,
      skipped_absent: 0,
      not_found: 0,
      failed: 0,
    };
    const results = [];
    const newlyCheckedOutEntries = [];

    for (const sid of parsedIds) {
      const existing = latestByStudent.get(sid);
      if (!existing) {
        summary.not_found += 1;
        results.push({
          student_id: sid,
          status: 'not_found',
          message: `No attendance record found on ${dateStr}.`,
        });
        continue;
      }

      if (Number(existing.attendance) === 0) {
        summary.skipped_absent += 1;
        results.push({
          student_id: sid,
          id: existing.id,
          status: 'skipped_absent',
          message: 'Student is marked Absent.',
        });
        continue;
      }

      const checkInStr = toSchoolDateTimeStr(existing.check_in_time);
      if (!allowOverwrite && existing.check_out_time) {
        summary.skipped_already_checked_out += 1;
        results.push({
          student_id: sid,
          id: existing.id,
          status: 'skipped_already_checked_out',
          check_out_time: toSchoolIso(existing.check_out_time),
          message: 'Student is already checked out.',
        });
        continue;
      }

      if (checkInStr && diffSeconds(checkInStr, checkOutDateTimeStr) < 0) {
        summary.failed += 1;
        results.push({
          student_id: sid,
          id: existing.id,
          status: 'failed',
          message: 'Check-out time cannot be earlier than check-in time.',
        });
        continue;
      }

      if (cleanNote) {
        const updatedNotes = existing.notes
          ? `${String(existing.notes).trim()} | ${cleanNote}`
          : cleanNote;
        await pool.query(
          `UPDATE student_attendance
           SET check_out_time = ?,
               check_out_source = ?,
               check_out_marked_by = ?,
               notes = ?
           WHERE id = ?`,
          [checkOutDateTimeStr, safeSource, markedBy || null, updatedNotes, existing.id]
        );
      } else {
        await pool.query(
          `UPDATE student_attendance
           SET check_out_time = ?,
               check_out_source = ?,
               check_out_marked_by = ?
           WHERE id = ?`,
          [checkOutDateTimeStr, safeSource, markedBy || null, existing.id]
        );
      }

      const workingMinutes = checkInStr ? diffMinutes(checkInStr, checkOutDateTimeStr) : null;
      summary.checked_out += 1;
      newlyCheckedOutEntries.push({
        student_id: sid,
        date: dateStr,
        check_out_time: checkOutDateTimeStr,
        check_out_iso: checkOutIso,
      });
      results.push({
        student_id: sid,
        id: existing.id,
        status: 'checked_out',
        check_in_time: toSchoolIso(existing.check_in_time),
        check_out_time: checkOutIso,
        check_out_source: safeSource,
        working_minutes: workingMinutes,
        is_checked_out: true,
      });
    }

    let notification = { pushSent: false, notifiedParentsCount: 0, totalDevicesSent: 0 };
    if (notifyParents && newlyCheckedOutEntries.length > 0) {
      notification = await AttendanceModel.notifyParentsOnStudentCheckOut(
        schoolId,
        cleanBranch,
        newlyCheckedOutEntries
      );
    }

    return {
      date: dateStr,
      check_out_time: checkOutIso,
      check_out_source: safeSource,
      summary,
      results,
      notification,
    };
  }
}

module.exports = AttendanceModel;
