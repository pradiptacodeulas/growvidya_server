const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');

class ReportModel {
  /**
   * Fetches dropdown options (academic years, shifts, classes, sections) for reports
   */
  static async getFilterOptions(schoolId, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);

    // 1. Academic Years filtered by schoolId and branchId
    let yearQuery = `SELECT id, school_id, branch_id, academic_year, start_date, end_date, is_current, status
       FROM academic_year_master 
       WHERE school_id = ? AND (status = 1 OR status IS NULL) AND (status != 4 OR status IS NULL)`;
    const yearParams = [schoolId];
    if (cleanBranchId) {
      yearQuery += ` AND branch_id = ?`;
      yearParams.push(cleanBranchId);
    }
    yearQuery += ` ORDER BY is_current DESC, id ASC`;
    const [years] = await pool.query(yearQuery, yearParams);

    // 2. Shifts (strict branch isolation)
    let shiftQuery = `SELECT id, shift_name, start_time, end_time 
       FROM shift_master 
       WHERE school_id = ? AND status = 1`;
    const shiftParams = [schoolId];
    if (cleanBranchId) {
      shiftQuery += ` AND branch_id = ?`;
      shiftParams.push(cleanBranchId);
    }
    shiftQuery += ` ORDER BY id ASC`;
    const [shifts] = await pool.query(shiftQuery, shiftParams);

    // 3. Classes with Shift ID (strict branch isolation)
    let classQuery = `SELECT id, school_id, branch_id, shift_id, class_name, sort_order FROM class_master WHERE school_id = ? AND status = 1`;
    const classParams = [schoolId];
    if (cleanBranchId) {
      classQuery += ` AND branch_id = ?`;
      classParams.push(cleanBranchId);
    }
    classQuery += ` ORDER BY sort_order ASC, id ASC`;
    const [classes] = await pool.query(classQuery, classParams);

    // 4. Sections with Class ID (strict branch isolation)
    let secQuery = `SELECT id, school_id, branch_id, class_id, section_name, capacity FROM section_master WHERE school_id = ? AND status = 1`;
    const secParams = [schoolId];
    if (cleanBranchId) {
      secQuery += ` AND branch_id = ?`;
      secParams.push(cleanBranchId);
    }
    secQuery += ` ORDER BY sort_order ASC, id ASC`;
    const [sections] = await pool.query(secQuery, secParams);

