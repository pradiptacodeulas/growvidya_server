const { pool } = require('../config/db.config');
const InventorySettingModel = require('./inventorySetting.model');
const InventoryStockModel = require('./inventoryStock.model');
const { parseOptInPagination, formatPaginatedResult } = require('../utils/inventoryPagination.util');

class InventoryTransferModel {
  static async getTransfers(schoolId, branchId = null, query = {}) {
    const { transferStatus = '', search = '' } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT t.*,
             fb.branch_name AS from_branch_name,
             fs.store_name AS from_store_name,
             fs.store_code AS from_store_code,
             tb.branch_name AS to_branch_name,
             ts.store_name AS to_store_name,
             ts.store_code AS to_store_code,
             CONCAT(IFNULL(ur.first_name,''), ' ', IFNULL(ur.last_name,'')) AS requested_by_name,
             CONCAT(IFNULL(ud.first_name,''), ' ', IFNULL(ud.last_name,'')) AS dispatched_by_name,
             CONCAT(IFNULL(urec.first_name,''), ' ', IFNULL(urec.last_name,'')) AS received_by_name
      FROM inv_transfers t
      INNER JOIN branch_master fb ON t.from_branch_id = fb.id
      INNER JOIN inv_stores fs ON t.from_store_id = fs.id
      INNER JOIN branch_master tb ON t.to_branch_id = tb.id
      INNER JOIN inv_stores ts ON t.to_store_id = ts.id
      LEFT JOIN user_master ur ON t.requested_by = ur.id
      LEFT JOIN user_master ud ON t.dispatched_by = ud.id
      LEFT JOIN user_master urec ON t.received_by = urec.id
    `;
    let whereSql = ` WHERE t.school_id = ? AND t.status != 4`;
    const params = [schoolId];

    if (branchId) {
      whereSql += ` AND t.from_branch_id = ? AND t.to_branch_id = ?`;
      params.push(Number(branchId), Number(branchId));
    }
    if (transferStatus) {
      whereSql += ` AND t.transfer_status = ?`;
      params.push(String(transferStatus));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (t.transfer_number LIKE ? OR fs.store_name LIKE ? OR ts.store_name LIKE ?)`;
      params.push(q, q, q);
    }

