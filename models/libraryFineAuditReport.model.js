const { pool } = require('../config/db.config');
const LibrarySettingModel = require('./librarySetting.model');
const { parsePagination, buildPagination } = require('../utils/pagination.util');

const VALID_FINE_TYPES = ['OVERDUE', 'DAMAGE', 'LOST_BOOK'];
const VALID_FINE_STATUSES = ['UNPAID', 'PARTIAL', 'PAID', 'WAIVED'];
const VALID_AUDIT_STATUSES = ['IN_PROGRESS', 'PENDING_APPROVAL', 'COMPLETED', 'CANCELLED'];

const createHttpError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

const escapeLike = (str) => String(str || '').replace(/[\\%_]/g, '\\$&');

const getLocalTodayDateStr = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

const parseStrictDateOrDefault = (rawVal, fallback, label = 'Date') => {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallback;
  const s = String(rawVal).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw createHttpError(`${label} must be in YYYY-MM-DD format.`);
  }
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    throw createHttpError(`${label} is not a valid calendar date.`);
  }
  return s;
};

const parsePositiveAmount = (rawVal, label = 'Amount') => {
  if (typeof rawVal === 'boolean' || rawVal === null || rawVal === undefined || rawVal === '') {
    throw createHttpError(`${label} must be a positive number.`);
  }
  const str = String(rawVal).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(str)) {
    throw createHttpError(`${label} must be a valid positive number (up to 2 decimal places).`);
  }
  const num = Number(str);
  if (!Number.isFinite(num) || num <= 0 || num > 9999999999.99) {
    throw createHttpError(`${label} must be greater than zero.`);
  }
  return Number(num.toFixed(2));
};

