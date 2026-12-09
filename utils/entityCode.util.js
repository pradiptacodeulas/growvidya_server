const { nowInTz } = require('./schoolTime.util');

const ENTITY_CONFIG = {
  student: { prefix: 'S', table: 'student_master', column: 'student_code' },
  teacher: { prefix: 'T', table: 'teacher_master', column: 'teacher_code' },
  staff: { prefix: 'E', table: 'user_master', column: 'staff_code' },
};

const GENERATED_CODE_LENGTH = 10;
const MAX_STAFF_CODE_LENGTH = 16;

// 10-character Student & Teacher codes: <S|T><YY><2 Name Letters><5 Digits> (e.g. S26RS60011, T26RS23456)
const STUDENT_CODE_REGEX = /^S\d{2}[A-Z]{2}\d{5}$/;
const TEACHER_CODE_REGEX = /^T\d{2}[A-Z]{2}\d{5}$/;
const ENTITY_CODE_REGEX = /^[ST]\d{2}[A-Z]{2}\d{5}$/;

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
 * Extract exactly 2 uppercase ASCII name-initial letters from firstName & lastName.
 * - Normal case ("Rahul", "Sharma")  -> "RS"
 * - Missing lastName ("Rahul", "")   -> "RA"
 * - Missing firstName ("", "Sharma") -> "SH"
 * - Single letter or empty           -> padded with "X" (e.g. "AX", "XX")
 */
function extractNameInitials(firstName = '', lastName = '') {
  const cleanFirst = String(firstName || '').replace(/[^A-Za-z]/g, '').toUpperCase();
  const cleanLast = String(lastName || '').replace(/[^A-Za-z]/g, '').toUpperCase();

  if (cleanFirst.length >= 1 && cleanLast.length >= 1) {
    return `${cleanFirst[0]}${cleanLast[0]}`;
  }

  const combined = `${cleanFirst}${cleanLast}`;
  return combined.slice(0, 2).padEnd(2, 'X');
}

/**
 * Classify an incoming attendance-device code into student / teacher / staff:
 * - Starts with 'S' -> Student (must match /^S\d{2}[A-Z]{2}\d{5}$/, 10 chars)
 * - Starts with 'T' -> Teacher (must match /^T\d{2}[A-Z]{2}\d{5}$/, 10 chars)
 * - Anything else (prefix is NOT 'S' or 'T') -> Staff (no specific regex; DB lookup verifies existence)
 */
function classifyEntityCode(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) {
    return {
      ok: false,
      code: '',
      reasonCode: 'MISSING_CODE',
      reason: 'Entity code is required.',
    };
  }

  const firstChar = code[0];
  if (firstChar === 'S') {
    if (!STUDENT_CODE_REGEX.test(code)) {
      return {
        ok: false,
        code,
        reasonCode: 'INVALID_CODE_FORMAT',
        reason: `Invalid student code "${code}". Expected 10 characters: "S" + 2-digit year + 2 name letters + 5 digits (e.g. S26RS60011).`,
      };
    }
    return { ok: true, code, entityType: 'student' };
  }

  if (firstChar === 'T') {
    if (!TEACHER_CODE_REGEX.test(code)) {
      return {
        ok: false,
        code,
        reasonCode: 'INVALID_CODE_FORMAT',
        reason: `Invalid teacher code "${code}". Expected 10 characters: "T" + 2-digit year + 2 name letters + 5 digits (e.g. T26RS23456).`,
      };
    }
    return { ok: true, code, entityType: 'teacher' };
  }

  // Staff has no specific regex: any non-empty code not starting with S or T routes to staff
  return { ok: true, code, entityType: 'staff' };
}

/**
 * Validate a custom staff_code supplied manually during staff creation.
 * Only enforces: non-empty, <= VARCHAR(16), and prefix cannot be S or T.
 */
function validateCustomStaffCode(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) {
    return { ok: false, code: '', reason: 'Staff code cannot be empty.' };
  }
  if (code.length > MAX_STAFF_CODE_LENGTH) {
    return {
      ok: false,
      code,
      reason: `Staff code cannot exceed ${MAX_STAFF_CODE_LENGTH} characters.`,
    };
  }
  if (code[0] === 'S' || code[0] === 'T') {
    return {
      ok: false,
      code,
      reason: 'Staff code cannot start with "S" or "T" (reserved for Students and Teachers).',
    };
  }
  return { ok: true, code };
}

/**
 * Generate a globally unique 10-character code: <Prefix><YY><2 Name Letters><5 digits>
 *  - student -> S26RS60011 (derived from admission_number + name initials)
 *  - teacher -> T26RS23456 (derived from teacher_id + name initials)
 *  - staff   -> E26RS00001 (derived from user_master.id + name initials)
 *
 * If the preferred 5-digit suffix is already taken globally across all schools
 * (or the source identifier has no digits), allocates the next unused 5-digit
 * suffix (00001..99999) for the current stem.
 */
async function generateEntityCode(
  dbConn,
  { entityType, sourceId = null, firstName = '', lastName = '', dateObj = null } = {}
) {
  const cfg = ENTITY_CONFIG[String(entityType || '').toLowerCase()];
  if (!cfg) {
    throw new Error(`Unsupported entityType "${entityType}". Expected student, teacher, or staff.`);
  }

  const yy =
    dateObj instanceof Date
      ? String(dateObj.getFullYear()).slice(-2)
      : nowInTz().dateStr.slice(2, 4);
  const initials = extractNameInitials(firstName, lastName);
  const stem = `${cfg.prefix}${yy}${initials}`;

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
    if (code.length === GENERATED_CODE_LENGTH && code.startsWith(stem)) {
      const suffix = code.slice(stem.length);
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
  GENERATED_CODE_LENGTH,
  MAX_STAFF_CODE_LENGTH,
  STUDENT_CODE_REGEX,
  TEACHER_CODE_REGEX,
  ENTITY_CODE_REGEX,
  extractLast5Digits,
  extractNameInitials,
  classifyEntityCode,
  validateCustomStaffCode,
  generateEntityCode,
  withEntityCodeRetry,
};
