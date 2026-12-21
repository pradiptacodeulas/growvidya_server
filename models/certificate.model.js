const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');

class CertificateModel {
  // ================= CATEGORIES =================
  static async getAllCategories(schoolId, { search = '', status = null, branchId = null } = {}) {
    let sql = `
      SELECT c.*, bm.branch_name, bm.branch_code 
      FROM certificate_category c 
      LEFT JOIN branch_master bm ON c.branch_id = bm.id
      WHERE c.school_id = ? AND c.status != 4
    `;
    const params = [schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND (c.branch_id = ? OR c.branch_id IS NULL)`;
      params.push(cleanBranchId);
    }

    if (search && search.trim()) {
      sql += ` AND c.category_name LIKE ?`;
      params.push(`%${search.trim()}%`);
    }

    if (status !== null && status !== undefined && status !== '') {
      sql += ` AND c.status = ?`;
      params.push(Number(status));
    }

    sql += ` ORDER BY c.sort_order ASC, c.id DESC`;

    const [rows] = await pool.query(sql, params);
    return rows;
  }

  static async getCategoryById(id, schoolId, branchId = null) {
    let sql = `SELECT c.*, bm.branch_name, bm.branch_code 
       FROM certificate_category c 
       LEFT JOIN branch_master bm ON c.branch_id = bm.id
       WHERE c.id = ? AND c.school_id = ? AND c.status != 4`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND (c.branch_id = ? OR c.branch_id IS NULL)`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows[0] || null;
  }

  static async getCategoryByName(categoryName, schoolId, excludeId = null, branchId = null) {
    let sql = `SELECT * FROM certificate_category WHERE LOWER(TRIM(category_name)) = LOWER(TRIM(?)) AND school_id = ? AND status != 4`;
    const params = [categoryName, schoolId];
    if (excludeId) {
      sql += ` AND id != ?`;
      params.push(excludeId);
    }
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows[0] || null;
  }

  static async createCategory({ school_id, branch_id = null, category_name, sort_order = 0, status = 1, created_by = null }) {
    const resolvedBranchId = DataScope.parseBranchId(branch_id);
    const [result] = await pool.query(
      `INSERT INTO certificate_category (school_id, branch_id, category_name, sort_order, status, created_by, created_at, modify_at)
       VALUES (?, ?, ?, ?, ?, ?, NOW(), NOW())`,
      [school_id, resolvedBranchId, category_name, sort_order || 0, status || 1, created_by]
    );
    return result.insertId;
  }

  static async updateCategory(id, school_id, { branch_id, category_name, sort_order, status, modify_by = null }, branchId = null) {
    const callerBranchId = DataScope.parseBranchId(branchId);
    let sql = `UPDATE certificate_category 
       SET category_name = COALESCE(?, category_name),
           sort_order = COALESCE(?, sort_order),
           status = COALESCE(?, status),
           modify_by = ?,
           modify_at = NOW()`;
    const params = [category_name, sort_order, status, modify_by];
    if (!callerBranchId && branch_id !== undefined) {
      sql += `, branch_id = ?`;
      params.push(DataScope.parseBranchId(branch_id));
    }
    sql += ` WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, school_id);

    if (callerBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(callerBranchId);
    }

    const [result] = await pool.query(sql, params);
    return result.affectedRows > 0;
  }

  static async deleteCategory(id, school_id, branchId = null) {
    let sql = `UPDATE certificate_category SET status = 4, modify_at = NOW() WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, school_id];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return result.affectedRows > 0;
  }

