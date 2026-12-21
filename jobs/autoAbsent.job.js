const { pool } = require('../config/db.config');
const { nowInTz, DEFAULT_TZ } = require('../utils/schoolTime.util');

const CHECK_INTERVAL_MS = 5 * 60 * 1000; // Check every 5 minutes
const RUN_AFTER_TIME = '23:55:00'; // End-of-day cutoff in school timezone (IST)

function parseWorkingDays(str) {
  const raw = str ? String(str) : '1,2,3,4,5,6';
  const days = raw
    .split(',')
    .map((d) => Number(String(d).trim()))
    .filter((d) => Number.isInteger(d) && d >= 1 && d <= 7);
  return days.length > 0 ? days : [1, 2, 3, 4, 5, 6];
}

function getIsoDayForDateStr(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  const jsDay = utc.getUTCDay(); // 0=Sun..6=Sat
  return jsDay === 0 ? 7 : jsDay;
}

function getYesterdayDateStr(tz = DEFAULT_TZ, nowDate = new Date()) {
  const yesterday = new Date(nowDate.getTime() - 24 * 60 * 60 * 1000);
  return nowInTz(tz, yesterday).dateStr;
}

class AutoAbsentJob {
  static _intervalRef = null;
  static _startupTimeoutRef = null;
  static _isRunning = false;
  static _lastCompletedDates = new Set();

  /**
   * Check whether a branch has an active holiday covering dateStr.
   */
  static async isBranchHoliday(schoolId, branchId, dateStr) {
    const [rows] = await pool.query(
      `SELECT id FROM holiday
       WHERE school_id = ? AND status = 1
         AND (branch_id IS NULL OR branch_id = 0 OR branch_id = ?)
         AND ? BETWEEN from_date AND COALESCE(to_date, from_date)
       LIMIT 1`,
      [schoolId, branchId || 0, dateStr]
    );
    return Boolean(rows && rows.length > 0);
  }

  /**
   * Zero-activity safeguard: verify at least 1 active attendance record exists
   * for this branch on dateStr before auto-marking unmarked users as absent.
   */
  static async hasBranchAttendanceActivity(schoolId, branchId, dateStr) {
    const [rows] = await pool.query(
      `SELECT (
         (SELECT COUNT(*) FROM student_attendance
          WHERE school_id = ? AND branch_id = ? AND (date = ? OR DATE(date) = ?) AND status = 1)
         +
         (SELECT COUNT(*) FROM teacher_attendance
          WHERE school_id = ? AND branch_id = ? AND (date = ? OR DATE(date) = ?) AND status = 1)
         +
         (SELECT COUNT(*) FROM user_master_attendance
          WHERE school_id = ? AND branch_id = ? AND (date = ? OR DATE(date) = ?) AND status = 1)
       ) AS total_records`,
      [
        schoolId, branchId, dateStr, dateStr,
        schoolId, branchId, dateStr, dateStr,
        schoolId, branchId, dateStr, dateStr,
      ]
    );
    return Number(rows?.[0]?.total_records || 0) > 0;
  }

