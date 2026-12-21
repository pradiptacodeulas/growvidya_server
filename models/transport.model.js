const { pool } = require('../config/db.config');
const { hardDeleteFile } = require('../utils/file.util');
const DataScope = require('../utils/dataScope.util');

/**
 * Normalizes input status for database storage.
 * Active: 1
 * Inactive: 2 (if input is 2, '2', 0, '0', 'inactive', 'deactive', or 4/'4' on create/update)
 * Soft-deleted: 4 (handled via delete methods)
 */
const normalizeStatusForSave = (status, defaultStatus = 1) => {
  if (status === undefined || status === null || status === '') {
    return defaultStatus;
  }
  if (typeof status === 'string') {
    const s = status.trim().toLowerCase();
    if (s === 'active' || s === '1') return 1;
    if (s === 'inactive' || s === '2' || s === '0' || s === 'deactive' || s === '4') return 2;
  }
  const n = Number(status);
  if (n === 1) return 1;
  if (n === 2 || n === 0 || n === 4) return 2;
  return defaultStatus;
};

/**
 * Normalizes status filter query parameter.
 * Returns:
 *  1: filter for Active (status = 1)
 *  2: filter for Inactive (status = 2)
 *  4: explicitly requested deleted (should return empty)
 *  null: default (exclude soft-deleted status = 4 and 0)
 */
const parseStatusForFilter = (status) => {
  if (status === undefined || status === null || status === '' || status === 'null' || status === 'undefined' || status === 'all') {
    return null;
  }
  if (typeof status === 'string') {
    const s = status.trim().toLowerCase();
    if (s === 'active' || s === '1') return 1;
    if (s === 'inactive' || s === '2' || s === '0' || s === 'deactive') return 2;
    if (s === 'deleted' || s === '4') return 4;
  }
  const n = Number(status);
  if (n === 1) return 1;
  if (n === 2 || n === 0) return 2;
  if (n === 4) return 4;
  return null;
};

class TransportModel {
  // ==========================================
  // 1. ROUTES (trans_route_master)
  // ==========================================

  static async getAllRoutes(schoolId, { search, status, branchId = null } = {}) {
    let sql = `
      SELECT 
        r.id,
        r.school_id,
        r.branch_id,
        r.transport_route,
        r.bus_id,
        r.sort_order,
        r.status,
        r.fare,
        b.name AS vehicle_name,
        b.number_plate,
        b.seat AS vehicle_capacity
      FROM trans_route_master r
      LEFT JOIN bus_master b ON (r.bus_id = b.id AND b.status != 4 AND b.status != 0)
      WHERE r.school_id = ?
    `;
    const params = [schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND r.branch_id = ?`;
      params.push(cleanBranchId);
    }

    const parsedStatus = parseStatusForFilter(status);
    if (parsedStatus === 1) {
      sql += ` AND r.status = 1`;
    } else if (parsedStatus === 2) {
      sql += ` AND (r.status = 2 OR r.status = 0)`;
    } else if (parsedStatus === 4) {
      sql += ` AND 1 = 0`; // Never send soft-deleted items
    } else {
      sql += ` AND (r.status = 1 OR r.status = 2)`;
    }

    if (search && search.trim() !== '') {
      sql += ` AND (r.transport_route LIKE ? OR b.name LIKE ? OR b.number_plate LIKE ?)`;
      params.push(`%${search.trim()}%`, `%${search.trim()}%`, `%${search.trim()}%`);
    }

    sql += ` ORDER BY r.sort_order ASC, r.id DESC`;
    const [rows] = await pool.query(sql, params);
    return rows || [];
  }

  static async getRouteById(schoolId, id, branchId = null) {
    let sql = `SELECT 
        r.id,
        r.school_id,
        r.branch_id,
        r.transport_route,
        r.bus_id,
        r.bus_id AS bus,
        r.sort_order,
        r.status,
        r.fare,
        b.name AS vehicle_name,
        b.name AS bus_name,
        b.number_plate,
        b.number_plate AS bus_number,
        b.seat AS bus_seat,
        b.color AS bus_color
       FROM trans_route_master r
       LEFT JOIN bus_master b ON (r.bus_id = b.id AND b.status != 4 AND b.status != 0)
       WHERE r.id = ? AND r.school_id = ? AND r.status != 4 AND r.status != 0`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND r.branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    if (!rows || rows.length === 0) return null;
    const route = rows[0];

    if (route.bus_id) {
      const [ops] = await pool.query(
        `SELECT 
           bo.operator_id, 
           op.type,
           CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')) AS full_name,
           op.phone,
           op.email,
           op.lisence_number
         FROM bus_to_operator bo
         JOIN operator_master op ON bo.operator_id = op.id
         WHERE bo.bus_id = ? AND bo.school_id = ? AND bo.status != 4 AND bo.status != 0 AND op.status != 4 AND op.status != 0`,
        [route.bus_id, schoolId]
      );
      const driver = ops.find((o) => o.type === 1);
      const helpers = ops.filter((o) => o.type === 2);

      route.driver_id = driver ? String(driver.operator_id) : '';
      route.driver = driver ? String(driver.operator_id) : '';
      route.driver_name = driver ? driver.full_name.trim() : '';
      route.driver_phone = driver ? driver.phone : '';
      route.driver_license = driver ? driver.lisence_number : '';

      route.helpers = helpers.map((o) => String(o.operator_id));
      route.helper = helpers.map((o) => String(o.operator_id));
      route.helpers_details = helpers.map((h) => ({
        id: h.operator_id,
        name: h.full_name.trim(),
        phone: h.phone,
        email: h.email,
      }));
    }
    return route;
  }

  static async validateRouteAssignment(schoolId, { bus_id, driver_id, helpers }, excludeRouteId = null) {
    const selectedBusId = bus_id ? Number(bus_id) : null;
    const selectedDriverId = driver_id ? Number(driver_id) : null;
    const helperArr = (Array.isArray(helpers) ? helpers : [helpers])
      .filter((h) => h !== null && h !== undefined && String(h).trim() !== '')
      .map(Number);

    // 1. Check if Bus is already assigned to another route
    if (selectedBusId) {
      let busSql = `
        SELECT r.id, r.transport_route, b.name AS bus_name, b.number_plate
        FROM trans_route_master r
        LEFT JOIN bus_master b ON r.bus_id = b.id
        WHERE r.school_id = ? AND r.bus_id = ? AND r.status != 0 AND r.status != 4
      `;
      const busParams = [schoolId, selectedBusId];
      if (excludeRouteId) {
        busSql += ` AND r.id != ?`;
        busParams.push(Number(excludeRouteId));
      }
      busSql += ` LIMIT 1`;
      const [busRows] = await pool.query(busSql, busParams);
      if (busRows && busRows.length > 0) {
        const row = busRows[0];
        const busLabel = row.bus_name
          ? `${row.bus_name}${row.number_plate ? ` (${row.number_plate})` : ''}`
          : 'This bus';
        return {
          field: 'bus',
          message: `${busLabel} is already assigned to route "${row.transport_route}". A bus cannot be assigned to multiple routes.`,
        };
      }
    }

    // 2. Check if Driver is already assigned to another route
    if (selectedDriverId) {
      let drvSql = `
        SELECT r.id, r.transport_route, CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')) AS driver_name
        FROM bus_to_operator bo
        INNER JOIN trans_route_master r ON (bo.bus_id = r.bus_id AND r.school_id = bo.school_id)
        LEFT JOIN operator_master op ON bo.operator_id = op.id
        WHERE bo.school_id = ?
          AND bo.operator_id = ?
          AND bo.status != 0 AND bo.status != 4
          AND r.status != 0 AND r.status != 4
      `;
      const drvParams = [schoolId, selectedDriverId];
      if (excludeRouteId) {
        drvSql += ` AND r.id != ?`;
        drvParams.push(Number(excludeRouteId));
      }
      drvSql += ` LIMIT 1`;
      const [drvRows] = await pool.query(drvSql, drvParams);
      if (drvRows && drvRows.length > 0) {
        const row = drvRows[0];
        const drvName = (row.driver_name || '').trim() || 'This driver';
        return {
          field: 'driver',
          message: `Driver "${drvName}" is already assigned to route "${row.transport_route}". A driver cannot be assigned to multiple routes.`,
        };
      }
    }

    // 3. Check if any Helper is already assigned to another route
    if (helperArr.length > 0) {
      const placeholders = helperArr.map(() => '?').join(', ');
      let hlpSql = `
        SELECT r.id, r.transport_route, CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')) AS helper_name
        FROM bus_to_operator bo
        INNER JOIN trans_route_master r ON (bo.bus_id = r.bus_id AND r.school_id = bo.school_id)
        LEFT JOIN operator_master op ON bo.operator_id = op.id
        WHERE bo.school_id = ?
          AND bo.operator_id IN (${placeholders})
          AND bo.status != 0 AND bo.status != 4
          AND r.status != 0 AND r.status != 4
      `;
      const hlpParams = [schoolId, ...helperArr];
      if (excludeRouteId) {
        hlpSql += ` AND r.id != ?`;
        hlpParams.push(Number(excludeRouteId));
      }
      hlpSql += ` LIMIT 1`;
      const [hlpRows] = await pool.query(hlpSql, hlpParams);
      if (hlpRows && hlpRows.length > 0) {
        const row = hlpRows[0];
        const hlpName = (row.helper_name || '').trim() || 'This helper';
        return {
          field: 'helper',
          message: `Helper "${hlpName}" is already assigned to route "${row.transport_route}". A helper cannot be assigned to multiple routes.`,
        };
      }
    }

    return null;
  }

  static async createRoute(schoolId, { branch_id = null, transport_route, bus_id, bus, driver_id, driver, helpers, helper, fare, sort_order, status }) {
    const selectedBusId = bus_id || bus;
    const selectedDriverId = driver_id || driver;
    const helperList = helpers || helper || [];
    const helperArr = Array.from(
      new Set(
        (Array.isArray(helperList) ? helperList : [helperList])
          .map((h) => Number(h))
          .filter((h) => Number.isInteger(h) && h > 0)
      )
    );
    const callerBranchId = DataScope.parseBranchId(branch_id);
    let resolvedBranchId = callerBranchId;

    // Validate selected bus belongs to school (and branch when scoped)
    if (selectedBusId) {
      let busSql = 'SELECT id, branch_id FROM bus_master WHERE id = ? AND school_id = ? AND status != 4 AND status != 0';
      const busParams = [Number(selectedBusId), schoolId];
      if (callerBranchId) {
        busSql += ' AND branch_id = ?';
        busParams.push(callerBranchId);
      }
      busSql += ' LIMIT 1';
      const [bRow] = await pool.query(busSql, busParams);
      if (!bRow || bRow.length === 0) {
        const err = new Error('Selected vehicle was not found in your branch or school.');
        err.statusCode = callerBranchId ? 403 : 404;
        throw err;
      }
      if (!resolvedBranchId && bRow[0].branch_id) {
        resolvedBranchId = DataScope.parseBranchId(bRow[0].branch_id);
      }
    }

    // Validate selected driver belongs to school & branch
    if (selectedDriverId) {
      let drvSql = 'SELECT id, branch_id FROM operator_master WHERE id = ? AND school_id = ? AND type = 1 AND status != 4 AND status != 0';
      const drvParams = [Number(selectedDriverId), schoolId];
      if (resolvedBranchId) {
        drvSql += ' AND branch_id = ?';
        drvParams.push(resolvedBranchId);
      }
      drvSql += ' LIMIT 1';
      const [dRow] = await pool.query(drvSql, drvParams);
      if (!dRow || dRow.length === 0) {
        const err = new Error('Selected driver was not found in your branch or school.');
        err.statusCode = resolvedBranchId ? 403 : 404;
        throw err;
      }
    }

    // Validate selected helpers belong to school & branch
    if (helperArr.length > 0) {
      let hlpSql = 'SELECT id FROM operator_master WHERE id IN (?) AND school_id = ? AND type = 2 AND status != 4 AND status != 0';
      const hlpParams = [helperArr, schoolId];
      if (resolvedBranchId) {
        hlpSql += ' AND branch_id = ?';
        hlpParams.push(resolvedBranchId);
      }
      const [hRows] = await pool.query(hlpSql, hlpParams);
      if (!hRows || hRows.length !== helperArr.length) {
        const err = new Error('One or more selected helpers were not found in your branch or school.');
        err.statusCode = resolvedBranchId ? 403 : 404;
        throw err;
      }
    }

    const normalizedStatus = normalizeStatusForSave(status, 1);
    const [res] = await pool.query(
      `INSERT INTO trans_route_master (school_id, branch_id, transport_route, bus_id, fare, sort_order, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        schoolId,
        resolvedBranchId,
        transport_route.trim(),
        selectedBusId ? Number(selectedBusId) : null,
        Number(fare || 0),
        Number(sort_order || 1),
        normalizedStatus,
      ]
    );
    const routeId = res.insertId;

    if (selectedBusId) {
      await pool.query(
        `DELETE FROM bus_to_operator WHERE bus_id = ? AND school_id = ?`,
        [Number(selectedBusId), schoolId]
      );
      if (selectedDriverId) {
        await pool.query(
          `INSERT INTO bus_to_operator (school_id, branch_id, bus_id, operator_id, status) VALUES (?, ?, ?, ?, 1)`,
          [schoolId, resolvedBranchId, Number(selectedBusId), Number(selectedDriverId)]
        );
      }
      for (const hid of helperArr) {
        await pool.query(
          `INSERT INTO bus_to_operator (school_id, branch_id, bus_id, operator_id, status) VALUES (?, ?, ?, ?, 1)`,
          [schoolId, resolvedBranchId, Number(selectedBusId), Number(hid)]
        );
      }
    }
    return routeId;
  }

