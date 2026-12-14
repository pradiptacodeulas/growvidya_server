const { pool } = require('../config/db.config');
const { saveBase64File, hardDeleteFile } = require('../utils/file.util');
const { hashPassword } = require('../utils/password.util');

class ParentModel {
  static _linksRepaired = false;

  /**
   * One-time idempotent repair for any student_to_parent rows previously marked status=4
   * when only one parent (e.g. Mother) was deleted while the other parent (e.g. Father) remained active.
   */
  static async repairCorruptedStudentParentLinks() {
    if (ParentModel._linksRepaired) return;
    try {
      await pool.query(`
        UPDATE student_to_parent stp
        LEFT JOIN parent_master pf ON pf.id = stp.father_id AND pf.status != 4
        LEFT JOIN parent_master pm ON pm.id = stp.mother_id AND pm.status != 4
        LEFT JOIN parent_master pg ON pg.id = stp.guardian_id AND pg.status != 4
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
    let sql = `
      SELECT 
        p.id,
        p.school_id,
        p.first_name,
        p.last_name,
        CONCAT(IFNULL(p.first_name, ''), ' ', IFNULL(p.last_name, '')) AS full_name,
        p.email,
        p.phone,
        p.occupation,
        p.relation,
        p.parent_type,
        p.picture,
        p.status,
        p.created_at,
        MAX(brm.branch_name) AS branch_name,
        COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(s.admission_number)), ''), CAST(s.id AS CHAR))) AS total_children
      FROM parent_master p
      LEFT JOIN student_to_parent stp ON (p.id = stp.father_id OR p.id = stp.mother_id OR p.id = stp.guardian_id) AND stp.status = 1
      LEFT JOIN student_master s ON stp.student_id = s.id AND s.status != 4
      LEFT JOIN branch_master brm ON s.branch_id = brm.id
      WHERE (p.school_id = ? OR ? IS NULL) AND p.status != 4
    `;

    const params = [schoolId, schoolId];

    if (String(status) === '1' || String(status).toLowerCase() === 'active') {
      sql += ` AND p.status = 1`;
    } else if (String(status) === '2' || String(status).toLowerCase() === 'inactive') {
      sql += ` AND p.status = 2`;
    }

    if (search) {
      sql += ` AND (p.first_name LIKE ? OR p.last_name LIKE ? OR p.email LIKE ? OR p.phone LIKE ?)`;
      const searchParam = `%${search}%`;
      params.push(searchParam, searchParam, searchParam, searchParam);
    }

    if (name) {
      sql += ` AND (p.first_name LIKE ? OR p.last_name LIKE ?)`;
      const nameParam = `%${name}%`;
      params.push(nameParam, nameParam);
    }

    if (email) {
      sql += ` AND p.email LIKE ?`;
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

    if (branchId) {
      sql += ` AND (s.branch_id = ? OR s.branch_id IS NULL)`;
      params.push(Number(branchId));
    }

    sql += ` GROUP BY p.id ORDER BY p.id DESC LIMIT ? OFFSET ?`;
    params.push(Number(limit), Number(offset));

    const [rows] = await pool.query(sql, params);

    // Get total count for pagination
    let countSql = `
      SELECT COUNT(DISTINCT p.id) AS total
      FROM parent_master p
      LEFT JOIN student_to_parent stp ON (p.id = stp.father_id OR p.id = stp.mother_id OR p.id = stp.guardian_id) AND stp.status != 4
      LEFT JOIN student_master s ON stp.student_id = s.id AND s.status != 4
      WHERE (p.school_id = ? OR ? IS NULL) AND p.status != 4
    `;
    const countParams = [schoolId, schoolId];

    if (String(status) === '1' || String(status).toLowerCase() === 'active') {
      countSql += ` AND p.status = 1`;
    } else if (String(status) === '2' || String(status).toLowerCase() === 'inactive') {
      countSql += ` AND p.status = 2`;
    }

    if (search) {
      countSql += ` AND (p.first_name LIKE ? OR p.last_name LIKE ? OR p.email LIKE ? OR p.phone LIKE ?)`;
      const searchParam = `%${search}%`;
      countParams.push(searchParam, searchParam, searchParam, searchParam);
    }

    if (name) {
      countSql += ` AND (p.first_name LIKE ? OR p.last_name LIKE ?)`;
      const nameParam = `%${name}%`;
      countParams.push(nameParam, nameParam);
    }

    if (email) {
      countSql += ` AND p.email LIKE ?`;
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

    if (branchId) {
      countSql += ` AND (s.branch_id = ? OR s.branch_id IS NULL)`;
      countParams.push(Number(branchId));
    }

    const [countRows] = await pool.query(countSql, countParams);
    const total = countRows[0]?.total || 0;

    return { parents: rows, total };
  }

  static async getById(id, schoolId, branchId = null) {
    await ParentModel.repairCorruptedStudentParentLinks();
    let sql = `
      SELECT 
        p.*,
        CONCAT(IFNULL(p.first_name, ''), ' ', IFNULL(p.last_name, '')) AS full_name
      FROM parent_master p
      WHERE p.id = ? AND (p.school_id = ? OR ? IS NULL) AND p.status != 4
    `;
    const params = [id, schoolId, schoolId];
    if (branchId) {
      sql += ` AND (p.branch_id = ? OR p.branch_id IS NULL)`;
      params.push(Number(branchId));
    }
    sql += ` LIMIT 1`;
    const [rows] = await pool.query(sql, params);
    if (!rows[0]) return null;

    const parent = rows[0];

    // Fetch address for this parent
    const [addrRows] = await pool.query(
      `SELECT * FROM parent_master_address WHERE parent_id = ? LIMIT 1`,
      [id]
    );
    if (addrRows.length > 0) {
      parent.address = addrRows[0];
      parent.country = addrRows[0].country;
      parent.state = addrRows[0].state;
      parent.city = addrRows[0].city;
      parent.postal_code = addrRows[0].postal_code;
      parent.address1 = addrRows[0].address1;
      parent.address2 = addrRows[0].address2;
    }

    // Resolve both father and mother through student_to_parent link if available
    const [stpRows] = await pool.query(
      `SELECT father_id, mother_id FROM student_to_parent WHERE (father_id = ? OR mother_id = ?) AND status != 4 LIMIT 1`,
      [id, id]
    );

    let father = null;
    let mother = null;

    if (stpRows.length > 0) {
      const { father_id, mother_id } = stpRows[0];
      if (father_id) {
        let fSql = `SELECT p.*, a.country, a.state, a.city, a.postal_code, a.address1, a.address2 
           FROM parent_master p 
           LEFT JOIN parent_master_address a ON p.id = a.parent_id 
           WHERE p.id = ? AND (p.school_id = ? OR ? IS NULL) AND p.status != 4`;
        const fParams = [father_id, schoolId, schoolId];
        if (branchId) {
          fSql += ` AND (p.branch_id = ? OR p.branch_id IS NULL)`;
          fParams.push(Number(branchId));
        }
        const [fRows] = await pool.query(fSql, fParams);
        if (fRows.length > 0) father = fRows[0];
      }
      if (mother_id) {
        let mSql = `SELECT p.*, a.country, a.state, a.city, a.postal_code, a.address1, a.address2 
           FROM parent_master p 
           LEFT JOIN parent_master_address a ON p.id = a.parent_id 
           WHERE p.id = ? AND (p.school_id = ? OR ? IS NULL) AND p.status != 4`;
        const mParams = [mother_id, schoolId, schoolId];
        if (branchId) {
          mSql += ` AND (p.branch_id = ? OR p.branch_id IS NULL)`;
          mParams.push(Number(branchId));
        }
        const [mRows] = await pool.query(mSql, mParams);
        if (mRows.length > 0) mother = mRows[0];
      }
    }

    if (!father && !mother) {
      const parentWithAddr = { ...parent, ...(addrRows[0] || {}) };
      if (parent.relation === 'Mother' || parent.parent_type === 2) {
        mother = parentWithAddr;
      } else {
        father = parentWithAddr;
      }
    } else {
      if (!mother && (parent.relation === 'Mother' || parent.parent_type === 2)) {
        mother = { ...parent, ...(addrRows[0] || {}) };
      }
      if (!father && (parent.relation === 'Father' || parent.parent_type === 1)) {
        father = { ...parent, ...(addrRows[0] || {}) };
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
      JOIN student_master s ON stp.student_id = s.id
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN class_master cm ON s.class = cm.id
      LEFT JOIN section_master sec ON s.section = sec.id
      WHERE (stp.father_id = ? OR stp.mother_id = ? OR stp.guardian_id = ?) 
        AND (s.school_id = ? OR ? IS NULL)
        AND stp.status != 4 AND s.status != 4
    `;
    const childrenParams = [id, id, id, schoolId, schoolId];
    if (branchId) {
      childrenSql += ` AND (s.branch_id = ? OR s.branch_id IS NULL)`;
      childrenParams.push(Number(branchId));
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

  static async checkEmail(schoolId, email, excludeId = null, branchId = null) {
    if (!email || !String(email).trim()) return false;
    let sql = `SELECT id FROM parent_master WHERE email = ? AND school_id = ? AND status != 4`;
    const params = [String(email).trim(), schoolId];
    if (branchId) {
      sql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      params.push(Number(branchId));
    }
    if (excludeId) {
      sql += ` AND id != ?`;
      params.push(excludeId);
    }
    const [rows] = await pool.query(sql, params);
    return rows.length > 0;
  }

  static async checkPhone(schoolId, phone, excludeId = null, branchId = null) {
    if (!phone || !String(phone).trim()) return false;
    let sql = `SELECT id FROM parent_master WHERE phone = ? AND school_id = ? AND status != 4`;
    const params = [String(phone).trim(), schoolId];
    if (branchId) {
      sql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      params.push(Number(branchId));
    }
    if (excludeId) {
      sql += ` AND id != ?`;
      params.push(excludeId);
    }
    const [rows] = await pool.query(sql, params);
    return rows.length > 0;
  }

  static async checkDuplicate(schoolId, { email, phone }, excludeId = null, branchId = null) {
    const isEmailDuplicate = email ? await ParentModel.checkEmail(schoolId, email, excludeId, branchId) : false;
    const isPhoneDuplicate = phone ? await ParentModel.checkPhone(schoolId, phone, excludeId, branchId) : false;
    return { isEmailDuplicate, isPhoneDuplicate };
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
      status = 1,
    } = data;

    const finalBranchId = branchId || data.branch_id || data.branchId || null;

    if (email && String(email).trim()) {
      const isEmailDup = await ParentModel.checkEmail(schoolId, email, null, finalBranchId);
      if (isEmailDup) {
        const err = new Error('A parent with this email address already exists.');
        err.statusCode = 400;
        throw err;
      }
    }

    if (phone && String(phone).trim()) {
      const isPhoneDup = await ParentModel.checkPhone(schoolId, phone, null, finalBranchId);
      if (isPhoneDup) {
        const err = new Error('A parent with this mobile number already exists.');
        err.statusCode = 400;
        throw err;
      }
    }

    const savedPic = picture
      ? await saveBase64File(picture, 'parent/profile', 'Parent-Profile', {
          schoolId,
          branchId: finalBranchId ? Number(finalBranchId) : null,
        })
      : null;

    // Use parent's phone number as the default password if no explicit password provided
    const plainPassword = data.password && String(data.password).trim()
      ? String(data.password).trim()
      : (phone && String(phone).trim() ? String(phone).trim() : null);
    const hashedPassword = plainPassword ? await hashPassword(plainPassword) : null;

    const sql = `
      INSERT INTO parent_master (
        school_id, branch_id, first_name, last_name, email, phone, password,
        occupation, relation, parent_type, picture, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
    `;

    const [result] = await pool.query(sql, [
      schoolId,
      finalBranchId ? Number(finalBranchId) : null,
      first_name,
      last_name,
      email,
      phone,
      hashedPassword,
      occupation,
      relation,
      parent_type,
      savedPic,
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
      status = 1,
    } = data;

    const finalBranchId = branchId || data.branch_id || data.branchId || null;

    if (email && String(email).trim()) {
      const isEmailDup = await ParentModel.checkEmail(schoolId, email, id, finalBranchId);
      if (isEmailDup) {
        const err = new Error('A parent with this email address already exists.');
        err.statusCode = 400;
        throw err;
      }
    }

    if (phone && String(phone).trim()) {
      const isPhoneDup = await ParentModel.checkPhone(schoolId, phone, id, finalBranchId);
      if (isPhoneDup) {
        const err = new Error('A parent with this mobile number already exists.');
        err.statusCode = 400;
        throw err;
      }
    }

    let sql = `
      UPDATE parent_master SET
        first_name = ?,
        last_name = ?,
        email = ?,
        phone = ?,
        occupation = ?,
        relation = ?,
        parent_type = ?,
        status = ?
    `;

    const params = [
      first_name,
      last_name,
      email,
      phone,
      occupation,
      relation,
      parent_type,
      Number(status) === 2 ? 2 : 1,
    ];

    if (data.password && String(data.password).trim()) {
      const hashedPassword = await hashPassword(String(data.password).trim());
      sql += `, password = ?`;
      params.push(hashedPassword);
    } else if (phone && String(phone).trim()) {
      const hashedDefaultPassword = await hashPassword(String(phone).trim());
      sql += `, password = COALESCE(NULLIF(TRIM(password), ''), ?)`;
      params.push(hashedDefaultPassword);
    }

    let oldParentPic = null;
    let nextParentPic = undefined;
    if (picture !== undefined) {
      try {
        const [pRows] = await pool.query(
          'SELECT picture FROM parent_master WHERE id = ? AND (school_id = ? OR ? IS NULL) LIMIT 1',
          [id, schoolId, schoolId]
        );
        oldParentPic = pRows?.[0]?.picture || null;
      } catch (_) {}

      nextParentPic = picture
        ? await saveBase64File(picture, 'parent/profile', 'Parent-Profile', {
            schoolId,
            branchId: finalBranchId ? Number(finalBranchId) : null,
          })
        : null;
      sql += `, picture = ?`;
      params.push(nextParentPic);
    }

    sql += ` WHERE id = ? AND (school_id = ? OR ? IS NULL)`;
    params.push(id, schoolId, schoolId);

    if (finalBranchId) {
      sql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      params.push(Number(finalBranchId));
    }

    const [result] = await pool.query(sql, params);
    if (result.affectedRows > 0 && picture !== undefined && oldParentPic && oldParentPic !== nextParentPic) {
      await hardDeleteFile(oldParentPic, { schoolId });
    }
    return result.affectedRows > 0;
  }

  static async delete(id, schoolId, branchId = null) {
    let oldParentPic = null;
    try {
      let picSql = `SELECT picture FROM parent_master WHERE id = ? AND (school_id = ? OR ? IS NULL) AND status != 4`;
      const picParams = [id, schoolId, schoolId];
      if (branchId) {
        picSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
        picParams.push(Number(branchId));
      }
      const [pRows] = await pool.query(picSql + ' LIMIT 1', picParams);
      oldParentPic = pRows?.[0]?.picture || null;
    } catch (_) {}

    let sql = `UPDATE parent_master SET status = 4, picture = NULL WHERE id = ? AND (school_id = ? OR ? IS NULL)`;
    const params = [id, schoolId, schoolId];
    if (branchId) {
      sql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      params.push(Number(branchId));
    }
    const [result] = await pool.query(sql, params);

    if (result.affectedRows > 0 && oldParentPic) {
      await hardDeleteFile(oldParentPic, { schoolId: Number(schoolId) || null }).catch(() => {});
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
      if (branchId) {
        stpSelectSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
        stpSelectParams.push(Number(branchId));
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
           WHERE id = ?`,
          [nextFatherId, nextMotherId, nextGuardianId, nextStatus, row.id]
        );
      }
    } catch (e) {
      console.error('Error updating student_to_parent links on parent delete:', e.message);
    }

    return result.affectedRows > 0;
  }

  static async linkStudentToParent(schoolId, { student_id, father_id = null, mother_id = null, guardian_id = null, branch_id = null, branchId = null }) {
    let finalBranchId = branch_id || branchId;
    if (!finalBranchId) {
      const [stRows] = await pool.query(`SELECT branch_id FROM student_master WHERE id = ?`, [student_id]);
      finalBranchId = stRows[0]?.branch_id || null;
    }

    const [existing] = await pool.query(
      `SELECT id FROM student_to_parent WHERE student_id = ? AND (school_id = ? OR ? IS NULL)`,
      [student_id, schoolId, schoolId]
    );

    if (existing.length > 0) {
      const nextStatus = father_id || mother_id || guardian_id ? 1 : 4;
      const [result] = await pool.query(
        `UPDATE student_to_parent SET father_id = ?, mother_id = ?, guardian_id = ?, branch_id = COALESCE(branch_id, ?), status = ? WHERE student_id = ? AND (school_id = ? OR ? IS NULL)`,
        [father_id, mother_id, guardian_id, finalBranchId ? Number(finalBranchId) : null, nextStatus, student_id, schoolId, schoolId]
      );
      return result.affectedRows > 0;
    } else {
      const [result] = await pool.query(
        `INSERT INTO student_to_parent (school_id, branch_id, student_id, father_id, mother_id, guardian_id, status) VALUES (?, ?, ?, ?, ?, ?, 1)`,
        [schoolId, finalBranchId ? Number(finalBranchId) : null, student_id, father_id, mother_id, guardian_id]
      );
      return result.insertId;
    }
  }

  // ==========================================
  // PARENT AUTH & PORTAL METHODS
  // ==========================================

  static async findAllByLoginIdentifier(identifier, schoolFilter = null) {
    const trimmed = String(identifier || '').trim();
    if (!trimmed) return [];

    let sql = `
      SELECT 
        p.*,
        sch.school_name,
        sch.school_code,
        sch.school_logo,
        sch.address AS school_address,
        sch.phone_number AS school_phone,
        sch.email AS school_email
      FROM parent_master p
      LEFT JOIN school_master sch ON p.school_id = sch.id
      WHERE p.email = ?
        AND p.status = 1
    `;
    const params = [trimmed];
    if (schoolFilter) {
      const numericId = Number(schoolFilter);
      if (Number.isInteger(numericId) && numericId > 0) {
        sql += ` AND p.school_id = ?`;
        params.push(numericId);
      } else {
        sql += ` AND UPPER(sch.school_code) = ?`;
        params.push(String(schoolFilter).trim().toUpperCase());
      }
    }
    sql += ` ORDER BY p.id DESC LIMIT 10`;

    const [rows] = await pool.query(sql, params);
    return rows || [];
  }

  static async findByLoginIdentifier(identifier) {
    const rows = await this.findAllByLoginIdentifier(identifier);
    return rows && rows.length > 0 ? rows[0] : null;
  }

  static async findAuthProfileById(parentId) {
    const sql = `
      SELECT 
        p.*,
        sch.school_name,
        sch.school_logo,
        sch.address AS school_address,
        sch.phone_number AS school_phone,
        sch.email AS school_email
      FROM parent_master p
      LEFT JOIN school_master sch ON p.school_id = sch.id
      WHERE p.id = ? AND p.status = 1
      LIMIT 1
    `;

    const [rows] = await pool.query(sql, [parentId]);
    if (!rows || rows.length === 0) return null;
    const parent = rows[0];

    // Fetch Address Details
    try {
      const [addrRows] = await pool.query(
        `SELECT pa.*, co.name AS country_name, st.state AS state_name, cit.name AS city_name
         FROM parent_master_address pa
         LEFT JOIN countries co ON pa.country = co.id
         LEFT JOIN states st ON pa.state = st.id_state
         LEFT JOIN cities cit ON pa.city = cit.id
         WHERE pa.parent_id = ?
         ORDER BY pa.id DESC LIMIT 1`,
        [parentId]
      );
      if (addrRows && addrRows.length > 0) {
        parent.address_info = addrRows[0];
        parent.address1 = addrRows[0].address1 || '';
        parent.address2 = addrRows[0].address2 || '';
        parent.country = addrRows[0].country || null;
        parent.country_name = addrRows[0].country_name || '';
        parent.state = addrRows[0].state || null;
        parent.state_name = addrRows[0].state_name || '';
        parent.city = addrRows[0].city || null;
        parent.city_name = addrRows[0].city_name || '';
        parent.postal_code = addrRows[0].postal_code || '';
      }
    } catch (e) {
      console.error('Error fetching parent address in findAuthProfileById:', e.message);
    }

    // Fetch Children
    parent.children = await this.getChildrenByParentId(parentId, parent.school_id);

    return parent;
  }

  static async getChildrenByParentId(parentId, schoolId) {
    await ParentModel.repairCorruptedStudentParentLinks();
    const childrenSql = `
      SELECT 
        s.id AS student_id,
        s.id,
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
        s.picture
      FROM student_to_parent stp
      JOIN student_master s ON stp.student_id = s.id
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN class_master cm ON s.class = cm.id
      LEFT JOIN section_master sec ON s.section = sec.id
      WHERE (stp.father_id = ? OR stp.mother_id = ? OR stp.guardian_id = ?) 
        AND (s.school_id = ? OR ? IS NULL)
        AND stp.status != 4 AND s.status != 4
      GROUP BY s.id
      ORDER BY (s.status = 1) DESC, s.id DESC
    `;
    const [children] = await pool.query(childrenSql, [parentId, parentId, parentId, schoolId, schoolId]);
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
    return uniqueChildren;
  }

  static async _resolveStudentSessionIds(studentId, schoolId) {
    if (!studentId) return [];
    const ids = [Number(studentId)];
    try {
      const [stuRows] = await pool.query(
        `SELECT admission_number, school_id FROM student_master WHERE id = ? LIMIT 1`,
        [studentId]
      );
      const admNo = stuRows?.[0]?.admission_number ? String(stuRows[0].admission_number).trim() : '';
      const effectiveSchoolId = schoolId || stuRows?.[0]?.school_id || null;
      if (admNo && effectiveSchoolId) {
        const [allRows] = await pool.query(
          `SELECT id FROM student_master WHERE school_id = ? AND LOWER(TRIM(admission_number)) = LOWER(TRIM(?)) AND status != 4`,
          [effectiveSchoolId, admNo]
        );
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
    if (branchId) {
      sql += ` AND (s.branch_id = ? OR s.branch_id IS NULL)`;
      params.push(Number(branchId));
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
            `SELECT id, first_name, last_name, email, phone, occupation, relation, parent_type
             FROM parent_master
             WHERE id IN (${placeholders}) AND status != 4`,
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
          esmSql += ` AND (branch_id = ? OR branch_id IS NULL) ORDER BY (branch_id = ?) DESC, id DESC LIMIT 1`;
          esmParams.push(effectiveBranchId, effectiveBranchId);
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

  static async getChildStudyMaterials(studentId, schoolId, classId) {
    try {
      const [materials] = await pool.query(
        `SELECT 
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
         FROM study_materials sm
         LEFT JOIN subject_master sub ON sm.subject_id = sub.id
         LEFT JOIN class_master cm ON sm.class_id = cm.id
         LEFT JOIN section_master sec ON sm.section_id = sec.id
         LEFT JOIN material_types mt ON sm.material_type_id = mt.id
         WHERE (sm.class_id = ? OR sm.class_id IS NULL OR ? IS NULL) 
           AND (sm.school_id = ? OR ? IS NULL) 
           AND sm.status = 1
         ORDER BY sm.id DESC`,
        [classId, classId, schoolId, schoolId]
      );
      return materials || [];
    } catch (e) {
      console.error('Error fetching child study materials:', e);
      return [];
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

  static async getChildTimetable(studentId, schoolId, classId, sectionId) {
    try {
      const AcademicModel = require('./academic.model');
      return await AcademicModel.getRoutines(schoolId, { classId, sectionId });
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
         LEFT JOIN hostel_name_master hn ON sh.hostel_name = hn.id
         LEFT JOIN hostel_room_master rm ON (sh.room_number = rm.id OR sh.room_number = rm.room_number)
         LEFT JOIN academic_year_master ay ON (sh.academic_year = ay.id OR sh.academic_year = ay.academic_year)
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

  static async getChildDocuments(studentId, schoolId) {
    try {
      const [rows] = await pool.query(
        `SELECT 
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
         WHERE sd.student_id = ? AND (sd.school_id = ? OR ? IS NULL) AND sd.status != 0 AND sd.status != 4
         ORDER BY sd.id DESC`,
        [studentId, schoolId, schoolId]
      );

      return (rows || []).map((doc) => {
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
      });
    } catch (e) {
      console.error('Error fetching child documents:', e);
      return [];
    }
  }

  static async updateParentProfile(parentId, schoolId, data) {
    const {
      first_name,
      last_name,
      phone,
      email,
      occupation,
      picture,
      password,
      address1,
      address2,
      country,
      state,
      city,
      postal_code,
    } = data;

    if (email && String(email).trim()) {
      const isEmailDup = await ParentModel.checkEmail(schoolId, email, parentId);
      if (isEmailDup) {
        const err = new Error('A parent with this email address already exists.');
        err.statusCode = 400;
        throw err;
      }
    }

    if (phone && String(phone).trim()) {
      const isPhoneDup = await ParentModel.checkPhone(schoolId, phone, parentId);
      if (isPhoneDup) {
        const err = new Error('A parent with this mobile number already exists.');
        err.statusCode = 400;
        throw err;
      }
    }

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
    if (email !== undefined) {
      updates.push('email = ?');
      params.push(email);
    }
    if (occupation !== undefined) {
      updates.push('occupation = ?');
      params.push(occupation);
    }
    let oldProfilePic = null;
    if (picture !== undefined) {
      try {
        const [pRows] = await pool.query('SELECT picture FROM parent_master WHERE id = ? AND school_id = ? LIMIT 1', [parentId, schoolId]);
        oldProfilePic = pRows?.[0]?.picture || null;
      } catch (_) {}
      updates.push('picture = ?');
      params.push(picture);
    }
    if (password) {
      updates.push('password = ?');
      params.push(password);
    }

    if (updates.length > 0) {
      params.push(parentId);
      params.push(schoolId);
      await pool.query(`UPDATE parent_master SET ${updates.join(', ')} WHERE id = ? AND school_id = ?`, params);
      if (picture !== undefined && oldProfilePic && oldProfilePic !== (picture || null)) {
        await hardDeleteFile(oldProfilePic, { schoolId });
      }
    }

    // Sync Address into parent_master_address
    if (
      address1 !== undefined ||
      address2 !== undefined ||
      country !== undefined ||
      state !== undefined ||
      city !== undefined ||
      postal_code !== undefined
    ) {
      const [addrExists] = await pool.query(
        `SELECT id FROM parent_master_address WHERE parent_id = ? ORDER BY id DESC LIMIT 1`,
        [parentId]
      );

      if (addrExists && addrRowsHasId(addrExists)) {
        await pool.query(
          `UPDATE parent_master_address SET 
            address1 = COALESCE(?, address1),
            address2 = COALESCE(?, address2),
            country = COALESCE(?, country),
            state = COALESCE(?, state),
            city = COALESCE(?, city),
            postal_code = COALESCE(?, postal_code)
           WHERE id = ?`,
          [
            address1 || null,
            address2 || null,
            country || null,
            state || null,
            city || null,
            postal_code || null,
            addrExists[0].id,
          ]
        );
      } else {
        let parentBranchId = data.branch_id || data.branchId || null;
        if (!parentBranchId) {
          const [pRows] = await pool.query(`SELECT branch_id FROM parent_master WHERE id = ?`, [parentId]);
          parentBranchId = pRows[0]?.branch_id || null;
        }

        await pool.query(
          `INSERT INTO parent_master_address (school_id, branch_id, parent_id, country, state, city, postal_code, address1, address2, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
          [
            schoolId,
            parentBranchId ? Number(parentBranchId) : null,
            parentId,
            country || null,
            state || null,
            city || null,
            postal_code || null,
            address1 || null,
            address2 || null,
          ]
        );
      }
    }

    return await this.findAuthProfileById(parentId);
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
      if (picture !== undefined && picture) {
        try {
          const [sRows] = await pool.query(
            'SELECT picture FROM student_master WHERE id = ? AND (school_id = ? OR ? IS NULL) LIMIT 1',
            [studentId, schoolId, schoolId]
          );
          oldChildPic = sRows?.[0]?.picture || null;
        } catch (_) {}

        if (String(picture).startsWith('data:image')) {
          const savedPic = await saveBase64File(picture, 'student/student_pic', 'Profile', {
            schoolId,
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
          await hardDeleteFile(oldChildPic, { schoolId });
        }
      }

      return await ParentModel.getChildFullProfile(studentId, schoolId);
    } catch (e) {
      console.error('Error in updateChildProfile:', e);
      throw e;
    }
  }
}

function addrRowsHasId(rows) {
  return Array.isArray(rows) && rows.length > 0 && rows[0]?.id;
}

module.exports = ParentModel;
