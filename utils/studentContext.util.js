const ApiResponse = require('./api.response');
const ParentModel = require('../models/parent.model');

const getNormalizedRole = (user) =>
  String(user?.roleName || user?.role_name || user?.userType || user?.role || '')
    .toLowerCase()
    .trim();

const isParentUser = (user) => {
  if (!user) return false;
  const role = getNormalizedRole(user);
  return user.portalType === 'ParentPortal' || role === 'parent' || Boolean(user.parentId);
};

const isStudentUser = (user) => {
  if (!user || isParentUser(user)) return false;
  const role = getNormalizedRole(user);
  return user.portalType === 'StudentPortal' || role === 'student';
};

const requireStudentRole = (req, res, next) => {
  if (!isStudentUser(req.user)) {
    return ApiResponse.error(res, 'Access denied. Student portal credentials required.', null, 403);
  }
  return next();
};

const requireParentRole = (req, res, next) => {
  if (!isParentUser(req.user)) {
    return ApiResponse.error(res, 'Access denied. Parent portal credentials required.', null, 403);
  }
  return next();
};

const resolveStudentSelfContext = async (req) => {
  const schoolId = Number(req.user?.schoolId || req.user?.school_id);
  if (!schoolId) {
    const err = new Error('School context required. Please log in again.');
    err.statusCode = 401;
    throw err;
  }

  if (!isStudentUser(req.user)) {
    const err = new Error('Access denied. Student portal credentials required.');
    err.statusCode = 403;
    throw err;
  }

  const studentId = Number(req.user?.studentId || req.user?.userId || req.user?.id) || null;
  if (!studentId) {
    const err = new Error('Student profile not found.');
    err.statusCode = 404;
    throw err;
  }

  const student = await ParentModel.getChildFullProfile(studentId, schoolId);
  if (!student) {
    const err = new Error('Student profile not found.');
    err.statusCode = 404;
    throw err;
  }

  return {
    schoolId,
    studentId,
    branchId: student?.branch_id || req.branchId || req.user?.branch_id || null,
    classId: student?.class || null,
    academicYearId: student?.academic_year || null,
    student,
  };
};

const resolveParentChildContext = async (req) => {
  const schoolId = Number(req.user?.schoolId || req.user?.school_id);
  if (!schoolId) {
    const err = new Error('School context required. Please log in again.');
    err.statusCode = 401;
    throw err;
  }

  if (!isParentUser(req.user)) {
    const err = new Error('Access denied. Parent portal credentials required.');
    err.statusCode = 403;
    throw err;
  }

  const parentId = req.user.parentId || req.user.userId;
  const parentAccountId = Number(req.user.parentAccountId) || null;
  let children = [];
  if (parentAccountId) {
    children = await ParentModel.getChildrenByAccountInSchool(parentAccountId, schoolId);
  } else {
    const parent = await ParentModel.findAuthProfileById(parentId);
    children = parent?.children || [];
  }

  const requestedId =
    req.query?.student_id !== undefined && req.query?.student_id !== ''
      ? Number(req.query.student_id)
      : req.user?.studentId
      ? Number(req.user.studentId)
      : null;

  let studentId = null;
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

  if (!studentId) {
    const err = new Error('No linked child student found.');
    err.statusCode = 404;
    throw err;
  }

  const student = await ParentModel.getChildFullProfile(studentId, schoolId);
  return {
    schoolId,
    parentId,
    studentId,
    branchId: student?.branch_id || req.branchId || req.user?.branch_id || null,
    classId: student?.class || null,
    academicYearId: student?.academic_year || null,
    student,
  };
};

module.exports = {
  isParentUser,
  isStudentUser,
  requireStudentRole,
  requireParentRole,
  resolveStudentSelfContext,
  resolveParentChildContext,
};