  static async updateRoute(schoolId, id, { transport_route, bus_id, bus, driver_id, driver, helpers, helper, fare, sort_order, status, branch_id }, branchId = null) {
    const selectedBusId = bus_id || bus;
    const selectedDriverId = driver_id || driver;
    const helperList = helpers || helper || [];
    const helperArr = Array.from(
      new Set(
        (Array.isArray(helperList) ? helperList : [helperList])
          .map((h) => Number(h))
          .filter((h) => Number.isInteger(h) && h > 0)
      )
    );
    const normalizedStatus = normalizeStatusForSave(status, 1);
    const callerBranchId = DataScope.parseBranchId(branchId);

    // 1. Verify existing route belongs to school (and branch when scoped)
    let existSql = 'SELECT id, bus_id, branch_id FROM trans_route_master WHERE id = ? AND school_id = ? AND status != 4';
    const existParams = [id, schoolId];
    if (callerBranchId) {
      existSql += ' AND branch_id = ?';
      existParams.push(callerBranchId);
    }
    existSql += ' LIMIT 1';
    const [existingRoute] = await pool.query(existSql, existParams);
    if (!existingRoute || existingRoute.length === 0) {
      return false;
    }
    const oldBusId = existingRoute[0].bus_id;
    const targetRouteBranchId = callerBranchId
      || DataScope.parseBranchId(branch_id)
      || DataScope.parseBranchId(existingRoute[0].branch_id);

    // 2. Validate selected bus, driver, and helpers belong to (schoolId, targetRouteBranchId)
    if (selectedBusId) {
      let busSql = 'SELECT id, branch_id FROM bus_master WHERE id = ? AND school_id = ? AND status != 4 AND status != 0';
      const busParams = [Number(selectedBusId), schoolId];
      if (targetRouteBranchId) {
        busSql += ' AND branch_id = ?';
        busParams.push(targetRouteBranchId);
      }
      busSql += ' LIMIT 1';
      const [bRow] = await pool.query(busSql, busParams);
      if (!bRow || bRow.length === 0) {
        const err = new Error('Selected vehicle was not found in your branch or school.');
        err.statusCode = targetRouteBranchId ? 403 : 404;
        throw err;
      }
    }
    if (selectedDriverId) {
      let drvSql = 'SELECT id FROM operator_master WHERE id = ? AND school_id = ? AND type = 1 AND status != 4 AND status != 0';
      const drvParams = [Number(selectedDriverId), schoolId];
      if (targetRouteBranchId) {
        drvSql += ' AND branch_id = ?';
        drvParams.push(targetRouteBranchId);
      }
      drvSql += ' LIMIT 1';
      const [dRow] = await pool.query(drvSql, drvParams);
      if (!dRow || dRow.length === 0) {
        const err = new Error('Selected driver was not found in your branch or school.');
        err.statusCode = targetRouteBranchId ? 403 : 404;
        throw err;
      }
    }
    if (helperArr.length > 0) {
      let hlpSql = 'SELECT id FROM operator_master WHERE id IN (?) AND school_id = ? AND type = 2 AND status != 4 AND status != 0';
      const hlpParams = [helperArr, schoolId];
      if (targetRouteBranchId) {
        hlpSql += ' AND branch_id = ?';
        hlpParams.push(targetRouteBranchId);
      }
      const [hRows] = await pool.query(hlpSql, hlpParams);
      if (!hRows || hRows.length !== helperArr.length) {
        const err = new Error('One or more selected helpers were not found in your branch or school.');
        err.statusCode = targetRouteBranchId ? 403 : 404;
        throw err;
      }
    }

    let sql = `UPDATE trans_route_master 
       SET transport_route = ?, bus_id = ?, fare = ?, sort_order = ?, status = ?`;
    const params = [
      transport_route.trim(),
      selectedBusId ? Number(selectedBusId) : null,
      Number(fare || 0),
      Number(sort_order || 1),
      normalizedStatus,
    ];
    if (!callerBranchId && branch_id !== undefined) {
      sql += `, branch_id = ?`;
      params.push(DataScope.parseBranchId(branch_id));
    }
    sql += ` WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, schoolId);

    if (callerBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(callerBranchId);
    }

    const [updateResult] = await pool.query(sql, params);
    if (!updateResult || Number(updateResult.affectedRows || 0) === 0) {
      return false;
    }

    if (oldBusId && (!selectedBusId || Number(oldBusId) !== Number(selectedBusId))) {
      await pool.query(
        `DELETE FROM bus_to_operator WHERE bus_id = ? AND school_id = ?`,
        [Number(oldBusId), schoolId]
      );
    }

    if (selectedBusId) {
      await pool.query(
        `DELETE FROM bus_to_operator WHERE bus_id = ? AND school_id = ?`,
        [Number(selectedBusId), schoolId]
      );
      if (selectedDriverId) {
        await pool.query(
          `INSERT INTO bus_to_operator (school_id, branch_id, bus_id, operator_id, status) VALUES (?, ?, ?, ?, 1)`,
          [schoolId, targetRouteBranchId, Number(selectedBusId), Number(selectedDriverId)]
        );
      }
      for (const hid of helperArr) {
        await pool.query(
          `INSERT INTO bus_to_operator (school_id, branch_id, bus_id, operator_id, status) VALUES (?, ?, ?, ?, 1)`,
          [schoolId, targetRouteBranchId, Number(selectedBusId), Number(hid)]
        );
      }
    }
    return true;
  }

  static async deleteRoute(schoolId, id, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let existSql = 'SELECT id, bus_id FROM trans_route_master WHERE id = ? AND school_id = ? AND status != 4';
    const existParams = [id, schoolId];
    if (cleanBranchId) {
      existSql += ' AND branch_id = ?';
      existParams.push(cleanBranchId);
    }
    existSql += ' LIMIT 1';
    const [existingRoute] = await pool.query(existSql, existParams);
    if (!existingRoute || existingRoute.length === 0) {
      return false;
    }
    const oldBusId = existingRoute[0].bus_id;

    let sql = `UPDATE trans_route_master SET status = 4 WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    if (!result || Number(result.affectedRows || 0) === 0) {
      return false;
    }

    if (oldBusId) {
      const [otherRoutes] = await pool.query(
        'SELECT id FROM trans_route_master WHERE school_id = ? AND bus_id = ? AND status != 0 AND status != 4 LIMIT 1',
        [schoolId, Number(oldBusId)]
      );
      if (!otherRoutes || otherRoutes.length === 0) {
        await pool.query(
          `DELETE FROM bus_to_operator WHERE bus_id = ? AND school_id = ?`,
          [Number(oldBusId), schoolId]
        );
      }
    }
    return true;
  }

