const TeacherSelfAttendanceModel = require('../models/teacherSelfAttendance.model');
const ApiResponse = require('../utils/api.response');
const { haversineMeters, isValidLatLng } = require('../utils/geo.util');
const { nowInTz, toSchoolIso, diffMinutes } = require('../utils/schoolTime.util');

const ATTENDANCE_LABELS = { 0: 'Absent', 1: 'Present', 2: 'Late', 3: 'Half Day' };

/* ---------------------------------------------------------------------------
 * Simple in-memory rate limiter for check-in / check-out (per teacher)
 * ------------------------------------------------------------------------- */
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_MAX = 10;
const rateBuckets = new Map();

function isRateLimited(key) {
  const now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  hits.push(now);
  rateBuckets.set(key, hits);
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) {
      if (!v.length || now - v[v.length - 1] > RATE_WINDOW_MS) rateBuckets.delete(k);
    }
  }
  return hits.length > RATE_MAX;
}

/* ---------------------------------------------------------------------------
 * Helpers
 * ------------------------------------------------------------------------- */
const formatTime12 = (hhmmss) => {
  if (!hhmmss) return '';
  const [h, m] = String(hhmmss).split(':').map(Number);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${suffix}`;
};

const timePartOf = (dateTime) => {
  if (!dateTime) return null;
  if (dateTime instanceof Date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(dateTime.getHours())}:${pad(dateTime.getMinutes())}:${pad(dateTime.getSeconds())}`;
  }
  return String(dateTime).replace('T', ' ').slice(11, 19);
};

/**
 * Shared GPS, anti-mock, accuracy, and campus radius validation for both check-in and check-out.
 */
function validateGeoCheckPayload(body, geofence) {
  const { latitude, longitude, accuracy, is_mocked } = body || {};

  if (!isValidLatLng(latitude, longitude)) {
    return {
      ok: false,
      statusCode: 400,
      message: 'Unable to read your location. Please enable GPS and try again.',
      errors: { code: 'INVALID_LOCATION' },
    };
  }

  if (is_mocked === true || is_mocked === 'true' || Number(is_mocked) === 1) {
    return {
      ok: false,
      statusCode: 403,
      message: 'Fake GPS detected. Please disable mock location apps and try again.',
      errors: { code: 'MOCK_LOCATION' },
    };
  }

  const acc = Number(accuracy);
  if (!Number.isFinite(acc) || acc <= 0 || acc > geofence.max_accuracy_m) {
    const shown = Number.isFinite(acc) ? Math.round(acc) : null;
    return {
      ok: false,
      statusCode: 422,
      message: `GPS signal is weak${shown ? ` (±${shown} m)` : ''}. Move to an open area and try again.`,
      errors: { code: 'LOW_ACCURACY', accuracy_m: shown, max_accuracy_m: geofence.max_accuracy_m },
    };
  }

  const distance = haversineMeters(Number(latitude), Number(longitude), geofence.latitude, geofence.longitude);
  const distanceRounded = Math.round(distance * 100) / 100;
  if (distance > geofence.radius_m) {
    return {
      ok: false,
      statusCode: 403,
      message: `You are ${Math.round(distance)} m away from campus. Allowed range: ${geofence.radius_m} m.`,
      errors: { code: 'OUTSIDE_RADIUS', distance_m: Math.round(distance), radius_m: geofence.radius_m },
    };
  }

  return {
    ok: true,
    latitude: Number(Number(latitude).toFixed(7)),
    longitude: Number(Number(longitude).toFixed(7)),
    accuracy: Math.round(acc * 100) / 100,
    distance,
    distanceRounded,
  };
}

class TeacherSelfAttendanceController {
  static getContext(req) {
    const isAdminPortal = req.user?.portalType === 'AdminPortal';
    const schoolId = Number(req.user?.schoolId || req.user?.school_id || 0);
    if (!schoolId) {
      const err = new Error('School context required. Please log in again.');
      err.statusCode = 401;
      throw err;
    }

    if (isAdminPortal) {
      const actorId = Number(req.user?.userId || req.user?.id || 0);
      if (!actorId) {
        const err = new Error('Only teacher or staff accounts can mark self attendance.');
        err.statusCode = 403;
        throw err;
      }
      return { actorId, teacherId: actorId, schoolId, isAdminPortal: true };
    }

    const isTeacherToken =
      String(req.user?.roleName || req.user?.role || '').toLowerCase() === 'teacher' ||
      req.user?.portalType === 'TeacherPortal';
    const teacherId = Number(req.user?.teacherId || (isTeacherToken ? req.user?.userId || req.user?.id : 0) || 0);
    if (!teacherId) {
      const err = new Error('Only teacher or staff accounts can mark self attendance.');
      err.statusCode = 403;
      throw err;
    }
    return { actorId: teacherId, teacherId, schoolId, isAdminPortal: false };
  }

