const { pool } = require('../config/db.config');

const STUDENT_SELECT_SQL = `
  SELECT
    s.id,
    s.school_id,
    s.branch_id,
    s.academic_year,
    s.admission_number,
    s.roll_number,
    s.first_name,
    s.last_name,
    s.email_address,
    s.class,
    s.section,
    s.status,
    cm.class_name,
    sec.section_name,
    ay.academic_year AS academic_year_name
  FROM student_master s
  LEFT JOIN class_master cm ON s.class = cm.id
  LEFT JOIN section_master sec ON s.section = sec.id
  LEFT JOIN academic_year_master ay ON s.academic_year = ay.id
`;

/**
 * Resolve a student's current active (status = 1) student_master record.
 *
 * When a student is promoted across academic years, their old student_master row
 * is marked status = 2 and a new status = 1 row is created (linked via
 * student_promotion_history.new_student_id and/or the same school_id + admission_number).
 *
 * Returns:
 * - { student, remapped, status: 'active' } when an active record exists
 * - { student: null, remapped: false, status: 'inactive' } when found but inactive/graduated with no active successor
 * - { student: null, remapped: false, status: 'not_found' } when no record exists
 */
async function resolveActiveStudentRecord(studentId, schoolId = null, admissionNumber = null) {
  const numericStudentId = Number(studentId) || null;
  const numericSchoolId = Number(schoolId) || null;

  let currentRow = null;
  if (numericStudentId) {
    const params = [numericStudentId];
    let sql = `${STUDENT_SELECT_SQL} WHERE s.id = ? AND s.status != 4`;
    if (numericSchoolId) {
      sql += ` AND s.school_id = ?`;
      params.push(numericSchoolId);
    }
    sql += ` LIMIT 1`;
    const [rows] = await pool.query(sql, params);
    currentRow = rows && rows.length > 0 ? rows[0] : null;
  }

  if (currentRow && Number(currentRow.status) === 1) {
    return { student: currentRow, remapped: false, status: 'active' };
  }

  const effectiveSchoolId = numericSchoolId || (currentRow ? Number(currentRow.school_id) : null);

  // 1. Follow student_promotion_history chain (supports single or multi-year promotions)
  if (currentRow && effectiveSchoolId) {
    let cursorId = Number(currentRow.id);
    const visited = new Set([cursorId]);

    for (let hop = 0; hop < 10; hop += 1) {
      const [promoRows] = await pool.query(
        `SELECT new_student_id
         FROM student_promotion_history
         WHERE school_id = ? AND student_id = ? AND new_student_id IS NOT NULL
         ORDER BY id DESC
         LIMIT 1`,
        [effectiveSchoolId, cursorId]
      );
      if (!promoRows || promoRows.length === 0) break;
      const nextId = Number(promoRows[0].new_student_id);
      if (!nextId || visited.has(nextId)) break;
      visited.add(nextId);

      const [nextRows] = await pool.query(
        `${STUDENT_SELECT_SQL} WHERE s.id = ? AND s.school_id = ? AND s.status != 4 LIMIT 1`,
        [nextId, effectiveSchoolId]
      );
      if (!nextRows || nextRows.length === 0) break;

      if (Number(nextRows[0].status) === 1) {
        return { student: nextRows[0], remapped: true, status: 'active' };
      }
      cursorId = nextId;
    }
  }

  // 2. Resolve active record by school_id + admission_number
  const effectiveAdmissionNo = String(
    currentRow?.admission_number || admissionNumber || ''
  ).trim();

  if (effectiveSchoolId && effectiveAdmissionNo) {
    const [activeRows] = await pool.query(
      `${STUDENT_SELECT_SQL}
       WHERE s.school_id = ?
         AND LOWER(TRIM(s.admission_number)) = LOWER(TRIM(?))
         AND s.status = 1
       ORDER BY s.id DESC
       LIMIT 1`,
      [effectiveSchoolId, effectiveAdmissionNo]
    );
    if (activeRows && activeRows.length > 0) {
      return { student: activeRows[0], remapped: true, status: 'active' };
    }
  }

  if (currentRow) {
    return { student: null, remapped: false, status: 'inactive' };
  }

  return { student: null, remapped: false, status: 'not_found' };
}

module.exports = {
  resolveActiveStudentRecord,
};
