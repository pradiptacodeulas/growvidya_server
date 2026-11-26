const { pool } = require('../config/db.config');
const ApiResponse = require('../utils/api.response');
const StudentInventoryController = require('./studentInventory.controller');
const LibraryCatalogModel = require('../models/libraryCatalog.model');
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
      const member = await StudentLibraryController.getStudentMemberRecord(ctx.schoolId, ctx.studentId);

      const [libraries, categories, books, noDues] = await Promise.all([
        LibraryCatalogModel.getLibraries(ctx.schoolId, ctx.branchId),
        LibraryCatalogModel.getCategories(ctx.schoolId, ctx.branchId),
        LibraryCatalogModel.getBooks(ctx.schoolId, {
          branchId: ctx.branchId,
          categoryId: req.query.category_id,
          search: req.query.search,
        }),
        LibraryFineAuditReportModel.checkLibraryNoDues(ctx.schoolId, {
          memberType: 'STUDENT',
          memberRefId: ctx.studentId,
        }),
      ]);

      let circulations = [];
      let reservations = [];
      let fines = [];

      if (member) {
        [circulations, reservations, fines] = await Promise.all([
          LibraryCirculationModel.getCirculations(ctx.schoolId, { memberId: member.id }),
          LibraryCirculationModel.getReservations(ctx.schoolId, { memberId: member.id }),
          LibraryFineAuditReportModel.getFines(ctx.schoolId, { memberId: member.id }),
        ]);
      }

      return ApiResponse.success(res, 'Student library portal data loaded.', {
        studentId: ctx.studentId,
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
      const ctx = await StudentInventoryController.resolveStudentContext(req);
      const result = await LibraryCirculationModel.renewLoan(ctx.schoolId, req.params.id, {
        renewedByUserId: null,
        isSelfRenewal: true,
        remarks: 'Student/Parent portal self-renewal',
      });
      return ApiResponse.success(res, 'Loan renewed successfully.', result);
    } catch (err) {
      next(err);
    }
  }

  static async createReservation(req, res, next) {
    try {
      const ctx = await StudentInventoryController.resolveStudentContext(req);
      const member = await StudentLibraryController.getStudentMemberRecord(ctx.schoolId, ctx.studentId);
      if (!member) {
        return ApiResponse.error(
          res,
          'Student does not have an active library card yet. Please contact the school Librarian.',
          null,
          400
        );
      }
      const result = await LibraryCirculationModel.createReservation(ctx.schoolId, {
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

module.exports = StudentLibraryController;
