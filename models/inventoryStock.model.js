const { pool } = require('../config/db.config');
const { parseOptInPagination, formatPaginatedResult } = require('../utils/inventoryPagination.util');

/**
 * Central Stock Ledger & Valuation Engine (Single Write Gate)
 * All stock mutations across GRN, Issuance, Returns, Transfers, and Audits MUST flow through applyMovement()
 * inside an active MySQL transaction so inv_stock_balances and inv_stock_ledger never drift.
 */
class InventoryStockModel {
  /**
   * Lock or initialize inv_stock_balances row for (schoolId, storeId, itemId)
   */
  static async lockOrInitBalance(conn, { schoolId, branchId, storeId, itemId }) {
    const [rows] = await conn.query(
      `SELECT * FROM inv_stock_balances
       WHERE school_id = ? AND store_id = ? AND item_id = ?
       LIMIT 1 FOR UPDATE`,
      [schoolId, storeId, itemId]
    );

    if (rows.length > 0) {
      return rows[0];
    }

    // Resolve store's branch_id if not passed
    let resolvedBranchId = branchId ? Number(branchId) : null;
    if (!resolvedBranchId) {
      const [sRows] = await conn.query(
        `SELECT branch_id FROM inv_stores WHERE id = ? AND school_id = ? LIMIT 1`,
        [storeId, schoolId]
      );
      resolvedBranchId = sRows[0]?.branch_id;
    }

    await conn.query(
      `INSERT INTO inv_stock_balances (
        school_id, branch_id, store_id, item_id, on_hand_qty, reserved_qty, in_transit_qty, avg_unit_cost, status
      ) VALUES (?, ?, ?, ?, 0.0000, 0.0000, 0.0000, 0.0000, 1)`,
      [schoolId, resolvedBranchId, storeId, itemId]
    );

    const [newRows] = await conn.query(
      `SELECT * FROM inv_stock_balances
       WHERE school_id = ? AND store_id = ? AND item_id = ?
       LIMIT 1 FOR UPDATE`,
      [schoolId, storeId, itemId]
    );
    return newRows[0];
  }

