const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');
const PayrollModel = require('../models/payroll.model');
const ApiResponse = require('../utils/api.response');

class TeacherPayrollController {
  static getTeacherId(req) {
    return req.user?.teacherId || req.user?.userId || req.user?.id;
  }

  static getSchoolId(req) {
    const schoolId = req.user?.schoolId || req.user?.school_id;
    if (!schoolId) {
      const err = new Error('School context required. Please log in again.');
      err.statusCode = 401;
      throw err;
    }
    return Number(schoolId);
  }

  static async resolveTeacherBranchId(req, schoolId, teacherId) {
    let branchId = DataScope.parseBranchId(req.branchId || req.user?.branch_id || req.user?.branchId);
    if (!branchId && teacherId && schoolId) {
      try {
        const [rows] = await pool.query(
          'SELECT branch_id FROM teacher_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1',
          [teacherId, schoolId]
        );
        if (rows && rows[0]?.branch_id) {
          branchId = DataScope.parseBranchId(rows[0].branch_id);
        }
      } catch (_) {}
    }
    return branchId;
  }

  static async getMySalaries(req, res, next) {
    try {
      const schoolId = TeacherPayrollController.getSchoolId(req);
      const teacherId = TeacherPayrollController.getTeacherId(req);
      const branchId = await TeacherPayrollController.resolveTeacherBranchId(req, schoolId, teacherId);
      const { search, salary_month, payment_status } = req.query;

      const filters = {
        search,
        salary_month: PayrollModel.normalizeMonthYM(salary_month),
        payment_status,
        user_type: 2, // 2 = Teacher
        employee_id: teacherId,
        branchId,
      };

      const salaries = await PayrollModel.getAllSalaries(schoolId, filters);
      return ApiResponse.success(res, 'Teacher salaries retrieved successfully.', { salaries });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = TeacherPayrollController;
