const { pool } = require('../config/db.config');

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

const parseStrictDateOrDefault = (rawVal, fallback) => {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallback;
  const s = String(rawVal).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw createBadRequestError('Acquired date must be in YYYY-MM-DD format.');
  }
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    throw createBadRequestError('Acquired date is not a valid calendar date.');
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

const parseNonNegativeInt = (rawVal, fallback = 0, label = 'Capacity') => {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallback;
  if (typeof rawVal === 'boolean') {
    throw createBadRequestError(`${label} must be a non-negative whole number.`);
  }
  const str = String(rawVal).trim();
  if (!/^\d+$/.test(str)) {
    throw createBadRequestError(`${label} must be a non-negative whole number.`);
  }
  const parsed = Number(str);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 2147483647) {
    throw createBadRequestError(`${label} must be a whole number between 0 and 2147483647.`);
  }
  return parsed;
};

const parseBoundedInt = (rawVal, { fallback, min = 0, max = 2147483647, label = 'Value' }) => {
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

const parseNonNegativeDecimal = (rawVal, fallback = 0, label = 'Price') => {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallback;
  if (typeof rawVal === 'boolean') {
    throw createBadRequestError(`${label} must be a non-negative number.`);
  }
  const str = String(rawVal).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) {
    throw createBadRequestError(`${label} must be a non-negative number.`);
  }
  const parsed = Number(str);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 9999999999.99) {
    throw createBadRequestError(`${label} must be between 0 and 9999999999.99.`);
  }
  return Number(parsed.toFixed(2));
};

// Strictly enforces our standard status convention: 1 = Active, 2 = Inactive, 4 = Soft Delete (blocked on create/update)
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
    throw createBadRequestError('Status must be 1 (Active) or 2 (Inactive). Use delete endpoints for removal.');
  }
  return parsed;
};

const VALID_COPY_CONDITIONS = ['NEW', 'GOOD', 'FAIR', 'POOR', 'DAMAGED'];
const VALID_AVAILABILITY_STATUSES = ['AVAILABLE', 'ISSUED', 'RESERVED_HOLD', 'UNDER_REPAIR', 'LOST', 'WEEDED'];

/**
 * Option A smart sequential code generator (BigInt-safe for >15-digit numeric barcodes):
 * - If qty === 1: returns [cleanStart]
 * - If cleanStart ends with digits (e.g. HIST-001): increments numeric suffix preserving zero-padding
 * - Otherwise (e.g. HIST-A): appends -1, -2, ..., -qty
 */
const buildSequentialCodes = (rawStart, qty) => {
  const clean = String(rawStart || '').trim().toUpperCase();
  if (!clean) return [];
  if (qty <= 1) return [clean];

  const match = clean.match(/^(.*?)(\d+)$/);
  if (match) {
    const prefix = match[1];
    const numStr = match[2];
    const width = numStr.length;
    const startNum = BigInt(numStr);
    return Array.from({ length: qty }, (_, idx) => `${prefix}${String(startNum + BigInt(idx)).padStart(width, '0')}`);
  }
  return Array.from({ length: qty }, (_, idx) => `${clean}-${idx + 1}`);
};

