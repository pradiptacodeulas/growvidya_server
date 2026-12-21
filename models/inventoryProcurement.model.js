const { pool } = require('../config/db.config');
const InventorySettingModel = require('./inventorySetting.model');
const InventoryStockModel = require('./inventoryStock.model');
const { parseOptInPagination, formatPaginatedResult } = require('../utils/inventoryPagination.util');

class InventoryProcurementModel {
  // =========================================================
  // 1. REQUISITIONS (inv_requisitions & inv_requisition_items)
  // =========================================================
  static async getRequisitions(schoolId, branchId = null, query = {}) {
    const { reqStatus = '', requisitionType = '', requesterTeacherId = '', search = '' } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT r.*,
             DATE_FORMAT(r.required_by_date, '%Y-%m-%d') AS required_by_date,
             s.store_name AS target_store_name,
             bm.branch_name,
             CASE
               WHEN r.requester_role_type = 'TEACHER' THEN CONCAT(IFNULL(tm.first_name,''), ' ', IFNULL(tm.last_name,''))
               ELSE CONCAT(IFNULL(um.first_name,''), ' ', IFNULL(um.last_name,''))
             END AS requester_name,
             CONCAT(IFNULL(rev.first_name,''), ' ', IFNULL(rev.last_name,'')) AS reviewer_name
      FROM inv_requisitions r
      LEFT JOIN inv_stores s ON r.target_store_id = s.id
      LEFT JOIN branch_master bm ON r.branch_id = bm.id
      LEFT JOIN teacher_master tm ON r.requester_teacher_id = tm.id
      LEFT JOIN user_master um ON COALESCE(r.requester_user_id, r.requester_staff_id) = um.id
      LEFT JOIN user_master rev ON r.reviewed_by_user_id = rev.id
    `;
    let whereSql = ` WHERE r.school_id = ? AND r.status != 4`;
    const params = [schoolId];

    if (branchId) {
      whereSql += ` AND r.branch_id = ?`;
      params.push(Number(branchId));
    }
    if (reqStatus) {
      whereSql += ` AND r.req_status = ?`;
      params.push(String(reqStatus));
    }
    if (requisitionType) {
      whereSql += ` AND r.requisition_type = ?`;
      params.push(String(requisitionType));
    }
    if (requesterTeacherId) {
      whereSql += ` AND r.requester_teacher_id = ?`;
      params.push(Number(requesterTeacherId));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (r.requisition_no LIKE ? OR s.store_name LIKE ?)`;
      params.push(q, q);
    }

