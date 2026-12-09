const { pool } = require('../config/db.config');
const { hashPassword } = require('../utils/password.util');
const { saveBase64File, hardDeleteFile } = require('../utils/file.util');
const { generateEntityCode, validateCustomStaffCode, withEntityCodeRetry } = require('../utils/entityCode.util');

class StaffModel {
  /**
   * Validate gender against gender_master so invalid/missing values return clean 400 errors.
   */
  static async resolveValidGender(genderInput, { required = false } = {}) {
    const isEmpty =
      genderInput === undefined ||
      genderInput === null ||
      String(genderInput).trim() === '';

    if (isEmpty) {
      if (required) {
        const err = new Error('Gender is required.');
        err.statusCode = 400;
        throw err;
      }
      return null;
    }

    const parsedId = Number(genderInput);
    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      const err = new Error('Invalid gender selected.');
      err.statusCode = 400;
      throw err;
    }

    const [rows] = await pool.query(
      'SELECT id FROM gender_master WHERE id = ? LIMIT 1',
      [parsedId]
    );
    if (!rows || rows.length === 0) {
      const err = new Error('Invalid gender selected.');
      err.statusCode = 400;
      throw err;
    }

    return rows[0].id;
  }

  static async getAll(schoolId, { search = '', role = '', status = '', branchId = null, isSuperAdmin = false, limit = 12, offset = 0 } = {}) {
    let sql = `
      SELECT 
        u.id,
        u.staff_code,
        u.school_id,
        u.branch_id,
        bm.branch_name,
        bm.branch_code,
        u.first_name,
        u.last_name,
        CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, '')) AS full_name,
        u.email,
        u.phone,
        u.gender,
        g.gender AS gender_name,
        u.blood_group,
        bg.blood_group AS blood_group_name,
        u.picture,
        u.role AS role_id,
        u.admin_type,
        r.role_name,
        u.status,
        u.date AS created_on
      FROM user_master u
      LEFT JOIN branch_master bm ON u.branch_id = bm.id
      LEFT JOIN role_master r ON u.role = r.id
      LEFT JOIN gender_master g ON g.id = u.gender
      LEFT JOIN blood_group_master bg ON bg.id = u.blood_group
      WHERE u.school_id = ? AND u.admin_type != 1
    `;

    const params = [schoolId];

    if (!isSuperAdmin) {
      sql += ` AND (bm.head_user_id IS NULL OR u.id != bm.head_user_id) AND IFNULL(r.is_system_role, 0) != 1`;
    }

    if (branchId) {
      sql += ` AND u.branch_id = ?`;
      params.push(Number(branchId));
    }

    if (status === '1') {
      sql += ` AND u.status = 1`;
    } else if (status === '2') {
      sql += ` AND u.status = 2`;
    } else {
      sql += ` AND u.status != 4`;
    }

    if (role) {
      sql += ` AND u.role = ?`;
      params.push(role);
    }

    if (search) {
      sql += ` AND (u.first_name LIKE ? OR u.last_name LIKE ? OR u.email LIKE ? OR u.phone LIKE ? OR u.staff_code LIKE ?)`;
      const searchParam = `%${search}%`;
      params.push(searchParam, searchParam, searchParam, searchParam, searchParam);
    }

    // Grouping
    sql += ` GROUP BY u.id`;

    // Get Total Count
    const countSql = `SELECT COUNT(*) AS total FROM (${sql}) AS counted`;
    const [countRows] = await pool.query(countSql, params);
    const total = countRows[0] ? countRows[0].total : 0;

    // Add Sorting and Pagination
    sql += ` ORDER BY u.id DESC LIMIT ? OFFSET ?`;
    const [rows] = await pool.query(sql, [...params, Number(limit), Number(offset)]);

    return { staff: rows || [], total };
  }

  static async getById(id, schoolId, branchId = null, { isSuperAdmin = true, excludeSuperAdmin = false } = {}) {
    let accessFilter = '';
    if (excludeSuperAdmin || !isSuperAdmin) {
      accessFilter += ' AND u.admin_type != 1';
    }
    if (!isSuperAdmin) {
      accessFilter += ' AND (bm.head_user_id IS NULL OR u.id != bm.head_user_id) AND IFNULL(r.is_system_role, 0) != 1';
    }

    let sql = `
      SELECT 
        u.id,
        u.staff_code,
        u.school_id,
        u.branch_id,
        bm.branch_name,
        bm.branch_code,
        u.first_name,
        u.last_name,
        CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, '')) AS full_name,
        u.email,
        u.phone,
        u.gender,
        g.gender AS gender_name,
        u.blood_group,
        bg.blood_group AS blood_group_name,
        u.picture,
        u.role AS role_id,
        u.admin_type,
        r.role_name,
        u.country_id,
        c.name AS country_name,
        u.state_id,
        s.state AS state_name,
        u.city,
        ci.name AS city_name,
        u.status,
        u.date AS created_on
      FROM user_master u
      LEFT JOIN branch_master bm ON u.branch_id = bm.id
      LEFT JOIN role_master r ON u.role = r.id
      LEFT JOIN countries c ON u.country_id = c.id
      LEFT JOIN states s ON u.state_id = s.id_state AND s.country_id = u.country_id
      LEFT JOIN cities ci ON u.city = ci.id AND ci.state_id = u.state_id
      LEFT JOIN gender_master g ON g.id = u.gender
      LEFT JOIN blood_group_master bg ON bg.id = u.blood_group
      WHERE u.id = ? AND u.school_id = ?${accessFilter}${branchId ? ' AND (u.branch_id = ? OR u.branch_id IS NULL)' : ''}
      LIMIT 1
    `;

    const params = [id, schoolId];
    if (branchId) params.push(Number(branchId));
    const [rows] = await pool.query(sql, params);
    const staffMember = rows[0];
    if (!staffMember) return null;

    // Fetch Bank Details
    try {
      const [bankRows] = await pool.query(
        `SELECT * FROM user_bank WHERE user_id = ? AND status != 0 LIMIT 1`,
        [id]
      );
      staffMember.bank_details = bankRows[0] || null;
    } catch {
      staffMember.bank_details = null;
    }

    // Fetch Transport Details
    try {
      const [transRows] = await pool.query(
        `SELECT ut.*, tr.transport_route AS route_name, tv.vehicle_number AS vehicle_name
         FROM user_transport ut
         LEFT JOIN trans_route_master tr ON ut.route = tr.id
         LEFT JOIN trans_vehicle_master tv ON ut.vehicle_number = tv.id
         WHERE ut.user_id = ? AND ut.staus != 0
         LIMIT 1`,
        [id]
      );
      staffMember.transport_details = transRows[0] || null;
    } catch {
      staffMember.transport_details = null;
    }

    // Fetch Hostel Details
    try {
      const [hostelRows] = await pool.query(
        `SELECT uh.*, hn.hostel_name AS hostel_label, hr.room_number AS room_label
         FROM user_hostel uh
         LEFT JOIN hostel_name_master hn ON uh.hostel_name = hn.id
         LEFT JOIN hostel_room_master hr ON uh.room_number = hr.id
         WHERE uh.user_id = ? AND uh.status != 0
         LIMIT 1`,
        [id]
      );
      staffMember.hostel_details = hostelRows[0] || null;
    } catch {
      staffMember.hostel_details = null;
    }

    // Fetch Documents
    try {
      const [docRows] = await pool.query(
        `SELECT ud.*, dtm.document_type_name
         FROM user_document ud
         LEFT JOIN document_type_master dtm ON ud.document_type = dtm.id
         WHERE ud.user_id = ? AND ud.status != 0`,
        [id]
      );
      staffMember.documents = docRows || [];
    } catch {
      staffMember.documents = [];
    }

    return staffMember;
  }

  static async checkEmail(schoolId, email, excludeId = null, branchId = null) {
    if (!email || !String(email).trim()) return false;
    let sql = `SELECT id FROM user_master WHERE email = ? AND school_id = ? AND status != 4`;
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
    let sql = `SELECT id FROM user_master WHERE phone = ? AND school_id = ? AND status != 4`;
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
    const isEmailDuplicate = email ? await StaffModel.checkEmail(schoolId, email, excludeId, branchId) : false;
    const isPhoneDuplicate = phone ? await StaffModel.checkPhone(schoolId, phone, excludeId, branchId) : false;
    return { isEmailDuplicate, isPhoneDuplicate };
  }

  static async create(schoolId, data) {
    const trimmedEmail = data.email && String(data.email).trim() ? String(data.email).trim() : null;
    const trimmedPhone = data.phone && String(data.phone).trim() ? String(data.phone).trim() : null;

    if (trimmedEmail) {
      const isEmailDup = await StaffModel.checkEmail(schoolId, trimmedEmail);
      if (isEmailDup) {
        const err = new Error('A staff member with this email address already exists.');
        err.statusCode = 400;
        throw err;
      }
    }

    if (trimmedPhone) {
      const isPhoneDup = await StaffModel.checkPhone(schoolId, trimmedPhone);
      if (isPhoneDup) {
        const err = new Error('A staff member with this mobile number already exists.');
        err.statusCode = 400;
        throw err;
      }
    }

    // Resolve branch_id strictly if provided
    let branchId = data.branch_id ? Number(data.branch_id) : (data.branchId ? Number(data.branchId) : null);

    let picturePath = null;
    if (data.picture && data.picture.startsWith('data:image')) {
      picturePath = await saveBase64File(data.picture, 'staff', 'Staff', { schoolId, branchId });
    } else if (data.picture && !data.picture.startsWith('data:')) {
      picturePath = data.picture;
    }

    const hashedPassword = data.password ? await hashPassword(data.password) : null;
    const resolvedGender = await StaffModel.resolveValidGender(data.gender, { required: true });

    const sql = `
      INSERT INTO user_master (
        school_id, branch_id, first_name, last_name, email, phone, password, gender,
        blood_group, picture, country_id, state_id, city, role, admin_type, status, date
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
    `;

    const params = [
      schoolId,
      branchId,
      data.first_name || '',
      data.last_name || '',
      trimmedEmail,
      trimmedPhone,
      hashedPassword,
      resolvedGender,
      data.blood_group || null,
      picturePath,
      data.country_id || null,
      data.state_id || null,
      data.city || null,
      data.role ? Number(data.role) : null,
      Number(data.admin_type) === 1 ? 1 : 2,
      data.status !== undefined ? data.status : 1,
    ];

    const [result] = await pool.query(sql, params);
    const userId = result.insertId;

    // Assign immutable globally unique staff_code (custom non-S/T code if provided, else 10-char E<YY><FL><5 digits>)
    if (userId) {
      const rawCustomStaffCode = data.staff_code !== undefined ? String(data.staff_code || '').trim() : '';
      if (rawCustomStaffCode) {
        const check = validateCustomStaffCode(rawCustomStaffCode);
        if (!check.ok) {
          const err = new Error(check.reason);
          err.statusCode = 400;
          throw err;
        }
        try {
          await pool.query(`UPDATE user_master SET staff_code = ? WHERE id = ?`, [check.code, userId]);
        } catch (dupErr) {
          if (dupErr?.code === 'ER_DUP_ENTRY' || dupErr?.errno === 1062) {
            const err = new Error(`Staff code "${check.code}" is already in use.`);
            err.statusCode = 400;
            throw err;
          }
          throw dupErr;
        }
      } else {
        await withEntityCodeRetry(async () => {
          const staffCode = await generateEntityCode(pool, {
            entityType: 'staff',
            sourceId: userId,
            firstName: data.first_name || '',
            lastName: data.last_name || '',
          });
          await pool.query(`UPDATE user_master SET staff_code = ? WHERE id = ?`, [staffCode, userId]);
        });
      }
    }

    // 1. Bank & Beneficiary Master (user_type = 1)
    if (data.account_name || data.account_number || data.bank_name || data.ifsc_code || data.branch_name) {
      try {
        await pool.query(
          `INSERT INTO user_bank (school_id, branch_id, user_id, account_name, account_number, bank_name, ifsc_code, branch_name, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NOW())`,
          [
            schoolId,
            branchId,
            userId,
            data.account_name || `${data.first_name} ${data.last_name}`,
            data.account_number || '',
            data.bank_name || '',
            data.ifsc_code || '',
            data.branch_name || '',
          ]
        );
        if (data.bank_name && data.account_number) {
          const [existingBen] = await pool.query(
            `SELECT id FROM beneficiary_master WHERE school_id = ? AND user_type = 1 AND employee_id = ? LIMIT 1`,
            [schoolId, userId]
          );
          if (existingBen && existingBen.length > 0) {
            await pool.query(
              `UPDATE beneficiary_master SET branch_id = COALESCE(?, branch_id), basic_salary = COALESCE(NULLIF(?, 0), basic_salary), status = 1 WHERE id = ?`,
              [branchId, Number(data.basic_salary || 0), existingBen[0].id]
            );
          } else {
            await pool.query(
              `INSERT INTO beneficiary_master (school_id, branch_id, user_type, employee_id, basic_salary, status)
               VALUES (?, ?, 1, ?, ?, 1)`,
              [schoolId, branchId, userId, Number(data.basic_salary || 0)]
            );
          }
        }
      } catch (err) {
        console.error('Error inserting user_bank / beneficiary_master:', err);
      }
    }

    // 2. Transport
    if (data.route || data.vehicle_number || data.pickup_point || data.drop_point) {
      try {
        await pool.query(
          `INSERT INTO user_transport (school_id, branch_id, user_id, route, vehicle_number, pickup_point, drop_point, staus, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, NOW())`,
          [
            schoolId,
            branchId,
            userId,
            data.route || null,
            data.vehicle_number || null,
            data.pickup_point || '',
            data.drop_point || '',
          ]
        );
      } catch (err) {
        console.error('Error inserting user_transport:', err);
      }
    }

    // 3. Hostel
    if (data.hostel_name || data.room_no || data.room_number) {
      try {
        await pool.query(
          `INSERT INTO user_hostel (school_id, branch_id, user_id, hostel_name, room_number, status, created_at)
           VALUES (?, ?, ?, ?, ?, 1, NOW())`,
          [
            schoolId,
            branchId,
            userId,
            data.hostel_name || null,
            data.room_no || data.room_number || null,
          ]
        );
      } catch (err) {
        console.error('Error inserting user_hostel:', err);
      }
    }

    // 4. Documents
    if (Array.isArray(data.documents) && data.documents.length > 0) {
      for (const doc of data.documents) {
        let docPath = null;
        if (doc.file && doc.file.startsWith('data:')) {
          docPath = await saveBase64File(doc.file, 'staff/documents', 'StaffDoc', { schoolId, branchId });
        } else if (doc.file) {
          docPath = doc.file;
        }

        try {
          await pool.query(
            `INSERT INTO user_document (school_id, branch_id, user_id, document_type, attachments, status, created_at)
             VALUES (?, ?, ?, ?, ?, 1, NOW())`,
            [
              schoolId,
              branchId,
              userId,
              doc.document_type || null,
              docPath || doc.attachments || doc.file_name || '',
            ]
          );
        } catch (err) {
          console.error('Error inserting user_document:', err);
        }
      }
    }

    return this.getById(userId, schoolId);
  }

  static async update(id, schoolId, data, branchId = null, { isSuperAdmin = true, excludeSuperAdmin = false } = {}) {
    const resolvedBranchId = branchId || data.branch_id || data.branchId || null;
    const existing = await this.getById(id, schoolId, resolvedBranchId, { isSuperAdmin, excludeSuperAdmin });
    if (!existing) return null;

    const trimmedEmail = data.email !== undefined
      ? (data.email && String(data.email).trim() ? String(data.email).trim() : null)
      : existing.email;
    const trimmedPhone = data.phone !== undefined
      ? (data.phone && String(data.phone).trim() ? String(data.phone).trim() : null)
      : existing.phone;

    if (trimmedEmail) {
      const isEmailDup = await StaffModel.checkEmail(schoolId, trimmedEmail, id, resolvedBranchId);
      if (isEmailDup) {
        const err = new Error('A staff member with this email address already exists.');
        err.statusCode = 400;
        throw err;
      }
    }

    if (trimmedPhone) {
      const isPhoneDup = await StaffModel.checkPhone(schoolId, trimmedPhone, id, resolvedBranchId);
      if (isPhoneDup) {
        const err = new Error('A staff member with this mobile number already exists.');
        err.statusCode = 400;
        throw err;
      }
    }

    let picturePath = existing.picture;
    if (data.picture && data.picture.startsWith('data:image')) {
      picturePath = await saveBase64File(data.picture, 'staff', 'Staff', {
        schoolId,
        branchId: resolvedBranchId || existing.branch_id,
      });
    } else if (data.picture && !data.picture.startsWith('data:')) {
      picturePath = data.picture;
    }

    const resolvedGender =
      data.gender !== undefined
        ? await StaffModel.resolveValidGender(data.gender, { required: true })
        : existing.gender;

    let updatePasswordClause = '';
    const params = [
      data.first_name !== undefined ? data.first_name : existing.first_name,
      data.last_name !== undefined ? data.last_name : existing.last_name,
      trimmedEmail,
      trimmedPhone,
      resolvedGender,
      data.blood_group !== undefined ? (data.blood_group || null) : existing.blood_group,
      picturePath,
      Number(existing.admin_type) === 1
        ? existing.role_id
        : (data.role !== undefined ? data.role : existing.role_id),
      data.country_id !== undefined ? data.country_id : existing.country_id,
      data.state_id !== undefined ? data.state_id : existing.state_id,
      data.city !== undefined ? data.city : existing.city,
      data.status !== undefined ? data.status : existing.status,
      data.branch_id || null,
    ];

    if (data.password && String(data.password).trim() !== '') {
      const hashed = await hashPassword(data.password);
      updatePasswordClause = `, password = ?`;
      params.push(hashed);
    }

    params.push(id, schoolId);
    let whereBranchClause = '';
    if (resolvedBranchId) {
      whereBranchClause = ' AND (branch_id = ? OR branch_id IS NULL)';
      params.push(Number(resolvedBranchId));
    }

    const sql = `
      UPDATE user_master SET
        first_name = ?,
        last_name = ?,
        email = ?,
        phone = ?,
        gender = ?,
        blood_group = ?,
        picture = ?,
        role = ?,
        country_id = ?,
        state_id = ?,
        city = ?,
        status = ?,
        branch_id = COALESCE(?, branch_id)
        ${updatePasswordClause}
      WHERE id = ? AND school_id = ?${whereBranchClause}
    `;

    await pool.query(sql, params);

    if (existing.picture && existing.picture !== picturePath) {
      await hardDeleteFile(existing.picture, { schoolId });
    }

    let staffBranchId = data.branch_id ? Number(data.branch_id) : (data.branchId ? Number(data.branchId) : null);
    if (!staffBranchId) {
      try {
        const [uRow] = await pool.query('SELECT branch_id FROM user_master WHERE id = ? LIMIT 1', [id]);
        if (uRow.length && uRow[0].branch_id) staffBranchId = uRow[0].branch_id;
      } catch (e) {}
    }

    // 1. Bank & Beneficiary Master (user_type = 1)
    if (data.account_number !== undefined || data.bank_name !== undefined || data.account_name !== undefined) {
      try {
        const [existingBank] = await pool.query(`SELECT id FROM user_bank WHERE user_id = ?`, [id]);
        if (existingBank && existingBank.length > 0) {
          await pool.query(
            `UPDATE user_bank SET
              account_name = ?, account_number = ?, bank_name = ?, ifsc_code = ?, branch_name = ?, updated_at = NOW()
             WHERE user_id = ?`,
            [
              data.account_name || `${data.first_name || existing.first_name} ${data.last_name || existing.last_name}`,
              data.account_number || '',
              data.bank_name || '',
              data.ifsc_code || '',
              data.branch_name || '',
              id,
            ]
          );
        } else if (data.account_number || data.bank_name || data.account_name) {
          await pool.query(
            `INSERT INTO user_bank (school_id, branch_id, user_id, account_name, account_number, bank_name, ifsc_code, branch_name, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NOW())`,
            [
              schoolId,
              staffBranchId,
              id,
              data.account_name || `${data.first_name || existing.first_name} ${data.last_name || existing.last_name}`,
              data.account_number || '',
              data.bank_name || '',
              data.ifsc_code || '',
              data.branch_name || '',
            ]
          );
        }
        if (data.bank_name && data.account_number) {
          const [existingBen] = await pool.query(
            `SELECT id FROM beneficiary_master WHERE school_id = ? AND user_type = 1 AND employee_id = ? LIMIT 1`,
            [schoolId, id]
          );
          if (existingBen && existingBen.length > 0) {
            await pool.query(
              `UPDATE beneficiary_master SET branch_id = COALESCE(?, branch_id), basic_salary = COALESCE(NULLIF(?, 0), basic_salary), status = 1 WHERE id = ?`,
              [staffBranchId, Number(data.basic_salary || 0), existingBen[0].id]
            );
          } else {
            await pool.query(
              `INSERT INTO beneficiary_master (school_id, branch_id, user_type, employee_id, basic_salary, status)
               VALUES (?, ?, 1, ?, ?, 1)`,
              [schoolId, staffBranchId, id, Number(data.basic_salary || 0)]
            );
          }
        }
      } catch (err) {
        console.error('Error updating user_bank / beneficiary_master:', err);
      }
    }

    // 2. Transport
    if (data.route !== undefined || data.vehicle_number !== undefined || data.pickup_point !== undefined || data.drop_point !== undefined) {
      try {
        const [existingTrans] = await pool.query(`SELECT id FROM user_transport WHERE user_id = ?`, [id]);
        if (existingTrans && existingTrans.length > 0) {
          await pool.query(
            `UPDATE user_transport SET route = ?, vehicle_number = ?, pickup_point = ?, drop_point = ?, updated_at = NOW() WHERE user_id = ?`,
            [data.route || null, data.vehicle_number || null, data.pickup_point || '', data.drop_point || '', id]
          );
        } else if (data.route || data.vehicle_number || data.pickup_point || data.drop_point) {
          await pool.query(
            `INSERT INTO user_transport (school_id, branch_id, user_id, route, vehicle_number, pickup_point, drop_point, staus, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, NOW())`,
            [schoolId, staffBranchId, id, data.route || null, data.vehicle_number || null, data.pickup_point || '', data.drop_point || '']
          );
        }
      } catch (err) {
        console.error('Error updating user_transport:', err);
      }
    }

    // 3. Hostel
    if (data.hostel_name !== undefined || data.room_no !== undefined || data.room_number !== undefined) {
      try {
        const [existingHostel] = await pool.query(`SELECT id FROM user_hostel WHERE user_id = ?`, [id]);
        if (existingHostel && existingHostel.length > 0) {
          await pool.query(
            `UPDATE user_hostel SET hostel_name = ?, room_number = ?, updated_at = NOW() WHERE user_id = ?`,
            [data.hostel_name || null, data.room_no || data.room_number || null, id]
          );
        } else if (data.hostel_name || data.room_no || data.room_number) {
          await pool.query(
            `INSERT INTO user_hostel (school_id, branch_id, user_id, hostel_name, room_number, status, created_at)
             VALUES (?, ?, ?, ?, ?, 1, NOW())`,
            [schoolId, staffBranchId, id, data.hostel_name || null, data.room_no || data.room_number || null]
          );
        }
      } catch (err) {
        console.error('Error updating user_hostel:', err);
      }
    }

    // 4. Upload & Insert New Documents FIRST (so 403 storage quota rejections never delete existing staff documents)
    if (Array.isArray(data.documents) && data.documents.length > 0) {
      const newlyUploadedDocPaths = [];
      try {
        for (const doc of data.documents) {
          if (!doc.id) {
            const rawDoc = doc.file || doc.attachments || doc.file_url || '';
            const isBase64Upload = typeof rawDoc === 'string' && rawDoc.startsWith('data:');
            const savedDocPath = isBase64Upload
              ? await saveBase64File(rawDoc, 'staff/documents', 'StaffDoc', {
                  schoolId,
                  branchId: staffBranchId,
                })
              : rawDoc || doc.file_name || '';
            if (isBase64Upload && savedDocPath) {
              newlyUploadedDocPaths.push(savedDocPath);
            }
            await pool.query(
              `INSERT INTO user_document (school_id, branch_id, user_id, document_type, attachments, status, created_at)
               VALUES (?, ?, ?, ?, ?, 1, NOW())`,
              [schoolId, staffBranchId, id, doc.document_type || null, savedDocPath || '']
            );
          }
        }
      } catch (err) {
        if (err.statusCode === 403 || err.quota) {
          for (const p of newlyUploadedDocPaths) {
            await hardDeleteFile(p, { schoolId }).catch(() => {});
          }
          throw err;
        }
        console.error('Error inserting new user_document:', err);
      }
    }

    // 5. Handle Deleted Documents (only after new document uploads succeed)
    if (Array.isArray(data.deleted_documents) && data.deleted_documents.length > 0) {
      for (const docId of data.deleted_documents) {
        try {
          const [docRows] = await pool.query(
            `SELECT attachments FROM user_document WHERE id = ? AND user_id = ? AND school_id = ? LIMIT 1`,
            [docId, id, schoolId]
          );
          await pool.query(
            `UPDATE user_document SET status = 4, attachments = '' WHERE id = ? AND user_id = ? AND school_id = ?`,
            [docId, id, schoolId]
          );
          if (docRows && docRows[0]?.attachments) {
            await hardDeleteFile(docRows[0].attachments, { schoolId });
          }
        } catch (err) {
          console.error('Error deleting user_document:', err);
        }
      }
    }

    return this.getById(id, schoolId);
  }

  static async delete(id, schoolId, branchId = null, { isSuperAdmin = false } = {}) {
    // Prevent deletion of primary Super Admin or protected Branch Head accounts
    let userSql = `
      SELECT u.id, u.picture, u.admin_type, bm.head_user_id, r.is_system_role
      FROM user_master u
      LEFT JOIN branch_master bm ON u.branch_id = bm.id
      LEFT JOIN role_master r ON u.role = r.id
      WHERE u.id = ? AND u.school_id = ?
    `;
    const userParams = [id, schoolId];
    if (branchId) {
      userSql += ` AND (u.branch_id = ? OR u.branch_id IS NULL)`;
      userParams.push(Number(branchId));
    }
    const [userRows] = await pool.query(userSql + ' LIMIT 1', userParams);
    if (!userRows || userRows.length === 0) {
      return false;
    }
    if (Number(userRows[0].admin_type) === 1) {
      throw new Error('Primary Super Admin accounts cannot be deleted.');
    }
    if (
      !isSuperAdmin &&
      (Number(userRows[0].id) === Number(userRows[0].head_user_id) || Number(userRows[0].is_system_role) === 1)
    ) {
      throw new Error('Branch Head accounts cannot be deleted by branch staff.');
    }

    const oldPicture = userRows[0].picture || null;
    let oldDocPaths = [];
    try {
      const [docRows] = await pool.query(
        `SELECT attachments FROM user_document WHERE user_id = ? AND school_id = ? AND status != 4`,
        [id, schoolId]
      );
      oldDocPaths = (docRows || []).map((r) => (r.attachments || '').trim()).filter(Boolean);
    } catch (_) {}

    let delSql = `UPDATE user_master SET status = 4, picture = NULL WHERE id = ? AND school_id = ?`;
    const delParams = [id, schoolId];
    if (branchId) {
      delSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      delParams.push(Number(branchId));
    }
    const [result] = await pool.query(delSql, delParams);

    // Also soft-delete user documents
    try {
      await pool.query(
        `UPDATE user_document SET status = 4, attachments = '' WHERE user_id = ? AND school_id = ?`,
        [id, schoolId]
      );
    } catch (e) {
      console.error('Error soft-deleting user_document:', e.message);
    }

    if (result.affectedRows > 0) {
      if (oldPicture) {
        await hardDeleteFile(oldPicture, { schoolId: Number(schoolId) }).catch(() => {});
      }
      for (const docPath of oldDocPaths) {
        await hardDeleteFile(docPath, { schoolId: Number(schoolId) }).catch(() => {});
      }
    }

    return result.affectedRows > 0;
  }

  static async getRoles(schoolId, { isSuperAdmin = false } = {}) {
    const roleFilter = isSuperAdmin ? '' : ' AND IFNULL(is_system_role, 0) = 0';
    const [rows] = await pool.query(
      `SELECT id, role_name, is_system_role, status FROM role_master WHERE school_id = ? AND status != 4${roleFilter} ORDER BY id ASC`,
      [schoolId]
    );
    return rows || [];
  }

  static async getOptions(schoolId, branchId = null, { isSuperAdmin = false } = {}) {
    const roleFilter = isSuperAdmin ? '' : ' AND IFNULL(is_system_role, 0) = 0';
    const [roles] = await pool.query(
      `SELECT id, role_name, is_system_role, status FROM role_master WHERE school_id = ? AND status != 4${roleFilter} ORDER BY id ASC`,
      [schoolId]
    );

    const [countries] = await pool.query(
      `SELECT id, name, name AS country, name AS country_name, shortname, phonecode FROM countries WHERE status = 1 OR status IS NULL ORDER BY name ASC`
    );

    let routeSql = `SELECT id, transport_route, fare FROM trans_route_master WHERE school_id = ? AND status = 1`;
    const routeParams = [schoolId];
    if (branchId) {
      routeSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      routeParams.push(Number(branchId));
    }
    routeSql += ` ORDER BY transport_route ASC`;
    const [routes] = await pool.query(routeSql, routeParams);

    let vehicleSql = `SELECT id, vehicle_number FROM trans_vehicle_master WHERE school_id = ? AND status = 1`;
    const vehicleParams = [schoolId];
    if (branchId) {
      vehicleSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      vehicleParams.push(Number(branchId));
    }
    vehicleSql += ` ORDER BY vehicle_number ASC`;
    const [vehicles] = await pool.query(vehicleSql, vehicleParams);

    let hostelSql = `SELECT id, hostel_name, hostel_fee FROM hostel_name_master WHERE school_id = ? AND status = 1`;
    const hostelParams = [schoolId];
    if (branchId) {
      hostelSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      hostelParams.push(Number(branchId));
    }
    hostelSql += ` ORDER BY hostel_name ASC`;
    const [hostels] = await pool.query(hostelSql, hostelParams);

    let docSql = `SELECT id, document_type_name FROM document_type_master WHERE school_id = ? AND status = 1`;
    const docParams = [schoolId];
    if (branchId) {
      docSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      docParams.push(Number(branchId));
    }
    docSql += ` ORDER BY document_type_name ASC`;
    const [documentTypes] = await pool.query(docSql, docParams);

    const [bloodGroups] = await pool.query(
      `SELECT id, blood_group, blood_group AS name FROM blood_group_master ORDER BY id ASC`
    );

    const [genders] = await pool.query(
      `SELECT id, gender, gender AS name FROM gender_master ORDER BY id ASC`
    );

    return {
      roles: roles || [],
      countries: countries || [],
      routes: routes || [],
      vehicles: vehicles || [],
      hostels: hostels || [],
      documentTypes: documentTypes || [],
      bloodGroups: bloodGroups || [],
      genders: genders || [],
    };
  }

  static async getStates(countryId) {
    const cId = Number(countryId);
    if (!cId || isNaN(cId) || cId <= 0) return [];
    const [rows] = await pool.query(
      `SELECT id_state AS id, state AS name, country_id
       FROM states
       WHERE country_id = ? AND (is_active = 1 OR is_active IS NULL)
       ORDER BY state ASC`,
      [cId]
    );
    return rows || [];
  }

  static async getCities(stateId) {
    const sId = Number(stateId);
    if (!sId || isNaN(sId) || sId <= 0) return [];
    const [rows] = await pool.query(
      `SELECT id, name, state_id
       FROM cities
       WHERE state_id = ?
       ORDER BY name ASC`,
      [sId]
    );
    return rows || [];
  }

  static async getRooms(hostelId, schoolId, branchId = null) {
    let sql = `SELECT id, room_number, hostel_id FROM hostel_room_master WHERE hostel_id = ? AND school_id = ? AND status = 1`;
    const params = [hostelId, schoolId];
    if (branchId) {
      sql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      params.push(Number(branchId));
    }
    sql += ` ORDER BY room_number ASC`;
    const [rows] = await pool.query(sql, params);
    return rows || [];
  }
}

module.exports = StaffModel;