  static async getDefaultAcademicYearId(schoolId, branchId, cache) {
    const cleanBranchId = Number(branchId) || 0;
    const cacheKey = `${Number(schoolId)}:${cleanBranchId}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    let sql = `
      SELECT id FROM academic_year_master
      WHERE school_id = ?
        AND (status != 4 OR status IS NULL)
    `;
    const params = [schoolId];
    if (cleanBranchId > 0) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    sql += ` ORDER BY is_current DESC, id DESC LIMIT 1`;
    const [rows] = await pool.query(sql, params);
    const id = rows && rows[0] ? Number(rows[0].id) : 0;
    cache.set(cacheKey, id);
    return id;
  }

  /**
   * Execute an idempotent auto-absent pass for a specific calendar date (YYYY-MM-DD).
   */
  static async runForDate(dateStr) {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) {
      throw new Error(`Invalid dateStr "${dateStr}". Expected YYYY-MM-DD.`);
    }

    const isoDay = getIsoDayForDateStr(dateStr);
    const [branches] = await pool.query(
      `SELECT b.id AS branch_id, b.school_id, b.working_days
       FROM branch_master b
       INNER JOIN school_master sm ON sm.id = b.school_id
       WHERE b.status = 1 AND sm.status = 1`
    );

    const academicYearCache = new Map();
    const summary = {
      dateStr,
      branchesProcessed: 0,
      branchesSkipped: 0,
      studentsMarkedAbsent: 0,
      teachersMarkedAbsent: 0,
      staffMarkedAbsent: 0,
    };

    for (const branch of branches || []) {
      const schoolId = Number(branch.school_id);
      const branchId = Number(branch.branch_id);

      // 1. Skip non-working days (e.g., Sunday / configured off-days)
      const workingDays = parseWorkingDays(branch.working_days);
      if (!workingDays.includes(isoDay)) {
        summary.branchesSkipped += 1;
        continue;
      }

      // 2. Skip configured holidays
      const isHoliday = await AutoAbsentJob.isBranchHoliday(schoolId, branchId, dateStr);
      if (isHoliday) {
        summary.branchesSkipped += 1;
        continue;
      }

      // 3. Zero-activity safeguard: skip branches with 0 attendance activity that day
      const hasActivity = await AutoAbsentJob.hasBranchAttendanceActivity(schoolId, branchId, dateStr);
      if (!hasActivity) {
        summary.branchesSkipped += 1;
        continue;
      }

      const defaultAcademicYearId = await AutoAbsentJob.getDefaultAcademicYearId(
        schoolId,
        branchId,
        academicYearCache
      );

      // 4. Auto-mark unmarked active Students as Absent (0)
      const [stuRes] = await pool.query(
        `INSERT IGNORE INTO student_attendance
           (school_id, branch_id, student_id, attendance, academic_year, notes, date, status, source)
         SELECT
           s.school_id,
           s.branch_id,
           s.id,
           0,
           COALESCE(NULLIF(s.academic_year, 0), ?),
           'Auto-marked absent (no check-in)',
           ?,
           1,
           'system'
         FROM student_master s
         WHERE s.school_id = ?
           AND s.branch_id = ?
           AND s.status = 1
           AND NOT EXISTS (
             SELECT 1 FROM student_attendance sa
             WHERE sa.school_id = s.school_id
               AND sa.branch_id = s.branch_id
               AND sa.student_id = s.id
               AND (sa.date = ? OR DATE(sa.date) = ?)
               AND sa.status = 1
           )`,
        [defaultAcademicYearId || null, dateStr, schoolId, branchId, dateStr, dateStr]
      );
      summary.studentsMarkedAbsent += Number(stuRes?.affectedRows || 0);

      // 5. Auto-mark unmarked active Teachers as Absent (0), noting approved full-day leave if present
      const [tchRes] = await pool.query(
        `INSERT IGNORE INTO teacher_attendance
           (school_id, branch_id, teacher_id, attendance, notes, date, status, source)
         SELECT
           t.school_id,
           t.branch_id,
           t.id,
           0,
           CASE
             WHEN EXISTS (
               SELECT 1
               FROM leaves l
               INNER JOIN leaves_date ld ON ld.staff_leave_id = l.id
               WHERE l.school_id = t.school_id
                 AND l.branch_id = t.branch_id
                 AND l.status NOT IN (0, 4)
                 AND l.role = 2
                 AND l.staff_id = t.id
                 AND ld.school_id = l.school_id
                 AND DATE(ld.date) = ?
                 AND ld.status = 2
             ) THEN 'Auto-marked absent (Approved leave)'
             ELSE 'Auto-marked absent (no check-in)'
           END,
           ?,
           1,
           'system'
         FROM teacher_master t
         WHERE t.school_id = ?
           AND t.branch_id = ?
           AND t.status = 1
           AND NOT EXISTS (
             SELECT 1 FROM teacher_attendance ta
             WHERE ta.school_id = t.school_id
               AND ta.branch_id = t.branch_id
               AND ta.teacher_id = t.id
               AND (ta.date = ? OR DATE(ta.date) = ?)
               AND ta.status = 1
           )`,
        [dateStr, dateStr, schoolId, branchId, dateStr, dateStr]
      );
      summary.teachersMarkedAbsent += Number(tchRes?.affectedRows || 0);

      // 6. Auto-mark unmarked active Staff as Absent (0), noting approved full-day leave if present
      const [stfRes] = await pool.query(
        `INSERT IGNORE INTO user_master_attendance
           (school_id, branch_id, user_master_id, attendance, notes, date, status, source)
         SELECT
           u.school_id,
           u.branch_id,
           u.id,
           0,
           CASE
             WHEN EXISTS (
               SELECT 1
               FROM leaves l
               INNER JOIN leaves_date ld ON ld.staff_leave_id = l.id
               WHERE l.school_id = u.school_id
                 AND l.branch_id = u.branch_id
                 AND l.status NOT IN (0, 4)
                 AND l.role = 1
                 AND l.staff_id = u.id
                 AND ld.school_id = l.school_id
                 AND DATE(ld.date) = ?
                 AND ld.status = 2
             ) THEN 'Auto-marked absent (Approved leave)'
             ELSE 'Auto-marked absent (no check-in)'
           END,
           ?,
           1,
           'system'
         FROM user_master u
         WHERE u.school_id = ?
           AND u.branch_id = ?
           AND u.status = 1
           AND NOT EXISTS (
             SELECT 1 FROM user_master_attendance uma
             WHERE uma.school_id = u.school_id
               AND uma.branch_id = u.branch_id
               AND uma.user_master_id = u.id
               AND (uma.date = ? OR DATE(uma.date) = ?)
               AND uma.status = 1
           )`,
        [dateStr, dateStr, schoolId, branchId, dateStr, dateStr]
      );
      summary.staffMarkedAbsent += Number(stfRes?.affectedRows || 0);

      summary.branchesProcessed += 1;
    }

    return summary;
  }

  static async tick({ forceYesterday = false } = {}) {
    if (AutoAbsentJob._isRunning) return;
    AutoAbsentJob._isRunning = true;

    try {
      const now = nowInTz(DEFAULT_TZ);
      const datesToProcess = [];

      if (forceYesterday) {
        const yesterdayStr = getYesterdayDateStr(DEFAULT_TZ);
        if (!AutoAbsentJob._lastCompletedDates.has(yesterdayStr)) {
          datesToProcess.push(yesterdayStr);
        }
      }

      if (now.timeStr >= RUN_AFTER_TIME && !AutoAbsentJob._lastCompletedDates.has(now.dateStr)) {
        datesToProcess.push(now.dateStr);
      }

      for (const d of datesToProcess) {
        const res = await AutoAbsentJob.runForDate(d);
        AutoAbsentJob._lastCompletedDates.add(d);
        // Keep set bounded to recent dates
        if (AutoAbsentJob._lastCompletedDates.size > 14) {
          const oldest = AutoAbsentJob._lastCompletedDates.values().next().value;
          AutoAbsentJob._lastCompletedDates.delete(oldest);
        }
        const totalMarked =
          res.studentsMarkedAbsent + res.teachersMarkedAbsent + res.staffMarkedAbsent;
        if (totalMarked > 0) {
          console.log(
            `[AutoAbsentJob] ${d}: ${res.studentsMarkedAbsent} students, ${res.teachersMarkedAbsent} teachers, ${res.staffMarkedAbsent} staff marked absent across ${res.branchesProcessed} branch(es).`
          );
        }
      }
    } catch (err) {
      console.error('[AutoAbsentJob] Pass failed:', err.message);
    } finally {
      AutoAbsentJob._isRunning = false;
    }
  }

  static start() {
    if (AutoAbsentJob._intervalRef) return;

    // Catch up yesterday shortly after startup (in case the server was offline at 23:55)
    AutoAbsentJob._startupTimeoutRef = setTimeout(() => {
      AutoAbsentJob.tick({ forceYesterday: true });
    }, 10000);
    if (typeof AutoAbsentJob._startupTimeoutRef.unref === 'function') {
      AutoAbsentJob._startupTimeoutRef.unref();
    }

    AutoAbsentJob._intervalRef = setInterval(() => {
      AutoAbsentJob.tick({ forceYesterday: false });
    }, CHECK_INTERVAL_MS);
    if (typeof AutoAbsentJob._intervalRef.unref === 'function') {
      AutoAbsentJob._intervalRef.unref();
    }
  }

  static stop() {
    if (AutoAbsentJob._startupTimeoutRef) {
      clearTimeout(AutoAbsentJob._startupTimeoutRef);
      AutoAbsentJob._startupTimeoutRef = null;
    }
    if (AutoAbsentJob._intervalRef) {
      clearInterval(AutoAbsentJob._intervalRef);
      AutoAbsentJob._intervalRef = null;
    }
  }
}

module.exports = AutoAbsentJob;
