const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');
const ApiResponse = require('../utils/api.response');
const LibraryCirculationModel = require('../models/libraryCirculation.model');
const LibraryFineAuditReportModel = require('../models/libraryFineAuditReport.model');

class TeacherLibraryController {
  static getTeacherId(req) {
    const explicitTeacherId = Number(req.user?.teacherId);
    if (Number.isInteger(explicitTeacherId) && explicitTeacherId > 0) {
      return explicitTeacherId;
    }
    const roleLower = String(req.user?.roleName || req.user?.userType || req.user?.role || '')
      .toLowerCase()
      .trim();
    const isTeacherPortal = req.user?.portalType === 'TeacherPortal' || roleLower === 'teacher';
    if (!isTeacherPortal) {
      return null;
    }
    const fallbackId = Number(req.user?.userId || req.user?.id);
    return Number.isInteger(fallbackId) && fallbackId > 0 ? fallbackId : null;
  }

  static async getMyMemberRecord(schoolId, teacherId) {
    if (!teacherId) return null;
    const [rows] = await pool.query(
      `SELECT m.*, p.policy_name, p.max_books_allowed,
              p.loan_duration_days AS max_loan_days,
              p.max_renewals, p.allow_self_renewal, p.max_active_reservations AS max_reservations
       FROM lib_members m
       INNER JOIN lib_member_policies p ON m.policy_id = p.id AND p.status != 4
       WHERE m.school_id = ? AND m.member_type = 'TEACHER' AND m.teacher_id = ? AND m.status != 4
       LIMIT 1`,
      [Number(schoolId), Number(teacherId)]
    );
    return rows[0] || null;
  }

  static async getMyLibraryOverview(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const teacherId = TeacherLibraryController.getTeacherId(req);

      const [member, noDues] = await Promise.all([
        TeacherLibraryController.getMyMemberRecord(scope.schoolId, teacherId),
        teacherId
          ? LibraryFineAuditReportModel.checkLibraryNoDues(scope.schoolId, {
              memberType: 'TEACHER',
              memberRefId: teacherId,
              scopedBranchId: scope.branchId,
            })
          : Promise.resolve(null),
      ]);

      let circulations = [];
      let reservations = [];
      let fines = [];

      if (member) {
        [circulations, reservations, fines] = await Promise.all([
          LibraryCirculationModel.getCirculations(scope.schoolId, {
            branchId: member.branch_id,
            memberId: member.id,
          }),
          LibraryCirculationModel.getReservations(scope.schoolId, {
            branchId: member.branch_id,
            memberId: member.id,
          }),
          LibraryFineAuditReportModel.getFines(scope.schoolId, {
            branchId: member.branch_id,
            memberId: member.id,
          }),
        ]);
      }

      const activeStatuses = new Set(['ISSUED', 'OVERDUE']);
      const activeCirculations = circulations.filter((c) => activeStatuses.has(c.loan_status));
      const historyCirculations = circulations.filter((c) => !activeStatuses.has(c.loan_status));

      return ApiResponse.success(res, 'Teacher library portal data loaded.', {
        member,
        circulations,
        activeCirculations,
        historyCirculations,
        reservations,
        fines,
        noDues,
      });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = TeacherLibraryController;
