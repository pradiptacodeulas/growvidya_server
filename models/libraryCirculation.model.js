const { pool } = require('../config/db.config');
const LibrarySettingModel = require('./librarySetting.model');

const createValidationError = (message, statusCode = 400) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
};

class LibraryCirculationModel {
  // =========================================================
  // 1. LIBRARY MEMBERS (lib_members)
  // =========================================================
  static async getMembers(schoolId, { branchId = null, memberType = null, membershipStatus = null, search = null } = {}) {
    const params = [Number(schoolId)];
    let filterSql = '';
    if (branchId) {
      filterSql += ' AND m.branch_id = ?';
      params.push(Number(branchId));
    }
    if (memberType) {
      filterSql += ' AND m.member_type = ?';
      params.push(String(memberType));
    }
    if (membershipStatus) {
      filterSql += ' AND m.membership_status = ?';
      params.push(String(membershipStatus));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      filterSql += ` AND (m.library_card_no LIKE ? OR sm.first_name LIKE ? OR sm.last_name LIKE ? OR sm.admission_number LIKE ?
                          OR tm.first_name LIKE ? OR tm.last_name LIKE ? OR um.first_name LIKE ? OR um.last_name LIKE ?)`;
      params.push(q, q, q, q, q, q, q, q);
    }

    const [rows] = await pool.query(
      `SELECT m.*,
              sch.school_name,
              sch.school_code,
              sch.school_logo,
              sch.city AS school_city,
              sch.phone_number AS school_phone,
              p.policy_name, p.max_books_allowed,
              p.loan_duration_days AS max_loan_days,
              p.max_renewals,
              p.fine_per_day,
              CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT(COALESCE(sm.first_name, ''), ' ', COALESCE(sm.last_name, ''))
                WHEN m.member_type = 'TEACHER' THEN CONCAT(COALESCE(tm.first_name, ''), ' ', COALESCE(tm.last_name, ''))
                ELSE CONCAT(COALESCE(um.first_name, ''), ' ', COALESCE(um.last_name, ''))
              END AS member_name,
              CASE
                WHEN m.member_type = 'STUDENT' THEN sm.admission_number
                WHEN m.member_type = 'TEACHER' THEN tm.email_address
                ELSE um.email
              END AS identifier_info,
              CASE
                WHEN m.member_type = 'STUDENT' THEN sm.primary_contact_number
                WHEN m.member_type = 'TEACHER' THEN tm.primary_contact_number
                ELSE um.phone
              END AS member_phone,
              CASE
                WHEN m.member_type = 'STUDENT' THEN sm.picture
                WHEN m.member_type = 'TEACHER' THEN tm.picture
                ELSE um.picture
              END AS member_picture,
              CASE
                WHEN m.member_type = 'STUDENT' THEN (
                  SELECT CONCAT_WS(', ',
                    NULLIF(TRIM(sa.address1), ''),
                    NULLIF(TRIM(sa.address2), ''),
                    ct.name,
                    st.state,
                    CASE WHEN NULLIF(TRIM(sa.postal_code), '') IS NOT NULL THEN CONCAT('PIN - ', TRIM(sa.postal_code)) ELSE NULL END
                  )
                  FROM student_address sa
                  LEFT JOIN cities ct ON sa.city = ct.id
                  LEFT JOIN states st ON sa.state = st.id_state AND st.country_id = COALESCE(sa.country, 101)
                  WHERE sa.student_id = m.student_id
                  ORDER BY sa.id ASC
                  LIMIT 1
                )
                WHEN m.member_type = 'TEACHER' THEN COALESCE(
                  (
                    SELECT CONCAT_WS(', ',
                      NULLIF(TRIM(ta.address1), ''),
                      NULLIF(TRIM(ta.address2), ''),
                      ct.name,
                      st.state,
                      CASE WHEN NULLIF(TRIM(ta.postal_code), '') IS NOT NULL THEN CONCAT('PIN - ', TRIM(ta.postal_code)) ELSE NULL END
                    )
                    FROM teacher_address ta
                    LEFT JOIN cities ct ON ta.city = ct.id
                    LEFT JOIN states st ON ta.state = st.id_state AND st.country_id = COALESCE(ta.country, 101)
                    WHERE ta.teacher_id = m.teacher_id AND ta.status != 4
                    ORDER BY ta.id ASC
                    LIMIT 1
                  ),
                  CONCAT_WS(', ',
                    NULLIF(TRIM(tm.address1), ''),
                    NULLIF(TRIM(tm.address2), ''),
                    CASE WHEN NULLIF(TRIM(tm.postal_code), '') IS NOT NULL THEN CONCAT('PIN - ', TRIM(tm.postal_code)) ELSE NULL END
                  )
                )
                ELSE (
                  SELECT CONCAT_WS(', ', ct.name, st.state)
                  FROM user_master um2
                  LEFT JOIN cities ct ON um2.city = ct.id
                  LEFT JOIN states st ON um2.state_id = st.id_state AND st.country_id = COALESCE(um2.country_id, 101)
                  WHERE um2.id = m.user_id
                  LIMIT 1
                )
              END AS member_address,
              CASE
                WHEN m.member_type = 'STUDENT' THEN (
                  SELECT COALESCE(
                    NULLIF(TRIM(pg.phone), ''),
                    NULLIF(TRIM(pf.phone), ''),
                    NULLIF(TRIM(pm.phone), '')
                  )
                  FROM student_to_parent stp
                  LEFT JOIN parent_master pg ON stp.guardian_id = pg.id
                  LEFT JOIN parent_master pf ON stp.father_id = pf.id
                  LEFT JOIN parent_master pm ON stp.mother_id = pm.id
                  WHERE stp.student_id = m.student_id AND stp.status != 4
                  ORDER BY stp.id ASC
                  LIMIT 1
                )
                ELSE NULL
              END AS guardian_phone,
              cm.class_name,
              sec.section_name,
              (SELECT COUNT(*) FROM lib_active_loans al WHERE al.member_id = m.id AND al.school_id = m.school_id) AS active_loans_count,
              (SELECT COALESCE(SUM(f.balance_amount), 0)
               FROM lib_fines f
               WHERE f.member_id = m.id AND f.school_id = m.school_id AND f.fine_status IN ('UNPAID', 'PARTIAL')) AS unpaid_fine_balance
       FROM lib_members m
       INNER JOIN lib_member_policies p ON m.policy_id = p.id
       LEFT JOIN school_master sch ON m.school_id = sch.id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN class_master cm ON sm.class = cm.id
       LEFT JOIN section_master sec ON sm.section = sec.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       WHERE m.school_id = ? AND m.status != 4 ${filterSql}
       ORDER BY m.id DESC`,
      params
    );
    return rows;
  }

