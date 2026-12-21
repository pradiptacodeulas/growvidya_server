const ParentModel = require('../models/parent.model');
const ApiResponse = require('../utils/api.response');
const { isNoticeVisibleToParent } = require('../utils/noticeAudience.util');

class ParentChildController {
  // Helper to determine studentId with IDOR protection (scoped to parentAccountId within active school)
  static async getActiveStudentId(req) {
    const parentId = req.user.parentId || req.user.userId;
    const parentAccountId = Number(req.user.parentAccountId) || null;
    const requestedStudentId = req.query.student_id
      ? Number(req.query.student_id)
      : req.body.student_id
      ? Number(req.body.student_id)
      : req.user.studentId
      ? Number(req.user.studentId)
      : null;

    const children = parentAccountId
      ? await ParentModel.getChildrenByAccountInSchool(parentAccountId, req.user.schoolId)
      : await ParentModel.getChildrenByParentId(parentId, req.user.schoolId);
    if (!children || children.length === 0) return null;

    if (requestedStudentId) {
      const isOwned = children.some((c) => Number(c.id) === requestedStudentId);
      if (isOwned) return requestedStudentId;
      return null; // IDOR guard: requested student does not belong to this parent
    }

    return children[0].id;
  }

  static async resolveActiveChildBranchId(req, schoolId) {
    const { pool } = require('../config/db.config');
    let branchId = req.branchId || req.user?.branch_id || req.user?.branchId || null;
    const studentId = await ParentChildController.getActiveStudentId(req);
    if (studentId && schoolId) {
      const [studentRows] = await pool
        .query(`SELECT branch_id FROM student_master WHERE id = ? AND school_id = ? LIMIT 1`, [
          studentId,
          schoolId,
        ])
        .catch(() => [[]]);
      if (studentRows && studentRows[0]?.branch_id) {
        branchId = Number(studentRows[0].branch_id);
      }
    }
    return branchId ? Number(branchId) : null;
  }

