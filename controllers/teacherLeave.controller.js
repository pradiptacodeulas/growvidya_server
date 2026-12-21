const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');
const ApiResponse = require('../utils/api.response');
const LeaveModel = require('../models/leave.model');
const PushNotificationService = require('../services/pushNotification.service');

class TeacherLeaveController {
  static getTeacherId(req) {
    return req.user?.teacherId || req.user?.userId || req.user?.id;
  }

  /**
   * Resolve leave actor for both Teachers (leaves.role = 2, teacher_master)
   * and School Admins / Non-Teaching Staff (leaves.role = 1, user_master).
   */
  static getLeaveActor(req) {
    if (req.user?.portalType === 'AdminPortal') {
      return {
        staffId: Number(req.user.userId || req.user.id),
        leaveRole: 1,
        isAdminPortal: true,
      };
    }
    return {
      staffId: Number(req.user?.teacherId || req.user?.userId || req.user?.id),
      leaveRole: 2,
      isAdminPortal: false,
    };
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

  static async resolveActorBranchId(req, schoolId, staffId, leaveRole) {
    let branchId = DataScope.parseBranchId(req.branchId || req.user?.branch_id || req.user?.branchId);
    if (!branchId && staffId && schoolId) {
      try {
        const table = Number(leaveRole) === 1 ? 'user_master' : 'teacher_master';
        const [rows] = await pool.query(
          `SELECT branch_id FROM ${table} WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
          [staffId, schoolId]
        );
        if (rows && rows[0]?.branch_id) {
          branchId = DataScope.parseBranchId(rows[0].branch_id);
        }
      } catch (_) {}
    }
    return branchId;
  }

  /**
   * Fetch all applied leaves strictly for the logged-in teacher or admin/staff user
   */
  static async getMyLeaves(req, res, next) {
    try {
      const { staffId, leaveRole } = TeacherLeaveController.getLeaveActor(req);
      const schoolId = TeacherLeaveController.getSchoolId(req);
      const branchId = await TeacherLeaveController.resolveActorBranchId(req, schoolId, staffId, leaveRole);
      const { search } = req.query;

      let sql = `
        SELECT 
          l.id,
          l.school_id,
          l.branch_id,
          l.role,
          l.staff_id,
          l.leave_id,
          lm.leave_name,
          COALESCE(lm.is_paid, 1) AS is_paid,
          l.duration,
          CASE 
            WHEN l.duration = 1 THEN 'Full Day'
            WHEN l.duration = 2 THEN 'Half Day'
            WHEN l.duration = 3 THEN 'Multiple'
            ELSE 'Full Day'
          END AS duration_label,
          l.document,
          l.leave_reason,
          COALESCE(
            (
              SELECT 
                CASE 
                  WHEN COUNT(CASE WHEN ld.status = 1 THEN 1 END) > 0 THEN 1
                  WHEN COUNT(CASE WHEN ld.status = 2 THEN 1 END) = COUNT(*) THEN 2
                  WHEN COUNT(CASE WHEN ld.status = 3 THEN 1 END) = COUNT(*) THEN 3
                  WHEN COUNT(CASE WHEN ld.status = 2 THEN 1 END) > 0 THEN 2
                  ELSE MIN(ld.status)
                END
              FROM leaves_date ld 
              WHERE ld.staff_leave_id = l.id AND ld.status != 4 AND ld.status != 0
            ),
            l.status
          ) AS leave_status,
          (SELECT COUNT(*) FROM leaves_date ld WHERE ld.staff_leave_id = l.id AND ld.status != 4 AND ld.status != 0) AS total_dates_count,
          (SELECT COUNT(*) FROM leaves_date ld WHERE ld.staff_leave_id = l.id AND ld.status = 2) AS approved_dates_count,
          (SELECT COUNT(*) FROM leaves_date ld WHERE ld.staff_leave_id = l.id AND ld.status = 3) AS rejected_dates_count,
          (SELECT COUNT(*) FROM leaves_date ld WHERE ld.staff_leave_id = l.id AND ld.status = 1) AS pending_dates_count,
          l.created_at,
          DATE_FORMAT(l.created_at, '%Y-%m-%d') AS created_date,
          COALESCE(
            (SELECT DATE_FORMAT(MIN(ld.date), '%Y-%m-%d') FROM leaves_date ld WHERE ld.staff_leave_id = l.id AND ld.status != 4 AND ld.status != 0),
            DATE_FORMAT(l.created_at, '%Y-%m-%d')
          ) AS leave_date,
          (SELECT GROUP_CONCAT(DATE_FORMAT(ld.date, '%Y-%m-%d') ORDER BY ld.date ASC SEPARATOR ', ') 
           FROM leaves_date ld WHERE ld.staff_leave_id = l.id AND ld.status != 4 AND ld.status != 0) AS leave_dates_str
        FROM leaves l
        LEFT JOIN leave_master lm ON (l.leave_id = lm.id AND lm.school_id = l.school_id)
        WHERE l.school_id = ?
          AND l.role = ? 
          AND l.staff_id = ?
          AND l.status != 4 AND l.status != 0
      `;

      const params = [schoolId, leaveRole, staffId];

      if (branchId) {
        sql += ` AND l.branch_id = ?`;
        params.push(Number(branchId));
      }

      if (search && search.trim()) {
        sql += ` AND (lm.leave_name LIKE ? OR l.leave_reason LIKE ?)`;
        params.push(`%${search.trim()}%`, `%${search.trim()}%`);
      }

      sql += ` ORDER BY l.id DESC`;

      const [rows] = await pool.query(sql, params);
      return ApiResponse.success(res, 'Teacher leaves fetched successfully.', { leaves: rows || [] });
    } catch (error) {
      console.error('Error in TeacherLeaveController.getMyLeaves:', error);
      next(error);
    }
  }

  /**
   * Fetch single leave details by ID
   */
  static async getMyLeaveById(req, res, next) {
    try {
      const { staffId, leaveRole } = TeacherLeaveController.getLeaveActor(req);
      const schoolId = TeacherLeaveController.getSchoolId(req);
      const branchId = await TeacherLeaveController.resolveActorBranchId(req, schoolId, staffId, leaveRole);
      const { id } = req.params;

      let sql = `SELECT 
           l.id,
           l.school_id,
           l.branch_id,
           l.role,
           l.staff_id,
           l.leave_id,
           lm.leave_name,
           COALESCE(lm.is_paid, 1) AS is_paid,
           l.duration,
           CASE 
             WHEN l.duration = 1 THEN 'Full Day'
             WHEN l.duration = 2 THEN 'Half Day'
             WHEN l.duration = 3 THEN 'Multiple'
             ELSE 'Full Day'
           END AS duration_label,
           l.document,
           l.leave_reason,
           CASE
             WHEN l.role = 1 THEN TRIM(CONCAT(IFNULL(u.first_name, ''), ' ', IFNULL(u.last_name, '')))
             ELSE TRIM(CONCAT(IFNULL(t.first_name, ''), ' ', IFNULL(t.last_name, '')))
           END AS person_name,
           COALESCE(
             (
               SELECT 
                 CASE 
                   WHEN COUNT(CASE WHEN ld.status = 1 THEN 1 END) > 0 THEN 1
                   WHEN COUNT(CASE WHEN ld.status = 2 THEN 1 END) = COUNT(*) THEN 2
                   WHEN COUNT(CASE WHEN ld.status = 3 THEN 1 END) = COUNT(*) THEN 3
                   WHEN COUNT(CASE WHEN ld.status = 2 THEN 1 END) > 0 THEN 2
                   ELSE MIN(ld.status)
                 END
               FROM leaves_date ld 
               WHERE ld.staff_leave_id = l.id AND ld.status != 4 AND ld.status != 0
             ),
             l.status
           ) AS leave_status,
           l.created_at,
           DATE_FORMAT(l.created_at, '%Y-%m-%d') AS created_date,
           COALESCE(
             (SELECT DATE_FORMAT(MIN(ld.date), '%Y-%m-%d') FROM leaves_date ld WHERE ld.staff_leave_id = l.id AND ld.status != 4 AND ld.status != 0),
             DATE_FORMAT(l.created_at, '%Y-%m-%d')
           ) AS leave_date
         FROM leaves l
         LEFT JOIN leave_master lm ON (l.leave_id = lm.id AND lm.school_id = l.school_id)
         LEFT JOIN user_master u ON (l.role = 1 AND l.staff_id = u.id AND u.school_id = l.school_id)
         LEFT JOIN teacher_master t ON (l.role = 2 AND l.staff_id = t.id AND t.school_id = l.school_id)
         WHERE l.id = ? 
           AND l.role = ? 
           AND l.staff_id = ?
           AND l.school_id = ?
           AND l.status != 4 AND l.status != 0`;

      const params = [id, leaveRole, staffId, schoolId];
      if (branchId) {
        sql += ` AND l.branch_id = ?`;
        params.push(Number(branchId));
      }

      const [rows] = await pool.query(sql, params);

      if (!rows || rows.length === 0) {
        return ApiResponse.error(res, 'Leave record not found.', null, 404);
      }

      const leave = rows[0];

      // Fetch individual leave dates formatted as YYYY-MM-DD
      const [dates] = await pool.query(
        `SELECT id, staff_leave_id, DATE_FORMAT(date, '%Y-%m-%d') AS date, status 
         FROM leaves_date 
         WHERE staff_leave_id = ? AND status != 4 AND status != 0
         ORDER BY date ASC`,
        [id]
      );

      leave.dates = dates || [];

      try {
        const quotaInfo = await LeaveModel.getStaffLeaveQuota(
          leave.school_id || schoolId,
          leaveRole,
          staffId,
          leave.leave_id
        );
        leave.total_quota = quotaInfo.max_quota;
        leave.approved_days = quotaInfo.approved_days;
        leave.pending_days = quotaInfo.pending_days;
        leave.used_days = quotaInfo.used_days;
        leave.remaining_quota = quotaInfo.remaining_days;
      } catch (_) {}

      return ApiResponse.success(res, 'Leave details fetched successfully.', { leave });
    } catch (error) {
      console.error('Error in TeacherLeaveController.getMyLeaveById:', error);
      next(error);
    }
  }

  /**
   * Fetch active leave types for the logged-in teacher (role = 2) or admin/staff (role = 1)
   */
  static async getTeacherLeaveTypes(req, res, next) {
    try {
      const schoolId = TeacherLeaveController.getSchoolId(req);
      const { staffId, leaveRole } = TeacherLeaveController.getLeaveActor(req);
      const branchId = await TeacherLeaveController.resolveActorBranchId(req, schoolId, staffId, leaveRole);

      const typesWithQuota = await LeaveModel.getLeaveTypes(schoolId, leaveRole, branchId, {
        staffId,
        activeOnly: true,
      });

      return ApiResponse.success(res, 'Teacher leave types fetched successfully.', { types: typesWithQuota });
    } catch (error) {
      console.error('Error in TeacherLeaveController.getTeacherLeaveTypes:', error);
      next(error);
    }
  }

  /**
   * Apply for a new leave request (Teachers: role = 2, Admin/Staff: role = 1)
   */
  static async applyLeave(req, res, next) {
    try {
      const { staffId, leaveRole, isAdminPortal } = TeacherLeaveController.getLeaveActor(req);
      const schoolId = TeacherLeaveController.getSchoolId(req);
      let branchId = await TeacherLeaveController.resolveActorBranchId(req, schoolId, staffId, leaveRole);
      const { leave_id, duration, document, leave_reason, dates = [] } = req.body;

      if (!leave_id || !duration) {
        return ApiResponse.error(res, 'Leave type and duration are required.', null, 400);
      }

      if (!Array.isArray(dates) || dates.length === 0) {
        return ApiResponse.error(res, 'At least one leave date is required.', null, 400);
      }

      // Format current date in local YYYY-MM-DD
      const now = new Date();
      const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

      // Date validation
      const sortedDates = [...dates].map((d) => String(d).split('T')[0]).filter(Boolean).sort();
      const firstDate = sortedDates[0];
      const lastDate = sortedDates[sortedDates.length - 1];

      // Duration specific date validation
      if (Number(duration) === 3) {
        if (firstDate < todayStr) {
          return ApiResponse.error(res, 'Start Date must not be earlier than today.', null, 400);
        }
        if (lastDate < firstDate) {
          return ApiResponse.error(res, 'End Date must not be earlier than the selected Start Date.', null, 400);
        }
      } else {
        if (firstDate < todayStr) {
          return ApiResponse.error(res, 'Leave date must not be earlier than today.', null, 400);
        }
      }

      // Check duplicate leave applications
      const duplicateCheck = await LeaveModel.checkDuplicateLeave(schoolId, {
        role: leaveRole,
        staff_id: staffId,
        dates,
      });

      if (duplicateCheck.hasDuplicate) {
        const dupDates = [...new Set(duplicateCheck.duplicates.map((d) => d.leave_date))].join(', ');
        const dupTypes = [...new Set(duplicateCheck.duplicates.map((d) => d.leave_name).filter(Boolean))].join(', ');
        return ApiResponse.error(
          res,
          `Cannot apply for leave: An active leave application already exists for ${dupDates}${dupTypes ? ` (${dupTypes})` : ''}. Duplicate leave applications on the same day are not allowed.`,
          null,
          400
        );
      }

      // Check quota restriction (includes both approved and pending active leave requests)
      const quota = await LeaveModel.getStaffLeaveQuota(schoolId, leaveRole, staffId, Number(leave_id));
      if (!quota || !quota.leave_exists || quota.leave_status !== 1) {
        return ApiResponse.error(res, 'Selected leave type is invalid or inactive.', null, 400);
      }

      if (branchId && (!quota.leave_branch_id || Number(quota.leave_branch_id) !== Number(branchId))) {
        return ApiResponse.error(
          res,
          'Access denied: Selected leave type does not belong to your campus branch.',
          null,
          403
        );
      }

      if (quota.max_quota > 0) {
        const uniqueDates = [...new Set(sortedDates)];
        let requestedDays = 1;
        if (Number(duration) === 2) {
          requestedDays = 0.5;
        } else if (Number(duration) === 3 && uniqueDates.length > 0) {
          requestedDays = uniqueDates.length;
        }

        if (quota.used_days >= quota.max_quota || quota.remaining_days <= 0) {
          return ApiResponse.error(
            res,
            `Cannot apply for leave: You have already utilized all ${quota.max_quota} allowed day(s) for "${quota.leave_name}" (Approved: ${quota.approved_days}, Pending: ${quota.pending_days}, Remaining: 0).`,
            null,
            400
          );
        }

        if ((quota.used_days + requestedDays) > quota.max_quota) {
          return ApiResponse.error(
            res,
            `Cannot apply for leave: Requested duration (${requestedDays} day(s)) exceeds your remaining leave balance of ${quota.remaining_days} day(s) for "${quota.leave_name}" (Allowed Limit: ${quota.max_quota} days, Used/Applied: ${quota.used_days} days, Remaining: ${quota.remaining_days} days).`,
            null,
            400
          );
        }
      }

      // Resolve applicant name and branch from user_master (role 1) or teacher_master (role 2)
      let applicantFullName = [req.user?.firstName, req.user?.lastName].filter(Boolean).join(' ').trim();
      try {
        const table = leaveRole === 1 ? 'user_master' : 'teacher_master';
        const [actorRows] = await pool.query(
          `SELECT first_name, last_name, branch_id FROM ${table} WHERE id = ? AND school_id = ? LIMIT 1`,
          [staffId, schoolId]
        );
        if (actorRows && actorRows[0]) {
          const dbName = [actorRows[0].first_name, actorRows[0].last_name].filter(Boolean).join(' ').trim();
          if (dbName) applicantFullName = dbName;
          if (!branchId && actorRows[0].branch_id) branchId = Number(actorRows[0].branch_id);
        }
      } catch (_) {}

      const leaveId = await LeaveModel.createLeave(schoolId, {
        role: leaveRole,
        staff_id: staffId,
        leave_id,
        duration,
        document,
        leave_reason,
        dates,
        branch_id: branchId,
      });

      // Notify School Admins / Branch Admins asynchronously about the new leave request
      const displayApplicantName = applicantFullName || (isAdminPortal ? 'A staff member' : 'A teacher');
      const dateSummary =
        firstDate && lastDate && firstDate !== lastDate
          ? `${firstDate} to ${lastDate}`
          : firstDate || '';
      const leaveTypeLabel = quota?.leave_name ? `${quota.leave_name} ` : '';
      const pushBody = `${displayApplicantName} applied for ${leaveTypeLabel}leave${dateSummary ? ` (${dateSummary})` : ''}.`;

      PushNotificationService.sendToRoles({
        roles: ['admin', 'staff'],
        school_id: schoolId,
        branch_id: branchId,
        title: 'New Leave Application',
        body: pushBody,
        category: 'leave',
        data: {
          type: 'leave',
          category: 'leave',
          eventKey: `leave_apply_${leaveId}`,
          leaveId: String(leaveId),
          status: '1',
          url: '/admin/leaves',
        },
      }).catch((pushErr) => console.warn('[Teacher Leave Apply Push Error]:', pushErr?.message));

      return ApiResponse.success(res, 'Leave applied successfully.', { leaveId }, 201);
    } catch (error) {
      console.error('Error in TeacherLeaveController.applyLeave:', error);
      if (error.statusCode === 400) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }
}

module.exports = TeacherLeaveController;