  // ================= TEMPLATES =================
  static async getAllTemplates(schoolId, { categoryId = null, search = '', status = null, branchId = null } = {}) {
    let sql = `
      SELECT t.*, c.category_name, bm.branch_name, bm.branch_code 
      FROM certificate_template t
      LEFT JOIN certificate_category c ON t.certificate_category = c.id
      LEFT JOIN branch_master bm ON t.branch_id = bm.id
      WHERE t.school_id = ? AND t.status != 4
    `;
    const params = [schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND (t.branch_id = ? OR t.branch_id IS NULL)`;
      params.push(cleanBranchId);
    }

    if (categoryId) {
      sql += ` AND t.certificate_category = ?`;
      params.push(categoryId);
    }

    if (search && search.trim()) {
      sql += ` AND (t.template_name LIKE ? OR t.certificate_heading LIKE ?)`;
      params.push(`%${search.trim()}%`, `%${search.trim()}%`);
    }

    if (status !== null && status !== undefined && status !== '') {
      sql += ` AND t.status = ?`;
      params.push(Number(status));
    }

    sql += ` ORDER BY t.id DESC`;

    const [rows] = await pool.query(sql, params);
    return rows;
  }

  static async getTemplateById(id, schoolId, branchId = null) {
    let sql = `SELECT t.*, c.category_name, bm.branch_name, bm.branch_code 
       FROM certificate_template t
       LEFT JOIN certificate_category c ON t.certificate_category = c.id
       LEFT JOIN branch_master bm ON t.branch_id = bm.id
       WHERE t.id = ? AND t.school_id = ? AND t.status != 4`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND (t.branch_id = ? OR t.branch_id IS NULL)`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows[0] || null;
  }

  static async createTemplate({
    school_id,
    branch_id = null,
    certificate_category,
    template_name,
    certificate_heading,
    short_description = '',
    description,
    border = '1',
    certified_by = 'Principal',
    status = 1,
    created_by = null,
  }) {
    const resolvedBranchId = DataScope.parseBranchId(branch_id);
    const [result] = await pool.query(
      `INSERT INTO certificate_template 
       (school_id, branch_id, certificate_category, template_name, certificate_heading, short_description, description, border, certified_by, status, created_by, created_at, modify_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
      [
        school_id,
        resolvedBranchId,
        certificate_category,
        template_name,
        certificate_heading,
        short_description || '',
        description,
        border || '1',
        certified_by || 'Principal',
        status || 1,
        created_by,
      ]
    );
    return result.insertId;
  }

  static async updateTemplate(
    id,
    school_id,
    {
      branch_id,
      certificate_category,
      template_name,
      certificate_heading,
      short_description,
      description,
      border,
      certified_by,
      status,
      modify_by = null,
    },
    branchId = null
  ) {
    const callerBranchId = DataScope.parseBranchId(branchId);
    let sql = `UPDATE certificate_template 
       SET certificate_category = COALESCE(?, certificate_category),
           template_name = COALESCE(?, template_name),
           certificate_heading = COALESCE(?, certificate_heading),
           short_description = COALESCE(?, short_description),
           description = COALESCE(?, description),
           border = COALESCE(?, border),
           certified_by = COALESCE(?, certified_by),
           status = COALESCE(?, status),
           modify_by = ?,
           modify_at = NOW()`;
    const params = [
      certificate_category,
      template_name,
      certificate_heading,
      short_description,
      description,
      border,
      certified_by,
      status,
      modify_by,
    ];

    if (!callerBranchId && branch_id !== undefined) {
      sql += `, branch_id = ?`;
      params.push(DataScope.parseBranchId(branch_id));
    }

    sql += ` WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, school_id);

    if (callerBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(callerBranchId);
    }

    const [result] = await pool.query(sql, params);
    return result.affectedRows > 0;
  }

  static async deleteTemplate(id, school_id, branchId = null) {
    let sql = `UPDATE certificate_template SET status = 4, modify_at = NOW() WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, school_id];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return result.affectedRows > 0;
  }

  // ================= BORDERS =================
  static async getAllBorders(schoolId, { search = '', status = null, page = null, limit = null, branchId = null } = {}) {
    let whereSql = ` WHERE school_id = ? AND status != 4`;
    const whereParams = [schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      whereSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      whereParams.push(cleanBranchId);
    }

    if (search && String(search).trim()) {
      const term = `%${String(search).trim()}%`;
      whereSql += ` AND (image LIKE ? OR CAST(id AS CHAR) LIKE ?)`;
      whereParams.push(term, term);
    }

    if (status !== null && status !== undefined && status !== '') {
      whereSql += ` AND status = ?`;
      whereParams.push(Number(status));
    }

    if (page !== null && page !== undefined && page !== '' || (limit !== null && limit !== undefined && limit !== '')) {
      const safePage = Math.max(1, parseInt(page, 10) || 1);
      const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 12));
      const offset = (safePage - 1) * safeLimit;

      const [countResult] = await pool.query(
        `SELECT COUNT(*) AS total FROM certificate_border_master ${whereSql}`,
        whereParams
      );
      const total = Number(countResult[0]?.total || 0);
      const totalPages = Math.ceil(total / safeLimit) || 1;

      const [rows] = await pool.query(
        `SELECT * FROM certificate_border_master ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
        [...whereParams, safeLimit, offset]
      );
      return {
        borders: rows,
        total,
        page: safePage,
        limit: safeLimit,
        totalPages,
        hasMore: safePage < totalPages,
      };
    }

