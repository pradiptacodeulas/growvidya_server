const { pool } = require('../config/db.config');
const LibrarySettingModel = require('./librarySetting.model');
const LibraryCatalogModel = require('./libraryCatalog.model');

const VALID_ACQ_TYPES = ['PURCHASE', 'DONATION', 'SCHOOL_TRANSFER', 'SPECIMEN'];
const VALID_ACQ_STATUSES = [
  'REQUESTED',
  'APPROVED',
  'ORDERED',
  'PARTIALLY_RECEIVED',
  'RECEIVED',
  'CANCELLED',
];

const createBadRequestError = (message) => {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
};

const escapeLike = (str) => String(str || '').replace(/[\\%_]/g, '\\$&');

const getLocalTodayDateStr = () => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

const parseStrictDateOrDefault = (rawVal, fallback, label = 'Date') => {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallback;
  const s = String(rawVal).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw createBadRequestError(`${label} must be in YYYY-MM-DD format.`);
  }
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    throw createBadRequestError(`${label} is not a valid calendar date.`);
  }
  return s;
};

const requireValidBranchForSchool = async (connOrPool, schoolId, branchId) => {
  if (typeof branchId === 'boolean') {
    throw createBadRequestError('A valid campus branch is required.');
  }
  const parsedBranchId = Number(branchId);
  if (!Number.isInteger(parsedBranchId) || parsedBranchId <= 0) {
    throw createBadRequestError('A valid campus branch is required.');
  }
  const [[validBranch]] = await connOrPool.query(
    `SELECT id FROM branch_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
    [parsedBranchId, Number(schoolId)]
  );
  if (!validBranch) {
    throw createBadRequestError('Selected campus branch is invalid for this school.');
  }
  return parsedBranchId;
};

const parseAllowedStatus = (rawVal, fallback = 1) => {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallback;
  if (typeof rawVal === 'boolean') {
    throw createBadRequestError('Status must be 1 (Active) or 2 (Inactive).');
  }
  const str = String(rawVal).trim();
  if (!/^\d+$/.test(str)) {
    throw createBadRequestError('Status must be 1 (Active) or 2 (Inactive).');
  }
  const parsed = Number(str);
  if (parsed !== 1 && parsed !== 2) {
    throw createBadRequestError(
      'Status must be 1 (Active) or 2 (Inactive). Use delete endpoints for removal.'
    );
  }
  return parsed;
};

const parseBoundedInt = (rawVal, { fallback, min = 0, max = 500, label = 'Value' }) => {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallback;
  if (typeof rawVal === 'boolean') {
    throw createBadRequestError(`${label} must be a whole number between ${min} and ${max}.`);
  }
  const str = String(rawVal).trim();
  if (!/^-?\d+$/.test(str)) {
    throw createBadRequestError(`${label} must be a valid whole number.`);
  }
  const parsed = Number(str);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw createBadRequestError(`${label} must be a whole number between ${min} and ${max}.`);
  }
  return parsed;
};

const parseBoundedDecimal = (
  rawVal,
  { fallback = 0, min = 0, max = 9999999999.99, label = 'Amount' }
) => {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallback;
  if (typeof rawVal === 'boolean') {
    throw createBadRequestError(`${label} must be a valid number.`);
  }
  const str = String(rawVal).trim();
  if (!/^-?\d+(\.\d+)?$/.test(str)) {
    throw createBadRequestError(`${label} must be a valid number.`);
  }
  const parsed = Number(str);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw createBadRequestError(`${label} must be between ${min} and ${max}.`);
  }
  return Number(parsed.toFixed(2));
};

const cleanOptStr = (val, maxLen) => {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  return s.slice(0, maxLen);
};

class LibraryAcquisitionModel {
  // =========================================================
  // 1. VENDORS & DONORS (lib_vendors)
  // =========================================================
  static async getVendors(schoolId, branchIdOrOpts = null) {
    const opts =
      branchIdOrOpts && typeof branchIdOrOpts === 'object'
        ? branchIdOrOpts
        : { branchId: branchIdOrOpts };
    const { branchId = null, search = '', status = null, page = null, limit = null } = opts;

    const whereParts = ['v.school_id = ?', 'v.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('v.branch_id = ?');
      whereParams.push(Number(branchId));
    }

    if (status !== null && status !== undefined && status !== '') {
      const parsedStatus = parseAllowedStatus(status, null);
      if (parsedStatus) {
        whereParts.push('v.status = ?');
        whereParams.push(parsedStatus);
      }
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const like = `%${escapeLike(cleanSearch)}%`;
      whereParts.push(
        "(v.vendor_code LIKE ? ESCAPE '\\\\' OR v.vendor_name LIKE ? ESCAPE '\\\\' OR COALESCE(v.contact_person, '') LIKE ? ESCAPE '\\\\' OR COALESCE(v.phone, '') LIKE ? ESCAPE '\\\\' OR COALESCE(v.email, '') LIKE ? ESCAPE '\\\\' OR COALESCE(v.gst_no, '') LIKE ? ESCAPE '\\\\')"
      );
      whereParams.push(like, like, like, like, like, like);
    }

    const whereSql = whereParts.join(' AND ');
    const isPaginated =
      (page !== null && page !== undefined && page !== '') ||
      (limit !== null && limit !== undefined && limit !== '');

    let total = 0;
    let safePage = 1;
    let safeLimit = 10;
    let limitSql = '';
    const queryParams = [...whereParams];

    if (isPaginated) {
      safePage = Math.max(1, Number.parseInt(page, 10) || 1);
      safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10));
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total FROM lib_vendors v WHERE ${whereSql}`,
        whereParams
      );
      total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / safeLimit));
      if (safePage > totalPages) safePage = totalPages;
      const offset = (safePage - 1) * safeLimit;
      limitSql = ' LIMIT ? OFFSET ?';
      queryParams.push(safeLimit, offset);
    }

    const [rows] = await pool.query(
      `SELECT v.*,
              v.gst_no AS gst_tax_no,
              b.branch_name,
              (SELECT COUNT(*)
               FROM lib_acquisitions a
               WHERE a.vendor_id = v.id AND a.school_id = v.school_id AND a.status != 4) AS acquisitions_count,
              (SELECT COALESCE(SUM(a.total_amount), 0)
               FROM lib_acquisitions a
               WHERE a.vendor_id = v.id AND a.school_id = v.school_id AND a.status != 4 AND a.acq_status != 'CANCELLED') AS total_purchase_value
       FROM lib_vendors v
       LEFT JOIN branch_master b ON v.branch_id = b.id AND b.school_id = v.school_id AND b.status != 4
       WHERE ${whereSql}
       ORDER BY v.vendor_name ASC${limitSql}`,
      queryParams
    );

    if (isPaginated) {
      return {
        items: rows,
        pagination: {
          total,
          page: safePage,
          limit: safeLimit,
          totalPages: Math.max(1, Math.ceil(total / safeLimit)),
        },
      };
    }
    return rows;
  }

  static async getVendorById(schoolId, id, branchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND v.branch_id = ?';
      params.push(Number(branchId));
    }

    const [[row]] = await pool.query(
      `SELECT v.*,
              v.gst_no AS gst_tax_no,
              b.branch_name,
              (SELECT COUNT(*)
               FROM lib_acquisitions a
               WHERE a.vendor_id = v.id AND a.school_id = v.school_id AND a.status != 4) AS acquisitions_count,
              (SELECT COALESCE(SUM(a.total_amount), 0)
               FROM lib_acquisitions a
               WHERE a.vendor_id = v.id AND a.school_id = v.school_id AND a.status != 4 AND a.acq_status != 'CANCELLED') AS total_purchase_value
       FROM lib_vendors v
       LEFT JOIN branch_master b ON v.branch_id = b.id AND b.school_id = v.school_id AND b.status != 4
       WHERE v.id = ? AND v.school_id = ? AND v.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );

    return row || null;
  }

  static async createVendor(schoolId, data) {
    const vendorCode = String(data.vendor_code || '').trim().toUpperCase();
    const vendorName = String(data.vendor_name || '').trim();
    if (!vendorCode) throw createBadRequestError('Vendor code is required.');
    if (!vendorName) throw createBadRequestError('Vendor name is required.');
    if (vendorCode.length > 50) throw createBadRequestError('Vendor code must be 50 characters or fewer.');
    if (vendorName.length > 200) throw createBadRequestError('Vendor name must be 200 characters or fewer.');

    const branchId = await requireValidBranchForSchool(pool, schoolId, data.branch_id);
    const nextStatus = parseAllowedStatus(data.status, 1);

    const [result] = await pool.query(
      `INSERT INTO lib_vendors
        (school_id, branch_id, vendor_code, vendor_name, contact_person, phone, email, gst_no, address, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(schoolId),
        branchId,
        vendorCode,
        vendorName,
        cleanOptStr(data.contact_person, 150),
        cleanOptStr(data.phone, 50),
        cleanOptStr(data.email, 150),
        cleanOptStr(data.gst_no ?? data.gst_tax_no, 50),
        cleanOptStr(data.address, 1000),
        nextStatus,
      ]
    );
    return result.insertId;
  }

  static async updateVendor(schoolId, id, data, scopedBranchId = null) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const findParams = [Number(id), Number(schoolId)];
      let branchScopeSql = '';
      if (scopedBranchId) {
        branchScopeSql = ' AND branch_id = ?';
        findParams.push(Number(scopedBranchId));
      }

      const [[existing]] = await conn.query(
        `SELECT * FROM lib_vendors WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const vendorCode =
        data.vendor_code !== undefined
          ? String(data.vendor_code || '').trim().toUpperCase()
          : String(existing.vendor_code || '').trim().toUpperCase();
      const vendorName =
        data.vendor_name !== undefined
          ? String(data.vendor_name || '').trim()
          : String(existing.vendor_name || '').trim();
      if (!vendorCode) throw createBadRequestError('Vendor code is required.');
      if (!vendorName) throw createBadRequestError('Vendor name is required.');
      if (vendorCode.length > 50) throw createBadRequestError('Vendor code must be 50 characters or fewer.');
      if (vendorName.length > 200) throw createBadRequestError('Vendor name must be 200 characters or fewer.');

      let targetBranchId = Number(existing.branch_id);
      if (data.branch_id !== undefined && data.branch_id !== null && data.branch_id !== '') {
        targetBranchId = await requireValidBranchForSchool(conn, schoolId, data.branch_id);
      }

      if (targetBranchId !== Number(existing.branch_id)) {
        const [[deps]] = await conn.query(
          `SELECT COUNT(*) AS cnt FROM lib_acquisitions WHERE vendor_id = ? AND school_id = ? AND status != 4`,
          [Number(id), Number(schoolId)]
        );
        if (Number(deps?.cnt || 0) > 0) {
          throw createBadRequestError(
            `Cannot move this vendor to another branch while ${deps.cnt} acquisition batch(es) are linked to it.`
          );
        }
      }

      const nextContact =
        data.contact_person !== undefined
          ? cleanOptStr(data.contact_person, 150)
          : existing.contact_person || null;
      const nextPhone =
        data.phone !== undefined ? cleanOptStr(data.phone, 50) : existing.phone || null;
      const nextEmail =
        data.email !== undefined ? cleanOptStr(data.email, 150) : existing.email || null;
      const nextGst =
        data.gst_no !== undefined || data.gst_tax_no !== undefined
          ? cleanOptStr(data.gst_no ?? data.gst_tax_no, 50)
          : existing.gst_no || null;
      const nextAddress =
        data.address !== undefined ? cleanOptStr(data.address, 1000) : existing.address || null;
      const nextStatus = parseAllowedStatus(data.status, Number(existing.status || 1));

      const updParams = [
        targetBranchId,
        vendorCode,
        vendorName,
        nextContact,
        nextPhone,
        nextEmail,
        nextGst,
        nextAddress,
        nextStatus,
        Number(id),
        Number(schoolId),
      ];
      if (scopedBranchId) updParams.push(Number(scopedBranchId));

      const [result] = await conn.query(
        `UPDATE lib_vendors
         SET branch_id = ?,
             vendor_code = ?,
             vendor_name = ?,
             contact_person = ?,
             phone = ?,
             email = ?,
             gst_no = ?,
             address = ?,
             status = ?
         WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}`,
        updParams
      );
      await conn.commit();
      return result.affectedRows > 0;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async deleteVendor(schoolId, id, scopedBranchId = null) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const findParams = [Number(id), Number(schoolId)];
      let branchScopeSql = '';
      if (scopedBranchId) {
        branchScopeSql = ' AND branch_id = ?';
        findParams.push(Number(scopedBranchId));
      }

      const [[existing]] = await conn.query(
        `SELECT id FROM lib_vendors WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const [[deps]] = await conn.query(
        `SELECT COUNT(*) AS active_acqs
         FROM lib_acquisitions
         WHERE vendor_id = ? AND school_id = ? AND status != 4`,
        [Number(id), Number(schoolId)]
      );
      if (Number(deps?.active_acqs || 0) > 0) {
        throw createBadRequestError(
          `Cannot delete this vendor while ${deps.active_acqs} acquisition batch(es) are linked to it. You can mark the vendor as Inactive instead.`
        );
      }

      const [result] = await conn.query(
        `UPDATE lib_vendors SET status = 4 WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}`,
        findParams
      );
      await conn.commit();
      return result.affectedRows > 0;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  // =========================================================
  // 2. ACQUISITIONS & AUTO-ACCESSIONING (lib_acquisitions)
  // =========================================================
  static async getAcquisitions(
    schoolId,
    {
      branchId = null,
      libraryId = null,
      vendorId = null,
      acqType = null,
      acqStatus = null,
      search = '',
      page = null,
      limit = null,
    } = {}
  ) {
    const whereParts = ['a.school_id = ?', 'a.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('a.branch_id = ?');
      whereParams.push(Number(branchId));
    }
    if (libraryId) {
      whereParts.push('a.library_id = ?');
      whereParams.push(Number(libraryId));
    }
    if (vendorId) {
      whereParts.push('a.vendor_id = ?');
      whereParams.push(Number(vendorId));
    }
    if (acqType) {
      const cleanType = String(acqType).trim().toUpperCase();
      if (VALID_ACQ_TYPES.includes(cleanType)) {
        whereParts.push('a.acq_type = ?');
        whereParams.push(cleanType);
      }
    }
    if (acqStatus) {
      const cleanStatus = String(acqStatus).trim().toUpperCase();
      if (VALID_ACQ_STATUSES.includes(cleanStatus)) {
        whereParts.push('a.acq_status = ?');
        whereParams.push(cleanStatus);
      }
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const like = `%${escapeLike(cleanSearch)}%`;
      whereParts.push(
        `(a.acq_number LIKE ? ESCAPE '\\\\' OR COALESCE(a.invoice_no, '') LIKE ? ESCAPE '\\\\' OR COALESCE(a.donor_name, '') LIKE ? ESCAPE '\\\\' OR COALESCE(v.vendor_name, '') LIKE ? ESCAPE '\\\\' OR l.library_name LIKE ? ESCAPE '\\\\')`
      );
      whereParams.push(like, like, like, like, like);
    }

    const whereSql = whereParts.join(' AND ');
    const isPaginated =
      (page !== null && page !== undefined && page !== '') ||
      (limit !== null && limit !== undefined && limit !== '');

    let total = 0;
    let safePage = 1;
    let safeLimit = 10;
    let limitSql = '';
    const queryParams = [...whereParams];

    if (isPaginated) {
      safePage = Math.max(1, Number.parseInt(page, 10) || 1);
      safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10));
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM lib_acquisitions a
         INNER JOIN lib_libraries l ON a.library_id = l.id AND l.school_id = a.school_id
         LEFT JOIN lib_vendors v ON a.vendor_id = v.id AND v.school_id = a.school_id
         WHERE ${whereSql}`,
        whereParams
      );
      total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / safeLimit));
      if (safePage > totalPages) safePage = totalPages;
      const offset = (safePage - 1) * safeLimit;
      limitSql = ' LIMIT ? OFFSET ?';
      queryParams.push(safeLimit, offset);
    }

    const [acqs] = await pool.query(
      `SELECT a.*,
              a.acq_number AS accession_batch_no,
              a.acq_type AS acquisition_type,
              b.branch_name,
              l.library_name, l.library_code,
              v.vendor_name, v.vendor_code,
              NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS received_by_name,
              (SELECT COUNT(*)
               FROM lib_book_copies bc
               INNER JOIN lib_acquisition_items ai2 ON bc.acquisition_item_id = ai2.id
               WHERE ai2.acquisition_id = a.id AND bc.school_id = a.school_id AND bc.status != 4) AS generated_copies_count
       FROM lib_acquisitions a
       INNER JOIN lib_libraries l ON a.library_id = l.id AND l.school_id = a.school_id
       LEFT JOIN branch_master b ON a.branch_id = b.id AND b.school_id = a.school_id AND b.status != 4
       LEFT JOIN lib_vendors v ON a.vendor_id = v.id AND v.school_id = a.school_id
       LEFT JOIN user_master u ON a.created_by = u.id
       WHERE ${whereSql}
       ORDER BY a.id DESC${limitSql}`,
      queryParams
    );

    let enriched = [];
    if (acqs.length > 0) {
      const acqIds = acqs.map((r) => r.id);
      const [items] = await pool.query(
        `SELECT ai.*, bk.title AS book_title, bk.isbn_13, c.category_name
         FROM lib_acquisition_items ai
         INNER JOIN lib_books bk ON ai.book_id = bk.id
         LEFT JOIN lib_categories c ON bk.category_id = c.id
         WHERE ai.school_id = ? AND ai.acquisition_id IN (?)
         ORDER BY ai.id ASC`,
        [Number(schoolId), acqIds]
      );

      const itemMap = {};
      for (const item of items) {
        if (!itemMap[item.acquisition_id]) itemMap[item.acquisition_id] = [];
        itemMap[item.acquisition_id].push(item);
      }

      enriched = acqs.map((a) => ({
        ...a,
        items: itemMap[a.id] || [],
      }));
    }

    if (isPaginated) {
      return {
        items: enriched,
        pagination: {
          total,
          page: safePage,
          limit: safeLimit,
          totalPages: Math.max(1, Math.ceil(total / safeLimit)),
        },
      };
    }
    return enriched;
  }

  static async getAcquisitionById(schoolId, id, branchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND a.branch_id = ?';
      params.push(Number(branchId));
    }

    const [[row]] = await pool.query(
      `SELECT a.*,
              a.acq_number AS accession_batch_no,
              a.acq_type AS acquisition_type,
              b.branch_name,
              l.library_name, l.library_code,
              v.vendor_name, v.vendor_code,
              NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS received_by_name,
              NULLIF(TRIM(CONCAT_WS(' ', ap.first_name, ap.last_name)), '') AS approved_by_name,
              (SELECT COUNT(*)
               FROM lib_book_copies bc
               INNER JOIN lib_acquisition_items ai2 ON bc.acquisition_item_id = ai2.id
               WHERE ai2.acquisition_id = a.id AND bc.school_id = a.school_id AND bc.status != 4) AS generated_copies_count
       FROM lib_acquisitions a
       INNER JOIN lib_libraries l ON a.library_id = l.id AND l.school_id = a.school_id
       LEFT JOIN branch_master b ON a.branch_id = b.id AND b.school_id = a.school_id AND b.status != 4
       LEFT JOIN lib_vendors v ON a.vendor_id = v.id AND v.school_id = a.school_id
       LEFT JOIN user_master u ON a.created_by = u.id
       LEFT JOIN user_master ap ON a.approved_by = ap.id
       WHERE a.id = ? AND a.school_id = ? AND a.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );
    if (!row) return null;

    const [[items], [generatedCopies]] = await Promise.all([
      pool.query(
        `SELECT ai.*, bk.title AS book_title, bk.isbn_13, c.category_name
         FROM lib_acquisition_items ai
         INNER JOIN lib_books bk ON ai.book_id = bk.id
         LEFT JOIN lib_categories c ON bk.category_id = c.id
         WHERE ai.school_id = ? AND ai.acquisition_id = ?
         ORDER BY ai.id ASC`,
        [Number(schoolId), row.id]
      ),
      pool.query(
        `SELECT bc.id, bc.book_id, bc.acquisition_item_id, bc.accession_no, bc.barcode_code,
                bc.copy_condition, bc.availability_status, bc.purchase_price, bc.acquired_date,
                bk.title AS book_title,
                rs.rack_code, rs.shelf_label AS shelf_code
         FROM lib_book_copies bc
         INNER JOIN lib_acquisition_items ai ON bc.acquisition_item_id = ai.id
         INNER JOIN lib_books bk ON bc.book_id = bk.id
         LEFT JOIN lib_racks_shelves rs ON bc.rack_shelf_id = rs.id
         WHERE bc.school_id = ? AND ai.acquisition_id = ? AND bc.status != 4
         ORDER BY bc.id ASC`,
        [Number(schoolId), row.id]
      ),
    ]);

    return {
      ...row,
      items,
      generated_copies: generatedCopies,
    };
  }

  static async createAcquisition(schoolId, data) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const parsedSchoolId = Number(schoolId);
      const branchId = await requireValidBranchForSchool(conn, parsedSchoolId, data.branch_id);

      const libraryId = Number(data.library_id);
      if (typeof data.library_id === 'boolean' || !Number.isInteger(libraryId) || libraryId <= 0) {
        throw createBadRequestError('A valid receiving Campus Library is required.');
      }
      const [[lib]] = await conn.query(
        `SELECT id, branch_id FROM lib_libraries WHERE id = ? AND school_id = ? AND branch_id = ? AND status = 1 LIMIT 1`,
        [libraryId, parsedSchoolId, branchId]
      );
      if (!lib) {
        throw createBadRequestError(
          'Selected Campus Library is inactive or does not belong to the active branch.'
        );
      }

      let vendorId = null;
      if (data.vendor_id !== undefined && data.vendor_id !== null && data.vendor_id !== '') {
        const parsedVendorId = Number(data.vendor_id);
        if (typeof data.vendor_id === 'boolean' || !Number.isInteger(parsedVendorId) || parsedVendorId <= 0) {
          throw createBadRequestError('Selected vendor is invalid.');
        }
        const [[ven]] = await conn.query(
          `SELECT id FROM lib_vendors WHERE id = ? AND school_id = ? AND branch_id = ? AND status = 1 LIMIT 1`,
          [parsedVendorId, parsedSchoolId, branchId]
        );
        if (!ven) {
          throw createBadRequestError(
            'Selected vendor is inactive or does not belong to the active branch.'
          );
        }
        vendorId = parsedVendorId;
      }

      const rawAcqType = String(data.acq_type ?? data.acquisition_type ?? 'PURCHASE')
        .trim()
        .toUpperCase();
      if (!VALID_ACQ_TYPES.includes(rawAcqType)) {
        throw createBadRequestError(
          `Invalid acquisition type "${data.acq_type || data.acquisition_type}".`
        );
      }

      const rawAcqStatus = String(data.acq_status || 'RECEIVED').trim().toUpperCase();
      if (!VALID_ACQ_STATUSES.includes(rawAcqStatus)) {
        throw createBadRequestError(`Invalid acquisition status "${data.acq_status}".`);
      }

      const acqDate = parseStrictDateOrDefault(
        data.order_date ?? data.acquisition_date,
        getLocalTodayDateStr(),
        'Order / Acquisition date'
      );
      const receivedDate =
        rawAcqStatus === 'RECEIVED' || rawAcqStatus === 'PARTIALLY_RECEIVED'
          ? parseStrictDateOrDefault(data.received_date, acqDate, 'Received date')
          : null;

      const rawItems = Array.isArray(data.items) ? data.items : [];
      if (rawItems.length === 0) {
        throw createBadRequestError('At least one book item is required for an acquisition.');
      }
      if (rawItems.length > 100) {
        throw createBadRequestError('An acquisition batch can contain at most 100 line items.');
      }

      const validatedItems = [];
      let totalAmount = 0;

      for (let idx = 0; idx < rawItems.length; idx++) {
        const item = rawItems[idx] || {};
        const rowLabel = `Item #${idx + 1}`;
        const bookId = Number(item.book_id);
        if (typeof item.book_id === 'boolean' || !Number.isInteger(bookId) || bookId <= 0) {
          throw createBadRequestError(`${rowLabel}: Please select a valid catalog book.`);
        }
        const [[bk]] = await conn.query(
          `SELECT id FROM lib_books WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
          [bookId, parsedSchoolId, branchId]
        );
        if (!bk) {
          throw createBadRequestError(
            `${rowLabel}: Selected book does not exist in the active branch.`
          );
        }

        let rackShelfId = null;
        if (item.rack_shelf_id !== undefined && item.rack_shelf_id !== null && item.rack_shelf_id !== '') {
          const parsedRackId = Number(item.rack_shelf_id);
          if (typeof item.rack_shelf_id === 'boolean' || !Number.isInteger(parsedRackId) || parsedRackId <= 0) {
            throw createBadRequestError(`${rowLabel}: Selected rack/shelf is invalid.`);
          }
          const [[rk]] = await conn.query(
            `SELECT id FROM lib_racks_shelves WHERE id = ? AND school_id = ? AND branch_id = ? AND library_id = ? AND status != 4 LIMIT 1`,
            [parsedRackId, parsedSchoolId, branchId, libraryId]
          );
          if (!rk) {
            throw createBadRequestError(
              `${rowLabel}: Selected rack/shelf does not belong to the receiving Campus Library.`
            );
          }
          rackShelfId = parsedRackId;
        }

        const orderedQty = parseBoundedInt(item.ordered_qty ?? item.received_qty, {
          fallback: 1,
          min: 1,
          max: 500,
          label: `${rowLabel} ordered quantity`,
        });

        let receivedQty = 0;
        if (rawAcqStatus === 'RECEIVED') {
          receivedQty = parseBoundedInt(item.received_qty ?? orderedQty, {
            fallback: orderedQty,
            min: 1,
            max: orderedQty,
            label: `${rowLabel} received quantity`,
          });
        } else if (rawAcqStatus === 'PARTIALLY_RECEIVED') {
          receivedQty = parseBoundedInt(item.received_qty ?? 0, {
            fallback: 0,
            min: 0,
            max: orderedQty,
            label: `${rowLabel} received quantity`,
          });
        }

        const unitPrice = parseBoundedDecimal(item.unit_price, {
          fallback: 0,
          min: 0,
          label: `${rowLabel} unit price`,
        });
        const discountPct = parseBoundedDecimal(item.discount_pct, {
          fallback: 0,
          min: 0,
          max: 100,
          label: `${rowLabel} discount %`,
        });

        const billingQty =
          rawAcqStatus === 'RECEIVED' || rawAcqStatus === 'PARTIALLY_RECEIVED'
            ? receivedQty
            : orderedQty;
        const lineTotal = Number((billingQty * unitPrice * (1 - discountPct / 100)).toFixed(2));
        const netUnitCost =
          billingQty > 0 ? Number((lineTotal / billingQty).toFixed(2)) : unitPrice;

        totalAmount = Number((totalAmount + lineTotal).toFixed(2));
        validatedItems.push({
          bookId,
          rackShelfId,
          orderedQty,
          receivedQty,
          unitPrice,
          discountPct,
          lineTotal,
          netUnitCost,
        });
      }

      const rawBatchNo = String(data.acq_number ?? data.accession_batch_no ?? '')
        .trim()
        .toUpperCase();
      if (rawBatchNo.length > 50) {
        throw createBadRequestError('Batch number must be 50 characters or fewer.');
      }
      const batchNo = rawBatchNo
        ? rawBatchNo
        : await LibrarySettingModel.generateVoucherNumber(
            parsedSchoolId,
            'lib_acquisitions',
            'acq_number',
            'acq_prefix',
            'ACQ',
            conn,
            branchId
          );

      const actorUserId =
        data.received_by || data.created_by ? Number(data.received_by || data.created_by) : null;
      const approverUserId =
        rawAcqStatus !== 'REQUESTED' && rawAcqStatus !== 'CANCELLED' ? actorUserId : null;

      const [acqRes] = await conn.query(
        `INSERT INTO lib_acquisitions
          (school_id, branch_id, library_id, acq_number, acq_type, vendor_id,
           donor_name, order_date, received_date, invoice_no, total_amount,
           acq_status, created_by, approved_by, remarks, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          parsedSchoolId,
          branchId,
          libraryId,
          batchNo,
          rawAcqType,
          vendorId,
          cleanOptStr(data.donor_name, 150),
          acqDate,
          receivedDate,
          cleanOptStr(data.invoice_no, 80),
          totalAmount,
          rawAcqStatus,
          actorUserId,
          approverUserId,
          cleanOptStr(data.remarks, 1000),
        ]
      );
      const acquisitionId = acqRes.insertId;

      let copiesGenerated = 0;
      let reservationsAllocated = 0;
      const shouldGenerateCopies =
        rawAcqStatus === 'RECEIVED' || rawAcqStatus === 'PARTIALLY_RECEIVED';

      for (const item of validatedItems) {
        const [aiRes] = await conn.query(
          `INSERT INTO lib_acquisition_items
            (school_id, acquisition_id, book_id, ordered_qty, received_qty, unit_price, discount_pct, line_total)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            parsedSchoolId,
            acquisitionId,
            item.bookId,
            item.orderedQty,
            item.receivedQty,
            item.unitPrice,
            item.discountPct,
            item.lineTotal,
          ]
        );
        const acqItemId = aiRes.insertId;

        if (shouldGenerateCopies && item.receivedQty > 0) {
          const batchRes = await LibraryCatalogModel.insertPhysicalCopiesBatch(conn, {
            schoolId: parsedSchoolId,
            branchId,
            bookId: item.bookId,
            libraryId,
            rackShelfId: item.rackShelfId,
            quantity: item.receivedQty,
            copyCondition: 'NEW',
            purchasePrice: item.netUnitCost,
            isReferenceOnly: 0,
            acquiredDate: receivedDate || acqDate,
            acquisitionItemId: acqItemId,
            allocateReservations: true,
          });
          copiesGenerated += batchRes.copies.length;
          reservationsAllocated += batchRes.allocatedReservations.length;
        }
      }

      await conn.commit();
      return {
        id: acquisitionId,
        accession_batch_no: batchNo,
        copies_generated: copiesGenerated,
        reservations_allocated: reservationsAllocated,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }
}

module.exports = LibraryAcquisitionModel;