  /**
   * Get Academic Years for Parent
   */
  static async getAcademicYears(req, res, next) {
    try {
      const AcademicModel = require('../models/academic.model');
      const schoolId = req.user?.schoolId;
      const childBranchId = await ParentChildController.resolveActiveChildBranchId(req, schoolId);
      const data = await AcademicModel.getAcademicYears(schoolId, childBranchId);
      return ApiResponse.success(res, 'Academic years fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Active Child Profile
   */
  static async getProfile(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const student = await ParentModel.getChildFullProfile(studentId, req.user.schoolId);
      if (!student) {
        return ApiResponse.error(res, 'Student profile not found.', null, 404);
      }

      return ApiResponse.success(res, 'Child profile fetched successfully.', student);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update Child Profile
   */
  static async updateProfile(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const updated = await ParentModel.updateChildProfile(
        studentId,
        req.user.schoolId,
        req.user.id || req.user.parentId,
        req.body
      );

      return ApiResponse.success(res, 'Student profile updated successfully.', updated);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Active Child Attendance Summary & Logs
   */
  static async getAttendance(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const schoolId = req.user?.schoolId;
      const { month, year, academic_year_id } = req.query;

      const data = await ParentModel.getChildAttendance(studentId, schoolId, { month, year, academic_year_id });
      return ApiResponse.success(res, 'Attendance fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Active Child Fee Invoices & Payments
   */
  static async getFees(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const schoolId = req.user?.schoolId;
      const data = await ParentModel.getChildFees(studentId, schoolId);
      return ApiResponse.success(res, 'Fee invoices fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Pay Child Fee (Parent Portal Online Payment)
   */
  static async payFee(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const schoolId = req.user?.schoolId;
      const {
        invoiceId,
        amountPaid,
        paymentMethod,
        referenceNo,
        notes,
        receiptFile,
        receipt_file,
        bankName,
      } = req.body;

      if (!invoiceId || !amountPaid) {
        return ApiResponse.error(res, 'Invoice ID and Amount Paid are required.', null, 400);
      }

      const parsedAmount = parseFloat(amountPaid);
      if (isNaN(parsedAmount) || parsedAmount <= 0) {
        return ApiResponse.error(res, 'Please provide a valid payment amount greater than zero.', null, 400);
      }

      const isRazorpayTx = Boolean(req.body.razorpay_signature || req.body.razorpaySignature);
      const resolvedPaymentMethod =
        String(paymentMethod || '').trim() || (isRazorpayTx ? 'Razorpay' : '');
      if (!resolvedPaymentMethod) {
        return ApiResponse.error(res, 'Payment method is required.', null, 400);
      }

      const AdminFeesModel = require('../models/adminFees.model');
      const invoice = await AdminFeesModel.getInvoiceById(Number(invoiceId), schoolId);
      if (!invoice || Number(invoice.student_id) !== Number(studentId)) {
        return ApiResponse.error(res, 'Invoice not found or does not belong to this student.', null, 404);
      }

      const dueAmount = Math.round(parseFloat(invoice.due_amount) * 100) / 100;
      const roundedPaid = Math.round(parsedAmount * 100) / 100;

      if (dueAmount <= 0 || String(invoice.status || '').toLowerCase() === 'paid') {
        return ApiResponse.error(res, 'This invoice has already been paid in full.', null, 400);
      }

      if (roundedPaid > dueAmount + 0.001) {
        return ApiResponse.error(
          res,
          `Payment amount (₹${roundedPaid.toFixed(2)}) cannot exceed the outstanding balance due (₹${dueAmount.toFixed(2)}).`,
          null,
          400
        );
      }

      const isPartialAllowed = AdminFeesModel.isPartialPaymentAllowed(invoice.allow_partial_payment) === 1;

      if (!isPartialAllowed && Math.abs(roundedPaid - dueAmount) > 0.001) {
        return ApiResponse.error(
          res,
          `Partial payment is not allowed for this fee structure. You must pay the full outstanding amount of ₹${dueAmount.toFixed(2)}.`,
          null,
          400
        );
      }

      // Verify Razorpay payment signature if online gateway transaction
      if (req.body.razorpay_signature || req.body.razorpaySignature) {
        const orderId = req.body.razorpay_order_id || req.body.razorpayOrderId;
        const paymentId = req.body.razorpay_payment_id || req.body.razorpayPaymentId || referenceNo;
        const signature = req.body.razorpay_signature || req.body.razorpaySignature;
        const { getRazorpayConfig } = require('../config/razorpay.config');
        const razorpayConfig = await getRazorpayConfig();
        if (!razorpayConfig || !razorpayConfig.keySecret) {
          return ApiResponse.error(
            res,
            'Online payment verification is unavailable because Razorpay credentials are not configured.',
            null,
            503
          );
        }
        const crypto = require('crypto');
        const expectedSignature = crypto
          .createHmac('sha256', razorpayConfig.keySecret)
          .update(`${orderId}|${paymentId}`)
          .digest('hex');

        if (expectedSignature !== signature) {
          return ApiResponse.error(res, 'Invalid payment signature verification failed.', null, 400);
        }
      }

      const finalReceiptFile = receiptFile || receipt_file || null;
      const paymentStatus = finalReceiptFile ? 'Pending Verification' : 'Success';
      const cleanNotes = typeof notes === 'string' && notes.trim() ? notes.trim() : null;

      const result = await AdminFeesModel.recordPayment({
        schoolId,
        studentId,
        invoiceId: Number(invoiceId),
        amountPaid: parsedAmount,
        paymentMethod: resolvedPaymentMethod,
        referenceNo: referenceNo || `TXN-P-${Date.now()}`,
        bankName: bankName || null,
        notes: cleanNotes,
        collectedBy: req.user.id || 0,
        receiptFile: finalReceiptFile,
        status: paymentStatus,
      });

      const message = finalReceiptFile
        ? 'Payment receipt submitted successfully and is pending verification.'
        : 'Fee payment completed successfully.';
      return ApiResponse.success(res, message, result);
    } catch (error) {
      if (error && (error.statusCode === 400 || error.statusCode === 404)) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  /**
   * Get Child Exam Results
   */
  static async getExamResults(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const data = await ParentModel.getChildExamResults(studentId, req.user.schoolId);
      return ApiResponse.success(res, 'Child exam results fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Child Syllabus
   */
  static async getSyllabus(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const student = await ParentModel.getChildFullProfile(studentId, req.user.schoolId);
      const classId = student ? (student.class || student.class_id || student.classId) : null;
      const branchId = student ? (student.branch_id || student.branchId || null) : null;

      const data = await ParentModel.getChildSyllabus(studentId, req.user.schoolId, classId, branchId, req.query);
      return ApiResponse.success(res, 'Child syllabus fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Child Study Materials
   */
  static async getStudyMaterials(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const student = await ParentModel.getChildFullProfile(studentId, req.user.schoolId);
      const classId = student ? (student.class || student.class_id || student.classId) : null;
      const branchId = student ? (student.branch_id || student.branchId || null) : null;

      const hasPagination =
        (req.query.page !== undefined && req.query.page !== '') ||
        (req.query.limit !== undefined && req.query.limit !== '');
      const options = hasPagination
        ? {
            branchId,
            page: req.query.page,
            limit: req.query.limit,
            search: req.query.search || '',
            materialTypeId: req.query.material_type_id ?? req.query.materialTypeId ?? '',
            subjectId: req.query.subject_id ?? req.query.subjectId ?? '',
          }
        : { branchId };

      const data = await ParentModel.getChildStudyMaterials(studentId, req.user.schoolId, classId, options);
      return ApiResponse.success(res, 'Child study materials fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Material Types
   */
  static async getMaterialTypes(req, res, next) {
    try {
      const AcademicModel = require('../models/academic.model');
      const schoolId = req.user?.schoolId;
      const childBranchId = await ParentChildController.resolveActiveChildBranchId(req, schoolId);
      const data = await AcademicModel.getMaterialTypes(schoolId, { branchId: childBranchId });
      return ApiResponse.success(res, 'Material types fetched successfully.', data?.material_types || data || []);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Child Timetable
   */
  static async getTimetable(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const schoolId = req.user.schoolId;
      const student = await ParentModel.getChildFullProfile(studentId, schoolId);
      const classId = student ? student.class : null;
      const sectionId = student ? student.section : null;
      const branchId = student ? student.branch_id : null;

      let data = await ParentModel.getChildTimetable(studentId, schoolId, classId, sectionId, branchId);

      // If no routines found for specific section, try class-level routines
      if ((!data || data.length === 0) && classId && sectionId) {
        const classRoutines = await ParentModel.getChildTimetable(studentId, schoolId, classId, null, branchId);
        if (classRoutines && classRoutines.length > 0) {
          data = classRoutines;
        }
      }

      const AcademicModel = require('../models/academic.model');
      const rawDays = await AcademicModel.getDays(schoolId, branchId);
      const days = (rawDays || []).filter((d) => Number(d.status) === 1);

      return ApiResponse.success(res, 'Child timetable fetched successfully.', {
        routines: data || [],
        days,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Child Transport
   */
  static async getTransport(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const data = await ParentModel.getChildTransport(studentId, req.user.schoolId);
      return ApiResponse.success(res, 'Child transport fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Child Hostel
   */
  static async getHostel(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const data = await ParentModel.getChildHostel(studentId, req.user.schoolId);
      return ApiResponse.success(res, 'Child hostel fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Child Medical History
   */
  static async getMedical(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const data = await ParentModel.getChildMedical(studentId, req.user.schoolId);
      return ApiResponse.success(res, 'Child medical history fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Child Activity Log
   */
  static async getActivities(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const data = await ParentModel.getChildActivities(studentId, req.user.schoolId);
      return ApiResponse.success(res, 'Child activities fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get Child Uploaded Documents
   */
  static async getDocuments(req, res, next) {
    try {
      const studentId = await ParentChildController.getActiveStudentId(req);
      if (!studentId) {
        return ApiResponse.error(res, 'No linked child student found.', null, 404);
      }

      const hasPagination =
        (req.query.page !== undefined && req.query.page !== '') ||
        (req.query.limit !== undefined && req.query.limit !== '');
      const options = hasPagination
        ? { page: req.query.page, limit: req.query.limit }
        : {};

      const data = await ParentModel.getChildDocuments(studentId, req.user.schoolId, options);
      return ApiResponse.success(res, 'Child documents fetched successfully.', data);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get School Events for Parent
   */
  static async getEvents(req, res, next) {
    try {
      const AnnouncementModel = require('../models/announcement.model');
      const schoolId = req.user?.schoolId || req.user?.school_id;
      if (!schoolId) {
        return ApiResponse.error(res, 'Authentication required: school ID missing.', null, 401);
      }
      const childBranchId = await ParentChildController.resolveActiveChildBranchId(req, schoolId);
      const data = await AnnouncementModel.getAllEvents(schoolId, childBranchId);
      const activeEvents = (data || []).filter((e) => Number(e.status ?? 1) === 1);
      return ApiResponse.success(res, 'School events fetched successfully.', activeEvents);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get School Notices for Parent
   */
  static async getNotices(req, res, next) {
    try {
      const AnnouncementModel = require('../models/announcement.model');
      const { pool } = require('../config/db.config');
      const schoolId = req.user?.schoolId || req.user?.school_id;
      if (!schoolId) {
        return ApiResponse.error(res, 'Authentication required: school ID missing.', null, 401);
      }
      const studentId = await ParentChildController.getActiveStudentId(req);
      const parentId = Number(req.user?.parentId || req.user?.userId || req.user?.id);
      const parentAccountId = Number(req.user?.parentAccountId) || null;
      const parentIds = parentAccountId
        ? await ParentModel.getActiveProfileIdsInSchool(parentAccountId, schoolId)
        : [parentId].filter(Boolean);

      // Fetch student's enrolled class, section and branch_id
      let studentClass = null;
      let studentSection = null;
      let branchId = req.branchId || req.user?.branch_id || null;
      if (studentId) {
        const [studentRows] = await pool.query(
          `SELECT class, section, branch_id FROM student_master WHERE id = ? AND school_id = ?`,
          [studentId, schoolId]
        ).catch(() => [[]]);
        if (studentRows && studentRows[0]) {
          studentClass = Number(studentRows[0].class);
          studentSection = Number(studentRows[0].section);
          if (studentRows[0].branch_id) branchId = studentRows[0].branch_id;
        }
      }

      const allNotices = await AnnouncementModel.getAllNotices(schoolId, branchId, true);

      // Strictly honors Parent role targeting (Student-only notices do not bleed into Parent portal)
      const filtered = (allNotices || []).filter((n) =>
        isNoticeVisibleToParent(n, {
          parentId,
          parentIds,
          classId: studentClass,
          sectionId: studentSection,
        })
      );

      const hasPagination =
        (req.query.page !== undefined && req.query.page !== '') ||
        (req.query.limit !== undefined && req.query.limit !== '');

      if (!hasPagination) {
        return ApiResponse.success(res, 'School notices fetched successfully.', filtered);
      }

      const rawSearch = String(req.query.search || '').trim().toLowerCase();
      const searched = rawSearch
        ? filtered.filter((n) => {
            const titleText = String(n.title || '').toLowerCase();
            const plainMsg = String(n.message || '')
              .replace(/<[^>]*>/g, ' ')
              .replace(/&nbsp;/gi, ' ')
              .toLowerCase();
            return titleText.includes(rawSearch) || plainMsg.includes(rawSearch);
          })
        : filtered;

      const safePage = Math.max(1, parseInt(req.query.page, 10) || 1);
      const safeLimit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 12));
      const total = searched.length;
      const totalPages = Math.ceil(total / safeLimit) || 1;
      const offset = (safePage - 1) * safeLimit;
      const items = searched.slice(offset, offset + safeLimit);

      return ApiResponse.success(res, 'School notices fetched successfully.', {
        items,
        pagination: {
          total,
          page: safePage,
          limit: safeLimit,
          totalPages,
          hasMore: safePage < totalPages,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get School Holidays for Parent (scoped to active child's campus + school-wide holidays)
   */
  static async getHolidays(req, res, next) {
    try {
      const AnnouncementModel = require('../models/announcement.model');
      const { pool } = require('../config/db.config');
      const schoolId = req.user?.schoolId || req.user?.school_id;
      if (!schoolId) {
        return ApiResponse.error(res, 'Authentication required: school ID missing.', null, 401);
      }

      const studentId = await ParentChildController.getActiveStudentId(req);
      let branchId = req.branchId || req.user?.branch_id || null;

      if (studentId) {
        const [studentRows] = await pool
          .query(`SELECT branch_id FROM student_master WHERE id = ? AND school_id = ?`, [
            studentId,
            schoolId,
          ])
          .catch(() => [[]]);
        if (studentRows && studentRows[0] && studentRows[0].branch_id) {
          branchId = studentRows[0].branch_id;
        }
      }

      const holidays = await AnnouncementModel.getAllHolidays(schoolId, branchId);
      const activeHolidays = (holidays || []).filter((h) => Number(h.status ?? 1) === 1);

      return ApiResponse.success(res, 'School holidays fetched successfully.', activeHolidays);
    } catch (error) {
      next(error);
    }
  }
}

module.exports = ParentChildController;
