const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');

const HostelModel = {
  // --- Hostel Name Master ---
  async getAllHostels(schoolId, branchId = null) {
    let sql = `SELECT * FROM hostel_name_master 
       WHERE school_id = ? AND status != 4`;
    const params = [schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    sql += ` ORDER BY sort_order ASC, id DESC`;
    const [rows] = await pool.query(sql, params);
    return rows;
  },

  async getHostelById(id, schoolId, branchId = null) {
    let sql = `SELECT * FROM hostel_name_master 
       WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows[0] || null;
  },

  async createHostel({ school_id, branch_id = null, hostel_name, hostel_fee, sort_order, status }) {
    let resolvedBranchId = DataScope.parseBranchId(branch_id);
    if (!resolvedBranchId) {
      const [mb] = await pool.query(
        'SELECT id FROM branch_master WHERE school_id = ? AND status != 4 ORDER BY is_main_branch DESC, id ASC LIMIT 1',
        [school_id]
      );
      if (mb.length) resolvedBranchId = mb[0].id;
    }

    const [result] = await pool.query(
      `INSERT INTO hostel_name_master (school_id, branch_id, hostel_name, hostel_fee, sort_order, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        school_id,
        resolvedBranchId,
        hostel_name,
        parseFloat(hostel_fee) || 0.00,
        parseInt(sort_order, 10) || 0,
        status !== undefined ? parseInt(status, 10) : 1,
      ]
    );
    return result.insertId;
  },

  async updateHostel(id, schoolId, { hostel_name, hostel_fee, sort_order, status, branch_id = undefined }, branchId = null) {
    const callerBranchId = DataScope.parseBranchId(branchId);
    let sql = `UPDATE hostel_name_master 
       SET hostel_name = ?, hostel_fee = ?, sort_order = ?, status = ?`;
    const params = [
      hostel_name,
      parseFloat(hostel_fee) || 0.00,
      parseInt(sort_order, 10) || 0,
      status !== undefined ? parseInt(status, 10) : 1,
    ];
    if (!callerBranchId && branch_id !== undefined && branch_id !== null) {
      sql += `, branch_id = ?`;
      params.push(DataScope.parseBranchId(branch_id));
    }
    sql += ` WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, schoolId);

    if (callerBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(callerBranchId);
    }

    const [result] = await pool.query(sql, params);
    return Number(result?.affectedRows || 0) > 0;
  },

  async deleteHostel(id, schoolId, branchId = null) {
    let sql = `UPDATE hostel_name_master SET status = 4 WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return Number(result?.affectedRows || 0) > 0;
  },

  // --- Hostel Room Master ---
  async getAllHostelRooms(schoolId, branchId = null) {
    let sql = `SELECT rm.*, rm.room_number AS room_no, hn.hostel_name, hn.hostel_fee 
       FROM hostel_room_master rm
       LEFT JOIN hostel_name_master hn ON hn.id = rm.hostel_id
       WHERE rm.school_id = ? AND rm.status != 4`;
    const params = [schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND rm.branch_id = ? AND hn.branch_id = ?`;
      params.push(cleanBranchId, cleanBranchId);
    }
    sql += ` ORDER BY rm.sort_order ASC, rm.id DESC`;
    const [rows] = await pool.query(sql, params);
    return rows;
  },

  async getHostelRoomById(id, schoolId, branchId = null) {
    let sql = `SELECT rm.*, rm.room_number AS room_no, hn.hostel_name 
       FROM hostel_room_master rm
       LEFT JOIN hostel_name_master hn ON hn.id = rm.hostel_id
       WHERE rm.id = ? AND rm.school_id = ? AND rm.status != 4`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND rm.branch_id = ? AND hn.branch_id = ?`;
      params.push(cleanBranchId, cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows[0] || null;
  },

  async createHostelRoom({ school_id, branch_id = null, hostel_id, room_number, sort_order, status }) {
    const cleanBranchId = DataScope.parseBranchId(branch_id);
    const parsedHostelId = parseInt(hostel_id, 10);

    // ALWAYS verify parent hostel belongs to school (and caller branch when scoped)
    let hostelSql = 'SELECT id, branch_id FROM hostel_name_master WHERE id = ? AND school_id = ? AND status != 4';
    const hostelParams = [parsedHostelId, school_id];
    if (cleanBranchId) {
      hostelSql += ' AND branch_id = ?';
      hostelParams.push(cleanBranchId);
    }
    const [hm] = await pool.query(hostelSql, hostelParams);
    if (!hm || hm.length === 0) {
      const err = new Error('Selected hostel not found in your branch or school.');
      err.statusCode = cleanBranchId ? 403 : 404;
      throw err;
    }

    let resolvedBranchId = DataScope.parseBranchId(hm[0].branch_id) || cleanBranchId;
    if (!resolvedBranchId) {
      const [mb] = await pool.query(
        'SELECT id FROM branch_master WHERE school_id = ? AND status != 4 ORDER BY is_main_branch DESC, id ASC LIMIT 1',
        [school_id]
      );
      if (mb.length) resolvedBranchId = mb[0].id;
    }

    const [result] = await pool.query(
      `INSERT INTO hostel_room_master (school_id, branch_id, hostel_id, room_number, sort_order, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        school_id,
        resolvedBranchId,
        parsedHostelId,
        room_number,
        parseInt(sort_order, 10) || 0,
        status !== undefined ? parseInt(status, 10) : 1,
      ]
    );
    return result.insertId;
  },

  async updateHostelRoom(id, schoolId, { hostel_id, room_number, sort_order, status, branch_id = undefined }, branchId = null) {
    const callerBranchId = DataScope.parseBranchId(branchId);
    const parsedHostelId = parseInt(hostel_id, 10);

    // ALWAYS verify target hostel belongs to school (and caller branch when scoped)
    let hostelSql = 'SELECT id, branch_id FROM hostel_name_master WHERE id = ? AND school_id = ? AND status != 4';
    const hostelParams = [parsedHostelId, schoolId];
    if (callerBranchId) {
      hostelSql += ' AND branch_id = ?';
      hostelParams.push(callerBranchId);
    }
    const [hm] = await pool.query(hostelSql, hostelParams);
    if (!hm || hm.length === 0) {
      const err = new Error('Selected hostel not found in your branch or school.');
      err.statusCode = callerBranchId ? 403 : 404;
      throw err;
    }

    let sql = `UPDATE hostel_room_master 
       SET hostel_id = ?, room_number = ?, sort_order = ?, status = ?`;
    const params = [
      parsedHostelId,
      room_number,
      parseInt(sort_order, 10) || 0,
      status !== undefined ? parseInt(status, 10) : 1,
    ];
    if (!callerBranchId && branch_id !== undefined && branch_id !== null) {
      sql += `, branch_id = ?`;
      params.push(DataScope.parseBranchId(branch_id));
    }
    sql += ` WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, schoolId);

    if (callerBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(callerBranchId);
    }

    const [result] = await pool.query(sql, params);
    return Number(result?.affectedRows || 0) > 0;
  },

  async deleteHostelRoom(id, schoolId, branchId = null) {
    let sql = `UPDATE hostel_room_master SET status = 4 WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return Number(result?.affectedRows || 0) > 0;
  },
};

module.exports = HostelModel;