  static async enrollMember(schoolId, data) {
    const memberType = String(data.member_type || 'STUDENT').toUpperCase();
    let studentId = null;
    let teacherId = null;
    let userId = null;
    let refId = null;

    if (memberType === 'STUDENT') {
      studentId = Number(data.student_id || data.member_ref_id);
      refId = studentId;
      if (!studentId) throw createValidationError('student_id is required for STUDENT member enrollment.');
    } else if (memberType === 'TEACHER') {
      teacherId = Number(data.teacher_id || data.member_ref_id);
      refId = teacherId;
      if (!teacherId) throw createValidationError('teacher_id is required for TEACHER member enrollment.');
    } else if (memberType === 'STAFF') {
      userId = Number(data.user_id || data.member_ref_id);
      refId = userId;
      if (!userId) throw createValidationError('user_id is required for STAFF member enrollment.');
    } else {
      throw createValidationError('Invalid member_type.');
    }

    const prefix = memberType === 'STUDENT' ? 'LIB-STU' : memberType === 'TEACHER' ? 'LIB-TCH' : 'LIB-STF';
    const cardNo = data.library_card_no
      ? String(data.library_card_no).trim().toUpperCase()
      : `${prefix}-${schoolId}-${String(refId).padStart(5, '0')}`;

    let branchId = data.branch_id ? Number(data.branch_id) : null;
    if (!branchId) {
      const [[bRow]] = await pool.query(
        `SELECT id FROM branch_master WHERE school_id = ? ORDER BY is_main_branch DESC, id ASC LIMIT 1`,
        [Number(schoolId)]
      );
      branchId = bRow?.id || 1;
    }

    const [result] = await pool.query(
      `INSERT INTO lib_members
        (school_id, branch_id, policy_id, member_type, student_id, teacher_id, user_id,
         library_card_no, joined_date, membership_status, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        Number(schoolId),
        branchId,
        Number(data.policy_id),
        memberType,
        studentId,
        teacherId,
        userId,
        cardNo,
        data.joined_date || new Date().toISOString().slice(0, 10),
        data.membership_status || 'ACTIVE',
      ]
    );
    return result.insertId;
  }

  static async updateMember(schoolId, id, data) {
    const [result] = await pool.query(
      `UPDATE lib_members
       SET policy_id = COALESCE(?, policy_id),
           membership_status = COALESCE(?, membership_status)
       WHERE id = ? AND school_id = ?`,
      [
        data.policy_id ? Number(data.policy_id) : null,
        data.membership_status || null,
        Number(id),
        Number(schoolId),
      ]
    );
    return result.affectedRows > 0;
  }

  // =========================================================
  // 2. CIRCULATIONS: ISSUE, RENEW, RETURN (lib_circulations)
  // =========================================================
  static async getCirculations(schoolId, { branchId = null, libraryId = null, memberId = null, loanStatus = null, search = null } = {}) {
    const params = [Number(schoolId)];
    let filterSql = '';
    if (branchId) {
      filterSql += ' AND c.branch_id = ?';
      params.push(Number(branchId));
    }
    if (libraryId) {
      filterSql += ' AND c.library_id = ?';
      params.push(Number(libraryId));
    }
    if (memberId) {
      filterSql += ' AND c.member_id = ?';
      params.push(Number(memberId));
    }
    if (loanStatus) {
      filterSql += ' AND c.loan_status = ?';
      params.push(String(loanStatus));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      filterSql += ` AND (c.loan_no LIKE ? OR bc.accession_no LIKE ? OR bc.barcode_code LIKE ?
                          OR bk.title LIKE ? OR m.library_card_no LIKE ?
                          OR sm.first_name LIKE ? OR sm.last_name LIKE ?
                          OR tm.first_name LIKE ? OR tm.last_name LIKE ?)`;
      params.push(q, q, q, q, q, q, q, q, q);
    }

    const [rows] = await pool.query(
      `SELECT c.*,
              c.loan_no AS circulation_no,
              c.issued_at AS issue_date,
              c.returned_at AS return_date,
              bc.accession_no, bc.barcode_code, bc.copy_condition,
              bk.id AS book_id, bk.title AS book_title, bk.isbn_13,
              l.library_name,
              m.library_card_no, m.member_type,
              p.max_renewals, p.renewal_extension_days AS renewal_days, p.fine_per_day,
              CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT(COALESCE(sm.first_name, ''), ' ', COALESCE(sm.last_name, ''))
                WHEN m.member_type = 'TEACHER' THEN CONCAT(COALESCE(tm.first_name, ''), ' ', COALESCE(tm.last_name, ''))
                ELSE CONCAT(COALESCE(um.first_name, ''), ' ', COALESCE(um.last_name, ''))
              END AS member_name,
              DATEDIFF(CURDATE(), c.due_date) AS current_days_past_due,
              (SELECT COALESCE(SUM(f.assessed_amount), 0) FROM lib_fines f WHERE f.circulation_id = c.id AND f.school_id = c.school_id) AS fine_amount
       FROM lib_circulations c
       INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
       INNER JOIN lib_books bk ON bc.book_id = bk.id
       INNER JOIN lib_libraries l ON c.library_id = l.id
       INNER JOIN lib_members m ON c.member_id = m.id
       INNER JOIN lib_member_policies p ON m.policy_id = p.id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       WHERE c.school_id = ? AND c.status != 4 ${filterSql}
       ORDER BY c.id DESC`,
      params
    );
    return rows;
  }

  static async issueBook(schoolId, data) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // 1. Lock Member + Policy
      if (!data.member_id) {
        throw createValidationError('Please select a library member to issue a book.');
      }
      const [[member]] = await conn.query(
        `SELECT m.*, p.max_books_allowed, p.loan_duration_days
         FROM lib_members m
         INNER JOIN lib_member_policies p ON m.policy_id = p.id
         WHERE m.id = ? AND m.school_id = ? FOR UPDATE`,
        [Number(data.member_id), Number(schoolId)]
      );
      if (!member) throw createValidationError('Library member not found.', 404);
      if (member.membership_status !== 'ACTIVE') {
        throw createValidationError(`Member status is ${member.membership_status}. Only ACTIVE members can borrow books.`);
      }

      // 2. Lock Physical Book Copy & Validate Scan Accession No. / Barcode
      const scannedCode = data.accession_no_or_barcode
        ? String(data.accession_no_or_barcode).trim()
        : '';
      let copyQuery = `SELECT bc.*, bk.title, bk.resource_type
                       FROM lib_book_copies bc
                       INNER JOIN lib_books bk ON bc.book_id = bk.id
                       WHERE bc.school_id = ? AND bc.status = 1 `;
      const copyParams = [Number(schoolId)];

      if (scannedCode) {
        copyQuery += `AND (bc.accession_no = ? OR bc.barcode_code = ?) FOR UPDATE`;
        copyParams.push(scannedCode, scannedCode);
      } else if (data.copy_id) {
        copyQuery += `AND bc.id = ? FOR UPDATE`;
        copyParams.push(Number(data.copy_id));
      } else {
        throw createValidationError('Please select an available physical copy or enter/scan an Accession No. or Barcode.');
      }

      const [[copy]] = await conn.query(copyQuery, copyParams);
      if (!copy) {
        if (scannedCode) {
          throw createValidationError(
            `No physical book copy found with Accession No. or Barcode "${scannedCode}". Please check the code and try again.`
          );
        }
        throw createValidationError('Physical book copy not found.', 404);
      }

      if (copy.is_reference_only || copy.resource_type === 'REFERENCE_ONLY') {
        throw createValidationError(
          `Book copy "${copy.accession_no}" (${copy.title}) is a reference-only copy and cannot be issued out of the library.`
        );
      }

      // Check if this copy is already issued in lib_active_loans or marked ISSUED
      const [[activeLoan]] = await conn.query(
        `SELECT al.circulation_id, al.member_id, al.due_date, c.loan_no, m.library_card_no
         FROM lib_active_loans al
         LEFT JOIN lib_circulations c ON al.circulation_id = c.id
         LEFT JOIN lib_members m ON al.member_id = m.id
         WHERE al.school_id = ? AND al.copy_id = ?
         LIMIT 1 FOR UPDATE`,
        [Number(schoolId), copy.id]
      );

      if (activeLoan || copy.availability_status === 'ISSUED') {
        if (activeLoan && Number(activeLoan.member_id) === Number(member.id)) {
          throw createValidationError(
            `Book copy "${copy.accession_no}" (${copy.title}) is already issued to this member${
              activeLoan.loan_no ? ` (Voucher: ${activeLoan.loan_no})` : ''
            } and has not been returned yet.`
          );
        }
        throw createValidationError(
          `Book copy "${copy.accession_no}" (${copy.title}) is already issued${
            activeLoan?.library_card_no ? ` to member ${activeLoan.library_card_no}` : ''
          }${activeLoan?.loan_no ? ` (Voucher: ${activeLoan.loan_no})` : ''} and cannot be issued again until it is returned.`
        );
      }

      if (copy.availability_status === 'RESERVED_HOLD') {
        const [[holdRes]] = await conn.query(
          `SELECT id FROM lib_reservations
           WHERE school_id = ? AND assigned_copy_id = ? AND member_id = ? AND reservation_status = 'READY_FOR_PICKUP'
           LIMIT 1 FOR UPDATE`,
          [Number(schoolId), copy.id, member.id]
        );
        if (!holdRes) {
          throw createValidationError(
            `Book copy "${copy.accession_no}" (${copy.title}) is currently on reservation hold for another library member.`
          );
        }
        await conn.query(
          `UPDATE lib_reservations SET reservation_status = 'FULFILLED' WHERE id = ?`,
          [holdRes.id]
        );
      } else if (copy.availability_status !== 'AVAILABLE') {
        throw createValidationError(
          `Book copy "${copy.accession_no}" (${copy.title}) is currently marked as ${copy.availability_status} and cannot be issued.`
        );
      }

      // 3. Check active loans quota for the member
      const [[loanCountRow]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM lib_active_loans WHERE school_id = ? AND member_id = ?`,
        [Number(schoolId), Number(member.id)]
      );
      if (Number(loanCountRow?.cnt || 0) >= Number(member.max_books_allowed)) {
        throw createValidationError(
          `Borrowing limit reached (${member.max_books_allowed} books max allowed for this member's policy).`
        );
      }

      await conn.query(
        `UPDATE lib_reservations
         SET reservation_status = 'FULFILLED', assigned_copy_id = ?
         WHERE school_id = ? AND book_id = ? AND member_id = ? AND reservation_status IN ('QUEUED', 'READY_FOR_PICKUP')`,
        [copy.id, Number(schoolId), copy.book_id, member.id]
      );

      // 4. Calculate issue & due dates
      const issueDateObj = data.issue_date ? new Date(data.issue_date) : new Date();
      let dueDateStr = data.due_date;
      if (!dueDateStr) {
        const dueObj = new Date(issueDateObj);
        dueObj.setDate(dueObj.getDate() + Number(member.loan_duration_days || 14));
        dueDateStr = dueObj.toISOString().slice(0, 10);
      }

      const loanNo = await LibrarySettingModel.generateVoucherNumber(
        schoolId,
        'lib_circulations',
        'loan_no',
        'loan_prefix',
        'LOAN',
        conn
      );

      const branchId = Number(data.branch_id || copy.branch_id || member.branch_id || 1);

      // 5. Insert into lib_circulations
      const [circRes] = await conn.query(
        `INSERT INTO lib_circulations
          (school_id, branch_id, library_id, loan_no, book_id, copy_id, member_id,
           academic_year_id, issued_at, due_date, loan_status, issued_by, remarks, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, 'ISSUED', ?, ?, 1)`,
        [
          Number(schoolId),
          branchId,
          Number(copy.library_id),
          loanNo,
          copy.book_id,
          copy.id,
          member.id,
          data.academic_year_id ? Number(data.academic_year_id) : null,
          dueDateStr,
          data.issued_by ? Number(data.issued_by) : null,
          data.remarks || null,
        ]
      );
      const circulationId = circRes.insertId;

      // 6. Insert into lib_active_loans
      await conn.query(
        `INSERT INTO lib_active_loans (copy_id, school_id, circulation_id, member_id, due_date)
         VALUES (?, ?, ?, ?, ?)`,
        [copy.id, Number(schoolId), circulationId, member.id, dueDateStr]
      );

      // 7. Update copy availability_status
      await conn.query(
        `UPDATE lib_book_copies SET availability_status = 'ISSUED' WHERE id = ? AND school_id = ?`,
        [copy.id, Number(schoolId)]
      );

      await conn.commit();
      return { id: circulationId, circulation_no: loanNo, due_date: dueDateStr, accession_no: copy.accession_no };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async renewLoan(schoolId, circulationId, { renewedByUserId = null, isSelfRenewal = false, remarks = null } = {}) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [[circ]] = await conn.query(
        `SELECT c.*, p.max_renewals, p.renewal_extension_days
         FROM lib_circulations c
         INNER JOIN lib_members m ON c.member_id = m.id
         INNER JOIN lib_member_policies p ON m.policy_id = p.id
         WHERE c.id = ? AND c.school_id = ? FOR UPDATE`,
        [Number(circulationId), Number(schoolId)]
      );
      if (!circ) throw createValidationError('Circulation loan record not found.', 404);
      if (!['ISSUED', 'OVERDUE'].includes(circ.loan_status)) {
        throw createValidationError(`Cannot renew a loan with status ${circ.loan_status}.`);
      }
      if (Number(circ.renewal_count) >= Number(circ.max_renewals)) {
        throw createValidationError(`Maximum renewals limit (${circ.max_renewals}) already reached for this loan.`);
      }

      const [[queuedRow]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM lib_reservations
         WHERE school_id = ? AND book_id = ? AND member_id != ? AND reservation_status = 'QUEUED'`,
        [Number(schoolId), circ.book_id, circ.member_id]
      );
      if (Number(queuedRow?.cnt || 0) > 0) {
        throw createValidationError('Renewal denied: Another member is waiting in the reservation queue for this book.');
      }

      const baseDate = new Date(circ.due_date) > new Date() ? new Date(circ.due_date) : new Date();
      baseDate.setDate(baseDate.getDate() + Number(circ.renewal_extension_days || 7));
      const newDueDate = baseDate.toISOString().slice(0, 10);
      const nextRenewalNo = Number(circ.renewal_count) + 1;

      await conn.query(
        `UPDATE lib_circulations
         SET due_date = ?, renewal_count = ?, loan_status = 'ISSUED'
         WHERE id = ? AND school_id = ?`,
        [newDueDate, nextRenewalNo, circ.id, Number(schoolId)]
      );

      await conn.query(
        `UPDATE lib_active_loans SET due_date = ? WHERE circulation_id = ? AND school_id = ?`,
        [newDueDate, circ.id, Number(schoolId)]
      );

      await conn.query(
        `INSERT INTO lib_renewals
          (school_id, circulation_id, old_due_date, new_due_date, renewal_channel, renewed_by_user_id, remarks)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          Number(schoolId),
          circ.id,
          new Date(circ.due_date).toISOString().slice(0, 10),
          newDueDate,
          isSelfRenewal ? 'SELF_PORTAL' : 'DESK',
          renewedByUserId ? Number(renewedByUserId) : null,
          remarks || null,
        ]
      );

