const { pool } = require('../config/db.config');
const LibrarySettingModel = require('./librarySetting.model');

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
              c.loan_no AS circulation_no, c.due_date, c.returned_at AS return_date,
              bc.accession_no,
              bk.title AS book_title,
              m.library_card_no, m.member_type,
              CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT(COALESCE(sm.first_name, ''), ' ', COALESCE(sm.last_name, ''))
                WHEN m.member_type = 'TEACHER' THEN CONCAT(COALESCE(tm.first_name, ''), ' ', COALESCE(tm.last_name, ''))
                ELSE CONCAT(COALESCE(um.first_name, ''), ' ', COALESCE(um.last_name, ''))
              END AS member_name,
              fi.invoice_no, fi.title AS invoice_title, fi.status AS invoice_status
       FROM lib_fines f
       INNER JOIN lib_circulations c ON f.circulation_id = c.id
       INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
       INNER JOIN lib_books bk ON bc.book_id = bk.id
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

  static async settleOrWaiveFine(schoolId, fineId, data) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [[fine]] = await conn.query(
        `SELECT * FROM lib_fines WHERE id = ? AND school_id = ? FOR UPDATE`,
        [Number(fineId), Number(schoolId)]
      );
      if (!fine) throw new Error('Library fine record not found.');
      if (['PAID', 'WAIVED'].includes(fine.fine_status)) {
        throw new Error(`This fine is already ${fine.fine_status}.`);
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
            `UPDATE fee_invoices SET concession_amount = subtotal, total_amount = 0, due_amount = 0, status = 'paid' WHERE id = ? AND school_id = ?`,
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
                 status = CASE WHEN total_amount - ? <= 0 THEN 'paid' ELSE 'partial' END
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
       INNER JOIN lib_circulations c ON f.circulation_id = c.id
       INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
       INNER JOIN lib_books bk ON bc.book_id = bk.id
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
        `SELECT id, availability_status FROM lib_book_copies
         WHERE school_id = ? AND library_id = ? AND status = 1`,
        [Number(schoolId), Number(data.library_id)]
      );

      const missingIdsSet = new Set(Array.isArray(data.missing_copy_ids) ? data.missing_copy_ids.map(Number) : []);
      const damagedIdsSet = new Set(Array.isArray(data.damaged_copy_ids) ? data.damaged_copy_ids.map(Number) : []);

      const totalExpected = copies.length;
      let totalScanned = 0;
      let totalMissing = 0;

      for (const copy of copies) {
        if (missingIdsSet.has(copy.id)) {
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
        let scanResult = 'PRESENT';
        if (missingIdsSet.has(copy.id)) scanResult = 'MISSING';
        else if (damagedIdsSet.has(copy.id)) scanResult = 'DAMAGED_FOUND';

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
