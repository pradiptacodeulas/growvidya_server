const { pool } = require('../config/db.config');
const InventorySettingModel = require('./inventorySetting.model');
const InventoryStockModel = require('./inventoryStock.model');
const { parseOptInPagination, formatPaginatedResult } = require('../utils/inventoryPagination.util');

class InventoryIssueModel {
  // =========================================================
  // 1. LIST & FETCH ISSUANCES (inv_issues & inv_issue_items)
  // =========================================================
  static async getIssues(schoolId, branchId = null, query = {}) {
    const {
      recipientType = '',
      studentId = '',
      teacherId = '',
      staffId = '',
      issueStatus = '',
      storeId = '',
      search = '',
    } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT iss.*,
             s.store_name,
             s.store_code,
             bm.branch_name,
             kb.bundle_name,
             kb.bundle_code,
             fi.invoice_no AS fee_invoice_no,
             fi.status AS fee_invoice_status,
             fi.paid_amount AS fee_paid_amount,
             fi.due_amount AS fee_due_amount,
             CASE
               WHEN iss.recipient_type = 'STUDENT' THEN CONCAT(IFNULL(sm.first_name,''), ' ', IFNULL(sm.last_name,''), ' (', IFNULL(sm.admission_number,''), ')')
               WHEN iss.recipient_type = 'TEACHER' THEN CONCAT(IFNULL(tm.first_name,''), ' ', IFNULL(tm.last_name,''))
               WHEN iss.recipient_type IN ('STAFF','ADMIN_USER') THEN CONCAT(IFNULL(um.first_name,''), ' ', IFNULL(um.last_name,''))
               WHEN iss.recipient_type = 'HOSTEL_ROOM' THEN CONCAT('Room #', IFNULL(hr.room_number, hr.id))
               WHEN iss.recipient_type = 'TRANSPORT_BUS' THEN CONCAT('Bus ', IFNULL(bus.number_plate, IFNULL(bus.name, bus.id)))
               ELSE 'Recipient'
             END AS recipient_name,
             CONCAT(IFNULL(actor.first_name,''), ' ', IFNULL(actor.last_name,'')) AS issued_by_name
      FROM inv_issues iss
      INNER JOIN inv_stores s ON iss.store_id = s.id
      LEFT JOIN branch_master bm ON iss.branch_id = bm.id
      LEFT JOIN inv_kit_bundles kb ON iss.kit_bundle_id = kb.id
      LEFT JOIN fee_invoices fi ON iss.fee_invoice_id = fi.id
      LEFT JOIN student_master sm ON iss.student_id = sm.id
      LEFT JOIN teacher_master tm ON iss.teacher_id = tm.id
      LEFT JOIN user_master um ON COALESCE(iss.staff_id, iss.user_id) = um.id
      LEFT JOIN hostel_room_master hr ON iss.hostel_room_id = hr.id
      LEFT JOIN bus_master bus ON iss.bus_id = bus.id
      LEFT JOIN user_master actor ON iss.issued_by = actor.id
    `;
    let whereSql = ` WHERE iss.school_id = ? AND iss.status != 4`;
    const params = [schoolId];

    if (branchId) {
      whereSql += ` AND iss.branch_id = ?`;
      params.push(Number(branchId));
    }
    if (recipientType) {
      whereSql += ` AND iss.recipient_type = ?`;
      params.push(String(recipientType));
    }
    if (studentId) {
      whereSql += ` AND iss.student_id = ?`;
      params.push(Number(studentId));
    }
    if (teacherId) {
      whereSql += ` AND iss.teacher_id = ?`;
      params.push(Number(teacherId));
    }
    if (staffId) {
      whereSql += ` AND (iss.staff_id = ? OR iss.user_id = ?)`;
      params.push(Number(staffId), Number(staffId));
    }
    if (issueStatus) {
      whereSql += ` AND iss.issue_status = ?`;
      params.push(String(issueStatus));
    }
    if (storeId) {
      whereSql += ` AND iss.store_id = ?`;
      params.push(Number(storeId));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (iss.issue_number LIKE ? OR sm.first_name LIKE ? OR sm.admission_number LIKE ? OR tm.first_name LIKE ?)`;
      params.push(q, q, q, q);
    }