const insertPhysicalCopiesBatch = async (
  conn,
  {
    schoolId,
    branchId,
    bookId,
    libraryId,
    rackShelfId = null,
    quantity = 1,
    copyCondition = 'NEW',
    purchasePrice = 0,
    isReferenceOnly = 0,
    acquiredDate = null,
    rawAccessionStart = '',
    rawBarcodeStart = '',
    acquisitionItemId = null,
    rfidEpc = null,
    allocateReservations = true,
  }
) => {
  const LibrarySettingModel = require('./librarySetting.model');
  const LibraryCirculationModel = require('./libraryCirculation.model');

  const parsedSchoolId = Number(schoolId);
  const parsedBranchId = Number(branchId);
  const parsedBookId = Number(bookId);
  const parsedLibraryId = Number(libraryId);
  const parsedQty = parseBoundedInt(quantity, { fallback: 1, min: 1, max: 500, label: 'Quantity' });

  if (!Number.isInteger(parsedLibraryId) || parsedLibraryId <= 0) {
    throw createBadRequestError('A valid Campus Library is required for physical book copies.');
  }

  const [[lib]] = await conn.query(
    `SELECT id, branch_id FROM lib_libraries WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
    [parsedLibraryId, parsedSchoolId, parsedBranchId]
  );
  if (!lib) {
    throw createBadRequestError('Selected Campus Library does not belong to the active branch.');
  }

  let validatedRackId = null;
  if (rackShelfId !== undefined && rackShelfId !== null && rackShelfId !== '') {
    const parsedRackId = Number(rackShelfId);
    if (!Number.isInteger(parsedRackId) || parsedRackId <= 0) {
      throw createBadRequestError('Selected Rack/Shelf is invalid.');
    }
    const [[rack]] = await conn.query(
      `SELECT id FROM lib_racks_shelves WHERE id = ? AND school_id = ? AND branch_id = ? AND library_id = ? AND status != 4 LIMIT 1`,
      [parsedRackId, parsedSchoolId, parsedBranchId, parsedLibraryId]
    );
    if (!rack) {
      throw createBadRequestError('Selected Rack/Shelf does not belong to the chosen Campus Library.');
    }
    validatedRackId = parsedRackId;
  }

  const cleanCond = String(copyCondition || 'NEW').trim().toUpperCase();
  if (!VALID_COPY_CONDITIONS.includes(cleanCond)) {
    throw createBadRequestError(`Invalid copy condition "${copyCondition}".`);
  }

  const cleanPrice = parseNonNegativeDecimal(purchasePrice, 0, 'Cost / Price');
  const refFlag = Number(isReferenceOnly) === 1 || isReferenceOnly === true || isReferenceOnly === 'true' ? 1 : 0;
  const cleanDate = parseStrictDateOrDefault(acquiredDate, getLocalTodayDateStr());
  const rawRfidTrimmed = rfidEpc ? String(rfidEpc).trim() : '';
  if (rawRfidTrimmed && parsedQty > 1) {
    throw createBadRequestError('RFID EPC can only be assigned when adding a single copy (quantity = 1).');
  }
  if (rawRfidTrimmed.length > 100) {
    throw createBadRequestError('RFID EPC must be 100 characters or fewer.');
  }
  const cleanRfid = rawRfidTrimmed || null;
  if (cleanRfid) {
    const [[dupRfid]] = await conn.query(
      `SELECT id FROM lib_book_copies WHERE school_id = ? AND rfid_epc = ? AND status != 4 LIMIT 1`,
      [parsedSchoolId, cleanRfid]
    );
    if (dupRfid) {
      throw createBadRequestError(`RFID EPC "${cleanRfid}" is already assigned to another physical copy.`);
    }
  }

  let validatedAcquisitionItemId = null;
  if (acquisitionItemId !== undefined && acquisitionItemId !== null && acquisitionItemId !== '') {
    const parsedAcqItemId = Number(acquisitionItemId);
    if (typeof acquisitionItemId === 'boolean' || !Number.isInteger(parsedAcqItemId) || parsedAcqItemId <= 0) {
      throw createBadRequestError('Invalid acquisition_item_id.');
    }
    const [[validAcqItem]] = await conn.query(
      `SELECT ai.id
       FROM lib_acquisition_items ai
       INNER JOIN lib_acquisitions a ON ai.acquisition_id = a.id AND a.status != 4
       WHERE ai.id = ? AND ai.school_id = ? AND ai.book_id = ? AND a.branch_id = ?
       LIMIT 1`,
      [parsedAcqItemId, parsedSchoolId, parsedBookId, parsedBranchId]
    );
    if (!validAcqItem) {
      throw createBadRequestError('Selected acquisition item does not belong to this branch and book.');
    }
    validatedAcquisitionItemId = parsedAcqItemId;
  }

  // Build Accession Numbers (Option A) using atomic sequence range instead of school-wide table FOR UPDATE
  let accessionList = buildSequentialCodes(rawAccessionStart, parsedQty);
  if (accessionList.length === 0) {
    const settings = await LibrarySettingModel.getSettings(parsedSchoolId, parsedBranchId, conn);
    const prefix = String(settings?.accession_prefix || 'ACC').trim().toUpperCase().replace(/-+$/, '') || 'ACC';
    const seqKey = `lib_book_copies:${prefix}`;
    const generated = [];
    let guard = 0;

    while (generated.length < parsedQty && guard < 10) {
      guard += 1;
      const needed = parsedQty - generated.length;
      const { startSeq, endSeq } = await LibrarySettingModel.allocateSequenceRange(
        parsedSchoolId,
        seqKey,
        'GLOBAL',
        needed,
        conn
      );
      const candidates = [];
      for (let s = startSeq; s <= endSeq; s++) {
        candidates.push(`${prefix}-${String(s).padStart(6, '0')}`);
      }
      const barcodeCandidates = candidates.map((c) => `BC-${c}`);
      const [existingRows] = await conn.query(
        `SELECT accession_no, barcode_code FROM lib_book_copies
         WHERE school_id = ? AND status != 4 AND (accession_no IN (?) OR barcode_code IN (?))`,
        [parsedSchoolId, candidates, barcodeCandidates]
      );
      const takenAcc = new Set(existingRows.map((r) => r.accession_no));
      const takenBc = new Set(existingRows.map((r) => r.barcode_code));
      for (const c of candidates) {
        if (!takenAcc.has(c) && (rawBarcodeStart || !takenBc.has(`BC-${c}`))) {
          generated.push(c);
          if (generated.length === parsedQty) break;
        }
      }
    }
    if (generated.length < parsedQty) {
      throw createBadRequestError('Unable to auto-generate unique accession numbers. Please retry.');
    }
    accessionList = generated;
  }

  // Build Barcodes (Option A)
  let barcodeList = buildSequentialCodes(rawBarcodeStart, parsedQty);
  if (barcodeList.length === 0) {
    barcodeList = accessionList.map((acc) => `BC-${acc}`);
  }

  for (const acc of accessionList) {
    if (acc.length > 60) {
      throw createBadRequestError(`Accession No. "${acc}" exceeds the 60-character limit.`);
    }
  }
  for (const bc of barcodeList) {
    if (bc.length > 80) {
      throw createBadRequestError(`Barcode "${bc}" exceeds the 80-character limit.`);
    }
  }

  // Verify no duplicates within batch or in database (active/inactive records only; soft-deleted status=4 are ignored)
  if (new Set(accessionList).size !== parsedQty) {
    throw createBadRequestError('Generated accession numbers contain duplicates.');
  }
  if (new Set(barcodeList).size !== parsedQty) {
    throw createBadRequestError('Generated barcode numbers contain duplicates.');
  }
  const [conflicts] = await conn.query(
    `SELECT accession_no, barcode_code
     FROM lib_book_copies
     WHERE school_id = ? AND status != 4 AND (accession_no IN (?) OR barcode_code IN (?))
     LIMIT 5`,
    [parsedSchoolId, accessionList, barcodeList]
  );
  if (conflicts.length > 0) {
    const labels = conflicts
      .map((c) => (accessionList.includes(c.accession_no) ? c.accession_no : c.barcode_code))
      .join(', ');
    throw createBadRequestError(
      `Accession No. or Barcode already exists (${labels}). Please use a different starting code or leave blank to auto-generate.`
    );
  }

  const createdCopies = [];
  const allocatedReservations = [];

  for (let i = 0; i < parsedQty; i++) {
    const accessionNo = accessionList[i];
    const barcodeCode = barcodeList[i];

    const [copyRes] = await conn.query(
      `INSERT INTO lib_book_copies
        (school_id, branch_id, library_id, book_id, rack_shelf_id, acquisition_item_id,
         accession_no, barcode_code, rfid_epc, copy_condition, availability_status,
         is_reference_only, purchase_price, acquired_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'AVAILABLE', ?, ?, ?, 1)`,
      [
        parsedSchoolId,
        parsedBranchId,
        parsedLibraryId,
        parsedBookId,
        validatedRackId,
        validatedAcquisitionItemId,
        accessionNo,
        barcodeCode,
        cleanRfid,
        cleanCond,
        refFlag,
        cleanPrice,
        cleanDate,
      ]
    );

    const copyId = copyRes.insertId;
    let finalAvailability = 'AVAILABLE';

    if (allocateReservations && refFlag === 0) {
      const alloc = await LibraryCirculationModel.allocateCopyToNextQueuedReservation(
        conn,
        parsedSchoolId,
        {
          id: copyId,
          book_id: parsedBookId,
          library_id: parsedLibraryId,
          branch_id: parsedBranchId,
          accession_no: accessionNo,
          availability_status: 'AVAILABLE',
          is_reference_only: 0,
        }
      );
      if (alloc?.allocated) {
        finalAvailability = 'RESERVED_HOLD';
        allocatedReservations.push(alloc);
      }
    }

    createdCopies.push({
      id: copyId,
      accession_no: accessionNo,
      barcode_code: barcodeCode,
      availability_status: finalAvailability,
    });
  }

  return { copies: createdCopies, allocatedReservations };
};

const normalizeLibrarianInput = (data, fallbackRoleType = null) => {
  const rawIds = Array.isArray(data.librarian_user_ids)
    ? data.librarian_user_ids
    : typeof data.librarian_user_ids === 'string' && data.librarian_user_ids.trim()
    ? data.librarian_user_ids.split(',')
    : data.librarian_user_id
    ? [data.librarian_user_id]
    : [];
  const cleanIds = [...new Set(rawIds.map((x) => Number(String(x).trim())).filter((n) => Number.isInteger(n) && n > 0))];

  const rawRoleType = String(data.librarian_role_type ?? data.member_role_type ?? '')
    .trim()
    .toUpperCase();
  const librarianRoleType =
    cleanIds.length > 0
      ? ['TEACHER', 'STAFF'].includes(rawRoleType)
        ? rawRoleType
        : fallbackRoleType || 'STAFF'
      : ['TEACHER', 'STAFF'].includes(rawRoleType)
      ? rawRoleType
      : null;

  return { cleanIds, librarianRoleType };
};

const validateLibrarianIdsForSchool = async (conn, schoolId, branchId, roleType, ids) => {
  if (!roleType || !Array.isArray(ids) || ids.length === 0) return [];
  const tableName = roleType === 'TEACHER' ? 'teacher_master' : 'user_master';
  const params = [Number(schoolId)];
  let branchSql = '';
  if (branchId) {
    branchSql = ' AND branch_id = ?';
    params.push(Number(branchId));
  }
  params.push(ids);
  const [rows] = await conn.query(
    `SELECT id FROM ${tableName} WHERE school_id = ? AND status = 1 ${branchSql} AND id IN (?)`,
    params
  );
  const validSet = new Set(rows.map((r) => Number(r.id)));
  const invalidIds = ids.filter((id) => !validSet.has(Number(id)));
  if (invalidIds.length > 0) {
    throw createBadRequestError(
      'One or more selected librarians do not belong to this branch or are inactive.'
    );
  }
  return ids;
};

class LibraryCatalogModel {
  static async searchLibrarianCandidates(
    schoolId,
    { branchId = null, roleType = 'STAFF', search = '', limit = 25 } = {}
  ) {
    const cleanRole = String(roleType || '').trim().toUpperCase();
    if (!['TEACHER', 'STAFF'].includes(cleanRole)) {
      throw createBadRequestError('role_type must be TEACHER or STAFF.');
    }
    const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 25));
    const cleanSearch = String(search || '').trim();
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND t.branch_id = ?';
      params.push(Number(branchId));
    }

    if (cleanRole === 'TEACHER') {
      let searchSql = '';
      if (cleanSearch) {
        const like = `%${escapeLike(cleanSearch)}%`;
        searchSql =
          " AND (CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, '')) LIKE ? ESCAPE '\\\\' OR COALESCE(t.teacher_id, '') LIKE ? ESCAPE '\\\\' OR COALESCE(t.email_address, '') LIKE ? ESCAPE '\\\\')";
        params.push(like, like, like);
      }
      params.push(safeLimit);
      const [rows] = await pool.query(
        `SELECT t.id, t.first_name, t.last_name, t.teacher_id, t.email_address, t.branch_id, bm.branch_name
         FROM teacher_master t
         LEFT JOIN branch_master bm ON t.branch_id = bm.id AND bm.school_id = t.school_id AND bm.status != 4
         WHERE t.school_id = ? AND t.status = 1 ${branchSql} ${searchSql}
         ORDER BY t.first_name ASC, t.last_name ASC
         LIMIT ?`,
        params
      );
      return rows.map((r) => ({
        id: Number(r.id),
        first_name: r.first_name,
        last_name: r.last_name,
        name: [r.first_name, r.last_name].filter(Boolean).join(' ').trim(),
        teacher_id: r.teacher_id || null,
        email_address: r.email_address || null,
        role_type: 'TEACHER',
        branch_id: r.branch_id ? Number(r.branch_id) : null,
        branch_name: r.branch_name || null,
      }));
    }

    let searchSql = '';
    if (cleanSearch) {
      const like = `%${escapeLike(cleanSearch)}%`;
      searchSql =
        " AND (CONCAT(COALESCE(t.first_name, ''), ' ', COALESCE(t.last_name, '')) LIKE ? ESCAPE '\\\\' OR COALESCE(t.email, '') LIKE ? ESCAPE '\\\\' OR COALESCE(t.phone, '') LIKE ? ESCAPE '\\\\')";
      params.push(like, like, like);
    }
    params.push(safeLimit);
    const [rows] = await pool.query(
      `SELECT t.id, t.first_name, t.last_name, t.email, t.phone, t.branch_id, bm.branch_name
       FROM user_master t
       LEFT JOIN branch_master bm ON t.branch_id = bm.id AND bm.school_id = t.school_id AND bm.status != 4
       WHERE t.school_id = ? AND t.status = 1 ${branchSql} ${searchSql}
       ORDER BY t.first_name ASC, t.last_name ASC
       LIMIT ?`,
      params
    );
    return rows.map((r) => ({
      id: Number(r.id),
      first_name: r.first_name,
      last_name: r.last_name,
      name: [r.first_name, r.last_name].filter(Boolean).join(' ').trim(),
      email: r.email || null,
      phone: r.phone || null,
      role_type: 'STAFF',
      branch_id: r.branch_id ? Number(r.branch_id) : null,
      branch_name: r.branch_name || null,
    }));
  }
  // =========================================================
  // 1. PHYSICAL LIBRARIES (lib_libraries)
  // =========================================================
  static async getLibraries(schoolId, branchIdOrOpts = null) {
    const opts =
      branchIdOrOpts && typeof branchIdOrOpts === 'object'
        ? branchIdOrOpts
        : { branchId: branchIdOrOpts };
    const { branchId = null, search = '', page = null, limit = null } = opts;

    const whereParts = ['l.school_id = ?', 'l.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('l.branch_id = ?');
      whereParams.push(Number(branchId));
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const like = `%${escapeLike(cleanSearch)}%`;
      whereParts.push(
        `(l.library_code LIKE ? ESCAPE '\\\\' OR l.library_name LIKE ? ESCAPE '\\\\' OR l.building_floor LIKE ? ESCAPE '\\\\' OR
          (l.librarian_role_type = 'TEACHER' AND EXISTS (
            SELECT 1 FROM teacher_master tm2
            WHERE tm2.school_id = l.school_id AND tm2.status != 4
              AND FIND_IN_SET(tm2.id, COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR))) > 0
              AND CONCAT(COALESCE(tm2.first_name, ''), ' ', COALESCE(tm2.last_name, '')) LIKE ? ESCAPE '\\\\'
          )) OR
          (COALESCE(l.librarian_role_type, 'STAFF') != 'TEACHER' AND EXISTS (
            SELECT 1 FROM user_master u2
            WHERE u2.school_id = l.school_id AND u2.status != 4
              AND FIND_IN_SET(u2.id, COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR))) > 0
              AND CONCAT(COALESCE(u2.first_name, ''), ' ', COALESCE(u2.last_name, '')) LIKE ? ESCAPE '\\\\'
          ))
        )`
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
        `SELECT COUNT(*) AS total FROM lib_libraries l WHERE ${whereSql}`,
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
      `SELECT l.*,
              l.building_floor AS location_details,
              COALESCE(
                l.librarian_role_type,
                CASE WHEN l.librarian_user_id IS NOT NULL OR NULLIF(l.librarian_user_ids, '') IS NOT NULL THEN 'STAFF' ELSE NULL END
              ) AS librarian_role_type,
              COALESCE(
                l.librarian_role_type,
                CASE WHEN l.librarian_user_id IS NOT NULL OR NULLIF(l.librarian_user_ids, '') IS NOT NULL THEN 'STAFF' ELSE NULL END
              ) AS member_role_type,
              COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR)) AS librarian_user_ids_csv,
              b.branch_name,
              CASE
                WHEN l.librarian_role_type = 'TEACHER' THEN (
                  SELECT GROUP_CONCAT(TRIM(CONCAT(COALESCE(tm.first_name, ''), ' ', COALESCE(tm.last_name, ''))) ORDER BY tm.first_name ASC SEPARATOR ', ')
                  FROM teacher_master tm
                  WHERE tm.school_id = l.school_id
                    AND tm.status != 4
                    AND FIND_IN_SET(tm.id, COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR))) > 0
                )
                ELSE (
                  SELECT GROUP_CONCAT(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) ORDER BY u.first_name ASC SEPARATOR ', ')
                  FROM user_master u
                  WHERE u.school_id = l.school_id
                    AND u.status != 4
                    AND FIND_IN_SET(u.id, COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR))) > 0
                )
              END AS librarian_name,
              CASE
                WHEN l.librarian_role_type = 'TEACHER' THEN (
                  SELECT GROUP_CONCAT(CONCAT(tm.id, '::', TRIM(CONCAT(COALESCE(tm.first_name, ''), ' ', COALESCE(tm.last_name, '')))) ORDER BY tm.first_name ASC SEPARATOR '||')
                  FROM teacher_master tm
                  WHERE tm.school_id = l.school_id
                    AND tm.status != 4
                    AND FIND_IN_SET(tm.id, COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR))) > 0
                )
                ELSE (
                  SELECT GROUP_CONCAT(CONCAT(u.id, '::', TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')))) ORDER BY u.first_name ASC SEPARATOR '||')
                  FROM user_master u
                  WHERE u.school_id = l.school_id
                    AND u.status != 4
                    AND FIND_IN_SET(u.id, COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR))) > 0
                )
              END AS librarian_entries_raw,
              (SELECT COUNT(*) FROM lib_racks_shelves rs WHERE rs.library_id = l.id AND rs.school_id = l.school_id AND rs.status != 4) AS total_racks,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.library_id = l.id AND bc.school_id = l.school_id AND bc.status != 4) AS total_copies
       FROM lib_libraries l
       LEFT JOIN branch_master b ON l.branch_id = b.id AND b.school_id = l.school_id AND b.status != 4
       WHERE ${whereSql}
       ORDER BY l.is_default_library DESC, l.library_name ASC${limitSql}`,
      queryParams
    );

    const items = rows.map((r) => {
      const librarians = r.librarian_entries_raw
        ? String(r.librarian_entries_raw)
            .split('||')
            .map((entry) => {
              const sepIdx = entry.indexOf('::');
              if (sepIdx === -1) return null;
              const id = Number(entry.slice(0, sepIdx));
              const name = entry.slice(sepIdx + 2).trim();
              return id ? { id, name: name || `ID #${id}` } : null;
            })
            .filter(Boolean)
        : [];
      const cleanRow = { ...r };
      delete cleanRow.librarian_entries_raw;
      delete cleanRow.librarian_user_ids_csv;
      return {
        ...cleanRow,
        librarians,
        librarian_user_ids: librarians.map((lib) => lib.id),
      };
    });

    if (isPaginated) {
      return {
        items,
        pagination: {
          total,
          page: safePage,
          limit: safeLimit,
          totalPages: Math.max(1, Math.ceil(total / safeLimit)),
        },
      };
    }
    return items;
  }

  static async getLibraryById(schoolId, id, branchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND l.branch_id = ?';
      params.push(Number(branchId));
    }

    const [[r]] = await pool.query(
      `SELECT l.*,
              l.building_floor AS location_details,
              COALESCE(
                l.librarian_role_type,
                CASE WHEN l.librarian_user_id IS NOT NULL OR NULLIF(l.librarian_user_ids, '') IS NOT NULL THEN 'STAFF' ELSE NULL END
              ) AS librarian_role_type,
              COALESCE(
                l.librarian_role_type,
                CASE WHEN l.librarian_user_id IS NOT NULL OR NULLIF(l.librarian_user_ids, '') IS NOT NULL THEN 'STAFF' ELSE NULL END
              ) AS member_role_type,
              COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR)) AS librarian_user_ids_csv,
              b.branch_name,
              CASE
                WHEN l.librarian_role_type = 'TEACHER' THEN (
                  SELECT GROUP_CONCAT(TRIM(CONCAT(COALESCE(tm.first_name, ''), ' ', COALESCE(tm.last_name, ''))) ORDER BY tm.first_name ASC SEPARATOR ', ')
                  FROM teacher_master tm
                  WHERE tm.school_id = l.school_id
                    AND tm.status != 4
                    AND FIND_IN_SET(tm.id, COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR))) > 0
                )
                ELSE (
                  SELECT GROUP_CONCAT(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) ORDER BY u.first_name ASC SEPARATOR ', ')
                  FROM user_master u
                  WHERE u.school_id = l.school_id
                    AND u.status != 4
                    AND FIND_IN_SET(u.id, COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR))) > 0
                )
              END AS librarian_name,
              CASE
                WHEN l.librarian_role_type = 'TEACHER' THEN (
                  SELECT GROUP_CONCAT(CONCAT(tm.id, '::', TRIM(CONCAT(COALESCE(tm.first_name, ''), ' ', COALESCE(tm.last_name, '')))) ORDER BY tm.first_name ASC SEPARATOR '||')
                  FROM teacher_master tm
                  WHERE tm.school_id = l.school_id
                    AND tm.status != 4
                    AND FIND_IN_SET(tm.id, COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR))) > 0
                )
                ELSE (
                  SELECT GROUP_CONCAT(CONCAT(u.id, '::', TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')))) ORDER BY u.first_name ASC SEPARATOR '||')
                  FROM user_master u
                  WHERE u.school_id = l.school_id
                    AND u.status != 4
                    AND FIND_IN_SET(u.id, COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR))) > 0
                )
              END AS librarian_entries_raw,
              (SELECT COUNT(*) FROM lib_racks_shelves rs WHERE rs.library_id = l.id AND rs.school_id = l.school_id AND rs.status != 4) AS total_racks,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.library_id = l.id AND bc.school_id = l.school_id AND bc.status != 4) AS total_copies,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.library_id = l.id AND bc.school_id = l.school_id AND bc.status = 1 AND bc.availability_status = 'AVAILABLE' AND bc.is_reference_only = 0) AS available_copies,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.library_id = l.id AND bc.school_id = l.school_id AND bc.status != 4 AND bc.availability_status = 'ISSUED') AS issued_copies
       FROM lib_libraries l
       LEFT JOIN branch_master b ON l.branch_id = b.id AND b.school_id = l.school_id AND b.status != 4
       WHERE l.id = ? AND l.school_id = ? AND l.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );

    if (!r) return null;

    const librarians = r.librarian_entries_raw
      ? String(r.librarian_entries_raw)
          .split('||')
          .map((entry) => {
            const sepIdx = entry.indexOf('::');
            if (sepIdx === -1) return null;
            const entryId = Number(entry.slice(0, sepIdx));
            const name = entry.slice(sepIdx + 2).trim();
            return entryId ? { id: entryId, name: name || `ID #${entryId}` } : null;
          })
          .filter(Boolean)
      : [];

    const cleanRow = { ...r };
    delete cleanRow.librarian_entries_raw;
    delete cleanRow.librarian_user_ids_csv;
    return {
      ...cleanRow,
      librarians,
      librarian_user_ids: librarians.map((lib) => lib.id),
    };
  }

  static async createLibrary(schoolId, data) {
    const libraryCode = String(data.library_code || '').trim().toUpperCase();
    const libraryName = String(data.library_name || '').trim();
    if (!libraryCode) throw createBadRequestError('Library code is required.');
    if (!libraryName) throw createBadRequestError('Library name is required.');
    if (libraryCode.length > 50) throw createBadRequestError('Library code must be 50 characters or fewer.');
    if (libraryName.length > 150) throw createBadRequestError('Library name must be 150 characters or fewer.');

    const seatingCapacity = parseNonNegativeInt(data.seating_capacity, 0, 'Seating capacity');
    const nextStatus = parseAllowedStatus(data.status, 1);
    const isDefault =
      Number(data.is_default_library) === 1 ||
      data.is_default_library === true ||
      data.is_default_library === 'true'
        ? 1
        : 0;
    if (isDefault === 1 && nextStatus !== 1) {
      throw createBadRequestError('An inactive library cannot be set as the default branch library.');
    }

    const { cleanIds, librarianRoleType } = normalizeLibrarianInput(data);

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const branchId = await requireValidBranchForSchool(conn, schoolId, data.branch_id);

      const validatedIds = await validateLibrarianIdsForSchool(
        conn,
        schoolId,
        branchId,
        librarianRoleType,
        cleanIds
      );
      const effectiveRoleType = validatedIds.length > 0 ? librarianRoleType : null;
      const librarianUserId = effectiveRoleType && validatedIds.length > 0 ? validatedIds[0] : null;
      const librarianUserIdsCsv =
        effectiveRoleType && validatedIds.length > 0 ? validatedIds.join(',') : null;

      if (isDefault === 1) {
        await conn.query(
          `UPDATE lib_libraries
           SET is_default_library = 0
           WHERE school_id = ? AND branch_id = ? AND is_default_library = 1`,
          [Number(schoolId), branchId]
        );
      }

      const [result] = await conn.query(
        `INSERT INTO lib_libraries
          (school_id, branch_id, library_code, library_name, building_floor, librarian_role_type, librarian_user_id, librarian_user_ids, seating_capacity, is_default_library, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          Number(schoolId),
          branchId,
          libraryCode,
          libraryName,
          String(data.building_floor ?? data.location_details ?? '').trim().slice(0, 150) || null,
          effectiveRoleType,
          librarianUserId,
          librarianUserIdsCsv,
          seatingCapacity,
          isDefault,
          nextStatus,
        ]
      );

      await conn.commit();
      return result.insertId;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async updateLibrary(schoolId, id, data, scopedBranchId = null) {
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
        `SELECT *
         FROM lib_libraries
         WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}
         LIMIT 1 FOR UPDATE`,
        findParams
      );

      if (!existing) {
        await conn.rollback();
        return false;
      }

      const libraryCode =
        data.library_code !== undefined
          ? String(data.library_code || '').trim().toUpperCase()
          : String(existing.library_code || '').trim().toUpperCase();
      const libraryName =
        data.library_name !== undefined
          ? String(data.library_name || '').trim()
          : String(existing.library_name || '').trim();
      if (!libraryCode) throw createBadRequestError('Library code is required.');
      if (!libraryName) throw createBadRequestError('Library name is required.');
      if (libraryCode.length > 50) throw createBadRequestError('Library code must be 50 characters or fewer.');
      if (libraryName.length > 150) throw createBadRequestError('Library name must be 150 characters or fewer.');

      let targetBranchId = Number(existing.branch_id);
      if (data.branch_id !== undefined && data.branch_id !== null && data.branch_id !== '') {
        targetBranchId = await requireValidBranchForSchool(conn, schoolId, data.branch_id);
      }

      if (targetBranchId !== Number(existing.branch_id)) {
        const [[childDeps]] = await conn.query(
          `SELECT
            (SELECT COUNT(*) FROM lib_racks_shelves WHERE library_id = ? AND school_id = ? AND status != 4) AS racks,
            (SELECT COUNT(*) FROM lib_book_copies WHERE library_id = ? AND school_id = ? AND status != 4) AS copies,
            (SELECT COUNT(*) FROM lib_circulations WHERE library_id = ? AND school_id = ? AND status != 4) AS loans,
            (SELECT COUNT(*) FROM lib_reservations WHERE library_id = ? AND school_id = ? AND status != 4) AS reservations,
            (SELECT COUNT(*) FROM lib_stock_verifications WHERE library_id = ? AND school_id = ? AND status != 4) AS audits,
            (SELECT COUNT(*) FROM lib_acquisitions WHERE library_id = ? AND school_id = ? AND status != 4) AS acquisitions`,
          [
            Number(id), Number(schoolId),
            Number(id), Number(schoolId),
            Number(id), Number(schoolId),
            Number(id), Number(schoolId),
            Number(id), Number(schoolId),
            Number(id), Number(schoolId),
          ]
        );
        const totalDeps =
          Number(childDeps.racks || 0) +
          Number(childDeps.copies || 0) +
          Number(childDeps.loans || 0) +
          Number(childDeps.reservations || 0) +
          Number(childDeps.audits || 0) +
          Number(childDeps.acquisitions || 0);
        if (totalDeps > 0) {
          throw createBadRequestError(
            'Cannot move this library to another branch while racks, book copies, loans, reservations, acquisitions, or audits exist under it.'
          );
        }
      }

      const seatingCapacity =
        data.seating_capacity !== undefined && data.seating_capacity !== null && data.seating_capacity !== ''
          ? parseNonNegativeInt(data.seating_capacity, Number(existing.seating_capacity || 0), 'Seating capacity')
          : Number(existing.seating_capacity || 0);

      const nextStatus = parseAllowedStatus(data.status, Number(existing.status || 1));
      const isDefault =
        data.is_default_library !== undefined
          ? Number(data.is_default_library) === 1 ||
            data.is_default_library === true ||
            data.is_default_library === 'true'
            ? 1
            : 0
          : Number(existing.is_default_library || 0);

      if (isDefault === 1 && nextStatus !== 1) {
        throw createBadRequestError('An inactive library cannot be marked as the default branch library.');
      }

      const hasLibrarianUpdate =
        data.librarian_user_ids !== undefined ||
        data.librarian_user_id !== undefined ||
        data.librarian_role_type !== undefined ||
        data.member_role_type !== undefined;

      let effectiveRoleType = existing.librarian_role_type || null;
      let librarianUserId = existing.librarian_user_id || null;
      let librarianUserIdsCsv = existing.librarian_user_ids || null;

      if (hasLibrarianUpdate) {
        const { cleanIds, librarianRoleType } = normalizeLibrarianInput(
          data,
          existing.librarian_role_type
        );
        const validatedIds = await validateLibrarianIdsForSchool(
          conn,
          schoolId,
          targetBranchId,
          librarianRoleType,
          cleanIds
        );
        effectiveRoleType = validatedIds.length > 0 ? librarianRoleType : null;
        librarianUserId = effectiveRoleType && validatedIds.length > 0 ? validatedIds[0] : null;
        librarianUserIdsCsv =
          effectiveRoleType && validatedIds.length > 0 ? validatedIds.join(',') : null;
      } else if (targetBranchId !== Number(existing.branch_id) && (librarianUserIdsCsv || librarianUserId)) {
        const existingIds = String(librarianUserIdsCsv || librarianUserId || '')
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n > 0);
        if (existingIds.length > 0) {
          await validateLibrarianIdsForSchool(
            conn,
            schoolId,
            targetBranchId,
            effectiveRoleType || 'STAFF',
            existingIds
          );
        }
      }

      const nextBuildingFloor =
        data.building_floor !== undefined || data.location_details !== undefined
          ? String(data.building_floor ?? data.location_details ?? '').trim().slice(0, 150) || null
          : existing.building_floor || null;

      if (isDefault === 1 && targetBranchId) {
        await conn.query(
          `UPDATE lib_libraries
           SET is_default_library = 0
           WHERE school_id = ? AND branch_id = ? AND id != ?`,
          [Number(schoolId), targetBranchId, Number(id)]
        );
      }

      const updParams = [
        targetBranchId,
        libraryCode,
        libraryName,
        nextBuildingFloor,
        effectiveRoleType,
        librarianUserId,
        librarianUserIdsCsv,
        seatingCapacity,
        isDefault,
        nextStatus,
        Number(id),
        Number(schoolId),
      ];
      if (scopedBranchId) updParams.push(Number(scopedBranchId));

      const [result] = await conn.query(
        `UPDATE lib_libraries
         SET branch_id = ?,
             library_code = ?,
             library_name = ?,
             building_floor = ?,
             librarian_role_type = ?,
             librarian_user_id = ?,
             librarian_user_ids = ?,
             seating_capacity = ?,
             is_default_library = ?,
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

  static async deleteLibrary(schoolId, id, scopedBranchId = null) {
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
        `SELECT id FROM lib_libraries WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const [[deps]] = await conn.query(
        `SELECT
          (SELECT COUNT(*) FROM lib_racks_shelves WHERE library_id = ? AND school_id = ? AND status != 4) AS active_racks,
          (SELECT COUNT(*) FROM lib_book_copies WHERE library_id = ? AND school_id = ? AND status != 4) AS active_copies,
          (SELECT COUNT(*) FROM lib_circulations WHERE library_id = ? AND school_id = ? AND status != 4 AND loan_status IN ('ISSUED', 'OVERDUE')) AS active_loans,
          (SELECT COUNT(*) FROM lib_reservations WHERE library_id = ? AND school_id = ? AND status != 4 AND reservation_status IN ('QUEUED', 'READY_FOR_PICKUP')) AS active_reservations,
          (SELECT COUNT(*) FROM lib_stock_verifications WHERE library_id = ? AND school_id = ? AND status != 4 AND audit_status IN ('IN_PROGRESS', 'PENDING_APPROVAL')) AS active_audits,
          (SELECT COUNT(*) FROM lib_acquisitions WHERE library_id = ? AND school_id = ? AND status != 4 AND acq_status NOT IN ('CANCELLED')) AS active_acquisitions`,
        [
          Number(id), Number(schoolId),
          Number(id), Number(schoolId),
          Number(id), Number(schoolId),
          Number(id), Number(schoolId),
          Number(id), Number(schoolId),
          Number(id), Number(schoolId),
        ]
      );

      const blockers = [];
      if (Number(deps.active_racks) > 0) blockers.push(`${deps.active_racks} rack/shelf location(s)`);
      if (Number(deps.active_copies) > 0) blockers.push(`${deps.active_copies} book copy/copies`);
      if (Number(deps.active_loans) > 0) blockers.push(`${deps.active_loans} active loan(s)`);
      if (Number(deps.active_reservations) > 0) blockers.push(`${deps.active_reservations} active reservation(s)`);
      if (Number(deps.active_audits) > 0) blockers.push(`${deps.active_audits} active stock audit(s)`);
      if (Number(deps.active_acquisitions) > 0) blockers.push(`${deps.active_acquisitions} acquisition batch(es)`);

      if (blockers.length > 0) {
        throw createBadRequestError(
          `Cannot delete this library while it still has ${blockers.join(', ')}. Please clear or reassign them first.`
        );
      }

      const [result] = await conn.query(
        `UPDATE lib_libraries SET status = 4, is_default_library = 0 WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}`,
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
  // 2. RACKS & SHELVES (lib_racks_shelves)
  // =========================================================
  static async getRacksShelves(
    schoolId,
    { branchId = null, libraryId = null, search = '', page = null, limit = null } = {}
  ) {
    const whereParts = ['rs.school_id = ?', 'rs.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('rs.branch_id = ?');
      whereParams.push(Number(branchId));
    }
    if (libraryId) {
      whereParts.push('rs.library_id = ?');
      whereParams.push(Number(libraryId));
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const like = `%${escapeLike(cleanSearch)}%`;
      whereParts.push(
        "(rs.rack_code LIKE ? ESCAPE '\\\\' OR rs.shelf_label LIKE ? ESCAPE '\\\\' OR l.library_name LIKE ? ESCAPE '\\\\' OR l.library_code LIKE ? ESCAPE '\\\\' OR rs.ddc_range_start LIKE ? ESCAPE '\\\\' OR rs.ddc_range_end LIKE ? ESCAPE '\\\\')"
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
        `SELECT COUNT(*) AS total
         FROM lib_racks_shelves rs
         INNER JOIN lib_libraries l ON rs.library_id = l.id AND l.school_id = rs.school_id AND l.status != 4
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

    const [rows] = await pool.query(
      `SELECT rs.*,
              rs.shelf_label AS shelf_code,
              rs.capacity_books AS capacity,
              l.library_name, l.library_code,
              bm.branch_name,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.rack_shelf_id = rs.id AND bc.school_id = rs.school_id AND bc.status != 4) AS copies_stored
       FROM lib_racks_shelves rs
       INNER JOIN lib_libraries l ON rs.library_id = l.id AND l.school_id = rs.school_id AND l.status != 4
       LEFT JOIN branch_master bm ON rs.branch_id = bm.id AND bm.school_id = rs.school_id AND bm.status != 4
       WHERE ${whereSql}
       ORDER BY l.library_name ASC, rs.rack_code ASC, rs.shelf_label ASC${limitSql}`,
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


  static async getRackShelfById(schoolId, id, branchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND rs.branch_id = ?';
      params.push(Number(branchId));
    }

    const [[row]] = await pool.query(
      `SELECT rs.*,
              rs.shelf_label AS shelf_code,
              rs.capacity_books AS capacity,
              l.library_name, l.library_code,
              l.building_floor AS library_location,
              bm.branch_name,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.rack_shelf_id = rs.id AND bc.school_id = rs.school_id AND bc.status != 4) AS copies_stored,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.rack_shelf_id = rs.id AND bc.school_id = rs.school_id AND bc.status = 1 AND bc.availability_status = 'AVAILABLE' AND bc.is_reference_only = 0) AS available_copies,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.rack_shelf_id = rs.id AND bc.school_id = rs.school_id AND bc.status != 4 AND bc.availability_status = 'ISSUED') AS issued_copies
       FROM lib_racks_shelves rs
       INNER JOIN lib_libraries l ON rs.library_id = l.id AND l.school_id = rs.school_id AND l.status != 4
       LEFT JOIN branch_master bm ON rs.branch_id = bm.id AND bm.school_id = rs.school_id AND bm.status != 4
       WHERE rs.id = ? AND rs.school_id = ? AND rs.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );

    return row || null;
  }

  static async createRackShelf(schoolId, data, scopedBranchId = null) {
    const libraryId = Number(data.library_id);
    const rackCode = String(data.rack_code || '').trim().toUpperCase();
    const shelfLabel = String(data.shelf_label ?? data.shelf_code ?? '').trim().toUpperCase();
    if (!Number.isInteger(libraryId) || libraryId <= 0) {
      throw createBadRequestError('A valid Campus Library is required.');
    }
    if (!rackCode) throw createBadRequestError('Rack code is required.');
    if (!shelfLabel) throw createBadRequestError('Shelf code is required.');
    if (rackCode.length > 50) throw createBadRequestError('Rack code must be 50 characters or fewer.');
    if (shelfLabel.length > 50) throw createBadRequestError('Shelf code must be 50 characters or fewer.');

    const ddcStart = String(data.ddc_range_start || '').trim().slice(0, 30) || null;
    const ddcEnd = String(data.ddc_range_end || '').trim().slice(0, 30) || null;
    if (ddcStart && ddcEnd && !Number.isNaN(Number(ddcStart)) && !Number.isNaN(Number(ddcEnd)) && Number(ddcStart) > Number(ddcEnd)) {
      throw createBadRequestError('DDC range start cannot be greater than DDC range end.');
    }

    const libParams = [libraryId, Number(schoolId)];
    let libBranchSql = '';
    if (scopedBranchId) {
      libBranchSql = ' AND branch_id = ?';
      libParams.push(Number(scopedBranchId));
    }

    const [[lib]] = await pool.query(
      `SELECT id, branch_id FROM lib_libraries WHERE id = ? AND school_id = ? AND status != 4 ${libBranchSql} LIMIT 1`,
      libParams
    );
    if (!lib) {
      throw createBadRequestError('Selected Campus Library was not found in your scope.');
    }
    if (!lib.branch_id) {
      throw createBadRequestError('Selected Campus Library does not have a valid branch assigned.');
    }

    const rawCap = data.capacity_books !== undefined ? data.capacity_books : data.capacity;
    const capacityBooks = parseNonNegativeInt(rawCap, 0, 'Shelf capacity');
    const nextStatus = parseAllowedStatus(data.status, 1);

    const [result] = await pool.query(
      `INSERT INTO lib_racks_shelves
        (school_id, branch_id, library_id, rack_code, shelf_label, ddc_range_start, ddc_range_end, capacity_books, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(schoolId),
        lib.branch_id,
        libraryId,
        rackCode,
        shelfLabel,
        ddcStart,
        ddcEnd,
        capacityBooks,
        nextStatus,
      ]
    );
    return result.insertId;
  }

  static async updateRackShelf(schoolId, id, data, scopedBranchId = null) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const existingParams = [Number(id), Number(schoolId)];
      let branchSql = '';
      if (scopedBranchId) {
        branchSql = ' AND branch_id = ?';
        existingParams.push(Number(scopedBranchId));
      }
      const [[existing]] = await conn.query(
        `SELECT * FROM lib_racks_shelves WHERE id = ? AND school_id = ? AND status != 4 ${branchSql} FOR UPDATE`,
        existingParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const libraryId =
        data.library_id !== undefined && data.library_id !== null && data.library_id !== ''
          ? Number(data.library_id)
          : Number(existing.library_id);
      const rackCode =
        data.rack_code !== undefined
          ? String(data.rack_code || '').trim().toUpperCase()
          : String(existing.rack_code || '').trim().toUpperCase();
      const shelfLabel =
        data.shelf_label !== undefined || data.shelf_code !== undefined
          ? String(data.shelf_label ?? data.shelf_code ?? '').trim().toUpperCase()
          : String(existing.shelf_label || '').trim().toUpperCase();

      if (!Number.isInteger(libraryId) || libraryId <= 0) {
        throw createBadRequestError('A valid Campus Library is required.');
      }
      if (!rackCode) throw createBadRequestError('Rack code is required.');
      if (!shelfLabel) throw createBadRequestError('Shelf code is required.');
      if (rackCode.length > 50) throw createBadRequestError('Rack code must be 50 characters or fewer.');
      if (shelfLabel.length > 50) throw createBadRequestError('Shelf code must be 50 characters or fewer.');

      const libParams = [libraryId, Number(schoolId)];
      if (scopedBranchId) libParams.push(Number(scopedBranchId));
      const [[lib]] = await conn.query(
        `SELECT id, branch_id FROM lib_libraries WHERE id = ? AND school_id = ? AND status != 4 ${branchSql} LIMIT 1`,
        libParams
      );
      if (!lib) {
        throw createBadRequestError('Selected Campus Library was not found in your scope.');
      }
      if (!lib.branch_id) {
        throw createBadRequestError('Selected Campus Library does not have a valid branch assigned.');
      }

      const [[storedRow]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM lib_book_copies WHERE rack_shelf_id = ? AND school_id = ? AND status != 4`,
        [Number(id), Number(schoolId)]
      );
      const storedCopies = Number(storedRow?.cnt || 0);

      if ((libraryId !== Number(existing.library_id) || Number(lib.branch_id) !== Number(existing.branch_id)) && storedCopies > 0) {
        throw createBadRequestError(
          `Cannot move this rack/shelf to another Campus Library while ${storedCopies} book copy/copies are stored on it. Please relocate the copies first.`
        );
      }

      const rawCap = data.capacity_books !== undefined ? data.capacity_books : data.capacity;
      const capacityBooks =
        rawCap !== undefined
          ? parseNonNegativeInt(rawCap, 0, 'Shelf capacity')
          : Number(existing.capacity_books || 0);
      if (capacityBooks > 0 && capacityBooks < storedCopies) {
        throw createBadRequestError(
          `Shelf capacity (${capacityBooks}) cannot be less than the ${storedCopies} book copy/copies currently stored on this shelf.`
        );
      }

      const ddcStart =
        data.ddc_range_start !== undefined
          ? String(data.ddc_range_start || '').trim().slice(0, 30) || null
          : existing.ddc_range_start || null;
      const ddcEnd =
        data.ddc_range_end !== undefined
          ? String(data.ddc_range_end || '').trim().slice(0, 30) || null
          : existing.ddc_range_end || null;
      if (ddcStart && ddcEnd && !Number.isNaN(Number(ddcStart)) && !Number.isNaN(Number(ddcEnd)) && Number(ddcStart) > Number(ddcEnd)) {
        throw createBadRequestError('DDC range start cannot be greater than DDC range end.');
      }

      const nextStatus = parseAllowedStatus(data.status, Number(existing.status || 1));

      const updParams = [
        lib.branch_id,
        libraryId,
        rackCode,
        shelfLabel,
        ddcStart,
        ddcEnd,
        capacityBooks,
        nextStatus,
        Number(id),
        Number(schoolId),
      ];
      if (scopedBranchId) updParams.push(Number(scopedBranchId));

      const [result] = await conn.query(
        `UPDATE lib_racks_shelves
         SET branch_id = ?,
             library_id = ?,
             rack_code = ?,
             shelf_label = ?,
             ddc_range_start = ?,
             ddc_range_end = ?,
             capacity_books = ?,
             status = ?
         WHERE id = ? AND school_id = ? AND status != 4 ${branchSql}`,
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

  static async deleteRackShelf(schoolId, id, scopedBranchId = null) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const findParams = [Number(id), Number(schoolId)];
      let branchSql = '';
      if (scopedBranchId) {
        branchSql = ' AND branch_id = ?';
        findParams.push(Number(scopedBranchId));
      }

      const [[existing]] = await conn.query(
        `SELECT id FROM lib_racks_shelves WHERE id = ? AND school_id = ? AND status != 4 ${branchSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const [[deps]] = await conn.query(
        `SELECT COUNT(*) AS active_copies
         FROM lib_book_copies
         WHERE rack_shelf_id = ? AND school_id = ? AND status != 4`,
        [Number(id), Number(schoolId)]
      );

      if (Number(deps.active_copies) > 0) {
        throw createBadRequestError(
          `Cannot delete this rack/shelf while ${deps.active_copies} book copy/copies are stored in it. Please relocate the copies first.`
        );
      }

      const [result] = await conn.query(
        `UPDATE lib_racks_shelves SET status = 4 WHERE id = ? AND school_id = ? AND status != 4 ${branchSql}`,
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
  // 3. CATEGORIES (lib_categories)
  // =========================================================
  static async getCategories(schoolId, branchIdOrOpts = null) {
    const opts =
      branchIdOrOpts && typeof branchIdOrOpts === 'object'
        ? branchIdOrOpts
        : { branchId: branchIdOrOpts };
    const { branchId = null, search = '', page = null, limit = null } = opts;

    const whereParts = ['c.school_id = ?', 'c.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('c.branch_id = ?');
      whereParams.push(Number(branchId));
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const like = `%${escapeLike(cleanSearch)}%`;
      whereParts.push(
        "(c.category_code LIKE ? ESCAPE '\\\\' OR c.category_name LIKE ? ESCAPE '\\\\' OR COALESCE(c.ddc_prefix, '') LIKE ? ESCAPE '\\\\')"
      );
      whereParams.push(like, like, like);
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
        `SELECT COUNT(*) AS total FROM lib_categories c WHERE ${whereSql}`,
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
      `SELECT c.*,
              c.ddc_prefix AS ddc_code,
              b.branch_name,
              (SELECT COUNT(*) FROM lib_books bk WHERE bk.category_id = c.id AND bk.school_id = c.school_id AND bk.status != 4) AS total_books
       FROM lib_categories c
       LEFT JOIN branch_master b ON c.branch_id = b.id AND b.school_id = c.school_id AND b.status != 4
       WHERE ${whereSql}
       ORDER BY c.category_name ASC${limitSql}`,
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


  static async getCategoryById(schoolId, id, branchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND c.branch_id = ?';
      params.push(Number(branchId));
    }

    const [[row]] = await pool.query(
      `SELECT c.*,
              c.ddc_prefix AS ddc_code,
              b.branch_name,
              (SELECT COUNT(*)
               FROM lib_books bk
               WHERE bk.category_id = c.id AND bk.school_id = c.school_id AND bk.status != 4) AS total_books,
              (SELECT COUNT(*)
               FROM lib_book_copies bc
               INNER JOIN lib_books bk ON bc.book_id = bk.id AND bk.school_id = c.school_id AND bk.status != 4
               WHERE bk.category_id = c.id AND bc.school_id = c.school_id AND bc.status != 4) AS total_copies,
              (SELECT COUNT(*)
               FROM lib_book_copies bc
               INNER JOIN lib_books bk ON bc.book_id = bk.id AND bk.school_id = c.school_id AND bk.status != 4
               WHERE bk.category_id = c.id AND bc.school_id = c.school_id AND bc.status = 1 AND bc.availability_status = 'AVAILABLE' AND bc.is_reference_only = 0) AS available_copies,
              (SELECT COUNT(*)
               FROM lib_book_copies bc
               INNER JOIN lib_books bk ON bc.book_id = bk.id AND bk.school_id = c.school_id AND bk.status != 4
               WHERE bk.category_id = c.id AND bc.school_id = c.school_id AND bc.status != 4 AND bc.availability_status = 'ISSUED') AS issued_copies
       FROM lib_categories c
       LEFT JOIN branch_master b ON c.branch_id = b.id AND b.school_id = c.school_id AND b.status != 4
       WHERE c.id = ? AND c.school_id = ? AND c.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );

    return row || null;
  }

  static async createCategory(schoolId, data) {
    const categoryCode = String(data.category_code || '').trim().toUpperCase();
    const categoryName = String(data.category_name || '').trim();
    if (!categoryCode) throw createBadRequestError('Category code is required.');
    if (!categoryName) throw createBadRequestError('Category name is required.');
    if (categoryCode.length > 50) throw createBadRequestError('Category code must be 50 characters or fewer.');
    if (categoryName.length > 150) throw createBadRequestError('Category name must be 150 characters or fewer.');

    const branchId = await requireValidBranchForSchool(pool, schoolId, data.branch_id);
    const ddcVal = String(data.ddc_prefix ?? data.ddc_code ?? '').trim().slice(0, 30) || null;
    const nextStatus = parseAllowedStatus(data.status, 1);

    const [result] = await pool.query(
      `INSERT INTO lib_categories
        (school_id, branch_id, category_code, category_name, ddc_prefix, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        Number(schoolId),
        branchId,
        categoryCode,
        categoryName,
        ddcVal,
        nextStatus,
      ]
    );
    return result.insertId;
  }

  static async updateCategory(schoolId, id, data, scopedBranchId = null) {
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
        `SELECT * FROM lib_categories WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const categoryCode =
        data.category_code !== undefined
          ? String(data.category_code || '').trim().toUpperCase()
          : String(existing.category_code || '').trim().toUpperCase();
      const categoryName =
        data.category_name !== undefined
          ? String(data.category_name || '').trim()
          : String(existing.category_name || '').trim();
      if (!categoryCode) throw createBadRequestError('Category code is required.');
      if (!categoryName) throw createBadRequestError('Category name is required.');
      if (categoryCode.length > 50) throw createBadRequestError('Category code must be 50 characters or fewer.');
      if (categoryName.length > 150) throw createBadRequestError('Category name must be 150 characters or fewer.');

      let targetBranchId = Number(existing.branch_id);
      if (data.branch_id !== undefined && data.branch_id !== null && data.branch_id !== '') {
        targetBranchId = await requireValidBranchForSchool(conn, schoolId, data.branch_id);
      }

      if (targetBranchId !== Number(existing.branch_id)) {
        const [[deps]] = await conn.query(
          `SELECT COUNT(*) AS active_books FROM lib_books WHERE category_id = ? AND school_id = ? AND status != 4`,
          [Number(id), Number(schoolId)]
        );
        if (Number(deps?.active_books || 0) > 0) {
          throw createBadRequestError(
            `Cannot move this category to another branch while ${deps.active_books} book title(s) are assigned to it.`
          );
        }
      }

      const ddcVal =
        data.ddc_prefix !== undefined || data.ddc_code !== undefined
          ? String(data.ddc_prefix ?? data.ddc_code ?? '').trim().slice(0, 30) || null
          : existing.ddc_prefix || null;
      const nextStatus = parseAllowedStatus(data.status, Number(existing.status || 1));

      const updParams = [targetBranchId, categoryCode, categoryName, ddcVal, nextStatus, Number(id), Number(schoolId)];
      if (scopedBranchId) updParams.push(Number(scopedBranchId));

      const [result] = await conn.query(
        `UPDATE lib_categories
         SET branch_id = ?,
             category_code = ?,
             category_name = ?,
             ddc_prefix = ?,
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

  static async deleteCategory(schoolId, id, scopedBranchId = null) {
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
        `SELECT id FROM lib_categories WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const [[deps]] = await conn.query(
        `SELECT COUNT(*) AS active_books
         FROM lib_books
         WHERE category_id = ? AND school_id = ? AND status != 4`,
        [Number(id), Number(schoolId)]
      );
      if (Number(deps?.active_books || 0) > 0) {
        throw createBadRequestError(
          `Cannot delete this category while ${deps.active_books} book title(s) are assigned to it. Please reassign or remove them first.`
        );
      }

      const [result] = await conn.query(
        `UPDATE lib_categories SET status = 4 WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}`,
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
  // 4. AUTHORS, PUBLISHERS & TAGS
  // =========================================================
  static async getAuthors(schoolId, branchIdOrOpts = null) {
    const opts =
      branchIdOrOpts && typeof branchIdOrOpts === 'object'
        ? branchIdOrOpts
        : { branchId: branchIdOrOpts };
    const { branchId = null, search = '', page = null, limit = null } = opts;

    const whereParts = ['a.school_id = ?', 'a.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('a.branch_id = ?');
      whereParams.push(Number(branchId));
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const like = `%${escapeLike(cleanSearch)}%`;
      whereParts.push(
        "(a.author_name LIKE ? ESCAPE '\\\\' OR COALESCE(co.name, a.nationality, '') LIKE ? ESCAPE '\\\\')"
      );
      whereParams.push(like, like);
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
         FROM lib_authors a
         LEFT JOIN countries co ON co.id = CASE WHEN a.nationality REGEXP '^[0-9]+$' THEN CAST(a.nationality AS UNSIGNED) ELSE NULL END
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

    const [rows] = await pool.query(
      `SELECT a.*,
              co.id AS country_id,
              COALESCE(co.name, a.nationality) AS country_name,
              b.branch_name,
              (SELECT COUNT(*)
               FROM lib_book_authors ba
               INNER JOIN lib_books bk ON ba.book_id = bk.id AND bk.school_id = a.school_id AND bk.status != 4
               WHERE ba.author_id = a.id AND ba.school_id = a.school_id) AS books_count
       FROM lib_authors a
       LEFT JOIN countries co ON co.id = CASE WHEN a.nationality REGEXP '^[0-9]+$' THEN CAST(a.nationality AS UNSIGNED) ELSE NULL END
       LEFT JOIN branch_master b ON a.branch_id = b.id AND b.school_id = a.school_id AND b.status != 4
       WHERE ${whereSql}
       ORDER BY a.author_name ASC${limitSql}`,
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


  static async getAuthorById(schoolId, id, branchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND a.branch_id = ?';
      params.push(Number(branchId));
    }

    const [[row]] = await pool.query(
      `SELECT a.*,
              co.id AS country_id,
              COALESCE(co.name, a.nationality) AS country_name,
              b.branch_name,
              (SELECT COUNT(*)
               FROM lib_book_authors ba
               INNER JOIN lib_books bk ON ba.book_id = bk.id AND bk.school_id = a.school_id AND bk.status != 4
               WHERE ba.author_id = a.id AND ba.school_id = a.school_id) AS books_count,
              (SELECT COUNT(*)
               FROM lib_book_copies bc
               INNER JOIN lib_books bk ON bc.book_id = bk.id AND bk.school_id = a.school_id AND bk.status != 4
               INNER JOIN lib_book_authors ba ON ba.book_id = bk.id AND ba.school_id = a.school_id
               WHERE ba.author_id = a.id AND bc.school_id = a.school_id AND bc.status != 4) AS total_copies,
              (SELECT COUNT(*)
               FROM lib_book_copies bc
               INNER JOIN lib_books bk ON bc.book_id = bk.id AND bk.school_id = a.school_id AND bk.status != 4
               INNER JOIN lib_book_authors ba ON ba.book_id = bk.id AND ba.school_id = a.school_id
               WHERE ba.author_id = a.id AND bc.school_id = a.school_id AND bc.status = 1 AND bc.availability_status = 'AVAILABLE' AND bc.is_reference_only = 0) AS available_copies
       FROM lib_authors a
       LEFT JOIN countries co ON co.id = CASE WHEN a.nationality REGEXP '^[0-9]+$' THEN CAST(a.nationality AS UNSIGNED) ELSE NULL END
       LEFT JOIN branch_master b ON a.branch_id = b.id AND b.school_id = a.school_id AND b.status != 4
       WHERE a.id = ? AND a.school_id = ? AND a.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );

    return row || null;
  }

  static async createAuthor(schoolId, data) {
    const authorName = String(data.author_name || '').trim();
    if (!authorName) throw createBadRequestError('Author name is required.');
    if (authorName.length > 180) throw createBadRequestError('Author name must be 180 characters or fewer.');

    const branchId = await requireValidBranchForSchool(pool, schoolId, data.branch_id);

    const rawCountryId = data.country_id ?? data.nationality;
    const countryIdVal =
      rawCountryId !== undefined && rawCountryId !== null && String(rawCountryId).trim() !== ''
        ? String(rawCountryId).trim().slice(0, 80)
        : null;
    const nextStatus = parseAllowedStatus(data.status, 1);

    const [result] = await pool.query(
      `INSERT INTO lib_authors (school_id, branch_id, author_name, nationality, status)
       VALUES (?, ?, ?, ?, ?)`,
      [
        Number(schoolId),
        branchId,
        authorName,
        countryIdVal,
        nextStatus,
      ]
    );
    return result.insertId;
  }

  static async updateAuthor(schoolId, id, data, scopedBranchId = null) {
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
        `SELECT * FROM lib_authors WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const authorName =
        data.author_name !== undefined
          ? String(data.author_name || '').trim()
          : String(existing.author_name || '').trim();
      if (!authorName) throw createBadRequestError('Author name is required.');
      if (authorName.length > 180) throw createBadRequestError('Author name must be 180 characters or fewer.');

      let targetBranchId = Number(existing.branch_id);
      if (data.branch_id !== undefined && data.branch_id !== null && data.branch_id !== '') {
        targetBranchId = await requireValidBranchForSchool(conn, schoolId, data.branch_id);
      }

      if (targetBranchId !== Number(existing.branch_id)) {
        const [[deps]] = await conn.query(
          `SELECT COUNT(*) AS active_books
           FROM lib_book_authors ba
           INNER JOIN lib_books bk ON ba.book_id = bk.id AND bk.school_id = ? AND bk.status != 4
           WHERE ba.author_id = ? AND ba.school_id = ?`,
          [Number(schoolId), Number(id), Number(schoolId)]
        );
        if (Number(deps?.active_books || 0) > 0) {
          throw createBadRequestError(
            `Cannot move this author to another branch while ${deps.active_books} book title(s) are linked to them.`
          );
        }
      }

      const hasCountry = data.country_id !== undefined || data.nationality !== undefined;
      const rawCountryId = data.country_id ?? data.nationality;
      const countryIdVal = hasCountry
        ? rawCountryId !== null && String(rawCountryId).trim() !== ''
          ? String(rawCountryId).trim().slice(0, 80)
          : null
        : existing.nationality || null;
      const nextStatus = parseAllowedStatus(data.status, Number(existing.status || 1));

      const updParams = [targetBranchId, authorName, countryIdVal, nextStatus, Number(id), Number(schoolId)];
      if (scopedBranchId) updParams.push(Number(scopedBranchId));

      const [result] = await conn.query(
        `UPDATE lib_authors
         SET branch_id = ?, author_name = ?, nationality = ?, status = ?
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

  static async deleteAuthor(schoolId, id, scopedBranchId = null) {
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
        `SELECT id FROM lib_authors WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const [[deps]] = await conn.query(
        `SELECT COUNT(*) AS active_books
         FROM lib_book_authors ba
         INNER JOIN lib_books bk ON ba.book_id = bk.id AND bk.school_id = ? AND bk.status != 4
         WHERE ba.author_id = ? AND ba.school_id = ?`,
        [Number(schoolId), Number(id), Number(schoolId)]
      );
      if (Number(deps?.active_books || 0) > 0) {
        throw createBadRequestError(
          `Cannot delete this author while ${deps.active_books} book title(s) are linked to them. Please unlink or remove those books first.`
        );
      }

      const [result] = await conn.query(
        `UPDATE lib_authors SET status = 4 WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}`,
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

  static async getPublishers(schoolId, branchIdOrOpts = null) {
    const opts =
      branchIdOrOpts && typeof branchIdOrOpts === 'object'
        ? branchIdOrOpts
        : { branchId: branchIdOrOpts };
    const { branchId = null, search = '', page = null, limit = null } = opts;

    const whereParts = ['p.school_id = ?', 'p.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('p.branch_id = ?');
      whereParams.push(Number(branchId));
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const like = `%${escapeLike(cleanSearch)}%`;
      whereParts.push(
        "(p.publisher_name LIKE ? ESCAPE '\\\\' OR COALESCE(ct.name, p.city, '') LIKE ? ESCAPE '\\\\' OR COALESCE(co.name, '') LIKE ? ESCAPE '\\\\' OR COALESCE(p.contact_email, '') LIKE ? ESCAPE '\\\\' OR COALESCE(p.website, '') LIKE ? ESCAPE '\\\\')"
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
         FROM lib_publishers p
         LEFT JOIN cities ct ON ct.id = CASE WHEN p.city REGEXP '^[0-9]+$' THEN CAST(p.city AS UNSIGNED) ELSE NULL END
         LEFT JOIN states st ON ct.state_id = st.id_state
         LEFT JOIN countries co ON st.country_id = co.id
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

    const [rows] = await pool.query(
      `SELECT p.*,
              ct.id AS city_id,
              COALESCE(ct.name, p.city) AS city_name,
              co.name AS country_name,
              b.branch_name,
              (SELECT COUNT(*) FROM lib_books bk WHERE bk.publisher_id = p.id AND bk.school_id = p.school_id AND bk.status != 4) AS books_count
       FROM lib_publishers p
       LEFT JOIN cities ct ON ct.id = CASE WHEN p.city REGEXP '^[0-9]+$' THEN CAST(p.city AS UNSIGNED) ELSE NULL END
       LEFT JOIN states st ON ct.state_id = st.id_state
       LEFT JOIN countries co ON st.country_id = co.id
       LEFT JOIN branch_master b ON p.branch_id = b.id AND b.school_id = p.school_id AND b.status != 4
       WHERE ${whereSql}
       ORDER BY p.publisher_name ASC${limitSql}`,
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


  static async getPublisherById(schoolId, id, branchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND p.branch_id = ?';
      params.push(Number(branchId));
    }

    const [[row]] = await pool.query(
      `SELECT p.*,
              ct.id AS city_id,
              COALESCE(ct.name, p.city) AS city_name,
              co.name AS country_name,
              b.branch_name,
              (SELECT COUNT(*)
               FROM lib_books bk
               WHERE bk.publisher_id = p.id AND bk.school_id = p.school_id AND bk.status != 4) AS books_count,
              (SELECT COUNT(*)
               FROM lib_book_copies bc
               INNER JOIN lib_books bk ON bc.book_id = bk.id AND bk.school_id = p.school_id AND bk.status != 4
               WHERE bk.publisher_id = p.id AND bc.school_id = p.school_id AND bc.status != 4) AS total_copies,
              (SELECT COUNT(*)
               FROM lib_book_copies bc
               INNER JOIN lib_books bk ON bc.book_id = bk.id AND bk.school_id = p.school_id AND bk.status != 4
               WHERE bk.publisher_id = p.id AND bc.school_id = p.school_id AND bc.status = 1 AND bc.availability_status = 'AVAILABLE' AND bc.is_reference_only = 0) AS available_copies
       FROM lib_publishers p
       LEFT JOIN cities ct ON ct.id = CASE WHEN p.city REGEXP '^[0-9]+$' THEN CAST(p.city AS UNSIGNED) ELSE NULL END
       LEFT JOIN states st ON ct.state_id = st.id_state
       LEFT JOIN countries co ON st.country_id = co.id
       LEFT JOIN branch_master b ON p.branch_id = b.id AND b.school_id = p.school_id AND b.status != 4
       WHERE p.id = ? AND p.school_id = ? AND p.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );

    return row || null;
  }

  static async createPublisher(schoolId, data) {
    const publisherName = String(data.publisher_name || '').trim();
    if (!publisherName) throw createBadRequestError('Publisher name is required.');
    if (publisherName.length > 180) throw createBadRequestError('Publisher name must be 180 characters or fewer.');

    const branchId = await requireValidBranchForSchool(pool, schoolId, data.branch_id);

    const rawCityId = data.city_id ?? data.city ?? data.address;
    const cityIdVal =
      rawCityId !== undefined && rawCityId !== null && String(rawCityId).trim() !== ''
        ? String(rawCityId).trim().slice(0, 100)
        : null;
    const nextStatus = parseAllowedStatus(data.status, 1);

    const [result] = await pool.query(
      `INSERT INTO lib_publishers (school_id, branch_id, publisher_name, city, website, contact_email, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(schoolId),
        branchId,
        publisherName,
        cityIdVal,
        data.website ? String(data.website).trim().slice(0, 200) : null,
        data.contact_email ? String(data.contact_email).trim().slice(0, 150) : null,
        nextStatus,
      ]
    );
    return result.insertId;
  }

  static async updatePublisher(schoolId, id, data, scopedBranchId = null) {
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
        `SELECT * FROM lib_publishers WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const publisherName =
        data.publisher_name !== undefined
          ? String(data.publisher_name || '').trim()
          : String(existing.publisher_name || '').trim();
      if (!publisherName) throw createBadRequestError('Publisher name is required.');
      if (publisherName.length > 180) throw createBadRequestError('Publisher name must be 180 characters or fewer.');

      let targetBranchId = Number(existing.branch_id);
      if (data.branch_id !== undefined && data.branch_id !== null && data.branch_id !== '') {
        targetBranchId = await requireValidBranchForSchool(conn, schoolId, data.branch_id);
      }

      if (targetBranchId !== Number(existing.branch_id)) {
        const [[deps]] = await conn.query(
          `SELECT COUNT(*) AS active_books FROM lib_books WHERE publisher_id = ? AND school_id = ? AND status != 4`,
          [Number(id), Number(schoolId)]
        );
        if (Number(deps?.active_books || 0) > 0) {
          throw createBadRequestError(
            `Cannot move this publisher to another branch while ${deps.active_books} book title(s) are linked to it.`
          );
        }
      }

      const hasCity = data.city_id !== undefined || data.city !== undefined || data.address !== undefined;
      const rawCityId = data.city_id ?? data.city ?? data.address;
      const cityIdVal = hasCity
        ? rawCityId !== null && String(rawCityId).trim() !== ''
          ? String(rawCityId).trim().slice(0, 100)
          : null
        : existing.city || null;
      const nextWebsite =
        data.website !== undefined
          ? data.website
            ? String(data.website).trim().slice(0, 200)
            : null
          : existing.website || null;
      const nextEmail =
        data.contact_email !== undefined
          ? data.contact_email
            ? String(data.contact_email).trim().slice(0, 150)
            : null
          : existing.contact_email || null;
      const nextStatus = parseAllowedStatus(data.status, Number(existing.status || 1));

      const updParams = [
        targetBranchId,
        publisherName,
        cityIdVal,
        nextWebsite,
        nextEmail,
        nextStatus,
        Number(id),
        Number(schoolId),
      ];
      if (scopedBranchId) updParams.push(Number(scopedBranchId));

      const [result] = await conn.query(
        `UPDATE lib_publishers
         SET branch_id = ?, publisher_name = ?, city = ?, website = ?, contact_email = ?, status = ?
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

  static async deletePublisher(schoolId, id, scopedBranchId = null) {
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
        `SELECT id FROM lib_publishers WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const [[deps]] = await conn.query(
        `SELECT COUNT(*) AS active_books
         FROM lib_books
         WHERE publisher_id = ? AND school_id = ? AND status != 4`,
        [Number(id), Number(schoolId)]
      );
      if (Number(deps?.active_books || 0) > 0) {
        throw createBadRequestError(
          `Cannot delete this publisher while ${deps.active_books} book title(s) are linked to it. Please reassign or remove those books first.`
        );
      }

      const [result] = await conn.query(
        `UPDATE lib_publishers SET status = 4 WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}`,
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

  static async getTags(schoolId, branchId = null) {
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND t.branch_id = ?';
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT t.* FROM lib_tags t WHERE t.school_id = ? AND t.status != 4${branchSql} ORDER BY t.tag_name ASC`,
      params
    );
    return rows;
  }

  static async createTag(schoolId, data) {
    const tagName = String(data.tag_name || '').trim();
    if (!tagName) {
      throw createBadRequestError('Tag name is required.');
    }
    if (tagName.length > 100) {
      throw createBadRequestError('Tag name must be 100 characters or fewer.');
    }
    const branchId = await requireValidBranchForSchool(pool, schoolId, data.branch_id);
    const [[existing]] = await pool.query(
      `SELECT id FROM lib_tags WHERE school_id = ? AND branch_id = ? AND LOWER(TRIM(tag_name)) = LOWER(TRIM(?)) AND status != 4 LIMIT 1`,
      [Number(schoolId), branchId, tagName]
    );
    if (existing) {
      return Number(existing.id);
    }
    const [result] = await pool.query(
      `INSERT INTO lib_tags (school_id, branch_id, tag_name, status) VALUES (?, ?, ?, 1)`,
      [Number(schoolId), branchId, tagName]
    );
    return result.insertId;
  }

  // =========================================================
  // 5. UNIFIED BOOKS CATALOG (lib_books + M:N authors + bulk copies)
  // =========================================================
  static async getBooks(
    schoolId,
    {
      branchId = null,
      categoryId = null,
      authorId = null,
      publisherId = null,
      libraryId = null,
      classId = null,
      subjectId = null,
      search = null,
      page = null,
      limit = null,
    } = {}
  ) {
    const whereParts = ['bk.school_id = ?', 'bk.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('bk.branch_id = ?');
      whereParams.push(Number(branchId));
    }
    if (categoryId) {
      whereParts.push('bk.category_id = ?');
      whereParams.push(Number(categoryId));
    }
    if (authorId) {
      whereParts.push(
        `EXISTS (
          SELECT 1 FROM lib_book_authors ba_f
          WHERE ba_f.book_id = bk.id
            AND ba_f.school_id = bk.school_id
            AND ba_f.author_id = ?
        )`
      );
      whereParams.push(Number(authorId));
    }
    if (publisherId) {
      whereParts.push('bk.publisher_id = ?');
      whereParams.push(Number(publisherId));
    }
    if (libraryId) {
      whereParts.push(
        `EXISTS (
          SELECT 1 FROM lib_book_copies bc_lib
          WHERE bc_lib.book_id = bk.id
            AND bc_lib.school_id = bk.school_id
            AND bc_lib.library_id = ?
            AND bc_lib.status != 4
        )`
      );
      whereParams.push(Number(libraryId));
    }
    if (classId) {
      whereParts.push('bk.class_id = ?');
      whereParams.push(Number(classId));
    }
    if (subjectId) {
      whereParts.push('bk.subject_id = ?');
      whereParams.push(Number(subjectId));
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const q = `%${escapeLike(cleanSearch)}%`;
      whereParts.push(
        `(bk.title LIKE ? ESCAPE '\\\\' OR COALESCE(bk.subtitle, '') LIKE ? ESCAPE '\\\\' OR COALESCE(bk.isbn_13, '') LIKE ? ESCAPE '\\\\' OR COALESCE(bk.ddc_call_number, '') LIKE ? ESCAPE '\\\\'
          OR c.category_name LIKE ? ESCAPE '\\\\' OR COALESCE(p.publisher_name, '') LIKE ? ESCAPE '\\\\'
          OR EXISTS (
            SELECT 1 FROM lib_book_authors ba2
            INNER JOIN lib_authors a2 ON ba2.author_id = a2.id AND a2.status != 4
            WHERE ba2.book_id = bk.id AND ba2.school_id = bk.school_id AND a2.author_name LIKE ? ESCAPE '\\\\'
          )
          OR EXISTS (
            SELECT 1 FROM lib_book_copies bc2
            WHERE bc2.book_id = bk.id AND bc2.school_id = bk.school_id AND bc2.status != 4
              AND (bc2.accession_no LIKE ? ESCAPE '\\\\' OR bc2.barcode_code LIKE ? ESCAPE '\\\\')
          ))`
      );
      whereParams.push(q, q, q, q, q, q, q, q, q);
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
         FROM lib_books bk
         INNER JOIN lib_categories c ON bk.category_id = c.id AND c.school_id = bk.school_id AND c.status != 4
         LEFT JOIN lib_publishers p ON bk.publisher_id = p.id AND p.school_id = bk.school_id AND p.status != 4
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

    // Fetch paginated page of base book rows first, then attach aggregations only for those rows
    const [baseRows] = await pool.query(
      `SELECT bk.*,
              bk.ddc_call_number AS ddc_classification,
              bk.replacement_price AS default_price,
              c.category_name, c.category_code,
              p.publisher_name,
              cm.class_name,
              sm.subject_name,
              bm.branch_name
       FROM lib_books bk
       INNER JOIN lib_categories c ON bk.category_id = c.id AND c.school_id = bk.school_id AND c.status != 4
       LEFT JOIN lib_publishers p ON bk.publisher_id = p.id AND p.school_id = bk.school_id AND p.status != 4
       LEFT JOIN class_master cm ON bk.class_id = cm.id AND cm.school_id = bk.school_id AND cm.status != 4
       LEFT JOIN subject_master sm ON bk.subject_id = sm.id AND sm.school_id = bk.school_id AND sm.status != 4
       LEFT JOIN branch_master bm ON bk.branch_id = bm.id AND bm.school_id = bk.school_id AND bm.status != 4
       WHERE ${whereSql}
       ORDER BY bk.id DESC${limitSql}`,
      queryParams
    );

    if (baseRows.length === 0) {
    if (isPaginated) {
        return {
          items: [],
          pagination: {
            total,
            page: safePage,
            limit: safeLimit,
            totalPages: Math.max(1, Math.ceil(total / safeLimit)),
          },
        };
      }
      return [];
    }

    const bookIds = baseRows.map((r) => Number(r.id));

    const [authorRows] = await pool.query(
      `SELECT ba.book_id, a.id AS author_id, a.author_name, ba.author_role
       FROM lib_book_authors ba
       INNER JOIN lib_authors a ON ba.author_id = a.id AND a.school_id = ba.school_id AND a.status != 4
       WHERE ba.school_id = ? AND ba.book_id IN (?)
       ORDER BY FIELD(ba.author_role, 'PRIMARY', 'CO_AUTHOR', 'EDITOR', 'TRANSLATOR'), a.author_name ASC`,
      [Number(schoolId), bookIds]
    );

    const [tagRows] = await pool.query(
      `SELECT bt.book_id, t.id AS tag_id, t.tag_name
       FROM lib_book_tags bt
       INNER JOIN lib_tags t ON bt.tag_id = t.id AND t.school_id = bt.school_id AND t.status != 4
       WHERE bt.school_id = ? AND bt.book_id IN (?)
       ORDER BY t.tag_name ASC`,
      [Number(schoolId), bookIds]
    );

    const copyStatsWhere = ['school_id = ?', 'status != 4', 'book_id IN (?)'];
    const copyStatsParams = [Number(schoolId), bookIds];
    if (branchId) {
      copyStatsWhere.push('branch_id = ?');
      copyStatsParams.push(Number(branchId));
    }
    if (libraryId) {
      copyStatsWhere.push('library_id = ?');
      copyStatsParams.push(Number(libraryId));
    }

    const [copyStatsRows] = await pool.query(
      `SELECT book_id,
              COUNT(*) AS total_copies,
              SUM(CASE WHEN status = 1 AND availability_status = 'AVAILABLE' AND is_reference_only = 0 THEN 1 ELSE 0 END) AS available_copies,
              SUM(CASE WHEN availability_status = 'ISSUED' THEN 1 ELSE 0 END) AS issued_copies,
              SUM(CASE WHEN availability_status = 'RESERVED_HOLD' THEN 1 ELSE 0 END) AS reserved_copies,
              SUM(CASE WHEN is_reference_only = 1 THEN 1 ELSE 0 END) AS reference_copies
       FROM lib_book_copies
       WHERE ${copyStatsWhere.join(' AND ')}
       GROUP BY book_id`,
      copyStatsParams
    );

    const authorsByBook = new Map();
    for (const ar of authorRows) {
      const bid = Number(ar.book_id);
      if (!authorsByBook.has(bid)) authorsByBook.set(bid, []);
      authorsByBook.get(bid).push({
        id: Number(ar.author_id),
        name: ar.author_name,
        author_role: ar.author_role,
      });
    }

    const tagsByBook = new Map();
    for (const tr of tagRows) {
      const bid = Number(tr.book_id);
      if (!tagsByBook.has(bid)) tagsByBook.set(bid, []);
      tagsByBook.get(bid).push({ id: Number(tr.tag_id), tag_name: tr.tag_name });
    }

    const statsByBook = new Map();
    for (const sr of copyStatsRows) {
      statsByBook.set(Number(sr.book_id), sr);
    }

    const items = baseRows.map((r) => {
      const bid = Number(r.id);
      const bookAuthors = authorsByBook.get(bid) || [];
      const bookTags = tagsByBook.get(bid) || [];
      const st = statsByBook.get(bid) || {};
      return {
        ...r,
        authors: bookAuthors,
        authors_list: bookAuthors.map((a) => a.name).join(', '),
        author_ids: bookAuthors.map((a) => a.id),
        tags: bookTags,
        tag_ids: bookTags.map((t) => t.id),
        total_copies: Number(st.total_copies || 0),
        available_copies: Number(st.available_copies || 0),
        issued_copies: Number(st.issued_copies || 0),
        reserved_copies: Number(st.reserved_copies || 0),
        reference_copies: Number(st.reference_copies || 0),
      };
    });

    if (isPaginated) {
      return {
        items,
        pagination: {
          total,
          page: safePage,
          limit: safeLimit,
          totalPages: Math.max(1, Math.ceil(total / safeLimit)),
        },
      };
    }
    return items;
  }

  static async getBookById(schoolId, id, branchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND bk.branch_id = ?';
      params.push(Number(branchId));
    }

    const [[r]] = await pool.query(
      `SELECT bk.*,
              bk.ddc_call_number AS ddc_classification,
              bk.replacement_price AS default_price,
              c.category_name, c.category_code,
              p.publisher_name,
              cm.class_name,
              sm.subject_name,
              bm.branch_name
       FROM lib_books bk
       INNER JOIN lib_categories c ON bk.category_id = c.id AND c.school_id = bk.school_id AND c.status != 4
       LEFT JOIN lib_publishers p ON bk.publisher_id = p.id AND p.school_id = bk.school_id AND p.status != 4
       LEFT JOIN class_master cm ON bk.class_id = cm.id AND cm.school_id = bk.school_id AND cm.status != 4
       LEFT JOIN subject_master sm ON bk.subject_id = sm.id AND sm.school_id = bk.school_id AND sm.status != 4
       LEFT JOIN branch_master bm ON bk.branch_id = bm.id AND bm.school_id = bk.school_id AND bm.status != 4
       WHERE bk.id = ? AND bk.school_id = ? AND bk.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );

    if (!r) return null;

    const [authorRows] = await pool.query(
      `SELECT a.id AS author_id, a.author_name, ba.author_role
       FROM lib_book_authors ba
       INNER JOIN lib_authors a ON ba.author_id = a.id AND a.school_id = ba.school_id AND a.status != 4
       WHERE ba.school_id = ? AND ba.book_id = ?
       ORDER BY FIELD(ba.author_role, 'PRIMARY', 'CO_AUTHOR', 'EDITOR', 'TRANSLATOR'), a.author_name ASC`,
      [Number(schoolId), Number(r.id)]
    );

    const [tagRows] = await pool.query(
      `SELECT t.id AS tag_id, t.tag_name
       FROM lib_book_tags bt
       INNER JOIN lib_tags t ON bt.tag_id = t.id AND t.school_id = bt.school_id AND t.status != 4
       WHERE bt.school_id = ? AND bt.book_id = ?
       ORDER BY t.tag_name ASC`,
      [Number(schoolId), Number(r.id)]
    );

    const effectiveCopyBranchId = branchId ? Number(branchId) : r.branch_id ? Number(r.branch_id) : null;
    const copyStatsParams = [Number(schoolId), Number(r.id)];
    let copyStatsBranchSql = '';
    if (effectiveCopyBranchId) {
      copyStatsBranchSql = ' AND branch_id = ?';
      copyStatsParams.push(effectiveCopyBranchId);
    }

    const [[st]] = await pool.query(
      `SELECT COUNT(*) AS total_copies,
              SUM(CASE WHEN status = 1 AND availability_status = 'AVAILABLE' AND is_reference_only = 0 THEN 1 ELSE 0 END) AS available_copies,
              SUM(CASE WHEN availability_status = 'ISSUED' THEN 1 ELSE 0 END) AS issued_copies,
              SUM(CASE WHEN availability_status = 'RESERVED_HOLD' THEN 1 ELSE 0 END) AS reserved_copies,
              SUM(CASE WHEN is_reference_only = 1 THEN 1 ELSE 0 END) AS reference_copies
       FROM lib_book_copies
       WHERE school_id = ? AND status != 4 AND book_id = ?${copyStatsBranchSql}`,
      copyStatsParams
    );

    const bookAuthors = authorRows.map((a) => ({
      id: Number(a.author_id),
      name: a.author_name,
      author_role: a.author_role,
    }));
    const bookTags = tagRows.map((t) => ({ id: Number(t.tag_id), tag_name: t.tag_name }));

    return {
      ...r,
      authors: bookAuthors,
      authors_list: bookAuthors.map((a) => a.name).join(', '),
      author_ids: bookAuthors.map((a) => a.id),
      tags: bookTags,
      tag_ids: bookTags.map((t) => t.id),
      total_copies: Number(st?.total_copies || 0),
      available_copies: Number(st?.available_copies || 0),
      issued_copies: Number(st?.issued_copies || 0),
      reserved_copies: Number(st?.reserved_copies || 0),
      reference_copies: Number(st?.reference_copies || 0),
    };
  }

  static async createBook(schoolId, data) {
    const title = String(data.title || '').trim();
    if (!title) throw createBadRequestError('Book title is required.');

    const categoryId = Number(data.category_id);
    if (!Number.isInteger(categoryId) || categoryId <= 0) {
      throw createBadRequestError('A valid Book Category is required.');
    }

    const parsedQty = parseBoundedInt(data.quantity, {
      fallback: data.library_id ? 1 : 0,
      min: 0,
      max: 500,
      label: 'Quantity',
    });

    const unifiedPrice = parseNonNegativeDecimal(
      data.replacement_price ?? data.purchase_price ?? data.cost_price ?? data.default_price,
      0,
      'Cost / Price'
    );

    const pubYear =
      data.publication_year !== undefined && data.publication_year !== null && data.publication_year !== ''
        ? parseBoundedInt(data.publication_year, { fallback: null, min: 1400, max: 2100, label: 'Publication year' })
        : null;
    const pages =
      data.pages !== undefined && data.pages !== null && data.pages !== ''
        ? parseBoundedInt(data.pages, { fallback: null, min: 1, max: 50000, label: 'Pages' })
        : null;

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const branchId = await requireValidBranchForSchool(conn, schoolId, data.branch_id);

      const [[validCat]] = await conn.query(
        `SELECT id FROM lib_categories WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
        [categoryId, Number(schoolId), branchId]
      );
      if (!validCat) {
        throw createBadRequestError('Selected Book Category does not belong to the active branch.');
      }

      let publisherId = null;
      if (data.publisher_id !== undefined && data.publisher_id !== null && data.publisher_id !== '') {
        const parsedPubId = Number(data.publisher_id);
        if (typeof data.publisher_id === 'boolean' || !Number.isInteger(parsedPubId) || parsedPubId <= 0) {
          throw createBadRequestError('Selected Publisher is invalid.');
        }
        const [[validPub]] = await conn.query(
          `SELECT id FROM lib_publishers WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
          [parsedPubId, Number(schoolId), branchId]
        );
        if (!validPub) {
          throw createBadRequestError('Selected Publisher does not belong to the active branch.');
        }
        publisherId = parsedPubId;
      }

      let classId = null;
      if (data.class_id !== undefined && data.class_id !== null && data.class_id !== '') {
        const parsedClassId = Number(data.class_id);
        if (typeof data.class_id === 'boolean' || !Number.isInteger(parsedClassId) || parsedClassId <= 0) {
          throw createBadRequestError('Selected Class is invalid.');
        }
        const [[validCls]] = await conn.query(
          `SELECT id FROM class_master WHERE id = ? AND school_id = ? AND branch_id = ? AND status = 1 LIMIT 1`,
          [parsedClassId, Number(schoolId), branchId]
        );
        if (!validCls) {
          throw createBadRequestError('Selected Class is inactive or does not belong to the active branch.');
        }
        classId = parsedClassId;
      }

      let subjectId = null;
      if (data.subject_id !== undefined && data.subject_id !== null && data.subject_id !== '') {
        const parsedSubId = Number(data.subject_id);
        if (typeof data.subject_id === 'boolean' || !Number.isInteger(parsedSubId) || parsedSubId <= 0) {
          throw createBadRequestError('Selected Subject is invalid.');
        }
        const [[validSub]] = await conn.query(
          `SELECT sm.id, sm.class_id
           FROM subject_master sm
           LEFT JOIN class_master cm ON sm.class_id = cm.id
           WHERE sm.id = ? AND sm.school_id = ? AND COALESCE(sm.branch_id, cm.branch_id) = ? AND sm.status = 1
           LIMIT 1`,
          [parsedSubId, Number(schoolId), branchId]
        );
        if (!validSub) {
          throw createBadRequestError('Selected Subject is inactive or does not belong to the active branch.');
        }
        if (classId && validSub.class_id && Number(validSub.class_id) !== classId) {
          throw createBadRequestError('Selected Subject does not belong to the chosen Class.');
        }
        subjectId = parsedSubId;
      }

      const rawAuthorIds = Array.isArray(data.author_ids)
        ? data.author_ids
        : data.author_id
        ? [data.author_id]
        : [];
      const cleanAuthorIds = [...new Set(rawAuthorIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
      if (cleanAuthorIds.length > 0) {
        const [validAuthors] = await conn.query(
          `SELECT id FROM lib_authors WHERE school_id = ? AND branch_id = ? AND status != 4 AND id IN (?)`,
          [Number(schoolId), branchId, cleanAuthorIds]
        );
        if (validAuthors.length !== cleanAuthorIds.length) {
          throw createBadRequestError('One or more selected Authors do not belong to the active branch.');
        }
      }

      let cleanTagIds = [];
      if (Array.isArray(data.tag_ids) && data.tag_ids.length > 0) {
        cleanTagIds = [...new Set(data.tag_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
        if (cleanTagIds.length > 0) {
          const [validTags] = await conn.query(
            `SELECT id FROM lib_tags WHERE school_id = ? AND branch_id = ? AND status != 4 AND id IN (?)`,
            [Number(schoolId), branchId, cleanTagIds]
          );
          if (validTags.length !== cleanTagIds.length) {
            throw createBadRequestError('One or more selected Tags do not belong to the active branch.');
          }
        }
      }

      const nextStatus = parseAllowedStatus(data.status, 1);

      const [result] = await conn.query(
        `INSERT INTO lib_books
          (school_id, branch_id, category_id, publisher_id, class_id, subject_id,
           title, subtitle, isbn_13, edition, publication_year, language,
           pages, ddc_call_number, replacement_price, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          Number(schoolId),
          branchId,
          categoryId,
          publisherId,
          classId,
          subjectId,
          title.slice(0, 255),
          String(data.subtitle || '').trim().slice(0, 255) || null,
          String(data.isbn_13 || '').trim().slice(0, 30) || null,
          String(data.edition || '').trim().slice(0, 60) || null,
          pubYear,
          String(data.language || '').trim().slice(0, 50) || null,
          pages,
          String(data.ddc_call_number ?? data.ddc_classification ?? '').trim().slice(0, 60) || null,
          unifiedPrice,
          nextStatus,
        ]
      );
      const bookId = result.insertId;

      for (let i = 0; i < cleanAuthorIds.length; i++) {
        await conn.query(
          `INSERT INTO lib_book_authors (school_id, book_id, author_id, author_role)
           VALUES (?, ?, ?, ?)`,
          [Number(schoolId), bookId, cleanAuthorIds[i], i === 0 ? 'PRIMARY' : 'CO_AUTHOR']
        );
      }

      for (const tagId of cleanTagIds) {
        await conn.query(
          `INSERT INTO lib_book_tags (school_id, book_id, tag_id) VALUES (?, ?, ?)`,
          [Number(schoolId), bookId, tagId]
        );
      }

      let createdCopies = [];
      if (parsedQty > 0) {
        const batchResult = await insertPhysicalCopiesBatch(conn, {
          schoolId,
          branchId,
          bookId,
          libraryId: data.library_id,
          rackShelfId: data.rack_shelf_id,
          quantity: parsedQty,
          copyCondition: data.copy_condition || 'NEW',
          purchasePrice: unifiedPrice,
          isReferenceOnly: data.is_reference_only ?? data.is_reference_copy ?? 0,
          acquiredDate: data.acquired_date || data.accession_date || null,
          rawAccessionStart: data.accession_no || '',
          rawBarcodeStart: data.barcode_code || '',
          rfidEpc: data.rfid_epc || null,
          allocateReservations: false,
        });
        createdCopies = batchResult.copies;
      }

      await conn.commit();
      return {
        id: bookId,
        copies_created: createdCopies.length,
        copies: createdCopies,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async updateBook(schoolId, id, data, scopedBranchId = null) {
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
        `SELECT * FROM lib_books WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql} LIMIT 1 FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const title =
        data.title !== undefined
          ? String(data.title || '').trim()
          : String(existing.title || '').trim();
      if (!title) throw createBadRequestError('Book title is required.');

      const categoryId =
        data.category_id !== undefined
          ? Number(data.category_id)
          : Number(existing.category_id);
      if (!Number.isInteger(categoryId) || categoryId <= 0) {
        throw createBadRequestError('A valid Book Category is required.');
      }

      let targetBranchId = Number(existing.branch_id);
      if (data.branch_id !== undefined && data.branch_id !== null && data.branch_id !== '') {
        targetBranchId = await requireValidBranchForSchool(conn, schoolId, data.branch_id);
      }

      const isBranchChanged = targetBranchId !== Number(existing.branch_id);
      if (isBranchChanged) {
        const [[childDeps]] = await conn.query(
          `SELECT
            (SELECT COUNT(*) FROM lib_book_copies WHERE book_id = ? AND school_id = ? AND status != 4) AS copies,
            (SELECT COUNT(*) FROM lib_circulations WHERE book_id = ? AND school_id = ? AND status != 4) AS loans,
            (SELECT COUNT(*) FROM lib_reservations WHERE book_id = ? AND school_id = ? AND status != 4) AS reservations,
            (SELECT COUNT(*) FROM lib_acquisition_items ai INNER JOIN lib_acquisitions a ON ai.acquisition_id = a.id AND a.status != 4 WHERE ai.book_id = ? AND ai.school_id = ?) AS acquisitions`,
          [
            Number(id), Number(schoolId),
            Number(id), Number(schoolId),
            Number(id), Number(schoolId),
            Number(id), Number(schoolId),
          ]
        );
        if (
          Number(childDeps.copies || 0) +
            Number(childDeps.loans || 0) +
            Number(childDeps.reservations || 0) +
            Number(childDeps.acquisitions || 0) >
          0
        ) {
          throw createBadRequestError(
            'Cannot move this book title to another branch while physical copies, loans, reservations, or acquisitions exist for it.'
          );
        }
      }

      const [[validCat]] = await conn.query(
        `SELECT id FROM lib_categories WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
        [categoryId, Number(schoolId), targetBranchId]
      );
      if (!validCat) {
        throw createBadRequestError('Selected Book Category does not belong to the active branch.');
      }

      let publisherId = existing.publisher_id || null;
      if (data.publisher_id !== undefined) {
        if (data.publisher_id === null || data.publisher_id === '') {
          publisherId = null;
        } else {
          const parsedPubId = Number(data.publisher_id);
          if (typeof data.publisher_id === 'boolean' || !Number.isInteger(parsedPubId) || parsedPubId <= 0) {
            throw createBadRequestError('Selected Publisher is invalid.');
          }
          const [[validPub]] = await conn.query(
            `SELECT id FROM lib_publishers WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
            [parsedPubId, Number(schoolId), targetBranchId]
          );
          if (!validPub) {
            throw createBadRequestError('Selected Publisher does not belong to the active branch.');
          }
          publisherId = parsedPubId;
        }
      } else if (isBranchChanged && publisherId) {
        const [[validPub]] = await conn.query(
          `SELECT id FROM lib_publishers WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
          [Number(publisherId), Number(schoolId), targetBranchId]
        );
        if (!validPub) {
          throw createBadRequestError('Existing Publisher does not belong to the target branch.');
        }
      }

      let classId = existing.class_id || null;
      if (data.class_id !== undefined) {
        if (data.class_id === null || data.class_id === '') {
          classId = null;
        } else {
          const parsedClassId = Number(data.class_id);
          if (typeof data.class_id === 'boolean' || !Number.isInteger(parsedClassId) || parsedClassId <= 0) {
            throw createBadRequestError('Selected Class is invalid.');
          }
          const [[validCls]] = await conn.query(
            `SELECT id FROM class_master WHERE id = ? AND school_id = ? AND branch_id = ? AND status = 1 LIMIT 1`,
            [parsedClassId, Number(schoolId), targetBranchId]
          );
          if (!validCls) {
            throw createBadRequestError('Selected Class is inactive or does not belong to the active branch.');
          }
          classId = parsedClassId;
        }
      } else if (isBranchChanged && classId) {
        const [[validCls]] = await conn.query(
          `SELECT id FROM class_master WHERE id = ? AND school_id = ? AND branch_id = ? AND status = 1 LIMIT 1`,
          [Number(classId), Number(schoolId), targetBranchId]
        );
        if (!validCls) {
          throw createBadRequestError('Existing Class does not belong to the target branch.');
        }
      }

      let subjectId = existing.subject_id || null;
      if (data.subject_id !== undefined) {
        if (data.subject_id === null || data.subject_id === '') {
          subjectId = null;
        } else {
          const parsedSubId = Number(data.subject_id);
          if (typeof data.subject_id === 'boolean' || !Number.isInteger(parsedSubId) || parsedSubId <= 0) {
            throw createBadRequestError('Selected Subject is invalid.');
          }
          const [[validSub]] = await conn.query(
            `SELECT sm.id, sm.class_id
             FROM subject_master sm
             LEFT JOIN class_master cm ON sm.class_id = cm.id
             WHERE sm.id = ? AND sm.school_id = ? AND COALESCE(sm.branch_id, cm.branch_id) = ? AND sm.status = 1
             LIMIT 1`,
            [parsedSubId, Number(schoolId), targetBranchId]
          );
          if (!validSub) {
            throw createBadRequestError('Selected Subject is inactive or does not belong to the active branch.');
          }
          if (classId && validSub.class_id && Number(validSub.class_id) !== classId) {
            throw createBadRequestError('Selected Subject does not belong to the chosen Class.');
          }
          subjectId = parsedSubId;
        }
      } else if ((isBranchChanged || Number(classId || 0) !== Number(existing.class_id || 0)) && subjectId) {
        const [[validSub]] = await conn.query(
          `SELECT sm.id, sm.class_id
           FROM subject_master sm
           LEFT JOIN class_master cm ON sm.class_id = cm.id
           WHERE sm.id = ? AND sm.school_id = ? AND COALESCE(sm.branch_id, cm.branch_id) = ? AND sm.status = 1
           LIMIT 1`,
          [Number(subjectId), Number(schoolId), targetBranchId]
        );
        if (!validSub || (classId && validSub.class_id && Number(validSub.class_id) !== Number(classId))) {
          throw createBadRequestError(
            'Existing Subject does not match the updated branch or class. Please update or clear Subject.'
          );
        }
      }

      const rawPrice =
        data.replacement_price !== undefined
          ? data.replacement_price
          : data.purchase_price !== undefined
          ? data.purchase_price
          : data.cost_price !== undefined
          ? data.cost_price
          : data.default_price;
      const unifiedPrice =
        rawPrice !== undefined
          ? parseNonNegativeDecimal(rawPrice, Number(existing.replacement_price || 0), 'Cost / Price')
          : Number(existing.replacement_price || 0);

      const pubYear =
        data.publication_year !== undefined
          ? data.publication_year === null || data.publication_year === ''
            ? null
            : parseBoundedInt(data.publication_year, { fallback: null, min: 1400, max: 2100, label: 'Publication year' })
          : existing.publication_year;

      const pages =
        data.pages !== undefined
          ? data.pages === null || data.pages === ''
            ? null
            : parseBoundedInt(data.pages, { fallback: null, min: 1, max: 50000, label: 'Pages' })
          : existing.pages;

      let cleanAuthorIds = null;
      if (Array.isArray(data.author_ids) || data.author_id !== undefined) {
        const rawAuthorIds = Array.isArray(data.author_ids)
          ? data.author_ids
          : data.author_id
          ? [data.author_id]
          : [];
        cleanAuthorIds = [...new Set(rawAuthorIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
        if (cleanAuthorIds.length > 0) {
          const [validAuthors] = await conn.query(
            `SELECT id FROM lib_authors WHERE school_id = ? AND branch_id = ? AND status != 4 AND id IN (?)`,
            [Number(schoolId), targetBranchId, cleanAuthorIds]
          );
          if (validAuthors.length !== cleanAuthorIds.length) {
            throw createBadRequestError('One or more selected Authors do not belong to the active branch.');
          }
        }
      } else if (isBranchChanged) {
        const [mismatchedAuthors] = await conn.query(
          `SELECT ba.author_id
           FROM lib_book_authors ba
           INNER JOIN lib_authors a ON ba.author_id = a.id AND a.school_id = ba.school_id
           WHERE ba.school_id = ? AND ba.book_id = ? AND (a.branch_id IS NULL OR a.branch_id != ?)
           LIMIT 1`,
          [Number(schoolId), Number(id), targetBranchId]
        );
        if (mismatchedAuthors.length > 0) {
          throw createBadRequestError(
            'Existing linked Author(s) do not belong to the target branch. Please update or clear Authors.'
          );
        }
      }

      let cleanTagIds = null;
      if (Array.isArray(data.tag_ids)) {
        cleanTagIds = [...new Set(data.tag_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
        if (cleanTagIds.length > 0) {
          const [validTags] = await conn.query(
            `SELECT id FROM lib_tags WHERE school_id = ? AND branch_id = ? AND status != 4 AND id IN (?)`,
            [Number(schoolId), targetBranchId, cleanTagIds]
          );
          if (validTags.length !== cleanTagIds.length) {
            throw createBadRequestError('One or more selected Tags do not belong to the active branch.');
          }
        }
      } else if (isBranchChanged) {
        const [mismatchedTags] = await conn.query(
          `SELECT bt.tag_id
           FROM lib_book_tags bt
           INNER JOIN lib_tags t ON bt.tag_id = t.id AND t.school_id = bt.school_id
           WHERE bt.school_id = ? AND bt.book_id = ? AND (t.branch_id IS NULL OR t.branch_id != ?)
           LIMIT 1`,
          [Number(schoolId), Number(id), targetBranchId]
        );
        if (mismatchedTags.length > 0) {
          throw createBadRequestError(
            'Existing linked Tag(s) do not belong to the target branch. Please update or clear Tags.'
          );
        }
      }

      const nextSubtitle =
        data.subtitle !== undefined ? String(data.subtitle || '').trim().slice(0, 255) || null : existing.subtitle;
      const nextIsbn =
        data.isbn_13 !== undefined ? String(data.isbn_13 || '').trim().slice(0, 30) || null : existing.isbn_13;
      const nextEdition =
        data.edition !== undefined ? String(data.edition || '').trim().slice(0, 60) || null : existing.edition;
      const nextLanguage =
        data.language !== undefined ? String(data.language || '').trim().slice(0, 50) || null : existing.language;
      const nextDdc =
        data.ddc_call_number !== undefined || data.ddc_classification !== undefined
          ? String(data.ddc_call_number ?? data.ddc_classification ?? '').trim().slice(0, 60) || null
          : existing.ddc_call_number;
      const nextStatus = parseAllowedStatus(data.status, Number(existing.status || 1));

      const updParams = [
        targetBranchId,
        categoryId,
        publisherId,
        classId,
        subjectId,
        title.slice(0, 255),
        nextSubtitle,
        nextIsbn,
        nextEdition,
        pubYear,
        nextLanguage,
        pages,
        nextDdc,
        unifiedPrice,
        nextStatus,
        Number(id),
        Number(schoolId),
      ];
      if (scopedBranchId) updParams.push(Number(scopedBranchId));

      await conn.query(
        `UPDATE lib_books
         SET branch_id = ?,
             category_id = ?,
             publisher_id = ?,
             class_id = ?,
             subject_id = ?,
             title = ?,
             subtitle = ?,
             isbn_13 = ?,
             edition = ?,
             publication_year = ?,
             language = ?,
             pages = ?,
             ddc_call_number = ?,
             replacement_price = ?,
             status = ?
         WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}`,
        updParams
      );

      if (cleanAuthorIds !== null) {
        await conn.query(`DELETE FROM lib_book_authors WHERE school_id = ? AND book_id = ?`, [
          Number(schoolId),
          Number(id),
        ]);
        for (let i = 0; i < cleanAuthorIds.length; i++) {
          await conn.query(
            `INSERT INTO lib_book_authors (school_id, book_id, author_id, author_role)
             VALUES (?, ?, ?, ?)`,
            [Number(schoolId), Number(id), cleanAuthorIds[i], i === 0 ? 'PRIMARY' : 'CO_AUTHOR']
          );
        }
      }

      if (cleanTagIds !== null) {
        await conn.query(`DELETE FROM lib_book_tags WHERE school_id = ? AND book_id = ?`, [
          Number(schoolId),
          Number(id),
        ]);
        for (const tagId of cleanTagIds) {
          await conn.query(
            `INSERT INTO lib_book_tags (school_id, book_id, tag_id) VALUES (?, ?, ?)`,
            [Number(schoolId), Number(id), tagId]
          );
        }
      }

      await conn.commit();
      return true;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async deleteBook(schoolId, id, scopedBranchId = null) {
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
        `SELECT id FROM lib_books WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql} LIMIT 1 FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      // Lock all copies of this book before checking dependencies
      await conn.query(
        `SELECT id FROM lib_book_copies WHERE book_id = ? AND school_id = ? AND status != 4 FOR UPDATE`,
        [Number(id), Number(schoolId)]
      );

      const [[deps]] = await conn.query(
        `SELECT
          (SELECT COUNT(*) FROM lib_book_copies WHERE book_id = ? AND school_id = ? AND status != 4 AND availability_status IN ('ISSUED', 'RESERVED_HOLD')) AS busy_copies,
          (SELECT COUNT(*) FROM lib_circulations WHERE book_id = ? AND school_id = ? AND status != 4 AND loan_status IN ('ISSUED', 'OVERDUE')) AS active_loans,
          (SELECT COUNT(*) FROM lib_reservations WHERE book_id = ? AND school_id = ? AND status != 4 AND reservation_status IN ('QUEUED', 'READY_FOR_PICKUP')) AS active_reservations`,
        [Number(id), Number(schoolId), Number(id), Number(schoolId), Number(id), Number(schoolId)]
      );

      const blockers = [];
      if (Number(deps?.busy_copies || 0) > 0) blockers.push(`${deps.busy_copies} issued/held copy/copies`);
      if (Number(deps?.active_loans || 0) > 0) blockers.push(`${deps.active_loans} active loan(s)`);
      if (Number(deps?.active_reservations || 0) > 0) blockers.push(`${deps.active_reservations} active reservation(s)`);
      if (blockers.length > 0) {
        throw createBadRequestError(
          `Cannot delete this book while it still has ${blockers.join(' and ')}. Please return or cancel them first.`
        );
      }

      await conn.query(
        `UPDATE lib_book_copies SET status = 4 WHERE book_id = ? AND school_id = ? AND status != 4 AND availability_status NOT IN ('ISSUED', 'RESERVED_HOLD')`,
        [Number(id), Number(schoolId)]
      );
      const [result] = await conn.query(
        `UPDATE lib_books SET status = 4 WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}`,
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
  // 6. PHYSICAL COPIES / ACCESSION REGISTER (lib_book_copies)
  // =========================================================
  static async getBookCopies(
    schoolId,
    {
      branchId = null,
      libraryId = null,
      rackShelfId = null,
      bookId = null,
      availabilityStatus = null,
      issuableOnly = false,
      search = null,
      page = null,
      limit = null,
    } = {}
  ) {
    const whereParts = ['bc.school_id = ?', 'bc.status != 4', 'bk.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('bc.branch_id = ?');
      whereParams.push(Number(branchId));
    }
    if (libraryId) {
      whereParts.push('bc.library_id = ?');
      whereParams.push(Number(libraryId));
    }
    if (rackShelfId) {
      whereParts.push('bc.rack_shelf_id = ?');
      whereParams.push(Number(rackShelfId));
    }
    if (bookId) {
      whereParts.push('bc.book_id = ?');
      whereParams.push(Number(bookId));
    }
    if (issuableOnly) {
      whereParts.push(
        "bc.status = 1 AND bc.is_reference_only = 0 AND bc.availability_status IN ('AVAILABLE', 'RESERVED_HOLD')"
      );
    } else if (availabilityStatus) {
      whereParts.push('bc.availability_status = ?');
      whereParams.push(String(availabilityStatus));
    }
    if (search && String(search).trim()) {
      const q = `%${escapeLike(String(search).trim())}%`;
      whereParts.push(
        "(bc.accession_no LIKE ? ESCAPE '\\\\' OR bc.barcode_code LIKE ? ESCAPE '\\\\' OR bk.title LIKE ? ESCAPE '\\\\' OR COALESCE(bk.isbn_13, '') LIKE ? ESCAPE '\\\\' OR COALESCE(rs.rack_code, '') LIKE ? ESCAPE '\\\\' OR COALESCE(rs.shelf_label, '') LIKE ? ESCAPE '\\\\')"
      );
      whereParams.push(q, q, q, q, q, q);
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
         FROM lib_book_copies bc
         INNER JOIN lib_books bk ON bc.book_id = bk.id AND bk.school_id = bc.school_id
         INNER JOIN lib_categories c ON bk.category_id = c.id AND c.school_id = bc.school_id AND c.status != 4
         INNER JOIN lib_libraries l ON bc.library_id = l.id AND l.school_id = bc.school_id AND l.status != 4
         LEFT JOIN lib_racks_shelves rs ON bc.rack_shelf_id = rs.id AND rs.school_id = bc.school_id AND rs.status != 4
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

    const [rows] = await pool.query(
      `SELECT bc.*,
              bc.purchase_price AS cost_price,
              bc.is_reference_only AS is_reference_copy,
              bk.title AS book_title, bk.isbn_13,
              c.category_name,
              l.library_name, l.library_code,
              rs.rack_code, rs.shelf_label AS shelf_code,
              bm.branch_name
       FROM lib_book_copies bc
       INNER JOIN lib_books bk ON bc.book_id = bk.id AND bk.school_id = bc.school_id
       INNER JOIN lib_categories c ON bk.category_id = c.id AND c.school_id = bc.school_id AND c.status != 4
       INNER JOIN lib_libraries l ON bc.library_id = l.id AND l.school_id = bc.school_id AND l.status != 4
       LEFT JOIN lib_racks_shelves rs ON bc.rack_shelf_id = rs.id AND rs.school_id = bc.school_id AND rs.status != 4
       LEFT JOIN branch_master bm ON bc.branch_id = bm.id AND bm.school_id = bc.school_id AND bm.status != 4
       WHERE ${whereSql}
       ORDER BY bc.id DESC${limitSql}`,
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

  static async getBookCopyById(schoolId, id, scopedBranchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (scopedBranchId) {
      branchSql = ' AND bc.branch_id = ?';
      params.push(Number(scopedBranchId));
    }

    const [[copy]] = await pool.query(
      `SELECT bc.*,
              bk.title AS book_title, bk.subtitle AS book_subtitle, bk.isbn_13, bk.edition,
              bk.ddc_call_number, bk.replacement_price,
              cat.category_name,
              pub.publisher_name,
              l.library_name, l.library_code,
              rs.rack_code, rs.shelf_label,
              b.branch_name,
              (SELECT GROUP_CONCAT(DISTINCT a.author_name ORDER BY ba.id SEPARATOR ', ')
               FROM lib_book_authors ba
               INNER JOIN lib_authors a ON ba.author_id = a.id AND a.status != 4
               WHERE ba.book_id = bk.id AND ba.school_id = bk.school_id) AS authors_list
       FROM lib_book_copies bc
       INNER JOIN lib_books bk ON bc.book_id = bk.id AND bk.status != 4
       LEFT JOIN lib_categories cat ON bk.category_id = cat.id
       LEFT JOIN lib_publishers pub ON bk.publisher_id = pub.id
       LEFT JOIN lib_libraries l ON bc.library_id = l.id
       LEFT JOIN lib_racks_shelves rs ON bc.rack_shelf_id = rs.id
       LEFT JOIN branch_master b ON bc.branch_id = b.id
       WHERE bc.id = ? AND bc.school_id = ? AND bc.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );
    if (!copy) return null;

    const [[circulations], [fines]] = await Promise.all([
      pool.query(
        `SELECT c.id, c.loan_no, c.issued_at, c.due_date, c.returned_at, c.return_condition, c.loan_status,
                CASE
                  WHEN c.loan_status = 'ISSUED' AND c.due_date < CURDATE() THEN 'OVERDUE'
                  ELSE c.loan_status
                END AS effective_loan_status,
                m.id AS member_id, m.library_card_no, m.member_type,
                NULLIF(TRIM(CASE
                  WHEN m.member_type = 'STUDENT' THEN CONCAT_WS(' ', s.first_name, s.last_name)
                  WHEN m.member_type = 'TEACHER' THEN CONCAT_WS(' ', t.first_name, t.last_name)
                  ELSE CONCAT_WS(' ', u.first_name, u.last_name)
                END), '') AS member_name
         FROM lib_circulations c
         INNER JOIN lib_members m ON c.member_id = m.id
         LEFT JOIN student_master s ON m.member_type = 'STUDENT' AND m.student_id = s.id
         LEFT JOIN teacher_master t ON m.member_type = 'TEACHER' AND m.teacher_id = t.id
         LEFT JOIN user_master u ON m.member_type = 'STAFF' AND m.user_id = u.id
         WHERE c.school_id = ? AND c.copy_id = ? AND c.status != 4
         ORDER BY c.issued_at DESC, c.id DESC`,
        [Number(schoolId), Number(copy.id)]
      ),
      pool.query(
        `SELECT f.id, f.fine_no, f.fine_type, f.assessed_amount, f.paid_amount, f.waived_amount,
                f.balance_amount, f.fine_status, f.created_at,
                m.library_card_no,
                NULLIF(TRIM(CASE
                  WHEN m.member_type = 'STUDENT' THEN CONCAT_WS(' ', s.first_name, s.last_name)
                  WHEN m.member_type = 'TEACHER' THEN CONCAT_WS(' ', t.first_name, t.last_name)
                  ELSE CONCAT_WS(' ', u.first_name, u.last_name)
                END), '') AS member_name
         FROM lib_fines f
         INNER JOIN lib_circulations c ON f.circulation_id = c.id
         INNER JOIN lib_members m ON f.member_id = m.id
         LEFT JOIN student_master s ON m.member_type = 'STUDENT' AND m.student_id = s.id
         LEFT JOIN teacher_master t ON m.member_type = 'TEACHER' AND m.teacher_id = t.id
         LEFT JOIN user_master u ON m.member_type = 'STAFF' AND m.user_id = u.id
         WHERE f.school_id = ? AND c.copy_id = ? AND f.status != 4
         ORDER BY f.id DESC`,
        [Number(schoolId), Number(copy.id)]
      ),
    ]);

    return {
      ...copy,
      circulations,
      fines,
    };
  }

  static async createBookCopy(schoolId, data) {
    const bookId = Number(data.book_id);
    if (!Number.isInteger(bookId) || bookId <= 0) {
      throw createBadRequestError('A valid Book Title is required.');
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const branchId = await requireValidBranchForSchool(conn, schoolId, data.branch_id);

      const [[book]] = await conn.query(
        `SELECT id, branch_id, replacement_price FROM lib_books WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
        [bookId, Number(schoolId), branchId]
      );
      if (!book) {
        throw createBadRequestError('Selected Book Title was not found in the active branch.');
      }

      const rawPrice = data.purchase_price ?? data.cost_price;
      const effectivePrice =
        rawPrice !== undefined && rawPrice !== null && rawPrice !== ''
          ? rawPrice
          : Number(book.replacement_price || 0);

      const { copies, allocatedReservations } = await insertPhysicalCopiesBatch(conn, {
        schoolId,
        branchId,
        bookId,
        libraryId: data.library_id,
        rackShelfId: data.rack_shelf_id,
        quantity: data.quantity ?? 1,
        copyCondition: data.copy_condition || 'NEW',
        purchasePrice: effectivePrice,
        isReferenceOnly: data.is_reference_only ?? data.is_reference_copy ?? 0,
        acquiredDate: data.acquired_date || data.accession_date || null,
        rawAccessionStart: data.accession_no || '',
        rawBarcodeStart: data.barcode_code || '',
        acquisitionItemId: data.acquisition_item_id || null,
        rfidEpc: data.rfid_epc || null,
        allocateReservations: true,
      });

      await conn.commit();
      const first = copies[0] || {};
      return {
        id: first.id,
        accession_no: first.accession_no,
        availability_status: first.availability_status,
        copies_created: copies.length,
        copies,
        allocated_reservation: allocatedReservations[0] || null,
        allocated_reservations_count: allocatedReservations.length,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async updateBookCopy(schoolId, id, data, scopedBranchId = null) {
    const LibraryCirculationModel = require('./libraryCirculation.model');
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
        `SELECT id, book_id, library_id, rack_shelf_id, branch_id, accession_no, rfid_epc,
                availability_status, copy_condition, is_reference_only, purchase_price, status
         FROM lib_book_copies
         WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return { updated: false, allocated_reservation: null };
      }

      let nextLibraryId = Number(existing.library_id);
      if (data.library_id !== undefined && data.library_id !== null && data.library_id !== '') {
        const parsedLibId = Number(data.library_id);
        if (typeof data.library_id === 'boolean' || !Number.isInteger(parsedLibId) || parsedLibId <= 0) {
          throw createBadRequestError('Selected Campus Library is invalid.');
        }
        nextLibraryId = parsedLibId;
      }
      const [[validLib]] = await conn.query(
        `SELECT id FROM lib_libraries WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
        [nextLibraryId, Number(schoolId), Number(existing.branch_id)]
      );
      if (!validLib) {
        throw createBadRequestError('Selected Campus Library does not belong to this branch.');
      }

      let nextRackId = existing.rack_shelf_id || null;
      if (data.rack_shelf_id !== undefined) {
        if (data.rack_shelf_id === null || data.rack_shelf_id === '') {
          nextRackId = null;
        } else {
          const parsedRackId = Number(data.rack_shelf_id);
          if (typeof data.rack_shelf_id === 'boolean' || !Number.isInteger(parsedRackId) || parsedRackId <= 0) {
            throw createBadRequestError('Selected Rack/Shelf is invalid.');
          }
          const [[validRack]] = await conn.query(
            `SELECT id FROM lib_racks_shelves WHERE id = ? AND school_id = ? AND branch_id = ? AND library_id = ? AND status != 4 LIMIT 1`,
            [parsedRackId, Number(schoolId), Number(existing.branch_id), nextLibraryId]
          );
          if (!validRack) {
            throw createBadRequestError('Selected Rack/Shelf does not belong to the chosen Campus Library.');
          }
          nextRackId = parsedRackId;
        }
      } else if (nextLibraryId !== Number(existing.library_id)) {
        nextRackId = null;
      }

      const nextCond = String(data.copy_condition || existing.copy_condition || 'GOOD').trim().toUpperCase();
      if (!VALID_COPY_CONDITIONS.includes(nextCond)) {
        throw createBadRequestError(`Invalid copy condition "${nextCond}".`);
      }

      const nextAvailability = String(data.availability_status || existing.availability_status || 'AVAILABLE').trim().toUpperCase();
      if (!VALID_AVAILABILITY_STATUSES.includes(nextAvailability)) {
        throw createBadRequestError(`Invalid availability status "${nextAvailability}".`);
      }
      if (existing.availability_status === 'ISSUED' && nextAvailability !== 'ISSUED') {
        throw createBadRequestError('Cannot manually change status of an issued copy. Please return the loan in Circulation first.');
      }
      if (existing.availability_status !== 'ISSUED' && nextAvailability === 'ISSUED') {
        throw createBadRequestError('Cannot manually set a copy to ISSUED. Please issue it via Circulation.');
      }
      if (existing.availability_status === 'RESERVED_HOLD' && nextAvailability !== 'RESERVED_HOLD') {
        throw createBadRequestError('Cannot manually change status of a reserved hold copy. Please cancel or fulfill the reservation first.');
      }
      if (existing.availability_status !== 'RESERVED_HOLD' && nextAvailability === 'RESERVED_HOLD') {
        throw createBadRequestError('Cannot manually set a copy to RESERVED_HOLD. Holds are managed exclusively through Reservations.');
      }

      const rawRef = data.is_reference_only ?? data.is_reference_copy;
      const nextIsRef =
        rawRef === undefined
          ? Number(existing.is_reference_only || 0)
          : Number(rawRef) === 1 || rawRef === true || rawRef === 'true'
          ? 1
          : 0;
      const nextPrice =
        data.purchase_price !== undefined || data.cost_price !== undefined
          ? parseNonNegativeDecimal(
              data.purchase_price ?? data.cost_price,
              Number(existing.purchase_price || 0),
              'Cost / Price'
            )
          : Number(existing.purchase_price || 0);
      const nextStatus = parseAllowedStatus(data.status, Number(existing.status || 1));

      // Protect active ISSUED and RESERVED_HOLD copies from structural/status mutations that break active loans or pickup holds
      const isHeldOrIssued = ['ISSUED', 'RESERVED_HOLD'].includes(existing.availability_status);
      if (isHeldOrIssued) {
        if (nextLibraryId !== Number(existing.library_id)) {
          throw createBadRequestError(
            `Cannot move this copy to another Campus Library while its status is ${existing.availability_status}.`
          );
        }
        if (nextIsRef === 1 && Number(existing.is_reference_only || 0) === 0) {
          throw createBadRequestError(
            `Cannot mark this copy as Reference Only while its status is ${existing.availability_status}.`
          );
        }
        if (nextStatus !== 1) {
          throw createBadRequestError(
            `Cannot mark this copy as Inactive while its status is ${existing.availability_status}.`
          );
        }
      }

      // Preserve existing rfid_epc when omitted in partial updates
      let nextRfid = existing.rfid_epc || null;
      if (data.rfid_epc !== undefined) {
        const trimmedRfid = data.rfid_epc ? String(data.rfid_epc).trim() : '';
        if (trimmedRfid.length > 100) {
          throw createBadRequestError('RFID EPC must be 100 characters or fewer.');
        }
        nextRfid = trimmedRfid || null;
        if (nextRfid && nextRfid !== existing.rfid_epc) {
          const [[dupRfid]] = await conn.query(
            `SELECT id FROM lib_book_copies WHERE school_id = ? AND rfid_epc = ? AND id != ? AND status != 4 LIMIT 1`,
            [Number(schoolId), nextRfid, Number(id)]
          );
          if (dupRfid) {
            throw createBadRequestError(`RFID EPC "${nextRfid}" is already assigned to another physical copy.`);
          }
        }
      }

      const updParams = [
        nextLibraryId,
        nextRackId,
        nextRfid,
        nextCond,
        nextAvailability,
        nextIsRef,
        nextPrice,
        nextStatus,
        Number(id),
        Number(schoolId),
      ];
      if (scopedBranchId) updParams.push(Number(scopedBranchId));

      const [result] = await conn.query(
        `UPDATE lib_book_copies
         SET library_id = ?,
             rack_shelf_id = ?,
             rfid_epc = ?,
             copy_condition = ?,
             availability_status = ?,
             is_reference_only = ?,
             purchase_price = ?,
             status = ?
         WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}`,
        updParams
      );

      let allocatedReservation = null;
      if (
        result.affectedRows > 0 &&
        nextStatus === 1 &&
        nextAvailability === 'AVAILABLE' &&
        nextIsRef === 0
      ) {
        const alloc = await LibraryCirculationModel.allocateCopyToNextQueuedReservation(
          conn,
          schoolId,
          {
            id: existing.id,
            book_id: existing.book_id,
            library_id: nextLibraryId,
            branch_id: Number(existing.branch_id),
            accession_no: existing.accession_no,
            availability_status: 'AVAILABLE',
            is_reference_only: 0,
          }
        );
        if (alloc?.allocated) {
          allocatedReservation = alloc;
        }
      }

      await conn.commit();
      return {
        updated: result.affectedRows > 0,
        allocated_reservation: allocatedReservation,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async deleteBookCopy(schoolId, id, scopedBranchId = null) {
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
        `SELECT id, availability_status, accession_no
         FROM lib_book_copies
         WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}
         FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      if (['ISSUED', 'RESERVED_HOLD'].includes(existing.availability_status)) {
        throw createBadRequestError(
          `Cannot delete copy "${existing.accession_no}" while its status is ${existing.availability_status}. Please return or release it first.`
        );
      }

      const [[deps]] = await conn.query(
        `SELECT
          (SELECT COUNT(*) FROM lib_active_loans WHERE copy_id = ? AND school_id = ?) AS active_loan_lock,
          (SELECT COUNT(*) FROM lib_circulations WHERE copy_id = ? AND school_id = ? AND status != 4 AND loan_status IN ('ISSUED', 'OVERDUE')) AS open_loans,
          (SELECT COUNT(*) FROM lib_reservations WHERE assigned_copy_id = ? AND school_id = ? AND status != 4 AND reservation_status = 'READY_FOR_PICKUP') AS active_holds`,
        [Number(id), Number(schoolId), Number(id), Number(schoolId), Number(id), Number(schoolId)]
      );
      if (Number(deps?.active_loan_lock || 0) > 0 || Number(deps?.open_loans || 0) > 0) {
        throw createBadRequestError(
          `Cannot delete copy "${existing.accession_no}" because it has an active circulation loan.`
        );
      }
      if (Number(deps?.active_holds || 0) > 0) {
        throw createBadRequestError(
          `Cannot delete copy "${existing.accession_no}" because it is assigned to an active pickup reservation.`
        );
      }

      const [result] = await conn.query(
        `UPDATE lib_book_copies
         SET status = 4
         WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}
           AND availability_status NOT IN ('ISSUED', 'RESERVED_HOLD')`,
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
}

LibraryCatalogModel.insertPhysicalCopiesBatch = insertPhysicalCopiesBatch;

module.exports = LibraryCatalogModel;
