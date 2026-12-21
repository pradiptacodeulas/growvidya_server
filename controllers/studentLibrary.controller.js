const { pool } = require('../config/db.config');
const ApiResponse = require('../utils/api.response');
const { resolveStudentSelfContext } = require('../utils/studentContext.util');
const LibraryCirculationModel = require('../models/libraryCirculation.model');

const paginateList = (list, query = {}) => {
  const safeList = Array.isArray(list) ? list : [];
  const total = safeList.length;
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 10));
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const requestedPage = Math.max(1, parseInt(query.page, 10) || 1);
  const page = Math.min(requestedPage, totalPages);
  const offset = (page - 1) * limit;
  return {
    items: safeList.slice(offset, offset + limit),
    pagination: { total, page, limit, totalPages },
  };
};

class StudentLibraryController {
  static async getStudentMemberRecord(schoolId, studentId, branchId = null) {
    if (!studentId) return null;
    const params = [Number(schoolId), Number(studentId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND m.branch_id = ?';
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT m.*, p.policy_name, p.max_books_allowed,
              p.loan_duration_days AS max_loan_days,
              p.max_renewals, p.allow_self_renewal, p.max_active_reservations AS max_reservations
       FROM lib_members m
       INNER JOIN lib_member_policies p ON m.policy_id = p.id AND p.status != 4
       WHERE m.school_id = ? AND m.member_type = 'STUDENT' AND m.student_id = ?${branchSql} AND m.status != 4 LIMIT 1`,
      params
    );
    return rows[0] || null;
  }

  static async getMyLibraryOverview(req, res, next) {
    try {
      const ctx = await resolveStudentSelfContext(req);
      const member = await StudentLibraryController.getStudentMemberRecord(
        ctx.schoolId,
        ctx.studentId,
        ctx.branchId
      );

      let circulations = [];
      if (member) {
        circulations = await LibraryCirculationModel.getCirculations(ctx.schoolId, {
          branchId: ctx.branchId || member.branch_id,
          memberId: member.id,
        });
      }

      const activeStatuses = new Set(['ISSUED', 'OVERDUE']);
      const activeCirculations = circulations.filter((c) => activeStatuses.has(c.loan_status));
      const historyCirculations = circulations.filter((c) => !activeStatuses.has(c.loan_status));
      const overdueCount = activeCirculations.filter(
        (c) => String(c.effective_loan_status || c.loan_status || '').toUpperCase() === 'OVERDUE'
      ).length;

      const hasPaging = req.query.page !== undefined || req.query.limit !== undefined;
      if (hasPaging) {
        const tab = String(req.query.tab || 'borrowed').toLowerCase() === 'history'
          ? 'history'
          : 'borrowed';
        const pagedActive =
          tab === 'borrowed' ? paginateList(activeCirculations, req.query) : null;
        const pagedHistory =
          tab === 'history' ? paginateList(historyCirculations, req.query) : null;

        return ApiResponse.success(res, 'Student library overview loaded.', {
          studentId: ctx.studentId,
          member,
          activeCirculations: pagedActive ? pagedActive.items : [],
          historyCirculations: pagedHistory ? pagedHistory.items : [],
          counts: {
            active: activeCirculations.length,
            history: historyCirculations.length,
            overdue: overdueCount,
          },
          pagination: (pagedActive || pagedHistory).pagination,
          fines: [],
          noDues: null,
        });
      }

      // Fees/fines are strictly Parent-only — never return library fines or dues to Students
      return ApiResponse.success(res, 'Student library overview loaded.', {
        studentId: ctx.studentId,
        member,
        circulations,
        activeCirculations,
        historyCirculations,
        fines: [],
        noDues: null,
      });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = StudentLibraryController;
