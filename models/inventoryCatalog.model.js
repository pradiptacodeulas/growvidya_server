const crypto = require('crypto');
const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');
const InventoryStockModel = require('./inventoryStock.model');
const { parseOptInPagination, formatPaginatedResult } = require('../utils/inventoryPagination.util');

class InventoryCatalogModel {
  // =========================================================
  // 0. SHARED STATUS & ACTIVE-REFERENCE VALIDATION HELPERS
  //    Standard: 1 = Active, 2 = Inactive, 4 = Soft Delete
  // =========================================================
  static normalizeMasterStatus(value) {
    if (value === undefined || value === null || value === '') return 1;
    const num = Number(value);
    if (num !== 1 && num !== 2) {
      const err = new Error('Invalid status value. Allowed values are 1 (Active) or 2 (Inactive).');
      err.statusCode = 400;
      throw err;
    }
    return num;
  }

  static async validateCategoryReference(schoolId, resolvedBranchId, categoryId, { allowInactive = false } = {}) {
    const parsedId = Number(categoryId);
    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      const err = new Error('A valid category is required.');
      err.statusCode = 400;
      throw err;
    }
    const params = [parsedId, Number(schoolId)];
    let branchSql = '';
    const parsedBranchId = DataScope.parseBranchId(resolvedBranchId);
    if (parsedBranchId) {
      branchSql = ' AND branch_id = ?';
      params.push(parsedBranchId);
    }
    const statusClause = allowInactive ? 'status != 4' : 'status = 1';
    const [rows] = await pool.query(
      `SELECT id FROM inv_categories WHERE id = ? AND school_id = ? AND ${statusClause} ${branchSql} LIMIT 1`,
      params
    );
    if (rows.length === 0) {
      const err = new Error('Selected category is invalid or inactive for this campus.');
      err.statusCode = 400;
      throw err;
    }
    return parsedId;
  }

  static async validateUnitReference(schoolId, resolvedBranchId, unitId, label = 'Unit of measure', { allowInactive = false } = {}) {
    const parsedId = Number(unitId);
    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      const err = new Error(`A valid ${label.toLowerCase()} is required.`);
      err.statusCode = 400;
      throw err;
    }
    const params = [parsedId, Number(schoolId)];
    let branchSql = '';
    const parsedBranchId = DataScope.parseBranchId(resolvedBranchId);
    if (parsedBranchId) {
      branchSql = ' AND branch_id = ?';
      params.push(parsedBranchId);
    }
    const statusClause = allowInactive ? 'status != 4' : 'status = 1';
    const [rows] = await pool.query(
      `SELECT id FROM inv_units WHERE id = ? AND school_id = ? AND ${statusClause} ${branchSql} LIMIT 1`,
      params
    );
    if (rows.length === 0) {
      const err = new Error(`Selected ${label.toLowerCase()} is invalid or inactive for this campus.`);
      err.statusCode = 400;
      throw err;
    }
    return parsedId;
  }

  static buildMutationBranchClause(columnName, scopedBranchId = null) {
    const parsedBranchId = DataScope.parseBranchId(scopedBranchId);
    if (!parsedBranchId) {
      return { sql: '', params: [] };
    }
    return {
      sql: ` AND ${columnName} = ?`,
      params: [parsedBranchId],
    };
  }

  static requireConcreteBranchId(rawBranchId) {
    const parsed = DataScope.parseBranchId(rawBranchId);
    if (!parsed) {
      const err = new Error('Please select a campus branch before creating inventory records.');
      err.statusCode = 400;
      throw err;
    }
    return parsed;
  }

  static async validateActiveItemIds(conn, schoolId, itemIds, { allowInactive = false, branchId = null } = {}) {
    const uniqueIds = [...new Set((itemIds || []).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))];
    if (uniqueIds.length === 0) return [];
    const statusClause = allowInactive ? 'status != 4' : 'status = 1';
    const params = [uniqueIds, Number(schoolId)];
    let branchSql = '';
    const parsedBranchId = DataScope.parseBranchId(branchId);
    if (parsedBranchId) {
      branchSql = ' AND branch_id = ?';
      params.push(parsedBranchId);
    }
    const [rows] = await conn.query(
      `SELECT id, branch_id FROM inv_items WHERE id IN (?) AND school_id = ? AND ${statusClause}${branchSql}`,
      params
    );
    if (rows.length !== uniqueIds.length) {
      const err = new Error('One or more selected catalog items are invalid, inactive, or do not belong to this campus.');
      err.statusCode = 400;
      throw err;
    }
    return rows;
  }

  static async validateActiveSupplier(conn, schoolId, supplierId, { branchId = null } = {}) {
    const parsedId = Number(supplierId);
    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      const err = new Error('A valid supplier is required.');
      err.statusCode = 400;
      throw err;
    }
    const params = [parsedId, Number(schoolId)];
    let branchSql = '';
    const parsedBranchId = DataScope.parseBranchId(branchId);
    if (parsedBranchId) {
      branchSql = ' AND branch_id = ?';
      params.push(parsedBranchId);
    }
    const [rows] = await conn.query(
      `SELECT id, branch_id FROM inv_suppliers WHERE id = ? AND school_id = ? AND status = 1${branchSql} LIMIT 1`,
      params
    );
    if (rows.length === 0) {
      const err = new Error('Selected supplier is invalid, inactive, or does not belong to this campus.');
      err.statusCode = 400;
      throw err;
    }
    return rows[0];
  }

  // =========================================================
  // 1. CATEGORIES (inv_categories)
  // =========================================================
  static async getCategories(schoolId, branchId = null, query = {}) {
    const { search = '', status = '' } = query || {};
    const pg = parseOptInPagination(query);
    const parsedBranchId = DataScope.parseBranchId(branchId);

    const selectParams = [];
    const itemCountBranchSql = parsedBranchId ? ' AND i.branch_id = ?' : '';
    if (parsedBranchId) {
      selectParams.push(parsedBranchId);
    }

    const selectSql = `
      SELECT c.*,
             dit.type_name AS default_item_type_name,
             dit.type_code AS default_item_type_code,
             bm.branch_name,
             (SELECT COUNT(*) FROM inv_items i WHERE i.category_id = c.id AND i.school_id = c.school_id AND i.status != 4${itemCountBranchSql}) AS item_count
      FROM inv_categories c
      LEFT JOIN inv_item_types dit ON c.default_item_type_id = dit.id
      LEFT JOIN branch_master bm ON c.branch_id = bm.id
    `;
    let whereSql = ` WHERE c.school_id = ?`;
    const params = [schoolId];

    if (parsedBranchId) {
      whereSql += ` AND c.branch_id = ?`;
      params.push(parsedBranchId);
    }

    if (status !== undefined && status !== '') {
      whereSql += ` AND c.status = ?`;
      params.push(Number(status));
    } else {
      whereSql += ` AND c.status != 4`;
    }

    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (c.category_name LIKE ? OR c.category_code LIKE ?)`;
      params.push(q, q);
    }

    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total FROM inv_categories c ${whereSql}`,
        params
      );
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY c.id DESC LIMIT ? OFFSET ?`,
        [...selectParams, ...params, pg.limit, pg.offset]
      );
      return formatPaginatedResult(rows, countRow?.total || 0, pg);
    }

    const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY c.id DESC`, [...selectParams, ...params]);
    return rows;
  }

  static async createCategory(schoolId, payload) {
    const categoryName = String(payload.category_name || '').trim();
    const categoryCode = String(payload.category_code || '').trim().toUpperCase();
    if (!categoryName || !categoryCode) {
      const err = new Error('Category name and category code are required.');
      err.statusCode = 400;
      throw err;
    }

    const resolvedBranchId = InventoryCatalogModel.requireConcreteBranchId(payload.branch_id);

    const isDup = await DataScope.checkDuplicate({
      table: 'inv_categories',
      schoolId,
      branchId: resolvedBranchId,
      field: 'category_code',
      value: categoryCode,
      allowLegacyNull: false,
    });
    if (isDup) {
      const err = new Error(`Category code "${categoryCode}" already exists in this campus.`);
      err.statusCode = 409;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);
    let defaultItemTypeId = null;
    let defaultItemTypeCode = payload.default_item_type ? String(payload.default_item_type).trim().toUpperCase() : null;
    if (payload.default_item_type_id !== undefined && payload.default_item_type_id !== null && payload.default_item_type_id !== '') {
      const validatedType = await InventoryCatalogModel.validateItemTypeReference(
        schoolId,
        resolvedBranchId,
        payload.default_item_type_id
      );
      defaultItemTypeId = validatedType.id;
      defaultItemTypeCode = validatedType.type_code;
    }

    const [res] = await pool.query(
      `INSERT INTO inv_categories (
        school_id, branch_id, category_name, category_code, default_item_type_id, default_item_type, description, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        schoolId,
        resolvedBranchId,
        categoryName,
        categoryCode,
        defaultItemTypeId,
        defaultItemTypeCode,
        payload.description || null,
        safeStatus,
      ]
    );
    return res.insertId;
  }

  static async updateCategory(id, schoolId, payload, scopedBranchId = null, isSuperAdmin = false) {
    const categoryName = String(payload.category_name || '').trim();
    const categoryCode = String(payload.category_code || '').trim().toUpperCase();
    if (!categoryName || !categoryCode) {
      const err = new Error('Category name and category code are required.');
      err.statusCode = 400;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);
    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', scopedBranchId);

    const [existingRows] = await pool.query(
      `SELECT id, branch_id, default_item_type_id FROM inv_categories WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql} LIMIT 1`,
      [id, schoolId, ...branchGuard.params]
    );
    if (existingRows.length === 0) {
      const err = new Error('Category not found or you do not have permission to modify it.');
      err.statusCode = 404;
      throw err;
    }
    const existing = existingRows[0];
    const resolvedBranchId = DataScope.parseBranchId(existing.branch_id) || DataScope.parseBranchId(scopedBranchId);

    const isDup = await DataScope.checkDuplicate({
      table: 'inv_categories',
      schoolId,
      branchId: resolvedBranchId,
      field: 'category_code',
      value: categoryCode,
      excludeId: id,
      allowLegacyNull: false,
    });
    if (isDup) {
      const err = new Error(`Category code "${categoryCode}" already exists in this campus.`);
      err.statusCode = 409;
      throw err;
    }

    let defaultItemTypeId = null;
    let defaultItemTypeCode = payload.default_item_type ? String(payload.default_item_type).trim().toUpperCase() : null;
    if (payload.default_item_type_id !== undefined && payload.default_item_type_id !== null && payload.default_item_type_id !== '') {
      const allowInactiveDefaultType =
        safeStatus === 2 && Number(existing.default_item_type_id) === Number(payload.default_item_type_id);
      const validatedType = await InventoryCatalogModel.validateItemTypeReference(
        schoolId,
        resolvedBranchId,
        payload.default_item_type_id,
        { allowInactive: allowInactiveDefaultType }
      );
      defaultItemTypeId = validatedType.id;
      defaultItemTypeCode = validatedType.type_code;
    }

    const [res] = await pool.query(
      `UPDATE inv_categories
       SET category_name = ?, category_code = ?,
           default_item_type_id = ?, default_item_type = ?, description = ?, status = ?
       WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
      [
        categoryName,
        categoryCode,
        defaultItemTypeId,
        defaultItemTypeCode,
        payload.description || null,
        safeStatus,
        id,
        schoolId,
        ...branchGuard.params,
      ]
    );
    return res.affectedRows > 0;
  }

  static async deleteCategory(id, schoolId, scopedBranchId = null, isSuperAdmin = false) {
    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', scopedBranchId, isSuperAdmin);
    const [existingRows] = await pool.query(
      `SELECT id FROM inv_categories WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql} LIMIT 1`,
      [id, schoolId, ...branchGuard.params]
    );
    if (existingRows.length === 0) {
      const err = new Error('Category not found or you do not have permission to delete it.');
      err.statusCode = 404;
      throw err;
    }

    const [items] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM inv_items WHERE category_id = ? AND school_id = ? AND status != 4`,
      [id, schoolId]
    );
    if (Number(items[0]?.cnt || 0) > 0) {
      const err = new Error('Cannot delete category because active items are linked to it.');
      err.statusCode = 400;
      throw err;
    }
    const [res] = await pool.query(
      `UPDATE inv_categories SET status = 4 WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
      [id, schoolId, ...branchGuard.params]
    );
    return res.affectedRows > 0;
  }

  // =========================================================
  // 2. UNITS OF MEASURE (inv_units)
  // =========================================================
  static async getUnits(schoolId, branchId = null, query = {}) {
    const { search = '', status = '' } = query || {};
    const pg = parseOptInPagination(query);

    const parsedBranchId = DataScope.parseBranchId(branchId);
    let whereSql = ` WHERE school_id = ?`;
    const params = [schoolId];
    if (parsedBranchId) {
      whereSql += ` AND branch_id = ?`;
      params.push(parsedBranchId);
    }
    if (status !== undefined && status !== '') {
      whereSql += ` AND status = ?`;
      params.push(Number(status));
    } else {
      whereSql += ` AND status != 4`;
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (unit_name LIKE ? OR unit_symbol LIKE ?)`;
      params.push(q, q);
    }

    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total FROM inv_units ${whereSql}`,
        params
      );
      const [rows] = await pool.query(
        `SELECT * FROM inv_units ${whereSql} ORDER BY unit_name ASC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      return formatPaginatedResult(rows, countRow?.total || 0, pg);
    }

    const [rows] = await pool.query(
      `SELECT * FROM inv_units ${whereSql} ORDER BY unit_name ASC`,
      params
    );
    return rows;
  }

  static async createUnit(schoolId, payload) {
    const unitName = String(payload.unit_name || '').trim();
    const unitSymbol = String(payload.unit_symbol || '').trim().toUpperCase();
    if (!unitName || !unitSymbol) {
      const err = new Error('Unit name and symbol are required.');
      err.statusCode = 400;
      throw err;
    }

    const resolvedBranchId = InventoryCatalogModel.requireConcreteBranchId(payload.branch_id);

    const isDup = await DataScope.checkDuplicate({
      table: 'inv_units',
      schoolId,
      branchId: resolvedBranchId,
      field: 'unit_symbol',
      value: unitSymbol,
      allowLegacyNull: false,
    });
    if (isDup) {
      const err = new Error(`Unit symbol "${unitSymbol}" already exists in this campus.`);
      err.statusCode = 409;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);
    const [res] = await pool.query(
      `INSERT INTO inv_units (school_id, branch_id, unit_name, unit_symbol, allow_decimal, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        schoolId,
        resolvedBranchId,
        unitName,
        unitSymbol,
        Number(payload.allow_decimal) ? 1 : 0,
        safeStatus,
      ]
    );
    return res.insertId;
  }

  static async updateUnit(id, schoolId, payload, scopedBranchId = null, isSuperAdmin = false) {
    const unitName = String(payload.unit_name || '').trim();
    const unitSymbol = String(payload.unit_symbol || '').trim().toUpperCase();
    if (!unitName || !unitSymbol) {
      const err = new Error('Unit name and symbol are required.');
      err.statusCode = 400;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);
    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', scopedBranchId);

    const [existingRows] = await pool.query(
      `SELECT id, branch_id FROM inv_units WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql} LIMIT 1`,
      [id, schoolId, ...branchGuard.params]
    );
    if (existingRows.length === 0) {
      const err = new Error('Unit of measure not found or you do not have permission to modify it.');
      err.statusCode = 404;
      throw err;
    }
    const existingBranchId = DataScope.parseBranchId(existingRows[0].branch_id) || DataScope.parseBranchId(scopedBranchId);

    const isDup = await DataScope.checkDuplicate({
      table: 'inv_units',
      schoolId,
      branchId: existingBranchId,
      field: 'unit_symbol',
      value: unitSymbol,
      excludeId: id,
      allowLegacyNull: false,
    });
    if (isDup) {
      const err = new Error(`Unit symbol "${unitSymbol}" already exists in this campus.`);
      err.statusCode = 409;
      throw err;
    }

    const [res] = await pool.query(
      `UPDATE inv_units
       SET unit_name = ?, unit_symbol = ?, allow_decimal = ?, status = ?
       WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
      [
        unitName,
        unitSymbol,
        Number(payload.allow_decimal) ? 1 : 0,
        safeStatus,
        id,
        schoolId,
        ...branchGuard.params,
      ]
    );
    return res.affectedRows > 0;
  }

  static async deleteUnit(id, schoolId, scopedBranchId = null, isSuperAdmin = false) {
    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', scopedBranchId, isSuperAdmin);
    const [existingRows] = await pool.query(
      `SELECT id FROM inv_units WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql} LIMIT 1`,
      [id, schoolId, ...branchGuard.params]
    );
    if (existingRows.length === 0) {
      const err = new Error('Unit of measure not found or you do not have permission to delete it.');
      err.statusCode = 404;
      throw err;
    }

    const [items] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM inv_items WHERE (base_unit_id = ? OR purchase_unit_id = ?) AND school_id = ? AND status != 4`,
      [id, id, schoolId]
    );
    if (Number(items[0]?.cnt || 0) > 0) {
      const err = new Error('Cannot delete UOM because active items use it.');
      err.statusCode = 400;
      throw err;
    }
    const [res] = await pool.query(
      `UPDATE inv_units SET status = 4 WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
      [id, schoolId, ...branchGuard.params]
    );
    return res.affectedRows > 0;
  }

  // =========================================================
  // 2B. STORE TYPES MASTER (inv_store_types)
  // =========================================================
  static async getStoreTypes(schoolId, branchId = null, query = {}) {
    const { search = '', status = '' } = query || {};
    const pg = parseOptInPagination(query);
    const parsedBranchId = DataScope.parseBranchId(branchId);

    const selectParams = [];
    const storeCountBranchSql = parsedBranchId ? ' AND s.branch_id = ?' : '';
    if (parsedBranchId) {
      selectParams.push(parsedBranchId);
    }

    const selectSql = `
      SELECT st.*,
             bm.branch_name,
             (SELECT COUNT(*) FROM inv_stores s WHERE s.store_type_id = st.id AND s.school_id = st.school_id AND s.status != 4${storeCountBranchSql}) AS store_count
      FROM inv_store_types st
      LEFT JOIN branch_master bm ON st.branch_id = bm.id
    `;
    let whereSql = ` WHERE st.school_id = ?`;
    const params = [schoolId];

    if (parsedBranchId) {
      whereSql += ` AND st.branch_id = ?`;
      params.push(parsedBranchId);
    }

    if (status !== undefined && status !== '') {
      whereSql += ` AND st.status = ?`;
      params.push(Number(status));
    } else {
      whereSql += ` AND st.status != 4`;
    }

    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (st.type_name LIKE ? OR st.type_code LIKE ?)`;
      params.push(q, q);
    }

    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total FROM inv_store_types st ${whereSql}`,
        params
      );
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY st.id DESC LIMIT ? OFFSET ?`,
        [...selectParams, ...params, pg.limit, pg.offset]
      );
      return formatPaginatedResult(rows, countRow?.total || 0, pg);
    }

    const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY st.id DESC`, [...selectParams, ...params]);
    return rows;
  }

  static async createStoreType(schoolId, payload) {
    const typeName = String(payload.type_name || '').trim();
    const typeCode = String(payload.type_code || '').trim().toUpperCase();
    if (!typeName || !typeCode) {
      const err = new Error('Store type name and code are required.');
      err.statusCode = 400;
      throw err;
    }

    const resolvedBranchId = InventoryCatalogModel.requireConcreteBranchId(payload.branch_id);

    const isDup = await DataScope.checkDuplicate({
      table: 'inv_store_types',
      schoolId,
      branchId: resolvedBranchId,
      field: 'type_code',
      value: typeCode,
      allowLegacyNull: false,
    });
    if (isDup) {
      const err = new Error(`Store type code "${typeCode}" already exists in this campus.`);
      err.statusCode = 409;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);
    const [res] = await pool.query(
      `INSERT INTO inv_store_types (school_id, branch_id, type_name, type_code, description, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        schoolId,
        resolvedBranchId,
        typeName,
        typeCode,
        payload.description ? String(payload.description).trim() : null,
        safeStatus,
      ]
    );
    return res.insertId;
  }

  static async updateStoreType(id, schoolId, payload, scopedBranchId = null, isSuperAdmin = false) {
    const typeName = String(payload.type_name || '').trim();
    const typeCode = String(payload.type_code || '').trim().toUpperCase();
    if (!typeName || !typeCode) {
      const err = new Error('Store type name and code are required.');
      err.statusCode = 400;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);
    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', scopedBranchId);

    const [existingRows] = await pool.query(
      `SELECT id, branch_id FROM inv_store_types WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql} LIMIT 1`,
      [id, schoolId, ...branchGuard.params]
    );
    if (existingRows.length === 0) {
      const err = new Error('Store type not found or you do not have permission to modify it.');
      err.statusCode = 404;
      throw err;
    }
    const existingBranchId = DataScope.parseBranchId(existingRows[0].branch_id) || DataScope.parseBranchId(scopedBranchId);

    const isDup = await DataScope.checkDuplicate({
      table: 'inv_store_types',
      schoolId,
      branchId: existingBranchId,
      field: 'type_code',
      value: typeCode,
      excludeId: id,
      allowLegacyNull: false,
    });
    if (isDup) {
      const err = new Error(`Store type code "${typeCode}" already exists in this campus.`);
      err.statusCode = 409;
      throw err;
    }

    const [res] = await pool.query(
      `UPDATE inv_store_types
       SET type_name = ?, type_code = ?, description = ?, status = ?
       WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
      [
        typeName,
        typeCode,
        payload.description ? String(payload.description).trim() : null,
        safeStatus,
        id,
        schoolId,
        ...branchGuard.params,
      ]
    );
    if (res.affectedRows === 0) {
      const err = new Error('Store type not found or you do not have permission to modify it.');
      err.statusCode = 404;
      throw err;
    }
    return true;
  }

  static async deleteStoreType(id, schoolId, scopedBranchId = null, isSuperAdmin = false) {
    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', scopedBranchId, isSuperAdmin);
    const [existingRows] = await pool.query(
      `SELECT id FROM inv_store_types WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql} LIMIT 1`,
      [id, schoolId, ...branchGuard.params]
    );
    if (existingRows.length === 0) {
      const err = new Error('Store type not found or you do not have permission to delete it.');
      err.statusCode = 404;
      throw err;
    }

    const [stores] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM inv_stores WHERE store_type_id = ? AND school_id = ? AND status != 4`,
      [id, schoolId]
    );
    if (Number(stores[0]?.cnt || 0) > 0) {
      const err = new Error('Cannot delete store type because active campus stores use it.');
      err.statusCode = 400;
      throw err;
    }
    const [res] = await pool.query(
      `UPDATE inv_store_types SET status = 4 WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
      [id, schoolId, ...branchGuard.params]
    );
    return res.affectedRows > 0;
  }

  // =========================================================
  // 2C. ITEM TYPES MASTER (inv_item_types)
  // =========================================================
  static async getItemTypes(schoolId, branchId = null, query = {}) {
    const { search = '', status = '' } = query || {};
    const pg = parseOptInPagination(query);
    const parsedBranchId = DataScope.parseBranchId(branchId);

    const selectParams = [];
    const itemCountBranchSql = parsedBranchId ? ' AND i.branch_id = ?' : '';
    if (parsedBranchId) {
      selectParams.push(parsedBranchId);
    }

    const selectSql = `
      SELECT it.*,
             bm.branch_name,
             (SELECT COUNT(*) FROM inv_items i WHERE i.item_type_id = it.id AND i.school_id = it.school_id AND i.status != 4${itemCountBranchSql}) AS item_count
      FROM inv_item_types it
      LEFT JOIN branch_master bm ON it.branch_id = bm.id
    `;
    let whereSql = ` WHERE it.school_id = ?`;
    const params = [schoolId];

    if (parsedBranchId) {
      whereSql += ` AND it.branch_id = ?`;
      params.push(parsedBranchId);
    }

    if (status !== undefined && status !== '') {
      whereSql += ` AND it.status = ?`;
      params.push(Number(status));
    } else {
      whereSql += ` AND it.status != 4`;
    }

    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (it.type_name LIKE ? OR it.type_code LIKE ? OR it.description LIKE ?)`;
      params.push(q, q, q);
    }

    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total FROM inv_item_types it ${whereSql}`,
        params
      );
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY it.id DESC LIMIT ? OFFSET ?`,
        [...selectParams, ...params, pg.limit, pg.offset]
      );
      return formatPaginatedResult(rows, countRow?.total || 0, pg);
    }

    const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY it.id DESC`, [...selectParams, ...params]);
    return rows;
  }

  static async validateItemTypeReference(schoolId, resolvedBranchId, itemTypeId, { allowInactive = false } = {}) {
    const parsedId = Number(itemTypeId);
    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      const err = new Error('A valid item type is required.');
      err.statusCode = 400;
      throw err;
    }

    const params = [parsedId, Number(schoolId)];
    let branchSql = '';
    const parsedBranchId = DataScope.parseBranchId(resolvedBranchId);
    if (parsedBranchId) {
      branchSql = ' AND branch_id = ?';
      params.push(parsedBranchId);
    }

    const statusClause = allowInactive ? 'status != 4' : 'status = 1';
    const [rows] = await pool.query(
      `SELECT id, type_name, type_code, is_returnable_default
       FROM inv_item_types
       WHERE id = ? AND school_id = ? AND ${statusClause} ${branchSql}
       LIMIT 1`,
      params
    );
    if (rows.length === 0) {
      const err = new Error('Selected item type is invalid or inactive for this campus.');
      err.statusCode = 400;
      throw err;
    }
    return rows[0];
  }

  static async createItemType(schoolId, payload) {
    const typeName = String(payload.type_name || '').trim();
    const typeCode = String(payload.type_code || '').trim().toUpperCase();
    if (!typeName || !typeCode) {
      const err = new Error('Item type name and code are required.');
      err.statusCode = 400;
      throw err;
    }

    const resolvedBranchId = InventoryCatalogModel.requireConcreteBranchId(payload.branch_id);

    const isDup = await DataScope.checkDuplicate({
      table: 'inv_item_types',
      schoolId,
      branchId: resolvedBranchId,
      field: 'type_code',
      value: typeCode,
      allowLegacyNull: false,
    });
    if (isDup) {
      const err = new Error(`Item type code "${typeCode}" already exists in this campus.`);
      err.statusCode = 409;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);

    const [res] = await pool.query(
      `INSERT INTO inv_item_types (school_id, branch_id, type_name, type_code, is_returnable_default, description, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        schoolId,
        resolvedBranchId,
        typeName,
        typeCode,
        Number(payload.is_returnable_default) ? 1 : 0,
        payload.description ? String(payload.description).trim() : null,
        safeStatus,
      ]
    );
    return res.insertId;
  }

  static async updateItemType(id, schoolId, payload, scopedBranchId = null, isSuperAdmin = false) {
    const typeName = String(payload.type_name || '').trim();
    const typeCode = String(payload.type_code || '').trim().toUpperCase();
    if (!typeName || !typeCode) {
      const err = new Error('Item type name and code are required.');
      err.statusCode = 400;
      throw err;
    }

    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', scopedBranchId);
    const [existingRows] = await pool.query(
      `SELECT id, branch_id FROM inv_item_types WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql} LIMIT 1`,
      [id, schoolId, ...branchGuard.params]
    );
    if (existingRows.length === 0) {
      const err = new Error('Item type not found or you do not have permission to modify it.');
      err.statusCode = 404;
      throw err;
    }
    const existingBranchId = DataScope.parseBranchId(existingRows[0].branch_id) || DataScope.parseBranchId(scopedBranchId);

    const isDup = await DataScope.checkDuplicate({
      table: 'inv_item_types',
      schoolId,
      branchId: existingBranchId,
      field: 'type_code',
      value: typeCode,
      excludeId: id,
      allowLegacyNull: false,
    });
    if (isDup) {
      const err = new Error(`Item type code "${typeCode}" already exists in this campus.`);
      err.statusCode = 409;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);

    const [res] = await pool.query(
      `UPDATE inv_item_types
       SET type_name = ?, type_code = ?, is_returnable_default = ?, description = ?, status = ?
       WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
      [
        typeName,
        typeCode,
        Number(payload.is_returnable_default) ? 1 : 0,
        payload.description ? String(payload.description).trim() : null,
        safeStatus,
        id,
        schoolId,
        ...branchGuard.params,
      ]
    );
    if (res.affectedRows === 0) {
      const err = new Error('Item type not found or you do not have permission to modify it.');
      err.statusCode = 404;
      throw err;
    }
    return true;
  }

  static async deleteItemType(id, schoolId, scopedBranchId = null, isSuperAdmin = false) {
    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', scopedBranchId, isSuperAdmin);
    const [existingRows] = await pool.query(
      `SELECT id FROM inv_item_types WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql} LIMIT 1`,
      [id, schoolId, ...branchGuard.params]
    );
    if (existingRows.length === 0) {
      const err = new Error('Item type not found or you do not have permission to delete it.');
      err.statusCode = 404;
      throw err;
    }

    const [items] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM inv_items WHERE item_type_id = ? AND school_id = ? AND status != 4`,
      [id, schoolId]
    );
    if (Number(items[0]?.cnt || 0) > 0) {
      const err = new Error('Cannot delete item type because active catalog items use it.');
      err.statusCode = 400;
      throw err;
    }
    const [res] = await pool.query(
      `UPDATE inv_item_types SET status = 4 WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
      [id, schoolId, ...branchGuard.params]
    );
    return res.affectedRows > 0;
  }

  // =========================================================
  // 2D. STORE KEEPERS LOOKUP (user_master)
  // =========================================================
  static async getStoreKeepers(schoolId, branchId = null) {
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND u.branch_id = ?';
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT u.id,
              u.first_name,
              u.last_name,
              u.email,
              u.phone,
              u.branch_id,
              bm.branch_name
       FROM user_master u
       LEFT JOIN branch_master bm ON u.branch_id = bm.id AND bm.school_id = u.school_id AND bm.status != 4
       WHERE u.school_id = ? AND u.status = 1 ${branchSql}
       ORDER BY u.first_name ASC, u.last_name ASC`,
      params
    );
    return rows.map((r) => ({
      id: Number(r.id),
      first_name: r.first_name || '',
      last_name: r.last_name || '',
      name: [r.first_name, r.last_name].filter(Boolean).join(' ').trim() || r.email || `User #${r.id}`,
      email: r.email || null,
      phone: r.phone || null,
      branch_id: r.branch_id ? Number(r.branch_id) : null,
      branch_name: r.branch_name || null,
    }));
  }

  // =========================================================
  // 3. STORES (inv_stores - Strict Campus Ownership)
  // =========================================================
  static async getStores(schoolId, branchId = null, query = {}) {
    const { search = '', status = '' } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT s.*,
             st.type_name AS store_type_name,
             st.type_code AS store_type_code,
             bm.branch_name,
             bm.branch_code,
             NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS keeper_name,
             u.email AS keeper_email,
             (SELECT COUNT(*) FROM inv_stock_balances sb WHERE sb.store_id = s.id AND sb.school_id = s.school_id AND sb.on_hand_qty > 0) AS stocked_items_count,
             (SELECT COALESCE(SUM(sb.on_hand_qty * sb.avg_unit_cost), 0) FROM inv_stock_balances sb WHERE sb.store_id = s.id AND sb.school_id = s.school_id) AS total_stock_value
      FROM inv_stores s
      LEFT JOIN inv_store_types st ON s.store_type_id = st.id
      LEFT JOIN branch_master bm ON s.branch_id = bm.id
      LEFT JOIN user_master u ON s.keeper_user_id = u.id
    `;
    let whereSql = ` WHERE s.school_id = ?`;
    const params = [schoolId];

    if (branchId) {
      whereSql += ` AND s.branch_id = ?`;
      params.push(Number(branchId));
    }

    if (status !== undefined && status !== '') {
      whereSql += ` AND s.status = ?`;
      params.push(Number(status));
    } else {
      whereSql += ` AND s.status != 4`;
    }

    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (s.store_name LIKE ? OR s.store_code LIKE ? OR st.type_name LIKE ?)`;
      params.push(q, q, q);
    }

    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM inv_stores s
         LEFT JOIN inv_store_types st ON s.store_type_id = st.id
         ${whereSql}`,
        params
      );
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY s.is_default_store DESC, s.id DESC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      return formatPaginatedResult(rows, countRow?.total || 0, pg);
    }

    const [rows] = await pool.query(
      `${selectSql} ${whereSql} ORDER BY s.is_default_store DESC, s.id DESC`,
      params
    );
    return rows;
  }

  static async validateStoreReferences(
    schoolId,
    resolvedBranchId,
    { storeTypeId, keeperUserId, allowInactiveStoreType = false, allowInactiveKeeper = false }
  ) {
    const parsedStoreTypeId = Number(storeTypeId);
    if (!Number.isInteger(parsedStoreTypeId) || parsedStoreTypeId <= 0) {
      const err = new Error('A valid store type is required.');
      err.statusCode = 400;
      throw err;
    }

    const typeParams = [parsedStoreTypeId, Number(schoolId)];
    let typeBranchSql = '';
    const parsedStoreBranchId = DataScope.parseBranchId(resolvedBranchId);
    if (parsedStoreBranchId) {
      typeBranchSql = ' AND branch_id = ?';
      typeParams.push(parsedStoreBranchId);
    }
    const typeStatusClause = allowInactiveStoreType ? 'status != 4' : 'status = 1';
    const [typeRows] = await pool.query(
      `SELECT id FROM inv_store_types WHERE id = ? AND school_id = ? AND ${typeStatusClause} ${typeBranchSql} LIMIT 1`,
      typeParams
    );
    if (typeRows.length === 0) {
      const err = new Error('Selected store type is invalid or inactive for this campus.');
      err.statusCode = 400;
      throw err;
    }

    let parsedKeeperId = null;
    if (keeperUserId !== undefined && keeperUserId !== null && keeperUserId !== '') {
      parsedKeeperId = Number(keeperUserId);
      if (!Number.isInteger(parsedKeeperId) || parsedKeeperId <= 0) {
        const err = new Error('Invalid store keeper selected.');
        err.statusCode = 400;
        throw err;
      }
      const keeperParams = [parsedKeeperId, Number(schoolId)];
      let keeperBranchSql = '';
      if (resolvedBranchId) {
        keeperBranchSql = ' AND branch_id = ?';
        keeperParams.push(Number(resolvedBranchId));
      }
      const keeperStatusClause = allowInactiveKeeper ? 'status != 4' : 'status = 1';
      const [keeperRows] = await pool.query(
        `SELECT id FROM user_master WHERE id = ? AND school_id = ? AND ${keeperStatusClause} ${keeperBranchSql} LIMIT 1`,
        keeperParams
      );
      if (keeperRows.length === 0) {
        const err = new Error('Selected store keeper is invalid or inactive for this campus.');
        err.statusCode = 400;
        throw err;
      }
    }

    return { parsedStoreTypeId, parsedKeeperId };
  }

  static async createStore(schoolId, resolvedBranchId, payload) {
    const storeName = String(payload.store_name || '').trim();
    const storeCode = String(payload.store_code || '').trim().toUpperCase();
    if (!storeName || !storeCode || !resolvedBranchId) {
      const err = new Error('Store name, store code, and campus branch are required.');
      err.statusCode = 400;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);
    const { parsedStoreTypeId, parsedKeeperId } = await InventoryCatalogModel.validateStoreReferences(
      schoolId,
      resolvedBranchId,
      {
        storeTypeId: payload.store_type_id,
        keeperUserId: payload.keeper_user_id,
      }
    );

    const isDup = await DataScope.checkDuplicate({
      table: 'inv_stores',
      schoolId,
      branchId: resolvedBranchId,
      field: 'store_code',
      value: storeCode,
      allowLegacyNull: false,
    });
    if (isDup) {
      const err = new Error(`Store code "${storeCode}" already exists in this campus.`);
      err.statusCode = 409;
      throw err;
    }

    if (Number(payload.is_default_store) === 1) {
      await pool.query(
        `UPDATE inv_stores SET is_default_store = 0 WHERE school_id = ? AND branch_id = ?`,
        [schoolId, resolvedBranchId]
      );
    }

    const [res] = await pool.query(
      `INSERT INTO inv_stores (
        school_id, branch_id, store_name, store_code, store_type_id, keeper_user_id, location_details, is_default_store, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        schoolId,
        resolvedBranchId,
        storeName,
        storeCode,
        parsedStoreTypeId,
        parsedKeeperId,
        payload.location_details || null,
        Number(payload.is_default_store) ? 1 : 0,
        safeStatus,
      ]
    );
    return res.insertId;
  }

  static async updateStore(id, schoolId, resolvedBranchId, payload, scopedBranchId = null, isSuperAdmin = false) {
    const storeName = String(payload.store_name || '').trim();
    const storeCode = String(payload.store_code || '').trim().toUpperCase();
    if (!storeName || !storeCode) {
      const err = new Error('Store name and store code are required.');
      err.statusCode = 400;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);
    const parsedScopedBranchId = DataScope.parseBranchId(scopedBranchId);
    const storeBranchSql = parsedScopedBranchId ? ' AND branch_id = ?' : '';
    const storeBranchParams = parsedScopedBranchId ? [parsedScopedBranchId] : [];

    const [existingRows] = await pool.query(
      `SELECT id, branch_id, store_type_id, keeper_user_id FROM inv_stores WHERE id = ? AND school_id = ? AND status != 4${storeBranchSql} LIMIT 1`,
      [id, schoolId, ...storeBranchParams]
    );
    if (existingRows.length === 0) {
      const err = new Error('Store not found or you do not have permission to modify it.');
      err.statusCode = 404;
      throw err;
    }
    const existing = existingRows[0];
    const effectiveBranchId = existing.branch_id || resolvedBranchId;

    const { parsedStoreTypeId, parsedKeeperId } = await InventoryCatalogModel.validateStoreReferences(
      schoolId,
      effectiveBranchId,
      {
        storeTypeId: payload.store_type_id,
        keeperUserId: payload.keeper_user_id,
        allowInactiveStoreType: safeStatus === 2 && Number(existing.store_type_id) === Number(payload.store_type_id),
        allowInactiveKeeper:
          safeStatus === 2 &&
          existing.keeper_user_id !== null &&
          Number(existing.keeper_user_id) === Number(payload.keeper_user_id),
      }
    );

    const isDup = await DataScope.checkDuplicate({
      table: 'inv_stores',
      schoolId,
      branchId: effectiveBranchId,
      field: 'store_code',
      value: storeCode,
      excludeId: id,
      allowLegacyNull: false,
    });
    if (isDup) {
      const err = new Error(`Store code "${storeCode}" already exists in this campus.`);
      err.statusCode = 409;
      throw err;
    }

    if (Number(payload.is_default_store) === 1 && effectiveBranchId) {
      await pool.query(
        `UPDATE inv_stores SET is_default_store = 0 WHERE school_id = ? AND branch_id = ? AND id != ?`,
        [schoolId, effectiveBranchId, id]
      );
    }

    const [res] = await pool.query(
      `UPDATE inv_stores
       SET store_name = ?, store_code = ?, store_type_id = ?, keeper_user_id = ?, location_details = ?, is_default_store = ?, status = ?
       WHERE id = ? AND school_id = ? AND status != 4${storeBranchSql}`,
      [
        storeName,
        storeCode,
        parsedStoreTypeId,
        parsedKeeperId,
        payload.location_details || null,
        Number(payload.is_default_store) ? 1 : 0,
        safeStatus,
        id,
        schoolId,
        ...storeBranchParams,
      ]
    );
    return res.affectedRows > 0;
  }

  static async deleteStore(id, schoolId, scopedBranchId = null, isSuperAdmin = false) {
    const parsedScopedBranchId = DataScope.parseBranchId(scopedBranchId);
    const storeBranchSql = parsedScopedBranchId ? ' AND branch_id = ?' : '';
    const storeBranchParams = parsedScopedBranchId ? [parsedScopedBranchId] : [];

    const [existingRows] = await pool.query(
      `SELECT id FROM inv_stores WHERE id = ? AND school_id = ? AND status != 4${storeBranchSql} LIMIT 1`,
      [id, schoolId, ...storeBranchParams]
    );
    if (existingRows.length === 0) {
      const err = new Error('Store not found or you do not have permission to delete it.');
      err.statusCode = 404;
      throw err;
    }

    const [stock] = await pool.query(
      `SELECT COALESCE(SUM(on_hand_qty), 0) AS total_qty FROM inv_stock_balances WHERE store_id = ? AND school_id = ?`,
      [id, schoolId]
    );
    if (Number(stock[0]?.total_qty || 0) > 0) {
      const err = new Error('Cannot delete store while it holds active on-hand stock. Transfer or write off stock first.');
      err.statusCode = 400;
      throw err;
    }
    const [res] = await pool.query(
      `UPDATE inv_stores SET status = 4 WHERE id = ? AND school_id = ? AND status != 4${storeBranchSql}`,
      [id, schoolId, ...storeBranchParams]
    );
    return res.affectedRows > 0;
  }

  // =========================================================
  // 4. ITEMS CATALOG (inv_items)
  // =========================================================
  static async getItems(schoolId, branchId = null, query = {}) {
    const { categoryId = '', itemTypeId = '', itemType = '', search = '', status = '' } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT i.*,
             c.category_name,
             c.category_code,
             it.type_name AS item_type_name,
             it.type_code AS item_type_code,
             COALESCE(it.is_returnable_default, 0) AS is_returnable_default,
             bu.unit_name AS base_unit_name,
             bu.unit_symbol AS base_unit_symbol,
             pu.unit_name AS purchase_unit_name,
             pu.unit_symbol AS purchase_unit_symbol,
             bm.branch_name,
             COALESCE((
               SELECT SUM(sb.on_hand_qty)
               FROM inv_stock_balances sb
               WHERE sb.item_id = i.id AND sb.school_id = i.school_id
               ${branchId ? 'AND sb.branch_id = ' + Number(branchId) : ''}
             ), 0) AS total_on_hand,
             COALESCE((
               SELECT SUM(sb.available_qty)
               FROM inv_stock_balances sb
               WHERE sb.item_id = i.id AND sb.school_id = i.school_id
               ${branchId ? 'AND sb.branch_id = ' + Number(branchId) : ''}
             ), 0) AS total_available
      FROM inv_items i
      LEFT JOIN inv_categories c ON i.category_id = c.id
      LEFT JOIN inv_item_types it ON i.item_type_id = it.id
      LEFT JOIN inv_units bu ON i.base_unit_id = bu.id
      LEFT JOIN inv_units pu ON i.purchase_unit_id = pu.id
      LEFT JOIN branch_master bm ON i.branch_id = bm.id
    `;
    let whereSql = ` WHERE i.school_id = ?`;
    const params = [schoolId];

    const parsedBranchId = DataScope.parseBranchId(branchId);
    if (parsedBranchId) {
      whereSql += ` AND i.branch_id = ?`;
      params.push(parsedBranchId);
    }

    if (categoryId) {
      whereSql += ` AND i.category_id = ?`;
      params.push(Number(categoryId));
    }

    if (itemTypeId) {
      whereSql += ` AND i.item_type_id = ?`;
      params.push(Number(itemTypeId));
    } else if (itemType) {
      whereSql += ` AND (it.type_code = ? OR i.item_type = ?)`;
      params.push(String(itemType), String(itemType));
    }

    if (status !== undefined && status !== '') {
      whereSql += ` AND i.status = ?`;
      params.push(Number(status));
    } else {
      whereSql += ` AND i.status != 4`;
    }

    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (i.item_name LIKE ? OR i.sku_code LIKE ? OR c.category_name LIKE ? OR it.type_name LIKE ?)`;
      params.push(q, q, q, q);
    }

    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM inv_items i
         LEFT JOIN inv_categories c ON i.category_id = c.id
         LEFT JOIN inv_item_types it ON i.item_type_id = it.id
         ${whereSql}`,
        params
      );
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY i.id DESC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      return formatPaginatedResult(rows, countRow?.total || 0, pg);
    }

    const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY i.id DESC`, params);
    return rows;
  }

  static async getItemById(id, schoolId, branchId = null) {
    const itemId = Number(id);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      return null;
    }

    let sql = `
      SELECT i.*,
             c.category_name,
             c.category_code,
             it.type_name AS item_type_name,
             it.type_code AS item_type_code,
             COALESCE(it.is_returnable_default, 0) AS is_returnable_default,
             bu.unit_name AS base_unit_name,
             bu.unit_symbol AS base_unit_symbol,
             pu.unit_name AS purchase_unit_name,
             pu.unit_symbol AS purchase_unit_symbol,
             bm.branch_name,
             COALESCE((
               SELECT SUM(sb.on_hand_qty)
               FROM inv_stock_balances sb
               WHERE sb.item_id = i.id AND sb.school_id = i.school_id
               ${branchId ? 'AND sb.branch_id = ' + Number(branchId) : ''}
             ), 0) AS total_on_hand,
             COALESCE((
               SELECT SUM(sb.available_qty)
               FROM inv_stock_balances sb
               WHERE sb.item_id = i.id AND sb.school_id = i.school_id
               ${branchId ? 'AND sb.branch_id = ' + Number(branchId) : ''}
             ), 0) AS total_available
      FROM inv_items i
      LEFT JOIN inv_categories c ON i.category_id = c.id
      LEFT JOIN inv_item_types it ON i.item_type_id = it.id
      LEFT JOIN inv_units bu ON i.base_unit_id = bu.id
      LEFT JOIN inv_units pu ON i.purchase_unit_id = pu.id
      LEFT JOIN branch_master bm ON i.branch_id = bm.id
      WHERE i.id = ? AND i.school_id = ? AND i.status != 4
    `;
    const params = [itemId, schoolId];

    const parsedBranchId = DataScope.parseBranchId(branchId);
    if (parsedBranchId) {
      sql += ` AND i.branch_id = ?`;
      params.push(parsedBranchId);
    }

    sql += ` LIMIT 1`;
    const [rows] = await pool.query(sql, params);
    const item = rows[0] || null;
    if (!item) return null;

    const lifecycle = await InventoryCatalogModel.getItemLifecycleState(pool, schoolId, item.id);
    return {
      ...item,
      tracking_locked: lifecycle.tracking_locked,
      tracking_lock_reason: lifecycle.tracking_lock_reason,
      is_untouched_mistake: lifecycle.is_untouched_mistake,
      can_delete: lifecycle.can_delete,
      delete_mode: lifecycle.delete_mode,
      delete_block_reason: lifecycle.delete_block_reason,
    };
  }

  static formatTrackingMethodLabel(isSerialized, isBatchTracked) {
    if (Number(isSerialized) === 1) return 'Serialized Fixed Asset';
    if (Number(isBatchTracked) === 1) return 'Batch / Expiry Tracked';
    return 'Standard (Untracked)';
  }

  static buildArchivedSkuCode(skuCode, itemId) {
    const suffix = `__DEL_${Number(itemId)}`;
    const maxBaseLen = Math.max(1, 80 - suffix.length);
    const cleanBase = String(skuCode || 'ITEM').trim().toUpperCase().slice(0, maxBaseLen);
    return `${cleanBase}${suffix}`;
  }

  /**
   * Centralized, reusable lifecycle evaluator for Catalog Items.
   * Determines:
   *  - tracking_locked & tracking_lock_reason (strict immutability once any stock/serial/batch/ledger/doc exists)
   *  - is_untouched_mistake (eligible for clean hard delete)
   *  - delete_mode ('HARD_DELETE_UNTOUCHED' | 'SOFT_DELETE' | 'BLOCKED') & delete_block_reason
   */
  static async getItemLifecycleState(connOrPool, schoolId, itemId, { lockStockRows = false } = {}) {
    const db = connOrPool || pool;
    const parsedSchoolId = Number(schoolId);
    const parsedItemId = Number(itemId);

    if (lockStockRows) {
      await db.query(
        `SELECT id FROM inv_stock_balances WHERE school_id = ? AND item_id = ? FOR UPDATE`,
        [parsedSchoolId, parsedItemId]
      );
      await db.query(
        `SELECT id FROM inv_asset_serials WHERE school_id = ? AND item_id = ? FOR UPDATE`,
        [parsedSchoolId, parsedItemId]
      );
      await db.query(
        `SELECT id FROM inv_stock_batches WHERE school_id = ? AND item_id = ? FOR UPDATE`,
        [parsedSchoolId, parsedItemId]
      );
    }

    const [
      [balanceRows],
      [serialRows],
      [custodyRows],
      [batchRows],
      [ledgerRows],
      [reqRows],
      [poRows],
      [grnRows],
      [issueRows],
      [returnRows],
      [transferRows],
      [auditRows],
      [kitRows],
      [rateCardRows],
    ] = await Promise.all([
      db.query(
        `SELECT COUNT(*) AS total_rows,
                COALESCE(SUM(on_hand_qty), 0) AS on_hand_qty,
                COALESCE(SUM(reserved_qty), 0) AS reserved_qty,
                COALESCE(SUM(in_transit_qty), 0) AS in_transit_qty
         FROM inv_stock_balances
         WHERE school_id = ? AND item_id = ?`,
        [parsedSchoolId, parsedItemId]
      ),
      db.query(
        `SELECT COUNT(*) AS all_rows_count,
                SUM(CASE WHEN status != 4 THEN 1 ELSE 0 END) AS total_count,
                SUM(CASE WHEN status = 4 THEN 1 ELSE 0 END) AS deleted_count,
                SUM(CASE WHEN status != 4 AND lifecycle_state = 'IN_STORE' THEN 1 ELSE 0 END) AS in_store_count,
                SUM(CASE WHEN status != 4 AND lifecycle_state IN ('IN_STORE', 'ISSUED', 'IN_TRANSIT', 'UNDER_MAINTENANCE') THEN 1 ELSE 0 END) AS active_count,
                SUM(CASE WHEN status != 4 AND (lifecycle_state != 'IN_STORE' OR grn_item_id IS NOT NULL) THEN 1 ELSE 0 END) AS used_or_modified_count
         FROM inv_asset_serials
         WHERE school_id = ? AND item_id = ?`,
        [parsedSchoolId, parsedItemId]
      ),
      db.query(
        `SELECT COUNT(*) AS active_custody_count
         FROM inv_asset_custody ac
         INNER JOIN inv_asset_serials a ON ac.asset_serial_id = a.id
         WHERE ac.school_id = ? AND a.item_id = ?`,
        [parsedSchoolId, parsedItemId]
      ),
      db.query(
        `SELECT COUNT(*) AS all_rows_count,
                SUM(CASE WHEN status != 4 THEN 1 ELSE 0 END) AS total_count,
                SUM(CASE WHEN status = 4 THEN 1 ELSE 0 END) AS deleted_count,
                SUM(CASE WHEN status != 4 AND remaining_qty > 0 THEN 1 ELSE 0 END) AS active_qty_count,
                SUM(CASE WHEN status != 4 AND ABS(remaining_qty - initial_qty) > 0.00001 THEN 1 ELSE 0 END) AS modified_count,
                COALESCE(SUM(CASE WHEN status != 4 THEN initial_qty ELSE 0 END), 0) AS initial_qty_sum
         FROM inv_stock_batches
         WHERE school_id = ? AND item_id = ?`,
        [parsedSchoolId, parsedItemId]
      ),
      db.query(
        `SELECT COUNT(*) AS total_count,
                SUM(CASE WHEN NOT (txn_type = 'OPENING_STOCK' AND ref_table = 'inv_items' AND ref_id = ?) THEN 1 ELSE 0 END) AS non_initial_count
         FROM inv_stock_ledger
         WHERE school_id = ? AND item_id = ?`,
        [parsedItemId, parsedSchoolId, parsedItemId]
      ),
      db.query(
        `SELECT COUNT(*) AS total_count,
                SUM(CASE WHEN r.status != 4 AND r.req_status IN ('DRAFT', 'PENDING', 'APPROVED', 'PARTIALLY_FULFILLED') THEN 1 ELSE 0 END) AS open_count
         FROM inv_requisition_items ri
         INNER JOIN inv_requisitions r ON ri.requisition_id = r.id
         WHERE ri.school_id = ? AND ri.item_id = ?`,
        [parsedSchoolId, parsedItemId]
      ),
      db.query(
        `SELECT COUNT(*) AS total_count,
                SUM(CASE WHEN po.status != 4 AND po.po_status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENT_TO_VENDOR', 'PARTIALLY_RECEIVED') THEN 1 ELSE 0 END) AS open_count
         FROM inv_po_items poi
         INNER JOIN inv_purchase_orders po ON poi.po_id = po.id
         WHERE poi.school_id = ? AND poi.item_id = ?`,
        [parsedSchoolId, parsedItemId]
      ),
      db.query(
        `SELECT COUNT(*) AS total_count,
                SUM(CASE WHEN g.status != 4 AND g.grn_status = 'DRAFT' THEN 1 ELSE 0 END) AS open_count
         FROM inv_grn_items gi
         INNER JOIN inv_grn g ON gi.grn_id = g.id
         WHERE gi.school_id = ? AND gi.item_id = ?`,
        [parsedSchoolId, parsedItemId]
      ),
      db.query(
        `SELECT COUNT(*) AS total_count,
                SUM(CASE WHEN iss.status != 4 AND iss.issue_status != 'CANCELLED' AND ii.is_returnable = 1 AND (ii.issued_qty - ii.returned_qty - ii.written_off_qty) > 0.0001 THEN 1 ELSE 0 END) AS unreturned_count
         FROM inv_issue_items ii
         INNER JOIN inv_issues iss ON ii.issue_id = iss.id
         WHERE ii.school_id = ? AND ii.item_id = ?`,
        [parsedSchoolId, parsedItemId]
      ),
      db.query(
        `SELECT COUNT(*) AS total_count
         FROM inv_returns r
         INNER JOIN inv_issue_items ii ON r.issue_item_id = ii.id
         WHERE r.school_id = ? AND ii.item_id = ?`,
        [parsedSchoolId, parsedItemId]
      ),
      db.query(
        `SELECT COUNT(*) AS total_count,
                SUM(CASE WHEN t.status != 4 AND t.transfer_status IN ('REQUESTED', 'APPROVED', 'IN_TRANSIT') THEN 1 ELSE 0 END) AS open_count
         FROM inv_transfer_items ti
         INNER JOIN inv_transfers t ON ti.transfer_id = t.id
         WHERE ti.school_id = ? AND ti.item_id = ?`,
        [parsedSchoolId, parsedItemId]
      ),
      db.query(
        `SELECT COUNT(*) AS total_count,
                SUM(CASE WHEN a.status != 4 AND a.audit_status IN ('COUNTING', 'PENDING_APPROVAL') THEN 1 ELSE 0 END) AS open_count
         FROM inv_stock_audit_items ai
         INNER JOIN inv_stock_audits a ON ai.audit_id = a.id
         WHERE ai.school_id = ? AND ai.item_id = ?`,
        [parsedSchoolId, parsedItemId]
      ),
      db.query(
        `SELECT COUNT(*) AS total_count,
                SUM(CASE WHEN kb.status != 4 THEN 1 ELSE 0 END) AS active_count
         FROM inv_kit_bundle_items kbi
         INNER JOIN inv_kit_bundles kb ON kbi.bundle_id = kb.id
         WHERE kbi.school_id = ? AND kbi.item_id = ?`,
        [parsedSchoolId, parsedItemId]
      ),
      db.query(
        `SELECT COUNT(*) AS total_count,
                SUM(CASE WHEN status != 4 THEN 1 ELSE 0 END) AS active_count
         FROM inv_item_suppliers
         WHERE school_id = ? AND item_id = ?`,
        [parsedSchoolId, parsedItemId]
      ),
    ]);

    const onHandQty = Number(parseFloat(balanceRows[0]?.on_hand_qty || 0).toFixed(4));
    const reservedQty = Number(parseFloat(balanceRows[0]?.reserved_qty || 0).toFixed(4));
    const inTransitQty = Number(parseFloat(balanceRows[0]?.in_transit_qty || 0).toFixed(4));

    const serialsAllRows = Number(serialRows[0]?.all_rows_count || 0);
    const serialsTotal = Number(serialRows[0]?.total_count || 0);
    const serialsDeleted = Number(serialRows[0]?.deleted_count || 0);
    const serialsInStore = Number(serialRows[0]?.in_store_count || 0);
    const serialsActive = Number(serialRows[0]?.active_count || 0);
    const serialsUsedOrModified = Number(serialRows[0]?.used_or_modified_count || 0);

    const activeCustodyCount = Number(custodyRows[0]?.active_custody_count || 0);

    const batchesAllRows = Number(batchRows[0]?.all_rows_count || 0);
    const batchesTotal = Number(batchRows[0]?.total_count || 0);
    const batchesDeleted = Number(batchRows[0]?.deleted_count || 0);
    const batchesActiveQty = Number(batchRows[0]?.active_qty_count || 0);
    const batchesModified = Number(batchRows[0]?.modified_count || 0);
    const batchesInitialQtySum = Number(parseFloat(batchRows[0]?.initial_qty_sum || 0).toFixed(4));

    const ledgerTotal = Number(ledgerRows[0]?.total_count || 0);
    const ledgerNonInitial = Number(ledgerRows[0]?.non_initial_count || 0);

    const reqTotal = Number(reqRows[0]?.total_count || 0);
    const reqOpen = Number(reqRows[0]?.open_count || 0);
    const poTotal = Number(poRows[0]?.total_count || 0);
    const poOpen = Number(poRows[0]?.open_count || 0);
    const grnTotal = Number(grnRows[0]?.total_count || 0);
    const grnOpen = Number(grnRows[0]?.open_count || 0);
    const issueTotal = Number(issueRows[0]?.total_count || 0);
    const unreturnedIssues = Number(issueRows[0]?.unreturned_count || 0);
    const returnTotal = Number(returnRows[0]?.total_count || 0);
    const transferTotal = Number(transferRows[0]?.total_count || 0);
    const transferOpen = Number(transferRows[0]?.open_count || 0);
    const auditTotal = Number(auditRows[0]?.total_count || 0);
    const auditOpen = Number(auditRows[0]?.open_count || 0);
    const kitTotal = Number(kitRows[0]?.total_count || 0);
    const kitActive = Number(kitRows[0]?.active_count || 0);
    const rateCardTotal = Number(rateCardRows[0]?.total_count || 0);
    const rateCardActive = Number(rateCardRows[0]?.active_count || 0);

    // 1. Strict Tracking Immutability Check
    const trackingLockReasons = [];
    if (onHandQty > 0) trackingLockReasons.push(`on-hand stock (${onHandQty})`);
    if (reservedQty > 0) trackingLockReasons.push(`reserved stock (${reservedQty})`);
    if (inTransitQty > 0) trackingLockReasons.push(`in-transit stock (${inTransitQty})`);
    if (serialsAllRows > 0) trackingLockReasons.push(`serialized asset records (${serialsAllRows})`);
    if (batchesAllRows > 0) trackingLockReasons.push(`batch records (${batchesAllRows})`);
    if (ledgerTotal > 0) trackingLockReasons.push(`stock ledger history (${ledgerTotal})`);
    const operationalDocReasons = [];
    if (reqTotal > 0) operationalDocReasons.push(`requisitions (${reqTotal})`);
    if (poTotal > 0) operationalDocReasons.push(`purchase orders (${poTotal})`);
    if (grnTotal > 0) operationalDocReasons.push(`GRNs (${grnTotal})`);
    if (issueTotal > 0) operationalDocReasons.push(`issuances (${issueTotal})`);
    if (returnTotal > 0) operationalDocReasons.push(`returns (${returnTotal})`);
    if (transferTotal > 0) operationalDocReasons.push(`transfers (${transferTotal})`);
    if (auditTotal > 0) operationalDocReasons.push(`stock audits (${auditTotal})`);
    if (operationalDocReasons.length > 0) {
      trackingLockReasons.push(`linked operational documents (${operationalDocReasons.join(', ')})`);
    }

    const trackingLocked = trackingLockReasons.length > 0;
    const trackingLockReason = trackingLocked
      ? `${trackingLockReasons.join(', ')} already exist for this item`
      : null;

    // 2. Clean Hard Delete Eligibility (Untouched Mistaken Item Only)
    const hasConsistentOpeningSerials =
      serialsTotal === 0 || Math.abs(onHandQty - serialsInStore) <= 0.0001;
    const hasConsistentOpeningBatches =
      batchesTotal === 0 || Math.abs(onHandQty - batchesInitialQtySum) <= 0.0001;

    const isUntouchedMistake =
      reqTotal === 0 &&
      poTotal === 0 &&
      grnTotal === 0 &&
      issueTotal === 0 &&
      returnTotal === 0 &&
      transferTotal === 0 &&
      auditTotal === 0 &&
      kitTotal === 0 &&
      rateCardTotal === 0 &&
      ledgerNonInitial === 0 &&
      ledgerTotal <= 1 &&
      serialsUsedOrModified === 0 &&
      serialsDeleted === 0 &&
      batchesModified === 0 &&
      batchesDeleted === 0 &&
      reservedQty === 0 &&
      inTransitQty === 0 &&
      activeCustodyCount === 0 &&
      unreturnedIssues === 0 &&
      hasConsistentOpeningSerials &&
      hasConsistentOpeningBatches;

    // 3. Delete Mode & Blockers
    let deleteMode = 'HARD_DELETE_UNTOUCHED';
    let canDelete = true;
    let deleteBlockReason = null;

    if (!isUntouchedMistake) {
      const blockers = [];
      if (onHandQty > 0) blockers.push(`on-hand stock (${onHandQty})`);
      if (reservedQty > 0) blockers.push(`reserved stock (${reservedQty})`);
      if (inTransitQty > 0) blockers.push(`in-transit stock (${inTransitQty})`);
      if (serialsActive > 0) blockers.push(`active serialized assets (${serialsActive})`);
      if (activeCustodyCount > 0) blockers.push(`active asset custody (${activeCustodyCount})`);
      if (batchesActiveQty > 0) blockers.push(`active batch lots with remaining stock (${batchesActiveQty})`);
      if (unreturnedIssues > 0) blockers.push(`unreturned returnable issuances (${unreturnedIssues})`);
      if (reqOpen > 0) blockers.push(`open requisitions (${reqOpen})`);
      if (poOpen > 0) blockers.push(`open purchase orders (${poOpen})`);
      if (grnOpen > 0) blockers.push(`draft GRNs (${grnOpen})`);
      if (transferOpen > 0) blockers.push(`open transfers (${transferOpen})`);
      if (auditOpen > 0) blockers.push(`unposted stock audits (${auditOpen})`);
      if (kitActive > 0) blockers.push(`active academic kit bundle dependencies (${kitActive})`);
      if (rateCardActive > 0) blockers.push(`active vendor rate card dependencies (${rateCardActive})`);

      if (blockers.length > 0) {
        deleteMode = 'BLOCKED';
        canDelete = false;
        deleteBlockReason = `Cannot delete this catalog item because it has ${blockers.join(', ')}. Please resolve these dependencies first, or set the item status to Inactive instead.`;
      } else {
        deleteMode = 'SOFT_DELETE';
        canDelete = true;
      }
    }

    return {
      tracking_locked: trackingLocked,
      tracking_lock_reason: trackingLockReason,
      is_untouched_mistake: isUntouchedMistake,
      can_delete: canDelete,
      delete_mode: deleteMode,
      delete_block_reason: deleteBlockReason,
      counts: {
        on_hand_qty: onHandQty,
        reserved_qty: reservedQty,
        in_transit_qty: inTransitQty,
        serials_total: serialsTotal,
        serials_active: serialsActive,
        active_custody: activeCustodyCount,
        batches_total: batchesTotal,
        batches_active_qty: batchesActiveQty,
        ledger_total: ledgerTotal,
        ledger_non_initial: ledgerNonInitial,
        requisitions_total: reqTotal,
        requisitions_open: reqOpen,
        pos_total: poTotal,
        pos_open: poOpen,
        grns_total: grnTotal,
        grns_open: grnOpen,
        issues_total: issueTotal,
        unreturned_issues: unreturnedIssues,
        returns_total: returnTotal,
        transfers_total: transferTotal,
        transfers_open: transferOpen,
        audits_total: auditTotal,
        audits_open: auditOpen,
        kits_total: kitTotal,
        kits_active: kitActive,
        rate_cards_total: rateCardTotal,
        rate_cards_active: rateCardActive,
      },
    };
  }

  static async generateUniqueBatchNo(conn, schoolId, skuCode) {
    const cleanSku = String(skuCode || 'ITEM')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 12) || 'ITEM';
    const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');

    for (let attempt = 0; attempt < 10; attempt++) {
      const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
      const candidate = `BATCH-${cleanSku}-${ymd}-${suffix}`;
      const [existing] = await conn.query(
        `SELECT id FROM inv_stock_batches WHERE school_id = ? AND batch_no = ? LIMIT 1`,
        [schoolId, candidate]
      );
      if (!existing || existing.length === 0) {
        return candidate;
      }
    }
    return `BATCH-${cleanSku}-${ymd}-${Date.now().toString(36).toUpperCase()}`;
  }

  static async generateUniqueAssetTagCode(conn, schoolId, branchId, skuCode, seqIndex) {
    const cleanSku = String(skuCode || 'AST')
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, '')
      .slice(0, 20) || 'AST';
    const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const seqStr = String(seqIndex).padStart(3, '0');

    for (let attempt = 0; attempt < 10; attempt++) {
      const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
      const candidate = `${cleanSku}-${ymd}-${suffix}-${seqStr}`;
      const [existing] = await conn.query(
        `SELECT id FROM inv_asset_serials WHERE school_id = ? AND branch_id = ? AND asset_tag_code = ? LIMIT 1`,
        [schoolId, branchId, candidate]
      );
      if (!existing || existing.length === 0) {
        return candidate;
      }
    }
    return `${cleanSku}-${Date.now().toString(36).toUpperCase()}-${seqStr}`;
  }

  static normalizeDateField(rawVal, fieldLabel) {
    if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') {
      return null;
    }
    const str = String(rawVal).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) {
      const err = new Error(`${fieldLabel} must be a valid YYYY-MM-DD date.`);
      err.statusCode = 400;
      throw err;
    }
    return str;
  }

  static async postInitialItemStock(
    conn,
    {
      schoolId,
      branchId,
      storeId,
      itemId,
      skuCode,
      isSerialized,
      isBatchTracked,
      quantity,
      unitCost,
      expiryDate,
      warrantyExpiryDate,
      actorUserId,
      remarks,
    }
  ) {
    const [storeRows] = await conn.query(
      `SELECT id, branch_id, store_code FROM inv_stores WHERE id = ? AND school_id = ? AND branch_id = ? AND status = 1 LIMIT 1`,
      [storeId, schoolId, branchId]
    );
    if (!storeRows || storeRows.length === 0) {
      const err = new Error('Selected Target Store is invalid, inactive, or does not belong to this campus.');
      err.statusCode = 400;
      throw err;
    }

    let batchId = null;
    let generatedBatchNo = null;
    const generatedAssetTags = [];

    if (isBatchTracked === 1) {
      if (!expiryDate) {
        const err = new Error('Expiry Date is required when Batch / Expiry Tracked is enabled.');
        err.statusCode = 400;
        throw err;
      }
      generatedBatchNo = await InventoryCatalogModel.generateUniqueBatchNo(conn, schoolId, skuCode);
      const [bIns] = await conn.query(
        `INSERT INTO inv_stock_batches (
          school_id, branch_id, store_id, item_id, batch_no, expiry_date,
          initial_qty, remaining_qty, batch_unit_cost, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          schoolId,
          branchId,
          storeId,
          itemId,
          generatedBatchNo,
          expiryDate,
          quantity,
          quantity,
          unitCost,
        ]
      );
      batchId = bIns.insertId;
    } else if (isSerialized === 1) {
      const intQty = Math.round(quantity);
      const acquisitionDate = new Date().toISOString().slice(0, 10);
      for (let i = 0; i < intQty; i++) {
        const tagCode = await InventoryCatalogModel.generateUniqueAssetTagCode(
          conn,
          schoolId,
          branchId,
          skuCode,
          i + 1
        );
        await conn.query(
          `INSERT INTO inv_asset_serials (
            school_id, branch_id, store_id, item_id, asset_tag_code, oem_serial_no,
            acquisition_date, acquisition_cost, depreciation_rate_pct, warranty_expiry_date,
            condition_status, lifecycle_state, status
          ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 0.00, ?, 'NEW', 'IN_STORE', 1)`,
          [
            schoolId,
            branchId,
            storeId,
            itemId,
            tagCode,
            acquisitionDate,
            unitCost,
            warrantyExpiryDate || null,
          ]
        );
        generatedAssetTags.push(tagCode);
      }
    }

    const voucherNo = `ITEM-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${storeId}-${itemId}`;
    const movement = await InventoryStockModel.applyMovement(conn, {
      schoolId,
      branchId,
      storeId,
      itemId,
      batchId,
      txnType: 'OPENING_STOCK',
      refTable: 'inv_items',
      refId: itemId,
      refVoucherNo: voucherNo,
      qtyDelta: quantity,
      unitCost,
      actorUserId,
      remarks: remarks || 'Initial stock recorded on catalog item creation',
    });

    return {
      batch_id: batchId,
      batch_no: generatedBatchNo,
      asset_tags: generatedAssetTags,
      balance_id: movement.balanceId,
    };
  }

  static async createItem(schoolId, payload, actorUserId = null) {
    const itemName = String(payload.item_name || '').trim();
    const skuCode = String(payload.sku_code || '').trim().toUpperCase();
    const categoryId = Number(payload.category_id);
    const baseUnitId = Number(payload.base_unit_id);

    if (!itemName || !skuCode || !categoryId || !baseUnitId) {
      const err = new Error('Item name, SKU code, category, and base UOM are required.');
      err.statusCode = 400;
      throw err;
    }

    const hasStore =
      payload.store_id !== undefined &&
      payload.store_id !== null &&
      String(payload.store_id).trim() !== '';
    const hasQty =
      payload.quantity !== undefined &&
      payload.quantity !== null &&
      String(payload.quantity).trim() !== '';
    const hasInitialStock = hasStore && hasQty;

    if (hasStore !== hasQty) {
      const err = new Error('Both Target Store and Quantity are required when recording initial opening stock.');
      err.statusCode = 400;
      throw err;
    }

    const storeId = hasStore ? Number(payload.store_id) : null;
    const rawQty = hasQty ? Number(payload.quantity) : null;

    const hasSerializedProp =
      Object.prototype.hasOwnProperty.call(payload, 'is_serialized') &&
      payload.is_serialized !== undefined &&
      payload.is_serialized !== null &&
      payload.is_serialized !== '';
    const hasBatchProp =
      Object.prototype.hasOwnProperty.call(payload, 'is_batch_tracked') &&
      payload.is_batch_tracked !== undefined &&
      payload.is_batch_tracked !== null &&
      payload.is_batch_tracked !== '';

    const explicitSerialized = hasSerializedProp && Number(payload.is_serialized) === 1 ? 1 : 0;
    const isBatchTracked = hasBatchProp && Number(payload.is_batch_tracked) === 1 ? 1 : 0;
    if (explicitSerialized && isBatchTracked) {
      const err = new Error('An item cannot be both serialized and batch-tracked at the same time.');
      err.statusCode = 400;
      throw err;
    }

    // Support all 3 modes:
    // - Batch / Expiry Tracked: (0, 1)
    // - Legacy Standard: (0, 0) when both flags are explicitly sent as 0
    // - Serialized Fixed Asset: (1, 0) default when batch is not enabled
    let isSerialized;
    if (isBatchTracked === 1) {
      isSerialized = 0;
    } else if (hasSerializedProp && Number(payload.is_serialized) === 0 && hasBatchProp && Number(payload.is_batch_tracked) === 0) {
      isSerialized = 0;
    } else {
      isSerialized = 1;
    }

    if (hasInitialStock) {
      if (!Number.isInteger(storeId) || storeId <= 0) {
        const err = new Error('A valid Target Store is required when recording initial opening stock.');
        err.statusCode = 400;
        throw err;
      }
      if (!Number.isFinite(rawQty) || rawQty <= 0) {
        const err = new Error('A valid positive Quantity (>= 1) is required when recording initial opening stock.');
        err.statusCode = 400;
        throw err;
      }
      if (isSerialized === 1 && !Number.isInteger(rawQty)) {
        const err = new Error('Quantity must be a whole number (>= 1) for Serialized Fixed Assets.');
        err.statusCode = 400;
        throw err;
      }
    }

    const expiryDate =
      isBatchTracked === 1 && hasInitialStock
        ? InventoryCatalogModel.normalizeDateField(payload.expiry_date, 'Expiry Date')
        : null;
    if (isBatchTracked === 1 && hasInitialStock && !expiryDate) {
      const err = new Error('Expiry Date is required when recording opening stock for a Batch / Expiry Tracked item.');
      err.statusCode = 400;
      throw err;
    }
    const warrantyExpiryDate = InventoryCatalogModel.normalizeDateField(
      payload.warranty_expiry_date,
      'Warranty Expiry Date'
    );

    const resolvedBranchId = InventoryCatalogModel.requireConcreteBranchId(payload.branch_id);

    const isDup = await DataScope.checkDuplicate({
      table: 'inv_items',
      schoolId,
      branchId: resolvedBranchId,
      field: 'sku_code',
      value: skuCode,
      allowLegacyNull: false,
    });
    if (isDup) {
      const err = new Error(`SKU code "${skuCode}" already exists in this campus.`);
      err.statusCode = 409;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);
    await InventoryCatalogModel.validateCategoryReference(schoolId, resolvedBranchId, categoryId);
    await InventoryCatalogModel.validateUnitReference(schoolId, resolvedBranchId, baseUnitId, 'Base UOM');
    const purchaseUnitId = payload.purchase_unit_id ? Number(payload.purchase_unit_id) : baseUnitId;
    if (purchaseUnitId !== baseUnitId) {
      await InventoryCatalogModel.validateUnitReference(schoolId, resolvedBranchId, purchaseUnitId, 'Purchase UOM');
    }
    const validatedItemType = await InventoryCatalogModel.validateItemTypeReference(
      schoolId,
      resolvedBranchId,
      payload.item_type_id
    );

    const uomFactor = Math.max(0.0001, parseFloat(payload.uom_conversion_factor) || 1);
    const standardPurchasePrice = Math.max(0, parseFloat(payload.standard_purchase_price) || 0);
    const studentSellingPrice = Math.max(0, parseFloat(payload.student_selling_price) || 0);
    const minReorderLevel = Math.max(0, parseFloat(payload.min_reorder_level) || 0);

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [res] = await conn.query(
        `INSERT INTO inv_items (
          school_id, branch_id, category_id, base_unit_id, purchase_unit_id, uom_conversion_factor,
          sku_code, item_name, description, item_type_id, item_type, is_serialized, is_batch_tracked,
          standard_purchase_price, student_selling_price,
          min_reorder_level, warranty_expiry_date, image_path, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          schoolId,
          resolvedBranchId,
          categoryId,
          baseUnitId,
          purchaseUnitId,
          uomFactor,
          skuCode,
          itemName,
          payload.description || null,
          validatedItemType.id,
          validatedItemType.type_code,
          isSerialized,
          isBatchTracked,
          standardPurchasePrice,
          studentSellingPrice,
          minReorderLevel,
          warrantyExpiryDate,
          payload.image_path ? String(payload.image_path).trim() : null,
          safeStatus,
        ]
      );
      const itemId = res.insertId;

      let batchNo = null;
      let assetTagsCount = 0;

      if (hasInitialStock) {
        const stockResult = await InventoryCatalogModel.postInitialItemStock(conn, {
          schoolId,
          branchId: resolvedBranchId,
          storeId,
          itemId,
          skuCode,
          isSerialized,
          isBatchTracked,
          quantity: rawQty,
          unitCost: standardPurchasePrice,
          expiryDate,
          warrantyExpiryDate,
          actorUserId,
          remarks: payload.remarks || 'Initial stock recorded on catalog item creation',
        });
        batchNo = stockResult.batch_no;
        assetTagsCount = stockResult.asset_tags.length;
      }

      await conn.commit();
      return {
        id: itemId,
        batch_no: batchNo,
        asset_tags_count: assetTagsCount,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async updateItem(id, schoolId, payload, scopedBranchId = null, isSuperAdmin = false, actorUserId = null) {
    const itemId = Number(id);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      const err = new Error('Invalid catalog item ID.');
      err.statusCode = 400;
      throw err;
    }

    const itemName = String(payload.item_name || '').trim();
    const skuCode = String(payload.sku_code || '').trim().toUpperCase();
    const categoryId = Number(payload.category_id);
    const baseUnitId = Number(payload.base_unit_id);

    if (!itemName || !skuCode || !categoryId || !baseUnitId) {
      const err = new Error('Item name, SKU code, category, and base UOM are required.');
      err.statusCode = 400;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);
    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', scopedBranchId);

    const warrantyExpiryDate = InventoryCatalogModel.normalizeDateField(
      payload.warranty_expiry_date,
      'Warranty Expiry Date'
    );

    const hasOptionalStore = payload.store_id !== undefined && payload.store_id !== null && String(payload.store_id).trim() !== '';
    const hasOptionalQty = payload.quantity !== undefined && payload.quantity !== null && String(payload.quantity).trim() !== '';
    const addStoreId = hasOptionalStore ? Number(payload.store_id) : null;
    const addQty = hasOptionalQty ? Number(payload.quantity) : null;

    if ((hasOptionalStore && !hasOptionalQty) || (!hasOptionalStore && hasOptionalQty)) {
      const err = new Error('Both Target Store and Quantity are required when adding additional stock.');
      err.statusCode = 400;
      throw err;
    }
    if (hasOptionalStore && hasOptionalQty) {
      if (!Number.isInteger(addStoreId) || addStoreId <= 0) {
        const err = new Error('A valid Target Store is required.');
        err.statusCode = 400;
        throw err;
      }
      if (!Number.isFinite(addQty) || addQty <= 0) {
        const err = new Error('A valid positive Quantity (>= 1) is required.');
        err.statusCode = 400;
        throw err;
      }
    }

    const uomFactor = Math.max(0.0001, parseFloat(payload.uom_conversion_factor) || 1);
    const standardPurchasePrice = Math.max(0, parseFloat(payload.standard_purchase_price) || 0);
    const studentSellingPrice = Math.max(0, parseFloat(payload.student_selling_price) || 0);
    const minReorderLevel = Math.max(0, parseFloat(payload.min_reorder_level) || 0);
    const hasImageField = Object.prototype.hasOwnProperty.call(payload, 'image_path');
    const imageUpdateSql = hasImageField ? 'image_path = ?' : 'image_path = image_path';
    const imageParams = hasImageField
      ? [payload.image_path ? String(payload.image_path).trim() : null]
      : [];

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // Lock the catalog item row inside the transaction to prevent concurrent race conditions
      const [existingRows] = await conn.query(
        `SELECT id, branch_id, category_id, base_unit_id, purchase_unit_id, item_type_id,
                is_serialized, is_batch_tracked
         FROM inv_items
         WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}
         LIMIT 1 FOR UPDATE`,
        [itemId, schoolId, ...branchGuard.params]
      );
      if (existingRows.length === 0) {
        const err = new Error('Catalog item not found or you do not have permission to modify it.');
        err.statusCode = 404;
        throw err;
      }
      const existing = existingRows[0];
      const resolvedBranchId = DataScope.parseBranchId(existing.branch_id) || DataScope.parseBranchId(scopedBranchId);

      const existingSerialized = Number(existing.is_serialized) === 1 ? 1 : 0;
      const existingBatchTracked = Number(existing.is_batch_tracked) === 1 ? 1 : 0;

      // Resolve requested tracking flags safely while preserving legacy (0, 0) items on unrelated edits
      const hasSerializedProp =
        Object.prototype.hasOwnProperty.call(payload, 'is_serialized') &&
        payload.is_serialized !== undefined &&
        payload.is_serialized !== null &&
        payload.is_serialized !== '';
      const hasBatchProp =
        Object.prototype.hasOwnProperty.call(payload, 'is_batch_tracked') &&
        payload.is_batch_tracked !== undefined &&
        payload.is_batch_tracked !== null &&
        payload.is_batch_tracked !== '';

      let isSerialized = existingSerialized;
      let isBatchTracked = existingBatchTracked;

      if (hasSerializedProp || hasBatchProp) {
        const reqSerialized = hasSerializedProp ? (Number(payload.is_serialized) === 1 ? 1 : 0) : null;
        const reqBatch = hasBatchProp ? (Number(payload.is_batch_tracked) === 1 ? 1 : 0) : null;

        if (reqSerialized === 1 && reqBatch === 1) {
          const err = new Error('An item cannot be both serialized and batch-tracked at the same time.');
          err.statusCode = 400;
          throw err;
        }

        if (hasSerializedProp && hasBatchProp) {
          isSerialized = reqSerialized;
          isBatchTracked = reqBatch;
        } else if (hasBatchProp) {
          isBatchTracked = reqBatch;
          if (reqBatch === 1) {
            isSerialized = 0;
          } else if (existingSerialized === 0 && existingBatchTracked === 0) {
            isSerialized = 0;
          } else {
            isSerialized = 1;
          }
        } else if (hasSerializedProp) {
          isSerialized = reqSerialized;
          if (reqSerialized === 1) {
            isBatchTracked = 0;
          } else if (existingSerialized === 0 && existingBatchTracked === 0) {
            isBatchTracked = 0;
          } else {
            isBatchTracked = 1;
          }
        }
      }

      const trackingChanged =
        isSerialized !== existingSerialized || isBatchTracked !== existingBatchTracked;

      if (trackingChanged) {
        const lifecycle = await InventoryCatalogModel.getItemLifecycleState(conn, schoolId, itemId, {
          lockStockRows: true,
        });
        if (lifecycle.tracking_locked) {
          const fromLabel = InventoryCatalogModel.formatTrackingMethodLabel(
            existingSerialized,
            existingBatchTracked
          );
          const toLabel = InventoryCatalogModel.formatTrackingMethodLabel(
            isSerialized,
            isBatchTracked
          );
          const err = new Error(
            `Cannot change tracking method from "${fromLabel}" to "${toLabel}" because ${lifecycle.tracking_lock_reason}. To use a different tracking method, deactivate this item (set Status to Inactive) and create a new Catalog Item.`
          );
          err.statusCode = 409;
          throw err;
        }
      }

      if (hasOptionalStore && hasOptionalQty && isSerialized === 1 && !Number.isInteger(addQty)) {
        const err = new Error('Quantity must be a whole number (>= 1) for Serialized Fixed Assets.');
        err.statusCode = 400;
        throw err;
      }

      const expiryDate =
        isBatchTracked === 1 && hasOptionalStore && hasOptionalQty
          ? InventoryCatalogModel.normalizeDateField(payload.expiry_date, 'Expiry Date')
          : null;
      if (isBatchTracked === 1 && hasOptionalStore && hasOptionalQty && !expiryDate) {
        const err = new Error('Expiry Date is required when adding stock for a Batch / Expiry Tracked item.');
        err.statusCode = 400;
        throw err;
      }

      const isDup = await DataScope.checkDuplicate({
        table: 'inv_items',
        schoolId,
        branchId: resolvedBranchId,
        field: 'sku_code',
        value: skuCode,
        excludeId: itemId,
        allowLegacyNull: false,
      });
      if (isDup) {
        const err = new Error(`SKU code "${skuCode}" already exists in this campus.`);
        err.statusCode = 409;
        throw err;
      }

      await InventoryCatalogModel.validateCategoryReference(schoolId, resolvedBranchId, categoryId, {
        allowInactive: safeStatus === 2 && Number(existing.category_id) === categoryId,
      });
      await InventoryCatalogModel.validateUnitReference(schoolId, resolvedBranchId, baseUnitId, 'Base UOM', {
        allowInactive: safeStatus === 2 && Number(existing.base_unit_id) === baseUnitId,
      });
      const purchaseUnitId = payload.purchase_unit_id ? Number(payload.purchase_unit_id) : baseUnitId;
      if (purchaseUnitId !== baseUnitId) {
        await InventoryCatalogModel.validateUnitReference(schoolId, resolvedBranchId, purchaseUnitId, 'Purchase UOM', {
          allowInactive: safeStatus === 2 && Number(existing.purchase_unit_id) === purchaseUnitId,
        });
      }
      const validatedItemType = await InventoryCatalogModel.validateItemTypeReference(
        schoolId,
        resolvedBranchId,
        payload.item_type_id,
        {
          allowInactive: safeStatus === 2 && Number(existing.item_type_id) === Number(payload.item_type_id),
        }
      );

      const [res] = await conn.query(
        `UPDATE inv_items
         SET category_id = ?, base_unit_id = ?, purchase_unit_id = ?, uom_conversion_factor = ?,
             sku_code = ?, item_name = ?, description = ?, item_type_id = ?, item_type = ?, is_serialized = ?, is_batch_tracked = ?,
             standard_purchase_price = ?, student_selling_price = ?,
             min_reorder_level = ?, warranty_expiry_date = ?, ${imageUpdateSql}, status = ?
         WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
        [
          categoryId,
          baseUnitId,
          purchaseUnitId,
          uomFactor,
          skuCode,
          itemName,
          payload.description || null,
          validatedItemType.id,
          validatedItemType.type_code,
          isSerialized,
          isBatchTracked,
          standardPurchasePrice,
          studentSellingPrice,
          minReorderLevel,
          warrantyExpiryDate,
          ...imageParams,
          safeStatus,
          itemId,
          schoolId,
          ...branchGuard.params,
        ]
      );

      let batchNo = null;
      if (hasOptionalStore && hasOptionalQty) {
        const stockResult = await InventoryCatalogModel.postInitialItemStock(conn, {
          schoolId,
          branchId: resolvedBranchId,
          storeId: addStoreId,
          itemId,
          skuCode,
          isSerialized,
          isBatchTracked,
          quantity: addQty,
          unitCost: standardPurchasePrice,
          expiryDate,
          warrantyExpiryDate,
          actorUserId,
          remarks: payload.remarks || 'Stock added via catalog item update',
        });
        batchNo = stockResult.batch_no;
      }

      await conn.commit();
      return { updated: res.affectedRows > 0, batch_no: batchNo };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async deleteItem(id, schoolId, scopedBranchId = null, isSuperAdmin = false) {
    const itemId = Number(id);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      const err = new Error('Invalid catalog item ID.');
      err.statusCode = 400;
      throw err;
    }

    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', scopedBranchId, isSuperAdmin);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // Lock the item row before evaluating deletion eligibility
      const [existingRows] = await conn.query(
        `SELECT id, branch_id, sku_code, item_name
         FROM inv_items
         WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}
         LIMIT 1 FOR UPDATE`,
        [itemId, schoolId, ...branchGuard.params]
      );
      if (existingRows.length === 0) {
        const err = new Error('Catalog item not found or you do not have permission to delete it.');
        err.statusCode = 404;
        throw err;
      }
      const existing = existingRows[0];

      // Lock relevant stock/serial/batch records and revalidate all eligibility conditions inside the transaction
      const lifecycle = await InventoryCatalogModel.getItemLifecycleState(conn, schoolId, itemId, {
        lockStockRows: true,
      });

      if (lifecycle.delete_mode === 'BLOCKED') {
        const err = new Error(lifecycle.delete_block_reason);
        err.statusCode = 409;
        throw err;
      }

      if (lifecycle.delete_mode === 'HARD_DELETE_UNTOUCHED') {
        // 1. Delete initial OPENING_STOCK ledger entry referencing inv_items
        await conn.query(
          `DELETE FROM inv_stock_ledger
           WHERE school_id = ? AND item_id = ?
             AND txn_type = 'OPENING_STOCK' AND ref_table = 'inv_items' AND ref_id = ?`,
          [schoolId, itemId, itemId]
        );
        // 2. Delete untouched IN_STORE serial records
        await conn.query(
          `DELETE FROM inv_asset_serials
           WHERE school_id = ? AND item_id = ? AND lifecycle_state = 'IN_STORE' AND grn_item_id IS NULL`,
          [schoolId, itemId]
        );
        // 3. Delete untouched batch records
        await conn.query(
          `DELETE FROM inv_stock_batches
           WHERE school_id = ? AND item_id = ? AND ABS(remaining_qty - initial_qty) <= 0.00001`,
          [schoolId, itemId]
        );
        // 4. Delete associated stock balance records
        await conn.query(
          `DELETE FROM inv_stock_balances
           WHERE school_id = ? AND item_id = ? AND reserved_qty = 0 AND in_transit_qty = 0`,
          [schoolId, itemId]
        );
        // 5. Hard-delete the inv_items record (ON DELETE RESTRICT on operational tables acts as secondary DB guard)
        const [delRes] = await conn.query(
          `DELETE FROM inv_items
           WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
          [itemId, schoolId, ...branchGuard.params]
        );

        await conn.commit();
        return {
          deleted: delRes.affectedRows > 0,
          delete_mode: 'HARD_DELETE_UNTOUCHED',
          sku_released: true,
          original_sku: existing.sku_code,
        };
      }

      // Historically used item with zero stock and all operational obligations closed -> Soft Delete only
      const archivedSku = InventoryCatalogModel.buildArchivedSkuCode(existing.sku_code, itemId);

      await conn.query(
        `UPDATE inv_stock_balances
         SET status = 4
         WHERE school_id = ? AND item_id = ? AND on_hand_qty = 0 AND reserved_qty = 0 AND in_transit_qty = 0`,
        [schoolId, itemId]
      );
      await conn.query(
        `UPDATE inv_stock_batches
         SET status = 4
         WHERE school_id = ? AND item_id = ? AND remaining_qty = 0 AND status != 4`,
        [schoolId, itemId]
      );
      const [res] = await conn.query(
        `UPDATE inv_items
         SET status = 4, sku_code = ?
         WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
        [archivedSku, itemId, schoolId, ...branchGuard.params]
      );

      await conn.commit();
      return {
        deleted: res.affectedRows > 0,
        delete_mode: 'SOFT_DELETE',
        sku_released: true,
        original_sku: existing.sku_code,
        archived_sku: archivedSku,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  // =========================================================
  // 5. SUPPLIERS & VENDOR RATE CARDS (inv_suppliers, inv_item_suppliers)
  // =========================================================
  static async getSuppliers(schoolId, branchId = null, query = {}) {
    const { search = '', status = '' } = query || {};
    const pg = parseOptInPagination(query);
    const parsedBranchId = DataScope.parseBranchId(branchId);

    const selectParams = [];
    const contractedItemBranchSql = parsedBranchId ? ' AND i.branch_id = ?' : '';
    const poBranchSql = parsedBranchId ? ' AND po.branch_id = ?' : '';
    if (parsedBranchId) {
      selectParams.push(parsedBranchId, parsedBranchId);
    }

    const selectSql = `
      SELECT s.*,
             bm.branch_name,
             (SELECT COUNT(*) FROM inv_item_suppliers isup INNER JOIN inv_items i ON isup.item_id = i.id AND i.status != 4 WHERE isup.supplier_id = s.id AND isup.school_id = s.school_id AND isup.status != 4${contractedItemBranchSql}) AS contracted_items_count,
             (SELECT COUNT(*) FROM inv_purchase_orders po WHERE po.supplier_id = s.id AND po.school_id = s.school_id AND po.status != 4${poBranchSql}) AS po_count
      FROM inv_suppliers s
      LEFT JOIN branch_master bm ON s.branch_id = bm.id
    `;
    let whereSql = ` WHERE s.school_id = ?`;
    const params = [schoolId];

    if (parsedBranchId) {
      whereSql += ` AND s.branch_id = ?`;
      params.push(parsedBranchId);
    }

    if (status !== undefined && status !== '') {
      whereSql += ` AND s.status = ?`;
      params.push(Number(status));
    } else {
      whereSql += ` AND s.status != 4`;
    }

    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (s.company_name LIKE ? OR s.supplier_code LIKE ? OR s.contact_person LIKE ? OR s.phone LIKE ?)`;
      params.push(q, q, q, q);
    }

    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total FROM inv_suppliers s ${whereSql}`,
        params
      );
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY s.id DESC LIMIT ? OFFSET ?`,
        [...selectParams, ...params, pg.limit, pg.offset]
      );
      return formatPaginatedResult(rows, countRow?.total || 0, pg);
    }

    const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY s.id DESC`, [...selectParams, ...params]);
    return rows;
  }

  static async createSupplier(schoolId, payload) {
    const companyName = String(payload.company_name || '').trim();
    const supplierCode = String(payload.supplier_code || '').trim().toUpperCase();
    if (!companyName || !supplierCode) {
      const err = new Error('Supplier code and company name are required.');
      err.statusCode = 400;
      throw err;
    }

    const resolvedBranchId = InventoryCatalogModel.requireConcreteBranchId(payload.branch_id);

    const isDup = await DataScope.checkDuplicate({
      table: 'inv_suppliers',
      schoolId,
      branchId: resolvedBranchId,
      field: 'supplier_code',
      value: supplierCode,
      allowLegacyNull: false,
    });
    if (isDup) {
      const err = new Error(`Supplier code "${supplierCode}" already exists in this campus.`);
      err.statusCode = 409;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);
    const parsedPaymentTerms = Number.parseInt(payload.payment_terms_days, 10);
    const paymentTermsDays =
      Number.isInteger(parsedPaymentTerms) && parsedPaymentTerms >= 0 ? parsedPaymentTerms : 30;
    const taxRegNo = payload.tax_reg_no ? String(payload.tax_reg_no).trim().toUpperCase() : null;
    const panNo = payload.pan_no ? String(payload.pan_no).trim().toUpperCase() : null;
    const bankAccountNo = payload.bank_account_no ? String(payload.bank_account_no).trim() : null;
    const bankIfscCode = payload.bank_ifsc_code
      ? String(payload.bank_ifsc_code).trim().toUpperCase()
      : null;

    const [res] = await pool.query(
      `INSERT INTO inv_suppliers (
        school_id, branch_id, supplier_code, company_name, contact_person, phone, email,
        tax_reg_no, pan_no, billing_address, payment_terms_days, bank_account_no, bank_ifsc_code, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        schoolId,
        resolvedBranchId,
        supplierCode,
        companyName,
        payload.contact_person ? String(payload.contact_person).trim() : null,
        payload.phone ? String(payload.phone).trim() : null,
        payload.email ? String(payload.email).trim() : null,
        taxRegNo,
        panNo,
        payload.billing_address ? String(payload.billing_address).trim() : null,
        paymentTermsDays,
        bankAccountNo,
        bankIfscCode,
        safeStatus,
      ]
    );
    return res.insertId;
  }

  static async updateSupplier(id, schoolId, payload, scopedBranchId = null, isSuperAdmin = false) {
    const companyName = String(payload.company_name || '').trim();
    const supplierCode = String(payload.supplier_code || '').trim().toUpperCase();
    if (!companyName || !supplierCode) {
      const err = new Error('Supplier code and company name are required.');
      err.statusCode = 400;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);
    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', scopedBranchId);

    const [existingRows] = await pool.query(
      `SELECT id, branch_id FROM inv_suppliers WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql} LIMIT 1`,
      [id, schoolId, ...branchGuard.params]
    );
    if (existingRows.length === 0) {
      const err = new Error('Supplier not found or you do not have permission to modify it.');
      err.statusCode = 404;
      throw err;
    }
    const existingBranchId = DataScope.parseBranchId(existingRows[0].branch_id) || DataScope.parseBranchId(scopedBranchId);

    const isDup = await DataScope.checkDuplicate({
      table: 'inv_suppliers',
      schoolId,
      branchId: existingBranchId,
      field: 'supplier_code',
      value: supplierCode,
      excludeId: id,
      allowLegacyNull: false,
    });
    if (isDup) {
      const err = new Error(`Supplier code "${supplierCode}" already exists in this campus.`);
      err.statusCode = 409;
      throw err;
    }

    const parsedPaymentTerms = Number.parseInt(payload.payment_terms_days, 10);
    const paymentTermsDays =
      Number.isInteger(parsedPaymentTerms) && parsedPaymentTerms >= 0 ? parsedPaymentTerms : 30;
    const taxRegNo = payload.tax_reg_no ? String(payload.tax_reg_no).trim().toUpperCase() : null;
    const panNo = payload.pan_no ? String(payload.pan_no).trim().toUpperCase() : null;
    const bankAccountNo = payload.bank_account_no ? String(payload.bank_account_no).trim() : null;
    const bankIfscCode = payload.bank_ifsc_code
      ? String(payload.bank_ifsc_code).trim().toUpperCase()
      : null;

    const [res] = await pool.query(
      `UPDATE inv_suppliers
       SET supplier_code = ?, company_name = ?, contact_person = ?, phone = ?, email = ?,
           tax_reg_no = ?, pan_no = ?, billing_address = ?, payment_terms_days = ?, bank_account_no = ?,
           bank_ifsc_code = ?, status = ?
       WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
      [
        supplierCode,
        companyName,
        payload.contact_person ? String(payload.contact_person).trim() : null,
        payload.phone ? String(payload.phone).trim() : null,
        payload.email ? String(payload.email).trim() : null,
        taxRegNo,
        panNo,
        payload.billing_address ? String(payload.billing_address).trim() : null,
        paymentTermsDays,
        bankAccountNo,
        bankIfscCode,
        safeStatus,
        id,
        schoolId,
        ...branchGuard.params,
      ]
    );
    return res.affectedRows > 0;
  }

  static async deleteSupplier(id, schoolId, scopedBranchId = null, isSuperAdmin = false) {
    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', scopedBranchId, isSuperAdmin);
    const [existingRows] = await pool.query(
      `SELECT id FROM inv_suppliers WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql} LIMIT 1`,
      [id, schoolId, ...branchGuard.params]
    );
    if (existingRows.length === 0) {
      const err = new Error('Supplier not found or you do not have permission to delete it.');
      err.statusCode = 404;
      throw err;
    }

    const [res] = await pool.query(
      `UPDATE inv_suppliers SET status = 4 WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
      [id, schoolId, ...branchGuard.params]
    );
    return res.affectedRows > 0;
  }

  static async getItemSuppliers(schoolId, { supplierId = '', itemId = '' } = {}, branchId = null) {
    let sql = `
      SELECT isup.*,
             i.item_name,
             i.sku_code,
             s.company_name AS supplier_name,
             s.supplier_code
      FROM inv_item_suppliers isup
      INNER JOIN inv_items i ON isup.item_id = i.id
      INNER JOIN inv_suppliers s ON isup.supplier_id = s.id
      WHERE isup.school_id = ? AND isup.status != 4 AND i.status != 4 AND s.status != 4
    `;
    const params = [schoolId];
    const parsedBranchId = DataScope.parseBranchId(branchId);
    if (parsedBranchId) {
      sql += ` AND i.branch_id = ? AND s.branch_id = ?`;
      params.push(parsedBranchId, parsedBranchId);
    }
    if (supplierId) {
      sql += ` AND isup.supplier_id = ?`;
      params.push(Number(supplierId));
    }
    if (itemId) {
      sql += ` AND isup.item_id = ?`;
      params.push(Number(itemId));
    }
    sql += ` ORDER BY isup.is_preferred_vendor DESC, isup.id DESC`;
    const [rows] = await pool.query(sql, params);
    return rows;
  }

  static async upsertItemSupplier(schoolId, payload, branchId = null, isSuperAdmin = false) {
    const itemId = Number(payload.item_id);
    const supplierId = Number(payload.supplier_id);
    if (!itemId || !supplierId) {
      const err = new Error('Item and supplier are required for rate-card mapping.');
      err.statusCode = 400;
      throw err;
    }

    const parsedBranchId = DataScope.parseBranchId(branchId);
    const validItems = await InventoryCatalogModel.validateActiveItemIds(pool, schoolId, [itemId], {
      branchId: parsedBranchId,
    });
    const validSupplier = await InventoryCatalogModel.validateActiveSupplier(pool, schoolId, supplierId, {
      branchId: parsedBranchId,
    });
    if (Number(validItems[0].branch_id) !== Number(validSupplier.branch_id)) {
      const err = new Error('Item and supplier must belong to the same campus branch.');
      err.statusCode = 400;
      throw err;
    }

    if (Number(payload.is_preferred_vendor) === 1) {
      await pool.query(
        `UPDATE inv_item_suppliers isup
         INNER JOIN inv_suppliers s ON isup.supplier_id = s.id
         SET isup.is_preferred_vendor = 0
         WHERE isup.school_id = ? AND isup.item_id = ? AND s.branch_id = ?`,
        [schoolId, itemId, Number(validSupplier.branch_id)]
      );
    }

    const [res] = await pool.query(
      `INSERT INTO inv_item_suppliers (
        school_id, item_id, supplier_id, vendor_catalog_sku, contracted_unit_price,
        min_order_qty, lead_time_days, is_preferred_vendor, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
      ON DUPLICATE KEY UPDATE
        vendor_catalog_sku = VALUES(vendor_catalog_sku),
        contracted_unit_price = VALUES(contracted_unit_price),
        min_order_qty = VALUES(min_order_qty),
        lead_time_days = VALUES(lead_time_days),
        is_preferred_vendor = VALUES(is_preferred_vendor),
        status = 1`,
      [
        schoolId,
        itemId,
        supplierId,
        payload.vendor_catalog_sku || null,
        Math.max(0, parseFloat(payload.contracted_unit_price) || 0),
        Math.max(0.01, parseFloat(payload.min_order_qty) || 1),
        Math.max(0, parseInt(payload.lead_time_days, 10) || 7),
        Number(payload.is_preferred_vendor) ? 1 : 0,
      ]
    );
    return res.insertId;
  }

  static async deleteItemSupplier(id, schoolId, branchId = null, isSuperAdmin = false) {
    const parsedBranchId = DataScope.parseBranchId(branchId);
    let checkSql = `
      SELECT isup.id
      FROM inv_item_suppliers isup
      INNER JOIN inv_items i ON isup.item_id = i.id
      INNER JOIN inv_suppliers s ON isup.supplier_id = s.id
      WHERE isup.id = ? AND isup.school_id = ? AND isup.status != 4
    `;
    const checkParams = [id, schoolId];
    if (parsedBranchId) {
      checkSql += ` AND i.branch_id = ? AND s.branch_id = ?`;
      checkParams.push(parsedBranchId, parsedBranchId);
    }
    checkSql += ` LIMIT 1`;

    const [existingRows] = await pool.query(checkSql, checkParams);
    if (existingRows.length === 0) {
      const err = new Error('Vendor rate card not found or you do not have permission to remove it.');
      err.statusCode = 404;
      throw err;
    }

    const [res] = await pool.query(
      `UPDATE inv_item_suppliers SET status = 4 WHERE id = ? AND school_id = ? AND status != 4`,
      [id, schoolId]
    );
    return res.affectedRows > 0;
  }

  // =========================================================
  // 6. ACADEMIC KIT BUNDLES (inv_kit_bundles & inv_kit_bundle_items)
  // =========================================================
  static async getKitBundles(schoolId, branchId = null, query = {}) {
    const { classId = '', academicYearId = '', search = '', status = '' } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT kb.*,
             cm.class_name,
             sec.section_name,
             ay.academic_year,
             gm.gender AS applicable_gender_name,
             bm.branch_name
      FROM inv_kit_bundles kb
      LEFT JOIN class_master cm ON kb.class_id = cm.id
      LEFT JOIN section_master sec ON kb.section_id = sec.id
      LEFT JOIN academic_year_master ay ON kb.academic_year_id = ay.id
      LEFT JOIN gender_master gm ON kb.applicable_gender_id = gm.id
      LEFT JOIN branch_master bm ON kb.branch_id = bm.id
    `;
    let whereSql = ` WHERE kb.school_id = ?`;
    const params = [schoolId];

    if (status !== undefined && status !== '') {
      whereSql += ` AND kb.status = ?`;
      params.push(Number(status));
    } else {
      whereSql += ` AND kb.status != 4`;
    }

    const parsedBranchId = DataScope.parseBranchId(branchId);
    if (parsedBranchId) {
      whereSql += ` AND kb.branch_id = ?`;
      params.push(parsedBranchId);
    }
    if (classId) {
      const parsedClassId = Number(classId);
      whereSql += ` AND (
        EXISTS (
          SELECT 1 FROM inv_kit_bundle_classes kbc
          WHERE kbc.bundle_id = kb.id AND kbc.class_id = ?
        )
        OR kb.class_id = ?
        OR (
          kb.class_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM inv_kit_bundle_classes kbc2
            WHERE kbc2.bundle_id = kb.id
          )
        )
      )`;
      params.push(parsedClassId, parsedClassId);
    }
    if (academicYearId) {
      whereSql += ` AND (kb.academic_year_id = ? OR kb.academic_year_id IS NULL)`;
      params.push(Number(academicYearId));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (kb.bundle_name LIKE ? OR kb.bundle_code LIKE ?)`;
      params.push(q, q);
    }

    let total = 0;
    let bundles;
    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total FROM inv_kit_bundles kb ${whereSql}`,
        params
      );
      total = countRow?.total || 0;
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY kb.id DESC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      bundles = rows;
    } else {
      const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY kb.id DESC`, params);
      bundles = rows;
    }

    if (bundles.length > 0) {
      const bundleIds = bundles.map((b) => b.id);
      const [[items], [bundleClasses]] = await Promise.all([
        pool.query(
          `SELECT kbi.*, i.item_name, i.sku_code, i.standard_purchase_price, i.student_selling_price, u.unit_symbol
           FROM inv_kit_bundle_items kbi
           INNER JOIN inv_items i ON kbi.item_id = i.id
           LEFT JOIN inv_units u ON i.base_unit_id = u.id
           WHERE kbi.bundle_id IN (?)`,
          [bundleIds]
        ),
        pool.query(
          `SELECT kbc.bundle_id, kbc.class_id, cm.class_name
           FROM inv_kit_bundle_classes kbc
           INNER JOIN class_master cm ON kbc.class_id = cm.id
           WHERE kbc.bundle_id IN (?)
           ORDER BY cm.id ASC`,
          [bundleIds]
        ),
      ]);

      const itemMap = {};
      for (const it of items) {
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

      for (const b of bundles) {
        b.items = itemMap[b.id] || [];
        const mappedClasses = classMap[b.id] || (
          b.class_id ? [{ id: Number(b.class_id), class_name: b.class_name || '' }] : []
        );
        b.classes = mappedClasses;
        b.class_ids = mappedClasses.map((c) => c.id);
        b.class_names = mappedClasses.map((c) => c.class_name).filter(Boolean);
        b.allocated_total = Number(
          b.items
            .reduce(
              (sum, it) => sum + (parseFloat(it.quantity) || 0) * (parseFloat(it.unit_price_allocated) || 0),
              0
            )
            .toFixed(2)
        );
      }
    }

    return pg.enabled ? formatPaginatedResult(bundles, total, pg) : bundles;
  }

  static async getKitBundleById(id, schoolId, branchId = null) {
    const bundleId = Number(id);
    if (!Number.isInteger(bundleId) || bundleId <= 0) {
      return null;
    }

    let sql = `
      SELECT kb.*,
             cm.class_name,
             sec.section_name,
             ay.academic_year,
             gm.gender AS applicable_gender_name,
             bm.branch_name
      FROM inv_kit_bundles kb
      LEFT JOIN class_master cm ON kb.class_id = cm.id
      LEFT JOIN section_master sec ON kb.section_id = sec.id
      LEFT JOIN academic_year_master ay ON kb.academic_year_id = ay.id
      LEFT JOIN gender_master gm ON kb.applicable_gender_id = gm.id
      LEFT JOIN branch_master bm ON kb.branch_id = bm.id
      WHERE kb.id = ? AND kb.school_id = ? AND kb.status != 4
    `;
    const params = [bundleId, schoolId];

    const parsedBranchId = DataScope.parseBranchId(branchId);
    if (parsedBranchId) {
      sql += ` AND kb.branch_id = ?`;
      params.push(parsedBranchId);
    }

    sql += ` LIMIT 1`;
    const [rows] = await pool.query(sql, params);
    if (!rows.length) {
      return null;
    }

    const bundle = rows[0];
    const [[items], [bundleClasses]] = await Promise.all([
      pool.query(
        `SELECT kbi.*, i.item_name, i.sku_code, i.standard_purchase_price, i.student_selling_price, u.unit_symbol
         FROM inv_kit_bundle_items kbi
         INNER JOIN inv_items i ON kbi.item_id = i.id
         LEFT JOIN inv_units u ON i.base_unit_id = u.id
         WHERE kbi.bundle_id = ?`,
        [bundle.id]
      ),
      pool.query(
        `SELECT kbc.class_id, cm.class_name
         FROM inv_kit_bundle_classes kbc
         INNER JOIN class_master cm ON kbc.class_id = cm.id
         WHERE kbc.bundle_id = ?
         ORDER BY cm.id ASC`,
        [bundle.id]
      ),
    ]);
    bundle.items = items || [];
    const mappedClasses = (bundleClasses || []).map((bc) => ({
      id: Number(bc.class_id),
      class_name: bc.class_name,
    }));
    bundle.classes =
      mappedClasses.length > 0
        ? mappedClasses
        : bundle.class_id
        ? [{ id: Number(bundle.class_id), class_name: bundle.class_name || '' }]
        : [];
    bundle.class_ids = bundle.classes.map((c) => c.id);
    bundle.class_names = bundle.classes.map((c) => c.class_name).filter(Boolean);
    bundle.allocated_total = Number(
      bundle.items
        .reduce(
          (sum, it) => sum + (parseFloat(it.quantity) || 0) * (parseFloat(it.unit_price_allocated) || 0),
          0
        )
        .toFixed(2)
    );
    return bundle;
  }

  static async saveKitBundle(schoolId, payload, id = null, scopedBranchId = null, isSuperAdmin = false) {
    const bundleName = String(payload.bundle_name || '').trim();
    const bundleCode = String(payload.bundle_code || '').trim().toUpperCase();
    const items = Array.isArray(payload.items) ? payload.items : [];

    if (!bundleName || !bundleCode) {
      const err = new Error('Bundle code and bundle name are required.');
      err.statusCode = 400;
      throw err;
    }

    const safeStatus = InventoryCatalogModel.normalizeMasterStatus(payload.status);
    const parsedScopedBranchId = DataScope.parseBranchId(scopedBranchId);
    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', parsedScopedBranchId);

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      let bundleId = id ? Number(id) : null;
      let targetBranchId = null;

      if (bundleId) {
        const [existingBundleRows] = await conn.query(
          `SELECT id, branch_id FROM inv_kit_bundles WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql} LIMIT 1`,
          [bundleId, schoolId, ...branchGuard.params]
        );
        if (existingBundleRows.length === 0) {
          const err = new Error('Academic kit bundle not found or you do not have permission to modify it.');
          err.statusCode = 404;
          throw err;
        }
        targetBranchId = DataScope.parseBranchId(existingBundleRows[0].branch_id) || parsedScopedBranchId;
      } else {
        targetBranchId = InventoryCatalogModel.requireConcreteBranchId(payload.branch_id || parsedScopedBranchId);
      }

      const isDup = await DataScope.checkDuplicate({
        table: 'inv_kit_bundles',
        schoolId,
        branchId: targetBranchId,
        field: 'bundle_code',
        value: bundleCode,
        excludeId: bundleId,
        allowLegacyNull: false,
      });
      if (isDup) {
        const err = new Error(`Kit bundle code "${bundleCode}" already exists in this campus.`);
        err.statusCode = 409;
        throw err;
      }

      const itemIds = items.map((it) => Number(it.item_id)).filter((x) => Number.isInteger(x) && x > 0);
      await InventoryCatalogModel.validateActiveItemIds(conn, schoolId, itemIds, {
        allowInactive: Boolean(bundleId) && safeStatus === 2,
        branchId: targetBranchId,
      });

      const rawClassIds = Array.isArray(payload.class_ids)
        ? payload.class_ids
        : payload.class_id !== undefined && payload.class_id !== null && payload.class_id !== ''
        ? [payload.class_id]
        : [];
      const normalizedClassIds = Array.from(
        new Set(rawClassIds.map((cid) => Number(cid)).filter((cid) => Number.isInteger(cid) && cid > 0))
      );

      if (normalizedClassIds.length > 0) {
        const [validClassRows] = await conn.query(
          `SELECT id FROM class_master WHERE school_id = ? AND status != 4 AND id IN (?)`,
          [schoolId, normalizedClassIds]
        );
        const validSet = new Set((validClassRows || []).map((r) => Number(r.id)));
        const invalidId = normalizedClassIds.find((cid) => !validSet.has(cid));
        if (invalidId) {
          const err = new Error('One or more selected classes are invalid.');
          err.statusCode = 400;
          throw err;
        }
      }
      const primaryClassId = normalizedClassIds.length > 0 ? normalizedClassIds[0] : null;

      let applicableGenderId = null;
      if (
        payload.applicable_gender_id !== undefined &&
        payload.applicable_gender_id !== null &&
        payload.applicable_gender_id !== ''
      ) {
        const parsedGenderId = Number(payload.applicable_gender_id);
        if (!Number.isInteger(parsedGenderId) || parsedGenderId <= 0) {
          const err = new Error('Selected gender is invalid.');
          err.statusCode = 400;
          throw err;
        }
        const [genderRows] = await conn.query(
          `SELECT id FROM gender_master WHERE id = ? LIMIT 1`,
          [parsedGenderId]
        );
        if (genderRows.length === 0) {
          const err = new Error('Selected gender does not exist in gender master.');
          err.statusCode = 400;
          throw err;
        }
        applicableGenderId = parsedGenderId;
      }

      if (bundleId) {
        const [upd] = await conn.query(
          `UPDATE inv_kit_bundles
           SET bundle_code = ?, bundle_name = ?, academic_year_id = ?, class_id = ?,
               section_id = ?, applicable_gender_id = ?, description = ?, status = ?
           WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
          [
            bundleCode,
            bundleName,
            payload.academic_year_id ? Number(payload.academic_year_id) : null,
            primaryClassId,
            payload.section_id ? Number(payload.section_id) : null,
            applicableGenderId,
            payload.description || null,
            safeStatus,
            bundleId,
            schoolId,
            ...branchGuard.params,
          ]
        );
        if (upd.affectedRows === 0) {
          const err = new Error('Academic kit bundle not found or you do not have permission to modify it.');
          err.statusCode = 404;
          throw err;
        }
        await conn.query(`DELETE FROM inv_kit_bundle_classes WHERE bundle_id = ? AND school_id = ?`, [
          bundleId,
          schoolId,
        ]);
        await conn.query(`DELETE FROM inv_kit_bundle_items WHERE bundle_id = ? AND school_id = ?`, [
          bundleId,
          schoolId,
        ]);
      } else {
        const [ins] = await conn.query(
          `INSERT INTO inv_kit_bundles (
            school_id, branch_id, bundle_code, bundle_name, academic_year_id, class_id,
            section_id, applicable_gender_id, description, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            schoolId,
            targetBranchId,
            bundleCode,
            bundleName,
            payload.academic_year_id ? Number(payload.academic_year_id) : null,
            primaryClassId,
            payload.section_id ? Number(payload.section_id) : null,
            applicableGenderId,
            payload.description || null,
            safeStatus,
          ]
        );
        bundleId = ins.insertId;
      }

      for (const cid of normalizedClassIds) {
        await conn.query(
          `INSERT INTO inv_kit_bundle_classes (school_id, bundle_id, class_id)
           VALUES (?, ?, ?)`,
          [schoolId, bundleId, cid]
        );
      }

      for (const it of items) {
        const itemId = Number(it.item_id);
        const qty = Math.max(0.01, parseFloat(it.quantity) || 1);
        const priceAlloc = Math.max(0, parseFloat(it.unit_price_allocated) || 0);
        if (itemId) {
          await conn.query(
            `INSERT INTO inv_kit_bundle_items (school_id, bundle_id, item_id, quantity, unit_price_allocated, is_optional)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [schoolId, bundleId, itemId, qty, priceAlloc, Number(it.is_optional) ? 1 : 0]
          );
        }
      }

      await conn.commit();
      return bundleId;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async deleteKitBundle(id, schoolId, scopedBranchId = null, isSuperAdmin = false) {
    const branchGuard = InventoryCatalogModel.buildMutationBranchClause('branch_id', scopedBranchId, isSuperAdmin);
    const [existingRows] = await pool.query(
      `SELECT id FROM inv_kit_bundles WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql} LIMIT 1`,
      [id, schoolId, ...branchGuard.params]
    );
    if (existingRows.length === 0) {
      const err = new Error('Academic kit bundle not found or you do not have permission to delete it.');
      err.statusCode = 404;
      throw err;
    }

    const [res] = await pool.query(
      `UPDATE inv_kit_bundles SET status = 4 WHERE id = ? AND school_id = ? AND status != 4${branchGuard.sql}`,
      [id, schoolId, ...branchGuard.params]
    );
    return res.affectedRows > 0;
  }
}

module.exports = InventoryCatalogModel;