  /**
   * Builds the full status for the teacher or admin/staff user for "today" (school timezone).
   * Shared by GET /status, POST /check-in, and POST /check-out.
   */
  static async buildStatus(actorId, schoolId, isAdminPortal = false) {
    const now = nowInTz();
    const cfg = isAdminPortal
      ? await TeacherSelfAttendanceModel.getStaffBranchConfig(actorId, schoolId)
      : await TeacherSelfAttendanceModel.getTeacherBranchConfig(actorId, schoolId);
    if (!cfg) {
      const err = new Error(isAdminPortal ? 'Staff account not found.' : 'Teacher account not found.');
      err.statusCode = 404;
      throw err;
    }

    const lateAfter = cfg.late_after ? String(cfg.late_after).slice(0, 8) : null;
    const hasPin = isValidLatLng(cfg.latitude, cfg.longitude);
    const geofenceReady = Boolean(cfg.b_id) && hasPin && Number(cfg.geo_attendance_enabled) === 1;

    const geofence = geofenceReady
      ? {
          latitude: Number(cfg.latitude),
          longitude: Number(cfg.longitude),
          radius_m: Number(cfg.attendance_radius_m) || 150,
          max_accuracy_m: Number(cfg.gps_max_accuracy_m) || 100,
          late_after: lateAfter ? lateAfter.slice(0, 5) : null,
          address: cfg.geo_address || null,
        }
      : null;

    const record = await TeacherSelfAttendanceModel.getTodayRecord(actorId, schoolId, now.dateStr, isAdminPortal);
    const marked = Boolean(record && Number(record.status) === 1);
    const attendanceNum = marked ? Number(record.attendance) : null;
    const checkedOut = Boolean(marked && record.check_out_time);
    const checkInIso = marked ? toSchoolIso(record.check_in_time) : null;
    const checkOutIso = checkedOut ? toSchoolIso(record.check_out_time) : null;
    const workingMinutes =
      marked && record.check_in_time && record.check_out_time
        ? diffMinutes(record.check_in_time, record.check_out_time)
        : null;

    const today = {
      marked,
      attendance: attendanceNum,
      label: marked ? ATTENDANCE_LABELS[attendanceNum] || 'Marked' : null,
      check_in_time: checkInIso,
      source: marked ? record.source || 'admin' : null,
      distance_m: marked && record.distance_m !== null && record.distance_m !== undefined ? Number(record.distance_m) : null,
      checked_out: checkedOut,
      check_out_time: checkOutIso,
      check_out_source: checkedOut ? record.check_out_source || null : null,
      check_out_distance_m:
        checkedOut && record.check_out_distance_m !== null && record.check_out_distance_m !== undefined
          ? Number(record.check_out_distance_m)
          : null,
      working_minutes: workingMinutes,
    };

    // Derive check-out eligibility (no cooldown; requires active Present/Late/Half Day + campus geofence)
    let canCheckOut = false;
    let checkOutReason = null;
    let checkOutMessage = null;

    if (!geofenceReady) {
      checkOutReason = 'GEOFENCE_NOT_SET';
      checkOutMessage = 'Attendance location is not configured for your branch. Please contact the school admin.';
    } else if (!marked) {
      checkOutReason = 'NOT_CHECKED_IN';
      checkOutMessage = 'Please check in first before checking out.';
    } else if (attendanceNum === 0) {
      checkOutReason = 'MARKED_ABSENT';
      checkOutMessage = 'Check-out is not available because your attendance is marked Absent.';
    } else if (checkedOut) {
      const outTxt = checkOutIso ? ` at ${formatTime12(timePartOf(record.check_out_time))}` : '';
      checkOutReason = 'ALREADY_CHECKED_OUT';
      checkOutMessage = `You have already checked out${outTxt}.`;
    } else {
      canCheckOut = true;
    }

    const leave = await TeacherSelfAttendanceModel.getTodayApprovedLeave(
      actorId,
      schoolId,
      now.dateStr,
      isAdminPortal ? 1 : 2
    );
    const halfDayLeave = Boolean(leave && Number(leave.duration) === 2);

    const status = {
      server_time: now.iso,
      date: now.dateStr,
      branch: cfg.b_id ? { id: Number(cfg.b_id), name: cfg.branch_name } : null,
      geofence,
      today,
      half_day_leave: halfDayLeave,
      blocked: false,
      reason: null,
      message: null,
      extra: {},
      will_be_late: Boolean(!halfDayLeave && lateAfter && now.timeStr > lateAfter),
      can_check_out: canCheckOut,
      check_out_reason: checkOutReason,
      check_out_message: checkOutMessage,
    };

    const block = (reason, message, extra = {}) => {
      status.blocked = true;
      status.reason = reason;
      status.message = message;
      status.extra = extra;
      return status;
    };

    // 1. Location configured?
    if (!geofenceReady) {
      return {
        status: block(
          'GEOFENCE_NOT_SET',
          'Attendance location is not configured for your branch. Please contact the school admin.'
        ),
        cfg,
        now,
        record,
      };
    }

    // 2. Holiday
    const holiday = await TeacherSelfAttendanceModel.getTodayHoliday(schoolId, cfg.branch_id, now.dateStr);
    if (holiday) {
      return {
        status: block('HOLIDAY', `Today is a holiday${holiday.title ? `: ${holiday.title}` : ''}. Attendance is not required.`, {
          title: holiday.title || null,
        }),
        cfg,
        now,
        record,
      };
    }

    // 3. Weekly off
    const workingDays = String(cfg.working_days || '1,2,3,4,5,6')
      .split(',')
      .map((d) => Number(d.trim()));
    if (!workingDays.includes(now.isoDay)) {
      return { status: block('WEEKLY_OFF', 'Today is a weekly off. Attendance is not required.'), cfg, now, record };
    }

    // 4. Approved full-day / multiple-day leave (half-day leave is allowed)
    if (leave && !halfDayLeave) {
      return {
        status: block(
          'ON_LEAVE',
          `You are on approved leave today${leave.leave_name ? ` (${leave.leave_name})` : ''}. Attendance cannot be marked.`,
          { leave_name: leave.leave_name || null }
        ),
        cfg,
        now,
        record,
      };
    }

    // 5. Already marked (by app, machine, or admin)
    if (marked) {
      const timeTxt = today.check_in_time ? ` at ${formatTime12(timePartOf(record.check_in_time))}` : '';
      const outTxt = today.check_out_time ? ` and checked out at ${formatTime12(timePartOf(record.check_out_time))}` : '';
      const msg = checkedOut
        ? `Checked in${timeTxt}${outTxt}.`
        : today.source === 'admin'
        ? `Your attendance has been marked by the admin: ${today.label}.`
        : `Attendance already marked${timeTxt}: ${today.label}.`;
      return {
        status: block('ALREADY_MARKED', msg, {
          attendance: today.attendance,
          label: today.label,
          check_in_time: today.check_in_time,
          check_out_time: today.check_out_time,
          source: today.source,
        }),
        cfg,
        now,
        record,
      };
    }

    return { status, cfg, now, record };
  }