      await conn.commit();
      return { id: circ.id, renewal_count: nextRenewalNo, new_due_date: newDueDate };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async calculateChargeableOverdueDays(conn, schoolId, branchId, dueDateStr, returnDateStr, settings, graceDays) {
    const due = new Date(dueDateStr);
    const ret = new Date(returnDateStr);
    due.setHours(0, 0, 0, 0);
    ret.setHours(0, 0, 0, 0);

    const rawDiffDays = Math.floor((ret - due) / (1000 * 60 * 60 * 24));
    if (rawDiffDays <= Number(graceDays || 0)) {
      return 0;
    }

    const weekendSet = new Set();
    if (settings?.exclude_weekends_in_fine) {
      const [wRows] = await conn.query(
        `SELECT weekends FROM weekends WHERE school_id = ? AND (branch_id = ? OR branch_id IS NULL) LIMIT 1`,
        [Number(schoolId), branchId ? Number(branchId) : null]
      );
      const wStr = String(wRows[0]?.weekends || 'Sunday').toLowerCase();
      const dayMap = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
      for (const [name, idx] of Object.entries(dayMap)) {
        if (wStr.includes(name)) weekendSet.add(idx);
      }
    }

    let holidays = [];
    if (settings?.exclude_holidays_in_fine) {
      const [hRows] = await conn.query(
        `SELECT from_date, to_date FROM holiday
         WHERE school_id = ? AND status = 1
           AND (branch_id = ? OR branch_id IS NULL)
           AND to_date >= ? AND from_date <= ?`,
        [Number(schoolId), branchId ? Number(branchId) : null, dueDateStr, returnDateStr]
      );
      holidays = hRows.map((h) => ({
        from: new Date(h.from_date).setHours(0, 0, 0, 0),
        to: new Date(h.to_date).setHours(0, 0, 0, 0),
      }));
    }

    let chargeable = 0;
    const cursor = new Date(due);
    cursor.setDate(cursor.getDate() + 1);
    while (cursor <= ret) {
      const ts = cursor.getTime();
      const dow = cursor.getDay();
      const isWeekend = weekendSet.has(dow);
      const isHoliday = holidays.some((h) => ts >= h.from && ts <= h.to);
      if (!isWeekend && !isHoliday) {
        chargeable += 1;
      }
      cursor.setDate(cursor.getDate() + 1);
    }

    return chargeable > Number(graceDays || 0) ? chargeable : 0;
  }

