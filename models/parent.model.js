const { pool } = require('../config/db.config');
const { saveBase64File, hardDeleteFile } = require('../utils/file.util');
const DataScope = require('../utils/dataScope.util');

class ParentModel {
  static _linksRepaired = false;

  static normalizeEmail(email) {
    if (email === undefined || email === null) return null;
    const trimmed = String(email).trim().toLowerCase();
    return trimmed || null;
  }

  /**
   * Ensure clean fresh two-table Parent schema exists:
   *  - parent_master : global login credentials ONLY (1 unique row per email across the ERP)
   *  - parent_info   : school & branch-scoped parent profile + inline address fields
   */
  static async initTable() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`parent_master\` (
        \`id\` INT(11) NOT NULL AUTO_INCREMENT,
        \`email\` VARCHAR(255) NOT NULL,
        \`password\` VARCHAR(255) DEFAULT NULL,
        \`otp\` VARCHAR(10) DEFAULT NULL,
        \`otp_expires_at\` DATETIME DEFAULT NULL,
        \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_parent_master_email\` (\`email\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`parent_info\` (
        \`id\` INT(11) NOT NULL AUTO_INCREMENT,
        \`parent_id\` INT(11) DEFAULT NULL COMMENT 'FK -> parent_master.id (global credential)',
        \`school_id\` INT(11) NOT NULL DEFAULT 1,
        \`branch_id\` INT(11) DEFAULT NULL,
        \`first_name\` VARCHAR(255) DEFAULT NULL,
        \`last_name\` VARCHAR(255) DEFAULT NULL,
        \`phone\` VARCHAR(255) DEFAULT NULL,
        \`occupation\` VARCHAR(255) DEFAULT NULL,
        \`relation\` VARCHAR(255) DEFAULT NULL,
        \`parent_type\` INT(11) DEFAULT NULL COMMENT '1=Father, 2=Mother, 3=Guardian',
        \`picture\` MEDIUMTEXT DEFAULT NULL,
        \`address1\` MEDIUMTEXT DEFAULT NULL,
        \`address2\` MEDIUMTEXT DEFAULT NULL,
        \`country\` INT(11) DEFAULT NULL,
        \`state\` INT(11) DEFAULT NULL,
        \`city\` INT(11) DEFAULT NULL,
        \`postal_code\` VARCHAR(100) DEFAULT NULL,
        \`address_type\` INT(11) DEFAULT NULL,
        \`status\` INT(11) NOT NULL DEFAULT 1 COMMENT '1=Active, 2=Inactive, 4=Deleted',
        \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        KEY \`idx_parent_info_parent_id\` (\`parent_id\`),
        KEY \`idx_parent_info_school_branch\` (\`school_id\`, \`branch_id\`),
        KEY \`idx_parent_info_phone\` (\`school_id\`, \`phone\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
  }

  /**
   * Resolve an existing global parent_master row for `email`, or create a brand-new row
   * with `password = NULL` (parent sets their own password on first Email OTP sign-in).
   * Never modifies an existing credential's password and never creates duplicate emails.
   */
  static async resolveOrCreateGlobalCredential({ email } = {}, conn = pool) {
    const cleanEmail = ParentModel.normalizeEmail(email);
    if (!cleanEmail) return null;

    const [existing] = await conn.query(
      `SELECT id FROM parent_master WHERE LOWER(TRIM(email)) = ? LIMIT 1`,
      [cleanEmail]
    );
    if (existing && existing.length > 0) {
      return Number(existing[0].id);
    }

    try {
      const [ins] = await conn.query(
        `INSERT INTO parent_master (email, password, created_at) VALUES (?, NULL, NOW())`,
        [cleanEmail]
      );
      return Number(ins.insertId);
    } catch (err) {
      if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
        const [retry] = await conn.query(
          `SELECT id FROM parent_master WHERE LOWER(TRIM(email)) = ? LIMIT 1`,
          [cleanEmail]
        );
        if (retry && retry.length > 0) return Number(retry[0].id);
      }
      throw err;
    }
  }

  /**
   * Delete an unreferenced parent_master row ONLY when zero rows in parent_info
   * (of ANY status, including soft-deleted status=4 audit records) still point to it.
   * Triggered strictly when a parent's email is updated or cleared.
   */
  static async cleanupOrphanedCredential(accountId, conn = pool) {
    const id = Number(accountId);
    if (!Number.isInteger(id) || id <= 0) return false;

    const [delRes] = await conn.query(
      `DELETE FROM parent_master
       WHERE id = ?
         AND NOT EXISTS (
           SELECT 1 FROM parent_info p WHERE p.parent_id = parent_master.id
         )`,
      [id]
    );

    if (delRes && delRes.affectedRows > 0) {
      try {
        const RefreshTokenModel = require('./refreshToken.model');
        await RefreshTokenModel.revokeAllForUser('ParentPortal', id).catch(() => {});
        const SessionRevocationService = require('../services/sessionRevocation.service');
        SessionRevocationService.revokeUserSessions('ParentPortal', id);
      } catch (_) {}
      return true;
    }
    return false;
  }

  static async findAccountByEmail(email) {
    const cleanEmail = ParentModel.normalizeEmail(email);
    if (!cleanEmail) return null;
    const [rows] = await pool.query(
      `SELECT id, email, password, otp, otp_expires_at, created_at, updated_at
       FROM parent_master
       WHERE LOWER(TRIM(email)) = ?
       LIMIT 1`,
      [cleanEmail]
    );
    return rows && rows.length > 0 ? rows[0] : null;
  }

  static async findAccountById(accountId) {
    const id = Number(accountId);
    if (!Number.isInteger(id) || id <= 0) return null;
    const [rows] = await pool.query(
      `SELECT id, email, password, otp, otp_expires_at, created_at, updated_at
       FROM parent_master
       WHERE id = ?
       LIMIT 1`,
      [id]
    );
    return rows && rows.length > 0 ? rows[0] : null;
  }

  /**
   * Fetch all active school/branch parent_info profiles linked to a global parent_master account.
   */
  static async getProfilesByAccountId(accountId) {
    const id = Number(accountId);
    if (!Number.isInteger(id) || id <= 0) return [];
    const [rows] = await pool.query(
      `SELECT
         p.*,
         pm.email AS email,
         pm.email AS account_email,
         p.parent_id AS parent_account_id,
         sch.school_name,
         sch.school_code,
         sch.school_logo,
         sch.address AS school_address,
         sch.phone_number AS school_phone,
         sch.email AS school_email,
         sch.status AS school_status,
         brm.branch_name,
         brm.branch_code,
         brm.status AS branch_status
       FROM parent_info p
       LEFT JOIN parent_master pm ON p.parent_id = pm.id
       JOIN school_master sch ON p.school_id = sch.id
       LEFT JOIN branch_master brm ON p.branch_id = brm.id AND brm.school_id = p.school_id
       WHERE p.parent_id = ?
         AND p.status = 1
         AND sch.status != 4
         AND (p.branch_id IS NULL OR (brm.id IS NOT NULL AND brm.status != 4))
       ORDER BY p.id ASC`,
      [id]
    );
    return rows || [];
  }

  /**
   * One-time idempotent repair for any student_to_parent rows previously marked status=4
   * when only one parent (e.g. Mother) was deleted while the other parent (e.g. Father) remained active.
   */
  static async repairCorruptedStudentParentLinks() {
    if (ParentModel._linksRepaired) return;
    try {
      await pool.query(`
        UPDATE student_to_parent stp
        LEFT JOIN parent_info pf ON pf.id = stp.father_id AND pf.status != 4
        LEFT JOIN parent_info pm ON pm.id = stp.mother_id AND pm.status != 4
        LEFT JOIN parent_info pg ON pg.id = stp.guardian_id AND pg.status != 4
        JOIN student_master s ON s.id = stp.student_id
        SET
          stp.father_id = CASE WHEN stp.father_id IS NOT NULL AND pf.id IS NULL THEN NULL ELSE stp.father_id END,
          stp.mother_id = CASE WHEN stp.mother_id IS NOT NULL AND pm.id IS NULL THEN NULL ELSE stp.mother_id END,
          stp.guardian_id = CASE
            WHEN stp.guardian_id IS NOT NULL AND pg.id IS NULL THEN COALESCE(pf.id, pm.id)
            ELSE stp.guardian_id
          END,
          stp.status = CASE
            WHEN s.status != 4 AND (pf.id IS NOT NULL OR pm.id IS NOT NULL OR pg.id IS NOT NULL) THEN 1
            WHEN pf.id IS NULL AND pm.id IS NULL AND pg.id IS NULL THEN 4
            ELSE stp.status
          END
        WHERE
          (stp.father_id IS NOT NULL AND pf.id IS NULL)
          OR (stp.mother_id IS NOT NULL AND pm.id IS NULL)
          OR (stp.guardian_id IS NOT NULL AND pg.id IS NULL)
      `);
      ParentModel._linksRepaired = true;
    } catch (e) {
      console.error('Error repairing student_to_parent links:', e.message);
    }
  }

  static async getAll(schoolId, { search = '', name = '', email = '', classId = '', sectionId = '', status = '', branchId = null, limit = 12, offset = 0 } = {}) {
    await ParentModel.repairCorruptedStudentParentLinks();
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let sql = `
      SELECT 
        p.id,
        p.parent_id,
        p.school_id,
        p.branch_id,
        p.first_name,
        p.last_name,
        CONCAT(IFNULL(p.first_name, ''), ' ', IFNULL(p.last_name, '')) AS full_name,
        pm.email AS email,
        p.phone,
        p.occupation,
        p.relation,
        p.parent_type,
        p.picture,
        p.address1,
        p.address2,
        p.country,
        p.state,
        p.city,
        p.postal_code,
        p.status,
        p.created_at,
        COALESCE(brm_p.branch_name, MAX(brm.branch_name)) AS branch_name,
        COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(s.admission_number)), ''), CAST(s.id AS CHAR))) AS total_children
      FROM parent_info p
      LEFT JOIN parent_master pm ON p.parent_id = pm.id
      LEFT JOIN branch_master brm_p ON p.branch_id = brm_p.id
      LEFT JOIN student_to_parent stp ON (p.id = stp.father_id OR p.id = stp.mother_id OR p.id = stp.guardian_id) AND stp.status = 1 AND stp.school_id = p.school_id
      LEFT JOIN student_master s ON stp.student_id = s.id AND s.status != 4 AND s.school_id = p.school_id${cleanBranchId ? ' AND s.branch_id = ?' : ''}
      LEFT JOIN branch_master brm ON s.branch_id = brm.id
      WHERE (p.school_id = ? OR ? IS NULL) AND p.status != 4
    `;

    const params = [];
    if (cleanBranchId) params.push(cleanBranchId);
    params.push(schoolId, schoolId);

    if (String(status) === '1' || String(status).toLowerCase() === 'active') {
      sql += ` AND p.status = 1`;
    } else if (String(status) === '2' || String(status).toLowerCase() === 'inactive') {
      sql += ` AND p.status = 2`;
    }

    if (search) {
      sql += ` AND (p.first_name LIKE ? OR p.last_name LIKE ? OR pm.email LIKE ? OR p.phone LIKE ?)`;
      const searchParam = `%${search}%`;
      params.push(searchParam, searchParam, searchParam, searchParam);
    }

    if (name) {
      sql += ` AND (p.first_name LIKE ? OR p.last_name LIKE ?)`;
      const nameParam = `%${name}%`;
      params.push(nameParam, nameParam);
    }

    if (email) {
      sql += ` AND pm.email LIKE ?`;
      params.push(`%${email}%`);
    }

    if (classId) {
      sql += ` AND s.class = ?`;
      params.push(classId);
    }

    if (sectionId) {
      sql += ` AND s.section = ?`;
      params.push(sectionId);
    }

    if (cleanBranchId) {
      sql += ` AND p.branch_id = ?`;
      params.push(cleanBranchId);
    }

    sql += ` GROUP BY p.id ORDER BY p.id DESC LIMIT ? OFFSET ?`;
    params.push(Number(limit), Number(offset));

    const [rows] = await pool.query(sql, params);

    // Get total count for pagination (strictly matches data query JOIN conditions)
    let countSql = `
      SELECT COUNT(DISTINCT p.id) AS total
      FROM parent_info p
      LEFT JOIN parent_master pm ON p.parent_id = pm.id
      LEFT JOIN student_to_parent stp ON (p.id = stp.father_id OR p.id = stp.mother_id OR p.id = stp.guardian_id) AND stp.status = 1 AND stp.school_id = p.school_id
      LEFT JOIN student_master s ON stp.student_id = s.id AND s.status != 4 AND s.school_id = p.school_id${cleanBranchId ? ' AND s.branch_id = ?' : ''}
      WHERE (p.school_id = ? OR ? IS NULL) AND p.status != 4
    `;
    const countParams = [];
    if (cleanBranchId) countParams.push(cleanBranchId);
    countParams.push(schoolId, schoolId);

    if (String(status) === '1' || String(status).toLowerCase() === 'active') {
      countSql += ` AND p.status = 1`;
    } else if (String(status) === '2' || String(status).toLowerCase() === 'inactive') {
      countSql += ` AND p.status = 2`;
    }

    if (search) {
      countSql += ` AND (p.first_name LIKE ? OR p.last_name LIKE ? OR pm.email LIKE ? OR p.phone LIKE ?)`;
      const searchParam = `%${search}%`;
      countParams.push(searchParam, searchParam, searchParam, searchParam);
    }

    if (name) {
      countSql += ` AND (p.first_name LIKE ? OR p.last_name LIKE ?)`;
      const nameParam = `%${name}%`;
      countParams.push(nameParam, nameParam);
    }

    if (email) {
      countSql += ` AND pm.email LIKE ?`;
      countParams.push(`%${email}%`);
    }

    if (classId) {
      countSql += ` AND s.class = ?`;
      countParams.push(classId);
    }

    if (sectionId) {
      countSql += ` AND s.section = ?`;
      countParams.push(sectionId);
    }

    if (cleanBranchId) {
      countSql += ` AND p.branch_id = ?`;
      countParams.push(cleanBranchId);
    }

    const [countRows] = await pool.query(countSql, countParams);
    const total = countRows[0]?.total || 0;

    return { parents: rows, total };
  }

  static async getById(id, schoolId, branchId = null) {
    await ParentModel.repairCorruptedStudentParentLinks();
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let sql = `
      SELECT 
        p.*,
        pm.email AS email,
        CONCAT(IFNULL(p.first_name, ''), ' ', IFNULL(p.last_name, '')) AS full_name,
        co.name AS country_name,
        st.state AS state_name,
        cit.name AS city_name
      FROM parent_info p
      LEFT JOIN parent_master pm ON p.parent_id = pm.id
      LEFT JOIN countries co ON p.country = co.id
      LEFT JOIN states st ON p.state = st.id_state
      LEFT JOIN cities cit ON p.city = cit.id
      WHERE p.id = ? AND (p.school_id = ? OR ? IS NULL) AND p.status != 4
    `;
    const params = [id, schoolId, schoolId];
    if (cleanBranchId) {
      sql += ` AND p.branch_id = ?`;
      params.push(cleanBranchId);
    }
    sql += ` LIMIT 1`;
    const [rows] = await pool.query(sql, params);
    if (!rows[0]) return null;

    const parent = rows[0];
    const effectiveBranchId = cleanBranchId || DataScope.parseBranchId(parent.branch_id);

    parent.address = {
      address1: parent.address1 || null,
      address2: parent.address2 || null,
      country: parent.country || null,
      state: parent.state || null,
      city: parent.city || null,
      postal_code: parent.postal_code || null,
      address_type: parent.address_type || null,
      country_name: parent.country_name || '',
      state_name: parent.state_name || '',
      city_name: parent.city_name || '',
    };

    // Resolve both father and mother through student_to_parent link if available (strictly school & branch scoped)
    let stpSql = `SELECT father_id, mother_id FROM student_to_parent WHERE (father_id = ? OR mother_id = ?) AND (school_id = ? OR ? IS NULL) AND status != 4`;
    const stpParams = [id, id, schoolId, schoolId];
    if (effectiveBranchId) {
      stpSql += ` AND branch_id = ?`;
      stpParams.push(effectiveBranchId);
    }
    stpSql += ` LIMIT 1`;
    const [stpRows] = await pool.query(stpSql, stpParams);

    let father = null;
    let mother = null;

    if (stpRows.length > 0) {
      const { father_id, mother_id } = stpRows[0];
      if (father_id) {
        let fSql = `SELECT p.*, pm.email AS email FROM parent_info p LEFT JOIN parent_master pm ON p.parent_id = pm.id WHERE p.id = ? AND (p.school_id = ? OR ? IS NULL) AND p.status != 4`;
        const fParams = [father_id, schoolId, schoolId];
        if (cleanBranchId) {
          fSql += ` AND p.branch_id = ?`;
          fParams.push(cleanBranchId);
        }
        const [fRows] = await pool.query(fSql, fParams);
        if (fRows.length > 0) father = fRows[0];
      }
      if (mother_id) {
        let mSql = `SELECT p.*, pm.email AS email FROM parent_info p LEFT JOIN parent_master pm ON p.parent_id = pm.id WHERE p.id = ? AND (p.school_id = ? OR ? IS NULL) AND p.status != 4`;
        const mParams = [mother_id, schoolId, schoolId];
        if (cleanBranchId) {
          mSql += ` AND p.branch_id = ?`;
          mParams.push(cleanBranchId);
        }
        const [mRows] = await pool.query(mSql, mParams);
        if (mRows.length > 0) mother = mRows[0];
      }
    }

    if (!father && !mother) {
      if (parent.relation === 'Mother' || Number(parent.parent_type) === 2) {
        mother = { ...parent };
      } else {
        father = { ...parent };
      }
    } else {
      if (!mother && (parent.relation === 'Mother' || Number(parent.parent_type) === 2)) {
        mother = { ...parent };
      }
      if (!father && (parent.relation === 'Father' || Number(parent.parent_type) === 1)) {
        father = { ...parent };
      }
    }

    parent.father = father;
    parent.mother = mother;

    // Fetch linked children (students)
    let childrenSql = `
      SELECT 
        s.id AS student_id,
        s.id,
        s.admission_number,
        s.roll_number,
        s.first_name,
        s.last_name,
        CONCAT(s.first_name, ' ', s.last_name) AS full_name,
        g.gender AS gender,
        s.admission_date,
        s.created_at,
        s.status,
        s.status AS student_status,
        cm.class_name,
        s.class AS class_id,
        sec.section_name,
        s.section AS section_id,
        s.picture
      FROM student_to_parent stp
      JOIN student_master s ON stp.student_id = s.id AND stp.school_id = s.school_id
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN class_master cm ON s.class = cm.id
      LEFT JOIN section_master sec ON s.section = sec.id
      WHERE (stp.father_id = ? OR stp.mother_id = ? OR stp.guardian_id = ?) 
        AND (s.school_id = ? OR ? IS NULL)
        AND stp.status != 4 AND s.status != 4
    `;
    const childrenParams = [id, id, id, schoolId, schoolId];
    if (cleanBranchId) {
      childrenSql += ` AND s.branch_id = ?`;
      childrenParams.push(cleanBranchId);
    }
    childrenSql += ` GROUP BY s.id ORDER BY (s.status = 1) DESC, s.id DESC`;
    const [children] = await pool.query(childrenSql, childrenParams);

    const seenKeys = new Set();
    const uniqueChildren = [];
    for (const c of children || []) {
      const key = c.admission_number && String(c.admission_number).trim()
        ? `adm_${String(c.admission_number).trim().toLowerCase()}`
        : `id_${c.id}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        uniqueChildren.push(c);
      }
    }

    parent.children = uniqueChildren;
    return parent;
  }

  /**
   * Reusing an existing email or mobile number is allowed across schools, branches,
   * and parents (existing emails link smoothly to the single global parent_master credential).
   */
  static async checkEmail() {
    return false;
  }

  static async checkPhone() {
    return false;
  }

  static async checkDuplicate() {
    return { isEmailDuplicate: false, isPhoneDuplicate: false };
  }

  static async create(schoolId, data, branchId = null) {
    const {
      first_name,
      last_name = '',
      email = null,
      phone = null,
      occupation = null,
      relation = 'Father',
      parent_type = 1,
      picture = null,
      address1 = null,
      address2 = null,
      country = null,
      state = null,
      city = null,
      postal_code = null,
      address_type = null,
      status = 1,
    } = data;

    const candidateBranchId = DataScope.parseBranchId(branchId ?? data.branch_id ?? data.branchId);
    let finalBranchId = null;
    if (candidateBranchId) {
      const [bRows] = await pool.query(
        'SELECT id FROM branch_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1',
        [candidateBranchId, schoolId]
      );
      if (!bRows || bRows.length === 0) {
        const err = new Error('Invalid branch selected for this school.');
        err.statusCode = 400;
        throw err;
      }
      finalBranchId = Number(bRows[0].id);
    } else {
      finalBranchId = await DataScope.getMainBranchId(schoolId);
    }

    const cleanEmail = ParentModel.normalizeEmail(email);
    const cleanPhone = phone && String(phone).trim() ? String(phone).trim() : null;

    const savedPic = picture
      ? await saveBase64File(picture, 'parent/profile', 'Parent-Profile', {
          schoolId,
          branchId: finalBranchId,
        })
      : null;

    // Link to existing global parent_master credential or create a new one with password = NULL.
    // Admins never set or store default passwords for parents.
    const parentAccountId = await ParentModel.resolveOrCreateGlobalCredential({ email: cleanEmail });

    const sql = `
      INSERT INTO parent_info (
        parent_id, school_id, branch_id, first_name, last_name, phone,
        occupation, relation, parent_type, picture,
        address1, address2, country, state, city, postal_code, address_type,
        status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
    `;

    const [result] = await pool.query(sql, [
      parentAccountId,
      schoolId,
      finalBranchId,
      first_name,
      last_name,
      cleanPhone,
      occupation,
      relation,
      parent_type,
      savedPic,
      address1 || null,
      address2 || null,
      country || null,
      state || null,
      city || null,
      postal_code || null,
      address_type || null,
      Number(status) === 2 ? 2 : 1,
    ]);

    return result.insertId;
  }

  static async update(id, schoolId, data, branchId = null) {
    const {
      first_name,
      last_name = '',
      email = null,
      phone = null,
      occupation = null,
      relation = 'Father',
      parent_type = 1,
      picture = undefined,
      address1 = undefined,
      address2 = undefined,
      country = undefined,
      state = undefined,
      city = undefined,
      postal_code = undefined,
      address_type = undefined,
      status = 1,
    } = data;

    const filterBranchId = DataScope.parseBranchId(branchId);
    const cleanEmail = ParentModel.normalizeEmail(email);
    const cleanPhone = phone && String(phone).trim() ? String(phone).trim() : null;

    let currentRowSql = `SELECT p.id, p.parent_id, p.branch_id, pm.email AS email, p.picture FROM parent_info p LEFT JOIN parent_master pm ON p.parent_id = pm.id WHERE p.id = ? AND (p.school_id = ? OR ? IS NULL) AND p.status != 4`;
    const currentRowParams = [id, schoolId, schoolId];
    if (filterBranchId) {
      currentRowSql += ` AND p.branch_id = ?`;
      currentRowParams.push(filterBranchId);
    }
    const [currentRows] = await pool.query(currentRowSql + ' LIMIT 1', currentRowParams);
    if (!currentRows || currentRows.length === 0) return false;

    const currentRow = currentRows[0];
    const parentBranchId = DataScope.parseBranchId(currentRow.branch_id) || filterBranchId || null;
    const currentEmail = ParentModel.normalizeEmail(currentRow.email);
    const oldParentAccountId = currentRow.parent_id ? Number(currentRow.parent_id) : null;
    let nextParentAccountId = oldParentAccountId;

    if (cleanEmail !== currentEmail || (cleanEmail && !nextParentAccountId)) {
      // Uniform rule:
      // - blank email -> unlink parent_id = NULL
      // - existing email in parent_master -> link to existing parent_master.id (never touch password)
      // - brand-new email -> always INSERT a new parent_master row (password = NULL)
      // Old parent_master row is cleaned up after UPDATE only if zero parent_info rows still reference it.
      nextParentAccountId = await ParentModel.resolveOrCreateGlobalCredential({ email: cleanEmail });
    }

    let sql = `
      UPDATE parent_info SET
        parent_id = ?,
        first_name = ?,
        last_name = ?,
        phone = ?,
        occupation = ?,
        relation = ?,
        parent_type = ?,
        status = ?
    `;

    const params = [
      nextParentAccountId,
      first_name,
      last_name,
      cleanPhone,
      occupation,
      relation,
      parent_type,
      Number(status) === 2 ? 2 : 1,
    ];

    if (address1 !== undefined) {
      sql += `, address1 = ?`;
      params.push(address1 || null);
    }
    if (address2 !== undefined) {
      sql += `, address2 = ?`;
      params.push(address2 || null);
    }
    if (country !== undefined) {
      sql += `, country = ?`;
      params.push(country || null);
    }
    if (state !== undefined) {
      sql += `, state = ?`;
      params.push(state || null);
    }
    if (city !== undefined) {
      sql += `, city = ?`;
      params.push(city || null);
    }
    if (postal_code !== undefined) {
      sql += `, postal_code = ?`;
      params.push(postal_code || null);
    }
    if (address_type !== undefined) {
      sql += `, address_type = ?`;
      params.push(address_type || null);
    }

    const oldParentPic = currentRow.picture || null;
    let nextParentPic = undefined;
    const isNewBase64Pic = typeof picture === 'string' && picture.startsWith('data:');
    if (picture !== undefined) {
      nextParentPic = picture
        ? await saveBase64File(picture, 'parent/profile', 'Parent-Profile', {
            schoolId,
            branchId: parentBranchId,
          })
        : null;
      sql += `, picture = ?`;
      params.push(nextParentPic);
    }

    sql += ` WHERE id = ? AND (school_id = ? OR ? IS NULL)`;
    params.push(id, schoolId, schoolId);

    if (filterBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(filterBranchId);
    }

    const [result] = await pool.query(sql, params);
    if (!result || result.affectedRows === 0) {
      if (isNewBase64Pic && nextParentPic && nextParentPic !== oldParentPic) {
        await hardDeleteFile(nextParentPic, { schoolId, branchId: parentBranchId }).catch(() => {});
      }
      return false;
    }

    if (picture !== undefined && oldParentPic && oldParentPic !== nextParentPic) {
      await hardDeleteFile(oldParentPic, { schoolId, branchId: parentBranchId });
    }
    if (oldParentAccountId && oldParentAccountId !== nextParentAccountId) {
      await ParentModel.cleanupOrphanedCredential(oldParentAccountId).catch(() => {});
    }
    return true;
  }

  static async delete(id, schoolId, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let oldParentPic = null;
    let oldParentBranchId = null;
    try {
      let picSql = `SELECT picture, branch_id FROM parent_info WHERE id = ? AND (school_id = ? OR ? IS NULL) AND status != 4`;
      const picParams = [id, schoolId, schoolId];
      if (cleanBranchId) {
        picSql += ` AND branch_id = ?`;
        picParams.push(cleanBranchId);
      }
      const [pRows] = await pool.query(picSql + ' LIMIT 1', picParams);
      oldParentPic = pRows?.[0]?.picture || null;
      oldParentBranchId = DataScope.parseBranchId(pRows?.[0]?.branch_id);
    } catch (_) {}

    // Soft-delete ONLY this school/branch profile in parent_info; never touch parent_master.
    let sql = `UPDATE parent_info SET status = 4, picture = NULL WHERE id = ? AND (school_id = ? OR ? IS NULL) AND status != 4`;
    const params = [id, schoolId, schoolId];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    if (!result || result.affectedRows === 0) {
      return false;
    }

    const deleteBranchId = cleanBranchId || oldParentBranchId || null;
    if (oldParentPic) {
      await hardDeleteFile(oldParentPic, { schoolId: Number(schoolId) || null, branchId: deleteBranchId }).catch(() => {});
    }

    // Detach ONLY the deleted parent's reference from student_to_parent so the other parent's
    // link to the student remains intact. Soft-delete the mapping row only if zero parents remain.
    try {
      const deletedId = Number(id);
      let stpSelectSql = `SELECT id, father_id, mother_id, guardian_id, status
                          FROM student_to_parent
                          WHERE (father_id = ? OR mother_id = ? OR guardian_id = ?)
                            AND (school_id = ? OR ? IS NULL)
                            AND status != 4`;
      const stpSelectParams = [deletedId, deletedId, deletedId, schoolId, schoolId];
      if (cleanBranchId) {
        stpSelectSql += ` AND branch_id = ?`;
        stpSelectParams.push(cleanBranchId);
      }
      const [linkedRows] = await pool.query(stpSelectSql, stpSelectParams);

      for (const row of linkedRows || []) {
        const nextFatherId = Number(row.father_id) === deletedId ? null : row.father_id;
        const nextMotherId = Number(row.mother_id) === deletedId ? null : row.mother_id;
        let nextGuardianId = Number(row.guardian_id) === deletedId ? null : row.guardian_id;

        if (!nextGuardianId) {
          nextGuardianId = nextFatherId || nextMotherId || null;
        }

        const hasRemainingParent = Boolean(nextFatherId || nextMotherId || nextGuardianId);
        const nextStatus = hasRemainingParent ? row.status : 4;

        await pool.query(
          `UPDATE student_to_parent
           SET father_id = ?, mother_id = ?, guardian_id = ?, status = ?
           WHERE id = ? AND (school_id = ? OR ? IS NULL)`,
          [nextFatherId, nextMotherId, nextGuardianId, nextStatus, row.id, schoolId, schoolId]
        );
      }
    } catch (e) {
      console.error('Error updating student_to_parent links on parent delete:', e.message);
    }

    return true;
  }

  static async linkStudentToParent(schoolId, { student_id, father_id = null, mother_id = null, guardian_id = null, branch_id = null, branchId = null }) {
    const scopedBranchId = DataScope.parseBranchId(branch_id ?? branchId);

    // 1. Verify student exists within school (+ branch scope when set)
    let stSql = `SELECT id, branch_id FROM student_master WHERE id = ? AND school_id = ? AND status != 4`;
    const stParams = [student_id, schoolId];
    if (scopedBranchId) {
      stSql += ` AND branch_id = ?`;
      stParams.push(scopedBranchId);
    }
    stSql += ` LIMIT 1`;
    const [stRows] = await pool.query(stSql, stParams);
    if (!stRows || stRows.length === 0) {
      const err = new Error('Student not found or unauthorized for this branch.');
      err.statusCode = 404;
      throw err;
    }

    const finalBranchId =
      DataScope.parseBranchId(stRows[0].branch_id) ||
      scopedBranchId ||
      (await DataScope.getMainBranchId(schoolId));

    // 2. Verify every provided non-null parent belongs to the same school & student's branch
    const parentIdsToVerify = Array.from(
      new Set(
        [father_id, mother_id, guardian_id]
          .filter((pid) => pid !== null && pid !== undefined && String(pid).trim() !== '' && Number(pid) > 0)
          .map((pid) => Number(pid))
      )
    );
    if (parentIdsToVerify.length > 0) {
      const placeholders = parentIdsToVerify.map(() => '?').join(',');
      let pCheckSql = `SELECT id FROM parent_info WHERE id IN (${placeholders}) AND school_id = ? AND status != 4`;
      const pCheckParams = [...parentIdsToVerify, schoolId];
      if (finalBranchId) {
        pCheckSql += ` AND branch_id = ?`;
        pCheckParams.push(finalBranchId);
      }
      const [pCheckRows] = await pool.query(pCheckSql, pCheckParams);
      if (!pCheckRows || pCheckRows.length !== parentIdsToVerify.length) {
        const err = new Error('One or more selected parents do not belong to this student\'s branch.');
        err.statusCode = 400;
        throw err;
      }
    }

    let existingSql = `SELECT id FROM student_to_parent WHERE student_id = ? AND school_id = ?`;
    const existingParams = [student_id, schoolId];
    if (finalBranchId) {
      existingSql += ` AND branch_id = ?`;
      existingParams.push(finalBranchId);
    }
    const [existing] = await pool.query(existingSql, existingParams);

    if (existing.length > 0) {
      const nextStatus = father_id || mother_id || guardian_id ? 1 : 4;
      let updSql = `UPDATE student_to_parent SET father_id = ?, mother_id = ?, guardian_id = ?, branch_id = COALESCE(branch_id, ?), status = ? WHERE student_id = ? AND school_id = ?`;
      const updParams = [father_id || null, mother_id || null, guardian_id || null, finalBranchId, nextStatus, student_id, schoolId];
      if (finalBranchId) {
        updSql += ` AND branch_id = ?`;
        updParams.push(finalBranchId);
      }
      const [result] = await pool.query(updSql, updParams);
      return result.affectedRows > 0;
    } else {
      const [result] = await pool.query(
        `INSERT INTO student_to_parent (school_id, branch_id, student_id, father_id, mother_id, guardian_id, status) VALUES (?, ?, ?, ?, ?, ?, 1)`,
        [schoolId, finalBranchId, student_id, father_id || null, mother_id || null, guardian_id || null]
      );
      return result.insertId;
    }
  }

  // ==========================================
  // PARENT AUTH & PORTAL METHODS
  // ==========================================

  static async findAuthProfileById(profileId, accountId = null) {
    let sql = `
      SELECT 
        p.*,
        pm.id AS parent_account_id,
        pm.email AS email,
        pm.email AS account_email,
        pm.password AS password,
        sch.school_name,
        sch.school_code,
        sch.school_logo,
        sch.address AS school_address,
        sch.phone_number AS school_phone,
        sch.email AS school_email,
        brm.branch_name,
        brm.branch_code,
        co.name AS country_name,
        st.state AS state_name,
        cit.name AS city_name
      FROM parent_info p
      LEFT JOIN parent_master pm ON p.parent_id = pm.id
      LEFT JOIN school_master sch ON p.school_id = sch.id
      LEFT JOIN branch_master brm ON p.branch_id = brm.id
      LEFT JOIN countries co ON p.country = co.id
      LEFT JOIN states st ON p.state = st.id_state
      LEFT JOIN cities cit ON p.city = cit.id
      WHERE p.id = ? AND p.status = 1
    `;
    const params = [profileId];
    if (accountId) {
      sql += ` AND p.parent_id = ?`;
      params.push(Number(accountId));
    }
    sql += ` LIMIT 1`;

    const [rows] = await pool.query(sql, params);
    if (!rows || rows.length === 0) return null;
    const parent = rows[0];

    parent.email = parent.account_email || parent.email || '';
    parent.address_info = {
      address1: parent.address1 || '',
      address2: parent.address2 || '',
      country: parent.country || null,
      country_name: parent.country_name || '',
      state: parent.state || null,
      state_name: parent.state_name || '',
      city: parent.city || null,
      city_name: parent.city_name || '',
      postal_code: parent.postal_code || '',
    };
    parent.address1 = parent.address1 || '';
    parent.address2 = parent.address2 || '';
    parent.country_name = parent.country_name || '';
    parent.state_name = parent.state_name || '';
    parent.city_name = parent.city_name || '';
    parent.postal_code = parent.postal_code || '';

    // Scoped children for this active profile & school (keeps single-school child routes IDOR-safe)
    parent.children = await this.getChildrenByParentId(profileId, parent.school_id);

    return parent;
  }

  /**
   * Fetch all non-deleted children linked across ALL accessible school/branch parent_info profiles
   * belonging to a global parent_master account (used by the cross-school Child Switcher).
   */
  static async getChildrenByAccountId(accountId, accessibleProfileIds = null) {
    await ParentModel.repairCorruptedStudentParentLinks();

    let profileIds = Array.isArray(accessibleProfileIds)
      ? accessibleProfileIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)
      : null;

    if (!profileIds) {
      const profiles = await this.getProfilesByAccountId(accountId);
      profileIds = profiles.map((p) => Number(p.id));
    }
    if (profileIds.length === 0) return [];

    const placeholders = profileIds.map(() => '?').join(',');
    const childrenSql = `
      SELECT 
        s.id AS student_id,
        s.id,
        s.school_id,
        s.branch_id,
        s.admission_number,
        s.roll_number,
        s.first_name,
        s.last_name,
        CONCAT(s.first_name, ' ', s.last_name) AS full_name,
        g.gender AS gender,
        s.admission_date,
        s.date_of_birth,
        s.blood_group,
        s.status,
        s.status AS student_status,
        cm.class_name,
        s.class AS class_id,
        sec.section_name,
        s.section AS section_id,
        s.picture,
        sch.school_name,
        sch.school_code,
        sch.school_logo,
        brm.branch_name,
        brm.branch_code,
        p.id AS parent_profile_id
      FROM parent_info p
      JOIN student_to_parent stp
        ON (p.id = stp.father_id OR p.id = stp.mother_id OR p.id = stp.guardian_id)
        AND stp.status != 4
      JOIN student_master s
        ON stp.student_id = s.id
        AND s.school_id = p.school_id
        AND s.status != 4
      JOIN school_master sch ON s.school_id = sch.id
      LEFT JOIN branch_master brm ON s.branch_id = brm.id
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN class_master cm ON s.class = cm.id
      LEFT JOIN section_master sec ON s.section = sec.id
      WHERE p.id IN (${placeholders})
        AND p.status = 1
      ORDER BY (s.status = 1) DESC, (p.id = stp.guardian_id) DESC, p.parent_type ASC, s.school_id ASC, s.id DESC
    `;

    const [children] = await pool.query(childrenSql, profileIds);
    const seenKeys = new Set();
    const uniqueChildren = [];
    for (const c of children || []) {
      const adm = c.admission_number && String(c.admission_number).trim()
        ? String(c.admission_number).trim().toLowerCase()
        : '';
      // Include school_id in dedup key so identical admission numbers across different schools never collide
      const key = adm ? `${c.school_id}_adm_${adm}` : `${c.school_id}_id_${c.id}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        uniqueChildren.push(c);
      }
    }
    return uniqueChildren;
  }

  /**
   * Fetch all active parent_info.id rows belonging to a global parent_master account
   * within a specific school (used for account-scoped IDOR checks and notice targeting).
   */
  static async getActiveProfileIdsInSchool(accountId, schoolId) {
    const accId = Number(accountId);
    const sId = Number(schoolId);
    if (!Number.isInteger(accId) || accId <= 0 || !Number.isInteger(sId) || sId <= 0) {
      return [];
    }
    const [rows] = await pool.query(
      `SELECT id
       FROM parent_info
       WHERE parent_id = ? AND school_id = ? AND status = 1
       ORDER BY id ASC`,
      [accId, sId]
    );
    return (rows || []).map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
  }

  /**
   * Fetch all non-deleted children in a specific school linked to ANY active parent_info row
   * belonging to a global parent_master account (keeps single-school child routes IDOR-safe
   * while allowing a parent with multiple parent_info profiles under one email to switch children
   * without switching their logged-in parent identity).
   */
  static async getChildrenByAccountInSchool(accountId, schoolId) {
    const profileIds = await this.getActiveProfileIdsInSchool(accountId, schoolId);
    if (profileIds.length === 0) return [];
    const allInSchool = await this.getChildrenByAccountId(accountId, profileIds);
    return (allInSchool || []).filter((c) => Number(c.school_id) === Number(schoolId));
  }

  static async getChildrenByParentId(parentId, schoolId) {
    await ParentModel.repairCorruptedStudentParentLinks();
    const childrenSql = `
      SELECT 
        s.id AS student_id,
        s.id,
        s.school_id,
        s.branch_id,
        s.admission_number,
        s.roll_number,
        s.first_name,
        s.last_name,
        CONCAT(s.first_name, ' ', s.last_name) AS full_name,
        g.gender AS gender,
        s.admission_date,
        s.date_of_birth,
        s.blood_group,
        s.status,
        s.status AS student_status,
        cm.class_name,
        s.class AS class_id,
        sec.section_name,
        s.section AS section_id,
        s.picture,
        sch.school_name,
        sch.school_code,
        sch.school_logo,
        brm.branch_name,
        brm.branch_code,
        ? AS parent_profile_id
      FROM student_to_parent stp
      JOIN student_master s ON stp.student_id = s.id
      LEFT JOIN school_master sch ON s.school_id = sch.id
      LEFT JOIN branch_master brm ON s.branch_id = brm.id
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN class_master cm ON s.class = cm.id
      LEFT JOIN section_master sec ON s.section = sec.id
      WHERE (stp.father_id = ? OR stp.mother_id = ? OR stp.guardian_id = ?) 
        AND (s.school_id = ? OR ? IS NULL)
        AND stp.status != 4 AND s.status != 4
      GROUP BY s.id
      ORDER BY (s.status = 1) DESC, s.id DESC
    `;
    const [children] = await pool.query(childrenSql, [Number(parentId), parentId, parentId, parentId, schoolId, schoolId]);
    const seenKeys = new Set();
    const uniqueChildren = [];
    for (const c of children || []) {
      const key = c.admission_number && String(c.admission_number).trim()
        ? `${c.school_id}_adm_${String(c.admission_number).trim().toLowerCase()}`
        : `${c.school_id}_id_${c.id}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        uniqueChildren.push(c);
      }
    }
    return uniqueChildren;
  }

  static async _resolveStudentSessionIds(studentId, schoolId) {
    if (!studentId) return [];
    const ids = [Number(studentId)];
    try {
      const [stuRows] = await pool.query(
        `SELECT admission_number, school_id, branch_id FROM student_master WHERE id = ? LIMIT 1`,
        [studentId]
      );
      const admNo = stuRows?.[0]?.admission_number ? String(stuRows[0].admission_number).trim() : '';
      const effectiveSchoolId = schoolId || stuRows?.[0]?.school_id || null;
      const studentBranchId = DataScope.parseBranchId(stuRows?.[0]?.branch_id);
      if (admNo && effectiveSchoolId) {
        let sessSql = `SELECT id FROM student_master WHERE school_id = ? AND LOWER(TRIM(admission_number)) = LOWER(TRIM(?)) AND status != 4`;
        const sessParams = [effectiveSchoolId, admNo];
        if (studentBranchId) {
          sessSql += ` AND branch_id = ?`;
          sessParams.push(studentBranchId);
        }
        const [allRows] = await pool.query(sessSql, sessParams);
        for (const r of allRows || []) {
          if (r.id && !ids.includes(Number(r.id))) {
            ids.push(Number(r.id));
          }
        }
      }
    } catch (_) {}
    return ids;
  }

  static async getChildFullProfile(studentId, schoolId, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let sql = `
      SELECT 
        s.*,
        s.blood_group AS blood_group_id,
        s.mother_tongue AS mother_tongue_id,
        s.status AS student_status,
        CONCAT(s.first_name, ' ', s.last_name) AS full_name,
        cm.class_name,
        sec.section_name,
        ay.academic_year AS academic_year_name,
        g.gender AS gender_name,
        COALESCE(bg.blood_group, s.blood_group) AS blood_group_name,
        COALESCE(r.religion, s.religion) AS religion_name,
        COALESCE(c.category, s.category) AS category_name,
        COALESCE(hm.house_name, s.house) AS house_name,
        COALESCE(
          mtm.mother_tongue,
          IF(s.mother_tongue = '1' OR s.mother_tongue = 1, 'Bengali',
            IF(s.mother_tongue = '2' OR s.mother_tongue = 2, 'English', s.mother_tongue)
          )
        ) AS mother_tongue_name,
        sch.school_name,
        sch.school_logo
      FROM student_master s
      LEFT JOIN class_master cm ON s.class = cm.id
      LEFT JOIN section_master sec ON s.section = sec.id
      LEFT JOIN academic_year_master ay ON s.academic_year = ay.id
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN blood_group_master bg ON (s.blood_group = bg.id OR s.blood_group = bg.blood_group)
      LEFT JOIN religion_master r ON (s.religion = r.id OR s.religion = r.religion)
      LEFT JOIN student_category_master c ON (s.category = c.id OR s.category = c.category)
      LEFT JOIN house_master hm ON (s.house = hm.id OR s.house = hm.house_name)
      LEFT JOIN mother_tongue_master mtm ON (s.mother_tongue = mtm.id OR s.mother_tongue = mtm.mother_tongue)
      LEFT JOIN school_master sch ON s.school_id = sch.id
      WHERE s.id = ? AND (s.school_id = ? OR ? IS NULL) AND s.status != 4
    `;
    const params = [studentId, schoolId, schoolId];
    if (cleanBranchId) {
      sql += ` AND s.branch_id = ?`;
      params.push(cleanBranchId);
    }
    sql += ` LIMIT 1`;

    const [rows] = await pool.query(sql, params);
    if (!rows || rows.length === 0) return null;
    const student = rows[0];
    if (student.blood_group_name) {
      student.blood_group = student.blood_group_name;
    }
    if (student.mother_tongue_name) {
      student.mother_tongue = student.mother_tongue_name;
    }

    // Fetch Student Address
    try {
      const [addrRows] = await pool.query(
        `SELECT sa.*, co.name AS country_name, st.state AS state_name, cit.name AS city_name
         FROM student_address sa
         LEFT JOIN countries co ON sa.country = co.id
         LEFT JOIN states st ON sa.state = st.id_state
         LEFT JOIN cities cit ON sa.city = cit.id
         WHERE sa.student_id = ?
         ORDER BY sa.id DESC LIMIT 1`,
        [studentId]
      );
      if (addrRows && addrRows.length > 0) {
        const addr = addrRows[0];
        const formattedParts = [
          addr.address1,
          addr.address2,
          addr.city_name,
          addr.state_name,
          addr.country_name
            ? `${addr.country_name}${addr.postal_code ? ` - ${addr.postal_code}` : ''}`
            : addr.postal_code,
        ].filter((p) => p && String(p).trim() !== '');
        student.address_info = {
          ...addr,
          formatted_address: formattedParts.join(', '),
        };
      }
    } catch (e) {
      console.error('Error fetching student address in getChildFullProfile:', e.message);
    }

    // Fetch Linked Guardian / Parent Details
    try {
      const normalizeRelation = (rawVal, fallbackLabel) => {
        const cleaned = rawVal !== undefined && rawVal !== null ? String(rawVal).trim() : '';
        if (!cleaned) return fallbackLabel;
        if (cleaned === '1') return 'Father';
        if (cleaned === '2') return 'Mother';
        if (cleaned === '3') return 'Guardian';
        return cleaned;
      };

      const [stpRows] = await pool.query(
        `SELECT father_id, mother_id, guardian_id
         FROM student_to_parent
         WHERE student_id = ? AND status != 4
         ORDER BY id DESC LIMIT 1`,
        [studentId]
      );
      if (stpRows && stpRows.length > 0) {
        const { father_id, mother_id, guardian_id } = stpRows[0];
        const guardianNumericId = guardian_id && Number(guardian_id) > 0 ? Number(guardian_id) : null;
        const parentSpecs = [
          { id: guardian_id, defaultRelation: 'Guardian', isPrimaryGuardian: true },
          { id: father_id, defaultRelation: 'Father', isPrimaryGuardian: guardianNumericId === Number(father_id) },
          { id: mother_id, defaultRelation: 'Mother', isPrimaryGuardian: guardianNumericId === Number(mother_id) },
        ].filter((spec) => spec.id && Number(spec.id) > 0);

        const uniqueIds = Array.from(new Set(parentSpecs.map((s) => Number(s.id))));
        if (uniqueIds.length > 0) {
          const placeholders = uniqueIds.map(() => '?').join(',');
          const [pRows] = await pool.query(
            `SELECT p.id, p.first_name, p.last_name, pm.email AS email, p.phone, p.occupation, p.relation, p.parent_type
             FROM parent_info p
             LEFT JOIN parent_master pm ON p.parent_id = pm.id
             WHERE p.id IN (${placeholders}) AND p.status != 4`,
            uniqueIds
          );
          const byId = new Map((pRows || []).map((row) => [Number(row.id), row]));
          const parents = [];
          const seenIds = new Set();
          for (const spec of parentSpecs) {
            const pid = Number(spec.id);
            if (seenIds.has(pid)) continue;
            const row = byId.get(pid);
            if (row) {
              seenIds.add(pid);
              const inferredDefault =
                pid === Number(father_id)
                  ? 'Father'
                  : pid === Number(mother_id)
                  ? 'Mother'
                  : spec.defaultRelation;
              const fullName = `${row.first_name || ''} ${row.last_name || ''}`.trim();
              parents.push({
                id: row.id,
                first_name: row.first_name || '',
                last_name: row.last_name || '',
                full_name: fullName || inferredDefault,
                email: row.email || '',
                phone: row.phone || '',
                occupation: row.occupation || '',
                relation: normalizeRelation(row.relation, inferredDefault),
                is_guardian: Boolean(
                  guardianNumericId ? pid === guardianNumericId : spec.isPrimaryGuardian
                ),
              });
            }
          }
          if (parents.length > 0) {
            student.guardians = parents;
            student.guardian = parents[0];
            student.parents = parents;
            student.parent = parents[0];
          }
        }
      }
    } catch (e) {
      console.error('Error fetching linked parent in getChildFullProfile:', e.message);
    }

    return student;
  }

  static async getChildAttendance(studentId, schoolId, { month, year } = {}) {
    let sql = `
      SELECT 
        sa.id,
        sa.school_id,
        sa.student_id,
        sa.attendance,
        sa.date,
        sa.notes,
        sa.academic_year,
        sa.status,
        sa.source,
        sa.check_in_time,
        sa.check_out_time,
        sa.check_out_source,
        CASE
          WHEN sa.check_in_time IS NOT NULL AND sa.check_out_time IS NOT NULL AND sa.check_out_time >= sa.check_in_time
          THEN TIMESTAMPDIFF(MINUTE, sa.check_in_time, sa.check_out_time)
          ELSE NULL
        END AS working_minutes
      FROM student_attendance sa
      WHERE sa.student_id = ? AND (sa.school_id = ? OR ? IS NULL) AND sa.status != 0 AND sa.status != 4
    `;
    const params = [studentId, schoolId, schoolId];

    if (month && year) {
      sql += ` AND MONTH(sa.date) = ? AND YEAR(sa.date) = ?`;
      params.push(Number(month), Number(year));
    } else if (year) {
      sql += ` AND YEAR(sa.date) = ?`;
      params.push(Number(year));
    }

    sql += ` ORDER BY sa.date DESC`;
    const [rows] = await pool.query(sql, params);

    // Calculate Summary (Students only have Present or Absent; coalesce any legacy 2/3 to Present)
    let present = 0;
    let absent = 0;
    const late = 0;
    const halfday = 0;
    for (const r of rows) {
      const val = String(r.attendance).toLowerCase();
      if (val === '0' || val === 'absent' || val === 'a') {
        absent++;
      } else if (
        val === '1' || val === 'present' || val === 'p' ||
        val === '2' || val === 'late' || val === 'l' ||
        val === '3' || val === 'halfday' || val === 'half_day' || val === 'hd'
      ) {
        present++;
      }
    }
    const total = present + absent;
    const percentage = total > 0 ? Math.round((present / total) * 100) : 0;

    return {
      records: rows || [],
      summary: {
        total,
        present,
        absent,
        late,
        halfday,
        percentage,
      },
    };
  }

  static async getChildFees(studentId, schoolId) {
    try {
      // 0. School Master Bank & QR Code Details
      let bankDetails = null;
      try {
        const [schoolRows] = await pool.query(
          `SELECT 
             id,
             school_name,
             school_logo,
             bank_name,
             account_holder_name,
             account_number,
             ifsc_code,
             branch_name,
             upi_id,
             qr_code
           FROM school_master
           WHERE id = ? LIMIT 1`,
          [schoolId]
        );
        if (schoolRows && schoolRows.length > 0) {
          bankDetails = schoolRows[0];
        }
      } catch (err) {
        console.error('Error fetching bank details for child fees:', err.message);
      }

      // Resolve all session student IDs for this student so carried-forward dues & past receipts remain visible after promotion
      const allStudentIds = await ParentModel._resolveStudentSessionIds(studentId, schoolId);
      const stuPlaceholders = allStudentIds.map(() => '?').join(',');

      // 1. Fee Invoices (Only generated invoices from published structures are visible to students)
      const [dueRows] = await pool.query(
        `SELECT 
          fi.*,
          CASE
            WHEN fs.id IS NOT NULL THEN fs.allow_partial_payment
            ELSE fi.allow_partial_payment
          END AS allow_partial_payment,
          fs.name AS fee_structure_name,
          cm.class_name,
          sec.section_name,
          aym.academic_year
         FROM fee_invoices fi
         LEFT JOIN fee_structures fs ON fi.fee_structure_id = fs.id
         LEFT JOIN class_master cm ON fi.class_id = cm.id
         LEFT JOIN section_master sec ON fi.section_id = sec.id
         LEFT JOIN academic_year_master aym ON fi.academic_year_id = aym.id
         WHERE fi.student_id IN (${stuPlaceholders}) 
           AND fi.school_id = ? 
           AND fi.status != '4'
           AND (fi.fee_structure_id IS NULL OR fs.status != 4 OR fs.status IS NULL)
         ORDER BY fi.due_date ASC, fi.id DESC`,
        [...allStudentIds, schoolId]
      );

      // Fetch invoice items for each invoice
      for (const inv of dueRows || []) {
        const [items] = await pool.query(
          `SELECT id, invoice_id, fee_component_id, component_name, amount 
           FROM fee_invoice_items 
           WHERE invoice_id = ?`,
          [inv.id]
        );
        inv.items = items || [];
      }

      // 2. Fee Payments History (including verified, pending verification, and rejected)
      const [paidRows] = await pool.query(
        `SELECT 
          fp.*,
          fp.amount_paid AS amount,
          fp.payment_method AS payment_mode_name,
          fi.title AS invoice_title,
          fi.title AS fee_title,
          fi.invoice_no
         FROM fee_payments fp
         LEFT JOIN fee_invoices fi ON fp.invoice_id = fi.id
         LEFT JOIN fee_structures fs ON fi.fee_structure_id = fs.id
         WHERE fp.student_id IN (${stuPlaceholders}) 
           AND fp.school_id = ? 
           AND (fp.status IN ('success', 'Success', 'Pending Verification', 'pending', 'Verified', 'Rejected', 'rejected'))
           AND (fi.id IS NULL OR (fi.status != '4' AND (fi.fee_structure_id IS NULL OR fs.status != 4 OR fs.status IS NULL)))
         ORDER BY fp.payment_date DESC, fp.id DESC`,
        [...allStudentIds, schoolId]
      );

      const extractRejectionReason = (notes) => {
        if (!notes) return null;
        const bracketMatch = String(notes).match(/\[Rejected by Admin(?::\s*([^\]]+))?\]/i);
        if (bracketMatch) return (bracketMatch[1] || 'Rejected by Admin').trim();
        const plainMatch = String(notes).match(/Rejected by Admin(?::\s*(.+))?$/i);
        if (plainMatch) return (plainMatch[1] || 'Rejected by Admin').trim();
        return null;
      };

      const latestPaymentByInvoice = {};
      for (const pay of paidRows || []) {
        pay.rejection_reason = extractRejectionReason(pay.notes);
        if (pay.invoice_id && !latestPaymentByInvoice[pay.invoice_id]) {
          latestPaymentByInvoice[pay.invoice_id] = pay;
        }
        if (pay.invoice_id) {
          const [items] = await pool.query(
            `SELECT id, invoice_id, fee_component_id, component_name, amount 
             FROM fee_invoice_items 
             WHERE invoice_id = ?`,
            [pay.invoice_id]
          );
          pay.items = items || [];
        } else {
          pay.items = [];
        }
      }

      // Attach latest payment status / rejection details to each invoice
      for (const inv of dueRows || []) {
        const latestPay = latestPaymentByInvoice[inv.id];
        if (latestPay) {
          inv.latest_payment_status = latestPay.status;
          inv.latest_payment_id = latestPay.id;
          if (String(latestPay.status || '').toLowerCase() === 'rejected') {
            inv.latest_rejection_reason =
              latestPay.rejection_reason || latestPay.notes || 'Payment proof was rejected by Admin.';
          }
        }
      }

      let totalOutstandingDue = 0;
      let totalDueThisMonth = 0;
      let totalPaid = 0;

      const currentMonth = new Date().getMonth();
      const currentYear = new Date().getFullYear();

      (dueRows || []).forEach((d) => {
        const due = parseFloat(d.due_amount || 0);
        if (d.status !== 'paid' && d.status !== 'Paid' && due > 0) {
          totalOutstandingDue += due;
          if (d.due_date) {
            const dueDate = new Date(d.due_date);
            if (dueDate.getMonth() === currentMonth && dueDate.getFullYear() === currentYear) {
              totalDueThisMonth += due;
            }
          }
        }
      });

      if (totalDueThisMonth === 0 && totalOutstandingDue > 0) {
        totalDueThisMonth = totalOutstandingDue;
      }

      (paidRows || []).forEach((p) => {
        const st = String(p.status || '').toLowerCase();
        if (st === 'success' || st === 'verified') {
          totalPaid += parseFloat(p.amount_paid || p.amount || 0);
        }
      });

      const activeDueFees = (dueRows || []).filter((d) => d.status !== 'paid' && d.status !== 'Paid' && parseFloat(d.due_amount || 0) > 0);

      return {
        invoices: dueRows || [],
        dueFees: activeDueFees,
        dueInvoices: activeDueFees,
        due_this_month: activeDueFees,
        student_due_fees: activeDueFees,
        paidFees: paidRows || [],
        paidReceipts: paidRows || [],
        bank_details: bankDetails,
        summary: {
          totalDue: totalOutstandingDue,
          totalOutstandingDue,
          totalDueThisMonth,
          totalPaid,
          totalAmount: totalOutstandingDue + totalPaid,
        },
        metrics: {
          totalPayable: totalOutstandingDue + totalPaid,
          totalPaid,
          totalOutstanding: totalOutstandingDue,
          totalDueThisMonth,
        },
      };
    } catch (e) {
      console.error('Error fetching child fees:', e);
      return { invoices: [], dueFees: [], dueInvoices: [], paidFees: [], paidReceipts: [], bank_details: null, summary: { totalDue: 0, totalOutstandingDue: 0, totalDueThisMonth: 0, totalPaid: 0, totalAmount: 0 }, metrics: { totalPayable: 0, totalPaid: 0, totalOutstanding: 0, totalDueThisMonth: 0 } };
    }
  }

  static async getChildExamResults(studentId, schoolId) {
    try {
      // Fetch student's branchId
      const [stuRows] = await pool.query(
        `SELECT branch_id FROM student_master WHERE id = ? LIMIT 1`,
        [studentId]
      );
      const studentBranchId = stuRows[0]?.branch_id || null;

      // Fetch grade settings for the school and branch for accurate grade calculations
      let gradeSql = `SELECT id, grade_name, min_percentage, max_percentage 
         FROM grade_settings 
         WHERE (school_id = ? OR ? IS NULL) AND status = 1`;
      const gradeParams = [schoolId, schoolId];
      if (studentBranchId) {
        gradeSql += ` AND branch_id = ?`;
        gradeParams.push(studentBranchId);
      }
      gradeSql += ` ORDER BY min_percentage DESC`;
      const [gradeSettings] = await pool.query(gradeSql, gradeParams);

      const computeGrade = (pct) => {
        const val = Number(pct);
        for (const g of gradeSettings || []) {
          if (val >= Number(g.min_percentage) && val <= Number(g.max_percentage)) {
            return g.grade_name;
          }
        }
        return '-';
      };

      const allStudentIds = await ParentModel._resolveStudentSessionIds(studentId, schoolId);
      const stuPlaceholders = allStudentIds.map(() => '?').join(',');

      try {
        const AdminExaminationModel = require('./adminExamination.model');
        await AdminExaminationModel.initTable();
      } catch (_) {}

      const [results] = await pool.query(
        `SELECT 
          er.id AS exam_result_id,
          er.exam_id,
          er.class_id,
          er.branch_id,
          er.result_status,
          cm.class_name,
          em.exam AS exam_name,
          ay.academic_year
         FROM exam_result er
         LEFT JOIN class_master cm ON er.class_id = cm.id
         LEFT JOIN exam_master em ON er.exam_id = em.id
         LEFT JOIN academic_year_master ay ON er.academic_year_id = ay.id
         WHERE er.student_id IN (${stuPlaceholders})
           AND (er.school_id = ? OR ? IS NULL)
           AND er.status != 4
           AND er.is_marksheet_generated = 1
           AND er.result_status = 1
         ORDER BY er.id DESC`,
        [...allStudentIds, schoolId, schoolId]
      );

      const examMarks = [];
      for (const res of results || []) {
        // 1. Resolve the active exam subject configuration for this exam & class
        const effectiveBranchId = res.branch_id || studentBranchId || null;
        let esmSql = `
          SELECT id
          FROM exam_subject_master
          WHERE exam_id = ?
            AND class_id = ?
            AND (school_id = ? OR ? IS NULL)
            AND (status != 4 OR status IS NULL)
        `;
        const esmParams = [res.exam_id, res.class_id, schoolId, schoolId];
        if (effectiveBranchId) {
          esmSql += ` AND branch_id = ? ORDER BY id DESC LIMIT 1`;
          esmParams.push(Number(effectiveBranchId));
        } else {
          esmSql += ` ORDER BY id DESC LIMIT 1`;
        }
        const [esmRows] = await pool.query(esmSql, esmParams);
        const examSubjectMasterId = esmRows[0]?.id || null;

        // 2. Fetch configured full marks per subject & exam type from exam configuration
        const configuredBySubjectAndType = new Map();
        const configuredBySubject = new Map();
        const configuredExamTypes = [];

        if (examSubjectMasterId) {
          const [cfgRows] = await pool.query(
            `SELECT
               esm_marks.subject_id,
               esm_marks.exam_type_id,
               esm_marks.mark,
               etm.exam_type AS exam_type_name
             FROM exam_subject_marks esm_marks
             LEFT JOIN exam_type_master etm ON esm_marks.exam_type_id = etm.id
             WHERE esm_marks.exam_subject_id = ?
               AND (esm_marks.status != 4 OR esm_marks.status IS NULL)
               AND (esm_marks.is_check = 1 OR esm_marks.is_check IS NULL)
               AND esm_marks.mark > 0
             ORDER BY etm.sort_order ASC, etm.id ASC`,
            [examSubjectMasterId]
          );

          for (const cfg of cfgRows || []) {
            const sId = Number(cfg.subject_id);
            const etId = cfg.exam_type_id != null ? Number(cfg.exam_type_id) : null;
            const markVal = parseFloat(cfg.mark);
            if (Number.isNaN(markVal) || markVal <= 0) continue;

            if (etId != null) {
              configuredBySubjectAndType.set(`${sId}_${etId}`, markVal);
            }

            if (!configuredBySubject.has(sId)) {
              configuredBySubject.set(sId, {
                full_marks: 0,
                by_type_name: {},
                by_type_id: {},
              });
            }

            const subCfg = configuredBySubject.get(sId);
            subCfg.full_marks = Number((subCfg.full_marks + markVal).toFixed(2));
            if (etId != null) {
              subCfg.by_type_id[etId] = markVal;
            }
            if (cfg.exam_type_name) {
              subCfg.by_type_name[cfg.exam_type_name] = markVal;
              if (!configuredExamTypes.includes(cfg.exam_type_name)) {
                configuredExamTypes.push(cfg.exam_type_name);
              }
            }
          }
        }

        // 3. Fetch student's recorded marks cleanly without duplicating rows
        const [marks] = await pool.query(
          `SELECT 
            ers.id,
            ers.exam_result_id,
            ers.subject_id,
            ers.exam_type_id,
            ers.marks,
            ers.grade_id,
            sm.subject_name,
            etm.exam_type AS exam_type_name,
            g.grade_name
           FROM exam_result_subject ers
           LEFT JOIN subject_master sm ON ers.subject_id = sm.id
           LEFT JOIN exam_type_master etm ON ers.exam_type_id = etm.id
           LEFT JOIN grade_settings g ON ers.grade_id = g.id
           WHERE ers.exam_result_id = ? AND ers.status != 4
           ORDER BY sm.sort_order ASC, sm.subject_name ASC, etm.sort_order ASC, etm.id ASC`,
          [res.exam_result_id]
        );

        const subjectsMap = {};
        const markTypeNamesSet = new Set();
        let totalMarks = 0;
        let obtainedMarks = 0;

        for (const m of marks || []) {
          const sId = Number(m.subject_id);
          const etId = m.exam_type_id != null ? Number(m.exam_type_id) : null;
          const typeName = m.exam_type_name || '';
          if (typeName) markTypeNamesSet.add(typeName);

          const compMax =
            etId != null && configuredBySubjectAndType.has(`${sId}_${etId}`)
              ? configuredBySubjectAndType.get(`${sId}_${etId}`)
              : null;
          m.max_marks = compMax;
          m.full_marks = compMax;

          if (!subjectsMap[sId]) {
            const subCfg = configuredBySubject.get(sId) || null;
            const configuredFullMarks =
              subCfg && subCfg.full_marks > 0 ? subCfg.full_marks : null;
            const fullMarksByType = subCfg ? { ...subCfg.by_type_name } : {};

            let practicalFull = null;
            let assessmentFull = null;
            let theoryFull = null;
            Object.entries(fullMarksByType).forEach(([tName, tMax]) => {
              const lower = String(tName).toLowerCase();
              if (lower.includes('pract')) practicalFull = tMax;
              else if (lower.includes('assess') || lower.includes('asses')) assessmentFull = tMax;
              else if (lower.includes('theor') || lower.includes('written')) theoryFull = tMax;
            });

            subjectsMap[sId] = {
              subject_id: sId,
              subject_name: m.subject_name || '',
              grade_name: m.grade_name || '',
              obtained: 0,
              full_marks: configuredFullMarks,
              max_marks: configuredFullMarks,
              practical: null,
              assessment: null,
              theory: null,
              practical_full_marks: practicalFull,
              assessment_full_marks: assessmentFull,
              theory_full_marks: theoryFull,
              marks_by_type: {},
              full_marks_by_type: fullMarksByType,
            };
          }

          const markVal = parseFloat(m.marks || 0);

          if (typeName) {
            subjectsMap[sId].marks_by_type[typeName] = markVal;
          }
          subjectsMap[sId].obtained = Number((subjectsMap[sId].obtained + markVal).toFixed(2));

          const lowerType = typeName.toLowerCase();
          if (lowerType.includes('pract')) {
            subjectsMap[sId].practical = markVal;
          } else if (lowerType.includes('assess') || lowerType.includes('asses')) {
            subjectsMap[sId].assessment = markVal;
          } else if (lowerType.includes('theor') || lowerType.includes('written')) {
            subjectsMap[sId].theory = markVal;
          }

          if (m.grade_name && !subjectsMap[sId].grade_name) {
            subjectsMap[sId].grade_name = m.grade_name;
          }

          obtainedMarks = Number((obtainedMarks + markVal).toFixed(2));
        }

        const subjectExamTypeNames = new Set(markTypeNamesSet);
        for (const sId in subjectsMap) {
          const sub = subjectsMap[sId];
          Object.keys(sub.full_marks_by_type || {}).forEach((tName) => subjectExamTypeNames.add(tName));

          const subPct =
            sub.full_marks != null && Number(sub.full_marks) > 0
              ? (sub.obtained / Number(sub.full_marks)) * 100
              : null;
          if (!sub.grade_name || sub.grade_name === '-') {
            sub.grade_name = subPct !== null ? computeGrade(subPct) : '-';
          }
          if (sub.theory === null && sub.practical === null && sub.assessment === null) {
            sub.theory = sub.obtained;
          }
          if (sub.full_marks != null && Number(sub.full_marks) > 0) {
            totalMarks = Number((totalMarks + Number(sub.full_marks)).toFixed(2));
          }
        }

        const orderedExamTypes = [
          ...configuredExamTypes.filter((t) => subjectExamTypeNames.has(t)),
          ...Array.from(subjectExamTypeNames).filter((t) => !configuredExamTypes.includes(t)),
        ];

        const percentage =
          totalMarks > 0 ? Number(((obtainedMarks / totalMarks) * 100).toFixed(2)) : null;
        const overallGrade = percentage !== null ? computeGrade(percentage) : '-';

        examMarks.push({
          ...res,
          marks: marks || [],
          subjects: Object.values(subjectsMap),
          exam_types: orderedExamTypes,
          totalMarks,
          obtainedMarks,
          percentage,
          overallGrade,
        });
      }

      return examMarks;
    } catch (e) {
      console.error('Error fetching child exam results:', e);
      return [];
    }
  }

  static async getChildSyllabus(studentId, schoolId, classId, branchId = null, filters = {}) {
    try {
      if (!classId) return [];
      const AcademicModel = require('./academic.model');
      const result = await AcademicModel.getSyllabusList(schoolId, {
        classId,
        branchId,
        subjectId: filters.subject_id || filters.subjectId,
        academic_year_id: filters.academic_year_id || filters.academic_year,
        status: filters.status,
        search: filters.search,
        page: 1,
        limit: 500,
      });
      return result?.syllabus || [];
    } catch (e) {
      console.error('Error fetching child syllabus:', e);
      return [];
    }
  }

  static async getChildStudyMaterials(studentId, schoolId, classId, options = {}) {
    const isPaginated =
      options &&
      ((options.page !== undefined && options.page !== null && options.page !== '') ||
        (options.limit !== undefined && options.limit !== null && options.limit !== ''));

    try {
      let resolvedBranchId = DataScope.parseBranchId(options?.branchId ?? options?.branch_id);
      if (!resolvedBranchId && studentId) {
        const [stRows] = await pool.query(
          `SELECT branch_id FROM student_master WHERE id = ? AND (school_id = ? OR ? IS NULL) LIMIT 1`,
          [studentId, schoolId, schoolId]
        );
        resolvedBranchId = DataScope.parseBranchId(stRows?.[0]?.branch_id);
      }

      const fromAndJoins = `
         FROM study_materials sm
         LEFT JOIN subject_master sub ON sm.subject_id = sub.id
         LEFT JOIN class_master cm ON sm.class_id = cm.id
         LEFT JOIN section_master sec ON sm.section_id = sec.id
         LEFT JOIN material_types mt ON sm.material_type_id = mt.id
      `;
      let baseWhere = `
         WHERE (sm.class_id = ? OR sm.class_id IS NULL OR ? IS NULL)
           AND (sm.school_id = ? OR ? IS NULL)
           AND sm.status = 1
      `;
      const baseParams = [classId, classId, schoolId, schoolId];
      if (resolvedBranchId) {
        baseWhere += ` AND sm.branch_id = ?`;
        baseParams.push(resolvedBranchId);
      }

      const selectCols = `
        SELECT
          sm.id,
          sm.school_id,
          sm.academic_year_id,
          sm.class_id,
          sm.section_id,
          sm.subject_id,
          sm.material_type_id,
          sm.title,
          sm.description,
          sm.chapter,
          sm.attachment,
          sm.attachment AS file_path,
          sm.attachment_original_name,
          sm.attachment_extension,
          sm.attachment_extension AS file_type,
          sm.attachment_size,
          sm.attachment_size AS file_size,
          sm.publish_date,
          sm.allow_download,
          sm.status,
          sm.created_at,
          sm.updated_at,
          sub.subject_name,
          cm.class_name,
          sec.section_name,
          mt.material_type_name
      `;

      if (!isPaginated) {
        const [materials] = await pool.query(
          `${selectCols} ${fromAndJoins} ${baseWhere} ORDER BY sm.id DESC`,
          baseParams
        );
        return materials || [];
      }

      const safePage = Math.max(1, parseInt(options.page, 10) || 1);
      const safeLimit = Math.min(100, Math.max(1, parseInt(options.limit, 10) || 12));
      const offset = (safePage - 1) * safeLimit;

      let filterSql = baseWhere;
      const filterParams = [...baseParams];

      const rawSearch = String(options.search || '').trim();
      if (rawSearch) {
        const likeTerm = `%${rawSearch}%`;
        filterSql += ` AND (
          sm.title LIKE ?
          OR sm.description LIKE ?
          OR sm.chapter LIKE ?
          OR sub.subject_name LIKE ?
          OR mt.material_type_name LIKE ?
        )`;
        filterParams.push(likeTerm, likeTerm, likeTerm, likeTerm, likeTerm);
      }

      const rawType = String(options.materialTypeId ?? '').trim();
      if (rawType) {
        if (/^\d+$/.test(rawType)) {
          filterSql += ` AND sm.material_type_id = ?`;
          filterParams.push(Number(rawType));
        } else {
          filterSql += ` AND LOWER(TRIM(mt.material_type_name)) = LOWER(TRIM(?))`;
          filterParams.push(rawType);
        }
      }

      const rawSubject = String(options.subjectId ?? '').trim();
      if (rawSubject) {
        if (/^\d+$/.test(rawSubject)) {
          filterSql += ` AND sm.subject_id = ?`;
          filterParams.push(Number(rawSubject));
        } else {
          filterSql += ` AND LOWER(TRIM(sub.subject_name)) = LOWER(TRIM(?))`;
          filterParams.push(rawSubject);
        }
      }

      const [[countRows], [materials], [subjectRows]] = await Promise.all([
        pool.query(`SELECT COUNT(*) AS total ${fromAndJoins} ${filterSql}`, filterParams),
        pool.query(
          `${selectCols} ${fromAndJoins} ${filterSql} ORDER BY sm.id DESC LIMIT ? OFFSET ?`,
          [...filterParams, safeLimit, offset]
        ),
        pool.query(
          `SELECT DISTINCT sm.subject_id AS id, sub.subject_name AS name
           ${fromAndJoins}
           ${baseWhere} AND sub.subject_name IS NOT NULL AND TRIM(sub.subject_name) != ''
           ORDER BY sub.subject_name ASC`,
          baseParams
        ),
      ]);

      const total = Number(countRows?.[0]?.total || 0);
      const totalPages = Math.ceil(total / safeLimit) || 1;

      return {
        items: materials || [],
        subjects: (subjectRows || []).map((r) => ({
          id: r.id || r.name,
          name: r.name,
        })),
        pagination: {
          total,
          page: safePage,
          limit: safeLimit,
          totalPages,
          hasMore: safePage < totalPages,
        },
      };
    } catch (e) {
      console.error('Error fetching child study materials:', e);
      return isPaginated
        ? {
            items: [],
            subjects: [],
            pagination: { total: 0, page: 1, limit: 12, totalPages: 1, hasMore: false },
          }
        : [];
    }
  }

  static async getChildActivities(studentId, schoolId) {
    try {
      const allStudentIds = await ParentModel._resolveStudentSessionIds(studentId, schoolId);
      const stuPlaceholders = allStudentIds.map(() => '?').join(',');
      const [rows] = await pool.query(
        `SELECT id, school_id, student_id, date, activity_description, status, created_at
         FROM student_activity
         WHERE student_id IN (${stuPlaceholders}) AND (school_id = ? OR ? IS NULL) AND status != 4 AND status != 0
         ORDER BY date DESC, id DESC`,
        [...allStudentIds, schoolId, schoolId]
      );
      return rows || [];
    } catch (e) {
      console.error('Error fetching child activities:', e);
      return [];
    }
  }

  static async getChildTimetable(studentId, schoolId, classId, sectionId, branchId = null) {
    try {
      let resolvedBranchId = DataScope.parseBranchId(branchId);
      if (!resolvedBranchId && studentId) {
        const [stRows] = await pool.query(
          `SELECT branch_id FROM student_master WHERE id = ? AND (school_id = ? OR ? IS NULL) LIMIT 1`,
          [studentId, schoolId, schoolId]
        );
        resolvedBranchId = DataScope.parseBranchId(stRows?.[0]?.branch_id);
      }
      const AcademicModel = require('./academic.model');
      return await AcademicModel.getRoutines(schoolId, { classId, sectionId, branchId: resolvedBranchId });
    } catch (e) {
      console.error('Error fetching child timetable:', e);
      return [];
    }
  }

  static async getChildTransport(studentId, schoolId) {
    try {
      const [rows] = await pool.query(
        `SELECT 
          st.id,
          st.school_id,
          st.student_id,
          st.route AS route_id,
          st.vehicle_number AS vehicle_id,
          st.pickup_point,
          st.drop_point,
          st.status,
          st.created_at,
          tr.bus_id,
          tr.transport_route,
          tr.transport_route AS route_name,
          tr.fare,
          tr.fare AS monthly_fee,
          bm.id AS resolved_bus_id,
          bm.name AS bus_name,
          bm.name AS vehicle_name,
          bm.number_plate,
          COALESCE(bm.number_plate, tv.vehicle_number, CASE WHEN st.vehicle_number > 0 THEN st.vehicle_number ELSE NULL END) AS vehicle_number,
          bm.seat,
          bm.color
         FROM student_transport st
         LEFT JOIN trans_route_master tr ON st.route = tr.id
         LEFT JOIN bus_master bm ON (bm.id = tr.bus_id OR (st.vehicle_number > 0 AND bm.id = st.vehicle_number))
         LEFT JOIN trans_vehicle_master tv ON (st.vehicle_number > 0 AND st.vehicle_number = tv.id)
         WHERE st.student_id = ? AND (st.school_id = ? OR ? IS NULL) AND (st.status = 1 OR (st.status != 0 AND st.status != 4))
         LIMIT 1`,
        [studentId, schoolId, schoolId]
      );
      const transport = rows[0] || null;
      if (!transport) return null;

      const resolvedBusId = transport.resolved_bus_id || transport.bus_id || null;
      if (resolvedBusId) {
        try {
          const [ops] = await pool.query(
            `SELECT 
               bo.operator_id,
               op.type,
               CONCAT(TRIM(IFNULL(op.first_name, '')), ' ', TRIM(IFNULL(op.last_name, ''))) AS full_name,
               op.phone,
               op.email,
               op.lisence_number
             FROM bus_to_operator bo
             JOIN operator_master op ON bo.operator_id = op.id
             WHERE bo.bus_id = ?
               AND (bo.school_id = ? OR ? IS NULL)
               AND bo.status != 4 AND bo.status != 0
               AND op.status != 4 AND op.status != 0`,
            [resolvedBusId, schoolId, schoolId]
          );
          const driver = (ops || []).find((o) => Number(o.type) === 1);
          const helpers = (ops || [])
            .filter((o) => Number(o.type) === 2)
            .map((h) => ({
              id: h.operator_id,
              name: String(h.full_name || '').trim(),
              phone: h.phone || '',
              email: h.email || '',
            }));

          if (driver) {
            transport.driver_name = String(driver.full_name || '').trim();
            transport.driver_phone = driver.phone || '';
            transport.driver_contact = driver.phone || '';
            transport.driver_email = driver.email || '';
            transport.driver_license = driver.lisence_number || '';
          }
          transport.helpers = helpers;
        } catch (opErr) {
          console.error('Error fetching bus operators for child transport:', opErr.message);
          transport.helpers = [];
        }
      } else {
        transport.helpers = [];
      }

      delete transport.resolved_bus_id;
      return transport;
    } catch (e) {
      console.error('Error fetching child transport:', e);
      return null;
    }
  }

  static async getChildHostel(studentId, schoolId) {
    try {
      const [rows] = await pool.query(
        `SELECT 
          sh.id,
          sh.school_id,
          sh.student_id,
          sh.hostel_name AS hostel_id,
          sh.room_number AS room_id,
          sh.academic_year,
          ay.academic_year AS academic_year_name,
          sh.status,
          sh.created_at,
          hn.hostel_name,
          hn.hostel_fee,
          rm.room_number
         FROM student_hostel sh
         LEFT JOIN student_master s ON sh.student_id = s.id AND s.school_id = sh.school_id
         LEFT JOIN hostel_name_master hn ON sh.hostel_name = hn.id AND hn.school_id = sh.school_id
         LEFT JOIN hostel_room_master rm
           ON (sh.room_number = rm.id OR (sh.room_number = rm.room_number AND rm.hostel_id = sh.hostel_name))
          AND rm.school_id = sh.school_id
          AND (COALESCE(sh.branch_id, s.branch_id) IS NULL OR rm.branch_id = COALESCE(sh.branch_id, s.branch_id))
         LEFT JOIN academic_year_master ay
           ON (sh.academic_year = ay.id OR sh.academic_year = ay.academic_year)
          AND ay.school_id = sh.school_id
          AND (COALESCE(sh.branch_id, s.branch_id) IS NULL OR ay.branch_id = COALESCE(sh.branch_id, s.branch_id))
         WHERE sh.student_id = ? AND (sh.school_id = ? OR ? IS NULL) AND sh.status = 1 AND sh.hostel_name > 0
         LIMIT 1`,
        [studentId, schoolId, schoolId]
      );
      return rows[0] || null;
    } catch (e) {
      console.error('Error fetching child hostel:', e);
      return null;
    }
  }

  static async getChildMedical(studentId, schoolId) {
    try {
      const [rows] = await pool.query(
        `SELECT 
          smh.id,
          smh.school_id,
          smh.student_id,
          smh.medical_condition,
          CASE smh.medical_condition
            WHEN 1 THEN 'Good'
            WHEN 2 THEN 'Bad'
            WHEN 3 THEN 'Other'
          END AS condition_name,
          smh.description,
          smh.medical_time,
          DATE_FORMAT(smh.medical_time, '%d-%m-%Y') AS formatted_medical_date,
          smh.is_informed,
          CASE smh.is_informed
            WHEN 1 THEN 'Informed'
            WHEN 0 THEN 'Not Informed'
          END AS informed_status,
          smh.status,
          smh.created_at,
          smh.updated_at
         FROM student_medical_history smh
         WHERE smh.student_id = ? AND (smh.school_id = ? OR ? IS NULL) AND smh.status != 0 AND smh.status != 4
         ORDER BY smh.medical_time DESC, smh.id DESC`,
        [studentId, schoolId, schoolId]
      );
      return rows || [];
    } catch (e) {
      console.error('Error fetching child medical history:', e);
      return [];
    }
  }

  static async getChildDocuments(studentId, schoolId, options = {}) {
    const isPaginated =
      options &&
      ((options.page !== undefined && options.page !== null && options.page !== '') ||
        (options.limit !== undefined && options.limit !== null && options.limit !== ''));

    const formatDocRow = (doc) => {
      let attachment = (doc.attachments || '').trim();
      let fileUrl = '';
      if (attachment) {
        if (attachment.startsWith('http://') || attachment.startsWith('https://') || attachment.startsWith('data:')) {
          fileUrl = attachment;
        } else {
          const clean = attachment.replace(/^\//, '');
          if (clean.startsWith('upload/')) {
            fileUrl = `/${clean}`;
          } else if (clean.startsWith('student/')) {
            fileUrl = `/upload/${clean}`;
          } else {
            fileUrl = `/upload/student/attachment/${clean}`;
          }
        }
      }
      return {
        ...doc,
        file_url: fileUrl,
      };
    };

    try {
      const baseWhere = `WHERE sd.student_id = ? AND (sd.school_id = ? OR ? IS NULL) AND sd.status != 0 AND sd.status != 4`;
      const baseParams = [studentId, schoolId, schoolId];
      const selectSql = `
        SELECT
          sd.id,
          sd.school_id,
          sd.student_id,
          sd.document_type,
          sd.attachments,
          sd.file_name,
          sd.status,
          sd.created_at,
          dtm.document_type_name
         FROM student_document sd
         LEFT JOIN document_type_master dtm ON sd.document_type = dtm.id
         ${baseWhere}
      `;

      if (!isPaginated) {
        const [rows] = await pool.query(`${selectSql} ORDER BY sd.id DESC`, baseParams);
        return (rows || []).map(formatDocRow);
      }

      const safePage = Math.max(1, parseInt(options.page, 10) || 1);
      const safeLimit = Math.min(100, Math.max(1, parseInt(options.limit, 10) || 12));
      const offset = (safePage - 1) * safeLimit;

      const [[countRows], [rows]] = await Promise.all([
        pool.query(`SELECT COUNT(*) AS total FROM student_document sd ${baseWhere}`, baseParams),
        pool.query(`${selectSql} ORDER BY sd.id DESC LIMIT ? OFFSET ?`, [...baseParams, safeLimit, offset]),
      ]);

      const total = Number(countRows?.[0]?.total || 0);
      const totalPages = Math.ceil(total / safeLimit) || 1;

      return {
        items: (rows || []).map(formatDocRow),
        pagination: {
          total,
          page: safePage,
          limit: safeLimit,
          totalPages,
          hasMore: safePage < totalPages,
        },
      };
    } catch (e) {
      console.error('Error fetching child documents:', e);
      return isPaginated
        ? {
            items: [],
            pagination: { total: 0, page: 1, limit: 12, totalPages: 1, hasMore: false },
          }
        : [];
    }
  }

  static async updateParentProfile(profileId, parentAccountId, schoolId, data) {
    // Support legacy 3-argument signature (profileId, schoolId, data) defensively
    if (data === undefined && typeof schoolId === 'object' && schoolId !== null) {
      data = schoolId;
      schoolId = parentAccountId;
      parentAccountId = null;
    }

    const {
      first_name,
      last_name,
      phone,
      occupation,
      picture,
      password,
      address1,
      address2,
      country,
      state,
      city,
      postal_code,
    } = data || {};

    const updates = [];
    const params = [];

    if (first_name !== undefined) {
      updates.push('first_name = ?');
      params.push(first_name);
    }
    if (last_name !== undefined) {
      updates.push('last_name = ?');
      params.push(last_name);
    }
    if (phone !== undefined) {
      updates.push('phone = ?');
      params.push(phone);
    }
    if (occupation !== undefined) {
      updates.push('occupation = ?');
      params.push(occupation);
    }
    if (address1 !== undefined) {
      updates.push('address1 = ?');
      params.push(address1 || null);
    }
    if (address2 !== undefined) {
      updates.push('address2 = ?');
      params.push(address2 || null);
    }
    if (country !== undefined) {
      updates.push('country = ?');
      params.push(country || null);
    }
    if (state !== undefined) {
      updates.push('state = ?');
      params.push(state || null);
    }
    if (city !== undefined) {
      updates.push('city = ?');
      params.push(city || null);
    }
    if (postal_code !== undefined) {
      updates.push('postal_code = ?');
      params.push(postal_code || null);
    }

    let oldProfilePic = null;
    let resolvedAccountId = parentAccountId ? Number(parentAccountId) : null;

    if (picture !== undefined || !resolvedAccountId) {
      try {
        const [pRows] = await pool.query(
          'SELECT parent_id, picture FROM parent_info WHERE id = ? AND school_id = ? LIMIT 1',
          [profileId, schoolId]
        );
        if (pRows && pRows[0]) {
          oldProfilePic = pRows[0].picture || null;
          if (!resolvedAccountId && pRows[0].parent_id) {
            resolvedAccountId = Number(pRows[0].parent_id);
          }
        }
      } catch (_) {}
    }

    if (picture !== undefined) {
      updates.push('picture = ?');
      params.push(picture);
    }

    if (updates.length > 0) {
      params.push(profileId, schoolId);
      await pool.query(`UPDATE parent_info SET ${updates.join(', ')} WHERE id = ? AND school_id = ?`, params);
      if (picture !== undefined && oldProfilePic && oldProfilePic !== (picture || null)) {
        await hardDeleteFile(oldProfilePic, { schoolId });
      }
    }

    // Parent self-service password change writes strictly to global parent_master
    if (password && resolvedAccountId) {
      await pool.query(
        `UPDATE parent_master SET password = ?, otp = NULL, otp_expires_at = NULL WHERE id = ?`,
        [password, resolvedAccountId]
      );
    }

    return await this.findAuthProfileById(profileId, resolvedAccountId);
  }

  static async updateChildProfile(studentId, schoolId, parentId, data) {
    try {
      const updates = [];
      const params = [];

      const {
        first_name,
        last_name,
        gender,
        date_of_birth,
        blood_group,
        primary_contact_number,
        email_address,
        religion,
        caste,
        category,
        mother_tongue,
        language_known,
        languages_known,
        picture,
      } = data;

      if (first_name !== undefined) {
        updates.push('first_name = ?');
        params.push(first_name ? String(first_name).trim() : '');
      }
      if (last_name !== undefined) {
        updates.push('last_name = ?');
        params.push(last_name ? String(last_name).trim() : '');
      }
      if (gender !== undefined) {
        updates.push('gender = ?');
        params.push(gender);
      }
      if (date_of_birth !== undefined) {
        let formattedDob = date_of_birth;
        if (date_of_birth) {
          const d = new Date(date_of_birth);
          if (!isNaN(d.getTime())) {
            formattedDob = d.toISOString().split('T')[0];
          }
        }
        updates.push('date_of_birth = ?');
        params.push(formattedDob || null);
      }
      if (blood_group !== undefined) {
        let bgVal = blood_group || null;
        if (bgVal && isNaN(Number(bgVal))) {
          const [bgRows] = await pool.query(
            `SELECT id FROM blood_group_master WHERE LOWER(TRIM(blood_group)) = LOWER(TRIM(?)) LIMIT 1`,
            [String(bgVal)]
          );
          if (bgRows && bgRows[0]?.id) bgVal = bgRows[0].id;
        }
        updates.push('blood_group = ?');
        params.push(bgVal);
      }
      if (primary_contact_number !== undefined) {
        updates.push('primary_contact_number = ?');
        params.push(primary_contact_number || null);
      }
      if (email_address !== undefined) {
        updates.push('email_address = ?');
        params.push(email_address || null);
      }
      if (religion !== undefined) {
        let relVal = religion || null;
        if (relVal && isNaN(Number(relVal))) {
          const [rRows] = await pool.query(
            `SELECT id FROM religion_master WHERE school_id = ? AND LOWER(TRIM(religion)) = LOWER(TRIM(?)) AND status != 4 LIMIT 1`,
            [schoolId, String(relVal)]
          );
          if (rRows && rRows[0]?.id) relVal = rRows[0].id;
        }
        updates.push('religion = ?');
        params.push(relVal);
      }
      if (caste !== undefined) {
        updates.push('caste = ?');
        params.push(caste || null);
      }
      if (category !== undefined) {
        let catVal = category || null;
        if (catVal && isNaN(Number(catVal))) {
          const [cRows] = await pool.query(
            `SELECT id FROM student_category_master WHERE school_id = ? AND LOWER(TRIM(category)) = LOWER(TRIM(?)) AND status != 4 LIMIT 1`,
            [schoolId, String(catVal)]
          );
          if (cRows && cRows[0]?.id) catVal = cRows[0].id;
        }
        updates.push('category = ?');
        params.push(catVal);
      }
      if (mother_tongue !== undefined) {
        let mtVal = mother_tongue || null;
        if (mtVal && isNaN(Number(mtVal))) {
          const [mtRows] = await pool.query(
            `SELECT id FROM mother_tongue_master WHERE school_id = ? AND LOWER(TRIM(mother_tongue)) = LOWER(TRIM(?)) AND status != 4 LIMIT 1`,
            [schoolId, String(mtVal)]
          );
          if (mtRows && mtRows[0]?.id) mtVal = mtRows[0].id;
        }
        updates.push('mother_tongue = ?');
        params.push(mtVal);
      }
      if (language_known !== undefined || languages_known !== undefined) {
        updates.push('language_known = ?');
        params.push(language_known || languages_known || null);
      }
      let oldChildPic = null;
      let nextChildPic = null;
      let studentBranchId = null;
      if (picture !== undefined && picture) {
        try {
          const [sRows] = await pool.query(
            'SELECT picture, branch_id FROM student_master WHERE id = ? AND (school_id = ? OR ? IS NULL) LIMIT 1',
            [studentId, schoolId, schoolId]
          );
          oldChildPic = sRows?.[0]?.picture || null;
          studentBranchId = DataScope.parseBranchId(sRows?.[0]?.branch_id);
        } catch (_) {}

        if (String(picture).startsWith('data:image')) {
          const savedPic = await saveBase64File(picture, 'student/student_pic', 'Profile', {
            schoolId,
            branchId: studentBranchId,
          });
          if (savedPic) {
            nextChildPic = savedPic;
            updates.push('picture = ?');
            params.push(savedPic);
          }
        } else {
          nextChildPic = picture;
          updates.push('picture = ?');
          params.push(picture);
        }
      }

      if (updates.length > 0) {
        params.push(studentId);
        params.push(schoolId);
        params.push(schoolId);
        await pool.query(
          `UPDATE student_master SET ${updates.join(', ')} WHERE id = ? AND (school_id = ? OR ? IS NULL)`,
          params
        );
        if (nextChildPic && oldChildPic && oldChildPic !== nextChildPic) {
          await hardDeleteFile(oldChildPic, { schoolId, branchId: studentBranchId });
        }
      }

      return await ParentModel.getChildFullProfile(studentId, schoolId);
    } catch (e) {
      console.error('Error in updateChildProfile:', e);
      throw e;
    }
  }
}

module.exports = ParentModel;
