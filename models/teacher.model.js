const { pool } = require('../config/db.config');
const { hashPassword } = require('../utils/password.util');
const { generateEntityCode, withEntityCodeRetry } = require('../utils/entityCode.util');

const parsePostalCode = (val) => {
  if (val === null || val === undefined || val === '') return null;
  const cleaned = String(val).replace(/\D/g, '');
  return cleaned ? parseInt(cleaned, 10) : null;
};

class TeacherModel {
  static parseBranchId(branchId) {
    if (
      branchId !== null &&
      branchId !== undefined &&
      branchId !== '' &&
      branchId !== 'all' &&
      branchId !== '0' &&
      branchId !== 0 &&
      !isNaN(Number(branchId)) &&
      Number(branchId) > 0
    ) {
      return Number(branchId);
    }
    return null;
  }

  static async resolveDefaultBranchId(schoolId, branchId = null) {
    const parsed = TeacherModel.parseBranchId(branchId);
    if (parsed) {
      const [rows] = await pool.query(
        `SELECT id FROM branch_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
        [parsed, schoolId]
      );
      if (!rows || rows.length === 0) {
        const err = new Error('Invalid or unauthorized branch selected for this school.');
        err.statusCode = 400;
        throw err;
      }
      return Number(rows[0].id);
    }
    try {
      const [rows] = await pool.query(
        `SELECT id FROM branch_master WHERE school_id = ? AND status != 4 ORDER BY is_main_branch DESC, id ASC LIMIT 1`,
        [schoolId]
      );
      if (rows && rows.length > 0) return Number(rows[0].id);
    } catch (e) {}
    return null;
  }

  /**
   * Normalizes class assignments from either:
   *  - Grouped multi-subject format: [{ class_id: 1, subject_ids: [1, 5, 9] }] (or subjects / subjectIds)
   *  - Flat single-subject format:   [{ class_id: 1, subject_id: 1 }, { class_id: 1, subject_id: 5 }]
   * into deduplicated { class_id: Number, subject_id: Number } pairs.
   * Drops redundant subject_id = 0 placeholder if the same class also has explicit subjects.
   */
  static normalizeClassAssignments(rawAssignments = []) {
    if (!Array.isArray(rawAssignments) || rawAssignments.length === 0) return [];

    const classSubjectsMap = new Map(); // classId -> Set<subjectId>
    const classOrder = [];

    const ensureClass = (cid) => {
      if (!classSubjectsMap.has(cid)) {
        classSubjectsMap.set(cid, new Set());
        classOrder.push(cid);
      }
      return classSubjectsMap.get(cid);
    };

    const parsePositiveInt = (val) => {
      if (val === null || val === undefined || val === '') return 0;
      const num = Number(val);
      return Number.isInteger(num) && num > 0 ? num : 0;
    };

    for (const item of rawAssignments) {
      if (!item || typeof item !== 'object') continue;
      const cid = parsePositiveInt(item.class_id ?? item.classId ?? item.class);
      if (!cid) continue;

      const subSet = ensureClass(cid);
      const multiList =
        Array.isArray(item.subject_ids)
          ? item.subject_ids
          : Array.isArray(item.subjectIds)
          ? item.subjectIds
          : Array.isArray(item.subjects)
          ? item.subjects
          : null;

      if (multiList !== null) {
        for (const subEntry of multiList) {
          const sid =
            subEntry && typeof subEntry === 'object'
              ? parsePositiveInt(subEntry.subject_id ?? subEntry.subjectId ?? subEntry.id ?? subEntry.value)
              : parsePositiveInt(subEntry);
          if (sid > 0) {
            subSet.add(sid);
          }
        }
      } else {
        const sid = parsePositiveInt(item.subject_id ?? item.subjectId ?? item.subject);
        if (sid > 0) {
          subSet.add(sid);
        }
      }
    }

    const normalized = [];
    for (const cid of classOrder) {
      const subSet = classSubjectsMap.get(cid);
      if (subSet && subSet.size > 0) {
        for (const sid of subSet) {
          normalized.push({ class_id: cid, subject_id: sid });
        }
      } else {
        normalized.push({ class_id: cid, subject_id: 0 });
      }
    }

    return normalized;
  }

  /**
   * Normalizes and validates class-subject pairs against class_master and subject_master
   * for the given school & branch, ensuring every assigned class and subject belongs to the branch.
   */
  static async validateAndNormalizeClassAssignments(schoolId, rawAssignments = [], branchId = null) {
    const normalized = TeacherModel.normalizeClassAssignments(rawAssignments);
    if (normalized.length === 0) return [];

    const cleanBranchId = TeacherModel.parseBranchId(branchId);
    const classIds = [...new Set(normalized.map((item) => item.class_id).filter((cid) => cid > 0))];
    const subjectIds = [...new Set(normalized.map((item) => item.subject_id).filter((sid) => sid > 0))];

    if (classIds.length > 0) {
      let clsSql = `SELECT id FROM class_master WHERE school_id = ? AND id IN (?) AND (status != 4 OR status IS NULL)`;
      const clsParams = [schoolId, classIds];
      if (cleanBranchId) {
        clsSql += ` AND branch_id = ?`;
        clsParams.push(cleanBranchId);
      }
      const [clsRows] = await pool.query(clsSql, clsParams);
      const validClassIdSet = new Set((clsRows || []).map((r) => Number(r.id)));
      for (const cid of classIds) {
        if (!validClassIdSet.has(cid)) {
          const err = new Error('One or more selected classes do not belong to this school/branch.');
          err.statusCode = 400;
          throw err;
        }
      }
    }

    if (subjectIds.length === 0) return normalized;

    let subSql = `SELECT id, class_id FROM subject_master WHERE school_id = ? AND id IN (?) AND (status != 4 OR status IS NULL)`;
    const subParams = [schoolId, subjectIds];
    if (cleanBranchId) {
      subSql += ` AND branch_id = ?`;
      subParams.push(cleanBranchId);
    }
    const [subRows] = await pool.query(subSql, subParams);
    const validSubjectClassMap = new Map();
    for (const row of subRows || []) {
      validSubjectClassMap.set(Number(row.id), row.class_id ? Number(row.class_id) : null);
    }
    for (const sid of subjectIds) {
      if (!validSubjectClassMap.has(sid)) {
        const err = new Error('One or more selected subjects do not belong to this school/branch.');
        err.statusCode = 400;
        throw err;
      }
    }

    const classSubjectsMap = new Map();
    const classOrder = [];
    for (const item of normalized) {
      if (!classSubjectsMap.has(item.class_id)) {
        classSubjectsMap.set(item.class_id, new Set());
        classOrder.push(item.class_id);
      }
      if (item.subject_id > 0 && validSubjectClassMap.has(item.subject_id)) {
        const subjectClassId = validSubjectClassMap.get(item.subject_id);
        if (!subjectClassId || subjectClassId === item.class_id) {
          classSubjectsMap.get(item.class_id).add(item.subject_id);
        }
      }
    }

    const validated = [];
    for (const cid of classOrder) {
      const subSet = classSubjectsMap.get(cid);
      if (subSet && subSet.size > 0) {
        for (const sid of subSet) {
          validated.push({ class_id: cid, subject_id: sid });
        }
      } else {
        validated.push({ class_id: cid, subject_id: 0 });
      }
    }
    return validated;
  }

  /**
   * Groups flat teacher_class_assign rows by class_id into multi-subject class objects
   * for both Web UI and Mobile App APIs.
   */
  static groupClassAssignments(flatRows = []) {
    if (!Array.isArray(flatRows) || flatRows.length === 0) return [];

    const map = new Map();
    const grouped = [];

    for (const row of flatRows) {
      const cid = Number(row.class_id);
      if (!cid) continue;

      if (!map.has(cid)) {
        const entry = {
          class_id: cid,
          class_name: row.class_name || '',
          subject_ids: [],
          subjects: [],
        };
        map.set(cid, entry);
        grouped.push(entry);
      }

      const entry = map.get(cid);
      if (!entry.class_name && row.class_name) {
        entry.class_name = row.class_name;
      }

      const sid = Number(row.subject_id || 0);
      if (sid > 0 && !entry.subject_ids.includes(sid)) {
        entry.subject_ids.push(sid);
        entry.subjects.push({
          id: sid,
          subject_id: sid,
          subject_name: row.subject_name || '',
        });
      }
    }

    return grouped;
  }

  static async getAllTeachers(schoolId, { search = '', email = '', status = '', branchId = null, limit = 12, offset = 0 } = {}) {
    const cleanBranchId = TeacherModel.parseBranchId(branchId);
    let sql = `
      SELECT t.*, 
        bm.branch_name, bm.branch_code,
        c.class_name, sec.section_name, 
        g.gender AS gender_name,
        (
          SELECT GROUP_CONCAT(DISTINCT cm.class_name ORDER BY cm.id ASC SEPARATOR ', ')
          FROM teacher_class_assign tca
          JOIN class_master cm ON tca.class_id = cm.id
          WHERE tca.teacher_id = t.id AND tca.school_id = t.school_id AND (tca.status = 1 OR tca.status = '1') AND cm.status != 4
        ) AS assigned_classes,
        (
          SELECT GROUP_CONCAT(DISTINCT sm.subject_name ORDER BY sm.id ASC SEPARATOR ', ')
          FROM teacher_class_assign tca
          JOIN subject_master sm ON tca.subject_id = sm.id
          WHERE tca.teacher_id = t.id AND tca.school_id = t.school_id AND (tca.status = 1 OR tca.status = '1') AND sm.status != 4
        ) AS assigned_subjects,
        COALESCE(sub.subject_name, (
          SELECT sm.subject_name FROM teacher_class_assign tca 
          JOIN subject_master sm ON tca.subject_id = sm.id 
          WHERE tca.teacher_id = t.id AND tca.school_id = t.school_id AND tca.status != 4 AND sm.status != 4
          ORDER BY tca.id ASC LIMIT 1
        )) AS subject_name 
      FROM teacher_master t
      LEFT JOIN branch_master bm ON t.branch_id = bm.id
      LEFT JOIN class_master c ON t.class = c.id
      LEFT JOIN section_master sec ON t.section = sec.id
      LEFT JOIN subject_master sub ON t.subject = sub.id
      LEFT JOIN gender_master g ON g.id = t.gender
      WHERE t.school_id = ? AND t.status != 4
    `;

    const params = [schoolId];

    if (cleanBranchId) {
      sql += ` AND t.branch_id = ?`;
      params.push(cleanBranchId);
    }

    if (String(status) === '1') {
      sql += ` AND t.status = 1`;
    } else if (String(status) === '2' || String(status).toLowerCase() === 'inactive') {
      sql += ` AND t.status = 2`;
    }

    if (search) {
      const trimmedSearch = search.trim();
      const searchParam = `%${trimmedSearch}%`;
      const searchClean = trimmedSearch.replace(/[\s\-+()]+/g, '');
      const searchCleanParam = `%${searchClean}%`;
      const words = trimmedSearch.split(/\s+/).filter(Boolean);

      const baseConditions = [
        `t.first_name LIKE ?`,
        `t.last_name LIKE ?`,
        `CONCAT(TRIM(COALESCE(t.first_name, '')), ' ', TRIM(COALESCE(t.last_name, ''))) LIKE ?`,
        `CONCAT(TRIM(COALESCE(t.last_name, '')), ' ', TRIM(COALESCE(t.first_name, ''))) LIKE ?`,
        `CONCAT(REPLACE(COALESCE(t.first_name, ''), ' ', ''), REPLACE(COALESCE(t.last_name, ''), ' ', '')) LIKE ?`,
        `t.teacher_id LIKE ?`,
        `t.teacher_code LIKE ?`,
        `t.primary_contact_number LIKE ?`,
        `REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(t.primary_contact_number, ''), ' ', ''), '-', ''), '+', ''), '(', '') LIKE ?`,
        `t.email_address LIKE ?`,
        `c.class_name LIKE ?`,
        `sec.section_name LIKE ?`,
        `sub.subject_name LIKE ?`
      ];

      params.push(
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchCleanParam,
        searchParam,
        searchParam,
        searchParam,
        searchCleanParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam
      );

      const numOnly = trimmedSearch.replace(/^(CPS|#|ID)0*/i, '');
      if (numOnly && /^\d+$/.test(numOnly)) {
        baseConditions.push(`CAST(t.id AS CHAR) = ?`);
        params.push(numOnly);
      }

      if (words.length > 1) {
        const wordClauses = words.map(() => `(
          t.first_name LIKE ? 
          OR t.last_name LIKE ? 
          OR t.teacher_id LIKE ? 
          OR t.teacher_code LIKE ? 
          OR t.email_address LIKE ? 
          OR t.primary_contact_number LIKE ?
          OR c.class_name LIKE ?
          OR sec.section_name LIKE ?
          OR sub.subject_name LIKE ?
        )`);
        sql += ` AND (${baseConditions.join(' OR ')} OR (${wordClauses.join(' AND ')}))`;
        for (const w of words) {
          const wp = `%${w}%`;
          params.push(wp, wp, wp, wp, wp, wp, wp, wp, wp);
        }
      } else {
        sql += ` AND (${baseConditions.join(' OR ')})`;
      }
    }

    if (email) {
      sql += ` AND t.email_address LIKE ?`;
      params.push(`%${email.trim()}%`);
    }

    // Direct count query (mirrors main SELECT filters including teacher_code)
    let countSql = `
      SELECT COUNT(DISTINCT t.id) AS total
      FROM teacher_master t
      LEFT JOIN class_master c ON t.class = c.id
      LEFT JOIN section_master sec ON t.section = sec.id
      LEFT JOIN subject_master sub ON t.subject = sub.id
      WHERE t.school_id = ? AND t.status != 4
    `;
    const countParams = [schoolId];

    if (cleanBranchId) {
      countSql += ` AND t.branch_id = ?`;
      countParams.push(cleanBranchId);
    }

    if (String(status) === '1') {
      countSql += ` AND t.status = 1`;
    } else if (String(status) === '2' || String(status).toLowerCase() === 'inactive') {
      countSql += ` AND t.status = 2`;
    }

    if (search) {
      const trimmedSearch = search.trim();
      const searchParam = `%${trimmedSearch}%`;
      const searchClean = trimmedSearch.replace(/[\s\-+()]+/g, '');
      const searchCleanParam = `%${searchClean}%`;
      const words = trimmedSearch.split(/\s+/).filter(Boolean);

      const baseConditions = [
        `t.first_name LIKE ?`,
        `t.last_name LIKE ?`,
        `CONCAT(TRIM(COALESCE(t.first_name, '')), ' ', TRIM(COALESCE(t.last_name, ''))) LIKE ?`,
        `CONCAT(TRIM(COALESCE(t.last_name, '')), ' ', TRIM(COALESCE(t.first_name, ''))) LIKE ?`,
        `CONCAT(REPLACE(COALESCE(t.first_name, ''), ' ', ''), REPLACE(COALESCE(t.last_name, ''), ' ', '')) LIKE ?`,
        `t.teacher_id LIKE ?`,
        `t.teacher_code LIKE ?`,
        `t.primary_contact_number LIKE ?`,
        `REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(t.primary_contact_number, ''), ' ', ''), '-', ''), '+', ''), '(', '') LIKE ?`,
        `t.email_address LIKE ?`,
        `c.class_name LIKE ?`,
        `sec.section_name LIKE ?`,
        `sub.subject_name LIKE ?`
      ];

      countParams.push(
        searchParam,
        searchParam,
        searchParam,
        searchParam,
        searchCleanParam,
        searchParam,
        searchParam,
        searchParam,
        searchCleanParam,
        searchParam,
        searchParam,
        searchParam,
        searchParam
      );

      const numOnly = trimmedSearch.replace(/^(CPS|#|ID)0*/i, '');
      if (numOnly && /^\d+$/.test(numOnly)) {
        baseConditions.push(`CAST(t.id AS CHAR) = ?`);
        countParams.push(numOnly);
      }

      if (words.length > 1) {
        const wordClauses = words.map(() => `(
          t.first_name LIKE ? 
          OR t.last_name LIKE ? 
          OR t.teacher_id LIKE ? 
          OR t.teacher_code LIKE ? 
          OR t.email_address LIKE ? 
          OR t.primary_contact_number LIKE ?
          OR c.class_name LIKE ?
          OR sec.section_name LIKE ?
          OR sub.subject_name LIKE ?
        )`);
        countSql += ` AND (${baseConditions.join(' OR ')} OR (${wordClauses.join(' AND ')}))`;
        for (const w of words) {
          const wp = `%${w}%`;
          countParams.push(wp, wp, wp, wp, wp, wp, wp, wp, wp);
        }
      } else {
        countSql += ` AND (${baseConditions.join(' OR ')})`;
      }
    }

    if (email) {
      countSql += ` AND t.email_address LIKE ?`;
      countParams.push(`%${email.trim()}%`);
    }

    const [countRows] = await pool.query(countSql, countParams);
    const total = countRows[0] ? countRows[0].total : 0;

    sql += ` ORDER BY t.id DESC LIMIT ? OFFSET ?`;
    const [rows] = await pool.query(sql, [...params, Number(limit), Number(offset)]);

    const teacherIds = (rows || []).map((r) => r.id);
    let classAssignMap = {};
    if (teacherIds.length > 0) {
      try {
        const [assignRows] = await pool.query(
          `SELECT tca.*, cm.class_name, sm.subject_name
           FROM teacher_class_assign tca
           LEFT JOIN class_master cm ON tca.class_id = cm.id
           LEFT JOIN subject_master sm ON tca.subject_id = sm.id
           WHERE tca.teacher_id IN (?) AND tca.school_id = ? AND (tca.status = 1 OR tca.status = '1') AND (cm.status IS NULL OR cm.status != 4) AND (sm.status IS NULL OR sm.status != 4)
           ORDER BY tca.id ASC`,
          [teacherIds, schoolId]
        );
        for (const a of assignRows) {
          if (!classAssignMap[a.teacher_id]) {
            classAssignMap[a.teacher_id] = [];
          }
          classAssignMap[a.teacher_id].push(a);
        }
      } catch (err) {
        console.warn('Could not fetch class assignments for teachers:', err);
      }
    }

    const teachers = (rows || []).map((t) => {
      const genderId = t.gender !== null && t.gender !== undefined ? Number(t.gender) || t.gender : null;

      const myAssignments = classAssignMap[t.id] || [];
      const distinctClasses = [...new Set(myAssignments.map((a) => a.class_name).filter(Boolean))];
      const assignedClassesStr = distinctClasses.length > 0
        ? distinctClasses.join(', ')
        : (t.assigned_classes || t.class_name || '');

      return {
        ...t,
        gender_id: genderId,
        gender: genderId,
        gender_name: t.gender_name || null,
        class_assignments: myAssignments,
        class_subject_assignments: TeacherModel.groupClassAssignments(myAssignments),
        assigned_classes: assignedClassesStr,
        assigned_classes_list: distinctClasses.length > 0 ? distinctClasses : (t.class_name ? [t.class_name] : []),
      };
    });

    return { teachers, total };
  }

  static async getTeacherById(id, schoolId, branchId = null) {
    const cleanBranchId = TeacherModel.parseBranchId(branchId);
    const [rows] = await pool.query(
      `SELECT 
        t.*,
        bm.branch_name,
        bm.branch_code,
        c.class_name,
        sec.section_name,
        COALESCE(sub.subject_name, (
          SELECT sm.subject_name FROM teacher_class_assign tca 
          JOIN subject_master sm ON tca.subject_id = sm.id 
          WHERE tca.teacher_id = t.id AND tca.school_id = t.school_id AND tca.status != 4 AND sm.status != 4
          ORDER BY tca.id ASC LIMIT 1
        )) AS subject_name,
        g.gender AS gender_name,
        COALESCE(bg.blood_group, 'N/A') AS blood_group_name,
        COALESCE(mm.marital_status, IF(t.marital_status = '1' OR t.marital_status = 1, 'Single', IF(t.marital_status = '2' OR t.marital_status = 2, 'Married', 'N/A'))) AS marital_status_name
       FROM teacher_master t
       LEFT JOIN branch_master bm ON t.branch_id = bm.id
       LEFT JOIN class_master c ON t.class = c.id
       LEFT JOIN section_master sec ON t.section = sec.id
       LEFT JOIN subject_master sub ON t.subject = sub.id
       LEFT JOIN gender_master g ON g.id = t.gender
        LEFT JOIN blood_group_master bg ON (
          t.blood_group = bg.id OR
          CAST(t.blood_group AS CHAR) = CAST(bg.id AS CHAR) OR
          (t.blood_group NOT IN ('0', 0, '') AND CAST(t.blood_group AS CHAR) COLLATE utf8mb4_unicode_ci = bg.blood_group)
        )
        LEFT JOIN marital_master mm ON (
          t.marital_status = mm.id OR
          CAST(t.marital_status AS CHAR) = CAST(mm.id AS CHAR) OR
          (t.marital_status NOT IN ('0', 0, '') AND CAST(t.marital_status AS CHAR) COLLATE utf8mb4_unicode_ci = mm.marital_status)
        )
       WHERE t.id = ? AND t.school_id = ? AND t.status != 4 ${cleanBranchId ? ' AND t.branch_id = ?' : ''}
       LIMIT 1`,
      cleanBranchId ? [id, schoolId, cleanBranchId] : [id, schoolId]
    );
    const teacher = rows[0] || null;
    if (!teacher) return null;

    const genderId = teacher.gender !== null && teacher.gender !== undefined ? Number(teacher.gender) || teacher.gender : null;
    teacher.gender_id = genderId;
    teacher.gender = genderId;
    teacher.gender_name = teacher.gender_name || null;

    // Fetch Address Details
    try {
      const [addrRows] = await pool.query(
        `SELECT ta.*, co.name AS country_name, st.state AS state_name, cit.name AS city_name
         FROM teacher_address ta
         LEFT JOIN countries co ON ta.country = co.id
         LEFT JOIN states st ON ta.state = st.id_state
         LEFT JOIN cities cit ON ta.city = cit.id
         WHERE ta.teacher_id = ? AND ta.school_id = ?
         ORDER BY ta.id DESC LIMIT 1`,
        [id, schoolId]
      );
      teacher.address_info = addrRows[0] || null;
    } catch {
      teacher.address_info = null;
    }

    // Fetch Bank Details
    try {
      const [bankRows] = await pool.query(
        `SELECT * FROM teacher_bank WHERE teacher_id = ? AND school_id = ? LIMIT 1`,
        [id, schoolId]
      );
      teacher.bank_info = bankRows[0] || null;
    } catch {
      teacher.bank_info = null;
    }

    // Fetch Payroll & Work Details
    try {
      const [payrollRows] = await pool.query(
        `SELECT tp.*, sm.shift_name, ctm.contract_type AS contract_type_name
         FROM teacher_payroll tp
         LEFT JOIN shift_master sm ON tp.work_shift = sm.id
         LEFT JOIN contract_type_master ctm ON tp.contract_type = ctm.id
         WHERE tp.teacher_id = ? AND tp.school_id = ?
         ORDER BY tp.id DESC LIMIT 1`,
        [id, schoolId]
      );
      teacher.payroll_info = payrollRows[0] || null;
    } catch {
      teacher.payroll_info = null;
    }

    // Fetch Class Assignments (include status 1 & 2 so editing inactive teachers preserves assignments)
    try {
      const [classAssignRows] = await pool.query(
        `SELECT tca.*, cm.class_name, sm.subject_name
         FROM teacher_class_assign tca
         LEFT JOIN class_master cm ON tca.class_id = cm.id
         LEFT JOIN subject_master sm ON tca.subject_id = sm.id
         WHERE tca.teacher_id = ? AND tca.school_id = ? AND tca.status IN (1, 2) AND (cm.status IS NULL OR cm.status != 4) AND (sm.status IS NULL OR sm.status != 4)
         ORDER BY tca.id ASC`,
        [id, schoolId]
      );
      teacher.class_assignments = [];
      if (classAssignRows && classAssignRows.length > 0) {
        const uniqueAssignRows = [];
        const seenAssign = new Set();
        for (const row of classAssignRows) {
          const key = `${Number(row.class_id)}-${Number(row.subject_id || 0)}`;
          if (!seenAssign.has(key)) {
            seenAssign.add(key);
            uniqueAssignRows.push(row);
          }
        }
        teacher.class_assignments = uniqueAssignRows;
      }
      teacher.class_subject_assignments = TeacherModel.groupClassAssignments(teacher.class_assignments);
      const distinctClasses = [];
      const addUniqueClass = (name) => {
        const trimmed = name ? String(name).trim() : '';
        if (trimmed && !distinctClasses.includes(trimmed)) distinctClasses.push(trimmed);
      };
      if (teacher.class && teacher.class_name) addUniqueClass(teacher.class_name);
      for (const a of teacher.class_assignments || []) addUniqueClass(a.class_name);
      const distinctSubjects = [];
      const addUniqueSubject = (name) => {
        const trimmed = name ? String(name).trim() : '';
        if (trimmed && !distinctSubjects.includes(trimmed)) distinctSubjects.push(trimmed);
      };
      if (teacher.subject && teacher.subject_name) addUniqueSubject(teacher.subject_name);
      for (const a of teacher.class_assignments || []) addUniqueSubject(a.subject_name);
      teacher.assigned_classes = distinctClasses.length > 0 ? distinctClasses.join(', ') : (teacher.class_name || '');
      teacher.assigned_classes_list = distinctClasses.length > 0 ? distinctClasses : (teacher.class_name ? [teacher.class_name] : []);
      teacher.assigned_subjects = distinctSubjects.length > 0 ? distinctSubjects.join(', ') : (teacher.subject_name || '');
    } catch {
      teacher.class_assignments = [];
      teacher.class_subject_assignments = [];
      teacher.assigned_classes = teacher.class_name || '';
      teacher.assigned_classes_list = teacher.class_name ? [teacher.class_name] : [];
      teacher.assigned_subjects = teacher.subject_name || '';
    }

    // Fetch Social Media Links
    try {
      const [socialRows] = await pool.query(
        `SELECT * FROM teacher_social_link WHERE teacher_id = ? AND school_id = ? LIMIT 1`,
        [id, schoolId]
      );
      teacher.social_info = socialRows[0] || null;
    } catch {
      teacher.social_info = null;
    }

    // Fetch Uploaded Documents
    try {
      const [docRows] = await pool.query(
        `SELECT td.*, dtm.document_type_name
         FROM teacher_document td
         LEFT JOIN document_type_master dtm ON td.document_type = dtm.id
         WHERE td.teacher_id = ? AND td.school_id = ? AND td.status != 0`,
        [id, schoolId]
      );
      teacher.documents = (docRows || []).map((doc) => {
        let attachment = (doc.attachments || '').trim();
        let fileUrl = '';
        if (attachment) {
          if (attachment.startsWith('http://') || attachment.startsWith('https://') || attachment.startsWith('data:')) {
            fileUrl = attachment;
          } else {
            const clean = attachment.replace(/^\//, '');
            if (clean.startsWith('upload/')) {
              fileUrl = `/${clean}`;
            } else if (clean.startsWith('teacher/')) {
              fileUrl = `/upload/${clean}`;
            } else {
              fileUrl = `/upload/teacher/attachment/${clean}`;
            }
          }
        }
        return {
          ...doc,
          file_url: fileUrl,
        };
      });
    } catch {
      teacher.documents = [];
    }

    // Fetch Transport Details
    try {
      const [transRows] = await pool.query(
        `SELECT tt.*, trm.transport_route, bm.name AS bus_name, COALESCE(bm.number_plate, tt.vehicle_number) AS bus_number
         FROM teacher_transport tt
         LEFT JOIN trans_route_master trm ON tt.route = trm.id
         LEFT JOIN bus_master bm ON trm.bus_id = bm.id
         WHERE tt.teacher_id = ? AND tt.school_id = ?
         LIMIT 1`,
        [id, schoolId]
      );
      teacher.transport_info = transRows[0] || null;
    } catch {
      teacher.transport_info = null;
    }

    // Fetch Hostel Details
    try {
      const [hostelRows] = await pool.query(
        `SELECT th.*, hnm.hostel_name AS hostel_name_label, hrm.room_number AS room_number_name
         FROM teacher_hostel th
         LEFT JOIN hostel_name_master hnm ON th.hostel_name = hnm.id
         LEFT JOIN hostel_room_master hrm ON th.room_number = hrm.id
         WHERE th.teacher_id = ? AND th.school_id = ?
         LIMIT 1`,
        [id, schoolId]
      );
      teacher.hostel_info = hostelRows[0] || null;
    } catch {
      teacher.hostel_info = null;
    }

    // Fetch Leave Types & Quotas (Role 2 = Teacher)
    try {
      let leaveMasterSql = `SELECT * FROM leave_master WHERE school_id = ? AND role = 2 AND status = 1`;
      const leaveMasterParams = [teacher.school_id];
      if (teacher.branch_id) {
        leaveMasterSql += ` AND branch_id = ?`;
        leaveMasterParams.push(teacher.branch_id);
      }
      leaveMasterSql += ` ORDER BY sort_order ASC, id ASC`;
      const [leaveMasters] = await pool.query(leaveMasterSql, leaveMasterParams);

      const [usedLeaves] = await pool.query(
        `SELECT l.leave_id, 
                COALESCE(SUM(CASE WHEN ld.status = 2 THEN (CASE WHEN l.duration = 2 THEN 0.5 ELSE 1 END) ELSE 0 END), 0) AS approved_days,
                COALESCE(SUM(CASE WHEN ld.status = 1 AND l.status IN (1, 2) THEN (CASE WHEN l.duration = 2 THEN 0.5 ELSE 1 END) ELSE 0 END), 0) AS pending_days
         FROM leaves_date ld
         JOIN leaves l ON ld.staff_leave_id = l.id
         WHERE l.staff_id = ? AND l.school_id = ? AND l.role = 2 AND l.status != 4 AND l.status != 0
         GROUP BY l.leave_id`,
        [id, teacher.school_id]
      );

      const [standaloneLeaves] = await pool.query(
        `SELECT l.leave_id,
                COALESCE(SUM(CASE WHEN l.status = 2 THEN (CASE WHEN l.duration = 2 THEN 0.5 ELSE 1 END) ELSE 0 END), 0) AS standalone_approved,
                COALESCE(SUM(CASE WHEN l.status = 1 THEN (CASE WHEN l.duration = 2 THEN 0.5 ELSE 1 END) ELSE 0 END), 0) AS standalone_pending
         FROM leaves l
         WHERE l.staff_id = ? AND l.school_id = ? AND l.role = 2 AND l.status IN (1, 2)
           AND NOT EXISTS (SELECT 1 FROM leaves_date ld WHERE ld.staff_leave_id = l.id)
         GROUP BY l.leave_id`,
        [id, teacher.school_id]
      );

      const usedMap = {};
      const approvedMap = {};
      const pendingMap = {};
      (usedLeaves || []).forEach((u) => {
        const app = Number(u.approved_days || 0);
        const pend = Number(u.pending_days || 0);
        approvedMap[u.leave_id] = app;
        pendingMap[u.leave_id] = pend;
        usedMap[u.leave_id] = app + pend;
      });
      (standaloneLeaves || []).forEach((s) => {
        const app = Number(s.standalone_approved || 0);
        const pend = Number(s.standalone_pending || 0);
        approvedMap[s.leave_id] = (approvedMap[s.leave_id] || 0) + app;
        pendingMap[s.leave_id] = (pendingMap[s.leave_id] || 0) + pend;
        usedMap[s.leave_id] = (usedMap[s.leave_id] || 0) + app + pend;
      });

      teacher.leave_types = (leaveMasters || []).map((lm) => {
        const used = usedMap[lm.id] || 0;
        const approved = approvedMap[lm.id] || 0;
        const pending = pendingMap[lm.id] || 0;
        const total = Number(lm.no_leave || 0);
        const available = Math.max(0, total - used);
        return {
          id: lm.id,
          leave_name: lm.leave_name,
          total_leaves: total,
          used_leaves: used,
          approved_leaves: approved,
          pending_leaves: pending,
          available_leaves: available,
        };
      });
    } catch {
      teacher.leave_types = [];
    }

    // Fetch Applied Leaves List (Role 2 = Teacher)
    try {
      const [leaveRows] = await pool.query(
        `SELECT l.*, lm.leave_name
         FROM leaves l
         LEFT JOIN leave_master lm ON l.leave_id = lm.id
         WHERE (l.staff_id = ? OR l.staff_id = ?) AND l.school_id = ? AND l.role = 2
         ORDER BY l.id DESC LIMIT 50`,
        [id, teacher.teacher_id || '', schoolId]
      );

      const formattedLeaves = [];
      for (const l of leaveRows || []) {
        const [dateRows] = await pool.query(
          `SELECT * FROM leaves_date WHERE staff_leave_id = ? ORDER BY date ASC`,
          [l.id]
        );
        const dates = dateRows || [];
        const firstDate = dates.length > 0 ? dates[0].date : l.created_at;
        const lastDate = dates.length > 0 ? dates[dates.length - 1].date : l.created_at;

        formattedLeaves.push({
          ...l,
          first_leave_date: firstDate,
          last_leave_date: lastDate,
          all_leave_date: dates.map((d) => ({
            id: d.id,
            date: d.date,
            status: Number(d.status),
          })),
        });
      }
      teacher.leave_history = formattedLeaves;
    } catch {
      teacher.leave_history = [];
    }

    // Fetch Attendance Records & Aggregate Stats
    try {
      const [attRows] = await pool.query(
        `SELECT * FROM teacher_attendance 
         WHERE (teacher_id = ? OR teacher_id = ?) AND school_id = ?
         ORDER BY date DESC`,
        [id, teacher.teacher_id || '', schoolId]
      );

      let totalPresent = 0;
      let totalAbsent = 0;
      let halfDay = 0;
      let late = 0;
      let lastUpdated = null;

      // matrix[day 1..31][month 1..12]
      const matrix = {};
      for (let d = 1; d <= 31; d++) {
        matrix[d] = {};
      }

      (attRows || []).forEach((row) => {
        if (!lastUpdated && row.date) {
          lastUpdated = row.date;
        }

        const attCode = Number(row.attendance);
        if (attCode === 1) totalPresent++;
        else if (attCode === 0) totalAbsent++;
        else if (attCode === 2) late++;
        else if (attCode === 3) halfDay++;

        if (row.date) {
          try {
            const dt = new Date(row.date);
            if (!isNaN(dt.getTime())) {
              const m = dt.getMonth() + 1; // 1 - 12
              const d = dt.getDate();      // 1 - 31
              matrix[d][m] = attCode;
            }
          } catch {}
        }
      });

      teacher.attendance_summary = {
        total_present: totalPresent,
        total_absent: totalAbsent,
        half_day: halfDay,
        late: late,
        last_updated: lastUpdated,
      };
      teacher.attendance_matrix = matrix;
    } catch {
      teacher.attendance_summary = {
        total_present: 0,
        total_absent: 0,
        half_day: 0,
        late: 0,
        last_updated: null,
      };
      teacher.attendance_matrix = {};
    }

    // Fetch Routine Schedule (Time Table)
    try {
      let daysSql = `SELECT * FROM days_master WHERE school_id = ? AND status = 1`;
      const daysParams = [teacher.school_id];
      if (teacher.branch_id) {
        daysSql += ` AND branch_id = ?`;
        daysParams.push(teacher.branch_id);
      }
      daysSql += ` ORDER BY id ASC`;
      const [allDays] = await pool.query(daysSql, daysParams);

      let routineSql = `
        SELECT r.*, cm.class_name, sm.section_name, pm.period_name, pm.start_time, pm.end_time, subm.subject_name
        FROM routine r
        LEFT JOIN class_master cm ON cm.id = r.class_id
        LEFT JOIN section_master sm ON sm.id = r.section_id
        LEFT JOIN period_master pm ON pm.id = r.period_id
        LEFT JOIN subject_master subm ON subm.id = r.subject_id
        WHERE (r.teacher_id = ? OR r.teacher_id = ?) AND r.school_id = ? AND (r.status != 0 AND r.status != 4)
      `;
      const routineParams = [id, teacher.teacher_id || '', schoolId];
      if (teacher.branch_id) {
        routineSql += ` AND r.branch_id = ?`;
        routineParams.push(teacher.branch_id);
      }
      routineSql += ` ORDER BY r.day ASC, pm.id ASC`;
      const [routineRows] = await pool.query(routineSql, routineParams);

      const formatTime12 = (timeStr) => {
        if (!timeStr) return '';
        const parts = String(timeStr).split(':');
        let h = parseInt(parts[0], 10);
        const mm = parts[1] || '00';
        if (isNaN(h)) return timeStr;
        const ampm = h >= 12 ? 'PM' : 'AM';
        h = h % 12;
        h = h ? h : 12;
        return `${String(h).padStart(2, '0')}:${mm} ${ampm}`;
      };

      teacher.routine_schedule = (allDays || []).map((day) => {
        const dayClasses = (routineRows || [])
          .filter((r) => Number(r.day) === Number(day.id))
          .map((r) => ({
            id: r.id,
            period_name: r.period_name || '',
            class_name: r.class_name || '',
            section_name: r.section_name || '',
            subject_name: r.subject_name || '',
            start_time: r.start_time,
            end_time: r.end_time,
            time_range:
              r.start_time && r.end_time
                ? `${formatTime12(r.start_time)} - ${formatTime12(r.end_time)}`
                : '',
          }));

        return {
          day_id: day.id,
          day_name: day.day_name,
          classes: dayClasses,
        };
      });
    } catch {
      teacher.routine_schedule = [];
    }

    return teacher;
  }

  static async getTeacherOptions(schoolId, branchId = null) {
    try {
      const cleanBranchId = TeacherModel.parseBranchId(branchId);

      let aySql = `SELECT id, start_date, end_date, is_current, branch_id FROM academic_year_master WHERE status = 1 AND school_id = ?`;
      const ayParams = [schoolId];
      if (cleanBranchId) {
        aySql += ` AND branch_id = ?`;
        ayParams.push(cleanBranchId);
      }
      aySql += ` ORDER BY id DESC`;
      const [academicYears] = await pool.query(aySql, ayParams);

      let classSql = `SELECT id, class_name, branch_id FROM class_master WHERE status = 1 AND school_id = ?`;
      const classParams = [schoolId];
      if (cleanBranchId) {
        classSql += ` AND branch_id = ?`;
        classParams.push(cleanBranchId);
      }
      classSql += ` ORDER BY sort_order ASC, id ASC`;
      const [classes] = await pool.query(classSql, classParams);

      const [genders] = await pool.query(`SELECT id, gender FROM gender_master`);
      const [bloodGroups] = await pool.query(`SELECT id, blood_group FROM blood_group_master`);
      const [maritalStatuses] = await pool.query(`SELECT id, marital_status FROM marital_master WHERE status = 1`);
      const [contractTypes] = await pool.query(`SELECT id, contract_type FROM contract_type_master`);

      let shiftSql = `SELECT id, shift_name, branch_id FROM shift_master WHERE status = 1 AND school_id = ?`;
      const shiftParams = [schoolId];
      if (cleanBranchId) {
        shiftSql += ` AND branch_id = ?`;
        shiftParams.push(cleanBranchId);
      }
      const [workShifts] = await pool.query(shiftSql, shiftParams);

      let routeSql = `SELECT id, transport_route, branch_id FROM trans_route_master WHERE status = 1 AND school_id = ?`;
      const routeParams = [schoolId];
      if (cleanBranchId) {
        routeSql += ` AND branch_id = ?`;
        routeParams.push(cleanBranchId);
      }
      const [transportRoutes] = await pool.query(routeSql, routeParams);

      let hostelSql = `SELECT id, hostel_name, branch_id FROM hostel_name_master WHERE status = 1 AND school_id = ?`;
      const hostelParams = [schoolId];
      if (cleanBranchId) {
        hostelSql += ` AND branch_id = ?`;
        hostelParams.push(cleanBranchId);
      }
      const [hostels] = await pool.query(hostelSql, hostelParams);

      let docTypeSql = `SELECT id, document_type_name, branch_id FROM document_type_master WHERE school_id = ? AND (status = 1 OR status IS NULL)`;
      const docTypeParams = [schoolId];
      if (cleanBranchId) {
        docTypeSql += ` AND branch_id = ?`;
        docTypeParams.push(cleanBranchId);
      }
      const [documentTypes] = await pool.query(docTypeSql, docTypeParams);
      const [countries] = await pool.query(`SELECT id, name, name AS country, name AS country_name, shortname, phonecode FROM countries WHERE status = 1 OR status IS NULL ORDER BY name ASC`);

      return {
        academic_years: academicYears || [],
        classes: classes || [],
        genders: genders || [],
        blood_groups: bloodGroups || [],
        marital_statuses: maritalStatuses || [],
        contract_types: contractTypes || [],
        work_shifts: workShifts || [],
        transport_routes: transportRoutes || [],
        hostels: hostels || [],
        document_types: documentTypes || [],
        countries: countries || [],
      };
    } catch (error) {
      console.error('Error fetching teacher options:', error);
      throw error;
    }
  }

  static async checkEmail(schoolId, email, excludeId = null, branchId = null) {
    if (!email || !String(email).trim()) return false;
    const targetBranchId = await TeacherModel.resolveDefaultBranchId(schoolId, branchId);
    let sql = `SELECT id FROM teacher_master WHERE email_address = ? AND school_id = ? AND status != 4`;
    const params = [String(email).trim(), schoolId];
    if (targetBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(targetBranchId);
    }
    if (excludeId) {
      sql += ` AND id != ?`;
      params.push(excludeId);
    }
    const [rows] = await pool.query(sql, params);
    return rows.length > 0;
  }

  static async checkPhone(schoolId, phone, excludeId = null, branchId = null) {
    if (!phone || !String(phone).trim()) return false;
    const targetBranchId = await TeacherModel.resolveDefaultBranchId(schoolId, branchId);
    let sql = `SELECT id FROM teacher_master WHERE primary_contact_number = ? AND school_id = ? AND status != 4`;
    const params = [String(phone).trim(), schoolId];
    if (targetBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(targetBranchId);
    }
    if (excludeId) {
      sql += ` AND id != ?`;
      params.push(excludeId);
    }
    const [rows] = await pool.query(sql, params);
    return rows.length > 0;
  }

  static async checkDuplicate(schoolId, { email, phone }, excludeId = null, branchId = null) {
    const isEmailDuplicate = email ? await TeacherModel.checkEmail(schoolId, email, excludeId, branchId) : false;
    const isPhoneDuplicate = phone ? await TeacherModel.checkPhone(schoolId, phone, excludeId, branchId) : false;
    return { isEmailDuplicate, isPhoneDuplicate };
  }

  static async createTeacher(schoolId, data) {
    // Resolve branch_id strictly (or fallback to school's main branch)
    const branchId = await TeacherModel.resolveDefaultBranchId(schoolId, data.branch_id || data.branchId);

    const {
      picture,
      academic_year,
      teacher_id,
      first_name,
      last_name,
      class_id,
      section_id,
      subject,
      subject_id,
      gender = 1,
      primary_contact_number,
      email_address,
      blood_group,
      date_of_joining,
      father_name,
      mother_name,
      date_of_birth,
      marital_status,
      language_known,
      qualification,
      work_experience,
      previous_school_name,
      previous_school_address,
      previous_school_phone,
      pan_number,
      status = 1,
      notes,
      take_attendance = 2,
      password,
      // Address
      current_address,
      permanent_address,
      same_permanent = 1,
      // Class Assign
      class_assignments,
      class_subject_assignments,
      classAssignments,
      classSubjectAssignments,
      // Payroll
      payroll,
      // Bank
      bank,
      // Transport
      transport,
      // Hostel
      hostel,
      // Social
      social,
      // Documents
      documents = [],
    } = data;

    const rawCreateAssignments =
      Array.isArray(class_assignments)
        ? class_assignments
        : Array.isArray(class_subject_assignments)
        ? class_subject_assignments
        : Array.isArray(classAssignments)
        ? classAssignments
        : Array.isArray(classSubjectAssignments)
        ? classSubjectAssignments
        : [];
    const normalizedCreateAssignments = await TeacherModel.validateAndNormalizeClassAssignments(
      schoolId,
      rawCreateAssignments,
      branchId
    );
    const firstCreateSubjectId =
      normalizedCreateAssignments.find((item) => Number(item.subject_id) > 0)?.subject_id || null;
    const primarySubject = subject || subject_id || firstCreateSubjectId;

    if (email_address && String(email_address).trim()) {
      const isEmailDup = await TeacherModel.checkEmail(schoolId, email_address, null, branchId);
      if (isEmailDup) {
        const err = new Error('A teacher with this email address already exists in this branch.');
        err.statusCode = 400;
        throw err;
      }
    }

    if (primary_contact_number && String(primary_contact_number).trim()) {
      const isPhoneDup = await TeacherModel.checkPhone(schoolId, primary_contact_number, null, branchId);
      if (isPhoneDup) {
        const err = new Error('A teacher with this mobile number already exists in this branch.');
        err.statusCode = 400;
        throw err;
      }
    }

    const hashedPassword = password ? await hashPassword(password) : null;
    const { saveBase64File } = require('../utils/file.util');
    const savedPic = picture
      ? await saveBase64File(picture, 'teacher', 'Teacher', { schoolId, branchId })
      : null;

    const resolvedTeacherId = teacher_id || `TCH${Math.floor(100000 + Math.random() * 900000)}`;

    const [result] = await withEntityCodeRetry(async () => {
      const teacherCode = await generateEntityCode(pool, {
        entityType: 'teacher',
        sourceId: resolvedTeacherId,
        firstName: first_name || '',
        lastName: last_name || '',
      });
      return pool.query(
        `INSERT INTO teacher_master 
         (school_id, branch_id, picture, academic_year, teacher_id, teacher_code, first_name, last_name, class, section, subject,
          gender, primary_contact_number, email_address, blood_group, date_of_joining, father_name, mother_name,
          date_of_birth, marital_status, language_known, qualification, work_experience, previous_school_name, 
          previous_school_address, previous_school_phone, pan_number, status, notes, 
          take_attendance, password, created_on)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [
          schoolId,
          branchId,
          savedPic,
          academic_year || null,
          resolvedTeacherId,
          teacherCode,
          first_name,
          last_name,
          class_id || null,
          section_id || null,
          primarySubject || null,
          gender,
          primary_contact_number,
          email_address,
          blood_group || null,
          date_of_joining || null,
          father_name || null,
          mother_name || null,
          date_of_birth || null,
          marital_status || null,
          language_known || null,
          qualification || null,
          work_experience || null,
          previous_school_name || null,
          previous_school_address || null,
          previous_school_phone || null,
          pan_number || null,
          status,
          notes || null,
          take_attendance,
          hashedPassword,
        ]
      );
    });
    const newId = result.insertId;

    // 1. Insert Address
    if (current_address) {
      try {
        await pool.query(
          `INSERT INTO teacher_address 
           (school_id, branch_id, teacher_id, address1, address2, country, state, city, postal_code, same_permanent, address_type, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
          [
            schoolId,
            branchId,
            newId,
            current_address.address1 || '',
            current_address.address2 || '',
            current_address.country || null,
            current_address.state || null,
            current_address.city || null,
            parsePostalCode(current_address.postal_code),
            same_permanent ? 1 : 0,
          ]
        );

        if (!same_permanent && permanent_address) {
          await pool.query(
            `INSERT INTO teacher_address 
             (school_id, branch_id, teacher_id, address1, address2, country, state, city, postal_code, same_permanent, address_type, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 2, 2)`,
            [
              schoolId,
              branchId,
              newId,
              permanent_address.address1 || '',
              permanent_address.address2 || '',
              permanent_address.country || null,
              permanent_address.state || null,
              permanent_address.city || null,
              parsePostalCode(permanent_address.postal_code),
            ]
          );
        }
      } catch (addrErr) {
        console.error('[TeacherModel.createTeacher] Error saving teacher_address:', addrErr.message);
      }
    }

    // 2. Insert Class Assignments (supports multiple subjects per class)
    if (normalizedCreateAssignments.length > 0) {
      try {
        const assignStatus = Number(status) === 2 ? 2 : 1;
        for (const item of normalizedCreateAssignments) {
          await pool.query(
            `INSERT INTO teacher_class_assign (school_id, branch_id, teacher_id, class_id, subject_id, academic_year, status)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [schoolId, branchId, newId, item.class_id, item.subject_id || 0, academic_year || null, assignStatus]
          );
        }
      } catch (assignErr) {
        console.error('[TeacherModel.createTeacher] Error saving teacher_class_assign:', assignErr.message);
      }
    }

    // 3. Insert Payroll
    if (payroll && (payroll.epf_no || payroll.basic_salary || payroll.contract_type)) {
      try {
        await pool.query(
          `INSERT INTO teacher_payroll 
           (school_id, branch_id, teacher_id, academic_year, epf_no, basic_salary, contract_type, work_shift, work_location, date_of_leaving, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            schoolId,
            branchId,
            newId,
            academic_year || null,
            payroll.epf_no || '',
            payroll.basic_salary || 0,
            payroll.contract_type || null,
            payroll.work_shift || null,
            payroll.work_location || '',
            payroll.date_of_leaving ? new Date(payroll.date_of_leaving) : null,
          ]
        );
      } catch (payrollErr) {
        console.error('[TeacherModel.createTeacher] Error saving teacher_payroll:', payrollErr.message);
      }
    }

    // 4. Insert Bank Account & Sync Beneficiary Master (user_type = 2)
    if (bank && (bank.account_name || bank.account_number || bank.bank_name)) {
      try {
        await pool.query(
          `INSERT INTO teacher_bank 
           (school_id, branch_id, teacher_id, academic_year, account_name, account_number, bank_name, ifsc_code, branch_name, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            schoolId,
            branchId,
            newId,
            academic_year || null,
            bank.account_name || '',
            bank.account_number || '',
            bank.bank_name || '',
            bank.ifsc_code || '',
            bank.branch_name || '',
          ]
        );
        if (bank.bank_name && bank.account_number) {
          const teacherSalary = Number(payroll?.basic_salary || 0);
          const [existingBen] = await pool.query(
            `SELECT id FROM beneficiary_master WHERE school_id = ? AND user_type = 2 AND employee_id = ? LIMIT 1`,
            [schoolId, newId]
          );
          if (existingBen && existingBen.length > 0) {
            await pool.query(
              `UPDATE beneficiary_master SET branch_id = COALESCE(?, branch_id), basic_salary = COALESCE(NULLIF(?, 0), basic_salary), status = 1 WHERE id = ?`,
              [branchId, teacherSalary, existingBen[0].id]
            );
          } else {
            await pool.query(
              `INSERT INTO beneficiary_master (school_id, branch_id, user_type, employee_id, basic_salary, status)
               VALUES (?, ?, 2, ?, ?, 1)`,
              [schoolId, branchId, newId, teacherSalary]
            );
          }
        }
      } catch (bankErr) {
        console.error('[TeacherModel.createTeacher] Error saving teacher_bank / beneficiary_master:', bankErr.message);
      }
    }

    // 5. Insert Transport
    if (transport && transport.route) {
      try {
        await pool.query(
          `INSERT INTO teacher_transport 
           (school_id, branch_id, teacher_id, academic_year, route, vehicle_number, pickup_point, drop_point, staus)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            schoolId,
            branchId,
            newId,
            academic_year || null,
            transport.route,
            transport.vehicle_number || 0,
            transport.pickup_point || '',
            transport.drop_point || '',
          ]
        );
      } catch (transErr) {
        console.error('[TeacherModel.createTeacher] Error saving teacher_transport:', transErr.message);
      }
    }

    // 6. Insert Hostel
    if (hostel && hostel.hostel_name) {
      try {
        await pool.query(
          `INSERT INTO teacher_hostel 
           (school_id, branch_id, teacher_id, academic_year, hostel_name, room_number, status)
           VALUES (?, ?, ?, ?, ?, ?, 1)`,
          [
            schoolId,
            branchId,
            newId,
            academic_year || null,
            hostel.hostel_name,
            hostel.room_number || null,
          ]
        );
      } catch (hostelErr) {
        console.error('[TeacherModel.createTeacher] Error saving teacher_hostel:', hostelErr.message);
      }
    }

    // 7. Insert Social Links
    if (social) {
      try {
        await pool.query(
          `INSERT INTO teacher_social_link 
           (school_id, branch_id, teacher_id, academic_year, facebook_link, instagram_link, linkedin_link, youtube_link, twitter_link, staus)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            schoolId,
            branchId,
            newId,
            academic_year || null,
            social.facebook_link || '',
            social.instagram_link || '',
            social.linkedin_link || '',
            social.youtube_link || '',
            social.twitter_link || '',
          ]
        );
      } catch (socialErr) {
        console.error('[TeacherModel.createTeacher] Error saving teacher_social_link:', socialErr.message);
      }
    }

    // 8. Insert Documents
    if (Array.isArray(documents) && documents.length > 0) {
      const newlyUploadedDocPaths = [];
      try {
        for (const doc of documents) {
          if (doc.document_type || doc.attachments) {
            const isBase64Upload = typeof doc.attachments === 'string' && doc.attachments.startsWith('data:');
            const savedDoc = doc.attachments
              ? await saveBase64File(doc.attachments, 'teacher/attachment', 'TeacherDoc', {
                  schoolId,
                  branchId,
                })
              : '';
            if (isBase64Upload && savedDoc) {
              newlyUploadedDocPaths.push(savedDoc);
            }
            await pool.query(
              `INSERT INTO teacher_document 
               (school_id, branch_id, teacher_id, document_type, academic_year, file_name, attachments, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
              [
                schoolId,
                branchId,
                newId,
                doc.document_type || 1,
                academic_year || null,
                doc.file_name || null,
                savedDoc || '',
              ]
            );
          }
        }
      } catch (docErr) {
        if (docErr.statusCode === 403 || docErr.quota) {
          const { hardDeleteFile } = require('../utils/file.util');
          for (const p of newlyUploadedDocPaths) {
            await hardDeleteFile(p, { schoolId }).catch(() => {});
          }
          throw docErr;
        }
        console.error('[TeacherModel.createTeacher] Error saving teacher_document:', docErr.message);
      }
    }

    return newId;
  }

  static async updateTeacher(id, schoolId, data, filterBranchId = null, options = {}) {
    const cleanFilterBranchId = TeacherModel.parseBranchId(filterBranchId);
    const isSuperAdmin = Boolean(options?.isSuperAdmin);
    let selectSql = `SELECT * FROM teacher_master WHERE id = ? AND school_id = ? AND status != 4`;
    const selectParams = [id, schoolId];
    if (cleanFilterBranchId) {
      selectSql += ` AND branch_id = ?`;
      selectParams.push(cleanFilterBranchId);
    }
    selectSql += ` LIMIT 1`;
    const [existingRows] = await pool.query(selectSql, selectParams);
    if (!existingRows || existingRows.length === 0) return false;
    const existing = existingRows[0];
    const existingBranchId = TeacherModel.parseBranchId(existing.branch_id);

    let targetBranchId = null;
    if (isSuperAdmin && (data.branch_id !== undefined || data.branchId !== undefined)) {
      const requestedBranchId = TeacherModel.parseBranchId(data.branch_id ?? data.branchId);
      if (requestedBranchId) {
        targetBranchId = await TeacherModel.resolveDefaultBranchId(schoolId, requestedBranchId);
      }
    }

    const teacherBranchId =
      targetBranchId ||
      existingBranchId ||
      cleanFilterBranchId ||
      (await TeacherModel.resolveDefaultBranchId(schoolId, null));

    const newStatus = data.status !== undefined ? Number(data.status) : existing.status;
    const isInactive = newStatus === 2 || newStatus === 0;

    const rawGender = data.gender !== undefined ? data.gender : existing.gender;
    const normalizedGender = rawGender !== null && rawGender !== undefined && String(rawGender).trim() !== ''
      ? Number(rawGender) || rawGender
      : null;

    const academic_year = data.academic_year !== undefined ? data.academic_year : existing.academic_year;
    const teacher_id = data.teacher_id !== undefined ? data.teacher_id : existing.teacher_id;
    const first_name = data.first_name !== undefined ? data.first_name : existing.first_name;
    const last_name = data.last_name !== undefined ? data.last_name : existing.last_name;
    const class_id = data.class_id !== undefined ? data.class_id : (data.class !== undefined ? data.class : existing.class);
    const section_id = data.section_id !== undefined ? data.section_id : (data.section !== undefined ? data.section : (data.section_student !== undefined ? data.section_student : existing.section));
    const subject = data.subject !== undefined ? data.subject : (data.subject_id !== undefined ? data.subject_id : existing.subject);
    const primary_contact_number = data.primary_contact_number !== undefined ? data.primary_contact_number : existing.primary_contact_number;
    const email_address = data.email_address !== undefined ? data.email_address : existing.email_address;
    const blood_group = data.blood_group !== undefined ? data.blood_group : existing.blood_group;
    const date_of_joining = data.date_of_joining !== undefined ? data.date_of_joining : existing.date_of_joining;
    const father_name = data.father_name !== undefined ? data.father_name : existing.father_name;
    const mother_name = data.mother_name !== undefined ? data.mother_name : existing.mother_name;
    const date_of_birth = data.date_of_birth !== undefined ? data.date_of_birth : existing.date_of_birth;
    const marital_status = data.marital_status !== undefined ? data.marital_status : existing.marital_status;
    const language_known = data.language_known !== undefined ? data.language_known : existing.language_known;
    const qualification = data.qualification !== undefined ? data.qualification : existing.qualification;
    const work_experience = data.work_experience !== undefined ? data.work_experience : existing.work_experience;
    const previous_school_name = data.previous_school_name !== undefined ? data.previous_school_name : existing.previous_school_name;
    const previous_school_address = data.previous_school_address !== undefined ? data.previous_school_address : existing.previous_school_address;
    const previous_school_phone = data.previous_school_phone !== undefined ? data.previous_school_phone : existing.previous_school_phone;
    const pan_number = data.pan_number !== undefined ? data.pan_number : existing.pan_number;
    const notes = data.notes !== undefined ? data.notes : existing.notes;
    const take_attendance = data.take_attendance !== undefined 
      ? Number(data.take_attendance) 
      : (existing.take_attendance !== undefined ? Number(existing.take_attendance) : 2);

    const rawUpdateAssignments =
      data.class_assignments !== undefined
        ? data.class_assignments
        : data.class_subject_assignments !== undefined
        ? data.class_subject_assignments
        : data.classAssignments !== undefined
        ? data.classAssignments
        : data.classSubjectAssignments !== undefined
        ? data.classSubjectAssignments
        : undefined;
    const hasClassAssignmentsUpdate = rawUpdateAssignments !== undefined && Array.isArray(rawUpdateAssignments);
    const normalizedUpdateAssignments = hasClassAssignmentsUpdate
      ? await TeacherModel.validateAndNormalizeClassAssignments(schoolId, rawUpdateAssignments, teacherBranchId)
      : null;

    const explicitSubject = data.subject !== undefined ? data.subject : data.subject_id;
    const firstAssignedSubjectId =
      normalizedUpdateAssignments?.find((item) => Number(item.subject_id) > 0)?.subject_id || null;
    const primarySubject =
      explicitSubject !== undefined
        ? (explicitSubject || null)
        : hasClassAssignmentsUpdate
        ? firstAssignedSubjectId
        : (existing.subject || null);

    if (email_address && String(email_address).trim()) {
      const isEmailDup = await TeacherModel.checkEmail(schoolId, email_address, id, teacherBranchId);
      if (isEmailDup) {
        const err = new Error('A teacher with this email address already exists in this branch.');
        err.statusCode = 400;
        throw err;
      }
    }

    if (primary_contact_number && String(primary_contact_number).trim()) {
      const isPhoneDup = await TeacherModel.checkPhone(schoolId, primary_contact_number, id, teacherBranchId);
      if (isPhoneDup) {
        const err = new Error('A teacher with this mobile number already exists in this branch.');
        err.statusCode = 400;
        throw err;
      }
    }

    let updateSql = `
      UPDATE teacher_master SET 
        branch_id = COALESCE(?, branch_id),
        academic_year = ?, teacher_id = ?, first_name = ?, last_name = ?, class = ?, section = ?, subject = ?,
        gender = ?, primary_contact_number = ?, email_address = ?, blood_group = ?, 
        date_of_joining = ?, father_name = ?, mother_name = ?, date_of_birth = ?,
        marital_status = ?, language_known = ?, qualification = ?, work_experience = ?, previous_school_name = ?, 
        previous_school_address = ?, previous_school_phone = ?, pan_number = ?, status = ?, notes = ?, 
        take_attendance = ?`;

    const params = [
      targetBranchId || null,
      academic_year || null,
      teacher_id,
      first_name,
      last_name,
      class_id || null,
      section_id || null,
      primarySubject || null,
      normalizedGender,
      primary_contact_number,
      email_address,
      blood_group || null,
      date_of_joining || null,
      father_name || null,
      mother_name || null,
      date_of_birth || null,
      marital_status || null,
      language_known || null,
      qualification || null,
      work_experience || null,
      previous_school_name || null,
      previous_school_address || null,
      previous_school_phone || null,
      pan_number || null,
      newStatus,
      notes || null,
      take_attendance !== undefined ? take_attendance : 2,
    ];

    let savedTeacherPic = null;
    const isNewBase64Pic = typeof data.picture === 'string' && data.picture.startsWith('data:');
    if (data.picture) {
      const { saveBase64File } = require('../utils/file.util');
      savedTeacherPic = await saveBase64File(data.picture, 'teacher', 'Teacher', {
        schoolId,
        branchId: teacherBranchId,
      });
      updateSql += `, picture = ?`;
      params.push(savedTeacherPic);
    }
    if (data.password) {
      updateSql += `, password = ?`;
      params.push(await hashPassword(data.password));
    }

    updateSql += ` WHERE id = ? AND school_id = ?`;
    params.push(id, schoolId);

    if (cleanFilterBranchId) {
      updateSql += ` AND branch_id = ?`;
      params.push(cleanFilterBranchId);
    }

    const [updateResult] = await pool.query(updateSql, params);
    if (!updateResult || updateResult.affectedRows === 0) {
      if (isNewBase64Pic && savedTeacherPic && savedTeacherPic !== existing.picture) {
        const { hardDeleteFile } = require('../utils/file.util');
        await hardDeleteFile(savedTeacherPic, { schoolId, branchId: teacherBranchId }).catch(() => {});
      }
      return false;
    }

    const oldBranchForDelete = existingBranchId || cleanFilterBranchId || null;
    if (savedTeacherPic && existing.picture && existing.picture !== savedTeacherPic) {
      const { hardDeleteFile } = require('../utils/file.util');
      await hardDeleteFile(existing.picture, { schoolId, branchId: oldBranchForDelete });
    }

    // 1. Update Address (only if current_address is provided)
    if (data.current_address) {
      try {
        await pool.query(`DELETE FROM teacher_address WHERE teacher_id = ? AND school_id = ?`, [id, schoolId]);

        await pool.query(
          `INSERT INTO teacher_address 
           (school_id, branch_id, teacher_id, address1, address2, country, state, city, postal_code, same_permanent, address_type, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
          [
            schoolId,
            teacherBranchId,
            id,
            data.current_address.address1 || '',
            data.current_address.address2 || '',
            data.current_address.country || null,
            data.current_address.state || null,
            data.current_address.city || null,
            parsePostalCode(data.current_address.postal_code),
            data.same_permanent ? 1 : 0,
          ]
        );

        if (!data.same_permanent && data.permanent_address) {
          await pool.query(
            `INSERT INTO teacher_address 
             (school_id, branch_id, teacher_id, address1, address2, country, state, city, postal_code, same_permanent, address_type, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 2, 2)`,
            [
              schoolId,
              teacherBranchId,
              id,
              data.permanent_address.address1 || '',
              data.permanent_address.address2 || '',
              data.permanent_address.country || null,
              data.permanent_address.state || null,
              data.permanent_address.city || null,
              parsePostalCode(data.permanent_address.postal_code),
            ]
          );
        }
      } catch (addrErr) {
        console.error('[TeacherModel.updateTeacher] Error saving teacher_address:', addrErr.message);
      }
    } else if (teacherBranchId && teacherBranchId !== existing.branch_id) {
      try {
        await pool.query(`UPDATE teacher_address SET branch_id = ? WHERE teacher_id = ? AND school_id = ?`, [teacherBranchId, id, schoolId]);
      } catch {}
    }

    // 2. Class Assignments Update Handling (supports multiple subjects per class)
    try {
      if (hasClassAssignmentsUpdate) {
        // Fetch existing active assignments before soft-deleting
        const [existingAssigns] = await pool.query(
          `SELECT DISTINCT class_id, subject_id FROM teacher_class_assign 
           WHERE teacher_id = ? AND school_id = ? AND status IN (1, 2)`,
          [id, schoolId]
        );

        // Soft delete previous assignments (status = 4)
        await pool.query(
          `UPDATE teacher_class_assign SET status = 4 WHERE teacher_id = ? AND school_id = ?`,
          [id, schoolId]
        );

        const assignStatus = isInactive ? 2 : 1;
        const uniqueAssignments = normalizedUpdateAssignments || [];
        const seenPairs = new Set(
          uniqueAssignments.map((u) => `${Number(u.class_id)}-${Number(u.subject_id || 0)}`)
        );

        for (const item of uniqueAssignments) {
          await pool.query(
            `INSERT INTO teacher_class_assign (school_id, branch_id, teacher_id, class_id, subject_id, academic_year, status)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [schoolId, teacherBranchId, id, item.class_id, item.subject_id || 0, academic_year || null, assignStatus]
          );
        }

        // Unassign teacher from routine slots for any removed class or subject assignments (strictly branch-scoped)
        const routineBranchId = existingBranchId || cleanFilterBranchId || teacherBranchId;
        const routineBranchClause = routineBranchId ? ' AND branch_id = ?' : '';
        const newClassIds = new Set(uniqueAssignments.map((u) => Number(u.class_id)).filter(Boolean));
        for (const prev of existingAssigns) {
          const prevClassId = Number(prev.class_id);
          const prevSubjectId = Number(prev.subject_id || 0);
          const pairKey = `${prevClassId}-${prevSubjectId}`;

          // If the specific (class_id, subject_id) pair was removed
          if (!seenPairs.has(pairKey)) {
            if (prevSubjectId > 0) {
              const rParams = [schoolId, id, prevClassId, prevSubjectId];
              if (routineBranchId) rParams.push(routineBranchId);
              await pool.query(
                `UPDATE routine SET teacher_id = NULL 
                 WHERE school_id = ? AND teacher_id = ? AND class_id = ? AND subject_id = ?${routineBranchClause} AND (status != 4 OR status IS NULL)`,
                rParams
              );
            }
          }

          // If the entire class is no longer assigned to this teacher
          if (!newClassIds.has(prevClassId)) {
            const rParams = [schoolId, id, prevClassId];
            if (routineBranchId) rParams.push(routineBranchId);
            await pool.query(
              `UPDATE routine SET teacher_id = NULL 
               WHERE school_id = ? AND teacher_id = ? AND class_id = ?${routineBranchClause} AND (status != 4 OR status IS NULL)`,
              rParams
            );
          }
        }
      } else {
        // Partial update / status toggle: only toggle between active (1) and inactive (2), NEVER revive soft-deleted (4)
        if (isInactive) {
          await pool.query(
            `UPDATE teacher_class_assign SET status = 2 WHERE teacher_id = ? AND school_id = ? AND status = 1`,
            [id, schoolId]
          );
        } else {
          await pool.query(
            `UPDATE teacher_class_assign SET status = 1 WHERE teacher_id = ? AND school_id = ? AND status = 2`,
            [id, schoolId]
          );
        }
      }
    } catch (assignErr) {
      console.error('[TeacherModel.updateTeacher] Error updating teacher_class_assign:', assignErr.message);
    }

    // 3. Update Payroll (only if payroll provided)
    if (data.payroll) {
      try {
        await pool.query(`DELETE FROM teacher_payroll WHERE teacher_id = ? AND school_id = ?`, [id, schoolId]);
        if (data.payroll.epf_no || data.payroll.basic_salary || data.payroll.contract_type) {
          await pool.query(
            `INSERT INTO teacher_payroll 
             (school_id, branch_id, teacher_id, academic_year, epf_no, basic_salary, contract_type, work_shift, work_location, date_of_leaving, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [
              schoolId,
              teacherBranchId,
              id,
              academic_year || null,
              data.payroll.epf_no || '',
              data.payroll.basic_salary || 0,
              data.payroll.contract_type || null,
              data.payroll.work_shift || null,
              data.payroll.work_location || '',
              data.payroll.date_of_leaving ? new Date(data.payroll.date_of_leaving) : null,
            ]
          );
        }
      } catch (payrollErr) {
        console.error('[TeacherModel.updateTeacher] Error saving teacher_payroll:', payrollErr.message);
      }
    }

    // 4. Update Bank Account & Sync Beneficiary Master (user_type = 2)
    const bankPayload = data.bank || data.bank_account;
    if (bankPayload) {
      try {
        await pool.query(`DELETE FROM teacher_bank WHERE teacher_id = ? AND school_id = ?`, [id, schoolId]);
        if (bankPayload.account_name || bankPayload.account_number || bankPayload.bank_name) {
          await pool.query(
            `INSERT INTO teacher_bank 
             (school_id, branch_id, teacher_id, academic_year, account_name, account_number, bank_name, ifsc_code, branch_name, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [
              schoolId,
              teacherBranchId,
              id,
              academic_year || null,
              bankPayload.account_name || '',
              bankPayload.account_number || '',
              bankPayload.bank_name || '',
              bankPayload.ifsc_code || '',
              bankPayload.branch_name || '',
            ]
          );
          if (bankPayload.bank_name && bankPayload.account_number) {
            const teacherSalary = Number(data.payroll?.basic_salary || 0);
            const [existingBen] = await pool.query(
              `SELECT id FROM beneficiary_master WHERE school_id = ? AND user_type = 2 AND employee_id = ? LIMIT 1`,
              [schoolId, id]
            );
            if (existingBen && existingBen.length > 0) {
              await pool.query(
                `UPDATE beneficiary_master SET branch_id = COALESCE(?, branch_id), basic_salary = COALESCE(NULLIF(?, 0), basic_salary), status = 1 WHERE id = ?`,
                [teacherBranchId, teacherSalary, existingBen[0].id]
              );
            } else {
              await pool.query(
                `INSERT INTO beneficiary_master (school_id, branch_id, user_type, employee_id, basic_salary, status)
                 VALUES (?, ?, 2, ?, ?, 1)`,
                [schoolId, teacherBranchId, id, teacherSalary]
              );
            }
          }
        }
      } catch (bankErr) {
        console.error('[TeacherModel.updateTeacher] Error saving teacher_bank / beneficiary_master:', bankErr.message);
      }
    } else if (data.payroll && Number(data.payroll.basic_salary) > 0) {
      try {
        await pool.query(
          `UPDATE beneficiary_master SET basic_salary = ? WHERE school_id = ? AND user_type = 2 AND employee_id = ? AND status = 1`,
          [Number(data.payroll.basic_salary), schoolId, id]
        );
      } catch {}
    }

    // 5. Update Transport (only if transport provided)
    if (data.transport) {
      try {
        await pool.query(`DELETE FROM teacher_transport WHERE teacher_id = ? AND school_id = ?`, [id, schoolId]);
        if (data.transport.route) {
          await pool.query(
            `INSERT INTO teacher_transport 
             (school_id, branch_id, teacher_id, academic_year, route, vehicle_number, pickup_point, drop_point, staus)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [
              schoolId,
              teacherBranchId,
              id,
              academic_year || null,
              data.transport.route,
              data.transport.vehicle_number || 0,
              data.transport.pickup_point || '',
              data.transport.drop_point || '',
            ]
          );
        }
      } catch (transErr) {
        console.error('[TeacherModel.updateTeacher] Error saving teacher_transport:', transErr.message);
      }
    }

    // 6. Update Hostel (only if hostel provided)
    if (data.hostel) {
      try {
        await pool.query(`DELETE FROM teacher_hostel WHERE teacher_id = ? AND school_id = ?`, [id, schoolId]);
        if (data.hostel.hostel_name) {
          await pool.query(
            `INSERT INTO teacher_hostel 
             (school_id, branch_id, teacher_id, academic_year, hostel_name, room_number, status)
             VALUES (?, ?, ?, ?, ?, ?, 1)`,
            [
              schoolId,
              teacherBranchId,
              id,
              academic_year || null,
              data.hostel.hostel_name,
              data.hostel.room_number || null,
            ]
          );
        }
      } catch (hostelErr) {
        console.error('[TeacherModel.updateTeacher] Error saving teacher_hostel:', hostelErr.message);
      }
    }

    // 7. Update Social Links (only if social provided)
    if (data.social) {
      try {
        await pool.query(`DELETE FROM teacher_social_link WHERE teacher_id = ? AND school_id = ?`, [id, schoolId]);
        await pool.query(
          `INSERT INTO teacher_social_link 
           (school_id, branch_id, teacher_id, academic_year, facebook_link, instagram_link, linkedin_link, youtube_link, twitter_link, staus)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            schoolId,
            teacherBranchId,
            id,
            academic_year || null,
            data.social.facebook_link || '',
            data.social.instagram_link || '',
            data.social.linkedin_link || '',
            data.social.youtube_link || '',
            data.social.twitter_link || '',
          ]
        );
      } catch (socialErr) {
        console.error('[TeacherModel.updateTeacher] Error saving teacher_social_link:', socialErr.message);
      }
    }

    // 8. Update Documents (upload all new B2 files BEFORE deleting existing DB rows)
    if (data.documents !== undefined && Array.isArray(data.documents)) {
      const { saveBase64File, hardDeleteFile } = require('../utils/file.util');
      const newlyUploadedDocPaths = [];
      try {
        const [oldDocRows] = await pool.query(
          `SELECT attachments FROM teacher_document WHERE teacher_id = ? AND school_id = ?`,
          [id, schoolId]
        );
        const oldDocPaths = (oldDocRows || []).map((r) => (r.attachments || '').trim()).filter(Boolean);
        const keptDocPaths = new Set();
        const preparedDocs = [];

        for (const doc of data.documents) {
          if (doc.document_type || doc.attachments) {
            const isBase64Upload = typeof doc.attachments === 'string' && doc.attachments.startsWith('data:');
            const savedDoc = doc.attachments
              ? await saveBase64File(doc.attachments, 'teacher/attachment', 'TeacherDoc', {
                  schoolId,
                  branchId: teacherBranchId,
                })
              : '';
            if (isBase64Upload && savedDoc) {
              newlyUploadedDocPaths.push(savedDoc);
            }
            if (savedDoc) keptDocPaths.add(savedDoc.trim());
            preparedDocs.push({
              document_type: doc.document_type || 1,
              file_name: doc.file_name || null,
              attachments: savedDoc || '',
            });
          }
        }

        const docConn = await pool.getConnection();
        try {
          await docConn.beginTransaction();
          await docConn.query(`DELETE FROM teacher_document WHERE teacher_id = ? AND school_id = ?`, [id, schoolId]);
          for (const pDoc of preparedDocs) {
            await docConn.query(
              `INSERT INTO teacher_document 
               (school_id, branch_id, teacher_id, document_type, academic_year, file_name, attachments, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
              [
                schoolId,
                teacherBranchId,
                id,
                pDoc.document_type,
                academic_year || null,
                pDoc.file_name,
                pDoc.attachments,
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
          await hardDeleteFile(p, { schoolId, branchId: teacherBranchId }).catch(() => {});
        }
        if (docErr.statusCode === 403 || docErr.quota) {
          throw docErr;
        }
        console.error('[TeacherModel.updateTeacher] Error saving teacher_document:', docErr.message);
      }
    }

    return true;
  }

  static async findAllByLoginIdentifier(identifier, schoolFilter = null) {
    const trimmed = String(identifier || '').trim();
    if (!trimmed) return [];

    let sql = `
      SELECT 
        t.*,
        bm.branch_name,
        bm.branch_code,
        NULLIF(CONCAT_WS(', ',
          NULLIF(TRIM(c.class_name), ''),
          (
            SELECT GROUP_CONCAT(DISTINCT cm.class_name ORDER BY tca.id ASC SEPARATOR ', ')
            FROM teacher_class_assign tca
            JOIN class_master cm ON tca.class_id = cm.id
            WHERE tca.teacher_id = t.id AND tca.status = 1 AND cm.status != 4
              AND (c.class_name IS NULL OR TRIM(cm.class_name) != TRIM(c.class_name))
          )
        ), '') AS class_name,
        sec.section_name,
        NULLIF(CONCAT_WS(', ',
          NULLIF(TRIM(sub.subject_name), ''),
          (
            SELECT GROUP_CONCAT(DISTINCT sm.subject_name ORDER BY tca.id ASC SEPARATOR ', ')
            FROM teacher_class_assign tca
            JOIN subject_master sm ON tca.subject_id = sm.id
            WHERE tca.teacher_id = t.id AND tca.status = 1 AND sm.status != 4
              AND (sub.subject_name IS NULL OR TRIM(sm.subject_name) != TRIM(sub.subject_name))
          )
        ), '') AS subject_name,
        COALESCE(bg.blood_group, t.blood_group) AS blood_group_name,
        COALESCE(mm.marital_status, IF(t.marital_status = '1' OR t.marital_status = 1, 'Single', IF(t.marital_status = '2' OR t.marital_status = 2, 'Married', t.marital_status))) AS marital_status_name,
        sch.school_name,
        sch.school_code,
        sch.school_logo,
        sch.address AS school_address,
        sch.phone_number AS school_phone,
        sch.email AS school_email
      FROM teacher_master t
      LEFT JOIN branch_master bm ON t.branch_id = bm.id
      LEFT JOIN class_master c ON t.class = c.id
      LEFT JOIN section_master sec ON t.section = sec.id
      LEFT JOIN subject_master sub ON t.subject = sub.id
      LEFT JOIN school_master sch ON t.school_id = sch.id
      LEFT JOIN blood_group_master bg ON (
        t.blood_group = bg.id OR
        CAST(t.blood_group AS CHAR) = CAST(bg.id AS CHAR) OR
        (t.blood_group NOT IN ('0', 0, '') AND CAST(t.blood_group AS CHAR) COLLATE utf8mb4_unicode_ci = bg.blood_group)
      )
      LEFT JOIN marital_master mm ON (
        t.marital_status = mm.id OR
        CAST(t.marital_status AS CHAR) = CAST(mm.id AS CHAR) OR
        (t.marital_status NOT IN ('0', 0, '') AND CAST(t.marital_status AS CHAR) COLLATE utf8mb4_unicode_ci = mm.marital_status)
      )
      WHERE (t.email_address = ? OR t.teacher_id = ?)
        AND t.status != 4
    `;
    const params = [trimmed, trimmed];
    if (schoolFilter) {
      const numericId = Number(schoolFilter);
      if (Number.isInteger(numericId) && numericId > 0) {
        sql += ` AND t.school_id = ?`;
        params.push(numericId);
      } else {
        sql += ` AND UPPER(sch.school_code) = ?`;
        params.push(String(schoolFilter).trim().toUpperCase());
      }
    }
    sql += ` ORDER BY (t.status = 1) DESC, t.id DESC LIMIT 10`;

    const [rows] = await pool.query(sql, params);
    return rows || [];
  }

  static async findByLoginIdentifier(identifier) {
    const rows = await this.findAllByLoginIdentifier(identifier);
    return rows && rows.length > 0 ? rows[0] : null;
  }

  static async findAuthProfileById(teacherId) {
    const sql = `
      SELECT 
        t.*,
        bm.branch_name,
        bm.branch_code,
        c.class_name AS class_name,
        sec.section_name,
        sub.subject_name AS subject_name,
        COALESCE(bg.blood_group, t.blood_group) AS blood_group_name,
        COALESCE(mm.marital_status, IF(t.marital_status = '1' OR t.marital_status = 1, 'Single', IF(t.marital_status = '2' OR t.marital_status = 2, 'Married', t.marital_status))) AS marital_status_name,
        sch.school_name,
        sch.school_logo,
        sch.address AS school_address,
        sch.phone_number AS school_phone,
        sch.email AS school_email
      FROM teacher_master t
      LEFT JOIN branch_master bm ON t.branch_id = bm.id
      LEFT JOIN class_master c ON t.class = c.id
      LEFT JOIN section_master sec ON t.section = sec.id
      LEFT JOIN subject_master sub ON t.subject = sub.id
      LEFT JOIN school_master sch ON t.school_id = sch.id
      LEFT JOIN blood_group_master bg ON (
        t.blood_group = bg.id OR
        CAST(t.blood_group AS CHAR) = CAST(bg.id AS CHAR) OR
        (t.blood_group NOT IN ('0', 0, '') AND CAST(t.blood_group AS CHAR) COLLATE utf8mb4_unicode_ci = bg.blood_group)
      )
      LEFT JOIN marital_master mm ON (
        t.marital_status = mm.id OR
        CAST(t.marital_status AS CHAR) = CAST(mm.id AS CHAR) OR
        (t.marital_status NOT IN ('0', 0, '') AND CAST(t.marital_status AS CHAR) COLLATE utf8mb4_unicode_ci = mm.marital_status)
      )
      WHERE t.id = ? AND t.status != 4
      LIMIT 1
    `;

    const [rows] = await pool.query(sql, [teacherId]);
    if (!rows || rows.length === 0) return null;
    const teacher = rows[0];

    // Fetch Address Details
    try {
      const [addrRows] = await pool.query(
        `SELECT ta.*, co.name AS country_name, st.state AS state_name, cit.name AS city_name
         FROM teacher_address ta
         LEFT JOIN countries co ON ta.country = co.id
         LEFT JOIN states st ON ta.state = st.id_state
         LEFT JOIN cities cit ON ta.city = cit.id
         WHERE ta.teacher_id = ?
         ORDER BY ta.address_type ASC, ta.id ASC`,
        [teacherId]
      );
      if (addrRows && addrRows.length > 0) {
        const currentAddr = addrRows.find((a) => Number(a.address_type) === 1) || addrRows[0];
        const permAddr = addrRows.find((a) => Number(a.address_type) === 2) || (Number(currentAddr.same_permanent) === 1 ? currentAddr : null);
        teacher.address_info = currentAddr;
        teacher.address_list = [currentAddr, permAddr].filter(Boolean);
        teacher.address1 = currentAddr.address1 || teacher.address1 || '';
        teacher.address2 = currentAddr.address2 || teacher.address2 || '';
        teacher.country = currentAddr.country || teacher.country || null;
        teacher.country_name = currentAddr.country_name || '';
        teacher.state = currentAddr.state || teacher.state || null;
        teacher.state_name = currentAddr.state_name || '';
        teacher.city = currentAddr.city || teacher.city || null;
        teacher.city_name = currentAddr.city_name || '';
        teacher.postal_code = currentAddr.postal_code || teacher.postal_code || '';
      } else {
        teacher.address_list = [];
        if (teacher.country) {
          const [cRows] = await pool.query('SELECT name FROM countries WHERE id = ?', [teacher.country]);
          if (cRows && cRows.length > 0) teacher.country_name = cRows[0].name;
        }
        if (teacher.state) {
          const [sRows] = await pool.query('SELECT state FROM states WHERE id_state = ?', [teacher.state]);
          if (sRows && sRows.length > 0) teacher.state_name = sRows[0].state;
        }
        if (teacher.city) {
          const [ctRows] = await pool.query('SELECT name FROM cities WHERE id = ?', [teacher.city]);
          if (ctRows && ctRows.length > 0) teacher.city_name = ctRows[0].name;
        }
      }
    } catch (e) {
      console.error('Error fetching teacher address in findAuthProfileById:', e.message);
    }

    // Fetch Class Assignments from teacher_class_assign
    try {
      const [tcaRows] = await pool.query(
        `SELECT tca.*, cm.class_name, sm.subject_name
         FROM teacher_class_assign tca
         LEFT JOIN class_master cm ON tca.class_id = cm.id
         LEFT JOIN subject_master sm ON tca.subject_id = sm.id
         WHERE tca.teacher_id = ? AND tca.school_id = ? AND (tca.status = 1 OR tca.status = '1') AND (cm.status IS NULL OR cm.status != 4) AND (sm.status IS NULL OR sm.status != 4)
         ORDER BY tca.id ASC`,
        [teacherId, teacher.school_id]
      );

      teacher.class_assignments = [];
      teacher.class_subject_assignments = [];
      const allClasses = [];
      const allSubjects = [];
      const pushUnique = (arr, val) => {
        const trimmed = val ? String(val).trim() : '';
        if (trimmed && !arr.includes(trimmed)) arr.push(trimmed);
      };

      if (teacher.class && teacher.class_name) {
        pushUnique(allClasses, teacher.class_name);
      }
      if (teacher.subject && teacher.subject_name) {
        pushUnique(allSubjects, teacher.subject_name);
      }

      if (tcaRows && tcaRows.length > 0) {
        const uniqueTca = [];
        const seenTca = new Set();
        for (const row of tcaRows) {
          const key = `${Number(row.class_id)}-${Number(row.subject_id || 0)}`;
          if (!seenTca.has(key)) {
            seenTca.add(key);
            uniqueTca.push(row);
          }
        }
        teacher.class_assignments = uniqueTca;
        teacher.class_subject_assignments = TeacherModel.groupClassAssignments(uniqueTca);

        for (const row of uniqueTca) {
          pushUnique(allClasses, row.class_name);
          pushUnique(allSubjects, row.subject_name);
        }
      }

      teacher.assigned_classes_list = allClasses;
      teacher.assigned_classes = allClasses.join(', ');
      if (allClasses.length > 0) {
        teacher.class_name = allClasses.join(', ');
      }
      if (allSubjects.length > 0) {
        teacher.subject_name = allSubjects.join(', ');
      }
    } catch (e) {
      console.error('Error fetching teacher class assignments in findAuthProfileById:', e.message);
      teacher.class_assignments = [];
      teacher.class_subject_assignments = [];
      teacher.assigned_classes_list = teacher.class_name ? [teacher.class_name] : [];
      teacher.assigned_classes = teacher.class_name || '';
    }

    return teacher;
  }

  static async deleteTeacher(id, schoolId, branchId = null) {
    const cleanBranchId = TeacherModel.parseBranchId(branchId);
    const { hardDeleteFile } = require('../utils/file.util');

    let existingPicture = null;
    let existingBranchId = null;
    let oldDocPaths = [];
    try {
      let existingSql = `SELECT picture, branch_id FROM teacher_master WHERE id = ? AND school_id = ? AND status != 4`;
      const existingParams = [id, schoolId];
      if (cleanBranchId) {
        existingSql += ` AND branch_id = ?`;
        existingParams.push(cleanBranchId);
      }
      const [tRows] = await pool.query(existingSql + ' LIMIT 1', existingParams);
      existingPicture = tRows?.[0]?.picture || null;
      existingBranchId = TeacherModel.parseBranchId(tRows?.[0]?.branch_id);

      const [docRows] = await pool.query(
        `SELECT attachments FROM teacher_document WHERE teacher_id = ? AND school_id = ? AND status != 4`,
        [id, schoolId]
      );
      oldDocPaths = (docRows || []).map((r) => (r.attachments || '').trim()).filter(Boolean);
    } catch (_) {}

    let sql = `UPDATE teacher_master SET status = 4, picture = NULL WHERE id = ? AND school_id = ? AND status != 4`;
    const params = [id, schoolId];
    if (cleanBranchId) {
      sql += ` AND branch_id = ?`;
      params.push(cleanBranchId);
    }
    const [result] = await pool.query(sql, params);
    if (!result || result.affectedRows === 0) {
      return false;
    }

    const deleteBranchId = cleanBranchId || existingBranchId || null;

    // Soft-delete teacher documents & clean up B2 files
    try {
      await pool.query(
        `UPDATE teacher_document SET status = 4, attachments = '' WHERE teacher_id = ? AND school_id = ?`,
        [id, schoolId]
      );
    } catch (_) {}

    if (existingPicture) {
      await hardDeleteFile(existingPicture, { schoolId: Number(schoolId), branchId: deleteBranchId }).catch(() => {});
    }
    for (const docPath of oldDocPaths) {
      await hardDeleteFile(docPath, { schoolId: Number(schoolId), branchId: deleteBranchId }).catch(() => {});
    }

    // Also soft-delete teacher class assignments
    try {
      await pool.query(
        `UPDATE teacher_class_assign SET status = 4 WHERE teacher_id = ? AND school_id = ?`,
        [id, schoolId]
      );
    } catch (e) {
      console.error('Error soft-deleting teacher class assignments:', e.message);
    }

    // Unassign teacher from any active routine timetable slots (branch-scoped)
    try {
      let rDelSql = `UPDATE routine SET teacher_id = NULL WHERE teacher_id = ? AND school_id = ? AND (status != 4 OR status IS NULL)`;
      const rDelParams = [id, schoolId];
      if (deleteBranchId) {
        rDelSql += ` AND branch_id = ?`;
        rDelParams.push(deleteBranchId);
      }
      await pool.query(rDelSql, rDelParams);
    } catch (e) {
      console.error('Error unassigning teacher from routines:', e.message);
    }

    return true;
  }
}

module.exports = TeacherModel;

