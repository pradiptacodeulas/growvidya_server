const ReportModel = require('../models/report.model');
const ApiResponse = require('../utils/api.response');

class AdminReportController {
  /**
   * GET /api/v1/admin/reports/class-report/options
   * Returns available academic years, shifts, classes, and sections for report filtering
   */
  static async getClassReportOptions(req, res, next) {
    try {
      const schoolId = Number(req.user?.schoolId || req.user?.school_id);
      if (!schoolId) {
        return ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      }
      const rawBranch =
        req.branchId !== undefined
          ? req.branchId
          : (req.query.branch_id ||
            req.query.branchId ||
            req.user?.branchId ||
            req.user?.branch_id ||
            null);
      const branchId =
        rawBranch !== null && rawBranch !== undefined && rawBranch !== '' && String(rawBranch).toLowerCase() !== 'all'
          ? Number(rawBranch) || null
          : null;
      const options = await ReportModel.getFilterOptions(schoolId, branchId);
      return ApiResponse.success(res, 'Report filter options fetched successfully.', options);
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET/POST /api/v1/admin/reports/academic-report
   * Returns unified dynamically-filtered Academic Report students and summary metadata
   */
  static async getAcademicReport(req, res, next) {
    try {
      const schoolId = Number(req.user?.schoolId || req.user?.school_id);
      if (!schoolId) {
        return ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      }

      const paramsSrc = { ...req.query, ...req.body };

      const academicYearId = paramsSrc.academicYearId || paramsSrc.academic_year || '';
      const shiftId = paramsSrc.shiftId || paramsSrc.shift || '';
      const classId = paramsSrc.classId || paramsSrc.class || '';
      const sectionId = paramsSrc.sectionId || paramsSrc.section || '';
      const status = paramsSrc.status || '';
      const search = paramsSrc.search || '';

      const rawBranch =
        req.branchId !== undefined
          ? req.branchId
          : (paramsSrc.branch_id || paramsSrc.branchId || null);
      const branchId =
        rawBranch !== null &&
        rawBranch !== undefined &&
        rawBranch !== '' &&
        String(rawBranch).toLowerCase() !== 'all'
          ? Number(rawBranch) || null
          : null;

      const page = Math.max(1, parseInt(paramsSrc.page, 10) || 1);
      const limit = Math.min(5000, Math.max(1, parseInt(paramsSrc.limit, 10) || 10));
      const offset = (page - 1) * limit;

      const { students, total, summary } = await ReportModel.getAcademicReport(schoolId, {
        academicYearId,
        shiftId,
        classId,
        sectionId,
        status,
        search,
        branchId,
        limit,
        offset,
      });

      return ApiResponse.success(res, 'Academic report fetched successfully.', {
        students,
        summary,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET/POST /api/v1/admin/reports/attendance-report
   * Returns monthly attendance report matrix with P, L, A, H, F counts and day-by-day status
   */
  static async getAttendanceReport(req, res, next) {
    try {
      const schoolId = req.user.schoolId;
      const paramsSrc = { ...req.query, ...req.body };

      const type = paramsSrc.type || 'student';
      const academicYearId = paramsSrc.academicYearId || paramsSrc.academic_year || '';
      const shiftId = paramsSrc.shiftId || paramsSrc.shift || '';
      const classId = paramsSrc.classId || paramsSrc.class || '';
      const sectionId = paramsSrc.sectionId || paramsSrc.section || '';
      const month = paramsSrc.month || new Date().getMonth() + 1;
      const year = paramsSrc.year || new Date().getFullYear();
      const search = paramsSrc.search || '';
      const branchId = req.branchId || paramsSrc.branch_id || paramsSrc.branchId || null;
      const page = Number(paramsSrc.page) || 1;
      const limit = Number(paramsSrc.limit) || 10;
      const offset = (page - 1) * limit;

      const reportData = await ReportModel.getAttendanceReport(schoolId, {
        type,
        academicYearId,
        shiftId,
        classId,
        sectionId,
        month,
        year,
        search,
        branchId,
        limit,
        offset,
      });

      return ApiResponse.success(res, 'Attendance report fetched successfully.', {
        ...reportData,
        pagination: {
          total: reportData.total,
          page,
          limit,
          totalPages: Math.ceil(reportData.total / limit) || 1,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET/POST /api/v1/admin/reports/calendar-events
   * Returns school events, holidays, and exams for Calendar Report
   */
  static async getCalendarEvents(req, res, next) {
    try {
      const schoolId = req.user.schoolId;
      const paramsSrc = { ...req.query, ...req.body };

      const startDate = paramsSrc.startDate || paramsSrc.start || '';
      const endDate = paramsSrc.endDate || paramsSrc.end || '';
      const year = paramsSrc.year || '';
      const month = paramsSrc.month || '';
      const branchId = req.branchId || paramsSrc.branch_id || paramsSrc.branchId || null;

      const events = await ReportModel.getCalendarReportEvents(schoolId, {
        startDate,
        endDate,
        year,
        month,
        branchId,
      });

      return ApiResponse.success(res, 'Calendar events fetched successfully.', events);
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET/POST /api/v1/admin/reports/promotion-report
   * Returns Promoted (status = 3) and Graduated (status = 5) students
   * strictly filtered by logged-in user's schoolId and branchId, plus
   * academicYearId, classId, sectionId, and promotionStatus.
   */
  static async getPromotionReport(req, res, next) {
    try {
      const schoolId = Number(req.user?.schoolId || req.user?.school_id);
      if (!schoolId) {
        return ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      }

      const paramsSrc = { ...req.query, ...req.body };

      const academicYearId =
        paramsSrc.academicYearId ||
        paramsSrc.academic_year_id ||
        paramsSrc.academic_year ||
        paramsSrc.academicYear ||
        '';
      const classId = paramsSrc.classId || paramsSrc.class_id || paramsSrc.class || '';
      const sectionId = paramsSrc.sectionId || paramsSrc.section_id || paramsSrc.section || '';
      const promotionStatus =
        paramsSrc.promotionStatus !== undefined
          ? paramsSrc.promotionStatus
          : paramsSrc.promotion_status !== undefined
          ? paramsSrc.promotion_status
          : paramsSrc.status !== undefined
          ? paramsSrc.status
          : '';
      const search = paramsSrc.search || '';

      // Strictly respect authMiddleware-resolved branch context (non-superadmins are pinned to their branch)
      const rawBranch =
        req.branchId !== undefined
          ? req.branchId
          : (paramsSrc.branch_id || paramsSrc.branchId || req.user?.branchId || req.user?.branch_id || null);
      const branchId =
        rawBranch !== null && rawBranch !== undefined && rawBranch !== '' && String(rawBranch).toLowerCase() !== 'all'
          ? Number(rawBranch) || null
          : null;

      const page = Math.max(1, Number(paramsSrc.page) || 1);
      const limit = Math.min(500, Math.max(1, Number(paramsSrc.limit) || 10));
      const offset = (page - 1) * limit;

      const { students, total, summary } = await ReportModel.getPromotionReport(schoolId, {
        academicYearId,
        classId,
        sectionId,
        promotionStatus,
        search,
        branchId,
        limit,
        offset,
      });

      return ApiResponse.success(res, 'Promotion report fetched successfully.', {
        students,
        summary,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit) || 1,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET/POST /api/v1/admin/reports/fee-report
   * Returns Fee Collection, Invoices & Defaulters Report with summary KPIs
   */
  static async getFeeReport(req, res, next) {
    try {
      const schoolId = Number(req.user?.schoolId || req.user?.school_id);
      if (!schoolId) {
        return ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      }

      const paramsSrc = { ...req.query, ...req.body };
      const rawBranch =
        req.branchId !== undefined
          ? req.branchId
          : (paramsSrc.branch_id || paramsSrc.branchId || null);
      const branchId =
        rawBranch !== null && rawBranch !== undefined && rawBranch !== '' && String(rawBranch).toLowerCase() !== 'all'
          ? Number(rawBranch) || null
          : null;

      const page = Math.max(1, parseInt(paramsSrc.page, 10) || 1);
      const limit = Math.min(5000, Math.max(1, parseInt(paramsSrc.limit, 10) || 10));
      const offset = (page - 1) * limit;

      const result = await ReportModel.getFeeReport(schoolId, {
        view: paramsSrc.view || 'invoices',
        academicYearId: paramsSrc.academicYearId || paramsSrc.academic_year_id || '',
        classId: paramsSrc.classId || paramsSrc.class_id || '',
        sectionId: paramsSrc.sectionId || paramsSrc.section_id || '',
        status: paramsSrc.status || '',
        paymentMethod: paramsSrc.paymentMethod || paramsSrc.payment_method || '',
        fromDate: paramsSrc.fromDate || paramsSrc.from_date || '',
        toDate: paramsSrc.toDate || paramsSrc.to_date || '',
        search: paramsSrc.search || '',
        branchId,
        limit,
        offset,
      });

      return ApiResponse.success(res, 'Fee report fetched successfully.', {
        view: result.view,
        records: result.records,
        paymentMethods: result.paymentMethods,
        summary: result.summary,
        pagination: {
          total: result.total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(result.total / limit)),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/v1/admin/reports/exam-report/options
   * Returns dropdown options (academic years, exams, classes, sections) for Exam Report
   */
  static async getExamReportOptions(req, res, next) {
    try {
      const schoolId = Number(req.user?.schoolId || req.user?.school_id);
      if (!schoolId) {
        return ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      }

      const rawBranch =
        req.branchId !== undefined
          ? req.branchId
          : (req.query.branch_id || req.query.branchId || req.user?.branchId || req.user?.branch_id || null);
      const branchId =
        rawBranch !== null && rawBranch !== undefined && rawBranch !== '' && String(rawBranch).toLowerCase() !== 'all'
          ? Number(rawBranch) || null
          : null;

      const options = await ReportModel.getExamReportOptions(schoolId, branchId);
      return ApiResponse.success(res, 'Exam report filter options fetched successfully.', options);
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET/POST /api/v1/admin/reports/exam-report
   * Returns Exam Result & Analytics Report with summary KPIs
   */
  static async getExamReport(req, res, next) {
    try {
      const schoolId = Number(req.user?.schoolId || req.user?.school_id);
      if (!schoolId) {
        return ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      }

      const paramsSrc = { ...req.query, ...req.body };
      const rawBranch =
        req.branchId !== undefined
          ? req.branchId
          : (paramsSrc.branch_id || paramsSrc.branchId || null);
      const branchId =
        rawBranch !== null && rawBranch !== undefined && rawBranch !== '' && String(rawBranch).toLowerCase() !== 'all'
          ? Number(rawBranch) || null
          : null;

      const page = Math.max(1, parseInt(paramsSrc.page, 10) || 1);
      const limit = Math.min(5000, Math.max(1, parseInt(paramsSrc.limit, 10) || 10));
      const offset = (page - 1) * limit;

      const result = await ReportModel.getExamReport(schoolId, {
        academicYearId: paramsSrc.academicYearId || paramsSrc.academic_year_id || '',
        examId: paramsSrc.examId || paramsSrc.exam_id || '',
        classId: paramsSrc.classId || paramsSrc.class_id || '',
        sectionId: paramsSrc.sectionId || paramsSrc.section_id || '',
        resultStatus: paramsSrc.resultStatus ?? paramsSrc.result_status ?? '',
        search: paramsSrc.search || '',
        branchId,
        limit,
        offset,
      });

      return ApiResponse.success(res, 'Exam report fetched successfully.', {
        records: result.records,
        summary: result.summary,
        pagination: {
          total: result.total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(result.total / limit)),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET/POST /api/v1/admin/reports/payroll-report
   * Returns Payroll & Salary Payout Report with summary KPIs
   */
  static async getPayrollReport(req, res, next) {
    try {
      const schoolId = Number(req.user?.schoolId || req.user?.school_id);
      if (!schoolId) {
        return ApiResponse.error(res, 'School context required. Please log in again.', null, 401);
      }

      const paramsSrc = { ...req.query, ...req.body };
      const rawBranch =
        req.branchId !== undefined
          ? req.branchId
          : (paramsSrc.branch_id || paramsSrc.branchId || null);
      const branchId =
        rawBranch !== null && rawBranch !== undefined && rawBranch !== '' && String(rawBranch).toLowerCase() !== 'all'
          ? Number(rawBranch) || null
          : null;

      const page = Math.max(1, parseInt(paramsSrc.page, 10) || 1);
      const limit = Math.min(5000, Math.max(1, parseInt(paramsSrc.limit, 10) || 10));
      const offset = (page - 1) * limit;

      const result = await ReportModel.getPayrollReport(schoolId, {
        salaryMonth: paramsSrc.salaryMonth || paramsSrc.salary_month || '',
        fromDate: paramsSrc.fromDate || paramsSrc.from_date || '',
        toDate: paramsSrc.toDate || paramsSrc.to_date || '',
        userType: paramsSrc.userType ?? paramsSrc.user_type ?? '',
        paymentStatus: paramsSrc.paymentStatus ?? paramsSrc.payment_status ?? '',
        search: paramsSrc.search || '',
        branchId,
        limit,
        offset,
      });

      return ApiResponse.success(res, 'Payroll report fetched successfully.', {
        records: result.records,
        summary: result.summary,
        pagination: {
          total: result.total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(result.total / limit)),
        },
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = AdminReportController;
