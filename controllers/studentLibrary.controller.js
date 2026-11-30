const { pool } = require('../config/db.config');
const ApiResponse = require('../utils/api.response');
const StudentInventoryController = require('./studentInventory.controller');
const LibraryCirculationModel = require('../models/libraryCirculation.model');
const LibraryFineAuditReportModel = require('../models/libraryFineAuditReport.model');

class StudentLibraryController {
  static async getStudentMemberRecord(schoolId, studentId) {
    if (!studentId) return null;
    const [rows] = await pool.query(
      `SELECT m.*, p.policy_name, p.max_books_allowed,
              p.loan_duration_days AS max_loan_days,
              p.max_renewals, p.max_active_reservations AS max_reservations
       FROM lib_members m
       INNER JOIN lib_member_policies p ON m.policy_id = p.id
       WHERE m.school_id = ? AND m.member_type = 'STUDENT' AND m.student_id = ? AND m.status != 4 LIMIT 1`,
      [Number(schoolId), Number(studentId)]
    );
    return rows[0] || null;
  }

  static async getMyLibraryOverview(req, res, next) {
    try {
      const ctx = await StudentInventoryController.resolveStudentContext(req);
      const isParentPortal = Boolean(
        req.user?.portalType === 'ParentPortal' ||
          req.user?.parentId ||
          String(req.user?.roleName || '').toLowerCase() === 'parent'
      );

      const [member, noDues] = await Promise.all([
        StudentLibraryController.getStudentMemberRecord(ctx.schoolId, ctx.studentId),
        LibraryFineAuditReportModel.checkLibraryNoDues(ctx.schoolId, {
          memberType: 'STUDENT',
          memberRefId: ctx.studentId,
        }),
      ]);

      let circulations = [];
      let fines = [];

      if (member) {
        [circulations, fines] = await Promise.all([
          LibraryCirculationModel.getCirculations(ctx.schoolId, { memberId: member.id }),
          LibraryFineAuditReportModel.getFines(ctx.schoolId, { memberId: member.id }),
        ]);
      }

      const activeStatuses = new Set(['ISSUED', 'OVERDUE']);
      const activeCirculations = circulations.filter((c) => activeStatuses.has(c.loan_status));
      const historyCirculations = circulations.filter((c) => !activeStatuses.has(c.loan_status));

      return ApiResponse.success(res, 'Student library portal data loaded.', {
        studentId: ctx.studentId,
        isParentPortal,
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

module.exports = StudentLibraryController;
