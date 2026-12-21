const path = require('path');
const fs = require('fs');
const AcademicModel = require('../models/academic.model');
const ApiResponse = require('../utils/api.response');
const { pool } = require('../config/db.config');

class TeacherAcademicController {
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

  static async resolveTeacherBranchId(req, schoolId = null) {
    const effectiveSchoolId = schoolId || TeacherAcademicController.getSchoolId(req);
    const teacherId = TeacherAcademicController.getTeacherId(req);

    // 1. Check request context populated by authMiddleware
    let branchId = AcademicModel.parseBranchId(req.branchId || req.user?.branch_id || req.user?.branchId);

    // 2. Verify/fetch from teacher_master if teacherId is present
    if (!branchId && teacherId) {
      try {
        const [rows] = await pool.query(
          'SELECT branch_id FROM teacher_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1',
          [teacherId, effectiveSchoolId]
        );
        if (rows && rows.length > 0 && rows[0].branch_id) {
          branchId = Number(rows[0].branch_id);
        }
      } catch (e) {}
    }

    // 3. Fallback to school's default/main branch for single-branch compatibility
    if (!branchId && effectiveSchoolId) {
      branchId = await AcademicModel.resolveDefaultBranchId(effectiveSchoolId);
    }

    return branchId;
  }

  // ==================== CLASSES (Strict Teacher Assignment) ====================
  static async getClasses(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const classes = await AcademicModel.getClasses(schoolId, true, teacherId, branchId);
      return ApiResponse.success(res, 'Teacher classes fetched successfully', classes);
    } catch (error) {
      next(error);
    }
  }

  static async getClassById(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const classItem = await AcademicModel.getClassById(id, schoolId, branchId);
      if (!classItem) return ApiResponse.error(res, 'Class not found', null, 404);
      return ApiResponse.success(res, 'Class details fetched successfully', classItem);
    } catch (error) {
      next(error);
    }
  }

  // ==================== SECTIONS ====================
  static async getSections(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const classId = req.params.classId || req.query.classId || req.query.class_id;
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const sections = await AcademicModel.getSections(schoolId, classId, true, null, branchId, teacherId);
      return ApiResponse.success(res, 'Sections fetched successfully', sections);
    } catch (error) {
      next(error);
    }
  }

  static async getSectionById(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const section = await AcademicModel.getSectionById(id, schoolId, branchId);
      if (!section) return ApiResponse.error(res, 'Section not found', null, 404);
      return ApiResponse.success(res, 'Section details fetched successfully', section);
    } catch (error) {
      next(error);
    }
  }

  // ==================== SHIFTS ====================
  static async getShifts(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const activeOnly = req.query.status === '1' || req.query.activeOnly === 'true';
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const shifts = await AcademicModel.getShifts(schoolId, activeOnly, branchId);
      return ApiResponse.success(res, 'Teacher shifts fetched successfully', shifts);
    } catch (error) {
      next(error);
    }
  }

  // ==================== SUBJECTS (Strict Teacher Assignment) ====================
  static async getSubjects(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const hasClassFilter =
        req.params.classId !== undefined ||
        req.query.classId !== undefined ||
        req.query.class_id !== undefined;
      const rawClassId = req.params.classId ?? req.query.classId ?? req.query.class_id;
      let classId = null;

      if (hasClassFilter) {
        const trimmed = rawClassId !== null && rawClassId !== undefined ? String(rawClassId).trim() : '';
        if (trimmed.toLowerCase() !== 'all') {
          const parsedClassId = Number(trimmed);
          if (!trimmed || !Number.isInteger(parsedClassId) || parsedClassId <= 0) {
            return ApiResponse.success(res, 'Teacher subjects fetched successfully', []);
          }
          classId = parsedClassId;
        }
      }

      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const subjects = await AcademicModel.getSubjects(schoolId, classId, true, teacherId, branchId);
      return ApiResponse.success(res, 'Teacher subjects fetched successfully', subjects);
    } catch (error) {
      next(error);
    }
  }

  static async getSubjectById(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const subject = await AcademicModel.getSubjectById(id, schoolId, branchId);
      if (!subject) return ApiResponse.error(res, 'Subject not found', null, 404);
      return ApiResponse.success(res, 'Subject details fetched successfully', subject);
    } catch (error) {
      next(error);
    }
  }

  // ==================== DAYS & ROUTINE / TIMETABLE ====================
  static async getDays(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const days = await AcademicModel.getDays(schoolId, branchId);
      const activeDays = (days || []).filter((d) => Number(d.status) === 1);
      return ApiResponse.success(res, 'Active days fetched successfully', activeDays);
    } catch (error) {
      next(error);
    }
  }

  static async getRoutine(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const targetClassId = req.query.class_id || req.query.classId;
      const targetSectionId = req.query.section_id || req.query.sectionId;
      const { day, academic_year_id } = req.query;
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);

      // When a specific class or section is selected, fetch the entire class routine (all subjects and teachers)
      // When no class is selected (default), fetch the teacher's personal schedule
      const queryOptions = {
        classId: targetClassId || null,
        sectionId: targetSectionId || null,
        day: day || null,
        academic_year_id: academic_year_id || null,
        branchId,
      };

      if (!targetClassId && !targetSectionId) {
        queryOptions.teacherId = teacherId;
      }

      const routines = await AcademicModel.getRoutines(schoolId, queryOptions);
      return ApiResponse.success(res, 'Teacher routine fetched successfully', routines);
    } catch (error) {
      next(error);
    }
  }

  // ==================== SYLLABUS ====================
  static async getSyllabus(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const { class_id, classId, subject_id, subjectId, academic_year, academic_year_id, status, search, page, limit } = req.query;
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const data = await AcademicModel.getSyllabusList(schoolId, {
        class_id: class_id || classId,
        subject_id: subject_id || subjectId,
        academic_year: academic_year || academic_year_id,
        academic_year_id: academic_year_id || academic_year,
        status,
        search,
        branchId,
        teacherId,
        page,
        limit,
      });
      return ApiResponse.success(res, 'Syllabus fetched successfully', data);
    } catch (error) {
      next(error);
    }
  }

  static async getSyllabusById(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const data = await AcademicModel.getSyllabusById(id, schoolId, branchId);
      if (!data) return ApiResponse.error(res, 'Syllabus item not found', null, 404);
      return ApiResponse.success(res, 'Syllabus item fetched successfully', data);
    } catch (error) {
      next(error);
    }
  }

  static async createSyllabus(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { branch_id: _ignoredBranchId, branchId: _ignoredBranchIdCamel, ...safeBody } = req.body || {};
      const insertId = await AcademicModel.createSyllabus(schoolId, {
        ...safeBody,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Syllabus added successfully', { id: insertId }, 201);
    } catch (error) {
      next(error);
    }
  }

  static async updateSyllabus(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const { branch_id: _ignoredBranchId, branchId: _ignoredBranchIdCamel, ...safeBody } = req.body || {};
      const updated = await AcademicModel.updateSyllabus(
        id,
        schoolId,
        { ...safeBody, branch_id: branchId },
        branchId
      );
      if (!updated) return ApiResponse.error(res, 'Syllabus record not found', null, 404);
      return ApiResponse.success(res, 'Syllabus updated successfully');
    } catch (error) {
      next(error);
    }
  }

  static async updateSyllabusStatus(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const { status } = req.body;

      if (status === undefined || status === null) {
        return ApiResponse.error(res, 'Status is required.', null, 400);
      }

      const updated = await AcademicModel.updateSyllabusStatus(id, schoolId, status, branchId);
      if (!updated) {
        return ApiResponse.error(res, 'Syllabus record not found.', null, 404);
      }

      return ApiResponse.success(res, 'Syllabus status updated successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async deleteSyllabus(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const deleted = await AcademicModel.deleteSyllabus(id, schoolId, branchId);
      if (!deleted) return ApiResponse.error(res, 'Syllabus record not found or could not be deleted', null, 404);
      return ApiResponse.success(res, 'Syllabus deleted successfully');
    } catch (error) {
      next(error);
    }
  }

  // ==================== ASSIGNMENTS ====================
  static async getAssignments(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { class_id, classId, section_id, sectionId, subject_id, subjectId, assignment_type_id, assignmentTypeId, status, search, page, limit } = req.query;
      const data = await AcademicModel.getAssignments(schoolId, {
        classId: classId || class_id,
        sectionId: sectionId || section_id,
        subjectId: subjectId || subject_id,
        assignmentTypeId: assignmentTypeId || assignment_type_id,
        status,
        search,
        page,
        limit,
        branchId,
        teacherId,
      });
      return ApiResponse.success(res, 'Teacher assignments fetched successfully', data);
    } catch (error) {
      next(error);
    }
  }

  static async getAssignmentById(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const data = await AcademicModel.getAssignmentById(id, schoolId, branchId, teacherId);
      if (!data) return ApiResponse.error(res, 'Assignment not found', null, 404);
      return ApiResponse.success(res, 'Assignment details fetched successfully', data);
    } catch (error) {
      next(error);
    }
  }

  static async createAssignment(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const insertId = await AcademicModel.createAssignment(
        schoolId,
        {
          ...req.body,
          branch_id: branchId,
          created_by: teacherId,
          creator_type: 'teacher',
        },
        branchId,
        teacherId
      );
      return ApiResponse.success(res, 'Assignment created successfully', { id: insertId }, 201);
    } catch (error) {
      next(error);
    }
  }

  static async updateAssignment(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const success = await AcademicModel.updateAssignment(id, schoolId, req.body, branchId, teacherId);
      if (!success) return ApiResponse.error(res, 'Assignment not found or update failed', null, 404);
      return ApiResponse.success(res, 'Assignment updated successfully');
    } catch (error) {
      next(error);
    }
  }

  static async deleteAssignment(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const success = await AcademicModel.deleteAssignment(id, schoolId, branchId);
      if (!success) return ApiResponse.error(res, 'Assignment not found or delete failed', null, 404);
      return ApiResponse.success(res, 'Assignment deleted successfully');
    } catch (error) {
      next(error);
    }
  }

  static async publishAssignment(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const success = await AcademicModel.publishAssignment(id, schoolId, branchId);
      if (!success) return ApiResponse.error(res, 'Assignment not found or publish failed', null, 404);
      return ApiResponse.success(res, 'Assignment published successfully');
    } catch (error) {
      next(error);
    }
  }

  static async getAssignmentQuestions(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const questions = await AcademicModel.getAssignmentQuestions(id, schoolId, branchId);
      return ApiResponse.success(res, 'Assignment questions fetched successfully', questions);
    } catch (error) {
      next(error);
    }
  }

  static async downloadAssignmentQuestionsTemplate(req, res, next) {
    try {
      const buffer = Buffer.from(AcademicModel.generateAssignmentQuestionsTemplateBuffer());
      const fileName = 'assignment_questions_template.xlsx';
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
      res.setHeader('Content-Length', String(buffer.length));
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      return res.status(200).end(buffer);
    } catch (error) {
      next(error);
    }
  }

  static async parseAssignmentQuestionsExcel(req, res, next) {
    try {
      if (!req.file || !req.file.buffer) {
        return ApiResponse.error(res, 'Please upload a valid Excel (.xlsx, .xls) or CSV file.', null, 400);
      }
      let existingQuestions = [];
      if (req.body?.existing_questions) {
        try {
          existingQuestions =
            typeof req.body.existing_questions === 'string'
              ? JSON.parse(req.body.existing_questions)
              : req.body.existing_questions;
        } catch (_) {
          existingQuestions = [];
        }
      }
      const result = AcademicModel.parseAndValidateQuestionsExcel(req.file.buffer, existingQuestions);
      return ApiResponse.success(
        res,
        result.errorCount === 0
          ? `Validated ${result.validCount} question(s) successfully.`
          : `Processed ${result.totalRows} row(s): ${result.validCount} valid, ${result.errorCount} with validation errors.`,
        result
      );
    } catch (error) {
      next(error);
    }
  }

  static async getAssignmentTypes(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { search, status, page, limit } = req.query;
      const types = await AcademicModel.getAssignmentTypes(schoolId, {
        search,
        status: status !== undefined ? status : 1,
        page: Number(page) || 1,
        limit: Number(limit) || 100,
        branchId,
      });
      return ApiResponse.success(res, 'Assignment types fetched successfully', types);
    } catch (error) {
      next(error);
    }
  }

  static async getAssignmentSubmissions(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const data = await AcademicModel.getAssignmentSubmissions(id, schoolId, { branchId, teacherId });
      if (!data) return ApiResponse.error(res, 'Assignment not found or access denied', null, 404);
      return ApiResponse.success(res, 'Assignment submissions fetched successfully', data);
    } catch (error) {
      next(error);
    }
  }

  static async getStudentAssignmentSubmissionDetail(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id, studentId } = req.params;
      const data = await AcademicModel.getStudentAssignmentSubmissionDetail(id, studentId, schoolId, { branchId, teacherId });
      if (!data) return ApiResponse.error(res, 'Submission details not found or access denied', null, 404);
      return ApiResponse.success(res, 'Student submission details fetched successfully', data);
    } catch (error) {
      next(error);
    }
  }

  static async evaluateStudentAssignmentSubmission(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id, studentId } = req.params;
      const evaluations = Array.isArray(req.body?.evaluations) ? req.body.evaluations : [];
      const data = await AcademicModel.evaluateStudentAssignmentSubmission(id, studentId, schoolId, {
        evaluations,
        branchId,
        teacherId,
      });
      return ApiResponse.success(res, 'Student assignment submission evaluated successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  static async getStudentPerformance(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { studentId } = req.params;
      const data = await AcademicModel.getStudentPerformance(studentId, schoolId, { branchId, teacherId });
      if (!data) return ApiResponse.error(res, 'Student performance data not found or access denied', null, 404);
      return ApiResponse.success(res, 'Student performance fetched successfully', data);
    } catch (error) {
      next(error);
    }
  }

  // ==================== STUDY MATERIALS ====================
  static async getStudyMaterials(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const {
        academic_year_id,
        class_id,
        classId,
        section_id,
        sectionId,
        subject_id,
        subjectId,
        material_type_id,
        status,
        search,
        scope,
        my_uploads_only,
        only_mine,
        page,
        limit,
      } = req.query;

      const isOnlyMine =
        scope === 'my_uploads' ||
        String(my_uploads_only) === 'true' ||
        String(only_mine) === 'true';

      const data = await AcademicModel.getStudyMaterials(schoolId, {
        academic_year_id,
        class_id: class_id || classId,
        section_id: section_id || sectionId,
        subject_id: subject_id || subjectId,
        material_type_id,
        status,
        search,
        uploaded_by: isOnlyMine ? teacherId : undefined,
        uploader_type: isOnlyMine ? 'teacher' : undefined,
        teacherId,
        page,
        limit,
        branchId,
      });
      return ApiResponse.success(res, 'Study materials fetched successfully', data);
    } catch (error) {
      next(error);
    }
  }

  static async getStudyMaterialById(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const data = await AcademicModel.getStudyMaterialById(id, schoolId, branchId);
      if (!data) return ApiResponse.error(res, 'Study material not found', null, 404);
      return ApiResponse.success(res, 'Study material fetched successfully', data);
    } catch (error) {
      next(error);
    }
  }

  static async createStudyMaterial(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const insertId = await AcademicModel.createStudyMaterial(
        schoolId,
        {
          ...req.body,
          branch_id: branchId,
          uploader_type: 'teacher',
        },
        teacherId
      );
      return ApiResponse.success(res, 'Study material created successfully', { id: insertId }, 201);
    } catch (error) {
      next(error);
    }
  }

  static async updateStudyMaterial(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;

      const existing = await AcademicModel.getStudyMaterialById(id, schoolId, branchId);
      if (!existing) return ApiResponse.error(res, 'Study material not found', null, 404);

      if (
        existing.uploader_type !== 'teacher' ||
        Number(existing.uploaded_by) !== Number(teacherId)
      ) {
        return ApiResponse.error(
          res,
          'Forbidden: You can only edit study materials uploaded by yourself.',
          null,
          403
        );
      }

      const success = await AcademicModel.updateStudyMaterial(id, schoolId, req.body, branchId, teacherId);
      if (!success) return ApiResponse.error(res, 'Study material not found or update failed', null, 400);
      return ApiResponse.success(res, 'Study material updated successfully');
    } catch (error) {
      next(error);
    }
  }

  static async deleteStudyMaterial(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;

      const existing = await AcademicModel.getStudyMaterialById(id, schoolId, branchId);
      if (!existing) return ApiResponse.error(res, 'Study material not found', null, 404);

      if (
        existing.uploader_type !== 'teacher' ||
        Number(existing.uploaded_by) !== Number(teacherId)
      ) {
        return ApiResponse.error(
          res,
          'Forbidden: You can only delete study materials uploaded by yourself.',
          null,
          403
        );
      }

      const success = await AcademicModel.deleteStudyMaterial(id, schoolId, branchId, teacherId);
      if (!success) return ApiResponse.error(res, 'Study material not found or delete failed', null, 400);
      return ApiResponse.success(res, 'Study material deleted successfully');
    } catch (error) {
      next(error);
    }
  }

  static async toggleStudyMaterialStatus(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const teacherId = TeacherAcademicController.getTeacherId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;

      const existing = await AcademicModel.getStudyMaterialById(id, schoolId, branchId);
      if (!existing) return ApiResponse.error(res, 'Study material not found', null, 404);

      if (
        existing.uploader_type !== 'teacher' ||
        Number(existing.uploaded_by) !== Number(teacherId)
      ) {
        return ApiResponse.error(
          res,
          'Forbidden: You can only toggle status of study materials uploaded by yourself.',
          null,
          403
        );
      }

      const newStatus = await AcademicModel.toggleStudyMaterialStatus(id, schoolId, branchId, teacherId);
      return ApiResponse.success(res, 'Status updated successfully', { status: newStatus });
    } catch (error) {
      next(error);
    }
  }

  static async downloadStudyMaterial(req, res, next) {
    try {
      const CloudStorageService = require('../services/cloudStorage.service');
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const data = await AcademicModel.getStudyMaterialById(id, schoolId, branchId);
      if (!data) return ApiResponse.error(res, 'Study material not found', null, 404);
      if (!data.attachment) return ApiResponse.error(res, 'No attachment for this study material', null, 404);

      const filename = path.basename(data.attachment);
      const originalName =
        data.attachment_original_name ||
        (data.title
          ? `${data.title.replace(/[^a-zA-Z0-9_\-\. ]/g, '_')}.${data.attachment_extension || 'pdf'}`
          : filename);

      try {
        const { stream, contentType, contentLength } = await CloudStorageService.getObjectStream(data.attachment);
        res.setHeader('Content-Type', contentType || 'application/octet-stream');
        if (contentLength) res.setHeader('Content-Length', String(contentLength));
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${String(originalName).replace(/"/g, '')}"`
        );
        return stream.pipe(res);
      } catch (b2Err) {
        return ApiResponse.error(res, 'Attachment file not found in cloud storage.', null, 404);
      }
    } catch (error) {
      next(error);
    }
  }

  static async getMaterialTypes(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { search, status, page, limit } = req.query;
      const types = await AcademicModel.getMaterialTypes(schoolId, {
        search,
        status,
        page: Number(page) || 1,
        limit: Number(limit) || 100,
        branchId,
      });
      return ApiResponse.success(res, 'Material types fetched successfully', types);
    } catch (error) {
      next(error);
    }
  }

  static async getMaterialTypeById(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const data = await AcademicModel.getMaterialTypeById(id, schoolId, branchId);
      if (!data) return ApiResponse.error(res, 'Material type not found', null, 404);
      return ApiResponse.success(res, 'Material type fetched successfully', data);
    } catch (error) {
      next(error);
    }
  }

  static async createMaterialType(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const insertId = await AcademicModel.createMaterialType(schoolId, {
        ...req.body,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Material type created successfully', { id: insertId }, 201);
    } catch (error) {
      next(error);
    }
  }

  static async updateMaterialType(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const success = await AcademicModel.updateMaterialType(id, schoolId, { ...req.body, branch_id: branchId }, branchId);
      if (!success) return ApiResponse.error(res, 'Material type not found or update failed', null, 404);
      return ApiResponse.success(res, 'Material type updated successfully');
    } catch (error) {
      next(error);
    }
  }

  static async deleteMaterialType(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const { id } = req.params;
      const success = await AcademicModel.deleteMaterialType(id, schoolId, branchId);
      if (!success) return ApiResponse.error(res, 'Material type not found or delete failed', null, 404);
      return ApiResponse.success(res, 'Material type deleted successfully');
    } catch (error) {
      next(error);
    }
  }

  // ==================== ACADEMIC YEARS ====================
  static async getAcademicYears(req, res, next) {
    try {
      const schoolId = TeacherAcademicController.getSchoolId(req);
      const branchId = await TeacherAcademicController.resolveTeacherBranchId(req, schoolId);
      const years = await AcademicModel.getAcademicYears(schoolId, branchId);
      return ApiResponse.success(res, 'Academic years fetched successfully', years);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = TeacherAcademicController;
