const { verifyToken } = require('../utils/jwt.util');
const config = require('../config/app.config');
const ApiResponse = require('../utils/api.response');
const { resolveActiveStudentRecord } = require('../utils/studentSession.util');
const SessionRevocationService = require('../services/sessionRevocation.service');

/**
 * Determine whether a decoded JWT is a restricted non-session token
 * (password reset, onboarding handover, email verification, or SaaS admin)
 * that must never be accepted by school portal routes.
 */
function isDisallowedSchoolSessionToken(decoded) {
  if (!decoded || typeof decoded !== 'object') return true;
  if (decoded.purpose) return true;
  if (decoded.type === 'onboarding_handover') return true;
  if (decoded.portalType === 'SaaSAdminPortal') return true;
  return false;
}

/**
 * Universal Authentication Middleware
 * Supports:
 * 1. Mobile Apps / API Clients: via 'Authorization: Bearer <token>' header
 * 2. Web Browser Clients: via HTTP-Only session cookies ('growvidya_session' / 'token')
 */
async function authMiddleware(req, res, next) {
  try {
    let token = null;
    let authSource = 'none';

    // 1. Mobile & REST API Clients: Check HTTP Authorization Header
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
      token = req.headers.authorization.split(' ')[1];
      authSource = 'bearer_header';
    }
    // 2. Query param token (restricted to safe read-only GET/HEAD file previews & downloads)
    else if (req.query?.token && (req.method === 'GET' || req.method === 'HEAD')) {
      token = req.query.token;
      authSource = 'query_token';
    }
    // 3. Web Browser Sessions: Check Cookies strictly scoped to the target portal
    else if (req.cookies || req.signedCookies) {
      const getCookie = (name) => req.cookies?.[name] || req.signedCookies?.[name];
      const url = (req.baseUrl || '') + (req.path || '') + (req.originalUrl || '');

      const portalHeader = req.headers['x-portal-type'];
      const isTeacherPortal = portalHeader === 'TeacherPortal' || url.includes('/v1/teacher/') || url.includes('/teacheraccount');
      const isParentPortal = portalHeader === 'ParentPortal' || url.includes('/v1/parent/') || url.includes('/parentchild') || url.includes('/parentaccount');
      const isStudentPortal = portalHeader === 'StudentPortal' || url.includes('/v1/student/') || url.includes('/studentaccount');
      const isAdminPortal = !isTeacherPortal && !isParentPortal && !isStudentPortal && (url.includes('/v1/admin/') || url.includes('/admin/'));

      const isExplicitPortalRequest = isTeacherPortal || isParentPortal || isStudentPortal || isAdminPortal;

      if (isTeacherPortal) {
        token = getCookie('growvidya_teacher_session');
      } else if (isParentPortal) {
        token = getCookie('growvidya_parent_session');
      } else if (isStudentPortal) {
        token = getCookie('growvidya_student_session');
      } else if (isAdminPortal) {
        token = getCookie('growvidya_admin_session') || getCookie(config.cookie?.name || 'growvidya_session');
      }

      // Only fall back across portal cookies on shared multi-portal endpoints
      // (e.g. /messages, /notifications, /upload, /common) — never bleed across explicit portals.
      if (!token && !isExplicitPortalRequest) {
        token =
          getCookie('growvidya_admin_session') ||
          getCookie(config.cookie?.name || 'growvidya_session') ||
          getCookie('growvidya_teacher_session') ||
          getCookie('growvidya_parent_session') ||
          getCookie('growvidya_student_session') ||
          getCookie('token') ||
          getCookie('session_token') ||
          null;
      }
      if (token) {
        authSource = 'session_cookie';
      }
    }

    if (!token) {
      return ApiResponse.error(
        res,
        'Access denied. Authentication required. Please provide a Bearer token or sign in to establish a session.',
        null,
        401
      );
    }

    const decoded = verifyToken(token);
    if (!decoded || isDisallowedSchoolSessionToken(decoded)) {
      return ApiResponse.error(res, 'Invalid or expired authentication session/token.', null, 401);
    }

    // Reject sessions revoked by logout, reuse detection, or password change / reset
    if (decoded.sid && SessionRevocationService.isSessionFamilyRevoked(decoded.sid)) {
      return ApiResponse.error(
        res,
        'Your session has been signed out or invalidated. Please sign in again.',
        null,
        401
      );
    }

    const sessionPortal = decoded.portalType || 'AdminPortal';
    const sessionActorId =
      sessionPortal === 'ParentPortal'
        ? Number(decoded.parentAccountId || decoded.parentId || decoded.userId || decoded.id)
        : Number(decoded.userId || decoded.studentId || decoded.teacherId || decoded.parentId || decoded.id);
    if (SessionRevocationService.isTokenRevoked(sessionPortal, sessionActorId, decoded.iat)) {
      return ApiResponse.error(
        res,
        'Your session has been invalidated after a security update. Please sign in again.',
        null,
        401
      );
    }

    // Attach decoded user payload and authentication source to request
    req.user = decoded;
    if (req.user) {
      if (req.user.schoolId && !req.user.school_id) {
        req.user.school_id = req.user.schoolId;
      } else if (req.user.school_id && !req.user.schoolId) {
        req.user.schoolId = req.user.school_id;
      }

      // Normalize userId and id so both styles work seamlessly across models/controllers
      if (req.user.userId && !req.user.id) {
        req.user.id = req.user.userId;
      } else if (req.user.id && !req.user.userId) {
        req.user.userId = req.user.id;
      }

      const reqUrlLower = String((req.baseUrl || '') + (req.path || '') + (req.originalUrl || '')).toLowerCase();
      const isParentRecoveryRoute =
        (decoded.portalType === 'ParentPortal' || String(decoded.roleName || '').toLowerCase() === 'parent') &&
        (reqUrlLower.includes('/parent/auth/switch-student') ||
          (req.method === 'GET' && reqUrlLower.includes('/parent/auth/profile')));

      // Verify school and admin user active status in DB so deactivated accounts are immediately blocked
      // (Allow parent switch-student/profile recovery routes so multi-school parents can switch away from an inactive school)
      let dbRegistrationType = req.user.registrationType || req.user.registration_type || 'single';
      if (req.user.schoolId && !isParentRecoveryRoute) {
        const { pool } = require('../config/db.config');
        const [schoolRows] = await pool.query(
          'SELECT status, registration_type FROM school_master WHERE id = ? LIMIT 1',
          [req.user.schoolId]
        );
        if (schoolRows.length > 0) {
          if (Number(schoolRows[0].status) !== 1) {
            return ApiResponse.error(
              res,
              'Your school account has been marked inactive by the Super Admin. Access is disabled until reactivated.',
              null,
              403
            );
          }
          if (schoolRows[0].registration_type) {
            dbRegistrationType = String(schoolRows[0].registration_type).toLowerCase();
            req.user.registrationType = dbRegistrationType;
            req.user.registration_type = dbRegistrationType;
          }
        }
      }
      req.registrationType = dbRegistrationType;

      let dbAdminUserRow = null;
      if (
        req.user.id &&
        (!req.user.portalType || req.user.portalType === 'AdminPortal' || req.user.portalType === 'AttendanceDevice') &&
        req.user.roleName !== 'Teacher' &&
        req.user.roleName !== 'Parent' &&
        req.user.roleName !== 'Student'
      ) {
        const { pool } = require('../config/db.config');
        const [userRows] = await pool.query(
          'SELECT status, branch_id, admin_type, role FROM user_master WHERE id = ? AND school_id = ? LIMIT 1',
          [req.user.id, req.user.schoolId]
        );
        if (!userRows || userRows.length === 0) {
          return ApiResponse.error(
            res,
            'Your user account was not found or has been removed. Please sign in again.',
            null,
            401
          );
        }
        dbAdminUserRow = userRows[0];
        if (Number(dbAdminUserRow.status) !== 1) {
          return ApiResponse.error(
            res,
            'Your user account has been deactivated / marked inactive. Please contact your administrator.',
            null,
            403
          );
        }
        req.user.adminType = Number(dbAdminUserRow.admin_type);
        req.user.admin_type = Number(dbAdminUserRow.admin_type);
        req.user.isSuperAdmin = Number(dbAdminUserRow.admin_type) === 1;
        if (dbAdminUserRow.role !== undefined && dbAdminUserRow.role !== null) {
          req.user.roleId = dbAdminUserRow.role;
        }
      }

      // Branch Context Scoping
      const adminType = Number(req.user.adminType ?? req.user.admin_type);
      const isSuperAdmin =
        dbAdminUserRow !== null
          ? Number(dbAdminUserRow.admin_type) === 1
          : Boolean(req.user.isSuperAdmin) || adminType === 1;
      req.user.isSuperAdmin = isSuperAdmin;
      req.isSuperAdmin = isSuperAdmin;
      const roleStr = String(req.user.roleName || req.user.role_name || req.user.role || '').toLowerCase();
      const isTeacherUser =
        roleStr === 'teacher' ||
        req.user.portalType === 'TeacherPortal' ||
        Boolean(req.user.teacherId);
      const isStudentUser =
        roleStr === 'student' ||
        req.user.portalType === 'StudentPortal' ||
        (Boolean(req.user.studentId) && req.user.portalType !== 'ParentPortal' && roleStr !== 'parent');
      const isParentUser =
        roleStr === 'parent' ||
        req.user.portalType === 'ParentPortal' ||
        Boolean(req.user.parentId);
      let userAssignedBranch =
        dbAdminUserRow !== null
          ? Number(dbAdminUserRow.branch_id) || null
          : Number(req.user.branchId ?? req.user.branch_id) || null;

      // For parents, verify global parent_master exists AND the active school/branch parent_info
      // row is still active AND still linked to this parentAccountId (guards against email reassignment or deactivation).
      if (isParentUser && (req.user.parentId || req.user.userId || req.user.id)) {
        const { pool } = require('../config/db.config');
        const pId = Number(req.user.parentId || req.user.userId || req.user.id);
        const tokenAccountId = Number(req.user.parentAccountId) || null;

        if (!tokenAccountId) {
          return ApiResponse.error(res, 'Parent session expired. Please sign in again.', null, 401);
        }

        const [accRows] = await pool.query(
          'SELECT id FROM parent_master WHERE id = ? LIMIT 1',
          [tokenAccountId]
        );
        if (!accRows || accRows.length === 0) {
          return ApiResponse.error(res, 'Parent account not found or has been removed.', null, 401);
        }

        const [infoRows] = await pool.query(
          'SELECT id, parent_id, school_id, branch_id, status FROM parent_info WHERE id = ? LIMIT 1',
          [pId]
        );
        const infoRow = infoRows && infoRows.length > 0 ? infoRows[0] : null;
        const isCurrentProfileValid =
          infoRow &&
          Number(infoRow.status) === 1 &&
          Number(infoRow.parent_id) === Number(tokenAccountId);

        if (!isCurrentProfileValid) {
          if (isParentRecoveryRoute) {
            const [otherRows] = await pool.query(
              `SELECT p.id
               FROM parent_info p
               JOIN school_master s ON p.school_id = s.id
               WHERE p.parent_id = ? AND p.status = 1 AND s.status = 1
               LIMIT 1`,
              [tokenAccountId]
            );
            if (!otherRows || otherRows.length === 0) {
              return ApiResponse.error(
                res,
                'Your parent account has been deactivated. Please contact your school administrator.',
                null,
                403
              );
            }
          } else {
            if (!infoRow || Number(infoRow.parent_id) !== Number(tokenAccountId)) {
              return ApiResponse.error(
                res,
                'Your parent access for this school has changed. Please switch schools or sign in again.',
                null,
                401
              );
            }
            return ApiResponse.error(
              res,
              'Your parent account has been deactivated. Please contact your school administrator.',
              null,
              403
            );
          }
        }
        req.user.parentAccountId = tokenAccountId;
        if (infoRow && infoRow.branch_id) {
          userAssignedBranch = Number(infoRow.branch_id) || userAssignedBranch;
        }
      }

      // For students, always resolve the live active student_master record so cross-year
      // promotions (old id status=2 -> new id status=1) seamlessly remap the JWT without re-login.
      if (isStudentUser && (req.user.studentId || req.user.userId || req.user.id)) {
        const rawStudentId = req.user.studentId || req.user.userId || req.user.id;
        const resolved = await resolveActiveStudentRecord(
          rawStudentId,
          req.user.schoolId,
          req.user.admissionNumber || req.user.admission_number || null
        );
        if (resolved.status === 'not_found') {
          return ApiResponse.error(res, 'Student account not found or has been removed.', null, 401);
        }
        if (resolved.status !== 'active' || !resolved.student) {
          return ApiResponse.error(
            res,
            'Your student account is currently inactive. Please contact the school administrator.',
            null,
            403
          );
        }

        const activeStudent = resolved.student;
        req.user.id = activeStudent.id;
        req.user.userId = activeStudent.id;
        req.user.studentId = activeStudent.id;
        req.user.schoolId = Number(activeStudent.school_id);
        req.user.school_id = Number(activeStudent.school_id);
        req.user.classId = activeStudent.class;
        req.user.sectionId = activeStudent.section;
        req.user.className = activeStudent.class_name || null;
        req.user.sectionName = activeStudent.section_name || null;
        req.user.firstName = activeStudent.first_name || '';
        req.user.lastName = activeStudent.last_name || '';
        req.user.fullName = `${activeStudent.first_name || ''} ${activeStudent.last_name || ''}`.trim();
        req.user.admissionNumber = activeStudent.admission_number || null;
        if (activeStudent.email_address) {
          req.user.email = activeStudent.email_address;
        }
        if (activeStudent.branch_id) {
          userAssignedBranch = Number(activeStudent.branch_id);
        }
      }

      // For teachers, always ensure teacher account is active and school_id/branch_id are synchronized with teacher_master
      if (isTeacherUser && (req.user.teacherId || req.user.id)) {
        try {
          const { pool } = require('../config/db.config');
          const tId = req.user.teacherId || req.user.id;
          const [tRows] = await pool.query(
            'SELECT school_id, branch_id, status FROM teacher_master WHERE id = ? AND status != 4 LIMIT 1',
            [tId]
          );
          if (!tRows || tRows.length === 0) {
            return ApiResponse.error(res, 'Teacher account not found or has been removed.', null, 401);
          }
          const tStatus = tRows[0].status;
          const isTeacherActive =
            (typeof tStatus === 'string' && tStatus.trim().toLowerCase() === 'active') ||
            Number(tStatus) === 1;
          if (!isTeacherActive) {
            return ApiResponse.error(
              res,
              'Your account is currently inactive. Please contact the school administrator.',
              null,
              403
            );
          }
          if (tRows[0].school_id) {
            req.user.schoolId = tRows[0].school_id;
            req.user.school_id = tRows[0].school_id;
          }
          if (tRows[0].branch_id) {
            userAssignedBranch = Number(tRows[0].branch_id);
          } else if (!userAssignedBranch && req.user.schoolId) {
            const [defBranch] = await pool.query(
              'SELECT id FROM branch_master WHERE school_id = ? AND status != 4 ORDER BY is_main_branch DESC, id ASC LIMIT 1',
              [req.user.schoolId]
            );
            if (defBranch && defBranch.length > 0) {
              userAssignedBranch = Number(defBranch[0].id);
            }
          }
        } catch (e) {
          // fallback to token payload on transient DB error
        }
      }

      let activeBranchId = null;
      if (isSuperAdmin) {
        // Super Admin can freely switch branch context via header or query, or view consolidated 'all'
        const branchFromHeader = req.headers['x-branch-id'] || req.headers['x-branch'];
        const branchFromQuery = req.query?.branch_id !== undefined ? req.query.branch_id : req.query?.branchId;
        const branchFromBody = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
        const rawBranch = (branchFromQuery !== undefined && branchFromQuery !== null && branchFromQuery !== '')
          ? branchFromQuery
          : (branchFromBody !== undefined && branchFromBody !== null && branchFromBody !== '')
          ? branchFromBody
          : branchFromHeader;

        if (rawBranch !== undefined && rawBranch !== null) {
          if (rawBranch === 'all' || rawBranch === '0' || rawBranch === '' || rawBranch === 0) {
            activeBranchId = null; // Consolidated school-wide view
          } else {
            activeBranchId = Number(rawBranch) || null;
          }
        } else {
          activeBranchId = null; // Admin defaults to consolidated school view when unspecified
        }
      } else {
        // Branch Heads, Staff, Teachers, and Students are STRICTLY pinned
        // to their assigned branch. Header/query override attempts by non-superadmins are ignored.
        activeBranchId = userAssignedBranch;
      }

      req.user.branch_id = activeBranchId;
      req.user.branchId = activeBranchId;
      req.branchId = activeBranchId;

      // Validate that activeBranchId actually belongs to this school
      if (activeBranchId && req.user?.schoolId) {
        try {
          const { pool } = require('../config/db.config');
          const [validRows] = await pool.query(
            'SELECT id, status FROM branch_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1',
            [activeBranchId, req.user.schoolId]
          );
          if (!validRows || validRows.length === 0) {
            // Provided branch does not belong to this school! Fall back for SuperAdmin or reject non-SuperAdmin
            if (!isSuperAdmin) {
              return ApiResponse.error(
                res,
                'Your assigned branch is no longer valid or active. Please contact your school administrator.',
                null,
                403
              );
            }
            // For multi-branch Super Admin with a stale/deleted branch header, fall back to Main Campus
            // instead of null (ALL_BRANCHES) so operational reads never leak cross-branch data.
            if (String(dbRegistrationType).toLowerCase() === 'multiple') {
              const DataScope = require('../utils/dataScope.util');
              activeBranchId = await DataScope.getMainBranchId(req.user.schoolId);
            } else {
              activeBranchId = null;
            }
            req.user.branch_id = activeBranchId;
            req.user.branchId = activeBranchId;
            req.branchId = activeBranchId;
          } else if (!isSuperAdmin && !isParentUser && Number(validRows[0].status) !== 1) {
            return ApiResponse.error(
              res,
              'Your assigned campus branch is currently inactive. Please contact your school administrator.',
              null,
              403
            );
          }
        } catch (e) {
          if (!isSuperAdmin) {
            return ApiResponse.error(res, 'Unable to verify branch access.', null, 500);
          }
          activeBranchId = null;
          req.user.branch_id = activeBranchId;
          req.user.branchId = activeBranchId;
          req.branchId = activeBranchId;
        }
      }

      // Fail-closed: non-SuperAdmin staff/teachers/students in multi-branch schools must have an assigned branch
      if (!isSuperAdmin && !isParentUser && !activeBranchId && req.user?.schoolId) {
        if (String(dbRegistrationType).toLowerCase() === 'multiple') {
          return ApiResponse.error(
            res,
            'Access denied: Your account is not assigned to an active campus branch. Please contact your Super Admin.',
            null,
            403
          );
        }
        // Single-campus school fallback to main branch so branch-scoped writes never insert NULL
        try {
          const { pool } = require('../config/db.config');
          const [mainRows] = await pool.query(
            'SELECT id FROM branch_master WHERE school_id = ? AND status IN (1, 2) ORDER BY is_main_branch DESC, id ASC LIMIT 1',
            [req.user.schoolId]
          );
          if (mainRows && mainRows.length > 0) {
            activeBranchId = Number(mainRows[0].id);
            req.user.branch_id = activeBranchId;
            req.user.branchId = activeBranchId;
            req.branchId = activeBranchId;
          }
        } catch (_) {}
      }

      // Ensure non-superadmins can NEVER manipulate branch_id via headers, query, or request body
      if (!isSuperAdmin) {
        if (req.headers) {
          delete req.headers['x-branch-id'];
          delete req.headers['x-branch'];
        }
        if (req.query) {
          if (activeBranchId) {
            req.query.branch_id = activeBranchId;
            req.query.branchId = activeBranchId;
          } else {
            delete req.query.branch_id;
            delete req.query.branchId;
          }
        }
        if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
          if (activeBranchId) {
            req.body.branch_id = activeBranchId;
            req.body.branchId = activeBranchId;
          } else {
            delete req.body.branch_id;
            delete req.body.branchId;
          }
        }
      }
    }
    req.authSource = authSource;

    next();
  } catch (error) {
    return ApiResponse.error(res, 'Authentication failed.', error.message, 401);
  }
}

module.exports = authMiddleware;

