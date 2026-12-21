const { pool } = require('../config/db.config');
const SalaryDateModel = require('./salaryDate.model');

class PayrollModel {
  static normalizeBranchId(branchId) {
    if (branchId === undefined || branchId === null || branchId === '' || branchId === 'all') {
      return null;
    }
    const num = Number(branchId);
    return Number.isInteger(num) && num > 0 ? num : null;
  }

  static formatDateYMD(val) {
    if (!val) return '';
    if (val instanceof Date && !isNaN(val.getTime())) {
      const y = val.getFullYear();
      const m = String(val.getMonth() + 1).padStart(2, '0');
      const d = String(val.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    const str = String(val).trim();
    const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
    if (match) return match[1];
    const parsed = new Date(str);
    if (!isNaN(parsed.getTime())) {
      const y = parsed.getFullYear();
      const m = String(parsed.getMonth() + 1).padStart(2, '0');
      const d = String(parsed.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    return str;
  }

  static normalizeMonthYM(val) {
    if (!val) return null;
    const str = String(val).trim();
    const match = str.match(/^(\d{4})-(\d{2})/);
    if (!match) return null;
    const monthNum = Number(match[2]);
    if (monthNum < 1 || monthNum > 12) return null;
    return `${match[1]}-${match[2]}`;
  }

  static async getConfiguredSalaryDate(schoolId, branchId = null, targetMonth = null) {
    return SalaryDateModel.getActiveSalaryDateSetting(
      schoolId,
      PayrollModel.normalizeBranchId(branchId),
      PayrollModel.normalizeMonthYM(targetMonth)
    );
  }

  static async getAllBeneficiaries(schoolId, { search, user_type = null, branchId = null } = {}) {
    let sql = `
      SELECT 
        bm.id,
        bm.school_id,
        COALESCE(
          CASE
            WHEN bm.user_type = 2 THEN t.branch_id
            WHEN bm.user_type = 3 THEN op.branch_id
            ELSE u.branch_id
          END,
          bm.branch_id
        ) AS branch_id,
        br.branch_name AS campus_name,
        br.branch_code,
        bm.user_type,
        CASE 
          WHEN bm.user_type = 2 THEN 'Teacher'
          WHEN bm.user_type = 3 THEN 'Driver'
          ELSE 'Staff'
        END AS type_name,
        bm.employee_id,
        CASE
          WHEN bm.user_type = 2 THEN COALESCE(NULLIF(t.teacher_id, ''), CAST(t.id AS CHAR))
          WHEN bm.user_type = 3 THEN CAST(op.id AS CHAR)
          ELSE CAST(u.id AS CHAR)
        END AS employee_code,
        CASE 
          WHEN bm.user_type = 2 THEN TRIM(CONCAT(IFNULL(t.first_name, ''), ' ', IFNULL(t.last_name, '')))
          WHEN bm.user_type = 3 THEN TRIM(CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')))
          ELSE TRIM(CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, '')))
        END AS name,
        CASE
          WHEN bm.user_type = 2 THEN t.email_address
          WHEN bm.user_type = 3 THEN op.email
          ELSE u.email
        END AS email,
        CASE
          WHEN bm.user_type = 2 THEN t.primary_contact_number
          WHEN bm.user_type = 3 THEN op.phone
          ELSE u.phone
        END AS phone,
        COALESCE(NULLIF(bm.basic_salary, 0), CASE WHEN bm.user_type = 2 THEN tp.basic_salary ELSE 0 END, 0) AS amount,
        COALESCE(NULLIF(bm.basic_salary, 0), CASE WHEN bm.user_type = 2 THEN tp.basic_salary ELSE 0 END, 0) AS basic_salary,
        CASE 
          WHEN bm.user_type = 2 THEN tb.bank_name
          WHEN bm.user_type = 3 THEN ob.bank_name
          ELSE ub.bank_name
        END AS bank_name,
        CASE 
          WHEN bm.user_type = 2 THEN tb.account_name
          WHEN bm.user_type = 3 THEN ob.account_name
          ELSE ub.account_name
        END AS account_holder_name,
        CASE 
          WHEN bm.user_type = 2 THEN tb.account_number
          WHEN bm.user_type = 3 THEN ob.account_number
          ELSE ub.account_number
        END AS account_number,
        CASE 
          WHEN bm.user_type = 2 THEN tb.ifsc_code
          WHEN bm.user_type = 3 THEN ob.ifsc_code
          ELSE ub.ifsc_code
        END AS ifsc_code,
        CASE 
          WHEN bm.user_type = 2 THEN tb.branch_name
          WHEN bm.user_type = 3 THEN ob.branch_name
          ELSE ub.branch_name
        END AS branch_name,
        bm.status
      FROM beneficiary_master bm
      LEFT JOIN user_master u ON bm.user_type = 1 AND bm.employee_id = u.id
      LEFT JOIN (
        SELECT user_id, bank_name, account_name, account_number, ifsc_code, branch_name
        FROM user_bank
        WHERE id IN (
          SELECT MAX(id) FROM user_bank WHERE school_id = ? AND status != 0 AND status != 4 GROUP BY user_id
        )
      ) ub ON bm.user_type = 1 AND bm.employee_id = ub.user_id
      LEFT JOIN teacher_master t ON bm.user_type = 2 AND bm.employee_id = t.id
      LEFT JOIN (
        SELECT teacher_id, basic_salary
        FROM teacher_payroll
        WHERE id IN (
          SELECT MAX(id) FROM teacher_payroll WHERE school_id = ? AND status != 0 AND status != 4 GROUP BY teacher_id
        )
      ) tp ON bm.user_type = 2 AND bm.employee_id = tp.teacher_id
      LEFT JOIN (
        SELECT teacher_id, bank_name, account_name, account_number, ifsc_code, branch_name
        FROM teacher_bank
        WHERE id IN (
          SELECT MAX(id) FROM teacher_bank WHERE school_id = ? AND status != 0 AND status != 4 GROUP BY teacher_id
        )
      ) tb ON bm.user_type = 2 AND bm.employee_id = tb.teacher_id
      LEFT JOIN operator_master op ON bm.user_type = 3 AND bm.employee_id = op.id
      LEFT JOIN (
        SELECT operator_id, bank_name, account_name, account_number, ifsc_code, branch_name
        FROM operator_bank
        WHERE id IN (
          SELECT MAX(id) FROM operator_bank WHERE school_id = ? AND status != 0 AND status != 4 GROUP BY operator_id
        )
      ) ob ON bm.user_type = 3 AND bm.employee_id = ob.operator_id
      LEFT JOIN branch_master br ON br.id = COALESCE(
        CASE
          WHEN bm.user_type = 2 THEN t.branch_id
          WHEN bm.user_type = 3 THEN op.branch_id
          ELSE u.branch_id
        END,
        bm.branch_id
      )
      WHERE bm.status != 4 AND bm.status != 0 AND bm.school_id = ?
        AND (
          (bm.user_type = 1 AND u.id IS NOT NULL AND u.status != 4) OR
          (bm.user_type = 2 AND t.id IS NOT NULL AND t.status != 4) OR
          (bm.user_type = 3 AND op.id IS NOT NULL AND op.status != 4)
        )
    `;
    const params = [schoolId, schoolId, schoolId, schoolId, schoolId];

    if (user_type && [1, 2, 3].includes(Number(user_type))) {
      sql += ` AND bm.user_type = ?`;
      params.push(Number(user_type));
    }

    const cleanBranchId = PayrollModel.normalizeBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND COALESCE(
        CASE
          WHEN bm.user_type = 2 THEN t.branch_id
          WHEN bm.user_type = 3 THEN op.branch_id
          ELSE u.branch_id
        END,
        bm.branch_id
      ) = ?`;
      params.push(cleanBranchId);
    }

    if (search && search.trim() !== '') {
      sql += ` AND (
        t.first_name LIKE ? OR t.last_name LIKE ? OR 
        op.first_name LIKE ? OR op.last_name LIKE ? OR 
        u.first_name LIKE ? OR u.last_name LIKE ? OR 
        tb.bank_name LIKE ? OR ob.bank_name LIKE ? OR ub.bank_name LIKE ? OR
        tb.account_number LIKE ? OR ob.account_number LIKE ? OR ub.account_number LIKE ?
      )`;
      const q = `%${search.trim()}%`;
      params.push(q, q, q, q, q, q, q, q, q, q, q, q);
    }

    sql += ` ORDER BY bm.id ASC`;
    const [rows] = await pool.query(sql, params);
    return rows || [];
  }

  static async getBeneficiaryById(schoolId, id, branchId = null) {
    let sql = `
      SELECT 
        bm.id,
        bm.school_id,
        COALESCE(
          CASE
            WHEN bm.user_type = 2 THEN t.branch_id
            WHEN bm.user_type = 3 THEN op.branch_id
            ELSE u.branch_id
          END,
          bm.branch_id
        ) AS branch_id,
        br.branch_name AS campus_name,
        br.branch_code,
        bm.user_type,
        CASE 
          WHEN bm.user_type = 2 THEN 'Teacher'
          WHEN bm.user_type = 3 THEN 'Driver'
          ELSE 'Staff'
        END AS type_name,
        bm.employee_id,
        CASE 
          WHEN bm.user_type = 2 THEN TRIM(CONCAT(IFNULL(t.first_name, ''), ' ', IFNULL(t.last_name, '')))
          WHEN bm.user_type = 3 THEN TRIM(CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')))
          ELSE TRIM(CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, '')))
        END AS name,
        COALESCE(NULLIF(bm.basic_salary, 0), CASE WHEN bm.user_type = 2 THEN tp.basic_salary ELSE 0 END, 0) AS amount,
        CASE 
          WHEN bm.user_type = 2 THEN tb.bank_name
          WHEN bm.user_type = 3 THEN ob.bank_name
          ELSE ub.bank_name
        END AS bank_name,
        CASE 
          WHEN bm.user_type = 2 THEN tb.account_name
          WHEN bm.user_type = 3 THEN ob.account_name
          ELSE ub.account_name
        END AS account_holder_name,
        CASE 
          WHEN bm.user_type = 2 THEN tb.account_number
          WHEN bm.user_type = 3 THEN ob.account_number
          ELSE ub.account_number
        END AS account_number,
        CASE 
          WHEN bm.user_type = 2 THEN tb.ifsc_code
          WHEN bm.user_type = 3 THEN ob.ifsc_code
          ELSE ub.ifsc_code
        END AS ifsc_code,
        CASE 
          WHEN bm.user_type = 2 THEN tb.branch_name
          WHEN bm.user_type = 3 THEN ob.branch_name
          ELSE ub.branch_name
        END AS branch_name,
        bm.status
      FROM beneficiary_master bm
      LEFT JOIN user_master u ON bm.user_type = 1 AND bm.employee_id = u.id
      LEFT JOIN (
        SELECT user_id, bank_name, account_name, account_number, ifsc_code, branch_name
        FROM user_bank
        WHERE id IN (
          SELECT MAX(id) FROM user_bank WHERE school_id = ? AND status != 0 AND status != 4 GROUP BY user_id
        )
      ) ub ON bm.user_type = 1 AND bm.employee_id = ub.user_id
      LEFT JOIN teacher_master t ON bm.user_type = 2 AND bm.employee_id = t.id
      LEFT JOIN (
        SELECT teacher_id, basic_salary
        FROM teacher_payroll
        WHERE id IN (
          SELECT MAX(id) FROM teacher_payroll WHERE school_id = ? AND status != 0 AND status != 4 GROUP BY teacher_id
        )
      ) tp ON bm.user_type = 2 AND bm.employee_id = tp.teacher_id
      LEFT JOIN (
        SELECT teacher_id, bank_name, account_name, account_number, ifsc_code, branch_name
        FROM teacher_bank
        WHERE id IN (
          SELECT MAX(id) FROM teacher_bank WHERE school_id = ? AND status != 0 AND status != 4 GROUP BY teacher_id
        )
      ) tb ON bm.user_type = 2 AND bm.employee_id = tb.teacher_id
      LEFT JOIN operator_master op ON bm.user_type = 3 AND bm.employee_id = op.id
      LEFT JOIN (
        SELECT operator_id, bank_name, account_name, account_number, ifsc_code, branch_name
        FROM operator_bank
        WHERE id IN (
          SELECT MAX(id) FROM operator_bank WHERE school_id = ? AND status != 0 AND status != 4 GROUP BY operator_id
        )
      ) ob ON bm.user_type = 3 AND bm.employee_id = ob.operator_id
      LEFT JOIN branch_master br ON br.id = COALESCE(
        CASE
          WHEN bm.user_type = 2 THEN t.branch_id
          WHEN bm.user_type = 3 THEN op.branch_id
          ELSE u.branch_id
        END,
        bm.branch_id
      )
      WHERE bm.id = ? AND bm.status != 0 AND bm.status != 4 AND bm.school_id = ?
    `;
    const params = [schoolId, schoolId, schoolId, schoolId, id, schoolId];
    const cleanBranchId = PayrollModel.normalizeBranchId(branchId);
    if (cleanBranchId) {
      sql += ` AND COALESCE(
        CASE
          WHEN bm.user_type = 2 THEN t.branch_id
          WHEN bm.user_type = 3 THEN op.branch_id
          ELSE u.branch_id
        END,
        bm.branch_id
      ) = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);
    return rows && rows.length > 0 ? rows[0] : null;
  }

  static async getBeneficiaryByUserAndEmployee(schoolId, userType, employeeId, excludeId = null, branchId = null) {
    const cleanBranchId = PayrollModel.normalizeBranchId(branchId);
    let sql = `SELECT id FROM beneficiary_master WHERE school_id = ? AND user_type = ? AND employee_id = ? AND status != 0 AND status != 4`;
    const params = [schoolId, Number(userType), Number(employeeId)];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    if (excludeId) {
      sql += ` AND id != ?`;
      params.push(excludeId);
    }
    sql += ` LIMIT 1`;
    const [rows] = await pool.query(sql, params);
    return rows && rows.length > 0 ? rows[0] : null;
  }

  static async createBeneficiary(schoolId, { branch_id = null, user_type, employee_id, basic_salary, bank_name, account_name, account_no, ifsc_code, branch_name, status = 1 }) {
    const sId = Number(schoolId);
    const uType = [1, 2, 3].includes(Number(user_type)) ? Number(user_type) : 1;
    const empId = Number(employee_id);
    const callerBranchId = PayrollModel.normalizeBranchId(branch_id);

    let resolvedBranchId = callerBranchId;
    if (empId) {
      if (uType === 2) {
        let q = 'SELECT id, branch_id FROM teacher_master WHERE id = ? AND school_id = ? AND status != 4';
        const qParams = [empId, sId];
        if (callerBranchId) {
          q += ' AND branch_id = ?';
          qParams.push(callerBranchId);
        }
        const [tm] = await pool.query(q, qParams);
        if (!tm.length) {
          const err = new Error('Selected teacher was not found in your branch.');
          err.statusCode = callerBranchId ? 403 : 404;
          throw err;
        }
        if (tm[0].branch_id) resolvedBranchId = Number(tm[0].branch_id);
      } else if (uType === 3) {
        let q = 'SELECT id, branch_id FROM operator_master WHERE id = ? AND school_id = ? AND status != 4';
        const qParams = [empId, sId];
        if (callerBranchId) {
          q += ' AND branch_id = ?';
          qParams.push(callerBranchId);
        }
        const [opm] = await pool.query(q, qParams);
        if (!opm.length) {
          const err = new Error('Selected driver was not found in your branch.');
          err.statusCode = callerBranchId ? 403 : 404;
          throw err;
        }
        if (opm[0].branch_id) resolvedBranchId = Number(opm[0].branch_id);
      } else {
        let q = 'SELECT id, branch_id FROM user_master WHERE id = ? AND school_id = ? AND status != 4';
        const qParams = [empId, sId];
        if (callerBranchId) {
          q += ' AND branch_id = ?';
          qParams.push(callerBranchId);
        }
        const [um] = await pool.query(q, qParams);
        if (!um.length) {
          const err = new Error('Selected staff member was not found in your branch.');
          err.statusCode = callerBranchId ? 403 : 404;
          throw err;
        }
        if (um[0].branch_id) resolvedBranchId = Number(um[0].branch_id);
      }
    }

    let beneficiaryId = null;
    const [softDeleted] = await pool.query(
      `SELECT id FROM beneficiary_master WHERE school_id = ? AND user_type = ? AND employee_id = ? ORDER BY id DESC LIMIT 1`,
      [sId, uType, empId]
    );
    if (softDeleted && softDeleted.length > 0) {
      beneficiaryId = softDeleted[0].id;
      await pool.query(
        `UPDATE beneficiary_master
         SET branch_id = ?, basic_salary = ?, status = ?
         WHERE id = ? AND school_id = ?`,
        [resolvedBranchId, Number(basic_salary) || 0, status, beneficiaryId, sId]
      );
    } else {
      const [res] = await pool.query(
        `INSERT INTO beneficiary_master (school_id, branch_id, user_type, employee_id, basic_salary, status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [sId, resolvedBranchId, uType, empId, Number(basic_salary) || 0, status]
      );
      beneficiaryId = res.insertId;
    }

    // Sync basic_salary to teacher_payroll if teacher
    if (uType === 2 && Number(basic_salary) > 0) {
      const [existingPayroll] = await pool.query(
        `SELECT id FROM teacher_payroll WHERE teacher_id = ? AND school_id = ? ORDER BY id DESC LIMIT 1`,
        [empId, sId]
      );
      if (existingPayroll && existingPayroll.length > 0) {
        await pool.query(
          `UPDATE teacher_payroll SET branch_id = COALESCE(?, branch_id), basic_salary = ?, status = 1 WHERE id = ? AND school_id = ?`,
          [resolvedBranchId, Number(basic_salary), existingPayroll[0].id, sId]
        );
      } else {
        await pool.query(
          `INSERT INTO teacher_payroll (school_id, branch_id, teacher_id, basic_salary, status)
           VALUES (?, ?, ?, ?, 1)`,
          [sId, resolvedBranchId, empId, Number(basic_salary)]
        );
      }
    }

    // Sync bank details if provided
    if (bank_name || account_name || account_no || ifsc_code || branch_name) {
      if (uType === 2) {
        const [existing] = await pool.query(
          `SELECT id FROM teacher_bank WHERE teacher_id = ? AND school_id = ? ORDER BY id DESC LIMIT 1`,
          [empId, sId]
        );
        if (existing && existing.length > 0) {
          await pool.query(
            `UPDATE teacher_bank 
             SET branch_id = COALESCE(?, branch_id), bank_name = ?, account_name = ?, account_number = ?, ifsc_code = ?, branch_name = ?, status = 1
             WHERE id = ? AND school_id = ?`,
            [resolvedBranchId, bank_name || '', account_name || '', account_no || '', ifsc_code || '', branch_name || '', existing[0].id, sId]
          );
        } else {
          await pool.query(
            `INSERT INTO teacher_bank (school_id, branch_id, teacher_id, bank_name, account_name, account_number, ifsc_code, branch_name, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [sId, resolvedBranchId, empId, bank_name || '', account_name || '', account_no || '', ifsc_code || '', branch_name || '']
          );
        }
      } else if (uType === 3) {
        const [existing] = await pool.query(
          `SELECT id FROM operator_bank WHERE operator_id = ? AND school_id = ? ORDER BY id DESC LIMIT 1`,
          [empId, sId]
        );
        if (existing && existing.length > 0) {
          await pool.query(
            `UPDATE operator_bank 
             SET branch_id = COALESCE(?, branch_id), bank_name = ?, account_name = ?, account_number = ?, ifsc_code = ?, branch_name = ?, status = 1
             WHERE id = ? AND school_id = ?`,
            [resolvedBranchId, bank_name || '', account_name || '', account_no || '', ifsc_code || '', branch_name || '', existing[0].id, sId]
          );
        } else {
          await pool.query(
            `INSERT INTO operator_bank (school_id, branch_id, operator_id, bank_name, account_name, account_number, ifsc_code, branch_name, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [sId, resolvedBranchId, empId, bank_name || '', account_name || '', account_no || '', ifsc_code || '', branch_name || '']
          );
        }
      } else {
        const [existing] = await pool.query(
          `SELECT id FROM user_bank WHERE user_id = ? AND school_id = ? ORDER BY id DESC LIMIT 1`,
          [empId, sId]
        );
        if (existing && existing.length > 0) {
          await pool.query(
            `UPDATE user_bank 
             SET branch_id = COALESCE(?, branch_id), bank_name = ?, account_name = ?, account_number = ?, ifsc_code = ?, branch_name = ?, status = 1
             WHERE id = ? AND school_id = ?`,
            [resolvedBranchId, bank_name || '', account_name || '', account_no || '', ifsc_code || '', branch_name || '', existing[0].id, sId]
          );
        } else {
          await pool.query(
            `INSERT INTO user_bank (school_id, branch_id, user_id, bank_name, account_name, account_number, ifsc_code, branch_name, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [sId, resolvedBranchId, empId, bank_name || '', account_name || '', account_no || '', ifsc_code || '', branch_name || '']
          );
        }
      }
    }
    return beneficiaryId;
  }

  static async updateBeneficiary(schoolId, id, { user_type, employee_id, basic_salary, bank_name, account_name, account_no, ifsc_code, branch_name, status = 1, branch_id = null }, branchId = null) {
    const sId = Number(schoolId);
    const uType = [1, 2, 3].includes(Number(user_type)) ? Number(user_type) : 1;
    const empId = Number(employee_id);
    const callerBranchId = PayrollModel.normalizeBranchId(branchId);

    // 1. Verify existing beneficiary row belongs to caller's school & branch
    const existingRow = await PayrollModel.getBeneficiaryById(sId, id, callerBranchId);
    if (!existingRow) {
      return false;
    }

    // 2. Verify target employee belongs to caller's school & branch
    let resolvedBranchId = callerBranchId || PayrollModel.normalizeBranchId(branch_id) || PayrollModel.normalizeBranchId(existingRow.branch_id);
    if (empId) {
      if (uType === 2) {
        let q = 'SELECT id, branch_id FROM teacher_master WHERE id = ? AND school_id = ? AND status != 4';
        const qParams = [empId, sId];
        if (callerBranchId) {
          q += ' AND branch_id = ?';
          qParams.push(callerBranchId);
        }
        const [tm] = await pool.query(q, qParams);
        if (!tm.length) {
          const err = new Error('Selected teacher was not found in your branch.');
          err.statusCode = callerBranchId ? 403 : 404;
          throw err;
        }
        if (tm[0].branch_id) resolvedBranchId = Number(tm[0].branch_id);
      } else if (uType === 3) {
        let q = 'SELECT id, branch_id FROM operator_master WHERE id = ? AND school_id = ? AND status != 4';
        const qParams = [empId, sId];
        if (callerBranchId) {
          q += ' AND branch_id = ?';
          qParams.push(callerBranchId);
        }
        const [opm] = await pool.query(q, qParams);
        if (!opm.length) {
          const err = new Error('Selected driver was not found in your branch.');
          err.statusCode = callerBranchId ? 403 : 404;
          throw err;
        }
        if (opm[0].branch_id) resolvedBranchId = Number(opm[0].branch_id);
      } else {
        let q = 'SELECT id, branch_id FROM user_master WHERE id = ? AND school_id = ? AND status != 4';
        const qParams = [empId, sId];
        if (callerBranchId) {
          q += ' AND branch_id = ?';
          qParams.push(callerBranchId);
        }
        const [um] = await pool.query(q, qParams);
        if (!um.length) {
          const err = new Error('Selected staff member was not found in your branch.');
          err.statusCode = callerBranchId ? 403 : 404;
          throw err;
        }
        if (um[0].branch_id) resolvedBranchId = Number(um[0].branch_id);
      }
    }

    let sql = `UPDATE beneficiary_master 
       SET user_type = ?, employee_id = ?, basic_salary = ?, status = ?`;
    const params = [uType, empId, Number(basic_salary) || 0, status];
    if (resolvedBranchId !== null) {
      sql += `, branch_id = ?`;
      params.push(Number(resolvedBranchId));
    }
    sql += ` WHERE id = ? AND school_id = ? AND status != 4`;
    params.push(id, sId);
    if (callerBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(callerBranchId);
    }

    const [updateRes] = await pool.query(sql, params);
    if (!updateRes || Number(updateRes.affectedRows || 0) === 0) {
      return false;
    }

    if (uType === 2 && Number(basic_salary) > 0) {
      const [existingPayroll] = await pool.query(
        `SELECT id FROM teacher_payroll WHERE teacher_id = ? AND school_id = ? ORDER BY id DESC LIMIT 1`,
        [empId, sId]
      );
      if (existingPayroll && existingPayroll.length > 0) {
        await pool.query(
          `UPDATE teacher_payroll SET branch_id = COALESCE(?, branch_id), basic_salary = ?, status = 1 WHERE id = ? AND school_id = ?`,
          [resolvedBranchId, Number(basic_salary), existingPayroll[0].id, sId]
        );
      }
    }

    // Sync bank details if provided
    if (bank_name || account_name || account_no || ifsc_code || branch_name) {
      if (uType === 2) {
        const [existing] = await pool.query(
          `SELECT id FROM teacher_bank WHERE teacher_id = ? AND school_id = ? ORDER BY id DESC LIMIT 1`,
          [empId, sId]
        );
        if (existing && existing.length > 0) {
          await pool.query(
            `UPDATE teacher_bank 
             SET branch_id = COALESCE(?, branch_id), bank_name = ?, account_name = ?, account_number = ?, ifsc_code = ?, branch_name = ?, status = 1
             WHERE id = ? AND school_id = ?`,
            [resolvedBranchId, bank_name || '', account_name || '', account_no || '', ifsc_code || '', branch_name || '', existing[0].id, sId]
          );
        } else {
          await pool.query(
            `INSERT INTO teacher_bank (school_id, branch_id, teacher_id, bank_name, account_name, account_number, ifsc_code, branch_name, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [sId, resolvedBranchId, empId, bank_name || '', account_name || '', account_no || '', ifsc_code || '', branch_name || '']
          );
        }
      } else if (uType === 3) {
        const [existing] = await pool.query(
          `SELECT id FROM operator_bank WHERE operator_id = ? AND school_id = ? ORDER BY id DESC LIMIT 1`,
          [empId, sId]
        );
        if (existing && existing.length > 0) {
          await pool.query(
            `UPDATE operator_bank 
             SET branch_id = COALESCE(?, branch_id), bank_name = ?, account_name = ?, account_number = ?, ifsc_code = ?, branch_name = ?, status = 1
             WHERE id = ? AND school_id = ?`,
            [resolvedBranchId, bank_name || '', account_name || '', account_no || '', ifsc_code || '', branch_name || '', existing[0].id, sId]
          );
        } else {
          await pool.query(
            `INSERT INTO operator_bank (school_id, branch_id, operator_id, bank_name, account_name, account_number, ifsc_code, branch_name, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [sId, resolvedBranchId, empId, bank_name || '', account_name || '', account_no || '', ifsc_code || '', branch_name || '']
          );
        }
      } else {
        const [existing] = await pool.query(
          `SELECT id FROM user_bank WHERE user_id = ? AND school_id = ? ORDER BY id DESC LIMIT 1`,
          [empId, sId]
        );
        if (existing && existing.length > 0) {
          await pool.query(
            `UPDATE user_bank 
             SET branch_id = COALESCE(?, branch_id), bank_name = ?, account_name = ?, account_number = ?, ifsc_code = ?, branch_name = ?, status = 1
             WHERE id = ? AND school_id = ?`,
            [resolvedBranchId, bank_name || '', account_name || '', account_no || '', ifsc_code || '', branch_name || '', existing[0].id, sId]
          );
        } else {
          await pool.query(
            `INSERT INTO user_bank (school_id, branch_id, user_id, bank_name, account_name, account_number, ifsc_code, branch_name, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [sId, resolvedBranchId, empId, bank_name || '', account_name || '', account_no || '', ifsc_code || '', branch_name || '']
          );
        }
      }
    }
    return true;
  }

  /**
   * Evaluate whether an employee is registered in beneficiary_master and has bank account details
   */
  static evaluateBeneficiaryEligibility(row) {
    const beneficiaryId = row.beneficiary_id ? Number(row.beneficiary_id) : null;
    const beneficiaryStatus = row.beneficiary_status !== undefined && row.beneficiary_status !== null ? Number(row.beneficiary_status) : 0;
    const bankName = String(row.bank_name || '').trim();
    const accountName = String(row.account_name || row.account_holder_name || '').trim();
    const accountNo = String(row.account_no || row.account_number || '').trim();
    const ifscCode = String(row.ifsc_code || '').trim();
    const branchName = String(row.branch_name || '').trim();

    const hasActiveBeneficiary = Boolean(beneficiaryId && beneficiaryStatus === 1);
    const hasBankDetails = Boolean(bankName && accountNo);

    const issues = [];
    if (!hasActiveBeneficiary) {
      issues.push('Not registered in beneficiary master');
    }
    if (!hasBankDetails) {
      issues.push('Bank account details not added');
    }

    const isVerified = hasActiveBeneficiary && hasBankDetails;
    return {
      beneficiary_id: beneficiaryId,
      beneficiary_status: beneficiaryStatus,
      is_beneficiary_verified: isVerified,
      beneficiary_issues: issues,
      bank_name: bankName || null,
      account_name: accountName || null,
      account_no: accountNo || null,
      ifsc_code: ifscCode || null,
      branch_name: branchName || null,
    };
  }

  /**
   * Calculate leave-based salary deduction for an employee in a given month (YYYY-MM)
   * Checks organization leave policies (leave_master.is_paid, leave_master.no_leave) and employee leave records (leaves, leaves_date)
   */
  static async calculateEmployeeLeaveDeduction(schoolId, { user_type, employee_id, salary_month, basic_salary = 0 }) {
    const uType = Number(user_type) || 1;
    const empId = Number(employee_id);
    const baseSalary = Number(basic_salary) || 0;

    // Both payroll user_type and leaves.role use (1=Staff, 2=Teacher, 3=Driver)
    const leaveRole = uType;

    // Parse target year & month from salary_month (YYYY-MM or YYYY-MM-DD)
    const now = new Date();
    let targetYear = now.getFullYear();
    let targetMonth = now.getMonth() + 1;
    if (salary_month && typeof salary_month === 'string') {
      const parts = salary_month.trim().split('-');
      if (parts.length >= 2) {
        const y = parseInt(parts[0], 10);
        const m = parseInt(parts[1], 10);
        if (!isNaN(y) && y > 1900 && !isNaN(m) && m >= 1 && m <= 12) {
          targetYear = y;
          targetMonth = m;
        }
      }
    }

    // Always use a fixed 30-day month as the calculation basis, regardless of actual days in the month
    const FIXED_SALARY_DAYS = 30;
    const daysInMonth = FIXED_SALARY_DAYS;
    const perDaySalary = baseSalary > 0 ? baseSalary / FIXED_SALARY_DAYS : 0;

    // 1. Fetch ONLY approved leave dates (status = 2) in the target month from leaves_date joined with leaves and leave_master
    // Pending (1), Rejected (3), and Cancelled/Deleted (0, 4) leaves/dates are strictly excluded.
    const [dateLeaveRows] = await pool.query(
      `SELECT 
         l.id AS leave_application_id,
         l.leave_id,
         l.duration,
         l.status AS leave_status,
         ld.id AS leave_date_id,
         ld.status AS date_status,
         DATE_FORMAT(ld.date, '%Y-%m-%d') AS leave_date,
         COALESCE(lm.leave_name, 'Leave') AS leave_name,
         COALESCE(lm.is_paid, 1) AS is_paid,
         COALESCE(lm.no_leave, 0) AS max_quota
       FROM leaves_date ld
       JOIN leaves l ON ld.staff_leave_id = l.id
       LEFT JOIN leave_master lm ON l.leave_id = lm.id
       WHERE l.school_id = ?
         AND l.role = ?
         AND l.staff_id = ?
         AND YEAR(ld.date) = ?
         AND MONTH(ld.date) = ?
         AND l.status = 2
         AND ld.status = 2
       ORDER BY ld.date ASC, ld.id ASC`,
      [schoolId, leaveRole, empId, targetYear, targetMonth]
    );

    // 2. Also check standalone approved leaves (status = 2) without leaves_date rows in the target month
    const [standaloneLeaveRows] = await pool.query(
      `SELECT 
         l.id AS leave_application_id,
         l.leave_id,
         l.duration,
         l.status AS leave_status,
         l.status AS date_status,
         DATE_FORMAT(l.created_at, '%Y-%m-%d') AS leave_date,
         COALESCE(lm.leave_name, 'Leave') AS leave_name,
         COALESCE(lm.is_paid, 1) AS is_paid,
         COALESCE(lm.no_leave, 0) AS max_quota
       FROM leaves l
       LEFT JOIN leave_master lm ON l.leave_id = lm.id
       WHERE l.school_id = ?
         AND l.role = ?
         AND l.staff_id = ?
         AND YEAR(l.created_at) = ?
         AND MONTH(l.created_at) = ?
         AND l.status = 2
         AND NOT EXISTS (SELECT 1 FROM leaves_date ld WHERE ld.staff_leave_id = l.id)
       ORDER BY l.created_at ASC, l.id ASC`,
      [schoolId, leaveRole, empId, targetYear, targetMonth]
    );

    const allMonthLeaveEntries = [...(dateLeaveRows || []), ...(standaloneLeaveRows || [])];

    // 3. For paid leave types (is_paid = 1) with a quota (max_quota > 0), check if cumulative approved usage prior to this month + this month exceeds quota
    const paidLeaveIdsInMonth = [
      ...new Set(
        allMonthLeaveEntries
          .filter((r) => Number(r.is_paid) === 1 && Number(r.max_quota) > 0 && r.leave_id)
          .map((r) => Number(r.leave_id))
      ),
    ];

    const priorUsedByLeaveType = {};
    const monthEndStr = `${targetYear}-${String(targetMonth).padStart(2, '0')}-01`;
    for (const leaveTypeId of paidLeaveIdsInMonth) {
      const [priorRows] = await pool.query(
        `SELECT DATE_FORMAT(ld.date, '%Y-%m-%d') AS leave_date,
                MAX(CASE WHEN l.duration = 2 THEN 0.5 ELSE 1 END) AS day_weight
         FROM leaves_date ld
         JOIN leaves l ON ld.staff_leave_id = l.id
         WHERE l.school_id = ?
           AND l.role = ?
           AND l.staff_id = ?
           AND l.leave_id = ?
           AND DATE(ld.date) < ?
           AND l.status = 2
           AND ld.status = 2
         GROUP BY DATE_FORMAT(ld.date, '%Y-%m-%d')`,
        [schoolId, leaveRole, empId, leaveTypeId, monthEndStr]
      );
      const priorSum = (priorRows || []).reduce((acc, r) => acc + Number(r.day_weight || 0), 0);
      priorUsedByLeaveType[leaveTypeId] = Number(priorSum);
    }

    let unpaidLeaveDays = 0;
    let paidLeaveDays = 0;
    let primaryLeaveId = null;
    const runningPaidUsage = { ...priorUsedByLeaveType };
    const breakdownMap = {};
    const seenApplicationDateKeys = new Set();
    const countedWeightByDate = {};

    for (const entry of allMonthLeaveEntries) {
      // Guard: only process strictly approved leave entries (status === 2)
      if (Number(entry.leave_status) !== 2 || Number(entry.date_status) !== 2) {
        continue;
      }

      const dateKey = entry.leave_date ? String(entry.leave_date).trim() : '';
      const appDateKey = `${entry.leave_application_id || 0}_${dateKey}`;
      if (seenApplicationDateKeys.has(appDateKey)) {
        continue;
      }

      const rawDayWeight = Number(entry.duration) === 2 ? 0.5 : 1;
      // Avoid double deductions on the same calendar date across duplicate/overlapping approved leave records
      const alreadyCountedOnDate = dateKey ? Number(countedWeightByDate[dateKey] || 0) : 0;
      const remainingDayCapacity = dateKey ? Math.max(0, 1 - alreadyCountedOnDate) : rawDayWeight;
      const dayWeight = Math.min(rawDayWeight, remainingDayCapacity);
      if (dayWeight <= 0) {
        continue;
      }

      seenApplicationDateKeys.add(appDateKey);
      if (dateKey) {
        countedWeightByDate[dateKey] = alreadyCountedOnDate + dayWeight;
      }

      const isPaidType = Number(entry.is_paid) === 1;
      const maxQuota = Number(entry.max_quota || 0);
      const lId = Number(entry.leave_id || 0);
      if (!primaryLeaveId && entry.leave_application_id) {
        primaryLeaveId = entry.leave_application_id;
      }

      let unpaidPortion = 0;
      let paidPortion = 0;
      let deductionReason = '';

      if (!isPaidType) {
        // Organization policy: Non-Paid leave type (is_paid = 0)
        unpaidPortion = dayWeight;
        deductionReason = 'Unpaid Leave Policy';
      } else if (maxQuota > 0) {
        // Paid leave type with quota limit: check if quota is exceeded
        const usedSoFar = runningPaidUsage[lId] || 0;
        const remainingQuota = Math.max(0, maxQuota - usedSoFar);
        if (dayWeight <= remainingQuota) {
          paidPortion = dayWeight;
        } else {
          paidPortion = remainingQuota;
          unpaidPortion = dayWeight - remainingQuota;
          deductionReason = `Exceeded Paid Quota (${maxQuota} days)`;
        }
        runningPaidUsage[lId] = usedSoFar + dayWeight;
      } else {
        paidPortion = dayWeight;
      }

      unpaidLeaveDays += unpaidPortion;
      paidLeaveDays += paidPortion;

      const key = `${lId}_${entry.leave_name}_${isPaidType ? 'paid' : 'unpaid'}`;
      if (!breakdownMap[key]) {
        breakdownMap[key] = {
          leave_id: lId || null,
          leave_application_id: entry.leave_application_id,
          leave_name: entry.leave_name,
          is_paid: isPaidType ? 1 : 0,
          total_days: 0,
          unpaid_days: 0,
          paid_days: 0,
          deduction_amount: 0,
          reason: deductionReason || (isPaidType ? 'Paid Leave' : 'Unpaid Leave'),
          dates: [],
        };
      }
      breakdownMap[key].total_days += dayWeight;
      breakdownMap[key].unpaid_days += unpaidPortion;
      breakdownMap[key].paid_days += paidPortion;
      if (entry.leave_date && !breakdownMap[key].dates.includes(entry.leave_date)) {
        breakdownMap[key].dates.push(entry.leave_date);
      }
    }

    const leaveBreakdown = Object.values(breakdownMap).map((item) => ({
      ...item,
      deduction_amount: Number((item.unpaid_days * perDaySalary).toFixed(2)),
    }));

    const rawDeduction = unpaidLeaveDays * perDaySalary;
    const leaveDeductionAmount = Number(Math.min(baseSalary, rawDeduction).toFixed(2));
    const netSalary = Number(Math.max(0, baseSalary - leaveDeductionAmount).toFixed(2));

    return {
      salary_month: `${targetYear}-${String(targetMonth).padStart(2, '0')}`,
      days_in_month: daysInMonth,
      per_day_salary: Number(perDaySalary.toFixed(2)),
      unpaid_leave_days: Number(unpaidLeaveDays),
      paid_leave_days: Number(paidLeaveDays),
      leave_deduction_amount: leaveDeductionAmount,
      net_salary_after_leave: netSalary,
      primary_leave_id: primaryLeaveId,
      leave_breakdown: leaveBreakdown,
    };
  }

  static async getEmployeesByType(schoolId, userType, branchId = null, salaryMonth = null, { onlyBeneficiaries = false } = {}) {
    const sId = Number(schoolId);
    const cleanBranchId = PayrollModel.normalizeBranchId(branchId);
    const uType = [1, 2, 3].includes(Number(userType)) ? Number(userType) : 1;
    const normalizedMonth = PayrollModel.normalizeMonthYM(salaryMonth);
    const configuredDateSetting = await PayrollModel.getConfiguredSalaryDate(sId, cleanBranchId, normalizedMonth);
    const targetMonth =
      normalizedMonth ||
      PayrollModel.normalizeMonthYM(configuredDateSetting?.salary_month) ||
      new Date().toISOString().slice(0, 7);

    const joinType = onlyBeneficiaries ? 'INNER JOIN' : 'LEFT JOIN';

    let rows = [];
    if (uType === 2) {
      // Type 2 = Teacher (data from teacher_master)
      let sql = `
        SELECT 
           t.id,
           t.school_id,
           COALESCE(t.branch_id, bm.branch_id) AS branch_id,
           br.branch_name AS campus_name,
           br.branch_code,
           2 AS user_type,
           'Teacher' AS type_name,
           COALESCE(NULLIF(t.teacher_id, ''), CAST(t.id AS CHAR)) AS employee_code,
           TRIM(CONCAT(IFNULL(t.first_name, ''), ' ', IFNULL(t.last_name, ''))) AS name,
           t.email_address AS email,
           t.primary_contact_number AS phone,
           t.status AS status,
           t.status AS employee_status,
           bm.id AS beneficiary_id,
           bm.status AS beneficiary_status,
           COALESCE(NULLIF(bm.basic_salary, 0), tp.basic_salary, 0) AS basic_salary,
           tb.bank_name,
           tb.account_name,
           tb.account_number AS account_no,
           tb.ifsc_code,
           tb.branch_name
         FROM teacher_master t
         ${joinType} (
           SELECT id, branch_id, employee_id, basic_salary, status
           FROM beneficiary_master
           WHERE id IN (
             SELECT MAX(id) FROM beneficiary_master 
             WHERE school_id = ? AND user_type = 2 AND status = 1 
             GROUP BY employee_id
           )
         ) bm ON bm.employee_id = t.id
         LEFT JOIN (
           SELECT teacher_id, basic_salary 
           FROM teacher_payroll 
           WHERE id IN (SELECT MAX(id) FROM teacher_payroll WHERE school_id = ? AND status != 0 AND status != 4 GROUP BY teacher_id)
         ) tp ON tp.teacher_id = t.id
         LEFT JOIN (
           SELECT teacher_id, bank_name, account_name, account_number, ifsc_code, branch_name
           FROM teacher_bank
           WHERE id IN (
             SELECT MAX(id) FROM teacher_bank
             WHERE school_id = ? AND status != 0 AND status != 4
             GROUP BY teacher_id
           )
         ) tb ON t.id = tb.teacher_id
         LEFT JOIN branch_master br ON br.id = COALESCE(t.branch_id, bm.branch_id)
         WHERE t.status = 1 AND t.status != 4 AND t.status != 2 AND t.status != 0 AND t.school_id = ?
      `;
      const params = [sId, sId, sId, sId];
      if (cleanBranchId) {
        sql += ` AND COALESCE(t.branch_id, bm.branch_id) = ?`;
        params.push(cleanBranchId);
      }
      sql += ` ORDER BY t.first_name ASC, t.id ASC`;
      const [resRows] = await pool.query(sql, params);
      rows = resRows || [];
    } else if (uType === 3) {
      // Type 3 = Driver (data from operator_master)
      let sql = `
        SELECT 
           op.id,
           op.school_id,
           COALESCE(op.branch_id, bm.branch_id) AS branch_id,
           br.branch_name AS campus_name,
           br.branch_code,
           3 AS user_type,
           'Driver' AS type_name,
           CAST(op.id AS CHAR) AS employee_code,
           TRIM(CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, ''))) AS name,
           op.email,
           op.phone,
           op.status AS status,
           op.status AS employee_status,
           bm.id AS beneficiary_id,
           bm.status AS beneficiary_status,
           IFNULL(bm.basic_salary, 0) AS basic_salary,
           ob.bank_name,
           ob.account_name,
           ob.account_number AS account_no,
           ob.ifsc_code,
           ob.branch_name
         FROM operator_master op
         ${joinType} (
           SELECT id, branch_id, employee_id, basic_salary, status
           FROM beneficiary_master
           WHERE id IN (
             SELECT MAX(id) FROM beneficiary_master 
             WHERE school_id = ? AND user_type = 3 AND status = 1 
             GROUP BY employee_id
           )
         ) bm ON bm.employee_id = op.id
         LEFT JOIN (
           SELECT operator_id, bank_name, account_name, account_number, ifsc_code, branch_name
           FROM operator_bank
           WHERE id IN (
             SELECT MAX(id) FROM operator_bank
             WHERE school_id = ? AND status != 0 AND status != 4
             GROUP BY operator_id
           )
         ) ob ON op.id = ob.operator_id
         LEFT JOIN branch_master br ON br.id = COALESCE(op.branch_id, bm.branch_id)
         WHERE op.type = 1 AND op.status = 1 AND op.status != 4 AND op.status != 2 AND op.status != 0 AND op.school_id = ?
      `;
      const params = [sId, sId, sId];
      if (cleanBranchId) {
        sql += ` AND COALESCE(op.branch_id, bm.branch_id) = ?`;
        params.push(cleanBranchId);
      }
      sql += ` ORDER BY op.first_name ASC, op.id ASC`;
      const [resRows] = await pool.query(sql, params);
      rows = resRows || [];
    } else {
      // Type 1 = Staff (data from user_master)
      let sql = `
        SELECT 
           u.id,
           u.school_id,
           COALESCE(u.branch_id, bm.branch_id) AS branch_id,
           br.branch_name AS campus_name,
           br.branch_code,
           1 AS user_type,
           'Staff' AS type_name,
           CAST(u.id AS CHAR) AS employee_code,
           TRIM(CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, ''))) AS name,
           u.email,
           u.phone,
           u.status AS status,
           u.status AS employee_status,
           bm.id AS beneficiary_id,
           bm.status AS beneficiary_status,
           IFNULL(bm.basic_salary, 0) AS basic_salary,
           ub.bank_name,
           ub.account_name,
           ub.account_number AS account_no,
           ub.ifsc_code,
           ub.branch_name
         FROM user_master u
         ${joinType} (
           SELECT id, branch_id, employee_id, basic_salary, status
           FROM beneficiary_master
           WHERE id IN (
             SELECT MAX(id) FROM beneficiary_master 
             WHERE school_id = ? AND user_type = 1 AND status = 1 
             GROUP BY employee_id
           )
         ) bm ON bm.employee_id = u.id
         LEFT JOIN (
           SELECT user_id, bank_name, account_name, account_number, ifsc_code, branch_name
           FROM user_bank
           WHERE id IN (
             SELECT MAX(id) FROM user_bank
             WHERE school_id = ? AND status != 0 AND status != 4
             GROUP BY user_id
           )
         ) ub ON u.id = ub.user_id
         LEFT JOIN branch_master br ON br.id = COALESCE(u.branch_id, bm.branch_id)
         WHERE u.status = 1 AND u.status != 4 AND u.status != 2 AND u.status != 0 AND u.school_id = ?
      `;
      const params = [sId, sId, sId];
      if (cleanBranchId) {
        sql += ` AND COALESCE(u.branch_id, bm.branch_id) = ?`;
        params.push(cleanBranchId);
      }
      sql += ` ORDER BY u.first_name ASC, u.id ASC`;
      const [resRows] = await pool.query(sql, params);
      rows = resRows || [];
    }

    // Fetch existing salary records for the target month to track status per employee
    const [existingSalaries] = await pool.query(
      `SELECT id, school_id, branch_id, user_type, employee_id, payment_status, transaction_id,
              COALESCE(DATE_FORMAT(payment_date, '%Y-%m-%d'), payment_date) AS payment_date,
              basic_salary, total_deductions, net_salary
       FROM employee_salary
       WHERE school_id = ? AND user_type = ?
         AND (DATE_FORMAT(payment_date, '%Y-%m') = ? OR payment_date LIKE ?)
       ORDER BY id DESC`,
      [sId, uType, targetMonth, `${targetMonth}%`]
    );
    const existingMap = {};
    for (const es of existingSalaries || []) {
      const key = `${es.user_type}_${es.employee_id}`;
      if (!existingMap[key]) {
        existingMap[key] = es;
      }
    }

    const enriched = [];
    for (const row of rows) {
      const eligibility = PayrollModel.evaluateBeneficiaryEligibility(row);
      const leaveInfo = await PayrollModel.calculateEmployeeLeaveDeduction(sId, {
        user_type: uType,
        employee_id: row.id,
        salary_month: targetMonth,
        basic_salary: row.basic_salary,
      });
      const existing = existingMap[`${uType}_${row.id}`] || null;
      const resolvedRowBranchId = row.branch_id
        ? Number(row.branch_id)
        : existing?.branch_id
        ? Number(existing.branch_id)
        : cleanBranchId
        ? cleanBranchId
        : null;

      enriched.push({
        ...row,
        school_id: Number(row.school_id || sId),
        branch_id: resolvedRowBranchId,
        ...eligibility,
        ...leaveInfo,
        configured_salary_date: configuredDateSetting?.configured_salary_date || null,
        existing_salary_id: existing ? existing.id : null,
        existing_payment_status: existing ? Number(existing.payment_status) : null,
        existing_transaction_id: existing ? existing.transaction_id : null,
        existing_payment_date: existing ? PayrollModel.formatDateYMD(existing.payment_date) : null,
        is_already_paid: existing ? Number(existing.payment_status) === 1 : false,
      });
    }

    return enriched;
  }

  /**
   * Fetch ONLY beneficiaries registered in beneficiary_master (status = 1)
   * with details from user_master (1=Staff), teacher_master (2=Teacher), operator_master (3=Driver),
   * leave deduction calculation, and monthly payment status for Bulk Salary Payment
   */
  static async getBulkSalaryCandidates(schoolId, { salary_month, user_type = null, branchId = null, search = '' } = {}) {
    const cleanBranchId = PayrollModel.normalizeBranchId(branchId);
    const normalizedMonth = PayrollModel.normalizeMonthYM(salary_month);
    const configuredDateSetting = await PayrollModel.getConfiguredSalaryDate(schoolId, cleanBranchId, normalizedMonth);
    const targetMonth =
      normalizedMonth ||
      PayrollModel.normalizeMonthYM(configuredDateSetting?.salary_month) ||
      new Date().toISOString().slice(0, 7);
    const parsedType = Number(user_type);
    const typesToFetch = [1, 2, 3].includes(parsedType) ? [parsedType] : [1, 2, 3];

    let allCandidates = [];
    for (const t of typesToFetch) {
      const list = await PayrollModel.getEmployeesByType(schoolId, t, cleanBranchId, targetMonth, {
        onlyBeneficiaries: true,
      });
      allCandidates = allCandidates.concat(list);
    }

    if (search && String(search).trim() !== '') {
      const q = String(search).trim().toLowerCase();
      allCandidates = allCandidates.filter(
        (c) =>
          (c.name || '').toLowerCase().includes(q) ||
          (c.employee_code || '').toLowerCase().includes(q) ||
          (c.type_name || '').toLowerCase().includes(q) ||
          (c.bank_name || '').toLowerCase().includes(q) ||
          (c.account_no || '').toLowerCase().includes(q) ||
          (c.campus_name || '').toLowerCase().includes(q)
      );
    }

    return allCandidates;
  }

  static async createSalary(schoolId, { branch_id = null, user_type, employee_id, leave_id, basic_salary, total_deductions, net_salary, payment_date, transaction_id, slip, payment_status = 1, use_configured_salary_date = false }) {
    const sId = Number(schoolId);
    const cleanBranchId = PayrollModel.normalizeBranchId(branch_id);
    const uType = [1, 2, 3].includes(Number(user_type)) ? Number(user_type) : 1;
    const empId = Number(employee_id);

    const requestedMonth = payment_date ? String(payment_date).slice(0, 7) : null;
    const configuredDateSetting = await PayrollModel.getConfiguredSalaryDate(sId, cleanBranchId, requestedMonth);
    const effectivePaymentDate =
      (use_configured_salary_date && configuredDateSetting?.configured_salary_date) ||
      payment_date ||
      configuredDateSetting?.configured_salary_date ||
      new Date().toISOString().split('T')[0];

    // Validate that the employee is a registered beneficiary in beneficiary_master (scoped to caller branch)
    const candidates = await PayrollModel.getEmployeesByType(sId, uType, cleanBranchId, effectivePaymentDate.slice(0, 7), {
      onlyBeneficiaries: true,
    });
    const empRecord = candidates.find((c) => Number(c.id) === empId);
    if (!empRecord) {
      const err = new Error('Employee is not registered in the beneficiary master table for this branch or is inactive.');
      err.statusCode = 400;
      throw err;
    }
    if (!empRecord.is_beneficiary_verified) {
      const err = new Error(
        `Cannot process salary for ${empRecord.name}: ${empRecord.beneficiary_issues.join(', ')}. Please register and verify beneficiary & bank details first.`
      );
      err.statusCode = 400;
      throw err;
    }

    // Prioritize employee's authoritative branch_id from their master table / beneficiary record
    let resolvedBranchId = empRecord.branch_id
      ? Number(empRecord.branch_id)
      : cleanBranchId;
    if (!resolvedBranchId) {
      const [mb] = await pool.query(
        'SELECT id FROM branch_master WHERE school_id = ? AND status != 4 ORDER BY is_main_branch DESC, id ASC LIMIT 1',
        [sId]
      );
      if (mb.length) resolvedBranchId = Number(mb[0].id);
    }

    const finalLeaveId = leave_id ? Number(leave_id) : (empRecord.primary_leave_id || null);
    const FIXED_SALARY_DAYS = 30;
    const resolvedBaseSalary = Math.max(0, Number(basic_salary) || Number(empRecord.basic_salary) || 0);
    const unpaidLeaveDays = Number(empRecord.unpaid_leave_days || 0);
    const perDaySalary = resolvedBaseSalary > 0 ? resolvedBaseSalary / FIXED_SALARY_DAYS : 0;
    const calculatedLeaveDeduction = Number(Math.min(resolvedBaseSalary, perDaySalary * unpaidLeaveDays).toFixed(2));
    const resolvedTotalDeductions =
      total_deductions !== undefined && total_deductions !== null && total_deductions !== ''
        ? Math.max(0, Number(total_deductions))
        : calculatedLeaveDeduction;
    const resolvedNetSalary = Number(Math.max(0, resolvedBaseSalary - resolvedTotalDeductions).toFixed(2));

    const [res] = await pool.query(
      `INSERT INTO employee_salary (school_id, branch_id, user_type, employee_id, leave_id, basic_salary, total_deductions, net_salary, payment_date, transaction_id, slip, payment_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sId,
        resolvedBranchId,
        uType,
        empId,
        finalLeaveId,
        resolvedBaseSalary,
        resolvedTotalDeductions,
        resolvedNetSalary,
        effectivePaymentDate,
        transaction_id || '',
        slip || null,
        Number(payment_status) || 1,
      ]
    );
    return res.insertId;
  }

  /**
   * Process Bulk Salary Payments
   * - Validates each selected employee is registered in beneficiary_master with bank details
   * - Uses admin-configured salary date from settings_salary_date when managing salary payments
   * - Prevents paying employees who are already paid (payment_status = 1) for the selected month
   * - Applies 30-day fixed month leave-based salary deductions + any reviewed additional deductions
   * - Updates existing Failed (3) or Pending (2) salary rows when retrying, or inserts new rows
   */
  static async processBulkSalary(schoolId, { salary_month, payment_date, payment_status = 1, transaction_prefix = '', employees = [], branch_id = null, use_configured_salary_date = false }) {
    const sId = Number(schoolId);
    const cleanBranchId = PayrollModel.normalizeBranchId(branch_id);
    const normalizedPaymentDate = PayrollModel.formatDateYMD(payment_date);
    const initialMonth =
      PayrollModel.normalizeMonthYM(salary_month) ||
      PayrollModel.normalizeMonthYM(normalizedPaymentDate);
    const configuredDateSetting = await PayrollModel.getConfiguredSalaryDate(sId, cleanBranchId, initialMonth);
    const effectiveDate =
      PayrollModel.formatDateYMD(
        (use_configured_salary_date && configuredDateSetting?.configured_salary_date) ||
          normalizedPaymentDate ||
          configuredDateSetting?.configured_salary_date
      ) || new Date().toISOString().split('T')[0];
    const targetMonth = initialMonth || effectiveDate.slice(0, 7);
    const targetStatus = [1, 2, 3].includes(Number(payment_status)) ? Number(payment_status) : 1;

    if (!Array.isArray(employees) || employees.length === 0) {
      const err = new Error('Please select at least one registered beneficiary to process bulk salary.');
      err.statusCode = 400;
      throw err;
    }

    const allCandidates = await PayrollModel.getBulkSalaryCandidates(sId, {
      salary_month: targetMonth,
      branchId: cleanBranchId,
    });
    const candidateMap = {};
    for (const c of allCandidates) {
      candidateMap[`${c.user_type}_${c.id}`] = c;
    }

    const results = [];
    const processedKeys = new Set();
    let successful = 0;
    let pending = 0;
    let failed = 0;
    let skippedAlreadyPaid = 0;

    const dateCompact = effectiveDate.replace(/-/g, '');
    const prefix = (transaction_prefix && String(transaction_prefix).trim()) || `SAL-${dateCompact}`;

    for (let i = 0; i < employees.length; i++) {
      const item = employees[i];
      const uType = Number(item.user_type);
      const empId = Number(item.employee_id || item.id);
      const key = `${uType}_${empId}`;
      const candidate = candidateMap[key];

      if (processedKeys.has(key)) {
        skippedAlreadyPaid++;
        results.push({
          school_id: sId,
          branch_id: candidate?.branch_id ? Number(candidate.branch_id) : cleanBranchId,
          campus_name: candidate?.campus_name || null,
          user_type: uType,
          employee_id: empId,
          name: candidate?.name || item.name || `Employee #${empId}`,
          type_name: candidate?.type_name || null,
          outcome: 'skipped_already_paid',
          payment_status: 1,
          message: 'Duplicate employee entry skipped in the same bulk batch.',
        });
        continue;
      }
      processedKeys.add(key);

      if (!candidate) {
        failed++;
        results.push({
          school_id: sId,
          branch_id: PayrollModel.normalizeBranchId(item.branch_id) || cleanBranchId,
          user_type: uType,
          employee_id: empId,
          name: item.name || `Employee #${empId}`,
          outcome: 'failed',
          payment_status: 3,
          message: 'Employee is not registered in beneficiary_master or is inactive.',
        });
        continue;
      }

      // Resolve authoritative branch_id from employee's record first
      let resolvedBranchId = candidate.branch_id
        ? Number(candidate.branch_id)
        : cleanBranchId || PayrollModel.normalizeBranchId(item.branch_id);
      if (!resolvedBranchId) {
        const [mb] = await pool.query(
          'SELECT id FROM branch_master WHERE school_id = ? AND status != 4 ORDER BY is_main_branch DESC, id ASC LIMIT 1',
          [sId]
        );
        if (mb.length) resolvedBranchId = Number(mb[0].id);
      }

      // 1. Prevent double-paying employees who are already Paid (status = 1) for this month
      if (candidate.is_already_paid && candidate.existing_payment_status === 1) {
        skippedAlreadyPaid++;
        results.push({
          school_id: sId,
          branch_id: resolvedBranchId,
          campus_name: candidate.campus_name || null,
          user_type: uType,
          employee_id: empId,
          name: candidate.name,
          type_name: candidate.type_name,
          salary_id: candidate.existing_salary_id,
          outcome: 'skipped_already_paid',
          payment_status: 1,
          transaction_id: candidate.existing_transaction_id,
          message: 'Already paid for this salary period.',
        });
        continue;
      }

      const FIXED_SALARY_DAYS = 30;
      const baseSalary =
        item.basic_salary !== undefined && item.basic_salary !== null && item.basic_salary !== ''
          ? Math.max(0, Number(item.basic_salary))
          : Number(candidate.basic_salary || 0);
      const unpaidDays = Number(candidate.unpaid_leave_days || 0);
      const perDaySalary = baseSalary > 0 ? baseSalary / FIXED_SALARY_DAYS : 0;
      const leaveDeduction =
        baseSalary > 0 && unpaidDays > 0
          ? Number(Math.min(baseSalary, perDaySalary * unpaidDays).toFixed(2))
          : 0;
      const additionalDeduction = Math.max(0, Number(item.additional_deductions || 0));
      const totalDeductions =
        item.additional_deductions !== undefined && item.additional_deductions !== null && item.additional_deductions !== ''
          ? Number(Math.min(baseSalary, leaveDeduction + additionalDeduction).toFixed(2))
          : item.total_deductions !== undefined && item.total_deductions !== null && item.total_deductions !== ''
          ? Number(Math.min(baseSalary, Math.max(leaveDeduction, Number(item.total_deductions))).toFixed(2))
          : Number(Math.min(baseSalary, leaveDeduction + additionalDeduction).toFixed(2));
      const netSalary = Number(Math.max(0, baseSalary - totalDeductions).toFixed(2));
      const txId =
        (item.transaction_id && String(item.transaction_id).trim()) ||
        `${prefix}-${uType}${String(empId).padStart(3, '0')}-${String(Date.now()).slice(-4)}${i}`;

      // 2. Enforce Beneficiary & Bank Account Verification
      if (!candidate.is_beneficiary_verified) {
        failed++;
        const failReason = candidate.beneficiary_issues.join(', ');
        let failedSalaryId = candidate.existing_salary_id || null;
        if (failedSalaryId) {
          await pool.query(
            `UPDATE employee_salary
             SET branch_id = ?, basic_salary = ?, total_deductions = ?, net_salary = ?, payment_date = ?, payment_status = 3
             WHERE id = ? AND school_id = ?`,
            [resolvedBranchId, baseSalary, totalDeductions, netSalary, effectiveDate, failedSalaryId, sId]
          );
        } else {
          const [ins] = await pool.query(
            `INSERT INTO employee_salary (school_id, branch_id, user_type, employee_id, leave_id, basic_salary, total_deductions, net_salary, payment_date, transaction_id, slip, payment_status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 3)`,
            [
              sId,
              resolvedBranchId,
              uType,
              empId,
              candidate.primary_leave_id || null,
              baseSalary,
              totalDeductions,
              netSalary,
              effectiveDate,
              txId,
            ]
          );
          failedSalaryId = ins.insertId;
        }

        results.push({
          school_id: sId,
          branch_id: resolvedBranchId,
          campus_name: candidate.campus_name || null,
          user_type: uType,
          employee_id: empId,
          name: candidate.name,
          type_name: candidate.type_name,
          salary_id: failedSalaryId,
          outcome: 'failed',
          payment_status: 3,
          basic_salary: baseSalary,
          total_deductions: totalDeductions,
          net_salary: netSalary,
          message: `Beneficiary validation failed: ${failReason}`,
        });
        continue;
      }

      // 3. Process Payment (Insert or Update existing Pending/Failed record for this month)
      try {
        const rowPaymentStatus =
          item.payment_status && [1, 2, 3].includes(Number(item.payment_status))
            ? Number(item.payment_status)
            : targetStatus;

        let salaryId = candidate.existing_salary_id || null;
        if (salaryId) {
          await pool.query(
            `UPDATE employee_salary
             SET branch_id = ?, leave_id = ?, basic_salary = ?, total_deductions = ?, net_salary = ?, payment_date = ?, transaction_id = ?, payment_status = ?
             WHERE id = ? AND school_id = ?`,
            [
              resolvedBranchId,
              candidate.primary_leave_id || null,
              baseSalary,
              totalDeductions,
              netSalary,
              effectiveDate,
              txId,
              rowPaymentStatus,
              salaryId,
              sId,
            ]
          );
        } else {
          const [ins] = await pool.query(
            `INSERT INTO employee_salary (school_id, branch_id, user_type, employee_id, leave_id, basic_salary, total_deductions, net_salary, payment_date, transaction_id, slip, payment_status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
            [
              sId,
              resolvedBranchId,
              uType,
              empId,
              candidate.primary_leave_id || null,
              baseSalary,
              totalDeductions,
              netSalary,
              effectiveDate,
              txId,
              rowPaymentStatus,
            ]
          );
          salaryId = ins.insertId;
        }

        if (rowPaymentStatus === 1) successful++;
        else if (rowPaymentStatus === 2) pending++;
        else failed++;

        results.push({
          school_id: sId,
          branch_id: resolvedBranchId,
          campus_name: candidate.campus_name || null,
          user_type: uType,
          employee_id: empId,
          name: candidate.name,
          type_name: candidate.type_name,
          salary_id: salaryId,
          outcome: rowPaymentStatus === 1 ? 'paid' : rowPaymentStatus === 2 ? 'pending' : 'failed',
          payment_status: rowPaymentStatus,
          basic_salary: baseSalary,
          unpaid_leave_days: candidate.unpaid_leave_days,
          leave_deduction_amount: leaveDeduction,
          total_deductions: totalDeductions,
          net_salary: netSalary,
          transaction_id: txId,
          payment_date: effectiveDate,
          message:
            rowPaymentStatus === 1
              ? 'Salary paid successfully.'
              : rowPaymentStatus === 2
              ? 'Salary recorded as pending.'
              : 'Salary payment marked as failed.',
        });
      } catch (dbErr) {
        failed++;
        results.push({
          school_id: sId,
          branch_id: resolvedBranchId,
          campus_name: candidate.campus_name || null,
          user_type: uType,
          employee_id: empId,
          name: candidate.name,
          type_name: candidate.type_name,
          outcome: 'failed',
          payment_status: 3,
          message: dbErr.message || 'Database error while recording salary payment.',
        });
      }
    }

    return {
      summary: {
        total_requested: employees.length,
        successful,
        pending,
        failed,
        skipped_already_paid: skippedAlreadyPaid,
        payment_date: effectiveDate,
        configured_salary_date: configuredDateSetting?.configured_salary_date || null,
      },
      results,
    };
  }

  /**
   * Retry Failed (payment_status = 3) or Pending (payment_status = 2) Salary Payments
   * Never re-pays employees who have already been paid (payment_status = 1)
   */
  static async retryFailedSalaries(schoolId, { salary_ids = [], payment_date = null, branchId = null }) {
    const sId = Number(schoolId);
    const cleanBranchId = PayrollModel.normalizeBranchId(branchId);
    const ids = (Array.isArray(salary_ids) ? salary_ids : [salary_ids])
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0);

    if (ids.length === 0) {
      const err = new Error('Please select at least one failed or pending salary record to retry.');
      err.statusCode = 400;
      throw err;
    }

    const placeholders = ids.map(() => '?').join(',');
    let sql = `
      SELECT es.*
      FROM employee_salary es
      LEFT JOIN teacher_master t ON es.user_type = 2 AND es.employee_id = t.id
      LEFT JOIN operator_master op ON es.user_type = 3 AND es.employee_id = op.id
      LEFT JOIN user_master u ON es.user_type = 1 AND es.employee_id = u.id
      WHERE es.school_id = ? AND es.id IN (${placeholders})
    `;
    const params = [sId, ...ids];
    if (cleanBranchId) {
      sql += ` AND COALESCE(
        es.branch_id,
        CASE
          WHEN es.user_type = 2 THEN t.branch_id
          WHEN es.user_type = 3 THEN op.branch_id
          ELSE u.branch_id
        END
      ) = ?`;
      params.push(cleanBranchId);
    }
    const [rows] = await pool.query(sql, params);

    if (!rows || rows.length === 0) {
      const err = new Error('No matching salary records found.');
      err.statusCode = 404;
      throw err;
    }

    const configuredDateSetting = await PayrollModel.getConfiguredSalaryDate(sId, cleanBranchId);
    const effectiveDate =
      PayrollModel.formatDateYMD(payment_date) ||
      PayrollModel.formatDateYMD(configuredDateSetting?.configured_salary_date) ||
      new Date().toISOString().split('T')[0];
    const results = [];
    let retriedSuccess = 0;
    let stillFailed = 0;
    let skippedPaid = 0;

    for (let i = 0; i < rows.length; i++) {
      const sal = rows[i];
      if (Number(sal.payment_status) === 1) {
        skippedPaid++;
        results.push({
          salary_id: sal.id,
          school_id: sId,
          branch_id: sal.branch_id ? Number(sal.branch_id) : cleanBranchId,
          user_type: sal.user_type,
          employee_id: sal.employee_id,
          outcome: 'skipped_already_paid',
          payment_status: 1,
          message: 'Salary is already marked as Paid.',
        });
        continue;
      }

      // Preserve the record's original salary period date when retrying so past months stay in their original month
      const existingPaymentDate = PayrollModel.formatDateYMD(sal.payment_date);
      const retryPaymentDate = existingPaymentDate || effectiveDate;
      const salMonth = retryPaymentDate.slice(0, 7);
      const dateCompact = retryPaymentDate.replace(/-/g, '');

      // Check if another record for the same employee in the same month is already Paid
      const [alreadyPaidRows] = await pool.query(
        `SELECT id, transaction_id FROM employee_salary
         WHERE school_id = ? AND user_type = ? AND employee_id = ?
           AND (DATE_FORMAT(payment_date, '%Y-%m') = ? OR payment_date LIKE ?)
           AND payment_status = 1 AND id != ?
         LIMIT 1`,
        [sId, sal.user_type, sal.employee_id, salMonth, `${salMonth}%`, sal.id]
      );
      if (alreadyPaidRows && alreadyPaidRows.length > 0) {
        skippedPaid++;
        results.push({
          salary_id: sal.id,
          school_id: sId,
          branch_id: sal.branch_id ? Number(sal.branch_id) : cleanBranchId,
          user_type: sal.user_type,
          employee_id: sal.employee_id,
          outcome: 'skipped_already_paid',
          payment_status: 1,
          message: `Employee was already paid in this month (Transaction: ${alreadyPaidRows[0].transaction_id}).`,
        });
        continue;
      }

      // Verify beneficiary & bank eligibility before retrying (strictly scoped to caller branch)
      const candidates = await PayrollModel.getEmployeesByType(sId, sal.user_type, cleanBranchId, salMonth, {
        onlyBeneficiaries: true,
      });
      const candidate = candidates.find((c) => Number(c.id) === Number(sal.employee_id));

      if (!candidate || !candidate.is_beneficiary_verified) {
        stillFailed++;
        const issues = candidate ? candidate.beneficiary_issues.join(', ') : 'Employee not registered in beneficiary_master or inactive';
        results.push({
          salary_id: sal.id,
          school_id: sId,
          branch_id: candidate?.branch_id || sal.branch_id || cleanBranchId,
          user_type: sal.user_type,
          employee_id: sal.employee_id,
          name: candidate?.name || `Employee #${sal.employee_id}`,
          outcome: 'failed',
          payment_status: 3,
          message: `Retry failed: ${issues}`,
        });
        continue;
      }

      const resolvedBranchId = candidate.branch_id
        ? Number(candidate.branch_id)
        : sal.branch_id
        ? Number(sal.branch_id)
        : cleanBranchId;

      const FIXED_SALARY_DAYS = 30;
      const baseSalary = Number(candidate.basic_salary || sal.basic_salary || 0);
      const unpaidDays = Number(candidate.unpaid_leave_days || 0);
      const perDaySalary = baseSalary > 0 ? baseSalary / FIXED_SALARY_DAYS : 0;
      const leaveDeduction =
        baseSalary > 0 && unpaidDays > 0
          ? Number(Math.min(baseSalary, perDaySalary * unpaidDays).toFixed(2))
          : 0;
      const totalDeductions = Math.max(leaveDeduction, Number(sal.total_deductions || 0));
      const netSalary = Number(Math.max(0, baseSalary - totalDeductions).toFixed(2));
      const newTxId =
        sal.transaction_id && !String(sal.transaction_id).startsWith('FAIL')
          ? sal.transaction_id
          : `RETRY-${dateCompact}-${sal.user_type}${String(sal.employee_id).padStart(3, '0')}-${String(Date.now()).slice(-4)}${i}`;

      await pool.query(
        `UPDATE employee_salary
         SET branch_id = ?, basic_salary = ?, total_deductions = ?, net_salary = ?, payment_date = ?, transaction_id = ?, payment_status = 1
         WHERE id = ? AND school_id = ?`,
        [resolvedBranchId, baseSalary, totalDeductions, netSalary, retryPaymentDate, newTxId, sal.id, sId]
      );

      retriedSuccess++;
      results.push({
        salary_id: sal.id,
        school_id: sId,
        branch_id: resolvedBranchId,
        campus_name: candidate.campus_name || null,
        user_type: sal.user_type,
        employee_id: sal.employee_id,
        name: candidate.name,
        outcome: 'paid',
        payment_status: 1,
        basic_salary: baseSalary,
        total_deductions: totalDeductions,
        net_salary: netSalary,
        transaction_id: newTxId,
        payment_date: retryPaymentDate,
        message: 'Payment retried and completed successfully.',
      });
    }

    return {
      summary: {
        total_requested: rows.length,
        successful: retriedSuccess,
        failed: stillFailed,
        skipped_already_paid: skippedPaid,
      },
      results,
    };
  }

  static async deleteBeneficiary(schoolId, id, branchId = null) {
    const cleanBranchId = PayrollModel.normalizeBranchId(branchId);
    let sql = `
      UPDATE beneficiary_master bm
      LEFT JOIN teacher_master t ON bm.user_type = 2 AND bm.employee_id = t.id
      LEFT JOIN operator_master op ON bm.user_type = 3 AND bm.employee_id = op.id
      LEFT JOIN user_master u ON bm.user_type = 1 AND bm.employee_id = u.id
      SET bm.status = 4
      WHERE bm.id = ? AND bm.school_id = ? AND bm.status != 4
    `;
    const params = [id, schoolId];
    if (cleanBranchId) {
      sql += ` AND COALESCE(
        bm.branch_id,
        CASE
          WHEN bm.user_type = 2 THEN t.branch_id
          WHEN bm.user_type = 3 THEN op.branch_id
          ELSE u.branch_id
        END
      ) = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return Number(result?.affectedRows || 0) > 0;
  }

  static async getAllSalaries(schoolId, { search, user_type, employee_id, payment_status, salary_month, branchId = null } = {}) {
    const cleanBranchId = PayrollModel.normalizeBranchId(branchId);
    let sql = `
      SELECT 
        es.id,
        es.school_id,
        COALESCE(
          es.branch_id,
          CASE
            WHEN es.user_type = 2 THEN t.branch_id
            WHEN es.user_type = 3 THEN op.branch_id
            ELSE u.branch_id
          END
        ) AS branch_id,
        br.branch_name AS campus_name,
        br.branch_code,
        es.user_type,
        CASE 
          WHEN es.user_type = 2 THEN 'Teacher'
          WHEN es.user_type = 3 THEN 'Driver'
          ELSE 'Staff'
        END AS type_name,
        es.employee_id,
        CASE
          WHEN es.user_type = 2 THEN COALESCE(NULLIF(t.teacher_id, ''), CONCAT('TCH-', t.id))
          WHEN es.user_type = 3 THEN CONCAT('DRV-', op.id)
          ELSE CONCAT('STF-', u.id)
        END AS employee_code,
        CASE 
          WHEN es.user_type = 2 THEN TRIM(CONCAT(IFNULL(t.first_name, ''), ' ', IFNULL(t.last_name, '')))
          WHEN es.user_type = 3 THEN TRIM(CONCAT(IFNULL(op.first_name, ''), ' ', IFNULL(op.last_name, '')))
          ELSE TRIM(CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, '')))
        END AS employee_name,
        CASE
          WHEN es.user_type = 2 THEN t.status
          WHEN es.user_type = 3 THEN op.status
          ELSE u.status
        END AS employee_status,
        CASE
          WHEN es.user_type = 2 THEN tb.bank_name
          WHEN es.user_type = 3 THEN ob.bank_name
          ELSE ub.bank_name
        END AS bank_name,
        CASE
          WHEN es.user_type = 2 THEN tb.account_number
          WHEN es.user_type = 3 THEN ob.account_number
          ELSE ub.account_number
        END AS account_no,
        CASE
          WHEN es.user_type = 2 THEN tb.ifsc_code
          WHEN es.user_type = 3 THEN ob.ifsc_code
          ELSE ub.ifsc_code
        END AS ifsc_code,
        es.leave_id,
        es.basic_salary,
        es.total_deductions,
        es.net_salary,
        COALESCE(DATE_FORMAT(es.payment_date, '%Y-%m-%d'), es.payment_date) AS payment_date,
        COALESCE(DATE_FORMAT(es.payment_date, '%Y-%m'), LEFT(es.payment_date, 7)) AS salary_month,
        es.transaction_id,
        es.slip,
        es.payment_status,
        es.created_on
      FROM employee_salary es
      LEFT JOIN teacher_master t ON es.user_type = 2 AND es.employee_id = t.id
      LEFT JOIN operator_master op ON es.user_type = 3 AND es.employee_id = op.id AND op.type = 1
      LEFT JOIN user_master u ON es.user_type = 1 AND es.employee_id = u.id
      LEFT JOIN (
        SELECT teacher_id, bank_name, account_number, ifsc_code
        FROM teacher_bank
        WHERE id IN (SELECT MAX(id) FROM teacher_bank WHERE school_id = ? AND status != 0 AND status != 4 GROUP BY teacher_id)
      ) tb ON es.user_type = 2 AND es.employee_id = tb.teacher_id
      LEFT JOIN (
        SELECT operator_id, bank_name, account_number, ifsc_code
        FROM operator_bank
        WHERE id IN (SELECT MAX(id) FROM operator_bank WHERE school_id = ? AND status != 0 AND status != 4 GROUP BY operator_id)
      ) ob ON es.user_type = 3 AND es.employee_id = ob.operator_id
      LEFT JOIN (
        SELECT user_id, bank_name, account_number, ifsc_code
        FROM user_bank
        WHERE id IN (SELECT MAX(id) FROM user_bank WHERE school_id = ? AND status != 0 AND status != 4 GROUP BY user_id)
      ) ub ON es.user_type = 1 AND es.employee_id = ub.user_id
      LEFT JOIN branch_master br ON br.id = COALESCE(
        es.branch_id,
        CASE
          WHEN es.user_type = 2 THEN t.branch_id
          WHEN es.user_type = 3 THEN op.branch_id
          ELSE u.branch_id
        END
      )
      WHERE es.school_id = ?
        AND (
          (es.user_type = 2 AND t.id IS NOT NULL AND t.status = 1 AND t.status != 4 AND t.status != 2 AND t.status != 0) OR
          (es.user_type = 3 AND op.id IS NOT NULL AND op.status = 1 AND op.status != 4 AND op.status != 2 AND op.status != 0) OR
          (es.user_type = 1 AND u.id IS NOT NULL AND u.status = 1 AND u.status != 4 AND u.status != 2 AND u.status != 0)
        )
    `;
    const params = [schoolId, schoolId, schoolId, schoolId];

    if (cleanBranchId) {
      sql += ` AND COALESCE(
        es.branch_id,
        CASE
          WHEN es.user_type = 2 THEN t.branch_id
          WHEN es.user_type = 3 THEN op.branch_id
          ELSE u.branch_id
        END
      ) = ?`;
      params.push(cleanBranchId);
    }

    if (user_type !== undefined && user_type !== null && user_type !== '') {
      const parsedUserType = Number(user_type);
      if ([1, 2, 3].includes(parsedUserType)) {
        sql += ` AND es.user_type = ?`;
        params.push(parsedUserType);
      }
    }
    if (employee_id !== undefined && employee_id !== null && employee_id !== '') {
      const parsedEmpId = Number(employee_id);
      if (Number.isInteger(parsedEmpId) && parsedEmpId > 0) {
        sql += ` AND es.employee_id = ?`;
        params.push(parsedEmpId);
      }
    }
    if (payment_status !== undefined && payment_status !== null && payment_status !== '') {
      const parsedStatus = Number(payment_status);
      if ([1, 2, 3].includes(parsedStatus)) {
        sql += ` AND es.payment_status = ?`;
        params.push(parsedStatus);
      }
    }
    const normalizedMonth = PayrollModel.normalizeMonthYM(salary_month);
    if (normalizedMonth) {
      sql += ` AND (DATE_FORMAT(es.payment_date, '%Y-%m') = ? OR es.payment_date LIKE ?)`;
      params.push(normalizedMonth, `${normalizedMonth}%`);
    }

    if (search && String(search).trim() !== '') {
      sql += ` AND (
        t.first_name LIKE ? OR t.last_name LIKE ? OR 
        op.first_name LIKE ? OR op.last_name LIKE ? OR 
        u.first_name LIKE ? OR u.last_name LIKE ? OR 
        es.transaction_id LIKE ? OR
        br.branch_name LIKE ?
      )`;
      const q = `%${String(search).trim()}%`;
      params.push(q, q, q, q, q, q, q, q);
    }

    sql += ` ORDER BY es.payment_date DESC, es.id DESC`;
    const [rows] = await pool.query(sql, params);
    return rows || [];
  }

  static async updateSalaryStatus(schoolId, id, payment_status, branchId = null) {
    const cleanBranchId = PayrollModel.normalizeBranchId(branchId);
    const parsedId = Number(id);
    const parsedStatus = Number(payment_status);
    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      const err = new Error('Invalid salary record ID.');
      err.statusCode = 400;
      throw err;
    }
    if (![1, 2, 3].includes(parsedStatus)) {
      const err = new Error('Invalid payment status. Must be 1 (Paid), 2 (Pending), or 3 (Failed).');
      err.statusCode = 400;
      throw err;
    }

    let sql = `
      UPDATE employee_salary es
      LEFT JOIN teacher_master t ON es.user_type = 2 AND es.employee_id = t.id
      LEFT JOIN operator_master op ON es.user_type = 3 AND es.employee_id = op.id
      LEFT JOIN user_master u ON es.user_type = 1 AND es.employee_id = u.id
      SET es.payment_status = ?
      WHERE es.id = ? AND es.school_id = ?
    `;
    const params = [parsedStatus, parsedId, Number(schoolId)];
    if (cleanBranchId) {
      sql += ` AND COALESCE(
        es.branch_id,
        CASE
          WHEN es.user_type = 2 THEN t.branch_id
          WHEN es.user_type = 3 THEN op.branch_id
          ELSE u.branch_id
        END
      ) = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    return Number(result?.affectedRows || 0) > 0;
  }
}

module.exports = PayrollModel;
