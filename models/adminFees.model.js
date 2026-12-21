const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');

class AdminFeesModel {
  static _academicKitsTableReady = false;

  static async ensureAcademicKitsTable(conn = pool) {
    if (this._academicKitsTableReady) return;
    await conn.query(`
      CREATE TABLE IF NOT EXISTS fee_structure_academic_kits (
        id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
        school_id INT(11) NOT NULL,
        branch_id INT(11) DEFAULT NULL,
        fee_structure_id INT(11) NOT NULL,
        kit_bundle_id INT(11) NOT NULL,
        amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_fs_kit (fee_structure_id, kit_bundle_id),
        KEY idx_fs_kit_school (school_id, fee_structure_id),
        KEY idx_fs_kit_bundle (kit_bundle_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    this._academicKitsTableReady = true;
  }

  static async _fetchAcademicKitsForStructures(structureIds, schoolId, conn = pool) {
    if (!Array.isArray(structureIds) || structureIds.length === 0) return {};
    await this.ensureAcademicKitsTable(conn);

    const [kitRows] = await conn.query(
      `SELECT
         fsak.id,
         fsak.fee_structure_id,
         fsak.kit_bundle_id,
         fsak.amount,
         kb.bundle_code,
         kb.bundle_name,
         kb.academic_year_id,
         kb.class_id,
         kb.applicable_gender_id,
         kb.branch_id,
         kb.description,
         kb.status,
         cm.class_name,
         ay.academic_year,
         gm.gender AS applicable_gender_name
       FROM fee_structure_academic_kits fsak
       INNER JOIN inv_kit_bundles kb
         ON kb.id = fsak.kit_bundle_id
        AND kb.school_id = fsak.school_id
        AND kb.status != 4
       LEFT JOIN class_master cm ON kb.class_id = cm.id
       LEFT JOIN academic_year_master ay ON kb.academic_year_id = ay.id
       LEFT JOIN gender_master gm ON kb.applicable_gender_id = gm.id
       WHERE fsak.school_id = ? AND fsak.fee_structure_id IN (?)
       ORDER BY fsak.id ASC`,
      [schoolId, structureIds]
    );

    if (!kitRows || kitRows.length === 0) return {};

    const bundleIds = [...new Set(kitRows.map((r) => Number(r.kit_bundle_id)).filter(Boolean))];
    const [[items], [bundleClasses]] = await Promise.all([
      conn.query(
        `SELECT kbi.*, i.item_name, i.sku_code, i.standard_purchase_price, i.student_selling_price, u.unit_symbol
         FROM inv_kit_bundle_items kbi
         INNER JOIN inv_items i ON kbi.item_id = i.id
         LEFT JOIN inv_units u ON i.base_unit_id = u.id
         WHERE kbi.bundle_id IN (?)
         ORDER BY kbi.id ASC`,
        [bundleIds]
      ),
      conn.query(
        `SELECT kbc.bundle_id, kbc.class_id, cm.class_name
         FROM inv_kit_bundle_classes kbc
         INNER JOIN class_master cm ON kbc.class_id = cm.id
         WHERE kbc.bundle_id IN (?)
         ORDER BY cm.id ASC`,
        [bundleIds]
      ),
    ]);

    const itemMap = {};
    for (const it of items || []) {
      if (!itemMap[it.bundle_id]) itemMap[it.bundle_id] = [];
      itemMap[it.bundle_id].push(it);
    }

    const classMap = {};
    for (const bc of bundleClasses || []) {
      if (!classMap[bc.bundle_id]) classMap[bc.bundle_id] = [];
      classMap[bc.bundle_id].push({
        id: Number(bc.class_id),
        class_name: bc.class_name,
      });
    }

    const resultMap = {};
    for (const row of kitRows) {
      const bId = Number(row.kit_bundle_id);
      const bItems = itemMap[bId] || [];
      const mappedClasses =
        classMap[bId] || (row.class_id ? [{ id: Number(row.class_id), class_name: row.class_name || '' }] : []);
      const computedAllocatedTotal = Number(
        bItems
          .reduce(
            (sum, it) => sum + (parseFloat(it.quantity) || 0) * (parseFloat(it.unit_price_allocated) || 0),
            0
          )
          .toFixed(2)
      );
      const effectiveAmount =
        bItems.length > 0 ? computedAllocatedTotal : Number((parseFloat(row.amount) || 0).toFixed(2));

      const formatted = {
        id: bId,
        mapping_id: Number(row.id),
        fee_structure_id: Number(row.fee_structure_id),
        kit_bundle_id: bId,
        kit_id: bId,
        bundle_code: row.bundle_code,
        bundle_name: row.bundle_name,
        academic_year_id: row.academic_year_id ? Number(row.academic_year_id) : null,
        academic_year: row.academic_year || null,
        class_id: row.class_id ? Number(row.class_id) : null,
        class_name: row.class_name || null,
        applicable_gender_id: row.applicable_gender_id ? Number(row.applicable_gender_id) : null,
        applicable_gender_name: row.applicable_gender_name || null,
        branch_id: row.branch_id ? Number(row.branch_id) : null,
        description: row.description || '',
        status: Number(row.status),
        items: bItems,
        classes: mappedClasses,
        class_ids: mappedClasses.map((c) => c.id),
        class_names: mappedClasses.map((c) => c.class_name).filter(Boolean),
        allocated_total: effectiveAmount,
        amount: effectiveAmount,
      };

      if (!resultMap[row.fee_structure_id]) resultMap[row.fee_structure_id] = [];
      resultMap[row.fee_structure_id].push(formatted);
    }

    return resultMap;
  }
  static isPartialPaymentAllowed(val) {
    return Number(val) === 1 ? 1 : 0;
  }

  // =========================================================
  // 1. FEE COMPONENTS
  // =========================================================

  static async getAllComponents({ schoolId, branchId, status, search }) {
    let query = `
      SELECT 
        fc.id,
        fc.school_id,
        fc.branch_id,
        brm.branch_name,
        brm.branch_code,
        fc.name,
        fc.code,
        fc.tax_rate,
        fc.account_code,
        fc.description,
        fc.status,
        fc.created_at
      FROM fee_components fc
      LEFT JOIN branch_master brm ON brm.id = fc.branch_id
      WHERE fc.school_id = ?
    `;
    const params = [schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND fc.branch_id = ?`;
      params.push(cleanBranchId);
    }

    if (status !== undefined && status !== '') {
      query += ` AND fc.status = ?`;
      params.push(parseInt(status, 10));
    } else {
      query += ` AND fc.status != 4`;
    }

    if (search) {
      query += ` AND (fc.name LIKE ? OR fc.code LIKE ? OR fc.account_code LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    query += ` ORDER BY fc.name ASC, fc.id ASC`;
    const [rows] = await pool.query(query, params);
    return rows;
  }

  static async getComponentById(id, schoolId, branchId = null) {
    let query = `
      SELECT fc.*, brm.branch_name, brm.branch_code 
      FROM fee_components fc
      LEFT JOIN branch_master brm ON brm.id = fc.branch_id
      WHERE fc.id = ? AND fc.school_id = ? AND fc.status != 4
    `;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND fc.branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(query, params);
    return rows[0] || null;
  }

  static async createComponent({ schoolId, branchId, name, code, taxRate, accountCode, description, status }) {
    const resolvedBranchId = DataScope.parseBranchId(branchId);
    const query = `
      INSERT INTO fee_components (school_id, branch_id, name, code, tax_rate, account_code, description, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())
    `;
    const [result] = await pool.query(query, [
      schoolId,
      resolvedBranchId,
      name,
      code || null,
      parseFloat(taxRate) || 0.0,
      accountCode || null,
      description || null,
      status !== undefined ? status : 1,
    ]);
    return result.insertId;
  }

  static async updateComponent(id, schoolId, { branchId, name, code, taxRate, accountCode, description, status }, currentBranchId = null) {
    let query = `UPDATE fee_components SET `;
    const updates = [];
    const params = [];

    const effectiveBranchId = DataScope.parseBranchId(currentBranchId);
    if (branchId !== undefined && !effectiveBranchId) {
      updates.push('branch_id = ?');
      params.push(DataScope.parseBranchId(branchId));
    }
    if (name !== undefined) {
      updates.push('name = ?');
      params.push(name);
    }
    if (code !== undefined) {
      updates.push('code = ?');
      params.push(code);
    }
    if (taxRate !== undefined) {
      updates.push('tax_rate = ?');
      params.push(parseFloat(taxRate) || 0.0);
    }
    if (accountCode !== undefined) {
      updates.push('account_code = ?');
      params.push(accountCode);
    }
    if (description !== undefined) {
      updates.push('description = ?');
      params.push(description);
    }
    if (status !== undefined) {
      updates.push('status = ?');
      params.push(status);
    }

    if (updates.length === 0) return true;

    query += updates.join(', ') + ` WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, schoolId);

    if (effectiveBranchId) {
      query += ` AND branch_id = ?`;
      params.push(effectiveBranchId);
    }

    const [result] = await pool.query(query, params);
    return Boolean(result.affectedRows > 0 || (result.info && !result.info.includes('Rows matched: 0')));
  }