  static async returnBook(schoolId, circulationId, data) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const settings = await LibrarySettingModel.getSettings(schoolId, conn);

      const [[circ]] = await conn.query(
        `SELECT c.*,
                bc.book_id, bc.accession_no, bc.purchase_price,
                bk.replacement_price, bk.title AS book_title,
                m.member_type, m.student_id, m.teacher_id, m.user_id,
                p.fine_per_day, p.grace_period_days, p.max_fine_cap
         FROM lib_circulations c
         INNER JOIN lib_book_copies bc ON c.copy_id = bc.id
         INNER JOIN lib_books bk ON bc.book_id = bk.id
         INNER JOIN lib_members m ON c.member_id = m.id
         INNER JOIN lib_member_policies p ON m.policy_id = p.id
         WHERE c.id = ? AND c.school_id = ? FOR UPDATE`,
        [Number(circulationId), Number(schoolId)]
      );
      if (!circ) throw createValidationError('Circulation loan record not found.', 404);
      if (!['ISSUED', 'OVERDUE'].includes(circ.loan_status)) {
        throw createValidationError(`This loan is already marked as ${circ.loan_status}.`);
      }

      await conn.query(
        `DELETE FROM lib_active_loans WHERE circulation_id = ? AND school_id = ?`,
        [circ.id, Number(schoolId)]
      );

