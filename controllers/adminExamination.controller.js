const { pool } = require('../config/db.config');
const AdminExaminationModel = require('../models/adminExamination.model');
const ApiResponse = require('../utils/api.response');
const DataScope = require('../utils/dataScope.util');
const { toBase64DataUri } = require('../utils/pdfAsset.util');

class AdminExaminationController {
  // =========================================================
  // 1. GRADE SETTINGS
  // =========================================================

  static async getAllGrades(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { status } = req.query;
      const grades = await AdminExaminationModel.getAllGrades(schoolId, status, branchId);
      return ApiResponse.success(res, 'Grade settings retrieved successfully.', { grades });
    } catch (error) {
      next(error);
    }
  }

  static async getGradeById(req, res, next) {
    try {
      const { id } = req.params;
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const grade = await AdminExaminationModel.getGradeById(id, schoolId, branchId);
      if (!grade) {
        return ApiResponse.error(res, 'Grade setting not found.', null, 404);
      }
      return ApiResponse.success(res, 'Grade setting retrieved successfully.', { grade });
    } catch (error) {
      next(error);
    }
  }

  static async createGrade(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const branchId = await scope.resolveBranchForCreate(req.body?.branch_id ?? req.body?.branchId);
      const { grade_name, min_percentage, max_percentage, status } = req.body;

      if (!grade_name || grade_name.trim() === '') {
        return ApiResponse.error(res, 'Grade name is required.', null, 400);
      }
      if (min_percentage === undefined || max_percentage === undefined) {
        return ApiResponse.error(res, 'Min and Max percentage are required.', null, 400);
      }

      const gradeId = await AdminExaminationModel.createGrade({
        schoolId: scope.schoolId,
        branchId,
        gradeName: grade_name.trim(),
        minPercentage: parseInt(min_percentage, 10),
        maxPercentage: parseInt(max_percentage, 10),
        status: status !== undefined ? parseInt(status, 10) : 1,
      });

      return ApiResponse.success(res, 'Grade setting created successfully.', { gradeId }, 201);
    } catch (error) {
      next(error);
    }
  }

  static async updateGrade(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const { id } = req.params;
      const { grade_name, min_percentage, max_percentage, status, branch_id, branchId: bodyBranchCamel } = req.body;

      const existing = await AdminExaminationModel.getGradeById(id, scope.schoolId, scope.branchId);
      if (!existing) {
        return ApiResponse.error(res, 'Grade setting not found.', null, 404);
      }

      let newBranchId = undefined;
      if (scope.isSuperAdmin) {
        const rawNewBranch = branch_id !== undefined ? branch_id : bodyBranchCamel;
        if (rawNewBranch !== undefined && rawNewBranch !== null && rawNewBranch !== '') {
          newBranchId = await scope.resolveBranchForCreate(rawNewBranch);
        }
      }

      const updated = await AdminExaminationModel.updateGrade(id, {
        gradeName: grade_name ? grade_name.trim() : undefined,
        minPercentage: min_percentage !== undefined ? parseInt(min_percentage, 10) : undefined,
        maxPercentage: max_percentage !== undefined ? parseInt(max_percentage, 10) : undefined,
        status: status !== undefined ? parseInt(status, 10) : undefined,
        branchId: newBranchId,
        scopeBranchId: scope.branchId,
        schoolId: scope.schoolId,
      });
      if (!updated) {
        return ApiResponse.error(res, 'Grade setting not found.', null, 404);
      }

      return ApiResponse.success(res, 'Grade setting updated successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async deleteGrade(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const existing = await AdminExaminationModel.getGradeById(id, schoolId, branchId);
      if (!existing) {
        return ApiResponse.error(res, 'Grade setting not found.', null, 404);
      }

      const deleted = await AdminExaminationModel.deleteGrade(id, schoolId, branchId);
      if (!deleted) {
        return ApiResponse.error(res, 'Grade setting not found.', null, 404);
      }
      return ApiResponse.success(res, 'Grade setting deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  // =========================================================
  // 2. EXAM MASTER
  // =========================================================

  static async getAllExams(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const academic_year = req.query.academic_year || req.query.academic_year_id || req.query.academicYear;
      const { status } = req.query;
      const exams = await AdminExaminationModel.getAllExams(schoolId, academic_year, status, branchId);
      return ApiResponse.success(res, 'Exams retrieved successfully.', { exams });
    } catch (error) {
      next(error);
    }
  }

  static async getExamById(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const exam = await AdminExaminationModel.getExamById(id, schoolId, branchId);
      if (!exam) {
        return ApiResponse.error(res, 'Exam not found.', null, 404);
      }
      return ApiResponse.success(res, 'Exam details retrieved successfully.', { exam });
    } catch (error) {
      next(error);
    }
  }

  static async createExam(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const branchId = await scope.resolveBranchForCreate(req.body?.branch_id ?? req.body?.branchId);
      const { exam_name, academic_year, status } = req.body;

      if (!exam_name || exam_name.trim() === '') {
        return ApiResponse.error(res, 'Exam name is required.', null, 400);
      }

      const examId = await AdminExaminationModel.createExam({
        schoolId: scope.schoolId,
        branchId,
        academicYear: academic_year ? parseInt(academic_year, 10) : undefined,
        examName: exam_name.trim(),
        status: status !== undefined ? parseInt(status, 10) : 1,
      });

      return ApiResponse.success(res, 'Exam created successfully.', { examId }, 201);
    } catch (error) {
      next(error);
    }
  }

  static async updateExam(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const { exam_name, academic_year, status } = req.body;

      const existing = await AdminExaminationModel.getExamById(id, schoolId, branchId);
      if (!existing) {
        return ApiResponse.error(res, 'Exam not found.', null, 404);
      }

      await AdminExaminationModel.updateExam(id, {
        examName: exam_name ? exam_name.trim() : undefined,
        academicYear: academic_year !== undefined ? parseInt(academic_year, 10) : undefined,
        status: status !== undefined ? parseInt(status, 10) : undefined,
        schoolId,
        branchId,
      });

      return ApiResponse.success(res, 'Exam updated successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async deleteExam(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const existing = await AdminExaminationModel.getExamById(id, schoolId, branchId);
      if (!existing) {
        return ApiResponse.error(res, 'Exam not found.', null, 404);
      }

      await AdminExaminationModel.deleteExam(id, schoolId, branchId);
      return ApiResponse.success(res, 'Exam deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  // =========================================================
  // 3. EXAM TYPES
  // =========================================================

  static async getAllExamTypes(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { exam_id, status } = req.query;
      const examTypes = await AdminExaminationModel.getAllExamTypes(schoolId, exam_id, status, branchId);
      return ApiResponse.success(res, 'Exam types retrieved successfully.', { examTypes });
    } catch (error) {
      next(error);
    }
  }

  static async getExamTypeById(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const examType = await AdminExaminationModel.getExamTypeById(id, schoolId, branchId);
      if (!examType) {
        return ApiResponse.error(res, 'Exam type not found.', null, 404);
      }
      return ApiResponse.success(res, 'Exam type retrieved successfully.', { examType });
    } catch (error) {
      next(error);
    }
  }

  static async createExamType(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const branchId = await scope.resolveBranchForCreate(req.body?.branch_id ?? req.body?.branchId);
      const { exam_id, academic_year, exam_type, sort_order, status, items } = req.body;

      if (Array.isArray(items) && items.length > 0) {
        const createdIds = [];
        for (const item of items) {
          if (item.exam_type && item.exam_type.trim()) {
            const id = await AdminExaminationModel.createExamType({
              schoolId: scope.schoolId,
              branchId,
              academicYear: academic_year ? parseInt(academic_year, 10) : undefined,
              examId: exam_id ? parseInt(exam_id, 10) : undefined,
              examType: item.exam_type.trim(),
              sortOrder: item.sort_order ? parseInt(item.sort_order, 10) : 1,
              status: item.status !== undefined ? parseInt(item.status, 10) : 1,
            });
            createdIds.push(id);
          }
        }
        return ApiResponse.success(res, 'Exam types created successfully.', { createdIds }, 201);
      }

      if (!exam_type || exam_type.trim() === '') {
        return ApiResponse.error(res, 'Exam type name is required.', null, 400);
      }

      const examTypeId = await AdminExaminationModel.createExamType({
        schoolId: scope.schoolId,
        branchId,
        academicYear: academic_year ? parseInt(academic_year, 10) : undefined,
        examId: exam_id ? parseInt(exam_id, 10) : undefined,
        examType: exam_type.trim(),
        sortOrder: sort_order ? parseInt(sort_order, 10) : 1,
        status: status !== undefined ? parseInt(status, 10) : 1,
      });

      return ApiResponse.success(res, 'Exam type created successfully.', { examTypeId }, 201);
    } catch (error) {
      next(error);
    }
  }

  static async updateExamType(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const { exam_id, academic_year, exam_type, sort_order, status } = req.body;

      const updated = await AdminExaminationModel.updateExamType(id, {
        examId: exam_id !== undefined ? parseInt(exam_id, 10) : undefined,
        academicYear: academic_year !== undefined ? parseInt(academic_year, 10) : undefined,
        examType: exam_type ? exam_type.trim() : undefined,
        sortOrder: sort_order !== undefined ? parseInt(sort_order, 10) : undefined,
        status: status !== undefined ? parseInt(status, 10) : undefined,
        schoolId,
        branchId,
      });
      if (!updated) {
        return ApiResponse.error(res, 'Exam type not found.', null, 404);
      }

      return ApiResponse.success(res, 'Exam type updated successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async deleteExamType(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const deleted = await AdminExaminationModel.deleteExamType(id, schoolId, branchId);
      if (!deleted) {
        return ApiResponse.error(res, 'Exam type not found.', null, 404);
      }
      return ApiResponse.success(res, 'Exam type deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  // =========================================================
  // 4. EXAM SUBJECTS & MARKS CONFIGURATION
  // =========================================================

  static async getExamSubjectsList(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { exam_id, class_id } = req.query;

      const examSubjects = await AdminExaminationModel.getExamSubjectsList(
        schoolId,
        exam_id ? parseInt(exam_id, 10) : undefined,
        class_id ? parseInt(class_id, 10) : undefined,
        branchId
      );

      let config = {};
      if (exam_id && class_id) {
        config = await AdminExaminationModel.getExamSubjectConfig({
          schoolId,
          branchId,
          examId: parseInt(exam_id, 10),
          classId: parseInt(class_id, 10),
          configuredOnly: true,
        });
      }

      return ApiResponse.success(res, 'Exam subjects retrieved successfully.', {
        examSubjects,
        ...config,
      });
    } catch (error) {
      next(error);
    }
  }

  static async getExamSubjectConfig(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { exam_id, class_id, configured_only } = req.query;

      if (!exam_id || !class_id) {
        return ApiResponse.error(res, 'Exam ID and Class ID are required.', null, 400);
      }

      const isConfiguredOnly =
        configured_only === 'true' || configured_only === '1' || configured_only === true;

      const isTeacher = req.user?.roleName === 'Teacher' || req.user?.portalType === 'TeacherPortal';
      const teacherId = isTeacher ? req.user?.teacherId : null;

      const config = await AdminExaminationModel.getExamSubjectConfig({
        schoolId,
        branchId,
        examId: parseInt(exam_id, 10),
        classId: parseInt(class_id, 10),
        configuredOnly: isConfiguredOnly,
        teacherId: teacherId ? parseInt(teacherId, 10) : null,
      });

      return ApiResponse.success(res, 'Exam subject config retrieved successfully.', config);
    } catch (error) {
      next(error);
    }
  }

  static async saveExamSubjectConfig(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const rawBodyBranch = DataScope.parseBranchId(req.body?.branch_id ?? req.body?.branchId);
      const branchId = scope.isSuperAdmin
        ? (rawBodyBranch || scope.branchId ? await scope.resolveBranchForCreate(rawBodyBranch || scope.branchId) : null)
        : scope.branchId;
      const { exam_id, class_id, items } = req.body;

      if (!exam_id || !class_id) {
        return ApiResponse.error(res, 'Exam ID and Class ID are required.', null, 400);
      }

      if (!Array.isArray(items) || items.length === 0) {
        return ApiResponse.error(res, 'At least one subject mark configuration is required.', null, 400);
      }

      // Filter and validate items (must have positive mark and valid identifiers)
      const validItems = [];
      for (const it of items) {
        const isChecked = it.isCheck === 1 || it.is_check === 1 || it.isCheck === true || it.is_check === true;
        const markVal = parseInt(it.mark, 10);
        const subId = parseInt(it.subjectId || it.subject_id, 10);
        const typeId = parseInt(it.examTypeId || it.exam_type_id, 10);

        if (isChecked) {
          if (!subId || !typeId || isNaN(markVal) || markVal <= 0) {
            return ApiResponse.error(
              res,
              'All selected subjects must have valid marks greater than 0.',
              null,
              400
            );
          }
          validItems.push({
            subjectId: subId,
            examTypeId: typeId,
            isCheck: 1,
            mark: markVal,
          });
        }
      }

      if (validItems.length === 0) {
        return ApiResponse.error(
          res,
          'Please configure marks (greater than 0) for at least one subject.',
          null,
          400
        );
      }

      const lockStatus = await AdminExaminationModel.isExamPatternLocked({
        schoolId,
        branchId,
        examId: parseInt(exam_id, 10),
        classId: parseInt(class_id, 10),
      });

      if (lockStatus.isLocked) {
        return ApiResponse.error(
          res,
          `This exam pattern is locked and cannot be modified: ${lockStatus.lockReason}`,
          null,
          400
        );
      }

      const examSubjectId = await AdminExaminationModel.saveExamSubjectConfig({
        schoolId,
        branchId,
        examId: parseInt(exam_id, 10),
        classId: parseInt(class_id, 10),
        items: validItems,
      });

      return ApiResponse.success(res, 'Exam subject marks configured successfully.', { examSubjectId });
    } catch (error) {
      next(error);
    }
  }

  static async deleteExamSubject(req, res, next) {
    try {
      const { id } = req.params;
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const deleted = await AdminExaminationModel.deleteExamSubject(id, schoolId, branchId);
      if (!deleted) {
        return ApiResponse.error(res, 'Exam subject configuration not found.', null, 404);
      }
      return ApiResponse.success(res, 'Exam subject configuration deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  // =========================================================
  // 5. EXAM SCHEDULES
  // =========================================================

  static async getExamSchedules(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { exam_id, class_id, subject_id, assigned_only, assignedOnly } = req.query;
      const academic_year_id = req.query.academic_year_id || req.query.academic_year || req.query.academicYear;

      const isTeacher = req.user?.roleName === 'Teacher' || req.user?.portalType === 'TeacherPortal';
      const teacherId = isTeacher ? (req.user?.teacherId || req.user?.id) : undefined;
      const shouldFilterAssigned = Boolean(
        assigned_only === '1' || assigned_only === 'true' || assignedOnly === '1' || assignedOnly === 'true'
      );

      const schedules = await AdminExaminationModel.getExamSchedules({
        schoolId,
        examId: exam_id ? parseInt(exam_id, 10) : undefined,
        classId: class_id ? parseInt(class_id, 10) : undefined,
        subjectId: subject_id ? parseInt(subject_id, 10) : undefined,
        academicYearId: academic_year_id ? parseInt(academic_year_id, 10) : undefined,
        teacherId,
        assignedOnly: shouldFilterAssigned,
        branchId,
      });

      return ApiResponse.success(res, 'Exam schedules retrieved successfully.', {
        schedules,
        isTeacherUser: isTeacher,
      });
    } catch (error) {
      next(error);
    }
  }

  static async getExamScheduleById(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const schedule = await AdminExaminationModel.getExamScheduleById(id, schoolId, branchId);
      if (!schedule) {
        return ApiResponse.error(res, 'Exam schedule not found.', null, 404);
      }
      return ApiResponse.success(res, 'Exam schedule retrieved successfully.', { schedule });
    } catch (error) {
      next(error);
    }
  }

  static async createExamSchedule(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = await scope.resolveBranchForCreate(req.body?.branch_id ?? req.body?.branchId);
      const { exam_id, class_id, subject_id, date, start_time, end_time, academic_year_id, status, items } = req.body;

      const effectiveAyId = academic_year_id
        ? parseInt(academic_year_id, 10)
        : await AdminExaminationModel.getCurrentAcademicYearId(schoolId, exam_id, branchId);

      if (Array.isArray(items) && items.length > 0) {
        if (exam_id && class_id) {
          // Verify exam subjects & marks are configured before creating schedule
          let configCheckSql = `SELECT esm.id 
             FROM exam_subject_master esm
             JOIN exam_subject_marks esm_marks ON esm_marks.exam_subject_id = esm.id
             WHERE esm.school_id = ? AND esm.exam_id = ? AND esm.class_id = ? AND esm.status = 1 AND esm_marks.status != 4`;
          const configParams = [schoolId, parseInt(exam_id, 10), parseInt(class_id, 10)];
          if (branchId) {
            configCheckSql += ` AND esm.branch_id = ?`;
            configParams.push(Number(branchId));
          }
          configCheckSql += ` LIMIT 1`;
          const [configured] = await pool.query(configCheckSql, configParams);

          if (!configured || configured.length === 0) {
            return ApiResponse.error(
              res,
              'Exam subjects and marks must be configured for this exam and class before creating an exam schedule.',
              null,
              400
            );
          }

          // Delete existing schedules for this exam and class before re-inserting
          let delQuery = `DELETE FROM exam_schedule WHERE school_id = ? AND exam_id = ? AND class_id = ?`;
          const delParams = [schoolId, parseInt(exam_id, 10), parseInt(class_id, 10)];
          if (branchId) {
            delQuery += ` AND branch_id = ?`;
            delParams.push(Number(branchId));
          }
          await pool.query(delQuery, delParams);
        }

        const createdIds = [];
        for (const item of items) {
          if (item.subject_id && item.date) {
            const id = await AdminExaminationModel.createExamSchedule({
              schoolId,
              branchId,
              academicYearId: effectiveAyId,
              examId: parseInt(exam_id, 10),
              classId: parseInt(class_id, 10),
              subjectId: parseInt(item.subject_id, 10),
              date: item.date.trim(),
              startTime: item.start_time ? item.start_time.trim() : '',
              endTime: item.end_time ? item.end_time.trim() : '',
              status: item.status !== undefined ? parseInt(item.status, 10) : 1,
            });
            createdIds.push(id);
          }
        }
        return ApiResponse.success(res, 'Exam schedules saved successfully.', { createdIds }, 201);
      }

      if (!exam_id || !class_id || !subject_id || !date) {
        return ApiResponse.error(res, 'Exam, Class, Subject and Date are required.', null, 400);
      }

      const scheduleId = await AdminExaminationModel.createExamSchedule({
        schoolId,
        branchId,
        academicYearId: effectiveAyId,
        examId: parseInt(exam_id, 10),
        classId: parseInt(class_id, 10),
        subjectId: parseInt(subject_id, 10),
        date: date.trim(),
        startTime: start_time ? start_time.trim() : '',
        endTime: end_time ? end_time.trim() : '',
        status: status !== undefined ? parseInt(status, 10) : 1,
      });

      return ApiResponse.success(res, 'Exam schedule created successfully.', { scheduleId }, 201);
    } catch (error) {
      next(error);
    }
  }

  static async updateExamSchedule(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const { exam_id, class_id, subject_id, date, start_time, end_time, academic_year_id, status } = req.body;

      const updated = await AdminExaminationModel.updateExamSchedule(id, {
        examId: exam_id !== undefined ? parseInt(exam_id, 10) : undefined,
        classId: class_id !== undefined ? parseInt(class_id, 10) : undefined,
        subjectId: subject_id !== undefined ? parseInt(subject_id, 10) : undefined,
        date: date !== undefined ? date.trim() : undefined,
        startTime: start_time !== undefined ? start_time.trim() : undefined,
        endTime: end_time !== undefined ? end_time.trim() : undefined,
        academicYearId: academic_year_id !== undefined ? parseInt(academic_year_id, 10) : undefined,
        status: status !== undefined ? parseInt(status, 10) : undefined,
        schoolId,
        branchId,
      });
      if (!updated) {
        return ApiResponse.error(res, 'Exam schedule not found.', null, 404);
      }

      return ApiResponse.success(res, 'Exam schedule updated successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async deleteExamSchedule(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const deleted = await AdminExaminationModel.deleteExamSchedule(id, schoolId, branchId);
      if (!deleted) {
        return ApiResponse.error(res, 'Exam schedule not found.', null, 404);
      }
      return ApiResponse.success(res, 'Exam schedule deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  // =========================================================
  // 5. EXAM ATTENDANCE
  // =========================================================

  static async getStudentsForExamAttendance(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { exam_id, class_id, section_id, subject_id, exam_schedule_id, academic_year_id, roster, page, limit, search } = req.query;

      if (!exam_id || !class_id) {
        return ApiResponse.error(res, 'Exam ID and Class ID are required.', null, 400);
      }

      const isTeacher = req.user?.roleName === 'Teacher' || req.user?.portalType === 'TeacherPortal';
      const teacherId = isTeacher ? (req.user?.teacherId || req.user?.id) : undefined;

      const result = await AdminExaminationModel.getStudentsForExamAttendance({
        schoolId,
        examId: parseInt(exam_id, 10),
        classId: parseInt(class_id, 10),
        sectionId: section_id ? parseInt(section_id, 10) : undefined,
        subjectId: subject_id ? parseInt(subject_id, 10) : undefined,
        examScheduleId: exam_schedule_id ? parseInt(exam_schedule_id, 10) : undefined,
        academicYearId: academic_year_id ? parseInt(academic_year_id, 10) : undefined,
        roster: roster === 'true' || roster === '1' || roster === true,
        page: page !== undefined ? (Number(page) || 1) : 1,
        limit: limit !== undefined ? (Number(limit) || 10) : 10,
        search: typeof search === 'string' ? search.trim() : undefined,
        teacherId,
        branchId,
      });

      return ApiResponse.success(res, 'Students for exam attendance retrieved.', {
        students: result.students,
        subjects: result.subjects,
        rawAttendance: result.rawAttendance,
        hasAttendance: result.hasAttendance,
        isLocked: result.isLocked !== undefined ? result.isLocked : false,
        hasSchedule: result.hasSchedule !== undefined ? result.hasSchedule : true,
        examSchedule: result.examSchedule || null,
        message: result.message || null,
        isSubjectEditable: result.isSubjectEditable !== undefined ? result.isSubjectEditable : true,
        isTeacherUser: isTeacher,
        total: result.total !== undefined ? result.total : (result.students ? result.students.length : 0),
        page: result.page !== undefined ? result.page : (Number(page) || 1),
        limit: result.limit !== undefined ? result.limit : (Number(limit) || 10),
        totalPages: result.totalPages !== undefined ? result.totalPages : 1,
      });
    } catch (error) {
      next(error);
    }
  }

  static async saveExamAttendanceBatch(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const rawBodyBranch = DataScope.parseBranchId(req.body?.branch_id ?? req.body?.branchId);
      const branchId = scope.isSuperAdmin
        ? (rawBodyBranch || scope.branchId ? await scope.resolveBranchForCreate(rawBodyBranch || scope.branchId) : null)
        : scope.branchId;
      const userRole = req.user.roleName || req.user.role || '';
      const { exam_id, class_id, section_id, subject_id, exam_schedule_id, schedule_id, academic_year_id, records } = req.body;

      if (!exam_id || !class_id || !Array.isArray(records)) {
        return ApiResponse.error(res, 'Exam, Class, and Attendance records are required.', null, 400);
      }

      const isTeacher = req.user?.roleName === 'Teacher' || req.user?.portalType === 'TeacherPortal';
      if (isTeacher) {
        const teacherId = req.user?.teacherId || req.user?.id;
        if (!teacherId) {
          return ApiResponse.error(res, 'Teacher identification not found in session.', null, 403);
        }

        const assignedSubjectIds = await AdminExaminationModel.getTeacherAssignedSubjectIds({
          schoolId,
          branchId,
          teacherId,
          classId: parseInt(class_id, 10),
        });

        if (!assignedSubjectIds.includes(parseInt(subject_id, 10))) {
          return ApiResponse.error(
            res,
            'You are not authorized to mark attendance for this subject. You can only mark attendance for your assigned subject(s).',
            null,
            403
          );
        }
      }

      const scheduleIdVal = exam_schedule_id || schedule_id;

      await AdminExaminationModel.saveExamAttendanceBatch({
        schoolId,
        branchId,
        academicYearId: academic_year_id ? parseInt(academic_year_id, 10) : undefined,
        examId: parseInt(exam_id, 10),
        classId: parseInt(class_id, 10),
        sectionId: section_id ? parseInt(section_id, 10) : undefined,
        subjectId: subject_id ? parseInt(subject_id, 10) : undefined,
        examScheduleId: scheduleIdVal ? parseInt(scheduleIdVal, 10) : undefined,
        records,
        userRole,
        isTeacher,
        isAdminOrSchool: !isTeacher || req.user?.portalType === 'AdminPortal' || req.user?.adminType === 1 || req.user?.adminType === 2,
      });

      return ApiResponse.success(res, 'Exam attendance saved successfully.');
    } catch (error) {
      next(error);
    }
  }

  // =========================================================
  // 6. EXAM RESULTS & MARKS
  // =========================================================

  static async getExamResultsList(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { exam_id, class_id, section_id, academic_year_id } = req.query;

      const data = await AdminExaminationModel.getExamResultsList({
        schoolId,
        examId: exam_id ? parseInt(exam_id, 10) : undefined,
        classId: class_id ? parseInt(class_id, 10) : undefined,
        sectionId: section_id ? parseInt(section_id, 10) : undefined,
        academicYearId: academic_year_id ? parseInt(academic_year_id, 10) : undefined,
        branchId,
      });

      return ApiResponse.success(res, 'Exam results list retrieved.', data);
    } catch (error) {
      next(error);
    }
  }

  static async getStudentMarksheet(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const studentId = req.params.studentId || req.query.student_id || req.query.studentId;
      const examId = req.query.exam_id || req.query.examId;

      if (!examId || !studentId) {
        return ApiResponse.error(res, 'Both exam_id and student_id are required.', null, 400);
      }

      const marksheet = await AdminExaminationModel.getStudentMarksheet({
        studentId: parseInt(studentId, 10),
        examId: parseInt(examId, 10),
        schoolId,
        branchId,
      });

      if (!marksheet) {
        return ApiResponse.error(res, 'Marksheet not found for student and exam.', null, 404);
      }

      return ApiResponse.success(res, 'Student marksheet retrieved successfully.', marksheet);
    } catch (error) {
      next(error);
    }
  }

  static async saveStudentMarksBatch(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const rawBodyBranch = DataScope.parseBranchId(req.body?.branch_id ?? req.body?.branchId);
      const branchId = scope.isSuperAdmin
        ? (rawBodyBranch || scope.branchId ? await scope.resolveBranchForCreate(rawBodyBranch || scope.branchId) : null)
        : scope.branchId;
      const {
        exam_id,
        examId,
        class_id,
        classId,
        academic_year_id,
        academicYearId,
        student_id,
        studentId,
        student_marks,
        items,
      } = req.body;

      const finalExamId = parseInt(exam_id || examId, 10);
      const finalClassId = parseInt(class_id || classId, 10);
      const finalYearId = academic_year_id || academicYearId ? parseInt(academic_year_id || academicYearId, 10) : undefined;

      const isTeacher = req.user?.roleName === 'Teacher' || req.user?.portalType === 'TeacherPortal';
      let assignedSubjectIds = null;

      if (isTeacher) {
        const teacherId = req.user?.teacherId;
        if (!teacherId) {
          return ApiResponse.error(res, 'Teacher identification not found in session.', null, 403);
        }

        let assignSql = `SELECT subject_id FROM teacher_class_assign 
           WHERE school_id = ? AND teacher_id = ? AND class_id = ? AND status = 1`;
        const assignParams = [schoolId, teacherId, finalClassId];
        if (branchId) {
          assignSql += ` AND branch_id = ?`;
          assignParams.push(Number(branchId));
        }
        const [assignRows] = await pool.query(assignSql, assignParams);
        assignedSubjectIds = assignRows.map((r) => r.subject_id);

        if (assignedSubjectIds.length === 0) {
          return ApiResponse.error(
            res,
            'You are not assigned as a teacher for any subject in this class.',
            null,
            403
          );
        }
      }

      let marksList = [];

      if (Array.isArray(student_marks)) {
        marksList = student_marks;
      } else if (Array.isArray(items) && (student_id || studentId)) {
        marksList = [
          {
            studentId: parseInt(student_id || studentId, 10),
            marksPerSubject: items.map((it) => ({
              subjectId: it.subject_id || it.subjectId,
              examTypeId: it.exam_type_id || it.examTypeId,
              marks: it.marks,
              gradeId: it.grade_id || it.gradeId,
            })),
          },
        ];
      } else {
        return ApiResponse.error(res, 'Marks items or student_marks array is required.', null, 400);
      }

      // If teacher, filter marksPerSubject so only assigned subject marks are submitted
      if (isTeacher && assignedSubjectIds) {
        marksList = marksList
          .map((st) => ({
            ...st,
            marksPerSubject: (st.marksPerSubject || []).filter((sm) =>
              assignedSubjectIds.includes(parseInt(sm.subjectId || sm.subject_id, 10))
            ),
          }))
          .filter((st) => st.marksPerSubject && st.marksPerSubject.length > 0);

        if (marksList.length === 0) {
          return ApiResponse.error(
            res,
            'You are only authorized to enter or update marks for your assigned subject(s).',
            null,
            403
          );
        }
      }

      let finalBranchId = branchId ? Number(branchId) : null;
      if (!finalBranchId) {
        const [eRows] = await pool.query(
          `SELECT branch_id FROM exam_master WHERE id = ? AND school_id = ? LIMIT 1`,
          [finalExamId, schoolId]
        );
        finalBranchId = eRows[0]?.branch_id ? Number(eRows[0].branch_id) : null;
      } else {
        const [eCheck] = await pool.query(
          `SELECT id FROM exam_master WHERE id = ? AND school_id = ? AND branch_id = ? AND (status != 4 OR status IS NULL) LIMIT 1`,
          [finalExamId, schoolId, finalBranchId]
        );
        if (!eCheck || eCheck.length === 0) {
          return ApiResponse.error(res, 'Exam not found in the active campus branch.', null, 404);
        }
      }

      // Fetch exam types involved in this submission to identify Theory types
      const allExamTypeIds = [
        ...new Set(
          marksList.flatMap((st) =>
            (st.marksPerSubject || []).map((sm) => parseInt(sm.examTypeId || sm.exam_type_id, 10)).filter(Boolean)
          )
        ),
      ];

      let theoryTypeIdSet = new Set();
      if (allExamTypeIds.length > 0) {
        let typeSql = `SELECT id, exam_type FROM exam_type_master WHERE id IN (?) AND school_id = ?`;
        const typeParams = [allExamTypeIds, schoolId];
        if (finalBranchId) {
          typeSql += ` AND branch_id = ?`;
          typeParams.push(finalBranchId);
        }
        const [typeRows] = await pool.query(typeSql, typeParams);
        theoryTypeIdSet = new Set(
          typeRows
            .filter((r) => /theory|written/i.test(r.exam_type || ''))
            .map((r) => r.id)
        );
      }

      // Universal validation (applies to both Admin and Teacher):
      // 1. Attendance MUST be recorded for each subject prior to entering marks.
      // 2. If student is absent, theory marks cannot be entered (> 0), but practical/assessment marks CAN be entered.
      for (const st of marksList) {
        const sId = st.studentId;
        const subjectIds = [
          ...new Set((st.marksPerSubject || []).map((sm) => parseInt(sm.subjectId || sm.subject_id, 10))),
        ];

        if (subjectIds.length > 0) {
          let attSql = `SELECT subject_id, attendance_status 
             FROM exam_attendance 
             WHERE school_id = ? AND exam_id = ? AND student_id = ? AND subject_id IN (?) AND status != 4`;
          const attParams = [schoolId, finalExamId, sId, subjectIds];
          if (finalBranchId) {
            attSql += ` AND branch_id = ?`;
            attParams.push(finalBranchId);
          }
          attSql += ` ORDER BY id DESC`;
          const [attRecords] = await pool.query(attSql, attParams);

          const attendanceBySubject = new Map();
          for (const r of attRecords) {
            if (!attendanceBySubject.has(r.subject_id)) {
              attendanceBySubject.set(r.subject_id, Number(r.attendance_status));
            }
          }

          // 1. Check if attendance was recorded at all for each subject
          const unrecordedSubjects = subjectIds.filter((subId) => !attendanceBySubject.has(subId));
          if (unrecordedSubjects.length > 0) {
            let unrecSql = `SELECT subject_name FROM subject_master WHERE id IN (?) AND school_id = ?`;
            const unrecParams = [unrecordedSubjects, schoolId];
            if (finalBranchId) {
              unrecSql += ` AND branch_id = ?`;
              unrecParams.push(finalBranchId);
            }
            const [unrecRows] = await pool.query(unrecSql, unrecParams);
            const unrecNames = unrecRows.map((r) => r.subject_name).join(', ') || 'the selected subject(s)';
            return ApiResponse.error(
              res,
              `Cannot enter marks: Exam attendance has not been recorded for ${unrecNames}. Please record attendance first.`,
              null,
              400
            );
          }

          // 2. If student is absent, block entering positive theory marks (while allowing practical/assessment)
          const absentTheorySubjectIds = [];
          for (const sm of st.marksPerSubject || []) {
            const subId = parseInt(sm.subjectId || sm.subject_id, 10);
            const etId = parseInt(sm.examTypeId || sm.exam_type_id, 10);
            const attStatus = attendanceBySubject.get(subId);
            const isAbsent = attStatus === 0 || attStatus === 2;
            const isTheory = allExamTypeIds.length > 0 ? theoryTypeIdSet.has(etId) : true;
            const markVal = parseFloat(sm.marks) || 0;

            if (isAbsent && isTheory && markVal > 0) {
              absentTheorySubjectIds.push(subId);
            }
          }

          if (absentTheorySubjectIds.length > 0) {
            let absSql = `SELECT subject_name FROM subject_master WHERE id IN (?) AND school_id = ?`;
            const absParams = [[...new Set(absentTheorySubjectIds)], schoolId];
            if (finalBranchId) {
              absSql += ` AND branch_id = ?`;
              absParams.push(finalBranchId);
            }
            const [absRows] = await pool.query(absSql, absParams);
            const absNames = absRows.map((r) => r.subject_name).join(', ') || 'the selected subject(s)';
            return ApiResponse.error(
              res,
              `Cannot enter theory marks: The student is marked absent in exam attendance for ${absNames}.`,
              null,
              400
            );
          }
        }
      }

      await AdminExaminationModel.saveStudentMarksBatch({
        schoolId,
        branchId: finalBranchId,
        academicYearId: finalYearId,
        examId: finalExamId,
        classId: finalClassId,
        studentMarksList: marksList,
      });

      return ApiResponse.success(res, 'Student marks saved and grades computed successfully.');
    } catch (error) {
      if (error && error.statusCode === 400) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  static async updateExamResultStatus(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const resultId = parseInt(req.params.id, 10);
      const rawStatus = req.body?.result_status ?? req.body?.resultStatus ?? 0;

      if (!resultId) {
        return ApiResponse.error(res, 'Valid exam result ID is required.', null, 400);
      }

      const numericStatus = Number(rawStatus);
      if (![0, 1, 2].includes(numericStatus)) {
        return ApiResponse.error(
          res,
          'Invalid result status code. Allowed values are 0 (Pending), 1 (Pass), or 2 (Fail).',
          null,
          400
        );
      }

      const updated = await AdminExaminationModel.updateExamResultStatus({
        resultId,
        resultStatus: numericStatus,
        schoolId,
        branchId,
      });

      if (!updated) {
        return ApiResponse.error(res, 'Exam result record not found.', null, 404);
      }

      return ApiResponse.success(res, 'Student result status updated successfully.', {
        id: resultId,
        result_status: numericStatus,
      });
    } catch (error) {
      if (error && error.statusCode === 400) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  // =========================================================
  // 7. A4 PORTRAIT MARKSHEET & PAGINATED STUDENTS
  // =========================================================

  static async getMarksheetStudents(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const {
        academicYearId,
        academic_year_id,
        classId,
        class_id,
        sectionId,
        section_id,
        search,
        page = 1,
        limit = 10,
      } = { ...req.query, ...req.body };

      const finalYearId = academicYearId || academic_year_id ? parseInt(academicYearId || academic_year_id, 10) : null;
      const finalClassId = classId || class_id ? parseInt(classId || class_id, 10) : null;
      const finalSectionId = sectionId || section_id ? parseInt(sectionId || section_id, 10) : null;

      const result = await AdminExaminationModel.getMarksheetStudentsPaginated({
        schoolId,
        academicYearId: finalYearId,
        classId: finalClassId,
        sectionId: finalSectionId,
        search,
        page,
        limit,
        branchId,
      });

      return ApiResponse.success(res, 'Marksheet student list retrieved successfully.', result);
    } catch (error) {
      next(error);
    }
  }

  static async generateMarksheets(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const {
        academicYearId,
        academic_year_id,
        classId,
        class_id,
        studentIds,
        student_ids,
      } = req.body || {};

      const finalYearId =
        academicYearId || academic_year_id
          ? parseInt(academicYearId || academic_year_id, 10)
          : null;
      const finalClassId = classId || class_id ? parseInt(classId || class_id, 10) : null;
      const ids = Array.isArray(studentIds)
        ? studentIds
        : Array.isArray(student_ids)
        ? student_ids
        : [];

      if (!finalClassId) {
        return ApiResponse.error(res, 'Class selection is required.', null, 400);
      }
      if (ids.length === 0) {
        return ApiResponse.error(
          res,
          'Please select at least one student with a Pass status to generate marksheets.',
          null,
          400
        );
      }

      const result = await AdminExaminationModel.generateMarksheetsForStudents({
        schoolId,
        branchId,
        academicYearId: finalYearId,
        classId: finalClassId,
        studentIds: ids,
      });

      return ApiResponse.success(
        res,
        `Marksheet generated successfully for ${result.generatedCount} student(s).`,
        result
      );
    } catch (error) {
      if (error && error.statusCode === 400) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  static async downloadMarksheetPdf(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const params = { ...req.query, ...req.body, ...req.params };
      const {
        studentId,
        student_id,
        studentIds,
        classId,
        class_id,
        sectionId,
        section_id,
        academicYearId,
        academic_year_id,
      } = params;

      let parsedStudentIds = [];
      const singleId = studentId || student_id;
      if (singleId) {
        parsedStudentIds = [parseInt(singleId, 10)];
      } else if (Array.isArray(studentIds)) {
        parsedStudentIds = studentIds.map((id) => parseInt(id, 10)).filter(Boolean);
      } else if (typeof studentIds === 'string' && studentIds.trim()) {
        parsedStudentIds = studentIds.split(',').map((id) => parseInt(id.trim(), 10)).filter(Boolean);
      }

      const finalClassId = classId || class_id ? parseInt(classId || class_id, 10) : null;
      const finalSectionId = sectionId || section_id ? parseInt(sectionId || section_id, 10) : null;
      const finalYearId = academicYearId || academic_year_id ? parseInt(academicYearId || academic_year_id, 10) : null;

      const marksheetData = await AdminExaminationModel.getMarksheetDataForPdf({
        schoolId,
        studentIds: parsedStudentIds,
        classId: finalClassId,
        sectionId: finalSectionId,
        academicYearId: finalYearId,
        branchId,
      });

      if (!marksheetData || marksheetData.length === 0) {
        return ApiResponse.error(
          res,
          'Marksheet is not available. Only students flagged as Pass are eligible for a marksheet.',
          null,
          404
        );
      }

      const enriched = await Promise.all(
        marksheetData.map(async (item) => {
          const schoolLogoPath = item.school?.school_logo || item.school_logo || '';
          const studentPhotoPath = item.student?.picture || item.student?.photo || '';
          const [schoolLogoUri, studentPhotoUri] = await Promise.all([
            toBase64DataUri(schoolLogoPath, schoolId),
            toBase64DataUri(studentPhotoPath, schoolId),
          ]);
          return {
            ...item,
            school_logo_data_uri: schoolLogoUri,
            student_photo_data_uri: studentPhotoUri,
          };
        })
      );
      return ApiResponse.success(res, 'Marksheet data retrieved successfully', enriched);
    } catch (error) {
      console.error('Marksheet PDF generation error:', error);
      next(error);
    }
  }

  // =========================================================
  // 8. ADMIT CARD STUDENTS, RECORD HISTORY & A4 PORTRAIT PDF GENERATION
  // =========================================================

  static async getAdmitCardStudents(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const academicYearId =
        req.query.academicYearId || req.query.academic_year_id || req.query.academic_year || null;
      const examId = req.query.examId || req.query.exam_id || null;
      const classId = req.query.classId || req.query.class_id || null;
      const sectionId = req.query.sectionId || req.query.section_id || null;
      const search = req.query.search || '';
      const page = req.query.page || 1;
      const limit = req.query.limit || 10;

      const result = await AdminExaminationModel.getAdmitCardStudentsPaginated({
        schoolId,
        academicYearId: academicYearId ? parseInt(academicYearId, 10) : null,
        examId: examId ? parseInt(examId, 10) : null,
        classId: classId ? parseInt(classId, 10) : null,
        sectionId: sectionId ? parseInt(sectionId, 10) : null,
        search,
        page,
        limit,
        branchId,
      });

      return ApiResponse.success(res, 'Admit card students retrieved successfully.', result);
    } catch (error) {
      next(error);
    }
  }

  static async getAdmitCardHistory(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const academicYearId =
        req.query.academicYearId || req.query.academic_year_id || req.query.academic_year || null;
      const examId = req.query.examId || req.query.exam_id || null;
      const classId = req.query.classId || req.query.class_id || null;
      const sectionId = req.query.sectionId || req.query.section_id || null;
      const search = req.query.search || '';
      const page = req.query.page || 1;
      const limit = req.query.limit || 10;

      const result = await AdminExaminationModel.getAdmitCardHistoryPaginated({
        schoolId,
        academicYearId:
          academicYearId && String(academicYearId).toLowerCase() !== 'all'
            ? parseInt(academicYearId, 10)
            : null,
        examId: examId ? parseInt(examId, 10) : null,
        classId: classId ? parseInt(classId, 10) : null,
        sectionId: sectionId ? parseInt(sectionId, 10) : null,
        search,
        page,
        limit,
        branchId,
      });

      return ApiResponse.success(res, 'Admit card record history retrieved successfully.', result);
    } catch (error) {
      next(error);
    }
  }

  static async downloadAdmitCardPdf(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const userId = req.user?.id || req.user?.userId || null;
      const params = { ...req.query, ...req.body, ...req.params };
      const {
        studentId,
        student_id,
        studentIds,
        classId,
        class_id,
        sectionId,
        section_id,
        academicYearId,
        academic_year_id,
        examId,
        exam_id,
      } = params;

      let parsedStudentIds = [];
      const singleId = studentId || student_id;
      if (singleId) {
        parsedStudentIds = [parseInt(singleId, 10)];
      } else if (Array.isArray(studentIds)) {
        parsedStudentIds = studentIds.map((id) => parseInt(id, 10)).filter(Boolean);
      } else if (typeof studentIds === 'string' && studentIds.trim()) {
        parsedStudentIds = studentIds.split(',').map((id) => parseInt(id.trim(), 10)).filter(Boolean);
      }

      const finalClassId = classId || class_id ? parseInt(classId || class_id, 10) : null;
      const finalSectionId = sectionId || section_id ? parseInt(sectionId || section_id, 10) : null;
      const finalYearId = academicYearId || academic_year_id ? parseInt(academicYearId || academic_year_id, 10) : null;
      const finalExamId = examId || exam_id ? parseInt(examId || exam_id, 10) : null;

      const admitCardData = await AdminExaminationModel.getAdmitCardDataForPdf({
        schoolId,
        studentIds: parsedStudentIds,
        classId: finalClassId,
        sectionId: finalSectionId,
        academicYearId: finalYearId,
        examId: finalExamId,
        branchId,
      });

      if (!admitCardData || admitCardData.length === 0) {
        return ApiResponse.error(res, 'No student records found for the selected criteria to generate Admit Cards', null, 404);
      }

      // Persist generation history per (school_id, academic_year_id, exam_id, student_id)
      // without removing or overwriting records from previous academic years
      try {
        await AdminExaminationModel.recordAdmitCardGeneration({
          schoolId,
          branchId,
          academicYearId: finalYearId,
          examId: finalExamId,
          items: admitCardData,
          generatedBy: userId,
        });
      } catch (recordErr) {
        console.error('Failed to persist admit card record history:', recordErr);
      }

      const enriched = await Promise.all(
        admitCardData.map(async (item) => {
          const schoolLogoPath = item.school?.school_logo || item.school_logo || '';
          const studentPhotoPath = item.student?.picture || item.student?.photo || '';
          const [schoolLogoUri, studentPhotoUri] = await Promise.all([
            toBase64DataUri(schoolLogoPath, schoolId),
            toBase64DataUri(studentPhotoPath, schoolId),
          ]);
          return {
            ...item,
            school_logo_data_uri: schoolLogoUri,
            student_photo_data_uri: studentPhotoUri,
          };
        })
      );
      return ApiResponse.success(res, 'Admit card data retrieved successfully', enriched);
    } catch (error) {
      console.error('Admit Card PDF generation error:', error);
      next(error);
    }
  }
}

module.exports = AdminExaminationController;