class LibraryFineAuditReportModel {
  // =========================================================
  // 1. FINES & WAIVERS (lib_fines)
  // =========================================================
  static async getFines(
    schoolId,
    {
      branchId = null,
      memberId = null,
      fineStatus = null,
      fineType = null,
      search = '',
      page = null,
      limit = null,
    } = {}
  ) {
    const whereParts = ['f.school_id = ?', 'f.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('f.branch_id = ?');
      whereParams.push(Number(branchId));
    }
    if (memberId) {
      whereParts.push('f.member_id = ?');
      whereParams.push(Number(memberId));
    }
    if (fineStatus) {
      const cleanStatus = String(fineStatus).trim().toUpperCase();
      if (VALID_FINE_STATUSES.includes(cleanStatus)) {
        whereParts.push('f.fine_status = ?');
        whereParams.push(cleanStatus);
      }
    }
    if (fineType) {
      const cleanType = String(fineType).trim().toUpperCase();
      if (VALID_FINE_TYPES.includes(cleanType)) {
        whereParts.push('f.fine_type = ?');
        whereParams.push(cleanType);
      }
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const like = `%${escapeLike(cleanSearch)}%`;
      whereParts.push(
        `(f.fine_no LIKE ? ESCAPE '\\\\' OR COALESCE(c.loan_no, '') LIKE ? ESCAPE '\\\\' OR COALESCE(bc.accession_no, '') LIKE ? ESCAPE '\\\\' OR COALESCE(bk.title, '') LIKE ? ESCAPE '\\\\' OR m.library_card_no LIKE ? ESCAPE '\\\\' OR COALESCE(fi.invoice_no, '') LIKE ? ESCAPE '\\\\' OR CONCAT_WS(' ', sm.first_name, sm.last_name) LIKE ? ESCAPE '\\\\' OR CONCAT_WS(' ', tm.first_name, tm.last_name) LIKE ? ESCAPE '\\\\' OR CONCAT_WS(' ', um.first_name, um.last_name) LIKE ? ESCAPE '\\\\')`
      );
      whereParams.push(like, like, like, like, like, like, like, like, like);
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
         FROM lib_fines f
         LEFT JOIN lib_circulations c ON f.circulation_id = c.id
         LEFT JOIN lib_book_copies bc ON c.copy_id = bc.id
         LEFT JOIN lib_books bk ON bc.book_id = bk.id
         INNER JOIN lib_members m ON f.member_id = m.id
         LEFT JOIN student_master sm ON m.student_id = sm.id
         LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
         LEFT JOIN user_master um ON m.user_id = um.id
         LEFT JOIN fee_invoices fi ON f.fee_invoice_id = fi.id AND fi.status != '4'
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
      `SELECT f.*,
              f.assessed_amount AS fine_amount,
              b.branch_name,
              c.loan_no AS circulation_no, c.issued_at AS issue_date, c.due_date, c.returned_at AS return_date,
              c.return_condition, c.loan_status, c.remarks AS circulation_remarks,
              bc.accession_no, bc.barcode_code,
              bk.id AS book_id, bk.title AS book_title,
              m.library_card_no, m.member_type,
              NULLIF(TRIM(CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT_WS(' ', sm.first_name, sm.last_name)
                WHEN m.member_type = 'TEACHER' THEN CONCAT_WS(' ', tm.first_name, tm.last_name)
                ELSE CONCAT_WS(' ', um.first_name, um.last_name)
              END), '') AS member_name,
              fi.invoice_no, fi.title AS invoice_title, fi.status AS invoice_status,
              fi.subtotal AS invoice_subtotal, fi.concession_amount AS invoice_concession_amount,
              fi.total_amount AS invoice_total_amount, fi.paid_amount AS invoice_paid_amount, fi.due_amount AS invoice_due_amount
       FROM lib_fines f
       LEFT JOIN branch_master b ON f.branch_id = b.id AND b.school_id = f.school_id AND b.status != 4
       LEFT JOIN lib_circulations c ON f.circulation_id = c.id
       LEFT JOIN lib_book_copies bc ON c.copy_id = bc.id
       LEFT JOIN lib_books bk ON bc.book_id = bk.id
       INNER JOIN lib_members m ON f.member_id = m.id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       LEFT JOIN fee_invoices fi ON f.fee_invoice_id = fi.id AND fi.status != '4'
       WHERE ${whereSql}
       ORDER BY f.id DESC${limitSql}`,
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

  static async getFineById(schoolId, id, branchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND f.branch_id = ?';
      params.push(Number(branchId));
    }

    const [[row]] = await pool.query(
      `SELECT f.*,
              f.assessed_amount AS fine_amount,
              b.branch_name,
              c.loan_no AS circulation_no, c.issued_at AS issue_date, c.due_date, c.returned_at AS return_date,
              c.return_condition, c.loan_status, c.remarks AS circulation_remarks,
              bc.id AS copy_id, bc.accession_no, bc.barcode_code,
              bk.id AS book_id, bk.title AS book_title,
              m.library_card_no, m.member_type, m.membership_status,
              NULLIF(TRIM(CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT_WS(' ', sm.first_name, sm.last_name)
                WHEN m.member_type = 'TEACHER' THEN CONCAT_WS(' ', tm.first_name, tm.last_name)
                ELSE CONCAT_WS(' ', um.first_name, um.last_name)
              END), '') AS member_name,
              CASE
                WHEN m.member_type = 'STUDENT' THEN sm.admission_number
                WHEN m.member_type = 'TEACHER' THEN tm.email_address
                ELSE um.email
              END AS identifier_info,
              NULLIF(TRIM(CONCAT_WS(' ', wb.first_name, wb.last_name)), '') AS waived_by_name,
              fi.invoice_no, fi.title AS invoice_title, fi.status AS invoice_status,
              fi.subtotal AS invoice_subtotal, fi.concession_amount AS invoice_concession_amount,
              fi.total_amount AS invoice_total_amount, fi.paid_amount AS invoice_paid_amount,
              fi.due_amount AS invoice_due_amount, fi.due_date AS invoice_due_date
       FROM lib_fines f
       LEFT JOIN branch_master b ON f.branch_id = b.id AND b.school_id = f.school_id AND b.status != 4
       LEFT JOIN lib_circulations c ON f.circulation_id = c.id
       LEFT JOIN lib_book_copies bc ON c.copy_id = bc.id
       LEFT JOIN lib_books bk ON bc.book_id = bk.id
       INNER JOIN lib_members m ON f.member_id = m.id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       LEFT JOIN user_master wb ON f.waived_by = wb.id
       LEFT JOIN fee_invoices fi ON f.fee_invoice_id = fi.id AND fi.status != '4'
       WHERE f.id = ? AND f.school_id = ? AND f.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );

    return row || null;
  }

  static async createStudentFineInvoice(
    conn,
    {
      schoolId,
      branchId,
      studentId,
      academicYearId = null,
      fineNo,
      fineType,
      accessionNo = null,
      amount,
      issueDate,
      dueDate = null,
    }
  ) {
    const stuParams = [Number(studentId), Number(schoolId)];
    let stuBranchSql = '';
    if (branchId) {
      stuBranchSql = ' AND branch_id = ?';
      stuParams.push(Number(branchId));
    }
    const [[stuRow]] = await conn.query(
      `SELECT class, section FROM student_master WHERE id = ? AND school_id = ?${stuBranchSql} AND status != 4 LIMIT 1`,
      stuParams
    );
    if (!stuRow?.class) return null;

    let ayId = academicYearId ? Number(academicYearId) : null;
    if (!ayId) {
      const ayParams = [Number(schoolId)];
      let ayBranchSql = '';
      if (branchId) {
        ayBranchSql = ' AND branch_id = ?';
        ayParams.push(Number(branchId));
      }
      const [[ayRow]] = await conn.query(
        `SELECT id FROM academic_year_master WHERE school_id = ? AND status = 1${ayBranchSql} ORDER BY is_current DESC, id DESC LIMIT 1`,
        ayParams
      );
      ayId = ayRow?.id || null;
    }
    if (!ayId) return null;

    const settings = await LibrarySettingModel.getSettings(schoolId, branchId || null, conn);
    let libComp = null;
    if (settings?.default_fine_fee_component_id) {
      const compParams = [Number(settings.default_fine_fee_component_id), Number(schoolId)];
      let compBranchSql = '';
      if (branchId) {
        compBranchSql = ' AND branch_id = ?';
        compParams.push(Number(branchId));
      }
      const [[configuredComp]] = await conn.query(
        `SELECT id, name FROM fee_components WHERE id = ? AND school_id = ? AND status = 1 ${compBranchSql} LIMIT 1`,
        compParams
      );
      libComp = configuredComp || null;
    }
    if (!libComp) {
      const fbParams = [Number(schoolId)];
      let fbBranchSql = '';
      if (branchId) {
        fbBranchSql = ' AND branch_id = ?';
        fbParams.push(Number(branchId));
      }
      const [[fallbackComp]] = await conn.query(
        `SELECT id, name
         FROM fee_components
         WHERE school_id = ? AND status = 1 ${fbBranchSql}
           AND (UPPER(code) = 'LF' OR LOWER(name) LIKE '%library%')
         ORDER BY id ASC
         LIMIT 1`,
        fbParams
      );
      libComp = fallbackComp || null;
    }

    const fineTypeLabel =
      fineType === 'OVERDUE'
        ? 'Overdue Fine'
        : fineType === 'LOST_BOOK'
        ? 'Lost Book Fine'
        : 'Damage Fine';
    const suffix = accessionNo ? ` (${accessionNo})` : '';
    const invTitle = `Library ${fineTypeLabel}${suffix}`.slice(0, 150);
    const componentName = (
      libComp?.name ? `${libComp.name} - ${fineTypeLabel}${suffix}` : invTitle
    ).slice(0, 150);

    const invNo = `INV-LIB-${fineNo}`;
    const finalDueDate = dueDate || issueDate;

    const [invRes] = await conn.query(
      `INSERT INTO fee_invoices
        (invoice_no, school_id, branch_id, student_id, class_id, section_id, academic_year_id, title,
         subtotal, concession_amount, late_fee_amount, total_amount, paid_amount, due_amount,
         issue_date, due_date, status, allow_partial_payment)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 0, ?, ?, ?, 'Unpaid', 1)`,
      [
        invNo,
        Number(schoolId),
        branchId ? Number(branchId) : null,
        Number(studentId),
        stuRow.class,
        stuRow.section || null,
        ayId,
        invTitle,
        amount,
        amount,
        amount,
        issueDate,
        finalDueDate,
      ]
    );
    const feeInvoiceId = invRes.insertId;

    await conn.query(
      `INSERT INTO fee_invoice_items (branch_id, invoice_id, fee_component_id, component_name, amount)
       VALUES (?, ?, ?, ?, ?)`,
      [branchId ? Number(branchId) : null, feeInvoiceId, libComp?.id || null, componentName, amount]
    );

    return feeInvoiceId;
  }

  static async createManualFine(schoolId, data, scopedBranchId = null) {
    if (typeof data.member_id === 'boolean') {
      throw createHttpError('Please select a valid library member.');
    }
    const memberId = Number(data.member_id);
    if (!Number.isInteger(memberId) || memberId <= 0) {
      throw createHttpError('Please select a valid library member.');
    }

    const fineType = String(data.fine_type || '').trim().toUpperCase();
    if (!VALID_FINE_TYPES.includes(fineType)) {
      throw createHttpError('Please select a valid fine type.');
    }

    const amount = parsePositiveAmount(data.amount, 'Fine amount');
    const todayStr = getLocalTodayDateStr();
    const dueDate = parseStrictDateOrDefault(data.due_date, todayStr, 'Due date');
    const remarks = data.remarks ? String(data.remarks).trim().slice(0, 255) : null;

    let circulationId = null;
    if (
      data.circulation_id !== undefined &&
      data.circulation_id !== null &&
      String(data.circulation_id).trim() !== ''
    ) {
      if (typeof data.circulation_id === 'boolean') {
        throw createHttpError('Please select a valid book loan.');
      }
      const parsedCircId = Number(data.circulation_id);
      if (!Number.isInteger(parsedCircId) || parsedCircId <= 0) {
        throw createHttpError('Please select a valid book loan.');
      }
      circulationId = parsedCircId;
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const memParams = [memberId, Number(schoolId)];
      let memBranchSql = '';
      if (scopedBranchId) {
        memBranchSql = ' AND branch_id = ?';
        memParams.push(Number(scopedBranchId));
      }

      const [[member]] = await conn.query(
        `SELECT id, branch_id, member_type, student_id
         FROM lib_members
         WHERE id = ? AND school_id = ? AND status != 4 ${memBranchSql}
         LIMIT 1`,
        memParams
      );
      if (!member) {
        throw createHttpError('Library member not found in your branch scope.', 404);
      }

      const branchId = Number(member.branch_id);

      let linkedLoan = null;
      let overdueDays = 0;
      if (circulationId) {
        const [[loanRow]] = await conn.query(
          `SELECT c.id, c.academic_year_id,
                  DATE_FORMAT(c.due_date, '%Y-%m-%d') AS due_date_str,
                  DATE_FORMAT(c.returned_at, '%Y-%m-%d') AS returned_date_str,
                  bc.accession_no
           FROM lib_circulations c
           LEFT JOIN lib_book_copies bc ON c.copy_id = bc.id
           WHERE c.id = ? AND c.school_id = ? AND c.branch_id = ? AND c.member_id = ? AND c.status != 4
           LIMIT 1 FOR UPDATE`,
          [circulationId, Number(schoolId), branchId, member.id]
        );
        if (!loanRow) {
          throw createHttpError('Selected book loan was not found for this library member.', 404);
        }
        const [[dupFine]] = await conn.query(
          `SELECT id, fine_no
           FROM lib_fines
           WHERE school_id = ? AND circulation_id = ? AND fine_type = ? AND status != 4
           LIMIT 1`,
          [Number(schoolId), circulationId, fineType]
        );
        if (dupFine) {
          throw createHttpError(
            `A ${fineType.replace(/_/g, ' ').toLowerCase()} fine (${dupFine.fine_no}) has already been assessed for this book loan.`
          );
        }
        linkedLoan = loanRow;
        if (fineType === 'OVERDUE' && loanRow.due_date_str) {
          const refDateStr = loanRow.returned_date_str || todayStr;
          const dueDt = new Date(`${loanRow.due_date_str}T00:00:00Z`);
          const refDt = new Date(`${refDateStr}T00:00:00Z`);
          const diff = Math.floor((refDt - dueDt) / (1000 * 60 * 60 * 24));
          overdueDays = diff > 0 ? diff : 0;
        }
      }

      const settings = await LibrarySettingModel.getSettings(schoolId, branchId, conn);
      const fineNo = await LibrarySettingModel.generateVoucherNumber(
        schoolId,
        'lib_fines',
        'fine_no',
        'fine_prefix',
        'FINE',
        conn,
        branchId
      );

      let feeInvoiceId = null;
      const shouldAutoInvoice = Number(settings?.auto_create_student_fee_invoice ?? 1) === 1;
      if (shouldAutoInvoice && member.member_type === 'STUDENT' && member.student_id) {
        feeInvoiceId = await this.createStudentFineInvoice(conn, {
          schoolId,
          branchId,
          studentId: member.student_id,
          academicYearId: linkedLoan?.academic_year_id || null,
          fineNo,
          fineType,
          accessionNo: linkedLoan?.accession_no || null,
          amount,
          issueDate: todayStr,
          dueDate,
        });
      }

      const [fRes] = await conn.query(
        `INSERT INTO lib_fines
          (school_id, branch_id, fine_no, circulation_id, member_id, fine_type,
           overdue_days, assessed_amount, waived_amount, paid_amount, fine_status,
           fee_invoice_id, remarks, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'UNPAID', ?, ?, 1)`,
        [
          Number(schoolId),
          branchId,
          fineNo,
          circulationId,
          member.id,
          fineType,
          overdueDays,
          amount,
          feeInvoiceId,
          remarks,
        ]
      );

      await conn.commit();
      return {
        id: fRes.insertId,
        fine_no: fineNo,
        fee_invoice_id: feeInvoiceId,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async settleOrWaiveFine(schoolId, fineId, data, scopedBranchId = null) {
    const parsedSchoolId = Number(schoolId);
    const parsedFineId = Number(fineId);
    const action = String(data.action || '').trim().toUpperCase();
    if (!['PAY', 'WAIVE'].includes(action)) {
      throw createHttpError('Action must be PAY or WAIVE.');
    }

    const hasExplicitAmount =
      data.amount !== undefined && data.amount !== null && String(data.amount).trim() !== '';
    const requestedAmount = hasExplicitAmount
      ? parsePositiveAmount(data.amount, action === 'WAIVE' ? 'Waiver amount' : 'Payment amount')
      : null;

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const findParams = [parsedFineId, parsedSchoolId];
      let branchSql = '';
      if (scopedBranchId) {
        branchSql = ' AND branch_id = ?';
        findParams.push(Number(scopedBranchId));
      }

      // Pre-read fee_invoice_id without lock so we acquire fee_invoices FOR UPDATE BEFORE lib_fines FOR UPDATE,
      // matching AdminFeesModel.recordPayment lock order and preventing cross-module deadlocks.
      const [[fineHint]] = await conn.query(
        `SELECT fee_invoice_id FROM lib_fines WHERE id = ? AND school_id = ? AND status != 4 ${branchSql}`,
        findParams
      );
      if (!fineHint) {
        throw createHttpError('Library fine record not found.', 404);
      }

      let linkedInvoice = null;
      if (fineHint.fee_invoice_id) {
        const [[inv]] = await conn.query(
          `SELECT id, branch_id, student_id, subtotal, concession_amount, total_amount, paid_amount, due_amount, status
           FROM fee_invoices
           WHERE id = ? AND school_id = ? AND status != '4'
           FOR UPDATE`,
          [Number(fineHint.fee_invoice_id), parsedSchoolId]
        );
        if (inv) {
          linkedInvoice = inv;
        }
      }

      const [[fine]] = await conn.query(
        `SELECT * FROM lib_fines WHERE id = ? AND school_id = ? AND status != 4 ${branchSql} FOR UPDATE`,
        findParams
      );
      if (!fine) {
        throw createHttpError('Library fine record not found.', 404);
      }
      if (['PAID', 'WAIVED'].includes(fine.fine_status)) {
        throw createHttpError(`This fine is already ${fine.fine_status}.`);
      }

      // If fee_invoice_id changed concurrently after pre-read, lock the current active invoice
      if (fine.fee_invoice_id && (!linkedInvoice || Number(linkedInvoice.id) !== Number(fine.fee_invoice_id))) {
        const [[inv]] = await conn.query(
          `SELECT id, branch_id, student_id, subtotal, concession_amount, total_amount, paid_amount, due_amount, status
           FROM fee_invoices
           WHERE id = ? AND school_id = ? AND status != '4'
           FOR UPDATE`,
          [Number(fine.fee_invoice_id), parsedSchoolId]
        );
        linkedInvoice = inv || null;
      }

      if (linkedInvoice && linkedInvoice.status === 'Pending Verification') {
        throw createHttpError(
          'A fee payment for this linked invoice is currently Pending Verification. Please verify or reject it in Fees before updating this fine.'
        );
      }

      if (action === 'PAY' && linkedInvoice) {
        throw createHttpError(
          'Student library fines are linked to a Fee Invoice and must be collected from the Fees Management module.'
        );
      }

      const assessed = Number(Number(fine.assessed_amount || 0).toFixed(2));
      const paidSoFar = Number(Number(fine.paid_amount || 0).toFixed(2));
      const waivedSoFar = Number(Number(fine.waived_amount || 0).toFixed(2));
      const remaining = Number((assessed - paidSoFar - waivedSoFar).toFixed(2));
      if (remaining <= 0) {
        throw createHttpError('This fine has no remaining balance.');
      }

      const deltaAmt = requestedAmount !== null ? requestedAmount : remaining;
      if (deltaAmt > remaining + 0.001) {
        throw createHttpError(
          `Entered amount (₹${deltaAmt.toFixed(2)}) exceeds the remaining fine balance (₹${remaining.toFixed(2)}).`
        );
      }

      const actorUserId = data.user_id ? Number(data.user_id) : null;

      if (action === 'WAIVE') {
        const newWaived = Number((waivedSoFar + deltaAmt).toFixed(2));
        const newBalance = Number((assessed - paidSoFar - newWaived).toFixed(2));
        const newStatus = newBalance <= 0 ? 'WAIVED' : 'PARTIAL';
        const waiverReason = String(data.waiver_reason || data.remarks || '')
          .trim()
          .slice(0, 255) || 'Approved library fine waiver';

        await conn.query(
          `UPDATE lib_fines
           SET waived_amount = ?,
               fine_status = ?,
               waived_by = ?,
               waiver_reason = ?,
               fee_invoice_id = CASE WHEN ? THEN fee_invoice_id ELSE NULL END
           WHERE id = ? AND school_id = ? AND status != 4`,
          [newWaived, newStatus, actorUserId, waiverReason, linkedInvoice ? 1 : 0, fine.id, parsedSchoolId]
        );

        if (linkedInvoice) {
          const invSubtotal = Number(Number(linkedInvoice.subtotal || 0).toFixed(2));
          const invPaid = Number(Number(linkedInvoice.paid_amount || 0).toFixed(2));
          const nextConcession = Number(Math.min(invSubtotal, newWaived).toFixed(2));
          const nextTotal = Number(Math.max(0, invSubtotal - nextConcession).toFixed(2));
          const nextDue = Number(Math.max(0, nextTotal - invPaid).toFixed(2));
          const nextInvStatus = nextDue <= 0 ? 'Paid' : invPaid > 0 ? 'Partial' : 'Unpaid';

          await conn.query(
            `UPDATE fee_invoices
             SET concession_amount = ?,
                 total_amount = ?,
                 due_amount = ?,
                 status = ?
             WHERE id = ? AND school_id = ?`,
            [nextConcession, nextTotal, nextDue, nextInvStatus, linkedInvoice.id, parsedSchoolId]
          );
        }
      } else {
        // Direct Library Desk collection (teacher/staff fines, or student fines whose linked invoice was deleted)
        const newPaid = Number((paidSoFar + deltaAmt).toFixed(2));
        const newBalance = Number((assessed - newPaid - waivedSoFar).toFixed(2));
        const newStatus = newBalance <= 0 ? 'PAID' : 'PARTIAL';
        const payRemarks = data.remarks ? String(data.remarks).trim().slice(0, 255) : null;

        await conn.query(
          `UPDATE lib_fines
           SET paid_amount = ?,
               fine_status = ?,
               fee_invoice_id = NULL,
               remarks = COALESCE(?, remarks)
           WHERE id = ? AND school_id = ? AND status != 4`,
          [newPaid, newStatus, payRemarks, fine.id, parsedSchoolId]
        );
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

  // =========================================================
  // 2. NO-DUES CLEARANCE (TC & Staff Exit Gate)
  // =========================================================
  static async searchNoDuesCandidates(
    schoolId,
    { branchId = null, targetType = 'STUDENT', classId = null, sectionId = null, search = '', limit = 25 } = {}
  ) {
    const cleanType = String(targetType || 'STUDENT').trim().toUpperCase();
    if (!['STUDENT', 'TEACHER', 'STAFF'].includes(cleanType)) {
      throw createHttpError('target_type must be STUDENT, TEACHER, or STAFF.');
    }
    const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 25));
    const cleanSearch = String(search || '').trim();
    const like = cleanSearch ? `%${escapeLike(cleanSearch)}%` : null;

    if (cleanType === 'STUDENT') {
      const whereParts = ['s.school_id = ?', 's.status = 1'];
      const params = [Number(schoolId)];
      if (branchId) {
        whereParts.push('s.branch_id = ?');
        params.push(Number(branchId));
      }
      if (classId) {
        whereParts.push('s.class = ?');
        params.push(Number(classId));
      }
      if (sectionId) {
        whereParts.push('s.section = ?');
        params.push(Number(sectionId));
      }
      if (like) {
        whereParts.push(
          "(CONCAT_WS(' ', s.first_name, s.last_name) LIKE ? ESCAPE '\\\\' OR COALESCE(s.admission_number, '') LIKE ? ESCAPE '\\\\' OR COALESCE(s.roll_number, '') LIKE ? ESCAPE '\\\\' OR COALESCE(m.library_card_no, '') LIKE ? ESCAPE '\\\\')"
        );
        params.push(like, like, like, like);
      }
      params.push(safeLimit);

      const [rows] = await pool.query(
        `SELECT s.id,
                NULLIF(TRIM(CONCAT_WS(' ', s.first_name, s.last_name)), '') AS name,
                s.admission_number AS identifier,
                cm.class_name,
                sec.section_name,
                b.branch_name,
                m.id AS member_id,
                m.library_card_no
         FROM student_master s
         LEFT JOIN class_master cm ON s.class = cm.id
         LEFT JOIN section_master sec ON s.section = sec.id
         LEFT JOIN branch_master b ON s.branch_id = b.id
         LEFT JOIN lib_members m ON m.student_id = s.id AND m.school_id = s.school_id AND m.member_type = 'STUDENT' AND m.status != 4
         WHERE ${whereParts.join(' AND ')}
         ORDER BY s.first_name ASC, s.last_name ASC
         LIMIT ?`,
        params
      );
      return rows;
    }

    if (cleanType === 'TEACHER') {
      const whereParts = ['t.school_id = ?', 't.status = 1'];
      const params = [Number(schoolId)];
      if (branchId) {
        whereParts.push('t.branch_id = ?');
        params.push(Number(branchId));
      }
      if (like) {
        whereParts.push(
          "(CONCAT_WS(' ', t.first_name, t.last_name) LIKE ? ESCAPE '\\\\' OR COALESCE(t.email_address, '') LIKE ? ESCAPE '\\\\' OR COALESCE(t.teacher_id, '') LIKE ? ESCAPE '\\\\' OR COALESCE(m.library_card_no, '') LIKE ? ESCAPE '\\\\')"
        );
        params.push(like, like, like, like);
      }
      params.push(safeLimit);

      const [rows] = await pool.query(
        `SELECT t.id,
                NULLIF(TRIM(CONCAT_WS(' ', t.first_name, t.last_name)), '') AS name,
                COALESCE(NULLIF(t.teacher_id, ''), t.email_address) AS identifier,
                b.branch_name,
                m.id AS member_id,
                m.library_card_no
         FROM teacher_master t
         LEFT JOIN branch_master b ON t.branch_id = b.id
         LEFT JOIN lib_members m ON m.teacher_id = t.id AND m.school_id = t.school_id AND m.member_type = 'TEACHER' AND m.status != 4
         WHERE ${whereParts.join(' AND ')}
         ORDER BY t.first_name ASC, t.last_name ASC
         LIMIT ?`,
        params
      );
      return rows;
    }

    const whereParts = ['u.school_id = ?', 'u.status = 1'];
    const params = [Number(schoolId)];
    if (branchId) {
      whereParts.push('u.branch_id = ?');
      params.push(Number(branchId));
    }
    if (like) {
      whereParts.push(
        "(CONCAT_WS(' ', u.first_name, u.last_name) LIKE ? ESCAPE '\\\\' OR COALESCE(u.email, '') LIKE ? ESCAPE '\\\\' OR COALESCE(m.library_card_no, '') LIKE ? ESCAPE '\\\\')"
      );
      params.push(like, like, like);
    }
    params.push(safeLimit);

    const [rows] = await pool.query(
      `SELECT u.id,
              NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS name,
              u.email AS identifier,
              b.branch_name,
              m.id AS member_id,
              m.library_card_no
       FROM user_master u
       LEFT JOIN branch_master b ON u.branch_id = b.id
       LEFT JOIN lib_members m ON m.user_id = u.id AND m.school_id = u.school_id AND m.member_type = 'STAFF' AND m.status != 4
       WHERE ${whereParts.join(' AND ')}
       ORDER BY u.first_name ASC, u.last_name ASC
       LIMIT ?`,
      params
    );
    return rows;
  }
  static async checkLibraryNoDues(
    schoolId,
    { memberType = 'STUDENT', memberRefId, scopedBranchId = null } = {}
  ) {
    const cleanType = String(memberType || 'STUDENT').trim().toUpperCase();
    if (!['STUDENT', 'TEACHER', 'STAFF'].includes(cleanType)) {
      const err = new Error('Invalid member_type. Must be STUDENT, TEACHER, or STAFF.');
      err.statusCode = 400;
      throw err;
    }
    const parsedRefId = Number(memberRefId);
    if (!Number.isInteger(parsedRefId) || parsedRefId <= 0) {
      const err = new Error('A valid positive member_ref_id is required.');
      err.statusCode = 400;
      throw err;
    }
    const refCol = cleanType === 'STUDENT' ? 'student_id' : cleanType === 'TEACHER' ? 'teacher_id' : 'user_id';
    const parsedScopedBranchId = scopedBranchId ? Number(scopedBranchId) : null;

    // Fetch person profile from source table WITH strict branch scoping to prevent cross-branch IDOR
    let personProfile = null;
    if (cleanType === 'STUDENT') {
      const stParams = [parsedRefId, Number(schoolId)];
      let stBranchSql = '';
      if (parsedScopedBranchId) {
        stBranchSql = ' AND s.branch_id = ?';
        stParams.push(parsedScopedBranchId);
      }
      const [[st]] = await pool.query(
        `SELECT s.id, s.branch_id,
                NULLIF(TRIM(CONCAT_WS(' ', s.first_name, s.last_name)), '') AS name,
                COALESCE(NULLIF(s.admission_number, ''), s.roll_number) AS identifier,
                cm.class_name, sec.section_name, b.branch_name
         FROM student_master s
         LEFT JOIN class_master cm ON s.class = cm.id
         LEFT JOIN section_master sec ON s.section = sec.id
         LEFT JOIN branch_master b ON s.branch_id = b.id
         WHERE s.id = ? AND s.school_id = ? AND s.status != 4 ${stBranchSql}
         LIMIT 1`,
        stParams
      );
      if (st) {
        personProfile = {
          id: st.id,
          branchId: st.branch_id,
          name: st.name || `Student #${st.id}`,
          identifier: st.identifier || '',
          className: st.class_name || '',
          sectionName: st.section_name || '',
          branchName: st.branch_name || '',
          memberType: cleanType,
        };
      }
    } else if (cleanType === 'TEACHER') {
      const tcParams = [parsedRefId, Number(schoolId)];
      let tcBranchSql = '';
      if (parsedScopedBranchId) {
        tcBranchSql = ' AND t.branch_id = ?';
        tcParams.push(parsedScopedBranchId);
      }
      const [[tc]] = await pool.query(
        `SELECT t.id, t.branch_id,
                NULLIF(TRIM(CONCAT_WS(' ', t.first_name, t.last_name)), '') AS name,
                COALESCE(NULLIF(t.teacher_id, ''), t.email_address) AS identifier,
                b.branch_name
         FROM teacher_master t
         LEFT JOIN branch_master b ON t.branch_id = b.id
         WHERE t.id = ? AND t.school_id = ? AND t.status != 4 ${tcBranchSql}
         LIMIT 1`,
        tcParams
      );
      if (tc) {
        personProfile = {
          id: tc.id,
          branchId: tc.branch_id,
          name: tc.name || `Teacher #${tc.id}`,
          identifier: tc.identifier || '',
          className: '',
          sectionName: '',
          branchName: tc.branch_name || '',
          memberType: cleanType,
        };
      }
    } else {
      const uParams = [parsedRefId, Number(schoolId)];
      let uBranchSql = '';
      if (parsedScopedBranchId) {
        uBranchSql = ' AND u.branch_id = ?';
        uParams.push(parsedScopedBranchId);
      }
      const [[u]] = await pool.query(
        `SELECT u.id, u.branch_id,
                NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS name,
                u.email AS identifier,
                b.branch_name
         FROM user_master u
         LEFT JOIN branch_master b ON u.branch_id = b.id
         WHERE u.id = ? AND u.school_id = ? AND u.status != 4 ${uBranchSql}
         LIMIT 1`,
        uParams
      );
      if (u) {
        personProfile = {
          id: u.id,
          branchId: u.branch_id,
          name: u.name || `Staff #${u.id}`,
          identifier: u.identifier || '',
          className: '',
          sectionName: '',
          branchName: u.branch_name || '',
          memberType: cleanType,
        };
      }
    }

    if (!personProfile) {
      throw createHttpError(
        parsedScopedBranchId
          ? 'Selected person record was not found in your branch.'
          : 'Selected person record was not found in this school.',
        404
      );
    }

    // Once person ownership in scopedBranchId is verified above, inspect ALL active lib_members records
    // for this person across the school so branch transfers cannot bypass pending books/fines from an earlier branch.
    const [members] = await pool.query(
      `SELECT m.id, m.branch_id, m.library_card_no, m.membership_status,
              b.branch_name
       FROM lib_members m
       LEFT JOIN branch_master b ON m.branch_id = b.id AND b.school_id = m.school_id
       WHERE m.school_id = ? AND m.member_type = ? AND m.${refCol} = ? AND m.status != 4
       ORDER BY (m.branch_id = ?) DESC, m.id DESC`,
      [Number(schoolId), cleanType, parsedRefId, Number(parsedScopedBranchId || personProfile.branchId || 0)]
    );

    const certParams = [Number(schoolId), cleanType, parsedRefId];
    let certBranchSql = '';
    if (parsedScopedBranchId) {
      certBranchSql = ' AND cc.branch_id = ?';
      certParams.push(parsedScopedBranchId);
    }
    const [issuedCertificates] = await pool.query(
      `SELECT cc.id, cc.certificate_no, cc.clearance_reason, cc.cleared_at, cc.remarks,
              cc.total_books_borrowed, cc.total_overdue_count,
              cc.total_fines_assessed, cc.total_fines_paid, cc.total_fines_waived,
              b.branch_name,
              ay.academic_year,
              NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS cleared_by_name
       FROM lib_clearance_certificates cc
       LEFT JOIN branch_master b ON cc.branch_id = b.id
       LEFT JOIN academic_year_master ay ON cc.academic_year_id = ay.id AND ay.school_id = cc.school_id
       LEFT JOIN user_master u ON cc.cleared_by = u.id
       WHERE cc.school_id = ? AND cc.member_type = ? AND cc.member_ref_id = ? AND cc.status != 4 ${certBranchSql}
       ORDER BY cc.id DESC`,
      certParams
    );

    if (members.length === 0) {
      return {
        isEnrolled: false,
        memberId: null,
        memberType: cleanType,
        memberRefId: parsedRefId,
        libraryCardNo: null,
        personProfile,
        unreturnedBooksCount: 0,
        unreturnedBooks: [],
        unpaidFinesCount: 0,
        unpaidFinesTotal: 0,
        unpaidFines: [],
        borrowingHistory: [],
        fineHistory: [],
        historySummary: {
          totalBorrowed: 0,
          returnedCount: 0,
          overdueHistoryCount: 0,
          damagedOrLostCount: 0,
          totalFinesAssessed: 0,
          totalFinesPaid: 0,
          totalFinesWaived: 0,
          totalFinesBalance: 0,
        },
        issuedCertificates,
        isCleared: true,
        blockCertificateGeneration: false,
      };
    }

    const member = members[0];
    const memberIds = members.map((m) => Number(m.id));
    const settings = await LibrarySettingModel.getSettings(schoolId, member.branch_id || null);

    const [[activeLoans], [unpaidFines], [borrowingHistory], [fineHistory]] = await Promise.all([
      pool.query(
        `SELECT c.id, c.loan_no AS circulation_no, c.issued_at AS issue_date, c.due_date, c.loan_status,
                CASE
                  WHEN c.loan_status = 'ISSUED' AND c.due_date < CURDATE() THEN 'OVERDUE'
                  ELSE c.loan_status
                END AS effective_loan_status,
                GREATEST(0, DATEDIFF(CURDATE(), c.due_date)) AS days_overdue,
                bc.accession_no, bc.barcode_code, bk.title AS book_title
         FROM lib_active_loans al
         INNER JOIN lib_circulations c ON al.circulation_id = c.id AND c.status != 4
         INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
         INNER JOIN lib_books bk ON bc.book_id = bk.id
         WHERE al.school_id = ? AND al.member_id IN (?)
         ORDER BY c.due_date ASC`,
        [Number(schoolId), memberIds]
      ),
      pool.query(
        `SELECT f.id, f.fine_no, f.fine_type, f.assessed_amount AS fine_amount, f.paid_amount, f.waived_amount,
                f.balance_amount AS balance_due, f.fee_invoice_id, fi.invoice_no,
                f.fine_status, bc.accession_no, bk.title AS book_title
         FROM lib_fines f
         LEFT JOIN lib_circulations c ON f.circulation_id = c.id
         LEFT JOIN lib_book_copies bc ON c.copy_id = bc.id
         LEFT JOIN lib_books bk ON bc.book_id = bk.id
         LEFT JOIN fee_invoices fi ON f.fee_invoice_id = fi.id AND fi.status != '4'
         WHERE f.school_id = ? AND f.member_id IN (?) AND f.fine_status IN ('UNPAID', 'PARTIAL') AND f.status != 4
         ORDER BY f.id DESC`,
        [Number(schoolId), memberIds]
      ),
      pool.query(
        `SELECT c.id, c.loan_no AS circulation_no, c.issued_at AS issue_date, c.due_date,
                c.returned_at AS return_date, c.return_condition, c.loan_status,
                CASE
                  WHEN c.loan_status = 'ISSUED' AND c.due_date < CURDATE() THEN 'OVERDUE'
                  ELSE c.loan_status
                END AS effective_loan_status,
                CASE
                  WHEN c.returned_at IS NOT NULL THEN GREATEST(0, DATEDIFF(DATE(c.returned_at), c.due_date))
                  ELSE GREATEST(0, DATEDIFF(CURDATE(), c.due_date))
                END AS days_overdue,
                bc.accession_no, bc.barcode_code, bk.title AS book_title,
                l.library_name
         FROM lib_circulations c
         INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
         INNER JOIN lib_books bk ON bc.book_id = bk.id
         LEFT JOIN lib_libraries l ON c.library_id = l.id
         WHERE c.school_id = ? AND c.member_id IN (?) AND c.status != 4
         ORDER BY c.issued_at DESC, c.id DESC`,
        [Number(schoolId), memberIds]
      ),
      pool.query(
        `SELECT f.id, f.fine_no, f.circulation_id, f.fine_type, f.overdue_days,
                f.assessed_amount, f.paid_amount, f.waived_amount, f.balance_amount,
                f.fine_status, f.fee_invoice_id, f.remarks, f.waiver_reason, f.created_at,
                c.loan_no AS circulation_no, bc.accession_no, bk.title AS book_title,
                fi.invoice_no
         FROM lib_fines f
         LEFT JOIN lib_circulations c ON f.circulation_id = c.id
         LEFT JOIN lib_book_copies bc ON c.copy_id = bc.id
         LEFT JOIN lib_books bk ON bc.book_id = bk.id
         LEFT JOIN fee_invoices fi ON f.fee_invoice_id = fi.id AND fi.status != '4'
         WHERE f.school_id = ? AND f.member_id IN (?) AND f.status != 4
         ORDER BY f.id DESC`,
        [Number(schoolId), memberIds]
      ),
    ]);

    const unpaidFinesTotal = unpaidFines.reduce((acc, r) => acc + Number(r.balance_due || 0), 0);
    const isCleared = activeLoans.length === 0 && unpaidFines.length === 0;
    const enforceGate =
      cleanType === 'STUDENT'
        ? Boolean(settings?.block_tc_on_unreturned_books ?? 1)
        : Boolean(settings?.block_staff_exit_on_unreturned_books ?? 1);

    const historySummary = {
      totalBorrowed: borrowingHistory.length,
      returnedCount: borrowingHistory.filter((b) =>
        ['RETURNED', 'DAMAGED_RETURN', 'LOST_REPORTED'].includes(
          String(b.loan_status || '').toUpperCase()
        )
      ).length,
      overdueHistoryCount: borrowingHistory.filter(
        (b) =>
          String(b.effective_loan_status || '').toUpperCase() === 'OVERDUE' ||
          Number(b.days_overdue || 0) > 0
      ).length,
      damagedOrLostCount: borrowingHistory.filter((b) =>
        ['DAMAGED_RETURN', 'LOST_REPORTED'].includes(String(b.loan_status || '').toUpperCase())
      ).length,
      totalFinesAssessed: Number(
        fineHistory.reduce((acc, f) => acc + Number(f.assessed_amount || 0), 0).toFixed(2)
      ),
      totalFinesPaid: Number(
        fineHistory.reduce((acc, f) => acc + Number(f.paid_amount || 0), 0).toFixed(2)
      ),
      totalFinesWaived: Number(
        fineHistory.reduce((acc, f) => acc + Number(f.waived_amount || 0), 0).toFixed(2)
      ),
      totalFinesBalance: Number(unpaidFinesTotal.toFixed(2)),
    };

    return {
      isEnrolled: true,
      memberId: member.id,
      memberType: cleanType,
      memberRefId: parsedRefId,
      libraryCardNo: member.library_card_no,
      membershipStatus: member.membership_status,
      personProfile: personProfile
        ? { ...personProfile, branchName: personProfile.branchName || member.branch_name || '' }
        : null,
      unreturnedBooksCount: activeLoans.length,
      unreturnedBooks: activeLoans,
      unpaidFinesCount: unpaidFines.length,
      unpaidFinesTotal: Number(unpaidFinesTotal.toFixed(2)),
      unpaidFines,
      borrowingHistory,
      fineHistory,
      historySummary,
      issuedCertificates,
      isCleared,
      blockCertificateGeneration: enforceGate && !isCleared,
    };
  }

  static async issueClearanceCertificate(
    schoolId,
    data = {},
    scopedBranchId = null,
    clearedByUserId = null
  ) {
    const cleanType = String(data.member_type || '').trim().toUpperCase();
    if (!['STUDENT', 'TEACHER', 'STAFF'].includes(cleanType)) {
      throw createHttpError('Invalid member_type. Must be STUDENT, TEACHER, or STAFF.');
    }
    const memberRefId = Number(data.member_ref_id);
    if (!Number.isInteger(memberRefId) || memberRefId <= 0) {
      throw createHttpError('A valid member_ref_id is required.');
    }
    const clearanceReason = String(data.clearance_reason || '').trim().slice(0, 150);
    if (!clearanceReason) {
      throw createHttpError('Clearance reason is required.');
    }
    const remarks = data.remarks ? String(data.remarks).trim().slice(0, 500) : null;

    // Perform live No-Dues verification first
    const liveStatus = await this.checkLibraryNoDues(schoolId, {
      memberType: cleanType,
      memberRefId,
      scopedBranchId,
    });
    if (!liveStatus.personProfile) {
      throw createHttpError('Selected person record was not found in this school.', 404);
    }
    if (!liveStatus.isCleared) {
      throw createHttpError(
        `Cannot issue clearance certificate: ${liveStatus.unreturnedBooksCount} unreturned book(s) and ₹${Number(
          liveStatus.unpaidFinesTotal || 0
        ).toFixed(2)} unpaid fine balance remain.`
      );
    }

    const branchId = Number(scopedBranchId || liveStatus.personProfile.branchId || 0);
    if (!Number.isInteger(branchId) || branchId <= 0) {
      throw createHttpError('Please select a specific campus branch to issue a clearance certificate.');
    }

    const refCol = cleanType === 'STUDENT' ? 'student_id' : cleanType === 'TEACHER' ? 'teacher_id' : 'user_id';
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // Lock all active lib_members rows for this person (even if previously unenrolled) to serialize
      // against concurrent enrollment, book issue, or fine creation.
      const [lockedMembers] = await conn.query(
        `SELECT id FROM lib_members
         WHERE school_id = ? AND member_type = ? AND ${refCol} = ? AND status != 4
         FOR UPDATE`,
        [Number(schoolId), cleanType, memberRefId]
      );
      const lockedMemberIds = lockedMembers.map((m) => Number(m.id));
      const resolvedMemberId = lockedMemberIds[0] || null;

      if (lockedMemberIds.length > 0) {
        const [[activeRow]] = await conn.query(
          `SELECT COUNT(*) AS cnt FROM lib_active_loans WHERE school_id = ? AND member_id IN (?) FOR UPDATE`,
          [Number(schoolId), lockedMemberIds]
        );
        if (Number(activeRow?.cnt || 0) > 0) {
          throw createHttpError('Cannot issue clearance certificate while unreturned books exist.');
        }
        const [[fineRow]] = await conn.query(
          `SELECT COUNT(*) AS cnt FROM lib_fines
           WHERE school_id = ? AND member_id IN (?) AND fine_status IN ('UNPAID', 'PARTIAL') AND status != 4 FOR UPDATE`,
          [Number(schoolId), lockedMemberIds]
        );
        if (Number(fineRow?.cnt || 0) > 0) {
          throw createHttpError('Cannot issue clearance certificate while unpaid fines exist.');
        }
      }

      // Validate caller-supplied academic_year_id strictly against school_id
      let academicYearId = null;
      if (
        data.academic_year_id !== undefined &&
        data.academic_year_id !== null &&
        String(data.academic_year_id).trim() !== ''
      ) {
        if (typeof data.academic_year_id === 'boolean') {
          throw createHttpError('Invalid academic_year_id.');
        }
        const parsedAy = Number(data.academic_year_id);
        if (!Number.isInteger(parsedAy) || parsedAy <= 0) {
          throw createHttpError('Invalid academic_year_id.');
        }
        const [[ayValid]] = await conn.query(
          `SELECT id FROM academic_year_master WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
          [parsedAy, Number(schoolId), branchId]
        );
        if (!ayValid) {
          throw createHttpError('Selected academic year was not found in this branch.', 400);
        }
        academicYearId = Number(ayValid.id);
      } else {
        const [[ayRow]] = await conn.query(
          `SELECT id FROM academic_year_master
           WHERE school_id = ? AND branch_id = ? AND status = 1
           ORDER BY is_current DESC, id DESC LIMIT 1`,
          [Number(schoolId), branchId]
        );
        academicYearId = ayRow?.id || null;
      }

      // Duplicate rapid double-submit protection (same person + reason within 60 seconds)
      const [[recentDup]] = await conn.query(
        `SELECT id, certificate_no FROM lib_clearance_certificates
         WHERE school_id = ? AND member_type = ? AND member_ref_id = ?
           AND LOWER(TRIM(clearance_reason)) = LOWER(?) AND status != 4
           AND created_at >= (NOW() - INTERVAL 60 SECOND)
         LIMIT 1 FOR UPDATE`,
        [Number(schoolId), cleanType, memberRefId, clearanceReason]
      );
      if (recentDup) {
        throw createHttpError(
          `A clearance certificate (${recentDup.certificate_no}) was just issued for this member and reason.`
        );
      }

      const certNo = await LibrarySettingModel.generateVoucherNumber(
        schoolId,
        'lib_clearance_certificates',
        'certificate_no',
        null,
        'LCC',
        conn,
        branchId
      );

      const summary = liveStatus.historySummary || {};
      const [ins] = await conn.query(
        `INSERT INTO lib_clearance_certificates
          (school_id, branch_id, certificate_no, member_id, member_type, member_ref_id,
           academic_year_id, clearance_reason,
           total_books_borrowed, total_overdue_count,
           total_fines_assessed, total_fines_paid, total_fines_waived,
           cleared_by, cleared_at, remarks, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, 1)`,
        [
          Number(schoolId),
          branchId,
          certNo,
          resolvedMemberId,
          cleanType,
          memberRefId,
          academicYearId,
          clearanceReason,
          Number(summary.totalBorrowed || 0),
          Number(summary.overdueHistoryCount || 0),
          Number(summary.totalFinesAssessed || 0),
          Number(summary.totalFinesPaid || 0),
          Number(summary.totalFinesWaived || 0),
          clearedByUserId ? Number(clearedByUserId) : null,
          remarks,
        ]
      );

      await conn.commit();
      return await this.getClearanceCertificateById(schoolId, ins.insertId, scopedBranchId);
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async getClearanceCertificates(
    schoolId,
    { branchId = null, memberType = null, search = '', page = null, limit = null } = {}
  ) {
    const whereParts = ['cc.school_id = ?', 'cc.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('cc.branch_id = ?');
      whereParams.push(Number(branchId));
    }
    if (memberType && ['STUDENT', 'TEACHER', 'STAFF'].includes(String(memberType).toUpperCase())) {
      whereParts.push('cc.member_type = ?');
      whereParams.push(String(memberType).toUpperCase());
    }
    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const like = `%${escapeLike(cleanSearch)}%`;
      whereParts.push(
        "(cc.certificate_no LIKE ? ESCAPE '\\\\' OR cc.clearance_reason LIKE ? ESCAPE '\\\\' OR COALESCE(m.library_card_no, '') LIKE ? ESCAPE '\\\\' OR CONCAT_WS(' ', s.first_name, s.last_name) LIKE ? ESCAPE '\\\\' OR COALESCE(s.admission_number, '') LIKE ? ESCAPE '\\\\' OR CONCAT_WS(' ', t.first_name, t.last_name) LIKE ? ESCAPE '\\\\' OR CONCAT_WS(' ', stf.first_name, stf.last_name) LIKE ? ESCAPE '\\\\')"
      );
      whereParams.push(like, like, like, like, like, like, like);
    }

    const whereSql = whereParts.join(' AND ');
    const isPaginated =
      (page !== null && page !== undefined && page !== '') ||
      (limit !== null && limit !== undefined && limit !== '');
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));

    let total = 0;
    let limitSql = '';
    const queryParams = [...whereParams];

    if (isPaginated) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM lib_clearance_certificates cc
         LEFT JOIN lib_members m ON cc.member_id = m.id
         LEFT JOIN student_master s ON cc.member_type = 'STUDENT' AND cc.member_ref_id = s.id
         LEFT JOIN teacher_master t ON cc.member_type = 'TEACHER' AND cc.member_ref_id = t.id
         LEFT JOIN user_master stf ON cc.member_type = 'STAFF' AND cc.member_ref_id = stf.id
         WHERE ${whereSql}`,
        whereParams
      );
      total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / safeLimit));
      const clampedPage = safePage > totalPages ? totalPages : safePage;
      const offset = (clampedPage - 1) * safeLimit;
      limitSql = ' LIMIT ? OFFSET ?';
      queryParams.push(safeLimit, offset);

      const [rows] = await pool.query(
        `SELECT cc.*,
                b.branch_name,
                ay.academic_year,
                m.library_card_no,
                NULLIF(TRIM(CASE
                  WHEN cc.member_type = 'STUDENT' THEN CONCAT_WS(' ', s.first_name, s.last_name)
                  WHEN cc.member_type = 'TEACHER' THEN CONCAT_WS(' ', t.first_name, t.last_name)
                  ELSE CONCAT_WS(' ', stf.first_name, stf.last_name)
                END), '') AS person_name,
                CASE
                  WHEN cc.member_type = 'STUDENT' THEN COALESCE(NULLIF(s.admission_number, ''), s.roll_number)
                  WHEN cc.member_type = 'TEACHER' THEN COALESCE(NULLIF(t.teacher_id, ''), t.email_address)
                  ELSE stf.email
                END AS person_identifier,
                cm.class_name,
                sec.section_name,
                NULLIF(TRIM(CONCAT_WS(' ', cb.first_name, cb.last_name)), '') AS cleared_by_name
         FROM lib_clearance_certificates cc
         LEFT JOIN branch_master b ON cc.branch_id = b.id
         LEFT JOIN academic_year_master ay ON cc.academic_year_id = ay.id
         LEFT JOIN lib_members m ON cc.member_id = m.id
         LEFT JOIN student_master s ON cc.member_type = 'STUDENT' AND cc.member_ref_id = s.id
         LEFT JOIN class_master cm ON s.class = cm.id
         LEFT JOIN section_master sec ON s.section = sec.id
         LEFT JOIN teacher_master t ON cc.member_type = 'TEACHER' AND cc.member_ref_id = t.id
         LEFT JOIN user_master stf ON cc.member_type = 'STAFF' AND cc.member_ref_id = stf.id
         LEFT JOIN user_master cb ON cc.cleared_by = cb.id
         WHERE ${whereSql}
         ORDER BY cc.id DESC${limitSql}`,
        queryParams
      );

      return {
        items: rows,
        pagination: {
          total,
          page: clampedPage,
          limit: safeLimit,
          totalPages,
        },
      };
    }

    const [rows] = await pool.query(
      `SELECT cc.*,
              b.branch_name,
              ay.academic_year,
              m.library_card_no,
              NULLIF(TRIM(CASE
                WHEN cc.member_type = 'STUDENT' THEN CONCAT_WS(' ', s.first_name, s.last_name)
                WHEN cc.member_type = 'TEACHER' THEN CONCAT_WS(' ', t.first_name, t.last_name)
                ELSE CONCAT_WS(' ', stf.first_name, stf.last_name)
              END), '') AS person_name,
              CASE
                WHEN cc.member_type = 'STUDENT' THEN COALESCE(NULLIF(s.admission_number, ''), s.roll_number)
                WHEN cc.member_type = 'TEACHER' THEN COALESCE(NULLIF(t.teacher_id, ''), t.email_address)
                ELSE stf.email
              END AS person_identifier,
              cm.class_name,
              sec.section_name,
              NULLIF(TRIM(CONCAT_WS(' ', cb.first_name, cb.last_name)), '') AS cleared_by_name
       FROM lib_clearance_certificates cc
       LEFT JOIN branch_master b ON cc.branch_id = b.id
       LEFT JOIN academic_year_master ay ON cc.academic_year_id = ay.id
       LEFT JOIN lib_members m ON cc.member_id = m.id
       LEFT JOIN student_master s ON cc.member_type = 'STUDENT' AND cc.member_ref_id = s.id
       LEFT JOIN class_master cm ON s.class = cm.id
       LEFT JOIN section_master sec ON s.section = sec.id
       LEFT JOIN teacher_master t ON cc.member_type = 'TEACHER' AND cc.member_ref_id = t.id
       LEFT JOIN user_master stf ON cc.member_type = 'STAFF' AND cc.member_ref_id = stf.id
       LEFT JOIN user_master cb ON cc.cleared_by = cb.id
       WHERE ${whereSql}
       ORDER BY cc.id DESC`,
      queryParams
    );
    return rows;
  }

  static async getClearanceCertificateById(schoolId, id, scopedBranchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (scopedBranchId) {
      branchSql = ' AND cc.branch_id = ?';
      params.push(Number(scopedBranchId));
    }

    const [[row]] = await pool.query(
      `SELECT cc.*,
              sch.school_name, sch.school_logo, sch.address AS school_address,
              COALESCE(br_city.name, sch_city.name) AS resolved_city,
              COALESCE(br_state.state, sch_state.state) AS resolved_state,
              COALESCE(NULLIF(b.pincode, ''), sch.postal_code) AS resolved_postal_code,
              sch_city.name AS school_city, sch_state.state AS school_state, sch.postal_code AS school_postal_code,
              sch.phone_number AS school_phone, sch.email AS school_email,
              b.branch_name, b.address AS branch_address, b.phone AS branch_phone,
              b.email AS branch_email, b.principal_name,
              ay.academic_year,
              m.library_card_no,
              NULLIF(TRIM(CASE
                WHEN cc.member_type = 'STUDENT' THEN CONCAT_WS(' ', s.first_name, s.last_name)
                WHEN cc.member_type = 'TEACHER' THEN CONCAT_WS(' ', t.first_name, t.last_name)
                ELSE CONCAT_WS(' ', stf.first_name, stf.last_name)
              END), '') AS person_name,
              CASE
                WHEN cc.member_type = 'STUDENT' THEN COALESCE(NULLIF(s.admission_number, ''), s.roll_number)
                WHEN cc.member_type = 'TEACHER' THEN COALESCE(NULLIF(t.teacher_id, ''), t.email_address)
                ELSE stf.email
              END AS person_identifier,
              cm.class_name,
              sec.section_name,
              NULLIF(TRIM(CONCAT_WS(' ', cb.first_name, cb.last_name)), '') AS cleared_by_name
       FROM lib_clearance_certificates cc
       INNER JOIN school_master sch ON cc.school_id = sch.id
       LEFT JOIN cities sch_city ON sch.city = sch_city.id
       LEFT JOIN states sch_state ON sch.state = sch_state.id_state
       LEFT JOIN branch_master b ON cc.branch_id = b.id
       LEFT JOIN cities br_city ON b.city_id = br_city.id
       LEFT JOIN states br_state ON b.state_id = br_state.id_state
       LEFT JOIN academic_year_master ay ON cc.academic_year_id = ay.id AND ay.school_id = cc.school_id
       LEFT JOIN lib_members m ON cc.member_id = m.id
       LEFT JOIN student_master s ON cc.member_type = 'STUDENT' AND cc.member_ref_id = s.id
       LEFT JOIN class_master cm ON s.class = cm.id
       LEFT JOIN section_master sec ON s.section = sec.id
       LEFT JOIN teacher_master t ON cc.member_type = 'TEACHER' AND cc.member_ref_id = t.id
       LEFT JOIN user_master stf ON cc.member_type = 'STAFF' AND cc.member_ref_id = stf.id
       LEFT JOIN user_master cb ON cc.cleared_by = cb.id
       WHERE cc.id = ? AND cc.school_id = ? AND cc.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );

    return row || null;
  }

  // =========================================================
  // 3. SHELF STOCK VERIFICATION / AUDITS (lib_stock_verifications)
  // =========================================================
  static async getAudits(
    schoolId,
    { branchId = null, libraryId = null, auditStatus = null, search = '', page = null, limit = null } = {}
  ) {
    const whereParts = ['sv.school_id = ?', 'sv.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('sv.branch_id = ?');
      whereParams.push(Number(branchId));
    }
    if (libraryId) {
      whereParts.push('sv.library_id = ?');
      whereParams.push(Number(libraryId));
    }
    if (auditStatus) {
      const cleanStatus = String(auditStatus).trim().toUpperCase();
      if (VALID_AUDIT_STATUSES.includes(cleanStatus)) {
        whereParts.push('sv.audit_status = ?');
        whereParams.push(cleanStatus);
      }
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const like = `%${escapeLike(cleanSearch)}%`;
      whereParts.push(
        "(sv.audit_no LIKE ? ESCAPE '\\\\' OR l.library_name LIKE ? ESCAPE '\\\\' OR l.library_code LIKE ? ESCAPE '\\\\' OR COALESCE(sv.remarks, '') LIKE ? ESCAPE '\\\\')"
      );
      whereParams.push(like, like, like, like);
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
         FROM lib_stock_verifications sv
         INNER JOIN lib_libraries l ON sv.library_id = l.id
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
      `SELECT sv.*,
              sv.total_expected_copies AS total_expected,
              sv.total_scanned_copies AS total_scanned,
              sv.total_missing_copies AS total_missing,
              b.branch_name,
              l.library_name, l.library_code,
              NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS started_by_name
       FROM lib_stock_verifications sv
       INNER JOIN lib_libraries l ON sv.library_id = l.id
       LEFT JOIN branch_master b ON sv.branch_id = b.id AND b.school_id = sv.school_id AND b.status != 4
       LEFT JOIN user_master u ON sv.conducted_by = u.id
       WHERE ${whereSql}
       ORDER BY sv.id DESC${limitSql}`,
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

  static async getAuditDetails(schoolId, auditId, query = {}) {
    const sId = Number(schoolId);
    const aId = Number(auditId);
    const scopedBranchId = query?.scopedBranchId ? Number(query.scopedBranchId) : null;

    const auditParams = [aId, sId];
    let auditBranchSql = '';
    if (scopedBranchId) {
      auditBranchSql = ' AND sv.branch_id = ?';
      auditParams.push(scopedBranchId);
    }

    const [[audit]] = await pool.query(
      `SELECT sv.*,
              sv.total_expected_copies AS total_expected,
              sv.total_scanned_copies AS total_scanned,
              sv.total_missing_copies AS total_missing,
              l.library_name, l.library_code,
              CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')) AS conducted_by_name
       FROM lib_stock_verifications sv
       INNER JOIN lib_libraries l ON sv.library_id = l.id
       LEFT JOIN user_master u ON sv.conducted_by = u.id
       WHERE sv.id = ? AND sv.school_id = ? AND sv.status != 4 ${auditBranchSql}
       LIMIT 1`,
      auditParams
    );

    if (!audit) {
      const err = new Error('Shelf stock verification audit record not found.');
      err.statusCode = 404;
      throw err;
    }

    // Parse server-side pagination for Physical Copy Audit Breakdown (copy_*) and Circulation Ledger (circ_*)
    const copyPag = parsePagination(
      { page: query.copy_page, limit: query.copy_limit },
      { defaultLimit: 10, maxLimit: 100 }
    );
    const circPag = parsePagination(
      { page: query.circ_page, limit: query.circ_limit },
      { defaultLimit: 10, maxLimit: 500 }
    );

    // 1. Build filters for Physical Copy Audit Breakdown
    let copyFilterSql = '';
    const copyFilterParams = [aId, sId];
    if (query.copy_status && String(query.copy_status).trim()) {
      const st = String(query.copy_status).trim();
      if (['PRESENT', 'MISSING', 'DAMAGED_FOUND', 'MISPLACED_SHELF'].includes(st)) {
        copyFilterSql += ' AND svi.scan_result = ?';
        copyFilterParams.push(st);
      } else {
        copyFilterSql += ' AND bc.availability_status = ?';
        copyFilterParams.push(st);
      }
    }
    if (query.copy_search && String(query.copy_search).trim()) {
      const q = `%${escapeLike(String(query.copy_search).trim())}%`;
      copyFilterSql +=
        " AND (bc.accession_no LIKE ? ESCAPE '\\\\' OR bc.barcode_code LIKE ? ESCAPE '\\\\' OR bk.title LIKE ? ESCAPE '\\\\' OR c.category_name LIKE ? ESCAPE '\\\\')";
      copyFilterParams.push(q, q, q, q);
    }

    const [[copyCountRow]] = await pool.query(
      `SELECT COUNT(*) AS total
       FROM lib_stock_verification_items svi
       INNER JOIN lib_book_copies bc ON svi.copy_id = bc.id
       INNER JOIN lib_books bk ON bc.book_id = bk.id
       INNER JOIN lib_categories c ON bk.category_id = c.id
       WHERE svi.verification_id = ? AND svi.school_id = ? ${copyFilterSql}`,
      copyFilterParams
    );

    const [copyItems] = await pool.query(
      `SELECT svi.id,
              svi.copy_id,
              svi.expected_status,
              svi.scan_result,
              svi.scanned_at,
              bc.accession_no,
              bc.barcode_code,
              bc.copy_condition,
              bc.availability_status AS current_availability_status,
              bc.purchase_price,
              bk.id AS book_id,
              bk.title AS book_title,
              bk.isbn_13,
              c.category_name,
              c.category_code,
              rs.rack_code,
              rs.shelf_label AS shelf_code,
              (SELECT COUNT(*)
               FROM lib_circulations ci
               WHERE ci.copy_id = bc.id AND ci.school_id = bc.school_id AND ci.status != 4) AS copy_borrow_count,
              (SELECT COUNT(DISTINCT ci.member_id)
               FROM lib_circulations ci
               WHERE ci.copy_id = bc.id AND ci.school_id = bc.school_id AND ci.status != 4) AS copy_unique_members,
              (SELECT COUNT(*)
               FROM lib_circulations ci2
               WHERE ci2.book_id = bk.id AND ci2.school_id = bk.school_id AND ci2.status != 4) AS book_total_borrows,
              (SELECT COUNT(DISTINCT ci2.member_id)
               FROM lib_circulations ci2
               WHERE ci2.book_id = bk.id AND ci2.school_id = bk.school_id AND ci2.status != 4) AS book_unique_members,
              (SELECT COALESCE(SUM(fn.assessed_amount), 0)
               FROM lib_fines fn
               INNER JOIN lib_circulations ci3 ON fn.circulation_id = ci3.id
               WHERE ci3.copy_id = bc.id AND fn.school_id = bc.school_id AND fn.status != 4) AS copy_fines_assessed,
              (SELECT COALESCE(SUM(fn.paid_amount), 0)
               FROM lib_fines fn
               INNER JOIN lib_circulations ci3 ON fn.circulation_id = ci3.id
               WHERE ci3.copy_id = bc.id AND fn.school_id = bc.school_id AND fn.status != 4) AS copy_fines_paid
       FROM lib_stock_verification_items svi
       INNER JOIN lib_book_copies bc ON svi.copy_id = bc.id
       INNER JOIN lib_books bk ON bc.book_id = bk.id
       INNER JOIN lib_categories c ON bk.category_id = c.id
       LEFT JOIN lib_racks_shelves rs ON bc.rack_shelf_id = rs.id
       WHERE svi.verification_id = ? AND svi.school_id = ? ${copyFilterSql}
       ORDER BY FIELD(svi.scan_result, 'MISSING', 'DAMAGED_FOUND', 'MISPLACED_SHELF', 'PRESENT'), bc.accession_no ASC
       LIMIT ? OFFSET ?`,
      [...copyFilterParams, copyPag.limit, copyPag.offset]
    );

    // 2. Build filters for Member Borrowing, Return, Lost & Fine Ledger
    let circFilterSql = '';
    const circFilterParams = [sId, Number(audit.library_id)];
    if (query.circ_status && String(query.circ_status).trim()) {
      circFilterSql += ' AND c.loan_status = ?';
      circFilterParams.push(String(query.circ_status).trim());
    }
    if (query.circ_quick_filter && String(query.circ_quick_filter).trim()) {
      const qf = String(query.circ_quick_filter).trim().toUpperCase();
      if (qf === 'RETURNED') {
        circFilterSql += " AND c.loan_status IN ('RETURNED', 'DAMAGED_RETURN')";
      } else if (qf === 'ACTIVE') {
        circFilterSql += " AND c.loan_status IN ('ISSUED', 'OVERDUE') AND c.returned_at IS NULL";
      } else if (qf === 'OVERDUE') {
        circFilterSql +=
          " AND (c.loan_status = 'OVERDUE' OR DATEDIFF(COALESCE(DATE(c.returned_at), CURDATE()), c.due_date) > 0)";
      } else if (qf === 'LOST') {
        circFilterSql +=
          " AND (c.loan_status = 'LOST_REPORTED' OR c.return_condition = 'LOST')";
      } else if (qf === 'FINED') {
        circFilterSql +=
          ' AND EXISTS (SELECT 1 FROM lib_fines f WHERE f.circulation_id = c.id AND f.school_id = c.school_id AND f.status != 4 AND f.assessed_amount > 0)';
      }
    }
    if (query.circ_search && String(query.circ_search).trim()) {
      const q = `%${escapeLike(String(query.circ_search).trim())}%`;
      circFilterSql += ` AND (c.loan_no LIKE ? ESCAPE '\\\\' OR bc.accession_no LIKE ? ESCAPE '\\\\' OR bc.barcode_code LIKE ? ESCAPE '\\\\'
                              OR bk.title LIKE ? ESCAPE '\\\\' OR cat.category_name LIKE ? ESCAPE '\\\\' OR m.library_card_no LIKE ? ESCAPE '\\\\'
                              OR sm.first_name LIKE ? ESCAPE '\\\\' OR sm.last_name LIKE ? ESCAPE '\\\\'
                              OR tm.first_name LIKE ? ESCAPE '\\\\' OR tm.last_name LIKE ? ESCAPE '\\\\'
                              OR um.first_name LIKE ? ESCAPE '\\\\' OR um.last_name LIKE ? ESCAPE '\\\\')`;
      circFilterParams.push(q, q, q, q, q, q, q, q, q, q, q, q);
    }

    const [[circCountRow]] = await pool.query(
      `SELECT COUNT(*) AS total
       FROM lib_circulations c
       INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
       INNER JOIN lib_books bk ON c.book_id = bk.id
       INNER JOIN lib_categories cat ON bk.category_id = cat.id
       INNER JOIN lib_members m ON c.member_id = m.id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       WHERE c.school_id = ? AND c.library_id = ? AND c.status != 4 ${circFilterSql}`,
      circFilterParams
    );

    const [[libraryTotalsRow]] = await pool.query(
      `SELECT COUNT(DISTINCT c.id) AS total_loans_count,
              COUNT(DISTINCT CASE WHEN c.loan_status IN ('RETURNED', 'DAMAGED_RETURN') THEN c.id END) AS returned_loans_count,
              COUNT(DISTINCT CASE WHEN c.loan_status IN ('ISSUED', 'OVERDUE') AND c.returned_at IS NULL THEN c.id END) AS active_loans_count,
              COUNT(DISTINCT CASE WHEN c.loan_status = 'OVERDUE' OR DATEDIFF(COALESCE(DATE(c.returned_at), CURDATE()), c.due_date) > 0 THEN c.id END) AS overdue_loans_count,
              COUNT(DISTINCT CASE WHEN c.loan_status = 'LOST_REPORTED' OR c.return_condition = 'LOST' THEN c.id END) AS lost_loans_count,
              COUNT(DISTINCT CASE WHEN EXISTS (
                SELECT 1 FROM lib_fines f2
                WHERE f2.circulation_id = c.id AND f2.school_id = c.school_id AND f2.status != 4 AND f2.assessed_amount > 0
              ) THEN c.id END) AS fined_loans_count,
              COALESCE((SELECT SUM(f.assessed_amount)
                        FROM lib_fines f
                        INNER JOIN lib_circulations cf ON f.circulation_id = cf.id AND cf.status != 4
                        WHERE cf.school_id = ? AND cf.library_id = ? AND f.status != 4), 0) AS total_fines_assessed,
              COALESCE((SELECT SUM(f.paid_amount)
                        FROM lib_fines f
                        INNER JOIN lib_circulations cf ON f.circulation_id = cf.id AND cf.status != 4
                        WHERE cf.school_id = ? AND cf.library_id = ? AND f.status != 4), 0) AS total_fines_paid,
              COALESCE((SELECT SUM(f.waived_amount)
                        FROM lib_fines f
                        INNER JOIN lib_circulations cf ON f.circulation_id = cf.id AND cf.status != 4
                        WHERE cf.school_id = ? AND cf.library_id = ? AND f.status != 4), 0) AS total_fines_waived,
              COALESCE((SELECT SUM(f.balance_amount)
                        FROM lib_fines f
                        INNER JOIN lib_circulations cf ON f.circulation_id = cf.id AND cf.status != 4
                        WHERE cf.school_id = ? AND cf.library_id = ? AND f.status != 4), 0) AS total_fines_balance
       FROM lib_circulations c
       INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
       WHERE c.school_id = ? AND c.library_id = ? AND c.status != 4`,
      [
        sId,
        Number(audit.library_id),
        sId,
        Number(audit.library_id),
        sId,
        Number(audit.library_id),
        sId,
        Number(audit.library_id),
        sId,
        Number(audit.library_id),
      ]
    );

    const [circulationLogs] = await pool.query(
      `SELECT c.id,
              c.loan_no AS circulation_no,
              c.issued_at,
              c.due_date,
              c.returned_at,
              c.renewal_count,
              c.return_condition,
              c.loan_status,
              c.remarks,
              DATEDIFF(COALESCE(DATE(c.returned_at), CURDATE()), c.due_date) AS days_past_due,
              bc.accession_no,
              bc.barcode_code,
              bc.availability_status AS copy_current_status,
              bc.copy_condition AS copy_current_condition,
              bk.id AS book_id,
              bk.title AS book_title,
              bk.isbn_13,
              cat.category_name,
              m.library_card_no,
              m.member_type,
              CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT(COALESCE(sm.first_name, ''), ' ', COALESCE(sm.last_name, ''))
                WHEN m.member_type = 'TEACHER' THEN CONCAT(COALESCE(tm.first_name, ''), ' ', COALESCE(tm.last_name, ''))
                ELSE CONCAT(COALESCE(um.first_name, ''), ' ', COALESCE(um.last_name, ''))
              END AS member_name,
              cm.class_name,
              sec.section_name,
              (SELECT COUNT(*)
               FROM lib_circulations cb
               WHERE cb.book_id = bk.id AND cb.school_id = c.school_id AND cb.status != 4) AS book_total_borrows,
              (SELECT COUNT(DISTINCT cb.member_id)
               FROM lib_circulations cb
               WHERE cb.book_id = bk.id AND cb.school_id = c.school_id AND cb.status != 4) AS book_unique_members,
              (SELECT GROUP_CONCAT(f.fine_no ORDER BY f.id ASC SEPARATOR ', ')
               FROM lib_fines f
               WHERE f.circulation_id = c.id AND f.school_id = c.school_id AND f.status != 4) AS fine_nos,
              (SELECT GROUP_CONCAT(DISTINCT f.fine_type ORDER BY f.id ASC SEPARATOR ', ')
               FROM lib_fines f
               WHERE f.circulation_id = c.id AND f.school_id = c.school_id AND f.status != 4) AS fine_types,
              (SELECT COALESCE(SUM(f.assessed_amount), 0)
               FROM lib_fines f
               WHERE f.circulation_id = c.id AND f.school_id = c.school_id AND f.status != 4) AS fine_assessed,
              (SELECT COALESCE(SUM(f.paid_amount), 0)
               FROM lib_fines f
               WHERE f.circulation_id = c.id AND f.school_id = c.school_id AND f.status != 4) AS fine_paid,
              (SELECT COALESCE(SUM(f.waived_amount), 0)
               FROM lib_fines f
               WHERE f.circulation_id = c.id AND f.school_id = c.school_id AND f.status != 4) AS fine_waived,
              (SELECT COALESCE(SUM(f.balance_amount), 0)
               FROM lib_fines f
               WHERE f.circulation_id = c.id AND f.school_id = c.school_id AND f.status != 4) AS fine_balance,
              (SELECT GROUP_CONCAT(DISTINCT f.fine_status ORDER BY f.id ASC SEPARATOR ', ')
               FROM lib_fines f
               WHERE f.circulation_id = c.id AND f.school_id = c.school_id AND f.status != 4) AS fine_statuses
       FROM lib_circulations c
       INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
       INNER JOIN lib_books bk ON c.book_id = bk.id
       INNER JOIN lib_categories cat ON bk.category_id = cat.id
       INNER JOIN lib_members m ON c.member_id = m.id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN class_master cm ON sm.class = cm.id
       LEFT JOIN section_master sec ON sm.section = sec.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       WHERE c.school_id = ? AND c.library_id = ? AND c.status != 4 ${circFilterSql}
       ORDER BY c.id DESC
       LIMIT ? OFFSET ?`,
      [...circFilterParams, circPag.limit, circPag.offset]
    );

    return {
      audit,
      summaryMetrics: {
        totalLoansCount: Number(libraryTotalsRow?.total_loans_count || 0),
        returnedLoansCount: Number(libraryTotalsRow?.returned_loans_count || 0),
        activeLoansCount: Number(libraryTotalsRow?.active_loans_count || 0),
        overdueLoansCount: Number(libraryTotalsRow?.overdue_loans_count || 0),
        lostLoansCount: Number(libraryTotalsRow?.lost_loans_count || 0),
        finedLoansCount: Number(libraryTotalsRow?.fined_loans_count || 0),
        totalFinesAssessed: Number(libraryTotalsRow?.total_fines_assessed || 0),
        totalFinesPaid: Number(libraryTotalsRow?.total_fines_paid || 0),
        totalFinesWaived: Number(libraryTotalsRow?.total_fines_waived || 0),
        totalFinesBalance: Number(libraryTotalsRow?.total_fines_balance || 0),
      },
      copyItems,
      copyPagination: buildPagination(copyCountRow?.total || 0, copyPag.page, copyPag.limit),
      circulationLogs,
      circulationPagination: buildPagination(circCountRow?.total || 0, circPag.page, circPag.limit),
    };
  }

  static async createAudit(schoolId, data) {
    const parsedSchoolId = Number(schoolId);
    const parsedLibraryId = Number(data.library_id);
    if (!Number.isInteger(parsedLibraryId) || parsedLibraryId <= 0) {
      const err = new Error('A valid Campus Library is required to conduct a stock audit.');
      err.statusCode = 400;
      throw err;
    }

    const parsedBranchId = Number(data.branch_id);
    if (!Number.isInteger(parsedBranchId) || parsedBranchId <= 0) {
      const err = new Error('A valid campus branch is required to conduct a stock audit.');
      err.statusCode = 400;
      throw err;
    }

    const auditDateStr = parseStrictDateOrDefault(
      data.audit_date,
      getLocalTodayDateStr(),
      'Audit date'
    );

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // Strictly verify the library exists and belongs to the caller's school AND branch
      const [[lib]] = await conn.query(
        `SELECT id, branch_id FROM lib_libraries
         WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
        [parsedLibraryId, parsedSchoolId, parsedBranchId]
      );
      if (!lib) {
        const err = new Error('Selected Campus Library does not exist in your active branch.');
        err.statusCode = 400;
        throw err;
      }

      const auditNo = await LibrarySettingModel.generateVoucherNumber(
        parsedSchoolId,
        'lib_stock_verifications',
        'audit_no',
        'audit_prefix',
        'LAUD',
        conn,
        parsedBranchId
      );

      // Lock READY_FOR_PICKUP reservations in this library BEFORE lib_book_copies to match cancelReservation lock order
      await conn.query(
        `SELECT id FROM lib_reservations
         WHERE school_id = ? AND branch_id = ? AND library_id = ?
           AND reservation_status = 'READY_FOR_PICKUP' AND status != 4
         FOR UPDATE`,
        [parsedSchoolId, parsedBranchId, parsedLibraryId]
      );

      // Only shelf-expected copies (exclude ISSUED loans, WEEDED items, and already-LOST copies)
      const [copies] = await conn.query(
        `SELECT id, availability_status, copy_condition FROM lib_book_copies
         WHERE school_id = ? AND branch_id = ? AND library_id = ? AND status = 1
           AND availability_status NOT IN ('ISSUED', 'WEEDED', 'LOST')
         FOR UPDATE`,
        [parsedSchoolId, parsedBranchId, parsedLibraryId]
      );

      const missingIdsSet = new Set(Array.isArray(data.missing_copy_ids) ? data.missing_copy_ids.map(Number) : []);
      const damagedIdsSet = new Set(Array.isArray(data.damaged_copy_ids) ? data.damaged_copy_ids.map(Number) : []);

      const totalExpected = copies.length;
      let totalScanned = 0;
      let totalMissing = 0;

      for (const copy of copies) {
        if (missingIdsSet.has(Number(copy.id))) {
          totalMissing += 1;
        } else {
          totalScanned += 1;
        }
      }

      const [res] = await conn.query(
        `INSERT INTO lib_stock_verifications
          (school_id, branch_id, library_id, audit_no, audit_date,
           audit_status, total_expected_copies, total_scanned_copies, total_missing_copies,
           conducted_by, approved_by, remarks, status)
         VALUES (?, ?, ?, ?, ?, 'COMPLETED', ?, ?, ?, ?, ?, ?, 1)`,
        [
          parsedSchoolId,
          parsedBranchId,
          parsedLibraryId,
          auditNo,
          auditDateStr,
          totalExpected,
          totalScanned,
          totalMissing,
          data.user_id ? Number(data.user_id) : null,
          data.user_id ? Number(data.user_id) : null,
          data.remarks ? String(data.remarks).trim() : null,
        ]
      );
      const verificationId = res.insertId;

      for (const copy of copies) {
        const copyIdNum = Number(copy.id);
        const isLostOrMissing = missingIdsSet.has(copyIdNum);
        const isDamaged =
          copy.copy_condition === 'DAMAGED' ||
          copy.availability_status === 'UNDER_REPAIR' ||
          damagedIdsSet.has(copyIdNum);

        let scanResult = 'PRESENT';
        if (isLostOrMissing) scanResult = 'MISSING';
        else if (isDamaged) scanResult = 'DAMAGED_FOUND';

        await conn.query(
          `INSERT INTO lib_stock_verification_items
            (school_id, verification_id, copy_id, expected_status, scan_result, scanned_at)
           VALUES (?, ?, ?, ?, ?, NOW())`,
          [
            parsedSchoolId,
            verificationId,
            copy.id,
            copy.availability_status,
            scanResult,
          ]
        );

        if (missingIdsSet.has(copyIdNum) && !['LOST', 'ISSUED'].includes(copy.availability_status)) {
          // If the copy was on RESERVED_HOLD, re-queue the affected reservation so it is not orphaned pointing to a LOST copy
          if (copy.availability_status === 'RESERVED_HOLD') {
            await conn.query(
              `UPDATE lib_reservations
               SET reservation_status = 'QUEUED', assigned_copy_id = NULL, ready_at = NULL, hold_expires_at = NULL
               WHERE school_id = ? AND branch_id = ? AND assigned_copy_id = ?
                 AND reservation_status = 'READY_FOR_PICKUP' AND status != 4`,
              [parsedSchoolId, parsedBranchId, copyIdNum]
            );
          }
          await conn.query(
            `UPDATE lib_book_copies SET availability_status = 'LOST'
             WHERE id = ? AND school_id = ? AND branch_id = ?`,
            [copy.id, parsedSchoolId, parsedBranchId]
          );
        } else if (damagedIdsSet.has(copyIdNum) && !['LOST', 'ISSUED'].includes(copy.availability_status)) {
          if (copy.availability_status === 'RESERVED_HOLD') {
            await conn.query(
              `UPDATE lib_reservations
               SET reservation_status = 'QUEUED', assigned_copy_id = NULL, ready_at = NULL, hold_expires_at = NULL
               WHERE school_id = ? AND branch_id = ? AND assigned_copy_id = ?
                 AND reservation_status = 'READY_FOR_PICKUP' AND status != 4`,
              [parsedSchoolId, parsedBranchId, copyIdNum]
            );
          }
          await conn.query(
            `UPDATE lib_book_copies
             SET copy_condition = 'DAMAGED',
                 availability_status = CASE WHEN availability_status IN ('AVAILABLE', 'RESERVED_HOLD') THEN 'UNDER_REPAIR' ELSE availability_status END
             WHERE id = ? AND school_id = ? AND branch_id = ?`,
            [copy.id, parsedSchoolId, parsedBranchId]
          );
        }
      }

      await conn.commit();
      return {
        id: verificationId,
        audit_no: auditNo,
        total_expected: totalExpected,
        total_scanned: totalScanned,
        total_missing: totalMissing,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  // =========================================================
  // 4. OVERVIEW METRICS (Dashboard & Reports Integration)
  // =========================================================
  static async getLibraryOverviewMetrics(schoolId, branchId = null) {
    const sId = Number(schoolId);
    const bId = branchId ? Number(branchId) : null;

    const strictBranchFilter = bId ? ' AND branch_id = ?' : '';
    const paramsStrict = bId ? [sId, bId] : [sId];
    const byCategoryParams = bId ? [bId, bId, sId, bId] : [sId];

    const [
      [librariesRow],
      [booksRow],
      [copiesRow],
      [membersRow],
      [overdueRow],
      [reservationsRow],
      [finesRow],
      [byCategoryRows],
      [overdueAlertsRows],
    ] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) AS total_libraries FROM lib_libraries WHERE school_id = ? AND status = 1 ${strictBranchFilter}`,
        paramsStrict
      ),
      pool.query(
        `SELECT COUNT(*) AS total_titles FROM lib_books WHERE school_id = ? AND status = 1 ${strictBranchFilter}`,
        paramsStrict
      ),
      pool.query(
        `SELECT
           COUNT(*) AS total_copies,
           COALESCE(SUM(CASE WHEN availability_status = 'AVAILABLE' AND is_reference_only = 0 THEN 1 ELSE 0 END), 0) AS available_copies,
           COALESCE(SUM(CASE WHEN availability_status = 'ISSUED' THEN 1 ELSE 0 END), 0) AS issued_copies,
           COALESCE(SUM(CASE WHEN availability_status = 'RESERVED_HOLD' THEN 1 ELSE 0 END), 0) AS reserved_copies,
           COALESCE(SUM(CASE WHEN availability_status IN ('LOST', 'UNDER_REPAIR', 'WEEDED') THEN 1 ELSE 0 END), 0) AS unavailable_copies,
           COALESCE(SUM(CASE WHEN availability_status NOT IN ('LOST', 'WEEDED') THEN purchase_price ELSE 0 END), 0) AS total_valuation
         FROM lib_book_copies
         WHERE school_id = ? AND status = 1 ${strictBranchFilter}`,
        paramsStrict
      ),
      pool.query(
        `SELECT COUNT(*) AS active_members FROM lib_members WHERE school_id = ? AND membership_status = 'ACTIVE' AND status != 4 ${strictBranchFilter}`,
        paramsStrict
      ),
      pool.query(
        `SELECT COUNT(*) AS overdue_loans
         FROM lib_circulations
         WHERE school_id = ? AND loan_status IN ('ISSUED', 'OVERDUE') AND due_date < CURDATE() AND status != 4 ${strictBranchFilter}`,
        paramsStrict
      ),
      pool.query(
        `SELECT COUNT(*) AS active_reservations
         FROM lib_reservations
         WHERE school_id = ? AND reservation_status IN ('QUEUED', 'READY_FOR_PICKUP') AND status != 4 ${strictBranchFilter}`,
        paramsStrict
      ),
      pool.query(
        `SELECT
           COALESCE(SUM(CASE WHEN fine_status IN ('UNPAID', 'PARTIAL') THEN 1 ELSE 0 END), 0) AS unpaid_fines_count,
           COALESCE(SUM(CASE WHEN fine_status IN ('UNPAID', 'PARTIAL') THEN balance_amount ELSE 0 END), 0) AS unpaid_fines_amount,
           COALESCE(SUM(paid_amount), 0) AS collected_fines_amount
         FROM lib_fines
         WHERE school_id = ? AND status != 4 ${strictBranchFilter}`,
        paramsStrict
      ),
      pool.query(
        `SELECT c.id, c.category_name, c.category_code,
                COUNT(DISTINCT bk.id) AS titles_count,
                COUNT(bc.id) AS copies_count,
                COALESCE(SUM(CASE WHEN bc.availability_status = 'ISSUED' THEN 1 ELSE 0 END), 0) AS issued_count
         FROM lib_categories c
         LEFT JOIN lib_books bk ON bk.category_id = c.id AND bk.school_id = c.school_id AND bk.status = 1 ${bId ? 'AND bk.branch_id = ?' : ''}
         LEFT JOIN lib_book_copies bc ON bc.book_id = bk.id AND bc.school_id = c.school_id AND bc.status = 1 ${bId ? 'AND bc.branch_id = ?' : ''}
         WHERE c.school_id = ? AND c.status = 1 ${bId ? 'AND c.branch_id = ?' : ''}
         GROUP BY c.id, c.category_name, c.category_code
         ORDER BY copies_count DESC, c.category_name ASC
         LIMIT 8`,
        byCategoryParams
      ),
      pool.query(
        `SELECT c.id, c.loan_no AS circulation_no, c.due_date,
                DATEDIFF(CURDATE(), c.due_date) AS days_overdue,
                bc.accession_no, bk.title AS book_title,
                m.library_card_no, m.member_type,
                CASE
                  WHEN m.member_type = 'STUDENT' THEN CONCAT(COALESCE(sm.first_name, ''), ' ', COALESCE(sm.last_name, ''))
                  WHEN m.member_type = 'TEACHER' THEN CONCAT(COALESCE(tm.first_name, ''), ' ', COALESCE(tm.last_name, ''))
                  ELSE CONCAT(COALESCE(um.first_name, ''), ' ', COALESCE(um.last_name, ''))
                END AS member_name
         FROM lib_circulations c
         INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
         INNER JOIN lib_books bk ON bc.book_id = bk.id
         INNER JOIN lib_members m ON c.member_id = m.id
         LEFT JOIN student_master sm ON m.student_id = sm.id
         LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
         LEFT JOIN user_master um ON m.user_id = um.id
         WHERE c.school_id = ? AND c.loan_status IN ('ISSUED', 'OVERDUE') AND c.due_date < CURDATE()
               AND c.status != 4 ${bId ? 'AND c.branch_id = ?' : ''}
         ORDER BY c.due_date ASC
         LIMIT 6`,
        paramsStrict
      ),
    ]);

    return {
      totalLibraries: Number(librariesRow[0]?.total_libraries || 0),
      totalTitles: Number(booksRow[0]?.total_titles || 0),
      totalCopies: Number(copiesRow[0]?.total_copies || 0),
      availableCopies: Number(copiesRow[0]?.available_copies || 0),
      issuedCopies: Number(copiesRow[0]?.issued_copies || 0),
      reservedCopies: Number(copiesRow[0]?.reserved_copies || 0),
      unavailableCopies: Number(copiesRow[0]?.unavailable_copies || 0),
      totalValuation: Number(copiesRow[0]?.total_valuation || 0),
      activeMembersCount: Number(membersRow[0]?.active_members || 0),
      overdueLoansCount: Number(overdueRow[0]?.overdue_loans || 0),
      activeReservationsCount: Number(reservationsRow[0]?.active_reservations || 0),
      unpaidFinesCount: Number(finesRow[0]?.unpaid_fines_count || 0),
      unpaidFinesAmount: Number(finesRow[0]?.unpaid_fines_amount || 0),
      collectedFinesAmount: Number(finesRow[0]?.collected_fines_amount || 0),
      byCategory: byCategoryRows || [],
      overdueAlerts: overdueAlertsRows || [],
    };
  }
}

module.exports = LibraryFineAuditReportModel;