      const returnDateStr = data.return_date
        ? new Date(data.return_date).toISOString().slice(0, 10)
        : new Date().toISOString().slice(0, 10);
      const dueDateStr = new Date(circ.due_date).toISOString().slice(0, 10);

      const overdueDays = await this.calculateChargeableOverdueDays(
        conn,
        schoolId,
        circ.branch_id,
        dueDateStr,
        returnDateStr,
        settings,
        circ.grace_period_days
      );

      let overdueFine = Number((overdueDays * Number(circ.fine_per_day || 0)).toFixed(2));
      if (Number(circ.max_fine_cap || 0) > 0 && overdueFine > Number(circ.max_fine_cap)) {
        overdueFine = Number(circ.max_fine_cap);
      }

      const returnCondition = data.return_condition || 'GOOD';
      let damageOrLostFine = 0;
      if (data.damage_fine_amount !== undefined && Number(data.damage_fine_amount) > 0) {
        damageOrLostFine = Number(data.damage_fine_amount);
      } else if (returnCondition === 'LOST') {
        damageOrLostFine = Number(circ.purchase_price || circ.replacement_price || 0);
      }

      const totalFine = Number((overdueFine + damageOrLostFine).toFixed(2));
      const finalLoanStatus =
        returnCondition === 'LOST'
          ? 'LOST_REPORTED'
          : returnCondition === 'DAMAGED'
          ? 'DAMAGED_RETURN'
          : 'RETURNED';

      await conn.query(
        `UPDATE lib_circulations
         SET returned_at = NOW(),
             return_condition = ?,
             loan_status = ?,
             returned_to = ?,
             remarks = COALESCE(?, remarks)
         WHERE id = ? AND school_id = ?`,
        [
          returnCondition,
          finalLoanStatus,
          data.returned_to ? Number(data.returned_to) : null,
          data.remarks || null,
          circ.id,
          Number(schoolId),
        ]
      );

      const createdFineIds = [];
      const createFineRecord = async (fineType, amount, reasonText) => {
        if (amount <= 0) return;
        const fineNo = await LibrarySettingModel.generateVoucherNumber(
          schoolId,
          'lib_fines',
          'fine_no',
          'fine_prefix',
          'FINE',
          conn
        );
        let feeInvoiceId = null;

        if (circ.member_type === 'STUDENT' && circ.student_id && settings?.auto_create_student_fee_invoice) {
          const [[stuRow]] = await conn.query(
            `SELECT class, section FROM student_master WHERE id = ? AND school_id = ? LIMIT 1`,
            [circ.student_id, Number(schoolId)]
          );
          let ayId = circ.academic_year_id;
          if (!ayId) {
            const [[ayRow]] = await conn.query(
              `SELECT id FROM academic_year_master WHERE school_id = ? AND status = 1 ORDER BY is_current DESC, id DESC LIMIT 1`,
              [Number(schoolId)]
            );
            ayId = ayRow?.id || 1;
          }
          if (stuRow?.class) {
            const invNo = `INV-LIB-${fineNo}`;
            const [invRes] = await conn.query(
              `INSERT INTO fee_invoices
                (invoice_no, school_id, branch_id, student_id, class_id, section_id, academic_year_id, title,
                 subtotal, concession_amount, late_fee_amount, total_amount, paid_amount, due_amount,
                 issue_date, due_date, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 0, ?, ?, ?, 'unpaid')`,
              [
                invNo,
                Number(schoolId),
                circ.branch_id,
                circ.student_id,
                stuRow.class,
                stuRow.section || null,
                ayId,
                `Library ${fineType === 'OVERDUE' ? 'Overdue' : fineType === 'LOST_BOOK' ? 'Lost Book' : 'Damage'} Fine (${circ.accession_no})`,
                amount,
                amount,
                amount,
                returnDateStr,
                returnDateStr,
              ]
            );
            feeInvoiceId = invRes.insertId;
          }
        }

        const [fRes] = await conn.query(
          `INSERT INTO lib_fines
            (school_id, branch_id, fine_no, circulation_id, member_id, fine_type,
             overdue_days, assessed_amount, waived_amount, paid_amount, fine_status,
             fee_invoice_id, remarks, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'UNPAID', ?, ?, 1)`,
          [
            Number(schoolId),
            circ.branch_id,
            fineNo,
            circ.id,
            circ.member_id,
            fineType,
            fineType === 'OVERDUE' ? overdueDays : 0,
            amount,
            feeInvoiceId,
            reasonText,
          ]
        );
        createdFineIds.push(fRes.insertId);
      };

      if (overdueFine > 0) {
        await createFineRecord('OVERDUE', overdueFine, `Overdue by ${overdueDays} chargeable day(s)`);
      }
      if (damageOrLostFine > 0) {
        const fType = returnCondition === 'LOST' ? 'LOST_BOOK' : 'DAMAGE';
        await createFineRecord(fType, damageOrLostFine, `${fType} penalty on copy ${circ.accession_no}`);
      }

