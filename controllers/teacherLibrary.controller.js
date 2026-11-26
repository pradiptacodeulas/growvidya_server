const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');
const ApiResponse = require('../utils/api.response');
const LibraryCatalogModel = require('../models/libraryCatalog.model');
const LibraryCirculationModel = require('../models/libraryCirculation.model');
const LibraryFineAuditReportModel = require('../models/libraryFineAuditReport.model');

class TeacherLibraryController {
  static getTeacherId(req) {
    return Number(req.user?.teacherId || req.user?.userId || req.user?.id) || null;
  }

  static async getMyMemberRecord(schoolId, teacherId) {
    if (!teacherId) return null;
    const [rows] = await pool.query(
      `SELECT m.*, p.policy_name, p.max_books_allowed,
              p.loan_duration_days AS max_loan_days,
              p.max_renewals, p.max_active_reservations AS max_reservations
       FROM lib_members m
       INNER JOIN lib_member_policies p ON m.policy_id = p.id
       WHERE m.school_id = ? AND m.member_type = 'TEACHER' AND m.teacher_id = ? AND m.status != 4 LIMIT 1`,
      [Number(schoolId), Number(teacherId)]
    );
    return rows[0] || null;
  }

  static async getCatalogAndMyLibrary(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const teacherId = TeacherLibraryController.getTeacherId(req);
      const member = await TeacherLibraryController.getMyMemberRecord(scope.schoolId, teacherId);

      const [libraries, categories, books, noDues] = await Promise.all([
        LibraryCatalogModel.getLibraries(scope.schoolId, scope.branchId),
        LibraryCatalogModel.getCategories(scope.schoolId, scope.branchId),
        LibraryCatalogModel.getBooks(scope.schoolId, {
          branchId: scope.branchId,
          categoryId: req.query.category_id,
          search: req.query.search,
        }),
        LibraryFineAuditReportModel.checkLibraryNoDues(scope.schoolId, {
          memberType: 'TEACHER',
          memberRefId: teacherId,
        }),
      ]);

      let circulations = [];
      let reservations = [];
      let fines = [];

      if (member) {
        [circulations, reservations, fines] = await Promise.all([
          LibraryCirculationModel.getCirculations(scope.schoolId, { memberId: member.id }),
          LibraryCirculationModel.getReservations(scope.schoolId, { memberId: member.id }),
          LibraryFineAuditReportModel.getFines(scope.schoolId, { memberId: member.id }),
        ]);
      }

      return ApiResponse.success(res, 'Teacher library portal data loaded.', {
        member,
        libraries,
        categories,
        books,
        circulations,
        reservations,
        fines,
        noDues,
      });
    } catch (err) {
      next(err);
    }
  }

  static async selfRenewLoan(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const result = await LibraryCirculationModel.renewLoan(scope.schoolId, req.params.id, {
        renewedByUserId: null,
        isSelfRenewal: true,
        remarks: 'Teacher portal self-renewal',
      });
      return ApiResponse.success(res, 'Loan renewed successfully.', result);
    } catch (err) {
      next(err);
    }
  }

  static async createReservation(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const teacherId = TeacherLibraryController.getTeacherId(req);
      const member = await TeacherLibraryController.getMyMemberRecord(scope.schoolId, teacherId);
      if (!member) {
        return ApiResponse.error(
          res,
          'You do not have an active library membership card yet. Please contact the Librarian.',
          null,
          400
        );
      }
      const result = await LibraryCirculationModel.createReservation(scope.schoolId, {
        branch_id: member.branch_id,
        library_id: req.body.library_id,
        book_id: req.body.book_id,
        member_id: member.id,
        notes: req.body.notes,
      });
      return ApiResponse.success(res, 'Book reserved successfully.', result, 201);
    } catch (err) {
      next(err);
    }
  }
}

module.exports = TeacherLibraryController;