  /**
   * Apply an atomic stock movement and append an immutable row to inv_stock_ledger.
   * Recalculates Weighted Average Cost on inbound movements (OPENING_STOCK, GRN_IN, TRANSFER_RECEIPT_IN).
   */
  static async applyMovement(
    conn,
    {
      schoolId,
      branchId,
      storeId,
      itemId,
      batchId = null,
      assetSerialId = null,
      txnType,
      refTable,
      refId,
      refVoucherNo,
      qtyDelta,
      unitCost = null,
      reservedDelta = 0,
      inTransitDelta = 0,
      actorUserId = null,
      remarks = null,
    }
  ) {
    const balance = await InventoryStockModel.lockOrInitBalance(conn, {
      schoolId,
      branchId,
      storeId,
      itemId,
    });

    const oldOnHand = parseFloat(balance.on_hand_qty) || 0;
    const oldReserved = parseFloat(balance.reserved_qty) || 0;
    const oldInTransit = parseFloat(balance.in_transit_qty) || 0;
    const oldAvgCost = parseFloat(balance.avg_unit_cost) || 0;

    const delta = parseFloat(qtyDelta) || 0;
    const resDelta = parseFloat(reservedDelta) || 0;
    const transDelta = parseFloat(inTransitDelta) || 0;

    const newOnHand = Number((oldOnHand + delta).toFixed(4));
    const newReserved = Number((oldReserved + resDelta).toFixed(4));
    const newInTransit = Number((oldInTransit + transDelta).toFixed(4));

    if (newOnHand < 0) {
      const err = new Error(
        `Insufficient stock in store #${storeId} for item #${itemId}. On-hand: ${oldOnHand}, Requested deduction: ${Math.abs(delta)}.`
      );
      err.statusCode = 400;
      throw err;
    }

    if (newReserved < 0 || newOnHand < newReserved) {
      const err = new Error(
        `Available stock exceeded in store #${storeId} for item #${itemId}. Available: ${(oldOnHand - oldReserved).toFixed(2)}, Requested: ${Math.abs(delta || resDelta)}.`
      );
      err.statusCode = 400;
      throw err;
    }

    let newAvgCost = oldAvgCost;
    const incomingCost = unitCost !== null && unitCost !== undefined ? parseFloat(unitCost) : oldAvgCost;

    // Recalculate Weighted Average Cost on inbound costed receipts
    if (
      delta > 0 &&
      ['OPENING_STOCK', 'GRN_IN', 'TRANSFER_RECEIPT_IN', 'AUDIT_SURPLUS_IN'].includes(txnType)
    ) {
      if (oldOnHand + delta > 0) {
        newAvgCost = Number(
          (((oldOnHand * oldAvgCost) + (delta * incomingCost)) / (oldOnHand + delta)).toFixed(4)
        );
      } else {
        newAvgCost = Number(incomingCost.toFixed(4));
      }
    }

    const effectiveUnitCost = delta > 0 ? incomingCost : oldAvgCost;

    await conn.query(
      `UPDATE inv_stock_balances
       SET on_hand_qty = ?,
           reserved_qty = ?,
           in_transit_qty = ?,
           avg_unit_cost = ?,
           last_movement_at = NOW()
       WHERE id = ?`,
      [newOnHand, newReserved, Math.max(0, newInTransit), newAvgCost, balance.id]
    );

    if (delta !== 0) {
      const valueDelta = Number((delta * effectiveUnitCost).toFixed(2));
      await conn.query(
        `INSERT INTO inv_stock_ledger (
          school_id, branch_id, store_id, item_id, batch_id, asset_serial_id,
          txn_type, ref_table, ref_id, ref_voucher_no,
          qty_delta, qty_before, qty_after, unit_cost, value_delta, actor_user_id, remarks
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          schoolId,
          balance.branch_id,
          storeId,
          itemId,
          batchId ? Number(batchId) : null,
          assetSerialId ? Number(assetSerialId) : null,
          txnType,
          refTable,
          refId,
          refVoucherNo,
          delta,
          oldOnHand,
          newOnHand,
          effectiveUnitCost,
          valueDelta,
          actorUserId ? Number(actorUserId) : null,
          remarks || null,
        ]
      );
    }

    return {
      balanceId: balance.id,
      branchId: balance.branch_id,
      qtyBefore: oldOnHand,
      qtyAfter: newOnHand,
      avgUnitCost: newAvgCost,
      effectiveUnitCost,
    };
  }

  /**
   * Pick batch layers using FEFO (First-Expired, First-Out) or FIFO for batch-tracked items
   */
  static async consumeFromBatchesFEFO(conn, { schoolId, storeId, itemId, requiredQty, explicitBatchId = null }) {
    let remainingToPick = parseFloat(requiredQty) || 0;
    if (remainingToPick <= 0) return [];

    let sql = `
      SELECT * FROM inv_stock_batches
      WHERE school_id = ? AND store_id = ? AND item_id = ?
        AND status = 1 AND remaining_qty > 0
        AND (expiry_date IS NULL OR expiry_date >= CURDATE())
    `;
    const params = [schoolId, storeId, itemId];

    if (explicitBatchId) {
      sql += ` AND id = ?`;
      params.push(Number(explicitBatchId));
    }

    sql += ` ORDER BY CASE WHEN expiry_date IS NULL THEN 1 ELSE 0 END ASC, expiry_date ASC, id ASC FOR UPDATE`;
    const [batches] = await conn.query(sql, params);

    const picks = [];
    for (const batch of batches) {
      if (remainingToPick <= 0) break;
      const avail = parseFloat(batch.remaining_qty) || 0;
      if (avail <= 0) continue;

      const take = Math.min(avail, remainingToPick);
      const newRem = Number((avail - take).toFixed(4));
      await conn.query(
        `UPDATE inv_stock_batches SET remaining_qty = ? WHERE id = ?`,
        [newRem, batch.id]
      );
      picks.push({
        batchId: batch.id,
        batchNo: batch.batch_no,
        qtyPicked: take,
        batchUnitCost: parseFloat(batch.batch_unit_cost) || 0,
      });
      remainingToPick = Number((remainingToPick - take).toFixed(4));
    }

    if (remainingToPick > 0) {
      const err = new Error(
        `Insufficient non-expired batch stock for item #${itemId} in store #${storeId}. Short by ${remainingToPick}.`
      );
      err.statusCode = 400;
      throw err;
    }

    return picks;
  }

  /**
   * Fetch stock batches (FEFO lots)
   */
  static async getStockBatches(schoolId, branchId = null, query = {}) {
    const { storeId = '', itemId = '', expiringSoonOnly = false, search = '' } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT b.*,
             s.store_name,
             i.item_name,
             i.sku_code,
             u.unit_symbol,
             bm.branch_name,
             DATEDIFF(b.expiry_date, CURDATE()) AS days_to_expiry
      FROM inv_stock_batches b
      INNER JOIN inv_stores s ON b.store_id = s.id
      INNER JOIN inv_items i ON b.item_id = i.id
      LEFT JOIN inv_units u ON i.base_unit_id = u.id
      LEFT JOIN branch_master bm ON b.branch_id = bm.id
    `;
    let whereSql = ` WHERE b.school_id = ? AND b.status != 4 AND i.status != 4`;
    const params = [schoolId];

    if (branchId) {
      whereSql += ` AND b.branch_id = ?`;
      params.push(Number(branchId));
    }
    if (storeId) {
      whereSql += ` AND b.store_id = ?`;
      params.push(Number(storeId));
    }
    if (itemId) {
      whereSql += ` AND b.item_id = ?`;
      params.push(Number(itemId));
    }
    if (expiringSoonOnly === true || String(expiringSoonOnly) === 'true' || String(expiringSoonOnly) === '1') {
      whereSql += ` AND b.expiry_date IS NOT NULL AND b.remaining_qty > 0 AND b.expiry_date <= DATE_ADD(CURDATE(), INTERVAL 30 DAY)`;
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (b.batch_no LIKE ? OR i.item_name LIKE ? OR i.sku_code LIKE ?)`;
      params.push(q, q, q);
    }

