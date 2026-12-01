const { pool } = require('../config/db.config');
const LibrarySettingModel = require('./librarySetting.model');
const { parsePagination, buildPagination } = require('../utils/pagination.util');

class LibraryFineAuditReportModel {
  // =========================================================
  // 1. FINES & WAIVERS (lib_fines)
  // =========================================================
  static async getFines(schoolId, { branchId = null, memberId = null, fineStatus = null } = {}) {
    const params = [Number(schoolId)];
    let filterSql = '';
    if (branchId) {
      filterSql += ' AND f.branch_id = ?';
      params.push(Number(branchId));
    }
    if (memberId) {
      filterSql += ' AND f.member_id = ?';
      params.push(Number(memberId));
    }
    if (fineStatus) {
      filterSql += ' AND f.fine_status = ?';
      params.push(String(fineStatus));
    }

    const [rows] = await pool.query(
      `SELECT f.*,
              f.assessed_amount AS fine_amount,
              c.loan_no AS circulation_no, c.issued_at AS issue_date, c.due_date, c.returned_at AS return_date,
              c.return_condition, c.loan_status, c.remarks AS circulation_remarks,
              bc.accession_no,
              bk.title AS book_title,
              m.library_card_no, m.member_type,
              CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT(COALESCE(sm.first_name, ''), ' ', COALESCE(sm.last_name, ''))
                WHEN m.member_type = 'TEACHER' THEN CONCAT(COALESCE(tm.first_name, ''), ' ', COALESCE(tm.last_name, ''))
                ELSE CONCAT(COALESCE(um.first_name, ''), ' ', COALESCE(um.last_name, ''))
              END AS member_name,
              fi.invoice_no, fi.title AS invoice_title, fi.status AS invoice_status,
              fi.total_amount AS invoice_total_amount, fi.paid_amount AS invoice_paid_amount, fi.due_amount AS invoice_due_amount
       FROM lib_fines f
       LEFT JOIN lib_circulations c ON f.circulation_id = c.id
       LEFT JOIN lib_book_copies bc ON c.copy_id = bc.id
       LEFT JOIN lib_books bk ON bc.book_id = bk.id
       INNER JOIN lib_members m ON f.member_id = m.id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       LEFT JOIN fee_invoices fi ON f.fee_invoice_id = fi.id
       WHERE f.school_id = ? AND f.status != 4 ${filterSql}
       ORDER BY f.id DESC`,
      params
    );
    return rows;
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
    const [[stuRow]] = await conn.query(
      `SELECT class, section FROM student_master WHERE id = ? AND school_id = ? LIMIT 1`,
      [Number(studentId), Number(schoolId)]
    );
    if (!stuRow?.class) return null;

    let ayId = academicYearId ? Number(academicYearId) : null;
    if (!ayId) {
      const [[ayRow]] = await conn.query(
        `SELECT id FROM academic_year_master WHERE school_id = ? AND status = 1 ORDER BY is_current DESC, id DESC LIMIT 1`,
        [Number(schoolId)]
      );
      ayId = ayRow?.id || null;
    }
    if (!ayId) return null;

    const [[libComp]] = await conn.query(
      `SELECT id, name
       FROM fee_components
       WHERE school_id = ? AND status = 1
         AND (UPPER(code) = 'LF' OR LOWER(name) LIKE '%library%')
       ORDER BY (branch_id = ?) DESC, id ASC
       LIMIT 1`,
      [Number(schoolId), branchId ? Number(branchId) : 0]
    );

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

  static async createManualFine(schoolId, data) {
    const memberId = Number(data.member_id);
    const fineType = String(data.fine_type || '').toUpperCase();
    const amount = Number(Number(data.amount).toFixed(2));
    const allowedTypes = ['OVERDUE', 'DAMAGE', 'LOST_BOOK'];

    if (!memberId) {
      const err = new Error('Please select a library member.');
      err.statusCode = 400;
      throw err;
    }
    if (!allowedTypes.includes(fineType)) {
      const err = new Error('Please select a valid fine type.');
      err.statusCode = 400;
      throw err;
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      const err = new Error('Fine amount must be greater than zero.');
      err.statusCode = 400;
      throw err;
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [[member]] = await conn.query(
        `SELECT id, branch_id, member_type, student_id
         FROM lib_members
         WHERE id = ? AND school_id = ? AND status != 4
         LIMIT 1`,
        [memberId, Number(schoolId)]
      );
      if (!member) {
        const err = new Error('Library member not found.');
        err.statusCode = 404;
        throw err;
      }

      const branchId = data.branch_id ? Number(data.branch_id) : member.branch_id;
      const fineNo = await LibrarySettingModel.generateVoucherNumber(
        schoolId,
        'lib_fines',
        'fine_no',
        'fine_prefix',
        'FINE',
        conn
      );

      const now = new Date();
      const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      const dueDate = data.due_date || todayStr;

      let feeInvoiceId = null;
      if (member.member_type === 'STUDENT' && member.student_id) {
        feeInvoiceId = await this.createStudentFineInvoice(conn, {
          schoolId,
          branchId,
          studentId: member.student_id,
          fineNo,
          fineType,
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
         VALUES (?, ?, ?, NULL, ?, ?, 0, ?, 0, 0, 'UNPAID', ?, ?, 1)`,
        [
          Number(schoolId),
          branchId,
          fineNo,
          member.id,
          fineType,
          amount,
          feeInvoiceId,
          data.remarks ? String(data.remarks).trim() : null,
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

  static async settleOrWaiveFine(schoolId, fineId, data) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [[fine]] = await conn.query(
        `SELECT * FROM lib_fines WHERE id = ? AND school_id = ? FOR UPDATE`,
        [Number(fineId), Number(schoolId)]
      );
      if (!fine) {
        const err = new Error('Library fine record not found.');
        err.statusCode = 404;
        throw err;
      }
      if (['PAID', 'WAIVED'].includes(fine.fine_status)) {
        const err = new Error(`This fine is already ${fine.fine_status}.`);
        err.statusCode = 400;
        throw err;
      }

      const action = String(data.action || 'PAY').toUpperCase();
      const remaining = Number(
        (Number(fine.assessed_amount) - Number(fine.paid_amount) - Number(fine.waived_amount)).toFixed(2)
      );

      if (action === 'WAIVE') {
        const waiveAmt = data.amount !== undefined ? Math.min(remaining, Number(data.amount)) : remaining;
        const newWaived = Number((Number(fine.waived_amount) + waiveAmt).toFixed(2));
        const newStatus = Number(fine.paid_amount) + newWaived >= Number(fine.assessed_amount) ? 'WAIVED' : 'PARTIAL';

        await conn.query(
          `UPDATE lib_fines
           SET waived_amount = ?,
               fine_status = ?,
               waived_by = ?,
               waiver_reason = ?
           WHERE id = ? AND school_id = ?`,
          [
            newWaived,
            newStatus,
            data.user_id ? Number(data.user_id) : null,
            data.waiver_reason || 'Approved library fine waiver',
            fine.id,
            Number(schoolId),
          ]
        );

        if (fine.fee_invoice_id && newStatus === 'WAIVED') {
          await conn.query(
            `UPDATE fee_invoices SET concession_amount = subtotal, total_amount = 0, due_amount = 0, status = 'Paid' WHERE id = ? AND school_id = ?`,
            [fine.fee_invoice_id, Number(schoolId)]
          );
        }
      } else {
        const payAmt = data.amount !== undefined ? Math.min(remaining, Number(data.amount)) : remaining;
        const newPaid = Number((Number(fine.paid_amount) + payAmt).toFixed(2));
        const newStatus = newPaid + Number(fine.waived_amount) >= Number(fine.assessed_amount) ? 'PAID' : 'PARTIAL';

        await conn.query(
          `UPDATE lib_fines
           SET paid_amount = ?,
               fine_status = ?,
               remarks = COALESCE(?, remarks)
           WHERE id = ? AND school_id = ?`,
          [newPaid, newStatus, data.remarks || null, fine.id, Number(schoolId)]
        );

        if (fine.fee_invoice_id) {
          await conn.query(
            `UPDATE fee_invoices
             SET paid_amount = ?,
                 due_amount = GREATEST(0, total_amount - ?),
                 status = CASE WHEN total_amount - ? <= 0 THEN 'Paid' ELSE 'Partial' END
             WHERE id = ? AND school_id = ?`,
            [newPaid, newPaid, newPaid, fine.fee_invoice_id, Number(schoolId)]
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

  // =========================================================
  // 2. NO-DUES CLEARANCE (TC & Staff Exit Gate)
  // =========================================================
  static async checkLibraryNoDues(schoolId, { memberType = 'STUDENT', memberRefId } = {}) {
    const settings = await LibrarySettingModel.getSettings(schoolId);
    const cleanType = String(memberType || 'STUDENT').toUpperCase();
    const refCol = cleanType === 'STUDENT' ? 'student_id' : cleanType === 'TEACHER' ? 'teacher_id' : 'user_id';

    const [members] = await pool.query(
      `SELECT id, library_card_no, membership_status FROM lib_members
       WHERE school_id = ? AND member_type = ? AND ${refCol} = ? AND status != 4 LIMIT 1`,
      [Number(schoolId), cleanType, Number(memberRefId)]
    );

    if (members.length === 0) {
      return {
        isEnrolled: false,
        unreturnedBooksCount: 0,
        unreturnedBooks: [],
        unpaidFinesCount: 0,
        unpaidFinesTotal: 0,
        unpaidFines: [],
        isCleared: true,
        blockCertificateGeneration: false,
      };
    }

    const member = members[0];

    const [activeLoans] = await pool.query(
      `SELECT c.id, c.loan_no AS circulation_no, c.issued_at AS issue_date, c.due_date, c.loan_status,
              bc.accession_no, bc.barcode_code, bk.title AS book_title
       FROM lib_active_loans al
       INNER JOIN lib_circulations c ON al.circulation_id = c.id
       INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
       INNER JOIN lib_books bk ON bc.book_id = bk.id
       WHERE al.school_id = ? AND al.member_id = ?`,
      [Number(schoolId), member.id]
    );

    const [unpaidFines] = await pool.query(
      `SELECT f.id, f.fine_no, f.fine_type, f.assessed_amount AS fine_amount, f.paid_amount, f.waived_amount,
              f.balance_amount AS balance_due,
              f.fine_status, bc.accession_no, bk.title AS book_title
       FROM lib_fines f
       LEFT JOIN lib_circulations c ON f.circulation_id = c.id
       LEFT JOIN lib_book_copies bc ON c.copy_id = bc.id
       LEFT JOIN lib_books bk ON bc.book_id = bk.id
       WHERE f.school_id = ? AND f.member_id = ? AND f.fine_status IN ('UNPAID', 'PARTIAL') AND f.status != 4`,
      [Number(schoolId), member.id]
    );

    const unpaidFinesTotal = unpaidFines.reduce((acc, r) => acc + Number(r.balance_due || 0), 0);
    const isCleared = activeLoans.length === 0 && unpaidFines.length === 0;
    const enforceGate = Boolean(settings?.block_tc_on_unreturned_books ?? 1);

    return {
      isEnrolled: true,
      memberId: member.id,
      libraryCardNo: member.library_card_no,
      unreturnedBooksCount: activeLoans.length,
      unreturnedBooks: activeLoans,
      unpaidFinesCount: unpaidFines.length,
      unpaidFinesTotal: Number(unpaidFinesTotal.toFixed(2)),
      unpaidFines,
      isCleared,
      blockCertificateGeneration: enforceGate && !isCleared,
    };
  }

  // =========================================================
  // 3. SHELF STOCK VERIFICATION / AUDITS (lib_stock_verifications)
  // =========================================================
  static async getAudits(schoolId, { branchId = null, libraryId = null } = {}) {
    const params = [Number(schoolId)];
    let filterSql = '';
    if (branchId) {
      filterSql += ' AND sv.branch_id = ?';
      params.push(Number(branchId));
    }
    if (libraryId) {
      filterSql += ' AND sv.library_id = ?';
      params.push(Number(libraryId));
    }

    const [rows] = await pool.query(
      `SELECT sv.*,
              sv.total_expected_copies AS total_expected,
              sv.total_scanned_copies AS total_scanned,
              sv.total_missing_copies AS total_missing,
              l.library_name, l.library_code,
              CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')) AS started_by_name
       FROM lib_stock_verifications sv
       INNER JOIN lib_libraries l ON sv.library_id = l.id
       LEFT JOIN user_master u ON sv.conducted_by = u.id
       WHERE sv.school_id = ? AND sv.status != 4 ${filterSql}
       ORDER BY sv.id DESC`,
      params
    );
    return rows;
  }

  static async getAuditDetails(schoolId, auditId, query = {}) {
    const sId = Number(schoolId);
    const aId = Number(auditId);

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
       WHERE sv.id = ? AND sv.school_id = ? AND sv.status != 4
       LIMIT 1`,
      [aId, sId]
    );

    if (!audit) {
      const err = new Error('Shelf stock verification audit record not found.');
      err.statusCode = 404;
      throw err;
    }

    // Parse server-side pagination for Physical Copy Audit Breakdown (copy_*) and Circulation Ledger (circ_*)
    const copyPag = parsePagination(
      { page: query.copy_page || query.page, limit: query.copy_limit || query.limit },
      { defaultLimit: 10, maxLimit: 100 }
    );
    const circPag = parsePagination(
      { page: query.circ_page || query.page, limit: query.circ_limit || query.limit },
      { defaultLimit: 10, maxLimit: 5000 }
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
      const q = `%${String(query.copy_search).trim()}%`;
      copyFilterSql +=
        ' AND (bc.accession_no LIKE ? OR bc.barcode_code LIKE ? OR bk.title LIKE ? OR c.category_name LIKE ?)';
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
          " AND (c.loan_status = 'LOST_REPORTED' OR c.return_condition = 'LOST' OR bc.availability_status = 'LOST')";
      } else if (qf === 'FINED') {
        circFilterSql +=
          ' AND EXISTS (SELECT 1 FROM lib_fines f WHERE f.circulation_id = c.id AND f.school_id = c.school_id AND f.status != 4 AND f.assessed_amount > 0)';
      }
    }
    if (query.circ_search && String(query.circ_search).trim()) {
      const q = `%${String(query.circ_search).trim()}%`;
      circFilterSql += ` AND (c.loan_no LIKE ? OR bc.accession_no LIKE ? OR bc.barcode_code LIKE ?
                              OR bk.title LIKE ? OR cat.category_name LIKE ? OR m.library_card_no LIKE ?
                              OR sm.first_name LIKE ? OR sm.last_name LIKE ?
                              OR tm.first_name LIKE ? OR tm.last_name LIKE ?
                              OR um.first_name LIKE ? OR um.last_name LIKE ?)`;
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
              COUNT(DISTINCT CASE WHEN c.loan_status = 'LOST_REPORTED' OR c.return_condition = 'LOST' OR bc.availability_status = 'LOST' THEN c.id END) AS lost_loans_count,
              COUNT(DISTINCT CASE WHEN EXISTS (
                SELECT 1 FROM lib_fines f2
                WHERE f2.circulation_id = c.id AND f2.school_id = c.school_id AND f2.status != 4 AND f2.assessed_amount > 0
              ) THEN c.id END) AS fined_loans_count,
              COALESCE((SELECT SUM(f.assessed_amount)
                        FROM lib_fines f
                        INNER JOIN lib_circulations cf ON f.circulation_id = cf.id
                        WHERE cf.school_id = ? AND cf.library_id = ? AND f.status != 4), 0) AS total_fines_assessed,
              COALESCE((SELECT SUM(f.paid_amount)
                        FROM lib_fines f
                        INNER JOIN lib_circulations cf ON f.circulation_id = cf.id
                        WHERE cf.school_id = ? AND cf.library_id = ? AND f.status != 4), 0) AS total_fines_paid,
              COALESCE((SELECT SUM(f.waived_amount)
                        FROM lib_fines f
                        INNER JOIN lib_circulations cf ON f.circulation_id = cf.id
                        WHERE cf.school_id = ? AND cf.library_id = ? AND f.status != 4), 0) AS total_fines_waived,
              COALESCE((SELECT SUM(f.balance_amount)
                        FROM lib_fines f
                        INNER JOIN lib_circulations cf ON f.circulation_id = cf.id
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
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const auditNo = await LibrarySettingModel.generateVoucherNumber(
        schoolId,
        'lib_stock_verifications',
        'audit_no',
        'audit_prefix',
        'LAUD',
        conn
      );

      let branchId = data.branch_id ? Number(data.branch_id) : null;
      if (!branchId && data.library_id) {
        const [[lib]] = await conn.query(
          `SELECT branch_id FROM lib_libraries WHERE id = ? AND school_id = ? LIMIT 1`,
          [Number(data.library_id), Number(schoolId)]
        );
        branchId = lib?.branch_id || 1;
      }

      const [copies] = await conn.query(
        `SELECT id, availability_status, copy_condition FROM lib_book_copies
         WHERE school_id = ? AND library_id = ? AND status = 1`,
        [Number(schoolId), Number(data.library_id)]
      );

      const missingIdsSet = new Set(Array.isArray(data.missing_copy_ids) ? data.missing_copy_ids.map(Number) : []);
      const damagedIdsSet = new Set(Array.isArray(data.damaged_copy_ids) ? data.damaged_copy_ids.map(Number) : []);

      const totalExpected = copies.length;
      let totalScanned = 0;
      let totalMissing = 0;

      for (const copy of copies) {
        const isLostOrMissing =
          copy.availability_status === 'LOST' || missingIdsSet.has(Number(copy.id));
        if (isLostOrMissing) {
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
          Number(schoolId),
          branchId || 1,
          Number(data.library_id),
          auditNo,
          data.audit_date || new Date().toISOString().slice(0, 10),
          totalExpected,
          totalScanned,
          totalMissing,
          data.user_id ? Number(data.user_id) : null,
          data.user_id ? Number(data.user_id) : null,
          data.remarks || null,
        ]
      );
      const verificationId = res.insertId;

      for (const copy of copies) {
        const isLostOrMissing =
          copy.availability_status === 'LOST' || missingIdsSet.has(Number(copy.id));
        const isDamaged =
          copy.copy_condition === 'DAMAGED' ||
          copy.availability_status === 'UNDER_REPAIR' ||
          damagedIdsSet.has(Number(copy.id));

        let scanResult = 'PRESENT';
        if (isLostOrMissing) scanResult = 'MISSING';
        else if (isDamaged) scanResult = 'DAMAGED_FOUND';

        await conn.query(
          `INSERT INTO lib_stock_verification_items
            (school_id, verification_id, copy_id, expected_status, scan_result, scanned_at)
           VALUES (?, ?, ?, ?, ?, NOW())`,
          [
            Number(schoolId),
            verificationId,
            copy.id,
            copy.availability_status,
            scanResult,
          ]
        );

        if (missingIdsSet.has(Number(copy.id)) && !['LOST', 'ISSUED'].includes(copy.availability_status)) {
          await conn.query(
            `UPDATE lib_book_copies SET availability_status = 'LOST' WHERE id = ? AND school_id = ?`,
            [copy.id, Number(schoolId)]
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

    const sharedBranchFilter = bId ? ' AND (branch_id = ? OR branch_id IS NULL)' : '';
    const strictBranchFilter = bId ? ' AND branch_id = ?' : '';
    const paramsShared = bId ? [sId, bId] : [sId];
    const paramsStrict = bId ? [sId, bId] : [sId];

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
        `SELECT COUNT(*) AS total_libraries FROM lib_libraries WHERE school_id = ? AND status = 1 ${sharedBranchFilter}`,
        paramsShared
      ),
      pool.query(
        `SELECT COUNT(*) AS total_titles FROM lib_books WHERE school_id = ? AND status = 1 ${sharedBranchFilter}`,
        paramsShared
      ),
      pool.query(
        `SELECT
           COUNT(*) AS total_copies,
           COALESCE(SUM(CASE WHEN availability_status = 'AVAILABLE' THEN 1 ELSE 0 END), 0) AS available_copies,
           COALESCE(SUM(CASE WHEN availability_status = 'ISSUED' THEN 1 ELSE 0 END), 0) AS issued_copies,
           COALESCE(SUM(CASE WHEN availability_status = 'RESERVED_HOLD' THEN 1 ELSE 0 END), 0) AS reserved_copies,
           COALESCE(SUM(CASE WHEN availability_status IN ('LOST', 'UNDER_REPAIR', 'WEEDED') THEN 1 ELSE 0 END), 0) AS unavailable_copies,
           COALESCE(SUM(purchase_price), 0) AS total_valuation
         FROM lib_book_copies
         WHERE school_id = ? AND status = 1 ${sharedBranchFilter}`,
        paramsShared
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
           COUNT(*) AS unpaid_fines_count,
           COALESCE(SUM(balance_amount), 0) AS unpaid_fines_amount,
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
         LEFT JOIN lib_books bk ON bk.category_id = c.id AND bk.school_id = c.school_id AND bk.status = 1
         LEFT JOIN lib_book_copies bc ON bc.book_id = bk.id AND bc.school_id = c.school_id AND bc.status = 1
         WHERE c.school_id = ? AND c.status = 1 ${bId ? 'AND (c.branch_id = ? OR c.branch_id IS NULL)' : ''}
         GROUP BY c.id, c.category_name, c.category_code
         ORDER BY copies_count DESC, c.category_name ASC
         LIMIT 8`,
        paramsShared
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
