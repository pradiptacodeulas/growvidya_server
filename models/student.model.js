const crypto = require('crypto');
const { pool } = require('../config/db.config');
const { saveBase64File, hardDeleteFile } = require('../utils/file.util');
const { hashPassword } = require('../utils/password.util');
const { generateEntityCode, withEntityCodeRetry } = require('../utils/entityCode.util');
const SubscriptionModel = require('./subscription.model');
const DataScope = require('../utils/dataScope.util');

class StudentModel {
  static _examTableInitPromise = null;
  static _activitySchemaPromise = null;

  static async ensureActivitySchema() {
    if (StudentModel._activitySchemaPromise) {
      return StudentModel._activitySchemaPromise;
    }
    StudentModel._activitySchemaPromise = (async () => {
      try {
        const [cols] = await pool.query('SHOW COLUMNS FROM student_activity');
        const existingCols = new Set((cols || []).map((c) => c.Field));
        if (!existingCols.has('batch_id')) {
          await pool.query(
            'ALTER TABLE student_activity ADD COLUMN batch_id VARCHAR(36) NULL DEFAULT NULL AFTER student_id'
          );
        }

        const [indexes] = await pool.query('SHOW INDEX FROM student_activity');
        const existingIndexes = new Set((indexes || []).map((idx) => idx.Key_name));
        if (!existingIndexes.has('idx_student_activity_batch')) {
          await pool.query(
            'ALTER TABLE student_activity ADD INDEX idx_student_activity_batch (school_id, batch_id, status)'
          );
        }
      } catch (err) {
        StudentModel._activitySchemaPromise = null;
        throw err;
      }
    })();
    return StudentModel._activitySchemaPromise;
  }

  static _buildTeacherClassScopeSql(studentAlias = 's') {
    return `(
      EXISTS (
        SELECT 1 FROM teacher_class_assign tca
        WHERE tca.teacher_id = ? AND tca.school_id = ${studentAlias}.school_id AND tca.class_id = ${studentAlias}.class AND tca.status = 1
      )
      OR EXISTS (
        SELECT 1 FROM teacher_master tm
        WHERE tm.id = ? AND tm.school_id = ${studentAlias}.school_id AND tm.class = ${studentAlias}.class AND tm.status = 1
      )
    )`;
  }

  static async _ensureExamResultColumns() {
    if (!StudentModel._examTableInitPromise) {
      try {
        const AdminExaminationModel = require('./adminExamination.model');
        StudentModel._examTableInitPromise = AdminExaminationModel.initTable().catch(() => {});
      } catch (_) {
        StudentModel._examTableInitPromise = Promise.resolve();
      }
    }
    return StudentModel._examTableInitPromise;
  }

  static async getAll(schoolId, { search = '', classId = '', sectionId = '', academicYear = '', academic_year = '', academicYearId = '', status = '', admissionDate = '', sortBy = '', branchId = null, teacherId = null, limit = 12, offset = 0 } = {}) {
    await StudentModel._ensureExamResultColumns();

    let whereClauses = ['s.school_id = ?', 's.status != 4'];
    const params = [schoolId];

    if (branchId) {
      whereClauses.push('s.branch_id = ?');
      params.push(Number(branchId));
    }

    if (teacherId) {
      whereClauses.push(`(
        EXISTS (
          SELECT 1 FROM teacher_class_assign tca
          WHERE tca.teacher_id = ? AND tca.school_id = s.school_id AND tca.class_id = s.class AND tca.status = 1
        )
        OR EXISTS (
          SELECT 1 FROM teacher_master tm
          WHERE tm.id = ? AND tm.school_id = s.school_id AND tm.class = s.class AND tm.status = 1
        )
      )`);
      params.push(Number(teacherId), Number(teacherId));
    }

    const targetAcademicYear = academicYear || academic_year || academicYearId;
    const hasSpecificAcademicYear = Boolean(
      targetAcademicYear &&
      String(targetAcademicYear).trim() &&
      String(targetAcademicYear).toLowerCase() !== 'all'
    );

    const normalizedStatus = status !== undefined && status !== null ? String(status).trim() : '';
    if (normalizedStatus === '1') {
      whereClauses.push('s.status = 1');
    } else if (normalizedStatus === '2') {
      whereClauses.push('s.status = 2');
    } else if (normalizedStatus === '3') {
      whereClauses.push('s.status = 3');
    } else if (normalizedStatus === '5') {
      whereClauses.push('s.status = 5');
    } else if (!hasSpecificAcademicYear) {
      // Default "All" view without a specific Academic Year filter: hide archived promoted (3) rows
      // so promoted students don't appear duplicated alongside their new active session record.
      whereClauses.push('s.status != 3');
    }

    if (hasSpecificAcademicYear) {
      const cleanYear = String(targetAcademicYear).trim();
      if (/^\d+$/.test(cleanYear)) {
        whereClauses.push('s.academic_year = ?');
        params.push(Number(cleanYear));
      } else {
        whereClauses.push('s.academic_year = (SELECT id FROM academic_year_master WHERE academic_year = ? AND school_id = ? LIMIT 1)');
        params.push(cleanYear, schoolId);
      }
    }

    if (classId && String(classId).trim() && String(classId).toLowerCase() !== 'all') {
      const cleanClassId = String(classId).trim();
      if (/^\d+$/.test(cleanClassId)) {
        whereClauses.push('s.class = ?');
        params.push(Number(cleanClassId));
      } else {
        whereClauses.push('s.class IN (SELECT id FROM class_master WHERE school_id = ? AND LOWER(TRIM(class_name)) = LOWER(TRIM(?)) AND status != 4)');
        params.push(schoolId, cleanClassId);
      }
    }

    if (sectionId && String(sectionId).trim() && String(sectionId).toLowerCase() !== 'all') {
      const cleanSectionId = String(sectionId).trim();
      if (cleanSectionId.toLowerCase() === 'unassigned') {
        whereClauses.push("(s.section IS NULL OR s.section = 0 OR s.section = '' OR s.roll_number IS NULL OR TRIM(s.roll_number) = '')");
      } else if (/^\d+$/.test(cleanSectionId)) {
        whereClauses.push('s.section = ?');
        params.push(Number(cleanSectionId));
      } else {
        whereClauses.push('s.section IN (SELECT id FROM section_master WHERE school_id = ? AND LOWER(TRIM(section_name)) = LOWER(TRIM(?)) AND status != 4)');
        params.push(schoolId, cleanSectionId);
      }
    }

    if (admissionDate) {
      whereClauses.push('DATE(s.admission_date) = ?');
      params.push(admissionDate);
    }

    if (search && String(search).trim()) {
      const rawSearch = String(search).trim();
      const cleanSearch = rawSearch.replace(/[\s\-_/\\()]+/g, '');
      const searchParam = `%${rawSearch}%`;
      const compactParam = `%${cleanSearch}%`;
      const words = rawSearch.split(/\s+/).filter(Boolean);

      const conditions = [
        's.first_name LIKE ?',
        's.last_name LIKE ?',
        "CONCAT(TRIM(IFNULL(s.first_name, '')), ' ', TRIM(IFNULL(s.last_name, ''))) LIKE ?",
        "CONCAT(TRIM(IFNULL(s.last_name, '')), ' ', TRIM(IFNULL(s.first_name, ''))) LIKE ?",
        "REPLACE(CONCAT(IFNULL(s.first_name, ''), IFNULL(s.last_name, '')), ' ', '') LIKE ?",
        's.admission_number LIKE ?',
        's.student_code LIKE ?',
        's.roll_number LIKE ?',
        'CAST(s.id AS CHAR) = ?',
        'CAST(s.id AS CHAR) LIKE ?',
      ];
      const searchParams = [
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        compactParam,
        searchParam,
        searchParam,
        searchParam,
        rawSearch,
        searchParam,
      ];

      if (rawSearch.includes('@')) {
        conditions.push('s.email_address LIKE ?');
        searchParams.push(searchParam);
      }

      const phoneDigits = rawSearch.replace(/\D/g, '');
      if (phoneDigits.length >= 3) {
        conditions.push("REPLACE(REPLACE(REPLACE(REPLACE(IFNULL(s.primary_contact_number, ''), '-', ''), ' ', ''), '+', ''), '(', '') LIKE ?");
        searchParams.push(`%${phoneDigits}%`);
      }

      if (words.length > 1) {
        const wordConditions = words.map(() => `(
          s.first_name LIKE ? OR 
          s.last_name LIKE ? OR 
          CONCAT(TRIM(IFNULL(s.first_name, '')), ' ', TRIM(IFNULL(s.last_name, ''))) LIKE ? OR 
          CONCAT(TRIM(IFNULL(s.last_name, '')), ' ', TRIM(IFNULL(s.first_name, ''))) LIKE ? OR
          s.admission_number LIKE ? OR 
          s.roll_number LIKE ? OR 
          CAST(s.id AS CHAR) = ? OR
          s.primary_contact_number LIKE ?
        )`);
        const wordParams = [];
        words.forEach((w) => {
          const wp = `%${w}%`;
          wordParams.push(wp, wp, wp, wp, wp, wp, w, wp);
        });
        whereClauses.push(`((${conditions.join(' OR ')}) OR (${wordConditions.join(' AND ')}))`);
        params.push(...searchParams, ...wordParams);
      } else {
        whereClauses.push(`(${conditions.join(' OR ')})`);
        params.push(...searchParams);
      }
    }

    const whereString = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const sql = `
      SELECT 
        s.id,
        s.school_id,
        s.admission_number,
        s.admission_date,
        s.roll_number,
        s.first_name,
        s.last_name,
        CONCAT(TRIM(IFNULL(s.first_name, '')), ' ', TRIM(IFNULL(s.last_name, ''))) AS full_name,
        s.class AS class_id,
        cm.class_name,
        s.section AS section_id,
        sec.section_name,
        sec.sort_order AS section_sort_order,
        s.academic_year AS academic_year_id,
        aym.start_date AS academic_year_start_date,
        aym.end_date AS academic_year_end_date,
        CASE 
          WHEN aym.academic_year LIKE '%-%' THEN aym.academic_year
          WHEN aym.start_date IS NOT NULL AND aym.end_date IS NOT NULL AND YEAR(aym.end_date) > YEAR(aym.start_date)
            THEN CONCAT(YEAR(aym.start_date), ' - ', YEAR(aym.end_date))
          WHEN aym.start_date IS NOT NULL 
            THEN CONCAT(YEAR(aym.start_date), ' - ', YEAR(aym.start_date) + 1)
          WHEN aym.academic_year REGEXP '^[0-9]{4}$' 
            THEN CONCAT(aym.academic_year, ' - ', CAST(aym.academic_year AS UNSIGNED) + 1)
          ELSE COALESCE(aym.academic_year, s.academic_year)
        END AS academic_year_name,
        CASE 
          WHEN aym.academic_year LIKE '%-%' THEN aym.academic_year
          WHEN aym.start_date IS NOT NULL AND aym.end_date IS NOT NULL AND YEAR(aym.end_date) > YEAR(aym.start_date)
            THEN CONCAT(YEAR(aym.start_date), ' - ', YEAR(aym.end_date))
          WHEN aym.start_date IS NOT NULL 
            THEN CONCAT(YEAR(aym.start_date), ' - ', YEAR(aym.start_date) + 1)
          WHEN aym.academic_year REGEXP '^[0-9]{4}$' 
            THEN CONCAT(aym.academic_year, ' - ', CAST(aym.academic_year AS UNSIGNED) + 1)
          ELSE COALESCE(aym.academic_year, s.academic_year)
        END AS academic_year_range,
        g.gender AS gender,
        s.date_of_birth,
        s.primary_contact_number,
        s.email_address,
        s.status,
        s.picture,
        s.branch_id,
        brm.branch_name,
        brm.branch_code,
        p.id AS parent_id,
        CONCAT(TRIM(IFNULL(p.first_name, '')), ' ', TRIM(IFNULL(p.last_name, ''))) AS parent_name,
        p.phone AS parent_phone,
        IF(COALESCE(er_agg.er_count, 0) > 0, 1, 0) AS has_exam_result,
        er_agg.agg_total_marks AS obtained_marks,
        er_agg.agg_max_marks AS full_marks,
        er_agg.agg_percentage AS exam_percentage,
        COALESCE(er_agg.agg_result_status, 0) AS result_status
      FROM student_master s
      LEFT JOIN branch_master brm ON s.branch_id = brm.id
      LEFT JOIN class_master cm ON s.class = cm.id
      LEFT JOIN section_master sec ON s.section = sec.id
      LEFT JOIN academic_year_master aym ON (s.academic_year = aym.id OR s.academic_year = aym.academic_year)
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN student_to_parent stp ON s.id = stp.student_id AND stp.status != 4
      LEFT JOIN parent_info p ON (stp.father_id = p.id OR stp.guardian_id = p.id) AND p.status != 4
      LEFT JOIN (
        SELECT
          er.student_id,
          COUNT(DISTINCT er.id) AS er_count,
          ROUND(SUM(COALESCE(er.total_marks, 0)), 2) AS agg_total_marks,
          ROUND(SUM(COALESCE(er.max_marks, 0)), 2) AS agg_max_marks,
          ROUND(
            IF(
              SUM(COALESCE(er.max_marks, 0)) > 0,
              (SUM(COALESCE(er.total_marks, 0)) / SUM(COALESCE(er.max_marks, 0))) * 100,
              AVG(COALESCE(er.percentage, 0))
            ),
            1
          ) AS agg_percentage,
          CASE
            WHEN COUNT(DISTINCT er.id) = 0 THEN 0
            WHEN SUM(CASE WHEN er.result_status = 2 THEN 1 ELSE 0 END) > 0 THEN 2
            WHEN SUM(CASE WHEN er.result_status = 1 THEN 1 ELSE 0 END) > 0 THEN 1
            ELSE 0
          END AS agg_result_status
        FROM exam_result er
        WHERE er.school_id = ? AND er.status = 1
        GROUP BY er.student_id
      ) er_agg ON er_agg.student_id = s.id
      ${whereString}
      GROUP BY s.id 
      ${
        String(sortBy).toLowerCase() === 'section_roll'
          ? `ORDER BY
               CASE WHEN s.section IS NULL OR s.section = 0 THEN 1 ELSE 0 END ASC,
               COALESCE(sec.sort_order, 9999) ASC,
               sec.section_name ASC,
               CASE WHEN s.roll_number IS NULL OR TRIM(s.roll_number) = '' THEN 1 ELSE 0 END ASC,
               CAST(s.roll_number AS UNSIGNED) ASC,
               s.roll_number ASC,
               s.first_name ASC,
               s.id ASC`
          : 'ORDER BY s.id DESC'
      }
      LIMIT ? OFFSET ?
    `;

    const countSql = `
      SELECT COUNT(DISTINCT s.id) AS total
      FROM student_master s
      LEFT JOIN student_to_parent stp ON s.id = stp.student_id AND stp.status != 4
      LEFT JOIN parent_info p ON (stp.father_id = p.id OR stp.guardian_id = p.id) AND p.status != 4
      ${whereString}
    `;

    const queryParams = [schoolId, ...params, Number(limit), Number(offset)];
    const [rows] = await pool.query(sql, queryParams);
    const [countRows] = await pool.query(countSql, params);
    const total = countRows[0]?.total || 0;

    try {
      const AcademicModel = require('./academic.model');
      (rows || []).forEach((st) => {
        if (st.admission_date && /^0{4}-0{2}-0{2}/.test(String(st.admission_date))) {
          st.admission_date = null;
        } else if (st.admission_date) {
          st.admission_date = String(st.admission_date).slice(0, 10);
        }
        if (st.date_of_birth && /^0{4}-0{2}-0{2}/.test(String(st.date_of_birth))) {
          st.date_of_birth = null;
        } else if (st.date_of_birth) {
          st.date_of_birth = String(st.date_of_birth).slice(0, 10);
        }
        const formatted = AcademicModel.formatYearRange({
          id: st.academic_year_id,
          academic_year: st.academic_year_name || st.academic_year,
          start_date: st.academic_year_start_date,
          end_date: st.academic_year_end_date,
        });
        if (formatted) {
          st.academic_year_name = formatted;
          st.academic_year_range = formatted;
          st.academic_year_display = formatted;
        }
      });
    } catch (e) {}

    // Enrich archived (Promoted = 3 / Graduated = 5) rows with outgoing promotion metadata
    const archivedIds = (rows || [])
      .filter((st) => [3, 5].includes(Number(st.status)))
      .map((st) => Number(st.id))
      .filter(Boolean);

    if (archivedIds.length > 0) {
      try {
        const AcademicModel = require('./academic.model');
        const placeholders = archivedIds.map(() => '?').join(',');
        const [promoMetaRows] = await pool.query(
          `SELECT
             sph.id,
             sph.student_id,
             sph.new_student_id,
             sph.promotion_status,
             tcm.class_name AS to_class_name,
             tsec.section_name AS to_section_name,
             tay.id AS to_academic_year_id,
             tay.academic_year AS to_academic_year,
             tay.start_date AS to_academic_year_start_date,
             tay.end_date AS to_academic_year_end_date
           FROM student_promotion_history sph
           LEFT JOIN class_master tcm ON sph.to_class_id = tcm.id
           LEFT JOIN section_master tsec ON sph.to_section_id = tsec.id
           LEFT JOIN academic_year_master tay ON sph.to_academic_year = tay.id
           WHERE sph.school_id = ? AND sph.student_id IN (${placeholders})
           ORDER BY sph.id DESC`,
          [schoolId, ...archivedIds]
        );
        const promoMap = new Map();
        for (const pr of promoMetaRows || []) {
          const sid = Number(pr.student_id);
          const existing = promoMap.get(sid);
          const hasDistinctNew = Boolean(pr.new_student_id && Number(pr.new_student_id) !== sid);
          if (!existing || (!existing._hasDistinctNew && hasDistinctNew)) {
            const formattedTargetYear =
              pr.to_academic_year_id || pr.to_academic_year
                ? AcademicModel.formatYearRange({
                    id: pr.to_academic_year_id,
                    academic_year: pr.to_academic_year,
                    start_date: pr.to_academic_year_start_date,
                    end_date: pr.to_academic_year_end_date,
                  }) || pr.to_academic_year
                : null;
            promoMap.set(sid, {
              _hasDistinctNew: hasDistinctNew,
              promoted_to_student_id: hasDistinctNew ? Number(pr.new_student_id) : null,
              promoted_to_class_name: pr.to_class_name || null,
              promoted_to_section_name: pr.to_section_name || null,
              promoted_to_academic_year: formattedTargetYear || null,
              promotion_action: pr.promotion_status ? Number(pr.promotion_status) : null,
            });
          }
        }
        (rows || []).forEach((st) => {
          const meta = promoMap.get(Number(st.id));
          if (meta) {
            st.promoted_to_student_id = meta.promoted_to_student_id;
            st.promoted_to_class_name = meta.promoted_to_class_name;
            st.promoted_to_section_name = meta.promoted_to_section_name;
            st.promoted_to_academic_year = meta.promoted_to_academic_year;
            st.promotion_action = meta.promotion_action;
          }
        });
      } catch (_) {}
    }

    return { students: rows || [], total };
  }