    return {
      academicYears: years.map((y) => {
        let startY = null;
        let endY = null;
        if (y.start_date) {
          const match = String(y.start_date).match(/^(\d{4})/);
          if (match) startY = parseInt(match[1], 10);
        }
        if (y.end_date) {
          const match = String(y.end_date).match(/^(\d{4})/);
          if (match) endY = parseInt(match[1], 10);
        }
        if (!startY && y.academic_year) {
          const match = String(y.academic_year).match(/^(\d{4})/);
          if (match) startY = parseInt(match[1], 10);
        }
        const label = startY
          ? (endY && endY > startY ? `${startY} - ${endY}` : `${startY} - ${startY + 1}`)
          : (y.academic_year || String(y.id));

        return {
          id: y.id,
          school_id: y.school_id,
          branch_id: y.branch_id,
          label,
          academic_year: label,
          name: label,
          start_date: y.start_date,
          end_date: y.end_date,
          rawYear: y.academic_year,
          isCurrent: y.is_current === 1,
          is_current: y.is_current,
        };
      }),
      shifts: shifts.map((s) => ({
        id: s.id,
        shift_name: s.shift_name.trim(),
      })),
      classes: classes.map((c) => ({
        id: c.id,
        school_id: c.school_id,
        branch_id: c.branch_id,
        shift_id: c.shift_id,
        class_name: c.class_name,
      })),
      sections: sections.map((sec) => ({
        id: sec.id,
        school_id: sec.school_id,
        branch_id: sec.branch_id,
        class_id: sec.class_id,
        section_name: sec.section_name,
      })),
      promotionStatuses: [
        { value: '3', label: 'Promoted' },
        { value: '5', label: 'Graduated' },
      ],
    };
  }

  /**
   * Fetches unified Academic Report data (class roster + student profile + parent info)
   * with optional dynamic filters (academicYearId, shiftId, classId, sectionId, status, branchId, search).
   */
  static async getAcademicReport(
    schoolId,
    {
      academicYearId = '',
      shiftId = '',
      classId = '',
      sectionId = '',
      status = '',
      search = '',
      branchId = null,
      limit = 10,
      offset = 0,
    } = {}
  ) {
    const normalizedStatus = String(status || '').trim().toLowerCase();
    const hasSpecificScope = Boolean(
      (academicYearId && String(academicYearId).trim() && String(academicYearId).trim().toLowerCase() !== 'all') ||
        (classId && String(classId).trim() && String(classId).trim().toLowerCase() !== 'all') ||
        (sectionId && String(sectionId).trim() && String(sectionId).trim().toLowerCase() !== 'all')
    );

    let statusCondition = hasSpecificScope
      ? `s.status IN (1, 2, 3, 5)`
      : `s.status IN (1, 2, 5)`;
    let statusLabel = 'All';
    if (normalizedStatus === '1' || normalizedStatus === 'active') {
      statusCondition = `s.status = 1`;
      statusLabel = 'Active';
    } else if (normalizedStatus === '2' || normalizedStatus === '0' || normalizedStatus === 'inactive') {
      statusCondition = `s.status IN (0, 2)`;
      statusLabel = 'Inactive';
    } else if (normalizedStatus === '3' || normalizedStatus === 'promoted') {
      statusCondition = `s.status = 3`;
      statusLabel = 'Promoted';
    } else if (normalizedStatus === '5' || normalizedStatus === 'graduated') {
      statusCondition = `s.status = 5`;
      statusLabel = 'Graduated';
    }

    const cleanBranchId = DataScope.parseBranchId(branchId);
    const whereConditions = [`s.school_id = ?`, statusCondition];
    const queryParams = [schoolId];

    if (cleanBranchId) {
      whereConditions.push(`s.branch_id = ?`);
      queryParams.push(cleanBranchId);
    }

    if (academicYearId) {
      whereConditions.push(`(COALESCE(scl.academic_year, s.academic_year) = ? OR ay.academic_year = ?)`);
      queryParams.push(academicYearId, academicYearId);
    }

    if (shiftId) {
      whereConditions.push(`cm.shift_id = ?`);
      queryParams.push(shiftId);
    }

    if (classId) {
      whereConditions.push(`(COALESCE(scl.class_id, s.class) = ? OR cm.class_name = ?)`);
      queryParams.push(classId, classId);
    }

    if (sectionId) {
      whereConditions.push(`(COALESCE(scl.section_id, s.section) = ? OR sec.section_name = ?)`);
      queryParams.push(sectionId, sectionId);
    }

    if (search && String(search).trim()) {
      const searchParam = `%${String(search).trim()}%`;
      whereConditions.push(
        `(s.first_name LIKE ? OR s.last_name LIKE ? OR CONCAT(COALESCE(s.first_name, ''), ' ', COALESCE(s.last_name, '')) LIKE ? OR s.admission_number LIKE ? OR COALESCE(scl.roll_number, s.roll_number) LIKE ? OR s.primary_contact_number LIKE ? OR s.email_address LIKE ? OR p.first_name LIKE ? OR p.last_name LIKE ? OR CONCAT(COALESCE(p.first_name, ''), ' ', COALESCE(p.last_name, '')) LIKE ? OR p.phone LIKE ?)`
      );
      queryParams.push(
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam
      );
    }

    const whereClause = `WHERE ${whereConditions.join(' AND ')}`;
    const joinsClause = `
      FROM student_master s
      LEFT JOIN student_class scl ON s.id = scl.student_id AND scl.status = 1
      LEFT JOIN class_master cm ON cm.school_id = s.school_id
        AND (cm.id = COALESCE(scl.class_id, s.class) OR (cm.class_name = COALESCE(scl.class_id, s.class) AND cm.branch_id = s.branch_id))
      LEFT JOIN shift_master sh ON cm.shift_id = sh.id
      LEFT JOIN section_master sec ON sec.school_id = s.school_id
        AND (sec.id = COALESCE(scl.section_id, s.section) OR (sec.section_name = COALESCE(scl.section_id, s.section) AND sec.branch_id = s.branch_id))
      LEFT JOIN academic_year_master ay ON ay.school_id = s.school_id
        AND (ay.id = COALESCE(scl.academic_year, s.academic_year) OR (ay.academic_year = COALESCE(scl.academic_year, s.academic_year) AND ay.branch_id = s.branch_id))
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN student_to_parent stp ON s.id = stp.student_id
      LEFT JOIN parent_info p ON (stp.father_id = p.id OR stp.guardian_id = p.id)
    `;

    const safeLimit = Math.min(5000, Math.max(1, Number(limit) || 10));
    const safeOffset = Math.max(0, Number(offset) || 0);

    const sql = `
      SELECT
        s.id AS student_id,
        s.admission_number,
        s.admission_date,
        s.date_of_birth,
        s.first_name,
        s.last_name,
        TRIM(CONCAT(COALESCE(s.first_name, ''), ' ', COALESCE(s.last_name, ''))) AS full_name,
        s.picture,
        COALESCE(s.primary_contact_number, '') AS phone,
        COALESCE(s.email_address, '') AS email,
        g.gender AS gender,
        s.status,
        COALESCE(scl.roll_number, s.roll_number, '') AS roll_number,
        COALESCE(scl.academic_year, s.academic_year) AS academic_year_id,
        COALESCE(scl.class_id, cm.id, s.class) AS class_id,
        COALESCE(scl.section_id, sec.id, s.section) AS section_id,
        cm.class_name,
        cm.shift_id,
        sh.shift_name,
        sec.section_name,
        ay.academic_year,
        ay.start_date,
        ay.end_date,
        TRIM(CONCAT(COALESCE(p.first_name, ''), ' ', COALESCE(p.last_name, ''))) AS parent_name,
        COALESCE(p.phone, '') AS parent_phone
      ${joinsClause}
      ${whereClause}
      GROUP BY s.id
      ORDER BY cm.sort_order ASC, sec.sort_order ASC, COALESCE(scl.roll_number, s.roll_number) ASC, s.first_name ASC
      LIMIT ? OFFSET ?
    `;

    const countSql = `
      SELECT COUNT(DISTINCT s.id) AS total
      ${joinsClause}
      ${whereClause}
    `;

    const [students] = await pool.query(sql, [...queryParams, safeLimit, safeOffset]);
    const [countResult] = await pool.query(countSql, queryParams);
    const total = Number(countResult[0]?.total || 0);

    const summary = {
      academicYear: 'All',
      shift: 'All',
      className: 'All',
      sectionName: 'All',
      status: statusLabel,
      totalStudents: total,
    };

    if (academicYearId) {
      let ySql = `SELECT academic_year, start_date, end_date FROM academic_year_master WHERE id = ? AND school_id = ?`;
      const yParams = [academicYearId, schoolId];
      if (cleanBranchId) {
        ySql += ` AND branch_id = ?`;
        yParams.push(cleanBranchId);
      }
      const [yRow] = await pool.query(ySql, yParams);
      if (yRow.length > 0) {
        if (yRow[0].start_date && yRow[0].end_date) {
          const s = new Date(yRow[0].start_date).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
          const e = new Date(yRow[0].end_date).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
          summary.academicYear = `${s} - ${e}`;
        } else {
          summary.academicYear = yRow[0].academic_year;
        }
      }
    }

    if (shiftId) {
      let shSql = `SELECT shift_name FROM shift_master WHERE id = ? AND school_id = ?`;
      const shParams = [shiftId, schoolId];
      if (cleanBranchId) {
        shSql += ` AND branch_id = ?`;
        shParams.push(cleanBranchId);
      }
      const [shRow] = await pool.query(shSql, shParams);
      if (shRow.length > 0) {
        summary.shift = shRow[0].shift_name.trim();
      }
    }

    if (classId) {
      let cSql = `SELECT class_name FROM class_master WHERE id = ? AND school_id = ?`;
      const cParams = [classId, schoolId];
      if (cleanBranchId) {
        cSql += ` AND branch_id = ?`;
        cParams.push(cleanBranchId);
      }
      const [cRow] = await pool.query(cSql, cParams);
      if (cRow.length > 0) {
        summary.className = cRow[0].class_name;
      }
    }

    if (sectionId) {
      let secSql = `SELECT section_name FROM section_master WHERE id = ? AND school_id = ?`;
      const secParams = [sectionId, schoolId];
      if (cleanBranchId) {
        secSql += ` AND branch_id = ?`;
        secParams.push(cleanBranchId);
      }
      const [secRow] = await pool.query(secSql, secParams);
      if (secRow.length > 0) {
        summary.sectionName = secRow[0].section_name;
      }
    }

    return {
      students,
      total,
      summary,
    };
  }

  /**
   * Fetches Monthly Attendance Report for Students, Teachers, or Staff
   */
  static async getAttendanceReport(
    schoolId,
    {
      type = 'student',
      academicYearId = '',
      shiftId = '',
      classId = '',
      sectionId = '',
      month = new Date().getMonth() + 1,
      year = new Date().getFullYear(),
      search = '',
      branchId = null,
      limit = 10,
      offset = 0,
    }
  ) {
    const numMonth = Number(month) || new Date().getMonth() + 1;
    const numYear = Number(year) || new Date().getFullYear();
    const daysInMonth = new Date(numYear, numMonth, 0).getDate();
    const startDate = `${numYear}-${String(numMonth).padStart(2, '0')}-01`;
    const endDate = `${numYear}-${String(numMonth).padStart(2, '0')}-${daysInMonth}`;

    const startDateTime = `${startDate} 00:00:00`;
    const endDateTime = `${endDate} 23:59:59`;

    // Days metadata for the month header
    const daysMeta = [];
    const dayNames = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
    for (let d = 1; d <= daysInMonth; d++) {
      const dateObj = new Date(numYear, numMonth - 1, d);
      daysMeta.push({
        dayNumber: d,
        dayString: String(d).padStart(2, '0'),
        dayOfWeek: dayNames[dateObj.getDay()],
        fullDate: `${numYear}-${String(numMonth).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      });
    }

    const cleanBranchId = DataScope.parseBranchId(branchId);
    let entities = [];
    let total = 0;

    if (type === 'teacher') {
      // 1. Teachers (include active and inactive teachers so historical attendance reports remain visible)
      let whereConditions = [`t.school_id = ?`, `t.status != 4`];
      let queryParams = [schoolId];

      if (cleanBranchId) {
        whereConditions.push(`t.branch_id = ?`);
        queryParams.push(cleanBranchId);
      }

      if (search) {
        const searchParam = `%${String(search).trim()}%`;
        whereConditions.push(
          `(t.first_name LIKE ? OR t.last_name LIKE ? OR CONCAT(t.first_name, ' ', t.last_name) LIKE ? OR t.primary_contact_number LIKE ? OR t.teacher_id LIKE ?)`
        );
        queryParams.push(searchParam, searchParam, searchParam, searchParam, searchParam);
      }

      const whereClause = `WHERE ${whereConditions.join(' AND ')}`;
      const sql = `
        SELECT 
          t.id AS entity_id,
          t.first_name,
          t.last_name,
          CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, '')) AS full_name,
          t.picture,
          COALESCE(t.primary_contact_number, '') AS phone,
          COALESCE(t.email_address, '') AS email,
          t.teacher_id,
          t.status
        FROM teacher_master t
        ${whereClause}
        ORDER BY t.first_name ASC
        LIMIT ? OFFSET ?
      `;

      const countSql = `SELECT COUNT(*) AS total FROM teacher_master t ${whereClause}`;
      const [rows] = await pool.query(sql, [...queryParams, Number(limit), Number(offset)]);
      const [cRows] = await pool.query(countSql, queryParams);
      total = cRows[0]?.total || 0;

      // Fetch attendance records for these teachers in the month
      if (rows.length > 0) {
        const teacherIds = rows.map((r) => r.entity_id);
        const placeholders = teacherIds.map(() => '?').join(',');
        let tAttSql = `SELECT teacher_id AS entity_id, attendance, DAY(date) AS day_num 
           FROM teacher_attendance 
           WHERE school_id = ? AND teacher_id IN (${placeholders}) AND date BETWEEN ? AND ? AND (status != 4 OR status IS NULL)`;
        const tAttParams = [schoolId, ...teacherIds, startDateTime, endDateTime];
        if (cleanBranchId) {
          tAttSql += ` AND branch_id = ?`;
          tAttParams.push(cleanBranchId);
        }
        const [attRecords] = await pool.query(tAttSql, tAttParams);

        const attMap = {};
        for (const rec of attRecords) {
          if (!attMap[rec.entity_id]) attMap[rec.entity_id] = {};
          attMap[rec.entity_id][rec.day_num] = rec.attendance;
        }

        entities = rows.map((teacher) => {
          const tAtt = attMap[teacher.entity_id] || {};
          let p = 0, l = 0, a = 0, h = 0, f = 0;
          const days = {};

          for (let d = 1; d <= daysInMonth; d++) {
            const rawVal = tAtt[d];
            let status = '-';
            if (rawVal === 1 || rawVal === '1') {
              status = 'P';
              p++;
            } else if (rawVal === 2 || rawVal === '2') {
              status = 'L';
              l++;
            } else if (rawVal === 0 || rawVal === '0') {
              status = 'A';
              a++;
            } else if (rawVal === 3 || rawVal === '3') {
              status = 'H';
              h++;
            } else if (rawVal === 4 || rawVal === '4' || rawVal === 5 || rawVal === '5') {
              status = 'F';
              f++;
            }
            days[d] = status;
          }

          const recordedDays = p + l + a + h + f;
          const percentage = recordedDays > 0 ? Math.round(((p + l * 0.5 + h * 0.5) / recordedDays) * 100) : 0;

          return {
            id: teacher.entity_id,
            name: teacher.full_name,
            picture: teacher.picture,
            phone: teacher.phone,
            email: teacher.email,
            status: teacher.status,
            p,
            l,
            a,
            h,
            f,
            percentage,
            days,
          };
        });
      }
    } else if (type === 'user' || type === 'staff') {
      // 2. Staff / Users
      let whereConditions = [`u.school_id = ?`, `u.status = 1`];
      let queryParams = [schoolId];

      if (cleanBranchId) {
        whereConditions.push(`u.branch_id = ?`);
        queryParams.push(cleanBranchId);
      }

      if (search) {
        const searchParam = `%${String(search).trim()}%`;
        whereConditions.push(`(u.first_name LIKE ? OR u.last_name LIKE ? OR CONCAT(u.first_name, ' ', u.last_name) LIKE ? OR u.phone LIKE ?)`);
        queryParams.push(searchParam, searchParam, searchParam, searchParam);
      }

      const whereClause = `WHERE ${whereConditions.join(' AND ')}`;
      const sql = `
        SELECT 
          u.id AS entity_id,
          u.first_name,
          u.last_name,
          CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')) AS full_name,
          u.picture,
          u.phone,
          u.email,
          u.status
        FROM user_master u
        ${whereClause}
        ORDER BY u.first_name ASC
        LIMIT ? OFFSET ?
      `;

      const countSql = `SELECT COUNT(*) AS total FROM user_master u ${whereClause}`;
      const [rows] = await pool.query(sql, [...queryParams, Number(limit), Number(offset)]);
      const [cRows] = await pool.query(countSql, queryParams);
      total = cRows[0]?.total || 0;

      // Fetch attendance records for staff
      if (rows.length > 0) {
        const userIds = rows.map((r) => r.entity_id);
        const placeholders = userIds.map(() => '?').join(',');
        let uAttSql = `SELECT user_master_id AS entity_id, attendance, DAY(date) AS day_num 
           FROM user_master_attendance 
           WHERE school_id = ? AND user_master_id IN (${placeholders}) AND date BETWEEN ? AND ?`;
        const uAttParams = [schoolId, ...userIds, startDateTime, endDateTime];
        if (cleanBranchId) {
          uAttSql += ` AND branch_id = ?`;
          uAttParams.push(cleanBranchId);
        }
        const [attRecords] = await pool.query(uAttSql, uAttParams);

        const attMap = {};
        for (const rec of attRecords) {
          if (!attMap[rec.entity_id]) attMap[rec.entity_id] = {};
          attMap[rec.entity_id][rec.day_num] = rec.attendance;
        }

        entities = rows.map((staff) => {
          const sAtt = attMap[staff.entity_id] || {};
          let p = 0, l = 0, a = 0, h = 0, f = 0;
          const days = {};

          for (let d = 1; d <= daysInMonth; d++) {
            const rawVal = sAtt[d];
            let status = '-';
            if (rawVal === 1 || rawVal === '1') {
              status = 'P';
              p++;
            } else if (rawVal === 2 || rawVal === '2') {
              status = 'L';
              l++;
            } else if (rawVal === 0 || rawVal === '0') {
              status = 'A';
              a++;
            } else if (rawVal === 3 || rawVal === '3') {
              status = 'H';
              h++;
            } else if (rawVal === 4 || rawVal === '4' || rawVal === 5 || rawVal === '5') {
              status = 'F';
              f++;
            }
            days[d] = status;
          }

          const recordedDays = p + l + a + h + f;
          const percentage = recordedDays > 0 ? Math.round(((p + l * 0.5 + h * 0.5) / recordedDays) * 100) : 0;

          return {
            id: staff.entity_id,
            name: staff.full_name,
            picture: staff.picture,
            phone: staff.phone,
            email: staff.email,
            status: staff.status,
            p,
            l,
            a,
            h,
            f,
            percentage,
            days,
          };
        });
      }
    } else {
      // 3. Students (default)
      let whereConditions = [`s.school_id = ?`, academicYearId ? `s.status IN (1, 2)` : `s.status = 1`];
      let queryParams = [schoolId];

      if (cleanBranchId) {
        whereConditions.push(`s.branch_id = ?`);
        queryParams.push(cleanBranchId);
      }

      if (academicYearId) {
        whereConditions.push(`(COALESCE(scl.academic_year, s.academic_year) = ? OR ay.academic_year = ?)`);
        queryParams.push(academicYearId, academicYearId);
      }

      if (shiftId) {
        whereConditions.push(`cm.shift_id = ?`);
        queryParams.push(shiftId);
      }

      if (classId) {
        whereConditions.push(`(COALESCE(scl.class_id, s.class) = ? OR cm.class_name = ?)`);
        queryParams.push(classId, classId);
      }

      if (sectionId) {
        whereConditions.push(`(COALESCE(scl.section_id, s.section) = ? OR sec.section_name = ?)`);
        queryParams.push(sectionId, sectionId);
      }

      if (search) {
        const searchParam = `%${String(search).trim()}%`;
        whereConditions.push(`(s.first_name LIKE ? OR s.last_name LIKE ? OR CONCAT(s.first_name, ' ', s.last_name) LIKE ? OR s.admission_number LIKE ? OR COALESCE(scl.roll_number, s.roll_number) LIKE ?)`);
        queryParams.push(searchParam, searchParam, searchParam, searchParam, searchParam);
      }

      const whereClause = `WHERE ${whereConditions.join(' AND ')}`;
      const studentAttJoins = `
        FROM student_master s
        LEFT JOIN student_class scl ON s.id = scl.student_id AND scl.status = 1
        LEFT JOIN class_master cm ON cm.school_id = s.school_id
          AND (cm.id = COALESCE(scl.class_id, s.class) OR (cm.class_name = COALESCE(scl.class_id, s.class) AND cm.branch_id = s.branch_id))
        LEFT JOIN section_master sec ON sec.school_id = s.school_id
          AND (sec.id = COALESCE(scl.section_id, s.section) OR (sec.section_name = COALESCE(scl.section_id, s.section) AND sec.branch_id = s.branch_id))
        LEFT JOIN academic_year_master ay ON ay.school_id = s.school_id
          AND (ay.id = COALESCE(scl.academic_year, s.academic_year) OR (ay.academic_year = COALESCE(scl.academic_year, s.academic_year) AND ay.branch_id = s.branch_id))
      `;
      const sql = `
        SELECT 
          s.id AS entity_id,
          s.admission_number,
          s.first_name,
          s.last_name,
          CONCAT(COALESCE(s.first_name, ''), ' ', COALESCE(s.last_name, '')) AS full_name,
          s.picture,
          s.status,
          COALESCE(scl.roll_number, s.roll_number, '') AS roll_number,
          cm.class_name,
          sec.section_name
        ${studentAttJoins}
        ${whereClause}
        GROUP BY s.id
        ORDER BY COALESCE(scl.roll_number, s.roll_number) ASC, s.first_name ASC
        LIMIT ? OFFSET ?
      `;

      const countSql = `
        SELECT COUNT(DISTINCT s.id) AS total
        ${studentAttJoins}
        ${whereClause}
      `;

      const [rows] = await pool.query(sql, [...queryParams, Number(limit), Number(offset)]);
      const [cRows] = await pool.query(countSql, queryParams);
      total = cRows[0]?.total || 0;

      // Fetch attendance records for students in this month
      if (rows.length > 0) {
        const studentIds = rows.map((r) => r.entity_id);
        const placeholders = studentIds.map(() => '?').join(',');
        let sAttSql = `SELECT student_id AS entity_id, attendance, DAY(date) AS day_num 
           FROM student_attendance 
           WHERE school_id = ? AND student_id IN (${placeholders}) AND date BETWEEN ? AND ?`;
        const sAttParams = [schoolId, ...studentIds, startDateTime, endDateTime];
        if (cleanBranchId) {
          sAttSql += ` AND branch_id = ?`;
          sAttParams.push(cleanBranchId);
        }
        const [attRecords] = await pool.query(sAttSql, sAttParams);

        const attMap = {};
        for (const rec of attRecords) {
          if (!attMap[rec.entity_id]) attMap[rec.entity_id] = {};
          attMap[rec.entity_id][rec.day_num] = rec.attendance;
        }

        entities = rows.map((student) => {
          const sAtt = attMap[student.entity_id] || {};
          let p = 0, l = 0, a = 0, h = 0, f = 0;
          const days = {};

          for (let d = 1; d <= daysInMonth; d++) {
            const rawVal = sAtt[d];
            let status = '-';
            // Students only have Present (1) or Absent (0); coalesce any legacy 2/3 to Present
            if (rawVal === 1 || rawVal === '1' || rawVal === 2 || rawVal === '2' || rawVal === 3 || rawVal === '3') {
              status = 'P';
              p++;
            } else if (rawVal === 0 || rawVal === '0') {
              status = 'A';
              a++;
            } else if (rawVal === 4 || rawVal === '4' || rawVal === 5 || rawVal === '5') {
              status = 'F';
              f++;
            }
            days[d] = status;
          }

          const recordedDays = p + a;
          const percentage = recordedDays > 0 ? Math.round((p / recordedDays) * 100) : 0;

          return {
            id: student.entity_id,
            admissionNumber: student.admission_number,
            rollNumber: student.roll_number,
            name: student.full_name,
            picture: student.picture,
            className: student.class_name,
            sectionName: student.section_name,
            status: student.status,
            p,
            l,
            a,
            h,
            f,
            percentage,
            days,
          };
        });
      }
    }

    return {
      type,
      month: numMonth,
      year: numYear,
      daysInMonth,
      daysMeta,
      entities,
      total,
    };
  }

  /**
   * Fetches Calendar Events (School Events, Holidays, Exam Schedules) for Calendar Report
   */
  static async getCalendarReportEvents(schoolId, { startDate = '', endDate = '', year = '', month = '', branchId = null }) {
    let sDate = startDate;
    let eDate = endDate;

    if (!sDate || !eDate) {
      const y = Number(year) || new Date().getFullYear();
      const m = Number(month) || new Date().getMonth() + 1;
      const days = new Date(y, m, 0).getDate();
      sDate = `${y}-${String(m).padStart(2, '0')}-01 00:00:00`;
      eDate = `${y}-${String(m).padStart(2, '0')}-${days} 23:59:59`;
    }

    const cleanBranchId = DataScope.parseBranchId(branchId);
    const events = [];

    // 1. School Events
    try {
      let evQuery = `SELECT id, title, from_date, to_date, details 
         FROM event 
         WHERE school_id = ? AND status = 1 
           AND ((from_date BETWEEN ? AND ?) OR (to_date BETWEEN ? AND ?) OR (from_date <= ? AND to_date >= ?))`;
      const evParams = [schoolId, sDate, eDate, sDate, eDate, sDate, eDate];
      if (cleanBranchId) {
        evQuery += ` AND (branch_id = ? OR branch_id IS NULL)`;
        evParams.push(cleanBranchId);
      }
      const [evList] = await pool.query(evQuery, evParams);
      for (const ev of evList) {
        events.push({
          id: `event-${ev.id}`,
          title: ev.title,
          start: ev.from_date,
          end: ev.to_date,
          details: ev.details,
          type: 'event',
          className: 'bg-primary-transparent border-primary text-primary',
          badgeColor: 'bg-primary',
        });
      }
    } catch (e) {
      console.error('Error fetching school events:', e);
    }

    // 2. Holidays
    try {
      let holQuery = `SELECT id, title, from_date, to_date, details 
         FROM holiday 
         WHERE school_id = ? AND status = 1 
           AND ((from_date BETWEEN ? AND ?) OR (to_date BETWEEN ? AND ?) OR (from_date <= ? AND to_date >= ?))`;
      const holParams = [schoolId, sDate, eDate, sDate, eDate, sDate, eDate];
      if (cleanBranchId) {
        holQuery += ` AND (branch_id = ? OR branch_id IS NULL)`;
        holParams.push(cleanBranchId);
      }
      const [holList] = await pool.query(holQuery, holParams);
      for (const hol of holList) {
        events.push({
          id: `holiday-${hol.id}`,
          title: hol.title,
          start: hol.from_date,
          end: hol.to_date,
          details: hol.details,
          type: 'holiday',
          className: 'bg-danger-transparent border-danger text-danger',
          badgeColor: 'bg-danger',
        });
      }
    } catch (e) {
      console.error('Error fetching holidays:', e);
    }

    // 3. Exam Schedules
    try {
      let examQuery = `SELECT es.id, em.exam, cm.class_name, sub.subject_name, es.date, es.start_time, es.end_time
         FROM exam_schedule es
         JOIN exam_master em ON es.exam_id = em.id
         LEFT JOIN class_master cm ON es.class_id = cm.id
         LEFT JOIN subject_master sub ON es.subject_id = sub.id
         WHERE es.school_id = ? AND es.status = 1 AND es.date BETWEEN ? AND ?`;
      const examParams = [schoolId, sDate.substring(0, 10), eDate.substring(0, 10)];
      if (cleanBranchId) {
        examQuery += ` AND es.branch_id = ?`;
        examParams.push(cleanBranchId);
      }
      const [examList] = await pool.query(examQuery, examParams);
      for (const ex of examList) {
        const title = `${ex.exam || 'Exam'}: ${ex.subject_name || 'Subject'} (${ex.class_name ? 'Class ' + ex.class_name : ''})`;
        const startTime = ex.start_time ? ` ${ex.start_time}` : ' 09:00:00';
        const endTime = ex.end_time ? ` ${ex.end_time}` : ' 12:00:00';
        events.push({
          id: `exam-${ex.id}`,
          title,
          start: `${ex.date}${startTime}`,
          end: `${ex.date}${endTime}`,
          details: `Exam: ${ex.exam || ''} | Subject: ${ex.subject_name || ''} | Class: ${ex.class_name || ''} | Time: ${ex.start_time || ''} - ${ex.end_time || ''}`,
          type: 'exam',
          className: 'bg-warning-transparent border-warning text-warning',
          badgeColor: 'bg-warning',
        });
      }
    } catch (e) {
      console.error('Error fetching exam schedule:', e);
    }

    return events;
  }

  /**
   * Fetches Promoted (status = 3) and Graduated (status = 5) student records
   * strictly scoped to the logged-in user's school_id and branch_id,
   * filtered by academic year, class, section, and promotion status.
   */
  static async getPromotionReport(
    schoolId,
    {
      academicYearId = '',
      classId = '',
      sectionId = '',
      promotionStatus = '',
      search = '',
      branchId = null,
      limit = 10,
      offset = 0,
    } = {}
  ) {
    const numSchoolId = Number(schoolId);
    const numBranchId = DataScope.parseBranchId(branchId);

    const whereConditions = ['s.school_id = ?'];
    const queryParams = [numSchoolId];

    // Strict Branch ID isolation when a branch context is present
    if (numBranchId) {
      whereConditions.push('s.branch_id = ?');
      queryParams.push(numBranchId);
    }

    // Promotion Status filter: Promoted (3), Graduated (5), or Both (3, 5)
    const normalizedPromoStatus = String(promotionStatus ?? '').trim().toLowerCase();
    let resolvedStatusLabel = 'All (Promoted & Graduated)';
    if (normalizedPromoStatus === '3' || normalizedPromoStatus === 'promoted') {
      whereConditions.push('s.status = 3');
      resolvedStatusLabel = 'Promoted';
    } else if (normalizedPromoStatus === '5' || normalizedPromoStatus === 'graduated') {
      whereConditions.push('s.status = 5');
      resolvedStatusLabel = 'Graduated';
    } else {
      whereConditions.push('s.status IN (3, 5)');
    }

    // Academic Year filter
    const cleanAcademicYear = String(academicYearId ?? '').trim();
    if (cleanAcademicYear && cleanAcademicYear.toLowerCase() !== 'all') {
      if (/^\d+$/.test(cleanAcademicYear)) {
        whereConditions.push('s.academic_year = ?');
        queryParams.push(Number(cleanAcademicYear));
      } else {
        whereConditions.push('LOWER(TRIM(ay.academic_year)) = LOWER(TRIM(?))');
        queryParams.push(cleanAcademicYear);
      }
    }

    // Class filter
    const cleanClassId = String(classId ?? '').trim();
    if (cleanClassId && cleanClassId.toLowerCase() !== 'all') {
      if (/^\d+$/.test(cleanClassId)) {
        whereConditions.push('s.class = ?');
        queryParams.push(Number(cleanClassId));
      } else {
        whereConditions.push('LOWER(TRIM(cm.class_name)) = LOWER(TRIM(?))');
        queryParams.push(cleanClassId);
      }
    }

    // Section filter
    const cleanSectionId = String(sectionId ?? '').trim();
    if (cleanSectionId && cleanSectionId.toLowerCase() !== 'all') {
      if (/^\d+$/.test(cleanSectionId)) {
        whereConditions.push('s.section = ?');
        queryParams.push(Number(cleanSectionId));
      } else {
        whereConditions.push('LOWER(TRIM(sec.section_name)) = LOWER(TRIM(?))');
        queryParams.push(cleanSectionId);
      }
    }

    // Search filter
    const cleanSearch = String(search ?? '').trim();
    if (cleanSearch) {
      const searchParam = `%${cleanSearch}%`;
      whereConditions.push(
        `(s.first_name LIKE ? OR s.last_name LIKE ? OR CONCAT(TRIM(IFNULL(s.first_name, '')), ' ', TRIM(IFNULL(s.last_name, ''))) LIKE ? OR s.admission_number LIKE ? OR s.roll_number LIKE ? OR s.primary_contact_number LIKE ? OR s.email_address LIKE ? OR p.first_name LIKE ? OR p.last_name LIKE ?)`
      );
      queryParams.push(
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam
      );
    }

    const whereClause = `WHERE ${whereConditions.join(' AND ')}`;

    const sql = `
      SELECT
        s.id AS student_id,
        s.school_id,
        s.branch_id,
        brm.branch_name,
        s.admission_number,
        s.admission_date,
        s.date_of_birth,
        s.first_name,
        s.last_name,
        CONCAT(TRIM(IFNULL(s.first_name, '')), ' ', TRIM(IFNULL(s.last_name, ''))) AS full_name,
        s.picture,
        COALESCE(s.primary_contact_number, '') AS phone,
        COALESCE(s.email_address, '') AS email,
        g.gender AS gender,
        s.status,
        COALESCE(s.roll_number, '') AS roll_number,
        s.academic_year AS academic_year_id,
        s.class AS class_id,
        s.section AS section_id,
        cm.class_name,
        sec.section_name,
        ay.academic_year,
        ay.start_date AS academic_year_start_date,
        ay.end_date AS academic_year_end_date,
        s.updated_at,
        CONCAT(TRIM(IFNULL(p.first_name, '')), ' ', TRIM(IFNULL(p.last_name, ''))) AS parent_name,
        COALESCE(p.phone, '') AS parent_phone
      FROM student_master s
      LEFT JOIN branch_master brm ON s.branch_id = brm.id AND brm.school_id = s.school_id
      LEFT JOIN class_master cm ON s.class = cm.id AND cm.school_id = s.school_id
      LEFT JOIN section_master sec ON s.section = sec.id AND sec.school_id = s.school_id
      LEFT JOIN academic_year_master ay ON s.academic_year = ay.id AND ay.school_id = s.school_id
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN student_to_parent stp ON s.id = stp.student_id AND stp.status != 4
      LEFT JOIN parent_info p ON (stp.father_id = p.id OR stp.guardian_id = p.id)
      ${whereClause}
      GROUP BY s.id
      ORDER BY
        CASE WHEN s.roll_number IS NULL OR TRIM(s.roll_number) = '' THEN 1 ELSE 0 END ASC,
        CAST(s.roll_number AS UNSIGNED) ASC,
        s.roll_number ASC,
        s.first_name ASC,
        s.id ASC
      LIMIT ? OFFSET ?
    `;

    const countSql = `
      SELECT
        COUNT(DISTINCT s.id) AS total,
        COUNT(DISTINCT CASE WHEN s.status = 3 THEN s.id END) AS promoted_count,
        COUNT(DISTINCT CASE WHEN s.status = 5 THEN s.id END) AS graduated_count
      FROM student_master s
      LEFT JOIN class_master cm ON s.class = cm.id AND cm.school_id = s.school_id
      LEFT JOIN section_master sec ON s.section = sec.id AND sec.school_id = s.school_id
      LEFT JOIN academic_year_master ay ON s.academic_year = ay.id AND ay.school_id = s.school_id
      LEFT JOIN student_to_parent stp ON s.id = stp.student_id AND stp.status != 4
      LEFT JOIN parent_info p ON (stp.father_id = p.id OR stp.guardian_id = p.id)
      ${whereClause}
    `;

    const [students] = await pool.query(sql, [...queryParams, Number(limit), Number(offset)]);
    const [countResult] = await pool.query(countSql, queryParams);

    const total = Number(countResult[0]?.total || 0);
    const promotedCount = Number(countResult[0]?.promoted_count || 0);
    const graduatedCount = Number(countResult[0]?.graduated_count || 0);

    // Format academic year display and enrich with outgoing promotion history metadata
    const AcademicModel = require('./academic.model');
    const formatYearLabel = (row) => {
      if (!row) return '—';
      try {
        const formatted = AcademicModel.formatYearRange({
          id: row.academic_year_id || row.id,
          academic_year: row.academic_year,
          start_date: row.academic_year_start_date || row.start_date,
          end_date: row.academic_year_end_date || row.end_date,
        });
        if (formatted) return formatted;
      } catch (_) {}
      return row.academic_year || '—';
    };

    (students || []).forEach((st) => {
      st.academic_year_name = formatYearLabel(st);
      st.promotion_status_label = Number(st.status) === 5 ? 'Graduated' : 'Promoted';
      st.promoted_to_student_id = null;
      st.promoted_to_class_name = null;
      st.promoted_to_section_name = null;
      st.promoted_to_roll_number = null;
      st.promoted_to_academic_year = null;
      st.promotion_action = null;
      st.promoted_at = null;
    });

    const studentIds = (students || []).map((st) => Number(st.student_id)).filter(Boolean);
    if (studentIds.length > 0) {
      try {
        const placeholders = studentIds.map(() => '?').join(',');
        const promoParams = [numSchoolId, ...studentIds];
        let promoSql = `
          SELECT
            sph.id,
            sph.student_id,
            sph.new_student_id,
            sph.promotion_status,
            sph.to_roll_number,
            sph.promoted_at,
            tcm.class_name AS to_class_name,
            tsec.section_name AS to_section_name,
            tay.id AS to_academic_year_id,
            tay.academic_year AS to_academic_year,
            tay.start_date AS to_academic_year_start_date,
            tay.end_date AS to_academic_year_end_date
          FROM student_promotion_history sph
          LEFT JOIN class_master tcm ON sph.to_class_id = tcm.id AND tcm.school_id = sph.school_id
          LEFT JOIN section_master tsec ON sph.to_section_id = tsec.id AND tsec.school_id = sph.school_id
          LEFT JOIN academic_year_master tay ON sph.to_academic_year = tay.id AND tay.school_id = sph.school_id
          WHERE sph.school_id = ? AND sph.student_id IN (${placeholders})
        `;
        if (numBranchId) {
          promoSql += ` AND sph.branch_id = ?`;
          promoParams.push(numBranchId);
        }
        promoSql += ` ORDER BY sph.id DESC`;

        const [promoRows] = await pool.query(promoSql, promoParams);
        const promoMap = new Map();
        for (const pr of promoRows || []) {
          const sid = Number(pr.student_id);
          const existing = promoMap.get(sid);
          const hasDistinctNew = Boolean(pr.new_student_id && Number(pr.new_student_id) !== sid);
          if (!existing || (!existing._hasDistinctNew && hasDistinctNew)) {
            const targetYearLabel =
              pr.to_academic_year_id || pr.to_academic_year
                ? formatYearLabel({
                    id: pr.to_academic_year_id,
                    academic_year: pr.to_academic_year,
                    start_date: pr.to_academic_year_start_date,
                    end_date: pr.to_academic_year_end_date,
                  })
                : null;
            promoMap.set(sid, {
              _hasDistinctNew: hasDistinctNew,
              promoted_to_student_id: hasDistinctNew ? Number(pr.new_student_id) : null,
              promoted_to_class_name: pr.to_class_name || null,
              promoted_to_section_name: pr.to_section_name || null,
              promoted_to_roll_number: pr.to_roll_number || null,
              promoted_to_academic_year: targetYearLabel && targetYearLabel !== '—' ? targetYearLabel : null,
              promotion_action: pr.promotion_status ? Number(pr.promotion_status) : null,
              promoted_at: pr.promoted_at || null,
            });
          }
        }

        (students || []).forEach((st) => {
          const meta = promoMap.get(Number(st.student_id));
          if (meta) {
            st.promoted_to_student_id = meta.promoted_to_student_id;
            st.promoted_to_class_name = meta.promoted_to_class_name;
            st.promoted_to_section_name = meta.promoted_to_section_name;
            st.promoted_to_roll_number = meta.promoted_to_roll_number;
            st.promoted_to_academic_year = meta.promoted_to_academic_year;
            st.promotion_action = meta.promotion_action;
            st.promoted_at = meta.promoted_at;
          }
        });
      } catch (_) {}
    }

    // Build summary metadata for selected filters
    const summary = {
      academicYear: 'All Academic Years',
      className: 'All Classes',
      sectionName: 'All Sections',
      promotionStatus: resolvedStatusLabel,
      branchName: null,
      totalStudents: total,
      promotedCount,
      graduatedCount,
    };

    if (numBranchId) {
      const [bRow] = await pool.query(
        `SELECT branch_name FROM branch_master WHERE id = ? AND school_id = ? LIMIT 1`,
        [numBranchId, numSchoolId]
      );
      if (bRow.length > 0) {
        summary.branchName = bRow[0].branch_name;
      }
    }

    if (cleanAcademicYear && cleanAcademicYear.toLowerCase() !== 'all') {
      if (/^\d+$/.test(cleanAcademicYear)) {
        let ySql = `SELECT id, academic_year, start_date, end_date FROM academic_year_master WHERE id = ? AND school_id = ?`;
        const yParams = [Number(cleanAcademicYear), numSchoolId];
        if (numBranchId) {
          ySql += ` AND branch_id = ?`;
          yParams.push(numBranchId);
        }
        ySql += ` LIMIT 1`;
        const [yRow] = await pool.query(ySql, yParams);
        if (yRow.length > 0) {
          summary.academicYear = formatYearLabel(yRow[0]);
        }
      } else {
        summary.academicYear = cleanAcademicYear;
      }
    }

    if (cleanClassId && cleanClassId.toLowerCase() !== 'all') {
      if (/^\d+$/.test(cleanClassId)) {
        let cSql = `SELECT class_name FROM class_master WHERE id = ? AND school_id = ?`;
        const cParams = [Number(cleanClassId), numSchoolId];
        if (numBranchId) {
          cSql += ` AND branch_id = ?`;
          cParams.push(numBranchId);
        }
        cSql += ` LIMIT 1`;
        const [cRow] = await pool.query(cSql, cParams);
        if (cRow.length > 0) {
          summary.className = cRow[0].class_name;
        }
      } else {
        summary.className = cleanClassId;
      }
    }

    if (cleanSectionId && cleanSectionId.toLowerCase() !== 'all') {
      if (/^\d+$/.test(cleanSectionId)) {
        let secSql = `SELECT section_name FROM section_master WHERE id = ? AND school_id = ?`;
        const secParams = [Number(cleanSectionId), numSchoolId];
        if (numBranchId) {
          secSql += ` AND branch_id = ?`;
          secParams.push(numBranchId);
        }
        secSql += ` LIMIT 1`;
        const [secRow] = await pool.query(secSql, secParams);
        if (secRow.length > 0) {
          summary.sectionName = secRow[0].section_name;
        }
      } else {
        summary.sectionName = cleanSectionId;
      }
    }

    return {
      students,
      total,
      summary,
    };
  }

  /**
   * Fetches Fee Collection & Dues Report (views: 'invoices' | 'payments' | 'defaulters')
   */
  static async getFeeReport(
    schoolId,
    {
      view = 'invoices',
      academicYearId = '',
      classId = '',
      sectionId = '',
      status = '',
      paymentMethod = '',
      fromDate = '',
      toDate = '',
      search = '',
      branchId = null,
      limit = 10,
      offset = 0,
    } = {}
  ) {
    const numSchoolId = Number(schoolId);
    const numBranchId = DataScope.parseBranchId(branchId);
    const normalizedView = ['invoices', 'payments', 'defaulters'].includes(String(view || '').toLowerCase())
      ? String(view).toLowerCase()
      : 'invoices';

    const safeLimit = Math.min(5000, Math.max(1, Number(limit) || 10));
    const safeOffset = Math.max(0, Number(offset) || 0);

    // Common invoice-scope WHERE conditions (used for KPI summary + invoices/defaulters views)
    const invWhere = [`fi.school_id = ?`, `COALESCE(fi.status, '') != 'Cancelled'`];
    const invParams = [numSchoolId];

    if (numBranchId) {
      invWhere.push(`COALESCE(fi.branch_id, sm.branch_id) = ?`);
      invParams.push(numBranchId);
    }
    if (academicYearId && String(academicYearId).toLowerCase() !== 'all') {
      invWhere.push(`fi.academic_year_id = ?`);
      invParams.push(Number(academicYearId));
    }
    if (classId && String(classId).toLowerCase() !== 'all') {
      invWhere.push(`COALESCE(fi.class_id, sm.class) = ?`);
      invParams.push(Number(classId));
    }
    if (sectionId && String(sectionId).toLowerCase() !== 'all') {
      invWhere.push(`COALESCE(fi.section_id, sm.section) = ?`);
      invParams.push(Number(sectionId));
    }
    if (fromDate) {
      invWhere.push(`fi.issue_date >= ?`);
      invParams.push(fromDate);
    }
    if (toDate) {
      invWhere.push(`fi.issue_date <= ?`);
      invParams.push(toDate);
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch && normalizedView !== 'payments') {
      const sp = `%${cleanSearch}%`;
      invWhere.push(
        `(fi.invoice_no LIKE ? OR fi.title LIKE ? OR sm.first_name LIKE ? OR sm.last_name LIKE ? OR CONCAT(COALESCE(sm.first_name, ''), ' ', COALESCE(sm.last_name, '')) LIKE ? OR sm.admission_number LIKE ? OR sm.primary_contact_number LIKE ?)`
      );
      invParams.push(sp, sp, sp, sp, sp, sp, sp);
    }

    const invBaseJoins = `
      FROM fee_invoices fi
      LEFT JOIN student_master sm ON fi.student_id = sm.id
      LEFT JOIN class_master cm ON COALESCE(fi.class_id, sm.class) = cm.id
      LEFT JOIN section_master sec ON COALESCE(fi.section_id, sm.section) = sec.id
      LEFT JOIN academic_year_master ay ON fi.academic_year_id = ay.id
    `;

    // Invoice summary KPIs (always computed across the active academic/class/section/date/branch scope)
    const [kpiRows] = await pool.query(
      `SELECT
         COUNT(DISTINCT fi.id) AS invoice_count,
         COALESCE(SUM(fi.total_amount), 0) AS total_invoiced,
         COALESCE(SUM(fi.paid_amount), 0) AS total_collected,
         COALESCE(SUM(fi.due_amount), 0) AS total_due,
         COALESCE(SUM(fi.concession_amount), 0) AS total_concession,
         COALESCE(SUM(fi.late_fee_amount), 0) AS total_late_fee,
         SUM(CASE WHEN LOWER(COALESCE(fi.status, '')) = 'paid' THEN 1 ELSE 0 END) AS paid_count,
         SUM(CASE WHEN COALESCE(fi.due_amount, 0) > 0 AND LOWER(COALESCE(fi.status, '')) != 'paid' THEN 1 ELSE 0 END) AS unpaid_count,
         SUM(CASE WHEN COALESCE(fi.due_amount, 0) > 0 AND LOWER(COALESCE(fi.status, '')) != 'paid' AND fi.due_date IS NOT NULL AND fi.due_date < CURDATE() THEN 1 ELSE 0 END) AS overdue_count
       ${invBaseJoins}
       WHERE ${invWhere.join(' AND ')}`,
      invParams
    );

    const kpi = kpiRows[0] || {};
    const totalInvoiced = Number(kpi.total_invoiced || 0);
    const totalCollected = Number(kpi.total_collected || 0);
    const totalDue = Number(kpi.total_due || 0);
    const collectionRatePct =
      totalInvoiced > 0 ? Number(((totalCollected / totalInvoiced) * 100).toFixed(1)) : 0;

    // Available payment methods for filter dropdown (scoped to branch when set)
    let methodSql = `SELECT DISTINCT TRIM(fp.payment_method) AS method
       FROM fee_payments fp
       LEFT JOIN fee_invoices fi ON fp.invoice_id = fi.id
       LEFT JOIN student_master sm ON fp.student_id = sm.id
       WHERE fp.school_id = ? AND fp.payment_method IS NOT NULL AND TRIM(fp.payment_method) != ''`;
    const methodParams = [numSchoolId];
    if (numBranchId) {
      methodSql += ` AND COALESCE(fp.branch_id, fi.branch_id, sm.branch_id) = ?`;
      methodParams.push(numBranchId);
    }
    methodSql += ` ORDER BY method ASC`;
    const [methodRows] = await pool.query(methodSql, methodParams);
    const paymentMethods = (methodRows || []).map((r) => r.method);

    let records = [];
    let total = 0;

    if (normalizedView === 'payments') {
      const payWhere = [`fp.school_id = ?`];
      const payParams = [numSchoolId];

      if (numBranchId) {
        payWhere.push(`COALESCE(fp.branch_id, fi.branch_id, sm.branch_id) = ?`);
        payParams.push(numBranchId);
      }
      if (academicYearId && String(academicYearId).toLowerCase() !== 'all') {
        payWhere.push(`fi.academic_year_id = ?`);
        payParams.push(Number(academicYearId));
      }
      if (classId && String(classId).toLowerCase() !== 'all') {
        payWhere.push(`COALESCE(fi.class_id, sm.class) = ?`);
        payParams.push(Number(classId));
      }
      if (sectionId && String(sectionId).toLowerCase() !== 'all') {
        payWhere.push(`COALESCE(fi.section_id, sm.section) = ?`);
        payParams.push(Number(sectionId));
      }
      if (paymentMethod && String(paymentMethod).toLowerCase() !== 'all') {
        payWhere.push(`LOWER(TRIM(fp.payment_method)) = LOWER(TRIM(?))`);
        payParams.push(paymentMethod);
      }
      if (status && String(status).toLowerCase() !== 'all') {
        payWhere.push(`LOWER(TRIM(fp.status)) = LOWER(TRIM(?))`);
        payParams.push(status);
      }
      if (fromDate) {
        payWhere.push(`fp.payment_date >= ?`);
        payParams.push(fromDate);
      }
      if (toDate) {
        payWhere.push(`fp.payment_date <= ?`);
        payParams.push(toDate);
      }
      if (cleanSearch) {
        const sp = `%${cleanSearch}%`;
        payWhere.push(
          `(fp.receipt_no LIKE ? OR fp.txn_no LIKE ? OR fp.reference_no LIKE ? OR fi.invoice_no LIKE ? OR sm.first_name LIKE ? OR sm.last_name LIKE ? OR CONCAT(COALESCE(sm.first_name, ''), ' ', COALESCE(sm.last_name, '')) LIKE ? OR sm.admission_number LIKE ?)`
        );
        payParams.push(sp, sp, sp, sp, sp, sp, sp, sp);
      }

      const payJoins = `
        FROM fee_payments fp
        LEFT JOIN fee_invoices fi ON fp.invoice_id = fi.id
        LEFT JOIN student_master sm ON fp.student_id = sm.id
        LEFT JOIN class_master cm ON COALESCE(fi.class_id, sm.class) = cm.id
        LEFT JOIN section_master sec ON COALESCE(fi.section_id, sm.section) = sec.id
      `;
      const payWhereSql = `WHERE ${payWhere.join(' AND ')}`;

      const [payCountRows] = await pool.query(
        `SELECT COUNT(DISTINCT fp.id) AS total, COALESCE(SUM(fp.amount_paid), 0) AS payment_total ${payJoins} ${payWhereSql}`,
        payParams
      );
      total = Number(payCountRows[0]?.total || 0);

      const [payRows] = await pool.query(
        `SELECT
           fp.id,
           fp.txn_no,
           fp.receipt_no,
           fp.invoice_id,
           fi.invoice_no,
           fi.title AS invoice_title,
           fp.student_id,
           sm.admission_number,
           TRIM(CONCAT(COALESCE(sm.first_name, ''), ' ', COALESCE(sm.last_name, ''))) AS student_name,
           sm.picture AS student_picture,
           cm.class_name,
           sec.section_name,
           fp.amount_paid,
           fp.late_fee_paid,
           fp.payment_method,
           fp.reference_no,
           fp.payment_date,
           fp.status
         ${payJoins}
         ${payWhereSql}
         ORDER BY fp.payment_date DESC, fp.id DESC
         LIMIT ? OFFSET ?`,
        [...payParams, safeLimit, safeOffset]
      );

      records = (payRows || []).map((r) => ({
        id: r.id,
        txn_no: r.txn_no || '',
        receipt_no: r.receipt_no || '',
        invoice_id: r.invoice_id,
        invoice_no: r.invoice_no || '',
        invoice_title: r.invoice_title || '',
        student_id: r.student_id,
        admission_number: r.admission_number || '',
        student_name: r.student_name || 'Unknown Student',
        student_picture: r.student_picture || null,
        class_name: r.class_name || '',
        section_name: r.section_name || '',
        amount_paid: Number(r.amount_paid || 0),
        late_fee_paid: Number(r.late_fee_paid || 0),
        payment_method: r.payment_method || '—',
        reference_no: r.reference_no || '',
        payment_date: r.payment_date,
        status: r.status || 'Success',
      }));
    } else {
      const listWhere = [...invWhere];
      const listParams = [...invParams];

      if (normalizedView === 'defaulters') {
        listWhere.push(`COALESCE(fi.due_amount, 0) > 0 AND LOWER(COALESCE(fi.status, '')) != 'paid'`);
      }

      const normStatus = String(status || '').trim().toLowerCase();
      if (normStatus && normStatus !== 'all') {
        if (normStatus === 'overdue') {
          listWhere.push(
            `COALESCE(fi.due_amount, 0) > 0 AND LOWER(COALESCE(fi.status, '')) != 'paid' AND fi.due_date IS NOT NULL AND fi.due_date < CURDATE()`
          );
        } else {
          listWhere.push(`LOWER(TRIM(fi.status)) = ?`);
          listParams.push(normStatus);
        }
      }

      const listJoins = `
        ${invBaseJoins}
        LEFT JOIN student_to_parent stp ON sm.id = stp.student_id AND stp.status != 4
        LEFT JOIN parent_info pm ON (stp.father_id = pm.id OR stp.guardian_id = pm.id)
      `;
      const listWhereSql = `WHERE ${listWhere.join(' AND ')}`;

      const [countRows] = await pool.query(
        `SELECT COUNT(DISTINCT fi.id) AS total ${listJoins} ${listWhereSql}`,
        listParams
      );
      total = Number(countRows[0]?.total || 0);

      const [invRows] = await pool.query(
        `SELECT
           fi.id,
           fi.invoice_no,
           fi.title,
           fi.student_id,
           sm.admission_number,
           TRIM(CONCAT(COALESCE(sm.first_name, ''), ' ', COALESCE(sm.last_name, ''))) AS student_name,
           sm.picture AS student_picture,
           COALESCE(sm.primary_contact_number, '') AS student_phone,
           TRIM(CONCAT(COALESCE(pm.first_name, ''), ' ', COALESCE(pm.last_name, ''))) AS parent_name,
           COALESCE(pm.phone, '') AS parent_phone,
           cm.class_name,
           sec.section_name,
           ay.academic_year,
           fi.total_amount,
           fi.concession_amount,
           fi.late_fee_amount,
           fi.paid_amount,
           fi.due_amount,
           fi.issue_date,
           fi.due_date,
           fi.status,
           CASE
             WHEN COALESCE(fi.due_amount, 0) > 0 AND LOWER(COALESCE(fi.status, '')) != 'paid' AND fi.due_date IS NOT NULL AND fi.due_date < CURDATE()
             THEN 1 ELSE 0
           END AS is_overdue
         ${listJoins}
         ${listWhereSql}
         GROUP BY fi.id
         ORDER BY ${normalizedView === 'defaulters' ? 'fi.due_amount DESC, fi.due_date ASC' : 'fi.issue_date DESC, fi.id DESC'}
         LIMIT ? OFFSET ?`,
        [...listParams, safeLimit, safeOffset]
      );

      records = (invRows || []).map((r) => ({
        id: r.id,
        invoice_no: r.invoice_no || '',
        title: r.title || '',
        student_id: r.student_id,
        admission_number: r.admission_number || '',
        student_name: r.student_name || 'Unknown Student',
        student_picture: r.student_picture || null,
        student_phone: r.student_phone || '',
        parent_name: r.parent_name || '',
        parent_phone: r.parent_phone || '',
        class_name: r.class_name || '',
        section_name: r.section_name || '',
        academic_year: r.academic_year || '',
        total_amount: Number(r.total_amount || 0),
        concession_amount: Number(r.concession_amount || 0),
        late_fee_amount: Number(r.late_fee_amount || 0),
        paid_amount: Number(r.paid_amount || 0),
        due_amount: Number(r.due_amount || 0),
        issue_date: r.issue_date,
        due_date: r.due_date,
        status: Number(r.is_overdue) === 1 ? 'Overdue' : r.status || 'Unpaid',
        is_overdue: Number(r.is_overdue) === 1,
      }));
    }

    return {
      view: normalizedView,
      records,
      total,
      paymentMethods,
      summary: {
        totalInvoiced,
        totalCollected,
        totalDue,
        totalConcession: Number(kpi.total_concession || 0),
        totalLateFee: Number(kpi.total_late_fee || 0),
        collectionRatePct,
        invoiceCount: Number(kpi.invoice_count || 0),
        paidCount: Number(kpi.paid_count || 0),
        unpaidCount: Number(kpi.unpaid_count || 0),
        overdueCount: Number(kpi.overdue_count || 0),
      },
    };
  }

  /**
   * Fetches filter options for Exam Result Report (academic years, exams, classes, sections)
   */
  static async getExamReportOptions(schoolId, branchId = null) {
    const baseOptions = await ReportModel.getFilterOptions(schoolId, branchId);
    const numSchoolId = Number(schoolId);
    const numBranchId = DataScope.parseBranchId(branchId);

    let examSql = `
      SELECT id, exam, academic_year, branch_id
      FROM exam_master
      WHERE school_id = ? AND status = 1
    `;
    const examParams = [numSchoolId];
    if (numBranchId) {
      examSql += ` AND branch_id = ?`;
      examParams.push(numBranchId);
    }
    examSql += ` ORDER BY id DESC`;

    const [examRows] = await pool.query(examSql, examParams);

    return {
      ...baseOptions,
      exams: (examRows || []).map((e) => ({
        id: e.id,
        exam_name: e.exam,
        academic_year_id: e.academic_year,
        branch_id: e.branch_id,
      })),
    };
  }

  /**
   * Fetches Exam Result & Analytics Report across current and historical (promoted/graduated) students
   */
  static async getExamReport(
    schoolId,
    {
      academicYearId = '',
      examId = '',
      classId = '',
      sectionId = '',
      resultStatus = '',
      search = '',
      branchId = null,
      limit = 10,
      offset = 0,
    } = {}
  ) {
    const numSchoolId = Number(schoolId);
    const numBranchId = DataScope.parseBranchId(branchId);

    const whereConditions = [`er.school_id = ?`, `er.status = 1`, `sm.status != 4`];
    const queryParams = [numSchoolId];

    if (numBranchId) {
      whereConditions.push(`COALESCE(er.branch_id, sm.branch_id) = ?`);
      queryParams.push(numBranchId);
    }
    if (academicYearId && String(academicYearId).toLowerCase() !== 'all') {
      whereConditions.push(`COALESCE(er.academic_year_id, em.academic_year, sm.academic_year) = ?`);
      queryParams.push(Number(academicYearId));
    }
    if (examId && String(examId).toLowerCase() !== 'all') {
      whereConditions.push(`er.exam_id = ?`);
      queryParams.push(Number(examId));
    }
    if (classId && String(classId).toLowerCase() !== 'all') {
      whereConditions.push(`COALESCE(er.class_id, sm.class) = ?`);
      queryParams.push(Number(classId));
    }
    if (sectionId && String(sectionId).toLowerCase() !== 'all') {
      whereConditions.push(`sm.section = ?`);
      queryParams.push(Number(sectionId));
    }

    const normResStatus = String(resultStatus ?? '').trim().toLowerCase();
    let resultStatusLabel = 'All';
    if (normResStatus === '1' || normResStatus === 'pass') {
      whereConditions.push(`er.result_status = 1`);
      resultStatusLabel = 'Pass';
    } else if (normResStatus === '2' || normResStatus === 'fail') {
      whereConditions.push(`er.result_status = 2`);
      resultStatusLabel = 'Fail';
    } else if (normResStatus === '0' || normResStatus === 'pending') {
      whereConditions.push(`er.result_status = 0`);
      resultStatusLabel = 'Pending';
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const sp = `%${cleanSearch}%`;
      whereConditions.push(
        `(sm.first_name LIKE ? OR sm.last_name LIKE ? OR CONCAT(COALESCE(sm.first_name, ''), ' ', COALESCE(sm.last_name, '')) LIKE ? OR sm.admission_number LIKE ? OR sm.roll_number LIKE ? OR em.exam LIKE ? OR er.grade_name LIKE ?)`
      );
      queryParams.push(sp, sp, sp, sp, sp, sp, sp);
    }

    const joinsClause = `
      FROM exam_result er
      INNER JOIN student_master sm ON er.student_id = sm.id
      LEFT JOIN exam_master em ON er.exam_id = em.id
      LEFT JOIN class_master cm ON COALESCE(er.class_id, sm.class) = cm.id
      LEFT JOIN section_master sec ON sm.section = sec.id
      LEFT JOIN academic_year_master ay ON COALESCE(er.academic_year_id, em.academic_year, sm.academic_year) = ay.id
    `;
    const whereClause = `WHERE ${whereConditions.join(' AND ')}`;

    const safeLimit = Math.min(5000, Math.max(1, Number(limit) || 10));
    const safeOffset = Math.max(0, Number(offset) || 0);

    const [statsRows] = await pool.query(
      `SELECT
         COUNT(DISTINCT er.id) AS total_appeared,
         SUM(CASE WHEN er.result_status = 1 THEN 1 ELSE 0 END) AS passed_count,
         SUM(CASE WHEN er.result_status = 2 THEN 1 ELSE 0 END) AS failed_count,
         SUM(CASE WHEN er.result_status = 0 OR er.result_status IS NULL THEN 1 ELSE 0 END) AS pending_count,
         COALESCE(AVG(er.percentage), 0) AS avg_percentage,
         COALESCE(MAX(er.percentage), 0) AS highest_percentage,
         COALESCE(MIN(er.percentage), 0) AS lowest_percentage
       ${joinsClause}
       ${whereClause}`,
      queryParams
    );

    const st = statsRows[0] || {};
    const total = Number(st.total_appeared || 0);
    const passedCount = Number(st.passed_count || 0);
    const failedCount = Number(st.failed_count || 0);
    const pendingCount = Number(st.pending_count || 0);
    const evaluatedCount = passedCount + failedCount;
    const passPercentage =
      evaluatedCount > 0 ? Number(((passedCount / evaluatedCount) * 100).toFixed(1)) : 0;

    const [rows] = await pool.query(
      `SELECT
         er.id,
         er.student_id,
         er.exam_id,
         em.exam AS exam_name,
         er.academic_year_id,
         ay.academic_year,
         sm.admission_number,
         sm.roll_number,
         TRIM(CONCAT(COALESCE(sm.first_name, ''), ' ', COALESCE(sm.last_name, ''))) AS student_name,
         sm.picture AS student_picture,
         sm.status AS student_status,
         cm.class_name,
         sec.section_name,
         er.total_marks,
         er.max_marks,
         er.percentage,
         er.grade_name,
         er.result_status,
         er.is_marksheet_generated,
         er.created_on
       ${joinsClause}
       ${whereClause}
       ORDER BY er.percentage DESC, er.total_marks DESC, sm.first_name ASC
       LIMIT ? OFFSET ?`,
      [...queryParams, safeLimit, safeOffset]
    );

    const records = (rows || []).map((r, idx) => {
      const code = Number(r.result_status);
      const resultLabel = code === 1 ? 'Pass' : code === 2 ? 'Fail' : 'Pending';
      return {
        id: r.id,
        rank: safeOffset + idx + 1,
        student_id: r.student_id,
        exam_id: r.exam_id,
        exam_name: r.exam_name || '—',
        academic_year: r.academic_year || '—',
        admission_number: r.admission_number || '',
        roll_number: r.roll_number || '',
        student_name: r.student_name || 'Unknown Student',
        student_picture: r.student_picture || null,
        student_status: Number(r.student_status),
        class_name: r.class_name || '',
        section_name: r.section_name || '',
        total_marks: Number(r.total_marks || 0),
        max_marks: Number(r.max_marks || 0),
        percentage: Number(r.percentage || 0),
        grade_name: r.grade_name || '—',
        result_status: code,
        result_label: resultLabel,
        is_marksheet_generated: Number(r.is_marksheet_generated) === 1,
      };
    });

    return {
      records,
      total,
      summary: {
        totalAppeared: total,
        passedCount,
        failedCount,
        pendingCount,
        passPercentage,
        averagePercentage: Number(Number(st.avg_percentage || 0).toFixed(2)),
        highestPercentage: Number(Number(st.highest_percentage || 0).toFixed(2)),
        lowestPercentage: Number(Number(st.lowest_percentage || 0).toFixed(2)),
        resultStatusLabel,
      },
    };
  }

  /**
   * Fetches Payroll & Salary Payout Report across Staff (1), Teachers (2), and Drivers (3)
   */
  static async getPayrollReport(
    schoolId,
    {
      salaryMonth = '',
      fromDate = '',
      toDate = '',
      userType = '',
      paymentStatus = '',
      search = '',
      branchId = null,
      limit = 10,
      offset = 0,
    } = {}
  ) {
    const numSchoolId = Number(schoolId);
    const numBranchId = DataScope.parseBranchId(branchId);

    const whereConditions = [`es.school_id = ?`];
    const queryParams = [numSchoolId];

    if (numBranchId) {
      whereConditions.push(
        `(COALESCE(es.branch_id, CASE WHEN es.user_type = 2 THEN t.branch_id WHEN es.user_type = 3 THEN op.branch_id ELSE u.branch_id END) = ?)`
      );
      queryParams.push(numBranchId);
    }

    const cleanMonth = String(salaryMonth || '').trim();
    if (/^\d{4}-\d{2}$/.test(cleanMonth)) {
      whereConditions.push(`LEFT(es.payment_date, 7) = ?`);
      queryParams.push(cleanMonth);
    }
    if (fromDate) {
      whereConditions.push(`es.payment_date >= ?`);
      queryParams.push(fromDate);
    }
    if (toDate) {
      whereConditions.push(`es.payment_date <= ?`);
      queryParams.push(toDate);
    }

    const normUserType = String(userType ?? '').trim().toLowerCase();
    if (normUserType === '1' || normUserType === 'staff') {
      whereConditions.push(`es.user_type = 1`);
    } else if (normUserType === '2' || normUserType === 'teacher') {
      whereConditions.push(`es.user_type = 2`);
    } else if (normUserType === '3' || normUserType === 'driver') {
      whereConditions.push(`es.user_type = 3`);
    }

    const normPayStatus = String(paymentStatus ?? '').trim().toLowerCase();
    if (normPayStatus === '1' || normPayStatus === 'paid') {
      whereConditions.push(`es.payment_status = 1`);
    } else if (normPayStatus === '2' || normPayStatus === 'pending') {
      whereConditions.push(`es.payment_status = 2`);
    } else if (normPayStatus === '3' || normPayStatus === 'failed') {
      whereConditions.push(`es.payment_status = 3`);
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const sp = `%${cleanSearch}%`;
      whereConditions.push(
        `(es.transaction_id LIKE ? OR u.first_name LIKE ? OR u.last_name LIKE ? OR CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')) LIKE ? OR t.first_name LIKE ? OR t.last_name LIKE ? OR CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, '')) LIKE ? OR t.teacher_id LIKE ? OR op.first_name LIKE ? OR op.last_name LIKE ? OR CONCAT(COALESCE(op.first_name, ''), ' ', COALESCE(op.last_name, '')) LIKE ?)`
      );
      queryParams.push(sp, sp, sp, sp, sp, sp, sp, sp, sp, sp, sp);
    }

    const joinsClause = `
      FROM employee_salary es
      LEFT JOIN user_master u ON es.user_type = 1 AND es.employee_id = u.id
      LEFT JOIN role_master r ON u.role = r.id
      LEFT JOIN teacher_master t ON es.user_type = 2 AND es.employee_id = t.id
      LEFT JOIN operator_master op ON es.user_type = 3 AND es.employee_id = op.id
      LEFT JOIN branch_master br ON COALESCE(es.branch_id, CASE WHEN es.user_type = 2 THEN t.branch_id WHEN es.user_type = 3 THEN op.branch_id ELSE u.branch_id END) = br.id
    `;
    const whereClause = `WHERE ${whereConditions.join(' AND ')}`;

    const safeLimit = Math.min(5000, Math.max(1, Number(limit) || 10));
    const safeOffset = Math.max(0, Number(offset) || 0);

    const [statsRows] = await pool.query(
      `SELECT
         COUNT(DISTINCT es.id) AS total_records,
         COALESCE(SUM(es.basic_salary), 0) AS total_basic_salary,
         COALESCE(SUM(es.total_deductions), 0) AS total_deductions,
         COALESCE(SUM(es.net_salary), 0) AS total_net_salary,
         SUM(CASE WHEN es.payment_status = 1 THEN 1 ELSE 0 END) AS paid_count,
         SUM(CASE WHEN es.payment_status = 2 THEN 1 ELSE 0 END) AS pending_count,
         SUM(CASE WHEN es.payment_status = 3 THEN 1 ELSE 0 END) AS failed_count
       ${joinsClause}
       ${whereClause}`,
      queryParams
    );

    const st = statsRows[0] || {};
    const total = Number(st.total_records || 0);

    const [rows] = await pool.query(
      `SELECT
         es.id,
         es.user_type,
         es.employee_id,
         CASE
           WHEN es.user_type = 2 THEN 'Teacher'
           WHEN es.user_type = 3 THEN 'Driver'
           ELSE 'Staff'
         END AS employee_type,
         CASE
           WHEN es.user_type = 2 THEN 'Teacher'
           WHEN es.user_type = 3 THEN 'Transport Operator'
           ELSE COALESCE(r.role_name, 'Staff')
         END AS role_name,
         CASE
           WHEN es.user_type = 2 THEN COALESCE(NULLIF(t.teacher_id, ''), CAST(t.id AS CHAR))
           WHEN es.user_type = 3 THEN CAST(op.id AS CHAR)
           ELSE CAST(u.id AS CHAR)
         END AS employee_code,
         CASE
           WHEN es.user_type = 2 THEN TRIM(CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, '')))
           WHEN es.user_type = 3 THEN TRIM(CONCAT(COALESCE(op.first_name, ''), ' ', COALESCE(op.last_name, '')))
           ELSE TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')))
         END AS employee_name,
         CASE
           WHEN es.user_type = 2 THEN COALESCE(t.primary_contact_number, '')
           WHEN es.user_type = 3 THEN COALESCE(op.phone, '')
           ELSE COALESCE(u.phone, '')
         END AS phone,
         CASE
           WHEN es.user_type = 2 THEN COALESCE(t.email_address, '')
           WHEN es.user_type = 3 THEN COALESCE(op.email, '')
           ELSE COALESCE(u.email, '')
         END AS email,
         br.branch_name,
         es.basic_salary,
         es.total_deductions,
         es.net_salary,
         es.payment_date,
         es.transaction_id,
         es.payment_status
       ${joinsClause}
       ${whereClause}
       ORDER BY es.payment_date DESC, es.id DESC
       LIMIT ? OFFSET ?`,
      [...queryParams, safeLimit, safeOffset]
    );

    const records = (rows || []).map((r) => {
      const code = Number(r.payment_status);
      const statusLabel = code === 1 ? 'Paid' : code === 2 ? 'Pending' : 'Failed';
      return {
        id: r.id,
        user_type: Number(r.user_type),
        employee_id: r.employee_id,
        employee_type: r.employee_type,
        role_name: r.role_name || r.employee_type,
        employee_code: r.employee_code || String(r.employee_id || ''),
        employee_name: r.employee_name || `Employee #${r.employee_id}`,
        phone: r.phone || '',
        email: r.email || '',
        branch_name: r.branch_name || '',
        basic_salary: Number(r.basic_salary || 0),
        total_deductions: Number(r.total_deductions || 0),
        net_salary: Number(r.net_salary || 0),
        payment_date: r.payment_date || '',
        transaction_id: r.transaction_id || '',
        payment_status: code,
        payment_status_label: statusLabel,
      };
    });

    return {
      records,
      total,
      summary: {
        totalRecords: total,
        totalBasicSalary: Number(st.total_basic_salary || 0),
        totalDeductions: Number(st.total_deductions || 0),
        totalNetSalary: Number(st.total_net_salary || 0),
        paidCount: Number(st.paid_count || 0),
        pendingCount: Number(st.pending_count || 0),
        failedCount: Number(st.failed_count || 0),
      },
    };
  }
}

module.exports = ReportModel;