    const [rows] = await pool.query(
      `SELECT * FROM certificate_border_master ${whereSql} ORDER BY id DESC`,
      whereParams
    );
    return rows;
  }

  static async getBorderById(id, schoolId, isPlatformAdmin = false, branchId = null) {
    let sql = `SELECT * FROM certificate_border_master WHERE id = ? AND status != 4`;
    const params = [id];
    if (!isPlatformAdmin && schoolId && Number(schoolId) !== 0) {
      sql += ` AND (school_id = ? OR school_id IS NULL)`;
      params.push(schoolId);
      const cleanBranchId = DataScope.parseBranchId(branchId);
      if (cleanBranchId) {
        sql += ` AND (branch_id = ? OR branch_id IS NULL)`;
        params.push(cleanBranchId);
      }
    }
    const [rows] = await pool.query(sql, params);
    return rows[0] || null;
  }

  static async createBorder({ school_id, branch_id = null, branchId = null, image, status = 1 }) {
    const finalBranchId = DataScope.parseBranchId(branch_id !== undefined ? branch_id : branchId);
    const [result] = await pool.query(
      `INSERT INTO certificate_border_master (school_id, branch_id, image, status, created_on)
       VALUES (?, ?, ?, ?, NOW())`,
      [school_id, finalBranchId, image, status]
    );
    return result.insertId;
  }

  static async updateBorder(id, schoolId, { image, status }, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let sql = `UPDATE certificate_border_master 
       SET image = COALESCE(?, image),
           status = COALESCE(?, status)
       WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [image, status, id, schoolId];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return result.affectedRows > 0;
  }

  static async deleteBorder(id, schoolId, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let sql = `DELETE FROM certificate_border_master WHERE id = ? AND school_id = ?`;
    const params = [id, schoolId];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return result.affectedRows > 0;
  }

  // ================= ISSUED CERTIFICATES (CERTIFICATE CREATE) =================
  static async getAllIssuedCertificates(
    schoolId,
    { classId = null, sectionId = null, academicYear = null, studentId = null, categoryId = null, templateId = null, search = '', page = null, limit = null, branchId = null } = {}
  ) {
    let baseWhere = ` WHERE sc.school_id = ? AND sc.status != 4`;
    const params = [schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      baseWhere += ` AND COALESCE(sc.branch_id, s.branch_id) = ?`;
      params.push(cleanBranchId);
    }

    if (classId) {
      baseWhere += ` AND (scl.class_id = ? OR s.class = ?)`;
      params.push(classId, classId);
    }
    if (sectionId) {
      baseWhere += ` AND (scl.section_id = ? OR s.section = ?)`;
      params.push(sectionId, sectionId);
    }
    if (academicYear) {
      baseWhere += ` AND (scl.academic_year = ? OR s.academic_year = ?)`;
      params.push(academicYear, academicYear);
    }
    if (studentId) {
      baseWhere += ` AND sc.student_id = ?`;
      params.push(studentId);
    }
    if (categoryId) {
      baseWhere += ` AND sc.certificate_category_id = ?`;
      params.push(categoryId);
    }
    if (templateId) {
      baseWhere += ` AND sc.certificate_template_id = ?`;
      params.push(templateId);
    }
    if (search && search.trim()) {
      baseWhere += ` AND (s.first_name LIKE ? OR s.last_name LIKE ? OR s.admission_number LIKE ? OR s.primary_contact_number LIKE ? OR s.email_address LIKE ? OR ct.template_name LIKE ? OR cat.category_name LIKE ?)`;
      params.push(`%${search.trim()}%`, `%${search.trim()}%`, `%${search.trim()}%`, `%${search.trim()}%`, `%${search.trim()}%`, `%${search.trim()}%`, `%${search.trim()}%`);
    }

    const joinClause = `
      FROM student_certificate sc
      LEFT JOIN student_master s ON sc.student_id = s.id
      LEFT JOIN student_class scl ON s.id = scl.student_id AND scl.status = 1
      LEFT JOIN class_master cm ON COALESCE(scl.class_id, s.class) = cm.id
      LEFT JOIN section_master sec ON COALESCE(scl.section_id, s.section) = sec.id
      LEFT JOIN academic_year_master aym ON COALESCE(scl.academic_year, s.academic_year) = aym.id
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN student_to_parent stp ON s.id = stp.student_id
      LEFT JOIN parent_info p ON p.id = COALESCE(stp.father_id, stp.guardian_id)
      LEFT JOIN student_address sa ON sa.id = (
        SELECT sa2.id
        FROM student_address sa2
        WHERE sa2.student_id = s.id
        ORDER BY (sa2.address_type = 1) DESC, sa2.id DESC
        LIMIT 1
      )
      LEFT JOIN cities stu_city ON sa.city = stu_city.id
      LEFT JOIN states stu_state ON sa.state = stu_state.id_state
      LEFT JOIN countries stu_country ON sa.country = stu_country.id
      LEFT JOIN certificate_category cat ON sc.certificate_category_id = cat.id
      LEFT JOIN certificate_template ct ON sc.certificate_template_id = ct.id
    `;

    if (page !== null && limit !== null) {
      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, parseInt(limit, 10) || 10);
      const offset = (pageNum - 1) * limitNum;

      const countSql = `SELECT COUNT(DISTINCT sc.id) as total ${joinClause} ${baseWhere}`;
      const [countRows] = await pool.query(countSql, params);
      const total = countRows[0]?.total || 0;

      let selectSql = `
        SELECT sc.*, 
               s.first_name, s.last_name, s.admission_number, s.admission_date, s.date_of_birth,
               g.gender AS gender,
               TRIM(CONCAT(COALESCE(p.first_name, ''), ' ', COALESCE(p.last_name, ''))) AS guardian_name,
               COALESCE(s.primary_contact_number, p.phone) AS primary_contact_number,
               s.email_address, s.picture,
               stu_city.name AS city,
               stu_state.state AS state,
               stu_country.name AS country,
               COALESCE(scl.roll_number, s.roll_number) AS roll_number,
               COALESCE(scl.class_id, s.class) AS class_id,
               COALESCE(scl.section_id, s.section) AS section_id,
               COALESCE(aym.academic_year, scl.academic_year, s.academic_year) AS academic_year,
               aym.academic_year AS academic_year_name,
               cm.class_name, sec.section_name,
               cat.category_name,
               ct.template_name, ct.certificate_heading, ct.short_description, ct.description AS template_description, ct.certified_by, ct.border
        ${joinClause}
        ${baseWhere}
        ORDER BY sc.id DESC
        LIMIT ? OFFSET ?
      `;

      const [rows] = await pool.query(selectSql, [...params, limitNum, offset]);
      return {
        data: rows,
        pagination: {
          totalRecords: total,
          totalPages: Math.ceil(total / limitNum) || 1,
          currentPage: pageNum,
          limit: limitNum,
        },
      };
    }

    let sql = `
      SELECT sc.*, 
             s.first_name, s.last_name, s.admission_number, s.admission_date, s.date_of_birth,
             g.gender AS gender,
             TRIM(CONCAT(COALESCE(p.first_name, ''), ' ', COALESCE(p.last_name, ''))) AS guardian_name,
             COALESCE(s.primary_contact_number, p.phone) AS primary_contact_number,
             s.email_address, s.picture,
             stu_city.name AS city,
             stu_state.state AS state,
             stu_country.name AS country,
             COALESCE(scl.roll_number, s.roll_number) AS roll_number,
             COALESCE(scl.class_id, s.class) AS class_id,
             COALESCE(scl.section_id, s.section) AS section_id,
             COALESCE(aym.academic_year, scl.academic_year, s.academic_year) AS academic_year,
             aym.academic_year AS academic_year_name,
             cm.class_name, sec.section_name,
             cat.category_name,
             ct.template_name, ct.certificate_heading, ct.short_description, ct.description AS template_description, ct.certified_by, ct.border
      ${joinClause}
      ${baseWhere}
      ORDER BY sc.id DESC
    `;

    const [rows] = await pool.query(sql, params);
    return rows;
  }

  static async getIssuedCertificateById(id, schoolId, branchId = null) {
    let sql = `SELECT sc.*, 
             s.first_name, s.last_name, s.admission_number, s.admission_date, s.date_of_birth,
             g.gender AS gender,
             TRIM(CONCAT(COALESCE(p.first_name, ''), ' ', COALESCE(p.last_name, ''))) AS guardian_name,
             COALESCE(s.primary_contact_number, p.phone) AS primary_contact_number,
             s.email_address, s.picture,
             stu_city.name AS city,
             stu_state.state AS state,
             stu_country.name AS country,
             COALESCE(scl.roll_number, s.roll_number) AS roll_number,
             COALESCE(scl.class_id, s.class) AS class_id,
             COALESCE(scl.section_id, s.section) AS section_id,
             COALESCE(aym.academic_year, scl.academic_year, s.academic_year) AS academic_year,
             aym.academic_year AS academic_year_name,
             cm.class_name, sec.section_name,
             cat.category_name,
             ct.template_name, ct.certificate_heading, ct.short_description, ct.description AS template_description, ct.certified_by, ct.border,
             sch.school_name, sch.school_code, sch.address as school_address, sch.email as school_email, sch.phone_number as school_phone, sch.school_logo, sch.affiliation_board,
             sch_city.name AS school_city
      FROM student_certificate sc
      LEFT JOIN student_master s ON sc.student_id = s.id
      LEFT JOIN student_class scl ON s.id = scl.student_id AND scl.status = 1
      LEFT JOIN class_master cm ON COALESCE(scl.class_id, s.class) = cm.id
      LEFT JOIN section_master sec ON COALESCE(scl.section_id, s.section) = sec.id
      LEFT JOIN academic_year_master aym ON COALESCE(scl.academic_year, s.academic_year) = aym.id
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN student_to_parent stp ON s.id = stp.student_id
      LEFT JOIN parent_info p ON p.id = COALESCE(stp.father_id, stp.guardian_id)
      LEFT JOIN student_address sa ON sa.id = (
        SELECT sa2.id
        FROM student_address sa2
        WHERE sa2.student_id = s.id
        ORDER BY (sa2.address_type = 1) DESC, sa2.id DESC
        LIMIT 1
      )
      LEFT JOIN cities stu_city ON sa.city = stu_city.id
      LEFT JOIN states stu_state ON sa.state = stu_state.id_state
      LEFT JOIN countries stu_country ON sa.country = stu_country.id
      LEFT JOIN certificate_category cat ON sc.certificate_category_id = cat.id
      LEFT JOIN certificate_template ct ON sc.certificate_template_id = ct.id
      LEFT JOIN school_master sch ON sc.school_id = sch.id
      LEFT JOIN cities sch_city ON sch.city = sch_city.id
      WHERE sc.id = ? AND sc.school_id = ? AND sc.status != 4`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND COALESCE(sc.branch_id, s.branch_id) = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows[0] || null;
  }

  static async createIssuedCertificate({
    school_id,
    branch_id = null,
    certificate_category_id,
    certificate_template_id,
    student_id,
    certificate_date,
    certificate_description,
    status = 1,
    created_by = null,
  }) {
    let resolvedBranchId = DataScope.parseBranchId(branch_id);
    if (!resolvedBranchId && student_id) {
      const [stu] = await pool.query(
        'SELECT branch_id FROM student_master WHERE id = ? AND school_id = ? AND status != 4',
        [student_id, school_id]
      );
      if (stu.length && stu[0].branch_id) {
        resolvedBranchId = DataScope.parseBranchId(stu[0].branch_id);
      }
    }
    if (!resolvedBranchId) {
      const [mainBranch] = await pool.query(
        'SELECT id FROM branch_master WHERE school_id = ? AND status IN (1, 2) ORDER BY is_main_branch DESC, id ASC LIMIT 1',
        [school_id]
      );
      if (mainBranch.length) resolvedBranchId = mainBranch[0].id;
    }

    const [result] = await pool.query(
      `INSERT INTO student_certificate 
       (school_id, branch_id, certificate_category_id, certificate_template_id, student_id, certificate_date, certificate_description, status, created_by, created_at, modify_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
      [
        school_id,
        resolvedBranchId,
        certificate_category_id,
        certificate_template_id,
        student_id,
        certificate_date,
        certificate_description,
        status || 1,
        created_by,
      ]
    );
    return result.insertId;
  }

  static async deleteIssuedCertificate(id, school_id, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let sql = `
      UPDATE student_certificate sc
      LEFT JOIN student_master s ON sc.student_id = s.id
      SET sc.status = 4, sc.modify_at = NOW()
      WHERE sc.id = ? AND sc.school_id = ? AND sc.status != 4
    `;
    const params = [id, school_id];
    if (cleanBranchId) {
      sql += ` AND COALESCE(sc.branch_id, s.branch_id) = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return result.affectedRows > 0;
  }
}

module.exports = CertificateModel;
