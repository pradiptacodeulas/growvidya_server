const { pool } = require('../config/db.config');
const { nowInTz, normalizeTime, DEFAULT_TZ } = require('../utils/schoolTime.util');
const { classifyEntityCode } = require('../utils/entityCode.util');

const ATTENDANCE_LABELS = {
  0: 'Absent',
  1: 'Present',
  2: 'Late',
  3: 'Halfday',
};

const MONTH_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const CLOCK_SKEW_TOLERANCE_SEC = 5 * 60; // 5 minutes tolerance for slight device clock drift

function pad2(n) {
  return String(n).padStart(2, '0');
}

function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

function timeStrToSeconds(timeStr) {
  const [h, m, s] = String(timeStr).split(':').map(Number);
  return h * 3600 + m * 60 + (s || 0);
}

function formatTime12h(timeStr) {
  const [h, m] = String(timeStr).split(':').map(Number);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${pad2(h12)}:${pad2(m)} ${suffix}`;
}

/**
 * Deterministically parse punch timestamps in school wall-clock timezone.
 *
 * Primary machine format:
 *   "27 Nov 2026, 08:30:00 am" (case-insensitive, optional comma/seconds, short or full month name)
 * Also supports:
 *   - "YYYY-MM-DD HH:mm:ss" / "YYYY-MM-DDTHH:mm:ss" (naive school local time)
 *   - Timezone-aware ISO-8601 ("2026-11-27T08:30:00+05:30" or "...Z"), converted to DEFAULT_TZ
 *
 * Returns:
 *   { ok: true, dateStr, timeStr, dateTimeStr }
 *   or { ok: false, reasonCode: 'INVALID_TIMESTAMP' | 'FUTURE_TIMESTAMP', reason: string }
 */
function parsePunchTimestamp(rawValue, { nowDate = new Date(), tz = DEFAULT_TZ } = {}) {
  if (rawValue === null || rawValue === undefined || String(rawValue).trim() === '') {
    return {
      ok: false,
      reasonCode: 'INVALID_TIMESTAMP',
      reason: 'punchTime is required (e.g. "27 Nov 2026, 08:30:00 am").',
    };
  }

  const raw = String(rawValue).trim();
  let dateStr = null;
  let timeStr = null;

  // 1. Primary format: "27 Nov 2026, 08:30:00 am" (also accepts 1-digit day/hour, optional comma/seconds, optional am/pm)
  const humanMatch = raw.match(
    /^(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})\s*,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(am|pm))?$/i
  );
  if (humanMatch) {
    const day = parseInt(humanMatch[1], 10);
    const monthKey = humanMatch[2].toLowerCase();
    const month = MONTH_MAP[monthKey];
    const year = parseInt(humanMatch[3], 10);
    let hour = parseInt(humanMatch[4], 10);
    const minute = parseInt(humanMatch[5], 10);
    const second = humanMatch[6] !== undefined ? parseInt(humanMatch[6], 10) : 0;
    const meridiem = humanMatch[7] ? humanMatch[7].toLowerCase() : null;

    if (!month || !isValidCalendarDate(year, month, day)) {
      return {
        ok: false,
        reasonCode: 'INVALID_TIMESTAMP',
        reason: `Invalid calendar date in punchTime "${raw}".`,
      };
    }

    if (minute > 59 || second > 59) {
      return {
        ok: false,
        reasonCode: 'INVALID_TIMESTAMP',
        reason: `Invalid time in punchTime "${raw}".`,
      };
    }

    if (meridiem) {
      if (hour < 1 || hour > 12) {
        return {
          ok: false,
          reasonCode: 'INVALID_TIMESTAMP',
          reason: `Invalid 12-hour clock value in punchTime "${raw}".`,
        };
      }
      if (meridiem === 'am') {
        hour = hour === 12 ? 0 : hour;
      } else {
        hour = hour === 12 ? 12 : hour + 12;
      }
    } else if (hour > 23) {
      return {
        ok: false,
        reasonCode: 'INVALID_TIMESTAMP',
        reason: `Invalid 24-hour clock value in punchTime "${raw}".`,
      };
    }

    dateStr = `${year}-${pad2(month)}-${pad2(day)}`;
    timeStr = `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`;
  }

  // 2. Naive ISO / SQL format: "2026-11-27 08:30:00" or "2026-11-27T08:30:00"
  if (!dateStr) {
    const sqlMatch = raw.match(
      /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,6})?$/
    );
    if (sqlMatch) {
      const year = parseInt(sqlMatch[1], 10);
      const month = parseInt(sqlMatch[2], 10);
      const day = parseInt(sqlMatch[3], 10);
      const hour = parseInt(sqlMatch[4], 10);
      const minute = parseInt(sqlMatch[5], 10);
      const second = sqlMatch[6] !== undefined ? parseInt(sqlMatch[6], 10) : 0;

      if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
        return {
          ok: false,
          reasonCode: 'INVALID_TIMESTAMP',
          reason: `Invalid date or time in punchTime "${raw}".`,
        };
      }

      dateStr = `${year}-${pad2(month)}-${pad2(day)}`;
      timeStr = `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`;
    }
  }

  // 3. Timezone-aware ISO-8601: "2026-11-27T08:30:00+05:30" or "2026-11-27T03:00:00Z"
  if (!dateStr && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      const inSchoolTz = nowInTz(tz, parsed);
      dateStr = inSchoolTz.dateStr;
      timeStr = inSchoolTz.timeStr;
    }
  }

  if (!dateStr || !timeStr) {
    return {
      ok: false,
      reasonCode: 'INVALID_TIMESTAMP',
      reason: `Unrecognized punchTime format "${raw}". Expected e.g. "27 Nov 2026, 08:30:00 am".`,
    };
  }

  // Future check in school timezone (past dates are allowed for offline device uploads)
  const nowSchool = nowInTz(tz, nowDate);
  if (dateStr > nowSchool.dateStr) {
    return {
      ok: false,
      reasonCode: 'FUTURE_TIMESTAMP',
      reason: `Future date "${dateStr}" is not allowed.`,
    };
  }
  if (
    dateStr === nowSchool.dateStr &&
    timeStrToSeconds(timeStr) - timeStrToSeconds(nowSchool.timeStr) > CLOCK_SKEW_TOLERANCE_SEC
  ) {
    return {
      ok: false,
      reasonCode: 'FUTURE_TIMESTAMP',
      reason: `Future punch time "${dateStr} ${timeStr}" is not allowed.`,
    };
  }

  return {
    ok: true,
    dateStr,
    timeStr,
    dateTimeStr: `${dateStr} ${timeStr}`,
  };
}

/**
 * Determine Present (1) vs Late (2) using an optional branch late_after threshold.
 * When lateAfter is null/blank, no late cutoff applies and check-ins are always Present (1).
 */
function resolveAttendanceStatus(timeStr, lateAfter = null) {
  const normalizedCutoff = lateAfter ? normalizeTime(lateAfter) : null;
  const attendance = normalizedCutoff && timeStr > normalizedCutoff ? 2 : 1;
  return {
    attendance,
    attendanceLabel: ATTENDANCE_LABELS[attendance],
    lateAfter: normalizedCutoff,
  };
}

class AttendanceDeviceModel {
  static async getBranchForSchool(branchId, schoolId) {
    const [rows] = await pool.query(
      `SELECT id, branch_name, status, late_after, staff_late_after
       FROM branch_master
       WHERE id = ? AND school_id = ?
       LIMIT 1`,
      [Number(branchId), Number(schoolId)]
    );
    return rows && rows[0] ? rows[0] : null;
  }

  static async getBranchLateAfterMap(schoolId) {
    const [rows] = await pool.query(
      `SELECT id, late_after, staff_late_after FROM branch_master WHERE school_id = ?`,
      [schoolId]
    );
    const map = new Map();
    for (const row of rows || []) {
      map.set(Number(row.id), {
        teacherLateAfter: row.late_after ? normalizeTime(row.late_after) : null,
        staffLateAfter: row.staff_late_after ? normalizeTime(row.staff_late_after) : null,
      });
    }
    return map;
  }

  static async getDefaultAcademicYearId(schoolId) {
    const [rows] = await pool.query(
      `SELECT id FROM academic_year_master WHERE school_id = ? ORDER BY is_current DESC, id DESC LIMIT 1`,
      [schoolId]
    );
    return rows && rows[0] ? Number(rows[0].id) : 0;
  }

  static async bulkResolveEntities(
    schoolId,
    { studentCodes = [], teacherCodes = [], staffCodes = [], branchId = null }
  ) {
    const resolved = {
      student: new Map(),
      teacher: new Map(),
      staff: new Map(),
    };
    const targetBranchId = branchId ? Number(branchId) : null;

    if (studentCodes.length > 0) {
      const orderSql = targetBranchId
        ? 'ORDER BY (branch_id = ?) DESC, (status = 1) DESC, id DESC'
        : 'ORDER BY (status = 1) DESC, id DESC';
      const params = targetBranchId
        ? [schoolId, studentCodes, targetBranchId]
        : [schoolId, studentCodes];
      const [rows] = await pool.query(
        `SELECT id, branch_id, academic_year, first_name, last_name, student_code, status
         FROM student_master
         WHERE school_id = ? AND student_code IN (?) AND status != 4
         ${orderSql}`,
        params
      );
      for (const row of rows || []) {
        const key = String(row.student_code || '').trim().toUpperCase();
        // Keep the highest-priority row (matching branch first, active status=1, then latest id for promoted students)
        if (key && !resolved.student.has(key)) {
          resolved.student.set(key, {
            id: Number(row.id),
            branchId: row.branch_id ? Number(row.branch_id) : null,
            academicYear: row.academic_year ? Number(row.academic_year) : null,
            name: `${String(row.first_name || '').trim()} ${String(row.last_name || '').trim()}`.trim(),
            status: Number(row.status),
          });
        }
      }
    }

    if (teacherCodes.length > 0) {
      const orderSql = targetBranchId
        ? 'ORDER BY (branch_id = ?) DESC, (status = 1) DESC, id DESC'
        : 'ORDER BY (status = 1) DESC, id DESC';
      const params = targetBranchId
        ? [schoolId, teacherCodes, targetBranchId]
        : [schoolId, teacherCodes];
      const [rows] = await pool.query(
        `SELECT id, branch_id, first_name, last_name, teacher_code, status
         FROM teacher_master
         WHERE school_id = ? AND teacher_code IN (?) AND status != 4
         ${orderSql}`,
        params
      );
      for (const row of rows || []) {
        const key = String(row.teacher_code || '').trim().toUpperCase();
        if (key && !resolved.teacher.has(key)) {
          resolved.teacher.set(key, {
            id: Number(row.id),
            branchId: row.branch_id ? Number(row.branch_id) : null,
            name: `${String(row.first_name || '').trim()} ${String(row.last_name || '').trim()}`.trim(),
            status: Number(row.status),
          });
        }
      }
    }

    if (staffCodes.length > 0) {
      const orderSql = targetBranchId
        ? 'ORDER BY (branch_id = ?) DESC, (status = 1) DESC, id DESC'
        : 'ORDER BY (status = 1) DESC, id DESC';
      const params = targetBranchId
        ? [schoolId, staffCodes, targetBranchId]
        : [schoolId, staffCodes];
      const [rows] = await pool.query(
        `SELECT id, branch_id, first_name, last_name, staff_code, status
         FROM user_master
         WHERE school_id = ? AND staff_code IN (?) AND status != 4
         ${orderSql}`,
        params
      );
      for (const row of rows || []) {
        const key = String(row.staff_code || '').trim().toUpperCase();
        if (key && !resolved.staff.has(key)) {
          resolved.staff.set(key, {
            id: Number(row.id),
            branchId: row.branch_id ? Number(row.branch_id) : null,
            name: `${String(row.first_name || '').trim()} ${String(row.last_name || '').trim()}`.trim(),
            status: Number(row.status),
          });
        }
      }
    }

    return resolved;
  }

  /**
   * Persist a single punch with strict first-punch-wins semantics.
   */
  static async persistFirstPunch({
    entityType,
    schoolId,
    branchId,
    entityId,
    academicYear,
    attendance,
    dateStr,
    dateTimeStr,
    notes,
    deviceInfo,
    markedBy,
  }) {
    const tableMeta = {
      student: { table: 'student_attendance', fkCol: 'student_id' },
      teacher: { table: 'teacher_attendance', fkCol: 'teacher_id' },
      staff: { table: 'user_master_attendance', fkCol: 'user_master_id' },
    }[entityType];

    // Check existing record for this person on this calendar day
    const [existingRows] = await pool.query(
      `SELECT id, attendance, status, check_in_time, source
       FROM \`${tableMeta.table}\`
       WHERE school_id = ? AND \`${tableMeta.fkCol}\` = ? AND att_date = ?
       LIMIT 1`,
      [schoolId, entityId, dateStr]
    );

    if (existingRows && existingRows.length > 0) {
      const existing = existingRows[0];
      const isSystemAutoAbsent =
        Number(existing.status) === 1 &&
        Number(existing.attendance) === 0 &&
        String(existing.source || '').toLowerCase() === 'system';

      if (Number(existing.status) === 1 && !isSystemAutoAbsent) {
        return {
          saved: false,
          skipped: true,
          reasonCode: 'ALREADY_MARKED',
          reason: `Attendance already marked for ${dateStr} (first punch preserved).`,
          existingAttendance: Number(existing.attendance),
          existingAttendanceLabel: ATTENDANCE_LABELS[Number(existing.attendance)] || 'Marked',
        };
      }

      // Inactive / soft-deleted row or system auto-absent row -> upgrade with machine punch
      if (entityType === 'student') {
        await pool.query(
          `UPDATE student_attendance
           SET attendance = ?, academic_year = ?, notes = ?, date = ?, status = 1,
               source = 'machine', check_in_time = ?, device_info = ?, marked_by = ?,
               branch_id = COALESCE(?, branch_id)
           WHERE id = ?`,
          [attendance, academicYear, notes, dateStr, dateTimeStr, deviceInfo, markedBy, branchId, existing.id]
        );
      } else {
        await pool.query(
          `UPDATE \`${tableMeta.table}\`
           SET attendance = ?, notes = ?, date = ?, status = 1,
               source = 'machine', check_in_time = ?, device_info = ?, marked_by = ?,
               branch_id = COALESCE(?, branch_id)
           WHERE id = ?`,
          [attendance, notes, dateStr, dateTimeStr, deviceInfo, markedBy, branchId, existing.id]
        );
      }

      return { saved: true, skipped: false };
    }

    try {
      if (entityType === 'student') {
        await pool.query(
          `INSERT INTO student_attendance
            (school_id, branch_id, student_id, attendance, academic_year, notes, date, status, source, check_in_time, device_info, marked_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'machine', ?, ?, ?)`,
          [schoolId, branchId, entityId, attendance, academicYear, notes, dateStr, dateTimeStr, deviceInfo, markedBy]
        );
      } else {
        await pool.query(
          `INSERT INTO \`${tableMeta.table}\`
            (school_id, branch_id, \`${tableMeta.fkCol}\`, attendance, notes, date, status, source, check_in_time, device_info, marked_by)
           VALUES (?, ?, ?, ?, ?, ?, 1, 'machine', ?, ?, ?)`,
          [schoolId, branchId, entityId, attendance, notes, dateStr, dateTimeStr, deviceInfo, markedBy]
        );
      }
      return { saved: true, skipped: false };
    } catch (err) {
      if (err?.code === 'ER_DUP_ENTRY' || err?.errno === 1062) {
        return {
          saved: false,
          skipped: true,
          reasonCode: 'ALREADY_MARKED',
          reason: `Attendance already marked for ${dateStr} (first punch preserved).`,
        };
      }
      throw err;
    }
  }

  /**
   * Process a mixed batch of Student (S), Teacher (T), and Staff (any prefix other than S/T) punches.
   * Partial batch success: invalid/unknown items are reported individually while valid items are saved.
   */
  static async processBatchUpload({
    schoolId,
    branchId = null,
    isSuperAdmin = false,
    markedBy = null,
    deviceId = null,
    deviceName = null,
    records = [],
  }) {
    const cleanDeviceId = deviceId ? String(deviceId).trim() : '';
    const cleanDeviceName = deviceName ? String(deviceName).trim() : '';
    const deviceInfo = [cleanDeviceId, cleanDeviceName].filter(Boolean).join(' | ').slice(0, 255) || 'Attendance Device';

    const resultsByIndex = new Array(records.length);
    const parsedValidItems = [];
    const studentCodesSet = new Set();
    const teacherCodesSet = new Set();
    const staffCodesSet = new Set();

    // 1. Classify code & validate punchTime for every record independently
    const nowDate = new Date();
    for (let i = 0; i < records.length; i += 1) {
      const rawRec = records[i] && typeof records[i] === 'object' ? records[i] : {};
      const rawCode = rawRec.code ?? rawRec.userCode ?? rawRec.entityCode ?? '';
      const rawPunchTime = rawRec.punchTime ?? rawRec.timestamp ?? rawRec.punch_time ?? rawRec.dateTime ?? null;
      const customNotes = rawRec.notes ? String(rawRec.notes).trim() : '';

      const classified = classifyEntityCode(rawCode);
      if (!classified.ok) {
        resultsByIndex[i] = {
          index: i,
          code: classified.code,
          status: 'failed',
          reasonCode: classified.reasonCode,
          reason: classified.reason,
        };
        continue;
      }

      const { code, entityType } = classified;
      const parsedTime = parsePunchTimestamp(rawPunchTime, { nowDate });
      if (!parsedTime.ok) {
        resultsByIndex[i] = {
          index: i,
          code,
          entityType,
          status: 'failed',
          reasonCode: parsedTime.reasonCode,
          reason: parsedTime.reason,
        };
        continue;
      }

      if (entityType === 'student') studentCodesSet.add(code);
      else if (entityType === 'teacher') teacherCodesSet.add(code);
      else if (entityType === 'staff') staffCodesSet.add(code);

      parsedValidItems.push({
        index: i,
        code,
        entityType,
        dateStr: parsedTime.dateStr,
        timeStr: parsedTime.timeStr,
        dateTimeStr: parsedTime.dateTimeStr,
        customNotes,
      });
    }

    // 2. Bulk lookup entities & branch late_after cutoffs (zero N+1 queries)
    const scopedBranchId = branchId ? Number(branchId) : null;

    const [resolvedEntities, branchLateAfterMap, defaultAcademicYearId] = await Promise.all([
      AttendanceDeviceModel.bulkResolveEntities(schoolId, {
        studentCodes: Array.from(studentCodesSet),
        teacherCodes: Array.from(teacherCodesSet),
        staffCodes: Array.from(staffCodesSet),
        branchId: scopedBranchId,
      }),
      AttendanceDeviceModel.getBranchLateAfterMap(schoolId),
      studentCodesSet.size > 0
        ? AttendanceDeviceModel.getDefaultAcademicYearId(schoolId)
        : Promise.resolve(0),
    ]);

    const resolvedCandidates = [];

    for (const item of parsedValidItems) {
      const entity = resolvedEntities[item.entityType].get(item.code);
      if (!entity) {
        resultsByIndex[item.index] = {
          index: item.index,
          code: item.code,
          entityType: item.entityType,
          date: item.dateStr,
          punchTime: item.dateTimeStr,
          status: 'failed',
          reasonCode: 'CODE_NOT_FOUND',
          reason: `No ${item.entityType} found with code ${item.code} in this school.`,
        };
        continue;
      }

      if (entity.status !== 1) {
        resultsByIndex[item.index] = {
          index: item.index,
          code: item.code,
          entityType: item.entityType,
          name: entity.name,
          date: item.dateStr,
          punchTime: item.dateTimeStr,
          status: 'failed',
          reasonCode: 'ENTITY_INACTIVE',
          reason: `${item.entityType.charAt(0).toUpperCase() + item.entityType.slice(1)} (${item.code}) is inactive.`,
        };
        continue;
      }

      const isBranchMismatch =
        scopedBranchId &&
        (item.entityType === 'staff'
          ? Boolean(entity.branchId) && entity.branchId !== scopedBranchId
          : !entity.branchId || entity.branchId !== scopedBranchId);

      if (isBranchMismatch) {
        resultsByIndex[item.index] = {
          index: item.index,
          code: item.code,
          entityType: item.entityType,
          name: entity.name,
          date: item.dateStr,
          punchTime: item.dateTimeStr,
          status: 'failed',
          reasonCode: 'BRANCH_MISMATCH',
          reason: `Code ${item.code} belongs to a different branch than branchId ${scopedBranchId}.`,
        };
        continue;
      }

      resolvedCandidates.push({ ...item, entity });
    }

    // 3. Sort chronologically (dateTimeStr ASC, then original index ASC) so the earliest punch of the day ALWAYS wins
    resolvedCandidates.sort((a, b) => {
      if (a.dateTimeStr !== b.dateTimeStr) {
        return a.dateTimeStr < b.dateTimeStr ? -1 : 1;
      }
      return a.index - b.index;
    });

    // 4. Deduplicate intra-batch and persist first punch per (entityType, entityId, dateStr)
    const seenInBatch = new Set();

    for (const item of resolvedCandidates) {
      const dedupKey = `${item.entityType}:${item.entity.id}:${item.dateStr}`;
      if (seenInBatch.has(dedupKey)) {
        resultsByIndex[item.index] = {
          index: item.index,
          code: item.code,
          entityType: item.entityType,
          name: item.entity.name,
          date: item.dateStr,
          punchTime: item.dateTimeStr,
          status: 'skipped',
          reasonCode: 'DUPLICATE_IN_BATCH',
          reason: `Duplicate punch for ${item.dateStr} ignored (earlier punch kept).`,
        };
        continue;
      }
      seenInBatch.add(dedupKey);

      const effectiveBranchId = scopedBranchId || item.entity.branchId || null;
      let attendance = 1;
      let attendanceLabel = ATTENDANCE_LABELS[1];

      if (item.entityType === 'student') {
        // Students only have Present (1) or Absent (0) — never Late on punch-in
        attendance = 1;
        attendanceLabel = ATTENDANCE_LABELS[1];
      } else {
        const branchCutoffs = effectiveBranchId ? branchLateAfterMap.get(effectiveBranchId) : null;
        const lateAfter =
          item.entityType === 'staff'
            ? branchCutoffs?.staffLateAfter || null
            : branchCutoffs?.teacherLateAfter || null;
        const resolved = resolveAttendanceStatus(item.timeStr, lateAfter);
        attendance = resolved.attendance;
        attendanceLabel = resolved.attendanceLabel;
      }

      const notes =
        item.customNotes ||
        `Auto-marked via ${deviceInfo} at ${formatTime12h(item.timeStr)}`;

      const academicYear =
        item.entityType === 'student'
          ? item.entity.academicYear || defaultAcademicYearId || 0
          : null;

      const persistResult = await AttendanceDeviceModel.persistFirstPunch({
        entityType: item.entityType,
        schoolId,
        branchId: effectiveBranchId,
        entityId: item.entity.id,
        academicYear,
        attendance,
        dateStr: item.dateStr,
        dateTimeStr: item.dateTimeStr,
        notes,
        deviceInfo,
        markedBy,
      });

      if (persistResult.skipped) {
        resultsByIndex[item.index] = {
          index: item.index,
          code: item.code,
          entityType: item.entityType,
          name: item.entity.name,
          date: item.dateStr,
          punchTime: item.dateTimeStr,
          status: 'skipped',
          reasonCode: persistResult.reasonCode,
          reason: persistResult.reason,
          ...(persistResult.existingAttendance !== undefined
            ? {
                existingAttendance: persistResult.existingAttendance,
                existingAttendanceLabel: persistResult.existingAttendanceLabel,
              }
            : {}),
        };
      } else {
        resultsByIndex[item.index] = {
          index: item.index,
          code: item.code,
          entityType: item.entityType,
          name: item.entity.name,
          date: item.dateStr,
          punchTime: item.dateTimeStr,
          attendance,
          attendanceLabel,
          status: 'saved',
          reasonCode: 'MARKED',
          reason: `Attendance marked as ${attendanceLabel}.`,
        };
      }
    }

    // 5. Best-effort update last_sync_at on registered school_attendance_machines
    if (cleanDeviceId) {
      pool
        .query(
          `UPDATE school_attendance_machines
           SET last_sync_at = NOW(), updated_at = NOW()
           WHERE school_id = ? AND device_serial_number = ?`,
          [schoolId, cleanDeviceId]
        )
        .catch(() => {});
    }

    // 6. Compute summary in original input order
    let saved = 0;
    let skipped = 0;
    let failed = 0;
    for (const r of resultsByIndex) {
      if (r.status === 'saved') saved += 1;
      else if (r.status === 'skipped') skipped += 1;
      else failed += 1;
    }

    return {
      branchId: scopedBranchId,
      summary: {
        total: records.length,
        saved,
        skipped,
        failed,
      },
      results: resultsByIndex,
    };
  }
}

module.exports = {
  AttendanceDeviceModel,
  parsePunchTimestamp,
  resolveAttendanceStatus,
  ATTENDANCE_LABELS,
};
