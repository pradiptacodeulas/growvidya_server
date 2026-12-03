const ApiResponse = require('../utils/api.response');
const ParentModel = require('../models/parent.model');
const AcademicModel = require('../models/academic.model');
const AnnouncementModel = require('../models/announcement.model');
const { pool } = require('../config/db.config');

/**
 * Helper to check if an assignment deadline has passed
 * @param {string|Date} dueDateStr
 * @returns {boolean}
 */
const isAssignmentExpired = (dueDateStr) => {
  if (!dueDateStr) return false;
  const str = String(dueDateStr).trim();
  let deadline;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    // If only date is provided (YYYY-MM-DD), expires at 23:59:59.999 of that day
    deadline = new Date(`${str}T23:59:59.999`);
  } else {
    // Has time or ISO format (e.g. YYYY-MM-DD HH:mm:ss or YYYY-MM-DDTHH:mm:ss)
    deadline = new Date(str.replace(' ', 'T'));
  }
  return !isNaN(deadline.getTime()) && Date.now() > deadline.getTime();
};

const sanitizeStudentProfile = (student) => {
  if (!student) return null;
  const { password: _, passcode: __, otp: ___, otp_expires_at: ____, ...safeStudent } = student;
  return safeStudent;
};

const hasPaginationParams = (query = {}) =>
  query.page !== undefined || query.limit !== undefined;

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

const stripHtmlText = (html) =>
  String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const classifyAssignmentBucket = (item) => {
  const hasInProgress = Boolean(item.has_in_progress) || item.status === 'In Progress';
  const isAttempted =
    item.status === 'Attempted' || (item.attempt_id != null && !hasInProgress);
  const isExpired =
    item.status === 'Expired' || (Boolean(item.is_expired) && !isAttempted);
  if (isAttempted) return 'attempted';
  if (isExpired) return 'expired';
  return 'pending';
};

