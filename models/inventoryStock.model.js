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
   * Fetch live stock balances across stores with item & category details
   */
  static async getStockBalances(schoolId, branchId = null, query = {}) {
    const { storeId = '', categoryId = '', itemTypeId = '', itemType = '', lowStockOnly = false, search = '' } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT sb.*,
             s.store_name,
             s.store_code,
             s.store_type_id,
             st.type_name AS store_type_name,
             st.type_code AS store_type_code,
             bm.branch_name,
             bm.branch_code,
             i.sku_code,
             i.item_name,
             i.item_type_id,
             i.item_type,
             it.type_name AS item_type_name,
             it.type_code AS item_type_code,
             i.is_serialized,
             i.is_batch_tracked,
             i.min_reorder_level,
             i.student_selling_price,
             c.category_name,
             u.unit_symbol,
             COALESCE(sb.reorder_level_override, i.min_reorder_level, 0) AS effective_reorder_level,
             ROUND(sb.on_hand_qty * sb.avg_unit_cost, 2) AS stock_valuation
      FROM inv_stock_balances sb
      INNER JOIN inv_stores s ON sb.store_id = s.id AND s.status != 4
      LEFT JOIN inv_store_types st ON s.store_type_id = st.id
      INNER JOIN inv_items i ON sb.item_id = i.id AND i.status != 4
      LEFT JOIN inv_item_types it ON i.item_type_id = it.id
      LEFT JOIN inv_categories c ON i.category_id = c.id
      LEFT JOIN inv_units u ON i.base_unit_id = u.id
      LEFT JOIN branch_master bm ON sb.branch_id = bm.id
    `;
    let whereSql = ` WHERE sb.school_id = ? AND sb.status != 4`;
    const params = [schoolId];

    if (branchId) {
      whereSql += ` AND sb.branch_id = ?`;
      params.push(Number(branchId));
    }
    if (storeId) {
      whereSql += ` AND sb.store_id = ?`;
      params.push(Number(storeId));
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
    if (lowStockOnly === true || String(lowStockOnly) === 'true' || String(lowStockOnly) === '1') {
      whereSql += ` AND sb.available_qty <= COALESCE(sb.reorder_level_override, i.min_reorder_level, 0)`;
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (i.item_name LIKE ? OR i.sku_code LIKE ? OR s.store_name LIKE ? OR sb.rack_bin_code LIKE ?)`;
      params.push(q, q, q, q);
    }

    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM inv_stock_balances sb
         INNER JOIN inv_stores s ON sb.store_id = s.id AND s.status != 4
         INNER JOIN inv_items i ON sb.item_id = i.id AND i.status != 4
         LEFT JOIN inv_item_types it ON i.item_type_id = it.id
         ${whereSql}`,
        params
      );
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY sb.last_movement_at DESC, sb.id DESC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      return formatPaginatedResult(rows, countRow?.total || 0, pg);
    }

    const [rows] = await pool.query(
      `${selectSql} ${whereSql} ORDER BY sb.last_movement_at DESC, sb.id DESC`,
      params
    );
    return rows;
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
    let whereSql = ` WHERE b.school_id = ? AND b.status != 4`;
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
    let whereSql = ` WHERE a.school_id = ? AND a.status != 4`;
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

  /**
   * Post Opening Stock (supports standard items, batch-tracked items, and serialized fixed assets)
   */
  static async postOpeningStock(schoolId, actorUserId, payload, scopedBranchId = null) {
    const storeId = Number(payload.store_id);
    const itemId = Number(payload.item_id);
    const qty = parseFloat(payload.quantity) || 0;
    const unitCost = Math.max(0, parseFloat(payload.unit_cost) || 0);
    const parsedScopedBranchId = scopedBranchId ? Number(scopedBranchId) : null;

    if (!storeId || !itemId || qty <= 0) {
      const err = new Error('Store, item, and a positive quantity are required to post opening stock.');
      err.statusCode = 400;
      throw err;
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      let storeSql = `SELECT id, branch_id, store_code FROM inv_stores WHERE id = ? AND school_id = ? AND status = 1`;
      const storeParams = [storeId, schoolId];
      if (parsedScopedBranchId) {
        storeSql += ` AND branch_id = ?`;
        storeParams.push(parsedScopedBranchId);
      }
      storeSql += ` LIMIT 1`;

      const [storeRows] = await conn.query(storeSql, storeParams);
      if (storeRows.length === 0) {
        const err = new Error('Selected store is invalid, inactive, or does not belong to your campus branch.');
        err.statusCode = parsedScopedBranchId ? 403 : 400;
        throw err;
      }
      const store = storeRows[0];

      const [itemRows] = await conn.query(
        `SELECT * FROM inv_items WHERE id = ? AND school_id = ? AND status = 1 AND branch_id = ? LIMIT 1`,
        [itemId, schoolId, store.branch_id]
      );
      if (itemRows.length === 0) {
        const err = new Error('Selected catalog item is invalid, inactive, or not accessible for this campus branch.');
        err.statusCode = 400;
        throw err;
      }
      const item = itemRows[0];

      let batchId = null;
      if (Number(item.is_batch_tracked) === 1) {
        const batchNo = String(payload.batch_no || `OPEN-${new Date().toISOString().slice(0, 10)}`).trim().toUpperCase();
        const [bIns] = await conn.query(
          `INSERT INTO inv_stock_batches (
            school_id, branch_id, store_id, item_id, batch_no, manufactured_date, expiry_date,
            initial_qty, remaining_qty, batch_unit_cost, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
          ON DUPLICATE KEY UPDATE
            initial_qty = initial_qty + VALUES(initial_qty),
            remaining_qty = remaining_qty + VALUES(remaining_qty),
            batch_unit_cost = VALUES(batch_unit_cost)`,
          [
            schoolId,
            store.branch_id,
            storeId,
            itemId,
            batchNo,
            payload.manufactured_date || null,
            payload.expiry_date || null,
            qty,
            qty,
            unitCost,
          ]
        );
        batchId = bIns.insertId || null;
        if (!batchId) {
          const [eb] = await conn.query(
            `SELECT id FROM inv_stock_batches WHERE school_id = ? AND store_id = ? AND item_id = ? AND batch_no = ? LIMIT 1`,
            [schoolId, storeId, itemId, batchNo]
          );
          batchId = eb[0]?.id || null;
        }
      }

      if (Number(item.is_serialized) === 1) {
        const serials = Array.isArray(payload.serials) ? payload.serials : [];
        const intQty = Math.round(qty);
        for (let i = 0; i < intQty; i++) {
          const sObj = serials[i] || {};
          const tagCode = String(
            sObj.asset_tag_code || `${item.sku_code}-${Date.now().toString().slice(-5)}-${i + 1}`
          )
            .trim()
            .toUpperCase();
          await conn.query(
            `INSERT INTO inv_asset_serials (
              school_id, branch_id, store_id, item_id, asset_tag_code, oem_serial_no,
              acquisition_date, acquisition_cost, depreciation_rate_pct, warranty_expiry_date,
              condition_status, lifecycle_state, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NEW', 'IN_STORE', 1)`,
            [
              schoolId,
              store.branch_id,
              storeId,
              itemId,
              tagCode,
              sObj.oem_serial_no || null,
              payload.acquisition_date || new Date().toISOString().slice(0, 10),
              unitCost,
              parseFloat(payload.depreciation_rate_pct) || 0,
              payload.warranty_expiry_date || null,
            ]
          );
        }
      }

      if (payload.rack_bin_code) {
        await InventoryStockModel.lockOrInitBalance(conn, {
          schoolId,
          branchId: store.branch_id,
          storeId,
          itemId,
        });
        await conn.query(
          `UPDATE inv_stock_balances SET rack_bin_code = ? WHERE school_id = ? AND store_id = ? AND item_id = ?`,
          [String(payload.rack_bin_code).trim(), schoolId, storeId, itemId]
        );
      }

      const voucherNo = `OPEN-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${storeId}-${itemId}`;
      const result = await InventoryStockModel.applyMovement(conn, {
        schoolId,
        branchId: store.branch_id,
        storeId,
        itemId,
        batchId,
        txnType: 'OPENING_STOCK',
        refTable: 'inv_stock_balances',
        refId: itemId,
        refVoucherNo: voucherNo,
        qtyDelta: qty,
        unitCost,
        actorUserId,
        remarks: payload.remarks || 'Opening stock entry',
      });

      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }
}

module.exports = InventoryStockModel;
