const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');

class MiscSettingModel {
  // ==================== RELIGION ====================

  static async getAllReligions(schoolId, { search = '', limit = 10, offset = 0, branchId = null } = {}) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let whereConditions = [`school_id = ?`, `status != 4`];
    let params = [schoolId];

    if (cleanBranchId) {
      whereConditions.push(`branch_id = ?`);
      params.push(cleanBranchId);
    }

    if (search) {
      whereConditions.push(`religion LIKE ?`);
      params.push(`%${search.trim()}%`);
    }

    const whereClause = `WHERE ${whereConditions.join(' AND ')}`;
    const sql = `
      SELECT id, school_id, branch_id, religion, sort_order, status
      FROM religion_master
      ${whereClause}
      ORDER BY sort_order ASC, id ASC
      LIMIT ? OFFSET ?
    `;
    const countSql = `
      SELECT COUNT(*) AS total
      FROM religion_master
      ${whereClause}
    `;

    const [rows] = await pool.query(sql, [...params, Number(limit), Number(offset)]);
    const [cRows] = await pool.query(countSql, params);

    return {
      rows,
      total: cRows[0]?.total || 0,
    };
  }

  static async getReligionById(id, schoolId, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let sql = `SELECT * FROM religion_master WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows[0] || null;
  }

  static async createReligion(schoolId, { branch_id, branchId, religion, sort_order = 1, status = 1 }) {
    const finalBranchId = DataScope.parseBranchId(branch_id !== undefined ? branch_id : branchId);
    const [result] = await pool.query(
      `INSERT INTO religion_master (school_id, branch_id, religion, sort_order, status) VALUES (?, ?, ?, ?, ?)`,
      [schoolId, finalBranchId, religion, Number(sort_order) || 1, Number(status) || 1]
    );
    return result.insertId;
  }

  static async updateReligion(id, schoolId, { religion, sort_order, status }, branchId = null) {
    const fields = [];
    const params = [];

    if (religion !== undefined) {
      fields.push(`religion = ?`);
      params.push(religion);
    }
    if (sort_order !== undefined) {
      fields.push(`sort_order = ?`);
      params.push(Number(sort_order));
    }
    if (status !== undefined) {
      fields.push(`status = ?`);
      params.push(Number(status));
    }

    if (fields.length === 0) return true;

    let sql = `UPDATE religion_master SET ${fields.join(', ')} WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, schoolId);
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return result.affectedRows > 0;
  }

  static async deleteReligion(id, schoolId, branchId = null) {
    let sql = `UPDATE religion_master SET status = 4 WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return result.affectedRows > 0;
  }

  // ==================== MOTHER TONGUE ====================

  static async getAllMotherTongues(schoolId, { search = '', limit = 10, offset = 0, branchId = null } = {}) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let whereConditions = [`school_id = ?`, `status != 4`];
    let params = [schoolId];

    if (cleanBranchId) {
      whereConditions.push(`branch_id = ?`);
      params.push(cleanBranchId);
    }

    if (search) {
      whereConditions.push(`mother_tongue LIKE ?`);
      params.push(`%${search.trim()}%`);
    }

    const whereClause = `WHERE ${whereConditions.join(' AND ')}`;
    const sql = `
      SELECT id, school_id, branch_id, mother_tongue, sort_order, status
      FROM mother_tongue_master
      ${whereClause}
      ORDER BY sort_order ASC, id ASC
      LIMIT ? OFFSET ?
    `;
    const countSql = `
      SELECT COUNT(*) AS total
      FROM mother_tongue_master
      ${whereClause}
    `;

    const [rows] = await pool.query(sql, [...params, Number(limit), Number(offset)]);
    const [cRows] = await pool.query(countSql, params);

    return {
      rows,
      total: cRows[0]?.total || 0,
    };
  }

  static async getMotherTongueById(id, schoolId, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let sql = `SELECT * FROM mother_tongue_master WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows[0] || null;
  }

  static async createMotherTongue(schoolId, { branch_id, branchId, mother_tongue, sort_order = 1, status = 1 }) {
    const finalBranchId = DataScope.parseBranchId(branch_id !== undefined ? branch_id : branchId);
    const [result] = await pool.query(
      `INSERT INTO mother_tongue_master (school_id, branch_id, mother_tongue, sort_order, status) VALUES (?, ?, ?, ?, ?)`,
      [schoolId, finalBranchId, mother_tongue, Number(sort_order) || 1, Number(status) || 1]
    );
    return result.insertId;
  }

  static async updateMotherTongue(id, schoolId, { mother_tongue, sort_order, status }, branchId = null) {
    const fields = [];
    const params = [];

    if (mother_tongue !== undefined) {
      fields.push(`mother_tongue = ?`);
      params.push(mother_tongue);
    }
    if (sort_order !== undefined) {
      fields.push(`sort_order = ?`);
      params.push(Number(sort_order));
    }
    if (status !== undefined) {
      fields.push(`status = ?`);
      params.push(Number(status));
    }

    if (fields.length === 0) return true;

    let sql = `UPDATE mother_tongue_master SET ${fields.join(', ')} WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, schoolId);
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return result.affectedRows > 0;
  }

  static async deleteMotherTongue(id, schoolId, branchId = null) {
    let sql = `UPDATE mother_tongue_master SET status = 4 WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return result.affectedRows > 0;
  }

  // ==================== GENDER (Global Read-Only) ====================

  static async getAllGenders({ search = '', limit = 10, offset = 0 } = {}) {
    let whereConditions = [];
    let params = [];

    if (search) {
      whereConditions.push(`gender LIKE ?`);
      params.push(`%${search.trim()}%`);
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';
    const sql = `
      SELECT id, gender
      FROM gender_master
      ${whereClause}
      ORDER BY id ASC
      LIMIT ? OFFSET ?
    `;
    const countSql = `
      SELECT COUNT(*) AS total
      FROM gender_master
      ${whereClause}
    `;

    const [rows] = await pool.query(sql, [...params, Number(limit), Number(offset)]);
    const [cRows] = await pool.query(countSql, params);

    return {
      rows,
      total: cRows[0]?.total || 0,
    };
  }

  // ==================== CATEGORY ====================

  static async getAllCategories(schoolId, { search = '', limit = 10, offset = 0, branchId = null } = {}) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let whereConditions = [`school_id = ?`, `status != 4`];
    let params = [schoolId];

    if (cleanBranchId) {
      whereConditions.push(`branch_id = ?`);
      params.push(cleanBranchId);
    }

    if (search) {
      whereConditions.push(`category LIKE ?`);
      params.push(`%${search.trim()}%`);
    }

    const whereClause = `WHERE ${whereConditions.join(' AND ')}`;
    const sql = `
      SELECT id, school_id, branch_id, category, sort_order, status
      FROM student_category_master
      ${whereClause}
      ORDER BY sort_order ASC, id ASC
      LIMIT ? OFFSET ?
    `;
    const countSql = `
      SELECT COUNT(*) AS total
      FROM student_category_master
      ${whereClause}
    `;

    const [rows] = await pool.query(sql, [...params, Number(limit), Number(offset)]);
    const [cRows] = await pool.query(countSql, params);

    return {
      rows,
      total: cRows[0]?.total || 0,
    };
  }

  static async getCategoryById(id, schoolId, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let sql = `SELECT * FROM student_category_master WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows[0] || null;
  }

  static async createCategory(schoolId, { branch_id, branchId, category, sort_order = 1, status = 1 }) {
    const finalBranchId = DataScope.parseBranchId(branch_id !== undefined ? branch_id : branchId);
    const [result] = await pool.query(
      `INSERT INTO student_category_master (school_id, branch_id, category, sort_order, status) VALUES (?, ?, ?, ?, ?)`,
      [schoolId, finalBranchId, category, Number(sort_order) || 1, Number(status) || 1]
    );
    return result.insertId;
  }

  static async updateCategory(id, schoolId, { category, sort_order, status }, branchId = null) {
    const fields = [];
    const params = [];

    if (category !== undefined) {
      fields.push(`category = ?`);
      params.push(category);
    }
    if (sort_order !== undefined) {
      fields.push(`sort_order = ?`);
      params.push(Number(sort_order));
    }
    if (status !== undefined) {
      fields.push(`status = ?`);
      params.push(Number(status));
    }

    if (fields.length === 0) return true;

    let sql = `UPDATE student_category_master SET ${fields.join(', ')} WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, schoolId);
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return result.affectedRows > 0;
  }

  static async deleteCategory(id, schoolId, branchId = null) {
    let sql = `UPDATE student_category_master SET status = 4 WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    const cleanBranchId = DataScope.parseBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return result.affectedRows > 0;
  }
}

module.exports = MiscSettingModel;