class StudentPortalController {
  static getStudentId(req) {
    return req.user?.studentId || req.user?.userId || req.user?.id;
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

  static getBranchId(req) {
    return req.branchId || req.user?.branchId || req.user?.branch_id || null;
  }

  /**
   * Get Student Dashboard Overview
   */
  static async getDashboard(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);
      const userBranchId = StudentPortalController.getBranchId(req);

      const student = await ParentModel.getChildFullProfile(studentId, schoolId);
      if (!student) {
        return ApiResponse.error(res, 'Student record not found.', null, 404);
      }

      const branchId = userBranchId || student.branch_id || null;
      const classId = student.class;
      const sectionId = student.section;

      // 1. Attendance Summary
      let attendancePercentage = 0;
      let presentDays = 0;
      let absentDays = 0;
      let lateDays = 0;
      let halfDays = 0;
      let totalDays = 0;
      try {
        const [attRows] = await pool.query(
          `SELECT attendance, COUNT(*) as cnt 
           FROM student_attendance 
           WHERE student_id = ? AND (school_id = ? OR ? IS NULL) AND status != 0 AND status != 4
           GROUP BY attendance`,
          [studentId, schoolId, schoolId]
        );
        let weightedPresent = 0;
        let total = 0;
        (attRows || []).forEach((r) => {
          const count = Number(r.cnt || 0);
          const val = String(r.attendance ?? '').toLowerCase();
          total += count;
          if (val === '1' || val === 'present' || val === 'p') {
            presentDays += count;
            weightedPresent += count;
          } else if (val === '0' || val === 'absent' || val === 'a') {
            absentDays += count;
          } else if (val === '2' || val === 'late' || val === 'l') {
            lateDays += count;
            weightedPresent += count * 0.5;
          } else if (val === '3' || val === 'halfday' || val === 'half_day' || val === 'hd') {
            halfDays += count;
            weightedPresent += count * 0.5;
          }
        });
        totalDays = total;
        if (total > 0) {
          attendancePercentage = Math.round((weightedPresent / total) * 100);
        }
      } catch (e) {
        console.error('Error fetching attendance summary for student:', e.message);
      }

      // 2. Timetable / Today's Classes
      let todayClasses = [];
      let weeklyClassesCount = 0;
      try {
        let routines = await ParentModel.getChildTimetable(studentId, schoolId, classId, sectionId);
        if ((!routines || routines.length === 0) && classId && sectionId) {
          routines = await ParentModel.getChildTimetable(studentId, schoolId, classId, null);
        }
        weeklyClassesCount = routines.length;

        const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        const now = new Date();
        const todayDayName = dayNames[now.getDay()].toLowerCase();
        const dayNum = now.getDay() === 0 ? 7 : now.getDay();

        todayClasses = routines.filter((r) => {
          const rDayName = String(r.day_name || '').toLowerCase().trim();
          const rDay = Number(r.day);
          return rDayName === todayDayName || rDay === dayNum;
        }).map((cls, idx) => ({
          ...cls,
          period: cls.period || cls.period_name || `P${idx + 1}`,
          start_time: cls.start_time ? String(cls.start_time).slice(0, 5) : '',
          end_time: cls.end_time ? String(cls.end_time).slice(0, 5) : '',
        }));
      } catch (e) {
        console.error('Error fetching today classes for student:', e.message);
      }

      // 3. Study Materials Count
      let materialsCount = 0;
      try {
        const materials = await ParentModel.getChildStudyMaterials(studentId, schoolId, classId);
        materialsCount = materials.length;
      } catch (e) {
        console.error('Error fetching study materials count:', e.message);
      }

      // 4. Recent Notices (Target-filtered for this student)
      let notices = [];
      try {
        const allNotices = await AnnouncementModel.getAllNotices(schoolId, branchId, true);
        const filteredNotices = (allNotices || []).filter((n) => {
          if (Number(n.status ?? 1) !== 1) return false;
          const type = n.target_type || 'all';

          if (type === 'class_section') {
            const roles = (n.target_roles || []).map((r) => String(r).toLowerCase());
            const isTargetedRole = roles.length === 0 || roles.includes('student');
            if (!isTargetedRole) return false;

            const noticeClasses = (n.target_classes || []).map(Number);
            const noticeSections = (n.target_sections || []).map(Number);

            if (noticeClasses.length > 0 && (!classId || !noticeClasses.includes(Number(classId)))) {
              return false;
            }
            if (noticeSections.length > 0 && (!sectionId || !noticeSections.includes(Number(sectionId)))) {
              return false;
            }
            return true;
          }

          if (type === 'specific_users') {
            return (n.target_user_ids || []).some((u) => {
              if (typeof u === 'object' && u !== null) {
                const uRole = String(u.role || '').toLowerCase();
                return Number(u.id) === Number(studentId) && (!uRole || uRole === 'student');
              }
              return false;
            });
          }

          const roles = (n.target_roles || []).map((r) => String(r).toLowerCase());
          const msgTo = (n.message_to || []).map((m) => String(m).toLowerCase());
          if (roles.length === 0 && msgTo.length === 0) return true;
          return (
            roles.includes('student') ||
            roles.includes('all') ||
            msgTo.includes('student') ||
            msgTo.includes('1') ||
            msgTo.includes('all')
          );
        });

        notices = filteredNotices.slice(0, 5);
      } catch (e) {
        console.error('Error fetching notices for student:', e.message);
      }

      // 5. Assignments Summary from MySQL assignments & student_assignment_attempts
      let totalAssignments = 0;
      let attemptedAssignments = 0;
      let pendingAssignments = 0;
      try {
        const stats = await AcademicModel.getStudentDashboardAssignmentStats(
          studentId,
          schoolId,
          branchId,
          classId,
          sectionId
        );
        totalAssignments = stats.totalAssignments;
        attemptedAssignments = stats.attemptedAssignments;
        pendingAssignments = stats.pendingAssignments;
      } catch (e) {
        console.error('Error fetching assignments stats:', e.message);
      }

      return ApiResponse.success(res, 'Student dashboard fetched successfully.', {
        student: sanitizeStudentProfile(student),
        metrics: {
          attendancePercentage,
          presentDays,
          absentDays,
          lateDays,
          halfDays,
          totalDays,
          weeklyClassesCount,
          todayClassesCount: todayClasses.length,
          materialsCount,
          totalAssignments,
          attemptedAssignments,
          pendingAssignments: pendingAssignments >= 0 ? pendingAssignments : 0,
        },
        todayClasses,
        notices,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Student Full Profile
   */
  static async getProfile(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);

      const student = await ParentModel.getChildFullProfile(studentId, schoolId);
      if (!student) {
        return ApiResponse.error(res, 'Student profile not found.', null, 404);
      }

      return ApiResponse.success(
        res,
        'Student profile fetched successfully.',
        sanitizeStudentProfile(student)
      );
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update Student Profile
   * Students may only update first_name, last_name, and profile picture.
   * Date of birth, gender, contact details, and school-managed fields are locked server-side.
   */
  static async updateProfile(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);

      const body = req.body || {};
      const allowedUpdates = {};
      if (body.first_name !== undefined) {
        allowedUpdates.first_name = String(body.first_name).trim();
      }
      if (body.last_name !== undefined) {
        allowedUpdates.last_name = String(body.last_name).trim();
      }
      if (body.picture !== undefined && body.picture) {
        allowedUpdates.picture = body.picture;
      }

      const updated = await ParentModel.updateChildProfile(
        studentId,
        schoolId,
        null,
        allowedUpdates
      );

      return ApiResponse.success(
        res,
        'Profile updated successfully.',
        sanitizeStudentProfile(updated)
      );
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Student Attendance (supports optional server-side pagination for Daily Log)
   */
  static async getAttendance(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);
      const { month, year } = req.query;

      const data = await ParentModel.getChildAttendance(studentId, schoolId, { month, year });
      if (hasPaginationParams(req.query)) {
        const paged = paginateList(data?.records || [], req.query);
        return ApiResponse.success(res, 'Student attendance fetched successfully.', {
          ...data,
          records: paged.items,
          pagination: paged.pagination,
        });
      }
      return ApiResponse.success(res, 'Student attendance fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Student Timetable / Routine
   */
  static async getTimetable(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);

      const student = await ParentModel.getChildFullProfile(studentId, schoolId);
      const classId = student ? student.class : null;
      const sectionId = student ? student.section : null;
      const branchId = student ? student.branch_id : null;

      let data = await ParentModel.getChildTimetable(studentId, schoolId, classId, sectionId);
      if ((!data || data.length === 0) && classId && sectionId) {
        data = await ParentModel.getChildTimetable(studentId, schoolId, classId, null);
      }

      const formatted = (data || []).map((cls, idx) => ({
        ...cls,
        period: cls.period || cls.period_name || `P${idx + 1}`,
        start_time: cls.start_time ? String(cls.start_time).slice(0, 5) : '',
        end_time: cls.end_time ? String(cls.end_time).slice(0, 5) : '',
      }));

      const AcademicModel = require('../models/academic.model');
      let rawDays = await AcademicModel.getDays(schoolId, branchId);
      let days = (rawDays || []).filter((d) => Number(d.status) === 1);
      if (days.length === 0 && branchId) {
        const schoolDays = await AcademicModel.getDays(schoolId, null);
        days = (schoolDays || []).filter((d) => Number(d.status) === 1);
      }

      return ApiResponse.success(res, 'Student timetable fetched successfully.', {
        routines: formatted,
        days,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Student Exam Results / Marksheet (supports optional server-side pagination)
   */
  static async getExamResults(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);

      const data = await ParentModel.getChildExamResults(studentId, schoolId);
      if (hasPaginationParams(req.query)) {
        const paged = paginateList(data || [], req.query);
        return ApiResponse.success(res, 'Student exam results fetched successfully.', {
          items: paged.items,
          pagination: paged.pagination,
        });
      }
      return ApiResponse.success(res, 'Student exam results fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Student Syllabus (supports server-side filtering & pagination)
   */
  static async getSyllabus(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);

      const student = await ParentModel.getChildFullProfile(studentId, schoolId);
      const classId = student ? (student.class || student.class_id || student.classId) : null;
      const branchId = student ? (student.branch_id || student.branchId || null) : null;

      if (hasPaginationParams(req.query)) {
        const allItems = await ParentModel.getChildSyllabus(studentId, schoolId, classId, branchId, {});
        const safeAll = Array.isArray(allItems) ? allItems : [];

        const subjectMap = new Map();
        safeAll.forEach((item) => {
          if (item.subject_name) {
            subjectMap.set(String(item.subject_id || item.subject_name), item.subject_name);
          }
        });
        const subjects = Array.from(subjectMap.entries()).map(([id, name]) => ({ id, name }));

        const q = String(req.query.search || '').trim().toLowerCase();
        const subjectFilter = String(req.query.subject_id || req.query.subjectId || '').trim();
        const statusFilter = String(req.query.status || '').trim();

        const filtered = safeAll.filter((item) => {
          if (q) {
            const subject = (item.subject_name || '').toLowerCase();
            const lesson = (item.lession || item.lesson || '').toLowerCase();
            const year = (item.academic_year_name || item.academic_year_code || '').toLowerCase();
            if (!subject.includes(q) && !lesson.includes(q) && !year.includes(q)) return false;
          }
          if (subjectFilter) {
            const matchId = String(item.subject_id) === subjectFilter;
            const matchName =
              String(item.subject_name || '').toLowerCase() === subjectFilter.toLowerCase();
            if (!matchId && !matchName) return false;
          }
          if (statusFilter && String(item.status) !== statusFilter) {
            return false;
          }
          return true;
        });

        const paged = paginateList(filtered, req.query);
        return ApiResponse.success(res, 'Student syllabus fetched successfully.', {
          items: paged.items,
          subjects,
          pagination: paged.pagination,
        });
      }

      const data = await ParentModel.getChildSyllabus(studentId, schoolId, classId, branchId, req.query);
      return ApiResponse.success(res, 'Student syllabus fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Single Student Syllabus Item by ID
   */
  static async getSyllabusById(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);
      const syllabusId = Number(req.params.id);

      if (!Number.isInteger(syllabusId) || syllabusId <= 0) {
        return ApiResponse.error(res, 'Invalid syllabus ID.', null, 400);
      }

      const student = await ParentModel.getChildFullProfile(studentId, schoolId);
      const classId = student ? (student.class || student.class_id || student.classId) : null;
      const branchId = student ? (student.branch_id || student.branchId || null) : null;

      const list = await ParentModel.getChildSyllabus(studentId, schoolId, classId, branchId, {});
      const matched = (Array.isArray(list) ? list : []).find(
        (item) => Number(item.id) === syllabusId
      );

      if (!matched) {
        return ApiResponse.error(res, 'Syllabus item not found for your class.', null, 404);
      }

      return ApiResponse.success(res, 'Student syllabus details fetched successfully.', matched);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Student Study Materials (supports server-side filtering & pagination)
   */
  static async getStudyMaterials(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);

      const student = await ParentModel.getChildFullProfile(studentId, schoolId);
      const classId = student ? student.class : null;

      const data = await ParentModel.getChildStudyMaterials(studentId, schoolId, classId);
      const safeAll = Array.isArray(data) ? data : [];

      if (hasPaginationParams(req.query)) {
        const subjectMap = new Map();
        safeAll.forEach((m) => {
          if (m.subject_name) {
            subjectMap.set(String(m.subject_id || m.subject_name), m.subject_name);
          }
        });
        const subjects = Array.from(subjectMap.entries()).map(([id, name]) => ({ id, name }));

        const q = String(req.query.search || '').trim().toLowerCase();
        const subjectFilter = String(req.query.subject_id || '').trim();
        const typeFilter = String(req.query.material_type_id || '').trim();

        const filtered = safeAll.filter((m) => {
          if (typeFilter && String(m.material_type_id) !== typeFilter) return false;
          if (subjectFilter) {
            const matchId = String(m.subject_id) === subjectFilter;
            const matchName =
              String(m.subject_name || '').toLowerCase() === subjectFilter.toLowerCase();
            if (!matchId && !matchName) return false;
          }
          if (q) {
            const haystack = [
              m.title,
              m.description,
              m.chapter,
              m.subject_name,
              m.material_type_name,
              m.attachment_original_name,
            ]
              .filter(Boolean)
              .join(' ')
              .toLowerCase();
            if (!haystack.includes(q)) return false;
          }
          return true;
        });

        const paged = paginateList(filtered, req.query);
        return ApiResponse.success(res, 'Student study materials fetched successfully.', {
          items: paged.items,
          subjects,
          pagination: paged.pagination,
        });
      }

      return ApiResponse.success(res, 'Student study materials fetched successfully.', safeAll);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Study Material Types
   */
  static async getMaterialTypes(req, res, next) {
    try {
      const schoolId = StudentPortalController.getSchoolId(req);
      const data = await AcademicModel.getMaterialTypes(schoolId);
      return ApiResponse.success(res, 'Material types fetched successfully.', data?.material_types || data || []);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Student Transport (fee/fare stripped — fees are parent-only)
   */
  static async getTransport(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);

      const data = await ParentModel.getChildTransport(studentId, schoolId);
      if (!data) {
        return ApiResponse.success(res, 'Student transport details fetched successfully.', null);
      }
      const { fare: _fare, monthly_fee: _monthlyFee, ...studentTransport } = data;
      return ApiResponse.success(res, 'Student transport details fetched successfully.', studentTransport);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Student Hostel (hostel fee stripped — fees are parent-only)
   */
  static async getHostel(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);

      const data = await ParentModel.getChildHostel(studentId, schoolId);
      if (!data) {
        return ApiResponse.success(res, 'Student hostel details fetched successfully.', null);
      }
      const { hostel_fee: _hostelFee, monthly_fee: _monthlyFee, cost_per_bed: _costPerBed, ...studentHostel } = data;
      return ApiResponse.success(res, 'Student hostel details fetched successfully.', studentHostel);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Student Assignments (supports server-side status/search filtering & pagination)
   */
  static async getAssignments(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);
      const userBranchId = StudentPortalController.getBranchId(req);

      const student = await ParentModel.getChildFullProfile(studentId, schoolId);
      const branchId = userBranchId || student?.branch_id || null;
      const classId = student ? student.class : null;
      const sectionId = student ? student.section : null;

      const evaluatedRows = await AcademicModel.getStudentAssignments(
        studentId,
        schoolId,
        branchId,
        classId,
        sectionId
      );
      const safeRows = Array.isArray(evaluatedRows) ? evaluatedRows : [];

      if (hasPaginationParams(req.query)) {
        const counts = { total: safeRows.length, pending: 0, attempted: 0, expired: 0 };
        safeRows.forEach((row) => {
          const bucket = classifyAssignmentBucket(row);
          if (bucket === 'attempted') counts.attempted += 1;
          else if (bucket === 'expired') counts.expired += 1;
          else counts.pending += 1;
        });

        const statusFilter = String(req.query.status || 'all').trim().toLowerCase();
        const q = String(req.query.search || '').trim().toLowerCase();

        const filtered = safeRows.filter((row) => {
          if (statusFilter && statusFilter !== 'all' && classifyAssignmentBucket(row) !== statusFilter) {
            return false;
          }
          if (q) {
            const title = (row.title || row.name || '').toLowerCase();
            const subject = (row.subject_name || row.subject || '').toLowerCase();
            if (!title.includes(q) && !subject.includes(q)) return false;
          }
          return true;
        });

        const paged = paginateList(filtered, req.query);
        return ApiResponse.success(res, 'Student assignments fetched successfully.', {
          items: paged.items,
          counts,
          pagination: paged.pagination,
        });
      }

      return ApiResponse.success(res, 'Student assignments fetched successfully.', safeRows);
    } catch (error) {
      console.error('Error in StudentPortalController.getAssignments:', error);
      next(error);
    }
  }

  /**
   * Get Single Assignment Details & Questions for Student Attempt
   */
  static async getAssignmentForAttempt(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);
      const assignmentId = req.params.id;

      const data = await AcademicModel.getStudentAssignmentForAttempt(assignmentId, studentId, schoolId);
      return ApiResponse.success(res, 'Assignment details fetched successfully.', data);
    } catch (error) {
      if (error.statusCode === 403 || error.statusCode === 404) {
        return ApiResponse.error(res, error.message, error.data || null, error.statusCode);
      }
      console.error('Error in getAssignmentForAttempt:', error);
      next(error);
    }
  }

  /**
   * Submit Assignment Attempt & Calculate Score
   */
  static async submitAssignmentAttempt(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);
      const assignmentId = req.params.id;
      const { answers, isAutoSubmit, is_auto_submit } = req.body || {};
      const userBranchId = req.user?.branch_id || req.user?.branchId || null;

      const result = await AcademicModel.submitStudentAssignmentAttempt(
        assignmentId,
        studentId,
        schoolId,
        {
          answers,
          isAutoSubmit: Boolean(isAutoSubmit || is_auto_submit),
        },
        userBranchId
      );

      return ApiResponse.success(res, 'Assignment submitted successfully!', result);
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 403 || error.statusCode === 404) {
        return ApiResponse.error(res, error.message, error.data || null, error.statusCode);
      }
      console.error('Error submitting assignment attempt:', error);
      next(error);
    }
  }

  /**
   * Get Student Assignment Results with Questions, Options & Student Answers
   */
  static async getAssignmentResult(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);
      const assignmentId = req.params.id;

      const result = await AcademicModel.getStudentAssignmentResult(assignmentId, studentId, schoolId);
      if (!result) {
        return ApiResponse.error(res, 'Assignment not found', null, 404);
      }

      return ApiResponse.success(res, 'Assignment result fetched successfully.', result);
    } catch (error) {
      console.error('Error fetching assignment result:', error);
      next(error);
    }
  }

  /**
   * Get Targeted School Notices for Student
   */
  static async getNotices(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);
      const userBranchId = StudentPortalController.getBranchId(req);

      const student = await ParentModel.getChildFullProfile(studentId, schoolId);
      if (!student) {
        return ApiResponse.error(res, 'Student profile not found.', null, 404);
      }

      const branchId = userBranchId || student.branch_id || null;
      const studentClass = student.class ? Number(student.class) : null;
      const studentSection = student.section ? Number(student.section) : null;

      const allNotices = await AnnouncementModel.getAllNotices(schoolId, branchId, true);

      const filtered = (allNotices || []).filter((n) => {
        if (Number(n.status ?? 1) !== 1) return false;
        const type = n.target_type || 'all';

        if (type === 'class_section') {
          const roles = (n.target_roles || []).map((r) => String(r).toLowerCase());
          const isTargetedRole = roles.length === 0 || roles.includes('student');
          if (!isTargetedRole) return false;

          const noticeClasses = (n.target_classes || []).map(Number);
          const noticeSections = (n.target_sections || []).map(Number);

          // If classes specified, must match student's class
          if (noticeClasses.length > 0 && (!studentClass || !noticeClasses.includes(studentClass))) {
            return false;
          }

          // If sections specified, must match student's section
          if (noticeSections.length > 0 && (!studentSection || !noticeSections.includes(studentSection))) {
            return false;
          }

          return true;
        }

        if (type === 'specific_users') {
          return (n.target_user_ids || []).some((u) => {
            if (typeof u === 'object' && u !== null) {
              const uRole = String(u.role || '').toLowerCase();
              return Number(u.id) === Number(studentId) && (!uRole || uRole === 'student');
            }
            return false;
          });
        }

        // Default: 'all' / School-Wide
        const roles = (n.target_roles || []).map((r) => String(r).toLowerCase());
        const msgTo = (n.message_to || []).map((m) => String(m).toLowerCase());
        if (roles.length === 0 && msgTo.length === 0) return true;
        return (
          roles.includes('student') ||
          roles.includes('all') ||
          msgTo.includes('student') ||
          msgTo.includes('1') ||
          msgTo.includes('all')
        );
      });

      if (hasPaginationParams(req.query)) {
        const q = String(req.query.search || '').trim().toLowerCase();
        const searched = q
          ? filtered.filter(
              (n) =>
                (n.title || '').toLowerCase().includes(q) ||
                stripHtmlText(n.message || '').toLowerCase().includes(q)
            )
          : filtered;
        const paged = paginateList(searched, req.query);
        return ApiResponse.success(res, 'Student notices fetched successfully.', {
          items: paged.items,
          pagination: paged.pagination,
        });
      }

      return ApiResponse.success(res, 'Student notices fetched successfully.', filtered);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get School Holidays for Student (scoped to student's campus + school-wide holidays)
   * Supports optional server-side pagination & filtering when page/limit query params are passed.
   */
  static async getHolidays(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);
      const userBranchId = StudentPortalController.getBranchId(req);

      const student = await ParentModel.getChildFullProfile(studentId, schoolId);
      const branchId = userBranchId || student?.branch_id || null;

      const holidays = await AnnouncementModel.getAllHolidays(schoolId, branchId);
      const activeHolidays = (holidays || []).filter((h) => Number(h.status ?? 1) === 1);

      if (!hasPaginationParams(req.query)) {
        return ApiResponse.success(res, 'Student holidays fetched successfully.', activeHolidays);
      }

      const now = new Date();
      const todayYmd = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
        now.getDate()
      ).padStart(2, '0')}`;

      const toYmd = (raw) => {
        if (!raw) return '';
        const str = String(raw).trim();
        const isoMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
        if (isoMatch) {
          return `${isoMatch[1]}-${String(isoMatch[2]).padStart(2, '0')}-${String(
            isoMatch[3]
          ).padStart(2, '0')}`;
        }
        const dt = new Date(str);
        if (!Number.isNaN(dt.getTime())) {
          return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(
            dt.getDate()
          ).padStart(2, '0')}`;
        }
        return '';
      };

      const yearSet = new Set();
      const enriched = activeHolidays.map((h) => {
        const startYmd = toYmd(h.from_ymd || h.from_date);
        const endYmdRaw = toYmd(h.to_ymd || h.to_date) || startYmd;
        const endYmd = startYmd && endYmdRaw && endYmdRaw < startYmd ? startYmd : endYmdRaw;

        if (startYmd) yearSet.add(Number(startYmd.slice(0, 4)));
        if (endYmd) yearSet.add(Number(endYmd.slice(0, 4)));

        let timelineStatus = 'completed';
        if (startYmd && endYmd) {
          if (todayYmd >= startYmd && todayYmd <= endYmd) {
            timelineStatus = 'ongoing';
          } else if (startYmd > todayYmd) {
            timelineStatus = 'upcoming';
          }
        }
        return { ...h, timeline_status: timelineStatus, _startYmd: startYmd, _endYmd: endYmd };
      });

      const years = Array.from(yearSet).sort((a, b) => b - a);
      const statusFilter = String(req.query.status || 'all').trim().toLowerCase();
      const yearFilter = String(req.query.year || '').trim();
      const searchQuery = String(req.query.search || '').trim().toLowerCase();

      const filtered = enriched.filter((h) => {
        if (statusFilter && statusFilter !== 'all' && h.timeline_status !== statusFilter) {
          return false;
        }
        if (yearFilter && yearFilter !== 'all') {
          const y = Number(yearFilter);
          const startYear = h._startYmd ? Number(h._startYmd.slice(0, 4)) : null;
          const endYear = h._endYmd ? Number(h._endYmd.slice(0, 4)) : null;
          if (startYear !== y && endYear !== y) return false;
        }
        if (searchQuery) {
          const title = String(h.title || '').toLowerCase();
          const details = stripHtmlText(h.details || '').toLowerCase();
          const campus = String(h.branch_name || 'all campuses').toLowerCase();
          if (
            !title.includes(searchQuery) &&
            !details.includes(searchQuery) &&
            !campus.includes(searchQuery)
          ) {
            return false;
          }
        }
        return true;
      });

      const cleanList = filtered.map(({ _startYmd, _endYmd, ...rest }) => rest);
      const { items, pagination } = paginateList(cleanList, req.query);

      return ApiResponse.success(res, 'Student holidays fetched successfully.', {
        items,
        years,
        pagination,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Single School Holiday Details by ID for Student
   */
  static async getHolidayById(req, res, next) {
    try {
      const studentId = StudentPortalController.getStudentId(req);
      const schoolId = StudentPortalController.getSchoolId(req);
      const userBranchId = StudentPortalController.getBranchId(req);
      const holidayId = Number(req.params.id);

      if (!holidayId || Number.isNaN(holidayId)) {
        return ApiResponse.error(res, 'Invalid holiday ID.', null, 400);
      }

      const student = await ParentModel.getChildFullProfile(studentId, schoolId);
      const branchId = userBranchId || student?.branch_id || null;

      const holiday = await AnnouncementModel.getHolidayById(holidayId, schoolId, branchId);
      if (!holiday || Number(holiday.status ?? 1) !== 1) {
        return ApiResponse.error(res, 'Holiday not found.', null, 404);
      }

      return ApiResponse.success(res, 'Holiday details fetched successfully.', holiday);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = StudentPortalController;