  /**
   * GET /teacher/attendance/self/status
   */
  static async getStatus(req, res, next) {
    try {
      const { actorId, schoolId, isAdminPortal } = TeacherSelfAttendanceController.getContext(req);
      const { status } = await TeacherSelfAttendanceController.buildStatus(actorId, schoolId, isAdminPortal);
      const { extra, ...payload } = status;
      return ApiResponse.success(res, 'Attendance status fetched successfully.', payload);
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /teacher/attendance/self/check-in
   * Body: { latitude, longitude, accuracy, is_mocked, device_info }
   */
  static async checkIn(req, res, next) {
    try {
      const { actorId, schoolId, isAdminPortal } = TeacherSelfAttendanceController.getContext(req);

      if (isRateLimited(`${isAdminPortal ? 'staff' : 'teacher'}:${schoolId}:${actorId}`)) {
        return ApiResponse.error(res, 'Too many attempts. Please wait a few minutes and try again.', { code: 'RATE_LIMITED' }, 429);
      }

      const { latitude, longitude, device_info } = req.body || {};
      if (!isValidLatLng(latitude, longitude)) {
        return ApiResponse.error(res, 'Unable to read your location. Please enable GPS and try again.', { code: 'INVALID_LOCATION' }, 400);
      }

      const { status, cfg, now, record } = await TeacherSelfAttendanceController.buildStatus(actorId, schoolId, isAdminPortal);

      if (status.blocked) {
        const httpByReason = { GEOFENCE_NOT_SET: 400, HOLIDAY: 403, WEEKLY_OFF: 403, ON_LEAVE: 403, ALREADY_MARKED: 409 };
        return ApiResponse.error(res, status.message, { code: status.reason, ...status.extra }, httpByReason[status.reason] || 403);
      }

      const geoCheck = validateGeoCheckPayload(req.body, status.geofence);
      if (!geoCheck.ok) {
        return ApiResponse.error(res, geoCheck.message, geoCheck.errors, geoCheck.statusCode);
      }

      // 9. Decide status: Half Day (approved half-day leave) > Late (only if cutoff set) > Present
      const lateAfter = status.geofence.late_after ? `${status.geofence.late_after}:00`.slice(0, 8) : null;
      let attendance = 1;
      if (status.half_day_leave) attendance = 3;
      else if (lateAfter && now.timeStr > lateAfter) attendance = 2;

      const appLabel = isAdminPortal ? 'Staff App' : 'Teacher App';
      const data = {
        schoolId,
        branchId: cfg.branch_id,
        teacherId: actorId,
        userId: actorId,
        attendance,
        dateStr: now.dateStr,
        checkInTime: now.dateTimeStr,
        latitude: geoCheck.latitude,
        longitude: geoCheck.longitude,
        accuracy: geoCheck.accuracy,
        distance: geoCheck.distanceRounded,
        deviceInfo: device_info,
        notes: status.half_day_leave ? `Self check-in (${appLabel}) - Half day leave` : `Self check-in (${appLabel})`,
      };

      try {
        if (record && Number(record.status) !== 1) {
          await TeacherSelfAttendanceModel.reuseRowForAppCheckIn(record.id, data, isAdminPortal);
        } else {
          await TeacherSelfAttendanceModel.insertAppCheckIn(data, isAdminPortal);
        }
      } catch (dbErr) {
        if (dbErr && dbErr.code === 'ER_DUP_ENTRY') {
          return ApiResponse.error(res, 'Attendance has already been marked for today.', { code: 'ALREADY_MARKED' }, 409);
        }
        throw dbErr;
      }

      const label = ATTENDANCE_LABELS[attendance];
      return ApiResponse.success(
        res,
        `Attendance marked ${label} at ${formatTime12(now.timeStr)}.`,
        {
          attendance,
          label,
          check_in_time: now.iso,
          distance_m: Math.round(geoCheck.distance),
          message: `Attendance marked ${label} at ${formatTime12(now.timeStr)}.`,
        },
        201
      );
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /teacher/attendance/self/check-out
   * Body: { latitude, longitude, accuracy, is_mocked, device_info }
   */
  static async checkOut(req, res, next) {
    try {
      const { actorId, schoolId, isAdminPortal } = TeacherSelfAttendanceController.getContext(req);

      if (isRateLimited(`checkout:${isAdminPortal ? 'staff' : 'teacher'}:${schoolId}:${actorId}`)) {
        return ApiResponse.error(res, 'Too many attempts. Please wait a few minutes and try again.', { code: 'RATE_LIMITED' }, 429);
      }

      const { latitude, longitude, device_info } = req.body || {};
      if (!isValidLatLng(latitude, longitude)) {
        return ApiResponse.error(res, 'Unable to read your location. Please enable GPS and try again.', { code: 'INVALID_LOCATION' }, 400);
      }

      const { status, now, record } = await TeacherSelfAttendanceController.buildStatus(actorId, schoolId, isAdminPortal);

      if (!status.can_check_out) {
        const httpByReason = {
          GEOFENCE_NOT_SET: 400,
          NOT_CHECKED_IN: 409,
          MARKED_ABSENT: 403,
          ALREADY_CHECKED_OUT: 409,
        };
        const code = status.check_out_reason || 'CHECKOUT_NOT_ALLOWED';
        return ApiResponse.error(
          res,
          status.check_out_message || 'Check-out is not available right now.',
          {
            code,
            check_in_time: status.today.check_in_time,
            check_out_time: status.today.check_out_time,
          },
          httpByReason[code] || 400
        );
      }

      const geoCheck = validateGeoCheckPayload(req.body, status.geofence);
      if (!geoCheck.ok) {
        return ApiResponse.error(res, geoCheck.message, geoCheck.errors, geoCheck.statusCode);
      }

      const workingMinutes = record.check_in_time ? diffMinutes(record.check_in_time, now.dateTimeStr) : null;
      const updated = await TeacherSelfAttendanceModel.recordAppCheckOut(
        record.id,
        {
          checkOutTime: now.dateTimeStr,
          latitude: geoCheck.latitude,
          longitude: geoCheck.longitude,
          accuracy: geoCheck.accuracy,
          distance: geoCheck.distanceRounded,
          deviceInfo: device_info,
          workingMinutes,
        },
        isAdminPortal
      );

      if (!updated) {
        return ApiResponse.error(res, 'You have already checked out for today.', { code: 'ALREADY_CHECKED_OUT' }, 409);
      }

      const msg = `Checked out at ${formatTime12(now.timeStr)}.`;

      return ApiResponse.success(res, msg, {
        attendance: status.today.attendance,
        label: status.today.label,
        check_in_time: status.today.check_in_time,
        check_out_time: now.iso,
        working_minutes: workingMinutes,
        distance_m: Math.round(geoCheck.distance),
        message: msg,
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = TeacherSelfAttendanceController;