  static async getById(id, schoolId, branchId = null) {
    const ParentModel = require('./parent.model');
    await ParentModel.repairCorruptedStudentParentLinks();
    const cleanBranchId = DataScope.parseBranchId(branchId);

    const sql = `
      SELECT 
        s.*,
        s.class AS class_id,
        s.section AS section_id,
        s.gender AS gender_id,
        s.blood_group AS blood_group_id,
        s.house AS house_id,
        s.religion AS religion_id,
        s.category AS category_id,
        s.mother_tongue AS mother_tongue_id,
        s.academic_year AS academic_year_id,
        aym.start_date AS academic_year_start_date,
        aym.end_date AS academic_year_end_date,
        CASE 
          WHEN aym.academic_year LIKE '%-%' THEN aym.academic_year
          WHEN aym.start_date IS NOT NULL AND aym.end_date IS NOT NULL AND YEAR(aym.end_date) > YEAR(aym.start_date)
            THEN CONCAT(YEAR(aym.start_date), ' - ', YEAR(aym.end_date))
          WHEN aym.start_date IS NOT NULL 
            THEN CONCAT(YEAR(aym.start_date), ' - ', YEAR(aym.start_date) + 1)
          WHEN aym.academic_year REGEXP '^[0-9]{4}$' 
            THEN CONCAT(aym.academic_year, ' - ', CAST(aym.academic_year AS UNSIGNED) + 1)
          ELSE COALESCE(aym.academic_year, s.academic_year)
        END AS academic_year_name,
        CASE 
          WHEN aym.academic_year LIKE '%-%' THEN aym.academic_year
          WHEN aym.start_date IS NOT NULL AND aym.end_date IS NOT NULL AND YEAR(aym.end_date) > YEAR(aym.start_date)
            THEN CONCAT(YEAR(aym.start_date), ' - ', YEAR(aym.end_date))
          WHEN aym.start_date IS NOT NULL 
            THEN CONCAT(YEAR(aym.start_date), ' - ', YEAR(aym.start_date) + 1)
          WHEN aym.academic_year REGEXP '^[0-9]{4}$' 
            THEN CONCAT(aym.academic_year, ' - ', CAST(aym.academic_year AS UNSIGNED) + 1)
          ELSE COALESCE(aym.academic_year, s.academic_year)
        END AS academic_year_range,
        CONCAT(IFNULL(s.first_name, ''), ' ', IFNULL(s.last_name, '')) AS full_name,
        g.gender AS gender_name,
        COALESCE(bg.blood_group, s.blood_group) AS blood_group_name,
        COALESCE(rm.religion, s.religion) AS religion_name,
        COALESCE(scm.category, s.category) AS category_name,
        COALESCE(hm.house_name, s.house) AS house_name,
        COALESCE(mtm.mother_tongue, s.mother_tongue) AS mother_tongue_name,
        cm.class_name,
        sec.section_name,
        f.id AS father_id,
        f.first_name AS father_first_name,
        f.last_name AS father_last_name,
        TRIM(CONCAT(IFNULL(f.first_name, ''), ' ', IFNULL(f.last_name, ''))) AS father_name,
        f.phone AS father_phone,
        fpm.email AS father_email,
        f.occupation AS father_occupation,
        f.picture AS father_picture,
        f.country AS father_country,
        f.state AS father_state,
        f.city AS father_city,
        f.postal_code AS father_postal_code,
        f.address1 AS father_address_1,
        f.address2 AS father_address_2,
        COALESCE(
          NULLIF(CONCAT_WS(', ',
            NULLIF(TRIM(f.address1), ''),
            NULLIF(TRIM(f.address2), ''),
            NULLIF(TRIM(fcit.name), ''),
            NULLIF(TRIM(fst.state), ''),
            CASE WHEN TRIM(IFNULL(fco.name, '')) != '' OR TRIM(IFNULL(f.postal_code, '')) != ''
                 THEN CONCAT_WS('-', NULLIF(TRIM(fco.name), ''), NULLIF(TRIM(f.postal_code), ''))
                 ELSE NULL END
          ), ''),
          ''
        ) AS father_address,
        f.relation AS father_relation,
        m.id AS mother_id,
        m.first_name AS mother_first_name,
        m.last_name AS mother_last_name,
        TRIM(CONCAT(IFNULL(m.first_name, ''), ' ', IFNULL(m.last_name, ''))) AS mother_name,
        m.phone AS mother_phone,
        mpm.email AS mother_email,
        m.occupation AS mother_occupation,
        m.picture AS mother_picture,
        m.country AS mother_country,
        m.state AS mother_state,
        m.city AS mother_city,
        m.postal_code AS mother_postal_code,
        m.address1 AS mother_address_1,
        m.address2 AS mother_address_2,
        COALESCE(
          NULLIF(CONCAT_WS(', ',
            NULLIF(TRIM(m.address1), ''),
            NULLIF(TRIM(m.address2), ''),
            NULLIF(TRIM(mcit.name), ''),
            NULLIF(TRIM(mst.state), ''),
            CASE WHEN TRIM(IFNULL(mco.name, '')) != '' OR TRIM(IFNULL(m.postal_code, '')) != ''
                 THEN CONCAT_WS('-', NULLIF(TRIM(mco.name), ''), NULLIF(TRIM(m.postal_code), ''))
                 ELSE NULL END
          ), ''),
          ''
        ) AS mother_address,
        COALESCE(
          og.id,
          CASE
            WHEN stp.guardian_id IS NOT NULL AND f.id IS NOT NULL AND stp.guardian_id = f.id THEN f.id
            WHEN stp.guardian_id IS NOT NULL AND m.id IS NOT NULL AND stp.guardian_id = m.id THEN m.id
            ELSE COALESCE(f.id, m.id)
          END
        ) AS guardian_id,
        CASE 
          WHEN stp.guardian_id IS NOT NULL AND m.id IS NOT NULL AND stp.guardian_id = m.id THEN '2'
          WHEN stp.guardian_id IS NOT NULL AND f.id IS NOT NULL AND stp.guardian_id = f.id THEN '1'
          WHEN og.id IS NOT NULL THEN '3'
          WHEN f.id IS NOT NULL THEN '1'
          WHEN m.id IS NOT NULL THEN '2'
          ELSE '1'
        END AS guardian_relation,
        og.id AS other_guardian_id,
        og.first_name AS other_guardian_first_name,
        og.last_name AS other_guardian_last_name,
        TRIM(CONCAT(IFNULL(og.first_name, ''), ' ', IFNULL(og.last_name, ''))) AS other_guardian_name,
        og.phone AS other_guardian_phone,
        ogpm.email AS other_guardian_email,
        og.occupation AS other_guardian_occupation,
        og.relation AS other_guardian_relation,
        og.picture AS other_guardian_picture,
        og.country AS other_guardian_country,
        og.state AS other_guardian_state,
        og.city AS other_guardian_city,
        og.postal_code AS other_guardian_postal_code,
        og.address1 AS other_guardian_address_1,
        og.address2 AS other_guardian_address_2,
        COALESCE(
          NULLIF(CONCAT_WS(', ',
            NULLIF(TRIM(og.address1), ''),
            NULLIF(TRIM(og.address2), ''),
            NULLIF(TRIM(ogcit.name), ''),
            NULLIF(TRIM(ogst.state), ''),
            CASE WHEN TRIM(IFNULL(ogco.name, '')) != '' OR TRIM(IFNULL(og.postal_code, '')) != ''
                 THEN CONCAT_WS('-', NULLIF(TRIM(ogco.name), ''), NULLIF(TRIM(og.postal_code), ''))
                 ELSE NULL END
          ), ''),
          ''
        ) AS other_guardian_address,
        p.id AS parent_id,
        TRIM(CONCAT(IFNULL(p.first_name, ''), ' ', IFNULL(p.last_name, ''))) AS parent_name,
        ppm.email AS parent_email,
        p.phone AS parent_phone,
        p.relation AS parent_relation,
        st.route AS route,
        st.route AS route_id,
        trm.transport_route,
        bm.name AS bus_name,
        COALESCE(bm.number_plate, tvm.vehicle_number, st.vehicle_number) AS vehicle_number,
        st.pickup_point,
        st.drop_point,
        sh.hostel_name AS hostel_name_id,
        sh.room_number AS room_number_id,
        hnm.hostel_name,
        COALESCE(hrm.room_number, sh.room_number) AS room_number,
        brm.branch_name,
        brm.branch_code
      FROM student_master s
      LEFT JOIN branch_master brm ON s.branch_id = brm.id
      LEFT JOIN class_master cm ON s.class = cm.id
      LEFT JOIN section_master sec ON s.section = sec.id
      LEFT JOIN house_master hm ON (s.house = hm.id OR s.house = hm.house_name)
      LEFT JOIN gender_master g ON g.id = s.gender
      LEFT JOIN blood_group_master bg ON (s.blood_group = bg.id OR s.blood_group = bg.blood_group)
      LEFT JOIN religion_master rm ON (s.religion = rm.id OR s.religion = rm.religion)
      LEFT JOIN student_category_master scm ON (s.category = scm.id OR s.category = scm.category)
      LEFT JOIN mother_tongue_master mtm ON (s.mother_tongue = mtm.id OR s.mother_tongue = mtm.mother_tongue)
      LEFT JOIN student_to_parent stp ON s.id = stp.student_id AND stp.status != 4
      LEFT JOIN parent_info f ON stp.father_id = f.id AND f.status != 4
      LEFT JOIN parent_master fpm ON f.parent_id = fpm.id
      LEFT JOIN cities fcit ON f.city = fcit.id
      LEFT JOIN states fst ON f.state = fst.id_state
      LEFT JOIN countries fco ON f.country = fco.id
      LEFT JOIN parent_info m ON stp.mother_id = m.id AND m.status != 4
      LEFT JOIN parent_master mpm ON m.parent_id = mpm.id
      LEFT JOIN cities mcit ON m.city = mcit.id
      LEFT JOIN states mst ON m.state = mst.id_state
      LEFT JOIN countries mco ON m.country = mco.id
      LEFT JOIN parent_info og ON (stp.guardian_id = og.id AND og.status != 4 AND (stp.guardian_id != f.id OR f.id IS NULL) AND (stp.guardian_id != m.id OR m.id IS NULL))
      LEFT JOIN parent_master ogpm ON og.parent_id = ogpm.id
      LEFT JOIN cities ogcit ON og.city = ogcit.id
      LEFT JOIN states ogst ON og.state = ogst.id_state
      LEFT JOIN countries ogco ON og.country = ogco.id
      LEFT JOIN parent_info p ON ((stp.guardian_id = p.id OR stp.father_id = p.id OR stp.mother_id = p.id) AND p.status != 4)
      LEFT JOIN parent_master ppm ON p.parent_id = ppm.id
      LEFT JOIN student_transport st ON (s.id = st.student_id AND st.status != 0)
      LEFT JOIN trans_route_master trm ON st.route = trm.id
      LEFT JOIN bus_master bm ON trm.bus_id = bm.id
      LEFT JOIN trans_vehicle_master tvm ON st.vehicle_number = tvm.id
      LEFT JOIN student_hostel sh ON (s.id = sh.student_id AND sh.status != 0)
      LEFT JOIN hostel_name_master hnm ON sh.hostel_name = hnm.id
      LEFT JOIN hostel_room_master hrm ON sh.room_number = hrm.id
      LEFT JOIN academic_year_master aym ON (s.academic_year = aym.id OR s.academic_year = aym.academic_year)
      WHERE s.id = ? AND s.school_id = ? ${cleanBranchId ? 'AND s.branch_id = ?' : ''}
      LIMIT 1
    `;
    const [rows] = await pool.execute(sql, cleanBranchId ? [id, schoolId, cleanBranchId] : [id, schoolId]);
    const student = rows[0];
    if (!student) return null;

    student.father_info = {
      father_first_name: student.father_first_name || '',
      father_last_name: student.father_last_name || '',
      father_phone: student.father_phone || '',
      father_email: student.father_email || '',
      father_occupation: student.father_occupation || '',
      father_picture: student.father_picture || '',
      father_country: student.father_country ? String(student.father_country) : '',
      father_state: student.father_state ? String(student.father_state) : '',
      father_city: student.father_city ? String(student.father_city) : '',
      father_postal_code: student.father_postal_code || '',
      father_address_1: student.father_address_1 || '',
      father_address_2: student.father_address_2 || '',
    };

    student.mother_info = {
      mother_first_name: student.mother_first_name || '',
      mother_last_name: student.mother_last_name || '',
      mother_phone: student.mother_phone || '',
      mother_email: student.mother_email || '',
      mother_occupation: student.mother_occupation || '',
      mother_picture: student.mother_picture || '',
      mother_country: student.mother_country ? String(student.mother_country) : '',
      mother_state: student.mother_state ? String(student.mother_state) : '',
      mother_city: student.mother_city ? String(student.mother_city) : '',
      mother_postal_code: student.mother_postal_code || '',
      mother_address_1: student.mother_address_1 || '',
      mother_address_2: student.mother_address_2 || '',
    };

    student.other_guardian_info = {
      first_name: student.other_guardian_first_name || '',
      last_name: student.other_guardian_last_name || '',
      phone: student.other_guardian_phone || '',
      email: student.other_guardian_email || '',
      occupation: student.other_guardian_occupation || '',
      relation: student.other_guardian_relation || '',
      picture: student.other_guardian_picture || '',
      country: student.other_guardian_country ? String(student.other_guardian_country) : '',
      state: student.other_guardian_state ? String(student.other_guardian_state) : '',
      city: student.other_guardian_city ? String(student.other_guardian_city) : '',
      postal_code: student.other_guardian_postal_code || '',
      address_1: student.other_guardian_address_1 || '',
      address_2: student.other_guardian_address_2 || '',
      address: student.other_guardian_address || '',
    };

    // Fetch student address records
    const [addrRows] = await pool.execute(
      `SELECT 
        sa.*,
        co.name AS country_name,
        st.state AS state_name,
        cit.name AS city_name
       FROM student_address sa
       LEFT JOIN countries co ON sa.country = co.id
       LEFT JOIN states st ON sa.state = st.id_state
       LEFT JOIN cities cit ON sa.city = cit.id
       WHERE sa.student_id = ? 
       ORDER BY sa.address_type ASC`,
      [id]
    );
    if (addrRows && addrRows.length > 0) {
      const currentAddr = addrRows.find((a) => a.address_type === 1) || addrRows[0];
      const permAddr = addrRows.find((a) => a.address_type === 2) || currentAddr;

      const formatAddr = (a) => {
        if (!a) return '';
        const parts = [
          a.address1,
          a.address2,
          a.city_name,
          a.state_name,
          a.country_name ? `${a.country_name}${a.postal_code ? ' - ' + a.postal_code : ''}` : a.postal_code,
        ].filter((p) => p && String(p).trim() !== '');
        return parts.join(', ');
      };

      student.current_address = {
        current_country: currentAddr.country ? String(currentAddr.country) : '',
        country: currentAddr.country,
        country_name: currentAddr.country_name || '',
        current_state: currentAddr.state ? String(currentAddr.state) : '',
        state: currentAddr.state,
        state_name: currentAddr.state_name || '',
        current_city: currentAddr.city ? String(currentAddr.city) : '',
        city: currentAddr.city,
        city_name: currentAddr.city_name || '',
        current_postal_code: currentAddr.postal_code || '',
        postal_code: currentAddr.postal_code || '',
        current_address_1: currentAddr.address1 || '',
        address1: currentAddr.address1 || '',
        current_address_2: currentAddr.address2 || '',
        address2: currentAddr.address2 || '',
        formatted_address: formatAddr(currentAddr),
      };

      student.permanent_address = {
        permanent_country: permAddr.country ? String(permAddr.country) : '',
        country: permAddr.country,
        country_name: permAddr.country_name || '',
        permanent_state: permAddr.state ? String(permAddr.state) : '',
        state: permAddr.state,
        state_name: permAddr.state_name || '',
        permanent_city: permAddr.city ? String(permAddr.city) : '',
        city: permAddr.city,
        city_name: permAddr.city_name || '',
        permanent_postal_code: permAddr.postal_code || '',
        postal_code: permAddr.postal_code || '',
        permanent_address_1: permAddr.address1 || '',
        address1: permAddr.address1 || '',
        permanent_address_2: permAddr.address2 || '',
        address2: permAddr.address2 || '',
        formatted_address: formatAddr(permAddr),
      };

      student.address = student.current_address.formatted_address || student.current_address.address1 || '';
      student.same_permanent = currentAddr.same_permanent === 1;
    } else {
      student.current_address = null;
      student.permanent_address = null;
      student.address = '';
      student.same_permanent = true;
    }

    // Fetch uploaded documents
    const [docRows] = await pool.execute(`
      SELECT 
        sd.id,
        sd.document_type,
        dtm.document_type_name,
        sd.attachments,
        sd.file_name
      FROM student_document sd
      LEFT JOIN document_type_master dtm ON sd.document_type = dtm.id
      WHERE sd.student_id = ? AND sd.status != 0
    `, [id]);

    student.documents = (docRows || []).map((doc) => {
      let attachment = (doc.attachments || '').trim();
      let fileUrl = '';
      if (attachment) {
        if (attachment.startsWith('http://') || attachment.startsWith('https://') || attachment.startsWith('data:')) {
          fileUrl = attachment;
        } else {
          const clean = attachment.replace(/^\//, '');
          if (clean.startsWith('upload/')) {
            fileUrl = `/${clean}`;
          } else if (clean.startsWith('student/')) {
            fileUrl = `/upload/${clean}`;
          } else {
            fileUrl = `/upload/student/attachment/${clean}`;
          }
        }
      }
      return {
        ...doc,
        file_url: fileUrl,
      };
    });


    // Fetch medical history
    const [medRows] = await pool.execute(`
      SELECT 
        smh.id,
        smh.medical_condition,
        IF(smh.medical_condition = 1, 'Good', IF(smh.medical_condition = 2, 'Bad', 'Other')) AS condition_name,
        smh.description,
        DATE_FORMAT(smh.medical_time, '%d-%m-%Y') AS medical_time,
        smh.is_informed
      FROM student_medical_history smh
      WHERE smh.student_id = ? AND smh.status != 0
      ORDER BY smh.medical_time DESC
    `, [id]);

    student.medical_history = medRows || [];

    // Fetch previous school details
    const [prevSchoolRows] = await pool.execute(
      `SELECT * FROM previous_school_address WHERE student_id = ? ORDER BY id DESC LIMIT 1`,
      [id]
    );
    if (prevSchoolRows && prevSchoolRows.length > 0) {
      const ps = prevSchoolRows[0];
      student.previous_school_info = {
        previous_school_name: ps.school_name || '',
        school_name: ps.school_name || '',
        prev_school_country: ps.country || '',
        country: ps.country || '',
        prev_school_state: ps.state || '',
        state: ps.state || '',
        prev_school_city: ps.city || '',
        city: ps.city || '',
        prev_school_postal_code: ps.postal_code || '',
        postal_code: ps.postal_code || '',
        prev_school_address_1: ps.address1 || '',
        address1: ps.address1 || '',
        prev_school_address_2: ps.address2 || '',
        address2: ps.address2 || '',
      };
      student.previous_school = student.previous_school_info;
    } else {
      student.previous_school_info = null;
      student.previous_school = null;
    }

    // Fetch activities across current and previous academic session records of this student (strictly within same branch)
    const studentBranchId = DataScope.parseBranchId(student.branch_id);
    const trimmedAdmNo = student.admission_number ? String(student.admission_number).trim() : '';
    const actParams = [id, trimmedAdmNo, student.school_id, trimmedAdmNo];
    if (studentBranchId) actParams.push(studentBranchId);
    actParams.push(student.school_id, student.school_id);
    const [actRows] = await pool.execute(`
      SELECT 
        sa.id,
        sa.school_id,
        sa.student_id,
        sa.date,
        sa.activity_description,
        sa.activity_image,
        sa.created_at
      FROM student_activity sa
      WHERE (
        sa.student_id = ?
        OR (
          ? != '' AND sa.student_id IN (
            SELECT sm_hist.id FROM student_master sm_hist
            WHERE sm_hist.school_id = ?
              AND LOWER(TRIM(sm_hist.admission_number)) = LOWER(TRIM(?))
              ${studentBranchId ? 'AND sm_hist.branch_id = ?' : ''}
              AND sm_hist.status != 4
          )
        )
      )
      AND (sa.school_id = ? OR ? IS NULL)
      AND sa.status = 1
      ORDER BY sa.date DESC, sa.id DESC
    `, actParams);

    student.activities = actRows || [];

    // Fetch explicit siblings from student_siblings (single source of truth: bidirectional linked students + manual entries)
    student.siblings = [];
    try {
      const numericStudentId = Number(id);
      const studentBranchId = student.branch_id ? Number(student.branch_id) : null;
      const isArchivedRecord = [3, 5].includes(Number(student.status));
      const linkStatusClause = isArchivedRecord ? 'ss.status IN (1, 2)' : 'ss.status = 1';
      const partnerStatusClause = isArchivedRecord ? 's.status != 4' : 's.status = 1';

      const [linkedSibRows] = await pool.execute(
        `SELECT
           ss.id AS record_id,
           s.id AS id,
           s.id AS sibling_student_id,
           s.admission_number,
           s.roll_number,
           s.first_name,
           s.last_name,
           TRIM(CONCAT(IFNULL(s.first_name, ''), ' ', IFNULL(s.last_name, ''))) AS full_name,
           s.gender,
           g.gender AS gender_name,
           s.picture,
           s.class AS class_id,
           cm.class_name,
           s.section AS section_id,
           sec.section_name
         FROM student_siblings ss
         INNER JOIN student_master s
           ON s.id = CASE WHEN ss.student_id = ? THEN ss.sibling_student_id ELSE ss.student_id END
         LEFT JOIN class_master cm ON s.class = cm.id
         LEFT JOIN section_master sec ON s.section = sec.id
         LEFT JOIN gender_master g ON g.id = s.gender
         WHERE ss.school_id = ?
           AND ss.sibling_student_id IS NOT NULL
           AND (ss.student_id = ? OR ss.sibling_student_id = ?)
           AND ${linkStatusClause}
           AND s.school_id = ?
           AND ${partnerStatusClause}
           AND ((? IS NULL AND s.branch_id IS NULL) OR (? IS NOT NULL AND s.branch_id = ?))
         ORDER BY s.first_name ASC, s.id ASC`,
        [
          numericStudentId,
          student.school_id,
          numericStudentId,
          numericStudentId,
          student.school_id,
          studentBranchId,
          studentBranchId,
          studentBranchId,
        ]
      );

      const [manualSibRows] = await pool.execute(
        `SELECT
           ss.id AS record_id,
           ss.student_name,
           ss.class_id,
           cm.class_name,
           ss.section_id,
           sec.section_name,
           ss.roll_number
         FROM student_siblings ss
         LEFT JOIN class_master cm ON ss.class_id = cm.id
         LEFT JOIN section_master sec ON ss.section_id = sec.id
         WHERE ss.school_id = ?
           AND ss.student_id = ?
           AND ss.sibling_student_id IS NULL
           AND ${linkStatusClause}
         ORDER BY ss.id ASC`,
        [student.school_id, numericStudentId]
      );

      const formattedLinked = (linkedSibRows || []).map((row) => ({
        record_id: row.record_id,
        is_linked: true,
        id: row.id,
        sibling_student_id: row.sibling_student_id,
        admission_number: row.admission_number || null,
        roll_number: row.roll_number || null,
        first_name: row.first_name || '',
        last_name: row.last_name || '',
        full_name: row.full_name || '',
        student_name: row.full_name || '',
        gender: row.gender || null,
        gender_name: row.gender_name || null,
        picture: row.picture || null,
        class_id: row.class_id || null,
        class_name: row.class_name || null,
        section_id: row.section_id || null,
        section_name: row.section_name || null,
      }));

      const formattedManual = (manualSibRows || []).map((row) => ({
        record_id: row.record_id,
        is_linked: false,
        id: null,
        sibling_student_id: null,
        admission_number: null,
        roll_number: row.roll_number || null,
        first_name: row.student_name || '',
        last_name: '',
        full_name: row.student_name || '',
        student_name: row.student_name || '',
        gender: null,
        gender_name: null,
        picture: null,
        class_id: row.class_id || null,
        class_name: row.class_name || null,
        section_id: row.section_id || null,
        section_name: row.section_name || null,
      }));

      student.siblings = [...formattedLinked, ...formattedManual];
    } catch (sibErr) {
      console.error('[StudentModel.getById] Error fetching student_siblings:', sibErr.message);
      student.siblings = [];
    }

    // Fetch promotion history for this student across academic years (strictly within same branch)
    student.promotion_history = [];
    try {
      const promoParams = [student.school_id, id, id, trimmedAdmNo, student.school_id, trimmedAdmNo];
      if (studentBranchId) promoParams.push(studentBranchId);
      const [promoRows] = await pool.execute(
        `SELECT 
           sph.*,
           fay.academic_year AS from_academic_year_name,
           tay.academic_year AS to_academic_year_name,
           tay.start_date AS to_academic_year_start_date,
           tay.end_date AS to_academic_year_end_date,
           fcm.class_name AS from_class_name,
           tcm.class_name AS to_class_name,
           fsec.section_name AS from_section_name,
           tsec.section_name AS to_section_name
         FROM student_promotion_history sph
         LEFT JOIN academic_year_master fay ON sph.from_academic_year = fay.id
         LEFT JOIN academic_year_master tay ON sph.to_academic_year = tay.id
         LEFT JOIN class_master fcm ON sph.from_class_id = fcm.id
         LEFT JOIN class_master tcm ON sph.to_class_id = tcm.id
         LEFT JOIN section_master fsec ON sph.from_section_id = fsec.id
         LEFT JOIN section_master tsec ON sph.to_section_id = tsec.id
         WHERE sph.school_id = ?
           AND (
             sph.student_id = ?
             OR sph.new_student_id = ?
             OR (
               ? != '' AND sph.student_id IN (
                 SELECT sm_p.id FROM student_master sm_p
                 WHERE sm_p.school_id = ? AND LOWER(TRIM(sm_p.admission_number)) = LOWER(TRIM(?))
                   ${studentBranchId ? 'AND sm_p.branch_id = ?' : ''}
               )
             )
           )
         ORDER BY sph.id DESC`,
        promoParams
      );
      student.promotion_history = promoRows || [];
    } catch (_) {
      student.promotion_history = [];
    }

    const outgoingPromo =
      (student.promotion_history || []).find(
        (r) =>
          Number(r.student_id) === Number(student.id) &&
          r.new_student_id &&
          Number(r.new_student_id) !== Number(student.id)
      ) ||
      (student.promotion_history || []).find((r) => Number(r.student_id) === Number(student.id)) ||
      null;

    student.is_archived_record = [3, 5].includes(Number(student.status));
    student.promoted_to_student_id =
      outgoingPromo && outgoingPromo.new_student_id && Number(outgoingPromo.new_student_id) !== Number(student.id)
        ? Number(outgoingPromo.new_student_id)
        : null;
    student.promoted_to_class_name = outgoingPromo?.to_class_name || null;
    student.promoted_to_section_name = outgoingPromo?.to_section_name || null;
    student.promoted_to_academic_year = outgoingPromo?.to_academic_year_name || null;
    student.promotion_action = outgoingPromo?.promotion_status ? Number(outgoingPromo.promotion_status) : null;

    if (student.is_archived_record && !student.promoted_to_student_id && Number(student.status) === 3 && trimmedAdmNo) {
      try {
        const activeParams = [student.school_id, student.id, trimmedAdmNo];
        if (studentBranchId) activeParams.push(studentBranchId);
        const [activeRows] = await pool.execute(
          `SELECT id FROM student_master
           WHERE school_id = ? AND id != ? AND status = 1
             AND LOWER(TRIM(admission_number)) = LOWER(TRIM(?))
             ${studentBranchId ? 'AND branch_id = ?' : ''}
           ORDER BY id DESC LIMIT 1`,
          activeParams
        );
        if (activeRows && activeRows.length > 0) {
          student.promoted_to_student_id = Number(activeRows[0].id);
        }
      } catch (_) {}
    }

    try {
      if (student.admission_date && /^0{4}-0{2}-0{2}/.test(String(student.admission_date))) {
        student.admission_date = null;
      } else if (student.admission_date) {
        student.admission_date = String(student.admission_date).slice(0, 10);
      }
      if (student.date_of_birth && /^0{4}-0{2}-0{2}/.test(String(student.date_of_birth))) {
        student.date_of_birth = null;
      } else if (student.date_of_birth) {
        student.date_of_birth = String(student.date_of_birth).slice(0, 10);
      }
      const AcademicModel = require('./academic.model');
      const formatted = AcademicModel.formatYearRange({
        id: student.academic_year_id,
        academic_year: student.academic_year_name || student.academic_year,
        start_date: student.academic_year_start_date,
        end_date: student.academic_year_end_date,
      });
      if (formatted) {
        student.academic_year_name = formatted;
        student.academic_year_range = formatted;
        student.academic_year_display = formatted;
      }
      if (outgoingPromo && (outgoingPromo.to_academic_year || outgoingPromo.to_academic_year_name)) {
        const formattedToYear = AcademicModel.formatYearRange({
          id: outgoingPromo.to_academic_year,
          academic_year: outgoingPromo.to_academic_year_name,
          start_date: outgoingPromo.to_academic_year_start_date,
          end_date: outgoingPromo.to_academic_year_end_date,
        });
        if (formattedToYear) {
          student.promoted_to_academic_year = formattedToYear;
        }
      }
    } catch (e) {}

    return student;
  }

  static async countActiveActivityImageRefs(schoolId, imagePath) {
    if (!schoolId || !imagePath) return 0;
    const [rows] = await pool.query(
      `SELECT COUNT(*) AS cnt
       FROM student_activity
       WHERE school_id = ? AND activity_image = ? AND status = 1`,
      [Number(schoolId), String(imagePath).trim()]
    );
    return Number(rows?.[0]?.cnt || 0);
  }

  static async getActivityById(activityId, schoolId, branchId = null, teacherId = null) {
    await StudentModel.ensureActivitySchema();
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const cleanTeacherId = teacherId ? Number(teacherId) : null;

    const sibWhere = [
      'sib.school_id = sa.school_id',
      'sib.batch_id = sa.batch_id',
      'sib.status = 1',
      'sib_s.status != 4',
    ];
    const selectParams = [];

    if (cleanBranchId) {
      sibWhere.push('COALESCE(sib.branch_id, sib_s.branch_id) = ?');
      selectParams.push(cleanBranchId);
    }
    if (cleanTeacherId) {
      sibWhere.push(StudentModel._buildTeacherClassScopeSql('sib_s'));
      selectParams.push(cleanTeacherId, cleanTeacherId);
    }

    const whereClauses = ['sa.id = ?', 'sa.school_id = ?', 'sa.status = 1', 's.status != 4'];
    const whereParams = [Number(activityId), Number(schoolId)];
    if (cleanBranchId) {
      whereClauses.push('COALESCE(sa.branch_id, s.branch_id) = ?');
      whereParams.push(cleanBranchId);
    }
    if (cleanTeacherId) {
      whereClauses.push(StudentModel._buildTeacherClassScopeSql('s'));
      whereParams.push(cleanTeacherId, cleanTeacherId);
    }

    const sql = `
      SELECT
        sa.id,
        sa.school_id,
        COALESCE(sa.branch_id, s.branch_id) AS branch_id,
        sa.student_id,
        sa.batch_id,
        DATE_FORMAT(sa.date, '%Y-%m-%d') AS date,
        sa.activity_description,
        sa.activity_image,
        sa.status,
        sa.created_at,
        CASE
          WHEN sa.batch_id IS NULL THEN 1
          ELSE (
            SELECT COUNT(*)
            FROM student_activity sib
            INNER JOIN student_master sib_s ON sib.student_id = sib_s.id
            WHERE ${sibWhere.join(' AND ')}
          )
        END AS batch_count
      FROM student_activity sa
      INNER JOIN student_master s ON sa.student_id = s.id
      WHERE ${whereClauses.join(' AND ')}
      LIMIT 1
    `;
    const [rows] = await pool.query(sql, [...selectParams, ...whereParams]);
    return rows?.[0] || null;
  }

  static async addActivity(
    studentId,
    schoolId,
    { date, activity_description, activity_image = null },
    branchId = null,
    teacherId = null
  ) {
    await StudentModel.ensureActivitySchema();
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const cleanTeacherId = teacherId ? Number(teacherId) : null;
    const cleanDate = String(date || '').split('T')[0].trim();
    const cleanDesc = String(activity_description || '').trim();
    const cleanImage = activity_image || null;

    const stuWhere = ['s.id = ?', 's.school_id = ?', 's.status != 4'];
    const stuCheckParams = [Number(studentId), Number(schoolId)];
    if (cleanBranchId) {
      stuWhere.push('s.branch_id = ?');
      stuCheckParams.push(cleanBranchId);
    }
    if (cleanTeacherId) {
      stuWhere.push(StudentModel._buildTeacherClassScopeSql('s'));
      stuCheckParams.push(cleanTeacherId, cleanTeacherId);
    }

    const [stRows] = await pool.query(
      `SELECT s.id, s.branch_id FROM student_master s WHERE ${stuWhere.join(' AND ')} LIMIT 1`,
      stuCheckParams
    );
    if (!stRows || stRows.length === 0) {
      const err = new Error('Student not found or unauthorized for this scope.');
      err.statusCode = 404;
      throw err;
    }

    const resolvedBranchId = DataScope.parseBranchId(stRows[0].branch_id) || cleanBranchId || null;
    const [result] = await pool.execute(
      `INSERT INTO student_activity (school_id, branch_id, student_id, batch_id, date, activity_description, activity_image, status)
       VALUES (?, ?, ?, NULL, ?, ?, ?, 1)`,
      [Number(schoolId), resolvedBranchId, Number(studentId), cleanDate, cleanDesc, cleanImage]
    );

    return {
      id: result.insertId,
      student_id: Number(studentId),
      branch_id: resolvedBranchId,
      batch_id: null,
      batch_count: 1,
      date: cleanDate,
      activity_description: cleanDesc,
      activity_image: cleanImage,
    };
  }

  static async addBulkActivities(
    schoolId,
    {
      classId = '',
      sectionId = '',
      studentId = '',
      date,
      activity_description,
      activity_image = null,
      branchId = null,
      teacherId = null,
    }
  ) {
    await StudentModel.ensureActivitySchema();
    const cleanSchoolId = Number(schoolId);
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const cleanTeacherId = teacherId ? Number(teacherId) : null;
    const cleanClassId = String(classId ?? '').trim();
    const cleanSectionId = String(sectionId ?? '').trim();
    const cleanStudentId = String(studentId ?? '').trim();
    const cleanDate = String(date || '').split('T')[0].trim();
    const cleanDesc = String(activity_description || '').trim();
    const cleanImage = activity_image || null;

    if (!cleanStudentId && !cleanClassId) {
      const err = new Error('Select at least a Class or a Specific Student.');
      err.statusCode = 400;
      throw err;
    }
    if (!cleanStudentId && cleanSectionId && !cleanClassId) {
      const err = new Error('Class is required when filtering by Section.');
      err.statusCode = 400;
      throw err;
    }

    const whereClauses = ['s.school_id = ?', 's.status = 1'];
    const params = [cleanSchoolId];

    if (cleanBranchId) {
      whereClauses.push('s.branch_id = ?');
      params.push(cleanBranchId);
    }
    if (cleanTeacherId) {
      whereClauses.push(StudentModel._buildTeacherClassScopeSql('s'));
      params.push(cleanTeacherId, cleanTeacherId);
    }

    let targetScopeType = 'class';
    if (cleanStudentId) {
      targetScopeType = 'student';
      whereClauses.push('s.id = ?');
      params.push(Number(cleanStudentId));
    } else {
      whereClauses.push(
        '(s.class = ? OR s.class = (SELECT cm.class_name FROM class_master cm WHERE cm.id = ? AND cm.school_id = ? LIMIT 1))'
      );
      params.push(cleanClassId, cleanClassId, cleanSchoolId);

      if (cleanSectionId) {
        targetScopeType = 'class_section';
        whereClauses.push(
          '(s.section = ? OR s.section = (SELECT sm.section_name FROM section_master sm WHERE sm.id = ? AND sm.school_id = ? LIMIT 1))'
        );
        params.push(cleanSectionId, cleanSectionId, cleanSchoolId);
      }
    }

    const [matchedStudents] = await pool.query(
      `SELECT s.id, s.branch_id
       FROM student_master s
       WHERE ${whereClauses.join(' AND ')}
       ORDER BY s.id ASC`,
      params
    );

    if (!matchedStudents || matchedStudents.length === 0) {
      const err = new Error('No active students found matching the selected target.');
      err.statusCode = 404;
      throw err;
    }

    const batchId = matchedStudents.length > 1 ? crypto.randomUUID() : null;
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      let createdActivities = [];
      if (batchId) {
        const CHUNK_SIZE = 200;
        for (let i = 0; i < matchedStudents.length; i += CHUNK_SIZE) {
          const chunk = matchedStudents.slice(i, i + CHUNK_SIZE);
          const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, 1)').join(', ');
          const values = [];
          for (const stu of chunk) {
            const resolvedBranchId = DataScope.parseBranchId(stu.branch_id) || cleanBranchId || null;
            values.push(
              cleanSchoolId,
              resolvedBranchId,
              Number(stu.id),
              batchId,
              cleanDate,
              cleanDesc,
              cleanImage
            );
          }
          await conn.query(
            `INSERT INTO student_activity (school_id, branch_id, student_id, batch_id, date, activity_description, activity_image, status)
             VALUES ${placeholders}`,
            values
          );
        }

        const [insertedRows] = await conn.query(
          `SELECT id, student_id, branch_id
           FROM student_activity
           WHERE school_id = ? AND batch_id = ? AND status = 1
           ORDER BY id ASC`,
          [cleanSchoolId, batchId]
        );

        createdActivities = (insertedRows || []).map((row) => ({
          id: Number(row.id),
          student_id: Number(row.student_id),
          branch_id: DataScope.parseBranchId(row.branch_id) || cleanBranchId || null,
          batch_id: batchId,
          batch_count: insertedRows.length,
          date: cleanDate,
          activity_description: cleanDesc,
          activity_image: cleanImage,
        }));
      } else {
        const stu = matchedStudents[0];
        const resolvedBranchId = DataScope.parseBranchId(stu.branch_id) || cleanBranchId || null;
        const [result] = await conn.execute(
          `INSERT INTO student_activity (school_id, branch_id, student_id, batch_id, date, activity_description, activity_image, status)
           VALUES (?, ?, ?, NULL, ?, ?, ?, 1)`,
          [cleanSchoolId, resolvedBranchId, Number(stu.id), cleanDate, cleanDesc, cleanImage]
        );
        createdActivities = [
          {
            id: Number(result.insertId),
            student_id: Number(stu.id),
            branch_id: resolvedBranchId,
            batch_id: null,
            batch_count: 1,
            date: cleanDate,
            activity_description: cleanDesc,
            activity_image: cleanImage,
          },
        ];
      }

      await conn.commit();

      return {
        createdActivities,
        studentCount: createdActivities.length,
        batchId,
        targetScope: {
          type: targetScopeType,
          class_id: cleanClassId || null,
          section_id: cleanSectionId || null,
          student_id: cleanStudentId ? Number(cleanStudentId) : null,
        },
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async getActivitiesList(
    schoolId,
    {
      branchId = null,
      teacherId = null,
      classId = '',
      sectionId = '',
      search = '',
      date = '',
      fromDate = '',
      toDate = '',
      studentId = '',
      page = 1,
      limit = 20,
    } = {}
  ) {
    await StudentModel.ensureActivitySchema();
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 20));
    const offset = (safePage - 1) * safeLimit;
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const cleanTeacherId = teacherId ? Number(teacherId) : null;

    const whereClauses = ['sa.school_id = ?', 'sa.status = 1', 's.status != 4'];
    const params = [schoolId];

    if (cleanBranchId) {
      whereClauses.push('COALESCE(sa.branch_id, s.branch_id) = ?');
      params.push(cleanBranchId);
    }

    if (cleanTeacherId) {
      whereClauses.push(StudentModel._buildTeacherClassScopeSql('s'));
      params.push(cleanTeacherId, cleanTeacherId);
    }

    if (studentId) {
      const subBranchClause = cleanBranchId ? ' AND sm_act.branch_id = ?' : '';
      whereClauses.push(`(
        sa.student_id = ?
        OR sa.student_id IN (
          SELECT sm_act.id FROM student_master sm_act
          WHERE sm_act.school_id = ?
            AND sm_act.status != 4
            ${subBranchClause}
            AND sm_act.admission_number IS NOT NULL
            AND TRIM(sm_act.admission_number) != ''
            AND LOWER(TRIM(sm_act.admission_number)) = (
              SELECT LOWER(TRIM(sm_curr.admission_number))
              FROM student_master sm_curr
              WHERE sm_curr.id = ? AND sm_curr.school_id = ? LIMIT 1
            )
            AND sm_act.branch_id <=> (
              SELECT sm_b.branch_id
              FROM student_master sm_b
              WHERE sm_b.id = ? AND sm_b.school_id = ? LIMIT 1
            )
        )
      )`);
      params.push(Number(studentId), schoolId);
      if (cleanBranchId) params.push(cleanBranchId);
      params.push(Number(studentId), schoolId, Number(studentId), schoolId);
    }

    if (classId) {
      whereClauses.push('(s.class = ? OR s.class = (SELECT class_name FROM class_master WHERE id = ? AND school_id = ? LIMIT 1))');
      params.push(classId, classId, schoolId);
    }

    if (sectionId) {
      whereClauses.push('(s.section = ? OR s.section = (SELECT section_name FROM section_master WHERE id = ? AND school_id = ? LIMIT 1))');
      params.push(sectionId, sectionId, schoolId);
    }

    if (date) {
      whereClauses.push('DATE(sa.date) = ?');
      params.push(String(date).split('T')[0]);
    } else {
      if (fromDate) {
        whereClauses.push('DATE(sa.date) >= ?');
        params.push(String(fromDate).split('T')[0]);
      }
      if (toDate) {
        whereClauses.push('DATE(sa.date) <= ?');
        params.push(String(toDate).split('T')[0]);
      }
    }

    if (search && String(search).trim()) {
      const term = `%${String(search).trim()}%`;
      whereClauses.push(`(
        sa.activity_description LIKE ? OR
        s.first_name LIKE ? OR
        s.last_name LIKE ? OR
        CONCAT(TRIM(IFNULL(s.first_name, '')), ' ', TRIM(IFNULL(s.last_name, ''))) LIKE ? OR
        s.admission_number LIKE ? OR
        s.roll_number LIKE ?
      )`);
      params.push(term, term, term, term, term, term);
    }

    const whereSql = `WHERE ${whereClauses.join(' AND ')}`;

    const countSql = `
      SELECT COUNT(sa.id) AS total
      FROM student_activity sa
      INNER JOIN student_master s ON sa.student_id = s.id
      ${whereSql}
    `;
    const [countRows] = await pool.query(countSql, params);
    const total = Number(countRows?.[0]?.total || 0);

    const sibWhere = [
      'sib.school_id = sa.school_id',
      'sib.batch_id = sa.batch_id',
      'sib.status = 1',
      'sib_s.status != 4',
    ];
    const selectParams = [];
    if (cleanBranchId) {
      sibWhere.push('COALESCE(sib.branch_id, sib_s.branch_id) = ?');
      selectParams.push(cleanBranchId);
    }
    if (cleanTeacherId) {
      sibWhere.push(StudentModel._buildTeacherClassScopeSql('sib_s'));
      selectParams.push(cleanTeacherId, cleanTeacherId);
    }

    const dataSql = `
      SELECT 
        sa.id,
        sa.school_id,
        sa.branch_id,
        sa.student_id,
        sa.batch_id,
        CASE
          WHEN sa.batch_id IS NULL THEN 1
          ELSE (
            SELECT COUNT(*)
            FROM student_activity sib
            INNER JOIN student_master sib_s ON sib.student_id = sib_s.id
            WHERE ${sibWhere.join(' AND ')}
          )
        END AS batch_count,
        DATE_FORMAT(sa.date, '%Y-%m-%d') AS date,
        sa.activity_description,
        sa.activity_image,
        sa.status,
        sa.created_at,
        s.admission_number,
        s.roll_number,
        s.first_name,
        s.last_name,
        CONCAT(TRIM(IFNULL(s.first_name, '')), ' ', TRIM(IFNULL(s.last_name, ''))) AS full_name,
        s.picture,
        s.status AS student_status,
        s.class AS class_id,
        cm.class_name,
        s.section AS section_id,
        sec.section_name,
        sec.sort_order AS section_sort_order,
        g.gender AS gender
      FROM student_activity sa
      INNER JOIN student_master s ON sa.student_id = s.id
      LEFT JOIN class_master cm ON s.class = cm.id
      LEFT JOIN section_master sec ON s.section = sec.id
      LEFT JOIN gender_master g ON g.id = s.gender
      ${whereSql}
      ORDER BY sa.date DESC, sa.id DESC
      LIMIT ? OFFSET ?
    `;

    const [rows] = await pool.query(dataSql, [...selectParams, ...params, safeLimit, offset]);

    return {
      activities: rows || [],
      pagination: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      },
    };
  }

  static async updateActivity(
    activityId,
    schoolId,
    { date, activity_description, activity_image },
    branchId = null,
    teacherId = null
  ) {
    await StudentModel.ensureActivitySchema();
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const cleanTeacherId = teacherId ? Number(teacherId) : null;
    const sets = ['sa.date = ?', 'sa.activity_description = ?'];
    const params = [String(date).split('T')[0], String(activity_description).trim()];

    if (activity_image !== undefined) {
      sets.push('sa.activity_image = ?');
      params.push(activity_image);
    }

    const whereClauses = ['sa.id = ?', 'sa.school_id = ?', 'sa.status = 1', 's.status != 4'];
    params.push(Number(activityId), Number(schoolId));
    if (cleanBranchId) {
      whereClauses.push('COALESCE(sa.branch_id, s.branch_id) = ?');
      params.push(cleanBranchId);
    }
    if (cleanTeacherId) {
      whereClauses.push(StudentModel._buildTeacherClassScopeSql('s'));
      params.push(cleanTeacherId, cleanTeacherId);
    }

    const sql = `
      UPDATE student_activity sa
      INNER JOIN student_master s ON sa.student_id = s.id
      SET ${sets.join(', ')}
      WHERE ${whereClauses.join(' AND ')}
    `;
    const [result] = await pool.execute(sql, params);
    return result.affectedRows > 0;
  }

  static async updateActivityBatch(
    batchId,
    schoolId,
    { date, activity_description, activity_image },
    { branchId = null, teacherId = null } = {}
  ) {
    await StudentModel.ensureActivitySchema();
    if (!batchId) return { affectedRows: 0, previousImages: [] };

    const cleanBranchId = DataScope.parseBranchId(branchId);
    const cleanTeacherId = teacherId ? Number(teacherId) : null;

    const whereClauses = ['sa.batch_id = ?', 'sa.school_id = ?', 'sa.status = 1', 's.status != 4'];
    const whereParams = [String(batchId).trim(), Number(schoolId)];
    if (cleanBranchId) {
      whereClauses.push('COALESCE(sa.branch_id, s.branch_id) = ?');
      whereParams.push(cleanBranchId);
    }
    if (cleanTeacherId) {
      whereClauses.push(StudentModel._buildTeacherClassScopeSql('s'));
      whereParams.push(cleanTeacherId, cleanTeacherId);
    }

    const sets = ['sa.date = ?', 'sa.activity_description = ?'];
    const setParams = [String(date).split('T')[0], String(activity_description).trim()];
    if (activity_image !== undefined) {
      sets.push('sa.activity_image = ?');
      setParams.push(activity_image);
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      let previousImages = [];
      if (activity_image !== undefined) {
        const [imgRows] = await conn.query(
          `SELECT DISTINCT sa.activity_image
           FROM student_activity sa
           INNER JOIN student_master s ON sa.student_id = s.id
           WHERE ${whereClauses.join(' AND ')}
             AND sa.activity_image IS NOT NULL
             AND TRIM(sa.activity_image) != ''`,
          whereParams
        );
        previousImages = (imgRows || []).map((r) => r.activity_image).filter(Boolean);
      }

      const [result] = await conn.execute(
        `UPDATE student_activity sa
         INNER JOIN student_master s ON sa.student_id = s.id
         SET ${sets.join(', ')}
         WHERE ${whereClauses.join(' AND ')}`,
        [...setParams, ...whereParams]
      );

      await conn.commit();
      return { affectedRows: Number(result.affectedRows || 0), previousImages };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async deleteActivity(activityId, schoolId, branchId = null, teacherId = null) {
    await StudentModel.ensureActivitySchema();
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const cleanTeacherId = teacherId ? Number(teacherId) : null;

    const whereClauses = ['sa.id = ?', 'sa.school_id = ?', 'sa.status = 1', 's.status != 4'];
    const params = [Number(activityId), Number(schoolId)];
    if (cleanBranchId) {
      whereClauses.push('COALESCE(sa.branch_id, s.branch_id) = ?');
      params.push(cleanBranchId);
    }
    if (cleanTeacherId) {
      whereClauses.push(StudentModel._buildTeacherClassScopeSql('s'));
      params.push(cleanTeacherId, cleanTeacherId);
    }

    const sql = `
      UPDATE student_activity sa
      INNER JOIN student_master s ON sa.student_id = s.id
      SET sa.status = 4
      WHERE ${whereClauses.join(' AND ')}
    `;
    const [result] = await pool.execute(sql, params);
    return result.affectedRows > 0;
  }

  static async deleteActivityBatch(batchId, schoolId, { branchId = null, teacherId = null } = {}) {
    await StudentModel.ensureActivitySchema();
    if (!batchId) return { affectedRows: 0, previousImages: [] };

    const cleanBranchId = DataScope.parseBranchId(branchId);
    const cleanTeacherId = teacherId ? Number(teacherId) : null;

    const whereClauses = ['sa.batch_id = ?', 'sa.school_id = ?', 'sa.status = 1', 's.status != 4'];
    const whereParams = [String(batchId).trim(), Number(schoolId)];
    if (cleanBranchId) {
      whereClauses.push('COALESCE(sa.branch_id, s.branch_id) = ?');
      whereParams.push(cleanBranchId);
    }
    if (cleanTeacherId) {
      whereClauses.push(StudentModel._buildTeacherClassScopeSql('s'));
      whereParams.push(cleanTeacherId, cleanTeacherId);
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [imgRows] = await conn.query(
        `SELECT DISTINCT sa.activity_image
         FROM student_activity sa
         INNER JOIN student_master s ON sa.student_id = s.id
         WHERE ${whereClauses.join(' AND ')}
           AND sa.activity_image IS NOT NULL
           AND TRIM(sa.activity_image) != ''`,
        whereParams
      );
      const previousImages = (imgRows || []).map((r) => r.activity_image).filter(Boolean);

      const [result] = await conn.execute(
        `UPDATE student_activity sa
         INNER JOIN student_master s ON sa.student_id = s.id
         SET sa.status = 4
         WHERE ${whereClauses.join(' AND ')}`,
        whereParams
      );

      await conn.commit();
      return { affectedRows: Number(result.affectedRows || 0), previousImages };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async resolveBranchId(schoolId, branchId = null) {
    const parsed = DataScope.parseBranchId(branchId);
    if (parsed) {
      const [rows] = await pool.query(
        'SELECT id FROM branch_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1',
        [parsed, schoolId]
      );
      if (!rows || rows.length === 0) {
        const err = new Error('Invalid or unauthorized branch selected for this school.');
        err.statusCode = 400;
        throw err;
      }
      return Number(rows[0].id);
    }
    if (!schoolId) return null;
    try {
      const [rows] = await pool.query(
        'SELECT id FROM branch_master WHERE school_id = ? AND status != 4 ORDER BY is_main_branch DESC, id ASC LIMIT 1',
        [schoolId]
      );
      if (rows && rows.length > 0 && rows[0].id) {
        return Number(rows[0].id);
      }
    } catch (e) {}
    return null;
  }

  static async validateBranchScopedReferences(schoolId, branchId, data = {}) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const branchClause = cleanBranchId ? ' AND branch_id = ?' : '';
    const branchArgs = cleanBranchId ? [cleanBranchId] : [];

    // 1. Validate class_id
    const rawClassId = data.class_id ?? data.class_student ?? data.class;
    const parsedClassId = rawClassId !== undefined && rawClassId !== null && String(rawClassId).trim() !== ''
      ? Number(rawClassId)
      : null;
    if (parsedClassId) {
      if (!Number.isInteger(parsedClassId) || parsedClassId <= 0) {
        const err = new Error('Invalid class selected.');
        err.statusCode = 400;
        throw err;
      }
      const [clsRows] = await pool.query(
        `SELECT id FROM class_master WHERE id = ? AND school_id = ? AND status != 4${branchClause} LIMIT 1`,
        [parsedClassId, schoolId, ...branchArgs]
      );
      if (!clsRows || clsRows.length === 0) {
        const err = new Error('Selected class does not belong to this school/branch.');
        err.statusCode = 400;
        throw err;
      }
    }

    // 2. Validate section_id (when provided)
    const rawSectionId = data.section_id ?? data.section_student ?? data.section;
    if (rawSectionId !== undefined && rawSectionId !== null && String(rawSectionId).trim() !== '' && Number(rawSectionId) > 0) {
      const parsedSectionId = Number(rawSectionId);
      const secSql = parsedClassId
        ? `SELECT id FROM section_master WHERE id = ? AND class_id = ? AND school_id = ? AND status != 4${branchClause} LIMIT 1`
        : `SELECT id FROM section_master WHERE id = ? AND school_id = ? AND status != 4${branchClause} LIMIT 1`;
      const secParams = parsedClassId
        ? [parsedSectionId, parsedClassId, schoolId, ...branchArgs]
        : [parsedSectionId, schoolId, ...branchArgs];
      const [secRows] = await pool.query(secSql, secParams);
      if (!secRows || secRows.length === 0) {
        const err = new Error('Selected section does not belong to this class/branch.');
        err.statusCode = 400;
        throw err;
      }
    }

    // 3. Validate house (when provided as numeric ID)
    if (data.house !== undefined && data.house !== null && String(data.house).trim() !== '' && /^\d+$/.test(String(data.house).trim()) && Number(data.house) > 0) {
      const [houseRows] = await pool.query(
        `SELECT id FROM house_master WHERE id = ? AND school_id = ? AND status != 4${branchClause} LIMIT 1`,
        [Number(data.house), schoolId, ...branchArgs]
      );
      if (!houseRows || houseRows.length === 0) {
        const err = new Error('Selected house does not belong to this branch.');
        err.statusCode = 400;
        throw err;
      }
    }

    // 4. Validate transport_info.route (when provided)
    if (data.transport_required === '1' && data.transport_info && data.transport_info.route && Number(data.transport_info.route) > 0) {
      const [routeRows] = await pool.query(
        `SELECT id FROM trans_route_master WHERE id = ? AND school_id = ? AND status != 4${branchClause} LIMIT 1`,
        [Number(data.transport_info.route), schoolId, ...branchArgs]
      );
      if (!routeRows || routeRows.length === 0) {
        const err = new Error('Selected transport route does not belong to this branch.');
        err.statusCode = 400;
        throw err;
      }
    }

    // 5. Validate hostel_info.hostel_name (when provided)
    if (data.hostel_required === '1' && data.hostel_info && data.hostel_info.hostel_name && Number(data.hostel_info.hostel_name) > 0) {
      const [hostelRows] = await pool.query(
        `SELECT id FROM hostel_name_master WHERE id = ? AND school_id = ? AND status != 4${branchClause} LIMIT 1`,
        [Number(data.hostel_info.hostel_name), schoolId, ...branchArgs]
      );
      if (!hostelRows || hostelRows.length === 0) {
        const err = new Error('Selected hostel does not belong to this branch.');
        err.statusCode = 400;
        throw err;
      }
    }
  }

  static async isMainBranch(schoolId, branchId) {
    if (!schoolId || !branchId) return true;
    try {
      const [rows] = await pool.query(
        'SELECT id, is_main_branch FROM branch_master WHERE school_id = ? AND status != 4 ORDER BY is_main_branch DESC, id ASC LIMIT 1',
        [schoolId]
      );
      if (rows && rows.length > 0) {
        return Number(rows[0].id) === Number(branchId);
      }
    } catch (e) {}
    return false;
  }

  static async checkDuplicateEmail(schoolId, email, excludeStudentId = null, branchId = null) {
    if (!email || !String(email).trim()) return null;
    const cleanEmail = String(email).trim().toLowerCase();
    const targetBranchId = await StudentModel.resolveBranchId(schoolId, branchId);

    let query = `
      SELECT id, first_name, last_name, admission_number, branch_id 
      FROM student_master 
      WHERE school_id = ? 
        AND LOWER(TRIM(email_address)) = ? 
        AND status = 1
    `;
    const params = [schoolId, cleanEmail];

    if (targetBranchId) {
      query += ` AND branch_id = ?`;
      params.push(Number(targetBranchId));
    }

    if (excludeStudentId) {
      let cleanExcludeId = excludeStudentId;
      if (typeof cleanExcludeId === 'string' && !/^\d+$/.test(cleanExcludeId)) {
        try {
          const decoded = Buffer.from(cleanExcludeId, 'base64').toString('utf-8');
          if (/^\d+$/.test(decoded)) cleanExcludeId = decoded;
        } catch (e) {}
      }
      query += ` AND id != ? AND (admission_number IS NULL OR LOWER(TRIM(admission_number)) != COALESCE((SELECT LOWER(TRIM(sm_ex.admission_number)) FROM student_master sm_ex WHERE sm_ex.id = ? AND sm_ex.school_id = ? LIMIT 1), ''))`;
      params.push(cleanExcludeId, cleanExcludeId, schoolId);
    }

    query += ` LIMIT 1`;

    const [rows] = await pool.execute(query, params);
    return rows.length > 0 ? rows[0] : null;
  }

  static getLocalTodayDate() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  static decodeIdParam(val) {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'number') return val;
    const str = String(val).trim();
    if (!str) return null;
    if (/^\d+$/.test(str)) return Number(str);
    try {
      const unescaped = decodeURIComponent(str);
      const decoded = Buffer.from(unescaped, 'base64').toString('utf-8');
      if (/^\d+$/.test(decoded)) {
        const reEncoded = Buffer.from(decoded, 'utf-8').toString('base64');
        if (reEncoded === unescaped || reEncoded.replace(/=+$/, '') === unescaped.replace(/=+$/, '')) {
          return Number(decoded);
        }
      }
    } catch (_) {}
    return val;
  }

  static parseAndValidateDate(rawVal, { fieldLabel = 'Date', allowFuture = true, minYear = 1900, maxDateYMD = null } = {}) {
    if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') {
      return { valid: true, value: null, isEmpty: true };
    }

    let year = null;
    let month = null;
    let day = null;

    if (rawVal instanceof Date) {
      if (isNaN(rawVal.getTime())) {
        return { valid: false, isEmpty: false, error: `Invalid ${fieldLabel}. Please enter a valid calendar date.` };
      }
      year = rawVal.getFullYear();
      month = rawVal.getMonth() + 1;
      day = rawVal.getDate();
    } else {
      const str = String(rawVal).trim();
      if (/^0{4}[-/]0{1,2}[-/]0{1,2}/.test(str)) {
        return { valid: false, isEmpty: false, error: `Invalid ${fieldLabel}. Please enter a valid calendar date.` };
      }

      // Check ISO timestamp with explicit timezone (e.g. 2026-11-18T18:30:00.000Z)
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(str)) {
        const parsedDate = new Date(str);
        if (isNaN(parsedDate.getTime())) {
          return { valid: false, isEmpty: false, error: `Invalid ${fieldLabel}. Please enter a valid calendar date.` };
        }
        year = parsedDate.getFullYear();
        month = parsedDate.getMonth() + 1;
        day = parsedDate.getDate();
      } else {
        // Match YYYY-MM-DD (or YYYY/MM/DD) with optional time
        const ymdMatch = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)?$/);
        // Match DD-MM-YYYY or DD/MM/YYYY with optional time
        const dmyMatch = !ymdMatch
          ? str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)?$/)
          : null;

        if (ymdMatch) {
          year = Number(ymdMatch[1]);
          month = Number(ymdMatch[2]);
          day = Number(ymdMatch[3]);
        } else if (dmyMatch) {
          day = Number(dmyMatch[1]);
          month = Number(dmyMatch[2]);
          year = Number(dmyMatch[3]);
        } else {
          return {
            valid: false,
            isEmpty: false,
            error: `Invalid ${fieldLabel} "${str}". Please enter a valid calendar date.`,
          };
        }
      }
    }

    if (
      !Number.isInteger(year) ||
      !Number.isInteger(month) ||
      !Number.isInteger(day) ||
      year < minYear ||
      year > 9999 ||
      month < 1 ||
      month > 12 ||
      day < 1
    ) {
      return {
        valid: false,
        isEmpty: false,
        error: `Invalid ${fieldLabel} "${rawVal}". Please enter a valid calendar date.`,
      };
    }

    const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const daysInMonths = [31, isLeapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    const maxDays = daysInMonths[month - 1];

    if (day > maxDays) {
      return {
        valid: false,
        isEmpty: false,
        error: `Invalid ${fieldLabel} "${rawVal}". Day ${day} does not exist in month ${month} of ${year}.`,
      };
    }

    const utcCheck = new Date(Date.UTC(year, month - 1, day));
    if (
      isNaN(utcCheck.getTime()) ||
      utcCheck.getUTCFullYear() !== year ||
      utcCheck.getUTCMonth() !== month - 1 ||
      utcCheck.getUTCDate() !== day
    ) {
      return {
        valid: false,
        isEmpty: false,
        error: `Invalid ${fieldLabel} "${rawVal}". Please enter a valid calendar date.`,
      };
    }

    const normalizedYMD = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

    if (!allowFuture) {
      const todayYMD = StudentModel.getLocalTodayDate();
      if (normalizedYMD > todayYMD) {
        return {
          valid: false,
          isEmpty: false,
          error: `${fieldLabel} cannot be in the future.`,
        };
      }
    }

    if (maxDateYMD && normalizedYMD > maxDateYMD) {
      return {
        valid: false,
        isEmpty: false,
        error: `${fieldLabel} cannot be after Admission Date.`,
      };
    }

    return { valid: true, isEmpty: false, value: normalizedYMD };
  }

  static validateRollNumberFormat(rollVal) {
    if (rollVal === undefined || rollVal === null || String(rollVal).trim() === '') {
      return { valid: false, isEmpty: true, error: 'Roll number is required.' };
    }
    const trimmed = String(rollVal).trim();
    if (!/^[1-9]\d{0,19}$/.test(trimmed)) {
      return {
        valid: false,
        isEmpty: false,
        error: 'Roll number must be a positive whole number (e.g. 1, 2, 101).',
      };
    }
    return { valid: true, isEmpty: false, value: trimmed };
  }

  static async checkDuplicateRollNumber(
    schoolId,
    { rollNumber, classId, sectionId = null, academicYear = null, excludeStudentId = null, branchId = null } = {}
  ) {
    if (!rollNumber || !String(rollNumber).trim()) return null;
    const cleanClassId = StudentModel.decodeIdParam(classId);
    if (!cleanClassId) return null;

    const cleanSectionId = StudentModel.decodeIdParam(sectionId);
    const cleanAcademicYear = StudentModel.decodeIdParam(academicYear);
    const cleanRoll = String(rollNumber).trim().replace(/^0+/, '') || String(rollNumber).trim();
    const targetBranchId = await StudentModel.resolveBranchId(schoolId, branchId);

    let query = `
      SELECT id, first_name, last_name, admission_number, roll_number, class, section, academic_year, branch_id
      FROM student_master
      WHERE school_id = ?
        AND class = ?
        AND TRIM(LEADING '0' FROM LOWER(TRIM(roll_number))) = LOWER(?)
        AND status = 1
    `;
    const params = [schoolId, cleanClassId, cleanRoll];

    if (cleanSectionId) {
      query += ` AND section = ?`;
      params.push(cleanSectionId);
    }

    if (cleanAcademicYear) {
      query += ` AND academic_year = ?`;
      params.push(cleanAcademicYear);
    }

    if (targetBranchId) {
      query += ` AND branch_id = ?`;
      params.push(Number(targetBranchId));
    }

    if (excludeStudentId) {
      const cleanExcludeId = StudentModel.decodeIdParam(excludeStudentId);
      if (cleanExcludeId) {
        query += ` AND id != ?`;
        params.push(cleanExcludeId);
      }
    }

    query += ` LIMIT 1`;

    const [rows] = await pool.execute(query, params);
    return rows.length > 0 ? rows[0] : null;
  }

  static async checkDuplicateAdmissionNumber(schoolId, admissionNumber, excludeStudentId = null, branchId = null) {
    if (!admissionNumber || !String(admissionNumber).trim()) return null;
    const cleanNum = String(admissionNumber).trim().toLowerCase();
    const cleanBranchId = DataScope.parseBranchId(branchId);

    let query = `
      SELECT id, first_name, last_name, admission_number, branch_id 
      FROM student_master 
      WHERE school_id = ? 
        AND LOWER(TRIM(admission_number)) = ? 
        AND status = 1
    `;
    const params = [schoolId, cleanNum];

    if (cleanBranchId) {
      query += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }

    if (excludeStudentId) {
      let cleanExcludeId = excludeStudentId;
      if (typeof cleanExcludeId === 'string' && !/^\d+$/.test(cleanExcludeId)) {
        try {
          const decoded = Buffer.from(cleanExcludeId, 'base64').toString('utf-8');
          if (/^\d+$/.test(decoded)) cleanExcludeId = decoded;
        } catch (e) {}
      }
      query += ` AND id != ? AND LOWER(TRIM(admission_number)) != COALESCE((SELECT LOWER(TRIM(sm_ex.admission_number)) FROM student_master sm_ex WHERE sm_ex.id = ? AND sm_ex.school_id = ? LIMIT 1), '')`;
      params.push(cleanExcludeId, cleanExcludeId, schoolId);
    }

    query += ` LIMIT 1`;

    const [rows] = await pool.execute(query, params);
    return rows.length > 0 ? rows[0] : null;
  }

  static async create(data) {
    const branchId = await StudentModel.resolveBranchId(data.school_id, data.branch_id || data.branchId);

    // 0. Validate branch-scoped master references (class, section, house, route, hostel)
    await StudentModel.validateBranchScopedReferences(data.school_id, branchId, data);

    // 1. Validate & Normalize Admission Date
    const admDateCheck = StudentModel.parseAndValidateDate(data.admission_date, {
      fieldLabel: 'Admission Date',
      allowFuture: true,
      minYear: 1900,
    });
    if (!admDateCheck.valid) {
      const err = new Error(admDateCheck.error);
      err.statusCode = 400;
      throw err;
    }
    const normalizedAdmissionDate = admDateCheck.value || StudentModel.getLocalTodayDate();

    // 2. Validate & Normalize Date of Birth
    const dobCheck = StudentModel.parseAndValidateDate(data.date_of_birth, {
      fieldLabel: 'Date of Birth',
      allowFuture: false,
      minYear: 1900,
      maxDateYMD: normalizedAdmissionDate,
    });
    if (!dobCheck.valid) {
      const err = new Error(dobCheck.error);
      err.statusCode = 400;
      throw err;
    }
    const normalizedDob = dobCheck.value || null;

    // 3. Validate Roll Number format & uniqueness if provided
    let normalizedRollNumber = null;
    if (data.roll_number !== undefined && data.roll_number !== null && String(data.roll_number).trim() !== '') {
      const rollCheck = StudentModel.validateRollNumberFormat(data.roll_number);
      if (!rollCheck.valid) {
        const err = new Error(rollCheck.error);
        err.statusCode = 400;
        throw err;
      }
      normalizedRollNumber = rollCheck.value;

      const existingRoll = await StudentModel.checkDuplicateRollNumber(data.school_id, {
        rollNumber: normalizedRollNumber,
        classId: data.class_id || data.class_student || data.class,
        sectionId: data.section_id || data.section_student || data.section,
        academicYear: data.academic_year,
        excludeStudentId: null,
        branchId,
      });
      if (existingRoll) {
        const err = new Error('A student with this roll number already exists in the selected class and section.');
        err.statusCode = 400;
        throw err;
      }
    }

    const cleanEmail =
      data.email_address && String(data.email_address).trim() ? String(data.email_address).trim() : null;
    if (cleanEmail) {
      const existing = await StudentModel.checkDuplicateEmail(data.school_id, cleanEmail, null, branchId);
      if (existing) {
        const err = new Error('A student with this email address already exists.');
        err.statusCode = 400;
        throw err;
      }
    }
    if (data.admission_number && String(data.admission_number).trim()) {
      const existingAdm = await StudentModel.checkDuplicateAdmissionNumber(data.school_id, data.admission_number, null, branchId);
      if (existingAdm) {
        const err = new Error('A student with this admission number already exists.');
        err.statusCode = 400;
        throw err;
      }
    }

    // Validate linked sibling IDs upfront before uploading photo or inserting student_master
    const preSiblingParse = StudentModel.parseSiblingsPayload(data, null);
    if (preSiblingParse.shouldSync && preSiblingParse.desiredLinkedIds.length > 0) {
      await StudentModel.validateLinkedSiblings(data.school_id, branchId, preSiblingParse.desiredLinkedIds);
    }

    // Student password from explicit password or date_of_birth or contact number
    let defaultPlainPassword = null;
    if (data.password && String(data.password).trim()) {
      defaultPlainPassword = String(data.password).trim();
    } else if (normalizedDob) {
      defaultPlainPassword = normalizedDob;
    } else if (data.primary_contact_number && String(data.primary_contact_number).trim()) {
      defaultPlainPassword = String(data.primary_contact_number).trim();
    }
    const studentHashedPassword = defaultPlainPassword ? await hashPassword(defaultPlainPassword) : null;

    const sql = `
      INSERT INTO student_master (
        school_id, branch_id, academic_year, admission_number, student_code, admission_date, roll_number,
        first_name, last_name, class, section, gender, date_of_birth,
        password, primary_contact_number, email_address, blood_group, house, religion, category,
        caste, mother_tongue, language_known, status, picture
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    // Pre-check student seat quota BEFORE uploading profile photo to Backblaze B2 so full-quota requests never orphan B2 files
    const preQuotaCheck = await SubscriptionModel.checkQuota(data.school_id, 'students');
    if (!preQuotaCheck.allowed) {
      const quotaErr = new Error(preQuotaCheck.message);
      quotaErr.statusCode = 403;
      quotaErr.code = 'STUDENT_QUOTA_EXCEEDED';
      quotaErr.quota = preQuotaCheck;
      throw quotaErr;
    }

    const savedStudentPic = data.picture
      ? await saveBase64File(data.picture, 'student/student_pic', 'Profile', {
          schoolId: data.school_id,
          branchId,
        })
      : null;

    let studentId = null;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // Enforce student seat-cap atomically with FOR UPDATE lock on active subscription
      const quotaCheck = await SubscriptionModel.checkQuota(data.school_id, 'students', {
        connection: conn,
        forUpdate: true,
      });
      if (!quotaCheck.allowed) {
        const quotaErr = new Error(quotaCheck.message);
        quotaErr.statusCode = 403;
        quotaErr.code = 'STUDENT_QUOTA_EXCEEDED';
        quotaErr.quota = quotaCheck;
        throw quotaErr;
      }

      const [result] = await withEntityCodeRetry(async () => {
        const studentCode = await generateEntityCode(conn, {
          entityType: 'student',
          sourceId: data.admission_number || null,
          firstName: data.first_name || '',
          lastName: data.last_name || '',
        });
        return conn.execute(sql, [
          data.school_id,
          branchId,
          data.academic_year || null,
          data.admission_number || null,
          studentCode,
          normalizedAdmissionDate,
          normalizedRollNumber,
          data.first_name,
          data.last_name || '',
          data.class_id,
          data.section_id || null,
          data.gender || null,
          normalizedDob,
          studentHashedPassword,
          data.primary_contact_number || null,
          cleanEmail,
          data.blood_group || null,
          data.house || null,
          data.religion || null,
          data.category || null,
          data.caste || null,
          data.mother_tongue || null,
          data.language_known || null,
          Number(data.status) === 2 ? 2 : 1,
          savedStudentPic,
        ]);
      });

      studentId = result.insertId;
      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      if (savedStudentPic) {
        await hardDeleteFile(savedStudentPic, { schoolId: data.school_id }).catch(() => {});
      }
      throw txErr;
    } finally {
      conn.release();
    }

    if (data.transport_required === '1' && data.transport_info && data.transport_info.route) {
      try {
        await pool.execute(
          `INSERT INTO student_transport (school_id, branch_id, student_id, route, vehicle_number, pickup_point, drop_point, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            data.school_id,
            branchId,
            studentId,
            data.transport_info.route || null,
            data.transport_info.vehicle_number || 0,
            data.transport_info.pickup_point || '',
            data.transport_info.drop_point || '',
          ]
        );
      } catch (transportErr) {
        console.error('[StudentModel.create] Error saving student_transport:', transportErr.message);
      }
    }

    if (data.hostel_required === '1' && data.hostel_info && data.hostel_info.hostel_name) {
      try {
        await pool.execute(
          `INSERT INTO student_hostel (school_id, branch_id, student_id, hostel_name, room_number, academic_year, status)
           VALUES (?, ?, ?, ?, ?, ?, 1)`,
          [
            data.school_id,
            branchId,
            studentId,
            data.hostel_info.hostel_name || null,
            data.hostel_info.hostel_room || null,
            data.academic_year || null,
          ]
        );
      } catch (hostelErr) {
        console.error('[StudentModel.create] Error saving student_hostel:', hostelErr.message);
      }
    }

    if (data.medical_history && Array.isArray(data.medical_history) && data.medical_history.length > 0) {
      try {
        for (const med of data.medical_history) {
          let medTime = null;
          if (med.medical_time) {
            const str = String(med.medical_time).trim();
            const dmy = str.match(/^(\d{1,2})-(\d{1,2})-(\d{4})/);
            const ymd = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
            if (dmy) {
              medTime = `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')} 00:00:00`;
            } else if (ymd) {
              medTime = `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')} 00:00:00`;
            }
          }
          await pool.execute(
            `INSERT INTO student_medical_history (school_id, branch_id, student_id, medical_condition, description, medical_time, is_informed, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
            [
              data.school_id,
              branchId,
              studentId,
              med.medical_condition || 1,
              med.description || '',
              medTime,
              med.is_informed ? 1 : 0,
            ]
          );
        }
      } catch (medErr) {
        console.error('[StudentModel.create] Error saving student_medical_history:', medErr.message);
      }
    }

    const prevSchool = data.previous_school_info || data.prev_school_info;
    if (prevSchool && (prevSchool.previous_school_name || prevSchool.school_name)) {
      try {
        await pool.execute(
          `INSERT INTO previous_school_address (school_id, branch_id, student_id, school_name, address1, address2, country, state, city, postal_code)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            data.school_id,
            branchId,
            studentId,
            prevSchool.previous_school_name || prevSchool.school_name || '',
            prevSchool.prev_school_address_1 || prevSchool.address1 || '',
            prevSchool.prev_school_address_2 || prevSchool.address2 || '',
            prevSchool.prev_school_country || prevSchool.country || null,
            prevSchool.prev_school_state || prevSchool.state || null,
            prevSchool.prev_school_city || prevSchool.city || null,
            prevSchool.prev_school_postal_code || prevSchool.postal_code || '',
          ]
        );
      } catch (psErr) {
        console.error('[StudentModel.create] Error saving previous_school_address:', psErr.message);
      }
    }

    // Save student documents
    if (data.documents && Array.isArray(data.documents) && data.documents.length > 0) {
      const newlyUploadedDocPaths = [];
      try {
        for (const doc of data.documents) {
          if (!doc.document_type && !doc.file_name && !doc.attachments && !doc.file_url) continue;
          const rawDoc = doc.attachments || doc.file_url || doc.file_name || '';
          const isBase64Upload = typeof rawDoc === 'string' && rawDoc.startsWith('data:');
          const savedDocPath = await saveBase64File(rawDoc, 'student/attachment', 'Attachment', {
            schoolId: data.school_id,
            branchId,
          });
          if (isBase64Upload && savedDocPath) {
            newlyUploadedDocPaths.push(savedDocPath);
          }
          await pool.execute(
            `INSERT INTO student_document (school_id, branch_id, student_id, document_type, attachments, file_name, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 1, NOW())`,
            [
              data.school_id,
              branchId,
              studentId,
              doc.document_type || 1,
              savedDocPath,
              doc.file_name || null,
            ]
          );
        }
      } catch (docErr) {
        if (docErr.statusCode === 403 || docErr.quota) {
          for (const p of newlyUploadedDocPaths) {
            await hardDeleteFile(p, { schoolId: data.school_id }).catch(() => {});
          }
          throw docErr;
        }
        console.error('[StudentModel.create] Error saving student_document:', docErr.message);
      }
    }

    // Sync parents and guardians
    await StudentModel.syncParents(studentId, data.school_id, { ...data, branch_id: branchId });

    // Sync student addresses
    await StudentModel.syncAddresses(studentId, data.school_id, data, branchId);

    // Sync explicit student siblings (linked same-branch students + manual entries)
    await StudentModel.syncSiblings(studentId, data.school_id, branchId, data);

    // Auto-allocate matching active published fee structures for newly enrolled active students
    if (Number(data.status) !== 2 && data.class_id) {
      try {
        const AdminFeesModel = require('./adminFees.model');
        await AdminFeesModel.autoAllocateStructuresForStudent({
          schoolId: data.school_id,
          branchId,
          studentId,
          classId: data.class_id,
          sectionId: data.section_id || null,
          academicYearId: data.academic_year || null,
        });
      } catch (feeAllocErr) {
        console.warn('[StudentModel.create] Auto fee allocation warning:', feeAllocErr.message);
      }
    }

    return studentId;
  }

  static async update(id, schoolId, data, branchId = null, options = {}) {
    const filterBranchId = DataScope.parseBranchId(branchId);
    const isSuperAdmin = Boolean(options?.isSuperAdmin);
    let targetBranchId = null;
    if (isSuperAdmin && (data.branch_id !== undefined || data.branchId !== undefined)) {
      const parsedTarget = DataScope.parseBranchId(data.branch_id ?? data.branchId);
      if (parsedTarget) {
        targetBranchId = await StudentModel.resolveBranchId(schoolId, parsedTarget);
      }
    }

    let selectSql = 'SELECT branch_id, picture, status, admission_date, academic_year, class, section, admission_number FROM student_master WHERE id = ? AND school_id = ?';
    const selectParams = [id, schoolId];
    if (filterBranchId) {
      selectSql += ' AND branch_id = ?';
      selectParams.push(filterBranchId);
    }
    selectSql += ' LIMIT 1';

    const [stRow] = await pool.query(selectSql, selectParams);
    if (!stRow || stRow.length === 0) {
      return false;
    }

    const existingBranchId = DataScope.parseBranchId(stRow[0].branch_id);
    const oldStudentPic = stRow[0].picture || null;
    const oldStudentStatus = Number(stRow[0].status);
    const existingAdmissionDate = stRow[0].admission_date ? String(stRow[0].admission_date).slice(0, 10) : null;
    const existingAcademicYear = stRow[0].academic_year || null;
    const existingClassId = stRow[0].class || null;
    const existingSectionId = stRow[0].section || null;
    const existingAdmissionNumber = stRow[0].admission_number ? String(stRow[0].admission_number).trim() : null;

    // Lifecycle guard: Archived Promoted (3) and Graduated (5) student records are immutable
    if (oldStudentStatus === 3 || oldStudentStatus === 5) {
      const statusLabel = oldStudentStatus === 5 ? 'Graduated' : 'Promoted';
      const err = new Error(
        `This student record is archived (${statusLabel}) and cannot be edited or re-activated. Please manage their current active session record instead.`
      );
      err.statusCode = 400;
      err.code = 'ARCHIVED_STUDENT_IMMUTABLE';
      throw err;
    }

    const resolvedBranchId =
      targetBranchId ||
      existingBranchId ||
      filterBranchId ||
      (await StudentModel.resolveBranchId(schoolId, null));

    const targetStatus = Number(data.status) === 2 ? 2 : 1;
    // Lifecycle guard: Prevent re-activating an inactive/legacy record if the student is already promoted or active in another session
    if (oldStudentStatus !== 1 && targetStatus === 1) {
      const checkAdmNum = String(existingAdmissionNumber || data.admission_number || '').trim();
      if (checkAdmNum) {
        let activeSibSql = `SELECT id FROM student_master
           WHERE school_id = ? AND id != ? AND status = 1
             AND LOWER(TRIM(admission_number)) = LOWER(TRIM(?))`;
        const activeSibParams = [schoolId, id, checkAdmNum];
        if (resolvedBranchId) {
          activeSibSql += ` AND branch_id = ?`;
          activeSibParams.push(resolvedBranchId);
        }
        activeSibSql += ` LIMIT 1`;
        const [activeSiblingRows] = await pool.query(activeSibSql, activeSibParams);
        if (activeSiblingRows && activeSiblingRows.length > 0) {
          const err = new Error(
            'This student already has an active record in another academic session and cannot be re-activated here.'
          );
          err.statusCode = 400;
          err.code = 'STUDENT_ALREADY_ACTIVE_IN_ANOTHER_SESSION';
          throw err;
        }
      }

      let hasOutgoingSuccessor = false;
      try {
        const [promoOutRows] = await pool.query(
          `SELECT sph.new_student_id
           FROM student_promotion_history sph
           INNER JOIN student_master sm_new ON sm_new.id = sph.new_student_id AND sm_new.school_id = sph.school_id
           WHERE sph.school_id = ? AND sph.student_id = ?
             AND sph.new_student_id IS NOT NULL AND sph.new_student_id != ?
             AND sm_new.status != 4
           LIMIT 1`,
          [schoolId, id, id]
        );
        if (promoOutRows && promoOutRows.length > 0) {
          hasOutgoingSuccessor = true;
        }
      } catch (_) {}

      if (hasOutgoingSuccessor) {
        const err = new Error(
          'This student record has already been promoted to a newer academic session and cannot be re-activated.'
        );
        err.statusCode = 400;
        err.code = 'STUDENT_ALREADY_PROMOTED';
        throw err;
      }
    }

    // Validate branch-scoped master references (class, section, house, route, hostel)
    await StudentModel.validateBranchScopedReferences(schoolId, resolvedBranchId, data);

    // 1. Validate & Normalize Admission Date
    let normalizedAdmissionDate = existingAdmissionDate;
    if (data.admission_date !== undefined && data.admission_date !== null && String(data.admission_date).trim() !== '') {
      const admDateCheck = StudentModel.parseAndValidateDate(data.admission_date, {
        fieldLabel: 'Admission Date',
        allowFuture: true,
        minYear: 1900,
      });
      if (!admDateCheck.valid) {
        const err = new Error(admDateCheck.error);
        err.statusCode = 400;
        throw err;
      }
      normalizedAdmissionDate = admDateCheck.value;
    }

    // 2. Validate & Normalize Date of Birth
    let normalizedDob = null;
    if (data.date_of_birth !== undefined && data.date_of_birth !== null && String(data.date_of_birth).trim() !== '') {
      const dobCheck = StudentModel.parseAndValidateDate(data.date_of_birth, {
        fieldLabel: 'Date of Birth',
        allowFuture: false,
        minYear: 1900,
        maxDateYMD: normalizedAdmissionDate,
      });
      if (!dobCheck.valid) {
        const err = new Error(dobCheck.error);
        err.statusCode = 400;
        throw err;
      }
      normalizedDob = dobCheck.value;
    }

    // 3. Validate Roll Number format & uniqueness if provided
    let normalizedRollNumber = null;
    if (data.roll_number !== undefined && data.roll_number !== null && String(data.roll_number).trim() !== '') {
      const rollCheck = StudentModel.validateRollNumberFormat(data.roll_number);
      if (!rollCheck.valid) {
        const err = new Error(rollCheck.error);
        err.statusCode = 400;
        throw err;
      }
      normalizedRollNumber = rollCheck.value;

      const existingRoll = await StudentModel.checkDuplicateRollNumber(schoolId, {
        rollNumber: normalizedRollNumber,
        classId: data.class_id || data.class_student || data.class,
        sectionId: data.section_id || data.section_student || data.section || existingSectionId,
        academicYear: data.academic_year || existingAcademicYear,
        excludeStudentId: id,
        branchId: resolvedBranchId,
      });
      if (existingRoll) {
        const err = new Error('A student with this roll number already exists in the selected class and section.');
        err.statusCode = 400;
        throw err;
      }
    }

    const cleanEmail =
      data.email_address && String(data.email_address).trim() ? String(data.email_address).trim() : null;
    if (cleanEmail) {
      const existing = await StudentModel.checkDuplicateEmail(schoolId, cleanEmail, id, resolvedBranchId);
      if (existing) {
        const err = new Error('A student with this email address already exists.');
        err.statusCode = 400;
        throw err;
      }
    }
    if (data.admission_number && String(data.admission_number).trim()) {
      const existingAdm = await StudentModel.checkDuplicateAdmissionNumber(schoolId, data.admission_number, id, resolvedBranchId);
      if (existingAdm) {
        const err = new Error('A student with this admission number already exists.');
        err.statusCode = 400;
        throw err;
      }
    }

    // Validate linked sibling IDs upfront before mutating student_master
    const preUpdateSiblingParse = StudentModel.parseSiblingsPayload(data, id);
    if (preUpdateSiblingParse.shouldSync && preUpdateSiblingParse.desiredLinkedIds.length > 0) {
      await StudentModel.validateLinkedSiblings(
        schoolId,
        resolvedBranchId ? Number(resolvedBranchId) : null,
        preUpdateSiblingParse.desiredLinkedIds
      );
    }

    const isNewBase64Pic = typeof data.picture === 'string' && data.picture.startsWith('data:');
    const savedStudentPic =
      data.picture !== undefined
        ? data.picture
          ? await saveBase64File(data.picture, 'student/student_pic', 'Profile', {
              schoolId,
              branchId: resolvedBranchId,
            })
          : null
        : undefined;

    let sql = `
      UPDATE student_master SET
        branch_id = COALESCE(?, branch_id),
        academic_year = COALESCE(?, academic_year),
        admission_number = ?,
        admission_date = COALESCE(?, admission_date),
        roll_number = ?,
        first_name = ?,
        last_name = ?,
        class = ?,
        section = ?,
        gender = ?,
        date_of_birth = ?,
        primary_contact_number = ?,
        email_address = ?,
        blood_group = ?,
        house = ?,
        religion = ?,
        category = ?,
        caste = ?,
        mother_tongue = ?,
        language_known = ?,
        status = ?,
        picture = COALESCE(?, picture)
      WHERE id = ? AND school_id = ?
    `;
    const updateParams = [
      targetBranchId || null,
      data.academic_year || null,
      data.admission_number || null,
      normalizedAdmissionDate || null,
      normalizedRollNumber,
      data.first_name,
      data.last_name || '',
      data.class_id,
      data.section_id || null,
      data.gender || null,
      normalizedDob,
      data.primary_contact_number || null,
      cleanEmail,
      data.blood_group || null,
      data.house || null,
      data.religion || null,
      data.category || null,
      data.caste || null,
      data.mother_tongue || null,
      data.language_known || null,
      targetStatus,
      savedStudentPic !== undefined ? savedStudentPic : null,
      id,
      schoolId,
    ];

    if (filterBranchId) {
      sql += ' AND branch_id = ?';
      updateParams.push(filterBranchId);
    }

    let result;
    if (oldStudentStatus === 4) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const quotaCheck = await SubscriptionModel.checkQuota(schoolId, 'students', {
          connection: conn,
          forUpdate: true,
        });
        if (!quotaCheck.allowed) {
          const quotaErr = new Error(quotaCheck.message);
          quotaErr.statusCode = 403;
          quotaErr.code = 'STUDENT_QUOTA_EXCEEDED';
          quotaErr.quota = quotaCheck;
          throw quotaErr;
        }
        [result] = await conn.execute(sql, updateParams);
        await conn.commit();
      } catch (txErr) {
        await conn.rollback();
        if (isNewBase64Pic && savedStudentPic && savedStudentPic !== oldStudentPic) {
          await hardDeleteFile(savedStudentPic, { schoolId, branchId: resolvedBranchId }).catch(() => {});
        }
        throw txErr;
      } finally {
        conn.release();
      }
    } else {
      [result] = await pool.execute(sql, updateParams);
    }

    if (!result || result.affectedRows === 0) {
      if (isNewBase64Pic && savedStudentPic && savedStudentPic !== oldStudentPic) {
        await hardDeleteFile(savedStudentPic, { schoolId, branchId: resolvedBranchId }).catch(() => {});
      }
      return false;
    }

    const oldBranchForDelete = existingBranchId || filterBranchId || null;
    if (savedStudentPic && oldStudentPic && oldStudentPic !== savedStudentPic) {
      await hardDeleteFile(oldStudentPic, { schoolId, branchId: oldBranchForDelete });
    }

    const studentBranchId = resolvedBranchId;

    // Handle Transport update
    if (data.transport_required === '1' && data.transport_info && data.transport_info.route) {
      try {
        const [existingTransport] = await pool.execute(
          `SELECT id FROM student_transport WHERE student_id = ? AND school_id = ?`,
          [id, schoolId]
        );
        if (existingTransport.length > 0) {
          await pool.execute(
            `UPDATE student_transport SET branch_id = COALESCE(?, branch_id), route = ?, pickup_point = ?, drop_point = ?, status = 1 WHERE id = ? AND school_id = ?`,
            [studentBranchId, data.transport_info.route, data.transport_info.pickup_point || '', data.transport_info.drop_point || '', existingTransport[0].id, schoolId]
          );
        } else {
          await pool.execute(
            `INSERT INTO student_transport (school_id, branch_id, student_id, route, vehicle_number, pickup_point, drop_point, status) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
            [schoolId, studentBranchId, id, data.transport_info.route, 0, data.transport_info.pickup_point || '', data.transport_info.drop_point || '']
          );
        }
      } catch (transportErr) {
        console.error('[StudentModel.update] Error updating student_transport:', transportErr.message);
      }
    } else if (data.transport_required === '0') {
      try {
        await pool.execute(
          `UPDATE student_transport SET status = 4 WHERE student_id = ? AND school_id = ?`,
          [id, schoolId]
        );
      } catch (transportErr) {
        // ignore
      }
    }

    // Handle Hostel update
    if (data.hostel_required === '1' && data.hostel_info && data.hostel_info.hostel_name) {
      try {
        const [existingHostel] = await pool.execute(
          `SELECT id FROM student_hostel WHERE student_id = ? AND school_id = ?`,
          [id, schoolId]
        );
        if (existingHostel.length > 0) {
          await pool.execute(
            `UPDATE student_hostel SET hostel_name = ?, room_number = ?, status = 1 WHERE id = ?`,
            [data.hostel_info.hostel_name, data.hostel_info.hostel_room || null, existingHostel[0].id]
          );
        } else {
          await pool.execute(
            `INSERT INTO student_hostel (school_id, branch_id, student_id, hostel_name, room_number, academic_year, status) VALUES (?, ?, ?, ?, ?, ?, 1)`,
            [schoolId, studentBranchId, id, data.hostel_info.hostel_name, data.hostel_info.hostel_room || null, data.academic_year || null]
          );
        }
      } catch (hostelErr) {
        console.error('[StudentModel.update] Error updating student_hostel:', hostelErr.message);
      }
    } else if (data.hostel_required === '0') {
      try {
        await pool.execute(
          `UPDATE student_hostel SET status = 4 WHERE student_id = ? AND school_id = ?`,
          [id, schoolId]
        );
      } catch (hostelErr) {
        // ignore
      }
    }
    // Handle Medical History update
    if (data.medical_history && Array.isArray(data.medical_history)) {
      try {
        await pool.execute(`DELETE FROM student_medical_history WHERE student_id = ? AND school_id = ?`, [id, schoolId]);
        for (const med of data.medical_history) {
          let medTime = null;
          if (med.medical_time) {
            const str = String(med.medical_time).trim();
            const dmy = str.match(/^(\d{1,2})-(\d{1,2})-(\d{4})/);
            const ymd = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
            if (dmy) {
              medTime = `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')} 00:00:00`;
            } else if (ymd) {
              medTime = `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')} 00:00:00`;
            }
          }
          await pool.execute(
            `INSERT INTO student_medical_history (school_id, branch_id, student_id, medical_condition, description, medical_time, is_informed, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
            [
              schoolId,
              studentBranchId,
              id,
              med.medical_condition || 1,
              med.description || '',
              medTime,
              med.is_informed ? 1 : 0,
            ]
          );
        }
      } catch (medErr) {
        console.error('[StudentModel.update] Error updating student_medical_history:', medErr.message);
      }
    }

    // Handle Previous School update
    const prevSchool = data.previous_school_info || data.prev_school_info;
    if (prevSchool) {
      try {
        const [existingPs] = await pool.execute(
          `SELECT id FROM previous_school_address WHERE student_id = ? AND school_id = ?`,
          [id, schoolId]
        );
        if (existingPs.length > 0) {
          await pool.execute(
            `UPDATE previous_school_address SET
              school_name = ?,
              address1 = ?,
              address2 = ?,
              country = ?,
              state = ?,
              city = ?,
              postal_code = ?
             WHERE id = ?`,
            [
              prevSchool.previous_school_name || prevSchool.school_name || '',
              prevSchool.prev_school_address_1 || prevSchool.address1 || '',
              prevSchool.prev_school_address_2 || prevSchool.address2 || '',
              prevSchool.prev_school_country || prevSchool.country || null,
              prevSchool.prev_school_state || prevSchool.state || null,
              prevSchool.prev_school_city || prevSchool.city || null,
              prevSchool.prev_school_postal_code || prevSchool.postal_code || '',
              existingPs[0].id,
            ]
          );
        } else if (prevSchool.previous_school_name || prevSchool.school_name) {
          await pool.execute(
            `INSERT INTO previous_school_address (school_id, branch_id, student_id, school_name, address1, address2, country, state, city, postal_code)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              schoolId,
              studentBranchId,
              id,
              prevSchool.previous_school_name || prevSchool.school_name || '',
              prevSchool.prev_school_address_1 || prevSchool.address1 || '',
              prevSchool.prev_school_address_2 || prevSchool.address2 || '',
              prevSchool.prev_school_country || prevSchool.country || null,
              prevSchool.prev_school_state || prevSchool.state || null,
              prevSchool.prev_school_city || prevSchool.city || null,
              prevSchool.prev_school_postal_code || prevSchool.postal_code || '',
            ]
          );
        }
      } catch (psErr) {
        console.error('[StudentModel.update] Error updating previous_school_address:', psErr.message);
      }
    }

    // Update student documents if provided (upload all new B2 files BEFORE deleting existing DB rows)
    if (data.documents && Array.isArray(data.documents)) {
      const newlyUploadedDocPaths = [];
      try {
        const [oldDocRows] = await pool.execute(
          `SELECT attachments FROM student_document WHERE student_id = ? AND school_id = ?`,
          [id, schoolId]
        );
        const oldDocPaths = (oldDocRows || []).map((r) => (r.attachments || '').trim()).filter(Boolean);
        const keptDocPaths = new Set();
        const preparedDocs = [];

        for (const doc of data.documents) {
          if (!doc.document_type && !doc.file_name && !doc.attachments && !doc.file_url) continue;
          const rawDoc = doc.attachments || doc.file_url || doc.file_name || '';
          const isBase64Upload = typeof rawDoc === 'string' && rawDoc.startsWith('data:');
          const savedDocPath = await saveBase64File(rawDoc, 'student/attachment', 'Attachment', {
            schoolId,
            branchId: studentBranchId,
          });
          if (isBase64Upload && savedDocPath) {
            newlyUploadedDocPaths.push(savedDocPath);
          }
          if (savedDocPath) keptDocPaths.add(savedDocPath.trim());
          preparedDocs.push({
            document_type: doc.document_type || 1,
            attachments: savedDocPath,
            file_name: doc.file_name || null,
          });
        }

        const docConn = await pool.getConnection();
        try {
          await docConn.beginTransaction();
          await docConn.execute(
            `DELETE FROM student_document WHERE student_id = ? AND school_id = ?`,
            [id, schoolId]
          );
          for (const pDoc of preparedDocs) {
            await docConn.execute(
              `INSERT INTO student_document (school_id, branch_id, student_id, document_type, attachments, file_name, status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, 1, NOW())`,
              [
                schoolId,
                studentBranchId,
                id,
                pDoc.document_type,
                pDoc.attachments,
                pDoc.file_name,
              ]
            );
          }
          await docConn.commit();
        } catch (dbErr) {
          await docConn.rollback();
          throw dbErr;
        } finally {
          docConn.release();
        }

        for (const oldPath of oldDocPaths) {
          if (!keptDocPaths.has(oldPath)) {
            await hardDeleteFile(oldPath, { schoolId, branchId: oldBranchForDelete });
          }
        }
      } catch (docErr) {
        for (const p of newlyUploadedDocPaths) {
          await hardDeleteFile(p, { schoolId, branchId: studentBranchId }).catch(() => {});
        }
        if (docErr.statusCode === 403 || docErr.quota) {
          throw docErr;
        }
        console.error('[StudentModel.update] Error updating student_document:', docErr.message);
      }
    }

    // Update parents and guardians
    await StudentModel.syncParents(id, schoolId, { ...data, branch_id: studentBranchId });

    // Update student addresses
    await StudentModel.syncAddresses(id, schoolId, data, studentBranchId);

    // Update explicit student siblings (linked same-branch students + manual entries)
    await StudentModel.syncSiblings(id, schoolId, studentBranchId, data);

    // Auto-allocate matching active published fee structures when class, section, academic year, or active status changes
    const enrollmentChanged =
      String(existingClassId || '') !== String(data.class_id || '') ||
      String(existingSectionId || '') !== String(data.section_id || '') ||
      String(existingAcademicYear || '') !== String(data.academic_year || '') ||
      oldStudentStatus !== 1;
    if (targetStatus === 1 && data.class_id && enrollmentChanged) {
      try {
        const AdminFeesModel = require('./adminFees.model');
        await AdminFeesModel.autoAllocateStructuresForStudent({
          schoolId,
          branchId: studentBranchId,
          studentId: id,
          classId: data.class_id,
          sectionId: data.section_id || null,
          academicYearId: data.academic_year || null,
        });
      } catch (feeAllocErr) {
        console.warn('[StudentModel.update] Auto fee allocation warning:', feeAllocErr.message);
      }
    }

    return true;
  }

  static async syncParents(studentId, schoolId, data) {
    try {
      let fatherId = null;
      let motherId = null;
      let guardianId = null;

      let studentBranchId = data.branch_id || data.branchId || null;
      if (!studentBranchId) {
        try {
          const [stRow] = await pool.query('SELECT branch_id FROM student_master WHERE id = ? LIMIT 1', [studentId]);
          if (stRow.length && stRow[0].branch_id) studentBranchId = stRow[0].branch_id;
        } catch (e) {}
      }

      const ParentModel = require('./parent.model');

      // Check existing student_to_parent record and ignore any soft-deleted (status = 4) parent_info references
      const [stpRows] = await pool.execute(
        `SELECT stp.id, stp.status,
                pf.id AS active_father_id,
                pm.id AS active_mother_id,
                pg.id AS active_guardian_id
         FROM student_to_parent stp
         LEFT JOIN parent_info pf ON pf.id = stp.father_id AND pf.status != 4
         LEFT JOIN parent_info pm ON pm.id = stp.mother_id AND pm.status != 4
         LEFT JOIN parent_info pg ON pg.id = stp.guardian_id AND pg.status != 4
         WHERE stp.student_id = ? AND stp.school_id = ?
         ORDER BY (stp.status != 4) DESC, stp.id DESC
         LIMIT 1`,
        [studentId, schoolId]
      );
      const rawStp = stpRows[0] || null;
      const existingStp = rawStp
        ? {
            id: rawStp.id,
            status: rawStp.status,
            father_id: rawStp.active_father_id || null,
            mother_id: rawStp.active_mother_id || null,
            guardian_id: rawStp.active_guardian_id || null,
          }
        : null;

      const normalizedBranchId = studentBranchId ? Number(studentBranchId) : null;

      /**
       * Sync one parent role (1=Father, 2=Mother, 3=Other Guardian) inside `parent_info`
       * scoped strictly per (school_id, branch_id, parent_type) and linked to global `parent_master`
       * with password = NULL on creation (never storing phone as default password).
       */
      const syncSingleParent = async ({
        existingLinkedId,
        explicitId,
        parentType,
        relationLabel,
        firstName,
        lastName,
        phone,
        email,
        occupation,
        picturePath,
        country,
        state,
        city,
        postalCode,
        address1,
        address2,
      }) => {
        const cleanEmail = ParentModel.normalizeEmail(email);
        const cleanPhone = phone && String(phone).trim() ? String(phone).trim() : null;

        if (existingLinkedId) {
          let curSql = `SELECT p.id, p.parent_id, pm.email AS email, p.picture
             FROM parent_info p
             LEFT JOIN parent_master pm ON p.parent_id = pm.id
             WHERE p.id = ? AND p.school_id = ?`;
          const curParams = [existingLinkedId, schoolId];
          if (normalizedBranchId) {
            curSql += ` AND p.branch_id = ?`;
            curParams.push(normalizedBranchId);
          }
          curSql += ` LIMIT 1`;
          const [curRows] = await pool.query(curSql, curParams);
          if (!curRows || curRows.length === 0) {
            return null;
          }
          const cur = curRows[0];
          const oldPic = cur?.picture || null;
          const curEmail = ParentModel.normalizeEmail(cur?.email);
          const oldParentAccountId = cur?.parent_id ? Number(cur.parent_id) : null;
          let nextParentAccountId = oldParentAccountId;
          if (cleanEmail !== curEmail || (cleanEmail && !nextParentAccountId)) {
            nextParentAccountId = await ParentModel.resolveOrCreateGlobalCredential({ email: cleanEmail });
          }

          let updateSql = `UPDATE parent_info SET parent_id = ?, first_name = ?, last_name = ?, phone = ?, occupation = ?, relation = ?, country = ?, state = ?, city = ?, postal_code = ?, address1 = ?, address2 = ?`;
          const params = [
            nextParentAccountId,
            firstName,
            lastName,
            cleanPhone,
            occupation,
            relationLabel,
            country || null,
            state || null,
            city || null,
            postalCode || null,
            address1 || null,
            address2 || null,
          ];
          if (picturePath) {
            updateSql += `, picture = ?`;
            params.push(picturePath);
          }
          updateSql += ` WHERE id = ? AND school_id = ?`;
          params.push(existingLinkedId, schoolId);
          if (normalizedBranchId) {
            updateSql += ` AND branch_id = ?`;
            params.push(normalizedBranchId);
          }
          await pool.execute(updateSql, params);
          if (picturePath && oldPic && oldPic !== picturePath) {
            await hardDeleteFile(oldPic, { schoolId, branchId: normalizedBranchId });
          }
          if (oldParentAccountId && oldParentAccountId !== nextParentAccountId) {
            await ParentModel.cleanupOrphanedCredential(oldParentAccountId).catch(() => {});
          }
          return existingLinkedId;
        }

        // Reuse an existing parent_info row ONLY when explicitly selected (e.g. "Select Existing Parent" for siblings).
        // Never auto-match by phone or email so new parents never silently overwrite another family's parent_info row.
        if (explicitId) {
          let expSql = `SELECT p.id, p.parent_id, pm.email AS email
             FROM parent_info p
             LEFT JOIN parent_master pm ON p.parent_id = pm.id
             WHERE p.id = ? AND p.school_id = ? AND p.status != 4`;
          const expParams = [explicitId, schoolId];
          if (normalizedBranchId) {
            expSql += ` AND p.branch_id = ?`;
            expParams.push(normalizedBranchId);
          }
          expSql += ` LIMIT 1`;
          const [curRows] = await pool.query(expSql, expParams);
          if (!curRows || curRows.length === 0) {
            const err = new Error('Selected parent does not belong to this student\'s branch.');
            err.statusCode = 400;
            throw err;
          }
          const cur = curRows[0];
          const effectiveEmail = cleanEmail || ParentModel.normalizeEmail(cur?.email);
          const oldParentAccountId = cur?.parent_id ? Number(cur.parent_id) : null;
          let nextParentAccountId = oldParentAccountId;
          if (effectiveEmail && (effectiveEmail !== ParentModel.normalizeEmail(cur?.email) || !nextParentAccountId)) {
            nextParentAccountId = await ParentModel.resolveOrCreateGlobalCredential({ email: effectiveEmail });
          }

          let updateSql = `UPDATE parent_info SET
            parent_id = COALESCE(?, parent_id),
            first_name = COALESCE(NULLIF(?, ''), first_name),
            last_name = COALESCE(NULLIF(?, ''), last_name),
            phone = COALESCE(NULLIF(?, ''), phone),
            occupation = COALESCE(NULLIF(?, ''), occupation),
            relation = COALESCE(NULLIF(?, ''), relation),
            country = COALESCE(?, country),
            state = COALESCE(?, state),
            city = COALESCE(?, city),
            postal_code = COALESCE(NULLIF(?, ''), postal_code),
            address1 = COALESCE(NULLIF(?, ''), address1),
            address2 = COALESCE(NULLIF(?, ''), address2)`;
          const params = [
            nextParentAccountId,
            firstName || '',
            lastName || '',
            cleanPhone || '',
            occupation || '',
            relationLabel || '',
            country || null,
            state || null,
            city || null,
            postalCode || '',
            address1 || '',
            address2 || '',
          ];
          if (picturePath) {
            updateSql += `, picture = ?`;
            params.push(picturePath);
          }
          updateSql += ` WHERE id = ? AND school_id = ?`;
          params.push(explicitId, schoolId);
          if (normalizedBranchId) {
            updateSql += ` AND branch_id = ?`;
            params.push(normalizedBranchId);
          }
          await pool.execute(updateSql, params);
          if (oldParentAccountId && nextParentAccountId && oldParentAccountId !== nextParentAccountId) {
            await ParentModel.cleanupOrphanedCredential(oldParentAccountId).catch(() => {});
          }
          return explicitId;
        }

        // Check ONLY email in parent_master (reuse existing id or create new),
        // then ALWAYS insert a brand-new parent_info row linked to parent_master.id
        const parentAccountId = await ParentModel.resolveOrCreateGlobalCredential({ email: cleanEmail });
        const [insRes] = await pool.execute(
          `INSERT INTO parent_info (
             parent_id, school_id, branch_id, first_name, last_name, phone,
             occupation, relation, parent_type, picture,
             country, state, city, postal_code, address1, address2,
             status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW())`,
          [
            parentAccountId,
            schoolId,
            normalizedBranchId,
            firstName,
            lastName,
            cleanPhone,
            occupation,
            relationLabel,
            parentType,
            picturePath,
            country || null,
            state || null,
            city || null,
            postalCode || null,
            address1 || null,
            address2 || null,
          ]
        );
        return insRes.insertId;
      };

      // 1. Father
      const fInfo = data.father_info || {};
      const fFirst = fInfo.father_first_name || data.father_first_name || (data.father_name ? data.father_name.split(' ')[0] : '');
      const fLast = fInfo.father_last_name || data.father_last_name || (data.father_name ? data.father_name.split(' ').slice(1).join(' ') : '');
      const fPhone = fInfo.father_phone || data.father_phone || null;
      const fEmail = fInfo.father_email || data.father_email || null;
      const fOcc = fInfo.father_occupation || data.father_occupation || null;
      const fPic = fInfo.father_picture || data.father_picture || null;
      const fatherPic = fPic
        ? await saveBase64File(fPic, 'parent/profile', 'Parent-Profile', {
            schoolId,
            branchId: normalizedBranchId,
          })
        : null;

      if (fFirst || fPhone || fEmail) {
        fatherId = await syncSingleParent({
          existingLinkedId: existingStp?.father_id || null,
          explicitId: fInfo.father_id || data.father_id || null,
          parentType: 1,
          relationLabel: 'Father',
          firstName: fFirst,
          lastName: fLast,
          phone: fPhone,
          email: fEmail,
          occupation: fOcc,
          picturePath: fatherPic,
          country: fInfo.father_country || data.father_country || null,
          state: fInfo.father_state || data.father_state || null,
          city: fInfo.father_city || data.father_city || null,
          postalCode: fInfo.father_postal_code || data.father_postal_code || '',
          address1: fInfo.father_address_1 || data.father_address_1 || '',
          address2: fInfo.father_address_2 || data.father_address_2 || '',
        });
      } else if (existingStp) {
        fatherId = existingStp.father_id;
      }

      // 2. Mother
      const mInfo = data.mother_info || {};
      const mFirst = mInfo.mother_first_name || data.mother_first_name || (data.mother_name ? data.mother_name.split(' ')[0] : '');
      const mLast = mInfo.mother_last_name || data.mother_last_name || (data.mother_name ? data.mother_name.split(' ').slice(1).join(' ') : '');
      const mPhone = mInfo.mother_phone || data.mother_phone || null;
      const mEmail = mInfo.mother_email || data.mother_email || null;
      const mOcc = mInfo.mother_occupation || data.mother_occupation || null;
      const mPic = mInfo.mother_picture || data.mother_picture || null;
      const motherPic = mPic
        ? await saveBase64File(mPic, 'parent/profile', 'Parent-Profile', {
            schoolId,
            branchId: normalizedBranchId,
          })
        : null;

      if (mFirst || mPhone || mEmail) {
        motherId = await syncSingleParent({
          existingLinkedId: existingStp?.mother_id || null,
          explicitId: mInfo.mother_id || data.mother_id || null,
          parentType: 2,
          relationLabel: 'Mother',
          firstName: mFirst,
          lastName: mLast,
          phone: mPhone,
          email: mEmail,
          occupation: mOcc,
          picturePath: motherPic,
          country: mInfo.mother_country || data.mother_country || null,
          state: mInfo.mother_state || data.mother_state || null,
          city: mInfo.mother_city || data.mother_city || null,
          postalCode: mInfo.mother_postal_code || data.mother_postal_code || '',
          address1: mInfo.mother_address_1 || data.mother_address_1 || '',
          address2: mInfo.mother_address_2 || data.mother_address_2 || '',
        });
      } else if (existingStp) {
        motherId = existingStp.mother_id;
      }

      // 3. Guardian
      const gRel = String(data.guardian_relation || '1');
      if (gRel === '1') {
        guardianId = fatherId;
      } else if (gRel === '2') {
        guardianId = motherId;
      } else if (gRel === '3') {
        const ogInfo = data.other_guardian_info || {};
        const gFirst = ogInfo.first_name || ogInfo.guardian_first_name || '';
        const gLast = ogInfo.last_name || ogInfo.guardian_last_name || '';
        const gPhone = ogInfo.phone || ogInfo.guardian_phone || null;
        const gEmail = ogInfo.email || ogInfo.guardian_email || null;
        const gOcc = ogInfo.occupation || ogInfo.guardian_occupation || null;
        const gRelation = ogInfo.relation || ogInfo.guardian_relation || 'Guardian';
        const gPicRaw = ogInfo.picture || ogInfo.guardian_picture || data.other_guardian_picture || null;
        const guardianPic = gPicRaw
          ? await saveBase64File(gPicRaw, 'parent/profile', 'Parent-Profile', {
              schoolId,
              branchId: normalizedBranchId,
            })
          : null;

        const existingOtherGuardianId =
          existingStp &&
          existingStp.guardian_id &&
          existingStp.guardian_id !== existingStp.father_id &&
          existingStp.guardian_id !== existingStp.mother_id
            ? existingStp.guardian_id
            : null;

        if (existingOtherGuardianId || gFirst || gPhone || gEmail) {
          guardianId = await syncSingleParent({
            existingLinkedId: existingOtherGuardianId,
            explicitId: null,
            parentType: 3,
            relationLabel: gRelation,
            firstName: gFirst,
            lastName: gLast,
            phone: gPhone,
            email: gEmail,
            occupation: gOcc,
            picturePath: guardianPic,
            country: ogInfo.country || ogInfo.guardian_country || null,
            state: ogInfo.state || ogInfo.guardian_state || null,
            city: ogInfo.city || ogInfo.guardian_city || null,
            postalCode: ogInfo.postal_code || ogInfo.guardian_postal_code || '',
            address1: ogInfo.address_1 || ogInfo.guardian_address_1 || '',
            address2: ogInfo.address_2 || ogInfo.guardian_address_2 || '',
          });
        }
      }

      if (!guardianId) guardianId = fatherId || motherId || null;

      // 4. Upsert student_to_parent
      if (fatherId || motherId || guardianId) {
        if (existingStp) {
          await pool.execute(
            `UPDATE student_to_parent SET father_id = ?, mother_id = ?, guardian_id = ?, branch_id = COALESCE(branch_id, ?), status = 1 WHERE id = ?`,
            [fatherId, motherId, guardianId, studentBranchId ? Number(studentBranchId) : null, existingStp.id]
          );
        } else {
          await pool.execute(
            `INSERT INTO student_to_parent (school_id, branch_id, student_id, father_id, mother_id, guardian_id, status)
             VALUES (?, ?, ?, ?, ?, ?, 1)`,
            [schoolId, studentBranchId ? Number(studentBranchId) : null, studentId, fatherId, motherId, guardianId]
          );
        }
      } else if (existingStp) {
        await pool.execute(
          `UPDATE student_to_parent SET father_id = NULL, mother_id = NULL, guardian_id = NULL, status = 4 WHERE id = ?`,
          [existingStp.id]
        );
      }
    } catch (parentErr) {
      if (parentErr && parentErr.statusCode) {
        throw parentErr;
      }
      console.error('[StudentModel.syncParents] Error syncing parent records:', parentErr.message);
    }
  }

  static async syncAddresses(studentId, schoolId, data, branchId = null) {
    try {
      let studentBranchId = branchId || data.branch_id || data.branchId || null;
      if (!studentBranchId) {
        try {
          const [stRow] = await pool.query('SELECT branch_id FROM student_master WHERE id = ? LIMIT 1', [studentId]);
          if (stRow.length && stRow[0].branch_id) studentBranchId = stRow[0].branch_id;
        } catch (e) {}
      }

      const cAddr = data.current_address || {};
      const samePerm = (data.same_permanent === true || data.same_permanent === 1 || data.same_permanent === '1') ? 1 : 0;
      const pAddr = samePerm ? cAddr : (data.permanent_address || {});

      const cCountry = cAddr.current_country || cAddr.country || null;
      const cState = cAddr.current_state || cAddr.state || null;
      const cCity = cAddr.current_city || cAddr.city || null;
      const cPostal = cAddr.current_postal_code || cAddr.postal_code || '';
      const cAddr1 = cAddr.current_address_1 || cAddr.address1 || '';
      const cAddr2 = cAddr.current_address_2 || cAddr.address2 || '';

      const pCountry = pAddr.permanent_country || pAddr.country || cCountry;
      const pState = pAddr.permanent_state || pAddr.state || cState;
      const pCity = pAddr.permanent_city || pAddr.city || cCity;
      const pPostal = pAddr.permanent_postal_code || pAddr.postal_code || cPostal;
      const pAddr1 = pAddr.permanent_address_1 || pAddr.address1 || cAddr1;
      const pAddr2 = pAddr.permanent_address_2 || pAddr.address2 || cAddr2;

      // Delete existing student addresses
      await pool.execute(
        `DELETE FROM student_address WHERE student_id = ? AND school_id = ?`,
        [studentId, schoolId]
      );

      // Insert Current Address (address_type = 1)
      if (cCountry || cState || cCity || cAddr1 || cPostal) {
        await pool.execute(
          `INSERT INTO student_address (school_id, branch_id, student_id, address_type, same_permanent, country, state, city, postal_code, address1, address2, created_at)
           VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, NOW())`,
          [schoolId, studentBranchId ? Number(studentBranchId) : null, studentId, samePerm, cCountry, cState, cCity, cPostal, cAddr1, cAddr2]
        );
      }

      // Insert Permanent Address (address_type = 2)
      if (pCountry || pState || pCity || pAddr1 || pPostal) {
        await pool.execute(
          `INSERT INTO student_address (school_id, branch_id, student_id, address_type, same_permanent, country, state, city, postal_code, address1, address2, created_at)
           VALUES (?, ?, ?, 2, ?, ?, ?, ?, ?, ?, ?, NOW())`,
          [schoolId, studentBranchId ? Number(studentBranchId) : null, studentId, samePerm, pCountry, pState, pCity, pPostal, pAddr1, pAddr2]
        );
      }
    } catch (addrErr) {
      console.error('[StudentModel.syncAddresses] Error saving student_address:', addrErr.message);
    }
  }

  static parseSiblingsPayload(data = {}, selfStudentId = null) {
    const shouldSync =
      data.has_sibling !== undefined ||
      data.has_siblings !== undefined ||
      Array.isArray(data.siblings);

    if (!shouldSync) {
      return { shouldSync: false, hasSiblingFlag: false, desiredLinkedIds: [], desiredManualRows: [] };
    }

    const rawFlag = data.has_sibling !== undefined ? data.has_sibling : data.has_siblings;
    let hasSiblingFlag;
    if (rawFlag !== undefined && rawFlag !== null && String(rawFlag).trim() !== '') {
      hasSiblingFlag = String(rawFlag) === '1' || rawFlag === 1 || rawFlag === true;
    } else {
      hasSiblingFlag = Array.isArray(data.siblings) && data.siblings.length > 0;
    }

    if (!hasSiblingFlag || !Array.isArray(data.siblings)) {
      return { shouldSync: true, hasSiblingFlag: false, desiredLinkedIds: [], desiredManualRows: [] };
    }

    const selfNum = selfStudentId ? Number(selfStudentId) : null;
    const linkedSet = new Set();
    const manualRows = [];

    for (const item of data.siblings) {
      if (!item || typeof item !== 'object') continue;
      const rawLinkedId = item.sibling_student_id ?? (item.is_linked ? item.id : null);
      const parsedLinkedId = rawLinkedId !== null && rawLinkedId !== undefined && String(rawLinkedId).trim() !== ''
        ? Number(rawLinkedId)
        : null;

      if (parsedLinkedId && Number.isInteger(parsedLinkedId) && parsedLinkedId > 0) {
        if (!selfNum || parsedLinkedId !== selfNum) {
          linkedSet.add(parsedLinkedId);
        }
      } else {
        const cleanName = String(item.student_name ?? item.full_name ?? item.name ?? '').trim();
        if (!cleanName) continue;
        const rawClassId = item.class_id ?? item.class ?? null;
        const rawSectionId = item.section_id ?? item.section ?? null;
        const cleanRoll = item.roll_number !== undefined && item.roll_number !== null && String(item.roll_number).trim() !== ''
          ? String(item.roll_number).trim().slice(0, 50)
          : null;
        manualRows.push({
          student_name: cleanName.slice(0, 255),
          class_id: rawClassId && Number(rawClassId) > 0 ? Number(rawClassId) : null,
          section_id: rawSectionId && Number(rawSectionId) > 0 ? Number(rawSectionId) : null,
          roll_number: cleanRoll,
        });
      }
    }

    return {
      shouldSync: true,
      hasSiblingFlag: linkedSet.size > 0 || manualRows.length > 0,
      desiredLinkedIds: Array.from(linkedSet),
      desiredManualRows: manualRows,
    };
  }

  static async validateLinkedSiblings(schoolId, branchId, linkedIds = []) {
    if (!Array.isArray(linkedIds) || linkedIds.length === 0) return;

    const normalizedBranchId = branchId !== null && branchId !== undefined && String(branchId).trim() !== ''
      ? Number(branchId)
      : null;

    const placeholders = linkedIds.map(() => '?').join(',');
    const [rows] = await pool.query(
      `SELECT id
       FROM student_master
       WHERE school_id = ?
         AND status = 1
         AND id IN (${placeholders})
         AND ((? IS NULL AND branch_id IS NULL) OR (? IS NOT NULL AND branch_id = ?))`,
      [schoolId, ...linkedIds, normalizedBranchId, normalizedBranchId, normalizedBranchId]
    );

    if (!rows || rows.length !== linkedIds.length) {
      const err = new Error('Selected sibling must be an active student in the same branch.');
      err.statusCode = 400;
      err.code = 'INVALID_SIBLING_LINK';
      throw err;
    }
  }

  static async recomputeHasSiblings(schoolId, studentIds = [], conn = pool) {
    const uniqueIds = Array.from(
      new Set(
        (studentIds || [])
          .map((v) => Number(v))
          .filter((v) => Number.isInteger(v) && v > 0)
      )
    );
    if (uniqueIds.length === 0) return;

    const placeholders = uniqueIds.map(() => '?').join(',');
    await conn.query(
      `UPDATE student_master sm
       SET sm.has_siblings = CASE
         WHEN EXISTS (
           SELECT 1
           FROM student_siblings ss
           WHERE ss.school_id = sm.school_id
             AND ss.status = 1
             AND (ss.student_id = sm.id OR ss.sibling_student_id = sm.id)
         ) THEN 1 ELSE 0
       END
       WHERE sm.school_id = ? AND sm.id IN (${placeholders})`,
      [schoolId, ...uniqueIds]
    );
  }

  static async searchSiblingCandidates(schoolId, { search = '', branchId = null, excludeStudentId = null, limit = 15 } = {}) {
    const resolvedBranch = await StudentModel.resolveBranchId(schoolId, branchId);
    const normalizedBranchId = resolvedBranch ? Number(resolvedBranch) : null;

    let sql = `
      SELECT
        s.id,
        s.admission_number,
        s.student_code,
        s.roll_number,
        s.first_name,
        s.last_name,
        TRIM(CONCAT(IFNULL(s.first_name, ''), ' ', IFNULL(s.last_name, ''))) AS full_name,
        s.picture,
        s.class AS class_id,
        cm.class_name,
        s.section AS section_id,
        sec.section_name,
        s.branch_id,
        aym.academic_year AS academic_year_name
      FROM student_master s
      LEFT JOIN class_master cm ON s.class = cm.id
      LEFT JOIN section_master sec ON s.section = sec.id
      LEFT JOIN academic_year_master aym ON (s.academic_year = aym.id OR s.academic_year = aym.academic_year)
      WHERE s.school_id = ?
        AND s.status = 1
    `;
    const params = [schoolId];

    if (normalizedBranchId) {
      sql += ` AND s.branch_id = ?`;
      params.push(normalizedBranchId);
    } else {
      sql += ` AND s.branch_id IS NULL`;
    }

    if (excludeStudentId && Number(excludeStudentId) > 0) {
      sql += ` AND s.id != ?`;
      params.push(Number(excludeStudentId));
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const like = `%${cleanSearch}%`;
      sql += ` AND (
        s.first_name LIKE ?
        OR s.last_name LIKE ?
        OR CONCAT_WS(' ', s.first_name, s.last_name) LIKE ?
        OR s.admission_number LIKE ?
        OR s.roll_number LIKE ?
        OR s.student_code LIKE ?
      )`;
      params.push(like, like, like, like, like, like);
    }

    sql += ` ORDER BY s.first_name ASC, s.last_name ASC, s.id DESC LIMIT ?`;
    params.push(Math.min(30, Math.max(1, Number(limit) || 15)));

    const [rows] = await pool.query(sql, params);
    return rows || [];
  }

  static async syncSiblings(studentId, schoolId, branchId, data = {}) {
    const numStudentId = Number(studentId);
    const parsed = StudentModel.parseSiblingsPayload(data, numStudentId);
    if (!parsed.shouldSync) return;

    let effectiveBranchId =
      branchId !== null && branchId !== undefined && String(branchId).trim() !== ''
        ? Number(branchId)
        : data.branch_id
        ? Number(data.branch_id)
        : null;

    if (!effectiveBranchId) {
      try {
        const [stRows] = await pool.query(
          `SELECT branch_id FROM student_master WHERE id = ? AND school_id = ? LIMIT 1`,
          [numStudentId, schoolId]
        );
        if (stRows && stRows.length > 0 && stRows[0].branch_id) {
          effectiveBranchId = Number(stRows[0].branch_id);
        }
      } catch (_) {}
    }

    const { desiredLinkedIds, desiredManualRows } = parsed;
    if (desiredLinkedIds.length > 0) {
      await StudentModel.validateLinkedSiblings(schoolId, effectiveBranchId, desiredLinkedIds);
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // 1. Fetch existing active linked rows involving this student
      const [existingLinks] = await conn.query(
        `SELECT id, student_id, sibling_student_id
         FROM student_siblings
         WHERE school_id = ?
           AND status = 1
           AND sibling_student_id IS NOT NULL
           AND (student_id = ? OR sibling_student_id = ?)`,
        [schoolId, numStudentId, numStudentId]
      );

      const desiredSet = new Set(desiredLinkedIds);
      const removedRowIds = [];
      const removedPartnerIds = [];

      for (const row of existingLinks || []) {
        const partnerId = Number(row.student_id) === numStudentId
          ? Number(row.sibling_student_id)
          : Number(row.student_id);
        if (!desiredSet.has(partnerId)) {
          removedRowIds.push(row.id);
          removedPartnerIds.push(partnerId);
        }
      }

      // 2. Delete explicitly unlinked pairs (removes from both sides)
      if (removedRowIds.length > 0) {
        const rmPlaceholders = removedRowIds.map(() => '?').join(',');
        await conn.query(
          `DELETE FROM student_siblings WHERE school_id = ? AND id IN (${rmPlaceholders})`,
          [schoolId, ...removedRowIds]
        );
      }

      // 3. Upsert canonical bidirectional pairs: (MIN(A, B), MAX(A, B))
      for (const partnerId of desiredLinkedIds) {
        const minId = Math.min(numStudentId, partnerId);
        const maxId = Math.max(numStudentId, partnerId);
        await conn.query(
          `INSERT INTO student_siblings (school_id, branch_id, student_id, sibling_student_id, status)
           VALUES (?, ?, ?, ?, 1)
           ON DUPLICATE KEY UPDATE status = 1, branch_id = VALUES(branch_id), updated_at = NOW()`,
          [schoolId, effectiveBranchId, minId, maxId]
        );
      }

      // 4. Replace manual sibling rows for this student
      await conn.query(
        `DELETE FROM student_siblings
         WHERE school_id = ? AND student_id = ? AND sibling_student_id IS NULL`,
        [schoolId, numStudentId]
      );

      for (const mRow of desiredManualRows) {
        await conn.query(
          `INSERT INTO student_siblings
             (school_id, branch_id, student_id, sibling_student_id, student_name, class_id, section_id, roll_number, status)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 1)`,
          [
            schoolId,
            effectiveBranchId,
            numStudentId,
            mRow.student_name,
            mRow.class_id,
            mRow.section_id,
            mRow.roll_number,
          ]
        );
      }

      // 5. Recompute student_master.has_siblings on this student and all touched partners
      await StudentModel.recomputeHasSiblings(
        schoolId,
        [numStudentId, ...desiredLinkedIds, ...removedPartnerIds],
        conn
      );

      await conn.commit();
    } catch (sibTxErr) {
      await conn.rollback();
      throw sibTxErr;
    } finally {
      conn.release();
    }
  }

  static async delete(id, schoolId, branchId = null) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let linkedParentIds = [];
    let oldStudentPic = null;
    let oldDocPaths = [];
    let existingStatus = null;
    let existingBranchId = null;

    let stSql = `SELECT picture, status, branch_id FROM student_master WHERE id = ? AND school_id = ? AND status != 4`;
    const stParams = [id, schoolId];
    if (cleanBranchId) {
      stSql += ` AND branch_id = ?`;
      stParams.push(cleanBranchId);
    }
    const [stRows] = await pool.execute(stSql + ' LIMIT 1', stParams);
    if (!stRows || stRows.length === 0) {
      return false;
    }

    oldStudentPic = stRows[0].picture || null;
    existingStatus = stRows[0].status !== undefined ? Number(stRows[0].status) : null;
    existingBranchId = DataScope.parseBranchId(stRows[0].branch_id);
    const deleteBranchId = cleanBranchId || existingBranchId || null;

    if (existingStatus === 3 || existingStatus === 5) {
      const statusLabel = existingStatus === 5 ? 'graduated' : 'promoted';
      const err = new Error(
        `Archived (${statusLabel}) student records cannot be deleted in order to preserve academic history.`
      );
      err.statusCode = 400;
      err.code = 'ARCHIVED_STUDENT_DELETE_FORBIDDEN';
      throw err;
    }

    try {
      const [docRows] = await pool.execute(
        `SELECT attachments FROM student_document WHERE student_id = ? AND school_id = ? AND status != 4`,
        [id, schoolId]
      );
      oldDocPaths = (docRows || []).map((r) => (r.attachments || '').trim()).filter(Boolean);
    } catch (_) {}

    try {
      const [stpRows] = await pool.execute(
        `SELECT father_id, mother_id, guardian_id FROM student_to_parent WHERE student_id = ? AND school_id = ? AND status != 4`,
        [id, schoolId]
      );
      const idSet = new Set();
      (stpRows || []).forEach((row) => {
        if (row.father_id) idSet.add(Number(row.father_id));
        if (row.mother_id) idSet.add(Number(row.mother_id));
        if (row.guardian_id) idSet.add(Number(row.guardian_id));
      });
      linkedParentIds = Array.from(idSet);
    } catch (stpErr) {
      console.error('[StudentModel.delete] Error fetching linked parent IDs:', stpErr.message);
    }

    let sql = `UPDATE student_master SET status = 4, picture = NULL WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.execute(sql, params);
    if (!result || result.affectedRows === 0) {
      return false;
    }

    try {
      await pool.execute(
        `UPDATE student_document SET status = 4, attachments = '' WHERE student_id = ? AND school_id = ?`,
        [id, schoolId]
      );
    } catch (_) {}

    if (oldStudentPic) {
      const [picRefs] = await pool.execute(
        `SELECT COUNT(*) AS cnt FROM student_master WHERE school_id = ? AND id != ? AND status != 4 AND picture = ?`,
        [schoolId, id, oldStudentPic]
      ).catch(() => [[{ cnt: 0 }]]);
      if (Number(picRefs?.[0]?.cnt || 0) === 0) {
        await hardDeleteFile(oldStudentPic, { schoolId: Number(schoolId), branchId: deleteBranchId }).catch(() => {});
      }
    }
    for (const docPath of oldDocPaths) {
      const [docRefs] = await pool.execute(
        `SELECT COUNT(*) AS cnt FROM student_document WHERE school_id = ? AND student_id != ? AND status != 4 AND attachments = ?`,
        [schoolId, id, docPath]
      ).catch(() => [[{ cnt: 0 }]]);
      if (Number(docRefs?.[0]?.cnt || 0) === 0) {
        await hardDeleteFile(docPath, { schoolId: Number(schoolId), branchId: deleteBranchId }).catch(() => {});
      }
    }

    // Cascade soft delete to student associations (only after confirmed student_master soft-delete)
    try {
      const cascadeBranchClause = cleanBranchId ? ' AND branch_id = ?' : '';
      const cascadeParams = cleanBranchId ? [id, schoolId, cleanBranchId] : [id, schoolId];
      await pool.execute(
        `UPDATE student_to_parent SET status = 4 WHERE student_id = ? AND school_id = ?${cascadeBranchClause}`,
        cascadeParams
      );
      await pool.execute(
        `UPDATE student_transport SET status = 4 WHERE student_id = ? AND school_id = ?${cascadeBranchClause}`,
        cascadeParams
      );
      await pool.execute(
        `UPDATE student_hostel SET status = 4 WHERE student_id = ? AND school_id = ?${cascadeBranchClause}`,
        cascadeParams
      );
      await pool.execute(
        `UPDATE student_fee_allocations SET status = 4 WHERE student_id = ? AND school_id = ?${cascadeBranchClause}`,
        cascadeParams
      );

      // Soft-delete explicit sibling links referencing this student and refresh partner has_siblings flags
      try {
        const numDelId = Number(id);
        const [sibLinkRows] = await pool.query(
          `SELECT student_id, sibling_student_id
           FROM student_siblings
           WHERE school_id = ? AND status = 1 AND sibling_student_id IS NOT NULL
             AND (student_id = ? OR sibling_student_id = ?)`,
          [schoolId, numDelId, numDelId]
        );
        const affectedPartnerIds = (sibLinkRows || []).map((r) =>
          Number(r.student_id) === numDelId ? Number(r.sibling_student_id) : Number(r.student_id)
        );
        await pool.execute(
          `UPDATE student_siblings SET status = 4
           WHERE school_id = ? AND (student_id = ? OR sibling_student_id = ?)`,
          [schoolId, numDelId, numDelId]
        );
        await StudentModel.recomputeHasSiblings(schoolId, [numDelId, ...affectedPartnerIds]);
      } catch (sibDelErr) {
        console.error('[StudentModel.delete] Error cascading student_siblings:', sibDelErr.message);
      }

      // Soft delete parent only if they have no other non-deleted children
      for (const parentId of linkedParentIds) {
        const [remainingRows] = await pool.execute(
          `SELECT COUNT(DISTINCT s.id) AS remaining_children
           FROM student_to_parent stp
           JOIN student_master s ON stp.student_id = s.id
           WHERE (stp.father_id = ? OR stp.mother_id = ? OR stp.guardian_id = ?)
             AND stp.status != 4
             AND s.status != 4`,
          [parentId, parentId, parentId]
        );
        if (Number(remainingRows[0]?.remaining_children || 0) === 0) {
          const pParams = cleanBranchId ? [parentId, schoolId, cleanBranchId] : [parentId, schoolId];
          const [pPicRows] = await pool.execute(
            `SELECT picture FROM parent_info WHERE id = ? AND school_id = ?${cascadeBranchClause} LIMIT 1`,
            pParams
          );
          const oldParentPic = pPicRows?.[0]?.picture || null;
          const [pDelRes] = await pool.execute(
            `UPDATE parent_info SET status = 4, picture = NULL WHERE id = ? AND school_id = ?${cascadeBranchClause}`,
            pParams
          );
          if (pDelRes && pDelRes.affectedRows > 0 && oldParentPic) {
            await hardDeleteFile(oldParentPic, { schoolId: Number(schoolId), branchId: deleteBranchId }).catch(() => {});
          }
        }
      }
    } catch (cascadeErr) {
      console.error('[StudentModel.delete] Error cascading soft delete:', cascadeErr.message);
    }

    return true;
  }

  static async getPromotionTargetStatus(schoolId, { toAcademicYear, toClassId, branchId = null }) {
    const cleanBranchId = DataScope.parseBranchId(branchId);
    let secSql = `
      SELECT id, class_id, section_name, capacity, sort_order
      FROM section_master
      WHERE school_id = ? AND class_id = ? AND status = 1
    `;
    const secParams = [schoolId, Number(toClassId)];
    if (cleanBranchId) {
      secSql += ` AND branch_id = ?`;
      secParams.push(cleanBranchId);
    }
    secSql += ` ORDER BY sort_order ASC, section_name ASC, id ASC`;

    const [secRows] = await pool.query(secSql, secParams);

    let stuSql = `
      SELECT id, admission_number, section, roll_number
      FROM student_master
      WHERE school_id = ? AND academic_year = ? AND class = ? AND status = 1
    `;
    const stuParams = [schoolId, Number(toAcademicYear), Number(toClassId)];
    if (cleanBranchId) {
      stuSql += ` AND branch_id = ?`;
      stuParams.push(cleanBranchId);
    }
    const [stuRows] = await pool.query(stuSql, stuParams);

    const studentsBySection = new Map();
    let heldCount = 0;

    for (const st of stuRows || []) {
      const secId = st.section ? Number(st.section) : null;
      const rollStr = st.roll_number !== null && st.roll_number !== undefined ? String(st.roll_number).trim() : '';
      if (!secId || !rollStr) {
        heldCount += 1;
        continue;
      }
      if (!studentsBySection.has(secId)) {
        studentsBySection.set(secId, {
          count: 0,
          rolls: [],
          admissionNumbers: [],
        });
      }
      const entry = studentsBySection.get(secId);
      entry.count += 1;
      entry.rolls.push(rollStr);
      if (st.admission_number) {
        entry.admissionNumbers.push(String(st.admission_number).trim().toLowerCase());
      }
    }

    let totalCapacity = 0;
    let totalEnrolled = 0;
    let totalRemaining = 0;

    const sections = (secRows || []).map((sec) => {
      const secId = Number(sec.id);
      const cap = Number(sec.capacity) || 0;
      const info = studentsBySection.get(secId) || { count: 0, rolls: [], admissionNumbers: [] };
      const enrolled = info.count;
      const remaining = Math.max(0, cap - enrolled);

      totalCapacity += cap;
      totalEnrolled += enrolled;
      totalRemaining += remaining;

      return {
        id: secId,
        section_name: sec.section_name,
        capacity: cap,
        enrolled_count: enrolled,
        remaining_capacity: remaining,
        occupied_rolls: info.rolls,
        enrolled_admission_numbers: info.admissionNumbers,
      };
    });

    return {
      sections,
      totalCapacity,
      totalEnrolled,
      totalRemaining,
      heldCount,
    };
  }

  static async promoteStudents(
    schoolId,
    { fromAcademicYear = null, toAcademicYear, toClassId = null, toSectionId = null, students = [], promotedBy = null, branchId = null }
  ) {
    const connection = await pool.getConnection();
    const createValidationError = (msg) => {
      const err = new Error(msg);
      err.statusCode = 400;
      return err;
    };

    try {
      await connection.beginTransaction();

      await connection.query(`
        CREATE TABLE IF NOT EXISTS student_promotion_history (
          id INT AUTO_INCREMENT PRIMARY KEY,
          school_id INT NOT NULL,
          branch_id INT DEFAULT NULL,
          student_id INT NOT NULL,
          new_student_id INT DEFAULT NULL,
          from_academic_year INT DEFAULT NULL,
          from_class_id INT DEFAULT NULL,
          from_section_id INT DEFAULT NULL,
          from_roll_number VARCHAR(100) DEFAULT NULL,
          to_academic_year INT NOT NULL,
          to_class_id INT DEFAULT NULL,
          to_section_id INT DEFAULT NULL,
          to_roll_number VARCHAR(100) DEFAULT NULL,
          promotion_status TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1=Promoted, 2=Detained, 3=Hold, 4=Graduated',
          promoted_by INT DEFAULT NULL,
          promoted_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      const [sphCols] = await connection.query(`SHOW COLUMNS FROM student_promotion_history`);
      const hasNewStudentId = (sphCols || []).some((c) => c.Field === 'new_student_id');
      if (!hasNewStudentId) {
        await connection.query(`ALTER TABLE student_promotion_history ADD COLUMN new_student_id INT DEFAULT NULL AFTER student_id`);
      }
      const promoStatusCol = (sphCols || []).find((c) => c.Field === 'promotion_status');
      if (promoStatusCol && /char|text/i.test(String(promoStatusCol.Type || ''))) {
        await connection.query(
          `UPDATE student_promotion_history
           SET promotion_status = CASE
             WHEN LOWER(TRIM(IFNULL(promotion_status, ''))) IN ('detained', '2') THEN '2'
             WHEN LOWER(TRIM(IFNULL(promotion_status, ''))) IN ('hold', '3') THEN '3'
             WHEN LOWER(TRIM(IFNULL(promotion_status, ''))) IN ('graduated', '4') THEN '4'
             ELSE '1'
           END`
        );
        await connection.query(
          `ALTER TABLE student_promotion_history MODIFY COLUMN promotion_status TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1=Promoted, 2=Detained, 3=Hold, 4=Graduated'`
        );
      }
      try {
        await connection.query(`ALTER TABLE student_promotion_history MODIFY COLUMN to_class_id INT DEFAULT NULL`);
      } catch (_) {}

      const nextAcademicYear = Number(toAcademicYear);

      // Load and validate active branches for this school from branch_master
      const [schoolBranchRows] = await connection.query(
        `SELECT id, is_main_branch
         FROM branch_master
         WHERE school_id = ? AND (status != 4 OR status IS NULL)
         ORDER BY is_main_branch DESC, id ASC`,
        [schoolId]
      );
      const validBranchIdSet = new Set((schoolBranchRows || []).map((b) => Number(b.id)));
      const defaultSchoolBranchId =
        schoolBranchRows && schoolBranchRows.length > 0 ? Number(schoolBranchRows[0].id) : null;

      let validatedReqBranchId = null;
      if (
        branchId !== null &&
        branchId !== undefined &&
        branchId !== '' &&
        branchId !== 'all' &&
        branchId !== 0 &&
        branchId !== '0'
      ) {
        const parsedReqBranch = Number(branchId);
        if (Number.isNaN(parsedReqBranch) || !validBranchIdSet.has(parsedReqBranch)) {
          throw createValidationError('Invalid or unauthorized branch selected.');
        }
        validatedReqBranchId = parsedReqBranch;
      }

      // Verify target academic year exists, is active, and matches branch scope
      let targetYearSql = `
        SELECT id, branch_id, academic_year, start_date, end_date, status
        FROM academic_year_master
        WHERE id = ? AND school_id = ? AND status = 1
      `;
      const targetYearParams = [nextAcademicYear, schoolId];
      if (validatedReqBranchId) {
        targetYearSql += ` AND branch_id = ?`;
        targetYearParams.push(validatedReqBranchId);
      }
      targetYearSql += ` LIMIT 1`;

      const [targetYearRows] = await connection.query(targetYearSql, targetYearParams);
      if (!targetYearRows || targetYearRows.length === 0) {
        throw createValidationError('Selected target academic year is invalid or inactive.');
      }
      const targetYearRecord = targetYearRows[0];

      const parseYearComparable = (yrRow) => {
        if (!yrRow) return { dateMs: null, startYear: null, id: 0 };
        let dateMs = null;
        if (yrRow.start_date) {
          const d = new Date(yrRow.start_date);
          if (!Number.isNaN(d.getTime())) dateMs = d.getTime();
        }
        let startYear = null;
        const match = String(yrRow.academic_year || yrRow.start_date || '').match(/(\d{4})/);
        if (match) startYear = parseInt(match[1], 10);
        return { dateMs, startYear, id: Number(yrRow.id) || 0 };
      };
      const targetYearComp = parseYearComparable(targetYearRecord);

      const preparedItems = [];
      const batchStudentIds = new Set();
      const batchAdmissionNumbers = new Set();
      const fromYearCache = new Map();

      // Pass 1: Lock and validate all selected students and resolve target class, section, and roll number
      for (const item of students) {
        const studentId = Number(item.student_id);
        if (!studentId) continue;

        let fetchSql = `SELECT * FROM student_master WHERE id = ? AND school_id = ? AND status = 1`;
        const fetchParams = [studentId, schoolId];
        if (validatedReqBranchId) {
          fetchSql += ` AND branch_id = ?`;
          fetchParams.push(validatedReqBranchId);
        }
        fetchSql += ` LIMIT 1 FOR UPDATE`;

        const [rows] = await connection.query(fetchSql, fetchParams);
        if (!rows || rows.length === 0) continue;

        const current = rows[0];
        const currentStudentBranchId = current.branch_id ? Number(current.branch_id) : null;
        if (
          currentStudentBranchId &&
          validatedReqBranchId &&
          currentStudentBranchId !== validatedReqBranchId
        ) {
          throw createValidationError('Student does not belong to the selected branch.');
        }

        // Resolve and verify the effective branch_id against branch_master before any DB write
        let effectiveBranchId =
          validatedReqBranchId ||
          (currentStudentBranchId && validBranchIdSet.has(currentStudentBranchId)
            ? currentStudentBranchId
            : null) ||
          defaultSchoolBranchId;

        if (effectiveBranchId && !validBranchIdSet.has(Number(effectiveBranchId))) {
          throw createValidationError('Invalid branch context for student record.');
        }

        // Strict numeric promotion_status: 1 = Promote, 2 = Detained, 3 = Hold, 4 = Graduated, 5 = Assign Held
        const statusAction = Number(item.promotion_status) || 1;
        if (![1, 2, 3, 4, 5].includes(statusAction)) {
          throw createValidationError('Invalid promotion status action.');
        }
        const currentYearId = Number(current.academic_year);
        const isSameAcademicYear = currentYearId === nextAcademicYear;

        if (isSameAcademicYear && ![3, 5].includes(statusAction)) {
          throw createValidationError('Please select a future academic year for promotion.');
        }

        if (!isSameAcademicYear && currentYearId) {
          if (!fromYearCache.has(currentYearId)) {
            const [curYrRows] = await connection.query(
              `SELECT id, academic_year, start_date, end_date
               FROM academic_year_master
               WHERE id = ? AND school_id = ?
               LIMIT 1`,
              [currentYearId, schoolId]
            );
            fromYearCache.set(currentYearId, curYrRows?.[0] || null);
          }
          const curYrRecord = fromYearCache.get(currentYearId);
          if (curYrRecord) {
            const curComp = parseYearComparable(curYrRecord);
            let isFuture = true;
            if (curComp.dateMs !== null && targetYearComp.dateMs !== null) {
              isFuture = targetYearComp.dateMs > curComp.dateMs;
            } else if (curComp.startYear !== null && targetYearComp.startYear !== null) {
              isFuture = targetYearComp.startYear > curComp.startYear;
            } else {
              isFuture = targetYearComp.id > curComp.id;
            }
            if (!isFuture) {
              throw createValidationError('Target academic year must be a future academic year.');
            }
          }
        }

        const itemSectionId = item.to_section_id ?? item.toSectionId ?? toSectionId;
        let nextClassId = toClassId ? Number(toClassId) : null;
        let nextSectionId = itemSectionId ? Number(itemSectionId) : null;
        let newRollNumber =
          item.roll_number !== undefined && item.roll_number !== null && String(item.roll_number).trim() !== ''
            ? String(item.roll_number).trim()
            : null;

        if (statusAction === 2) {
          nextClassId = Number(current.class);
        } else if (statusAction === 5) {
          nextClassId = toClassId ? Number(toClassId) : Number(current.class);
        } else if (statusAction === 3) {
          nextClassId = toClassId ? Number(toClassId) : Number(current.class);
          nextSectionId = null;
          newRollNumber = null;
        } else if (statusAction === 4) {
          nextClassId = null;
          nextSectionId = null;
          newRollNumber = null;
        }

        if (nextClassId) {
          const [clsRows] = await connection.query(
            `SELECT id, branch_id FROM class_master WHERE id = ? AND school_id = ? AND status = 1 LIMIT 1`,
            [nextClassId, schoolId]
          );
          if (!clsRows || clsRows.length === 0) {
            throw createValidationError('Selected target class is invalid or inactive.');
          }
          const clsBranchId = clsRows[0].branch_id ? Number(clsRows[0].branch_id) : null;
          if (clsBranchId && !validBranchIdSet.has(clsBranchId)) {
            throw createValidationError('Target class is linked to an invalid branch.');
          }
          if (clsBranchId && effectiveBranchId && clsBranchId !== Number(effectiveBranchId)) {
            throw createValidationError('Target class does not belong to the student branch.');
          }
          if (!effectiveBranchId && clsBranchId) {
            effectiveBranchId = clsBranchId;
          }
        }

        if (statusAction === 1) {
          if (!nextClassId || Number(nextClassId) === Number(current.class)) {
            throw createValidationError('Target class must be different from the current class for promotion.');
          }

          // Strictly verify student's numeric Pass status (result_status = 1) in exam_result from the database
          let examCheckSql = `
            SELECT result_status
            FROM exam_result
            WHERE school_id = ? AND student_id = ? AND status = 1
          `;
          const examCheckParams = [schoolId, studentId];
          if (currentYearId) {
            examCheckSql += ` AND (academic_year_id = ? OR academic_year_id IS NULL)`;
            examCheckParams.push(currentYearId);
          }
          if (effectiveBranchId) {
            examCheckSql += ` AND branch_id = ?`;
            examCheckParams.push(effectiveBranchId);
          }
          const [examRows] = await connection.query(examCheckSql, examCheckParams);
          const hasPass = (examRows || []).some((er) => Number(er.result_status) === 1);
          const hasFail = (examRows || []).some((er) => Number(er.result_status) === 2);
          const hasPending = (examRows || []).some((er) => Number(er.result_status) === 0);
          if (!examRows || examRows.length === 0 || !hasPass || hasFail || hasPending) {
            throw createValidationError(
              'Only students with a Pass result status can be promoted to the next class.'
            );
          }
        }

        if ([1, 2, 5].includes(statusAction)) {
          if (!nextClassId) {
            throw createValidationError('Target class selection is required.');
          }
          if (!nextSectionId) {
            throw createValidationError('Target section is required for all promoted students.');
          }
          if (!newRollNumber) {
            throw createValidationError('Roll number is required for all promoted students.');
          }
          const rollFormat = StudentModel.validateRollNumberFormat(newRollNumber);
          if (!rollFormat.valid) {
            throw createValidationError(rollFormat.error || 'Invalid roll number format.');
          }
          newRollNumber = rollFormat.value;
        }

        batchStudentIds.add(studentId);
        if (current.admission_number) {
          batchAdmissionNumbers.add(String(current.admission_number).trim().toLowerCase());
        }

        preparedItems.push({
          studentId,
          current,
          effectiveBranchId,
          statusAction,
          isSameAcademicYear,
          nextClassId,
          nextSectionId,
          newRollNumber,
        });
      }

      if (preparedItems.length === 0) {
        throw createValidationError('No eligible student records found to process.');
      }

      // Pass 2: Enforce section existence, maximum section capacity, and roll number uniqueness
      const sectionBuckets = new Map();
      for (const p of preparedItems) {
        if (![1, 2, 5].includes(p.statusAction)) continue;
        const secKey = `${p.nextClassId}_${p.nextSectionId}`;
        if (!sectionBuckets.has(secKey)) {
          sectionBuckets.set(secKey, {
            classId: p.nextClassId,
            sectionId: p.nextSectionId,
            items: [],
            rollsInBatch: new Set(),
          });
        }
        const bucket = sectionBuckets.get(secKey);
        const rollKey = p.newRollNumber.toLowerCase();
        if (bucket.rollsInBatch.has(rollKey)) {
          throw createValidationError('Duplicate roll numbers detected within the same target section.');
        }
        bucket.rollsInBatch.add(rollKey);
        bucket.items.push(p);
      }

      for (const bucket of sectionBuckets.values()) {
        const [secRows] = await connection.query(
          `SELECT id, class_id, branch_id, section_name, capacity
           FROM section_master
           WHERE id = ? AND class_id = ? AND school_id = ? AND status = 1
           LIMIT 1 FOR UPDATE`,
          [bucket.sectionId, bucket.classId, schoolId]
        );
        if (!secRows || secRows.length === 0) {
          throw createValidationError('Selected target section does not exist or is inactive.');
        }
        const secRecord = secRows[0];
        const secBranchId = secRecord.branch_id ? Number(secRecord.branch_id) : null;
        if (secBranchId && !validBranchIdSet.has(secBranchId)) {
          throw createValidationError('Selected target section is linked to an invalid branch.');
        }
        for (const bItem of bucket.items) {
          if (
            secBranchId &&
            bItem.effectiveBranchId &&
            secBranchId !== Number(bItem.effectiveBranchId)
          ) {
            throw createValidationError('Selected target section does not belong to the student branch.');
          }
        }
        const maxCapacity = Number(secRecord.capacity) || 0;
        if (maxCapacity <= 0) {
          throw createValidationError('Target section capacity is not configured.');
        }

        const [existingInSec] = await connection.query(
          `SELECT id, admission_number, roll_number
           FROM student_master
           WHERE school_id = ? AND academic_year = ? AND class = ? AND section = ? AND status = 1
           FOR UPDATE`,
          [schoolId, nextAcademicYear, bucket.classId, bucket.sectionId]
        );

        let existingOutsideBatchCount = 0;
        const existingRollsOutsideBatch = new Set();

        for (const ex of existingInSec || []) {
          const exId = Number(ex.id);
          const exAdm = ex.admission_number ? String(ex.admission_number).trim().toLowerCase() : '';
          const isPartOfBatch =
            batchStudentIds.has(exId) || (exAdm && batchAdmissionNumbers.has(exAdm));
          if (!isPartOfBatch) {
            existingOutsideBatchCount += 1;
            if (ex.roll_number !== null && ex.roll_number !== undefined && String(ex.roll_number).trim() !== '') {
              existingRollsOutsideBatch.add(String(ex.roll_number).trim().toLowerCase());
            }
          }
        }

        if (existingOutsideBatchCount + bucket.items.length > maxCapacity) {
          throw createValidationError(
            'Selected students exceed the maximum section capacity limit. Please adjust your selection or section capacity.'
          );
        }

        for (const item of bucket.items) {
          if (existingRollsOutsideBatch.has(item.newRollNumber.toLowerCase())) {
            throw createValidationError(
              'One or more assigned roll numbers are already in use in the target section.'
            );
          }
        }
      }

      // Pass 3: Execute promotion / detention / hold / graduation mutations
      let promotedCount = 0;

      for (const p of preparedItems) {
        const {
          studentId,
          current,
          effectiveBranchId,
          statusAction,
          isSameAcademicYear,
          nextClassId,
          nextSectionId,
          newRollNumber,
        } = p;

        let newStudentId = null;

        if (isSameAcademicYear && [3, 5].includes(statusAction)) {
          newStudentId = studentId;
          await connection.query(
            `UPDATE student_master
             SET class = ?, section = ?, roll_number = ?, branch_id = COALESCE(branch_id, ?), status = 1
             WHERE id = ? AND school_id = ?`,
            [nextClassId, nextSectionId, newRollNumber, effectiveBranchId, studentId, schoolId]
          );
        } else {
          // 1. Archive the previous academic year student record:
          //    status = 5 (Graduated / Alumni) for statusAction === 4
          //    status = 3 (Promoted / Archived) for Promote (1), Detained (2), or cross-year Hold (3)
          const archivedStatus = statusAction === 4 ? 5 : 3;
          await connection.query(
            `UPDATE student_master
             SET status = ?
             WHERE id = ? AND school_id = ?`,
            [archivedStatus, studentId, schoolId]
          );

          if (statusAction === 4) {
            // Deactivate transport, hostel, and old fee allocations for graduated students
            await connection.query(
              `UPDATE student_transport SET status = 2 WHERE student_id = ? AND school_id = ? AND status = 1`,
              [studentId, schoolId]
            );
            await connection.query(
              `UPDATE student_hostel SET status = 2 WHERE student_id = ? AND school_id = ? AND status = 1`,
              [studentId, schoolId]
            );
            await connection.query(
              `UPDATE student_fee_allocations SET status = 2 WHERE student_id = ? AND school_id = ? AND status = 1`,
              [studentId, schoolId]
            ).catch(() => {});
          } else {
            // Check if a record for this student in the target academic year already exists (strictly within same branch)
            let existingTargetRows = [];
            if (current.admission_number) {
              const targetLookupParams = [schoolId, current.admission_number, nextAcademicYear];
              let targetLookupSql = `SELECT id, status FROM student_master
                 WHERE school_id = ? AND LOWER(TRIM(admission_number)) = LOWER(TRIM(?))
                   AND academic_year = ? AND status != 4`;
              if (effectiveBranchId) {
                targetLookupSql += ` AND branch_id = ?`;
                targetLookupParams.push(effectiveBranchId);
              }
              targetLookupSql += ` LIMIT 1`;
              [existingTargetRows] = await connection.query(targetLookupSql, targetLookupParams);
            }

            // Ensure immutable student_code carries over across academic years
            let carryStudentCode = current.student_code && String(current.student_code).trim()
              ? String(current.student_code).trim().toUpperCase()
              : null;
            if (!carryStudentCode) {
              carryStudentCode = await withEntityCodeRetry(async () => {
                const code = await generateEntityCode(connection, {
                  entityType: 'student',
                  sourceId: current.admission_number || current.id,
                  firstName: current.first_name || '',
                  lastName: current.last_name || '',
                });
                await connection.query(
                  `UPDATE student_master SET student_code = ? WHERE id = ? AND school_id = ?`,
                  [code, studentId, schoolId]
                );
                return code;
              });
            }

            if (existingTargetRows && existingTargetRows.length > 0) {
              newStudentId = Number(existingTargetRows[0].id);
              await connection.query(
                `UPDATE student_master
                 SET class = ?, section = ?, roll_number = ?, branch_id = COALESCE(branch_id, ?),
                     student_code = COALESCE(student_code, ?), status = 1
                 WHERE id = ? AND school_id = ?`,
                [nextClassId, nextSectionId, newRollNumber, effectiveBranchId, carryStudentCode, newStudentId, schoolId]
              );
            } else {
              // 2. Create the student's record for the new academic year with validated branch_id and status = 1 (Active)
              const [insertRes] = await connection.query(
                `INSERT INTO student_master (
                   school_id, branch_id, academic_year, admission_number, student_code, admission_date, roll_number,
                   first_name, last_name, class, section, gender, date_of_birth, password,
                   blood_group, house, religion, category, primary_contact_number, email_address,
                   caste, mother_tongue, language_known, status, picture,
                   has_siblings, has_transport, has_hostel, hostel_required, transport_required, passcode
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  schoolId,
                  effectiveBranchId,
                  nextAcademicYear,
                  current.admission_number,
                  carryStudentCode,
                  current.admission_date,
                  newRollNumber,
                  current.first_name,
                  current.last_name,
                  nextClassId,
                  nextSectionId,
                  current.gender,
                  current.date_of_birth,
                  current.password,
                  current.blood_group,
                  current.house,
                  current.religion,
                  current.category,
                  current.primary_contact_number,
                  current.email_address,
                  current.caste,
                  current.mother_tongue,
                  current.language_known,
                  current.picture,
                  current.has_siblings || 0,
                  current.has_transport || 0,
                  current.has_hostel || 0,
                  current.hostel_required || 0,
                  current.transport_required || 0,
                  current.passcode || null,
                ]
              );
              newStudentId = insertRes.insertId;
            }

            // Sync child tables if not already present for newStudentId using validated effectiveBranchId
            const [existingParentLink] = await connection.query(
              `SELECT id FROM student_to_parent WHERE student_id = ? AND school_id = ? AND status != 4 LIMIT 1`,
              [newStudentId, schoolId]
            );
            if (!existingParentLink || existingParentLink.length === 0) {
              await connection.query(
                `INSERT INTO student_to_parent (school_id, branch_id, student_id, father_id, mother_id, guardian_id, status)
                 SELECT school_id, COALESCE(branch_id, ?), ?, father_id, mother_id, guardian_id, 1
                 FROM student_to_parent
                 WHERE student_id = ? AND school_id = ? AND status != 4`,
                [effectiveBranchId, newStudentId, studentId, schoolId]
              );
            }

            const [existingAddr] = await connection.query(
              `SELECT id FROM student_address WHERE student_id = ? AND school_id = ? LIMIT 1`,
              [newStudentId, schoolId]
            );
            if (!existingAddr || existingAddr.length === 0) {
              await connection.query(
                `INSERT INTO student_address (school_id, branch_id, student_id, address_type, same_permanent, country, state, city, postal_code, address1, address2, created_at)
                 SELECT school_id, COALESCE(branch_id, ?), ?, address_type, same_permanent, country, state, city, postal_code, address1, address2, NOW()
                 FROM student_address
                 WHERE student_id = ? AND school_id = ?`,
                [effectiveBranchId, newStudentId, studentId, schoolId]
              );
            }

            const [existingTrans] = await connection.query(
              `SELECT id FROM student_transport WHERE student_id = ? AND school_id = ? AND status = 1 LIMIT 1`,
              [newStudentId, schoolId]
            );
            if (!existingTrans || existingTrans.length === 0) {
              await connection.query(
                `INSERT INTO student_transport (school_id, branch_id, student_id, route, vehicle_number, pickup_point, drop_point, status)
                 SELECT school_id, COALESCE(branch_id, ?), ?, route, vehicle_number, pickup_point, drop_point, 1
                 FROM student_transport
                 WHERE student_id = ? AND school_id = ? AND status = 1`,
                [effectiveBranchId, newStudentId, studentId, schoolId]
              );
            }

            const [existingHostel] = await connection.query(
              `SELECT id FROM student_hostel WHERE student_id = ? AND school_id = ? AND status = 1 LIMIT 1`,
              [newStudentId, schoolId]
            );
            if (!existingHostel || existingHostel.length === 0) {
              await connection.query(
                `INSERT INTO student_hostel (school_id, branch_id, student_id, hostel_name, room_number, academic_year, status)
                 SELECT school_id, COALESCE(branch_id, ?), ?, hostel_name, room_number, ?, 1
                 FROM student_hostel
                 WHERE student_id = ? AND school_id = ? AND status = 1`,
                [effectiveBranchId, newStudentId, nextAcademicYear, studentId, schoolId]
              );
            }

            const [existingMed] = await connection.query(
              `SELECT id FROM student_medical_history WHERE student_id = ? AND school_id = ? AND status = 1 LIMIT 1`,
              [newStudentId, schoolId]
            );
            if (!existingMed || existingMed.length === 0) {
              await connection.query(
                `INSERT INTO student_medical_history (school_id, branch_id, student_id, medical_condition, description, medical_time, is_informed, status)
                 SELECT school_id, COALESCE(branch_id, ?), ?, medical_condition, description, medical_time, is_informed, status
                 FROM student_medical_history
                 WHERE student_id = ? AND school_id = ? AND status = 1`,
                [effectiveBranchId, newStudentId, studentId, schoolId]
              );
            }

            const [existingPrevSchool] = await connection.query(
              `SELECT id FROM previous_school_address WHERE student_id = ? AND school_id = ? LIMIT 1`,
              [newStudentId, schoolId]
            );
            if (!existingPrevSchool || existingPrevSchool.length === 0) {
              await connection.query(
                `INSERT INTO previous_school_address (school_id, branch_id, student_id, school_name, address1, address2, country, state, city, postal_code)
                 SELECT school_id, COALESCE(branch_id, ?), ?, school_name, address1, address2, country, state, city, postal_code
                 FROM previous_school_address
                 WHERE student_id = ? AND school_id = ?`,
                [effectiveBranchId, newStudentId, studentId, schoolId]
              );
            }

            const [existingDocs] = await connection.query(
              `SELECT id FROM student_document WHERE student_id = ? AND school_id = ? AND status != 4 LIMIT 1`,
              [newStudentId, schoolId]
            );
            if (!existingDocs || existingDocs.length === 0) {
              await connection.query(
                `INSERT INTO student_document (school_id, branch_id, student_id, document_type, file_name, attachments, status)
                 SELECT school_id, COALESCE(branch_id, ?), ?, document_type, file_name, attachments, status
                 FROM student_document
                 WHERE student_id = ? AND school_id = ? AND status != 4`,
                [effectiveBranchId, newStudentId, studentId, schoolId]
              );
            }

            // Carry forward explicit student_siblings (manual rows + bidirectional linked pairs) to newStudentId
            try {
              const oldNumId = Number(studentId);
              const newNumId = Number(newStudentId);

              const [existingManualSibs] = await connection.query(
                `SELECT id FROM student_siblings
                 WHERE student_id = ? AND school_id = ? AND sibling_student_id IS NULL AND status = 1 LIMIT 1`,
                [newNumId, schoolId]
              );
              if (!existingManualSibs || existingManualSibs.length === 0) {
                await connection.query(
                  `INSERT INTO student_siblings
                     (school_id, branch_id, student_id, sibling_student_id, student_name, class_id, section_id, roll_number, status)
                   SELECT school_id, COALESCE(?, branch_id), ?, NULL, student_name, class_id, section_id, roll_number, 1
                   FROM student_siblings
                   WHERE student_id = ? AND school_id = ? AND sibling_student_id IS NULL AND status = 1`,
                  [effectiveBranchId, newNumId, oldNumId, schoolId]
                );
              }

              const [oldLinkedSibs] = await connection.query(
                `SELECT student_id, sibling_student_id
                 FROM student_siblings
                 WHERE school_id = ? AND status = 1 AND sibling_student_id IS NOT NULL
                   AND (student_id = ? OR sibling_student_id = ?)`,
                [schoolId, oldNumId, oldNumId]
              );

              const touchedSibIds = [newNumId];
              for (const linkRow of oldLinkedSibs || []) {
                const otherId = Number(linkRow.student_id) === oldNumId
                  ? Number(linkRow.sibling_student_id)
                  : Number(linkRow.student_id);

                // Resolve partner's active record (if partner was already promoted in the same branch, point to successor)
                let resolvedOtherId = otherId;
                const [partnerMetaRows] = await connection.query(
                  `SELECT id, status, branch_id, admission_number
                   FROM student_master WHERE id = ? AND school_id = ? LIMIT 1`,
                  [otherId, schoolId]
                );
                const partnerMeta = partnerMetaRows?.[0] || null;
                if (!partnerMeta || Number(partnerMeta.status) === 4) continue;

                if (Number(partnerMeta.status) !== 1) {
                  const [promoSucc] = await connection.query(
                    `SELECT sm.id, sm.branch_id
                     FROM student_promotion_history sph
                     INNER JOIN student_master sm ON sm.id = sph.new_student_id AND sm.school_id = sph.school_id
                     WHERE sph.school_id = ? AND sph.student_id = ? AND sm.status = 1
                     ORDER BY sph.id DESC LIMIT 1`,
                    [schoolId, otherId]
                  );
                  if (promoSucc && promoSucc.length > 0) {
                    resolvedOtherId = Number(promoSucc[0].id);
                  } else if (partnerMeta.admission_number) {
                    const partnerBranchForAdm = DataScope.parseBranchId(partnerMeta.branch_id) || effectiveBranchId;
                    const admSuccParams = [schoolId, partnerMeta.admission_number];
                    let admSuccSql = `SELECT id FROM student_master
                       WHERE school_id = ? AND status = 1 AND LOWER(TRIM(admission_number)) = LOWER(TRIM(?))`;
                    if (partnerBranchForAdm) {
                      admSuccSql += ` AND branch_id = ?`;
                      admSuccParams.push(partnerBranchForAdm);
                    }
                    admSuccSql += ` ORDER BY id DESC LIMIT 1`;
                    const [admSucc] = await connection.query(admSuccSql, admSuccParams);
                    if (admSucc && admSucc.length > 0) {
                      resolvedOtherId = Number(admSucc[0].id);
                    } else {
                      continue;
                    }
                  } else {
                    continue;
                  }
                }

                // Enforce same-branch scope for carried-forward sibling links
                const [resolvedPartnerRows] = await connection.query(
                  `SELECT id, branch_id FROM student_master WHERE id = ? AND school_id = ? AND status = 1 LIMIT 1`,
                  [resolvedOtherId, schoolId]
                );
                const resolvedPartner = resolvedPartnerRows?.[0] || null;
                if (!resolvedPartner || Number(resolvedPartner.id) === newNumId) continue;
                const partnerBranch = resolvedPartner.branch_id ? Number(resolvedPartner.branch_id) : null;
                const targetBranch = effectiveBranchId ? Number(effectiveBranchId) : null;
                if (partnerBranch !== targetBranch) continue;

                const minId = Math.min(newNumId, resolvedOtherId);
                const maxId = Math.max(newNumId, resolvedOtherId);
                await connection.query(
                  `INSERT INTO student_siblings (school_id, branch_id, student_id, sibling_student_id, status)
                   VALUES (?, ?, ?, ?, 1)
                   ON DUPLICATE KEY UPDATE status = 1, branch_id = VALUES(branch_id), updated_at = NOW()`,
                  [schoolId, targetBranch, minId, maxId]
                );
                touchedSibIds.push(resolvedOtherId);
              }

              // Deactivate previous year's active sibling links on archived old studentId
              await connection.query(
                `UPDATE student_siblings SET status = 2
                 WHERE school_id = ? AND status = 1 AND (student_id = ? OR sibling_student_id = ?)`,
                [schoolId, oldNumId, oldNumId]
              );

              await StudentModel.recomputeHasSiblings(schoolId, touchedSibIds, connection);
            } catch (sibPromoErr) {
              console.warn('[StudentModel.promoteStudents] Sibling carryover warning:', sibPromoErr.message);
            }

            // Deactivate old relational rows on the previous academic year's studentId so they do not duplicate
            await connection.query(
              `UPDATE student_to_parent SET status = 2 WHERE student_id = ? AND school_id = ? AND status = 1`,
              [studentId, schoolId]
            );
            await connection.query(
              `UPDATE student_transport SET status = 2 WHERE student_id = ? AND school_id = ? AND status = 1`,
              [studentId, schoolId]
            );
            await connection.query(
              `UPDATE student_hostel SET status = 2 WHERE student_id = ? AND school_id = ? AND status = 1`,
              [studentId, schoolId]
            );
            await connection.query(
              `UPDATE student_fee_allocations SET status = 2 WHERE student_id = ? AND school_id = ? AND status = 1`,
              [studentId, schoolId]
            ).catch(() => {});

            // Migrate student push tokens, chat messages, and library membership to newStudentId
            await connection.query(
              `UPDATE user_device_tokens
               SET user_id = ?, branch_id = COALESCE(?, branch_id)
               WHERE user_id = ? AND role = 'student' AND school_id = ?`,
              [newStudentId, effectiveBranchId, studentId, schoolId]
            ).catch(() => {});
            await connection.query(
              `UPDATE message SET sender = ? WHERE sender = ? AND sender_role = 'student' AND school_id = ?`,
              [newStudentId, studentId, schoolId]
            ).catch(() => {});
            await connection.query(
              `UPDATE message SET reciver = ? WHERE reciver = ? AND receiver_role = 'student' AND school_id = ?`,
              [newStudentId, studentId, schoolId]
            ).catch(() => {});
            try {
              const [[oldLibMem]] = await connection.query(
                `SELECT id, branch_id, policy_id FROM lib_members
                 WHERE student_id = ? AND member_type = 'STUDENT' AND school_id = ? AND status != 4 LIMIT 1`,
                [studentId, schoolId]
              );
              if (oldLibMem) {
                const [[alreadyNewMem]] = await connection.query(
                  `SELECT id FROM lib_members
                   WHERE student_id = ? AND member_type = 'STUDENT' AND school_id = ? AND status != 4 LIMIT 1`,
                  [newStudentId, schoolId]
                );
                if (!alreadyNewMem) {
                  const targetLibBranchId = effectiveBranchId || oldLibMem.branch_id;
                  let nextPolicyId = oldLibMem.policy_id;
                  const [[matchedPolicy]] = await connection.query(
                    `SELECT id FROM lib_member_policies
                     WHERE school_id = ? AND branch_id = ? AND member_type = 'STUDENT' AND status = 1
                       AND (class_id = ? OR class_id IS NULL)
                     ORDER BY (class_id = ?) DESC, id ASC
                     LIMIT 1`,
                    [schoolId, targetLibBranchId, nextClassId || 0, nextClassId || 0]
                  );
                  if (matchedPolicy) {
                    nextPolicyId = matchedPolicy.id;
                  }
                  await connection.query(
                    `UPDATE lib_members
                     SET student_id = ?, branch_id = ?, policy_id = ?
                     WHERE id = ? AND school_id = ? AND status != 4`,
                    [newStudentId, targetLibBranchId, nextPolicyId, oldLibMem.id, schoolId]
                  );
                }
              }
            } catch (libPromErr) {
              console.warn('[Student Promotion lib_members migration warning]:', libPromErr.message);
            }

            // Auto-allocate active published fee structures for the target class, section, academic year, and branch
            if (nextClassId && nextAcademicYear) {
              try {
                const AdminFeesModel = require('./adminFees.model');
                await AdminFeesModel.autoAllocateStructuresForStudent({
                  schoolId,
                  branchId: effectiveBranchId,
                  studentId: newStudentId,
                  classId: nextClassId,
                  sectionId: nextSectionId,
                  academicYearId: nextAcademicYear,
                  connection,
                });
              } catch (feePromErr) {
                console.warn('[Student Promotion fee auto-allocation warning]:', feePromErr.message);
              }
            }
          }
        }

        await connection.query(
          `INSERT INTO student_promotion_history (
             school_id, branch_id, student_id, new_student_id,
             from_academic_year, from_class_id, from_section_id, from_roll_number,
             to_academic_year, to_class_id, to_section_id, to_roll_number,
             promotion_status, promoted_by
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            schoolId,
            effectiveBranchId,
            studentId,
            newStudentId,
            current.academic_year ? Number(current.academic_year) : null,
            current.class ? Number(current.class) : null,
            current.section ? Number(current.section) : null,
            current.roll_number || null,
            nextAcademicYear,
            nextClassId,
            nextSectionId,
            [3, 4].includes(statusAction) ? null : newRollNumber,
            statusAction === 5 ? 1 : statusAction,
            promotedBy ? Number(promotedBy) : null,
          ]
        );

        promotedCount += 1;
      }

      await connection.commit();
      return { promotedCount };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  static async getPromotionHistory(schoolId, { branchId = null, fromAcademicYear = '', toAcademicYear = '', classId = '' } = {}) {
    try {
      let sql = `
        SELECT 
          sph.*,
          s.admission_number,
          s.first_name,
          s.last_name,
          CONCAT(TRIM(IFNULL(s.first_name, '')), ' ', TRIM(IFNULL(s.last_name, ''))) AS full_name,
          s.picture,
          fay.academic_year AS from_academic_year_name,
          tay.academic_year AS to_academic_year_name,
          fcm.class_name AS from_class_name,
          tcm.class_name AS to_class_name,
          fsec.section_name AS from_section_name,
          tsec.section_name AS to_section_name
        FROM student_promotion_history sph
        INNER JOIN student_master s ON sph.student_id = s.id
        LEFT JOIN academic_year_master fay ON sph.from_academic_year = fay.id
        LEFT JOIN academic_year_master tay ON sph.to_academic_year = tay.id
        LEFT JOIN class_master fcm ON sph.from_class_id = fcm.id
        LEFT JOIN class_master tcm ON sph.to_class_id = tcm.id
        LEFT JOIN section_master fsec ON sph.from_section_id = fsec.id
        LEFT JOIN section_master tsec ON sph.to_section_id = tsec.id
        WHERE sph.school_id = ?
      `;
      const params = [schoolId];

      const cleanBranchId = DataScope.parseBranchId(branchId);
      if (cleanBranchId) {
        sql += ` AND COALESCE(sph.branch_id, s.branch_id) = ?`;
        params.push(cleanBranchId);
      }
      if (fromAcademicYear) {
        sql += ` AND sph.from_academic_year = ?`;
        params.push(Number(fromAcademicYear));
      }
      if (toAcademicYear) {
        sql += ` AND sph.to_academic_year = ?`;
        params.push(Number(toAcademicYear));
      }
      if (classId) {
        sql += ` AND (sph.from_class_id = ? OR sph.to_class_id = ?)`;
        params.push(Number(classId), Number(classId));
      }

      sql += ` ORDER BY sph.id DESC LIMIT 500`;
      const [rows] = await pool.query(sql, params);
      return rows || [];
    } catch (_) {
      return [];
    }
  }
}

module.exports = StudentModel;