    let total = 0;
    let transfers;
    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM inv_transfers t
         INNER JOIN branch_master fb ON t.from_branch_id = fb.id
         INNER JOIN inv_stores fs ON t.from_store_id = fs.id
         INNER JOIN branch_master tb ON t.to_branch_id = tb.id
         INNER JOIN inv_stores ts ON t.to_store_id = ts.id
         ${whereSql}`,
        params
      );
      total = countRow?.total || 0;
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY t.id DESC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      transfers = rows;
    } else {
      const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY t.id DESC`, params);
      transfers = rows;
    }

    if (transfers.length > 0) {
      const trfIds = transfers.map((t) => t.id);
      const [items] = await pool.query(
        `SELECT ti.*, i.item_name, i.sku_code, u.unit_symbol, a.asset_tag_code
         FROM inv_transfer_items ti
         INNER JOIN inv_items i ON ti.item_id = i.id
         LEFT JOIN inv_units u ON i.base_unit_id = u.id
         LEFT JOIN inv_asset_serials a ON ti.asset_serial_id = a.id
         WHERE ti.transfer_id IN (?)`,
        [trfIds]
      );
      const itemMap = {};
      for (const it of items) {
        if (!itemMap[it.transfer_id]) itemMap[it.transfer_id] = [];
        itemMap[it.transfer_id].push(it);
      }
      for (const t of transfers) {
        t.items = itemMap[t.id] || [];
      }
    }

    return pg.enabled ? formatPaginatedResult(transfers, total, pg) : transfers;
  }

  /**
   * Create Transfer Request (REQUESTED or auto-APPROVED + reserved)
   */
  static async createTransfer(schoolId, actorUserId, payload, scopedBranchId = null, isSuperAdmin = false) {
    const fromStoreId = Number(payload.from_store_id);
    const toStoreId = Number(payload.to_store_id);
    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const parsedScopedBranchId = scopedBranchId ? Number(scopedBranchId) : null;

    if (!fromStoreId || !toStoreId || rawItems.length === 0) {
      const err = new Error('Source store, destination store, and at least one item are required.');
      err.statusCode = 400;
      throw err;
    }
    if (fromStoreId === toStoreId) {
      const err = new Error('Source store and destination store cannot be the same.');
      err.statusCode = 400;
      throw err;
    }

    const items = [...rawItems].sort((a, b) => Number(a.item_id) - Number(b.item_id));
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [stores] = await conn.query(
        `SELECT id, branch_id FROM inv_stores WHERE id IN (?, ?) AND school_id = ? AND status = 1`,
        [fromStoreId, toStoreId, schoolId]
      );
      const fromStore = stores.find((s) => Number(s.id) === fromStoreId);
      const toStore = stores.find((s) => Number(s.id) === toStoreId);
      if (!fromStore || !toStore) {
        const err = new Error('Source or destination store is invalid or inactive.');
        err.statusCode = 400;
        throw err;
      }

      if (Number(fromStore.branch_id) !== Number(toStore.branch_id)) {
        const err = new Error(
          'Stock transfers are only allowed between stores within the same campus branch.'
        );
        err.statusCode = 400;
        throw err;
      }

      if (!isSuperAdmin && (!parsedScopedBranchId || Number(fromStore.branch_id) !== parsedScopedBranchId)) {
        const err = new Error('You can only initiate stock transfers from stores belonging to your campus branch.');
        err.statusCode = 403;
        throw err;
      }

      const transferItemIds = [...new Set(items.map((it) => Number(it.item_id)).filter((x) => Number.isInteger(x) && x > 0))];
      if (transferItemIds.length === 0) {
        const err = new Error('At least one valid transfer item is required.');
        err.statusCode = 400;
        throw err;
      }
      const [activeTransferItems] = await conn.query(
        `SELECT id FROM inv_items WHERE id IN (?) AND school_id = ? AND status = 1 AND branch_id = ?`,
        [transferItemIds, schoolId, fromStore.branch_id]
      );
      if (activeTransferItems.length !== transferItemIds.length) {
        const err = new Error('One or more transfer catalog items are invalid, inactive, or do not belong to this campus.');
        err.statusCode = 400;
        throw err;
      }

      for (const it of items) {
        const itemId = Number(it.item_id);
        if (it.source_batch_id) {
          const [bRows] = await conn.query(
            `SELECT id FROM inv_stock_batches WHERE id = ? AND school_id = ? AND store_id = ? AND item_id = ? AND status = 1 LIMIT 1`,
            [Number(it.source_batch_id), schoolId, fromStoreId, itemId]
          );
          if (bRows.length === 0) {
            const err = new Error('Selected source batch does not belong to the source store or item.');
            err.statusCode = 400;
            throw err;
          }
        }
        if (it.asset_serial_id) {
          const [sRows] = await conn.query(
            `SELECT id FROM inv_asset_serials WHERE id = ? AND school_id = ? AND store_id = ? AND item_id = ? AND lifecycle_state = 'IN_STORE' AND status = 1 LIMIT 1`,
            [Number(it.asset_serial_id), schoolId, fromStoreId, itemId]
          );
          if (sRows.length === 0) {
            const err = new Error('Selected serialized asset is not available in the source store.');
            err.statusCode = 400;
            throw err;
          }
        }
      }

      const trfNo = await InventorySettingModel.generateVoucherNumber(
        schoolId,
        fromStore.branch_id,
        'inv_transfers',
        'transfer_number',
        'transfer_prefix',
        'TRF',
        conn
      );

      // Reserve stock immediately on creation (APPROVED state)
      const [ins] = await conn.query(
        `INSERT INTO inv_transfers (
          school_id, transfer_number, from_branch_id, from_store_id, to_branch_id, to_store_id,
          transfer_status, requested_by, approved_by, transit_vehicle_ref, remarks, status
        ) VALUES (?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?, ?, ?, 1)`,
        [
          schoolId,
          trfNo,
          fromStore.branch_id,
          fromStoreId,
          toStore.branch_id,
          toStoreId,
          actorUserId || null,
          actorUserId || null,
          payload.transit_vehicle_ref || null,
          payload.remarks || null,
        ]
      );
      const transferId = ins.insertId;

      for (const it of items) {
        const itemId = Number(it.item_id);
        const reqQty = Math.max(0.01, parseFloat(it.requested_qty) || 1);

        const balance = await InventoryStockModel.lockOrInitBalance(conn, {
          schoolId,
          branchId: fromStore.branch_id,
          storeId: fromStoreId,
          itemId,
        });

        await InventoryStockModel.applyMovement(conn, {
          schoolId,
          branchId: fromStore.branch_id,
          storeId: fromStoreId,
          itemId,
          txnType: 'TRANSFER_DISPATCH_OUT',
          refTable: 'inv_transfers',
          refId: transferId,
          refVoucherNo: trfNo,
          qtyDelta: 0,
          reservedDelta: reqQty,
          actorUserId,
        });

        await conn.query(
          `INSERT INTO inv_transfer_items (
            school_id, transfer_id, item_id, source_batch_id, asset_serial_id,
            requested_qty, dispatched_qty, received_qty, transit_loss_qty, transfer_unit_cost
          ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?)`,
          [
            schoolId,
            transferId,
            itemId,
            it.source_batch_id ? Number(it.source_batch_id) : null,
            it.asset_serial_id ? Number(it.asset_serial_id) : null,
            reqQty,
            parseFloat(balance.avg_unit_cost) || 0,
          ]
        );
      }

      await conn.commit();
      return { id: transferId, transfer_number: trfNo, transfer_status: 'APPROVED' };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Phase 1 Dispatch (IN_TRANSIT): Deduct source on_hand_qty & reserved_qty, increment destination in_transit_qty
   */
  static async dispatchTransfer(id, schoolId, actorUserId, payload = {}, scopedBranchId = null, isSuperAdmin = false) {
    const parsedScopedBranchId = scopedBranchId ? Number(scopedBranchId) : null;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [tRows] = await conn.query(
        `SELECT * FROM inv_transfers WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1 FOR UPDATE`,
        [id, schoolId]
      );
      if (tRows.length === 0) {
        const err = new Error('Transfer voucher not found.');
        err.statusCode = 404;
        throw err;
      }
      const trf = tRows[0];
      if (!isSuperAdmin && (!parsedScopedBranchId || Number(trf.from_branch_id) !== parsedScopedBranchId)) {
        const err = new Error('Only the dispatching campus branch or Super Admin can dispatch this transfer.');
        err.statusCode = 403;
        throw err;
      }
      if (!['REQUESTED', 'APPROVED'].includes(trf.transfer_status)) {
        const err = new Error(`Cannot dispatch transfer from status "${trf.transfer_status}".`);
        err.statusCode = 400;
        throw err;
      }

      const [tItems] = await conn.query(
        `SELECT * FROM inv_transfer_items WHERE transfer_id = ? AND school_id = ? ORDER BY item_id ASC FOR UPDATE`,
        [id, schoolId]
      );

      for (const ti of tItems) {
        const dispQty = parseFloat(ti.requested_qty) || 0;
        const wasReserved = trf.transfer_status === 'APPROVED';

        // Deduct from source store
        await InventoryStockModel.applyMovement(conn, {
          schoolId,
          branchId: trf.from_branch_id,
          storeId: trf.from_store_id,
          itemId: ti.item_id,
          batchId: ti.source_batch_id || null,
          assetSerialId: ti.asset_serial_id || null,
          txnType: 'TRANSFER_DISPATCH_OUT',
          refTable: 'inv_transfers',
          refId: trf.id,
          refVoucherNo: trf.transfer_number,
          qtyDelta: -dispQty,
          reservedDelta: wasReserved ? -dispQty : 0,
          actorUserId,
          remarks: `Dispatched to Store #${trf.to_store_id}`,
        });

        // Increment destination store in_transit_qty
        await InventoryStockModel.applyMovement(conn, {
          schoolId,
          branchId: trf.to_branch_id,
          storeId: trf.to_store_id,
          itemId: ti.item_id,
          txnType: 'TRANSFER_RECEIPT_IN',
          refTable: 'inv_transfers',
          refId: trf.id,
          refVoucherNo: trf.transfer_number,
          qtyDelta: 0,
          inTransitDelta: dispQty,
          actorUserId,
        });

        if (ti.asset_serial_id) {
          await conn.query(
            `UPDATE inv_asset_serials SET lifecycle_state = 'IN_TRANSIT' WHERE id = ? AND school_id = ?`,
            [ti.asset_serial_id, schoolId]
          );
        }

        await conn.query(
          `UPDATE inv_transfer_items SET dispatched_qty = ? WHERE id = ?`,
          [dispQty, ti.id]
        );
      }

      await conn.query(
        `UPDATE inv_transfers
         SET transfer_status = 'IN_TRANSIT',
             dispatched_by = ?,
             dispatched_at = NOW(),
             transit_vehicle_ref = COALESCE(?, transit_vehicle_ref)
         WHERE id = ? AND school_id = ?`,
        [actorUserId || null, payload.transit_vehicle_ref || null, id, schoolId]
      );

      await conn.commit();
      return { id, transfer_status: 'IN_TRANSIT' };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Phase 2 Receive (RECEIVED / PARTIALLY_RECEIVED): Deduct destination in_transit_qty,
   * add received_qty to destination on_hand_qty (updating weighted avg cost), log TRANSIT_LOSS_OUT if shortage.
   */
  static async receiveTransfer(id, schoolId, actorUserId, payload = {}, scopedBranchId = null, isSuperAdmin = false) {
    const parsedScopedBranchId = scopedBranchId ? Number(scopedBranchId) : null;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [tRows] = await conn.query(
        `SELECT * FROM inv_transfers WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1 FOR UPDATE`,
        [id, schoolId]
      );
      if (tRows.length === 0) {
        const err = new Error('Transfer voucher not found.');
        err.statusCode = 404;
        throw err;
      }
      const trf = tRows[0];
      if (!isSuperAdmin && (!parsedScopedBranchId || Number(trf.to_branch_id) !== parsedScopedBranchId)) {
        const err = new Error('Only the destination campus branch or Super Admin can receive this transfer.');
        err.statusCode = 403;
        throw err;
      }
      if (trf.transfer_status !== 'IN_TRANSIT') {
        const err = new Error(`Only IN_TRANSIT transfers can be received (current: ${trf.transfer_status}).`);
        err.statusCode = 400;
        throw err;
      }

      const [tItems] = await conn.query(
        `SELECT * FROM inv_transfer_items WHERE transfer_id = ? AND school_id = ? ORDER BY item_id ASC FOR UPDATE`,
        [id, schoolId]
      );

      const receivedMap = {};
      if (Array.isArray(payload.items)) {
        for (const pi of payload.items) {
          receivedMap[Number(pi.id || pi.item_id)] = pi;
        }
      }

      let hasShortage = false;

      for (const ti of tItems) {
        const dispQty = parseFloat(ti.dispatched_qty) || parseFloat(ti.requested_qty) || 0;
        const override = receivedMap[Number(ti.id)] || receivedMap[Number(ti.item_id)];
        const recQty =
          override && override.received_qty !== undefined
            ? Math.min(dispQty, Math.max(0, parseFloat(override.received_qty) || 0))
            : dispQty;
        const lossQty = Number(Math.max(0, dispQty - recQty).toFixed(4));
        if (lossQty > 0) hasShortage = true;

        // Add received stock to destination store & clear in_transit_qty
        await InventoryStockModel.applyMovement(conn, {
          schoolId,
          branchId: trf.to_branch_id,
          storeId: trf.to_store_id,
          itemId: ti.item_id,
          txnType: 'TRANSFER_RECEIPT_IN',
          refTable: 'inv_transfers',
          refId: trf.id,
          refVoucherNo: trf.transfer_number,
          qtyDelta: recQty,
          inTransitDelta: -dispQty,
          unitCost: parseFloat(ti.transfer_unit_cost) || 0,
          actorUserId,
          remarks: `Received from Store #${trf.from_store_id}`,
        });

        if (ti.asset_serial_id && recQty > 0) {
          await conn.query(
            `UPDATE inv_asset_serials
             SET branch_id = ?, store_id = ?, lifecycle_state = 'IN_STORE'
             WHERE id = ? AND school_id = ?`,
            [trf.to_branch_id, trf.to_store_id, ti.asset_serial_id, schoolId]
          );
        }

        await conn.query(
          `UPDATE inv_transfer_items
           SET received_qty = ?, transit_loss_qty = ?, discrepancy_note = ?
           WHERE id = ?`,
          [recQty, lossQty, override?.discrepancy_note || null, ti.id]
        );
      }

      const finalStatus = hasShortage ? 'PARTIALLY_RECEIVED' : 'RECEIVED';
      await conn.query(
        `UPDATE inv_transfers
         SET transfer_status = ?, received_by = ?, received_at = NOW()
         WHERE id = ? AND school_id = ?`,
        [finalStatus, actorUserId || null, id, schoolId]
      );

      await conn.commit();
      return { id, transfer_status: finalStatus };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }
}

module.exports = InventoryTransferModel;
