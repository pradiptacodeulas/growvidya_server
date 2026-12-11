const AttendanceModel = require('../models/attendance.model');
const ApiResponse = require('../utils/api.response');

class AdminAttendanceController {
  static async getMetaOptions(req, res, next) {
    try {
      const schoolId = req.user.schoolId;
      const teacherId =
        req.query.teacher_id ||
        req.query.teacherId ||
        (String(req.user?.roleName || '').toLowerCase().includes('teacher')
          ? req.user.teacherId || req.user.userId
          : null);
      const rawBranch = req.branchId || req.query.branch_id || req.query.branchId || null;
      const branchId = (rawBranch && rawBranch !== 'all' && !isNaN(Number(rawBranch))) ? Number(rawBranch) : null;
      const options = await AttendanceModel.getMetaOptions(schoolId, teacherId, branchId);
      return ApiResponse.success(res, 'Attendance options fetched successfully.', options);
    } catch (error) {
      next(error);
    }
  }

  /* =========================================================================
   * 1. STUDENT ATTENDANCE CONTROLLER ACTIONS
   * ========================================================================= */

  static async getStudentAttendanceList(req, res, next) {
    try {
      const schoolId = req.user.schoolId;
      const { class_id, section_id, academic_year, date, page = 1, limit = 10, search = '' } = req.query;
      const rawBranch = req.branchId || req.query.branch_id || req.query.branchId || null;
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
      const schoolId = req.user.schoolId;
      const { class_id, section_id, academic_year, date, page = 1, limit = 10, search = '' } = req.query;
      const rawBranch = req.branchId || req.query.branch_id || req.query.branchId || null;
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
      const schoolId = req.user.schoolId;
      const { attendanceDate, academic_year, attendanceRecords, branch_id } = req.body;
      const branchId = branch_id || req.branchId || null;

      if (!attendanceDate) {
        return ApiResponse.error(res, 'Attendance date is required.', null, 400);
      }

      const now = new Date();
      const yyyy = now.getFullYear();
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dd = String(now.getDate()).padStart(2, '0');
      const todayStr = `${yyyy}-${mm}-${dd}`;
      const formattedDate = String(attendanceDate).split('T')[0].trim();

      const roleStr = String(req.user?.roleName || req.user?.role || '').toLowerCase();
      const isAdmin = roleStr.includes('admin') || req.user?.role === 1 || req.user?.admin_type === 1 || Boolean(req.user?.isSuperAdmin);

      if (!isAdmin && formattedDate < todayStr) {
        return ApiResponse.error(
          res,
          `Previous student attendance cannot be modified. Only current date (${todayStr}) attendance can be updated.`,
          null,
          403
        );
      }

      const ninetyDaysAgo = new Date();
      ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
      const ninetyDaysAgoStr = ninetyDaysAgo.toISOString().split('T')[0];
      if (formattedDate < ninetyDaysAgoStr) {
        return ApiResponse.error(
          res,
          'Attendance records older than 90 days cannot be modified.',
          null,
          400
        );
      }

      if (formattedDate > todayStr) {
        return ApiResponse.error(res, 'Future date attendance cannot be submitted.', null, 400);
      }

      if (!Array.isArray(attendanceRecords) || attendanceRecords.length === 0) {
        return ApiResponse.error(res, 'No student attendance records provided.', null, 400);
      }

      await AttendanceModel.saveStudentAttendance(schoolId, {
        attendanceDate: formattedDate,
        academic_year,
        attendanceRecords,
        branch_id: branchId,
        marked_by: Number(req.user?.userId || req.user?.id) || null,
      });

      return ApiResponse.success(res, 'Student attendance submitted successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async scanStudentAttendance(req, res, next) {
    try {
      const schoolId = req.user.schoolId;
      const teacherId = req.user.userId || req.user.id;
      const branchId = req.branchId || req.body?.branch_id || null;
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

  /* =========================================================================
   * 2. TEACHER ATTENDANCE CONTROLLER ACTIONS
   * ========================================================================= */

  static async getTeacherAttendanceList(req, res, next) {
    try {
      const schoolId = req.user.schoolId;
      const { date, page = 1, limit = 10, search = '' } = req.query;
      const branchId = req.branchId || req.query.branch_id || null;

      const targetDate = date || new Date().toISOString().split('T')[0];
      const { teachers, total, page: curPage, limit: curLimit, totalPages } =
        await AttendanceModel.getTeacherAttendanceList(schoolId, {
          date: targetDate,
          branch_id: branchId,
          page: Number(page) || 1,
          limit: Number(limit) || 10,
          search: String(search || '').trim(),
        });

      return ApiResponse.success(res, 'Teacher attendance list fetched successfully.', {
        teachers,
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

  static async getTeachersForAttendance(req, res, next) {
    try {
      const schoolId = req.user.schoolId;
      const { date, page = 1, limit = 10, search = '' } = req.query;
      const branchId = req.branchId || req.query.branch_id || null;

      const targetDate = date || new Date().toISOString().split('T')[0];
      const { teachers, total, page: curPage, limit: curLimit, totalPages } =
        await AttendanceModel.getTeachersForAttendance(schoolId, {
          date: targetDate,
          branch_id: branchId,
          page: Number(page) || 1,
          limit: Number(limit) || 10,
          search: String(search || '').trim(),
        });

      return ApiResponse.success(res, 'Teacher roster for attendance fetched successfully.', {
        teachers,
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

  static async saveTeacherAttendance(req, res, next) {
    try {
      const schoolId = req.user.schoolId;
      const { attendanceDate, attendanceRecords, branch_id } = req.body;
      const branchId = branch_id || req.branchId || null;

      if (!attendanceDate) {
        return ApiResponse.error(res, 'Attendance date is required.', null, 400);
      }

      const now = new Date();
      const yyyy = now.getFullYear();
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dd = String(now.getDate()).padStart(2, '0');
      const todayStr = `${yyyy}-${mm}-${dd}`;
      const formattedDate = String(attendanceDate).split('T')[0].trim();

      const roleStr = String(req.user?.roleName || req.user?.role || '').toLowerCase();
      const isAdmin = roleStr.includes('admin') || req.user?.role === 1 || req.user?.admin_type === 1 || Boolean(req.user?.isSuperAdmin);

      if (!isAdmin && formattedDate < todayStr) {
        return ApiResponse.error(
          res,
          `Previous teacher attendance cannot be modified. Only current date (${todayStr}) attendance can be updated.`,
          null,
          403
        );
      }

      const ninetyDaysAgo = new Date();
      ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
      const ninetyDaysAgoStr = ninetyDaysAgo.toISOString().split('T')[0];
      if (formattedDate < ninetyDaysAgoStr) {
        return ApiResponse.error(
          res,
          'Attendance records older than 90 days cannot be modified.',
          null,
          400
        );
      }

      if (formattedDate > todayStr) {
        return ApiResponse.error(res, 'Future date attendance cannot be submitted.', null, 400);
      }

      if (!Array.isArray(attendanceRecords) || attendanceRecords.length === 0) {
        return ApiResponse.error(res, 'No teacher attendance records provided.', null, 400);
      }

      await AttendanceModel.saveTeacherAttendance(schoolId, {
        attendanceDate: formattedDate,
        attendanceRecords,
        branch_id: branchId,
        marked_by: Number(req.user?.userId || req.user?.id) || null,
      });

      return ApiResponse.success(res, 'Teacher attendance submitted successfully.');
    } catch (error) {
      next(error);
    }
  }

  /* =========================================================================
   * 3. STAFF ATTENDANCE CONTROLLER ACTIONS
   * ========================================================================= */

  static async getStaffAttendanceList(req, res, next) {
    try {
      const schoolId = req.user.schoolId;
      const { date, page = 1, limit = 10, search = '' } = req.query;
      const branchId = req.branchId || req.query.branch_id || null;

      const targetDate = date || new Date().toISOString().split('T')[0];
      const { staffs, total, page: curPage, limit: curLimit, totalPages } =
        await AttendanceModel.getStaffAttendanceList(schoolId, {
          date: targetDate,
          branch_id: branchId,
          page: Number(page) || 1,
          limit: Number(limit) || 10,
          search: String(search || '').trim(),
        });

      return ApiResponse.success(res, 'Staff attendance list fetched successfully.', {
        staffs,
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

  static async getStaffForAttendance(req, res, next) {
    try {
      const schoolId = req.user.schoolId;
      const { date, page = 1, limit = 10, search = '' } = req.query;
      const branchId = req.branchId || req.query.branch_id || null;

      const targetDate = date || new Date().toISOString().split('T')[0];
      const { staffs, total, page: curPage, limit: curLimit, totalPages } =
        await AttendanceModel.getStaffForAttendance(schoolId, {
          date: targetDate,
          branch_id: branchId,
          page: Number(page) || 1,
          limit: Number(limit) || 10,
          search: String(search || '').trim(),
        });

      return ApiResponse.success(res, 'Staff roster for attendance fetched successfully.', {
        staffs,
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

  static async saveStaffAttendance(req, res, next) {
    try {
      const schoolId = req.user.schoolId;
      const { attendanceDate, attendanceRecords, branch_id } = req.body;
      const branchId = branch_id || req.branchId || null;

      if (!attendanceDate) {
        return ApiResponse.error(res, 'Attendance date is required.', null, 400);
      }

      const now = new Date();
      const yyyy = now.getFullYear();
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dd = String(now.getDate()).padStart(2, '0');
      const todayStr = `${yyyy}-${mm}-${dd}`;
      const formattedDate = String(attendanceDate).split('T')[0].trim();

      const roleStr = String(req.user?.roleName || req.user?.role || '').toLowerCase();
      const isAdmin = roleStr.includes('admin') || req.user?.role === 1 || req.user?.admin_type === 1 || Boolean(req.user?.isSuperAdmin);

      if (!isAdmin && formattedDate < todayStr) {
        return ApiResponse.error(
          res,
          `Previous staff attendance cannot be modified. Only current date (${todayStr}) attendance can be updated.`,
          null,
          403
        );
      }

      const ninetyDaysAgo = new Date();
      ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
      const ninetyDaysAgoStr = ninetyDaysAgo.toISOString().split('T')[0];
      if (formattedDate < ninetyDaysAgoStr) {
        return ApiResponse.error(
          res,
          'Attendance records older than 90 days cannot be modified.',
          null,
          400
        );
      }

      if (formattedDate > todayStr) {
        return ApiResponse.error(res, 'Future date attendance cannot be submitted.', null, 400);
      }

      if (!Array.isArray(attendanceRecords) || attendanceRecords.length === 0) {
        return ApiResponse.error(res, 'No staff attendance records provided.', null, 400);
      }

      await AttendanceModel.saveStaffAttendance(schoolId, {
        attendanceDate: formattedDate,
        attendanceRecords,
        branch_id: branchId,
      });

      return ApiResponse.success(res, 'Staff attendance submitted successfully.');
    } catch (error) {
      next(error);
    }
  }

  /* =========================================================================
   * 4. ADMIN MANUAL CHECK-OUT ACTIONS
   * ========================================================================= */

  static async recordManualCheckOut(entityType, req, res, next) {
    try {
      const schoolId = req.user.schoolId;
      const markedBy = Number(req.user?.userId || req.user?.id) || null;
      const rawBranch = req.branchId || req.body?.branch_id || null;
      const branchId = rawBranch && rawBranch !== 'all' && !isNaN(Number(rawBranch)) ? Number(rawBranch) : null;

      const body = req.body || {};
      const entityId =
        entityType === 'teacher'
          ? body.teacher_id ?? body.entity_id ?? body.id
          : entityType === 'staff'
          ? body.user_id ?? body.staff_id ?? body.entity_id ?? body.id
          : body.student_id ?? body.entity_id ?? body.id;

      const date = body.date || body.attendanceDate || null;
      const checkOutTime = body.check_out_time ?? body.checkOutTime ?? null;
      const notes = body.notes ?? null;
      const allowOverwrite =
        body.allow_overwrite !== undefined
          ? Boolean(body.allow_overwrite)
          : body.allowOverwrite !== undefined
          ? Boolean(body.allowOverwrite)
          : true;
      const notifyParents =
        body.notify_parents !== undefined
          ? Boolean(body.notify_parents)
          : body.notifyParents !== undefined
          ? Boolean(body.notifyParents)
          : true;

      const result = await AttendanceModel.recordManualCheckOut(schoolId, {
        entityType,
        entityId,
        date,
        checkOutTime,
        markedBy,
        branchId,
        checkOutSource: 'admin',
        notes,
        allowOverwrite,
        notifyParents,
      });

      return ApiResponse.success(
        res,
        result.already_checked_out
          ? 'Student is already checked out for this date.'
          : 'Check-out time recorded successfully.',
        result
      );
    } catch (error) {
      next(error);
    }
  }

  static async recordStudentCheckOut(req, res, next) {
    return AdminAttendanceController.recordManualCheckOut('student', req, res, next);
  }

  static async recordStudentBulkCheckOut(req, res, next) {
    try {
      const schoolId = req.user.schoolId;
      const markedBy = Number(req.user?.userId || req.user?.id) || null;
      const rawBranch = req.branchId || req.body?.branch_id || req.body?.branchId || null;
      const branchId = rawBranch && rawBranch !== 'all' && !isNaN(Number(rawBranch)) ? Number(rawBranch) : null;

      const body = req.body || {};
      const studentIds = body.student_ids || body.studentIds || body.entity_ids || body.ids || [];
      const date = body.date || body.attendanceDate || null;
      const checkOutTime = body.check_out_time ?? body.checkOutTime ?? null;
      const notes = body.notes ?? null;
      const allowOverwrite = Boolean(body.allow_overwrite ?? body.allowOverwrite ?? false);
      const notifyParents =
        body.notify_parents !== undefined
          ? Boolean(body.notify_parents)
          : body.notifyParents !== undefined
          ? Boolean(body.notifyParents)
          : true;

      const result = await AttendanceModel.recordBulkManualCheckOut(schoolId, {
        entityType: 'student',
        studentIds,
        date,
        checkOutTime,
        markedBy,
        branchId,
        checkOutSource: 'admin',
        notes,
        allowOverwrite,
        notifyParents,
      });

      const msg =
        result.summary.checked_out > 0
          ? `Check-out recorded for ${result.summary.checked_out} student(s).`
          : 'No eligible students were checked out.';
      return ApiResponse.success(res, msg, result);
    } catch (error) {
      next(error);
    }
  }

  static async recordTeacherCheckOut(req, res, next) {
    return AdminAttendanceController.recordManualCheckOut('teacher', req, res, next);
  }

  static async recordStaffCheckOut(req, res, next) {
    return AdminAttendanceController.recordManualCheckOut('staff', req, res, next);
  }
}

module.exports = AdminAttendanceController;
