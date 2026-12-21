const path = require('path');
const { verifyToken } = require('../utils/jwt.util');
const config = require('../config/app.config');
const { pool } = require('../config/db.config');
const ApiResponse = require('../utils/api.response');
const CloudStorageService = require('../services/cloudStorage.service');
const FileStorageLedgerModel = require('../models/fileStorageLedger.model');
const SessionRevocationService = require('../services/sessionRevocation.service');

const UPLOAD_ROUTE_PREFIXES = [
  '/upload/',
  '/api/v1/saas-admin/upload/',
  '/api/saas-admin/upload/',
  '/saas-admin/upload/',
  '/api/v1/upload/',
  '/api/upload/',
];

/**
 * Determine whether the incoming request targets an uploaded file route
 */
function isUploadFileRequest(rawPath = '') {
  const clean = String(rawPath || '').replace(/\\/g, '/');
  const lower = clean.toLowerCase();

  for (const prefix of UPLOAD_ROUTE_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return true;
    }
  }

  // /vidya_assets/* (except /vidya_assets/images/* which is static UI icons in public/assets)
  if (lower.startsWith('/vidya_assets/') && !lower.startsWith('/vidya_assets/images/')) {
    return true;
  }

  return false;
}

/**
 * Extract all candidate JWT tokens from Authorization header, custom headers,
 * query parameter, and HttpOnly session cookies in priority order.
 * Returning all candidates lets cached `<img src="...?token=expired">` URLs
 * seamlessly fall back to a freshly rotated HttpOnly session cookie.
 */
function extractCandidateAuthTokens(req) {
  const candidates = [];
  const pushUnique = (val) => {
    if (val && typeof val === 'string') {
      const clean = val.trim();
      if (clean && !candidates.includes(clean)) {
        candidates.push(clean);
      }
    }
  };

  const authHeader = req.headers.authorization || req.headers.Authorization;
  if (authHeader && typeof authHeader === 'string') {
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      pushUnique(authHeader.substring(7));
    } else {
      pushUnique(authHeader);
    }
  }

  pushUnique(req.headers['x-access-token']);
  pushUnique(req.headers['x-auth-token']);
  pushUnique(req.headers['token']);
  pushUnique(req.headers['auth-token']);
  pushUnique(req.query?.token);
  pushUnique(req.query?.auth_token);

  if (req.cookies || req.signedCookies) {
    const getCookie = (name) => req.cookies?.[name] || req.signedCookies?.[name];
    pushUnique(getCookie('growvidya_saas_admin_session'));
    pushUnique(getCookie('saas_admin_token'));
    pushUnique(getCookie('growvidya_admin_session'));
    pushUnique(getCookie(config.cookie?.name || 'growvidya_session'));
    pushUnique(getCookie('growvidya_teacher_session'));
    pushUnique(getCookie('growvidya_parent_session'));
    pushUnique(getCookie('growvidya_student_session'));
    pushUnique(getCookie('token'));
    pushUnique(getCookie('session_token'));
  }

  return candidates;
}

function isDecodedStorageTokenRevoked(decoded) {
  if (!decoded || typeof decoded !== 'object') return true;
  if (decoded.sid && SessionRevocationService.isSessionFamilyRevoked(decoded.sid)) {
    return true;
  }
  const sessionPortal = decoded.portalType || 'AdminPortal';
  const sessionActorId =
    sessionPortal === 'ParentPortal'
      ? Number(decoded.parentAccountId || decoded.parentId || decoded.userId || decoded.id)
      : Number(decoded.userId || decoded.studentId || decoded.teacherId || decoded.parentId || decoded.id);
  return SessionRevocationService.isTokenRevoked(sessionPortal, sessionActorId, decoded.iat);
}

/**
 * Stream a Backblaze B2 object to the HTTP response
 */
