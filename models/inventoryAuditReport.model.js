const { pool } = require('../config/db.config');
const InventorySettingModel = require('./inventorySetting.model');
const InventoryStockModel = require('./inventoryStock.model');
const { parseOptInPagination, formatPaginatedResult } = require('../utils/inventoryPagination.util');

class InventoryAuditReportModel {
  // =========================================================
  // 1. PHYSICAL STOCK AUDITS (inv_stock_audits & inv_stock_audit_items)
  // =========================================================
  static async getAudits(schoolId, branchId = null, query = {}) {
    const { storeId = '', auditStatus = '', search = '' } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT a.*,
             s.store_name,
             s.store_code,
             bm.branch_name,
             CONCAT(IFNULL(uc.first_name,''), ' ', IFNULL(uc.last_name,'')) AS conducted_by_name,
             CONCAT(IFNULL(ua.first_name,''), ' ', IFNULL(ua.last_name,'')) AS approved_by_name
      FROM inv_stock_audits a
      INNER JOIN inv_stores s ON a.store_id = s.id
      LEFT JOIN branch_master bm ON a.branch_id = bm.id
      LEFT JOIN user_master uc ON a.conducted_by = uc.id
      LEFT JOIN user_master ua ON a.approved_by = ua.id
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
    if (auditStatus) {
      whereSql += ` AND a.audit_status = ?`;
      params.push(String(auditStatus));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (a.audit_number LIKE ? OR s.store_name LIKE ? OR s.store_code LIKE ?)`;
      params.push(q, q, q);
    }

    let total = 0;
    let audits;
    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM inv_stock_audits a
         INNER JOIN inv_stores s ON a.store_id = s.id
         ${whereSql}`,
        params
      );
      total = countRow?.total || 0;
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY a.id DESC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      audits = rows;
    } else {
      const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY a.id DESC`, params);
      audits = rows;
    }

    if (audits.length > 0) {
      const auditIds = audits.map((a) => a.id);
      const [items] = await pool.query(
        `SELECT ai.*, i.item_name, i.sku_code, u.unit_symbol
         FROM inv_stock_audit_items ai
         INNER JOIN inv_items i ON ai.item_id = i.id
         LEFT JOIN inv_units u ON i.base_unit_id = u.id
         WHERE ai.audit_id IN (?)`,
        [auditIds]
      );
      const itemMap = {};
      for (const it of items) {
        if (!itemMap[it.audit_id]) itemMap[it.audit_id] = [];
        itemMap[it.audit_id].push(it);
      }
      for (const a of audits) {
        a.items = itemMap[a.id] || [];
      }
    }

    return pg.enabled ? formatPaginatedResult(audits, total, pg) : audits;
  }

  /**
   * Create Physical Stock Audit: Freezes system_qty_snapshot for all stocked items in the store
   */
  static async createAudit(schoolId, resolvedBranchId, conductorUserId, payload) {
    const storeId = Number(payload.store_id);
    if (!storeId) {
      const err = new Error('Store is required to initiate a physical stock audit.');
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

      const customCounts = Array.isArray(payload.items) ? payload.items : [];
      if (customCounts.length > 0) {
        const auditItemIds = [
          ...new Set(customCounts.map((ci) => Number(ci.item_id)).filter((x) => Number.isInteger(x) && x > 0)),
        ];
        if (auditItemIds.length > 0) {
          const [activeAuditItems] = await conn.query(
            `SELECT id FROM inv_items WHERE id IN (?) AND school_id = ? AND status = 1 AND branch_id = ?`,
            [auditItemIds, schoolId, branchId]
          );
          if (activeAuditItems.length !== auditItemIds.length) {
            const err = new Error('One or more audited catalog items are invalid, inactive, or do not belong to this campus.');
            err.statusCode = 400;
            throw err;
          }
        }
      }

      const auditNo = await InventorySettingModel.generateVoucherNumber(
        schoolId,
        branchId,
        'inv_stock_audits',
        'audit_number',
        'audit_prefix',
        'AUD',
        conn
      );

      const [ins] = await conn.query(
        `INSERT INTO inv_stock_audits (
          school_id, branch_id, store_id, audit_number, audit_date,
          audit_status, conducted_by, remarks, status
        ) VALUES (?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?, 1)`,
        [
          schoolId,
          branchId,
          storeId,
          auditNo,
          payload.audit_date || new Date().toISOString().slice(0, 10),
          conductorUserId || null,
          payload.remarks || null,
        ]
      );
      const auditId = ins.insertId;

      if (customCounts.length > 0) {
        for (const ci of customCounts) {
          const itemId = Number(ci.item_id);
          if (!itemId) continue;
          const balance = await InventoryStockModel.lockOrInitBalance(conn, {
            schoolId,
            branchId,
            storeId,
            itemId,
          });
          const sysQty = parseFloat(balance.on_hand_qty) || 0;
          const physQty =
            ci.physical_counted_qty !== undefined
              ? Math.max(0, parseFloat(ci.physical_counted_qty) || 0)
              : sysQty;
          await conn.query(
            `INSERT INTO inv_stock_audit_items (
              school_id, audit_id, item_id, system_qty_snapshot, physical_counted_qty,
              unit_cost, variance_reason, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              schoolId,
              auditId,
              itemId,
              sysQty,
              physQty,
              parseFloat(balance.avg_unit_cost) || 0,
              ci.variance_reason || null,
              ci.notes || null,
            ]
          );
        }
      } else {
        const [balances] = await conn.query(
          `SELECT item_id, on_hand_qty, avg_unit_cost FROM inv_stock_balances
           WHERE school_id = ? AND store_id = ? AND status != 4`,
          [schoolId, storeId]
        );
        for (const b of balances) {
          await conn.query(
            `INSERT INTO inv_stock_audit_items (
              school_id, audit_id, item_id, system_qty_snapshot, physical_counted_qty, unit_cost
            ) VALUES (?, ?, ?, ?, ?, ?)`,
            [schoolId, auditId, b.item_id, b.on_hand_qty, b.on_hand_qty, b.avg_unit_cost]
          );
        }
      }

      await conn.commit();
      return { id: auditId, audit_number: auditNo };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Approve & Post Physical Stock Audit: Reconciles variances into inv_stock_balances and inv_stock_ledger
   */
  static async approveAndPostAudit(id, schoolId, approverUserId, isSuperAdmin, scopedBranchId = null) {
    const parsedScopedBranchId = scopedBranchId ? Number(scopedBranchId) : null;
    const branchClauseSql = parsedScopedBranchId ? ' AND branch_id = ?' : '';
    const branchClauseParams = parsedScopedBranchId ? [parsedScopedBranchId] : [];

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [aRows] = await conn.query(
        `SELECT * FROM inv_stock_audits WHERE id = ? AND school_id = ? AND status != 4${branchClauseSql} LIMIT 1 FOR UPDATE`,
        [id, schoolId, ...branchClauseParams]
      );
      if (aRows.length === 0) {
        const err = new Error('Stock audit not found or does not belong to your campus branch.');
        err.statusCode = 404;
        throw err;
      }
      const audit = aRows[0];
      if (audit.audit_status === 'POSTED') {
        const err = new Error('This stock audit has already been posted.');
        err.statusCode = 400;
        throw err;
      }

      if (!isSuperAdmin && audit.conducted_by && Number(audit.conducted_by) === Number(approverUserId)) {
        const err = new Error(
          'Maker-Checker Policy: A physical stock audit must be approved by a different authorized user or Super Admin.'
        );
        err.statusCode = 403;
        throw err;
      }

      const [items] = await conn.query(
        `SELECT * FROM inv_stock_audit_items WHERE audit_id = ? AND school_id = ? ORDER BY item_id ASC FOR UPDATE`,
        [id, schoolId]
      );

      for (const ai of items) {
        const balance = await InventoryStockModel.lockOrInitBalance(conn, {
          schoolId,
          branchId: audit.branch_id,
          storeId: audit.store_id,
          itemId: ai.item_id,
        });
        const currentOnHand = parseFloat(balance.on_hand_qty) || 0;
        const physicalQty = parseFloat(ai.physical_counted_qty) || 0;
        const delta = Number((physicalQty - currentOnHand).toFixed(4));

        if (delta !== 0) {
          await InventoryStockModel.applyMovement(conn, {
            schoolId,
            branchId: audit.branch_id,
            storeId: audit.store_id,
            itemId: ai.item_id,
            txnType: delta > 0 ? 'AUDIT_SURPLUS_IN' : 'AUDIT_SHORTAGE_OUT',
            refTable: 'inv_stock_audits',
            refId: audit.id,
            refVoucherNo: audit.audit_number,
            qtyDelta: delta,
            unitCost: parseFloat(ai.unit_cost) || parseFloat(balance.avg_unit_cost) || 0,
            actorUserId: approverUserId,
            remarks: ai.variance_reason || 'Physical stock audit reconciliation',
          });
        }
      }

      await conn.query(
        `UPDATE inv_stock_audits
         SET audit_status = 'POSTED', approved_by = ?, posted_at = NOW()
         WHERE id = ? AND school_id = ?${branchClauseSql}`,
        [approverUserId || null, id, schoolId, ...branchClauseParams]
      );

      await conn.commit();
      return { id, audit_status: 'POSTED' };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  // =========================================================
  // 2. BIN CARD LEDGER & ANALYTICAL REPORTS
  // =========================================================
  static async getStockLedger(schoolId, branchId = null, query = {}) {
    const { storeId = '', itemId = '', txnType = '', startDate = '', endDate = '', search = '', limit = 200 } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT l.*,
             s.store_name,
             s.store_code,
             bm.branch_name,
             i.item_name,
             i.sku_code,
             u.unit_symbol,
             b.batch_no,
             a.asset_tag_code,
             CONCAT(IFNULL(usr.first_name,''), ' ', IFNULL(usr.last_name,'')) AS actor_name
      FROM inv_stock_ledger l
      INNER JOIN inv_stores s ON l.store_id = s.id
      INNER JOIN inv_items i ON l.item_id = i.id
      LEFT JOIN inv_units u ON i.base_unit_id = u.id
      LEFT JOIN branch_master bm ON l.branch_id = bm.id
      LEFT JOIN inv_stock_batches b ON l.batch_id = b.id
      LEFT JOIN inv_asset_serials a ON l.asset_serial_id = a.id
      LEFT JOIN user_master usr ON l.actor_user_id = usr.id
    `;
    let whereSql = ` WHERE l.school_id = ?`;
    const params = [schoolId];

    if (branchId) {
      whereSql += ` AND l.branch_id = ?`;
      params.push(Number(branchId));
    }
    if (storeId) {
      whereSql += ` AND l.store_id = ?`;
      params.push(Number(storeId));
    }
    if (itemId) {
      whereSql += ` AND l.item_id = ?`;
      params.push(Number(itemId));
    }
    if (txnType) {
      whereSql += ` AND l.txn_type = ?`;
      params.push(String(txnType));
    }
    if (startDate) {
      whereSql += ` AND DATE(l.created_at) >= ?`;
      params.push(String(startDate));
    }
    if (endDate) {
      whereSql += ` AND DATE(l.created_at) <= ?`;
      params.push(String(endDate));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (l.ref_voucher_no LIKE ? OR i.item_name LIKE ? OR i.sku_code LIKE ? OR s.store_name LIKE ?)`;
      params.push(q, q, q, q);
    }

    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM inv_stock_ledger l
         INNER JOIN inv_stores s ON l.store_id = s.id
         INNER JOIN inv_items i ON l.item_id = i.id
         ${whereSql}`,
        params
      );
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY l.created_at DESC, l.id DESC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      return formatPaginatedResult(rows, countRow?.total || 0, pg);
    }

    const [rows] = await pool.query(
      `${selectSql} ${whereSql} ORDER BY l.created_at DESC, l.id DESC LIMIT ?`,
      [...params, Math.min(1000, Math.max(10, parseInt(limit, 10) || 200))]
    );
    return rows;
  }

  /**
   * Consolidated Inventory Summary & Reports (used by Reports page AND existing SMS Dashboards)
   */
  static async getInventoryOverviewMetrics(schoolId, branchId = null) {
    const parsedSchoolId = Number(schoolId);
    const parsedBranchId = branchId ? Number(branchId) : null;

    // 1. Total Catalog Items & Active Stores
    let itemSql = `SELECT COUNT(*) AS total_items FROM inv_items WHERE school_id = ? AND status = 1`;
    const itemParams = [parsedSchoolId];
    if (parsedBranchId) {
      itemSql += ` AND branch_id = ?`;
      itemParams.push(parsedBranchId);
    }

    let storeSql = `SELECT COUNT(*) AS total_stores FROM inv_stores WHERE school_id = ? AND status = 1`;
    const storeParams = [parsedSchoolId];
    if (parsedBranchId) {
      storeSql += ` AND branch_id = ?`;
      storeParams.push(parsedBranchId);
    }

    // 2. Stock Valuation & Low-Stock Count
    let valSql = `
      SELECT COALESCE(SUM(sb.on_hand_qty * sb.avg_unit_cost), 0) AS total_valuation,
             COALESCE(SUM(sb.on_hand_qty), 0) AS total_units_on_hand,
             SUM(CASE WHEN sb.available_qty <= COALESCE(sb.reorder_level_override, i.min_reorder_level, 0) AND COALESCE(sb.reorder_level_override, i.min_reorder_level, 0) > 0 THEN 1 ELSE 0 END) AS low_stock_count
      FROM inv_stock_balances sb
      INNER JOIN inv_items i ON sb.item_id = i.id AND i.status = 1
      INNER JOIN inv_stores s ON sb.store_id = s.id AND s.status = 1
      WHERE sb.school_id = ? AND sb.status = 1
    `;
    const valParams = [parsedSchoolId];
    if (parsedBranchId) {
      valSql += ` AND sb.branch_id = ?`;
      valParams.push(parsedBranchId);
    }

    // 3. Pending Requisitions & Active POs
    let reqSql = `SELECT COUNT(*) AS pending_reqs FROM inv_requisitions WHERE school_id = ? AND req_status = 'PENDING' AND status = 1`;
    const reqParams = [parsedSchoolId];
    if (parsedBranchId) {
      reqSql += ` AND branch_id = ?`;
      reqParams.push(parsedBranchId);
    }

    let poSql = `
      SELECT COUNT(*) AS open_pos,
             COALESCE(SUM(grand_total), 0) AS open_po_value
      FROM inv_purchase_orders
      WHERE school_id = ? AND po_status IN ('PENDING_APPROVAL','APPROVED','SENT_TO_VENDOR','PARTIALLY_RECEIVED') AND status = 1
    `;
    const poParams = [parsedSchoolId];
    if (parsedBranchId) {
      poSql += ` AND branch_id = ?`;
      poParams.push(parsedBranchId);
    }

    // 4. Serialized Fixed Assets & Active Custody Count
    let assetSql = `
      SELECT COUNT(*) AS total_assets,
             SUM(CASE WHEN lifecycle_state = 'ISSUED' THEN 1 ELSE 0 END) AS issued_assets,
             SUM(CASE WHEN lifecycle_state = 'IN_STORE' THEN 1 ELSE 0 END) AS in_store_assets,
             SUM(CASE WHEN lifecycle_state = 'UNDER_MAINTENANCE' THEN 1 ELSE 0 END) AS maintenance_assets
      FROM inv_asset_serials
      WHERE school_id = ? AND status = 1
    `;
    const assetParams = [parsedSchoolId];
    if (parsedBranchId) {
      assetSql += ` AND branch_id = ?`;
      assetParams.push(parsedBranchId);
    }

    // 5. Category-wise Stock Valuation Breakdown
    const catValParams = [];
    const itemBranchJoinSql = parsedBranchId ? ` AND i.branch_id = ?` : '';
    const sbBranchJoinSql = parsedBranchId ? ` AND sb.branch_id = ?` : '';
    const catBranchWhereSql = parsedBranchId ? ` AND c.branch_id = ?` : '';
    if (parsedBranchId) {
      catValParams.push(parsedBranchId, parsedBranchId);
    }
    catValParams.push(parsedSchoolId);
    if (parsedBranchId) {
      catValParams.push(parsedBranchId);
    }

    let catValSql = `
      SELECT c.category_name,
             c.default_item_type_id,
             COALESCE(dit.type_name, c.default_item_type) AS default_item_type_name,
             c.default_item_type,
             COUNT(DISTINCT i.id) AS items_count,
             COALESCE(SUM(sb.on_hand_qty), 0) AS total_qty,
             ROUND(COALESCE(SUM(sb.on_hand_qty * sb.avg_unit_cost), 0), 2) AS valuation
      FROM inv_categories c
      LEFT JOIN inv_item_types dit ON c.default_item_type_id = dit.id
      LEFT JOIN inv_items i ON i.category_id = c.id AND i.school_id = c.school_id AND i.status = 1${itemBranchJoinSql}
      LEFT JOIN inv_stock_balances sb ON sb.item_id = i.id AND sb.school_id = c.school_id${sbBranchJoinSql}
      WHERE c.school_id = ? AND c.status = 1${catBranchWhereSql}
      GROUP BY c.id, c.category_name, c.default_item_type_id, dit.type_name, c.default_item_type
      ORDER BY valuation DESC, c.category_name ASC
    `;

    // 6. Low Stock Alert Items (Top 8)
    const lowStockParams = [parsedSchoolId];
    let lowStockBranchSql = '';
    if (parsedBranchId) {
      lowStockBranchSql = ` AND sb.branch_id = ?`;
      lowStockParams.push(parsedBranchId);
    }
    let lowStockItemsSql = `
      SELECT sb.id,
             i.item_name,
             i.sku_code,
             s.store_name,
             u.unit_symbol,
             sb.available_qty,
             COALESCE(sb.reorder_level_override, i.min_reorder_level, 0) AS reorder_level
      FROM inv_stock_balances sb
      INNER JOIN inv_items i ON sb.item_id = i.id AND i.status = 1
      INNER JOIN inv_stores s ON sb.store_id = s.id AND s.status = 1
      LEFT JOIN inv_units u ON i.base_unit_id = u.id
      WHERE sb.school_id = ?
        AND COALESCE(sb.reorder_level_override, i.min_reorder_level, 0) > 0
        AND sb.available_qty <= COALESCE(sb.reorder_level_override, i.min_reorder_level, 0)
        ${lowStockBranchSql}
      ORDER BY sb.available_qty ASC
      LIMIT 8
    `;

    const [
      [itemRows],
      [storeRows],
      [valRows],
      [reqRows],
      [poRows],
      [assetRows],
      [catValRows],
      [lowStockRows],
    ] = await Promise.all([
      pool.query(itemSql, itemParams),
      pool.query(storeSql, storeParams),
      pool.query(valSql, valParams),
      pool.query(reqSql, reqParams),
      pool.query(poSql, poParams),
      pool.query(assetSql, assetParams),
      pool.query(catValSql, catValParams),
      pool.query(lowStockItemsSql, lowStockParams),
    ]);

    return {
      totalItems: Number(itemRows[0]?.total_items || 0),
      totalStores: Number(storeRows[0]?.total_stores || 0),
      totalValuation: Number(parseFloat(valRows[0]?.total_valuation || 0).toFixed(2)),
      totalUnitsOnHand: Number(parseFloat(valRows[0]?.total_units_on_hand || 0).toFixed(2)),
      lowStockCount: Number(valRows[0]?.low_stock_count || 0),
      pendingRequisitions: Number(reqRows[0]?.pending_reqs || 0),
      openPurchaseOrders: Number(poRows[0]?.open_pos || 0),
      openPoValue: Number(parseFloat(poRows[0]?.open_po_value || 0).toFixed(2)),
      assets: {
        total: Number(assetRows[0]?.total_assets || 0),
        issued: Number(assetRows[0]?.issued_assets || 0),
        inStore: Number(assetRows[0]?.in_store_assets || 0),
        maintenance: Number(assetRows[0]?.maintenance_assets || 0),
      },
      byCategory: catValRows || [],
      lowStockAlerts: lowStockRows || [],
    };
  }
}

module.exports = InventoryAuditReportModel;
