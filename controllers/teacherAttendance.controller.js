const AttendanceModel = require('../models/attendance.model');
const ApiResponse = require('../utils/api.response');

class TeacherAttendanceController {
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

  static async getMetaOptions(req, res, next) {
    try {
      const schoolId = TeacherAttendanceController.getSchoolId(req);
      const teacherId = TeacherAttendanceController.getTeacherId(req);
      const rawBranch = req.branchId || req.user?.branch_id || req.query?.branch_id || req.query?.branchId || null;
      const branchId = (rawBranch && rawBranch !== 'all' && !isNaN(Number(rawBranch))) ? Number(rawBranch) : null;
      const options = await AttendanceModel.getMetaOptions(schoolId, teacherId, branchId);
      return ApiResponse.success(res, 'Teacher attendance options fetched successfully.', options);
    } catch (error) {
      next(error);
    }
  }

  static async getStudentAttendanceList(req, res, next) {
    try {
      const schoolId = TeacherAttendanceController.getSchoolId(req);
      const { class_id, section_id, academic_year, date, page = 1, limit = 10, search = '' } = req.query;
      const rawBranch = req.branchId || req.user?.branch_id || req.query?.branch_id || req.query?.branchId || null;
      const branchId = (rawBranch && rawBranch !== 'all' && !isNaN(Number(rawBranch))) ? Number(rawBranch) : null;

      const targetDate = date || new Date().toISOString().split('T')[0];
      const { students, total, page: curPage, limit: curLimit, totalPages } =
        await AttendanceModel.getStudentAttendanceList(schoolId, {
          class_id,
          section_id,
          academic_year,
          date: targetDate,
          branch_id: branchId,
          page: Number(page) || 1,
          limit: Number(limit) || 10,
          search: String(search || '').trim(),
        });

      return ApiResponse.success(res, 'Student attendance list fetched successfully.', {
        students,
        date: targetDate,
        pagination: {
          total,
          page: curPage,
          limit: curLimit,
          totalPages,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getStudentsForAttendance(req, res, next) {
    try {
      const schoolId = TeacherAttendanceController.getSchoolId(req);
      const { class_id, section_id, academic_year, date, page = 1, limit = 10, search = '' } = req.query;
      const rawBranch = req.branchId || req.user?.branch_id || req.query?.branch_id || req.query?.branchId || null;
      const branchId = (rawBranch && rawBranch !== 'all' && !isNaN(Number(rawBranch))) ? Number(rawBranch) : null;

      const targetDate = date || new Date().toISOString().split('T')[0];
      const { students, total, page: curPage, limit: curLimit, totalPages } =
        await AttendanceModel.getStudentsForAttendance(schoolId, {
          class_id,
          section_id,
          academic_year,
          date: targetDate,
          branch_id: branchId,
          page: Number(page) || 1,
          limit: Number(limit) || 10,
          search: String(search || '').trim(),
        });

      return ApiResponse.success(res, 'Student roster for attendance fetched successfully.', {
        students,
        date: targetDate,
        pagination: {
          total,
          page: curPage,
          limit: curLimit,
          totalPages,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async saveStudentAttendance(req, res, next) {
    try {
      const schoolId = TeacherAttendanceController.getSchoolId(req);
      const { attendanceDate, academic_year, attendanceRecords } = req.body;

      if (!attendanceDate) {
        return ApiResponse.error(res, 'Attendance date is required.', null, 400);
      }

      // Calculate today's date in local server date (YYYY-MM-DD)
      const now = new Date();
      const yyyy = now.getFullYear();
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dd = String(now.getDate()).padStart(2, '0');
      const todayStr = `${yyyy}-${mm}-${dd}`;

      const formattedAttendanceDate = String(attendanceDate).split('T')[0].trim();

      // Strictly block previous and future day attendance
      if (formattedAttendanceDate < todayStr) {
        return ApiResponse.error(
          res,
          `Previous student attendance cannot be modified. Only current date (${todayStr}) attendance can be updated.`,
          null,
          403
        );
      }

      if (formattedAttendanceDate > todayStr) {
        return ApiResponse.error(res, 'Future date attendance cannot be submitted.', null, 400);
      }

      if (!Array.isArray(attendanceRecords) || attendanceRecords.length === 0) {
        return ApiResponse.error(res, 'No student attendance records provided.', null, 400);
      }

      const rawBranch = req.branchId || req.user?.branch_id || req.body?.branch_id || null;
      const branchId = (rawBranch && rawBranch !== 'all' && !isNaN(Number(rawBranch))) ? Number(rawBranch) : null;

      await AttendanceModel.saveStudentAttendance(schoolId, {
        attendanceDate: formattedAttendanceDate,
        academic_year,
        attendanceRecords,
        branch_id: branchId,
      });

      return ApiResponse.success(res, 'Student attendance saved successfully.');
    } catch (error) {
      next(error);
    }
  }

  /**
   * Scan Student QR Code & Record Attendance (1st scan = Check-In, 2nd scan = Check-Out)
   */
  static async scanStudentAttendance(req, res, next) {
    try {
      const schoolId = TeacherAttendanceController.getSchoolId(req);
      const teacherId = TeacherAttendanceController.getTeacherId(req);
      const rawBranch = req.branchId || req.user?.branch_id || req.body?.branch_id || null;
      const branchId = (rawBranch && rawBranch !== 'all' && !isNaN(Number(rawBranch))) ? Number(rawBranch) : null;
      const { admission_number, notes, mode } = req.body;

      if (!admission_number || !String(admission_number).trim()) {
        return ApiResponse.error(res, 'Student admission number is required from the QR code.', null, 400);
      }

      const result = await AttendanceModel.markStudentAttendanceByQr(schoolId, {
        admission_number: String(admission_number).trim(),
        teacherId,
        branchId,
        notes,
        mode,
      });

      const studentLabel = `${result.student.full_name} (${result.student.admission_number})`;
      let message;
      switch (result.attendance.action) {
        case 'checked_out':
          message = `Checked out ${studentLabel} at ${result.attendance.time}.`;
          break;
        case 'already_checked_out':
          message = `${studentLabel} has already checked out today.`;
          break;
        case 'already_marked':
          message = `${studentLabel} was already marked Present today.`;
          break;
        case 'not_checked_in':
          message = `${studentLabel} has not checked in yet today.`;
          break;
        default:
          message = `Attendance marked Present for ${studentLabel} at ${result.attendance.time}.`;
          break;
      }

      return ApiResponse.success(res, message, result);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = TeacherAttendanceController;