      let nextAvailability = 'AVAILABLE';
      let nextCondition = returnCondition === 'FAIR' ? 'FAIR' : 'GOOD';
      let promotedReservationId = null;

      if (returnCondition === 'LOST') {
        nextAvailability = 'LOST';
        nextCondition = 'DAMAGED';
      } else if (returnCondition === 'DAMAGED') {
        nextAvailability = 'UNDER_REPAIR';
        nextCondition = 'DAMAGED';
      }

      await conn.query(
        `UPDATE lib_book_copies
         SET availability_status = ?, copy_condition = ?
         WHERE id = ? AND school_id = ?`,
        [nextAvailability, nextCondition, circ.copy_id, Number(schoolId)]
      );

      if (nextAvailability === 'AVAILABLE') {
        const [[copyMeta]] = await conn.query(
          `SELECT id, book_id, library_id, branch_id, accession_no, availability_status, is_reference_only
           FROM lib_book_copies
           WHERE id = ? AND school_id = ? LIMIT 1`,
          [circ.copy_id, Number(schoolId)]
        );
        if (copyMeta) {
          const alloc = await LibraryCirculationModel.allocateCopyToNextQueuedReservation(
            conn,
            schoolId,
            copyMeta
          );
          if (alloc.allocated) {
            nextAvailability = 'RESERVED_HOLD';
            promotedReservationId = alloc.reservation_id;
          }
        }
      }