  static async deleteComponent(id, schoolId, branchId = null) {
    let query = `UPDATE fee_components SET status = 4 WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  // =========================================================
  // 2. FEE STRUCTURES & COMPONENTS
  // =========================================================

  static async getAllStructures({ schoolId, branchId, academicYearId, classId, status, search }) {
    let query = `
      SELECT 
        fs.id,
        fs.school_id,
        fs.branch_id,
        brm.branch_name,
        brm.branch_code,
        fs.name,
        fs.class_id,
        fs.section_id,
        fs.academic_year_id,
        fs.frequency,
        fs.start_month,
        fs.due_day,
        fs.grace_period_days,
        fs.late_fee_type,
        fs.late_fee_amount,
        fs.description,
        fs.status,
        fs.allow_partial_payment,
        fs.is_published,
        fs.generate_on_day,
        fs.created_at,
        ay.academic_year
      FROM fee_structures fs
      LEFT JOIN academic_year_master ay ON ay.id = fs.academic_year_id
      LEFT JOIN branch_master brm ON brm.id = fs.branch_id
      WHERE fs.school_id = ?
    `;
    const params = [schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND (fs.branch_id = ? OR fs.branch_id IS NULL)`;
      params.push(cleanBranchId);
    }
    if (academicYearId) {
      query += ` AND fs.academic_year_id = ?`;
      params.push(academicYearId);
    }
    if (classId) {
      query += ` AND (fs.class_id IS NULL OR TRIM(fs.class_id) = '' OR FIND_IN_SET(?, REPLACE(fs.class_id, ' ', '')) > 0)`;
      params.push(String(classId).trim());
    }
    if (status !== undefined && status !== '') {
      query += ` AND fs.status = ?`;
      params.push(parseInt(status, 10));
    } else {
      query += ` AND fs.status != 4`;
    }
    if (search) {
      query += ` AND (fs.name LIKE ? OR fs.frequency LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`);
    }

    query += ` ORDER BY fs.id DESC`;
    const [structures] = await pool.query(query, params);

    // Fetch classes lookup for mapping class_ids
    const [classes] = await pool.query(
      `SELECT id, class_name FROM class_master WHERE school_id = ? AND status != 4`,
      [schoolId]
    );
    const classMap = {};
    classes.forEach((c) => {
      classMap[c.id] = c.class_name;
    });

    // Fetch structure components & academic kits
    if (structures.length > 0) {
      const structIds = structures.map((s) => s.id);
      const [[compRows], kitsMap] = await Promise.all([
        pool.query(
          `SELECT 
             fsc.id,
             fsc.fee_structure_id,
             fsc.fee_component_id,
             fsc.amount,
             fc.name AS component_name,
             fc.code AS component_code
           FROM fee_structure_components fsc
           LEFT JOIN fee_components fc ON fc.id = fsc.fee_component_id
           WHERE fsc.fee_structure_id IN (?)`,
          [structIds]
        ),
        this._fetchAcademicKitsForStructures(structIds, schoolId),
      ]);

      const compMap = {};
      compRows.forEach((c) => {
        if (!compMap[c.fee_structure_id]) {
          compMap[c.fee_structure_id] = [];
        }
        compMap[c.fee_structure_id].push(c);
      });

      structures.forEach((s) => {
        s.components = compMap[s.id] || [];
        s.academic_kits = kitsMap[s.id] || [];
        const componentsTotal = s.components.reduce((sum, c) => sum + (parseFloat(c.amount) || 0), 0);
        const academicKitsTotal = s.academic_kits.reduce(
          (sum, k) => sum + (parseFloat(k.allocated_total ?? k.amount) || 0),
          0
        );
        s.components_total = Number(componentsTotal.toFixed(2));
        s.academic_kits_total = Number(academicKitsTotal.toFixed(2));
        s.total_amount = Number((componentsTotal + academicKitsTotal).toFixed(2));

        // Map class names from comma-separated string
        if (s.class_id) {
          const cIds = String(s.class_id).split(',').map((id) => id.trim()).filter(Boolean);
          s.class_names = cIds.map((id) => classMap[id] || `Class ${id}`).join(', ');
          s.class_name = s.class_names;
          s.class_ids = cIds;
        } else {
          s.class_names = 'All Classes';
          s.class_name = 'All Classes';
          s.class_ids = [];
        }
      });
    }

    return structures;
  }

  static async getStructureById(id, schoolId, branchId = null) {
    let query = `
      SELECT 
        fs.*,
        brm.branch_name,
        brm.branch_code,
        ay.academic_year
      FROM fee_structures fs
      LEFT JOIN academic_year_master ay ON ay.id = fs.academic_year_id
      LEFT JOIN branch_master brm ON brm.id = fs.branch_id
      WHERE fs.id = ? AND fs.school_id = ? AND fs.status != 4
    `;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND (fs.branch_id = ? OR fs.branch_id IS NULL)`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(query, params);
    if (rows.length === 0) return null;

    const structure = rows[0];

    // Get components & academic kits
    const [[components], kitsMap] = await Promise.all([
      pool.query(
        `SELECT 
           fsc.id,
           fsc.fee_structure_id,
           fsc.fee_component_id,
           fsc.amount,
           fc.name AS component_name,
           fc.code AS component_code
         FROM fee_structure_components fsc
         LEFT JOIN fee_components fc ON fc.id = fsc.fee_component_id
         WHERE fsc.fee_structure_id = ?`,
        [structure.id]
      ),
      this._fetchAcademicKitsForStructures([structure.id], schoolId),
    ]);

    structure.components = components;
    structure.academic_kits = kitsMap[structure.id] || [];
    const componentsTotal = components.reduce((sum, c) => sum + (parseFloat(c.amount) || 0), 0);
    const academicKitsTotal = structure.academic_kits.reduce(
      (sum, k) => sum + (parseFloat(k.allocated_total ?? k.amount) || 0),
      0
    );
    structure.components_total = Number(componentsTotal.toFixed(2));
    structure.academic_kits_total = Number(academicKitsTotal.toFixed(2));
    structure.total_amount = Number((componentsTotal + academicKitsTotal).toFixed(2));

    const classIds = structure.class_id
      ? String(structure.class_id).split(',').map((cid) => cid.trim()).filter(Boolean)
      : [];

    if (classIds.length > 0) {
      const [classes] = await pool.query(
        `SELECT id, class_name FROM class_master WHERE id IN (?) AND school_id = ? AND status != 4`,
        [classIds, schoolId]
      );
      const classMap = {};
      classes.forEach((c) => {
        classMap[c.id] = c.class_name;
      });
      structure.class_names = classIds.map((cid) => classMap[cid] || `Class ${cid}`).join(', ');
      structure.class_name = structure.class_names;
    } else {
      structure.class_names = 'All Classes';
      structure.class_name = 'All Classes';
    }
    structure.class_ids = classIds;

    return structure;
  }

  static async saveStructure({
    id,
    schoolId,
    branchId,
    callerBranchId = null,
    name,
    classIds,
    sectionId,
    academicYearId,
    frequency,
    start_month,
    dueDay,
    gracePeriodDays,
    lateFeeType,
    lateFeeAmount,
    allowPartialPayment,
    isPublished,
    generateOnDay,
    description,
    status,
    components,
    academicKits = [],
    autoAllocate = true,
  }) {
    await this.ensureAcademicKitsTable();
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      const strictBranchId = DataScope.parseBranchId(callerBranchId);
      const cleanBranchId = strictBranchId || DataScope.parseBranchId(branchId);
      const classIdStr = Array.isArray(classIds) ? classIds.join(',') : (classIds || '');
      const effectiveAllowPartial = this.isPartialPaymentAllowed(allowPartialPayment);

      let structureId = id;
      let effectivePublished = isPublished ? 1 : 0;
      let resolvedStructureBranchId = cleanBranchId;
      if (id) {
        // Fetch current row and enforce strict branch ownership for non-SuperAdmins
        let existSql = `SELECT id, is_published, branch_id FROM fee_structures WHERE id = ? AND school_id = ? AND status != 4`;
        const existParams = [id, schoolId];
        if (strictBranchId) {
          existSql += ` AND branch_id = ?`;
          existParams.push(strictBranchId);
        }
        const [existingRows] = await connection.query(existSql, existParams);
        if (existingRows.length === 0) {
          const err = new Error('Fee structure not found or access denied.');
          err.statusCode = 403;
          throw err;
        }
        const wasPublished = Number(existingRows[0].is_published) === 1;
        effectivePublished = wasPublished ? 1 : (isPublished ? 1 : 0);
        resolvedStructureBranchId = strictBranchId
          || DataScope.parseBranchId(branchId)
          || DataScope.parseBranchId(existingRows[0].branch_id);

        // Update
        let updateQuery = `
          UPDATE fee_structures SET
            ${strictBranchId ? '' : 'branch_id = COALESCE(?, branch_id),'}
            name = ?,
            class_id = ?,
            section_id = ?,
            academic_year_id = ?,
            frequency = ?,
            start_month = ?,
            due_day = ?,
            grace_period_days = ?,
            late_fee_type = ?,
            late_fee_amount = ?,
            allow_partial_payment = ?,
            is_published = ?,
            generate_on_day = ?,
            description = ?,
            status = ?
          WHERE id = ? AND school_id = ? AND status != 4
        `;
        const updateParams = [];
        if (!strictBranchId) {
          updateParams.push(cleanBranchId);
        }
        updateParams.push(
          name,
          classIdStr,
          sectionId || null,
          academicYearId || null,
          frequency,
          parseInt(start_month, 10) || 1,
          parseInt(dueDay, 10) || 10,
          parseInt(gracePeriodDays, 10) || 5,
          lateFeeType || '0',
          parseFloat(lateFeeAmount) || 0.0,
          effectiveAllowPartial,
          effectivePublished,
          parseInt(generateOnDay, 10) || 1,
          description || null,
          status !== undefined ? status : 1,
          id,
          schoolId
        );
        if (strictBranchId) {
          updateQuery += ` AND branch_id = ?`;
          updateParams.push(strictBranchId);
        }
        const [updateResult] = await connection.query(updateQuery, updateParams);
        const matched = Boolean(
          updateResult.affectedRows > 0 ||
          (updateResult.info && !updateResult.info.includes('Rows matched: 0'))
        );
        if (!matched) {
          const err = new Error('Fee structure not found or access denied.');
          err.statusCode = 403;
          throw err;
        }

        let allocUpdateSql = `UPDATE student_fee_allocations SET allow_partial_payment = ? WHERE fee_structure_id = ? AND school_id = ?`;
        const allocUpdateParams = [effectiveAllowPartial, id, schoolId];
        if (strictBranchId) {
          allocUpdateSql += ` AND branch_id = ?`;
          allocUpdateParams.push(strictBranchId);
        }
        await connection.query(allocUpdateSql, allocUpdateParams);

        let invUpdateSql = `UPDATE fee_invoices SET allow_partial_payment = ? WHERE fee_structure_id = ? AND school_id = ? AND status != 'Paid'`;
        const invUpdateParams = [effectiveAllowPartial, id, schoolId];
        if (strictBranchId) {
          invUpdateSql += ` AND branch_id = ?`;
          invUpdateParams.push(strictBranchId);
        }
        await connection.query(invUpdateSql, invUpdateParams);

        // Delete existing components & academic kits to re-insert (only after ownership verified)
        await connection.query(`DELETE FROM fee_structure_components WHERE fee_structure_id = ?`, [id]);
        await connection.query(
          `DELETE FROM fee_structure_academic_kits WHERE fee_structure_id = ? AND school_id = ?`,
          [id, schoolId]
        );
      } else {
        // Insert
        const insertQuery = `
          INSERT INTO fee_structures (
            school_id, branch_id, name, class_id, section_id, academic_year_id, frequency, start_month,
            due_day, grace_period_days, late_fee_type, late_fee_amount,
            allow_partial_payment, is_published, generate_on_day, description, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
        `;
        const [result] = await connection.query(insertQuery, [
          schoolId,
          cleanBranchId,
          name,
          classIdStr,
          sectionId || null,
          academicYearId || null,
          frequency,
          parseInt(start_month, 10) || 1,
          parseInt(dueDay, 10) || 10,
          parseInt(gracePeriodDays, 10) || 5,
          lateFeeType || '0',
          parseFloat(lateFeeAmount) || 0.0,
          effectiveAllowPartial,
          isPublished !== undefined ? isPublished : 1,
          parseInt(generateOnDay, 10) || 1,
          description || null,
          status !== undefined ? status : 1,
        ]);
        structureId = result.insertId;
      }

      // Insert components
      if (Array.isArray(components) && components.length > 0) {
        for (const comp of components) {
          const compId = comp.fee_component_id || comp.component_id || comp.id;
          const amount = parseFloat(comp.amount) || 0;
          if (compId && amount >= 0) {
            await connection.query(
              `INSERT INTO fee_structure_components (branch_id, fee_structure_id, fee_component_id, amount, created_at)
               VALUES (?, ?, ?, ?, NOW())`,
              [resolvedStructureBranchId, structureId, compId, amount]
            );
          }
        }
      }

      // Insert selected Academic Kits (validated against school/branch inventory kit bundles)
      if (Array.isArray(academicKits) && academicKits.length > 0) {
        const kitIdSet = new Set();
        for (const k of academicKits) {
          const rawKitId =
            typeof k === 'object' && k !== null
              ? k.kit_bundle_id ?? k.kit_id ?? k.bundle_id ?? k.id
              : k;
          const parsedKitId = Number(rawKitId);
          if (Number.isInteger(parsedKitId) && parsedKitId > 0) {
            kitIdSet.add(parsedKitId);
          }
        }
        const uniqueKitIds = Array.from(kitIdSet);
        if (uniqueKitIds.length > 0) {
          let kitCheckSql = `SELECT id FROM inv_kit_bundles WHERE id IN (?) AND school_id = ? AND status != 4`;
          const kitCheckParams = [uniqueKitIds, schoolId];
          if (resolvedStructureBranchId) {
            kitCheckSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
            kitCheckParams.push(resolvedStructureBranchId);
          }
          const [validBundles] = await connection.query(kitCheckSql, kitCheckParams);
          const validBundleIds = validBundles.map((b) => Number(b.id));

          if (validBundleIds.length > 0) {
            const [kitItemTotals] = await connection.query(
              `SELECT bundle_id, COALESCE(SUM(quantity * unit_price_allocated), 0) AS total_amount
               FROM inv_kit_bundle_items
               WHERE bundle_id IN (?)
               GROUP BY bundle_id`,
              [validBundleIds]
            );
            const totalByBundleId = new Map(
              (kitItemTotals || []).map((r) => [
                Number(r.bundle_id),
                Number((parseFloat(r.total_amount) || 0).toFixed(2)),
              ])
            );

            for (const kitBundleId of validBundleIds) {
              const kitAmount = totalByBundleId.get(kitBundleId) || 0;
              await connection.query(
                `INSERT INTO fee_structure_academic_kits (
                  school_id, branch_id, fee_structure_id, kit_bundle_id, amount
                ) VALUES (?, ?, ?, ?, ?)`,
                [schoolId, resolvedStructureBranchId || null, structureId, kitBundleId, kitAmount]
              );
            }
          }
        }
      }

      // Auto-assign fee structure to all active students in the target classes (Published structures only)
      let allocatedCount = 0;
      if (autoAllocate && Number(effectivePublished) === 1) {
        let targetClassIds = [];
        if (Array.isArray(classIds)) {
          targetClassIds = classIds.map((c) => String(c).trim()).filter(Boolean);
        } else if (typeof classIds === 'string' && classIds.trim()) {
          targetClassIds = classIds.split(',').map((c) => c.trim()).filter(Boolean);
        } else if (classIds) {
          targetClassIds = [String(classIds).trim()];
        }

        if (targetClassIds.length > 0) {
          let effectiveAcademicYearId = academicYearId;
          if (!effectiveAcademicYearId) {
            let aySql = `SELECT id FROM academic_year_master WHERE school_id = ? AND is_current = 1 AND status = 1`;
            const ayParams = [schoolId];
            if (resolvedStructureBranchId) {
              aySql += ` AND branch_id = ?`;
              ayParams.push(resolvedStructureBranchId);
            }
            aySql += ` ORDER BY id DESC LIMIT 1`;
            const [currentYearRows] = await connection.query(aySql, ayParams);
            effectiveAcademicYearId = currentYearRows[0]?.id || null;
          }

          const numericTargetClassIds = targetClassIds.filter((cid) => /^\d+$/.test(String(cid))).map(Number);
          let studentQuery = `
            SELECT sm.id, sm.branch_id
            FROM student_master sm
            WHERE sm.school_id = ? 
              AND sm.status = 1
          `;
          const studentQueryParams = [schoolId];

          if (numericTargetClassIds.length > 0) {
            studentQuery += ` AND sm.class IN (?)`;
            studentQueryParams.push(numericTargetClassIds);
          } else {
            studentQuery += ` AND sm.class IN (SELECT id FROM class_master WHERE school_id = ? AND class_name IN (?) AND status != 4${resolvedStructureBranchId ? ' AND branch_id = ?' : ''})`;
            studentQueryParams.push(schoolId, targetClassIds);
            if (resolvedStructureBranchId) {
              studentQueryParams.push(resolvedStructureBranchId);
            }
          }

          if (resolvedStructureBranchId) {
            studentQuery += ` AND sm.branch_id = ?`;
            studentQueryParams.push(resolvedStructureBranchId);
          }

          if (sectionId) {
            if (/^\d+$/.test(String(sectionId).trim())) {
              studentQuery += ` AND sm.section = ?`;
              studentQueryParams.push(Number(sectionId));
            } else {
              studentQuery += ` AND sm.section IN (SELECT id FROM section_master WHERE school_id = ? AND section_name = ? AND status != 4${resolvedStructureBranchId ? ' AND branch_id = ?' : ''})`;
              studentQueryParams.push(schoolId, String(sectionId).trim());
              if (resolvedStructureBranchId) {
                studentQueryParams.push(resolvedStructureBranchId);
              }
            }
          }

          const [students] = await connection.query(studentQuery, studentQueryParams);

          if (students.length > 0) {
            const studentIds = students.map((s) => s.id);
            const studentBranchMap = new Map(
              students.map((s) => [Number(s.id), DataScope.parseBranchId(s.branch_id)])
            );

            const [alreadyAllocated] = await connection.query(
              `SELECT student_id FROM student_fee_allocations 
               WHERE school_id = ? AND fee_structure_id = ? AND academic_year_id = ? AND status != 4 AND student_id IN (?)`,
              [schoolId, structureId, effectiveAcademicYearId, studentIds]
            );

            const allocatedSet = new Set(alreadyAllocated.map((r) => r.student_id));
            const toAllocateStudentIds = studentIds.filter((sid) => !allocatedSet.has(sid));

            if (toAllocateStudentIds.length > 0) {
              const now = new Date();
              const todayStr = now.toISOString().split('T')[0];
              const insertRows = toAllocateStudentIds.map((sid) => [
                schoolId,
                studentBranchMap.get(Number(sid)) || resolvedStructureBranchId || null,
                sid,
                structureId,
                effectiveAcademicYearId,
                todayStr,
                1,
                effectiveAllowPartial,
                now,
              ]);

              await connection.query(
                `INSERT INTO student_fee_allocations (
                   school_id, branch_id, student_id, fee_structure_id, academic_year_id,
                   assigned_date, status, allow_partial_payment, created_at
                 ) VALUES ?`,
                [insertRows]
              );
              allocatedCount = toAllocateStudentIds.length;
            }
          }
        }
      }

      await connection.commit();
      return { id: structureId, allocatedCount };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  static async deleteStructure(id, schoolId, branchId = null) {
    let query = `UPDATE fee_structures SET status = 4 WHERE id = ? AND school_id = ? AND (is_published = 0 OR is_published IS NULL)`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  static async togglePublishStructure(id, schoolId, targetStatus = null, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let checkQuery = `SELECT id, name, is_published, class_id, section_id, academic_year_id, branch_id, allow_partial_payment 
       FROM fee_structures 
       WHERE id = ? AND school_id = ? AND status != 4`;
    const checkParams = [id, schoolId];
    if (cleanBranchId) {
      checkQuery += ` AND branch_id = ?`;
      checkParams.push(cleanBranchId);
    }
    const [rows] = await pool.query(checkQuery, checkParams);
    if (rows.length === 0) return null;

    const current = rows[0];
    if (Number(current.is_published) === 1) {
      const isTryingToUnpublish =
        targetStatus === 0 ||
        targetStatus === '0' ||
        targetStatus === false ||
        targetStatus === null ||
        targetStatus === undefined;
      if (isTryingToUnpublish) {
        throw new Error('A published fee structure cannot be reverted to Draft. It must remain published.');
      }
      return {
        id: current.id,
        name: current.name,
        is_published: 1,
        allocatedCount: 0,
      };
    }

    const newStatus = 1;

    let updateQuery = `UPDATE fee_structures SET is_published = ? WHERE id = ? AND school_id = ? AND status != 4`;
    const updateParams = [newStatus, id, schoolId];
    if (cleanBranchId) {
      updateQuery += ` AND branch_id = ?`;
      updateParams.push(cleanBranchId);
    }
    const [updateRes] = await pool.query(updateQuery, updateParams);
    if (!updateRes.affectedRows) return null;

    let allocatedCount = 0;
    const effectiveBranchId = cleanBranchId || DataScope.parseBranchId(current.branch_id);
    if (newStatus === 1 && current.class_id) {
      try {
        const classIds = String(current.class_id).split(',').map((c) => c.trim()).filter(Boolean);
        if (classIds.length > 0) {
          let effectiveAcademicYearId = current.academic_year_id;
          if (!effectiveAcademicYearId) {
            let aySql = `SELECT id FROM academic_year_master WHERE school_id = ? AND is_current = 1 AND status = 1`;
            const ayParams = [schoolId];
            if (effectiveBranchId) {
              aySql += ` AND branch_id = ?`;
              ayParams.push(effectiveBranchId);
            }
            aySql += ` ORDER BY id DESC LIMIT 1`;
            const [currentYearRows] = await pool.query(aySql, ayParams);
            effectiveAcademicYearId = currentYearRows[0]?.id || null;
          }

          const numericClassIds = classIds.filter((cid) => /^\d+$/.test(String(cid))).map(Number);
          let studentQuery = `
            SELECT sm.id, sm.branch_id
            FROM student_master sm
            WHERE sm.school_id = ? 
              AND sm.status = 1
          `;
          const studentQueryParams = [schoolId];

          if (numericClassIds.length > 0) {
            studentQuery += ` AND sm.class IN (?)`;
            studentQueryParams.push(numericClassIds);
          } else {
            studentQuery += ` AND sm.class IN (SELECT id FROM class_master WHERE school_id = ? AND class_name IN (?) AND status != 4${effectiveBranchId ? ' AND branch_id = ?' : ''})`;
            studentQueryParams.push(schoolId, classIds);
            if (effectiveBranchId) {
              studentQueryParams.push(effectiveBranchId);
            }
          }

          if (effectiveBranchId) {
            studentQuery += ` AND sm.branch_id = ?`;
            studentQueryParams.push(effectiveBranchId);
          }

          if (current.section_id && String(current.section_id).trim()) {
            const sectionTokens = String(current.section_id)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
            const numericSectionIds = sectionTokens.filter((s) => /^\d+$/.test(s)).map(Number);
            if (numericSectionIds.length > 0) {
              studentQuery += ` AND sm.section IN (?)`;
              studentQueryParams.push(numericSectionIds);
            } else if (sectionTokens.length > 0) {
              studentQuery += ` AND sm.section IN (SELECT id FROM section_master WHERE school_id = ? AND section_name IN (?) AND status != 4${effectiveBranchId ? ' AND branch_id = ?' : ''})`;
              studentQueryParams.push(schoolId, sectionTokens);
              if (effectiveBranchId) {
                studentQueryParams.push(effectiveBranchId);
              }
            }
          }

          if (effectiveAcademicYearId) {
            studentQuery += ` AND (sm.academic_year = ? OR sm.academic_year IS NULL)`;
            studentQueryParams.push(Number(effectiveAcademicYearId));
          }

          const [students] = await pool.query(studentQuery, studentQueryParams);

          if (students.length > 0) {
            const studentIds = students.map((s) => s.id);
            const studentBranchMap = new Map(
              students.map((s) => [Number(s.id), DataScope.parseBranchId(s.branch_id)])
            );
            const [alreadyAllocated] = await pool.query(
              `SELECT student_id FROM student_fee_allocations 
               WHERE school_id = ? AND fee_structure_id = ? AND academic_year_id = ? AND status != 4 AND student_id IN (?)`,
              [schoolId, id, effectiveAcademicYearId, studentIds]
            );

            const allocatedSet = new Set(alreadyAllocated.map((r) => r.student_id));
            const toAllocateStudentIds = studentIds.filter((sid) => !allocatedSet.has(sid));

            if (toAllocateStudentIds.length > 0) {
              const now = new Date();
              const todayStr = now.toISOString().split('T')[0];
              const insertRows = toAllocateStudentIds.map((sid) => [
                schoolId,
                studentBranchMap.get(Number(sid)) || effectiveBranchId || null,
                sid,
                id,
                effectiveAcademicYearId,
                todayStr,
                1,
                this.isPartialPaymentAllowed(current.allow_partial_payment),
                now,
              ]);

              await pool.query(
                `INSERT INTO student_fee_allocations (
                   school_id, branch_id, student_id, fee_structure_id, academic_year_id,
                   assigned_date, status, allow_partial_payment, created_at
                 ) VALUES ?`,
                [insertRows]
              );
              allocatedCount = toAllocateStudentIds.length;
            }
          }
        }
      } catch (allocErr) {
        console.error('Error auto-allocating on publish:', allocErr);
      }
    }

    return {
      id: current.id,
      name: current.name,
      is_published: newStatus,
      allocatedCount,
    };
  }

  static async updateStructureStatus(id, schoolId, status, branchId = null) {
    let query = `UPDATE fee_structures SET status = ? WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [Number(status), id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  // =========================================================
  // 3. STUDENT FEE ALLOCATIONS
  // =========================================================

  static async getAllocations({ schoolId, branchId, classId, sectionId, structureId, academicYearId, search, page, limit }) {
    let whereClause = `
      WHERE sfa.school_id = ?
        AND sfa.status != 4
        AND sm.status != 4
        AND (fs.status != 4 OR fs.status IS NULL)
    `;
    const params = [schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      whereClause += ` AND COALESCE(sfa.branch_id, sm.branch_id) = ?`;
      params.push(cleanBranchId);
    }
    if (classId) {
      whereClause += ` AND sm.class = ? AND (fs.class_id IS NULL OR TRIM(fs.class_id) = '' OR FIND_IN_SET(?, REPLACE(fs.class_id, ' ', '')) > 0)`;
      params.push(Number(classId) || classId, String(classId).trim());
    }
    if (sectionId) {
      whereClause += ` AND sm.section = ?`;
      params.push(Number(sectionId) || sectionId);
    }
    if (structureId) {
      whereClause += ` AND sfa.fee_structure_id = ?`;
      params.push(structureId);
    }
    if (academicYearId) {
      whereClause += ` AND sfa.academic_year_id = ?`;
      params.push(academicYearId);
    }
    if (search) {
      whereClause += ` AND (sm.first_name LIKE ? OR sm.last_name LIKE ? OR sm.admission_number LIKE ? OR fs.name LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    const countQuery = `
      SELECT COUNT(*) AS total
      FROM student_fee_allocations sfa
      INNER JOIN student_master sm ON sm.id = sfa.student_id
      LEFT JOIN fee_structures fs ON fs.id = sfa.fee_structure_id
      ${whereClause}
    `;
    const [countRows] = await pool.query(countQuery, params);
    const total = countRows[0]?.total || 0;

    let query = `
      SELECT 
        sfa.id,
        sfa.school_id,
        sm.branch_id,
        brm.branch_name,
        brm.branch_code,
        sfa.student_id,
        sfa.fee_structure_id,
        sfa.academic_year_id,
        sfa.assigned_date,
        sfa.status,
        sfa.allow_partial_payment,
        sfa.created_at,
        sm.first_name,
        sm.last_name,
        sm.admission_number,
        sm.roll_number,
        sm.class AS class_id,
        cm.class_name,
        sec.section_name,
        fs.name AS structure_name,
        fs.frequency,
        ay.academic_year
      FROM student_fee_allocations sfa
      INNER JOIN student_master sm ON sm.id = sfa.student_id
      LEFT JOIN branch_master brm ON brm.id = sm.branch_id
      LEFT JOIN class_master cm ON cm.id = sm.class
      LEFT JOIN section_master sec ON sec.id = sm.section
      LEFT JOIN fee_structures fs ON fs.id = sfa.fee_structure_id
      LEFT JOIN academic_year_master ay ON ay.id = sfa.academic_year_id
      ${whereClause}
      ORDER BY sfa.id DESC
    `;

    const queryParams = [...params];
    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);

    if (pageNum > 0 && limitNum > 0) {
      const offset = (pageNum - 1) * limitNum;
      query += ` LIMIT ? OFFSET ?`;
      queryParams.push(limitNum, offset);
    }

    const [rows] = await pool.query(query, queryParams);
    return {
      allocations: rows,
      total,
      page: pageNum || 1,
      limit: limitNum || total || 10,
      totalPages: limitNum > 0 ? Math.ceil(total / limitNum) : 1,
    };
  }

  static async allocateStructureToStudents({
    schoolId,
    branchId,
    academicYearId,
    feeStructureId,
    studentIds,
    allowPartialPayment,
  }) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      const cleanBranchId = DataScope.parseBranchId(branchId);

      // Check if structure is published and accessible to caller branch
      let structSql = `SELECT id, name, is_published, status, academic_year_id, branch_id, allow_partial_payment FROM fee_structures WHERE id = ? AND school_id = ? AND status != 4`;
      const structParams = [feeStructureId, schoolId];
      if (cleanBranchId) {
        structSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
        structParams.push(cleanBranchId);
      }
      const [structRows] = await connection.query(structSql, structParams);
      if (structRows.length === 0) {
        const err = new Error('Fee Structure not found.');
        err.statusCode = 404;
        throw err;
      }
      if (Number(structRows[0].is_published) !== 1) {
        const err = new Error(`Cannot assign fee structure: "${structRows[0].name}" is in Draft mode. Fee structures must be published before students can be allocated.`);
        err.statusCode = 400;
        throw err;
      }

      const uniqueStudentIds = Array.from(
        new Set((studentIds || []).map((sid) => Number(sid)).filter((sid) => Number.isInteger(sid) && sid > 0))
      );
      if (uniqueStudentIds.length === 0) {
        const err = new Error('No valid target students provided.');
        err.statusCode = 400;
        throw err;
      }

      let studentVerifySql = `SELECT id, branch_id FROM student_master WHERE school_id = ? AND id IN (?) AND status != 4`;
      const studentVerifyParams = [schoolId, uniqueStudentIds];
      if (cleanBranchId) {
        studentVerifySql += ` AND branch_id = ?`;
        studentVerifyParams.push(cleanBranchId);
      }
      const [validStudents] = await connection.query(studentVerifySql, studentVerifyParams);
      if (validStudents.length !== uniqueStudentIds.length) {
        const err = new Error('One or more selected students were not found in your branch or school.');
        err.statusCode = 403;
        throw err;
      }
      const studentBranchMap = new Map(
        validStudents.map((s) => [Number(s.id), DataScope.parseBranchId(s.branch_id)])
      );

      const effectiveAllowPartial =
        allowPartialPayment !== undefined && allowPartialPayment !== null && allowPartialPayment !== ''
          ? this.isPartialPaymentAllowed(allowPartialPayment)
          : this.isPartialPaymentAllowed(structRows[0].allow_partial_payment);

      const fallbackBranchId = cleanBranchId || DataScope.parseBranchId(structRows[0].branch_id);

      let resolvedYearId = academicYearId || structRows[0].academic_year_id || null;
      if (!resolvedYearId) {
        let aySql = `SELECT id FROM academic_year_master WHERE school_id = ? AND is_current = 1 AND status = 1`;
        const ayParams = [schoolId];
        if (fallbackBranchId) {
          aySql += ` AND branch_id = ?`;
          ayParams.push(fallbackBranchId);
        }
        aySql += ` ORDER BY id DESC LIMIT 1`;
        const [currentYearRows] = await connection.query(aySql, ayParams);
        resolvedYearId = currentYearRows[0]?.id || null;
      }

      let count = 0;
      for (const studentId of uniqueStudentIds) {
        // Check if already allocated
        const [existing] = await connection.query(
          `SELECT id FROM student_fee_allocations 
           WHERE school_id = ? AND student_id = ? AND fee_structure_id = ? AND academic_year_id = ? AND status != 4`,
          [schoolId, studentId, feeStructureId, resolvedYearId]
        );

        if (existing.length === 0) {
          const allocBranchId = studentBranchMap.get(studentId) || fallbackBranchId || null;
          await connection.query(
            `INSERT INTO student_fee_allocations (
               school_id, branch_id, student_id, fee_structure_id, academic_year_id,
               assigned_date, status, allow_partial_payment, created_at
             ) VALUES (?, ?, ?, ?, ?, CURDATE(), 1, ?, NOW())`,
            [schoolId, allocBranchId, studentId, feeStructureId, resolvedYearId, effectiveAllowPartial]
          );
          count++;
        }
      }

      await connection.commit();
      return count;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  static async deleteAllocation(id, schoolId, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let query = `
      UPDATE student_fee_allocations sfa
      LEFT JOIN student_master sm ON sm.id = sfa.student_id
      SET sfa.status = 4
      WHERE sfa.id = ? AND sfa.school_id = ? AND sfa.status != 4
    `;
    const params = [id, schoolId];
    if (cleanBranchId) {
      query += ` AND COALESCE(sfa.branch_id, sm.branch_id) = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(query, params);
    return result.affectedRows > 0;
  }

  /**
   * Automatically allocates all matching active, published fee structures to a single student
   * (used on student creation, class/section/academic-year update, and student promotion).
   * Idempotent: skips already-allocated structures and respects explicit removals (status = 4).
   */
  static async autoAllocateStructuresForStudent({
    schoolId,
    branchId = null,
    studentId,
    classId,
    sectionId = null,
    academicYearId = null,
    connection = null,
  }) {
    const sId = Number(schoolId);
    const stId = Number(studentId);
    const cleanClassId = classId !== null && classId !== undefined ? String(classId).trim() : '';
    if (!sId || !stId || !cleanClassId) {
      return { allocatedCount: 0 };
    }

    const db = connection || pool;
    const resolvedBranchId = DataScope.parseBranchId(branchId);

    let effectiveAcademicYearId =
      academicYearId !== null && academicYearId !== undefined && academicYearId !== ''
        ? Number(academicYearId) || null
        : null;

    if (!effectiveAcademicYearId) {
      let aySql = `SELECT id FROM academic_year_master WHERE school_id = ? AND is_current = 1 AND status = 1`;
      const ayParams = [sId];
      if (resolvedBranchId) {
        aySql += ` AND branch_id = ?`;
        ayParams.push(resolvedBranchId);
      }
      aySql += ` ORDER BY id DESC LIMIT 1`;
      const [yearRows] = await db.query(aySql, ayParams);
      effectiveAcademicYearId = yearRows?.[0]?.id ? Number(yearRows[0].id) : null;
    }

    // Look up class & section names for legacy name-based matching fallback
    let classNameLower = '';
    if (/^\d+$/.test(cleanClassId)) {
      const [clsRows] = await db.query(
        `SELECT class_name FROM class_master WHERE id = ? AND school_id = ? LIMIT 1`,
        [Number(cleanClassId), sId]
      );
      classNameLower = String(clsRows?.[0]?.class_name || '').trim().toLowerCase();
    } else {
      classNameLower = cleanClassId.toLowerCase();
    }

    const cleanSectionId = sectionId !== null && sectionId !== undefined ? String(sectionId).trim() : '';
    let sectionNameLower = '';
    if (cleanSectionId && /^\d+$/.test(cleanSectionId)) {
      const [secRows] = await db.query(
        `SELECT section_name FROM section_master WHERE id = ? AND school_id = ? LIMIT 1`,
        [Number(cleanSectionId), sId]
      );
      sectionNameLower = String(secRows?.[0]?.section_name || '').trim().toLowerCase();
    } else if (cleanSectionId) {
      sectionNameLower = cleanSectionId.toLowerCase();
    }

    let structSql = `
      SELECT id, branch_id, class_id, section_id, academic_year_id, allow_partial_payment
      FROM fee_structures
      WHERE school_id = ?
        AND status = 1
        AND is_published = 1
    `;
    const structParams = [sId];

    if (resolvedBranchId) {
      structSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      structParams.push(resolvedBranchId);
    }

    if (effectiveAcademicYearId) {
      structSql += ` AND (academic_year_id = ? OR academic_year_id IS NULL)`;
      structParams.push(effectiveAcademicYearId);
    }

    const [structures] = await db.query(structSql, structParams);
    if (!structures || structures.length === 0) {
      return { allocatedCount: 0 };
    }

    const matchingStructures = structures.filter((fs) => {
      const classTokens = String(fs.class_id || '')
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);
      if (classTokens.length === 0) return false;

      const classMatches = classTokens.some((tok) => {
        if (tok === cleanClassId) return true;
        if (classNameLower && tok.toLowerCase() === classNameLower) return true;
        return false;
      });
      if (!classMatches) return false;

      const sectionTokens = String(fs.section_id || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (sectionTokens.length > 0) {
        if (!cleanSectionId) return false;
        const sectionMatches = sectionTokens.some((tok) => {
          if (tok === cleanSectionId) return true;
          if (sectionNameLower && tok.toLowerCase() === sectionNameLower) return true;
          return false;
        });
        if (!sectionMatches) return false;
      }

      return true;
    });

    if (matchingStructures.length === 0) {
      return { allocatedCount: 0 };
    }

    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];
    let allocatedCount = 0;

    for (const fs of matchingStructures) {
      const targetYearId = fs.academic_year_id ? Number(fs.academic_year_id) : effectiveAcademicYearId;

      let existsSql = `
        SELECT id
        FROM student_fee_allocations
        WHERE school_id = ?
          AND student_id = ?
          AND fee_structure_id = ?
      `;
      const existsParams = [sId, stId, fs.id];
      if (targetYearId) {
        existsSql += ` AND (academic_year_id = ? OR academic_year_id IS NULL)`;
        existsParams.push(targetYearId);
      }
      existsSql += ` LIMIT 1`;

      const [existing] = await db.query(existsSql, existsParams);
      if (existing && existing.length > 0) {
        continue;
      }

      const allocBranchId = resolvedBranchId || (fs.branch_id ? Number(fs.branch_id) : null);
      await db.query(
        `INSERT INTO student_fee_allocations (
           school_id, branch_id, student_id, fee_structure_id, academic_year_id,
           assigned_date, status, allow_partial_payment, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [
          sId,
          allocBranchId,
          stId,
          fs.id,
          targetYearId,
          todayStr,
          this.isPartialPaymentAllowed(fs.allow_partial_payment),
          now,
        ]
      );
      allocatedCount += 1;
    }

    return { allocatedCount };
  }

  // =========================================================
  // 4. FEE INVOICES & GENERATION
  // =========================================================

  static async getAllInvoices({
    schoolId,
    branchId,
    classId,
    sectionId,
    structureId,
    academicYearId,
    status,
    studentId,
    search,
    page,
    limit,
  }) {
    let whereClause = `
      WHERE fi.school_id = ?
        AND fi.status != '4'
        AND sm.status != 4
    `;
    const params = [schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      whereClause += ` AND COALESCE(fi.branch_id, sm.branch_id) = ?`;
      params.push(cleanBranchId);
    }
    if (classId) {
      const cleanClassId = Number(classId) || classId;
      whereClause += ` AND COALESCE(fi.class_id, sm.class) = ? AND sm.class = ?`;
      params.push(cleanClassId, cleanClassId);
    }
    if (sectionId) {
      const cleanSectionId = Number(sectionId) || sectionId;
      whereClause += ` AND COALESCE(fi.section_id, sm.section) = ? AND sm.section = ?`;
      params.push(cleanSectionId, cleanSectionId);
    }
    if (structureId) {
      whereClause += ` AND fi.fee_structure_id = ?`;
      params.push(structureId);
    }
    if (academicYearId && String(academicYearId).toLowerCase() !== 'all') {
      whereClause += ` AND COALESCE(fi.academic_year_id, sm.academic_year) = ?`;
      params.push(Number(academicYearId));
    }
    if (studentId) {
      whereClause += ` AND (
        fi.student_id = ?
        OR fi.student_id IN (
          SELECT sm_hist.id FROM student_master sm_hist
          WHERE sm_hist.school_id = ?
            AND sm_hist.status != 4
            ${cleanBranchId ? 'AND sm_hist.branch_id = ?' : ''}
            AND sm_hist.admission_number IS NOT NULL
            AND TRIM(sm_hist.admission_number) != ''
            AND LOWER(TRIM(sm_hist.admission_number)) = (
              SELECT LOWER(TRIM(sm_curr.admission_number))
              FROM student_master sm_curr
              WHERE sm_curr.id = ? AND sm_curr.school_id = ? LIMIT 1
            )
        )
      )`;
      params.push(studentId, schoolId);
      if (cleanBranchId) params.push(cleanBranchId);
      params.push(studentId, schoolId);
    }
    if (status && status !== 'all') {
      whereClause += ` AND LOWER(fi.status) = LOWER(?)`;
      params.push(status);
    }
    if (search) {
      whereClause += ` AND (fi.invoice_no LIKE ? OR sm.first_name LIKE ? OR sm.last_name LIKE ? OR sm.admission_number LIKE ? OR fi.title LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    const countQuery = `
      SELECT COUNT(*) AS total
      FROM fee_invoices fi
      INNER JOIN student_master sm ON sm.id = fi.student_id
      ${whereClause}
    `;
    const [countRows] = await pool.query(countQuery, params);
    const total = countRows[0]?.total || 0;

    let query = `
      SELECT 
        fi.id,
        fi.invoice_no,
        fi.school_id,
        COALESCE(fi.branch_id, sm.branch_id) AS branch_id,
        brm.branch_name,
        brm.branch_code,
        fi.student_id,
        COALESCE(fi.class_id, sm.class) AS class_id,
        COALESCE(fi.section_id, sm.section) AS section_id,
        fi.academic_year_id,
        fi.fee_structure_id,
        fi.title,
        fi.subtotal,
        fi.concession_amount,
        fi.late_fee_amount,
        fi.total_amount,
        fi.paid_amount,
        fi.due_amount,
        fi.issue_date,
        fi.due_date,
        fi.status,
        fi.notes,
        CASE
          WHEN fs.id IS NOT NULL THEN fs.allow_partial_payment
          ELSE fi.allow_partial_payment
        END AS allow_partial_payment,
        fi.created_at,
        sm.first_name,
        sm.last_name,
        sm.admission_number,
        sm.roll_number,
        cm.class_name,
        sec.section_name,
        fs.name AS structure_name,
        fs.frequency AS structure_frequency,
        ay.academic_year
      FROM fee_invoices fi
      INNER JOIN student_master sm ON sm.id = fi.student_id
      LEFT JOIN branch_master brm ON brm.id = COALESCE(fi.branch_id, sm.branch_id)
      LEFT JOIN class_master cm ON cm.id = COALESCE(fi.class_id, sm.class)
      LEFT JOIN section_master sec ON sec.id = COALESCE(fi.section_id, sm.section)
      LEFT JOIN fee_structures fs ON fs.id = fi.fee_structure_id
      LEFT JOIN academic_year_master ay ON ay.id = fi.academic_year_id
      ${whereClause}
      ORDER BY fi.id DESC
    `;

    const queryParams = [...params];
    const pageNum = parseInt(page, 10);
    const limitNum = parseInt(limit, 10);

    if (pageNum > 0 && limitNum > 0) {
      const offset = (pageNum - 1) * limitNum;
      query += ` LIMIT ? OFFSET ?`;
      queryParams.push(limitNum, offset);
    }

    const [invoices] = await pool.query(query, queryParams);
    return {
      invoices,
      total,
      page: pageNum || 1,
      limit: limitNum || total || 10,
      totalPages: limitNum > 0 ? Math.ceil(total / limitNum) : 1,
    };
  }

  static async getInvoiceById(id, schoolId, branchId = null) {
    let query = `
      SELECT 
        fi.*,
        CASE
          WHEN fs.id IS NOT NULL THEN fs.allow_partial_payment
          ELSE fi.allow_partial_payment
        END AS allow_partial_payment,
        COALESCE(fi.branch_id, sm.branch_id) AS branch_id,
        brm.branch_name,
        brm.branch_code,
        sm.first_name,
        sm.last_name,
        sm.admission_number,
        sm.roll_number,
        sm.primary_contact_number,
        sm.email_address,
        cm.class_name,
        sec.section_name,
        fs.name AS structure_name,
        ay.academic_year,
        sch.school_name,
        sch.school_code,
        sch.school_logo,
        sch.address AS school_address,
        sch.phone_number AS school_phone,
        sch.email AS school_email,
        sch.affiliation_board
      FROM fee_invoices fi
      INNER JOIN student_master sm ON sm.id = fi.student_id
      LEFT JOIN school_master sch ON sch.id = fi.school_id
      LEFT JOIN branch_master brm ON brm.id = COALESCE(fi.branch_id, sm.branch_id)
      LEFT JOIN class_master cm ON cm.id = fi.class_id
      LEFT JOIN section_master sec ON sec.id = fi.section_id
      LEFT JOIN fee_structures fs ON fs.id = fi.fee_structure_id
      LEFT JOIN academic_year_master ay ON ay.id = fi.academic_year_id
      WHERE fi.id = ? AND fi.school_id = ?
    `;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND COALESCE(fi.branch_id, sm.branch_id) = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(query, params);
    if (rows.length === 0) return null;

    const invoice = rows[0];

    // Fetch items
    const [items] = await pool.query(
      `SELECT * FROM fee_invoice_items WHERE invoice_id = ?`,
      [invoice.id]
    );
    invoice.items = items;

    // Fetch only verified / successful payments applied to this official invoice
    const [payments] = await pool.query(
      `SELECT * FROM fee_payments
       WHERE invoice_id = ?
         AND LOWER(TRIM(COALESCE(status, ''))) IN ('success', 'verified', 'paid', 'completed', '1')
       ORDER BY payment_date DESC, id DESC`,
      [invoice.id]
    );
    invoice.payments = payments;

    return invoice;
  }

  static normalizeFrequency(freq) {
    return String(freq || '').toLowerCase().replace(/[\s_-]/g, '');
  }

  static getIntervalExpr(freq) {
    const f = this.normalizeFrequency(freq);
    if (['annually', 'annual', 'yearly'].includes(f)) return 'INTERVAL 1 YEAR';
    if (['biannually', 'halfyearly', 'semiannually', 'semiannual'].includes(f)) return 'INTERVAL 6 MONTH';
    if (f === 'quarterly') return 'INTERVAL 3 MONTH';
    if (f === 'monthly') return 'INTERVAL 1 MONTH';
    return null;
  }

  static isOneTime(freq) {
    return this.normalizeFrequency(freq) === 'onetime';
  }

  static toLocalDateStr(dateInput) {
    if (!dateInput) {
      const now = new Date();
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    }
    const str = String(dateInput).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
      return str;
    }
    const d = new Date(str);
    if (!Number.isNaN(d.getTime())) {
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
    return str.includes('T') ? str.split('T')[0] : str;
  }

  static async checkDuplicateInvoice({
    schoolId,
    branchId,
    feeStructureId,
    academicYearId,
    classId,
    sectionId,
    studentId,
    studentIds,
    issueDate,
  }) {
    if (!feeStructureId || !issueDate) {
      return { exists: false };
    }
    const effectiveIssueDate = this.toLocalDateStr(issueDate);
    const cleanBranchId = DataScope.parseBranchId(branchId);

    // 1. Fetch fee structure info
    let structQuery = `SELECT id, name, class_id, section_id, frequency, start_month, due_day, grace_period_days, academic_year_id FROM fee_structures WHERE id = ? AND school_id = ?`;
    const structParams = [feeStructureId, schoolId];
    if (cleanBranchId) {
      structQuery += ` AND (branch_id = ? OR branch_id IS NULL)`;
      structParams.push(cleanBranchId);
    }
    const [structRows] = await pool.query(structQuery, structParams);
    if (structRows.length === 0) {
      return { exists: false };
    }
    const structure = structRows[0];
    const frequency = structure.frequency;

    const structClassIds = String(structure.class_id || '')
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    if (classId && structClassIds.length > 0 && !structClassIds.includes(String(classId).trim())) {
      return { exists: false, totalStudents: 0, alreadyInvoicedCount: 0, alreadyInvoicedStudentIds: [] };
    }

    // 2. Identify target students
    let targetStudentIds = [];
    let stSql = `
      SELECT id FROM student_master 
      WHERE school_id = ? AND status = 1
    `;
    const stParams = [schoolId];
    if (cleanBranchId) {
      stSql += ` AND branch_id = ?`;
      stParams.push(cleanBranchId);
    }
    if (classId) {
      if (/^\d+$/.test(String(classId).trim())) {
        stSql += ` AND class = ?`;
        stParams.push(Number(classId));
      } else {
        stSql += ` AND class IN (SELECT id FROM class_master WHERE school_id = ? AND LOWER(TRIM(class_name)) = LOWER(TRIM(?)) AND status != 4${cleanBranchId ? ' AND branch_id = ?' : ''})`;
        stParams.push(schoolId, String(classId).trim());
        if (cleanBranchId) stParams.push(cleanBranchId);
      }
    } else if (structClassIds.length > 0) {
      const numericStructClassIds = structClassIds.filter((c) => /^\d+$/.test(c)).map(Number);
      if (numericStructClassIds.length > 0) {
        stSql += ` AND class IN (?)`;
        stParams.push(numericStructClassIds);
      }
    }
    if (sectionId) {
      if (/^\d+$/.test(String(sectionId).trim())) {
        stSql += ` AND section = ?`;
        stParams.push(Number(sectionId));
      } else {
        stSql += ` AND section IN (SELECT id FROM section_master WHERE school_id = ? AND LOWER(TRIM(section_name)) = LOWER(TRIM(?)) AND status != 4${cleanBranchId ? ' AND branch_id = ?' : ''})`;
        stParams.push(schoolId, String(sectionId).trim());
        if (cleanBranchId) stParams.push(cleanBranchId);
      }
    } else if (structure.section_id) {
      stSql += ` AND section = ?`;
      stParams.push(Number(structure.section_id) || structure.section_id);
    }

    const effectiveYearId = academicYearId || structure.academic_year_id || null;
    if (effectiveYearId && /^\d+$/.test(String(effectiveYearId).trim())) {
      stSql += ` AND (academic_year = ? OR academic_year IS NULL)`;
      stParams.push(Number(effectiveYearId));
    }

    if (studentIds && Array.isArray(studentIds) && studentIds.length > 0) {
      const parsedIds = studentIds.map((id) => Number(id)).filter(Boolean);
      stSql += ` AND id IN (?)`;
      stParams.push(parsedIds);
    } else if (studentIds && typeof studentIds === 'string' && studentIds.trim()) {
      const parsedIds = studentIds.split(',').map((id) => Number(id.trim())).filter(Boolean);
      stSql += ` AND id IN (?)`;
      stParams.push(parsedIds);
    } else if (studentId) {
      stSql += ` AND id = ?`;
      stParams.push(Number(studentId));
    }

    const [stRows] = await pool.query(stSql, stParams);
    targetStudentIds = Array.from(new Set(stRows.map((r) => r.id)));

    if (targetStudentIds.length === 0) {
      return { exists: false, totalStudents: 0, alreadyInvoicedCount: 0, alreadyInvoicedStudentIds: [] };
    }

    // 3. Check for existing fee invoices for these students matching structure and issue_date interval
    const intervalExpr = this.getIntervalExpr(frequency);

    const nextAllowedSelect = intervalExpr
      ? `DATE_FORMAT(DATE_ADD(DATE(fi.issue_date), ${intervalExpr}), '%d/%m/%Y') AS next_allowed_date_str,
         DATE_FORMAT(DATE_SUB(DATE_ADD(DATE(fi.issue_date), ${intervalExpr}), INTERVAL 1 DAY), '%d/%m/%Y') AS period_end_date_str,`
      : `NULL AS next_allowed_date_str, NULL AS period_end_date_str,`;

    let checkQuery = `
      SELECT fi.id, fi.invoice_no, fi.student_id, fi.issue_date, fi.due_date, fi.total_amount,
             DATE_FORMAT(DATE(fi.issue_date), '%d/%m/%Y') AS issue_date_str,
             ${nextAllowedSelect}
             CONCAT(TRIM(IFNULL(sm.first_name, '')), ' ', TRIM(IFNULL(sm.last_name, ''))) AS student_name,
             sm.admission_number, sm.roll_number
      FROM fee_invoices fi
      LEFT JOIN student_master sm ON sm.id = fi.student_id
      WHERE fi.school_id = ?
        AND fi.fee_structure_id = ?
        AND fi.status != '4'
        AND fi.student_id IN (?)
    `;
    const checkParams = [schoolId, feeStructureId, targetStudentIds];

    if (cleanBranchId) {
      checkQuery += ` AND COALESCE(fi.branch_id, sm.branch_id) = ?`;
      checkParams.push(cleanBranchId);
    }

    if (this.isOneTime(frequency)) {
      // One-time fee: any existing active invoice for this structure and student is a duplicate
    } else if (intervalExpr) {
      checkQuery += `
        AND DATE(?) > DATE_SUB(DATE(fi.issue_date), ${intervalExpr})
        AND DATE(?) < DATE_ADD(DATE(fi.issue_date), ${intervalExpr})`;
      checkParams.push(effectiveIssueDate, effectiveIssueDate);
    } else {
      checkQuery += ` AND DATE(fi.issue_date) = DATE(?)`;
      checkParams.push(effectiveIssueDate);
    }

    checkQuery += ` ORDER BY fi.issue_date DESC, fi.id DESC`;

    const [existingRows] = await pool.query(checkQuery, checkParams);

    const alreadyInvoicedStudentIds = Array.from(new Set(existingRows.map((r) => r.student_id)));
    const alreadyInvoicedCount = alreadyInvoicedStudentIds.length;
    const totalStudents = targetStudentIds.length;
    const allAlreadyInvoiced = totalStudents > 0 && alreadyInvoicedCount >= totalStudents;

    if (alreadyInvoicedCount > 0) {
      const sample = existingRows[0];
      const sampleDateStr = sample.issue_date_str || (sample.issue_date ? new Date(sample.issue_date).toLocaleDateString('en-GB') : effectiveIssueDate);
      const nextAllowedStr = sample.next_allowed_date_str;
      const periodEndStr = sample.period_end_date_str;

      let message = '';
      if (allAlreadyInvoiced) {
        if (nextAllowedStr && periodEndStr) {
          message = `An ${structure.frequency} invoice for "${structure.name}" has already been generated for all selected student(s) on ${sampleDateStr} (valid up to ${periodEndStr}). Next invoice can only be generated from ${nextAllowedStr} onwards.`;
        } else {
          message = `An ${structure.frequency} invoice for "${structure.name}" has already been generated for all selected student(s) on ${sampleDateStr}. Duplicate generation is prevented.`;
        }
      } else {
        if (nextAllowedStr) {
          message = `${alreadyInvoicedCount} of ${totalStudents} student(s) already have an invoice for "${structure.name}" generated on ${sampleDateStr} (next eligible from ${nextAllowedStr}).`;
        } else {
          message = `${alreadyInvoicedCount} of ${totalStudents} student(s) already have an invoice for "${structure.name}" generated on ${sampleDateStr}.`;
        }
      }

      return {
        exists: allAlreadyInvoiced,
        alreadyInvoicedCount,
        totalStudents,
        alreadyInvoicedStudentIds,
        structureName: structure.name,
        frequency: structure.frequency,
        sampleDate: sampleDateStr,
        nextAllowedDate: nextAllowedStr || null,
        message,
        invoicedStudents: existingRows.map((r) => ({
          student_id: r.student_id,
          student_name: r.student_name,
          admission_number: r.admission_number,
          roll_number: r.roll_number,
          invoice_no: r.invoice_no,
          issue_date: r.issue_date,
        })),
      };
    }

    return {
      exists: false,
      alreadyInvoicedCount: 0,
      totalStudents,
      alreadyInvoicedStudentIds: [],
      structureName: structure.name,
      frequency: structure.frequency,
      message: '',
    };
  }

  static async generateInvoices({
    schoolId,
    branchId,
    academicYearId,
    classId,
    sectionId,
    studentId,
    studentIds,
    feeStructureId,
    title,
    issueDate,
    dueDate,
  }) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      const cleanBranchId = DataScope.parseBranchId(branchId);

      // 1. Get structure and components
      let structQuery = `SELECT * FROM fee_structures WHERE id = ? AND school_id = ?`;
      const structParams = [feeStructureId, schoolId];
      if (cleanBranchId) {
        structQuery += ` AND (branch_id = ? OR branch_id IS NULL)`;
        structParams.push(cleanBranchId);
      }
      const [structRows] = await connection.query(structQuery, structParams);
      if (structRows.length === 0) {
        throw new Error('Fee Structure not found.');
      }
      const structure = structRows[0];

      if (structure.status === 4) {
        throw new Error('Fee Structure has been deleted.');
      }

      if (Number(structure.is_published) !== 1) {
        throw new Error(
          `Cannot generate invoices: Fee Structure "${structure.name}" is in Draft mode. Fee structures must be published before invoices can be generated.`
        );
      }

      const effectiveIssueDate = this.toLocalDateStr(issueDate);

      const [components] = await connection.query(
        `SELECT fsc.*, fc.name AS component_name 
         FROM fee_structure_components fsc 
         LEFT JOIN fee_components fc ON fc.id = fsc.fee_component_id 
         WHERE fsc.fee_structure_id = ?`,
        [feeStructureId]
      );

      const subtotal = components.reduce((sum, c) => sum + (parseFloat(c.amount) || 0), 0);
      const totalAmount = subtotal;

      // Calculate due date dynamically using explicit dueDate or issue_date + fee structure rules
      let finalDueDate = null;
      if (dueDate && String(dueDate).trim()) {
        finalDueDate = this.toLocalDateStr(dueDate);
      } else {
        const [issueYear, issueMonthOneBased, issueDay] = effectiveIssueDate.split('-').map(Number);
        const issueMonth = issueMonthOneBased - 1;
        const issueUtc = new Date(Date.UTC(issueYear, issueMonth, issueDay));
        const graceDays = Math.max(Number(structure.grace_period_days) || 0, 0);
        const rawDueDay = Number(structure.due_day) || 0;

        if (rawDueDay > 0) {
          const daysInIssueMonth = new Date(Date.UTC(issueYear, issueMonth + 1, 0)).getUTCDate();
          const dueDay = Math.min(Math.max(rawDueDay, 1), daysInIssueMonth);
          const targetDue = new Date(Date.UTC(issueYear, issueMonth, dueDay + graceDays));

          if (targetDue > issueUtc) {
            finalDueDate = targetDue.toISOString().split('T')[0];
          } else {
            const fallbackDue = new Date(Date.UTC(issueYear, issueMonth, issueDay + (graceDays > 0 ? graceDays : dueDay)));
            finalDueDate = fallbackDue.toISOString().split('T')[0];
          }
        } else {
          const fallbackDue = new Date(Date.UTC(issueYear, issueMonth, issueDay + graceDays));
          finalDueDate = fallbackDue.toISOString().split('T')[0];
        }
      }

      const structClassIds = String(structure.class_id || '')
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);

      if (classId && structClassIds.length > 0 && !structClassIds.includes(String(classId).trim())) {
        throw new Error(`Fee Structure "${structure.name}" is not applicable to the selected class.`);
      }

      const targetYear = academicYearId || structure.academic_year_id || null;

      // 2. Identify target students
      let studentQuery = `
        SELECT id, class, section, branch_id 
        FROM student_master 
        WHERE school_id = ? AND status = 1
      `;
      const studentParams = [schoolId];

      if (cleanBranchId) {
        studentQuery += ` AND branch_id = ?`;
        studentParams.push(cleanBranchId);
      }

      if (classId) {
        if (/^\d+$/.test(String(classId).trim())) {
          studentQuery += ` AND class = ?`;
          studentParams.push(Number(classId));
        } else {
          studentQuery += ` AND class IN (SELECT id FROM class_master WHERE school_id = ? AND LOWER(TRIM(class_name)) = LOWER(TRIM(?)) AND status != 4${cleanBranchId ? ' AND branch_id = ?' : ''})`;
          studentParams.push(schoolId, String(classId).trim());
          if (cleanBranchId) studentParams.push(cleanBranchId);
        }
      } else if (structClassIds.length > 0) {
        const numericStructClassIds = structClassIds.filter((c) => /^\d+$/.test(c)).map(Number);
        if (numericStructClassIds.length > 0) {
          studentQuery += ` AND class IN (?)`;
          studentParams.push(numericStructClassIds);
        }
      }

      if (sectionId) {
        if (/^\d+$/.test(String(sectionId).trim())) {
          studentQuery += ` AND section = ?`;
          studentParams.push(Number(sectionId));
        } else {
          studentQuery += ` AND section IN (SELECT id FROM section_master WHERE school_id = ? AND LOWER(TRIM(section_name)) = LOWER(TRIM(?)) AND status != 4${cleanBranchId ? ' AND branch_id = ?' : ''})`;
          studentParams.push(schoolId, String(sectionId).trim());
          if (cleanBranchId) studentParams.push(cleanBranchId);
        }
      } else if (structure.section_id) {
        studentQuery += ` AND section = ?`;
        studentParams.push(Number(structure.section_id) || structure.section_id);
      }

      if (targetYear && /^\d+$/.test(String(targetYear).trim())) {
        studentQuery += ` AND (academic_year = ? OR academic_year IS NULL)`;
        studentParams.push(Number(targetYear));
      }

      if (studentIds && Array.isArray(studentIds) && studentIds.length > 0) {
        studentQuery += ` AND id IN (?)`;
        studentParams.push(studentIds.map(Number));
      } else if (studentIds && typeof studentIds === 'string' && studentIds.trim()) {
        const parsedIds = studentIds.split(',').map((s) => Number(s.trim())).filter(Boolean);
        if (parsedIds.length > 0) {
          studentQuery += ` AND id IN (?)`;
          studentParams.push(parsedIds);
        }
      } else if (studentId) {
        studentQuery += ` AND id = ?`;
        studentParams.push(Number(studentId));
      }

      const [rawTargetStudents] = await connection.query(studentQuery, studentParams);
      const seenStudentIds = new Set();
      let targetStudents = rawTargetStudents.filter((st) => {
        if (!st?.id || seenStudentIds.has(st.id)) return false;
        seenStudentIds.add(st.id);
        return true;
      });

      // Respect explicit exemptions: exclude students whose allocation for this structure was removed (status = 4)
      // unless they also have an active (status = 1) allocation row for the same structure/year.
      if (targetStudents.length > 0) {
        const candidateIds = targetStudents.map((st) => st.id);
        let exemptSql = `
          SELECT student_id,
                 MAX(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS has_active,
                 MAX(CASE WHEN status = 4 THEN 1 ELSE 0 END) AS has_removed
          FROM student_fee_allocations
          WHERE school_id = ?
            AND fee_structure_id = ?
            AND student_id IN (?)
        `;
        const exemptParams = [schoolId, feeStructureId, candidateIds];
        if (targetYear && /^\d+$/.test(String(targetYear).trim())) {
          exemptSql += ` AND (academic_year_id = ? OR academic_year_id IS NULL)`;
          exemptParams.push(Number(targetYear));
        }
        exemptSql += ` GROUP BY student_id`;

        const [allocStatusRows] = await connection.query(exemptSql, exemptParams);
        const exemptedIds = new Set(
          (allocStatusRows || [])
            .filter((r) => Number(r.has_removed) === 1 && Number(r.has_active) === 0)
            .map((r) => Number(r.student_id))
        );
        if (exemptedIds.size > 0) {
          targetStudents = targetStudents.filter((st) => !exemptedIds.has(Number(st.id)));
        }
      }

      if (targetStudents.length === 0) {
        throw new Error('No eligible students found in the selected class to generate invoices.');
      }

      let generatedCount = 0;
      const frequency = structure.frequency;
      const intervalExpr = this.getIntervalExpr(frequency);

      for (const st of targetStudents) {
        // Prevent duplicate fee entries per student according to issue_date interval and frequency rules
        let studentDupSql = `
          SELECT fi_dup.id FROM fee_invoices fi_dup
          INNER JOIN student_master sm_dup ON sm_dup.id = fi_dup.student_id
          WHERE fi_dup.school_id = ? 
            AND fi_dup.student_id = ? 
            AND fi_dup.fee_structure_id = ? 
            AND fi_dup.status != '4'
        `;
        const studentDupParams = [schoolId, st.id, feeStructureId];

        if (cleanBranchId) {
          studentDupSql += ` AND COALESCE(fi_dup.branch_id, sm_dup.branch_id) = ?`;
          studentDupParams.push(cleanBranchId);
        }

        if (this.isOneTime(frequency)) {
          // One-time fee: any existing active invoice for this student and structure blocks duplicate generation
        } else if (intervalExpr) {
          studentDupSql += `
            AND DATE(?) > DATE_SUB(DATE(fi_dup.issue_date), ${intervalExpr})
            AND DATE(?) < DATE_ADD(DATE(fi_dup.issue_date), ${intervalExpr})`;
          studentDupParams.push(effectiveIssueDate, effectiveIssueDate);
        } else {
          studentDupSql += ` AND DATE(fi_dup.issue_date) = DATE(?)`;
          studentDupParams.push(effectiveIssueDate);
        }

        studentDupSql += ` LIMIT 1 FOR UPDATE`;
        const [studentExisting] = await connection.query(studentDupSql, studentDupParams);
        if (studentExisting.length > 0) {
          continue; // Skip student: already invoiced for this period
        }

        // Generate unique invoice number: INV-YYYYMMDD-RAND
        const randStr = Math.floor(1000 + Math.random() * 9000);
        const datePrefix = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const invoiceNo = `INV-${datePrefix}-${st.id}-${randStr}`;
        const invBranchId = st.branch_id || cleanBranchId || structure.branch_id || null;

        const [insRes] = await connection.query(
          `INSERT INTO fee_invoices (
             invoice_no, school_id, branch_id, student_id, class_id, section_id,
             academic_year_id, fee_structure_id, title, subtotal, concession_amount,
             late_fee_amount, total_amount, paid_amount, due_amount,
             issue_date, due_date, status, allow_partial_payment, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0.00, 0.00, ?, 0.00, ?, ?, ?, 'Unpaid', ?, NOW())`,
          [
            invoiceNo,
            schoolId,
            invBranchId ? Number(invBranchId) : null,
            st.id,
            st.class,
            st.section || null,
            targetYear || null,
            feeStructureId,
            title || `${structure.name} - ${structure.frequency}`,
            subtotal,
            totalAmount,
            totalAmount,
            effectiveIssueDate,
            finalDueDate,
            this.isPartialPaymentAllowed(structure.allow_partial_payment),
          ]
        );

        const invoiceId = insRes.insertId;

        // Insert invoice items
        for (const comp of components) {
          await connection.query(
            `INSERT INTO fee_invoice_items (branch_id, invoice_id, fee_component_id, component_name, amount)
             VALUES (?, ?, ?, ?, ?)`,
            [invBranchId ? Number(invBranchId) : null, invoiceId, comp.fee_component_id, comp.component_name || 'Fee Component', comp.amount]
          );
        }

        generatedCount++;
      }

      if (generatedCount === 0) {
        throw new Error(
          `Invoices for Fee Structure "${structure.name}" have already been generated for the selected student(s) within this year/period. Duplicate invoices cannot be created.`
        );
      }

      await connection.commit();
      return generatedCount;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  static async deleteInvoice(id, schoolId, branchId = null) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      const cleanBranchId = DataScope.parseBranchId(branchId);
      let invCheckSql = `
        SELECT fi.id
        FROM fee_invoices fi
        LEFT JOIN student_master sm ON sm.id = fi.student_id
        WHERE fi.id = ? AND fi.school_id = ? AND fi.status != '4'
      `;
      const invCheckParams = [id, schoolId];
      if (cleanBranchId) {
        invCheckSql += ` AND COALESCE(fi.branch_id, sm.branch_id) = ?`;
        invCheckParams.push(cleanBranchId);
      }
      const [invRows] = await connection.query(invCheckSql, invCheckParams);
      if (invRows.length === 0) {
        await connection.rollback();
        return false;
      }

      await connection.query(`UPDATE fee_invoice_items SET status = 4 WHERE invoice_id = ?`, [id]);
      await connection.query(`UPDATE fee_payments SET status = 4 WHERE invoice_id = ? AND school_id = ?`, [id, schoolId]);
      await connection.query(
        `UPDATE lib_fines SET fee_invoice_id = NULL WHERE school_id = ? AND fee_invoice_id = ? AND status != 4`,
        [Number(schoolId), Number(id)]
      );

      let updateSql = `
        UPDATE fee_invoices fi
        LEFT JOIN student_master sm ON sm.id = fi.student_id
        SET fi.status = '4', fi.updated_at = NOW()
        WHERE fi.id = ? AND fi.school_id = ?
      `;
      const updateParams = [id, schoolId];
      if (cleanBranchId) {
        updateSql += ` AND COALESCE(fi.branch_id, sm.branch_id) = ?`;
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
  // 5. FEE PAYMENTS & COLLECTION STATS
  // =========================================================

  static async getCollectionStats(schoolId, branchId = null, academicYearId = null) {
    const normalizedBranchId = DataScope.parseBranchId(branchId);
    const normalizedAcademicYearId =
      academicYearId && String(academicYearId).toLowerCase() !== 'all' ? Number(academicYearId) : null;

    let paymentWhere = `WHERE fp.school_id = ?`;
    const payParams = [schoolId];
    if (normalizedBranchId) {
      paymentWhere += ` AND COALESCE(fp.branch_id, sm.branch_id) = ?`;
      payParams.push(normalizedBranchId);
    }
    if (normalizedAcademicYearId) {
      paymentWhere += ` AND COALESCE(fi.academic_year_id, sm.academic_year) = ?`;
      payParams.push(normalizedAcademicYearId);
    }

    // Total collected
    const [collectedRes] = await pool.query(
      `SELECT COALESCE(SUM(fp.amount_paid), 0) AS total_collected 
       FROM fee_payments fp 
       LEFT JOIN student_master sm ON sm.id = fp.student_id 
       LEFT JOIN fee_invoices fi ON fi.id = fp.invoice_id 
       ${paymentWhere}`,
      payParams
    );

    let invWhere = `WHERE fi.school_id = ? AND fi.status != '4'`;
    const invParams = [schoolId];
    if (normalizedBranchId) {
      invWhere += ` AND COALESCE(fi.branch_id, sm.branch_id) = ?`;
      invParams.push(normalizedBranchId);
    }
    if (normalizedAcademicYearId) {
      invWhere += ` AND COALESCE(fi.academic_year_id, sm.academic_year) = ?`;
      invParams.push(normalizedAcademicYearId);
    }

    // Total invoiced & pending dues
    const [invoiceRes] = await pool.query(
      `SELECT 
         COALESCE(SUM(fi.total_amount), 0) AS total_invoiced,
         COALESCE(SUM(fi.due_amount), 0) AS total_due,
         COUNT(fi.id) AS total_invoices,
         COUNT(CASE WHEN fi.status = 'Paid' THEN 1 END) AS paid_invoices,
         COUNT(CASE WHEN fi.status = 'Unpaid' THEN 1 END) AS unpaid_invoices,
         COUNT(CASE WHEN fi.status = 'Partial' THEN 1 END) AS partial_invoices,
         COUNT(CASE WHEN fi.status = 'Overdue' OR (fi.status = 'Unpaid' AND fi.due_date < CURDATE()) THEN 1 END) AS overdue_invoices
       FROM fee_invoices fi 
       LEFT JOIN student_master sm ON sm.id = fi.student_id 
       ${invWhere}`,
      invParams
    );

    // Today's collection
    const todayParams = [schoolId];
    let todayWhere = `WHERE fp.school_id = ? AND DATE(fp.payment_date) = CURDATE()`;
    if (normalizedBranchId) {
      todayWhere += ` AND COALESCE(fp.branch_id, sm.branch_id) = ?`;
      todayParams.push(normalizedBranchId);
    }
    if (normalizedAcademicYearId) {
      todayWhere += ` AND COALESCE(fi.academic_year_id, sm.academic_year) = ?`;
      todayParams.push(normalizedAcademicYearId);
    }
    const [todayRes] = await pool.query(
      `SELECT COALESCE(SUM(fp.amount_paid), 0) AS today_collected 
       FROM fee_payments fp 
       LEFT JOIN student_master sm ON sm.id = fp.student_id 
       LEFT JOIN fee_invoices fi ON fi.id = fp.invoice_id 
       ${todayWhere}`,
      todayParams
    );

    // This month's collection
    const monthParams = [schoolId];
    let monthWhere = `WHERE fp.school_id = ? 
       AND MONTH(fp.payment_date) = MONTH(CURDATE()) 
       AND YEAR(fp.payment_date) = YEAR(CURDATE())`;
    if (normalizedBranchId) {
      monthWhere += ` AND COALESCE(fp.branch_id, sm.branch_id) = ?`;
      monthParams.push(normalizedBranchId);
    }
    if (normalizedAcademicYearId) {
      monthWhere += ` AND COALESCE(fi.academic_year_id, sm.academic_year) = ?`;
      monthParams.push(normalizedAcademicYearId);
    }
    const [monthRes] = await pool.query(
      `SELECT COALESCE(SUM(fp.amount_paid), 0) AS month_collected 
       FROM fee_payments fp 
       LEFT JOIN student_master sm ON sm.id = fp.student_id 
       LEFT JOIN fee_invoices fi ON fi.id = fp.invoice_id 
       ${monthWhere}`,
      monthParams
    );

    return {
      totalCollected: parseFloat(collectedRes[0]?.total_collected || 0),
      totalInvoiced: parseFloat(invoiceRes[0]?.total_invoiced || 0),
      totalDue: parseFloat(invoiceRes[0]?.total_due || 0),
      todayCollected: parseFloat(todayRes[0]?.today_collected || 0),
      monthCollected: parseFloat(monthRes[0]?.month_collected || 0),
      invoiceCounts: invoiceRes[0] || {},
    };
  }

  static async getAllPayments({ schoolId, branchId = null, academicYearId = null, studentId, invoiceId, paymentMethod, status, dateFrom, dateTo, search }) {
    const normalizedBranchId = DataScope.parseBranchId(branchId);
    const normalizedAcademicYearId =
      academicYearId && String(academicYearId).toLowerCase() !== 'all' ? Number(academicYearId) : null;

    let query = `
      SELECT 
        fp.id,
        fp.txn_no,
        fp.receipt_no,
        fp.school_id,
        COALESCE(fp.branch_id, sm.branch_id) AS branch_id,
        COALESCE(fi.academic_year_id, sm.academic_year) AS academic_year_id,
        brm.branch_name,
        brm.branch_code,
        fp.student_id,
        fp.invoice_id,
        fp.amount_paid,
        fp.late_fee_paid,
        fp.payment_method,
        fp.reference_no,
        fp.payment_date,
        fp.bank_name,
        fp.status,
        fp.bounced_penalty,
        fp.notes,
        fp.collected_by,
        fp.created_at,
        fp.receipt_file,
        sm.first_name,
        sm.last_name,
        sm.admission_number,
        sm.roll_number,
        cm.class_name,
        sec.section_name,
        fi.invoice_no,
        fi.title AS invoice_title,
        fi.total_amount AS invoice_total,
        fi.due_amount AS invoice_due,
        fi.status AS invoice_status
      FROM fee_payments fp
      INNER JOIN student_master sm ON sm.id = fp.student_id
      LEFT JOIN branch_master brm ON brm.id = COALESCE(fp.branch_id, sm.branch_id)
      LEFT JOIN class_master cm ON cm.id = sm.class
      LEFT JOIN section_master sec ON sec.id = sm.section
      LEFT JOIN fee_invoices fi ON fi.id = fp.invoice_id
      WHERE fp.school_id = ?
    `;
    const params = [schoolId];

    if (normalizedBranchId) {
      query += ` AND COALESCE(fp.branch_id, sm.branch_id) = ?`;
      params.push(normalizedBranchId);
    }
    if (normalizedAcademicYearId) {
      query += ` AND COALESCE(fi.academic_year_id, sm.academic_year) = ?`;
      params.push(normalizedAcademicYearId);
    }
    if (studentId) {
      query += ` AND fp.student_id = ?`;
      params.push(studentId);
    }
    if (invoiceId) {
      query += ` AND fp.invoice_id = ?`;
      params.push(invoiceId);
    }
    if (paymentMethod) {
      query += ` AND fp.payment_method = ?`;
      params.push(paymentMethod);
    }
    if (status) {
      query += ` AND fp.status = ?`;
      params.push(status);
    }
    if (dateFrom) {
      query += ` AND fp.payment_date >= ?`;
      params.push(dateFrom);
    }
    if (dateTo) {
      query += ` AND fp.payment_date <= ?`;
      params.push(dateTo);
    }
    if (search) {
      query += ` AND (fp.receipt_no LIKE ? OR fp.txn_no LIKE ? OR sm.first_name LIKE ? OR sm.last_name LIKE ? OR sm.admission_number LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    query += ` ORDER BY fp.id DESC`;
    const [payments] = await pool.query(query, params);
    return payments;
  }

  static async getPaymentById(id, schoolId, branchId = null) {
    let query = `
      SELECT 
        fp.*,
        COALESCE(fp.branch_id, sm.branch_id) AS branch_id,
        brm.branch_name,
        brm.branch_code,
        brm.address AS branch_address,
        sch.school_name,
        sch.school_logo,
        sch.address AS school_address,
        sch.phone_number AS school_phone,
        sch.email AS school_email,
        sm.first_name,
        sm.last_name,
        sm.admission_number,
        sm.roll_number,
        sm.primary_contact_number,
        sm.email_address,
        cm.class_name,
        sec.section_name,
        fi.invoice_no,
        fi.title AS invoice_title,
        fi.total_amount AS invoice_total,
        fi.due_amount AS invoice_due,
        ay.academic_year
      FROM fee_payments fp
      INNER JOIN student_master sm ON sm.id = fp.student_id
      LEFT JOIN school_master sch ON sch.id = fp.school_id
      LEFT JOIN branch_master brm ON brm.id = COALESCE(fp.branch_id, sm.branch_id)
      LEFT JOIN class_master cm ON cm.id = sm.class
      LEFT JOIN section_master sec ON sec.id = sm.section
      LEFT JOIN fee_invoices fi ON fi.id = fp.invoice_id
      LEFT JOIN academic_year_master ay ON ay.id = fi.academic_year_id
      WHERE fp.id = ? AND fp.school_id = ?
    `;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND COALESCE(fp.branch_id, sm.branch_id) = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(query, params);
    if (rows.length === 0) return null;

    const payment = rows[0];

    // Fetch invoice items breakdown
    if (payment.invoice_id) {
      const [items] = await pool.query(`SELECT * FROM fee_invoice_items WHERE invoice_id = ?`, [payment.invoice_id]);
      payment.items = items;
    } else {
      payment.items = [];
    }

    return payment;
  }

  /**
   * Fetches single or batch payment receipt data matching the ID Card data flow pattern
   */
  static async getReceiptData({ schoolId, branchId = null, paymentIds = [], paymentId = null, classId = null, sectionId = null }) {
    let ids = [];
    if (paymentId) {
      ids = [paymentId];
    } else if (Array.isArray(paymentIds) && paymentIds.length > 0) {
      ids = paymentIds.map((id) => parseInt(id, 10)).filter(Boolean);
    }

    let query = `
      SELECT 
        fp.*,
        COALESCE(fp.branch_id, sm.branch_id) AS branch_id,
        brm.branch_name,
        brm.branch_code,
        brm.address AS branch_address,
        sch.school_name,
        sch.school_logo,
        sch.address AS school_address,
        sch.phone_number AS school_phone,
        sch.email AS school_email,
        sm.first_name,
        sm.last_name,
        sm.admission_number,
        sm.roll_number,
        sm.primary_contact_number,
        sm.email_address,
        cm.class_name,
        sec.section_name,
        fi.invoice_no,
        fi.title AS invoice_title,
        fi.total_amount AS invoice_total,
        fi.due_amount AS invoice_due,
        ay.academic_year
      FROM fee_payments fp
      INNER JOIN student_master sm ON sm.id = fp.student_id
      LEFT JOIN school_master sch ON sch.id = fp.school_id
      LEFT JOIN branch_master brm ON brm.id = COALESCE(fp.branch_id, sm.branch_id)
      LEFT JOIN class_master cm ON cm.id = sm.class
      LEFT JOIN section_master sec ON sec.id = sm.section
      LEFT JOIN fee_invoices fi ON fi.id = fp.invoice_id
      LEFT JOIN academic_year_master ay ON ay.id = fi.academic_year_id
      WHERE fp.school_id = ?
    `;

    const params = [schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      query += ` AND COALESCE(fp.branch_id, sm.branch_id) = ?`;
      params.push(cleanBranchId);
    }

    if (ids.length > 0) {
      query += ` AND fp.id IN (?)`;
      params.push(ids);
    }

    if (classId) {
      query += ` AND sm.class = ?`;
      params.push(classId);
    }

    if (sectionId) {
      query += ` AND sm.section = ?`;
      params.push(sectionId);
    }

    query += ` ORDER BY fp.payment_date DESC, fp.id DESC`;

    const [payments] = await pool.query(query, params);
    if (!payments || payments.length === 0) return [];

    // Fetch invoice items breakdown for all invoices in the batch
    const invoiceIds = [...new Set(payments.map((p) => p.invoice_id).filter(Boolean))];
    if (invoiceIds.length > 0) {
      const [items] = await pool.query(
        `SELECT * FROM fee_invoice_items WHERE invoice_id IN (?)`,
        [invoiceIds]
      );
      const itemsByInvoice = {};
      items.forEach((item) => {
        if (!itemsByInvoice[item.invoice_id]) itemsByInvoice[item.invoice_id] = [];
        itemsByInvoice[item.invoice_id].push(item);
      });
      payments.forEach((payment) => {
        payment.items = itemsByInvoice[payment.invoice_id] || [];
      });
    } else {
      payments.forEach((payment) => {
        payment.items = [];
      });
    }

    return payments;
  }

  static async recordPayment({
    schoolId,
    branchId,
    studentId,
    invoiceId,
    amountPaid,
    paymentMethod,
    paymentDate,
    referenceNo,
    bankName,
    lateFeePaid,
    notes,
    collectedBy,
    receiptFile,
    status = 'Success',
  }) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      const cleanBranchId = DataScope.parseBranchId(branchId);

      // 1. Fetch invoice and linked fee structure partial-payment setting (with branch enforcement)
      let invLockSql = `
        SELECT 
          fi.*,
          sm.branch_id AS student_branch_id,
          CASE
            WHEN fs.id IS NOT NULL THEN fs.allow_partial_payment
            ELSE fi.allow_partial_payment
          END AS effective_allow_partial_payment
        FROM fee_invoices fi
        INNER JOIN student_master sm ON sm.id = fi.student_id
        LEFT JOIN fee_structures fs ON fs.id = fi.fee_structure_id
        WHERE fi.id = ? AND fi.school_id = ? AND fi.status != '4'
      `;
      const invLockParams = [invoiceId, schoolId];
      if (cleanBranchId) {
        invLockSql += ` AND COALESCE(fi.branch_id, sm.branch_id) = ?`;
        invLockParams.push(cleanBranchId);
      }
      invLockSql += ` FOR UPDATE`;

      const [invRows] = await connection.query(invLockSql, invLockParams);
      if (invRows.length === 0) {
        const err = new Error('Invoice not found.');
        err.statusCode = 404;
        throw err;
      }
      const invoice = invRows[0];

      const paidAmountNum = parseFloat(amountPaid) || 0;
      const lateFeeNum = parseFloat(lateFeePaid) || 0;
      const currentDueNum = parseFloat(invoice.due_amount);
      const roundedPaid = Math.round(paidAmountNum * 100) / 100;
      const roundedDue = Math.round(currentDueNum * 100) / 100;

      if (roundedDue <= 0 || String(invoice.status || '').toLowerCase() === 'paid') {
        const err = new Error('This invoice has already been paid in full.');
        err.statusCode = 400;
        throw err;
      }

      if (roundedPaid <= 0) {
        const err = new Error('Please provide a valid payment amount greater than zero.');
        err.statusCode = 400;
        throw err;
      }

      if (roundedPaid > roundedDue + 0.001) {
        const err = new Error(
          `Payment amount (₹${roundedPaid.toFixed(2)}) cannot exceed the outstanding balance due (₹${roundedDue.toFixed(2)}).`
        );
        err.statusCode = 400;
        throw err;
      }

      const isPartialAllowed = this.isPartialPaymentAllowed(invoice.effective_allow_partial_payment) === 1;

      if (!isPartialAllowed && Math.abs(roundedPaid - roundedDue) > 0.001) {
        const err = new Error(
          `Partial payment is not allowed for this fee structure. You must pay the full outstanding amount of ₹${roundedDue.toFixed(2)}.`
        );
        err.statusCode = 400;
        throw err;
      }

      // 2. Generate Receipt & Txn No
      const datePrefix = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const randNum = Math.floor(1000 + Math.random() * 9000);
      const receiptNo = `REC-${datePrefix}-${randNum}`;
      const txnNo = `TXN-${datePrefix}-${randNum}`;
      const paymentBranchId =
        DataScope.parseBranchId(invoice.branch_id) ||
        DataScope.parseBranchId(invoice.student_branch_id) ||
        cleanBranchId ||
        null;
      const paymentStatus = status || 'Success';

      const [payRes] = await connection.query(
        `INSERT INTO fee_payments (
           txn_no, receipt_no, school_id, branch_id, student_id, invoice_id,
           amount_paid, late_fee_paid, payment_method, reference_no,
           payment_date, bank_name, status, notes, collected_by, receipt_file, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [
          txnNo,
          receiptNo,
          schoolId,
          paymentBranchId,
          invoice.student_id,
          invoiceId,
          paidAmountNum,
          lateFeeNum,
          paymentMethod || 'Cash',
          referenceNo || null,
          paymentDate || new Date().toISOString().split('T')[0],
          bankName || null,
          paymentStatus,
          notes || null,
          collectedBy || null,
          receiptFile || null,
        ]
      );

      const paymentId = payRes.insertId;

      // 3. Update Invoice totals & status
      let newTotalPaid = parseFloat(invoice.paid_amount || 0);
      let newDueAmount = parseFloat(invoice.due_amount || 0);
      let newStatus = invoice.status;

      if (paymentStatus === 'Pending Verification') {
        newStatus = 'Pending Verification';
      } else {
        newTotalPaid = parseFloat(invoice.paid_amount || 0) + paidAmountNum;
        newDueAmount = Math.max(0, parseFloat(invoice.total_amount || 0) - newTotalPaid);
        newStatus = newDueAmount <= 0 ? 'Paid' : newTotalPaid > 0 ? 'Partial' : 'Unpaid';
      }

      await connection.query(
        `UPDATE fee_invoices SET 
           paid_amount = ?,
           due_amount = ?,
           status = ?
         WHERE id = ? AND school_id = ?`,
        [newTotalPaid, newDueAmount, newStatus, invoiceId, schoolId]
      );

      if (paymentStatus !== 'Pending Verification') {
        await this.syncLinkedLibraryFine(connection, schoolId, invoiceId, newTotalPaid);
      }

      await connection.commit();
      return {
        paymentId,
        receiptNo,
        txnNo,
        amountPaid: paidAmountNum,
        newDueAmount,
        newStatus,
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Verify / Approve or Reject Fee Payment (Offline / Receipt Proof Verification)
   */
  static async verifyPayment({ paymentId, schoolId, branchId = null, action, rejectionReason, verifiedBy }) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      // 1. Fetch the payment record with strict branch enforcement
      const cleanBranchId = DataScope.parseBranchId(branchId);
      let paySql = `
        SELECT fp.*
        FROM fee_payments fp
        LEFT JOIN student_master sm ON sm.id = fp.student_id
        WHERE fp.id = ? AND fp.school_id = ?
      `;
      const payParams = [paymentId, schoolId];
      if (cleanBranchId) {
        paySql += ` AND COALESCE(fp.branch_id, sm.branch_id) = ?`;
        payParams.push(cleanBranchId);
      }
      const [payRows] = await connection.query(paySql, payParams);
      if (payRows.length === 0) {
        const err = new Error('Fee payment record not found.');
        err.statusCode = 404;
        throw err;
      }
      const payment = payRows[0];

      if (payment.status !== 'Pending Verification' && payment.status !== 'pending') {
        throw new Error(`This payment has already been processed with status: ${payment.status}`);
      }

      const invoiceId = payment.invoice_id;
      let newPaymentStatus = 'Success';
      let updateNote = payment.notes || '';

      if (action === 'approve') {
        if (invoiceId) {
          const [invCheckRows] = await connection.query(
            `SELECT 
               fi.*,
               CASE
                 WHEN fs.id IS NOT NULL THEN fs.allow_partial_payment
                 ELSE fi.allow_partial_payment
               END AS effective_allow_partial_payment
             FROM fee_invoices fi
             LEFT JOIN fee_structures fs ON fs.id = fi.fee_structure_id
             WHERE fi.id = ? AND fi.school_id = ?`,
            [invoiceId, schoolId]
          );
          if (invCheckRows.length > 0) {
            const invCheck = invCheckRows[0];
            const isPartialAllowed = this.isPartialPaymentAllowed(invCheck.effective_allow_partial_payment) === 1;
            const currentDue = Math.round(parseFloat(invCheck.due_amount) * 100) / 100;
            const payAmt = Math.round(parseFloat(payment.amount_paid) * 100) / 100;
            if (!isPartialAllowed && Math.abs(payAmt - currentDue) > 0.001) {
              const err = new Error(
                `Cannot approve partial payment (₹${payAmt.toFixed(2)}): This fee structure allows Full Payment Only (₹${currentDue.toFixed(2)}).`
              );
              err.statusCode = 400;
              throw err;
            }
          }
        }
        newPaymentStatus = 'Success';
        updateNote = updateNote ? `${updateNote} [Verified by Admin]` : 'Verified by Admin';
      } else if (action === 'reject') {
        newPaymentStatus = 'Rejected';
        const reasonStr = rejectionReason ? `: ${rejectionReason}` : '';
        updateNote = updateNote ? `${updateNote} [Rejected by Admin${reasonStr}]` : `Rejected by Admin${reasonStr}`;
      } else {
        throw new Error('Invalid verification action. Must be "approve" or "reject".');
      }

      // 2. Update the payment record
      await connection.query(
        `UPDATE fee_payments SET 
           status = ?, 
           notes = ?, 
           collected_by = COALESCE(?, collected_by)
         WHERE id = ? AND school_id = ?`,
        [newPaymentStatus, updateNote, verifiedBy || null, paymentId, schoolId]
      );

      // 3. Recalculate Invoice totals and status if linked to an invoice
      let updatedInvoice = null;
      if (invoiceId) {
        const [invRows] = await connection.query(
          `SELECT * FROM fee_invoices WHERE id = ? AND school_id = ?`,
          [invoiceId, schoolId]
        );
        if (invRows.length > 0) {
          const invoice = invRows[0];

          // Calculate total verified paid amount from all successful payments for this invoice
          const [sumRows] = await connection.query(
            `SELECT COALESCE(SUM(amount_paid), 0) AS total_approved 
             FROM fee_payments 
             WHERE invoice_id = ? AND school_id = ? AND status IN ('Success', 'success', 'Verified')`,
            [invoiceId, schoolId]
          );
          const totalApproved = parseFloat(sumRows[0]?.total_approved || 0);

          // Check if there are any remaining pending verification payments
          const [pendingRows] = await connection.query(
            `SELECT COUNT(*) AS pending_count 
             FROM fee_payments 
             WHERE invoice_id = ? AND school_id = ? AND status IN ('Pending Verification', 'pending')`,
            [invoiceId, schoolId]
          );
          const pendingCount = parseInt(pendingRows[0]?.pending_count || 0, 10);

          const invoiceTotal = parseFloat(invoice.total_amount || 0);
          const newDue = Math.max(0, invoiceTotal - totalApproved);

          let newInvoiceStatus = 'Unpaid';
          if (pendingCount > 0) {
            newInvoiceStatus = 'Pending Verification';
          } else if (newDue <= 0) {
            newInvoiceStatus = 'Paid';
          } else if (totalApproved > 0) {
            newInvoiceStatus = 'Partial';
          } else {
            newInvoiceStatus = 'Unpaid';
          }

          await connection.query(
            `UPDATE fee_invoices SET 
               paid_amount = ?, 
               due_amount = ?, 
               status = ? 
             WHERE id = ? AND school_id = ?`,
            [totalApproved, newDue, newInvoiceStatus, invoiceId, schoolId]
          );

          await this.syncLinkedLibraryFine(connection, schoolId, invoiceId, totalApproved);

          updatedInvoice = {
            id: invoiceId,
            paidAmount: totalApproved,
            dueAmount: newDue,
            status: newInvoiceStatus,
          };
        }
      }

      await connection.commit();
      return {
        paymentId,
        newStatus: newPaymentStatus,
        updatedInvoice,
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Keep any lib_fines record linked via fee_invoice_id in sync when a fee invoice
   * is paid directly (Admin / Online) or approved via receipt verification.
   */
  static async syncLinkedLibraryFine(connection, schoolId, invoiceId, totalPaidAmount) {
    if (!invoiceId || !schoolId) return;
    try {
      const [fineRows] = await connection.query(
        `SELECT id, assessed_amount, waived_amount, paid_amount, fine_status
         FROM lib_fines
         WHERE fee_invoice_id = ? AND school_id = ? AND status != 4 AND fine_status != 'WAIVED'
         FOR UPDATE`,
        [Number(invoiceId), Number(schoolId)]
      );
      if (!fineRows || fineRows.length === 0) return;

      for (const fine of fineRows) {
        const assessed = Number(fine.assessed_amount || 0);
        const waived = Number(fine.waived_amount || 0);
        const maxPayable = Math.max(0, Number((assessed - waived).toFixed(2)));
        const syncedPaid = Math.min(maxPayable, Math.max(0, Number(Number(totalPaidAmount || 0).toFixed(2))));

        let syncedStatus = 'UNPAID';
        if (syncedPaid + waived >= assessed - 0.009) {
          syncedStatus = 'PAID';
        } else if (syncedPaid > 0 || waived > 0) {
          syncedStatus = 'PARTIAL';
        }

        await connection.query(
          `UPDATE lib_fines
           SET paid_amount = ?,
               fine_status = ?
           WHERE id = ? AND school_id = ?`,
          [syncedPaid, syncedStatus, fine.id, Number(schoolId)]
        );
      }
    } catch (err) {
      if (err?.code === 'ER_NO_SUCH_TABLE') {
        return;
      }
      throw err;
    }
  }
}

module.exports = AdminFeesModel;
