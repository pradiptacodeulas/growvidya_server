const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');
const StaffModel = require('./staff.model');

class BranchModel {
  /**
   * Initialize table and ensure core tables have branch_id column and default main branch
   */
  static async initTable() {
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS branch_master (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL DEFAULT 1,
          branch_name VARCHAR(255) NOT NULL,
          branch_code VARCHAR(50) NOT NULL,
          head_user_id INT(11) DEFAULT NULL,
          address TEXT DEFAULT NULL,
          country_id INT(11) DEFAULT NULL,
          state_id INT(11) DEFAULT NULL,
          city_id INT(11) DEFAULT NULL,
          pincode VARCHAR(20) DEFAULT NULL,
          phone VARCHAR(50) DEFAULT NULL,
          email VARCHAR(100) DEFAULT NULL,
          principal_name VARCHAR(150) DEFAULT NULL,
          is_main_branch TINYINT(1) NOT NULL DEFAULT 0,
          status INT(11) NOT NULL DEFAULT 1 COMMENT '1 = Active, 2 = Inactive, 4 = Deleted',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_branch_school (school_id, status),
          INDEX idx_branch_code (school_id, branch_code),
          INDEX idx_branch_head (head_user_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
      `);

      // Ensure branch_master has head_user_id column
      try {
        const [bCols] = await pool.query(`SHOW COLUMNS FROM \`branch_master\``);
        const bColNames = bCols.map((c) => c.Field);
        if (!bColNames.includes('head_user_id')) {
          await pool.query(
            `ALTER TABLE \`branch_master\` ADD COLUMN head_user_id INT(11) NULL DEFAULT NULL AFTER branch_code, ADD INDEX idx_branch_head (head_user_id)`
          );
        }
      } catch (headErr) {}

      // Ensure core tables have branch_id column if missing
      const tablesToScope = [
        'student_master',
        'teacher_master',
        'staff_master',
        'class_master',
        'section_master',
        'user_master',
        'message',
        'fee_invoices',
        'fee_payments',
        'fee_structures',
        'fee_components',
        'student_attendance',
        'teacher_attendance',
        'user_master_attendance',
        'leaves',
        'notice',
        'student_activity',
        'student_certificate',
        'trans_route_master',
        'bus_master',
        'hostel_name_master',
        'hostel_room_master',
        'exam_schedule',
        'beneficiary_master',
        'employee_salary',
        'routine',
        'syllabus',
        'assignments',
        'study_materials',
        'student_transport',
        'inv_stores',
        'inv_stock_balances',
        'inv_stock_batches',
        'inv_asset_serials',
        'inv_requisitions',
        'inv_purchase_orders',
        'inv_grn',
        'inv_issues',
        'inv_returns',
        'inv_stock_audits',
        'inv_stock_ledger',
        'lib_libraries',
        'lib_racks_shelves',
        'lib_acquisitions',
        'lib_book_copies',
        'lib_members',
        'lib_circulations',
        'lib_reservations',
        'lib_fines',
        'lib_stock_verifications',
      ];

      for (const tableName of tablesToScope) {
        try {
          const [cols] = await pool.query(`SHOW COLUMNS FROM \`${tableName}\``);
          const colNames = cols.map((c) => c.Field);

          if (!colNames.includes('branch_id')) {
            await pool.query(
              `ALTER TABLE \`${tableName}\` ADD COLUMN branch_id INT(11) NULL DEFAULT NULL AFTER school_id`
            );
            // Add index
            await pool.query(
              `ALTER TABLE \`${tableName}\` ADD INDEX idx_${tableName}_branch (school_id, branch_id)`
            );
          }

          // Backfill NULL branch_id to default main branch for that school
          await pool.query(`
            UPDATE \`${tableName}\` t
            INNER JOIN branch_master b ON t.school_id = b.school_id AND b.is_main_branch = 1
            SET t.branch_id = b.id
            WHERE t.branch_id IS NULL OR t.branch_id = 0
          `);
        } catch (colErr) {
          // Table might not exist in all installations
        }
      }

      // Ensure shared master / config tables have branch_id column (allowing NULL for school-wide defaults)
      const sharedMasterTables = [
        'shift_master',
        'period_master',
        'house_master',
        'days_master',
        'event',
        'holiday',
        'operator_master',
        'certificate_template',
        'certificate_category',
        'settings_salary_date',
        'inv_tenant_settings',
        'inv_item_types',
        'inv_store_types',
        'inv_categories',
        'inv_units',
        'inv_items',
        'inv_suppliers',
        'inv_kit_bundles',
        'lib_member_policies',
        'lib_categories',
        'lib_authors',
        'lib_publishers',
        'lib_tags',
        'lib_books',
        'lib_vendors',
      ];

      for (const tableName of sharedMasterTables) {
        try {
          const [cols] = await pool.query(`SHOW COLUMNS FROM \`${tableName}\``);
          const colNames = cols.map((c) => c.Field);

          if (!colNames.includes('branch_id')) {
            await pool.query(
              `ALTER TABLE \`${tableName}\` ADD COLUMN branch_id INT(11) NULL DEFAULT NULL AFTER school_id`
            );
            await pool.query(
              `ALTER TABLE \`${tableName}\` ADD INDEX idx_${tableName}_branch (school_id, branch_id)`
            );
          }
        } catch (masterErr) {
          // Table might not exist in all installations
        }
      }

      // Synchronize attendance and invoice records to their respective student's/teacher's branch
      try {
        await pool.query(`
          UPDATE student_attendance sa
          INNER JOIN student_master sm ON sa.student_id = sm.id
          SET sa.branch_id = sm.branch_id
          WHERE sm.branch_id IS NOT NULL AND sa.branch_id != sm.branch_id
        `);
      } catch (syncErr) {}

      try {
        await pool.query(`
          UPDATE fee_invoices fi
          INNER JOIN student_master sm ON fi.student_id = sm.id
          SET fi.branch_id = sm.branch_id
          WHERE sm.branch_id IS NOT NULL AND (fi.branch_id IS NULL OR fi.branch_id != sm.branch_id)
        `);
      } catch (syncErr) {}

      try {
        await pool.query(`
          UPDATE teacher_attendance ta
          INNER JOIN teacher_master tm ON ta.teacher_id = tm.id
          SET ta.branch_id = tm.branch_id
          WHERE tm.branch_id IS NOT NULL AND ta.branch_id != tm.branch_id
        `);
      } catch (syncErr) {}

      // Synchronize main branches missing head_user_id with the school's superadmin user
      try {
        await pool.query(`
          UPDATE branch_master bm
          INNER JOIN user_master um ON um.school_id = bm.school_id AND um.admin_type = 1
          SET bm.head_user_id = um.id, bm.updated_at = NOW()
          WHERE bm.is_main_branch = 1 AND bm.head_user_id IS NULL
        `);
      } catch (headSyncErr) {}

      // Synchronize any user records having mismatched/cross-school branch_id to their school's main branch
      try {
        await pool.query(`
          UPDATE user_master u
          LEFT JOIN branch_master bm ON u.branch_id = bm.id
          JOIN (
            SELECT school_id, id AS main_branch_id
            FROM branch_master
            WHERE is_main_branch = 1
          ) mb ON mb.school_id = u.school_id
          SET u.branch_id = mb.main_branch_id
          WHERE u.branch_id IS NOT NULL AND (bm.school_id IS NULL OR bm.school_id != u.school_id)
        `);
      } catch (userBranchSyncErr) {}
    } catch (err) {
      console.error('[BranchModel] Error initializing branch_master schema:', err.message);
    }
  }

  /**
   * Get all branches for a school
   */
  static async getAllBranches({ school_id, branch_id = null, status = null }) {
    const parsedSchoolId = Number(school_id);
    if (!parsedSchoolId) {
      throw new Error('Valid school_id is required.');
    }

    let sql = `
      SELECT 
        b.id,
        b.school_id,
        b.branch_name,
        b.branch_code,
        b.head_user_id,
        u.admin_type AS head_admin_type,
        NULLIF(TRIM(CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, ''))), '') AS head_name,
        u.email AS head_email,
        u.phone AS head_phone,
        u.picture AS head_picture,
        u.gender AS head_gender,
        CASE 
          WHEN u.admin_type = 1 THEN 'Super Admin'
          ELSE r.role_name 
        END AS head_role,
        COALESCE(NULLIF(TRIM(CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, ''))), ''), b.principal_name) AS principal_name,
        b.address,
        b.country_id,
        b.state_id,
        b.city_id,
        co.name AS country,
        s.state AS state,
        ct.name AS city,
        b.pincode,
        b.phone,
        b.email,
        b.is_main_branch,
        b.status,
        b.latitude,
        b.longitude,
        b.geo_address,
        b.attendance_radius_m,
        b.gps_max_accuracy_m,
        b.late_after,
        b.staff_late_after,
        b.working_days,
        b.geo_attendance_enabled,
        b.created_at,
        b.updated_at
      FROM branch_master b
      LEFT JOIN user_master u ON b.head_user_id = u.id AND u.school_id = b.school_id AND u.status != 4
      LEFT JOIN role_master r ON u.role = r.id
      LEFT JOIN countries co ON b.country_id = co.id
      LEFT JOIN states s ON b.state_id = s.id_state
      LEFT JOIN cities ct ON b.city_id = ct.id
      WHERE b.school_id = ?
    `;

    const params = [parsedSchoolId];

    if (branch_id !== null && branch_id !== undefined && Number(branch_id) > 0) {
      sql += ` AND b.id = ?`;
      params.push(Number(branch_id));
    }

    if (status !== null && status !== undefined && status !== '') {
      sql += ` AND b.status = ?`;
      params.push(Number(status));
    } else {
      sql += ` AND b.status IN (1, 2)`;
    }

    sql += ` ORDER BY b.is_main_branch DESC, b.branch_name ASC`;

    const [rows] = await pool.query(sql, params);
    return rows;
  }

  /**
   * Get single branch by ID
   */
  static async getBranchById(id, school_id) {
    const parsedSchoolId = Number(school_id);
    if (!parsedSchoolId) {
      throw new Error('Valid school_id is required.');
    }

    const sql = `
      SELECT 
        b.id,
        b.school_id,
        b.branch_name,
        b.branch_code,
        b.head_user_id,
        u.admin_type AS head_admin_type,
        NULLIF(TRIM(CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, ''))), '') AS head_name,
        u.email AS head_email,
        u.phone AS head_phone,
        u.picture AS head_picture,
        u.gender AS head_gender,
        CASE 
          WHEN u.admin_type = 1 THEN 'Super Admin'
          ELSE r.role_name 
        END AS head_role,
        COALESCE(NULLIF(TRIM(CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, ''))), ''), b.principal_name) AS principal_name,
        b.address,
        b.country_id,
        b.state_id,
        b.city_id,
        co.name AS country,
        s.state AS state,
        ct.name AS city,
        b.pincode,
        b.phone,
        b.email,
        b.is_main_branch,
        b.status,
        b.latitude,
        b.longitude,
        b.geo_address,
        b.attendance_radius_m,
        b.gps_max_accuracy_m,
        b.late_after,
        b.staff_late_after,
        b.working_days,
        b.geo_attendance_enabled,
        b.created_at,
        b.updated_at
      FROM branch_master b
      LEFT JOIN user_master u ON b.head_user_id = u.id AND u.school_id = b.school_id AND u.status != 4
      LEFT JOIN role_master r ON u.role = r.id
      LEFT JOIN countries co ON b.country_id = co.id
      LEFT JOIN states s ON b.state_id = s.id_state
      LEFT JOIN cities ct ON b.city_id = ct.id
      WHERE b.id = ? AND b.school_id = ?
      LIMIT 1
    `;
    const [rows] = await pool.query(sql, [Number(id), parsedSchoolId]);
    return rows[0] || null;
  }

  /**
   * Verify that a candidate branch head user belongs to this school, is active,
   * and (for non-SuperAdmin staff) is not already heading another active branch.
   * Must be called inside an active InnoDB transaction.
   */
  static async _assertHeadUserAvailable(conn, schoolId, headUserId, excludeBranchId = null) {
    const parsedSchoolId = Number(schoolId);
    const parsedHeadUserId = Number(headUserId);
    const parsedExcludeBranchId = excludeBranchId ? Number(excludeBranchId) : null;

    const [uRows] = await conn.query(
      `SELECT id, admin_type, first_name, last_name, phone, email, branch_id
       FROM user_master
       WHERE id = ? AND school_id = ? AND status = 1
       LIMIT 1 FOR UPDATE`,
      [parsedHeadUserId, parsedSchoolId]
    );
    if (!uRows || uRows.length === 0) {
      const err = new Error('Selected branch head user does not belong to this school or is inactive.');
      err.statusCode = 400;
      throw err;
    }

    const user = uRows[0];
    const fullName = `${user.first_name || ''} ${user.last_name || ''}`.trim() || `User #${user.id}`;

    if (Number(user.admin_type) !== 1) {
      let conflictSql = `
        SELECT id, branch_name
        FROM branch_master
        WHERE school_id = ? AND head_user_id = ? AND status IN (1, 2)
      `;
      const conflictParams = [parsedSchoolId, parsedHeadUserId];
      if (parsedExcludeBranchId) {
        conflictSql += ` AND id != ?`;
        conflictParams.push(parsedExcludeBranchId);
      }
      conflictSql += ` LIMIT 1 FOR UPDATE`;

      const [conflictRows] = await conn.query(conflictSql, conflictParams);
      if (conflictRows && conflictRows.length > 0) {
        const err = new Error(
          `${fullName} is already assigned as Campus Head of ${conflictRows[0].branch_name}. Unassign them from that campus first.`
        );
        err.statusCode = 400;
        throw err;
      }
    }

    return {
      id: Number(user.id),
      admin_type: user.admin_type,
      full_name: fullName,
      phone: user.phone || null,
      email: user.email || null,
      branch_id: user.branch_id ? Number(user.branch_id) : null,
    };
  }

  /**
   * When a non-SuperAdmin branch head is unassigned or replaced and is not heading
   * any other active branch, move them (and their child records) back to the school's Main Campus.
   * Must be called inside an active InnoDB transaction after branch_master is updated.
   */
  static async _releaseHeadUserToMainCampus(conn, schoolId, previousHeadId, excludeBranchId = null) {
    const parsedSchoolId = Number(schoolId);
    const parsedPrevHeadId = Number(previousHeadId);
    const parsedExcludeBranchId = excludeBranchId ? Number(excludeBranchId) : null;
    if (!parsedSchoolId || !parsedPrevHeadId) return;

    const [prevUserRows] = await conn.query(
      `SELECT id, admin_type
       FROM user_master
       WHERE id = ? AND school_id = ? AND status != 4
       LIMIT 1 FOR UPDATE`,
      [parsedPrevHeadId, parsedSchoolId]
    );
    if (!prevUserRows || prevUserRows.length === 0) return;
    if (Number(prevUserRows[0].admin_type) === 1) return;

    let otherHeadSql = `
      SELECT id
      FROM branch_master
      WHERE school_id = ? AND head_user_id = ? AND status IN (1, 2)
    `;
    const otherHeadParams = [parsedSchoolId, parsedPrevHeadId];
    if (parsedExcludeBranchId) {
      otherHeadSql += ` AND id != ?`;
      otherHeadParams.push(parsedExcludeBranchId);
    }
    otherHeadSql += ` LIMIT 1 FOR UPDATE`;

    const [otherHeadRows] = await conn.query(otherHeadSql, otherHeadParams);
    if (otherHeadRows && otherHeadRows.length > 0) return;

    const [mainRows] = await conn.query(
      `SELECT id
       FROM branch_master
       WHERE school_id = ? AND is_main_branch = 1 AND status IN (1, 2)
       LIMIT 1`,
      [parsedSchoolId]
    );
    const mainBranchId = mainRows && mainRows[0]?.id ? Number(mainRows[0].id) : null;
    if (!mainBranchId) return;

    await conn.query(
      `UPDATE user_master
       SET branch_id = ?
       WHERE id = ? AND school_id = ? AND (admin_type IS NULL OR admin_type != 1)`,
      [mainBranchId, parsedPrevHeadId, parsedSchoolId]
    );
    await StaffModel.syncStaffBranchRecords(conn, parsedSchoolId, parsedPrevHeadId, mainBranchId);
  }

  /**
   * Create a new branch
   */
  static async createBranch({
    school_id,
    branch_name,
    branch_code,
    head_user_id = null,
    address = null,
    country_id = null,
    state_id = null,
    city_id = null,
    pincode = null,
    phone = null,
    email = null,
    principal_name = null,
    is_main_branch = 0,
    status = 1,
  }) {
    const parsedSchoolId = Number(school_id);
    if (!parsedSchoolId) {
      throw new Error('Valid school_id is required.');
    }

    const resolvedHeadUserId = head_user_id ? Number(head_user_id) : null;
    let resolvedPrincipalName = principal_name && String(principal_name).trim() ? String(principal_name).trim() : null;
    let resolvedPhone = phone || null;
    let resolvedEmail = email || null;

    const conn = await pool.getConnection();
    let insertedBranchId = null;
    try {
      await conn.beginTransaction();

      let validatedHeadUser = null;
      if (resolvedHeadUserId) {
        validatedHeadUser = await BranchModel._assertHeadUserAvailable(
          conn,
          parsedSchoolId,
          resolvedHeadUserId,
          null
        );
        if (!resolvedPrincipalName && validatedHeadUser.full_name) {
          resolvedPrincipalName = validatedHeadUser.full_name;
        }
        if (!resolvedPhone && validatedHeadUser.phone) {
          resolvedPhone = validatedHeadUser.phone;
        }
        if (!resolvedEmail && validatedHeadUser.email) {
          resolvedEmail = validatedHeadUser.email;
        }
      }

      // If setting as main branch, reset other branches
      if (Number(is_main_branch) === 1) {
        await conn.execute(
          `UPDATE branch_master SET is_main_branch = 0 WHERE school_id = ?`,
          [parsedSchoolId]
        );
      }

      const sql = `
        INSERT INTO branch_master (
          school_id, branch_name, branch_code, head_user_id, address, country_id, state_id, city_id,
          pincode, phone, email, principal_name, is_main_branch, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;

      const [result] = await conn.execute(sql, [
        parsedSchoolId,
        String(branch_name).trim(),
        String(branch_code).trim().toUpperCase(),
        resolvedHeadUserId,
        address || null,
        country_id !== undefined && country_id !== null && country_id !== '' ? Number(country_id) : null,
        state_id !== undefined && state_id !== null && state_id !== '' ? Number(state_id) : null,
        city_id !== undefined && city_id !== null && city_id !== '' ? Number(city_id) : null,
        pincode || null,
        resolvedPhone,
        resolvedEmail,
        resolvedPrincipalName,
        Number(is_main_branch) === 1 ? 1 : 0,
        status !== undefined ? Number(status) : 1,
      ]);
      insertedBranchId = result.insertId;

      // Link non-SuperAdmin head user and their child records to this branch atomically
      if (resolvedHeadUserId && validatedHeadUser && Number(validatedHeadUser.admin_type) !== 1) {
        await conn.query(
          `UPDATE user_master
           SET branch_id = ?
           WHERE id = ? AND school_id = ? AND (admin_type IS NULL OR admin_type != 1)`,
          [insertedBranchId, resolvedHeadUserId, parsedSchoolId]
        );
        await StaffModel.syncStaffBranchRecords(conn, parsedSchoolId, resolvedHeadUserId, insertedBranchId);
      }

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    // Seed default per-branch Inventory governance settings for the newly created branch
    try {
      const InventorySettingModel = require('./inventorySetting.model');
      await InventorySettingModel.ensureTenantDefaults(parsedSchoolId, insertedBranchId);
    } catch (invSeedErr) {
      console.error('[BranchModel] Error seeding branch inventory settings:', invSeedErr.message);
    }

    DataScope.invalidateMainBranchCache(parsedSchoolId);

    return {
      id: insertedBranchId,
      school_id: parsedSchoolId,
      branch_name,
      branch_code: String(branch_code).trim().toUpperCase(),
      head_user_id: resolvedHeadUserId,
      country_id: country_id ? Number(country_id) : null,
      state_id: state_id ? Number(state_id) : null,
      city_id: city_id ? Number(city_id) : null,
      is_main_branch: Number(is_main_branch) === 1 ? 1 : 0,
      status: status !== undefined ? Number(status) : 1,
    };
  }

  /**
   * Update an existing branch
   */
  static async updateBranch(id, school_id, data = {}) {
    const parsedSchoolId = Number(school_id);
    const parsedBranchId = Number(id);
    if (!parsedSchoolId || !parsedBranchId) {
      throw new Error('Valid school_id and branch id are required.');
    }

    const {
      branch_name,
      branch_code,
      head_user_id,
      address,
      country_id,
      state_id,
      city_id,
      pincode,
      phone,
      email,
      principal_name,
      is_main_branch,
      status,
    } = data;

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [existingRows] = await conn.query(
        `SELECT id, school_id, head_user_id, principal_name, is_main_branch, status
         FROM branch_master
         WHERE id = ? AND school_id = ?
         LIMIT 1 FOR UPDATE`,
        [parsedBranchId, parsedSchoolId]
      );
      if (!existingRows || existingRows.length === 0) {
        await conn.rollback();
        return false;
      }
      const existing = existingRows[0];
      const previousHeadId = existing.head_user_id ? Number(existing.head_user_id) : null;
      const previousStatus = Number(existing.status);

      // If setting as main branch, demote all others for this school
      if (Number(is_main_branch) === 1) {
        await conn.execute(
          `UPDATE branch_master SET is_main_branch = 0 WHERE school_id = ? AND id != ?`,
          [parsedSchoolId, parsedBranchId]
        );
      }

      const updates = [];
      const params = [];

      if (branch_name !== undefined) {
        updates.push('branch_name = ?');
        params.push(String(branch_name).trim());
      }
      if (branch_code !== undefined) {
        updates.push('branch_code = ?');
        params.push(String(branch_code).trim().toUpperCase());
      }

      let validatedHeadUser = null;
      let resolvedHead = undefined;
      let clearedStaleHeadOnRestore = false;

      if (head_user_id !== undefined) {
        resolvedHead = head_user_id ? Number(head_user_id) : null;
        if (resolvedHead) {
          validatedHeadUser = await BranchModel._assertHeadUserAvailable(
            conn,
            parsedSchoolId,
            resolvedHead,
            parsedBranchId
          );
        }
        updates.push('head_user_id = ?');
        params.push(resolvedHead);
      } else if (
        previousStatus === 4 &&
        status !== undefined &&
        [1, 2].includes(Number(status)) &&
        previousHeadId
      ) {
        // On branch restore without an explicit new head_user_id: prevent duplicate leadership
        // if existing.head_user_id is inactive/deleted or now heading another active branch
        const [prevUserRows] = await conn.query(
          `SELECT id, admin_type, status
           FROM user_master
           WHERE id = ? AND school_id = ?
           LIMIT 1 FOR UPDATE`,
          [previousHeadId, parsedSchoolId]
        );
        const prevUser = prevUserRows?.[0] || null;
        let mustClearHead = !prevUser || Number(prevUser.status) !== 1;
        if (!mustClearHead && Number(prevUser.admin_type) !== 1) {
          const [conflictRows] = await conn.query(
            `SELECT id
             FROM branch_master
             WHERE school_id = ? AND head_user_id = ? AND id != ? AND status IN (1, 2)
             LIMIT 1 FOR UPDATE`,
            [parsedSchoolId, previousHeadId, parsedBranchId]
          );
          if (conflictRows && conflictRows.length > 0) {
            mustClearHead = true;
          }
        }
        if (mustClearHead) {
          updates.push('head_user_id = NULL');
          clearedStaleHeadOnRestore = true;
        }
      }

      if (address !== undefined) {
        updates.push('address = ?');
        params.push(address || null);
      }
      if (country_id !== undefined) {
        updates.push('country_id = ?');
        params.push(country_id ? Number(country_id) : null);
      }
      if (state_id !== undefined) {
        updates.push('state_id = ?');
        params.push(state_id ? Number(state_id) : null);
      }
      if (city_id !== undefined) {
        updates.push('city_id = ?');
        params.push(city_id ? Number(city_id) : null);
      }
      if (pincode !== undefined) {
        updates.push('pincode = ?');
        params.push(pincode || null);
      }
      if (phone !== undefined) {
        updates.push('phone = ?');
        params.push(phone || null);
      }
      if (email !== undefined) {
        updates.push('email = ?');
        params.push(email || null);
      }

      if (principal_name !== undefined) {
        const trimmedPrincipal =
          principal_name && String(principal_name).trim() ? String(principal_name).trim() : null;
        if (resolvedHead && !trimmedPrincipal && validatedHeadUser?.full_name) {
          updates.push('principal_name = ?');
          params.push(validatedHeadUser.full_name);
        } else {
          updates.push('principal_name = ?');
          params.push(trimmedPrincipal);
        }
      } else if (resolvedHead && validatedHeadUser?.full_name) {
        updates.push('principal_name = ?');
        params.push(validatedHeadUser.full_name);
      } else if ((head_user_id !== undefined && resolvedHead === null) || clearedStaleHeadOnRestore) {
        updates.push('principal_name = NULL');
      }

      if (is_main_branch !== undefined) {
        updates.push('is_main_branch = ?');
        params.push(Number(is_main_branch) === 1 ? 1 : 0);
      }
      if (status !== undefined) {
        updates.push('status = ?');
        params.push(Number(status));
      }

      if (updates.length === 0) {
        await conn.commit();
        return true;
      }

      const sql = `UPDATE branch_master SET ${updates.join(', ')} WHERE id = ? AND school_id = ?`;
      params.push(parsedBranchId, parsedSchoolId);

      const [result] = await conn.execute(sql, params);

      // Atomically sync user branch assignments inside the same transaction
      if (head_user_id !== undefined) {
        if (resolvedHead && validatedHeadUser && Number(validatedHeadUser.admin_type) !== 1) {
          await conn.query(
            `UPDATE user_master
             SET branch_id = ?
             WHERE id = ? AND school_id = ? AND (admin_type IS NULL OR admin_type != 1)`,
            [parsedBranchId, resolvedHead, parsedSchoolId]
          );
          await StaffModel.syncStaffBranchRecords(conn, parsedSchoolId, resolvedHead, parsedBranchId);
        }

        if (previousHeadId && previousHeadId !== resolvedHead) {
          await BranchModel._releaseHeadUserToMainCampus(
            conn,
            parsedSchoolId,
            previousHeadId,
            parsedBranchId
          );
        }
      }

      await conn.commit();
      DataScope.invalidateMainBranchCache(parsedSchoolId);
      return result.affectedRows > 0;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Update branch attendance location (geofence) settings.
   * `geo` must be pre-validated via utils/branchLocation.util normalizeBranchLocation().
   */
  static async updateAttendanceLocation(id, school_id, geo) {
    const parsedSchoolId = Number(school_id);
    if (!parsedSchoolId) {
      throw new Error('Valid school_id is required.');
    }
    const [result] = await pool.execute(
      `UPDATE branch_master SET
         latitude = ?, longitude = ?, geo_address = ?, attendance_radius_m = ?,
         gps_max_accuracy_m = ?, late_after = ?, staff_late_after = ?, working_days = ?, geo_attendance_enabled = ?
       WHERE id = ? AND school_id = ?`,
      [
        geo.latitude,
        geo.longitude,
        geo.geo_address,
        geo.attendance_radius_m,
        geo.gps_max_accuracy_m,
        geo.late_after,
        geo.staff_late_after,
        geo.working_days,
        geo.geo_attendance_enabled,
        Number(id),
        parsedSchoolId,
      ]
    );
    return result.affectedRows > 0;
  }

  /**
   * Get active staff users who can be assigned as branch heads
   */
  static async getBranchHeadCandidates(school_id) {
    const parsedSchoolId = Number(school_id);
    if (!parsedSchoolId) {
      throw new Error('Valid school_id is required.');
    }

    const sql = `
      SELECT 
        u.id,
        u.school_id,
        u.branch_id,
        bm.branch_name,
        hb.id AS heading_branch_id,
        hb.branch_name AS heading_branch_name,
        u.first_name,
        u.last_name,
        CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, '')) AS full_name,
        u.email,
        u.phone,
        u.phone AS head_phone,
        u.picture,
        u.gender,
        u.admin_type,
        r.role_name
      FROM user_master u
      LEFT JOIN branch_master bm ON u.branch_id = bm.id
      LEFT JOIN (
        SELECT head_user_id, MIN(id) AS heading_branch_id
        FROM branch_master
        WHERE school_id = ? AND status IN (1, 2) AND head_user_id IS NOT NULL
        GROUP BY head_user_id
      ) hbm ON hbm.head_user_id = u.id
      LEFT JOIN branch_master hb ON hb.id = hbm.heading_branch_id AND hb.school_id = u.school_id AND hb.status IN (1, 2)
      LEFT JOIN role_master r ON u.role = r.id
      WHERE u.school_id = ? 
        AND u.status = 1 
        AND (u.admin_type IS NULL OR u.admin_type != 1)
      ORDER BY u.first_name ASC, u.last_name ASC
    `;
    const [rows] = await pool.query(sql, [parsedSchoolId, parsedSchoolId]);
    return rows;
  }

  /**
   * Set a branch as the main campus
   */
  static async setMainBranch(id, school_id) {
    const parsedSchoolId = Number(school_id);
    const parsedId = Number(id);
    if (!parsedSchoolId || !parsedId) {
      throw new Error('Valid school_id and branch id are required.');
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [targetRows] = await conn.query(
        'SELECT id FROM branch_master WHERE id = ? AND school_id = ? AND status IN (1, 2) LIMIT 1',
        [parsedId, parsedSchoolId]
      );
      if (!targetRows || targetRows.length === 0) {
        await conn.rollback();
        return false;
      }

      await conn.execute(`UPDATE branch_master SET is_main_branch = 0 WHERE school_id = ?`, [
        parsedSchoolId,
      ]);
      const [result] = await conn.execute(
        `UPDATE branch_master SET is_main_branch = 1 WHERE id = ? AND school_id = ? AND status IN (1, 2)`,
        [parsedId, parsedSchoolId]
      );
      await conn.commit();
      DataScope.invalidateMainBranchCache(parsedSchoolId);
      return result.affectedRows > 0;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Soft delete a branch and all associated students, teachers, staff, classes, and campus records (sets status = 4)
   * Executed only after Super Admin password + 6-digit OTP verification.
   */
  static async deleteBranch(id, school_id) {
    const parsedId = Number(id);
    const parsedSchoolId = Number(school_id);
    if (!parsedSchoolId) {
      throw new Error('Valid school_id is required.');
    }

    const branch = await BranchModel.getBranchById(parsedId, parsedSchoolId);
    if (!branch || Number(branch.status) === 4) {
      throw new Error('Branch not found.');
    }
    if (Number(branch.is_main_branch) === 1) {
      throw new Error('Cannot delete the primary/main campus. Please assign another main campus first.');
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // Find the school's main branch so any Super Admin (admin_type = 1) pointing to this branch is safely re-linked
      const [mainRows] = await conn.query(
        'SELECT id FROM branch_master WHERE school_id = ? AND id != ? AND status IN (1, 2) ORDER BY is_main_branch DESC, id ASC LIMIT 1',
        [parsedSchoolId, parsedId]
      );
      const mainBranchId = mainRows[0]?.id || null;

      if (mainBranchId) {
        await conn.query(
          'UPDATE user_master SET branch_id = ? WHERE school_id = ? AND branch_id = ? AND admin_type = 1',
          [mainBranchId, parsedSchoolId, parsedId]
        );
      }

      // Capture affected staff IDs before soft-deleting so their sessions can be revoked after commit
      const [branchStaffRows] = await conn.query(
        'SELECT id FROM user_master WHERE school_id = ? AND branch_id = ? AND (admin_type IS NULL OR admin_type != 1) AND status != 4',
        [parsedSchoolId, parsedId]
      );

      // Soft-delete (status = 4) all non-SuperAdmin staff users belonging to this branch
      await conn.query(
        'UPDATE user_master SET status = 4 WHERE school_id = ? AND branch_id = ? AND (admin_type IS NULL OR admin_type != 1) AND status != 4',
        [parsedSchoolId, parsedId]
      );

      // Soft-delete (status = 4) all branch-scoped entities that carry a status column
      const cascadeTables = [
        'student_master',
        'parent_info',
        'student_to_parent',
        'student_address',
        'student_document',
        'student_medical_history',
        'student_hostel',
        'student_fee_allocations',
        'teacher_master',
        'teacher_class_assign',
        'teacher_document',
        'user_document',
        'staff_master',
        'academic_year_master',
        'class_master',
        'section_master',
        'subject_master',
        'fee_invoices',
        'fee_payments',
        'fee_structures',
        'fee_components',
        'student_attendance',
        'teacher_attendance',
        'user_master_attendance',
        'leaves',
        'notice',
        'student_activity',
        'student_certificate',
        'trans_route_master',
        'bus_master',
        'hostel_name_master',
        'hostel_room_master',
        'exam_schedule',
        'exam_result',
        'beneficiary_master',
        'employee_salary',
        'routine',
        'syllabus',
        'assignments',
        'study_materials',
        'student_transport',
        'student_siblings',
        'shift_master',
        'period_master',
        'house_master',
        'days_master',
        'religion_master',
        'mother_tongue_master',
        'student_category_master',
        'event',
        'holiday',
        'operator_master',
        'certificate_template',
        'certificate_category',
        'certificate_border_master',
        'inv_tenant_settings',
        'inv_item_types',
        'inv_store_types',
        'inv_categories',
        'inv_units',
        'inv_stores',
        'inv_items',
        'inv_suppliers',
        'inv_kit_bundles',
        'inv_stock_balances',
        'inv_stock_batches',
        'inv_asset_serials',
        'inv_requisitions',
        'inv_purchase_orders',
        'inv_grn',
        'inv_issues',
        'inv_returns',
        'inv_stock_audits',
        'lib_member_policies',
        'lib_libraries',
        'lib_racks_shelves',
        'lib_categories',
        'lib_authors',
        'lib_publishers',
        'lib_tags',
        'lib_books',
        'lib_vendors',
        'lib_acquisitions',
        'lib_book_copies',
        'lib_members',
        'lib_circulations',
        'lib_reservations',
        'lib_fines',
        'lib_stock_verifications',
      ];

      for (const table of cascadeTables) {
        try {
          await conn.query(
            `UPDATE \`${table}\` SET status = 4 WHERE school_id = ? AND branch_id = ? AND status != 4`,
            [parsedSchoolId, parsedId]
          );
        } catch (_) {
          // Table may not exist or may not have a status column in all schemas
        }
      }

      // Finally mark the branch itself as soft-deleted (status = 4)
      const [result] = await conn.execute(
        'UPDATE branch_master SET status = 4 WHERE id = ? AND school_id = ?',
        [parsedId, parsedSchoolId]
      );

      await conn.commit();
      DataScope.invalidateMainBranchCache(parsedSchoolId);

      // Revoke sessions & refresh tokens for soft-deleted branch staff immediately
      if (branchStaffRows && branchStaffRows.length > 0) {
        try {
          const SessionRevocationService = require('../services/sessionRevocation.service');
          const RefreshTokenModel = require('./refreshToken.model');
          for (const staffRow of branchStaffRows) {
            SessionRevocationService.revokeActor('AdminPortal', staffRow.id);
            await RefreshTokenModel.revokeAllForActor('AdminPortal', staffRow.id).catch(() => {});
          }
        } catch (revErr) {
          console.error('[BranchModel.deleteBranch] Error revoking branch staff sessions:', revErr.message);
        }
      }

      // Purge deleted branch files from Backblaze B2 & file_storage_ledger so storage quota is reclaimed immediately
      try {
        const FileStorageLedgerModel = require('./fileStorageLedger.model');
        await FileStorageLedgerModel.purgeBranchFiles(parsedSchoolId, parsedId);
      } catch (purgeErr) {
        console.error('[BranchModel.deleteBranch] Error purging branch files:', purgeErr.message);
      }

      return result.affectedRows > 0;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Get branches summary with student, teacher, and class counts for dashboard/reporting
   */
  static async getBranchesSummary(school_id) {
    const parsedSchoolId = Number(school_id);
    if (!parsedSchoolId) {
      throw new Error('Valid school_id is required.');
    }

    const [branches] = await pool.query(
      `SELECT 
        b.id,
        b.branch_name,
        b.branch_code,
        b.head_user_id,
        u.admin_type AS head_admin_type,
        NULLIF(TRIM(CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, ''))), '') AS head_name,
        u.email AS head_email,
        u.phone AS head_phone,
        u.picture AS head_picture,
        u.gender AS head_gender,
        CASE 
          WHEN u.admin_type = 1 THEN 'Super Admin'
          ELSE r.role_name 
        END AS head_role,
        COALESCE(NULLIF(TRIM(CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, ''))), ''), b.principal_name) AS principal_name,
        b.address,
        b.country_id,
        b.state_id,
        b.city_id,
        co.name AS country,
        s.state AS state,
        ct.name AS city,
        b.pincode,
        b.phone,
        b.email,
        b.is_main_branch,
        b.status,
        b.latitude,
        b.longitude,
        b.geo_address,
        b.attendance_radius_m,
        b.gps_max_accuracy_m,
        b.late_after,
        b.staff_late_after,
        b.working_days,
        b.geo_attendance_enabled,
        b.created_at,
        COALESCE(st.student_count, 0) AS student_count,
        COALESCE(t.teacher_count, 0) AS teacher_count,
        COALESCE(c.class_count, 0) AS class_count
      FROM branch_master b
      LEFT JOIN user_master u ON b.head_user_id = u.id AND u.school_id = b.school_id AND u.status != 4
      LEFT JOIN role_master r ON u.role = r.id
      LEFT JOIN countries co ON b.country_id = co.id
      LEFT JOIN states s ON b.state_id = s.id_state
      LEFT JOIN cities ct ON b.city_id = ct.id
      LEFT JOIN (
        SELECT branch_id, COUNT(*) AS student_count 
        FROM student_master 
        WHERE school_id = ? AND status IN (1, 2)
        GROUP BY branch_id
      ) st ON b.id = st.branch_id
      LEFT JOIN (
        SELECT branch_id, COUNT(*) AS teacher_count 
        FROM teacher_master 
        WHERE school_id = ? AND status IN (1, 2)
        GROUP BY branch_id
      ) t ON b.id = t.branch_id
      LEFT JOIN (
        SELECT branch_id, COUNT(*) AS class_count 
        FROM class_master 
        WHERE school_id = ? AND status IN (1, 2)
        GROUP BY branch_id
      ) c ON b.id = c.branch_id
      WHERE b.school_id = ? AND b.status IN (1, 2)
      ORDER BY b.is_main_branch DESC, b.branch_name ASC`,
      [parsedSchoolId, parsedSchoolId, parsedSchoolId, parsedSchoolId]
    );

    return branches;
  }

  /**
   * Get all active countries from countries table
   */
  static async getCountries() {
    try {
      const [rows] = await pool.query(
        `SELECT id, name, name AS country_name, shortname AS country_code, phonecode AS phone_code 
         FROM countries 
         WHERE status = 1 OR status IS NULL 
         ORDER BY name ASC`
      );
      return rows;
    } catch (err) {
      console.error('[BranchModel.getCountries] Error:', err.message);
      return [];
    }
  }

  /**
   * Get states for a country from states table
   */
  static async getStates(countryId) {
    if (!countryId) return [];
    try {
      const sql = `
        SELECT s.id_state AS id, s.state, s.state AS name, s.country_id
        FROM states s
        WHERE (s.is_active = 1 OR s.is_active IS NULL)
          AND s.country_id = ?
        ORDER BY s.state ASC
      `;
      const [rows] = await pool.query(sql, [Number(countryId)]);
      return rows;
    } catch (err) {
      console.error('[BranchModel.getStates] Error:', err.message);
      return [];
    }
  }

  /**
   * Get cities for a state from cities table
   */
  static async getCities(stateId) {
    if (!stateId) return [];
    try {
      const sql = `
        SELECT id, name, name AS city, state_id
        FROM cities
        WHERE state_id = ?
        ORDER BY name ASC
      `;
      const [rows] = await pool.query(sql, [Number(stateId)]);
      return rows;
    } catch (err) {
      console.error('[BranchModel.getCities] Error:', err.message);
      return [];
    }
  }
}

module.exports = BranchModel;