      await conn.commit();
      return {
        id: circ.id,
        loan_status: finalLoanStatus,
        overdue_days: overdueDays,
        fine_amount: totalFine,
        created_fine_ids: createdFineIds,
        copy_availability_status: nextAvailability,
        promoted_reservation_id: promotedReservationId,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  // =========================================================
  // 3. RESERVATIONS HOLD QUEUE (lib_reservations)
  // =========================================================

  /**
   * Shared transactional helper: given an AVAILABLE non-reference physical copy,
   * allocate it to the next FIFO QUEUED reservation for the same book (preferring same library).
   */
  static async allocateCopyToNextQueuedReservation(conn, schoolId, copy) {
    if (!copy || !copy.id || !copy.book_id) return { allocated: false };
    if (copy.availability_status && copy.availability_status !== 'AVAILABLE') {
      return { allocated: false };
    }
    if (Number(copy.is_reference_only) === 1) {
      return { allocated: false };
    }

    const [[bookRow]] = await conn.query(
      `SELECT id, resource_type FROM lib_books WHERE id = ? AND school_id = ? LIMIT 1`,
      [Number(copy.book_id), Number(schoolId)]
    );
    if (!bookRow || bookRow.resource_type === 'REFERENCE_ONLY') {
      return { allocated: false };
    }

    const params = [Number(schoolId), Number(copy.book_id)];
    let branchSql = '';
    if (copy.branch_id) {
      branchSql = ' AND (r.branch_id = ? OR r.branch_id IS NULL)';
      params.push(Number(copy.branch_id));
    }
    params.push(Number(copy.library_id || 0));

    const [[nextRes]] = await conn.query(
      `SELECT r.id, r.reservation_no, r.member_id, r.library_id, r.queue_position
       FROM lib_reservations r
       WHERE r.school_id = ?
         AND r.book_id = ?
         AND r.reservation_status = 'QUEUED'
         AND r.status != 4
         ${branchSql}
       ORDER BY (r.library_id = ?) DESC, r.queue_position ASC, r.id ASC
       LIMIT 1 FOR UPDATE`,
      params
    );

    if (!nextRes) {
      return { allocated: false };
    }

    const settings = await LibrarySettingModel.getSettings(schoolId, conn);
    const holdHours = Number(settings?.reservation_hold_hours || 48);

    await conn.query(
      `UPDATE lib_reservations
       SET reservation_status = 'READY_FOR_PICKUP',
           assigned_copy_id = ?,
           ready_at = NOW(),
           hold_expires_at = DATE_ADD(NOW(), INTERVAL ? HOUR)
       WHERE id = ? AND school_id = ?`,
      [Number(copy.id), holdHours, nextRes.id, Number(schoolId)]
    );

    await conn.query(
      `UPDATE lib_book_copies
       SET availability_status = 'RESERVED_HOLD'
       WHERE id = ? AND school_id = ?`,
      [Number(copy.id), Number(schoolId)]
    );

    return {
      allocated: true,
      reservation_id: nextRes.id,
      reservation_no: nextRes.reservation_no,
      member_id: nextRes.member_id,
      copy_id: Number(copy.id),
      accession_no: copy.accession_no || null,
      hold_hours: holdHours,
    };
  }

  static async getReservations(schoolId, { branchId = null, memberId = null, status = null } = {}) {
    const params = [Number(schoolId)];
    let filterSql = '';
    if (branchId) {
      filterSql += ' AND r.branch_id = ?';
      params.push(Number(branchId));
    }
    if (memberId) {
      filterSql += ' AND r.member_id = ?';
      params.push(Number(memberId));
    }
    if (status) {
      filterSql += ' AND r.reservation_status = ?';
      params.push(String(status));
    }

    const [rows] = await pool.query(
      `SELECT r.*,
              bk.title AS book_title, bk.isbn_13,
              l.library_name,
              bc.accession_no AS allocated_accession_no,
              m.library_card_no, m.member_type,
              CASE
                WHEN m.member_type = 'STUDENT' THEN CONCAT(COALESCE(sm.first_name, ''), ' ', COALESCE(sm.last_name, ''))
                WHEN m.member_type = 'TEACHER' THEN CONCAT(COALESCE(tm.first_name, ''), ' ', COALESCE(tm.last_name, ''))
                ELSE CONCAT(COALESCE(um.first_name, ''), ' ', COALESCE(um.last_name, ''))
              END AS member_name,
              (SELECT COUNT(*)
               FROM lib_book_copies bc_av
               WHERE bc_av.school_id = r.school_id
                 AND bc_av.book_id = r.book_id
                 AND bc_av.availability_status = 'AVAILABLE'
                 AND bc_av.is_reference_only = 0
                 AND bc_av.status = 1
                 AND (r.branch_id IS NULL OR bc_av.branch_id = r.branch_id OR bc_av.branch_id IS NULL)
              ) AS available_copies_count
       FROM lib_reservations r
       INNER JOIN lib_books bk ON r.book_id = bk.id
       INNER JOIN lib_libraries l ON r.library_id = l.id
       INNER JOIN lib_members m ON r.member_id = m.id
       LEFT JOIN lib_book_copies bc ON r.assigned_copy_id = bc.id
       LEFT JOIN student_master sm ON m.student_id = sm.id
       LEFT JOIN teacher_master tm ON m.teacher_id = tm.id
       LEFT JOIN user_master um ON m.user_id = um.id
       WHERE r.school_id = ? AND r.status != 4 ${filterSql}
       ORDER BY r.id DESC`,
      params
    );
    return rows;
  }

  static async createReservation(schoolId, data) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [[member]] = await conn.query(
        `SELECT m.*, p.max_active_reservations
         FROM lib_members m
         INNER JOIN lib_member_policies p ON m.policy_id = p.id
         WHERE m.id = ? AND m.school_id = ? FOR UPDATE`,
        [Number(data.member_id), Number(schoolId)]
      );
      if (!member) throw createValidationError('Library member not found.', 404);
      if (member.membership_status !== 'ACTIVE') {
        throw createValidationError('Only ACTIVE library members can reserve books.');
      }

      const [[activeResCount]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM lib_reservations
         WHERE school_id = ? AND member_id = ? AND reservation_status IN ('QUEUED', 'READY_FOR_PICKUP') AND status != 4`,
        [Number(schoolId), member.id]
      );
      if (Number(activeResCount?.cnt || 0) >= Number(member.max_active_reservations)) {
        throw createValidationError(`Maximum active reservations limit (${member.max_active_reservations}) reached.`);
      }

      const resolvedBranchId = Number(data.branch_id || member.branch_id || 1);
      const bookId = Number(data.book_id);
      const libraryId = Number(data.library_id);

      const [[queuePosRow]] = await conn.query(
        `SELECT COALESCE(MAX(queue_position), 0) + 1 AS next_pos, COUNT(*) AS queued_cnt
         FROM lib_reservations
         WHERE school_id = ? AND book_id = ? AND reservation_status = 'QUEUED' AND status != 4 FOR UPDATE`,
        [Number(schoolId), bookId]
      );
      const nextPos = Number(queuePosRow?.next_pos || 1);
      const existingQueuedCount = Number(queuePosRow?.queued_cnt || 0);

      const reservationNo = await LibrarySettingModel.generateVoucherNumber(
        schoolId,
        'lib_reservations',
        'reservation_no',
        'res_prefix',
        'RES',
        conn
      );

      // If no one is currently waiting ahead in the queue, check if an AVAILABLE non-reference copy exists right now
      let allocatedCopy = null;
      if (existingQueuedCount === 0) {
        const [[availCopy]] = await conn.query(
          `SELECT bc.id, bc.accession_no, bc.library_id, bc.branch_id
           FROM lib_book_copies bc
           INNER JOIN lib_books bk ON bc.book_id = bk.id
           WHERE bc.school_id = ?
             AND bc.book_id = ?
             AND bc.availability_status = 'AVAILABLE'
             AND bc.is_reference_only = 0
             AND bk.resource_type != 'REFERENCE_ONLY'
             AND bc.status = 1
             AND (bc.branch_id = ? OR bc.branch_id IS NULL)
           ORDER BY (bc.library_id = ?) DESC, bc.id ASC
           LIMIT 1 FOR UPDATE`,
          [Number(schoolId), bookId, resolvedBranchId, libraryId]
        );
        if (availCopy) {
          allocatedCopy = availCopy;
        }
      }

      let finalStatus = 'QUEUED';
      let assignedCopyId = null;
      let holdHours = null;

      if (allocatedCopy) {
        const settings = await LibrarySettingModel.getSettings(schoolId, conn);
        holdHours = Number(settings?.reservation_hold_hours || 48);
        finalStatus = 'READY_FOR_PICKUP';
        assignedCopyId = allocatedCopy.id;

        const [result] = await conn.query(
          `INSERT INTO lib_reservations
            (school_id, branch_id, library_id, reservation_no, book_id, member_id,
             assigned_copy_id, queue_position, ready_at, hold_expires_at,
             reservation_status, remarks, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW(), DATE_ADD(NOW(), INTERVAL ? HOUR), 'READY_FOR_PICKUP', ?, 1)`,
          [
            Number(schoolId),
            resolvedBranchId,
            libraryId,
            reservationNo,
            bookId,
            member.id,
            assignedCopyId,
            nextPos,
            holdHours,
            data.notes || data.remarks || null,
          ]
        );

        await conn.query(
          `UPDATE lib_book_copies SET availability_status = 'RESERVED_HOLD' WHERE id = ? AND school_id = ?`,
          [assignedCopyId, Number(schoolId)]
        );

        await conn.commit();
        return {
          id: result.insertId,
          reservation_no: reservationNo,
          queue_position: nextPos,
          reservation_status: finalStatus,
          assigned_copy_id: assignedCopyId,
          allocated_accession_no: allocatedCopy.accession_no,
        };
      }

      const [result] = await conn.query(
        `INSERT INTO lib_reservations
          (school_id, branch_id, library_id, reservation_no, book_id, member_id,
           queue_position, reservation_status, remarks, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, 1)`,
        [
          Number(schoolId),
          resolvedBranchId,
          libraryId,
          reservationNo,
          bookId,
          member.id,
          nextPos,
          data.notes || data.remarks || null,
        ]
      );

      await conn.commit();
      return {
        id: result.insertId,
        reservation_no: reservationNo,
        queue_position: nextPos,
        reservation_status: 'QUEUED',
        assigned_copy_id: null,
        allocated_accession_no: null,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async allocateAvailableCopyToReservation(schoolId, reservationId) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [[resRow]] = await conn.query(
        `SELECT * FROM lib_reservations WHERE id = ? AND school_id = ? AND status != 4 FOR UPDATE`,
        [Number(reservationId), Number(schoolId)]
      );
      if (!resRow) throw createValidationError('Reservation not found.', 404);

      if (resRow.reservation_status === 'READY_FOR_PICKUP' && resRow.assigned_copy_id) {
        const [[cp]] = await conn.query(
          `SELECT id, accession_no FROM lib_book_copies WHERE id = ? AND school_id = ? LIMIT 1`,
          [resRow.assigned_copy_id, Number(schoolId)]
        );
        await conn.commit();
        return {
          id: resRow.id,
          reservation_no: resRow.reservation_no,
          reservation_status: 'READY_FOR_PICKUP',
          assigned_copy_id: resRow.assigned_copy_id,
          allocated_accession_no: cp?.accession_no || null,
        };
      }

      if (resRow.reservation_status !== 'QUEUED') {
        throw createValidationError(
          `Cannot allocate a copy to a reservation with status ${resRow.reservation_status}.`
        );
      }

      const copyParams = [Number(schoolId), Number(resRow.book_id)];
      let branchSql = '';
      if (resRow.branch_id) {
        branchSql = ' AND (bc.branch_id = ? OR bc.branch_id IS NULL)';
        copyParams.push(Number(resRow.branch_id));
      }
      copyParams.push(Number(resRow.library_id || 0));

      const [[availCopy]] = await conn.query(
        `SELECT bc.id, bc.accession_no, bc.library_id, bc.branch_id
         FROM lib_book_copies bc
         INNER JOIN lib_books bk ON bc.book_id = bk.id
         WHERE bc.school_id = ?
           AND bc.book_id = ?
           AND bc.availability_status = 'AVAILABLE'
           AND bc.is_reference_only = 0
           AND bk.resource_type != 'REFERENCE_ONLY'
           AND bc.status = 1
           ${branchSql}
         ORDER BY (bc.library_id = ?) DESC, bc.id ASC
         LIMIT 1 FOR UPDATE`,
        copyParams
      );

      if (!availCopy) {
        throw createValidationError(
          'No available physical copy found for this book right now. Add a new copy or return a borrowed copy first.'
        );
      }

      const settings = await LibrarySettingModel.getSettings(schoolId, conn);
      const holdHours = Number(settings?.reservation_hold_hours || 48);

      await conn.query(
        `UPDATE lib_reservations
         SET reservation_status = 'READY_FOR_PICKUP',
             assigned_copy_id = ?,
             ready_at = NOW(),
             hold_expires_at = DATE_ADD(NOW(), INTERVAL ? HOUR)
         WHERE id = ? AND school_id = ?`,
        [availCopy.id, holdHours, resRow.id, Number(schoolId)]
      );

      await conn.query(
        `UPDATE lib_book_copies
         SET availability_status = 'RESERVED_HOLD'
         WHERE id = ? AND school_id = ?`,
        [availCopy.id, Number(schoolId)]
      );

      await conn.commit();
      return {
        id: resRow.id,
        reservation_no: resRow.reservation_no,
        reservation_status: 'READY_FOR_PICKUP',
        assigned_copy_id: availCopy.id,
        allocated_accession_no: availCopy.accession_no,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async fulfillReservation(schoolId, reservationId, { issued_by = null, due_date = null, remarks = null } = {}) {
    const [[resRow]] = await pool.query(
      `SELECT * FROM lib_reservations WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
      [Number(reservationId), Number(schoolId)]
    );
    if (!resRow) throw createValidationError('Reservation not found.', 404);

    if (!['QUEUED', 'READY_FOR_PICKUP'].includes(resRow.reservation_status)) {
      throw createValidationError(
        `Cannot fulfill a reservation with status ${resRow.reservation_status}.`
      );
    }

    let copyId = resRow.assigned_copy_id;
    if (resRow.reservation_status === 'QUEUED' || !copyId) {
      const allocated = await LibraryCirculationModel.allocateAvailableCopyToReservation(
        schoolId,
        reservationId
      );
      copyId = allocated.assigned_copy_id;
    }

    const loanResult = await LibraryCirculationModel.issueBook(schoolId, {
      branch_id: resRow.branch_id,
      member_id: resRow.member_id,
      copy_id: copyId,
      due_date: due_date || undefined,
      issued_by: issued_by || null,
      remarks: remarks || `Fulfilled reservation ${resRow.reservation_no}`,
    });

    return {
      reservation_id: resRow.id,
      reservation_no: resRow.reservation_no,
      reservation_status: 'FULFILLED',
      ...loanResult,
    };
  }

