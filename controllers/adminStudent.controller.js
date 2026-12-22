const StudentModel = require('../models/student.model');
const SubscriptionModel = require('../models/subscription.model');
const CloudStorageService = require('../services/cloudStorage.service');
const FileStorageLedgerModel = require('../models/fileStorageLedger.model');
const ApiResponse = require('../utils/api.response');
const DataScope = require('../utils/dataScope.util');
const { isUnsafeExecutable } = require('../utils/imageCompression.util');
const { pool } = require('../config/db.config');

class AdminStudentController {
  static validateStudentDocuments(documents) {
    if (!Array.isArray(documents) || documents.length === 0) return null;
    for (const doc of documents) {
      const rawDoc = doc?.attachments || doc?.file_url || '';
      const fileName = doc?.file_name || doc?.fileName || '';
      if (typeof rawDoc === 'string' && rawDoc.startsWith('data:')) {
        const mimeMatch = rawDoc.match(/^data:([^;]+);base64,/i);
        const mimeType = mimeMatch ? mimeMatch[1] : '';
        if (isUnsafeExecutable({ originalName: fileName, mimeType })) {
          return 'Unsafe executable or script files are not allowed.';
        }
      }
    }
    return null;
  }

  static async getAllStudents(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const paramsSrc = { ...req.query, ...req.body };
      
      const search = paramsSrc.search || paramsSrc.name || '';
      const academicYear = paramsSrc.academicYear || paramsSrc.academic_year || paramsSrc.academicYearId || paramsSrc.academic_year_id || paramsSrc.yearId || paramsSrc.year || '';
      const classId = paramsSrc.classId || paramsSrc.class || paramsSrc.class_id || '';
      const sectionId = paramsSrc.sectionId || paramsSrc.section || paramsSrc.section_id || '';
      const status = paramsSrc.status !== undefined ? paramsSrc.status : '';
      const admissionDate = paramsSrc.admissionDate || paramsSrc.date || paramsSrc.admission_date || '';
      const sortBy = paramsSrc.sortBy || paramsSrc.sort_by || '';
      const branchId = scope.branchId;
      const page = Math.max(1, parseInt(paramsSrc.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(paramsSrc.limit, 10) || 12));
      const offset = (page - 1) * limit;

      const isTeacher =
        req.user?.portalType === 'TeacherPortal' ||
        String(req.user?.roleName || '').toLowerCase() === 'teacher';
      const teacherId = isTeacher
        ? (req.user?.teacherId || req.user?.userId || req.user?.id || null)
        : null;

      const { students, total } = await StudentModel.getAll(schoolId, {
        search: String(search).trim(),
        academicYear,
        classId,
        sectionId,
        status,
        admissionDate,
        sortBy,
        branchId,
        teacherId,
        limit,
        offset,
      });

      const totalPages = Math.ceil(total / limit) || 1;

      return ApiResponse.success(res, 'Students fetched successfully.', {
        students,
        pagination: {
          total,
          page,
          limit,
          totalPages,
          hasMore: page < totalPages,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getStudentById(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      let studentId = req.params.id;

      if (typeof studentId === 'string' && !/^\d+$/.test(studentId)) {
        try {
          const decoded = Buffer.from(studentId, 'base64').toString('utf-8');
          if (/^\d+$/.test(decoded)) {
            studentId = decoded;
          }
        } catch (e) {}
      }

      const student = await StudentModel.getById(studentId, schoolId, branchId);

      if (!student) {
        return ApiResponse.error(res, 'Student record not found.', null, 404);
      }

      return ApiResponse.success(res, 'Student details fetched successfully.', { student });
    } catch (error) {
      next(error);
    }
  }

  static async checkEmail(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      const email = req.query.email || req.body?.email;
      const studentId = req.query.studentId || req.query.id || null;

      if (!email || !String(email).trim()) {
        return ApiResponse.success(res, 'Email query is empty.', { isDuplicate: false });
      }

      const existing = await StudentModel.checkDuplicateEmail(schoolId, email, studentId, branchId);
      if (existing) {
        return ApiResponse.success(res, 'Email is already registered.', {
          isDuplicate: true,
          student: {
            id: existing.id,
            name: `${existing.first_name || ''} ${existing.last_name || ''}`.trim(),
            admission_number: existing.admission_number,
          },
        });
      }

      return ApiResponse.success(res, 'Email is available.', { isDuplicate: false });
    } catch (error) {
      next(error);
    }
  }

  static async checkAdmissionNumber(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      const admissionNumber = req.query.admission_number || req.query.admissionNumber || req.body?.admission_number;
      const studentId = req.query.studentId || req.query.id || null;

      if (!admissionNumber || !String(admissionNumber).trim()) {
        return ApiResponse.success(res, 'Admission number query is empty.', { isDuplicate: false });
      }

      const existing = await StudentModel.checkDuplicateAdmissionNumber(schoolId, admissionNumber, studentId, branchId);
      if (existing) {
        return ApiResponse.success(res, 'Admission number is already registered.', {
          isDuplicate: true,
          student: {
            id: existing.id,
            name: `${existing.first_name || ''} ${existing.last_name || ''}`.trim(),
            admission_number: existing.admission_number,
          },
        });
      }

      return ApiResponse.success(res, 'Admission number is available.', { isDuplicate: false });
    } catch (error) {
      next(error);
    }
  }

  static async checkRollNumber(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      const rollNumber = req.query.roll_number || req.query.rollNumber || req.body?.roll_number;
      const classId = req.query.class_id || req.query.classId || req.body?.class_id || req.body?.class_student;
      const sectionId = req.query.section_id || req.query.sectionId || req.body?.section_id || req.body?.section_student;
      const academicYear = req.query.academic_year || req.query.academicYear || req.body?.academic_year || null;
      const studentId = req.query.studentId || req.query.id || null;

      if (!rollNumber || !String(rollNumber).trim()) {
        return ApiResponse.success(res, 'Roll number query is empty.', { isDuplicate: false, isValid: false });
      }

      const formatCheck = StudentModel.validateRollNumberFormat(rollNumber);
      if (!formatCheck.valid) {
        return ApiResponse.success(res, formatCheck.error, {
          isDuplicate: false,
          isValid: false,
          message: formatCheck.error,
        });
      }

      if (!classId) {
        return ApiResponse.success(res, 'Roll number format is valid.', { isDuplicate: false, isValid: true });
      }

      const existing = await StudentModel.checkDuplicateRollNumber(schoolId, {
        rollNumber: formatCheck.value,
        classId,
        sectionId,
        academicYear,
        excludeStudentId: studentId,
        branchId,
      });

      if (existing) {
        return ApiResponse.success(res, 'Roll number is already assigned in this class/section.', {
          isDuplicate: true,
          isValid: true,
          student: {
            id: existing.id,
            name: `${existing.first_name || ''} ${existing.last_name || ''}`.trim(),
            admission_number: existing.admission_number,
            roll_number: existing.roll_number,
          },
        });
      }

      return ApiResponse.success(res, 'Roll number is available.', { isDuplicate: false, isValid: true });
    } catch (error) {
      next(error);
    }
  }