async function streamFromB2(req, res, normalizedPath, preloadedLedgerRecord = null, isPublic = false) {
  try {
    const {
      stream,
      contentType,
      contentLength,
      etag,
      lastModified,
    } = await CloudStorageService.getObjectStream(normalizedPath, preloadedLedgerRecord);

    res.setHeader('Content-Type', contentType || 'application/octet-stream');
    if (contentLength !== undefined && contentLength !== null) {
      res.setHeader('Content-Length', String(contentLength));
    }
    if (etag) {
      res.setHeader('ETag', etag);
    }
    if (lastModified instanceof Date) {
      res.setHeader('Last-Modified', lastModified.toUTCString());
    }

    res.setHeader(
      'Cache-Control',
      isPublic ? 'public, max-age=86400' : 'private, no-transform, max-age=3600'
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (req.method === 'HEAD') {
      if (stream && typeof stream.destroy === 'function') {
        stream.destroy();
      }
      return res.status(200).end();
    }

    stream.on('error', (streamErr) => {
      console.error('[storageAccessMiddleware] B2 stream error:', streamErr.message);
      if (!res.headersSent) {
        ApiResponse.error(res, 'Error streaming file from cloud storage.', null, 500);
      } else {
        res.end();
      }
    });

    return stream.pipe(res);
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode || err?.statusCode;
    const code = err?.name || err?.Code || '';
    if (status === 404 || code === 'NoSuchKey' || code === 'NotFound') {
      return ApiResponse.error(res, 'File not found in cloud storage.', null, 404);
    }
    console.error('[storageAccessMiddleware] Error retrieving object from Backblaze B2:', err.message);
    return ApiResponse.error(res, err.message || 'Unable to retrieve file from cloud storage.', null, status || 500);
  }
}

/**
 * Authorized Backblaze B2 File Serving Gateway Middleware
 * - Serves whitelisted public assets (Attendance Machine catalog, RFID Card catalog, Bank QR catalog, School Logos)
 * - Enforces JWT authentication + school tenant isolation on all other uploaded files
 */
async function storageAccessMiddleware(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return next();
  }

  if (!isUploadFileRequest(req.path)) {
    return next();
  }

  const normalizedPath = FileStorageLedgerModel.normalizeFilePath(req.path);
  if (
    !normalizedPath ||
    normalizedPath === 'upload' ||
    normalizedPath === 'upload/' ||
    normalizedPath.includes('..')
  ) {
    return ApiResponse.error(res, 'Invalid file path.', null, 400);
  }

  try {
    // 1. Whitelisted Public Assets (SaaS Hardware/Bank Catalog & School Logos)
    if (CloudStorageService.isPubliclyAccessiblePath(normalizedPath)) {
      return await streamFromB2(req, res, normalizedPath, null, true);
    }

    // 2. All Other Uploaded Files Require Valid Authentication
    const candidateTokens = extractCandidateAuthTokens(req);
    if (candidateTokens.length === 0) {
      return ApiResponse.error(
        res,
        'Authentication required to access this file. Please sign in or provide a valid token.',
        null,
        401
      );
    }

    let decoded = null;
    for (const candidate of candidateTokens) {
      const verified = verifyToken(candidate);
      if (verified && !isDecodedStorageTokenRevoked(verified)) {
        decoded = verified;
        break;
      }
    }
    if (!decoded) {
      return ApiResponse.error(res, 'Invalid or expired authentication token.', null, 401);
    }

    // 3. SaaS Admin Portal User Verification
    if (decoded.portalType === 'SaaSAdminPortal') {
      const adminId = decoded.userId || decoded.id;
      const [adminRows] = await pool.query(
        `SELECT id, status FROM saas_admin_users WHERE id = ? AND status = 1 LIMIT 1`,
        [adminId]
      );
      if (!adminRows || adminRows.length === 0) {
        return ApiResponse.error(res, 'Access denied. SaaS Admin account is inactive or not found.', null, 403);
      }

      const ledgerRecord = await FileStorageLedgerModel.getByFilePath(normalizedPath);
      return await streamFromB2(req, res, normalizedPath, ledgerRecord, false);
    }

    // 4. School Portal User Verification & Tenant Isolation
    const callerSchoolId = Number(decoded.school_id ?? decoded.schoolId) || 0;
    const adminType = Number(decoded.adminType ?? decoded.admin_type);
    const roleStr = String(decoded.roleName || decoded.role_name || decoded.role || '').toLowerCase();
    const isPlatformSuperAdmin =
      callerSchoolId === 0 &&
      (Boolean(decoded.isSuperAdmin) ||
        adminType === 1 ||
        roleStr === 'super admin' ||
        roleStr === 'superadmin');

    const isParentPortalUser =
      decoded.portalType === 'ParentPortal' || roleStr === 'parent' || Boolean(decoded.parentAccountId);
    const isTeacherPortalUser =
      decoded.portalType === 'TeacherPortal' || roleStr === 'teacher' || Boolean(decoded.teacherId);
    const isStudentPortalUser =
      !isParentPortalUser &&
      (decoded.portalType === 'StudentPortal' || roleStr === 'student' || Boolean(decoded.studentId));
    let isSchoolSuperAdmin = callerSchoolId > 0 && adminType === 1;

    // Multi-school/multi-branch allowed sets
    const allowedSchoolIds = new Set();
    const allowedBranchIds = new Set();
    if (callerSchoolId > 0) {
      allowedSchoolIds.add(callerSchoolId);
    }

    if (!isPlatformSuperAdmin && callerSchoolId > 0) {
      if (isParentPortalUser && decoded.parentAccountId) {
        const [parentProfileRows] = await pool.query(
          `SELECT DISTINCT p.school_id, p.branch_id
           FROM parent_info p
           JOIN school_master s ON p.school_id = s.id
           WHERE p.parent_id = ? AND p.status = 1 AND s.status = 1`,
          [Number(decoded.parentAccountId)]
        );
        for (const row of parentProfileRows || []) {
          if (row.school_id) allowedSchoolIds.add(Number(row.school_id));
          if (row.branch_id) allowedBranchIds.add(Number(row.branch_id));
        }
        const [childBranchRows] = await pool.query(
          `SELECT DISTINCT s.school_id, s.branch_id
           FROM student_to_parent stp
           JOIN parent_info p ON p.id IN (stp.father_id, stp.mother_id, stp.guardian_id)
           JOIN student_master s ON s.id = stp.student_id
           JOIN school_master sm ON sm.id = s.school_id
           WHERE p.parent_id = ? AND p.status = 1 AND stp.status != 4 AND s.status != 4 AND sm.status = 1`,
          [Number(decoded.parentAccountId)]
        );
        for (const row of childBranchRows || []) {
          if (row.school_id) allowedSchoolIds.add(Number(row.school_id));
          if (row.branch_id) allowedBranchIds.add(Number(row.branch_id));
        }
      } else if (isTeacherPortalUser) {
        const tId = Number(decoded.teacherId || decoded.userId || decoded.id) || 0;
        if (tId) {
          const [tRows] = await pool.query(
            'SELECT branch_id FROM teacher_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1',
            [tId, callerSchoolId]
          );
          if (tRows?.[0]?.branch_id) allowedBranchIds.add(Number(tRows[0].branch_id));
        }
      } else if (isStudentPortalUser) {
        const sId = Number(decoded.studentId || decoded.userId || decoded.id) || 0;
        if (sId) {
          const [sRows] = await pool.query(
            'SELECT branch_id FROM student_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1',
            [sId, callerSchoolId]
          );
          if (sRows?.[0]?.branch_id) allowedBranchIds.add(Number(sRows[0].branch_id));
        }
      } else {
        const uId = Number(decoded.userId || decoded.id) || 0;
        if (uId) {
          const [uRows] = await pool.query(
            'SELECT admin_type, branch_id FROM user_master WHERE id = ? AND school_id = ? AND status = 1 LIMIT 1',
            [uId, callerSchoolId]
          );
          if (uRows && uRows.length > 0) {
            isSchoolSuperAdmin = Number(uRows[0].admin_type) === 1;
            if (uRows[0].branch_id) allowedBranchIds.add(Number(uRows[0].branch_id));
          }
        }
      }
      if (!isSchoolSuperAdmin && allowedBranchIds.size === 0) {
        const tokenBranch = Number(decoded.branchId ?? decoded.branch_id) || 0;
        if (tokenBranch > 0) allowedBranchIds.add(tokenBranch);
      }
    }

    if (callerSchoolId > 0) {
      const [schoolRows] = await pool.query(
        'SELECT status FROM school_master WHERE id = ? LIMIT 1',
        [callerSchoolId]
      );
      if (schoolRows.length > 0 && Number(schoolRows[0].status) !== 1) {
        if (isParentPortalUser && allowedSchoolIds.size > 1) {
          allowedSchoolIds.delete(callerSchoolId);
        } else {
          return ApiResponse.error(
            res,
            'Your school account is currently inactive. File access is disabled.',
            null,
            403
          );
        }
      }
    } else if (!isPlatformSuperAdmin) {
      return ApiResponse.error(res, 'Access denied: Invalid school context in authentication token.', null, 403);
    }

    const ledgerRecord = await FileStorageLedgerModel.getByFilePath(normalizedPath);

    if (!isPlatformSuperAdmin) {
      const lowerPath = normalizedPath.toLowerCase();
      const ticketPathMatch = normalizedPath.match(/^upload\/(?:platform\/)?support_tickets\/school_(\d+)\//i);

      if (ticketPathMatch) {
        if (!allowedSchoolIds.has(Number(ticketPathMatch[1]))) {
          return ApiResponse.error(
            res,
            'Access denied: You do not have permission to access another school\'s support attachment.',
            null,
            403
          );
        }
      } else {
        // Block school users from accessing SaaS Admin profile pictures or non-ticket platform assets
        if (
          lowerPath.includes('/admin/profile_pic/') ||
          lowerPath.startsWith('upload/platform/') ||
          lowerPath.startsWith('upload/support_tickets/') ||
          (ledgerRecord && ledgerRecord.category === 'platform_asset')
        ) {
          return ApiResponse.error(res, 'Access denied: Platform admin assets are restricted.', null, 403);
        }

        // Check 1: Ledger school_id ownership
        if (ledgerRecord && ledgerRecord.school_id && Number(ledgerRecord.school_id) > 0) {
          if (!allowedSchoolIds.has(Number(ledgerRecord.school_id))) {
            return ApiResponse.error(
              res,
              'Access denied: You do not have permission to access another school\'s file.',
              null,
              403
            );
          }
        }

        // Check 2: Path-embedded school_id (upload/schools/{schoolId}/...)
        const schoolPathMatch = normalizedPath.match(/^upload\/schools\/(\d+)\//i);
        if (schoolPathMatch && !allowedSchoolIds.has(Number(schoolPathMatch[1]))) {
          return ApiResponse.error(
            res,
            'Access denied: You do not have permission to access another school\'s file.',
            null,
            403
          );
        }

        // Check 2b: Strict branch_id isolation for non-SuperAdmin school users
        if (!isSchoolSuperAdmin) {
          const ledgerBranchId = ledgerRecord && Number(ledgerRecord.branch_id) > 0 ? Number(ledgerRecord.branch_id) : null;
          const branchPathMatch = normalizedPath.match(/^upload\/schools\/\d+\/branches\/(\d+)\//i);
          const pathBranchId = branchPathMatch ? Number(branchPathMatch[1]) : null;
          const fileBranchId = ledgerBranchId || pathBranchId;

          if (fileBranchId && !allowedBranchIds.has(fileBranchId)) {
            return ApiResponse.error(
              res,
              'Access denied: You do not have permission to access another branch\'s file.',
              null,
              403
            );
          }
        }
      }

      // Check 3: Certificate border / template files (/template/)
      if (lowerPath.includes('/template/')) {
        const filename = path.basename(normalizedPath);
        const lowerFilename = filename.toLowerCase();
        const isSystemDefault =
          lowerFilename.startsWith('certificate_0') ||
          lowerFilename.startsWith('default') ||
          lowerFilename.includes('certificate_01') ||
          lowerFilename.includes('certificate_02') ||
          lowerFilename.includes('certificate_03') ||
          lowerFilename.includes('certificate_04');

        if (!isSystemDefault && (!ledgerRecord || !ledgerRecord.school_id)) {
          const [borderRows] = await pool.query(
            `SELECT id, school_id, branch_id FROM certificate_border_master WHERE (image LIKE ? OR image = ?) AND status != 4 LIMIT 1`,
            [`%${filename}%`, filename]
          );
          if (!borderRows || borderRows.length === 0) {
            return ApiResponse.error(res, 'Access denied: Certificate asset not authorized.', null, 403);
          }
          if (borderRows[0].school_id && !allowedSchoolIds.has(Number(borderRows[0].school_id))) {
            return ApiResponse.error(
              res,
              'Access denied: You do not have permission to view this certificate asset.',
              null,
              403
            );
          }
          if (
            !isSchoolSuperAdmin &&
            borderRows[0].branch_id &&
            Number(borderRows[0].branch_id) > 0 &&
            !allowedBranchIds.has(Number(borderRows[0].branch_id))
          ) {
            return ApiResponse.error(
              res,
              'Access denied: You do not have permission to view another branch\'s certificate asset.',
              null,
              403
            );
          }
        }
      }
    }

    // 5. Stream Authorized File from Backblaze B2
    return await streamFromB2(req, res, normalizedPath, ledgerRecord, false);
  } catch (err) {
    console.error('[storageAccessMiddleware] Unexpected error:', err);
    return ApiResponse.error(res, 'Internal server error while verifying file access.', null, 500);
  }
}

module.exports = storageAccessMiddleware;
