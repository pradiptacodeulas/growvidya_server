const { pool } = require('../config/db.config');
const ApiResponse = require('../utils/api.response');
const { resolveParentChildContext } = require('../utils/studentContext.util');
const LibraryCirculationModel = require('../models/libraryCirculation.model');
const LibraryFineAuditReportModel = require('../models/libraryFineAuditReport.model');

class ParentLibraryController {
  static async getChildMemberRecord(schoolId, studentId, branchId = null) {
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

  static async getChildLibraryOverview(req, res, next) {
    try {
      const ctx = await resolveParentChildContext(req);

      const [member, noDues] = await Promise.all([
        ParentLibraryController.getChildMemberRecord(ctx.schoolId, ctx.studentId, ctx.branchId),
        LibraryFineAuditReportModel.checkLibraryNoDues(ctx.schoolId, {
          memberType: 'STUDENT',
          memberRefId: ctx.studentId,
          scopedBranchId: ctx.branchId,
        }),
      ]);

      let circulations = [];
      let fines = [];

      if (member) {
        const effectiveBranchId = ctx.branchId || member.branch_id;
        [circulations, fines] = await Promise.all([
          LibraryCirculationModel.getCirculations(ctx.schoolId, {
            branchId: effectiveBranchId,
            memberId: member.id,
          }),
          LibraryFineAuditReportModel.getFines(ctx.schoolId, {
            branchId: effectiveBranchId,
            memberId: member.id,
          }),
        ]);
      }

      const activeStatuses = new Set(['ISSUED', 'OVERDUE']);
      const activeCirculations = circulations.filter((c) => activeStatuses.has(c.loan_status));
      const historyCirculations = circulations.filter((c) => !activeStatuses.has(c.loan_status));

      return ApiResponse.success(res, 'Child library overview loaded.', {
        studentId: ctx.studentId,
        member,
        circulations,
        activeCirculations,
        historyCirculations,
        fines,
        noDues,
      });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = ParentLibraryController;