  static async searchSiblingCandidates(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;

      let excludeStudentId = req.query.exclude_student_id || req.query.excludeStudentId || null;
      if (typeof excludeStudentId === 'string' && excludeStudentId.trim() && !/^\d+$/.test(excludeStudentId.trim())) {
        try {
          const decoded = Buffer.from(excludeStudentId.trim(), 'base64').toString('utf-8');
          if (/^\d+$/.test(decoded)) {
            excludeStudentId = decoded;
          }
        } catch (_) {}
      }

      const search = String(req.query.q ?? req.query.search ?? '').trim();
      const limit = Math.min(30, Math.max(1, parseInt(req.query.limit, 10) || 15));

      const students = await StudentModel.searchSiblingCandidates(schoolId, {
        search,
        branchId,
        excludeStudentId: excludeStudentId ? Number(excludeStudentId) : null,
        limit,
      });

      return ApiResponse.success(res, 'Sibling candidates fetched successfully.', { students });
    } catch (error) {
      next(error);
    }
  }

  static async createStudent(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = await scope.resolveBranchForCreate(req.body?.branch_id ?? req.body?.branchId);
      const { first_name, class_id, section_id, roll_number, admission_date, date_of_birth, academic_year, email_address, admission_number } = req.body || {};

      if (!first_name || !class_id) {
        return ApiResponse.error(res, 'First name and Class selection are required.', null, 400);
      }

      // Validate Admission Date
      const admDateCheck = StudentModel.parseAndValidateDate(admission_date, {
        fieldLabel: 'Admission Date',
        allowFuture: true,
        minYear: 1900,
      });
      if (!admDateCheck.valid) {
        return ApiResponse.error(res, admDateCheck.error, null, 400);
      }
      const effectiveAdmissionDate = admDateCheck.value || StudentModel.getLocalTodayDate();
      req.body.admission_date = effectiveAdmissionDate;

      // Validate Date of Birth
      if (date_of_birth !== undefined && date_of_birth !== null && String(date_of_birth).trim() !== '') {
        const dobCheck = StudentModel.parseAndValidateDate(date_of_birth, {
          fieldLabel: 'Date of Birth',
          allowFuture: false,
          minYear: 1900,
          maxDateYMD: effectiveAdmissionDate,
        });
        if (!dobCheck.valid) {
          return ApiResponse.error(res, dobCheck.error, null, 400);
        }
        req.body.date_of_birth = dobCheck.value;
      }

      // Validate Roll Number format and duplicate check
      if (roll_number !== undefined && roll_number !== null && String(roll_number).trim() !== '') {
        const rollCheck = StudentModel.validateRollNumberFormat(roll_number);
        if (!rollCheck.valid) {
          return ApiResponse.error(res, rollCheck.error, null, 400);
        }
        req.body.roll_number = rollCheck.value;

        const existingRoll = await StudentModel.checkDuplicateRollNumber(schoolId, {
          rollNumber: rollCheck.value,
          classId: class_id,
          sectionId: section_id || req.body.section_student,
          academicYear: academic_year,
          excludeStudentId: null,
          branchId,
        });
        if (existingRoll) {
          return ApiResponse.error(
            res,
            'A student with this roll number already exists in the selected class and section.',
            null,
            400
          );
        }
      }

      // Enforce subscription plan student quota
      const quotaCheck = await SubscriptionModel.checkQuota(schoolId, 'students');
      if (!quotaCheck.allowed) {
        return ApiResponse.error(
          res,
          quotaCheck.message,
          {
            code: 'STUDENT_QUOTA_EXCEEDED',
            quota: quotaCheck,
          },
          403
        );
      }

      // Check duplicate admission number within school + branch scope
      if (admission_number && String(admission_number).trim()) {
        const existingAdm = await StudentModel.checkDuplicateAdmissionNumber(schoolId, admission_number, null, branchId);
        if (existingAdm) {
          return ApiResponse.error(res, 'A student with this admission number already exists.', null, 400);
        }
      }

      // Normalize and check duplicate email within branch scope (only if email is provided)
      const cleanStudentEmail = email_address && String(email_address).trim() ? String(email_address).trim() : null;
      req.body.email_address = cleanStudentEmail;
      if (cleanStudentEmail) {
        const existingStudent = await StudentModel.checkDuplicateEmail(schoolId, cleanStudentEmail, null, branchId);
        if (existingStudent) {
          return ApiResponse.error(res, 'A student with this email address already exists.', null, 400);
        }
      }

      const docError = AdminStudentController.validateStudentDocuments(req.body.documents);
      if (docError) {
        return ApiResponse.error(res, docError, null, 400);
      }

      const newId = await StudentModel.create({
        ...req.body,
        branch_id: branchId,
        school_id: schoolId,
      });

      return ApiResponse.success(res, 'Student created successfully.', { id: newId }, 201);
    } catch (error) {
      if (error && error.code === 'STUDENT_QUOTA_EXCEEDED') {
        return ApiResponse.error(
          res,
          error.message,
          { code: 'STUDENT_QUOTA_EXCEEDED', quota: error.quota || null },
          403
        );
      }
      if (error && error.code === 'INVALID_SIBLING_LINK') {
        return ApiResponse.error(res, error.message, { code: 'INVALID_SIBLING_LINK' }, 400);
      }
      next(error);
    }
  }

  static async updateStudent(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      let studentId = req.params.id;
      if (typeof studentId === 'string' && !/^\d+$/.test(studentId)) {
        try {
          const decoded = Buffer.from(studentId, 'base64').toString('utf-8');
          if (/^\d+$/.test(decoded)) {
            studentId = decoded;
          }
        } catch (e) {}
      }

      const filterBranchId = scope.branchId;
      const { branch_id: rawBodyBranchId, branchId: rawBodyBranchIdCamel, ...cleanBody } = req.body || {};
      let targetBranchId = undefined;
      if (rawBodyBranchId !== undefined || rawBodyBranchIdCamel !== undefined) {
        const rawCandidate = rawBodyBranchId !== undefined ? rawBodyBranchId : rawBodyBranchIdCamel;
        const parsedCandidate = DataScope.parseBranchId(rawCandidate);
        if (!scope.isSuperAdmin) {
          if (parsedCandidate && filterBranchId && parsedCandidate !== Number(filterBranchId)) {
            return ApiResponse.error(res, 'Only Super Admin can move a student to a different branch.', null, 403);
          }
        } else if (rawCandidate !== null && String(rawCandidate).trim() !== '') {
          if (!parsedCandidate) {
            return ApiResponse.error(res, 'Invalid branch selected for this school.', null, 400);
          }
          targetBranchId = await scope.resolveBranchForCreate(parsedCandidate);
        }
      }

      const { first_name, class_id, section_id, roll_number, admission_date, date_of_birth, academic_year, email_address, admission_number } = cleanBody;

      if (!first_name || !class_id) {
        return ApiResponse.error(res, 'First name and Class selection are required.', null, 400);
      }

      // Check existing lifecycle status upfront (strictly branch-scoped) to block edits to archived (Promoted = 3 / Graduated = 5) records
      // and prevent student quota bypass when restoring soft-deleted (status = 4) records
      let preCheckSql = 'SELECT status, branch_id FROM student_master WHERE id = ? AND school_id = ?';
      const preCheckParams = [studentId, schoolId];
      if (filterBranchId) {
        preCheckSql += ' AND branch_id = ?';
        preCheckParams.push(filterBranchId);
      }
      preCheckSql += ' LIMIT 1';
      const [existingStatusRows] = await pool.query(preCheckSql, preCheckParams);
      if (!existingStatusRows || existingStatusRows.length === 0) {
        return ApiResponse.error(res, 'Student record not found.', null, 404);
      }

      const currentRecordStatus = Number(existingStatusRows[0].status);
      const effectiveBranchId =
        targetBranchId ||
        DataScope.parseBranchId(existingStatusRows[0].branch_id) ||
        filterBranchId ||
        null;

      if (currentRecordStatus === 3 || currentRecordStatus === 5) {
        const statusLabel = currentRecordStatus === 5 ? 'Graduated' : 'Promoted';
        return ApiResponse.error(
          res,
          `This student record is archived (${statusLabel}) and cannot be edited or re-activated. Please manage their current active session record instead.`,
          { code: 'ARCHIVED_STUDENT_IMMUTABLE' },
          400
        );
      }

      // Validate Admission Date if provided
      let effectiveAdmissionDate = null;
      if (admission_date !== undefined && admission_date !== null && String(admission_date).trim() !== '') {
        const admDateCheck = StudentModel.parseAndValidateDate(admission_date, {
          fieldLabel: 'Admission Date',
          allowFuture: true,
          minYear: 1900,
        });
        if (!admDateCheck.valid) {
          return ApiResponse.error(res, admDateCheck.error, null, 400);
        }
        effectiveAdmissionDate = admDateCheck.value;
        cleanBody.admission_date = effectiveAdmissionDate;
      }

      // Validate Date of Birth if provided
      if (date_of_birth !== undefined && date_of_birth !== null && String(date_of_birth).trim() !== '') {
        const dobCheck = StudentModel.parseAndValidateDate(date_of_birth, {
          fieldLabel: 'Date of Birth',
          allowFuture: false,
          minYear: 1900,
          maxDateYMD: effectiveAdmissionDate,
        });
        if (!dobCheck.valid) {
          return ApiResponse.error(res, dobCheck.error, null, 400);
        }
        cleanBody.date_of_birth = dobCheck.value;
      }

      // Validate Roll Number format and duplicate check if provided
      if (roll_number !== undefined && roll_number !== null && String(roll_number).trim() !== '') {
        const rollCheck = StudentModel.validateRollNumberFormat(roll_number);
        if (!rollCheck.valid) {
          return ApiResponse.error(res, rollCheck.error, null, 400);
        }
        cleanBody.roll_number = rollCheck.value;

        const existingRoll = await StudentModel.checkDuplicateRollNumber(schoolId, {
          rollNumber: rollCheck.value,
          classId: class_id,
          sectionId: section_id || cleanBody.section_student,
          academicYear: academic_year,
          excludeStudentId: studentId,
          branchId: effectiveBranchId,
        });
        if (existingRoll) {
          return ApiResponse.error(
            res,
            'A student with this roll number already exists in the selected class and section.',
            null,
            400
          );
        }
      }

      // Prevent student quota bypass via restoring a soft-deleted student (status: 4 -> 1 or 2)
      if (cleanBody.status !== undefined && [1, 2].includes(Number(cleanBody.status)) && currentRecordStatus === 4) {
        const quotaCheck = await SubscriptionModel.checkQuota(schoolId, 'students');
        if (!quotaCheck.allowed) {
          return ApiResponse.error(
            res,
            quotaCheck.message,
            {
              code: 'STUDENT_QUOTA_EXCEEDED',
              quota: quotaCheck,
            },
            403
          );
        }
      }

      // Check duplicate admission number within school + branch scope (excluding current student)
      if (admission_number && String(admission_number).trim()) {
        const existingAdm = await StudentModel.checkDuplicateAdmissionNumber(schoolId, admission_number, studentId, effectiveBranchId);
        if (existingAdm) {
          return ApiResponse.error(res, 'A student with this admission number already exists.', null, 400);
        }
      }

      // Normalize and check duplicate email within branch scope (excluding current student, only if email is provided)
      const cleanStudentEmail = email_address && String(email_address).trim() ? String(email_address).trim() : null;
      cleanBody.email_address = cleanStudentEmail;
      if (cleanStudentEmail) {
        const existingStudent = await StudentModel.checkDuplicateEmail(schoolId, cleanStudentEmail, studentId, effectiveBranchId);
        if (existingStudent) {
          return ApiResponse.error(res, 'A student with this email address already exists.', null, 400);
        }
      }

      const docError = AdminStudentController.validateStudentDocuments(cleanBody.documents);
      if (docError) {
        return ApiResponse.error(res, docError, null, 400);
      }

      const updatePayload = {
        ...cleanBody,
        ...(targetBranchId !== undefined ? { branch_id: targetBranchId } : {}),
      };

      const updated = await StudentModel.update(studentId, schoolId, updatePayload, filterBranchId, {
        isSuperAdmin: scope.isSuperAdmin,
      });

      if (!updated) {
        return ApiResponse.error(res, 'Student record update failed or not found.', null, 404);
      }

      return ApiResponse.success(res, 'Student updated successfully.');
    } catch (error) {
      if (error && error.code === 'STUDENT_QUOTA_EXCEEDED') {
        return ApiResponse.error(
          res,
          error.message,
          { code: 'STUDENT_QUOTA_EXCEEDED', quota: error.quota || null },
          403
        );
      }
      if (error && error.code === 'INVALID_SIBLING_LINK') {
        return ApiResponse.error(res, error.message, { code: 'INVALID_SIBLING_LINK' }, 400);
      }
      next(error);
    }
  }

  static async deleteStudent(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const studentId = req.params.id;
      const branchId = scope.branchId;

      const deleted = await StudentModel.delete(studentId, schoolId, branchId);

      if (!deleted) {
        return ApiResponse.error(res, 'Student record delete failed or not found.', null, 400);
      }

      return ApiResponse.success(res, 'Student record deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  static _sanitizeActivityImagePath(rawImage, schoolId) {
    if (rawImage === undefined) {
      return { provided: false, value: undefined };
    }
    if (rawImage === null || rawImage === '') {
      return { provided: true, value: null };
    }
    if (typeof rawImage !== 'string') {
      const err = new Error('activity_image must be a relative upload path string or null.');
      err.statusCode = 400;
      throw err;
    }

    const trimmed = rawImage.trim();
    if (!trimmed) {
      return { provided: true, value: null };
    }
    if (
      /^data:/i.test(trimmed) ||
      /^https?:\/\//i.test(trimmed) ||
      trimmed.includes('..')
    ) {
      const err = new Error('Invalid activity_image path. Provide a relative upload path returned by /upload/single.');
      err.statusCode = 400;
      throw err;
    }

    const normalized = FileStorageLedgerModel.normalizeFilePath(trimmed);
    if (!normalized || !normalized.startsWith('upload/')) {
      const err = new Error('Invalid activity_image path. Path must start with upload/.');
      err.statusCode = 400;
      throw err;
    }

    const schoolMatch = normalized.match(/^upload\/schools\/(\d+)\//i);
    if (schoolMatch && Number(schoolMatch[1]) !== Number(schoolId)) {
      const err = new Error('Unauthorized activity_image path for this school.');
      err.statusCode = 403;
      throw err;
    }

    return { provided: true, value: normalized };
  }

  static async _notifyParentsOnActivityAdded(schoolId, branchId = null, activity = null) {
    try {
      if (!activity || !Number(activity.student_id)) {
        return { pushSent: false, notifiedParentsCount: 0 };
      }

      const PushNotificationService = require('../services/pushNotification.service');
      const { getIO, getUserRoom } = require('../services/socket.service');

      const studentId = Number(activity.student_id);
      const cleanBranchId = DataScope.parseBranchId(branchId || activity.branch_id);

      let notifySql = `
        SELECT 
          s.id AS student_id,
          s.first_name,
          s.last_name,
          s.branch_id,
          sp.father_id,
          sp.mother_id,
          sp.guardian_id
        FROM student_master s
        LEFT JOIN student_to_parent sp ON sp.student_id = s.id AND sp.school_id = s.school_id AND sp.status = 1
        WHERE s.school_id = ? AND s.status = 1 AND s.id = ?
      `;
      const notifyParams = [schoolId, studentId];
      if (cleanBranchId) {
        notifySql += ` AND s.branch_id = ?`;
        notifyParams.push(cleanBranchId);
      }

      const [rows] = await pool.query(notifySql, notifyParams);
      if (!rows || rows.length === 0) {
        return { pushSent: false, notifiedParentsCount: 0 };
      }

      const firstRow = rows[0];
      const studentName = `${firstRow.first_name || ''} ${firstRow.last_name || ''}`.replace(/\s+/g, ' ').trim() || 'Student';
      const resolvedBranchId = firstRow.branch_id
        ? Number(firstRow.branch_id)
        : cleanBranchId || null;

      const parentIdSet = new Set();
      for (const r of rows) {
        if (r.father_id) parentIdSet.add(Number(r.father_id));
        if (r.mother_id) parentIdSet.add(Number(r.mother_id));
        if (r.guardian_id) parentIdSet.add(Number(r.guardian_id));
      }

      if (parentIdSet.size === 0) {
        return {
          pushSent: false,
          notifiedParentsCount: 0,
          message: 'No linked parent accounts found for this student.',
        };
      }

      const activityId = Number(activity.id);
      const actDate = String(activity.date || '').split('T')[0].trim();
      const description = String(activity.activity_description || '').trim();
      const activityImage = activity.activity_image || null;

      const title = `New Activity: ${studentName}`;
      const bodyText = `${studentName}: ${description}`;
      const truncatedBody = bodyText.length > 140 ? `${bodyText.substring(0, 137)}...` : bodyText;

      const parentList = Array.from(parentIdSet);
      const recipients = parentList.map((pid) => ({ id: pid, role: 'parent' }));
      const eventKey = `activity_${activityId}_${actDate}_${studentId}_${Date.now()}`;

      const pushPayload = {
        type: 'activity',
        category: 'activity',
        eventKey,
        activity_id: activityId,
        student_id: studentId,
        studentIds: [studentId],
        date: actDate,
        activity_description: description,
        activity_image: activityImage,
        url: '/parent/activities',
      };

      const pushRes = await PushNotificationService.sendToTargetedRecipients({
        recipients,
        school_id: schoolId,
        branch_id: resolvedBranchId,
        title,
        body: truncatedBody,
        data: pushPayload,
        category: 'activity',
      });

      const totalDevicesSent = Number(pushRes?.sentCount || 0);

      let io = null;
      try {
        io = getIO();
      } catch (_) {
        io = null;
      }

      if (io) {
        const socketPayload = {
          id: eventKey,
          eventKey,
          type: 'activity',
          category: 'activity',
          title,
          message: truncatedBody,
          activity_id: activityId,
          student_id: studentId,
          studentIds: [studentId],
          date: actDate,
          publish_on: actDate,
          notice_date: actDate,
          activity_description: description,
          activity_image: activityImage,
          url: '/parent/activities',
        };

        for (const pid of parentList) {
          const parentRoom = getUserRoom(schoolId, 'parent', pid);
          io.to(parentRoom).emit('student_activity_added', socketPayload);
        }
      }

      return {
        pushSent: parentList.length > 0 || totalDevicesSent > 0,
        notifiedParentsCount: parentList.length,
        totalDevicesSent,
      };
    } catch (err) {
      console.error('[Student Activity Push Notification Error]:', err.message);
      return { pushSent: false, notifiedParentsCount: 0 };
    }
  }

  static _resolveTeacherScopeId(req) {
    const isTeacher =
      req.user?.portalType === 'TeacherPortal' ||
      String(req.user?.roleName || '').toLowerCase() === 'teacher';
    return isTeacher
      ? (req.user?.teacherId || req.user?.userId || req.user?.id || null)
      : null;
  }

  static _parseActivityDate(rawDate) {
    const cleanDate = String(rawDate || '').split('T')[0].trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      return '';
    }
    const [y, m, d] = cleanDate.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (
      Number.isNaN(dt.getTime()) ||
      dt.getUTCFullYear() !== y ||
      dt.getUTCMonth() !== m - 1 ||
      dt.getUTCDate() !== d
    ) {
      return '';
    }
    return cleanDate;
  }

  static async _safeDeleteUnreferencedActivityImage(imagePath, { schoolId, branchId = null } = {}) {
    if (!imagePath || !schoolId) return false;
    try {
      const remainingRefs = await StudentModel.countActiveActivityImageRefs(schoolId, imagePath);
      if (remainingRefs > 0) {
        return false;
      }
      await CloudStorageService.deleteFile(imagePath, { schoolId, branchId });
      return true;
    } catch (cleanupErr) {
      console.error('[Activity Image Cleanup Error]:', cleanupErr.message);
      return false;
    }
  }

  static async _notifyParentsOnBulkActivitiesAdded(schoolId, branchId = null, activities = []) {
    try {
      if (!Array.isArray(activities) || activities.length === 0) {
        return { pushSent: false, notifiedParentsCount: 0, totalDevicesSent: 0 };
      }

      const PushNotificationService = require('../services/pushNotification.service');
      const { getIO, getUserRoom } = require('../services/socket.service');

      const activityByStudentId = new Map();
      for (const act of activities) {
        const sid = Number(act?.student_id);
        if (sid > 0 && !activityByStudentId.has(sid)) {
          activityByStudentId.set(sid, act);
        }
      }

      const studentIds = Array.from(activityByStudentId.keys());
      if (studentIds.length === 0) {
        return { pushSent: false, notifiedParentsCount: 0, totalDevicesSent: 0 };
      }

      const cleanBranchId = DataScope.parseBranchId(branchId);
      const placeholders = studentIds.map(() => '?').join(', ');
      let notifySql = `
        SELECT
          s.id AS student_id,
          s.first_name,
          s.last_name,
          s.branch_id,
          sp.father_id,
          sp.mother_id,
          sp.guardian_id
        FROM student_master s
        LEFT JOIN student_to_parent sp
          ON sp.student_id = s.id AND sp.school_id = s.school_id AND sp.status = 1
        WHERE s.school_id = ? AND s.status = 1 AND s.id IN (${placeholders})
      `;
      const notifyParams = [Number(schoolId), ...studentIds];
      if (cleanBranchId) {
        notifySql += ` AND s.branch_id = ?`;
        notifyParams.push(cleanBranchId);
      }

      const [rows] = await pool.query(notifySql, notifyParams);
      if (!rows || rows.length === 0) {
        return { pushSent: false, notifiedParentsCount: 0, totalDevicesSent: 0 };
      }

      const parentMap = new Map();
      for (const row of rows) {
        const sid = Number(row.student_id);
        const act = activityByStudentId.get(sid);
        if (!act) continue;

        const studentName = `${row.first_name || ''} ${row.last_name || ''}`.replace(/\s+/g, ' ').trim();
        const resolvedBranchId = DataScope.parseBranchId(row.branch_id) || cleanBranchId || null;
        const parentIds = [row.father_id, row.mother_id, row.guardian_id]
          .map((pid) => Number(pid))
          .filter((pid) => Number.isInteger(pid) && pid > 0);

        for (const pid of parentIds) {
          if (!parentMap.has(pid)) {
            parentMap.set(pid, {
              parentId: pid,
              branchId: resolvedBranchId,
              students: new Map(),
            });
          }
          const entry = parentMap.get(pid);
          if (!entry.students.has(sid)) {
            entry.students.set(sid, {
              studentId: sid,
              studentName: studentName || `Student #${sid}`,
              activityId: Number(act.id),
            });
          }
        }
      }

      if (parentMap.size === 0) {
        return { pushSent: false, notifiedParentsCount: 0, totalDevicesSent: 0 };
      }

      const sampleActivity = activities[0];
      const actDate = String(sampleActivity.date || '').split('T')[0].trim();
      const description = String(sampleActivity.activity_description || '').trim();
      const activityImage = sampleActivity.activity_image || null;
      const batchId = sampleActivity.batch_id || null;
      const timestamp = Date.now();

      let io = null;
      try {
        io = getIO();
      } catch (_) {
        io = null;
      }

      const parentEntries = Array.from(parentMap.values());
      const CHUNK_SIZE = 10;
      let totalDevicesSent = 0;

      for (let i = 0; i < parentEntries.length; i += CHUNK_SIZE) {
        const chunk = parentEntries.slice(i, i + CHUNK_SIZE);
        const results = await Promise.allSettled(
          chunk.map(async (entry) => {
            const linkedStudents = Array.from(entry.students.values());
            const namesLabel = linkedStudents.map((st) => st.studentName).join(', ');
            const studentIdList = linkedStudents.map((st) => st.studentId);
            const primaryStudent = linkedStudents[0];

            const title = `New Activity: ${namesLabel}`;
            const bodyText = `${namesLabel}: ${description}`;
            const truncatedBody = bodyText.length > 140 ? `${bodyText.substring(0, 137)}...` : bodyText;
            const eventKey = `activity_${primaryStudent.activityId}_${actDate}_${entry.parentId}_${timestamp}`;

            const pushPayload = {
              type: 'activity',
              category: 'activity',
              eventKey,
              activity_id: primaryStudent.activityId,
              batch_id: batchId,
              student_id: primaryStudent.studentId,
              studentIds: studentIdList,
              date: actDate,
              activity_description: description,
              activity_image: activityImage,
              url: '/parent/activities',
            };

            if (io) {
              const socketPayload = {
                id: eventKey,
                eventKey,
                type: 'activity',
                category: 'activity',
                title,
                message: truncatedBody,
                activity_id: primaryStudent.activityId,
                batch_id: batchId,
                student_id: primaryStudent.studentId,
                studentIds: studentIdList,
                date: actDate,
                publish_on: actDate,
                notice_date: actDate,
                activity_description: description,
                activity_image: activityImage,
                url: '/parent/activities',
              };
              const parentRoom = getUserRoom(schoolId, 'parent', entry.parentId);
              io.to(parentRoom).emit('student_activity_added', socketPayload);
            }

            const pushRes = await PushNotificationService.sendToTargetedRecipients({
              recipients: [{ id: entry.parentId, role: 'parent' }],
              school_id: schoolId,
              branch_id: entry.branchId,
              title,
              body: truncatedBody,
              data: pushPayload,
              category: 'activity',
            });

            return Number(pushRes?.sentCount || 0);
          })
        );

        for (const r of results) {
          if (r.status === 'fulfilled') {
            totalDevicesSent += Number(r.value || 0);
          }
        }
      }

      return {
        pushSent: parentEntries.length > 0 || totalDevicesSent > 0,
        notifiedParentsCount: parentEntries.length,
        totalDevicesSent,
      };
    } catch (err) {
      console.error('[Bulk Student Activity Push Notification Error]:', err.message);
      return { pushSent: false, notifiedParentsCount: 0, totalDevicesSent: 0 };
    }
  }

  static async addActivity(req, res, next) {
    let uploadedImagePath = null;
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.branchId;
    const teacherId = AdminStudentController._resolveTeacherScopeId(req);

    try {
      const studentId = req.params.id;
      const {
        date,
        activity_description,
        activity_image,
        notify_parents = true,
      } = req.body;

      const cleanDate = AdminStudentController._parseActivityDate(date);
      const cleanDesc = String(activity_description || '').trim();
      if (!cleanDate || !cleanDesc) {
        return ApiResponse.error(res, 'Valid activity date (YYYY-MM-DD) and description are required.', null, 400);
      }

      const sanitizedImage = AdminStudentController._sanitizeActivityImagePath(activity_image, schoolId);
      const finalImagePath = sanitizedImage.provided ? sanitizedImage.value : null;
      uploadedImagePath = finalImagePath;

      const created = await StudentModel.addActivity(
        studentId,
        schoolId,
        {
          date: cleanDate,
          activity_description: cleanDesc,
          activity_image: finalImagePath,
        },
        branchId,
        teacherId
      );

      const activity = {
        id: created.id,
        student_id: created.student_id,
        batch_id: created.batch_id,
        batch_count: created.batch_count,
        date: created.date,
        activity_description: created.activity_description,
        activity_image: created.activity_image,
      };

      const notificationStatus =
        notify_parents !== false
          ? await AdminStudentController._notifyParentsOnActivityAdded(
              schoolId,
              created.branch_id || branchId,
              created
            )
          : { pushSent: false, notifiedParentsCount: 0 };

      return ApiResponse.success(res, 'Activity added successfully.', {
        activity,
        notification: notificationStatus,
      });
    } catch (error) {
      if (uploadedImagePath) {
        await AdminStudentController._safeDeleteUnreferencedActivityImage(uploadedImagePath, {
          schoolId,
          branchId,
        });
      }
      if (error.statusCode) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async addBulkActivities(req, res, next) {
    let uploadedImagePath = null;
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.branchId;
    const teacherId = AdminStudentController._resolveTeacherScopeId(req);

    try {
      const {
        class_id,
        classId,
        section_id,
        sectionId,
        student_id,
        studentId,
        date,
        activity_description,
        activity_image,
        notify_parents = true,
      } = req.body;

      const resolvedClassId = String(class_id ?? classId ?? '').trim();
      const resolvedSectionId = String(section_id ?? sectionId ?? '').trim();
      const resolvedStudentId = String(student_id ?? studentId ?? '').trim();
      const cleanDate = AdminStudentController._parseActivityDate(date);
      const cleanDesc = String(activity_description || '').trim();

      if (!cleanDate || !cleanDesc) {
        return ApiResponse.error(
          res,
          'Valid activity date (YYYY-MM-DD) and description are required.',
          null,
          400
        );
      }
      if (!resolvedStudentId && !resolvedClassId) {
        return ApiResponse.error(
          res,
          'Please select at least a Class or a Specific Student.',
          null,
          400
        );
      }
      if (!resolvedStudentId && resolvedSectionId && !resolvedClassId) {
        return ApiResponse.error(
          res,
          'Class must be selected when filtering by Section.',
          null,
          400
        );
      }

      const sanitizedImage = AdminStudentController._sanitizeActivityImagePath(activity_image, schoolId);
      const finalImagePath = sanitizedImage.provided ? sanitizedImage.value : null;
      uploadedImagePath = finalImagePath;

      const result = await StudentModel.addBulkActivities(schoolId, {
        classId: resolvedClassId,
        sectionId: resolvedSectionId,
        studentId: resolvedStudentId,
        date: cleanDate,
        activity_description: cleanDesc,
        activity_image: finalImagePath,
        branchId,
        teacherId,
      });

      const shouldNotify = notify_parents !== false;
      if (shouldNotify && result.createdActivities.length > 0) {
        setImmediate(() => {
          AdminStudentController._notifyParentsOnBulkActivitiesAdded(
            schoolId,
            branchId,
            result.createdActivities
          ).catch((err) => {
            console.error('[Async Bulk Activity Notification Error]:', err.message);
          });
        });
      }

      const count = result.studentCount;
      const message =
        count === 1
          ? 'Activity sent to 1 student successfully.'
          : `Activity sent to ${count} students successfully.`;

      return ApiResponse.success(res, message, {
        count,
        batch_id: result.batchId,
        targetScope: result.targetScope,
        activity_image: finalImagePath,
        activities: result.createdActivities.slice(0, 50),
        notification: { queued: shouldNotify },
      });
    } catch (error) {
      if (uploadedImagePath) {
        await AdminStudentController._safeDeleteUnreferencedActivityImage(uploadedImagePath, {
          schoolId,
          branchId,
        });
      }
      if (error.statusCode) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async getActivitiesList(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      const teacherId = AdminStudentController._resolveTeacherScopeId(req);
      const {
        classId = '',
        class_id = '',
        sectionId = '',
        section_id = '',
        search = '',
        date = '',
        fromDate = '',
        toDate = '',
        studentId = '',
        page = 1,
        limit = 20,
      } = req.query;

      const result = await StudentModel.getActivitiesList(schoolId, {
        branchId,
        teacherId,
        classId: classId || class_id,
        sectionId: sectionId || section_id,
        search,
        date,
        fromDate,
        toDate,
        studentId,
        page,
        limit,
      });

      return ApiResponse.success(res, 'Student activities fetched successfully.', result);
    } catch (error) {
      next(error);
    }
  }

  static async updateActivity(req, res, next) {
    let newlyUploadedImagePath = null;
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.branchId;
    const teacherId = AdminStudentController._resolveTeacherScopeId(req);

    try {
      const activityId = req.params.activityId;
      const {
        date,
        activity_description,
        activity_image,
        remove_image = false,
        apply_to_batch = false,
      } = req.body;

      const cleanDate = AdminStudentController._parseActivityDate(date);
      const cleanDesc = String(activity_description || '').trim();
      if (!cleanDate || !cleanDesc) {
        return ApiResponse.error(res, 'Valid activity date (YYYY-MM-DD) and description are required.', null, 400);
      }

      const existing = await StudentModel.getActivityById(activityId, schoolId, branchId, teacherId);
      if (!existing) {
        return ApiResponse.error(res, 'Activity record not found.', null, 404);
      }

      let nextImageForUpdate = undefined;
      let shouldDeleteOldImage = false;

      if (remove_image === true || activity_image === null || activity_image === '') {
        nextImageForUpdate = null;
        shouldDeleteOldImage = true;
      } else if (activity_image !== undefined) {
        const sanitizedImage = AdminStudentController._sanitizeActivityImagePath(activity_image, schoolId);
        nextImageForUpdate = sanitizedImage.value;
        if (nextImageForUpdate && nextImageForUpdate !== existing.activity_image) {
          newlyUploadedImagePath = nextImageForUpdate;
          shouldDeleteOldImage = true;
        } else if (nextImageForUpdate === null && existing.activity_image) {
          shouldDeleteOldImage = true;
        }
      }

      const finalImage =
        nextImageForUpdate === undefined ? existing.activity_image || null : nextImageForUpdate;
      const shouldApplyToBatch = apply_to_batch === true && Boolean(existing.batch_id);

      if (shouldApplyToBatch) {
        const { affectedRows, previousImages } = await StudentModel.updateActivityBatch(
          existing.batch_id,
          schoolId,
          {
            date: cleanDate,
            activity_description: cleanDesc,
            activity_image: nextImageForUpdate,
          },
          { branchId, teacherId }
        );

        if (affectedRows === 0) {
          if (newlyUploadedImagePath) {
            await AdminStudentController._safeDeleteUnreferencedActivityImage(newlyUploadedImagePath, {
              schoolId,
              branchId: existing.branch_id || branchId,
            });
          }
          return ApiResponse.error(res, 'Activity batch not found or update failed.', null, 404);
        }

        if (shouldDeleteOldImage && previousImages.length > 0) {
          const imagesToCheck = previousImages.filter((img) => img && img !== finalImage);
          await Promise.all(
            imagesToCheck.map((img) =>
              AdminStudentController._safeDeleteUnreferencedActivityImage(img, {
                schoolId,
                branchId: existing.branch_id || branchId,
              })
            )
          );
        }

        return ApiResponse.success(
          res,
          `Updated activity for ${affectedRows} ${affectedRows === 1 ? 'student' : 'students'}.`,
          {
            activity: {
              id: Number(existing.id),
              student_id: Number(existing.student_id),
              batch_id: existing.batch_id,
              batch_count: Number(existing.batch_count || affectedRows),
              date: cleanDate,
              activity_description: cleanDesc,
              activity_image: finalImage,
            },
            updatedCount: affectedRows,
            appliedToBatch: true,
          }
        );
      }

      const updated = await StudentModel.updateActivity(
        activityId,
        schoolId,
        {
          date: cleanDate,
          activity_description: cleanDesc,
          activity_image: nextImageForUpdate,
        },
        branchId,
        teacherId
      );
      if (!updated) {
        if (newlyUploadedImagePath) {
          await AdminStudentController._safeDeleteUnreferencedActivityImage(newlyUploadedImagePath, {
            schoolId,
            branchId: existing.branch_id || branchId,
          });
        }
        return ApiResponse.error(res, 'Activity record not found or update failed.', null, 404);
      }

      if (shouldDeleteOldImage && existing.activity_image && existing.activity_image !== finalImage) {
        await AdminStudentController._safeDeleteUnreferencedActivityImage(existing.activity_image, {
          schoolId,
          branchId: existing.branch_id || branchId,
        });
      }

      return ApiResponse.success(res, 'Activity updated successfully.', {
        activity: {
          id: Number(existing.id),
          student_id: Number(existing.student_id),
          batch_id: existing.batch_id || null,
          batch_count: Number(existing.batch_count || 1),
          date: cleanDate,
          activity_description: cleanDesc,
          activity_image: finalImage,
        },
        updatedCount: 1,
        appliedToBatch: false,
      });
    } catch (error) {
      if (newlyUploadedImagePath) {
        await AdminStudentController._safeDeleteUnreferencedActivityImage(newlyUploadedImagePath, {
          schoolId,
          branchId,
        });
      }
      if (error.statusCode) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async deleteActivity(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const activityId = req.params.activityId;
      const branchId = scope.branchId;
      const teacherId = AdminStudentController._resolveTeacherScopeId(req);

      const rawScope = req.query?.scope ?? req.body?.scope ?? 'single';
      const deleteScope = String(rawScope).trim().toLowerCase();
      if (deleteScope !== 'single' && deleteScope !== 'batch') {
        return ApiResponse.error(res, 'Invalid delete scope. Allowed values: single, batch.', null, 400);
      }

      const existing = await StudentModel.getActivityById(activityId, schoolId, branchId, teacherId);
      if (!existing) {
        return ApiResponse.error(res, 'Activity record not found.', null, 404);
      }

      if (deleteScope === 'batch' && existing.batch_id) {
        const { affectedRows, previousImages } = await StudentModel.deleteActivityBatch(
          existing.batch_id,
          schoolId,
          { branchId, teacherId }
        );
        if (affectedRows === 0) {
          return ApiResponse.error(res, 'Activity batch delete failed or not found.', null, 400);
        }

        await Promise.all(
          previousImages.map((img) =>
            AdminStudentController._safeDeleteUnreferencedActivityImage(img, {
              schoolId,
              branchId: existing.branch_id || branchId,
            })
          )
        );

        return ApiResponse.success(
          res,
          `Deleted activity for ${affectedRows} ${affectedRows === 1 ? 'student' : 'students'}.`,
          {
            deletedCount: affectedRows,
            deletedBatch: true,
            batch_id: existing.batch_id,
          }
        );
      }

      const deleted = await StudentModel.deleteActivity(activityId, schoolId, branchId, teacherId);
      if (!deleted) {
        return ApiResponse.error(res, 'Activity record delete failed or not found.', null, 400);
      }

      if (existing.activity_image) {
        await AdminStudentController._safeDeleteUnreferencedActivityImage(existing.activity_image, {
          schoolId,
          branchId: existing.branch_id || branchId,
        });
      }

      return ApiResponse.success(res, 'Activity deleted successfully.', {
        deletedCount: 1,
        deletedBatch: false,
      });
    } catch (error) {
      next(error);
    }
  }

  static async promoteStudents(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const promotedBy = req.user?.userId || req.user?.id || null;
      const branchId = scope.branchId;
      const {
        from_academic_year,
        to_academic_year,
        to_class_id,
        to_section_id = null,
        students = [],
      } = req.body;

      if (!Array.isArray(students) || students.length === 0) {
        return ApiResponse.error(res, 'Please select at least one student to process.', null, 400);
      }

      // Promotion status numeric codes: 1 = Promote, 2 = Detained/Repeat, 3 = Hold, 4 = Graduated, 5 = Assign Held
      const needsTargetClass = students.some((s) => Number(s.promotion_status ?? 1) === 1);

      if (!to_academic_year || (needsTargetClass && !to_class_id)) {
        return ApiResponse.error(
          res,
          'Target academic year and target class are required.',
          null,
          400
        );
      }

      const isSameYear =
        from_academic_year && String(from_academic_year) === String(to_academic_year);
      const allowsSameYearHoldUpdate = students.every((s) =>
        [3, 5].includes(Number(s.promotion_status))
      );

      if (isSameYear && !allowsSameYearHoldUpdate) {
        return ApiResponse.error(
          res,
          'Target academic year must be different from the current academic year.',
          null,
          400
        );
      }

      const result = await StudentModel.promoteStudents(schoolId, {
        fromAcademicYear: from_academic_year ? Number(from_academic_year) : null,
        toAcademicYear: Number(to_academic_year),
        toClassId: to_class_id ? Number(to_class_id) : null,
        toSectionId: to_section_id ? Number(to_section_id) : null,
        students,
        promotedBy,
        branchId,
      });

      return ApiResponse.success(
        res,
        `${result.promotedCount} student record(s) processed successfully.`,
        result
      );
    } catch (error) {
      if (error && error.statusCode === 400) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  static async getPromotionTargetStatus(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      const toAcademicYear =
        req.query?.toAcademicYear || req.query?.to_academic_year || req.query?.academicYear || '';
      const toClassId = req.query?.toClassId || req.query?.to_class_id || req.query?.classId || '';

      if (!toAcademicYear || !toClassId) {
        return ApiResponse.success(res, 'Target promotion status fetched.', {
          sections: [],
          totalCapacity: 0,
          totalEnrolled: 0,
          totalRemaining: 0,
          heldCount: 0,
        });
      }

      const statusData = await StudentModel.getPromotionTargetStatus(schoolId, {
        toAcademicYear: Number(toAcademicYear),
        toClassId: Number(toClassId),
        branchId,
      });

      return ApiResponse.success(res, 'Target promotion status fetched successfully.', statusData);
    } catch (error) {
      next(error);
    }
  }

  static async getPromotionHistory(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      const { fromAcademicYear = '', toAcademicYear = '', classId = '' } = req.query;

      const history = await StudentModel.getPromotionHistory(schoolId, {
        branchId,
        fromAcademicYear,
        toAcademicYear,
        classId,
      });

      return ApiResponse.success(res, 'Promotion history fetched successfully.', { history });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = AdminStudentController;
