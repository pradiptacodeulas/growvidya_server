const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');

class AdminExaminationModel {
  static _admitCardTableReady = false;

  static async ensureAdmitCardRecordsTable() {
    if (AdminExaminationModel._admitCardTableReady) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`admit_card_records\` (
        \`id\` INT(11) NOT NULL AUTO_INCREMENT,
        \`school_id\` INT(11) NOT NULL,
        \`branch_id\` INT(11) DEFAULT NULL,
        \`academic_year_id\` INT(11) NOT NULL,
        \`exam_id\` INT(11) NOT NULL,
        \`class_id\` INT(11) DEFAULT NULL,
        \`section_id\` INT(11) DEFAULT NULL,
        \`student_id\` INT(11) NOT NULL,
        \`roll_number\` VARCHAR(50) DEFAULT NULL,
        \`admission_number\` VARCHAR(100) DEFAULT NULL,
        \`generated_by\` INT(11) DEFAULT NULL,
        \`generated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        \`status\` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1=Active, 4=Deleted',
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_admit_card_school_year_exam_student\` (\`school_id\`, \`academic_year_id\`, \`exam_id\`, \`student_id\`),
        KEY \`idx_admit_card_school_year\` (\`school_id\`, \`academic_year_id\`, \`status\`),
        KEY \`idx_admit_card_exam_class\` (\`exam_id\`, \`class_id\`, \`section_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    AdminExaminationModel._admitCardTableReady = true;
  }

  // =========================================================
  // 0. SCHEMA MIGRATION & BACKFILL FOR exam_result
  // =========================================================
  static async initTable() {
    try {
      await AdminExaminationModel.ensureAdmitCardRecordsTable();
      const [cols] = await pool.query(`SHOW COLUMNS FROM exam_result`);
      const existingCols = new Set(cols.map((c) => c.Field));
      const resultStatusCol = cols.find((c) => c.Field === 'result_status');

      const alterations = [];
      if (!existingCols.has('total_marks')) {
        alterations.push(`ADD COLUMN total_marks DECIMAL(8,2) DEFAULT 0`);
      }
      if (!existingCols.has('max_marks')) {
        alterations.push(`ADD COLUMN max_marks DECIMAL(8,2) DEFAULT 0`);
      }
      if (!existingCols.has('percentage')) {
        alterations.push(`ADD COLUMN percentage DECIMAL(5,2) DEFAULT 0`);
      }
      if (!existingCols.has('grade_name')) {
        alterations.push(`ADD COLUMN grade_name VARCHAR(20) DEFAULT NULL`);
      }
      if (!existingCols.has('result_status')) {
        alterations.push(
          `ADD COLUMN result_status TINYINT(1) NOT NULL DEFAULT 0 COMMENT '0 = Pending, 1 = Pass, 2 = Fail'`
        );
      }
      if (!existingCols.has('is_marksheet_generated')) {
        alterations.push(
          `ADD COLUMN is_marksheet_generated TINYINT(1) NOT NULL DEFAULT 0 COMMENT '0 = Not Generated, 1 = Generated'`
        );
      }

      if (alterations.length > 0) {
        await pool.query(`ALTER TABLE exam_result ${alterations.join(', ')}`);
      }

      if (resultStatusCol && /char|text/i.test(String(resultStatusCol.Type || ''))) {
        await pool.query(
          `UPDATE exam_result
           SET result_status = CASE
             WHEN LOWER(TRIM(IFNULL(result_status, ''))) IN ('pass', '1') THEN '1'
             WHEN LOWER(TRIM(IFNULL(result_status, ''))) IN ('fail', '2') THEN '2'
             ELSE '0'
           END`
        );
        await pool.query(
          `ALTER TABLE exam_result MODIFY COLUMN result_status TINYINT(1) NOT NULL DEFAULT 0 COMMENT '0 = Pending, 1 = Pass, 2 = Fail'`
        );
      }

      await AdminExaminationModel.backfillExamResultSummaries({ onlyUnpopulated: true });
    } catch (err) {
      console.error('[AdminExaminationModel.initTable] Error:', err.message);
    }
  }

  static async backfillExamResultSummaries({ onlyUnpopulated = false } = {}) {
    let whereSql = `WHERE er.status != 4`;
    if (onlyUnpopulated) {
      whereSql += ` AND (er.max_marks IS NULL OR er.max_marks = 0)`;
    }

    const [erRows] = await pool.query(
      `SELECT er.id, er.school_id, er.branch_id, er.exam_id, er.class_id
       FROM exam_result er
       ${whereSql}`
    );

    if (!erRows || erRows.length === 0) {
      return { updatedCount: 0 };
    }

    // Cache grade settings per school
    const [allGrades] = await pool.query(
      `SELECT id, school_id, branch_id, grade_name, min_percentage, max_percentage
       FROM grade_settings
       WHERE status != 4 AND status != 0
       ORDER BY min_percentage DESC`
    );

    let updatedCount = 0;
    for (const er of erRows) {
      // 1. Sum marks from exam_result_subject
      const [subRows] = await pool.query(
        `SELECT COALESCE(SUM(ers.marks), 0) AS total_marks,
                COUNT(DISTINCT ers.subject_id) AS subject_count
         FROM exam_result_subject ers
         WHERE ers.exam_result_id = ? AND ers.status != 4`,
        [er.id]
      );
      const totalMarks = Number((parseFloat(subRows[0]?.total_marks) || 0).toFixed(2));
      const subjectCount = parseInt(subRows[0]?.subject_count, 10) || 0;

      // 2. Sum configured max_marks from exam_subject_master + exam_subject_marks
      let configuredMax = 0;
      if (er.school_id && er.exam_id && er.class_id) {
        let cfgSql = `
          SELECT COALESCE(SUM(esm_marks.mark), 0) AS configured_max
          FROM exam_subject_master esm
          JOIN exam_subject_marks esm_marks
            ON esm_marks.exam_subject_id = esm.id
           AND esm_marks.is_check = 1
           AND esm_marks.status != 4
          WHERE esm.school_id = ?
            AND esm.exam_id = ?
            AND esm.class_id = ?
            AND esm.status != 4
        `;
        const cfgParams = [er.school_id, er.exam_id, er.class_id];
        if (er.branch_id) {
          cfgSql += ` AND esm.branch_id = ?`;
          cfgParams.push(er.branch_id);
        }
        const [cfgRows] = await pool.query(cfgSql, cfgParams);
        configuredMax = parseFloat(cfgRows[0]?.configured_max) || 0;
      }

      const maxMarks = configuredMax > 0 ? Number(configuredMax.toFixed(2)) : Number(((subjectCount || 1) * 100).toFixed(2));
      const percentage = maxMarks > 0 ? Number(((totalMarks / maxMarks) * 100).toFixed(1)) : 0;

      // 3. Match grade_name from grade_settings for er.school_id and er.branch_id
      const schoolGrades = allGrades.filter(
        (g) =>
          (Number(g.school_id) === Number(er.school_id) || g.school_id === null) &&
          (!er.branch_id || Number(g.branch_id) === Number(er.branch_id))
      );
      const gradeName = AdminExaminationModel.computeGrade(percentage, schoolGrades) || null;

      await pool.query(
        `UPDATE exam_result
         SET total_marks = ?, max_marks = ?, percentage = ?, grade_name = ?
         WHERE id = ?`,
        [totalMarks, maxMarks, percentage, gradeName, er.id]
      );
      updatedCount++;
    }

    return { updatedCount };
  }

  // =========================================================
  // HELPER: VALIDATE & RESOLVE BRANCH ID AGAINST branch_master
  // =========================================================
  static async resolveAndValidateBranchId(dbConnOrPool, schoolId, candidateBranchId = null, { allowDefaultFallback = true } = {}) {
    const db = dbConnOrPool || pool;
    if (
      candidateBranchId !== null &&
      candidateBranchId !== undefined &&
      candidateBranchId !== '' &&
      candidateBranchId !== 'all' &&
      candidateBranchId !== 0 &&
      candidateBranchId !== '0'
    ) {
      const parsedId = Number(candidateBranchId);
      if (Number.isNaN(parsedId) || parsedId <= 0) {
        const err = new Error('Invalid branch ID provided.');
        err.statusCode = 400;
        throw err;
      }
      const [bRows] = await db.query(
        `SELECT id FROM branch_master WHERE id = ? AND school_id = ? AND (status != 4 OR status IS NULL) LIMIT 1`,
        [parsedId, schoolId]
      );
      if (!bRows || bRows.length === 0) {
        const err = new Error('Invalid or unauthorized branch selected.');
        err.statusCode = 400;
        throw err;
      }
      return Number(bRows[0].id);
    }

    if (!allowDefaultFallback) {
      return null;
    }

    const [defaultRows] = await db.query(
      `SELECT id FROM branch_master WHERE school_id = ? AND (status != 4 OR status IS NULL) ORDER BY is_main_branch DESC, id ASC LIMIT 1`,
      [schoolId]
    );
    return defaultRows && defaultRows.length > 0 ? Number(defaultRows[0].id) : null;
  }

  // =========================================================
  // HELPER: GET CURRENT ACADEMIC YEAR ID
  // =========================================================
  static async getCurrentAcademicYearId(schoolId, examId, branchId = null) {
    try {
      const cleanBranchId = DataScope.parseBranchId(branchId);
      if (examId) {
        let exSql = `SELECT academic_year FROM exam_master WHERE id = ? AND school_id = ?`;
        const exParams = [examId, schoolId];
        if (cleanBranchId) {
          exSql += ` AND branch_id = ?`;
          exParams.push(cleanBranchId);
        }
        const [ex] = await pool.query(`${exSql} LIMIT 1`, exParams);
        if (ex.length > 0 && ex[0].academic_year) {
          return parseInt(ex[0].academic_year, 10);
        }
      }
      if (cleanBranchId) {
        const [branchRows] = await pool.query(
          `SELECT id FROM academic_year_master 
           WHERE school_id = ?
             AND branch_id = ?
             AND is_current = 1 
             AND (status != 4 OR status IS NULL) 
           ORDER BY id DESC LIMIT 1`,
          [schoolId, cleanBranchId]
        );
        if (branchRows.length > 0 && branchRows[0].id) {
          return branchRows[0].id;
        }
        const [branchFallback] = await pool.query(
          `SELECT id FROM academic_year_master 
           WHERE school_id = ?
             AND branch_id = ?
             AND (status != 4 OR status IS NULL) 
           ORDER BY id DESC LIMIT 1`,
          [schoolId, cleanBranchId]
        );
        if (branchFallback.length > 0 && branchFallback[0].id) {
          return branchFallback[0].id;
        }
      }
      const [rows] = await pool.query(
        `SELECT id FROM academic_year_master 
         WHERE school_id = ?
           AND is_current = 1 
           AND (status != 4 OR status IS NULL) 
         ORDER BY id DESC LIMIT 1`,
        [schoolId]
      );
      if (rows.length > 0 && rows[0].id) {
        return rows[0].id;
      }
      const [fallback] = await pool.query(
        `SELECT id FROM academic_year_master 
         WHERE school_id = ?
           AND (status != 4 OR status IS NULL) 
         ORDER BY id DESC LIMIT 1`,
        [schoolId]
      );
      if (fallback.length > 0 && fallback[0].id) {
        return fallback[0].id;
      }
    } catch (e) {
      console.error('Error fetching current academic year:', e);
    }
    return null;
  }

  // =========================================================
  // 1. GRADE SETTINGS
  // =========================================================

  static async getAllGrades(schoolId, status, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let query = `
      SELECT 
        g.id,
        g.school_id,
        g.branch_id,
        g.grade_name,
        g.min_percentage,
        g.max_percentage,
        g.status,
        g.created_on,
        bm.branch_name
      FROM grade_settings g
      LEFT JOIN branch_master bm ON bm.id = g.branch_id
      WHERE (g.school_id = ? OR ? IS NULL)
    `;
    const params = [schoolId, schoolId];

    if (cleanBranchId) {
      query += ` AND g.branch_id = ?`;
      params.push(cleanBranchId);
    }

    if (status !== undefined && status !== null && status !== '') {
      query += ` AND g.status = ?`;
      params.push(status);
    } else {
      query += ` AND (g.status != 4 OR g.status IS NULL)`;
    }

    query += ` ORDER BY g.min_percentage DESC`;
    const [rows] = await pool.query(query, params);
    return rows;
  }

  static async getGradeById(id, schoolId, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let query = `
      SELECT 
        g.id, 
        g.school_id, 
        g.branch_id, 
        g.grade_name, 
        g.min_percentage, 
        g.max_percentage, 
        g.status, 
        g.created_on,
        bm.branch_name
      FROM grade_settings g
      LEFT JOIN branch_master bm ON bm.id = g.branch_id
      WHERE g.id = ?
    `;
    const params = [id];
    if (schoolId) {
      query += ` AND (g.school_id = ? OR ? IS NULL)`;
      params.push(schoolId, schoolId);
    }
    if (cleanBranchId) {
      query += ` AND g.branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(query, params);
    return rows[0] || null;
  }

  static async createGrade({ schoolId, branchId, gradeName, minPercentage, maxPercentage, status }) {
    const resolvedBranchId = await AdminExaminationModel.resolveAndValidateBranchId(
      pool,
      schoolId,
      branchId,
      { allowDefaultFallback: true }
    );
    const query = `
      INSERT INTO grade_settings (school_id, branch_id, grade_name, min_percentage, max_percentage, status, created_on)
      VALUES (?, ?, ?, ?, ?, ?, NOW())
    `;
    const [result] = await pool.query(query, [
      schoolId,
      resolvedBranchId,
      gradeName,
      minPercentage,
      maxPercentage,
      status !== undefined ? status : 1,
    ]);
    return result.insertId;
  }