    const orderSql = ` ORDER BY CASE WHEN b.expiry_date IS NULL THEN 1 ELSE 0 END ASC, b.expiry_date ASC, b.id DESC`;
    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM inv_stock_batches b
         INNER JOIN inv_stores s ON b.store_id = s.id
         INNER JOIN inv_items i ON b.item_id = i.id
         ${whereSql}`,
        params
      );
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      return formatPaginatedResult(rows, countRow?.total || 0, pg);
    }

    const [rows] = await pool.query(`${selectSql} ${whereSql} ${orderSql}`, params);
    return rows;
  }

  /**
   * Fetch serialized fixed assets with active custody holder details
   */
  static async getAssetSerials(schoolId, branchId = null, query = {}) {
    const { storeId = '', itemId = '', lifecycleState = '', conditionStatus = '', search = '' } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT a.*,
             s.store_name,
             s.store_code,
             bm.branch_name,
             i.item_name,
             i.sku_code,
             c.category_name,
             ac.assigned_at,
             ac.expected_return_date,
             iss.issue_number,
             iss.recipient_type,
             CASE
               WHEN iss.recipient_type = 'STUDENT' THEN CONCAT(IFNULL(sm.first_name,''), ' ', IFNULL(sm.last_name,''), ' (Adm: ', IFNULL(sm.admission_number,''), ')')
               WHEN iss.recipient_type = 'TEACHER' THEN CONCAT(IFNULL(tm.first_name,''), ' ', IFNULL(tm.last_name,''))
               WHEN iss.recipient_type IN ('STAFF','ADMIN_USER') THEN CONCAT(IFNULL(um.first_name,''), ' ', IFNULL(um.last_name,''))
               WHEN iss.recipient_type = 'HOSTEL_ROOM' THEN CONCAT('Room #', IFNULL(hr.room_number, hr.id))
               WHEN iss.recipient_type = 'TRANSPORT_BUS' THEN CONCAT('Bus ', IFNULL(bus.number_plate, IFNULL(bus.name, bus.id)))
               ELSE NULL
             END AS custodian_name
      FROM inv_asset_serials a
      INNER JOIN inv_stores s ON a.store_id = s.id
      INNER JOIN inv_items i ON a.item_id = i.id
      LEFT JOIN inv_categories c ON i.category_id = c.id
      LEFT JOIN branch_master bm ON a.branch_id = bm.id
      LEFT JOIN inv_asset_custody ac ON ac.asset_serial_id = a.id
      LEFT JOIN inv_issue_items ii ON ac.issue_item_id = ii.id
      LEFT JOIN inv_issues iss ON ii.issue_id = iss.id
      LEFT JOIN student_master sm ON iss.student_id = sm.id
      LEFT JOIN teacher_master tm ON iss.teacher_id = tm.id
      LEFT JOIN user_master um ON COALESCE(iss.staff_id, iss.user_id) = um.id
      LEFT JOIN hostel_room_master hr ON iss.hostel_room_id = hr.id
      LEFT JOIN bus_master bus ON iss.bus_id = bus.id
    `;
    let whereSql = ` WHERE a.school_id = ? AND a.status != 4 AND i.status != 4`;
    const params = [schoolId];

    if (branchId) {
      whereSql += ` AND a.branch_id = ?`;
      params.push(Number(branchId));
    }
    if (storeId) {
      whereSql += ` AND a.store_id = ?`;
      params.push(Number(storeId));
    }
    if (itemId) {
      whereSql += ` AND a.item_id = ?`;
      params.push(Number(itemId));
    }
    if (lifecycleState) {
      whereSql += ` AND a.lifecycle_state = ?`;
      params.push(String(lifecycleState));
    }
    if (conditionStatus) {
      whereSql += ` AND a.condition_status = ?`;
      params.push(String(conditionStatus));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (a.asset_tag_code LIKE ? OR a.oem_serial_no LIKE ? OR i.item_name LIKE ? OR i.sku_code LIKE ?)`;
      params.push(q, q, q, q);
    }

    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM inv_asset_serials a
         INNER JOIN inv_stores s ON a.store_id = s.id
         INNER JOIN inv_items i ON a.item_id = i.id
         ${whereSql}`,
        params
      );
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY a.id DESC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      return formatPaginatedResult(rows, countRow?.total || 0, pg);
    }

    const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY a.id DESC`, params);
    return rows;
  }
}

module.exports = InventoryStockModel;
