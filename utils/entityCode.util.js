const { nowInTz } = require('./schoolTime.util');

const ENTITY_CONFIG = {
  student: { prefix: 'S', table: 'student_master', column: 'student_code' },
  teacher: { prefix: 'T', table: 'teacher_master', column: 'teacher_code' },
  staff: { prefix: 'N', table: 'user_master', column: 'staff_code' },
};

const ENTITY_CODE_REGEX = /^[STN]\d{7}$/;

/**
 * Extract the last 5 numeric digits from a raw identifier and zero-pad to 5 chars.
 * Returns null when the input contains no numeric digits.
 *
 * Examples:
 *  - 'SKG20260011' -> '60011'
 *  - 'TD123456'    -> '23456'
 *  - 4             -> '00004'
 *  - 'ABC'         -> null
 */
function extractLast5Digits(rawValue) {
  if (rawValue === null || rawValue === undefined) return null;
  const digits = String(rawValue).replace(/\D/g, '');
  if (!digits) return null;
  return digits.slice(-5).padStart(5, '0');
}

/**
 * Generate a globally unique 8-character code: <Prefix><YY><5 digits>
 *  - student -> S26xxxxx (derived from admission_number)
 *  - teacher -> T26xxxxx (derived from teacher_id)
 *  - staff   -> N26xxxxx (derived from user_master.id)
 *
 * If the preferred 5-digit suffix is already taken globally across all schools
 * (or the source identifier has no digits), allocates the next unused 5-digit
 * suffix (00001..99999) for the current stem.
 */
async function generateEntityCode(dbConn, { entityType, sourceId = null, dateObj = null } = {}) {
  const cfg = ENTITY_CONFIG[String(entityType || '').toLowerCase()];
  if (!cfg) {
    throw new Error(`Unsupported entityType "${entityType}". Expected student, teacher, or staff.`);
  }

  const yy = dateObj instanceof Date
    ? String(dateObj.getFullYear()).slice(-2)
    : nowInTz().dateStr.slice(2, 4);
  const stem = `${cfg.prefix}${yy}`;

  // 1. Try preferred 5-digit suffix derived from sourceId
  const preferredSuffix = extractLast5Digits(sourceId);
  if (preferredSuffix) {
    const preferredCode = `${stem}${preferredSuffix}`;
    const [existing] = await dbConn.query(
      `SELECT 1 FROM \`${cfg.table}\` WHERE \`${cfg.column}\` = ? LIMIT 1`,
      [preferredCode]
    );
    if (!existing || existing.length === 0) {
      return preferredCode;
    }
  }

  // 2. Collision or non-numeric sourceId -> allocate next unused 5-digit suffix globally
  const [rows] = await dbConn.query(
    `SELECT \`${cfg.column}\` AS code FROM \`${cfg.table}\` WHERE \`${cfg.column}\` LIKE ?`,
    [`${stem}%`]
  );

  const usedNumbers = new Set();
  let maxNum = 0;
  for (const row of rows || []) {
    const code = String(row.code || '').trim().toUpperCase();
    if (code.length === 8 && code.startsWith(stem)) {
      const suffix = code.slice(3);
      if (/^\d{5}$/.test(suffix)) {
        const num = parseInt(suffix, 10);
        usedNumbers.add(num);
        if (num > maxNum) maxNum = num;
      }
    }
  }

  // Prefer maxNum + 1 if within 1..99999
  if (maxNum < 99999) {
    const nextNum = Math.max(1, maxNum + 1);
    if (!usedNumbers.has(nextNum)) {
      return `${stem}${String(nextNum).padStart(5, '0')}`;
    }
  }

  // Otherwise scan for any gap in 00001..99999
  for (let n = 1; n <= 99999; n += 1) {
    if (!usedNumbers.has(n)) {
      return `${stem}${String(n).padStart(5, '0')}`;
    }
  }

  throw new Error(`Exhausted all 5-digit codes for stem ${stem} in ${cfg.table}.`);
}

/**
 * Retry wrapper for ER_DUP_ENTRY collisions on student_code / teacher_code / staff_code
 * under concurrent inserts.
 */
async function withEntityCodeRetry(fn, maxAttempts = 5) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      const msg = String(err?.sqlMessage || err?.message || '');
      const isCodeDup =
        (err?.code === 'ER_DUP_ENTRY' || err?.errno === 1062) &&
        /(student_code|teacher_code|staff_code|uq_student_code_year|uq_teacher_code|uq_staff_code)/i.test(msg);
      if (!isCodeDup || attempt >= maxAttempts) {
        throw err;
      }
    }
  }
  throw lastError;
}

module.exports = {
  ENTITY_CONFIG,
  ENTITY_CODE_REGEX,
  extractLast5Digits,
  generateEntityCode,
  withEntityCodeRetry,
};
