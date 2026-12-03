const ApiResponse = require('../utils/api.response');
const ParentModel = require('../models/parent.model');
const InventoryCatalogModel = require('../models/inventoryCatalog.model');
const InventoryIssueModel = require('../models/inventoryIssue.model');

class StudentInventoryController {
  static async resolveStudentContext(req) {
    const schoolId = Number(req.user?.schoolId || req.user?.school_id);
    if (!schoolId) {
      const err = new Error('School context required. Please log in again.');
      err.statusCode = 401;
      throw err;
    }

    const roleLower = String(req.user?.roleName || req.user?.userType || req.user?.role || '').toLowerCase().trim();
    const isParentPortal = Boolean(
      req.user?.portalType === 'ParentPortal' || req.user?.parentId || roleLower === 'parent'
    );
    const isStudentPortal = Boolean(
      !isParentPortal &&
        (req.user?.portalType === 'StudentPortal' || roleLower === 'student')
    );

    let studentId = null;
    if (isParentPortal) {
      const parentId = req.user.parentId || req.user.userId;
      const parent = await ParentModel.findAuthProfileById(parentId);
      const children = parent?.children || [];
      const requestedId =
        req.query.student_id !== undefined && req.query.student_id !== ''
          ? Number(req.query.student_id)
          : null;
      if (requestedId !== null) {
        if (!Number.isInteger(requestedId) || requestedId <= 0) {
          const err = new Error('Invalid student_id parameter.');
          err.statusCode = 400;
          throw err;
        }
        const matched = children.find((c) => Number(c.id) === requestedId);
        if (!matched) {
          const err = new Error('Forbidden: You are not authorized to access this student profile.');
          err.statusCode = 403;
          throw err;
        }
        studentId = Number(matched.id);
      } else {
        studentId = children[0] ? Number(children[0].id) : null;
      }
    } else if (isStudentPortal) {
      // Student portal users are strictly pinned to their own authenticated studentId (never trust req.query.student_id)
      studentId = Number(req.user?.studentId || req.user?.userId || req.user?.id) || null;
    } else {
      // Admin / Super Admin preview
      studentId = Number(req.query.student_id || req.user?.studentId) || null;
    }

    if (!studentId) {
      const err = new Error('Student profile not found.');
      err.statusCode = 404;
      throw err;
    }

    const student = await ParentModel.getChildFullProfile(studentId, schoolId);
    return {
      schoolId,
      studentId,
      branchId: student?.branch_id || req.branchId || req.user?.branch_id || null,
      classId: student?.class || null,
      academicYearId: student?.academic_year || null,
      student,
    };
  }

  static async getMyKitsAndIssues(req, res, next) {
    try {
      const ctx = await StudentInventoryController.resolveStudentContext(req);
      const [issues, applicableKits, noDues] = await Promise.all([
        InventoryIssueModel.getIssues(ctx.schoolId, null, {
          recipientType: 'STUDENT',
          studentId: ctx.studentId,
        }),
        InventoryCatalogModel.getKitBundles(ctx.schoolId, ctx.branchId, {
          classId: ctx.classId,
        }),
        InventoryIssueModel.checkNoDues(ctx.schoolId, {
          recipientType: 'STUDENT',
          recipientId: ctx.studentId,
        }),
      ]);

      return ApiResponse.success(res, 'Student inventory kits, issuances, and dues loaded.', {
        studentId: ctx.studentId,
        issues,
        applicableKits,
        noDues,
      });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = StudentInventoryController;