    let total = 0;
    let issues;
    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM inv_issues iss
         INNER JOIN inv_stores s ON iss.store_id = s.id
         LEFT JOIN student_master sm ON iss.student_id = sm.id
         LEFT JOIN teacher_master tm ON iss.teacher_id = tm.id
         ${whereSql}`,
        params
      );
      total = countRow?.total || 0;
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY iss.id DESC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      issues = rows;
    } else {
      const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY iss.id DESC`, params);
      issues = rows;
    }

    if (issues.length > 0) {
      const issueIds = issues.map((i) => i.id);
      const [items] = await pool.query(
        `SELECT ii.*,
                i.item_name,
                i.sku_code,
                i.item_type_id,
                i.item_type,
                it.type_name AS item_type_name,
                it.type_code AS item_type_code,
                u.unit_symbol,
                b.batch_no,
                a.asset_tag_code,
                a.oem_serial_no
         FROM inv_issue_items ii
         INNER JOIN inv_items i ON ii.item_id = i.id
         LEFT JOIN inv_item_types it ON i.item_type_id = it.id
         LEFT JOIN inv_units u ON i.base_unit_id = u.id
         LEFT JOIN inv_stock_batches b ON ii.batch_id = b.id
         LEFT JOIN inv_asset_serials a ON ii.asset_serial_id = a.id
         WHERE ii.issue_id IN (?)`,
        [issueIds]
      );
      const itemMap = {};
      for (const it of items) {
        if (!itemMap[it.issue_id]) itemMap[it.issue_id] = [];
        itemMap[it.issue_id].push(it);
      }
      for (const iss of issues) {
        iss.items = itemMap[iss.id] || [];
      }
    }

    return pg.enabled ? formatPaginatedResult(issues, total, pg) : issues;
  }

  /**
   * Create Stock Issuance (supports individual items OR one-click Academic Kit Bundle distribution).
   * Atomically deducts stock, assigns serialized fixed asset custody (inv_asset_custody),
   * and auto-creates a 1:1 linked fee_invoices row when chargeable to a STUDENT.
   */
  static async createIssue(schoolId, resolvedBranchId, actorUserId, payload) {
    const storeId = Number(payload.store_id);
    const recipientType = String(payload.recipient_type || 'STUDENT').toUpperCase();
    const kitBundleId = payload.kit_bundle_id ? Number(payload.kit_bundle_id) : null;
    const idempotencyKey = payload.idempotency_key ? String(payload.idempotency_key).trim() : null;

    if (!storeId) {
      const err = new Error('Source store is required for stock issuance.');
      err.statusCode = 400;
      throw err;
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [storeRows] = await conn.query(
        `SELECT id, branch_id FROM inv_stores WHERE id = ? AND school_id = ? AND status = 1 LIMIT 1`,
        [storeId, schoolId]
      );
      if (storeRows.length === 0) {
        const err = new Error('Selected store is invalid or inactive.');
        err.statusCode = 400;
        throw err;
      }
      const parsedResolvedBranch = resolvedBranchId ? Number(resolvedBranchId) : null;
      if (parsedResolvedBranch && Number(storeRows[0].branch_id) !== parsedResolvedBranch) {
        const err = new Error('Selected store does not belong to your campus branch.');
        err.statusCode = 403;
        throw err;
      }
      const branchId = Number(storeRows[0].branch_id) || parsedResolvedBranch;

      // Resolve recipient(s)
      let recipientEntries = [];
      if (recipientType === 'STUDENT') {
        let targetStudentIds = [];
        if (Array.isArray(payload.student_ids) && payload.student_ids.length > 0) {
          targetStudentIds = Array.from(
            new Set(payload.student_ids.map(Number).filter((sid) => Number.isInteger(sid) && sid > 0))
          );
        } else if (
          payload.student_id !== undefined &&
          payload.student_id !== null &&
          String(payload.student_id).trim() !== '' &&
          String(payload.student_id).trim().toUpperCase() !== 'ALL'
        ) {
          const singleSid = Number(payload.student_id);
          if (Number.isInteger(singleSid) && singleSid > 0) {
            targetStudentIds = [singleSid];
          }
        } else if (payload.class_id) {
          const [classStuRows] = await conn.query(
            `SELECT id FROM student_master
             WHERE school_id = ? AND branch_id = ? AND class = ? AND status = 1
             ORDER BY id ASC`,
            [schoolId, branchId, Number(payload.class_id)]
          );
          targetStudentIds = (classStuRows || []).map((r) => Number(r.id));
          if (targetStudentIds.length === 0) {
            const err = new Error('No active students found in the selected class.');
            err.statusCode = 400;
            throw err;
          }
        }

        if (targetStudentIds.length === 0) {
          const err = new Error('Valid student or class with active students is required for student issuance.');
          err.statusCode = 400;
          throw err;
        }

        const [validStuRows] = await conn.query(
          `SELECT id FROM student_master
           WHERE id IN (?) AND school_id = ? AND branch_id = ? AND status != 4`,
          [targetStudentIds, schoolId, branchId]
        );
        if (validStuRows.length !== targetStudentIds.length) {
          const err = new Error('One or more selected students were not found or do not belong to this campus branch.');
          err.statusCode = 400;
          throw err;
        }

        recipientEntries = targetStudentIds.map((sid) => ({
          studentId: sid,
          teacherId: null,
          staffId: null,
          userId: null,
          hostelRoomId: null,
          busId: null,
        }));
      } else {
        const teacherId = recipientType === 'TEACHER' && payload.teacher_id ? Number(payload.teacher_id) : null;
        const staffId = recipientType === 'STAFF' && payload.staff_id ? Number(payload.staff_id) : null;
        const userId = recipientType === 'ADMIN_USER' && payload.user_id ? Number(payload.user_id) : null;
        const hostelRoomId = recipientType === 'HOSTEL_ROOM' && payload.hostel_room_id ? Number(payload.hostel_room_id) : null;
        const busId = recipientType === 'TRANSPORT_BUS' && payload.bus_id ? Number(payload.bus_id) : null;

        const recipientTableMap = {
          TEACHER: { table: 'teacher_master', id: teacherId, label: 'Teacher' },
          STAFF: { table: 'user_master', id: staffId, label: 'Staff member' },
          ADMIN_USER: { table: 'user_master', id: userId, label: 'Admin user' },
          HOSTEL_ROOM: { table: 'hostel_room_master', id: hostelRoomId, label: 'Hostel room' },
          TRANSPORT_BUS: { table: 'bus_master', id: busId, label: 'Transport vehicle' },
        };
        const recCheck = recipientTableMap[recipientType];
        if (!recCheck || !recCheck.id) {
          const err = new Error(`Valid recipient ID is required for recipient type "${recipientType}".`);
          err.statusCode = 400;
          throw err;
        }
        const [recRows] = await conn.query(
          `SELECT id FROM \`${recCheck.table}\` WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
          [recCheck.id, schoolId, branchId]
        );
        if (recRows.length === 0) {
          const err = new Error(`${recCheck.label} not found or does not belong to this campus branch.`);
          err.statusCode = 400;
          throw err;
        }

        recipientEntries = [
          {
            studentId: null,
            teacherId,
            staffId,
            userId,
            hostelRoomId,
            busId,
          },
        ];
      }

      if (idempotencyKey) {
        const checkKey =
          recipientEntries.length === 1
            ? String(idempotencyKey).slice(0, 100)
            : `${String(idempotencyKey).slice(0, 80)}-${recipientEntries[0].studentId}`;
        const [existing] = await conn.query(
          `SELECT id, issue_number, fee_invoice_id FROM inv_issues WHERE school_id = ? AND branch_id = ? AND idempotency_key = ? LIMIT 1`,
          [schoolId, branchId, checkKey]
        );
        if (existing.length > 0) {
          await conn.rollback();
          return existing[0];
        }
      }
      const settings = await InventorySettingModel.getSettings(schoolId, branchId, conn);

      // Validate optional requisition belongs to (schoolId, branchId)
      if (payload.requisition_id) {
        const [reqRows] = await conn.query(
          `SELECT id FROM inv_requisitions WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
          [Number(payload.requisition_id), schoolId, branchId]
        );
        if (reqRows.length === 0) {
          const err = new Error('Linked requisition not found or does not belong to this campus branch.');
          err.statusCode = 400;
          throw err;
        }
      }

      // Build line items either from kit_bundle_id or explicit payload.items
      let rawItems = Array.isArray(payload.items) ? payload.items : [];
      let kitBundle = null;
      if (kitBundleId) {
        const [kbRows] = await conn.query(
          `SELECT * FROM inv_kit_bundles WHERE id = ? AND school_id = ? AND status = 1 AND branch_id = ? LIMIT 1`,
          [kitBundleId, schoolId, branchId]
        );
        if (kbRows.length === 0) {
          const err = new Error('Selected Academic Kit Bundle is invalid, inactive, or not accessible for this campus.');
          err.statusCode = 400;
          throw err;
        }
        kitBundle = kbRows[0];
        if (rawItems.length === 0) {
          const [kbItems] = await conn.query(
            `SELECT item_id, quantity AS issued_qty, unit_price_allocated AS unit_selling_price
             FROM inv_kit_bundle_items WHERE bundle_id = ? AND school_id = ?`,
            [kitBundleId, schoolId]
          );
          rawItems = kbItems;
        }
      }

      if (rawItems.length === 0) {
        const err = new Error('At least one item is required for stock issuance.');
        err.statusCode = 400;
        throw err;
      }

      // Sort items by item_id ASC to prevent InnoDB deadlocks
      const items = [...rawItems].sort((a, b) => Number(a.item_id) - Number(b.item_id));

      const isChargeable =
        recipientType === 'STUDENT' && Number(payload.is_chargeable) === 1;

      const createdIssues = [];

      for (const entry of recipientEntries) {
        const { studentId, teacherId, staffId, userId, hostelRoomId, busId } = entry;
        const rowIdempotencyKey = idempotencyKey
          ? recipientEntries.length === 1
            ? String(idempotencyKey).slice(0, 100)
            : `${String(idempotencyKey).slice(0, 80)}-${studentId}`
          : null;

        const issueNo = await InventorySettingModel.generateVoucherNumber(
          schoolId,
          branchId,
          'inv_issues',
          'issue_number',
          'issue_prefix',
          'ISS',
          conn
        );

        const [issIns] = await conn.query(
          `INSERT INTO inv_issues (
            school_id, branch_id, issue_number, store_id, requisition_id, kit_bundle_id,
            academic_year_id, recipient_type, student_id, teacher_id, staff_id, user_id,
            hostel_room_id, bus_id, issued_at, is_chargeable, total_billable_amount,
            issue_status, idempotency_key, issued_by, remarks, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, 0.00, 'ISSUED', ?, ?, ?, 1)`,
          [
            schoolId,
            branchId,
            issueNo,
            storeId,
            payload.requisition_id ? Number(payload.requisition_id) : null,
            kitBundleId,
            payload.academic_year_id ? Number(payload.academic_year_id) : null,
            recipientType,
            studentId,
            teacherId,
            staffId,
            userId,
            hostelRoomId,
            busId,
            isChargeable ? 1 : 0,
            rowIdempotencyKey,
            actorUserId || null,
            payload.remarks || null,
          ]
        );
        const issueId = issIns.insertId;

        let totalBillable = 0;
        const invoiceComponents = [];

      for (const it of items) {
        const itemId = Number(it.item_id);
        const requestedQty = Math.max(0.0001, parseFloat(it.issued_qty || it.quantity) || 1);

        const [itemRows] = await conn.query(
          `SELECT i.*,
                  it.type_code AS item_type_code,
                  COALESCE(it.is_returnable_default, 0) AS is_returnable_default
           FROM inv_items i
           LEFT JOIN inv_item_types it ON i.item_type_id = it.id
           WHERE i.id = ? AND i.school_id = ? AND i.status = 1 AND i.branch_id = ?
           LIMIT 1`,
          [itemId, schoolId, branchId]
        );
        if (itemRows.length === 0) {
          const err = new Error(`Catalog item #${itemId} is invalid, inactive, or not accessible for this campus.`);
          err.statusCode = 400;
          throw err;
        }
        const item = itemRows[0];

        const isReturnable =
          it.is_returnable !== undefined
            ? Number(it.is_returnable) === 1
            : Number(item.is_returnable_default) === 1 ||
              item.item_type_code === 'RETURNABLE' ||
              item.item_type === 'RETURNABLE_ASSET';
        const expectedReturnDate = isReturnable ? it.expected_return_date || payload.expected_return_date || null : null;
        const unitSellingPrice =
          it.unit_selling_price !== undefined
            ? Math.max(0, parseFloat(it.unit_selling_price) || 0)
            : Math.max(0, parseFloat(item.student_selling_price) || 0);

        // Lock balance first to inspect current weighted avg cost and available qty
        const balance = await InventoryStockModel.lockOrInitBalance(conn, {
          schoolId,
          branchId,
          storeId,
          itemId,
        });
        const unitCostSnapshot = parseFloat(balance.avg_unit_cost) || parseFloat(item.standard_purchase_price) || 0;

        // Case A: Serialized Fixed Asset
        if (Number(item.is_serialized) === 1) {
          const serialIds = Array.isArray(it.asset_serial_ids)
            ? it.asset_serial_ids.map(Number).filter(Boolean)
            : it.asset_serial_id
            ? [Number(it.asset_serial_id)]
            : [];

          let targetSerials = [];
          if (serialIds.length > 0) {
            const [sRows] = await conn.query(
              `SELECT * FROM inv_asset_serials
               WHERE id IN (?) AND school_id = ? AND store_id = ? AND item_id = ? AND lifecycle_state = 'IN_STORE' AND status = 1
               FOR UPDATE`,
              [serialIds, schoolId, storeId, itemId]
            );
            if (sRows.length !== serialIds.length) {
              throw new Error(`One or more selected serial numbers for "${item.item_name}" are not available in store.`);
            }
            targetSerials = sRows;
          } else {
            const intNeed = Math.round(requestedQty);
            const [sRows] = await conn.query(
              `SELECT * FROM inv_asset_serials
               WHERE school_id = ? AND store_id = ? AND item_id = ? AND lifecycle_state = 'IN_STORE' AND status = 1
               ORDER BY id ASC LIMIT ? FOR UPDATE`,
              [schoolId, storeId, itemId, intNeed]
            );
            if (sRows.length < intNeed) {
              throw new Error(
                `Insufficient available serialized units for "${item.item_name}". Required: ${intNeed}, Available: ${sRows.length}.`
              );
            }
            targetSerials = sRows;
          }

          for (const ser of targetSerials) {
            const lineBill = isChargeable ? Number(unitSellingPrice.toFixed(2)) : 0;
            totalBillable += lineBill;

            const [iiIns] = await conn.query(
              `INSERT INTO inv_issue_items (
                school_id, issue_id, item_id, batch_id, asset_serial_id, issued_qty,
                returned_qty, written_off_qty, is_returnable, expected_return_date,
                unit_cost_snapshot, unit_selling_price, line_billable_total
              ) VALUES (?, ?, ?, NULL, ?, 1, 0, 0, ?, ?, ?, ?, ?)`,
              [
                schoolId,
                issueId,
                itemId,
                ser.id,
                isReturnable ? 1 : 0,
                expectedReturnDate,
                unitCostSnapshot,
                unitSellingPrice,
                lineBill,
              ]
            );

            await conn.query(
              `UPDATE inv_asset_serials SET lifecycle_state = 'ISSUED' WHERE id = ?`,
              [ser.id]
            );

            await conn.query(
              `INSERT INTO inv_asset_custody (asset_serial_id, school_id, issue_item_id, assigned_at, expected_return_date)
               VALUES (?, ?, ?, NOW(), ?)`,
              [ser.id, schoolId, iiIns.insertId, expectedReturnDate]
            );

            await InventoryStockModel.applyMovement(conn, {
              schoolId,
              branchId,
              storeId,
              itemId,
              assetSerialId: ser.id,
              txnType: 'ISSUE_OUT',
              refTable: 'inv_issues',
              refId: issueId,
              refVoucherNo: issueNo,
              qtyDelta: -1,
              actorUserId,
              remarks: `Issued serial ${ser.asset_tag_code} to ${recipientType}`,
            });
          }
        }
        // Case B: Batch-Tracked Item (FEFO Picking)
        else if (Number(item.is_batch_tracked) === 1) {
          const picks = await InventoryStockModel.consumeFromBatchesFEFO(conn, {
            schoolId,
            storeId,
            itemId,
            requiredQty: requestedQty,
            explicitBatchId: it.batch_id || null,
          });

          for (const p of picks) {
            const lineBill = isChargeable ? Number((p.qtyPicked * unitSellingPrice).toFixed(2)) : 0;
            totalBillable += lineBill;

            await conn.query(
              `INSERT INTO inv_issue_items (
                school_id, issue_id, item_id, batch_id, asset_serial_id, issued_qty,
                returned_qty, written_off_qty, is_returnable, expected_return_date,
                unit_cost_snapshot, unit_selling_price, line_billable_total
              ) VALUES (?, ?, ?, ?, NULL, ?, 0, 0, ?, ?, ?, ?, ?)`,
              [
                schoolId,
                issueId,
                itemId,
                p.batchId,
                p.qtyPicked,
                isReturnable ? 1 : 0,
                expectedReturnDate,
                p.batchUnitCost || unitCostSnapshot,
                unitSellingPrice,
                lineBill,
              ]
            );

            await InventoryStockModel.applyMovement(conn, {
              schoolId,
              branchId,
              storeId,
              itemId,
              batchId: p.batchId,
              txnType: 'ISSUE_OUT',
              refTable: 'inv_issues',
              refId: issueId,
              refVoucherNo: issueNo,
              qtyDelta: -p.qtyPicked,
              actorUserId,
              remarks: `Issued batch ${p.batchNo} to ${recipientType}`,
            });
          }
        }
        // Case C: Standard Item
        else {
          const lineBill = isChargeable ? Number((requestedQty * unitSellingPrice).toFixed(2)) : 0;
          totalBillable += lineBill;

          await conn.query(
            `INSERT INTO inv_issue_items (
              school_id, issue_id, item_id, batch_id, asset_serial_id, issued_qty,
              returned_qty, written_off_qty, is_returnable, expected_return_date,
              unit_cost_snapshot, unit_selling_price, line_billable_total
            ) VALUES (?, ?, ?, NULL, NULL, ?, 0, 0, ?, ?, ?, ?, ?)`,
            [
              schoolId,
              issueId,
              itemId,
              requestedQty,
              isReturnable ? 1 : 0,
              expectedReturnDate,
              unitCostSnapshot,
              unitSellingPrice,
              lineBill,
            ]
          );

          await InventoryStockModel.applyMovement(conn, {
            schoolId,
            branchId,
            storeId,
            itemId,
            txnType: 'ISSUE_OUT',
            refTable: 'inv_issues',
            refId: issueId,
            refVoucherNo: issueNo,
            qtyDelta: -requestedQty,
            actorUserId,
            remarks: `Issued to ${recipientType}`,
          });
        }

        if (isChargeable) {
          invoiceComponents.push({
            feeComponentId: null,
            componentName: `${item.item_name} (Qty: ${requestedQty})`,
            amount: Number((requestedQty * unitSellingPrice).toFixed(2)),
          });
        }
      }

      let feeInvoiceId = null;
      // 1:1 Fee Invoice Generation for chargeable student issuances
      if (
        isChargeable &&
        studentId &&
        totalBillable > 0 &&
        Number(settings?.auto_create_student_invoice ?? 1) === 1
      ) {
        const [stuRows] = await conn.query(
          `SELECT id, class, section, academic_year, branch_id FROM student_master WHERE id = ? AND school_id = ? AND branch_id = ? LIMIT 1`,
          [studentId, schoolId, branchId]
        );
        const stu = stuRows[0];
        if (stu) {
          const invNo = `INV-KIT-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${studentId}-${issueId}`;
          const todayStr = new Date().toISOString().slice(0, 10);
          const invTitle = kitBundle
            ? `Academic Kit: ${kitBundle.bundle_name} (${issueNo})`
            : `Store Issuance Charges (${issueNo})`;

          const [invIns] = await conn.query(
            `INSERT INTO fee_invoices (
              invoice_no, school_id, branch_id, student_id, class_id, section_id,
              academic_year_id, fee_structure_id, title, subtotal, concession_amount,
              late_fee_amount, total_amount, paid_amount, due_amount,
              issue_date, due_date, status, allow_partial_payment, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0.00, 0.00, ?, 0.00, ?, ?, DATE_ADD(?, INTERVAL 15 DAY), 'Unpaid', 1, NOW())`,
            [
              invNo,
              schoolId,
              stu.branch_id || branchId,
              studentId,
              stu.class || null,
              stu.section || null,
              payload.academic_year_id || stu.academic_year || null,
              invTitle,
              totalBillable,
              totalBillable,
              totalBillable,
              todayStr,
              todayStr,
            ]
          );
          feeInvoiceId = invIns.insertId;

          for (const comp of invoiceComponents) {
            if (comp.amount > 0) {
              await conn.query(
                `INSERT INTO fee_invoice_items (branch_id, invoice_id, fee_component_id, component_name, amount)
                 VALUES (?, ?, ?, ?, ?)`,
                [
                  stu.branch_id || branchId,
                  feeInvoiceId,
                  comp.feeComponentId || 0,
                  comp.componentName,
                  comp.amount,
                ]
              );
            }
          }
        }
      }

        await conn.query(
          `UPDATE inv_issues SET total_billable_amount = ?, fee_invoice_id = ? WHERE id = ?`,
          [Number(totalBillable.toFixed(2)), feeInvoiceId, issueId]
        );

        createdIssues.push({
          id: issueId,
          issue_number: issueNo,
          student_id: studentId,
          total_billable_amount: Number(totalBillable.toFixed(2)),
          fee_invoice_id: feeInvoiceId,
        });
      }

      if (payload.requisition_id) {
        await conn.query(
          `UPDATE inv_requisitions SET req_status = 'FULFILLED' WHERE id = ? AND school_id = ? AND branch_id = ?`,
          [Number(payload.requisition_id), schoolId, branchId]
        );
      }

      await conn.commit();
      if (createdIssues.length === 1) {
        const single = createdIssues[0];
        return {
          id: single.id,
          issue_number: single.issue_number,
          total_billable_amount: single.total_billable_amount,
          fee_invoice_id: single.fee_invoice_id,
        };
      }
      return {
        id: createdIssues[0].id,
        issue_number: createdIssues[0].issue_number,
        issued_count: createdIssues.length,
        issues: createdIssues,
        total_billable_amount: Number(
          createdIssues.reduce((sum, r) => sum + r.total_billable_amount, 0).toFixed(2)
        ),
        fee_invoice_id: createdIssues[0].fee_invoice_id || null,
        fee_invoices_count: createdIssues.filter((r) => Boolean(r.fee_invoice_id)).length,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  // =========================================================
  // 2. RETURNS, CUSTODY RELEASE & PENALTIES (inv_returns)
  // =========================================================
  static async getReturns(schoolId, branchId = null, query = {}) {
    const { disposition = '', search = '' } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT r.*,
             s.store_name AS return_to_store_name,
             bm.branch_name,
             ii.issued_qty,
             iss.issue_number,
             iss.recipient_type,
             i.item_name,
             i.sku_code,
             a.asset_tag_code,
             fi.invoice_no AS damage_fee_invoice_no,
             CONCAT(IFNULL(u.first_name,''), ' ', IFNULL(u.last_name,'')) AS inspected_by_name
      FROM inv_returns r
      INNER JOIN inv_issue_items ii ON r.issue_item_id = ii.id
      INNER JOIN inv_issues iss ON ii.issue_id = iss.id
      INNER JOIN inv_items i ON ii.item_id = i.id
      INNER JOIN inv_stores s ON r.return_to_store_id = s.id
      LEFT JOIN branch_master bm ON r.branch_id = bm.id
      LEFT JOIN inv_asset_serials a ON ii.asset_serial_id = a.id
      LEFT JOIN fee_invoices fi ON r.damage_fee_invoice_id = fi.id
      LEFT JOIN user_master u ON r.inspected_by = u.id
    `;
    let whereSql = ` WHERE r.school_id = ? AND r.status != 4`;
    const params = [schoolId];

    if (branchId) {
      whereSql += ` AND r.branch_id = ?`;
      params.push(Number(branchId));
    }
    if (disposition) {
      whereSql += ` AND r.return_disposition = ?`;
      params.push(String(disposition));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (r.return_number LIKE ? OR iss.issue_number LIKE ? OR i.item_name LIKE ? OR i.sku_code LIKE ? OR a.asset_tag_code LIKE ?)`;
      params.push(q, q, q, q, q);
    }

    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM inv_returns r
         INNER JOIN inv_issue_items ii ON r.issue_item_id = ii.id
         INNER JOIN inv_issues iss ON ii.issue_id = iss.id
         INNER JOIN inv_items i ON ii.item_id = i.id
         INNER JOIN inv_stores s ON r.return_to_store_id = s.id
         LEFT JOIN inv_asset_serials a ON ii.asset_serial_id = a.id
         ${whereSql}`,
        params
      );
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY r.id DESC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      return formatPaginatedResult(rows, countRow?.total || 0, pg);
    }

    const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY r.id DESC`, params);
    return rows;
  }

  static async processReturn(schoolId, resolvedBranchId, actorUserId, payload, scopedBranchId = null) {
    const issueItemId = Number(payload.issue_item_id);
    const returnedQty = Math.max(0.0001, parseFloat(payload.returned_qty) || 1);
    const disposition = String(payload.return_disposition || 'GOOD_RESTOCK').toUpperCase();
    const penaltyAmount = Math.max(0, parseFloat(payload.penalty_amount) || 0);
    const parsedScopedBranchId = scopedBranchId ? Number(scopedBranchId) : null;

    if (!issueItemId) {
      const err = new Error('Issued line item ID is required to process a return.');
      err.statusCode = 400;
      throw err;
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      let iiSql = `
        SELECT ii.*, iss.store_id, iss.branch_id, iss.issue_number, iss.recipient_type, iss.student_id, iss.academic_year_id,
               i.item_name
        FROM inv_issue_items ii
        INNER JOIN inv_issues iss ON ii.issue_id = iss.id
        INNER JOIN inv_items i ON ii.item_id = i.id
        WHERE ii.id = ? AND ii.school_id = ?
      `;
      const iiParams = [issueItemId, schoolId];
      if (parsedScopedBranchId) {
        iiSql += ` AND iss.branch_id = ?`;
        iiParams.push(parsedScopedBranchId);
      }
      iiSql += ` LIMIT 1 FOR UPDATE`;

      const [iiRows] = await conn.query(iiSql, iiParams);
      if (iiRows.length === 0) {
        const err = new Error('Issued item record not found or does not belong to your campus branch.');
        err.statusCode = 404;
        throw err;
      }
      const ii = iiRows[0];

      const pendingQty =
        (parseFloat(ii.issued_qty) || 0) -
        (parseFloat(ii.returned_qty) || 0) -
        (parseFloat(ii.written_off_qty) || 0);

      if (returnedQty > pendingQty + 0.0001) {
        const err = new Error(`Return quantity (${returnedQty}) exceeds unreturned quantity (${pendingQty}).`);
        err.statusCode = 400;
        throw err;
      }

      const returnToStoreId = Number(payload.return_to_store_id || ii.store_id);
      const [retStoreRows] = await conn.query(
        `SELECT id, branch_id FROM inv_stores WHERE id = ? AND school_id = ? AND branch_id = ? AND status = 1 LIMIT 1`,
        [returnToStoreId, schoolId, ii.branch_id]
      );
      if (retStoreRows.length === 0) {
        const err = new Error('Selected return-to store is invalid, inactive, or does not belong to the issuing campus branch.');
        err.statusCode = 400;
        throw err;
      }
      const branchId = Number(ii.branch_id);

      const returnNo = await InventorySettingModel.generateVoucherNumber(
        schoolId,
        branchId,
        'inv_returns',
        'return_number',
        'return_prefix',
        'RET',
        conn
      );

      const isGoodRestock = disposition === 'GOOD_RESTOCK';
      const restockedQty = isGoodRestock ? returnedQty : 0;

      // Optional 1:1 Damage/Loss Penalty Fee Invoice for STUDENT recipients
      let damageInvoiceId = null;
      if (penaltyAmount > 0 && ii.recipient_type === 'STUDENT' && ii.student_id) {
        const [stuRows] = await conn.query(
          `SELECT id, class, section, academic_year, branch_id FROM student_master WHERE id = ? AND school_id = ? LIMIT 1`,
          [ii.student_id, schoolId]
        );
        const stu = stuRows[0];
        if (stu) {
          const invNo = `INV-FINE-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${ii.student_id}-${issueItemId}`;
          const todayStr = new Date().toISOString().slice(0, 10);
          const invTitle = `Inventory Penalty (${disposition}): ${ii.item_name} (${returnNo})`;

          const [invIns] = await conn.query(
            `INSERT INTO fee_invoices (
              invoice_no, school_id, branch_id, student_id, class_id, section_id,
              academic_year_id, fee_structure_id, title, subtotal, concession_amount,
              late_fee_amount, total_amount, paid_amount, due_amount,
              issue_date, due_date, status, allow_partial_payment, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0.00, 0.00, ?, 0.00, ?, ?, DATE_ADD(?, INTERVAL 7 DAY), 'Unpaid', 1, NOW())`,
            [
              invNo,
              schoolId,
              stu.branch_id || branchId,
              ii.student_id,
              stu.class || null,
              stu.section || null,
              ii.academic_year_id || stu.academic_year || null,
              invTitle,
              penaltyAmount,
              penaltyAmount,
              penaltyAmount,
              todayStr,
              todayStr,
            ]
          );
          damageInvoiceId = invIns.insertId;

          await conn.query(
            `INSERT INTO fee_invoice_items (branch_id, invoice_id, fee_component_id, component_name, amount)
             VALUES (?, ?, ?, ?, ?)`,
            [
              stu.branch_id || branchId,
              damageInvoiceId,
              0,
              invTitle,
              penaltyAmount,
            ]
          );
        }
      }

      const [retIns] = await conn.query(
        `INSERT INTO inv_returns (
          school_id, branch_id, return_number, issue_item_id, return_to_store_id,
          returned_at, returned_qty, return_disposition, restocked_qty,
          penalty_amount, damage_fee_invoice_id, inspected_by, remarks, status
        ) VALUES (?, ?, ?, ?, ?, NOW(), ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          schoolId,
          branchId,
          returnNo,
          issueItemId,
          returnToStoreId,
          returnedQty,
          disposition,
          restockedQty,
          penaltyAmount,
          damageInvoiceId,
          actorUserId || null,
          payload.remarks || null,
        ]
      );
      const returnId = retIns.insertId;

      // Update inv_issue_items counters
      if (isGoodRestock) {
        await conn.query(
          `UPDATE inv_issue_items SET returned_qty = returned_qty + ? WHERE id = ?`,
          [returnedQty, issueItemId]
        );
      } else {
        await conn.query(
          `UPDATE inv_issue_items SET written_off_qty = written_off_qty + ? WHERE id = ?`,
          [returnedQty, issueItemId]
        );
      }

      // Release serialized asset custody and update asset lifecycle/condition
      if (ii.asset_serial_id) {
        await conn.query(
          `DELETE FROM inv_asset_custody WHERE asset_serial_id = ? AND school_id = ?`,
          [ii.asset_serial_id, schoolId]
        );

        let nextCondition = 'GOOD';
        let nextLifecycle = 'IN_STORE';
        if (disposition === 'DAMAGED_REPAIR') {
          nextCondition = 'UNDER_REPAIR';
          nextLifecycle = 'UNDER_MAINTENANCE';
        } else if (disposition === 'DAMAGED_SCRAP' || disposition === 'LOST_SETTLEMENT') {
          nextCondition = 'SCRAPPED';
          nextLifecycle = 'DISPOSED';
        }

        await conn.query(
          `UPDATE inv_asset_serials
           SET store_id = ?, condition_status = ?, lifecycle_state = ?
           WHERE id = ? AND school_id = ?`,
          [returnToStoreId, nextCondition, nextLifecycle, ii.asset_serial_id, schoolId]
        );
      }

      // Restock batch layer & stock balance if GOOD_RESTOCK
      if (isGoodRestock) {
        if (ii.batch_id) {
          await conn.query(
            `UPDATE inv_stock_batches SET remaining_qty = remaining_qty + ? WHERE id = ? AND school_id = ?`,
            [returnedQty, ii.batch_id, schoolId]
          );
        }

        await InventoryStockModel.applyMovement(conn, {
          schoolId,
          branchId,
          storeId: returnToStoreId,
          itemId: ii.item_id,
          batchId: ii.batch_id || null,
          assetSerialId: ii.asset_serial_id || null,
          txnType: 'RETURN_RESTOCK_IN',
          refTable: 'inv_returns',
          refId: returnId,
          refVoucherNo: returnNo,
          qtyDelta: returnedQty,
          unitCost: ii.unit_cost_snapshot,
          actorUserId,
          remarks: `Restocked from Issue ${ii.issue_number}`,
        });
      }

      // Update parent inv_issues status
      const [allIssueItems] = await conn.query(
        `SELECT SUM(issued_qty) AS tot_issued,
                SUM(returned_qty + written_off_qty) AS tot_settled
         FROM inv_issue_items WHERE issue_id = ? AND school_id = ?`,
        [ii.issue_id, schoolId]
      );
      const totIss = parseFloat(allIssueItems[0]?.tot_issued) || 0;
      const totSet = parseFloat(allIssueItems[0]?.tot_settled) || 0;
      const nextIssueStatus = totSet >= totIss ? 'CLOSED_RETURNED' : 'PARTIALLY_RETURNED';

      await conn.query(
        `UPDATE inv_issues SET issue_status = ? WHERE id = ? AND school_id = ? AND branch_id = ?`,
        [nextIssueStatus, ii.issue_id, schoolId, branchId]
      );

      await conn.commit();
      return {
        id: returnId,
        return_number: returnNo,
        damage_fee_invoice_id: damageInvoiceId,
        issue_status: nextIssueStatus,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  // =========================================================
  // 3. NO-DUES CLEARANCE CHECK (Student TC / Teacher / Staff Exit)
  // =========================================================
  static async checkNoDues(schoolId, { recipientType = 'STUDENT', recipientId, branchId = null }, scopedBranchId = null) {
    const id = Number(recipientId);
    if (!id) {
      const err = new Error('Recipient ID is required for No-Dues verification.');
      err.statusCode = 400;
      throw err;
    }

    const normalizedType = String(recipientType || 'STUDENT').toUpperCase();
    const effectiveBranchId = scopedBranchId ? Number(scopedBranchId) : branchId ? Number(branchId) : null;

    // Verify recipient belongs to scoped branch when branch-scoped
    if (effectiveBranchId) {
      let checkTable = 'student_master';
      if (normalizedType === 'TEACHER') checkTable = 'teacher_master';
      else if (normalizedType === 'STAFF' || normalizedType === 'ADMIN_USER') checkTable = 'user_master';
      const [recRows] = await pool.query(
        `SELECT id FROM \`${checkTable}\` WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1`,
        [id, schoolId, effectiveBranchId]
      );
      if (recRows.length === 0) {
        const err = new Error('Recipient not found in your campus branch.');
        err.statusCode = 404;
        throw err;
      }
    }

    let recipientWhereSql = `iss.student_id = ?`;
    const recipientParams = [id];
    if (normalizedType === 'TEACHER') {
      recipientWhereSql = `iss.teacher_id = ?`;
    } else if (normalizedType === 'STAFF' || normalizedType === 'ADMIN_USER') {
      recipientWhereSql = `(iss.staff_id = ? OR iss.user_id = ?)`;
      recipientParams.push(id);
    }

    const issueBranchSql = effectiveBranchId ? ` AND iss.branch_id = ?` : '';
    const issueParams = [schoolId, ...recipientParams, ...(effectiveBranchId ? [effectiveBranchId] : [])];

    const [unreturnedItems] = await pool.query(
      `SELECT ii.id AS issue_item_id,
              iss.issue_number,
              iss.issued_at,
              i.item_name,
              i.sku_code,
              ii.issued_qty,
              ii.returned_qty,
              ii.written_off_qty,
              (ii.issued_qty - ii.returned_qty - ii.written_off_qty) AS pending_return_qty,
              ii.expected_return_date,
              a.asset_tag_code,
              a.oem_serial_no
       FROM inv_issue_items ii
       INNER JOIN inv_issues iss ON ii.issue_id = iss.id
       INNER JOIN inv_items i ON ii.item_id = i.id
       LEFT JOIN inv_asset_serials a ON ii.asset_serial_id = a.id
       WHERE iss.school_id = ?
         AND ${recipientWhereSql}
         ${issueBranchSql}
         AND iss.status != 4
         AND iss.issue_status != 'CANCELLED'
         AND ii.is_returnable = 1
         AND (ii.issued_qty - ii.returned_qty - ii.written_off_qty) > 0`,
      issueParams
    );

    let unpaidInventoryInvoices = [];
    if (normalizedType === 'STUDENT') {
      const fiBranchSql = effectiveBranchId ? ` AND fi.branch_id = ?` : '';
      const issSubBranchSql = effectiveBranchId ? ` AND branch_id = ?` : '';
      const retSubBranchSql = effectiveBranchId ? ` AND r.branch_id = ?` : '';
      const invParams = [
        schoolId,
        id,
        ...(effectiveBranchId ? [effectiveBranchId] : []),
        schoolId,
        id,
        ...(effectiveBranchId ? [effectiveBranchId] : []),
        schoolId,
        id,
        ...(effectiveBranchId ? [effectiveBranchId] : []),
      ];

      const [invRows] = await pool.query(
        `SELECT fi.id, fi.invoice_no, fi.title, fi.total_amount, fi.paid_amount, fi.due_amount, fi.status
         FROM fee_invoices fi
         WHERE fi.school_id = ?
           AND fi.student_id = ?
           ${fiBranchSql}
           AND fi.status != '4'
           AND fi.due_amount > 0
           AND (
             fi.id IN (SELECT fee_invoice_id FROM inv_issues WHERE school_id = ? AND student_id = ?${issSubBranchSql} AND fee_invoice_id IS NOT NULL)
             OR fi.id IN (
               SELECT r.damage_fee_invoice_id
               FROM inv_returns r
               INNER JOIN inv_issue_items ii ON r.issue_item_id = ii.id
               INNER JOIN inv_issues iss ON ii.issue_id = iss.id
               WHERE r.school_id = ? AND iss.student_id = ?${retSubBranchSql} AND r.damage_fee_invoice_id IS NOT NULL
             )
           )`,
        invParams
      );
      unpaidInventoryInvoices = invRows;
    }

    let settingsBranchId = effectiveBranchId;
    if (!settingsBranchId) {
      let lookupTable = 'student_master';
      if (normalizedType === 'TEACHER') lookupTable = 'teacher_master';
      else if (normalizedType === 'STAFF' || normalizedType === 'ADMIN_USER') lookupTable = 'user_master';
      const [recBranchRows] = await pool.query(
        `SELECT branch_id FROM \`${lookupTable}\` WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
        [id, schoolId]
      );
      settingsBranchId = recBranchRows[0]?.branch_id ? Number(recBranchRows[0].branch_id) : null;
    }

    const settings = await InventorySettingModel.getSettings(schoolId, settingsBranchId);
    const isCleared = unreturnedItems.length === 0 && unpaidInventoryInvoices.length === 0;

    return {
      recipientType: normalizedType,
      recipientId: id,
      isCleared,
      blockCertificateGeneration: !isCleared && Number(settings?.block_tc_on_unreturned_asset ?? 1) === 1,
      unreturnedAssetsCount: unreturnedItems.length,
      unreturnedItems,
      unpaidInventoryInvoicesCount: unpaidInventoryInvoices.length,
      unpaidInventoryInvoices,
    };
  }
}

module.exports = InventoryIssueModel;