  static async updateGrade(id, { gradeName, minPercentage, maxPercentage, status, branchId, scopeBranchId = null, schoolId }) {
    const cleanScopeBranch = DataScope.parseBranchId(scopeBranchId);
    let query = `UPDATE grade_settings SET `;
    const params = [];
    const updates = [];

    if (gradeName !== undefined) {
      updates.push('grade_name = ?');
      params.push(gradeName);
    }
    if (minPercentage !== undefined) {
      updates.push('min_percentage = ?');
      params.push(minPercentage);
    }
    if (maxPercentage !== undefined) {
      updates.push('max_percentage = ?');
      params.push(maxPercentage);
    }
    if (status !== undefined) {
      updates.push('status = ?');
      params.push(status);
    }
    if (branchId !== undefined) {
      const validatedNewBranchId = await AdminExaminationModel.resolveAndValidateBranchId(
        pool,
        schoolId,
        branchId,
        { allowDefaultFallback: false }
      );
      if (validatedNewBranchId) {
        updates.push('branch_id = ?');
        params.push(validatedNewBranchId);
      }
    }

    if (updates.length === 0) return false;

    query += updates.join(', ') + ' WHERE id = ?';
    params.push(id);

    if (schoolId) {
      query += ` AND school_id = ?`;
      params.push(schoolId);
    }
    if (cleanScopeBranch) {
      query += ` AND branch_id = ?`;
      params.push(cleanScopeBranch);
    }

    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  static async deleteGrade(id, schoolId, scopeBranchId = null) {
    const cleanScopeBranch = DataScope.parseBranchId(scopeBranchId);
    let query = `UPDATE grade_settings SET status = 4 WHERE id = ?`;
    const params = [id];
    if (schoolId) {
      query += ` AND school_id = ?`;
      params.push(schoolId);
    }
    if (cleanScopeBranch) {
      query += ` AND branch_id = ?`;
      params.push(cleanScopeBranch);
    }
    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  // =========================================================
  // 2. EXAM MASTER
  // =========================================================

  static async getAllExams(schoolId, academicYear, status, branchId = null) {
    let query = `
      SELECT 
        e.id,
        e.school_id,
        e.branch_id,
        e.academic_year,
        e.exam AS exam_name,
        e.status,
        e.created_on,
        ay.academic_year AS academic_year_name,
        (SELECT COUNT(DISTINCT class_id) FROM exam_schedule WHERE exam_id = e.id) AS classes_count,
        (SELECT COUNT(id) FROM exam_schedule WHERE exam_id = e.id) AS schedules_count
      FROM exam_master e
      LEFT JOIN academic_year_master ay ON ay.id = e.academic_year
      WHERE (e.school_id = ? OR ? IS NULL)
    `;
    const params = [schoolId, schoolId];

    if (branchId) {
      query += ` AND e.branch_id = ?`;
      params.push(Number(branchId));
    }

    if (status !== undefined && status !== null && status !== '') {
      query += ` AND e.status = ?`;
      params.push(parseInt(status, 10));
    } else {
      query += ` AND (e.status != 4 OR e.status IS NULL)`;
    }

    if (
      academicYear !== undefined &&
      academicYear !== null &&
      String(academicYear).trim() !== '' &&
      String(academicYear).trim().toLowerCase() !== 'all'
    ) {
      const parsedYear = Number(academicYear);
      query += ` AND e.academic_year = ?`;
      params.push(!Number.isNaN(parsedYear) && parsedYear > 0 ? parsedYear : academicYear);
    }

    query += ` ORDER BY e.id DESC`;
    const [rows] = await pool.query(query, params);
    return rows;
  }

  static async getExamById(id, schoolId, branchId = null) {
    let query = `
      SELECT 
        e.id,
        e.school_id,
        e.branch_id,
        e.academic_year,
        e.exam AS exam_name,
        e.status,
        e.created_on,
        ay.academic_year AS academic_year_name
      FROM exam_master e
      LEFT JOIN academic_year_master ay ON ay.id = e.academic_year
      WHERE e.id = ? AND (e.status != 4 OR e.status IS NULL)
    `;
    const params = [id];
    if (schoolId) {
      query += ` AND (e.school_id = ? OR ? IS NULL)`;
      params.push(schoolId, schoolId);
    }
    if (branchId) {
      query += ` AND e.branch_id = ?`;
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(query, params);
    return rows[0] || null;
  }

  static async createExam({ schoolId, branchId, academicYear, examName, status }) {
    const resolvedBranchId = await AdminExaminationModel.resolveAndValidateBranchId(
      pool,
      schoolId,
      branchId,
      { allowDefaultFallback: true }
    );
    let resolvedYear = academicYear ? parseInt(academicYear, 10) : null;
    if (!resolvedYear) {
      resolvedYear = await AdminExaminationModel.getCurrentAcademicYearId(schoolId, null, resolvedBranchId);
    }
    const query = `
      INSERT INTO exam_master (school_id, branch_id, academic_year, exam, status, created_on)
      VALUES (?, ?, ?, ?, ?, NOW())
    `;
    const [result] = await pool.query(query, [
      schoolId,
      resolvedBranchId,
      resolvedYear,
      examName,
      status !== undefined ? parseInt(status, 10) : 1,
    ]);
    return result.insertId;
  }

  static async updateExam(id, { academicYear, examName, status, schoolId, branchId = null }) {
    let query = `UPDATE exam_master SET `;
    const params = [];
    const updates = [];

    if (academicYear !== undefined) {
      updates.push('academic_year = ?');
      params.push(academicYear);
    }
    if (examName !== undefined) {
      updates.push('exam = ?');
      params.push(examName);
    }
    if (status !== undefined) {
      updates.push('status = ?');
      params.push(parseInt(status, 10));
    }

    if (updates.length === 0) return false;

    query += updates.join(', ') + ' WHERE id = ?';
    params.push(id);

    if (schoolId) {
      query += ` AND (school_id = ? OR ? IS NULL)`;
      params.push(schoolId, schoolId);
    }
    if (branchId) {
      query += ` AND branch_id = ?`;
      params.push(Number(branchId));
    }

    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  static async deleteExam(id, schoolId, branchId = null) {
    // Check if student marks are recorded for this exam
    let marksQuery = `SELECT id FROM exam_result WHERE exam_id = ? AND status != 4`;
    const marksParams = [id];
    if (schoolId) {
      marksQuery += ` AND (school_id = ? OR ? IS NULL)`;
      marksParams.push(schoolId, schoolId);
    }
    if (branchId) {
      marksQuery += ` AND branch_id = ?`;
      marksParams.push(Number(branchId));
    }
    marksQuery += ` LIMIT 1`;
    const [hasMarks] = await pool.query(marksQuery, marksParams);
    if (hasMarks.length > 0) {
      const err = new Error('Cannot delete this exam because student marks have already been recorded for it.');
      err.statusCode = 400;
      throw err;
    }

    let query = `UPDATE exam_master SET status = 4 WHERE id = ?`;
    const params = [id];
    if (schoolId) {
      query += ` AND (school_id = ? OR ? IS NULL)`;
      params.push(schoolId, schoolId);
    }
    if (branchId) {
      query += ` AND branch_id = ?`;
      params.push(Number(branchId));
    }
    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  // =========================================================
  // 3. EXAM TYPES (Theory, Practical, Assessment, Viva, etc.)
  // =========================================================

  static async getAllExamTypes(schoolId, examId, status, branchId = null) {
    let query = `
      SELECT 
        et.id,
        et.school_id,
        et.branch_id,
        et.academic_year,
        et.exam_id,
        et.exam_type,
        et.sort_order,
        et.status,
        et.created_at,
        e.exam AS exam_name
      FROM exam_type_master et
      LEFT JOIN exam_master e ON e.id = et.exam_id
      WHERE (et.school_id = ? OR ? IS NULL)
    `;
    const params = [schoolId, schoolId];

    if (branchId) {
      query += ` AND et.branch_id = ?`;
      params.push(Number(branchId));
    }

    if (status !== undefined && status !== null && status !== '') {
      query += ` AND et.status = ?`;
      params.push(status);
    } else {
      query += ` AND et.status != 4`;
    }

    if (examId) {
      query += ` AND et.exam_id = ?`;
      params.push(examId);
    }

    query += ` ORDER BY et.sort_order ASC, et.id ASC`;
    const [rows] = await pool.query(query, params);
    return rows;
  }

  static async getExamTypeById(id, schoolId, branchId = null) {
    let query = `
      SELECT 
        et.id,
        et.school_id,
        et.branch_id,
        et.academic_year,
        et.exam_id,
        et.exam_type,
        et.sort_order,
        et.status,
        et.created_at,
        e.exam AS exam_name
      FROM exam_type_master et
      LEFT JOIN exam_master e ON e.id = et.exam_id
      WHERE et.id = ?
    `;
    const params = [id];
    if (schoolId) {
      query += ` AND (et.school_id = ? OR ? IS NULL)`;
      params.push(schoolId, schoolId);
    }
    if (branchId) {
      query += ` AND et.branch_id = ?`;
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(query, params);
    return rows[0] || null;
  }

  static async createExamType({ schoolId, branchId, academicYear, examId, examType, sortOrder, status }) {
    let candidateBranchId = DataScope.parseBranchId(branchId);
    if (!candidateBranchId && examId) {
      const [exRows] = await pool.query(
        `SELECT branch_id FROM exam_master WHERE id = ? AND school_id = ? LIMIT 1`,
        [examId, schoolId]
      );
      if (exRows && exRows[0]?.branch_id) candidateBranchId = Number(exRows[0].branch_id);
    }
    const resolvedBranchId = await AdminExaminationModel.resolveAndValidateBranchId(
      pool,
      schoolId,
      candidateBranchId,
      { allowDefaultFallback: true }
    );
    let resolvedYear = academicYear ? parseInt(academicYear, 10) : null;
    if (!resolvedYear) {
      resolvedYear = await AdminExaminationModel.getCurrentAcademicYearId(schoolId, examId, resolvedBranchId);
    }
    const query = `
      INSERT INTO exam_type_master (school_id, branch_id, academic_year, exam_id, exam_type, sort_order, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
    `;
    const [result] = await pool.query(query, [
      schoolId,
      resolvedBranchId,
      resolvedYear,
      examId,
      examType,
      sortOrder || 1,
      status !== undefined ? status : 1,
    ]);
    return result.insertId;
  }

  static async updateExamType(id, { academicYear, examId, examType, sortOrder, status, schoolId, branchId = null }) {
    let query = `UPDATE exam_type_master SET `;
    const params = [];
    const updates = [];

    if (academicYear !== undefined) {
      updates.push('academic_year = ?');
      params.push(academicYear);
    }
    if (examId !== undefined) {
      updates.push('exam_id = ?');
      params.push(examId);
    }
    if (examType !== undefined) {
      updates.push('exam_type = ?');
      params.push(examType);
    }
    if (sortOrder !== undefined) {
      updates.push('sort_order = ?');
      params.push(sortOrder);
    }
    if (status !== undefined) {
      updates.push('status = ?');
      params.push(status);
    }

    if (updates.length === 0) return false;

    query += updates.join(', ') + ' WHERE id = ?';
    params.push(id);

    if (schoolId) {
      query += ` AND (school_id = ? OR ? IS NULL)`;
      params.push(schoolId, schoolId);
    }
    if (branchId) {
      query += ` AND branch_id = ?`;
      params.push(Number(branchId));
    }

    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  static async deleteExamType(id, schoolId, branchId = null) {
    // Check if this exam type is used in student results
    let marksQuery = `SELECT ers.id FROM exam_result_subject ers
       JOIN exam_result er ON er.id = ers.exam_result_id
       WHERE ers.exam_type_id = ? AND ers.status != 4 AND er.status != 4`;
    const marksParams = [id];
    if (schoolId) {
      marksQuery += ` AND (er.school_id = ? OR ? IS NULL)`;
      marksParams.push(schoolId, schoolId);
    }
    if (branchId) {
      marksQuery += ` AND er.branch_id = ?`;
      marksParams.push(Number(branchId));
    }
    marksQuery += ` LIMIT 1`;
    const [usedInMarks] = await pool.query(marksQuery, marksParams);
    if (usedInMarks.length > 0) {
      const err = new Error('Cannot delete this exam type because student results have already been recorded with it.');
      err.statusCode = 400;
      throw err;
    }

    let query = `UPDATE exam_type_master SET status = 4 WHERE id = ?`;
    const params = [id];
    if (schoolId) {
      query += ` AND (school_id = ? OR ? IS NULL)`;
      params.push(schoolId, schoolId);
    }
    if (branchId) {
      query += ` AND branch_id = ?`;
      params.push(Number(branchId));
    }
    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  // =========================================================
  // 4. EXAM SUBJECTS & MARKS CONFIGURATION
  // =========================================================

  static async getExamSubjectsList(schoolId, examId, classId, branchId = null) {
    let query = `
      SELECT 
        esm.id,
        esm.school_id,
        esm.branch_id,
        esm.exam_id,
        esm.class_id,
        esm.status,
        esm.created_at,
        e.exam AS exam_name,
        c.class_name,
        COUNT(DISTINCT esmarks.subject_id) AS subjects_count,
        COALESCE(SUM(esmarks.mark), 0) AS total_max_marks
      FROM exam_subject_master esm
      LEFT JOIN exam_master e ON e.id = esm.exam_id
      LEFT JOIN class_master c ON c.id = esm.class_id
      LEFT JOIN exam_subject_marks esmarks ON esmarks.exam_subject_id = esm.id AND esmarks.status != 4
      WHERE (esm.school_id = ? OR ? IS NULL)
        AND esm.status != 4
    `;
    const params = [schoolId, schoolId];

    if (branchId) {
      query += ` AND esm.branch_id = ?`;
      params.push(Number(branchId));
    }

    if (examId) {
      query += ` AND esm.exam_id = ?`;
      params.push(examId);
    }
    if (classId) {
      query += ` AND esm.class_id = ?`;
      params.push(classId);
    }

    query += `
      GROUP BY esm.id, esm.school_id, esm.branch_id, esm.exam_id, esm.class_id, esm.status, esm.created_at, e.exam, c.class_name
      ORDER BY esm.id DESC
    `;
    const [rows] = await pool.query(query, params);
    return rows;
  }

  static async isExamPatternLocked({ schoolId, examId, classId, branchId = null }) {
    if (!schoolId || !examId || !classId) {
      return { isLocked: false, lockReason: null };
    }

    // 1. Check if student marks are already recorded for this exam and class
    let resQuery = `SELECT id FROM exam_result WHERE school_id = ? AND exam_id = ? AND class_id = ? AND status != 4`;
    const resParams = [schoolId, examId, classId];
    if (branchId) {
      resQuery += ` AND branch_id = ?`;
      resParams.push(Number(branchId));
    }
    resQuery += ` LIMIT 1`;
    const [results] = await pool.query(resQuery, resParams);
    if (results.length > 0) {
      return {
        isLocked: true,
        lockReason: 'Student marks have already been recorded for this exam and class.',
      };
    }

    // 2. Check if student attendance is already marked for this exam and class
    let attQuery = `SELECT id FROM exam_attendance WHERE school_id = ? AND exam_id = ? AND class_id = ? AND status != 4`;
    const attParams = [schoolId, examId, classId];
    if (branchId) {
      attQuery += ` AND branch_id = ?`;
      attParams.push(Number(branchId));
    }
    attQuery += ` LIMIT 1`;
    const [attendance] = await pool.query(attQuery, attParams);
    if (attendance.length > 0) {
      return {
        isLocked: true,
        lockReason: 'Exam attendance has already been recorded for this exam and class.',
      };
    }

    // 3. Check if exam schedule has already taken place or been completed
    let schedQuery = `SELECT id, date, status FROM exam_schedule 
       WHERE school_id = ? AND exam_id = ? AND class_id = ? AND (status != 4 OR status IS NULL)
         AND (status = 2 OR date < CURDATE() OR (date = CURDATE() AND end_time <= CURTIME()))`;
    const schedParams = [schoolId, examId, classId];
    if (branchId) {
      schedQuery += ` AND branch_id = ?`;
      schedParams.push(Number(branchId));
    }
    schedQuery += ` LIMIT 1`;
    const [schedules] = await pool.query(schedQuery, schedParams);
    if (schedules.length > 0) {
      return {
        isLocked: true,
        lockReason: 'The exam schedule for this class has already taken place or been marked completed.',
      };
    }

    return { isLocked: false, lockReason: null };
  }

  static async getTeacherAssignedSubjectIds({ schoolId, teacherId, classId, branchId = null }) {
    if (!teacherId || !classId) return [];
    try {
      const cleanBranchId = DataScope.parseBranchId(branchId);
      let sql = `
        SELECT DISTINCT COALESCE(sm_target.id, tca.subject_id) AS subject_id 
        FROM teacher_class_assign tca 
        LEFT JOIN subject_master sm_assigned ON sm_assigned.id = tca.subject_id AND sm_assigned.school_id = tca.school_id
        LEFT JOIN subject_master sm_target ON (
          sm_target.school_id = tca.school_id
          AND (
            sm_target.id = tca.subject_id 
            OR (LOWER(TRIM(sm_target.subject_name)) = LOWER(TRIM(sm_assigned.subject_name)) 
                AND sm_target.class_id = tca.class_id 
                AND sm_target.status = 1
                ${cleanBranchId ? 'AND sm_target.branch_id = ?' : ''})
          )
        ) 
        WHERE tca.school_id = ? 
          AND tca.teacher_id = ? 
          AND tca.class_id = ? 
          AND tca.status = 1
      `;
      const params = [];
      if (cleanBranchId) {
        params.push(cleanBranchId);
      }
      params.push(schoolId, teacherId, classId);
      if (cleanBranchId) {
        sql += ` AND tca.branch_id = ?`;
        params.push(cleanBranchId);
      }
      const [rows] = await pool.query(sql, params);
      return rows.map((r) => Number(r.subject_id)).filter(Boolean);
    } catch (e) {
      console.error('Error in getTeacherAssignedSubjectIds:', e.message);
      return [];
    }
  }

  static async getExamSubjectConfig({ schoolId, examId, classId, configuredOnly = false, teacherId = null, branchId = null }) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const lockStatus = await AdminExaminationModel.isExamPatternLocked({ schoolId, examId, classId, branchId: cleanBranchId });

    // 1. Get existing exam_subject_master if exists
    let masterQuery = `SELECT id, status FROM exam_subject_master 
       WHERE school_id = ? 
         AND exam_id = ? 
         AND class_id = ? 
         AND status != 4`;
    const masterParams = [schoolId, examId, classId];
    if (cleanBranchId) {
      masterQuery += ` AND branch_id = ?`;
      masterParams.push(cleanBranchId);
    }
    masterQuery += ` LIMIT 1`;
    const [existingMaster] = await pool.query(masterQuery, masterParams);

    const masterId = existingMaster.length > 0 ? existingMaster[0].id : null;
    const masterStatus = existingMaster.length > 0 ? existingMaster[0].status : null;
    const isMasterActive = masterStatus !== null && Number(masterStatus) !== 4;

    let configuredMarks = [];
    if (masterId && isMasterActive) {
      let marksSql = `SELECT subject_id, exam_type_id, mark, mark AS full_mark, is_check 
         FROM exam_subject_marks 
         WHERE exam_subject_id = ? AND school_id = ? AND status != 4`;
      const marksParams = [masterId, schoolId];
      if (cleanBranchId) {
        marksSql += ` AND branch_id = ?`;
        marksParams.push(cleanBranchId);
      }
      const [marks] = await pool.query(marksSql, marksParams);
      configuredMarks = marks;
    }

    // If configuredOnly is requested and no active exam_subject_master or no marks found
    if (configuredOnly && (!masterId || !isMasterActive || configuredMarks.length === 0)) {
      return {
        examSubjectMasterId: masterId,
        status: masterStatus,
        hasConfig: false,
        isLocked: lockStatus.isLocked,
        lockReason: lockStatus.lockReason,
        subjects: [],
        examTypes: [],
        configuredMarks: [],
      };
    }

    // 2. Get subjects
    let subjects = [];
    if (configuredOnly && masterId) {
      let confSubSql = `SELECT DISTINCT sm.id AS subject_id, sm.subject_name 
         FROM subject_master sm
         JOIN exam_subject_marks esm_marks ON esm_marks.subject_id = sm.id
         WHERE esm_marks.exam_subject_id = ? 
           AND esm_marks.school_id = ?
           AND esm_marks.status != 4 
           AND (esm_marks.is_check = 1 OR esm_marks.mark > 0)
           AND sm.school_id = ?
           AND sm.class_id = ?
           AND sm.status != 4`;
      const confSubParams = [masterId, schoolId, schoolId, classId];
      if (cleanBranchId) {
        confSubSql += ` AND sm.branch_id = ?`;
        confSubParams.push(cleanBranchId);
      }
      confSubSql += ` ORDER BY sm.sort_order ASC, sm.id ASC`;
      const [confSubs] = await pool.query(confSubSql, confSubParams);
      subjects = confSubs || [];
    } else {
      // For Add / Edit screen: load non-deleted (status != 4) subjects for this specific class
      let allSubSql = `SELECT id AS subject_id, subject_name 
         FROM subject_master 
         WHERE school_id = ? 
           AND class_id = ?
           AND status != 4`;
      const allSubParams = [schoolId, classId];
      if (cleanBranchId) {
        allSubSql += ` AND branch_id = ?`;
        allSubParams.push(cleanBranchId);
      }
      allSubSql += ` ORDER BY sort_order ASC, id ASC`;
      const [allSubs] = await pool.query(allSubSql, allSubParams);
      subjects = allSubs || [];
    }

    // 3. Get exam types for this exam
    let examTypeQuery = `
      SELECT id AS exam_type_id, exam_type, sort_order, status 
      FROM exam_type_master 
      WHERE school_id = ? 
        AND status != 4
    `;
    const examTypeParams = [schoolId];
    if (cleanBranchId) {
      examTypeQuery += ` AND branch_id = ?`;
      examTypeParams.push(cleanBranchId);
    }
    if (examId) {
      examTypeQuery += ` AND (exam_id = ? OR exam_id = 0)`;
      examTypeParams.push(examId);
    }
    examTypeQuery += ` ORDER BY sort_order ASC, id ASC`;
    let [examTypes] = await pool.query(examTypeQuery, examTypeParams);
    examTypes = examTypes || [];

    const configuredTypeIds = new Set(
      (configuredMarks || [])
        .filter(
          (cm) =>
            (Number(cm.is_check) === 1 || cm.is_check === true || cm.is_check === '1') &&
            Number(cm.mark) > 0
        )
        .map((cm) => Number(cm.exam_type_id))
    );

    if (configuredOnly && configuredTypeIds.size > 0) {
      // Return only exam types actually configured for this exam & class
      examTypes = examTypes.filter((et) => configuredTypeIds.has(Number(et.exam_type_id)));
    } else if (!configuredOnly) {
      // For locked (read-only) historical configs, preserve already-configured types;
      // otherwise on Add / Edit Exam Subject, show ONLY active (status = 1) exam types.
      if (lockStatus.isLocked) {
        examTypes = examTypes.filter(
          (et) => Number(et.status) === 1 || configuredTypeIds.has(Number(et.exam_type_id))
        );
      } else {
        examTypes = examTypes.filter((et) => Number(et.status) === 1);
      }
    }

    // Attach full mark for each exam type from configuredMarks
    const examTypesWithMarks = examTypes.map((et) => {
      const foundMark = configuredMarks.find((cm) => cm.exam_type_id === et.exam_type_id && cm.mark > 0);
      return {
        ...et,
        mark: foundMark ? foundMark.mark : (et.mark || null),
      };
    });

    let assignedSubjectIds = null;
    if (teacherId) {
      assignedSubjectIds = await AdminExaminationModel.getTeacherAssignedSubjectIds({
        schoolId,
        branchId: cleanBranchId,
        teacherId,
        classId,
      });
    }

    const taggedSubjects = subjects.map((sub) => ({
      ...sub,
      isEditable: teacherId ? assignedSubjectIds.includes(Number(sub.subject_id)) : true,
    }));

    return {
      examSubjectMasterId: masterId,
      status: masterStatus,
      hasConfig: isMasterActive && configuredMarks.length > 0 && subjects.length > 0,
      isLocked: lockStatus.isLocked,
      lockReason: lockStatus.lockReason,
      subjects: taggedSubjects,
      examTypes: examTypesWithMarks,
      configuredMarks,
      assignedSubjectIds: teacherId ? assignedSubjectIds : null,
      isTeacherUser: Boolean(teacherId),
    };
  }

  static async saveExamSubjectConfig({ schoolId, branchId, examId, classId, items }) {
    const cleanBranchId = DataScope.parseBranchId(branchId);

    // Security check: Lock pattern if exam is conducted / marks recorded
    const lockStatus = await AdminExaminationModel.isExamPatternLocked({
      schoolId,
      branchId: cleanBranchId,
      examId,
      classId,
    });
    if (lockStatus.isLocked) {
      const err = new Error(`This exam pattern is locked and cannot be modified: ${lockStatus.lockReason}`);
      err.statusCode = 400;
      throw err;
    }

    // Filter valid marks (must be checked and mark > 0)
    const validItems = (items || []).filter(
      (it) =>
        (it.isCheck === 1 || it.is_check === 1 || it.isCheck === true || it.is_check === true) &&
        (parseInt(it.mark, 10) > 0)
    );

    if (validItems.length === 0) {
      const err = new Error('Cannot configure exam subjects without marks. Please specify marks greater than 0 for at least one subject.');
      err.statusCode = 400;
      throw err;
    }

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      // Validate exam_master belongs to school (& branch if scoped)
      let examSql = `SELECT id, branch_id FROM exam_master WHERE id = ? AND school_id = ? AND (status != 4 OR status IS NULL)`;
      const examParams = [examId, schoolId];
      if (cleanBranchId) {
        examSql += ` AND branch_id = ?`;
        examParams.push(cleanBranchId);
      }
      const [eRows] = await connection.query(`${examSql} LIMIT 1`, examParams);
      if (!eRows || eRows.length === 0) {
        const err = new Error('Selected exam does not belong to the authorized school and branch.');
        err.statusCode = 400;
        throw err;
      }

      const resolvedBranchId = await AdminExaminationModel.resolveAndValidateBranchId(
        connection,
        schoolId,
        cleanBranchId || eRows[0].branch_id,
        { allowDefaultFallback: true }
      );

      // Validate class_master belongs to school and branch
      let clsSql = `SELECT id FROM class_master WHERE id = ? AND school_id = ? AND (status != 4 OR status IS NULL)`;
      const clsParams = [classId, schoolId];
      if (resolvedBranchId) {
        clsSql += ` AND branch_id = ?`;
        clsParams.push(resolvedBranchId);
      }
      const [clsRows] = await connection.query(`${clsSql} LIMIT 1`, clsParams);
      if (!clsRows || clsRows.length === 0) {
        const err = new Error('Selected class does not belong to the authorized school and branch.');
        err.statusCode = 400;
        throw err;
      }

      // Reject inactive, deleted, or cross-branch exam types
      const submittedTypeIds = [
        ...new Set(
          validItems
            .map((it) => Number(it.examTypeId || it.exam_type_id))
            .filter((id) => !Number.isNaN(id) && id > 0)
        ),
      ];
      if (submittedTypeIds.length > 0) {
        let typeSql = `SELECT id FROM exam_type_master WHERE id IN (?) AND school_id = ? AND status = 1`;
        const typeParams = [submittedTypeIds, schoolId];
        if (resolvedBranchId) {
          typeSql += ` AND branch_id = ?`;
          typeParams.push(resolvedBranchId);
        }
        const [activeTypeRows] = await connection.query(typeSql, typeParams);
        const activeTypeIdSet = new Set((activeTypeRows || []).map((r) => Number(r.id)));
        const hasInvalidType = submittedTypeIds.some((id) => !activeTypeIdSet.has(id));
        if (hasInvalidType) {
          const err = new Error('Inactive or unauthorized exam types cannot be selected for exam subject configuration.');
          err.statusCode = 400;
          throw err;
        }
      }

      // Validate all submitted subjects belong to school, class, and branch
      const submittedSubjectIds = [
        ...new Set(
          validItems
            .map((it) => Number(it.subjectId || it.subject_id))
            .filter((id) => !Number.isNaN(id) && id > 0)
        ),
      ];
      if (submittedSubjectIds.length > 0) {
        let subSql = `SELECT id FROM subject_master WHERE id IN (?) AND school_id = ? AND class_id = ? AND status != 4`;
        const subParams = [submittedSubjectIds, schoolId, classId];
        if (resolvedBranchId) {
          subSql += ` AND branch_id = ?`;
          subParams.push(resolvedBranchId);
        }
        const [validSubRows] = await connection.query(subSql, subParams);
        const validSubSet = new Set((validSubRows || []).map((r) => Number(r.id)));
        const hasInvalidSub = submittedSubjectIds.some((id) => !validSubSet.has(id));
        if (hasInvalidSub) {
          const err = new Error('One or more selected subjects do not belong to this class and branch.');
          err.statusCode = 400;
          throw err;
        }
      }

      // 1. Get or create exam_subject_master scoped by school_id and branch_id
      let existingSql = `SELECT id FROM exam_subject_master WHERE exam_id = ? AND class_id = ? AND school_id = ?`;
      const existingParams = [examId, classId, schoolId];
      if (resolvedBranchId) {
        existingSql += ` AND branch_id = ?`;
        existingParams.push(resolvedBranchId);
      }
      const [existing] = await connection.query(`${existingSql} LIMIT 1`, existingParams);

      let examSubjectId;
      if (existing.length > 0) {
        examSubjectId = existing[0].id;
        let reactivateSql = `UPDATE exam_subject_master SET status = 1 WHERE id = ? AND school_id = ?`;
        const reactivateParams = [examSubjectId, schoolId];
        if (resolvedBranchId) {
          reactivateSql += ` AND branch_id = ?`;
          reactivateParams.push(resolvedBranchId);
        }
        await connection.query(reactivateSql, reactivateParams);
      } else {
        const [ins] = await connection.query(
          `INSERT INTO exam_subject_master (school_id, branch_id, exam_id, class_id, status, created_at) VALUES (?, ?, ?, ?, 1, NOW())`,
          [schoolId, resolvedBranchId, examId, classId]
        );
        examSubjectId = ins.insertId;
      }

      // 2. Delete existing exam_subject_marks scoped to school and branch
      let delMarksSql = `DELETE FROM exam_subject_marks WHERE exam_subject_id = ? AND school_id = ?`;
      const delMarksParams = [examSubjectId, schoolId];
      if (resolvedBranchId) {
        delMarksSql += ` AND branch_id = ?`;
        delMarksParams.push(resolvedBranchId);
      }
      await connection.query(delMarksSql, delMarksParams);

      // 3. Bulk insert new configured marks
      const values = validItems.map((it) => [
        schoolId,
        resolvedBranchId,
        examSubjectId,
        it.subjectId || it.subject_id,
        1,
        it.examTypeId || it.exam_type_id,
        parseInt(it.mark, 10),
        1,
        new Date(),
      ]);

      const insertQuery = `
        INSERT INTO exam_subject_marks (school_id, branch_id, exam_subject_id, subject_id, is_check, exam_type_id, mark, status, created_on)
        VALUES ?
      `;
      await connection.query(insertQuery, [values]);

      await connection.commit();
      return examSubjectId;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  static async deleteExamSubject(id, schoolId = null, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      // Security check: Verify record exists in caller's school & branch BEFORE any mutations
      let checkQuery = `SELECT school_id, branch_id, exam_id, class_id FROM exam_subject_master WHERE id = ? AND status != 4`;
      const checkParams = [id];
      if (schoolId) {
        checkQuery += ` AND school_id = ?`;
        checkParams.push(schoolId);
      }
      if (cleanBranchId) {
        checkQuery += ` AND branch_id = ?`;
        checkParams.push(cleanBranchId);
      }
      const [existing] = await connection.query(`${checkQuery} LIMIT 1`, checkParams);
      if (!existing || existing.length === 0) {
        await connection.rollback();
        return false;
      }

      const lockStatus = await AdminExaminationModel.isExamPatternLocked({
        schoolId: existing[0].school_id,
        examId: existing[0].exam_id,
        classId: existing[0].class_id,
        branchId: cleanBranchId || existing[0].branch_id,
      });
      if (lockStatus.isLocked) {
        const err = new Error(`Cannot delete this exam configuration: ${lockStatus.lockReason}`);
        err.statusCode = 400;
        throw err;
      }

      let marksUpdSql = `UPDATE exam_subject_marks SET status = 4 WHERE exam_subject_id = ?`;
      const marksUpdParams = [id];
      if (schoolId) {
        marksUpdSql += ` AND school_id = ?`;
        marksUpdParams.push(schoolId);
      }
      if (cleanBranchId) {
        marksUpdSql += ` AND branch_id = ?`;
        marksUpdParams.push(cleanBranchId);
      }
      await connection.query(marksUpdSql, marksUpdParams);

      let updateSql = `UPDATE exam_subject_master SET status = 4 WHERE id = ?`;
      const updateParams = [id];
      if (schoolId) {
        updateSql += ` AND school_id = ?`;
        updateParams.push(schoolId);
      }
      if (cleanBranchId) {
        updateSql += ` AND branch_id = ?`;
        updateParams.push(cleanBranchId);
      }
      const [res] = await connection.query(updateSql, updateParams);
      await connection.commit();
      return res.affectedRows > 0;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  // =========================================================
  // 5. EXAM SCHEDULES
  // =========================================================

  static async getExamSchedules({ schoolId, examId, classId, subjectId, academicYearId, teacherId, assignedOnly = false, branchId = null }) {
    let query = `
      SELECT 
        es.id,
        es.school_id,
        es.academic_year_id,
        es.exam_id,
        es.class_id,
        es.subject_id,
        es.date,
        es.start_time,
        es.end_time,
        es.status,
        es.created_on,
        e.exam AS exam_name,
        e.academic_year AS exam_academic_year,
        c.class_name,
        s.subject_name,
        ay.academic_year AS academic_year_name
      FROM exam_schedule es
      LEFT JOIN exam_master e ON e.id = es.exam_id
      LEFT JOIN class_master c ON c.id = es.class_id
      LEFT JOIN subject_master s ON s.id = es.subject_id
      LEFT JOIN academic_year_master ay ON ay.id = COALESCE(NULLIF(es.academic_year_id, 0), e.academic_year)
      WHERE es.school_id = ?
        AND (es.status != 4 OR es.status IS NULL)
    `;
    const params = [schoolId];

    if (examId) {
      query += ` AND es.exam_id = ?`;
      params.push(examId);
    }
    if (classId) {
      query += ` AND es.class_id = ?`;
      params.push(classId);
    }
    if (subjectId) {
      query += ` AND es.subject_id = ?`;
      params.push(subjectId);
    }
    if (academicYearId) {
      query += ` AND (es.academic_year_id = ? OR (es.academic_year_id IS NULL AND e.academic_year = ?) OR (es.academic_year_id = 0 AND e.academic_year = ?))`;
      params.push(academicYearId, academicYearId, academicYearId);
    }
    if (branchId) {
      query += ` AND es.branch_id = ?`;
      params.push(Number(branchId));
    }

    query += ` GROUP BY es.id ORDER BY es.date ASC, es.start_time ASC, es.id ASC`;
    const [rows] = await pool.query(query, params);

    if (teacherId && classId) {
      const assignedSubjectIds = await AdminExaminationModel.getTeacherAssignedSubjectIds({
        schoolId,
        branchId,
        teacherId,
        classId,
      });

      let mappedRows = rows.map((row) => ({
        ...row,
        isEditable: assignedSubjectIds.includes(Number(row.subject_id)),
      }));

      if (assignedOnly) {
        mappedRows = mappedRows.filter((row) => row.isEditable);
      }

      return mappedRows;
    }

    if (teacherId && !classId && assignedOnly) {
      const cleanBranchId = DataScope.parseBranchId(branchId);
      let tcaSql = `SELECT DISTINCT subject_id, class_id FROM teacher_class_assign WHERE school_id = ? AND teacher_id = ? AND status = 1`;
      const tcaParams = [schoolId, teacherId];
      if (cleanBranchId) {
        tcaSql += ` AND branch_id = ?`;
        tcaParams.push(cleanBranchId);
      }
      const [assignRows] = await pool.query(tcaSql, tcaParams);
      const assignedMap = new Set(assignRows.map((r) => `${r.class_id}_${r.subject_id}`));
      return rows
        .filter((row) => assignedMap.has(`${row.class_id}_${row.subject_id}`))
        .map((row) => ({ ...row, isEditable: true }));
    }

    return rows.map((row) => ({
      ...row,
      isEditable: true,
    }));
  }

  static async getExamScheduleById(id, schoolId, branchId = null) {
    let query = `
      SELECT 
        es.id,
        es.school_id,
        es.branch_id,
        es.academic_year_id,
        es.exam_id,
        es.class_id,
        es.subject_id,
        es.date,
        es.start_time,
        es.end_time,
        es.status,
        es.created_on,
        e.exam AS exam_name,
        c.class_name,
        s.subject_name
      FROM exam_schedule es
      LEFT JOIN exam_master e ON e.id = es.exam_id
      LEFT JOIN class_master c ON c.id = es.class_id
      LEFT JOIN subject_master s ON s.id = es.subject_id
      WHERE es.id = ? AND (es.status != 4 OR es.status IS NULL)
    `;
    const params = [id];
    if (schoolId) {
      query += ` AND es.school_id = ?`;
      params.push(schoolId);
    }
    if (branchId) {
      query += ` AND es.branch_id = ?`;
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(query, params);
    return rows[0] || null;
  }

  static async createExamSchedule({
    schoolId,
    academicYearId,
    examId,
    classId,
    subjectId,
    date,
    startTime,
    endTime,
    status,
    branchId = null,
  }) {
    let candidateBranchId = DataScope.parseBranchId(branchId);
    if (!candidateBranchId && classId) {
      try {
        const [cls] = await pool.query(
          'SELECT branch_id FROM class_master WHERE id = ? AND school_id = ? LIMIT 1',
          [classId, schoolId]
        );
        if (cls && cls[0]?.branch_id) candidateBranchId = Number(cls[0].branch_id);
      } catch (_) {}
    }
    if (!candidateBranchId && examId) {
      try {
        const [ex] = await pool.query(
          'SELECT branch_id FROM exam_master WHERE id = ? AND school_id = ? LIMIT 1',
          [examId, schoolId]
        );
        if (ex && ex[0]?.branch_id) candidateBranchId = Number(ex[0].branch_id);
      } catch (_) {}
    }
    const resolvedBranchId = await AdminExaminationModel.resolveAndValidateBranchId(
      pool,
      schoolId,
      candidateBranchId,
      { allowDefaultFallback: true }
    );
    let resolvedYear = academicYearId ? parseInt(academicYearId, 10) : null;
    if (!resolvedYear) {
      resolvedYear = await AdminExaminationModel.getCurrentAcademicYearId(schoolId, examId, resolvedBranchId);
    }
    const query = `
      INSERT INTO exam_schedule (school_id, branch_id, academic_year_id, exam_id, class_id, subject_id, date, start_time, end_time, status, created_on)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
    `;
    const [result] = await pool.query(query, [
      schoolId,
      resolvedBranchId,
      resolvedYear,
      examId,
      classId,
      subjectId,
      date,
      startTime,
      endTime,
      status !== undefined ? status : 1,
    ]);
    return result.insertId;
  }

  static async updateExamSchedule(id, {
    academicYearId,
    examId,
    classId,
    subjectId,
    date,
    startTime,
    endTime,
    status,
    schoolId,
    branchId = null,
  }) {
    let query = `UPDATE exam_schedule SET `;
    const params = [];
    const updates = [];

    if (academicYearId !== undefined) {
      updates.push('academic_year_id = ?');
      params.push(academicYearId);
    }
    if (examId !== undefined) {
      updates.push('exam_id = ?');
      params.push(examId);
    }
    if (classId !== undefined) {
      updates.push('class_id = ?');
      params.push(classId);
    }
    if (subjectId !== undefined) {
      updates.push('subject_id = ?');
      params.push(subjectId);
    }
    if (date !== undefined) {
      updates.push('date = ?');
      params.push(date);
    }
    if (startTime !== undefined) {
      updates.push('start_time = ?');
      params.push(startTime);
    }
    if (endTime !== undefined) {
      updates.push('end_time = ?');
      params.push(endTime);
    }
    if (status !== undefined) {
      updates.push('status = ?');
      params.push(status);
    }

    if (updates.length === 0) return false;

    query += updates.join(', ') + ' WHERE id = ?';
    params.push(id);

    if (schoolId) {
      query += ` AND school_id = ?`;
      params.push(schoolId);
    }

    if (branchId) {
      query += ` AND branch_id = ?`;
      params.push(Number(branchId));
    }

    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  static async deleteExamSchedule(id, schoolId, branchId = null) {
    let query = `UPDATE exam_schedule SET status = 4 WHERE id = ?`;
    const params = [id];
    if (schoolId) {
      query += ` AND school_id = ?`;
      params.push(schoolId);
    }
    if (branchId) {
      query += ` AND branch_id = ?`;
      params.push(Number(branchId));
    }
    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  // =========================================================
  // 5. EXAM ATTENDANCE
  // =========================================================

  static async getStudentsForExamAttendance({ schoolId, examId, classId, sectionId, subjectId, examScheduleId, academicYearId, roster, page = 1, limit = 10, search, teacherId, branchId = null }) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    // 1. Query existing attendance records for this exam & class (and subject if provided)
    let attQuery = `
      SELECT 
        ea.id AS attendance_id,
        ea.student_id,
        ea.subject_id,
        ea.attendance_status,
        sm.admission_number AS admission_no,
        sm.roll_number AS roll_no,
        sm.first_name,
        sm.last_name,
        sm.picture,
        sm.section AS section_id,
        cm.class_name,
        sec.section_name,
        sub_master.subject_name
      FROM exam_attendance ea
      LEFT JOIN student_master sm ON sm.id = ea.student_id
      LEFT JOIN class_master cm ON cm.id = ea.class_id
      LEFT JOIN section_master sec ON sec.id = sm.section
      LEFT JOIN subject_master sub_master ON sub_master.id = ea.subject_id
      WHERE ea.status != 4
        AND ea.school_id = ?
        AND ea.exam_id = ?
        AND ea.class_id = ?
    `;
    const attParams = [schoolId, examId, classId];
    if (academicYearId) {
      attQuery += ` AND (ea.academic_year_id = ? OR (ea.academic_year_id IS NULL AND EXISTS (SELECT 1 FROM exam_master em WHERE em.id = ea.exam_id AND em.academic_year = ?)))`;
      attParams.push(academicYearId, academicYearId);
    }
    if (subjectId) {
      attQuery += ` AND ea.subject_id = ?`;
      attParams.push(subjectId);
    }
    if (sectionId) {
      attQuery += ` AND sm.section = ?`;
      attParams.push(sectionId);
    }
    if (cleanBranchId) {
      attQuery += ` AND ea.branch_id = ? AND sm.branch_id = ?`;
      attParams.push(cleanBranchId, cleanBranchId);
    }
    if (search && String(search).trim()) {
      const sp = `%${String(search).trim()}%`;
      attQuery += ` AND (sm.first_name LIKE ? OR sm.last_name LIKE ? OR CONCAT(sm.first_name, ' ', sm.last_name) LIKE ? OR sm.admission_number LIKE ? OR sm.roll_number LIKE ? OR cm.class_name LIKE ? OR sec.section_name LIKE ?)`;
      attParams.push(sp, sp, sp, sp, sp, sp, sp);
    }
    attQuery += ` ORDER BY sec.sort_order ASC, sec.section_name ASC, CAST(sm.roll_number AS UNSIGNED) ASC, sm.first_name ASC`;
    const [attRows] = await pool.query(attQuery, attParams);

    const hasAttendance = attRows.length > 0;

    // 2. If roster is requested (e.g. for AddExamAttendance marking form)
    if (roster) {
      // First verify that an active exam schedule exists for this exam, class (and subject if provided)
      let schedQuery = `
        SELECT id, subject_id, date, start_time, end_time 
        FROM exam_schedule 
        WHERE school_id = ? AND exam_id = ? AND class_id = ? AND (status != 4 OR status IS NULL)
      `;
      const schedParams = [schoolId, examId, classId];
      if (branchId) {
        schedQuery += ` AND branch_id = ?`;
        schedParams.push(Number(branchId));
      }
      if (academicYearId) {
        schedQuery += ` AND (academic_year_id = ? OR academic_year_id = 0 OR academic_year_id IS NULL)`;
        schedParams.push(academicYearId);
      }
      if (subjectId) {
        schedQuery += ` AND subject_id = ?`;
        schedParams.push(subjectId);
      }
      if (examScheduleId) {
        schedQuery += ` AND id = ?`;
        schedParams.push(examScheduleId);
      }
      schedQuery += ` ORDER BY id ASC`;
      const [scheduleRows] = await pool.query(schedQuery, schedParams);

      if (!scheduleRows || scheduleRows.length === 0) {
        return {
          subjects: [],
          students: [],
          rawAttendance: [],
          hasAttendance: false,
          isLocked: false,
          hasSchedule: false,
          examSchedule: null,
          message: 'No active exam schedule found for the selected exam, class, and subject.',
        };
      }

      let studentQuery = `
        SELECT 
          s.id AS student_id,
          s.school_id,
          s.first_name,
          s.last_name,
          s.picture,
          s.admission_number AS admission_no,
          s.roll_number AS roll_no,
          s.class AS class_id,
          s.section AS section_id,
          c.class_name,
          sec.section_name
        FROM student_master s
        LEFT JOIN class_master c ON c.id = s.class
        LEFT JOIN section_master sec ON sec.id = s.section
        WHERE s.school_id = ?
          AND s.class = ?
          AND s.status IN (1, 2)
      `;
      const studentParams = [schoolId, classId];
      if (academicYearId) {
        studentQuery += ` AND (s.academic_year = ? OR s.academic_year IS NULL)`;
        studentParams.push(academicYearId);
      } else {
        studentQuery += ` AND s.status = 1`;
      }
      if (sectionId) {
        studentQuery += ` AND s.section = ?`;
        studentParams.push(sectionId);
      }
      if (branchId) {
        studentQuery += ` AND s.branch_id = ?`;
        studentParams.push(Number(branchId));
      }
      studentQuery += ` ORDER BY sec.sort_order ASC, sec.section_name ASC, CAST(s.roll_number AS UNSIGNED) ASC, s.first_name ASC`;
      const [students] = await pool.query(studentQuery, studentParams);

      const studentAttMap = {};
      attRows.forEach((row) => {
        studentAttMap[row.student_id] = row.attendance_status;
      });

      const studentsWithAttendance = students.map((st) => ({
        ...st,
        attendance_status: studentAttMap[st.student_id] !== undefined ? studentAttMap[st.student_id] : null,
        subjectAttendance: studentAttMap[st.student_id] !== undefined ? { [subjectId]: studentAttMap[st.student_id] } : {},
      }));

      let isSubjectEditable = true;
      if (teacherId && classId && subjectId) {
        const assignedSubjectIds = await AdminExaminationModel.getTeacherAssignedSubjectIds({
          schoolId,
          branchId: cleanBranchId,
          teacherId,
          classId,
        });
        isSubjectEditable = assignedSubjectIds.includes(Number(subjectId));
      }

      return {
        subjects: [],
        students: studentsWithAttendance,
        rawAttendance: attRows,
        hasAttendance,
        isLocked: hasAttendance,
        hasSchedule: true,
        examSchedule: scheduleRows[0] || null,
        isSubjectEditable,
        isTeacherUser: Boolean(teacherId),
      };
    }

    // 3. For ExamAttendance view table: return existing records matrix if attendance exists
    if (hasAttendance) {
      // Query all distinct subjects for this exam & class so all column headers exist
      let subQuery = `
        SELECT DISTINCT ea.subject_id, sub.subject_name 
        FROM exam_attendance ea 
        LEFT JOIN subject_master sub ON sub.id = ea.subject_id 
        WHERE ea.status != 4 AND ea.school_id = ? AND ea.exam_id = ? AND ea.class_id = ?
      `;
      const subParams = [schoolId, examId, classId];
      if (cleanBranchId) {
        subQuery += ` AND ea.branch_id = ?`;
        subParams.push(cleanBranchId);
      }
      if (academicYearId) {
        subQuery += ` AND (ea.academic_year_id = ? OR (ea.academic_year_id IS NULL AND EXISTS (SELECT 1 FROM exam_master em WHERE em.id = ea.exam_id AND em.academic_year = ?)))`;
        subParams.push(academicYearId, academicYearId);
      }
      subQuery += ` ORDER BY ea.subject_id ASC`;
      const [allExamSubjects] = await pool.query(subQuery, subParams);

      const subjectMap = {};
      if (allExamSubjects && allExamSubjects.length > 0) {
        allExamSubjects.forEach((sub) => {
          subjectMap[sub.subject_id] = {
            subject_id: sub.subject_id,
            subject_name: sub.subject_name || `Subject #${sub.subject_id}`,
          };
        });
      }

      const studentMap = new Map();

      attRows.forEach((row) => {
        if (row.subject_id && !subjectMap[row.subject_id]) {
          subjectMap[row.subject_id] = {
            subject_id: row.subject_id,
            subject_name: row.subject_name || `Subject #${row.subject_id}`,
          };
        }

        if (!studentMap.has(row.student_id)) {
          studentMap.set(row.student_id, {
            student_id: row.student_id,
            admission_no: row.admission_no || '',
            roll_no: row.roll_no || '',
            first_name: row.first_name || '',
            last_name: row.last_name || '',
            picture: row.picture || null,
            class_name: row.class_name || '',
            section_id: row.section_id || null,
            section_name: row.section_name || '',
            attendance_status: row.attendance_status,
            subjectAttendance: {},
          });
        }

        studentMap.get(row.student_id).subjectAttendance[row.subject_id] = row.attendance_status;
      });

      const allStudents = Array.from(studentMap.values());
      const total = allStudents.length;
      const numLimit = Math.max(1, Number(limit) || 10);
      const numPage = Math.max(1, Number(page) || 1);
      const totalPages = Math.ceil(total / numLimit) || 1;
      const offset = (numPage - 1) * numLimit;
      const paginatedStudents = allStudents.slice(offset, offset + numLimit);

      return {
        subjects: Object.values(subjectMap),
        students: paginatedStudents,
        rawAttendance: attRows,
        hasAttendance: true,
        isLocked: true,
        total,
        page: numPage,
        limit: numLimit,
        totalPages,
      };
    }

    // Default: return empty data if no attendance records exist
    return {
      subjects: [],
      students: [],
      rawAttendance: [],
      hasAttendance: false,
      isLocked: false,
      total: 0,
      page: Number(page) || 1,
      limit: Number(limit) || 10,
      totalPages: 1,
    };
  }

  static async saveExamAttendanceBatch({
    schoolId,
    branchId,
    academicYearId,
    examId,
    classId,
    sectionId,
    subjectId,
    examScheduleId,
    records,
    userRole = '',
    isTeacher = false,
    isAdminOrSchool = null,
  }) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      const cleanBranchId = DataScope.parseBranchId(branchId);
      let candidateBranchId = cleanBranchId;
      if (!candidateBranchId) {
        const [eRows] = await connection.query(
          `SELECT branch_id FROM exam_master WHERE id = ? AND school_id = ? LIMIT 1`,
          [examId, schoolId]
        );
        candidateBranchId = eRows[0]?.branch_id || null;
      }
      const resolvedBranchId = await AdminExaminationModel.resolveAndValidateBranchId(
        connection,
        schoolId,
        candidateBranchId,
        { allowDefaultFallback: true }
      );

      if (!subjectId) {
        throw new Error('Subject ID is required to save exam attendance.');
      }

      // 1. Resolve academic_year_id
      let resolvedYearId = academicYearId ? parseInt(academicYearId, 10) : null;
      if (!resolvedYearId) {
        resolvedYearId = await AdminExaminationModel.getCurrentAcademicYearId(schoolId, examId, resolvedBranchId);
      }

      // 2. Fetch exam_schedule_id and date directly from exam_schedule table scoped by school_id and branch_id
      let resolvedScheduleId = examScheduleId ? parseInt(examScheduleId, 10) : null;
      let scheduleDate = null;

      let schedSql;
      let schedParams;
      if (resolvedScheduleId) {
        schedSql = `SELECT id, date FROM exam_schedule WHERE id = ? AND school_id = ? AND (status != 4 OR status IS NULL)`;
        schedParams = [resolvedScheduleId, schoolId];
      } else {
        schedSql = `SELECT id, date FROM exam_schedule 
           WHERE school_id = ?
             AND exam_id = ? 
             AND class_id = ? 
             AND subject_id = ? 
             AND (academic_year_id = ? OR academic_year_id = 0 OR academic_year_id IS NULL)
             AND (status != 4 OR status IS NULL)`;
        schedParams = [schoolId, examId, classId, subjectId, resolvedYearId];
      }
      if (resolvedBranchId) {
        schedSql += ` AND branch_id = ?`;
        schedParams.push(resolvedBranchId);
      }
      schedSql += ` ORDER BY id DESC LIMIT 1`;
      let [schedRows] = await connection.query(schedSql, schedParams);

      if (!schedRows || schedRows.length === 0) {
        let fbSql = `SELECT id, date FROM exam_schedule 
           WHERE school_id = ?
             AND exam_id = ? 
             AND class_id = ? 
             AND subject_id = ? 
             AND (status != 4 OR status IS NULL)`;
        const fbParams = [schoolId, examId, classId, subjectId];
        if (resolvedBranchId) {
          fbSql += ` AND branch_id = ?`;
          fbParams.push(resolvedBranchId);
        }
        fbSql += ` ORDER BY id DESC LIMIT 1`;
        const [fallbackRows] = await connection.query(fbSql, fbParams);
        schedRows = fallbackRows;
      }

      if (schedRows && schedRows.length > 0) {
        resolvedScheduleId = schedRows[0].id;
        scheduleDate = schedRows[0].date;
      }

      if (!resolvedScheduleId) {
        await connection.rollback();
        const err = new Error('Cannot save attendance: No active exam schedule found for this exam, class, and subject in this branch. Please schedule the exam first.');
        err.statusCode = 400;
        throw err;
      }

      // 3. Date & Role-Based Validation:
      // No one (including Admin, Staff, and Teachers) can record attendance before the scheduled exam date.
      // School Administration (Super Admin, Admin, School Staff) can record or update attendance on or after the exam date.
      // Teachers can record attendance on the exam date; past exams cannot be altered by teachers without admin intervention.
      const normalizedRole = String(userRole || '').toLowerCase().trim();
      const resolvedIsAdmin =
        isAdminOrSchool !== null
          ? Boolean(isAdminOrSchool)
          : (!isTeacher ||
             normalizedRole.includes('admin') ||
             normalizedRole === 'school' ||
             normalizedRole === 'super admin' ||
             normalizedRole === 'staff');

      if (scheduleDate) {
        const now = new Date();
        const year = now.getFullYear();
        const month = String(now.getMonth() + 1).padStart(2, '0');
        const day = String(now.getDate()).padStart(2, '0');
        const todayStr = `${year}-${month}-${day}`;

        let examDateStr = '';
        if (typeof scheduleDate === 'string') {
          examDateStr = scheduleDate.slice(0, 10);
        } else if (scheduleDate instanceof Date) {
          const ey = scheduleDate.getFullYear();
          const em = String(scheduleDate.getMonth() + 1).padStart(2, '0');
          const ed = String(scheduleDate.getDate()).padStart(2, '0');
          examDateStr = `${ey}-${em}-${ed}`;
        }

        if (examDateStr && todayStr < examDateStr) {
          await connection.rollback();
          const err = new Error(
            `Attendance Locked: Exam attendance cannot be recorded before the scheduled exam date (${examDateStr}).`
          );
          err.statusCode = 400;
          throw err;
        }

        if (!resolvedIsAdmin && examDateStr && todayStr > examDateStr) {
          await connection.rollback();
          const err = new Error(
            `Attendance Locked: The scheduled exam date (${examDateStr}) has passed. Staff and teachers cannot alter past exam attendance. Please contact the school administration for any corrections.`
          );
          err.statusCode = 403;
          throw err;
        }
      }

      // 3b. Strictly verify all submitted students belong to (schoolId, resolvedBranchId)
      const submittedStudentIds = [
        ...new Set(
          (records || [])
            .map((r) => Number(r?.studentId))
            .filter((id) => Number.isInteger(id) && id > 0)
        ),
      ];
      if (submittedStudentIds.length > 0) {
        let stuCheckSql = `SELECT id FROM student_master WHERE id IN (?) AND school_id = ? AND status != 4`;
        const stuCheckParams = [submittedStudentIds, schoolId];
        if (resolvedBranchId) {
          stuCheckSql += ` AND branch_id = ?`;
          stuCheckParams.push(resolvedBranchId);
        }
        const [validStudents] = await connection.query(stuCheckSql, stuCheckParams);
        const validStudentSet = new Set((validStudents || []).map((r) => Number(r.id)));
        const hasUnauthorizedStudent = submittedStudentIds.some((sid) => !validStudentSet.has(sid));
        if (hasUnauthorizedStudent) {
          const err = new Error('One or more selected students do not belong to the authorized school and branch.');
          err.statusCode = 403;
          throw err;
        }
      }

      // 4. Upsert attendance records for each submitted student (safe for multi-section and updates)
      for (const rec of records) {
        const { studentId, attendanceStatus } = rec;
        const statusVal = attendanceStatus !== undefined && attendanceStatus !== null ? attendanceStatus : 1;

        // Check if attendance already exists for this specific student, exam, and subject within branch
        let existAttSql = `SELECT id FROM exam_attendance 
           WHERE school_id = ?
             AND exam_id = ?
             AND class_id = ?
             AND subject_id = ?
             AND student_id = ?
             AND status != 4`;
        const existAttParams = [schoolId, examId, classId, subjectId, studentId];
        if (resolvedBranchId) {
          existAttSql += ` AND branch_id = ?`;
          existAttParams.push(resolvedBranchId);
        }
        existAttSql += ` LIMIT 1`;
        const [existingStudentAtt] = await connection.query(existAttSql, existAttParams);

        if (existingStudentAtt && existingStudentAtt.length > 0) {
          // Update existing record
          let updAttSql = `UPDATE exam_attendance 
             SET attendance_status = ?, exam_schedule_id = ?, academic_year_id = ?, branch_id = COALESCE(branch_id, ?)
             WHERE id = ? AND school_id = ?`;
          const updAttParams = [statusVal, resolvedScheduleId, resolvedYearId || 1, resolvedBranchId, existingStudentAtt[0].id, schoolId];
          if (resolvedBranchId) {
            updAttSql += ` AND branch_id = ?`;
            updAttParams.push(resolvedBranchId);
          }
          await connection.query(updAttSql, updAttParams);
        } else {
          // Insert new record
          await connection.query(
            `INSERT INTO exam_attendance (school_id, branch_id, exam_id, class_id, academic_year_id, student_id, subject_id, exam_schedule_id, attendance_status, status, created_on)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW())`,
            [
              schoolId,
              resolvedBranchId,
              examId,
              classId,
              resolvedYearId || 1,
              studentId,
              subjectId,
              resolvedScheduleId,
              statusVal,
            ]
          );
        }
      }

      await connection.commit();
      return true;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  // =========================================================
  // 6. EXAM RESULTS & MARKS
  // =========================================================

  static async getExamResultsList({ schoolId, examId, classId, sectionId, academicYearId, branchId = null }) {
    await AdminExaminationModel.initTable();
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let query = `
      SELECT 
        er.id,
        er.school_id,
        er.academic_year_id,
        er.student_id,
        er.exam_id,
        er.class_id,
        er.total_marks,
        er.max_marks,
        er.percentage,
        er.grade_name,
        er.result_status,
        er.is_marksheet_generated,
        er.status,
        er.created_on,
        s.first_name,
        s.last_name,
        s.admission_number AS admission_no,
        s.roll_number AS roll_no,
        c.class_name,
        sec.section_name,
        e.exam AS exam_name
      FROM exam_result er
      LEFT JOIN student_master s ON s.id = er.student_id
      LEFT JOIN class_master c ON c.id = er.class_id
      LEFT JOIN section_master sec ON sec.id = s.section
      LEFT JOIN exam_master e ON e.id = er.exam_id
      WHERE er.school_id = ?
        AND er.status != 4
    `;
    const params = [schoolId];

    if (examId) {
      query += ` AND er.exam_id = ?`;
      params.push(examId);
    }
    if (classId) {
      query += ` AND er.class_id = ?`;
      params.push(classId);
    }
    if (sectionId) {
      query += ` AND s.section = ?`;
      params.push(sectionId);
    }
    if (academicYearId) {
      query += ` AND er.academic_year_id = ?`;
      params.push(academicYearId);
    }
    if (cleanBranchId) {
      query += ` AND er.branch_id = ? AND s.branch_id = ?`;
      params.push(cleanBranchId, cleanBranchId);
    }

    query += ` ORDER BY s.roll_number ASC, s.first_name ASC`;
    const [results] = await pool.query(query, params);

    if (results.length === 0) {
      return { subjects: [], results: [] };
    }

    const resultIds = results.map((r) => r.id);
    let marksRowsSql = `SELECT 
         ers.id,
         ers.exam_result_id,
         ers.subject_id,
         ers.exam_type_id,
         ers.marks,
         ers.grade_id,
         sub.subject_name,
         et.exam_type,
         g.grade_name
       FROM exam_result_subject ers
       LEFT JOIN subject_master sub ON sub.id = ers.subject_id
       LEFT JOIN exam_type_master et ON et.id = ers.exam_type_id
       LEFT JOIN grade_settings g ON g.id = ers.grade_id
       WHERE ers.exam_result_id IN (?) AND ers.school_id = ? AND ers.status != 4`;
    const marksRowsParams = [resultIds, schoolId];
    if (cleanBranchId) {
      marksRowsSql += ` AND ers.branch_id = ?`;
      marksRowsParams.push(cleanBranchId);
    }
    const [marksRows] = await pool.query(marksRowsSql, marksRowsParams);

    let gradeSql = `
      SELECT id, grade_name, min_percentage, max_percentage
      FROM grade_settings
      WHERE (school_id = ? OR ? IS NULL) AND status != 4 AND status != 0
    `;
    const gradeParams = [schoolId, schoolId];
    if (cleanBranchId) {
      gradeSql += ` AND branch_id = ?`;
      gradeParams.push(cleanBranchId);
    }
    gradeSql += ` ORDER BY min_percentage DESC`;
    const [schoolGrades] = await pool.query(gradeSql, gradeParams);

    const subjectsMap = {};
    const componentMaxMap = {};

    if (classId) {
      let classSubsSql = `SELECT id AS subject_id, subject_name FROM subject_master WHERE class_id = ? AND school_id = ? AND status = 1`;
      const classSubsParams = [classId, schoolId];
      if (cleanBranchId) {
        classSubsSql += ` AND branch_id = ?`;
        classSubsParams.push(cleanBranchId);
      }
      classSubsSql += ` ORDER BY sort_order ASC, id ASC`;
      const [classSubs] = await pool.query(classSubsSql, classSubsParams);
      classSubs.forEach((s) => {
        subjectsMap[s.subject_id] = {
          subject_id: s.subject_id,
          subject_name: s.subject_name,
          max_marks: 100,
        };
      });
    }

    // Check configured subject marks
    if (examId && classId) {
      try {
        let configMarksQuery = `SELECT esm_marks.subject_id, esm_marks.exam_type_id, esm_marks.mark
           FROM exam_subject_master esm
           JOIN exam_subject_marks esm_marks ON esm_marks.exam_subject_id = esm.id AND esm_marks.status != 4 AND esm_marks.is_check = 1
           WHERE esm.school_id = ?
             AND esm.exam_id = ? AND esm.class_id = ? AND esm.status != 4`;
        const configMarksParams = [schoolId, examId, classId];
        if (cleanBranchId) {
          configMarksQuery += ` AND esm.branch_id = ?`;
          configMarksParams.push(cleanBranchId);
        }
        const [configMarks] = await pool.query(configMarksQuery, configMarksParams);
        const subjectMaxSum = {};
        configMarks.forEach((cm) => {
          const mVal = parseFloat(cm.mark) || 0;
          subjectMaxSum[cm.subject_id] = (subjectMaxSum[cm.subject_id] || 0) + mVal;
          componentMaxMap[`${cm.subject_id}_${cm.exam_type_id || 'null'}`] = mVal;
        });
        Object.entries(subjectMaxSum).forEach(([subId, sumVal]) => {
          if (subjectsMap[subId]) {
            subjectsMap[subId].max_marks = sumVal || 100;
          }
        });
      } catch (err) {
        console.error('Error fetching configured max marks:', err);
      }
    }

    marksRows.forEach((m) => {
      if (m.subject_id && !subjectsMap[m.subject_id]) {
        subjectsMap[m.subject_id] = {
          subject_id: m.subject_id,
          subject_name: m.subject_name || `Subject #${m.subject_id}`,
          max_marks: 100,
        };
      }
    });

    const subjectsList = Object.values(subjectsMap);
    const totalPossibleMaxMarks = subjectsList.reduce((acc, sub) => acc + (parseFloat(sub.max_marks) || 100), 0);

    const resultsWithMarks = results.map((r) => {
      const studentMarks = marksRows.filter((m) => m.exam_result_id === r.id);
      const subjectTotals = {};
      let overallTotal = 0;

      studentMarks.forEach((m) => {
        const subMax = parseFloat(subjectsMap[m.subject_id]?.max_marks) || 100;
        const compMax =
          componentMaxMap[`${m.subject_id}_${m.exam_type_id || 'null'}`] || subMax;
        const mVal = parseFloat(m.marks) || 0;
        const compPct = compMax > 0 ? Number(((mVal / compMax) * 100).toFixed(1)) : 0;
        const compGrade =
          m.grade_name || AdminExaminationModel.computeGrade(compPct, schoolGrades) || '';

        if (!subjectTotals[m.subject_id]) {
          subjectTotals[m.subject_id] = {
            subject_id: m.subject_id,
            subject_name: subjectsMap[m.subject_id]?.subject_name || m.subject_name || '',
            total_marks: 0,
            max_marks: subMax,
            percentage: 0,
            grade_name: '',
            components: [],
          };
        }
        subjectTotals[m.subject_id].total_marks += mVal;
        subjectTotals[m.subject_id].components.push({
          id: m.id,
          exam_type_id: m.exam_type_id,
          exam_type: m.exam_type || 'General',
          marks: mVal,
          max_marks: compMax,
          percentage: compPct,
          grade_name: compGrade,
        });
        overallTotal += mVal;
      });

      Object.values(subjectTotals).forEach((st) => {
        const pct = st.max_marks > 0 ? Number(((st.total_marks / st.max_marks) * 100).toFixed(1)) : 0;
        st.percentage = pct;
        st.grade_name = AdminExaminationModel.computeGrade(pct, schoolGrades) || '';
      });

      const storedMax = parseFloat(r.max_marks) || 0;
      const storedTotal = parseFloat(r.total_marks) || 0;
      const finalObtained = overallTotal > 0 ? overallTotal : storedTotal;
      const maxMarks =
        storedMax > 0
          ? storedMax
          : totalPossibleMaxMarks > 0
          ? totalPossibleMaxMarks
          : subjectsList.length * 100 || 100;
      const calculatedPercentage = maxMarks > 0 ? Number(((finalObtained / maxMarks) * 100).toFixed(1)) : 0;
      const percentage =
        r.percentage !== null && r.percentage !== undefined && storedMax > 0
          ? Number(parseFloat(r.percentage).toFixed(1))
          : calculatedPercentage;
      const overallGrade =
        r.grade_name || AdminExaminationModel.computeGrade(percentage, schoolGrades) || null;
      const numStatus = Number(r.result_status);
      const resultStatus = numStatus === 1 ? 1 : numStatus === 2 ? 2 : 0;

      return {
        ...r,
        subjectMarks: studentMarks,
        subjectTotals,
        total_marks: finalObtained,
        total_marks_obtained: finalObtained,
        grandTotal: finalObtained,
        max_marks: maxMarks,
        maxMarks: maxMarks,
        percentage: percentage,
        grade_name: overallGrade,
        result_status: resultStatus,
        is_marksheet_generated: Number(r.is_marksheet_generated) === 1 ? 1 : 0,
        subjects_evaluated: Object.keys(subjectTotals).length,
      };
    });

    return {
      subjects: subjectsList,
      results: resultsWithMarks,
      grades: schoolGrades,
    };
  }

  static async getStudentMarksheet({ studentId, examId, schoolId = null, branchId = null }) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    // 1. Get student & exam meta
    let metaQuery = `
      SELECT 
        s.id AS student_id,
        s.school_id,
        s.branch_id,
        s.first_name,
        s.last_name,
        s.admission_number AS admission_no,
        s.roll_number AS roll_no,
        s.date_of_birth AS dob,
        s.gender,
        c.class_name,
        sec.section_name,
        e.id AS exam_id,
        e.exam AS exam_name,
        er.id AS exam_result_id
      FROM student_master s
      LEFT JOIN class_master c ON c.id = s.class
      LEFT JOIN section_master sec ON sec.id = s.section
      LEFT JOIN exam_result er ON er.student_id = s.id AND er.exam_id = ? AND er.school_id = s.school_id AND er.status != 4
      LEFT JOIN exam_master e ON e.id = ? AND e.school_id = s.school_id
      WHERE s.id = ?
    `;
    const metaParams = [examId, examId, studentId];
    if (schoolId) {
      metaQuery += ` AND s.school_id = ?`;
      metaParams.push(schoolId);
    }
    if (cleanBranchId) {
      metaQuery += ` AND s.branch_id = ? AND (e.id IS NULL OR e.branch_id = ?)`;
      metaParams.push(cleanBranchId, cleanBranchId);
    }
    const [metaRows] = await pool.query(metaQuery, metaParams);
    if (metaRows.length === 0) return null;

    const studentInfo = metaRows[0];

    // 2. Get subject-wise marks breakdown
    let subjectMarks = [];
    if (studentInfo.exam_result_id) {
      let marksQuery = `
        SELECT 
          ers.id,
          ers.subject_id,
          ers.exam_type_id,
          ers.marks,
          ers.grade_id,
          sub.subject_name,
          et.exam_type,
          g.grade_name
        FROM exam_result_subject ers
        LEFT JOIN subject_master sub ON sub.id = ers.subject_id
        LEFT JOIN exam_type_master et ON et.id = ers.exam_type_id
        LEFT JOIN grade_settings g ON g.id = ers.grade_id
        WHERE ers.exam_result_id = ? AND ers.status != 4
      `;
      const marksParams = [studentInfo.exam_result_id];
      if (schoolId) {
        marksQuery += ` AND ers.school_id = ?`;
        marksParams.push(schoolId);
      }
      if (cleanBranchId) {
        marksQuery += ` AND ers.branch_id = ?`;
        marksParams.push(cleanBranchId);
      }
      marksQuery += ` ORDER BY sub.subject_name ASC, et.sort_order ASC`;
      const [mRows] = await pool.query(marksQuery, marksParams);
      subjectMarks = mRows;
    }

    // 3. Get subject-wise exam attendance for this student and exam
    let attSql = `SELECT subject_id, attendance_status
       FROM exam_attendance
       WHERE student_id = ? AND exam_id = ? AND status != 4`;
    const attParams = [studentId, examId];
    if (schoolId) {
      attSql += ` AND school_id = ?`;
      attParams.push(schoolId);
    }
    if (cleanBranchId) {
      attSql += ` AND branch_id = ?`;
      attParams.push(cleanBranchId);
    }
    attSql += ` ORDER BY id DESC`;
    const [attendanceRows] = await pool.query(attSql, attParams);

    const attendanceMap = {};
    for (const r of attendanceRows) {
      if (attendanceMap[r.subject_id] === undefined) {
        attendanceMap[r.subject_id] = Number(r.attendance_status);
      }
    }

    return {
      student: studentInfo,
      marks: subjectMarks,
      attendance: attendanceMap,
    };
  }

  static async saveStudentMarksBatch({ schoolId, branchId, academicYearId, examId, classId, studentMarksList }) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      let candidateBranchId =
        branchId && branchId !== 'all' ? Number(branchId) : null;
      if (!candidateBranchId && examId) {
        const [eRows] = await connection.query(
          `SELECT branch_id FROM exam_master WHERE id = ? AND school_id = ? LIMIT 1`,
          [examId, schoolId]
        );
        candidateBranchId = eRows[0]?.branch_id || null;
      }
      if (!candidateBranchId && classId) {
        const [cRows] = await connection.query(
          `SELECT branch_id FROM class_master WHERE id = ? AND school_id = ? LIMIT 1`,
          [classId, schoolId]
        );
        candidateBranchId = cRows[0]?.branch_id || null;
      }

      // Strictly verify resolvedBranchId exists in branch_master for this school
      const resolvedBranchId = await AdminExaminationModel.resolveAndValidateBranchId(
        connection,
        schoolId,
        candidateBranchId,
        { allowDefaultFallback: true }
      );

      let resolvedYearId = academicYearId ? parseInt(academicYearId, 10) : null;
      if (!resolvedYearId) {
        resolvedYearId = await AdminExaminationModel.getCurrentAcademicYearId(schoolId, examId, resolvedBranchId);
      }

      // Fetch all grades for automatic grade assignment
      let gradeSql = `
        SELECT id, grade_name, min_percentage, max_percentage 
        FROM grade_settings 
        WHERE (school_id = ? OR ? IS NULL) AND (status != 4 AND status != 0)
      `;
      const gradeQueryParams = [schoolId, schoolId];
      if (resolvedBranchId) {
        gradeSql += ` AND branch_id = ?`;
        gradeQueryParams.push(resolvedBranchId);
      }
      gradeSql += ` ORDER BY min_percentage DESC`;
      const [grades] = await connection.query(gradeSql, gradeQueryParams);

      for (const item of studentMarksList) {
        const { studentId, marksPerSubject } = item;

        // Verify student belongs to school and validate student branch_id against branch_master
        const [stuRows] = await connection.query(
          `SELECT id, branch_id FROM student_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
          [studentId, schoolId]
        );
        if (!stuRows || stuRows.length === 0) {
          const err = new Error('Student record not found in this school.');
          err.statusCode = 400;
          throw err;
        }
        const stuBranchId = stuRows[0].branch_id ? Number(stuRows[0].branch_id) : null;
        if (stuBranchId && resolvedBranchId && stuBranchId !== resolvedBranchId) {
          const err = new Error('Student does not belong to the selected branch.');
          err.statusCode = 400;
          throw err;
        }
        const validatedStudentBranchId = stuBranchId
          ? await AdminExaminationModel.resolveAndValidateBranchId(
              connection,
              schoolId,
              stuBranchId,
              { allowDefaultFallback: true }
            )
          : resolvedBranchId;

        // 1. Get or create exam_result record
        let examResultId;
        const [existingResult] = await connection.query(
          `SELECT id FROM exam_result WHERE exam_id = ? AND student_id = ? AND school_id = ?`,
          [examId, studentId, schoolId]
        );

        if (existingResult.length > 0) {
          examResultId = existingResult[0].id;
          if (validatedStudentBranchId) {
            await connection.query(
              `UPDATE exam_result SET branch_id = COALESCE(branch_id, ?) WHERE id = ? AND school_id = ?`,
              [validatedStudentBranchId, examResultId, schoolId]
            );
          }
        } else {
          const [insResult] = await connection.query(
            `INSERT INTO exam_result (school_id, branch_id, academic_year_id, student_id, exam_id, class_id, status, created_on)
             VALUES (?, ?, ?, ?, ?, ?, 1, NOW())`,
            [schoolId, validatedStudentBranchId, resolvedYearId, studentId, examId, classId]
          );
          examResultId = insResult.insertId;
        }

        // 2. Fetch already recorded marks for this exam_result to prevent modification
        const [existingMarksRows] = await connection.query(
          `SELECT subject_id, exam_type_id FROM exam_result_subject WHERE exam_result_id = ? AND status != 4`,
          [examResultId]
        );
        const existingKeySet = new Set(
          existingMarksRows.map((r) => `${r.subject_id}_${r.exam_type_id || 'null'}`)
        );

        // 3. Insert ONLY new subject marks with validated branch_id
        if (Array.isArray(marksPerSubject) && marksPerSubject.length > 0) {
          for (const sm of marksPerSubject) {
            const key = `${sm.subjectId}_${sm.examTypeId || 'null'}`;
            if (existingKeySet.has(key)) {
              // Already submitted mark cannot be modified
              continue;
            }

            const marksVal = parseFloat(sm.marks) || 0;
            const maxMarks = parseFloat(sm.maxMarks) || 100;
            const percentage = (marksVal / maxMarks) * 100;

            // Determine grade
            let matchedGradeId = sm.gradeId || null;
            if (!matchedGradeId) {
              for (const g of grades) {
                if (percentage >= g.min_percentage && percentage <= g.max_percentage) {
                  matchedGradeId = g.id;
                  break;
                }
              }
            }

            await connection.query(
              `INSERT INTO exam_result_subject (school_id, branch_id, exam_result_id, subject_id, exam_type_id, marks, grade_id, status, created_on)
               VALUES (?, ?, ?, ?, ?, ?, ?, 1, NOW())`,
              [
                schoolId,
                validatedStudentBranchId,
                examResultId,
                sm.subjectId,
                sm.examTypeId || null,
                marksVal,
                matchedGradeId,
              ]
            );
          }
        }

        // 4. Calculate and persist summary columns on exam_result
        const [totRows] = await connection.query(
          `SELECT COALESCE(SUM(marks), 0) AS total_marks,
                  COUNT(DISTINCT subject_id) AS subject_count
           FROM exam_result_subject
           WHERE exam_result_id = ? AND status != 4`,
          [examResultId]
        );
        const totalMarks = Number((parseFloat(totRows[0]?.total_marks) || 0).toFixed(2));
        const evaluatedSubjectsCount = parseInt(totRows[0]?.subject_count, 10) || 0;

        let cfgMaxSql = `
          SELECT COALESCE(SUM(esm_marks.mark), 0) AS configured_max
          FROM exam_subject_master esm
          JOIN exam_subject_marks esm_marks
            ON esm_marks.exam_subject_id = esm.id
           AND esm_marks.is_check = 1
           AND esm_marks.status != 4
          WHERE esm.school_id = ?
            AND esm.exam_id = ?
            AND esm.class_id = ?
            AND esm.status != 4
        `;
        const cfgMaxParams = [schoolId, examId, classId];
        if (resolvedBranchId) {
          cfgMaxSql += ` AND esm.branch_id = ?`;
          cfgMaxParams.push(resolvedBranchId);
        }
        const [cfgMaxRows] = await connection.query(cfgMaxSql, cfgMaxParams);
        const configuredMaxMarks = parseFloat(cfgMaxRows[0]?.configured_max) || 0;

        const maxMarks =
          configuredMaxMarks > 0
            ? Number(configuredMaxMarks.toFixed(2))
            : Number(((evaluatedSubjectsCount || 1) * 100).toFixed(2));
        const percentage = maxMarks > 0 ? Number(((totalMarks / maxMarks) * 100).toFixed(1)) : 0;
        const overallGrade = AdminExaminationModel.computeGrade(percentage, grades) || null;

        await connection.query(
          `UPDATE exam_result
           SET total_marks = ?, max_marks = ?, percentage = ?, grade_name = ?
           WHERE id = ? AND school_id = ?`,
          [totalMarks, maxMarks, percentage, overallGrade, examResultId, schoolId]
        );
      }

      await connection.commit();
      return true;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  static async updateExamResultStatus({ resultId, resultStatus, schoolId, branchId = null }) {
    await AdminExaminationModel.initTable();
    const validatedBranchId = await AdminExaminationModel.resolveAndValidateBranchId(
      pool,
      schoolId,
      branchId,
      { allowDefaultFallback: false }
    );
    const numericStatus = [1, 2].includes(Number(resultStatus)) ? Number(resultStatus) : 0;
    let sql = `
      UPDATE exam_result
      SET result_status = ?,
          is_marksheet_generated = CASE WHEN ? = 1 THEN is_marksheet_generated ELSE 0 END
      WHERE id = ? AND school_id = ? AND status != 4
    `;
    const params = [numericStatus, numericStatus, Number(resultId), schoolId];
    if (validatedBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(validatedBranchId);
    }
    const [res] = await pool.query(sql, params);
    return res.affectedRows > 0;
  }

  static async generateMarksheetsForStudents({
    schoolId,
    branchId = null,
    academicYearId = null,
    classId,
    studentIds = [],
  }) {
    await AdminExaminationModel.initTable();
    const validatedBranchId = await AdminExaminationModel.resolveAndValidateBranchId(
      pool,
      schoolId,
      branchId,
      { allowDefaultFallback: false }
    );

    const cleanIds = [
      ...new Set((studentIds || []).map((id) => parseInt(id, 10)).filter((id) => id > 0)),
    ];
    if (!classId || cleanIds.length === 0) {
      const err = new Error('Please select a class and at least one passed student.');
      err.statusCode = 400;
      throw err;
    }

    // Verify class exists in class_master and belongs to the validated branch scope
    let clsSql = `SELECT id, branch_id FROM class_master WHERE id = ? AND school_id = ? AND status = 1`;
    const clsParams = [Number(classId), schoolId];
    if (validatedBranchId) {
      clsSql += ` AND branch_id = ?`;
      clsParams.push(validatedBranchId);
    }
    const [clsRows] = await pool.query(clsSql + ' LIMIT 1', clsParams);
    if (!clsRows || clsRows.length === 0) {
      const err = new Error('Selected class is invalid or does not belong to the active branch.');
      err.statusCode = 400;
      throw err;
    }
    const effectiveBranchId =
      validatedBranchId || (clsRows[0].branch_id ? Number(clsRows[0].branch_id) : null);

    const placeholders = cleanIds.map(() => '?').join(',');
    let checkSql = `
      SELECT student_id, result_status, is_marksheet_generated
      FROM exam_result
      WHERE school_id = ?
        AND class_id = ?
        AND student_id IN (${placeholders})
        AND status = 1
    `;
    const checkParams = [schoolId, Number(classId), ...cleanIds];
    if (academicYearId) {
      checkSql += ` AND (academic_year_id = ? OR academic_year_id IS NULL)`;
      checkParams.push(Number(academicYearId));
    }
    if (effectiveBranchId) {
      checkSql += ` AND branch_id = ?`;
      checkParams.push(effectiveBranchId);
    }

    const [rows] = await pool.query(checkSql, checkParams);
    const byStudent = new Map();
    for (const r of rows || []) {
      const sid = Number(r.student_id);
      if (!byStudent.has(sid)) {
        byStudent.set(sid, { statuses: [], generatedFlags: [] });
      }
      const entry = byStudent.get(sid);
      entry.statuses.push(Number(r.result_status) || 0);
      entry.generatedFlags.push(Number(r.is_marksheet_generated) === 1 ? 1 : 0);
    }

    for (const sid of cleanIds) {
      const entry = byStudent.get(sid) || { statuses: [], generatedFlags: [] };
      const { statuses, generatedFlags } = entry;
      const isEligiblePass =
        statuses.length > 0 &&
        statuses.includes(1) &&
        !statuses.includes(2) &&
        !statuses.includes(0);
      if (!isEligiblePass) {
        const err = new Error(
          'Only students with a Pass status are eligible for marksheet generation.'
        );
        err.statusCode = 400;
        throw err;
      }

      const isAlreadyGenerated =
        generatedFlags.length > 0 && generatedFlags.every((flag) => flag === 1);
      if (isAlreadyGenerated) {
        const err = new Error(
          'Marksheet has already been generated for one or more selected students.'
        );
        err.statusCode = 400;
        throw err;
      }
    }

    let updateSql = `
      UPDATE exam_result
      SET is_marksheet_generated = 1
      WHERE school_id = ?
        AND class_id = ?
        AND student_id IN (${placeholders})
        AND result_status = 1
        AND COALESCE(is_marksheet_generated, 0) = 0
        AND status = 1
    `;
    const updateParams = [schoolId, Number(classId), ...cleanIds];
    if (academicYearId) {
      updateSql += ` AND (academic_year_id = ? OR academic_year_id IS NULL)`;
      updateParams.push(Number(academicYearId));
    }
    if (effectiveBranchId) {
      updateSql += ` AND branch_id = ?`;
      updateParams.push(effectiveBranchId);
    }

    await pool.query(updateSql, updateParams);
    return { generatedCount: cleanIds.length };
  }

  // =========================================================
  // 7. MARKSHEET STUDENTS PAGINATED
  // =========================================================

  static async getMarksheetStudentsPaginated({
    schoolId,
    academicYearId = null,
    classId = null,
    sectionId = null,
    search = '',
    page = 1,
    limit = 10,
    branchId = null,
  }) {
    await AdminExaminationModel.initTable();
    const p = parseInt(page, 10) || 1;
    const l = parseInt(limit, 10) || 10;
    const offset = (p - 1) * l;

    let whereClause = `WHERE s.school_id = ?`;
    const params = [schoolId];

    if (academicYearId) {
      whereClause += ` AND s.status IN (1, 2, 3, 5) AND (s.academic_year = ? OR s.academic_year IS NULL)`;
      params.push(academicYearId);
    } else {
      whereClause += ` AND s.status = 1`;
    }
    if (classId) {
      whereClause += ` AND s.class = ?`;
      params.push(classId);
    }
    if (sectionId) {
      whereClause += ` AND s.section = ?`;
      params.push(sectionId);
    }
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      whereClause += ` AND s.branch_id = ?`;
      params.push(cleanBranchId);
    }
    if (search && search.trim()) {
      whereClause += ` AND (s.first_name LIKE ? OR s.last_name LIKE ? OR s.admission_number LIKE ? OR s.roll_number LIKE ? OR s.primary_contact_number LIKE ?)`;
      const term = `%${search.trim()}%`;
      params.push(term, term, term, term, term);
    }

    const [countRows] = await pool.query(
      `SELECT COUNT(DISTINCT s.id) AS total FROM student_master s ${whereClause}`,
      params
    );
    const total = countRows[0]?.total || 0;

    const erAggBranchSql = cleanBranchId ? ` AND er.branch_id = ?` : '';
    const dataParams = [
      schoolId,
      academicYearId,
      academicYearId,
      ...(cleanBranchId ? [cleanBranchId] : []),
      ...params,
      l,
      offset,
    ];
    const [rows] = await pool.query(
      `SELECT 
        s.id,
        s.first_name,
        s.last_name,
        s.admission_number,
        s.roll_number,
        s.date_of_birth,
        s.gender,
        s.picture,
        s.primary_contact_number,
        s.email_address,
        s.class AS class_id,
        s.section AS section_id,
        c.class_name,
        sec.section_name,
        CONCAT(COALESCE(pf.first_name, ''), ' ', COALESCE(pf.last_name, '')) AS father_name,
        IF(COALESCE(er_agg.er_count, 0) > 0, 1, 0) AS has_marksheet,
        COALESCE(er_agg.is_marksheet_generated, 0) AS is_marksheet_generated,
        COALESCE(er_agg.agg_total_marks, 0) AS total_marks,
        COALESCE(er_agg.agg_max_marks, 0) AS max_marks,
        COALESCE(er_agg.agg_percentage, 0) AS percentage,
        COALESCE(er_agg.agg_result_status, 0) AS result_status
       FROM student_master s
       LEFT JOIN class_master c ON c.id = s.class
       LEFT JOIN section_master sec ON sec.id = s.section
       LEFT JOIN student_to_parent stp ON stp.student_id = s.id
       LEFT JOIN parent_info pf ON pf.id = stp.father_id
       LEFT JOIN (
         SELECT
           er.student_id,
           COUNT(DISTINCT er.id) AS er_count,
           COALESCE(SUM(er.total_marks), 0) AS agg_total_marks,
           COALESCE(SUM(er.max_marks), 0) AS agg_max_marks,
           ROUND(
             IF(
               SUM(er.max_marks) > 0,
               (SUM(er.total_marks) / SUM(er.max_marks)) * 100,
               AVG(er.percentage)
             ),
             1
           ) AS agg_percentage,
           CASE
             WHEN COUNT(DISTINCT er.id) = 0 THEN 0
             WHEN SUM(CASE WHEN er.result_status = 2 THEN 1 ELSE 0 END) > 0 THEN 2
             WHEN SUM(CASE WHEN er.result_status = 1 THEN 1 ELSE 0 END) > 0 THEN 1
             ELSE 0
           END AS agg_result_status,
           CASE
             WHEN COUNT(DISTINCT er.id) = 0 THEN 0
             WHEN SUM(CASE WHEN er.is_marksheet_generated = 1 THEN 1 ELSE 0 END) > 0 THEN 1
             ELSE 0
           END AS is_marksheet_generated
         FROM exam_result er
         WHERE er.school_id = ?
           AND (er.academic_year_id = ? OR ? IS NULL)
           AND er.status = 1${erAggBranchSql}
         GROUP BY er.student_id
       ) er_agg ON er_agg.student_id = s.id
       ${whereClause}
       GROUP BY s.id
       ORDER BY
         COALESCE(sec.sort_order, 9999) ASC,
         sec.section_name ASC,
         CASE WHEN s.roll_number IS NULL OR TRIM(s.roll_number) = '' THEN 1 ELSE 0 END ASC,
         CAST(s.roll_number AS UNSIGNED) ASC,
         s.roll_number ASC,
         s.first_name ASC
       LIMIT ? OFFSET ?`,
      dataParams
    );

    return {
      students: rows,
      pagination: {
        total,
        page: p,
        limit: l,
        totalPages: Math.ceil(total / l) || 1,
      },
    };
  }

  // =========================================================
  // 8. A4 PORTRAIT MARKSHEET DATA (MULTI-TERM & SINGLE-TERM)
  // =========================================================

  static async getMarksheetDataForPdf({
    schoolId,
    studentIds = [],
    classId = null,
    sectionId = null,
    academicYearId = null,
    branchId = null,
  }) {
    if (!schoolId) return [];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    branchId = cleanBranchId;

    // 1. Fetch School Information
    const [schoolRows] = await pool.query(
      `SELECT 
        id, 
        school_name AS school_title, 
        school_code, 
        school_logo, 
        address, 
        city, 
        state, 
        country, 
        postal_code, 
        phone_number AS phone, 
        email, 
        website, 
        affiliation_board 
       FROM school_master 
       WHERE id = ?`,
      [schoolId]
    );
    const school = schoolRows[0] || null;

    // 2. Fetch Academic Year Info
    let sessionLabel = '';
    if (academicYearId) {
      let yrSql = `SELECT id, academic_year, start_date, end_date FROM academic_year_master WHERE id = ? AND school_id = ? AND (status != 4 OR status IS NULL)`;
      const yrParams = [academicYearId, schoolId];
      if (cleanBranchId) {
        yrSql += ` AND branch_id = ?`;
        yrParams.push(cleanBranchId);
      }
      const [yearRows] = await pool.query(`${yrSql} LIMIT 1`, yrParams);
      if (yearRows.length > 0) {
        const yr = yearRows[0];
        if (yr.start_date && yr.end_date) {
          const sYr = new Date(yr.start_date).getFullYear();
          const eYr = new Date(yr.end_date).getFullYear();
          sessionLabel = sYr === eYr ? `${sYr}-${sYr + 1}` : `${sYr}-${eYr}`;
        } else if (yr.academic_year) {
          const ayStr = String(yr.academic_year).trim();
          const singleYear = ayStr.match(/^(\d{4})$/);
          if (singleYear) {
            const y = parseInt(singleYear[1], 10);
            sessionLabel = `${y}-${y + 1}`;
          } else {
            sessionLabel = ayStr.replace(/\s+/g, '');
          }
        }
      }
    }
    if (!sessionLabel) {
      let defYrSql = `SELECT id, academic_year, start_date, end_date FROM academic_year_master WHERE school_id = ? AND (status != 4 OR status IS NULL)`;
      const defYrParams = [schoolId];
      if (cleanBranchId) {
        defYrSql += ` AND branch_id = ?`;
        defYrParams.push(cleanBranchId);
      }
      defYrSql += ` ORDER BY is_current DESC, id DESC LIMIT 1`;
      const [defaultYearRows] = await pool.query(defYrSql, defYrParams);
      if (defaultYearRows.length > 0) {
        const yr = defaultYearRows[0];
        if (yr.start_date && yr.end_date) {
          const sYr = new Date(yr.start_date).getFullYear();
          const eYr = new Date(yr.end_date).getFullYear();
          sessionLabel = sYr === eYr ? `${sYr}-${sYr + 1}` : `${sYr}-${eYr}`;
        } else if (yr.academic_year) {
          const ayStr = String(yr.academic_year).trim();
          const singleYear = ayStr.match(/^(\d{4})$/);
          if (singleYear) {
            const y = parseInt(singleYear[1], 10);
            sessionLabel = `${y}-${y + 1}`;
          } else {
            sessionLabel = ayStr.replace(/\s+/g, '');
          }
        }
      }
    }

    // 3. Fetch All Exams (Terms) & Exam Types for this Academic Year
    let examQuery = `SELECT id, exam AS exam_name FROM exam_master WHERE school_id = ? AND (status != 4 OR status IS NULL)`;
    const examParams = [schoolId];
    if (branchId) {
      examQuery += ` AND branch_id = ?`;
      examParams.push(Number(branchId));
    }
    if (academicYearId) {
      examQuery += ` AND (academic_year = ? OR academic_year IS NULL)`;
      examParams.push(academicYearId);
    }
    examQuery += ` ORDER BY id ASC`;
    const [examRows] = await pool.query(examQuery, examParams);

    let typeQuery = `SELECT id, exam_id, exam_type, sort_order FROM exam_type_master WHERE school_id = ? AND (status != 4 OR status IS NULL)`;
    const typeParams = [schoolId];
    if (branchId) {
      typeQuery += ` AND branch_id = ?`;
      typeParams.push(Number(branchId));
    }
    if (academicYearId) {
      typeQuery += ` AND (academic_year = ? OR academic_year IS NULL)`;
      typeParams.push(academicYearId);
    }
    typeQuery += ` ORDER BY sort_order ASC, id ASC`;
    const [examTypeRows] = await pool.query(typeQuery, typeParams);

    const termDefinitions = examRows.map((ex) => {
      const typesForExam = examTypeRows
        .filter((et) => et.exam_id === ex.id)
        .map((et) => et.exam_type);
      return {
        id: ex.id,
        name: ex.exam_name,
        exam_types: typesForExam,
      };
    });

    // 4. Fetch Grading Settings
    let gradeMarksheetSql = `SELECT id, grade_name, min_percentage, max_percentage 
       FROM grade_settings 
       WHERE (school_id = ? OR ? IS NULL) AND status != 4 AND status != 0`;
    const gradeMarksheetParams = [schoolId, schoolId];
    if (branchId) {
      gradeMarksheetSql += ` AND branch_id = ?`;
      gradeMarksheetParams.push(Number(branchId));
    }
    gradeMarksheetSql += ` ORDER BY min_percentage DESC`;
    const [gradeRows] = await pool.query(gradeMarksheetSql, gradeMarksheetParams);
    const grades = gradeRows;

    // 5. Fetch Students with Father's Name
    let studentList = [];
    if (Array.isArray(studentIds) && studentIds.length > 0) {
      const placeholders = studentIds.map(() => '?').join(',');
      let sQuery = `SELECT 
          s.id,
          s.first_name,
          s.last_name,
          s.admission_number AS admission_no,
          s.roll_number AS roll_no,
          s.date_of_birth AS dob,
          s.gender,
          s.picture,
          s.class AS class_id,
          s.section AS section_id,
          c.class_name,
          sec.section_name,
          CONCAT(COALESCE(pf.first_name, ''), ' ', COALESCE(pf.last_name, '')) AS father_name
         FROM student_master s
         LEFT JOIN class_master c ON c.id = s.class
         LEFT JOIN section_master sec ON sec.id = s.section
         LEFT JOIN student_to_parent stp ON stp.student_id = s.id
         LEFT JOIN parent_info pf ON pf.id = stp.father_id
         WHERE s.id IN (${placeholders}) AND s.school_id = ?`;
      const sParams = [...studentIds, schoolId];
      if (branchId) {
        sQuery += ` AND s.branch_id = ?`;
        sParams.push(Number(branchId));
      }
      sQuery += ` GROUP BY s.id`;
      const [sRows] = await pool.query(sQuery, sParams);
      studentList = sRows;
    } else if (classId) {
      let q = `SELECT 
          s.id,
          s.first_name,
          s.last_name,
          s.admission_number AS admission_no,
          s.roll_number AS roll_no,
          s.date_of_birth AS dob,
          s.gender,
          s.picture,
          s.class AS class_id,
          s.section AS section_id,
          c.class_name,
          sec.section_name,
          CONCAT(COALESCE(pf.first_name, ''), ' ', COALESCE(pf.last_name, '')) AS father_name
         FROM student_master s
         LEFT JOIN class_master c ON c.id = s.class
         LEFT JOIN section_master sec ON sec.id = s.section
         LEFT JOIN student_to_parent stp ON stp.student_id = s.id
         LEFT JOIN parent_info pf ON pf.id = stp.father_id
         WHERE s.class = ? AND s.school_id = ?`;
      const p = [classId, schoolId];
      if (academicYearId) {
        q += ` AND s.status IN (1, 2, 3, 5) AND (s.academic_year = ? OR s.academic_year IS NULL)`;
        p.push(academicYearId);
      } else {
        q += ` AND s.status = 1`;
      }
      if (sectionId) {
        q += ` AND s.section = ?`;
        p.push(sectionId);
      }
      if (branchId) {
        q += ` AND s.branch_id = ?`;
        p.push(Number(branchId));
      }
      q += ` GROUP BY s.id ORDER BY s.roll_number ASC, s.first_name ASC`;
      const [sRows] = await pool.query(q, p);
      studentList = sRows;
    }

    if (studentList.length === 0) {
      return [];
    }

    // 6. Build Multi-Term marksheet records for each student
    const resultList = [];
    for (const student of studentList) {
      const studentClassId = student.class_id || classId;
      if (!studentClassId) continue;

      // Strictly verify the student has result_status = 1 (Pass) and is_marksheet_generated = 1
      let statusCheckSql = `
        SELECT result_status, is_marksheet_generated
        FROM exam_result
        WHERE student_id = ? AND school_id = ? AND status = 1
      `;
      const statusCheckParams = [student.id, schoolId];
      if (branchId) {
        statusCheckSql += ` AND branch_id = ?`;
        statusCheckParams.push(Number(branchId));
      }
      if (academicYearId) {
        statusCheckSql += ` AND (academic_year_id = ? OR academic_year_id IS NULL)`;
        statusCheckParams.push(academicYearId);
      }
      const [statusRows] = await pool.query(statusCheckSql, statusCheckParams);
      const hasPassFlag =
        Array.isArray(statusRows) &&
        statusRows.length > 0 &&
        statusRows.some((sr) => Number(sr.result_status) === 1) &&
        !statusRows.some((sr) => Number(sr.result_status) === 2) &&
        !statusRows.some((sr) => Number(sr.result_status) === 0);
      const isGenerated =
        Array.isArray(statusRows) &&
        statusRows.some((sr) => Number(sr.is_marksheet_generated) === 1);

      if (!hasPassFlag || !isGenerated) {
        continue;
      }

      // Fetch subjects for this class
      let subSql = `SELECT id, subject_name FROM subject_master WHERE class_id = ? AND school_id = ? AND status = 1`;
      const subParams = [studentClassId, schoolId];
      if (branchId) {
        subSql += ` AND branch_id = ?`;
        subParams.push(Number(branchId));
      }
      subSql += ` ORDER BY sort_order ASC, id ASC`;
      const [classSubs] = await pool.query(subSql, subParams);

      // Fetch all exam marks for this student
      let resultQuery = `
        SELECT 
          er.exam_id,
          ers.subject_id,
          ers.exam_type_id,
          ers.marks,
          sub.subject_name,
          et.exam_type,
          ea.attendance_status
        FROM exam_result er
        JOIN exam_result_subject ers ON ers.exam_result_id = er.id
        JOIN subject_master sub ON sub.id = ers.subject_id
        LEFT JOIN exam_type_master et ON et.id = ers.exam_type_id
        LEFT JOIN exam_attendance ea 
          ON ea.student_id = er.student_id 
         AND ea.exam_id = er.exam_id 
         AND ea.subject_id = ers.subject_id 
         AND ea.school_id = er.school_id
         AND (er.branch_id IS NULL OR ea.branch_id = er.branch_id)
         AND ea.status != 4
        WHERE er.student_id = ? 
          AND (er.status != 4 OR er.status IS NULL) 
          AND (ers.status != 4 OR ers.status IS NULL)
      `;
      const rParams = [student.id];
      if (schoolId) {
        resultQuery += ` AND er.school_id = ?`;
        rParams.push(schoolId);
      }
      if (branchId) {
        resultQuery += ` AND er.branch_id = ?`;
        rParams.push(Number(branchId));
      }
      if (academicYearId) {
        resultQuery += ` AND er.academic_year_id = ?`;
        rParams.push(academicYearId);
      }

      const [resultRows] = await pool.query(resultQuery, rParams);

      if (studentIds && studentIds.length === 1 && resultRows.length === 0) {
        // Student has no exam results entered
        continue;
      }

      // Ensure any subjects with results for this student are present in classSubs
      resultRows.forEach((r) => {
        if (!classSubs.some((cs) => cs.id === r.subject_id)) {
          classSubs.push({ id: r.subject_id, subject_name: r.subject_name });
        }
      });

      // Fetch configured Full Marks for this class
      let fmSql = `SELECT esm.exam_id, es.subject_id, es.exam_type_id, et.exam_type, es.mark
         FROM exam_subject_master esm
         JOIN exam_subject_marks es ON es.exam_subject_id = esm.id
         LEFT JOIN exam_type_master et ON et.id = es.exam_type_id
         WHERE esm.class_id = ? AND esm.school_id = ? 
           AND (esm.status != 4 OR esm.status IS NULL)
           AND (es.status != 4 OR es.status IS NULL)
           AND (es.is_check = 1 OR es.is_check IS NULL)`;
      const fmParams = [studentClassId, schoolId];
      if (branchId) {
        fmSql += ` AND esm.branch_id = ?`;
        fmParams.push(Number(branchId));
      }
      const [fmRows] = await pool.query(fmSql, fmParams);

      // Filter to ONLY terms where data is available for this student,
      // and include ONLY exam types configured in exam_subject_marks or recorded in results
      const availableTermIds = [...new Set(resultRows.map((r) => r.exam_id))];
      const availableTerms = termDefinitions
        .filter((t) => availableTermIds.includes(t.id))
        .map((t) => {
          const configuredTypeNames = new Set(
            fmRows
              .filter((f) => Number(f.exam_id) === Number(t.id) && Number(f.mark) > 0 && f.exam_type)
              .map((f) => f.exam_type)
          );
          const recordedTypeNames = new Set(
            resultRows
              .filter((r) => Number(r.exam_id) === Number(t.id) && r.exam_type)
              .map((r) => r.exam_type)
          );
          const activeTypeNames = new Set([...configuredTypeNames, ...recordedTypeNames]);
          const orderedTypes = [
            ...(t.exam_types || []).filter((etName) => activeTypeNames.has(etName)),
            ...Array.from(activeTypeNames).filter((etName) => !(t.exam_types || []).includes(etName)),
          ];
          return {
            ...t,
            exam_types: orderedTypes,
          };
        });

      const subMap = {};
      classSubs.forEach((cs) => {
        subMap[cs.id] = {
          subject_id: cs.id,
          subject_name: cs.subject_name,
          terms: {},
          grandTotal: 0,
          grandFullMarks: 0,
        };

        availableTerms.forEach((term) => {
          // Find all configured marks for this specific subject in this term
          const subjectFm = fmRows.filter(
            (f) => f.exam_id === term.id && f.subject_id === cs.id
          );
          const hasResults = resultRows.some(
            (r) => r.exam_id === term.id && r.subject_id === cs.id
          );

          // If subject is not part of this exam and has no results for it, skip adding term
          if (subjectFm.length === 0 && !hasResults) {
            return;
          }

          const termFullMarks = subjectFm.reduce((sum, f) => sum + (Number(f.mark) || 0), 0);
          const fullMarksBreakdown = (term.exam_types || []).map((type) => {
            const foundFm = subjectFm.find((f) => f.exam_type === type);
            return foundFm && foundFm.mark != null ? Number(foundFm.mark) : null;
          });

          subMap[cs.id].terms[term.name] = {
            marks: (term.exam_types || []).map(() => null),
            fullMarks: fullMarksBreakdown,
            termFullMarks: termFullMarks,
            termTotal: 0,
            termGrade: '',
            isAbsent: false,
          };
        });
      });

      resultRows.forEach((r) => {
        const sId = r.subject_id;
        const termObj = availableTerms.find((t) => t.id === r.exam_id);
        if (termObj && subMap[sId] && subMap[sId].terms[termObj.name]) {
          const attStatus = r.attendance_status !== null && r.attendance_status !== undefined
            ? Number(r.attendance_status)
            : null;
          if (attStatus === 2 || attStatus === 0) {
            subMap[sId].terms[termObj.name].isAbsent = true;
          }

          const typeIdx = (termObj.exam_types || []).indexOf(r.exam_type);
          if (typeIdx !== -1) {
            subMap[sId].terms[termObj.name].marks[typeIdx] = Number(r.marks);
          } else {
            if (!subMap[sId].terms[termObj.name].marks.length) {
              subMap[sId].terms[termObj.name].marks.push(Number(r.marks));
            } else {
              subMap[sId].terms[termObj.name].marks[0] = Number(r.marks);
            }
          }
        }
      });

      // Compute term totals, percentages, grades, and grand totals
      Object.values(subMap).forEach((sub) => {
        availableTerms.forEach((term) => {
          const tData = sub.terms[term.name];
          if (tData) {
            const validMarks = tData.marks.filter((m) => m !== null && m !== undefined);
            const sum = validMarks.reduce((a, b) => a + Number(b), 0);
            tData.termTotal = sum;
            const pct = tData.termFullMarks > 0 ? (sum / tData.termFullMarks) * 100 : 0;
            tData.termGrade = validMarks.length > 0 ? AdminExaminationModel.computeGrade(pct, grades) : '';

            sub.grandTotal += sum;
            sub.grandFullMarks += tData.termFullMarks;
          }
        });

        sub.overallPercentage = sub.grandFullMarks > 0 ? Math.round((sub.grandTotal / sub.grandFullMarks) * 1000) / 10 : 0;
        sub.finalGrade = AdminExaminationModel.computeGrade(sub.overallPercentage, grades);
      });

      resultList.push({
        student,
        school,
        exam: {
          academic_year: sessionLabel,
        },
        terms: availableTerms,
        subjects: Object.values(subMap),
        grades,
      });
    }

    return resultList;
  }

  // =========================================================
  // 9. ADMIT CARD STUDENTS, RECORD HISTORY & A4 PORTRAIT PDF DATA
  // =========================================================
  static formatAcademicYearSession(yr) {
    if (!yr) return '';
    if (yr.start_date && yr.end_date) {
      const sYr = new Date(yr.start_date).getFullYear();
      const eYr = new Date(yr.end_date).getFullYear();
      if (!Number.isNaN(sYr) && !Number.isNaN(eYr)) {
        return sYr === eYr ? `${sYr}-${sYr + 1}` : `${sYr}-${eYr}`;
      }
    }
    if (yr.academic_year) {
      const ayStr = String(yr.academic_year).trim();
      const singleYear = ayStr.match(/^(\d{4})$/);
      if (singleYear) {
        const y = parseInt(singleYear[1], 10);
        return `${y}-${y + 1}`;
      }
      return ayStr.replace(/\s+/g, '');
    }
    return '';
  }

  /**
   * Fetch paginated students belonging to the selected academic year (including promoted/graduated historical rows)
   * for Admit Card generation.
   */
  static async getAdmitCardStudentsPaginated({
    schoolId,
    academicYearId = null,
    examId = null,
    classId = null,
    sectionId = null,
    search = '',
    page = 1,
    limit = 10,
    branchId = null,
  }) {
    await AdminExaminationModel.ensureAdmitCardRecordsTable();
    const p = Math.max(1, parseInt(page, 10) || 1);
    const l = Math.max(1, parseInt(limit, 10) || 10);
    const offset = (p - 1) * l;

    let whereClause = `WHERE s.school_id = ?`;
    const params = [schoolId];

    if (academicYearId) {
      // Include active (1), inactive (2), promoted/archived (3), and graduated (5) students of that exact academic year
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
    if (branchId) {
      whereClause += ` AND s.branch_id = ?`;
      params.push(Number(branchId));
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
      `SELECT COUNT(DISTINCT s.id) AS total FROM student_master s ${whereClause}`,
      params
    );
    const total = Number(countRows[0]?.total || 0);

    const joinParams = [
      schoolId,
      academicYearId ? Number(academicYearId) : 0,
      examId ? Number(examId) : 0,
    ];

    const [rows] = await pool.query(
      `SELECT
        s.id,
        s.first_name,
        s.last_name,
        s.admission_number,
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
        acr.id AS admit_card_record_id,
        acr.generated_at AS admit_card_generated_at
       FROM student_master s
       LEFT JOIN class_master c ON c.id = s.class
       LEFT JOIN section_master sec ON sec.id = s.section
       LEFT JOIN gender_master g ON g.id = s.gender
       LEFT JOIN academic_year_master ay ON ay.id = s.academic_year
       LEFT JOIN admit_card_records acr
         ON acr.school_id = ?
        AND acr.academic_year_id = ?
        AND acr.exam_id = ?
        AND acr.student_id = s.id
        AND acr.status = 1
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
   * Persist generated admit card records per (school_id, academic_year_id, exam_id, student_id).
   * Previous academic years' records are preserved and never overwritten.
   */
  static async recordAdmitCardGeneration({
    schoolId,
    branchId = null,
    academicYearId = null,
    examId = null,
    items = [],
    generatedBy = null,
  }) {
    await AdminExaminationModel.ensureAdmitCardRecordsTable();
    if (!schoolId || !Array.isArray(items) || items.length === 0) return 0;

    let saved = 0;
    for (const item of items) {
      const student = item?.student;
      const resolvedYearId = Number(
        academicYearId || item?.academic_year_id || student?.academic_year || 0
      );
      const resolvedExamId = Number(examId || item?.exam?.id || 0);
      const studentId = Number(student?.id || 0);
      if (!resolvedYearId || !resolvedExamId || !studentId) continue;

      const resolvedBranchId = branchId
        ? Number(branchId)
        : student?.branch_id
          ? Number(student.branch_id)
          : null;

      await pool.query(
        `INSERT INTO admit_card_records (
           school_id, branch_id, academic_year_id, exam_id, class_id, section_id,
           student_id, roll_number, admission_number, generated_by, generated_at, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), 1)
         ON DUPLICATE KEY UPDATE
           branch_id = COALESCE(VALUES(branch_id), branch_id),
           class_id = COALESCE(VALUES(class_id), class_id),
           section_id = COALESCE(VALUES(section_id), section_id),
           roll_number = COALESCE(VALUES(roll_number), roll_number),
           admission_number = COALESCE(VALUES(admission_number), admission_number),
           generated_by = COALESCE(VALUES(generated_by), generated_by),
           generated_at = NOW(),
           status = 1`,
        [
          Number(schoolId),
          resolvedBranchId,
          resolvedYearId,
          resolvedExamId,
          student?.class_id ? Number(student.class_id) : null,
          student?.section_id ? Number(student.section_id) : null,
          studentId,
          student?.roll_no || student?.roll_number || null,
          student?.admission_no || student?.admission_number || null,
          generatedBy ? Number(generatedBy) : null,
        ]
      );
      saved += 1;
    }

    return saved;
  }

  /**
   * Fetch paginated Admit Card Record History across all academic years (with academic-year-wise filtering).
   * Preserves access to students from previous academic years even after promotion (status = 3) or graduation (status = 5).
   */
  static async getAdmitCardHistoryPaginated({
    schoolId,
    academicYearId = null,
    examId = null,
    classId = null,
    sectionId = null,
    search = '',
    page = 1,
    limit = 10,
    branchId = null,
  }) {
    await AdminExaminationModel.ensureAdmitCardRecordsTable();
    const p = Math.max(1, parseInt(page, 10) || 1);
    const l = Math.max(1, parseInt(limit, 10) || 10);
    const offset = (p - 1) * l;

    let whereClause = `WHERE acr.school_id = ? AND acr.status = 1 AND (s.status IS NULL OR s.status != 4)`;
    const params = [Number(schoolId)];

    if (
      academicYearId !== undefined &&
      academicYearId !== null &&
      String(academicYearId).trim() !== '' &&
      String(academicYearId).trim().toLowerCase() !== 'all'
    ) {
      whereClause += ` AND acr.academic_year_id = ?`;
      params.push(Number(academicYearId));
    }

    if (examId) {
      whereClause += ` AND acr.exam_id = ?`;
      params.push(Number(examId));
    }

    if (classId) {
      whereClause += ` AND COALESCE(acr.class_id, s.class) = ?`;
      params.push(Number(classId));
    }

    if (sectionId) {
      whereClause += ` AND COALESCE(acr.section_id, s.section) = ?`;
      params.push(Number(sectionId));
    }

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      whereClause += ` AND COALESCE(acr.branch_id, s.branch_id) = ?`;
      params.push(cleanBranchId);
    }

    if (search && search.trim()) {
      whereClause += ` AND (
        s.first_name LIKE ? OR
        s.last_name LIKE ? OR
        CONCAT(COALESCE(s.first_name, ''), ' ', COALESCE(s.last_name, '')) LIKE ? OR
        COALESCE(acr.admission_number, s.admission_number) LIKE ? OR
        COALESCE(acr.roll_number, s.roll_number) LIKE ? OR
        em.exam LIKE ?
      )`;
      const term = `%${search.trim()}%`;
      params.push(term, term, term, term, term, term);
    }

    const fromJoin = `
      FROM admit_card_records acr
      LEFT JOIN student_master s ON s.id = acr.student_id
      LEFT JOIN academic_year_master ay ON ay.id = acr.academic_year_id
      LEFT JOIN exam_master em ON em.id = acr.exam_id
      LEFT JOIN class_master c ON c.id = COALESCE(acr.class_id, s.class)
      LEFT JOIN section_master sec ON sec.id = COALESCE(acr.section_id, s.section)
      LEFT JOIN gender_master g ON g.id = s.gender
    `;

    const [countRows] = await pool.query(
      `SELECT COUNT(DISTINCT acr.id) AS total ${fromJoin} ${whereClause}`,
      params
    );
    const total = Number(countRows[0]?.total || 0);

    const [rows] = await pool.query(
      `SELECT
        acr.id,
        acr.academic_year_id,
        acr.exam_id,
        COALESCE(acr.class_id, s.class) AS class_id,
        COALESCE(acr.section_id, s.section) AS section_id,
        acr.student_id,
        COALESCE(acr.roll_number, s.roll_number) AS roll_number,
        COALESCE(acr.admission_number, s.admission_number) AS admission_number,
        acr.generated_at,
        s.first_name,
        s.last_name,
        s.picture,
        s.primary_contact_number,
        s.email_address,
        s.status AS student_status,
        COALESCE(g.gender, s.gender) AS gender,
        ay.academic_year AS academic_year_name,
        ay.start_date AS academic_year_start_date,
        ay.end_date AS academic_year_end_date,
        em.exam AS exam_name,
        c.class_name,
        sec.section_name
       ${fromJoin}
       ${whereClause}
       ORDER BY acr.generated_at DESC, acr.id DESC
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

  static async getAdmitCardDataForPdf({
    schoolId,
    studentIds = [],
    classId = null,
    sectionId = null,
    academicYearId = null,
    examId = null,
    branchId = null,
  }) {
    // 1. Fetch School Info
    const [schoolRows] = await pool.query(
      `SELECT id, school_name, school_name AS school_title, school_code, affiliation_board,
              address, city, state, postal_code, phone_number AS phone, email, school_logo
       FROM school_master
       WHERE id = ?`,
      [schoolId]
    );
    const school = schoolRows[0] || null;

    const cleanBranchId = DataScope.parseBranchId(branchId);
    // 2. Fetch Exam Info strictly from DB (no static/fallback exam name)
    let examName = '';
    let targetExamId = examId ? Number(examId) : null;
    let examAcademicYearId = null;

    if (targetExamId) {
      let exSql = `SELECT id, exam AS exam_name, academic_year
         FROM exam_master
         WHERE id = ? AND school_id = ? AND (status != 4 OR status IS NULL)`;
      const exParams = [targetExamId, schoolId];
      if (cleanBranchId) {
        exSql += ` AND branch_id = ?`;
        exParams.push(cleanBranchId);
      }
      const [examRows] = await pool.query(`${exSql} LIMIT 1`, exParams);
      if (examRows.length > 0) {
        examName = examRows[0].exam_name || '';
        examAcademicYearId = examRows[0].academic_year ? Number(examRows[0].academic_year) : null;
      } else if (cleanBranchId) {
        return [];
      }
    }

    let resolvedAcademicYearId = academicYearId ? Number(academicYearId) : examAcademicYearId;

    // 3. Fetch Students (supporting active + previous academic year promoted/graduated students)
    let studentList = [];
    if (Array.isArray(studentIds) && studentIds.length > 0) {
      const placeholders = studentIds.map(() => '?').join(',');
      let stuSql = `SELECT 
          s.id,
          s.branch_id,
          s.academic_year,
          s.first_name,
          s.last_name,
          s.admission_number AS admission_no,
          s.roll_number AS roll_no,
          s.date_of_birth AS dob,
          COALESCE(g.gender, s.gender) AS gender,
          s.picture,
          s.class AS class_id,
          s.section AS section_id,
          c.class_name,
          sec.section_name,
          CONCAT(COALESCE(pf.first_name, ''), ' ', COALESCE(pf.last_name, '')) AS father_name
         FROM student_master s
         LEFT JOIN class_master c ON c.id = s.class
         LEFT JOIN section_master sec ON sec.id = s.section
         LEFT JOIN gender_master g ON g.id = s.gender
         LEFT JOIN student_to_parent stp ON stp.student_id = s.id
         LEFT JOIN parent_info pf ON pf.id = stp.father_id
         WHERE s.id IN (${placeholders}) AND s.school_id = ? AND s.status IN (1, 2, 3, 5)`;
      const stuParams = [...studentIds, schoolId];
      if (cleanBranchId) {
        stuSql += ` AND s.branch_id = ?`;
        stuParams.push(cleanBranchId);
      }
      stuSql += ` GROUP BY s.id
         ORDER BY CAST(s.roll_number AS UNSIGNED) ASC, s.roll_number ASC, s.first_name ASC`;
      const [sRows] = await pool.query(stuSql, stuParams);
      studentList = sRows;
    } else if (classId) {
      let q = `SELECT 
          s.id,
          s.branch_id,
          s.academic_year,
          s.first_name,
          s.last_name,
          s.admission_number AS admission_no,
          s.roll_number AS roll_no,
          s.date_of_birth AS dob,
          COALESCE(g.gender, s.gender) AS gender,
          s.picture,
          s.class AS class_id,
          s.section AS section_id,
          c.class_name,
          sec.section_name,
          CONCAT(COALESCE(pf.first_name, ''), ' ', COALESCE(pf.last_name, '')) AS father_name
         FROM student_master s
         LEFT JOIN class_master c ON c.id = s.class
         LEFT JOIN section_master sec ON sec.id = s.section
         LEFT JOIN gender_master g ON g.id = s.gender
         LEFT JOIN student_to_parent stp ON stp.student_id = s.id
         LEFT JOIN parent_info pf ON pf.id = stp.father_id
         WHERE s.class = ? AND s.school_id = ?`;
      const qParams = [Number(classId), schoolId];
      if (resolvedAcademicYearId) {
        q += ` AND s.status IN (1, 2, 3, 5) AND s.academic_year = ?`;
        qParams.push(resolvedAcademicYearId);
      } else {
        q += ` AND s.status = 1`;
      }
      if (sectionId) {
        q += ` AND s.section = ?`;
        qParams.push(Number(sectionId));
      }
      if (branchId) {
        q += ` AND s.branch_id = ?`;
        qParams.push(Number(branchId));
      }
      q += ` GROUP BY s.id ORDER BY CAST(s.roll_number AS UNSIGNED) ASC, s.roll_number ASC, s.first_name ASC`;
      const [sRows] = await pool.query(q, qParams);
      studentList = sRows;
    }

    if (!resolvedAcademicYearId && studentList.length > 0 && studentList[0].academic_year) {
      resolvedAcademicYearId = Number(studentList[0].academic_year);
    }

    // 4. Fetch Academic Year Session Label strictly for resolvedAcademicYearId
    let sessionLabel = '';
    if (resolvedAcademicYearId) {
      const [yearRows] = await pool.query(
        `SELECT id, academic_year, start_date, end_date
         FROM academic_year_master
         WHERE id = ? AND school_id = ?
         LIMIT 1`,
        [resolvedAcademicYearId, schoolId]
      );
      if (yearRows.length > 0) {
        sessionLabel = AdminExaminationModel.formatAcademicYearSession(yearRows[0]);
      }
    }

    // 5. Build Admit Card item for each student
    const resultList = [];
    for (const student of studentList) {
      const studentClassId = student.class_id || classId;

      let scheduleQuery = `
        SELECT es.id, es.date, es.start_time, es.end_time, sub.subject_name
        FROM exam_schedule es
        JOIN subject_master sub ON sub.id = es.subject_id
        WHERE es.school_id = ? AND es.class_id = ? AND (es.status != 4 OR es.status IS NULL)
      `;
      const sParams = [schoolId, studentClassId];
      if (targetExamId) {
        scheduleQuery += ` AND es.exam_id = ?`;
        sParams.push(targetExamId);
      }
      if (resolvedAcademicYearId) {
        scheduleQuery += ` AND (es.academic_year_id = ? OR es.academic_year_id IS NULL)`;
        sParams.push(resolvedAcademicYearId);
      }
      if (branchId) {
        scheduleQuery += ` AND es.branch_id = ?`;
        sParams.push(Number(branchId));
      }
      scheduleQuery += ` ORDER BY es.date ASC, es.start_time ASC`;
      const [schedules] = await pool.query(scheduleQuery, sParams);

      resultList.push({
        student,
        school,
        academic_year: sessionLabel,
        academic_year_id: resolvedAcademicYearId,
        exam: {
          id: targetExamId,
          exam_name: examName,
          academic_year: sessionLabel,
        },
        schedules,
        issueDate: new Date(),
      });
    }

    return resultList;
  }

  static computeGrade(pct, grades = []) {
    if (pct === null || pct === undefined || isNaN(pct) || !Array.isArray(grades) || grades.length === 0) return '';
    const val = Math.round(Number(pct) * 10) / 10;
    for (const g of grades) {
      const min = Number(g.min_percentage ?? g.min_mark ?? 0);
      const max = Number(g.max_percentage ?? g.max_mark ?? 100);
      if (val >= min && val <= max) {
        return g.grade_name || g.grade || '';
      }
    }
    return '';
  }
}

module.exports = AdminExaminationModel;