  // ==========================================
  // 2. VEHICLES / BUSES (bus_master)
  // ==========================================

  static async getAllVehicles(schoolId, { search, status, branchId = null } = {}) {
    let sql = `
      SELECT 
        b.id,
        b.school_id,
        b.branch_id,
        b.name,
        b.number_plate,
        b.seat,
        b.color,
        b.image,
        b.status,
        MAX(IF(op.type = 1, op.id, NULL)) AS driver_id,
        NULLIF(TRIM(MAX(IF(op.type = 1, CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')), NULL))), '') AS driver_name,
        MAX(IF(op.type = 1, op.phone, NULL)) AS driver_phone,
        MAX(r.id) AS assigned_route_id,
        MAX(r.transport_route) AS assigned_route
      FROM bus_master b
      LEFT JOIN trans_route_master r ON (b.id = r.bus_id AND r.school_id = b.school_id AND r.status != 4 AND r.status != 0)
      LEFT JOIN bus_to_operator bo ON (b.id = bo.bus_id AND bo.school_id = ? AND bo.status != 4 AND bo.status != 0)
      LEFT JOIN operator_master op ON (bo.operator_id = op.id AND op.type = 1 AND op.status != 4 AND op.status != 0)
      WHERE b.school_id = ?
    `;
    const params = [schoolId, schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND b.branch_id = ?`;
      params.push(cleanBranchId);
    }

    const parsedStatus = parseStatusForFilter(status);
    if (parsedStatus === 1) {
      sql += ` AND b.status = 1`;
    } else if (parsedStatus === 2) {
      sql += ` AND (b.status = 2 OR b.status = 0)`;
    } else if (parsedStatus === 4) {
      sql += ` AND 1 = 0`; // Never send soft-deleted items
    } else {
      sql += ` AND (b.status = 1 OR b.status = 2)`;
    }

    if (search && search.trim() !== '') {
      sql += ` AND (b.name LIKE ? OR b.number_plate LIKE ? OR b.color LIKE ?)`;
      params.push(`%${search.trim()}%`, `%${search.trim()}%`, `%${search.trim()}%`);
    }

    sql += ` GROUP BY b.id, b.school_id, b.name, b.number_plate, b.seat, b.color, b.image, b.status ORDER BY b.id DESC`;
    const [rows] = await pool.query(sql, params);
    return rows || [];
  }

  static async getVehicleById(schoolId, id, branchId = null) {
    let sql = `SELECT 
        b.id,
        b.school_id,
        b.branch_id,
        b.name,
        b.number_plate,
        b.seat,
        b.color,
        b.image,
        b.status,
        MAX(IF(op.type = 1, op.id, NULL)) AS driver_id,
        NULLIF(TRIM(MAX(IF(op.type = 1, CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')), NULL))), '') AS driver_name,
        MAX(IF(op.type = 1, op.phone, NULL)) AS driver_phone
       FROM bus_master b
       LEFT JOIN bus_to_operator bo ON (b.id = bo.bus_id AND bo.school_id = ? AND bo.status != 4 AND bo.status != 0)
       LEFT JOIN operator_master op ON (bo.operator_id = op.id AND op.type = 1 AND op.status != 4 AND op.status != 0)
       WHERE b.id = ? AND b.school_id = ? AND b.status != 4 AND b.status != 0`;
    const params = [schoolId, id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND b.branch_id = ?`;
      params.push(cleanBranchId);
    }
    sql += ` GROUP BY b.id, b.school_id, b.branch_id, b.name, b.number_plate, b.seat, b.color, b.image, b.status`;

    const [rows] = await pool.query(sql, params);
    return rows && rows.length > 0 ? rows[0] : null;
  }

  static async checkVehicleNumberPlate(schoolId, numberPlate, excludeId = null) {
    if (!numberPlate || !String(numberPlate).trim()) return false;
    const cleanPlate = String(numberPlate).trim().replace(/[\s\-]/g, '');
    let sql = `SELECT id FROM bus_master WHERE school_id = ? AND LOWER(REPLACE(REPLACE(TRIM(number_plate), ' ', ''), '-', '')) = LOWER(?) AND status != 0 AND status != 4`;
    const params = [schoolId, cleanPlate];
    if (excludeId) {
      sql += ` AND id != ?`;
      params.push(excludeId);
    }
    const [rows] = await pool.query(sql, params);
    return Boolean(rows && rows.length > 0);
  }

  static async checkVehicleDuplicate(schoolId, { number_plate }, excludeId = null) {
    const isNumberPlateDuplicate = number_plate
      ? await TransportModel.checkVehicleNumberPlate(schoolId, number_plate, excludeId)
      : false;
    return { isNumberPlateDuplicate };
  }

  static async createVehicle(schoolId, { branch_id = null, name, number_plate, seat, color, driver_id, status, image = null }) {
    const resolvedBranchId = DataScope.parseBranchId(branch_id);
    if (driver_id) {
      let drvSql = 'SELECT id FROM operator_master WHERE id = ? AND school_id = ? AND type = 1 AND status != 4 AND status != 0';
      const drvParams = [Number(driver_id), schoolId];
      if (resolvedBranchId) {
        drvSql += ' AND branch_id = ?';
        drvParams.push(resolvedBranchId);
      }
      const [dRows] = await pool.query(drvSql, drvParams);
      if (!dRows || dRows.length === 0) {
        const err = new Error('Selected driver was not found in your branch or school.');
        err.statusCode = resolvedBranchId ? 403 : 404;
        throw err;
      }
    }

    const normalizedStatus = normalizeStatusForSave(status, 1);
    const [res] = await pool.query(
      `INSERT INTO bus_master (school_id, branch_id, name, number_plate, seat, color, image, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        schoolId,
        resolvedBranchId,
        name.trim(),
        number_plate ? number_plate.trim() : '',
        Number(seat || 0),
        color ? color.trim() : '',
        image || null,
        normalizedStatus,
      ]
    );
    const busId = res.insertId;

    if (driver_id) {
      await pool.query(
        `INSERT INTO bus_to_operator (school_id, branch_id, bus_id, operator_id, status)
         VALUES (?, ?, ?, ?, 1)`,
        [schoolId, resolvedBranchId, busId, Number(driver_id)]
      );
    }
    return busId;
  }

  static async updateVehicle(schoolId, id, { name, number_plate, seat, color, driver_id, status, branch_id, image }, branchId = null) {
    const normalizedStatus = normalizeStatusForSave(status, 1);
    const callerBranchId = DataScope.parseBranchId(branchId);

    // 1. Verify ownership FIRST before deleting files or modifying relations
    let existSql = 'SELECT id, image, branch_id FROM bus_master WHERE id = ? AND school_id = ? AND status != 4';
    const existParams = [id, schoolId];
    if (callerBranchId) {
      existSql += ' AND branch_id = ?';
      existParams.push(callerBranchId);
    }
    existSql += ' LIMIT 1';
    const [oldRows] = await pool.query(existSql, existParams);
    if (!oldRows || oldRows.length === 0) {
      return false;
    }
    const oldImage = oldRows[0].image;
    const busBranchId = callerBranchId
      || DataScope.parseBranchId(branch_id)
      || DataScope.parseBranchId(oldRows[0].branch_id);

    if (driver_id) {
      let drvSql = 'SELECT id FROM operator_master WHERE id = ? AND school_id = ? AND type = 1 AND status != 4 AND status != 0';
      const drvParams = [Number(driver_id), schoolId];
      if (busBranchId) {
        drvSql += ' AND branch_id = ?';
        drvParams.push(busBranchId);
      }
      const [dRows] = await pool.query(drvSql, drvParams);
      if (!dRows || dRows.length === 0) {
        const err = new Error('Selected driver was not found in your branch or school.');
        err.statusCode = busBranchId ? 403 : 404;
        throw err;
      }
    }

    let sql = `UPDATE bus_master 
       SET name = ?, number_plate = ?, seat = ?, color = ?, status = ?`;
    const params = [
      name.trim(),
      number_plate ? number_plate.trim() : '',
      Number(seat || 0),
      color ? color.trim() : '',
      normalizedStatus,
    ];
    if (image !== undefined) {
      sql += `, image = ?`;
      params.push(image || null);
    }
    if (!callerBranchId && branch_id !== undefined) {
      sql += `, branch_id = ?`;
      params.push(DataScope.parseBranchId(branch_id));
    }
    sql += ` WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, schoolId);

    if (callerBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(callerBranchId);
    }

    const [updateResult] = await pool.query(sql, params);
    if (!updateResult || Number(updateResult.affectedRows || 0) === 0) {
      return false;
    }

    // 2. Only AFTER verified DB update, delete replaced B2 file & update driver mapping
    if (image !== undefined && oldImage && oldImage !== image) {
      try {
        await hardDeleteFile(oldImage, { schoolId, branchId: oldRows[0].branch_id || busBranchId });
      } catch (e) {
        console.error('Error removing old bus image on update:', e);
      }
    }

    await pool.query(
      `DELETE FROM bus_to_operator WHERE bus_id = ? AND school_id = ?`,
      [id, schoolId]
    );
    if (driver_id) {
      await pool.query(
        `INSERT INTO bus_to_operator (school_id, branch_id, bus_id, operator_id, status)
         VALUES (?, ?, ?, ?, 1)`,
        [schoolId, busBranchId, id, Number(driver_id)]
      );
    }
    return true;
  }

  static async deleteVehicle(schoolId, id, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);

    // 1. Verify ownership FIRST
    let existSql = 'SELECT id, image, branch_id FROM bus_master WHERE id = ? AND school_id = ? AND status != 4';
    const existParams = [id, schoolId];
    if (cleanBranchId) {
      existSql += ' AND branch_id = ?';
      existParams.push(cleanBranchId);
    }
    existSql += ' LIMIT 1';
    const [oldRows] = await pool.query(existSql, existParams);
    if (!oldRows || oldRows.length === 0) {
      return false;
    }

    let sql = `UPDATE bus_master SET status = 4, image = NULL WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    if (!result || Number(result.affectedRows || 0) === 0) {
      return false;
    }

    // 2. ONLY AFTER soft-delete succeeds, delete B2 file and soft-delete operator mapping
    if (oldRows[0]?.image) {
      try {
        await hardDeleteFile(oldRows[0].image, { schoolId, branchId: oldRows[0].branch_id || cleanBranchId });
      } catch (e) {
        console.error('Error removing bus image on delete:', e);
      }
    }

    await pool.query(
      `UPDATE bus_to_operator SET status = 4 WHERE bus_id = ? AND school_id = ?`,
      [id, schoolId]
    );
    return true;
  }

  // ==========================================
  // 3. DRIVERS (operator_master with type = 1)
  // ==========================================

  static async getAllDrivers(schoolId, { search, status, branchId = null } = {}) {
    let sql = `
      SELECT 
        op.id,
        op.school_id,
        op.branch_id,
        bm.branch_name,
        op.first_name,
        op.last_name,
        CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')) AS driver_name,
        op.email,
        op.phone,
        op.lisence_number AS license_number,
        op.lisence_doc,
        op.id_proof_type,
        op.id_proof_number,
        op.id_proof_doc,
        op.picture,
        op.status,
        MAX(b.name) AS assigned_bus,
        MAX(b.number_plate) AS assigned_number_plate,
        MAX(r.id) AS assigned_route_id,
        MAX(r.transport_route) AS assigned_route
      FROM operator_master op
      LEFT JOIN branch_master bm ON op.branch_id = bm.id
      LEFT JOIN bus_to_operator bo ON (op.id = bo.operator_id AND bo.status != 4 AND bo.status != 0)
      LEFT JOIN bus_master b ON (bo.bus_id = b.id AND b.status != 4 AND b.status != 0)
      LEFT JOIN trans_route_master r ON (b.id = r.bus_id AND r.school_id = op.school_id AND r.status != 4 AND r.status != 0)
      WHERE op.school_id = ? AND op.type = 1
    `;
    const params = [schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND op.branch_id = ?`;
      params.push(cleanBranchId);
    }

    const parsedStatus = parseStatusForFilter(status);
    if (parsedStatus === 1) {
      sql += ` AND op.status = 1`;
    } else if (parsedStatus === 2) {
      sql += ` AND (op.status = 2 OR op.status = 0)`;
    } else if (parsedStatus === 4) {
      sql += ` AND 1 = 0`; // Never send soft-deleted items
    } else {
      sql += ` AND (op.status = 1 OR op.status = 2)`;
    }

    if (search && search.trim() !== '') {
      sql += ` AND (CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')) LIKE ? OR op.phone LIKE ? OR op.email LIKE ? OR op.lisence_number LIKE ?)`;
      params.push(`%${search.trim()}%`, `%${search.trim()}%`, `%${search.trim()}%`, `%${search.trim()}%`);
    }

    sql += ` GROUP BY op.id, op.school_id, op.branch_id, bm.branch_name, op.first_name, op.last_name, op.email, op.phone, op.lisence_number, op.lisence_doc, op.id_proof_type, op.id_proof_number, op.id_proof_doc, op.picture, op.status ORDER BY op.id DESC`;
    const [rows] = await pool.query(sql, params);
    return rows || [];
  }

  static async getDriverById(schoolId, id, branchId = null) {
    let sql = `SELECT 
        op.id,
        op.school_id,
        op.branch_id,
        bm.branch_name,
        op.first_name,
        op.last_name,
        CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')) AS driver_name,
        op.email,
        op.phone,
        op.lisence_number AS license_number,
        op.lisence_doc,
        op.id_proof_type,
        op.id_proof_number,
        op.id_proof_doc,
        op.picture,
        op.status
       FROM operator_master op
       LEFT JOIN branch_master bm ON op.branch_id = bm.id
       WHERE op.id = ? AND op.school_id = ? AND op.type = 1 AND op.status != 4 AND op.status != 0`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND op.branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows && rows.length > 0 ? rows[0] : null;
  }

  static async checkDriverEmail(schoolId, email, excludeId = null) {
    if (!email || !String(email).trim()) return false;
    let sql = `SELECT id, type FROM operator_master WHERE school_id = ? AND LOWER(TRIM(email)) = LOWER(?) AND status != 0 AND status != 4`;
    const params = [schoolId, String(email).trim()];
    if (excludeId) {
      sql += ` AND id != ?`;
      params.push(excludeId);
    }
    const [rows] = await pool.query(sql, params);
    return Boolean(rows && rows.length > 0);
  }

  static async checkDriverPhone(schoolId, phone, excludeId = null) {
    if (!phone || !String(phone).trim()) return false;
    const cleanPhone = String(phone).trim().replace(/[\s\-()]/g, '');
    let sql = `SELECT id, type FROM operator_master WHERE school_id = ? AND REPLACE(REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '(', ''), ')', '') = ? AND status != 0 AND status != 4`;
    const params = [schoolId, cleanPhone];
    if (excludeId) {
      sql += ` AND id != ?`;
      params.push(excludeId);
    }
    const [rows] = await pool.query(sql, params);
    return Boolean(rows && rows.length > 0);
  }

  static async checkDriverLicense(schoolId, licenseNumber, excludeId = null) {
    if (!licenseNumber || !String(licenseNumber).trim()) return false;
    const cleanLicense = String(licenseNumber).trim();
    let sql = `SELECT id, type FROM operator_master WHERE school_id = ? AND LOWER(TRIM(lisence_number)) = LOWER(?) AND status != 0 AND status != 4`;
    const params = [schoolId, cleanLicense];
    if (excludeId) {
      sql += ` AND id != ?`;
      params.push(excludeId);
    }
    const [rows] = await pool.query(sql, params);
    return Boolean(rows && rows.length > 0);
  }

  static async checkDriverDuplicate(schoolId, { email, phone, license_number }, excludeId = null) {
    const isEmailDuplicate = email ? await TransportModel.checkDriverEmail(schoolId, email, excludeId) : false;
    const isPhoneDuplicate = phone ? await TransportModel.checkDriverPhone(schoolId, phone, excludeId) : false;
    const isLicenseDuplicate = license_number ? await TransportModel.checkDriverLicense(schoolId, license_number, excludeId) : false;
    return { isEmailDuplicate, isPhoneDuplicate, isLicenseDuplicate };
  }

  static async createDriver(schoolId, {
    branch_id = null,
    first_name,
    last_name,
    email,
    phone,
    license_number,
    lisence_number,
    license_doc,
    lisence_doc,
    id_proof_type,
    id_proof_number,
    id_proof_doc,
    picture,
    status
  }) {
    const cleanEmail = email && String(email).trim() ? String(email).trim() : null;
    const cleanPhone = phone ? String(phone).trim() : '';
    const cleanLicense = (license_number || lisence_number || '').trim() || null;
    const resolvedLicenseDoc = license_doc || lisence_doc || null;
    const resolvedIdProofType = id_proof_type ? String(id_proof_type).trim() : null;
    const resolvedIdProofNumber = id_proof_number ? String(id_proof_number).trim() : null;
    const resolvedIdProofDoc = id_proof_doc || null;
    const resolvedBranchId = DataScope.parseBranchId(branch_id);
    const normalizedStatus = normalizeStatusForSave(status, 1);
    const [res] = await pool.query(
      `INSERT INTO operator_master (
        school_id, branch_id, first_name, last_name, email, phone, 
        lisence_number, lisence_doc, id_proof_type, id_proof_number, id_proof_doc, 
        picture, type, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [
        schoolId,
        resolvedBranchId,
        first_name.trim(),
        last_name ? last_name.trim() : '',
        cleanEmail,
        cleanPhone,
        cleanLicense,
        resolvedLicenseDoc,
        resolvedIdProofType,
        resolvedIdProofNumber,
        resolvedIdProofDoc,
        picture || '',
        normalizedStatus,
      ]
    );
    return res.insertId;
  }

  static async updateDriver(schoolId, id, {
    branch_id,
    first_name,
    last_name,
    email,
    phone,
    license_number,
    lisence_number,
    license_doc,
    lisence_doc,
    id_proof_type,
    id_proof_number,
    id_proof_doc,
    remove_license_doc,
    remove_id_proof_doc,
    picture,
    status
  }, currentBranchId = null) {
    const cleanEmail = email && String(email).trim() ? String(email).trim() : null;
    const cleanPhone = phone ? String(phone).trim() : '';
    const cleanLicense = (license_number || lisence_number || '').trim() || null;
    const callerBranchId = DataScope.parseBranchId(currentBranchId);
    const resolvedBranchId = !callerBranchId && branch_id !== undefined ? DataScope.parseBranchId(branch_id) : null;
    const normalizedStatus = normalizeStatusForSave(status, 1);

    // 1. Verify driver ownership FIRST before touching any B2 files
    let existSql = `SELECT id, branch_id, lisence_doc, id_proof_doc, picture FROM operator_master WHERE id = ? AND school_id = ? AND type = 1 AND status != 4`;
    const existParams = [id, schoolId];
    if (callerBranchId) {
      existSql += ` AND branch_id = ?`;
      existParams.push(callerBranchId);
    }
    existSql += ` LIMIT 1`;
    const [existing] = await pool.query(existSql, existParams);
    if (!existing || existing.length === 0) {
      return false;
    }
    const currentDoc = existing[0];
    const filesToDelete = [];

    let finalLicenseDoc = currentDoc.lisence_doc || null;
    const newLicenseDoc = license_doc !== undefined ? license_doc : lisence_doc;
    if (newLicenseDoc) {
      if (currentDoc.lisence_doc && currentDoc.lisence_doc !== newLicenseDoc) {
        filesToDelete.push(currentDoc.lisence_doc);
      }
      finalLicenseDoc = newLicenseDoc;
    } else if (remove_license_doc === true || remove_license_doc === 'true') {
      if (currentDoc.lisence_doc) {
        filesToDelete.push(currentDoc.lisence_doc);
      }
      finalLicenseDoc = null;
    }

    let finalIdProofDoc = currentDoc.id_proof_doc || null;
    if (id_proof_doc) {
      if (currentDoc.id_proof_doc && currentDoc.id_proof_doc !== id_proof_doc) {
        filesToDelete.push(currentDoc.id_proof_doc);
      }
      finalIdProofDoc = id_proof_doc;
    } else if (remove_id_proof_doc === true || remove_id_proof_doc === 'true') {
      if (currentDoc.id_proof_doc) {
        filesToDelete.push(currentDoc.id_proof_doc);
      }
      finalIdProofDoc = null;
    }

    if (picture && currentDoc.picture && currentDoc.picture !== picture) {
      filesToDelete.push(currentDoc.picture);
    }

    const resolvedIdProofType = id_proof_type !== undefined ? (id_proof_type ? String(id_proof_type).trim() : null) : undefined;
    const resolvedIdProofNumber = id_proof_number !== undefined ? (id_proof_number ? String(id_proof_number).trim() : null) : undefined;

    let updateSql = `UPDATE operator_master 
       SET first_name = ?, last_name = ?, email = ?, phone = ?, lisence_number = ?, 
           lisence_doc = ?, id_proof_doc = ?,
           picture = IFNULL(NULLIF(?, ''), picture), status = ?`;
    const updateParams = [
      first_name.trim(),
      last_name ? last_name.trim() : '',
      cleanEmail,
      cleanPhone,
      cleanLicense,
      finalLicenseDoc,
      finalIdProofDoc,
      picture || '',
      normalizedStatus,
    ];

    if (!callerBranchId && resolvedBranchId !== null) {
      updateSql += `, branch_id = ?`;
      updateParams.push(resolvedBranchId);
    }
    if (resolvedIdProofType !== undefined) {
      updateSql += `, id_proof_type = ?`;
      updateParams.push(resolvedIdProofType);
    }
    if (resolvedIdProofNumber !== undefined) {
      updateSql += `, id_proof_number = ?`;
      updateParams.push(resolvedIdProofNumber);
    }

    updateSql += ` WHERE id = ? AND school_id = ? AND type = 1 AND status != 4`;
    updateParams.push(id, schoolId);
    if (callerBranchId) {
      updateSql += ` AND branch_id = ?`;
      updateParams.push(callerBranchId);
    }

    const [updateResult] = await pool.query(updateSql, updateParams);
    if (!updateResult || Number(updateResult.affectedRows || 0) === 0) {
      return false;
    }

    // 2. Delete replaced B2 files ONLY AFTER update succeeds
    const fileBranchId = currentDoc.branch_id || callerBranchId || resolvedBranchId;
    for (const filePath of filesToDelete) {
      await hardDeleteFile(filePath, { schoolId, branchId: fileBranchId }).catch(() => {});
    }
    return true;
  }

  static async deleteDriver(schoolId, id, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);

    // 1. Verify ownership FIRST
    let existSql = `SELECT id, branch_id, lisence_doc, id_proof_doc, picture FROM operator_master WHERE id = ? AND school_id = ? AND type = 1 AND status != 4`;
    const existParams = [id, schoolId];
    if (cleanBranchId) {
      existSql += ` AND branch_id = ?`;
      existParams.push(cleanBranchId);
    }
    existSql += ` LIMIT 1`;
    const [existing] = await pool.query(existSql, existParams);
    if (!existing || existing.length === 0) {
      return false;
    }

    let sql = `UPDATE operator_master SET status = 4, lisence_doc = NULL, id_proof_doc = NULL WHERE id = ? AND school_id = ? AND type = 1 AND status != 4`;
    const params = [id, schoolId];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    if (!result || Number(result.affectedRows || 0) === 0) {
      return false;
    }

    // 2. ONLY AFTER soft-delete succeeds, delete B2 files and operator mapping
    const fileBranchId = existing[0].branch_id || cleanBranchId;
    if (existing[0].lisence_doc) await hardDeleteFile(existing[0].lisence_doc, { schoolId, branchId: fileBranchId }).catch(() => {});
    if (existing[0].id_proof_doc) await hardDeleteFile(existing[0].id_proof_doc, { schoolId, branchId: fileBranchId }).catch(() => {});
    if (existing[0].picture) await hardDeleteFile(existing[0].picture, { schoolId, branchId: fileBranchId }).catch(() => {});

    await pool.query(
      `UPDATE bus_to_operator SET status = 4 WHERE operator_id = ? AND school_id = ?`,
      [id, schoolId]
    );
    return true;
  }

  // ==========================================
  // 4. HELPERS (operator_master with type = 2)
  // ==========================================

  static async getAllHelpers(schoolId, { search, status, branchId = null } = {}) {
    let sql = `
      SELECT 
        op.id,
        op.school_id,
        op.branch_id,
        bm.branch_name,
        op.first_name,
        op.last_name,
        CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')) AS helper_name,
        op.email,
        op.phone,
        op.lisence_number AS license_number,
        op.id_proof_type,
        op.id_proof_number,
        op.id_proof_doc,
        op.picture,
        op.status,
        MAX(b.name) AS assigned_bus,
        MAX(b.number_plate) AS assigned_number_plate,
        MAX(r.id) AS assigned_route_id,
        MAX(r.transport_route) AS assigned_route
      FROM operator_master op
      LEFT JOIN branch_master bm ON op.branch_id = bm.id
      LEFT JOIN bus_to_operator bo ON (op.id = bo.operator_id AND bo.status != 4 AND bo.status != 0)
      LEFT JOIN bus_master b ON (bo.bus_id = b.id AND b.status != 4 AND b.status != 0)
      LEFT JOIN trans_route_master r ON (b.id = r.bus_id AND r.school_id = op.school_id AND r.status != 4 AND r.status != 0)
      WHERE op.school_id = ? AND op.type = 2
    `;
    const params = [schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND op.branch_id = ?`;
      params.push(cleanBranchId);
    }

    const parsedStatus = parseStatusForFilter(status);
    if (parsedStatus === 1) {
      sql += ` AND op.status = 1`;
    } else if (parsedStatus === 2) {
      sql += ` AND (op.status = 2 OR op.status = 0)`;
    } else if (parsedStatus === 4) {
      sql += ` AND 1 = 0`; // Never send soft-deleted items
    } else {
      sql += ` AND (op.status = 1 OR op.status = 2)`;
    }

    if (search && search.trim() !== '') {
      sql += ` AND (CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')) LIKE ? OR op.phone LIKE ? OR op.email LIKE ?)`;
      params.push(`%${search.trim()}%`, `%${search.trim()}%`, `%${search.trim()}%`);
    }

    sql += ` GROUP BY op.id, op.school_id, op.branch_id, bm.branch_name, op.first_name, op.last_name, op.email, op.phone, op.lisence_number, op.id_proof_type, op.id_proof_number, op.id_proof_doc, op.picture, op.status ORDER BY op.id DESC`;
    const [rows] = await pool.query(sql, params);
    return rows || [];
  }

  static async getHelperById(schoolId, id, branchId = null) {
    let sql = `SELECT 
        op.id,
        op.school_id,
        op.branch_id,
        bm.branch_name,
        op.first_name,
        op.last_name,
        CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')) AS helper_name,
        op.email,
        op.phone,
        op.lisence_number AS license_number,
        op.id_proof_type,
        op.id_proof_number,
        op.id_proof_doc,
        op.picture,
        op.status
       FROM operator_master op
       LEFT JOIN branch_master bm ON op.branch_id = bm.id
       WHERE op.id = ? AND op.school_id = ? AND op.type = 2 AND op.status != 4 AND op.status != 0`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND op.branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows && rows.length > 0 ? rows[0] : null;
  }

  static async checkHelperEmail(schoolId, email, excludeId = null) {
    if (!email || !String(email).trim()) return false;
    let sql = `SELECT id, type FROM operator_master WHERE school_id = ? AND LOWER(TRIM(email)) = LOWER(?) AND status != 0 AND status != 4`;
    const params = [schoolId, String(email).trim()];
    if (excludeId) {
      sql += ` AND id != ?`;
      params.push(excludeId);
    }
    const [rows] = await pool.query(sql, params);
    return Boolean(rows && rows.length > 0);
  }

  static async checkHelperPhone(schoolId, phone, excludeId = null) {
    if (!phone || !String(phone).trim()) return false;
    const cleanPhone = String(phone).trim().replace(/[\s\-()]/g, '');
    let sql = `SELECT id, type FROM operator_master WHERE school_id = ? AND REPLACE(REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '(', ''), ')', '') = ? AND status != 0 AND status != 4`;
    const params = [schoolId, cleanPhone];
    if (excludeId) {
      sql += ` AND id != ?`;
      params.push(excludeId);
    }
    const [rows] = await pool.query(sql, params);
    return Boolean(rows && rows.length > 0);
  }

  static async checkHelperDuplicate(schoolId, { email, phone }, excludeId = null) {
    const isEmailDuplicate = email ? await TransportModel.checkHelperEmail(schoolId, email, excludeId) : false;
    const isPhoneDuplicate = phone ? await TransportModel.checkHelperPhone(schoolId, phone, excludeId) : false;
    return { isEmailDuplicate, isPhoneDuplicate };
  }

  static async createHelper(schoolId, {
    branch_id = null,
    first_name,
    last_name,
    email,
    phone,
    license_number,
    lisence_number,
    id_proof_type,
    id_proof_number,
    id_proof_doc,
    picture,
    status
  }) {
    const cleanEmail = email && String(email).trim() ? String(email).trim() : null;
    const cleanPhone = phone ? String(phone).trim() : '';
    const cleanLicense = (license_number || lisence_number || '').trim() || null;
    const resolvedIdProofType = id_proof_type ? String(id_proof_type).trim() : null;
    const resolvedIdProofNumber = id_proof_number ? String(id_proof_number).trim() : null;
    const resolvedIdProofDoc = id_proof_doc || null;
    const resolvedBranchId = DataScope.parseBranchId(branch_id);
    const normalizedStatus = normalizeStatusForSave(status, 1);
    const [res] = await pool.query(
      `INSERT INTO operator_master (
        school_id, branch_id, first_name, last_name, email, phone, 
        lisence_number, id_proof_type, id_proof_number, id_proof_doc, 
        picture, type, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2, ?)`,
      [
        schoolId,
        resolvedBranchId,
        first_name.trim(),
        last_name ? last_name.trim() : '',
        cleanEmail,
        cleanPhone,
        cleanLicense,
        resolvedIdProofType,
        resolvedIdProofNumber,
        resolvedIdProofDoc,
        picture || '',
        normalizedStatus,
      ]
    );
    return res.insertId;
  }

  static async updateHelper(schoolId, id, {
    branch_id,
    first_name,
    last_name,
    email,
    phone,
    license_number,
    lisence_number,
    id_proof_type,
    id_proof_number,
    id_proof_doc,
    remove_id_proof_doc,
    picture,
    status
  }, currentBranchId = null) {
    const cleanEmail = email && String(email).trim() ? String(email).trim() : null;
    const cleanPhone = phone ? String(phone).trim() : '';
    const cleanLicense = (license_number || lisence_number || '').trim() || null;
    const callerBranchId = DataScope.parseBranchId(currentBranchId);
    const normalizedStatus = normalizeStatusForSave(status, 1);

    // 1. Verify helper ownership FIRST before touching any B2 files
    let existSql = `SELECT id, branch_id, id_proof_doc, picture FROM operator_master WHERE id = ? AND school_id = ? AND type = 2 AND status != 4`;
    const existParams = [id, schoolId];
    if (callerBranchId) {
      existSql += ` AND branch_id = ?`;
      existParams.push(callerBranchId);
    }
    existSql += ` LIMIT 1`;
    const [existing] = await pool.query(existSql, existParams);
    if (!existing || existing.length === 0) {
      return false;
    }
    const currentDoc = existing[0];
    const filesToDelete = [];

    let finalIdProofDoc = currentDoc.id_proof_doc || null;
    if (id_proof_doc) {
      if (currentDoc.id_proof_doc && currentDoc.id_proof_doc !== id_proof_doc) {
        filesToDelete.push(currentDoc.id_proof_doc);
      }
      finalIdProofDoc = id_proof_doc;
    } else if (remove_id_proof_doc === true || remove_id_proof_doc === 'true') {
      if (currentDoc.id_proof_doc) {
        filesToDelete.push(currentDoc.id_proof_doc);
      }
      finalIdProofDoc = null;
    }

    if (picture && currentDoc.picture && currentDoc.picture !== picture) {
      filesToDelete.push(currentDoc.picture);
    }

    const resolvedIdProofType = id_proof_type !== undefined ? (id_proof_type ? String(id_proof_type).trim() : null) : undefined;
    const resolvedIdProofNumber = id_proof_number !== undefined ? (id_proof_number ? String(id_proof_number).trim() : null) : undefined;

    let sql = `UPDATE operator_master 
       SET first_name = ?, last_name = ?, email = ?, phone = ?, lisence_number = ?, 
           id_proof_doc = ?,
           picture = IFNULL(NULLIF(?, ''), picture), status = ?`;
    const params = [
      first_name.trim(),
      last_name ? last_name.trim() : '',
      cleanEmail,
      cleanPhone,
      cleanLicense,
      finalIdProofDoc,
      picture || '',
      normalizedStatus,
    ];

    if (resolvedIdProofType !== undefined) {
      sql += `, id_proof_type = ?`;
      params.push(resolvedIdProofType);
    }
    if (resolvedIdProofNumber !== undefined) {
      sql += `, id_proof_number = ?`;
      params.push(resolvedIdProofNumber);
    }
    if (!callerBranchId && branch_id !== undefined) {
      sql += `, branch_id = ?`;
      params.push(DataScope.parseBranchId(branch_id));
    }
    sql += ` WHERE id = ? AND school_id = ? AND type = 2 AND status != 4`;
    params.push(id, schoolId);
    if (callerBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(callerBranchId);
    }

    const [updateResult] = await pool.query(sql, params);
    if (!updateResult || Number(updateResult.affectedRows || 0) === 0) {
      return false;
    }

    // 2. Delete replaced B2 files ONLY AFTER update succeeds
    const fileBranchId = currentDoc.branch_id || callerBranchId;
    for (const filePath of filesToDelete) {
      await hardDeleteFile(filePath, { schoolId, branchId: fileBranchId }).catch(() => {});
    }
    return true;
  }

  static async deleteHelper(schoolId, id, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);

    // 1. Verify ownership FIRST
    let existSql = `SELECT id, branch_id, id_proof_doc, picture FROM operator_master WHERE id = ? AND school_id = ? AND type = 2 AND status != 4`;
    const existParams = [id, schoolId];
    if (cleanBranchId) {
      existSql += ` AND branch_id = ?`;
      existParams.push(cleanBranchId);
    }
    existSql += ` LIMIT 1`;
    const [existing] = await pool.query(existSql, existParams);
    if (!existing || existing.length === 0) {
      return false;
    }

    let sql = `UPDATE operator_master SET status = 4, id_proof_doc = NULL WHERE id = ? AND school_id = ? AND type = 2 AND status != 4`;
    const params = [id, schoolId];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    if (!result || Number(result.affectedRows || 0) === 0) {
      return false;
    }

    // 2. ONLY AFTER soft-delete succeeds, delete B2 files and operator mapping
    const fileBranchId = existing[0].branch_id || cleanBranchId;
    if (existing[0].id_proof_doc) await hardDeleteFile(existing[0].id_proof_doc, { schoolId, branchId: fileBranchId }).catch(() => {});
    if (existing[0].picture) await hardDeleteFile(existing[0].picture, { schoolId, branchId: fileBranchId }).catch(() => {});

    await pool.query(
      `UPDATE bus_to_operator SET status = 4 WHERE operator_id = ? AND school_id = ?`,
      [id, schoolId]
    );
    return true;
  }

  // ==========================================
  // 5. ASSIGN TRANSPORT (student_transport)
  // ==========================================

  static async getAllAllocations(schoolId, { search, route_id, class_id, section_id, status, branchId = null } = {}) {
    let sql = `
      SELECT 
        st.id,
        st.school_id,
        st.student_id,
        st.route AS route_id,
        st.vehicle_number AS vehicle_id,
        st.pickup_point,
        st.drop_point,
        st.status,
        st.created_at,
        CONCAT(IFNULL(s.first_name, ''), ' ', IFNULL(s.last_name, '')) AS student_name,
        s.admission_number,
        s.roll_number,
        s.gender AS student_gender,
        s.picture AS student_picture,
        c.class_name,
        sec.section_name,
        r.transport_route AS route_name,
        r.fare,
        b.name AS vehicle_name,
        b.number_plate
      FROM student_transport st
      INNER JOIN student_master s ON (st.student_id = s.id AND s.status = 1)
      LEFT JOIN class_master c ON s.class = c.id
      LEFT JOIN section_master sec ON s.section = sec.id
      LEFT JOIN trans_route_master r ON (st.route = r.id AND (r.status != 4 OR r.status IS NULL))
      LEFT JOIN bus_master b ON (st.vehicle_number = b.id AND (b.status != 4 OR b.status IS NULL))
      WHERE st.school_id = ?
    `;
    const params = [schoolId];

    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND COALESCE(st.branch_id, s.branch_id) = ?`;
      params.push(cleanBranchId);
    }

    const parsedStatus = parseStatusForFilter(status);
    if (parsedStatus === 1) {
      sql += ` AND st.status = 1`;
    } else if (parsedStatus === 2) {
      sql += ` AND (st.status = 2 OR st.status = 0)`;
    } else if (parsedStatus === 4) {
      sql += ` AND 1 = 0`; // Never send soft-deleted items
    } else {
      sql += ` AND (st.status = 1 OR st.status = 2)`;
    }

    if (search) {
      sql += ` AND (CONCAT(IFNULL(s.first_name, ''), ' ', IFNULL(s.last_name, '')) LIKE ? OR s.admission_number LIKE ? OR st.pickup_point LIKE ? OR st.drop_point LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (route_id) {
      sql += ` AND st.route = ?`;
      params.push(Number(route_id));
    }
    if (class_id) {
      sql += ` AND s.class = ?`;
      params.push(Number(class_id));
    }
    if (section_id) {
      sql += ` AND s.section = ?`;
      params.push(Number(section_id));
    }

    sql += ` ORDER BY st.id DESC`;
    const [rows] = await pool.query(sql, params);
    return rows || [];
  }

  static async getAllocateById(schoolId, id, branchId = null) {
    let sql = `SELECT 
        st.id,
        st.school_id,
        st.branch_id,
        st.student_id,
        st.route AS route_id,
        st.vehicle_number AS vehicle_id,
        st.pickup_point,
        st.drop_point,
        st.status,
        CONCAT(IFNULL(s.first_name, ''), ' ', IFNULL(s.last_name, '')) AS student_name,
        s.admission_number,
        r.transport_route AS route_name,
        b.name AS vehicle_name
       FROM student_transport st
       LEFT JOIN student_master s ON st.student_id = s.id
       LEFT JOIN trans_route_master r ON st.route = r.id
       LEFT JOIN bus_master b ON st.vehicle_number = b.id
       WHERE st.id = ? AND st.school_id = ? AND st.status != 4 AND st.status != 0`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND COALESCE(st.branch_id, s.branch_id) = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows && rows.length > 0 ? rows[0] : null;
  }

  static async createAllocation(schoolId, { branch_id = null, student_id, route, vehicle_number, pickup_point, drop_point, status }) {
    const callerBranchId = DataScope.parseBranchId(branch_id);

    // 1. Verify student belongs to school (and caller branch when scoped)
    let smSql = 'SELECT id, branch_id FROM student_master WHERE id = ? AND school_id = ? AND status != 4';
    const smParams = [Number(student_id), schoolId];
    if (callerBranchId) {
      smSql += ' AND branch_id = ?';
      smParams.push(callerBranchId);
    }
    const [sm] = await pool.query(smSql, smParams);
    if (!sm || sm.length === 0) {
      const err = new Error('Selected student was not found in your branch or school.');
      err.statusCode = callerBranchId ? 403 : 404;
      throw err;
    }

    const resolvedBranchId = callerBranchId || DataScope.parseBranchId(sm[0].branch_id);

    // 2. Verify route belongs to (schoolId, resolvedBranchId)
    let rSql = 'SELECT id FROM trans_route_master WHERE id = ? AND school_id = ? AND status != 4 AND status != 0';
    const rParams = [Number(route), schoolId];
    if (resolvedBranchId) {
      rSql += ' AND branch_id = ?';
      rParams.push(resolvedBranchId);
    }
    const [rRows] = await pool.query(rSql, rParams);
    if (!rRows || rRows.length === 0) {
      const err = new Error('Selected route was not found in your branch or school.');
      err.statusCode = resolvedBranchId ? 403 : 404;
      throw err;
    }

    // 3. Verify vehicle_number (if provided) belongs to (schoolId, resolvedBranchId)
    if (vehicle_number) {
      let bSql = 'SELECT id FROM bus_master WHERE id = ? AND school_id = ? AND status != 4 AND status != 0';
      const bParams = [Number(vehicle_number), schoolId];
      if (resolvedBranchId) {
        bSql += ' AND branch_id = ?';
        bParams.push(resolvedBranchId);
      }
      const [bRows] = await pool.query(bSql, bParams);
      if (!bRows || bRows.length === 0) {
        const err = new Error('Selected vehicle was not found in your branch or school.');
        err.statusCode = resolvedBranchId ? 403 : 404;
        throw err;
      }
    }

    const normalizedStatus = normalizeStatusForSave(status, 1);
    const [res] = await pool.query(
      `INSERT INTO student_transport (school_id, branch_id, student_id, route, vehicle_number, pickup_point, drop_point, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        schoolId,
        resolvedBranchId,
        Number(student_id),
        Number(route),
        vehicle_number ? Number(vehicle_number) : null,
        pickup_point ? pickup_point.trim() : '',
        drop_point ? drop_point.trim() : '',
        normalizedStatus,
      ]
    );
    return res.insertId;
  }

  static async updateAllocation(schoolId, id, { branch_id, student_id, route, vehicle_number, pickup_point, drop_point, status }, branchId = null) {
    const normalizedStatus = normalizeStatusForSave(status, 1);
    const callerBranchId = DataScope.parseBranchId(branchId);

    // 1. Verify existing allocation ownership
    let existSql = `
      SELECT st.id, st.branch_id, s.branch_id AS student_branch_id
      FROM student_transport st
      LEFT JOIN student_master s ON st.student_id = s.id
      WHERE st.id = ? AND st.school_id = ? AND st.status != 4
    `;
    const existParams = [id, schoolId];
    if (callerBranchId) {
      existSql += ` AND COALESCE(st.branch_id, s.branch_id) = ?`;
      existParams.push(callerBranchId);
    }
    existSql += ` LIMIT 1`;
    const [existingRows] = await pool.query(existSql, existParams);
    if (!existingRows || existingRows.length === 0) {
      return false;
    }

    const effectiveBranchId = callerBranchId
      || DataScope.parseBranchId(branch_id)
      || DataScope.parseBranchId(existingRows[0].branch_id)
      || DataScope.parseBranchId(existingRows[0].student_branch_id);

    // 2. Verify student, route, and vehicle belong to (schoolId, effectiveBranchId)
    let smSql = 'SELECT id, branch_id FROM student_master WHERE id = ? AND school_id = ? AND status != 4';
    const smParams = [Number(student_id), schoolId];
    if (effectiveBranchId) {
      smSql += ' AND branch_id = ?';
      smParams.push(effectiveBranchId);
    }
    const [sm] = await pool.query(smSql, smParams);
    if (!sm || sm.length === 0) {
      const err = new Error('Selected student was not found in your branch or school.');
      err.statusCode = effectiveBranchId ? 403 : 404;
      throw err;
    }

    let rSql = 'SELECT id FROM trans_route_master WHERE id = ? AND school_id = ? AND status != 4 AND status != 0';
    const rParams = [Number(route), schoolId];
    if (effectiveBranchId) {
      rSql += ' AND branch_id = ?';
      rParams.push(effectiveBranchId);
    }
    const [rRows] = await pool.query(rSql, rParams);
    if (!rRows || rRows.length === 0) {
      const err = new Error('Selected route was not found in your branch or school.');
      err.statusCode = effectiveBranchId ? 403 : 404;
      throw err;
    }

    if (vehicle_number) {
      let bSql = 'SELECT id FROM bus_master WHERE id = ? AND school_id = ? AND status != 4 AND status != 0';
      const bParams = [Number(vehicle_number), schoolId];
      if (effectiveBranchId) {
        bSql += ' AND branch_id = ?';
        bParams.push(effectiveBranchId);
      }
      const [bRows] = await pool.query(bSql, bParams);
      if (!bRows || bRows.length === 0) {
        const err = new Error('Selected vehicle was not found in your branch or school.');
        err.statusCode = effectiveBranchId ? 403 : 404;
        throw err;
      }
    }

    let sql = `
      UPDATE student_transport st
      LEFT JOIN student_master s ON st.student_id = s.id
      SET st.student_id = ?, st.route = ?, st.vehicle_number = ?, st.pickup_point = ?, st.drop_point = ?, st.status = ?
    `;
    const params = [
      Number(student_id),
      Number(route),
      vehicle_number ? Number(vehicle_number) : null,
      pickup_point ? pickup_point.trim() : '',
      drop_point ? drop_point.trim() : '',
      normalizedStatus,
    ];
    if (!callerBranchId && branch_id !== undefined) {
      sql += `, st.branch_id = ?`;
      params.push(DataScope.parseBranchId(branch_id));
    }
    sql += ` WHERE st.id = ? AND st.school_id = ? AND st.status != 4`;
    params.push(id, schoolId);

    if (callerBranchId) {
      sql += ` AND COALESCE(st.branch_id, s.branch_id) = ?`;
      params.push(callerBranchId);
    }

    const [result] = await pool.query(sql, params);
    return Number(result?.affectedRows || 0) > 0;
  }

  static async deleteAllocation(schoolId, id, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let sql = `
      UPDATE student_transport st
      LEFT JOIN student_master s ON st.student_id = s.id
      SET st.status = 4
      WHERE st.id = ? AND st.school_id = ? AND st.status != 4
    `;
    const params = [id, schoolId];
    if (cleanBranchId) {
      sql += ` AND COALESCE(st.branch_id, s.branch_id) = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return Number(result?.affectedRows || 0) > 0;
  }
}

module.exports = TransportModel;