    let total = 0;
    let reqs;
    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM inv_requisitions r
         LEFT JOIN inv_stores s ON r.target_store_id = s.id
         ${whereSql}`,
        params
      );
      total = countRow?.total || 0;
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY r.id DESC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      reqs = rows;
    } else {
      const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY r.id DESC`, params);
      reqs = rows;
    }

    if (reqs.length > 0) {
      const reqIds = reqs.map((r) => r.id);
      const [items] = await pool.query(
        `SELECT ri.*,
                i.item_name,
                i.sku_code,
                i.category_id,
                c.category_name,
                i.standard_purchase_price,
                u.unit_symbol
         FROM inv_requisition_items ri
         INNER JOIN inv_items i ON ri.item_id = i.id
         LEFT JOIN inv_categories c ON i.category_id = c.id
         LEFT JOIN inv_units u ON i.base_unit_id = u.id
         WHERE ri.requisition_id IN (?)`,
        [reqIds]
      );
      const itemMap = {};
      for (const it of items) {
        if (!itemMap[it.requisition_id]) itemMap[it.requisition_id] = [];
        itemMap[it.requisition_id].push(it);
      }
      for (const r of reqs) {
        r.items = itemMap[r.id] || [];
      }
    }

    return pg.enabled ? formatPaginatedResult(reqs, total, pg) : reqs;
  }

  static async getRequisitionById(id, schoolId, branchId = null) {
    const parsedId = Number(id);
    if (!Number.isInteger(parsedId) || parsedId <= 0) return null;

    let sql = `
      SELECT r.*,
             DATE_FORMAT(r.required_by_date, '%Y-%m-%d') AS required_by_date,
             s.store_name AS target_store_name,
             bm.branch_name,
             CASE
               WHEN r.requester_role_type = 'TEACHER' THEN CONCAT(IFNULL(tm.first_name,''), ' ', IFNULL(tm.last_name,''))
               ELSE CONCAT(IFNULL(um.first_name,''), ' ', IFNULL(um.last_name,''))
             END AS requester_name,
             CONCAT(IFNULL(rev.first_name,''), ' ', IFNULL(rev.last_name,'')) AS reviewer_name
      FROM inv_requisitions r
      LEFT JOIN inv_stores s ON r.target_store_id = s.id
      LEFT JOIN branch_master bm ON r.branch_id = bm.id
      LEFT JOIN teacher_master tm ON r.requester_teacher_id = tm.id
      LEFT JOIN user_master um ON COALESCE(r.requester_user_id, r.requester_staff_id) = um.id
      LEFT JOIN user_master rev ON r.reviewed_by_user_id = rev.id
      WHERE r.id = ? AND r.school_id = ? AND r.status != 4
    `;
    const params = [parsedId, schoolId];
    if (branchId) {
      sql += ` AND r.branch_id = ?`;
      params.push(Number(branchId));
    }
    sql += ` LIMIT 1`;

    const [rows] = await pool.query(sql, params);
    if (rows.length === 0) return null;

    const reqRow = rows[0];
    const [items] = await pool.query(
      `SELECT ri.*,
              i.item_name,
              i.sku_code,
              i.category_id,
              c.category_name,
              i.standard_purchase_price,
              u.unit_symbol
       FROM inv_requisition_items ri
       INNER JOIN inv_items i ON ri.item_id = i.id
       LEFT JOIN inv_categories c ON i.category_id = c.id
       LEFT JOIN inv_units u ON i.base_unit_id = u.id
       WHERE ri.requisition_id = ? AND ri.school_id = ?
       ORDER BY ri.id ASC`,
      [parsedId, schoolId]
    );
    reqRow.items = items || [];
    return reqRow;
  }

  static async createRequisition(schoolId, resolvedBranchId, actorContext, payload) {
    const targetStoreId = Number(payload.target_store_id);
    const items = Array.isArray(payload.items) ? payload.items : [];

    if (!targetStoreId || items.length === 0) {
      const err = new Error('Target store and at least one requested item are required.');
      err.statusCode = 400;
      throw err;
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [storeRows] = await conn.query(
        `SELECT id, branch_id FROM inv_stores WHERE id = ? AND school_id = ? AND status = 1 LIMIT 1`,
        [targetStoreId, schoolId]
      );
      if (storeRows.length === 0) {
        const err = new Error('Target store is invalid or inactive.');
        err.statusCode = 400;
        throw err;
      }
      const parsedResolvedBranch = resolvedBranchId ? Number(resolvedBranchId) : null;
      if (parsedResolvedBranch && Number(storeRows[0].branch_id) !== parsedResolvedBranch) {
        const err = new Error('Target store does not belong to your campus branch.');
        err.statusCode = 403;
        throw err;
      }
      const branchId = Number(storeRows[0].branch_id) || parsedResolvedBranch;

      const reqItemIds = [...new Set(items.map((it) => Number(it.item_id)).filter((x) => Number.isInteger(x) && x > 0))];
      if (reqItemIds.length === 0) {
        const err = new Error('At least one valid requested item is required.');
        err.statusCode = 400;
        throw err;
      }
      const [activeReqItems] = await conn.query(
        `SELECT id FROM inv_items WHERE id IN (?) AND school_id = ? AND status = 1 AND branch_id = ?`,
        [reqItemIds, schoolId, branchId]
      );
      if (activeReqItems.length !== reqItemIds.length) {
        const err = new Error('One or more requested catalog items are invalid, inactive, or do not belong to this campus.');
        err.statusCode = 400;
        throw err;
      }

      const reqNo = await InventorySettingModel.generateVoucherNumber(
        schoolId,
        branchId,
        'inv_requisitions',
        'requisition_no',
        'req_prefix',
        'REQ',
        conn
      );

      const roleType = actorContext.roleType || payload.requester_role_type || 'ADMIN_USER';

      const [ins] = await conn.query(
        `INSERT INTO inv_requisitions (
          school_id, branch_id, requisition_no, requisition_type, target_store_id,
          requester_role_type, requester_user_id, requester_teacher_id, requester_staff_id,
          priority, required_by_date, req_status, remarks, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, 1)`,
        [
          schoolId,
          branchId,
          reqNo,
          payload.requisition_type || 'STORE_ISSUE',
          targetStoreId,
          roleType,
          roleType === 'ADMIN_USER' ? actorContext.userId : null,
          roleType === 'TEACHER' ? actorContext.teacherId : null,
          roleType === 'STAFF' ? actorContext.userId : null,
          payload.priority || 'NORMAL',
          payload.required_by_date || null,
          payload.remarks || null,
        ]
      );
      const reqId = ins.insertId;

      for (const it of items) {
        const itemId = Number(it.item_id);
        const qty = Math.max(0.01, parseFloat(it.requested_qty) || 1);
        if (itemId) {
          await conn.query(
            `INSERT INTO inv_requisition_items (
              school_id, requisition_id, item_id, requested_qty, approved_qty, fulfilled_qty, remarks
            ) VALUES (?, ?, ?, ?, ?, 0.00, ?)`,
            [schoolId, reqId, itemId, qty, qty, it.remarks || null]
          );
        }
      }

      await conn.commit();
      return { id: reqId, requisition_no: reqNo };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async updateRequisition(id, schoolId, payload, scopedBranchId = null) {
    const parsedId = Number(id);
    const targetStoreId = Number(payload.target_store_id);
    const items = Array.isArray(payload.items) ? payload.items : [];

    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      const err = new Error('Invalid requisition ID.');
      err.statusCode = 400;
      throw err;
    }

    if (!targetStoreId || items.length === 0) {
      const err = new Error('Target store and at least one requested item are required.');
      err.statusCode = 400;
      throw err;
    }

    const parsedScopedBranchId = scopedBranchId ? Number(scopedBranchId) : null;
    const branchClauseSql = parsedScopedBranchId ? ' AND branch_id = ?' : '';
    const branchClauseParams = parsedScopedBranchId ? [parsedScopedBranchId] : [];

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [existingRows] = await conn.query(
        `SELECT * FROM inv_requisitions WHERE id = ? AND school_id = ? AND status != 4${branchClauseSql} LIMIT 1 FOR UPDATE`,
        [parsedId, schoolId, ...branchClauseParams]
      );
      if (existingRows.length === 0) {
        const err = new Error('Requisition not found or does not belong to your campus branch.');
        err.statusCode = 404;
        throw err;
      }

      const existing = existingRows[0];
      const currentStatus = String(existing.req_status || '').toUpperCase();
      if (!['PENDING', 'DRAFT'].includes(currentStatus)) {
        const err = new Error(
          `Only requisitions pending approval can be edited. This requisition is already ${currentStatus}.`
        );
        err.statusCode = 400;
        throw err;
      }

      const [storeRows] = await conn.query(
        `SELECT id, branch_id FROM inv_stores WHERE id = ? AND school_id = ? AND status = 1 LIMIT 1`,
        [targetStoreId, schoolId]
      );
      if (storeRows.length === 0) {
        const err = new Error('Target store is invalid or inactive.');
        err.statusCode = 400;
        throw err;
      }
      if (parsedScopedBranchId && Number(storeRows[0].branch_id) !== parsedScopedBranchId) {
        const err = new Error('Target store does not belong to your campus branch.');
        err.statusCode = 403;
        throw err;
      }
      if (Number(storeRows[0].branch_id) !== Number(existing.branch_id)) {
        const err = new Error('Target store must belong to the same campus branch as the requisition.');
        err.statusCode = 400;
        throw err;
      }

      const branchId = Number(existing.branch_id);

      const cleanItems = [];
      for (const it of items) {
        const itemId = Number(it.item_id);
        const qty = parseFloat(it.requested_qty);
        if (!Number.isInteger(itemId) || itemId <= 0 || !Number.isFinite(qty) || qty <= 0) {
          const err = new Error('Each requested item must have a valid catalog item and quantity greater than 0.');
          err.statusCode = 400;
          throw err;
        }
        cleanItems.push({
          item_id: itemId,
          requested_qty: qty,
          remarks: it.remarks ? String(it.remarks).trim() : null,
        });
      }

      const reqItemIds = [...new Set(cleanItems.map((it) => it.item_id))];
      const [activeReqItems] = await conn.query(
        `SELECT id FROM inv_items WHERE id IN (?) AND school_id = ? AND status = 1 AND branch_id = ?`,
        [reqItemIds, schoolId, branchId]
      );
      if (activeReqItems.length !== reqItemIds.length) {
        const err = new Error(
          'One or more requested catalog items are invalid, inactive, or do not belong to this campus.'
        );
        err.statusCode = 400;
        throw err;
      }

      await conn.query(
        `UPDATE inv_requisitions
         SET requisition_type = ?,
             target_store_id = ?,
             priority = ?,
             required_by_date = ?,
             remarks = ?
         WHERE id = ? AND school_id = ?${branchClauseSql}`,
        [
          payload.requisition_type || existing.requisition_type || 'STORE_ISSUE',
          targetStoreId,
          payload.priority || existing.priority || 'NORMAL',
          payload.required_by_date || null,
          payload.remarks !== undefined ? String(payload.remarks || '').trim() || null : existing.remarks,
          parsedId,
          schoolId,
          ...branchClauseParams,
        ]
      );

      await conn.query(
        `DELETE FROM inv_requisition_items WHERE requisition_id = ? AND school_id = ?`,
        [parsedId, schoolId]
      );

      for (const it of cleanItems) {
        await conn.query(
          `INSERT INTO inv_requisition_items (
            school_id, requisition_id, item_id, requested_qty, approved_qty, fulfilled_qty, remarks
          ) VALUES (?, ?, ?, ?, ?, 0.00, ?)`,
          [schoolId, parsedId, it.item_id, it.requested_qty, it.requested_qty, it.remarks]
        );
      }

      await conn.commit();
      return { id: parsedId, requisition_no: existing.requisition_no };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async reviewRequisition(id, schoolId, reviewerUserId, { action, approvedItems = [], remarks = null }, scopedBranchId = null) {
    const statusMap = {
      APPROVE: 'APPROVED',
      REJECT: 'REJECTED',
      CANCEL: 'CANCELLED',
    };
    const nextStatus = statusMap[String(action || '').toUpperCase()] || action;
    if (!['APPROVED', 'REJECTED', 'CANCELLED'].includes(nextStatus)) {
      const err = new Error('Invalid review action. Use APPROVE, REJECT, or CANCEL.');
      err.statusCode = 400;
      throw err;
    }

    const parsedScopedBranchId = scopedBranchId ? Number(scopedBranchId) : null;
    const branchClauseSql = parsedScopedBranchId ? ' AND branch_id = ?' : '';
    const branchClauseParams = parsedScopedBranchId ? [parsedScopedBranchId] : [];

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [rows] = await conn.query(
        `SELECT * FROM inv_requisitions WHERE id = ? AND school_id = ? AND status != 4${branchClauseSql} LIMIT 1 FOR UPDATE`,
        [id, schoolId, ...branchClauseParams]
      );
      if (rows.length === 0) {
        const err = new Error('Requisition not found or does not belong to your campus branch.');
        err.statusCode = 404;
        throw err;
      }

      await conn.query(
        `UPDATE inv_requisitions
         SET req_status = ?, reviewed_by_user_id = ?, reviewed_at = NOW(), remarks = COALESCE(?, remarks)
         WHERE id = ? AND school_id = ?${branchClauseSql}`,
        [nextStatus, reviewerUserId || null, remarks, id, schoolId, ...branchClauseParams]
      );

      if (nextStatus === 'APPROVED' && Array.isArray(approvedItems) && approvedItems.length > 0) {
        for (const ai of approvedItems) {
          if (ai.id && ai.approved_qty !== undefined) {
            await conn.query(
              `UPDATE inv_requisition_items SET approved_qty = ? WHERE id = ? AND requisition_id = ? AND school_id = ?`,
              [Math.max(0, parseFloat(ai.approved_qty) || 0), ai.id, id, schoolId]
            );
          }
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
  // 2. PURCHASE ORDERS (inv_purchase_orders & inv_po_items)
  // =========================================================
  static async getPurchaseOrders(schoolId, branchId = null, query = {}) {
    const { poStatus = '', supplierId = '', search = '' } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT po.*,
             DATE_FORMAT(po.order_date, '%Y-%m-%d') AS order_date,
             DATE_FORMAT(po.expected_delivery_date, '%Y-%m-%d') AS expected_delivery_date,
             sup.company_name AS supplier_name,
             sup.supplier_code,
             sup.email AS supplier_email,
             sup.phone AS supplier_phone,
             s.store_name AS receiving_store_name,
             bm.branch_name,
             req.requisition_no,
             CONCAT(IFNULL(uc.first_name,''), ' ', IFNULL(uc.last_name,'')) AS created_by_name,
             CONCAT(IFNULL(ua.first_name,''), ' ', IFNULL(ua.last_name,'')) AS approved_by_name
      FROM inv_purchase_orders po
      LEFT JOIN inv_suppliers sup ON po.supplier_id = sup.id
      LEFT JOIN inv_stores s ON po.receiving_store_id = s.id
      LEFT JOIN branch_master bm ON po.branch_id = bm.id
      LEFT JOIN inv_requisitions req ON po.requisition_id = req.id
      LEFT JOIN user_master uc ON po.created_by = uc.id
      LEFT JOIN user_master ua ON po.approved_by = ua.id
    `;
    let whereSql = ` WHERE po.school_id = ? AND po.status != 4`;
    const params = [schoolId];

    if (branchId) {
      whereSql += ` AND po.branch_id = ?`;
      params.push(Number(branchId));
    }
    if (poStatus) {
      whereSql += ` AND po.po_status = ?`;
      params.push(String(poStatus));
    }
    if (supplierId) {
      whereSql += ` AND po.supplier_id = ?`;
      params.push(Number(supplierId));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (po.po_number LIKE ? OR sup.company_name LIKE ? OR s.store_name LIKE ?)`;
      params.push(q, q, q);
    }

    let total = 0;
    let pos;
    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM inv_purchase_orders po
         LEFT JOIN inv_suppliers sup ON po.supplier_id = sup.id
         LEFT JOIN inv_stores s ON po.receiving_store_id = s.id
         ${whereSql}`,
        params
      );
      total = countRow?.total || 0;
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY po.id DESC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      pos = rows;
    } else {
      const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY po.id DESC`, params);
      pos = rows;
    }

    if (pos.length > 0) {
      const poIds = pos.map((p) => p.id);
      const [items] = await pool.query(
        `SELECT poi.*, i.item_name, i.sku_code, i.category_id, c.category_name, i.is_serialized, i.is_batch_tracked, u.unit_symbol
         FROM inv_po_items poi
         INNER JOIN inv_items i ON poi.item_id = i.id
         LEFT JOIN inv_categories c ON i.category_id = c.id
         LEFT JOIN inv_units u ON i.base_unit_id = u.id
         WHERE poi.po_id IN (?)`,
        [poIds]
      );
      const itemMap = {};
      for (const it of items) {
        if (!itemMap[it.po_id]) itemMap[it.po_id] = [];
        itemMap[it.po_id].push(it);
      }
      for (const p of pos) {
        p.items = itemMap[p.id] || [];
      }
    }

    return pg.enabled ? formatPaginatedResult(pos, total, pg) : pos;
  }

  static async getPurchaseOrderById(id, schoolId, branchId = null) {
    const parsedId = Number(id);
    if (!Number.isInteger(parsedId) || parsedId <= 0) return null;

    let sql = `
      SELECT po.*,
             DATE_FORMAT(po.order_date, '%Y-%m-%d') AS order_date,
             DATE_FORMAT(po.expected_delivery_date, '%Y-%m-%d') AS expected_delivery_date,
             sup.company_name AS supplier_name,
             sup.supplier_code,
             sup.email AS supplier_email,
             sup.phone AS supplier_phone,
             s.store_name AS receiving_store_name,
             bm.branch_name,
             req.requisition_no,
             CONCAT(IFNULL(uc.first_name,''), ' ', IFNULL(uc.last_name,'')) AS created_by_name,
             CONCAT(IFNULL(ua.first_name,''), ' ', IFNULL(ua.last_name,'')) AS approved_by_name
      FROM inv_purchase_orders po
      LEFT JOIN inv_suppliers sup ON po.supplier_id = sup.id
      LEFT JOIN inv_stores s ON po.receiving_store_id = s.id
      LEFT JOIN branch_master bm ON po.branch_id = bm.id
      LEFT JOIN inv_requisitions req ON po.requisition_id = req.id
      LEFT JOIN user_master uc ON po.created_by = uc.id
      LEFT JOIN user_master ua ON po.approved_by = ua.id
      WHERE po.id = ? AND po.school_id = ? AND po.status != 4
    `;
    const params = [parsedId, schoolId];
    if (branchId) {
      sql += ` AND po.branch_id = ?`;
      params.push(Number(branchId));
    }
    sql += ` LIMIT 1`;

    const [rows] = await pool.query(sql, params);
    if (rows.length === 0) return null;

    const poRow = rows[0];
    const [items] = await pool.query(
      `SELECT poi.*,
              i.item_name,
              i.sku_code,
              i.category_id,
              c.category_name,
              i.is_serialized,
              i.is_batch_tracked,
              u.unit_symbol
       FROM inv_po_items poi
       INNER JOIN inv_items i ON poi.item_id = i.id
       LEFT JOIN inv_categories c ON i.category_id = c.id
       LEFT JOIN inv_units u ON i.base_unit_id = u.id
       WHERE poi.po_id = ? AND poi.school_id = ?
       ORDER BY poi.id ASC`,
      [parsedId, schoolId]
    );
    poRow.items = items || [];
    return poRow;
  }

  static async createPurchaseOrder(schoolId, resolvedBranchId, creatorUserId, payload) {
    const supplierId = Number(payload.supplier_id);
    const receivingStoreId = Number(payload.receiving_store_id);
    const items = Array.isArray(payload.items) ? payload.items : [];

    if (!supplierId || !receivingStoreId || items.length === 0) {
      const err = new Error('Supplier, receiving store, and at least one PO line item are required.');
      err.statusCode = 400;
      throw err;
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [storeRows] = await conn.query(
        `SELECT id, branch_id FROM inv_stores WHERE id = ? AND school_id = ? AND status = 1 LIMIT 1`,
        [receivingStoreId, schoolId]
      );
      if (storeRows.length === 0) {
        const err = new Error('Receiving store is invalid or inactive.');
        err.statusCode = 400;
        throw err;
      }
      const parsedResolvedBranch = resolvedBranchId ? Number(resolvedBranchId) : null;
      if (parsedResolvedBranch && Number(storeRows[0].branch_id) !== parsedResolvedBranch) {
        const err = new Error('Receiving store does not belong to your campus branch.');
        err.statusCode = 403;
        throw err;
      }
      const branchId = Number(storeRows[0].branch_id) || parsedResolvedBranch;

      const [supplierRows] = await conn.query(
        `SELECT id FROM inv_suppliers WHERE id = ? AND school_id = ? AND status = 1 AND branch_id = ? LIMIT 1`,
        [supplierId, schoolId, branchId]
      );
      if (supplierRows.length === 0) {
        const err = new Error('Selected supplier is invalid, inactive, or does not belong to this campus.');
        err.statusCode = 400;
        throw err;
      }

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

      const poItemIds = [...new Set(items.map((it) => Number(it.item_id)).filter((x) => Number.isInteger(x) && x > 0))];
      if (poItemIds.length === 0) {
        const err = new Error('At least one valid PO line item is required.');
        err.statusCode = 400;
        throw err;
      }
      const [activePoItems] = await conn.query(
        `SELECT id FROM inv_items WHERE id IN (?) AND school_id = ? AND status = 1 AND branch_id = ?`,
        [poItemIds, schoolId, branchId]
      );
      if (activePoItems.length !== poItemIds.length) {
        const err = new Error('One or more PO catalog items are invalid, inactive, or do not belong to this campus.');
        err.statusCode = 400;
        throw err;
      }

      const settings = await InventorySettingModel.getSettings(schoolId, branchId, conn);
      const poNo = await InventorySettingModel.generateVoucherNumber(
        schoolId,
        branchId,
        'inv_purchase_orders',
        'po_number',
        'po_prefix',
        'PO',
        conn
      );

      let subtotal = 0;
      let totalDiscount = 0;
      let totalTax = 0;
      const computedItems = [];

      for (const it of items) {
        const itemId = Number(it.item_id);
        const qty = Math.max(0.01, parseFloat(it.ordered_qty) || 1);
        const unitPrice = Math.max(0, parseFloat(it.unit_price) || 0);
        const discPct = Math.min(100, Math.max(0, parseFloat(it.discount_pct) || 0));
        const taxPct = Math.min(100, Math.max(0, parseFloat(it.tax_pct) || 0));

        const gross = qty * unitPrice;
        const discAmt = gross * (discPct / 100);
        const taxable = gross - discAmt;
        const taxAmt = taxable * (taxPct / 100);
        const lineTotal = Number((taxable + taxAmt).toFixed(2));

        subtotal += gross;
        totalDiscount += discAmt;
        totalTax += taxAmt;

        computedItems.push({
          itemId,
          qty,
          unitPrice,
          discPct,
          taxPct,
          lineTotal,
        });
      }

      const freight = Math.max(0, parseFloat(payload.freight_charges) || 0);
      const grandTotal = Number((subtotal - totalDiscount + totalTax + freight).toFixed(2));

      // Check auto-approve policy from inv_tenant_settings
      const approvalRequired = Number(settings?.po_approval_required ?? 1) === 1;
      const autoLimit = parseFloat(settings?.po_auto_approve_limit) || 0;
      const autoApproved = !approvalRequired || grandTotal <= autoLimit;

      const initialStatus = autoApproved ? 'APPROVED' : 'PENDING_APPROVAL';

      const [ins] = await conn.query(
        `INSERT INTO inv_purchase_orders (
          school_id, branch_id, po_number, supplier_id, receiving_store_id, requisition_id,
          order_date, expected_delivery_date, subtotal_amount, discount_amount, tax_amount,
          freight_charges, grand_total, po_status, created_by, approved_by, approved_at, remarks, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          schoolId,
          branchId,
          poNo,
          supplierId,
          receivingStoreId,
          payload.requisition_id ? Number(payload.requisition_id) : null,
          payload.order_date || new Date().toISOString().slice(0, 10),
          payload.expected_delivery_date || null,
          Number(subtotal.toFixed(2)),
          Number(totalDiscount.toFixed(2)),
          Number(totalTax.toFixed(2)),
          Number(freight.toFixed(2)),
          grandTotal,
          initialStatus,
          creatorUserId || null,
          autoApproved ? creatorUserId || null : null,
          autoApproved ? new Date() : null,
          payload.remarks || null,
        ]
      );
      const poId = ins.insertId;

      for (const ci of computedItems) {
        await conn.query(
          `INSERT INTO inv_po_items (
            school_id, po_id, item_id, ordered_qty, received_accepted_qty,
            unit_price, discount_pct, tax_pct, line_total
          ) VALUES (?, ?, ?, ?, 0.00, ?, ?, ?, ?)`,
          [schoolId, poId, ci.itemId, ci.qty, ci.unitPrice, ci.discPct, ci.taxPct, ci.lineTotal]
        );
      }

      if (payload.requisition_id) {
        await conn.query(
          `UPDATE inv_requisitions SET req_status = 'FULFILLED' WHERE id = ? AND school_id = ? AND branch_id = ?`,
          [Number(payload.requisition_id), schoolId, branchId]
        );
      }

      await conn.commit();
      return { id: poId, po_number: poNo, po_status: initialStatus, grand_total: grandTotal };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async updatePurchaseOrderStatus(id, schoolId, actorUserId, isSuperAdmin, { po_status }, scopedBranchId = null) {
    const parsedScopedBranchId = scopedBranchId ? Number(scopedBranchId) : null;
    const branchClauseSql = parsedScopedBranchId ? ' AND branch_id = ?' : '';
    const branchClauseParams = parsedScopedBranchId ? [parsedScopedBranchId] : [];

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [rows] = await conn.query(
        `SELECT * FROM inv_purchase_orders WHERE id = ? AND school_id = ? AND status != 4${branchClauseSql} LIMIT 1 FOR UPDATE`,
        [id, schoolId, ...branchClauseParams]
      );
      if (rows.length === 0) {
        const err = new Error('Purchase order not found or does not belong to your campus branch.');
        err.statusCode = 404;
        throw err;
      }
      const po = rows[0];
      const settings = await InventorySettingModel.getSettings(schoolId, po.branch_id, conn);

      // Maker-Checker rule for PO approval above po_auto_approve_limit (Super Admin exempt)
      if (
        po_status === 'APPROVED' &&
        !isSuperAdmin &&
        Number(settings?.po_approval_required) === 1 &&
        parseFloat(po.grand_total) > (parseFloat(settings?.po_auto_approve_limit) || 0) &&
        po.created_by &&
        Number(po.created_by) === Number(actorUserId)
      ) {
        const err = new Error(
          'Maker-Checker Policy: Purchase Orders above the auto-approve threshold must be approved by a different authorized user or Super Admin.'
        );
        err.statusCode = 403;
        throw err;
      }

      await conn.query(
        `UPDATE inv_purchase_orders
         SET po_status = ?,
             approved_by = CASE WHEN ? = 'APPROVED' THEN ? ELSE approved_by END,
             approved_at = CASE WHEN ? = 'APPROVED' THEN NOW() ELSE approved_at END
         WHERE id = ? AND school_id = ?${branchClauseSql}`,
        [po_status, po_status, actorUserId || null, po_status, id, schoolId, ...branchClauseParams]
      );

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
  // 3. GOODS RECEIPT NOTE - GRN (inv_grn & inv_grn_items)
  // =========================================================
  static async getGrns(schoolId, branchId = null, query = {}) {
    const { supplierId = '', storeId = '', search = '' } = query || {};
    const pg = parseOptInPagination(query);

    const selectSql = `
      SELECT g.*,
             sup.company_name AS supplier_name,
             sup.supplier_code,
             s.store_name,
             bm.branch_name,
             po.po_number,
             CONCAT(IFNULL(u.first_name,''), ' ', IFNULL(u.last_name,'')) AS received_by_name
      FROM inv_grn g
      LEFT JOIN inv_suppliers sup ON g.supplier_id = sup.id
      LEFT JOIN inv_stores s ON g.store_id = s.id
      LEFT JOIN branch_master bm ON g.branch_id = bm.id
      LEFT JOIN inv_purchase_orders po ON g.po_id = po.id
      LEFT JOIN user_master u ON g.received_by = u.id
    `;
    let whereSql = ` WHERE g.school_id = ? AND g.status != 4`;
    const params = [schoolId];

    if (branchId) {
      whereSql += ` AND g.branch_id = ?`;
      params.push(Number(branchId));
    }
    if (supplierId) {
      whereSql += ` AND g.supplier_id = ?`;
      params.push(Number(supplierId));
    }
    if (storeId) {
      whereSql += ` AND g.store_id = ?`;
      params.push(Number(storeId));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      whereSql += ` AND (g.grn_number LIKE ? OR g.vendor_invoice_no LIKE ? OR sup.company_name LIKE ?)`;
      params.push(q, q, q);
    }

    let total = 0;
    let grns;
    if (pg.enabled) {
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM inv_grn g
         LEFT JOIN inv_suppliers sup ON g.supplier_id = sup.id
         ${whereSql}`,
        params
      );
      total = countRow?.total || 0;
      const [rows] = await pool.query(
        `${selectSql} ${whereSql} ORDER BY g.id DESC LIMIT ? OFFSET ?`,
        [...params, pg.limit, pg.offset]
      );
      grns = rows;
    } else {
      const [rows] = await pool.query(`${selectSql} ${whereSql} ORDER BY g.id DESC`, params);
      grns = rows;
    }

    if (grns.length > 0) {
      const grnIds = grns.map((g) => g.id);
      const [items] = await pool.query(
        `SELECT gi.*, i.item_name, i.sku_code, u.unit_symbol, b.batch_no, b.expiry_date
         FROM inv_grn_items gi
         INNER JOIN inv_items i ON gi.item_id = i.id
         LEFT JOIN inv_units u ON i.base_unit_id = u.id
         LEFT JOIN inv_stock_batches b ON gi.batch_id = b.id
         WHERE gi.grn_id IN (?)`,
        [grnIds]
      );
      const itemMap = {};
      for (const it of items) {
        if (!itemMap[it.grn_id]) itemMap[it.grn_id] = [];
        itemMap[it.grn_id].push(it);
      }
      for (const g of grns) {
        g.items = itemMap[g.id] || [];
      }
    }

    return pg.enabled ? formatPaginatedResult(grns, total, pg) : grns;
  }

  /**
   * Post GRN: Atomically creates inv_grn, inv_grn_items, batches/serials, updates PO progress,
   * and recalculates Weighted Average Cost via InventoryStockModel.applyMovement.
   */
  static async postGrn(schoolId, resolvedBranchId, actorUserId, payload) {
    const supplierId = Number(payload.supplier_id);
    const storeId = Number(payload.store_id);
    const poId = payload.po_id ? Number(payload.po_id) : null;
    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    const idempotencyKey = payload.idempotency_key ? String(payload.idempotency_key).trim() : null;

    if (!supplierId || !storeId || rawItems.length === 0) {
      const err = new Error('Supplier, receiving store, and at least one GRN item are required.');
      err.statusCode = 400;
      throw err;
    }

    // Sort multi-line items by item_id ASC to prevent InnoDB lock-order deadlocks
    const items = [...rawItems].sort((a, b) => Number(a.item_id) - Number(b.item_id));

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [storeRows] = await conn.query(
        `SELECT id, branch_id FROM inv_stores WHERE id = ? AND school_id = ? AND status = 1 LIMIT 1`,
        [storeId, schoolId]
      );
      if (storeRows.length === 0) {
        const err = new Error('Receiving store is invalid or inactive.');
        err.statusCode = 400;
        throw err;
      }
      const parsedResolvedBranch = resolvedBranchId ? Number(resolvedBranchId) : null;
      if (parsedResolvedBranch && Number(storeRows[0].branch_id) !== parsedResolvedBranch) {
        const err = new Error('Receiving store does not belong to your campus branch.');
        err.statusCode = 403;
        throw err;
      }
      const branchId = Number(storeRows[0].branch_id) || parsedResolvedBranch;

      // Check idempotency key scoped to (schoolId, branchId)
      if (idempotencyKey) {
        const [existingGrn] = await conn.query(
          `SELECT id, grn_number, total_accepted_value FROM inv_grn WHERE school_id = ? AND branch_id = ? AND idempotency_key = ? LIMIT 1`,
          [schoolId, branchId, idempotencyKey]
        );
        if (existingGrn.length > 0) {
          await conn.rollback();
          return existingGrn[0];
        }
      }

      if (supplierId) {
        const [supRows] = await conn.query(
          `SELECT id FROM inv_suppliers WHERE id = ? AND school_id = ? AND status = 1 AND branch_id = ? LIMIT 1`,
          [supplierId, schoolId, branchId]
        );
        if (supRows.length === 0) {
          const err = new Error('Selected supplier is invalid, inactive, or does not belong to this campus.');
          err.statusCode = 400;
          throw err;
        }
      }

      if (poId) {
        const [poRows] = await conn.query(
          `SELECT * FROM inv_purchase_orders WHERE id = ? AND school_id = ? AND branch_id = ? AND status != 4 LIMIT 1 FOR UPDATE`,
          [poId, schoolId, branchId]
        );
        if (poRows.length === 0) {
          const err = new Error('Linked Purchase Order not found or does not belong to this campus branch.');
          err.statusCode = 400;
          throw err;
        }
        if (['DRAFT', 'PENDING_APPROVAL', 'CANCELLED'].includes(poRows[0].po_status)) {
          const err = new Error(`Cannot post GRN against a Purchase Order in "${poRows[0].po_status}" state.`);
          err.statusCode = 400;
          throw err;
        }
      }

      const grnNo = await InventorySettingModel.generateVoucherNumber(
        schoolId,
        branchId,
        'inv_grn',
        'grn_number',
        'grn_prefix',
        'GRN',
        conn
      );

      const [grnIns] = await conn.query(
        `INSERT INTO inv_grn (
          school_id, branch_id, grn_number, po_id, supplier_id, store_id, received_at,
          delivery_challan_no, vendor_invoice_no, vendor_invoice_date, invoice_attachment_path,
          total_accepted_value, grn_status, payment_status, idempotency_key, received_by, remarks, status
        ) VALUES (?, ?, ?, ?, ?, ?, NOW(), ?, ?, ?, ?, 0.00, 'POSTED', ?, ?, ?, ?, 1)`,
        [
          schoolId,
          branchId,
          grnNo,
          poId,
          supplierId,
          storeId,
          payload.delivery_challan_no || null,
          payload.vendor_invoice_no || null,
          payload.vendor_invoice_date || null,
          payload.invoice_attachment_path || null,
          payload.payment_status || 'UNPAID',
          idempotencyKey,
          actorUserId || null,
          payload.remarks || null,
        ]
      );
      const grnId = grnIns.insertId;

      let totalAcceptedValue = 0;

      for (const it of items) {
        const itemId = Number(it.item_id);
        const acceptedQty = Math.max(0, parseFloat(it.accepted_qty) || 0);
        const rejectedQty = Math.max(0, parseFloat(it.rejected_qty) || 0);
        const freeQty = Math.max(0, parseFloat(it.free_qty) || 0);
        const challanQty = Math.max(acceptedQty + rejectedQty, parseFloat(it.challan_qty) || acceptedQty + rejectedQty);
        const landedUnitCost = Math.max(0, parseFloat(it.landed_unit_cost) || 0);

        if (!itemId || (acceptedQty <= 0 && rejectedQty <= 0)) continue;

        const [itemRows] = await conn.query(
          `SELECT * FROM inv_items WHERE id = ? AND school_id = ? AND status = 1 AND branch_id = ? LIMIT 1`,
          [itemId, schoolId, branchId]
        );
        if (itemRows.length === 0) {
          const err = new Error(`Catalog item #${itemId} is invalid, inactive, or not accessible for this campus.`);
          err.statusCode = 400;
          throw err;
        }
        const item = itemRows[0];
        const uomFactor = Math.max(0.0001, parseFloat(item.uom_conversion_factor) || 1);
        const convertFromPurchaseUom = Boolean(it.use_purchase_uom) && uomFactor !== 1;

        const baseAcceptedQty = convertFromPurchaseUom
          ? Number(((acceptedQty + freeQty) * uomFactor).toFixed(4))
          : Number((acceptedQty + freeQty).toFixed(4));
        const baseLandedCost = convertFromPurchaseUom
          ? Number((landedUnitCost / uomFactor).toFixed(4))
          : landedUnitCost;

        totalAcceptedValue += acceptedQty * landedUnitCost;

        // 1. Handle Batch layer if item is batch-tracked
        let batchId = null;
        if (Number(item.is_batch_tracked) === 1 && baseAcceptedQty > 0) {
          const batchNo = String(it.batch_no || `${grnNo}-${itemId}`).trim().toUpperCase();
          await conn.query(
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
              branchId,
              storeId,
              itemId,
              batchNo,
              it.manufactured_date || null,
              it.expiry_date || null,
              baseAcceptedQty,
              baseAcceptedQty,
              baseLandedCost,
            ]
          );
          const [bRows] = await conn.query(
            `SELECT id FROM inv_stock_batches WHERE school_id = ? AND store_id = ? AND item_id = ? AND batch_no = ? LIMIT 1`,
            [schoolId, storeId, itemId, batchNo]
          );
          batchId = bRows[0]?.id || null;
        }

        // 2. Insert inv_grn_items
        const [giIns] = await conn.query(
          `INSERT INTO inv_grn_items (
            school_id, grn_id, po_item_id, item_id, challan_qty, accepted_qty,
            rejected_qty, free_qty, landed_unit_cost, batch_id, rejection_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            schoolId,
            grnId,
            it.po_item_id ? Number(it.po_item_id) : null,
            itemId,
            challanQty,
            acceptedQty,
            rejectedQty,
            freeQty,
            landedUnitCost,
            batchId,
            it.rejection_reason || null,
          ]
        );
        const grnItemId = giIns.insertId;

        // 3. Register serialized fixed asset tags if item is serialized
        if (Number(item.is_serialized) === 1 && baseAcceptedQty > 0) {
          const intCount = Math.round(baseAcceptedQty);
          const serialsList = Array.isArray(it.serials) ? it.serials : [];
          for (let sIdx = 0; sIdx < intCount; sIdx++) {
            const sObj = serialsList[sIdx] || {};
            const tagCode = String(
              sObj.asset_tag_code || `${item.sku_code}-${grnId}-${sIdx + 1}`
            )
              .trim()
              .toUpperCase();
            await conn.query(
              `INSERT INTO inv_asset_serials (
                school_id, branch_id, store_id, item_id, grn_item_id, asset_tag_code, oem_serial_no,
                acquisition_date, acquisition_cost, depreciation_rate_pct, warranty_expiry_date,
                condition_status, lifecycle_state, status
              ) VALUES (?, ?, ?, ?, ?, ?, ?, CURDATE(), ?, ?, ?, 'NEW', 'IN_STORE', 1)`,
              [
                schoolId,
                branchId,
                storeId,
                itemId,
                grnItemId,
                tagCode,
                sObj.oem_serial_no || null,
                baseLandedCost,
                parseFloat(it.depreciation_rate_pct) || 0,
                it.warranty_expiry_date || null,
              ]
            );
          }
        }

        // 4. Update PO item received_accepted_qty
        if (it.po_item_id && acceptedQty > 0) {
          await conn.query(
            `UPDATE inv_po_items
             SET received_accepted_qty = received_accepted_qty + ?
             WHERE id = ? AND school_id = ?`,
            [acceptedQty, Number(it.po_item_id), schoolId]
          );
        } else if (poId && acceptedQty > 0) {
          await conn.query(
            `UPDATE inv_po_items
             SET received_accepted_qty = received_accepted_qty + ?
             WHERE po_id = ? AND item_id = ? AND school_id = ?`,
            [acceptedQty, poId, itemId, schoolId]
          );
        }

        // 5. Mutate Stock Balance & Append GRN_IN to Immutable Stock Ledger
        if (baseAcceptedQty > 0) {
          await InventoryStockModel.applyMovement(conn, {
            schoolId,
            branchId,
            storeId,
            itemId,
            batchId,
            txnType: 'GRN_IN',
            refTable: 'inv_grn',
            refId: grnId,
            refVoucherNo: grnNo,
            qtyDelta: baseAcceptedQty,
            unitCost: baseLandedCost,
            actorUserId,
            remarks: `GRN Receipt from Supplier #${supplierId}`,
          });
        }
      }

      const finalTotalValue = Number(totalAcceptedValue.toFixed(2));
      await conn.query(
        `UPDATE inv_grn SET total_accepted_value = ? WHERE id = ?`,
        [finalTotalValue, grnId]
      );

      // Update linked PO fulfillment status (PARTIALLY_RECEIVED vs FULLY_RECEIVED)
      if (poId) {
        const [poItemStats] = await conn.query(
          `SELECT SUM(ordered_qty) AS total_ordered,
                  SUM(LEAST(ordered_qty, received_accepted_qty)) AS total_received
           FROM inv_po_items WHERE po_id = ? AND school_id = ?`,
          [poId, schoolId]
        );
        const totOrd = parseFloat(poItemStats[0]?.total_ordered) || 0;
        const totRec = parseFloat(poItemStats[0]?.total_received) || 0;
        const nextPoStatus = totOrd > 0 && totRec >= totOrd ? 'FULLY_RECEIVED' : 'PARTIALLY_RECEIVED';
        await conn.query(
          `UPDATE inv_purchase_orders SET po_status = ? WHERE id = ? AND school_id = ? AND branch_id = ?`,
          [nextPoStatus, poId, schoolId, branchId]
        );
      }

      await conn.commit();
      return { id: grnId, grn_number: grnNo, total_accepted_value: finalTotalValue };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }
}

module.exports = InventoryProcurementModel;