  static async cancelReservation(schoolId, id) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[resRow]] = await conn.query(
        `SELECT * FROM lib_reservations WHERE id = ? AND school_id = ? FOR UPDATE`,
        [Number(id), Number(schoolId)]
      );
      if (!resRow) throw createValidationError('Reservation not found.', 404);

      await conn.query(
        `UPDATE lib_reservations SET reservation_status = 'CANCELLED' WHERE id = ? AND school_id = ?`,
        [Number(id), Number(schoolId)]
      );

      let reassigned = null;
      if (resRow.assigned_copy_id && resRow.reservation_status === 'READY_FOR_PICKUP') {
        const [releaseRes] = await conn.query(
          `UPDATE lib_book_copies SET availability_status = 'AVAILABLE'
           WHERE id = ? AND school_id = ? AND availability_status = 'RESERVED_HOLD'`,
          [resRow.assigned_copy_id, Number(schoolId)]
        );
        if (releaseRes.affectedRows > 0) {
          const [[releasedCopy]] = await conn.query(
            `SELECT id, book_id, library_id, branch_id, accession_no, availability_status, is_reference_only
             FROM lib_book_copies WHERE id = ? AND school_id = ? LIMIT 1`,
            [resRow.assigned_copy_id, Number(schoolId)]
          );
          if (releasedCopy) {
            const alloc = await LibraryCirculationModel.allocateCopyToNextQueuedReservation(
              conn,
              schoolId,
              releasedCopy
            );
            if (alloc.allocated) {
              reassigned = alloc;
            }
          }
        }
      }

      await conn.commit();
      return { cancelled: true, reassigned_reservation: reassigned };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }
}

module.exports = LibraryCirculationModel;
