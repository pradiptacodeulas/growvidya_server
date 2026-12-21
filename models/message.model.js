const { pool } = require('../config/db.config');
const { hardDeleteFile } = require('../utils/file.util');
const DataScope = require('../utils/dataScope.util');

/**
 * Message Model
 * Handles database operations for real-time messaging between:
 * - Admin <-> Teacher
 * - Teacher <-> Parent
 * - Teacher <-> Student
 */
class MessageModel {
  /**
   * Ensure table columns and indexes exist
   */
  static async initTable() {
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS message (
          id INT(15) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL DEFAULT 1,
          sender INT(11) NOT NULL,
          sender_role VARCHAR(20) NOT NULL DEFAULT 'admin',
          reciver INT(11) NOT NULL,
          receiver_role VARCHAR(20) NOT NULL DEFAULT 'teacher',
          type INT(5) NOT NULL DEFAULT 1 COMMENT '1 = user/admin, 2 = teacher, 3 = students, 4 = guardian/parent',
          message TEXT DEFAULT NULL,
          file TEXT DEFAULT NULL,
          file_type VARCHAR(255) DEFAULT NULL,
          time TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          seen INT(5) NOT NULL DEFAULT 0,
          status INT(5) NOT NULL DEFAULT 1
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
      `);

      // Ensure necessary columns exist in case table was created previously without them
      const [columns] = await pool.query(`SHOW COLUMNS FROM message`);
      const colNames = columns.map((c) => c.Field);

      if (!colNames.includes('school_id')) {
        await pool.query(`ALTER TABLE message ADD COLUMN school_id INT(11) NOT NULL DEFAULT 1 AFTER id`);
      }
      if (!colNames.includes('branch_id')) {
        await pool.query(`ALTER TABLE message ADD COLUMN branch_id INT(11) NULL AFTER school_id`);
      }
      if (!colNames.includes('sender_role')) {
        await pool.query(`ALTER TABLE message ADD COLUMN sender_role VARCHAR(20) NOT NULL DEFAULT 'admin' AFTER sender`);
      }
      if (!colNames.includes('receiver_role')) {
        await pool.query(`ALTER TABLE message ADD COLUMN receiver_role VARCHAR(20) NOT NULL DEFAULT 'teacher' AFTER reciver`);
      }

      // Ensure composite indexes exist for high-speed conversation and unread queries
      const [indexes] = await pool.query(`SHOW INDEX FROM message`);
      const indexNames = indexes.map((idx) => idx.Key_name);

      if (!indexNames.includes('idx_msg_conv')) {
        await pool.query(
          `ALTER TABLE message ADD INDEX idx_msg_conv (school_id, sender, sender_role, reciver, receiver_role)`
        );
      }
      if (!indexNames.includes('idx_msg_unread')) {
        await pool.query(
          `ALTER TABLE message ADD INDEX idx_msg_unread (school_id, reciver, receiver_role, seen, status)`
        );
      }
      if (!indexNames.includes('idx_msg_time')) {
        await pool.query(
          `ALTER TABLE message ADD INDEX idx_msg_time (school_id, time)`
        );
      }
    } catch (err) {
      console.error('[MessageModel] Error ensuring table schema:', err.message);
    }
  }

  /**
   * Verify that a target user ID belongs to the given school tenant (and same branch for non-SuperAdmin callers).
   * - SuperAdmin callers (`isSuperAdmin === true`) may reach any branch in the school.
   * - Branch-scoped callers require recipient's `branch_id === branchId` (allowing SuperAdmins `admin_type = 1`
   *   when `role === 'admin'`, and allowing parents linked to an active child in `branchId` when `role === 'parent'`).
   */
  static async isUserInSchool(schoolId, role, userId, options = {}) {
    const parsedSchoolId = Number(schoolId);
    const parsedUserId = Number(userId);
    if (!parsedSchoolId || !parsedUserId) return false;

    const { branchId = null, isSuperAdmin = false } = options || {};
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const enforceBranch = !isSuperAdmin && Boolean(cleanBranchId);

    const r = String(role || '').toLowerCase();
    let sql = '';
    const params = [parsedUserId, parsedSchoolId];

    if (r === 'teacher') {
      sql = 'SELECT id FROM teacher_master WHERE id = ? AND school_id = ? AND status != 4';
      if (enforceBranch) {
        sql += ' AND branch_id = ?';
        params.push(cleanBranchId);
      }
      sql += ' LIMIT 1';
    } else if (r === 'student') {
      sql = 'SELECT id FROM student_master WHERE id = ? AND school_id = ? AND status != 4';
      if (enforceBranch) {
        sql += ' AND branch_id = ?';
        params.push(cleanBranchId);
      }
      sql += ' LIMIT 1';
    } else if (r === 'parent') {
      sql = 'SELECT p.id FROM parent_info p WHERE p.id = ? AND p.school_id = ? AND p.status != 4';
      if (enforceBranch) {
        sql += ` AND (
          p.branch_id = ?
          OR EXISTS (
            SELECT 1 FROM student_to_parent stp
            JOIN student_master s ON stp.student_id = s.id
            WHERE (stp.father_id = p.id OR stp.mother_id = p.id OR stp.guardian_id = p.id)
              AND s.school_id = p.school_id
              AND (s.status = 1 OR s.status = '1')
              AND s.branch_id = ?
          )
        )`;
        params.push(cleanBranchId, cleanBranchId);
      }
      sql += ' LIMIT 1';
    } else if (r === 'admin') {
      sql = 'SELECT id FROM user_master WHERE id = ? AND school_id = ? AND status != 4';
      if (enforceBranch) {
        sql += ' AND (branch_id = ? OR admin_type = 1)';
        params.push(cleanBranchId);
      }
      sql += ' LIMIT 1';
    } else {
      return false;
    }

    const [rows] = await pool.query(sql, params);
    return rows.length > 0;
  }

  /**
   * Save a new message
   */
  static async saveMessage({
    school_id,
    branch_id = null,
    sender,
    sender_role,
    reciver,
    receiver_role,
    message = '',
    file = null,
    file_type = null,
    type = 1,
  }) {
    if (!school_id) {
      throw new Error('school_id is required to save message');
    }

    // Map role to integer type (1 = user/admin, 2 = teacher, 3 = student, 4 = parent/guardian)
    let mappedType = type;
    if (sender_role === 'teacher') mappedType = 2;
    else if (sender_role === 'student') mappedType = 3;
    else if (sender_role === 'parent') mappedType = 4;
    else mappedType = 1;

    const sql = `
      INSERT INTO message (
        school_id, branch_id, sender, sender_role, reciver, receiver_role, type, message, file, file_type, seen, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1)
    `;

    const cleanBranchId = DataScope.parseBranchId(branch_id);

    const [result] = await pool.execute(sql, [
      Number(school_id),
      cleanBranchId,
      Number(sender),
      String(sender_role).toLowerCase(),
      Number(reciver),
      String(receiver_role).toLowerCase(),
      mappedType,
      message ? String(message) : '',
      file || null,
      file_type || null,
    ]);

    return {
      id: result.insertId,
      school_id: Number(school_id),
      branch_id: cleanBranchId,
      sender: Number(sender),
      sender_role: String(sender_role).toLowerCase(),
      reciver: Number(reciver),
      receiver_role: String(receiver_role).toLowerCase(),
      type: mappedType,
      message: message ? String(message) : '',
      file: file || null,
      file_type: file_type || null,
      time: new Date().toISOString(),
      seen: 0,
      status: 1,
    };
  }

  /**
   * Get chat history between two users
   */
  static async getConversation({
    school_id,
    user1Id,
    user1Role,
    user2Id,
    user2Role,
    limit = 50,
    offset = 0,
  }) {
    if (!school_id) {
      throw new Error('school_id is required for conversation');
    }
    const parsedLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const parsedOffset = Math.max(0, Number(offset) || 0);

    // Count total messages for pagination
    const countSql = `
      SELECT COUNT(*) AS total
      FROM message
      WHERE school_id = ?
        AND (
          (sender = ? AND sender_role = ? AND reciver = ? AND receiver_role = ?)
          OR
          (sender = ? AND sender_role = ? AND reciver = ? AND receiver_role = ?)
        )
        AND status IN (0, 1)
    `;

    const [countRows] = await pool.query(countSql, [
      Number(school_id),
      Number(user1Id),
      String(user1Role).toLowerCase(),
      Number(user2Id),
      String(user2Role).toLowerCase(),
      Number(user2Id),
      String(user2Role).toLowerCase(),
      Number(user1Id),
      String(user1Role).toLowerCase(),
    ]);

    const total = countRows[0]?.total || 0;

    // Fetch the most recent messages first (ORDER BY id DESC with limit/offset),
    // then sort ascending so the conversation renders chronologically top-to-bottom.
    const sql = `
      SELECT * FROM (
        SELECT 
          id,
          school_id,
          sender,
          sender_role,
          reciver,
          receiver_role,
          type,
          CASE 
            WHEN status = 0 THEN 'This message was deleted'
            ELSE CAST(message AS CHAR)
          END AS message,
          CASE 
            WHEN status = 0 THEN NULL
            ELSE file
          END AS file,
          CASE 
            WHEN status = 0 THEN NULL
            ELSE file_type
          END AS file_type,
          time,
          seen,
          status
        FROM message
        WHERE school_id = ?
          AND (
            (sender = ? AND sender_role = ? AND reciver = ? AND receiver_role = ?)
            OR
            (sender = ? AND sender_role = ? AND reciver = ? AND receiver_role = ?)
          )
          AND status IN (0, 1)
        ORDER BY id DESC
        LIMIT ? OFFSET ?
      ) sub
      ORDER BY sub.id ASC
    `;

    const [rows] = await pool.query(sql, [
      Number(school_id),
      Number(user1Id),
      String(user1Role).toLowerCase(),
      Number(user2Id),
      String(user2Role).toLowerCase(),
      Number(user2Id),
      String(user2Role).toLowerCase(),
      Number(user1Id),
      String(user1Role).toLowerCase(),
      parsedLimit,
      parsedOffset,
    ]);

    return { messages: rows, total };
  }

  /**
   * Mark messages as read between current user (as receiver) and sender
   */
  static async markMessagesAsRead({ school_id, currentUserId, currentUserRole, senderId, senderRole }) {
    const sql = `
      UPDATE message 
      SET seen = 1 
      WHERE school_id = ?
        AND reciver = ?
        AND receiver_role = ?
        AND sender = ?
        AND sender_role = ?
        AND seen = 0
    `;

    const [result] = await pool.execute(sql, [
      Number(school_id),
      Number(currentUserId),
      String(currentUserRole).toLowerCase(),
      Number(senderId),
      String(senderRole).toLowerCase(),
    ]);

    return result.affectedRows;
  }

  /**
   * Get all permitted contacts for a user based on their role
   */
  static async getContactsForUser({ school_id, branch_id = null, userId, role }) {
    if (!school_id) {
      throw new Error('school_id is required to fetch contacts');
    }
    const normalizedRole = String(role).toLowerCase();
    const parsedSchoolId = Number(school_id);
    const parsedUserId = Number(userId);
    const parsedBranchId = DataScope.parseBranchId(branch_id);

    let contacts = [];

    if (normalizedRole === 'admin') {
      // 1. Other Admins & Staff from user_master (excluding current logged-in admin)
      let userSql = `
        SELECT 
          u.id,
          CONCAT(TRIM(COALESCE(u.first_name, '')), ' ', TRIM(COALESCE(u.last_name, ''))) AS name,
          'admin' AS role,
          u.admin_type,
          u.picture,
          u.email,
          u.phone,
          CASE 
            WHEN u.admin_type = 1 THEN 'Super Admin'
            WHEN NULLIF(TRIM(r.role_name), '') IS NOT NULL THEN TRIM(r.role_name)
            WHEN u.admin_type = 2 THEN 'Branch Head'
            ELSE 'Staff'
          END AS role_name,
          CASE 
            WHEN u.admin_type = 1 THEN 'Super Admin'
            WHEN NULLIF(TRIM(r.role_name), '') IS NOT NULL THEN TRIM(r.role_name)
            WHEN u.admin_type = 2 THEN 'Branch Head'
            ELSE 'Staff'
          END AS designation,
          bm.branch_name
        FROM user_master u
        LEFT JOIN role_master r ON u.role = r.id
        LEFT JOIN branch_master bm ON u.branch_id = bm.id
        WHERE u.school_id = ? AND u.status = 1 AND u.id != ?
      `;
      const userParams = [parsedSchoolId, parsedUserId];
      if (parsedBranchId) {
        userSql += ` AND (u.branch_id = ? OR u.admin_type = 1)`;
        userParams.push(parsedBranchId);
      }
      userSql += ` ORDER BY u.admin_type ASC, u.first_name ASC`;
      const [admins] = await pool.query(userSql, userParams);

      // 2. Teachers from teacher_master
      let teacherSql = `
        SELECT 
          t.id,
          CONCAT(TRIM(COALESCE(t.first_name, '')), ' ', TRIM(COALESCE(t.last_name, ''))) AS name,
          'teacher' AS role,
          'Teacher' AS role_name,
          t.picture,
          t.email_address AS email,
          t.primary_contact_number AS phone,
          t.teacher_id AS code,
          COALESCE(NULLIF(CONCAT_WS(', ',
            NULLIF(TRIM(cm.class_name), ''),
            (
              SELECT GROUP_CONCAT(DISTINCT cm2.class_name ORDER BY cm2.id ASC SEPARATOR ', ')
              FROM teacher_class_assign tca
              JOIN class_master cm2 ON tca.class_id = cm2.id
              WHERE tca.teacher_id = t.id AND tca.school_id = t.school_id
                AND tca.status = 1 AND cm2.status != 4
                AND (cm.class_name IS NULL OR TRIM(cm2.class_name) != TRIM(cm.class_name))
            )
          ), ''), '') AS class_name,
          COALESCE(sec.section_name, '') AS section_name,
          COALESCE(NULLIF(CONCAT_WS(', ',
            NULLIF(TRIM(sub.subject_name), ''),
            (
              SELECT GROUP_CONCAT(DISTINCT sm.subject_name ORDER BY sm.id ASC SEPARATOR ', ')
              FROM teacher_class_assign tca
              JOIN subject_master sm ON tca.subject_id = sm.id
              WHERE tca.teacher_id = t.id AND tca.school_id = t.school_id
                AND tca.status = 1 AND sm.status != 4
                AND (sub.subject_name IS NULL OR TRIM(sm.subject_name) != TRIM(sub.subject_name))
            )
          ), ''), '') AS subject_name
        FROM teacher_master t
        LEFT JOIN class_master cm ON t.class = cm.id
        LEFT JOIN section_master sec ON t.section = sec.id
        LEFT JOIN subject_master sub ON t.subject = sub.id
        WHERE t.school_id = ? AND t.status = 1
      `;
      const teacherParams = [parsedSchoolId];
      if (parsedBranchId) {
        teacherSql += ` AND t.branch_id = ?`;
        teacherParams.push(parsedBranchId);
      }
      teacherSql += ` ORDER BY t.first_name ASC`;
      const [teachers] = await pool.query(teacherSql, teacherParams);

      // 3. Parents from parent_info
      const parentParams = [];
      let parentSql = `SELECT 
          p.id,
          CONCAT(TRIM(COALESCE(p.first_name, '')), ' ', TRIM(COALESCE(p.last_name, ''))) AS name,
          'parent' AS role,
          'Parent' AS role_name,
          p.picture,
          pm.email AS email,
          p.phone,
          (
            SELECT GROUP_CONCAT(DISTINCT CONCAT(s.first_name, ' ', s.last_name) SEPARATOR ', ')
            FROM student_to_parent stp
            JOIN student_master s ON stp.student_id = s.id
            WHERE (stp.father_id = p.id OR stp.mother_id = p.id OR stp.guardian_id = p.id)
              AND s.school_id = p.school_id
              AND (s.status = 1 OR s.status = '1')
              ${parsedBranchId ? 'AND s.branch_id = ?' : ''}
          ) AS child_name
        FROM parent_info p
        LEFT JOIN parent_master pm ON p.parent_id = pm.id
        WHERE p.school_id = ? AND p.status = 1`;
      if (parsedBranchId) {
        parentParams.push(parsedBranchId);
      }
      parentParams.push(parsedSchoolId);
      if (parsedBranchId) {
        parentSql += ` AND EXISTS (
          SELECT 1 FROM student_to_parent stp
          JOIN student_master s ON stp.student_id = s.id
          WHERE (stp.father_id = p.id OR stp.mother_id = p.id OR stp.guardian_id = p.id)
            AND s.school_id = p.school_id
            AND (s.status = 1 OR s.status = '1')
            AND s.branch_id = ?
        )`;
        parentParams.push(parsedBranchId);
      }
      parentSql += ` ORDER BY p.first_name ASC`;
      const [parents] = await pool.query(parentSql, parentParams);

      // 4. Students from student_master
      let studentSql = `
        SELECT 
          s.id,
          CONCAT(TRIM(COALESCE(s.first_name, '')), ' ', TRIM(COALESCE(s.last_name, ''))) AS name,
          'student' AS role,
          'Student' AS role_name,
          s.picture,
          s.email_address AS email,
          s.primary_contact_number AS phone,
          s.admission_number AS code,
          COALESCE(cm.class_name, '') AS class_name,
          COALESCE(sec.section_name, '') AS section_name
        FROM student_master s
        LEFT JOIN class_master cm ON s.class = cm.id
        LEFT JOIN section_master sec ON s.section = sec.id
        WHERE s.school_id = ? AND (s.status = 1 OR s.status = '1')
      `;
      const studentParams = [parsedSchoolId];
      if (parsedBranchId) {
        studentSql += ` AND s.branch_id = ?`;
        studentParams.push(parsedBranchId);
      }
      studentSql += ` ORDER BY cm.class_name ASC, s.first_name ASC`;
      const [students] = await pool.query(studentSql, studentParams);

      contacts = [...admins, ...teachers, ...parents, ...students];
    } else if (normalizedRole === 'teacher') {
      // 1. Admins & Staff
      let userSql = `
        SELECT 
          u.id,
          CONCAT(TRIM(COALESCE(u.first_name, '')), ' ', TRIM(COALESCE(u.last_name, ''))) AS name,
          'admin' AS role,
          u.admin_type,
          u.picture,
          u.email,
          u.phone,
          CASE 
            WHEN u.admin_type = 1 THEN 'Super Admin'
            WHEN NULLIF(TRIM(r.role_name), '') IS NOT NULL THEN TRIM(r.role_name)
            WHEN u.admin_type = 2 THEN 'Branch Head'
            ELSE 'Staff'
          END AS role_name,
          CASE 
            WHEN u.admin_type = 1 THEN 'Super Admin'
            WHEN NULLIF(TRIM(r.role_name), '') IS NOT NULL THEN TRIM(r.role_name)
            WHEN u.admin_type = 2 THEN 'Branch Head'
            ELSE 'Staff'
          END AS designation,
          bm.branch_name
        FROM user_master u
        LEFT JOIN role_master r ON u.role = r.id
        LEFT JOIN branch_master bm ON u.branch_id = bm.id
        WHERE u.school_id = ? AND u.status = 1
      `;
      const userParams = [parsedSchoolId];
      if (parsedBranchId) {
        userSql += ` AND (u.branch_id = ? OR u.admin_type = 1)`;
        userParams.push(parsedBranchId);
      }
      userSql += ` ORDER BY u.admin_type ASC, u.first_name ASC`;
      const [admins] = await pool.query(userSql, userParams);

      // 2. Colleague Teachers (excluding current teacher)
      let teacherSql = `
        SELECT 
          t.id,
          CONCAT(TRIM(COALESCE(t.first_name, '')), ' ', TRIM(COALESCE(t.last_name, ''))) AS name,
          'teacher' AS role,
          'Teacher' AS role_name,
          t.picture,
          t.email_address AS email,
          t.primary_contact_number AS phone,
          t.teacher_id AS code,
          COALESCE(NULLIF(CONCAT_WS(', ',
            NULLIF(TRIM(cm.class_name), ''),
            (
              SELECT GROUP_CONCAT(DISTINCT cm2.class_name ORDER BY cm2.id ASC SEPARATOR ', ')
              FROM teacher_class_assign tca
              JOIN class_master cm2 ON tca.class_id = cm2.id
              WHERE tca.teacher_id = t.id AND tca.school_id = t.school_id
                AND tca.status = 1 AND cm2.status != 4
                AND (cm.class_name IS NULL OR TRIM(cm2.class_name) != TRIM(cm.class_name))
            )
          ), ''), '') AS class_name,
          COALESCE(sec.section_name, '') AS section_name,
          COALESCE(NULLIF(CONCAT_WS(', ',
            NULLIF(TRIM(sub.subject_name), ''),
            (
              SELECT GROUP_CONCAT(DISTINCT sm.subject_name ORDER BY sm.id ASC SEPARATOR ', ')
              FROM teacher_class_assign tca
              JOIN subject_master sm ON tca.subject_id = sm.id
              WHERE tca.teacher_id = t.id AND tca.school_id = t.school_id
                AND tca.status = 1 AND sm.status != 4
                AND (sub.subject_name IS NULL OR TRIM(sm.subject_name) != TRIM(sub.subject_name))
            )
          ), ''), '') AS subject_name
        FROM teacher_master t
        LEFT JOIN class_master cm ON t.class = cm.id
        LEFT JOIN section_master sec ON t.section = sec.id
        LEFT JOIN subject_master sub ON t.subject = sub.id
        WHERE t.school_id = ? AND t.status = 1 AND t.id != ?
      `;
      const teacherParams = [parsedSchoolId, parsedUserId];
      if (parsedBranchId) {
        teacherSql += ` AND t.branch_id = ?`;
        teacherParams.push(parsedBranchId);
      }
      teacherSql += ` ORDER BY t.first_name ASC`;
      const [colleagues] = await pool.query(teacherSql, teacherParams);

      // 3. Parents
      const parentParams = [];
      let parentSql = `SELECT 
          p.id,
          CONCAT(TRIM(COALESCE(p.first_name, '')), ' ', TRIM(COALESCE(p.last_name, ''))) AS name,
          'parent' AS role,
          'Parent' AS role_name,
          p.picture,
          pm.email AS email,
          p.phone,
          (
            SELECT GROUP_CONCAT(DISTINCT CONCAT(s.first_name, ' ', s.last_name) SEPARATOR ', ')
            FROM student_to_parent stp
            JOIN student_master s ON stp.student_id = s.id
            WHERE (stp.father_id = p.id OR stp.mother_id = p.id OR stp.guardian_id = p.id)
              AND s.school_id = p.school_id
              AND (s.status = 1 OR s.status = '1')
              ${parsedBranchId ? 'AND s.branch_id = ?' : ''}
          ) AS child_name
        FROM parent_info p
        LEFT JOIN parent_master pm ON p.parent_id = pm.id
        WHERE p.school_id = ? AND p.status = 1`;
      if (parsedBranchId) {
        parentParams.push(parsedBranchId);
      }
      parentParams.push(parsedSchoolId);
      if (parsedBranchId) {
        parentSql += ` AND EXISTS (
          SELECT 1 FROM student_to_parent stp
          JOIN student_master s ON stp.student_id = s.id
          WHERE (stp.father_id = p.id OR stp.mother_id = p.id OR stp.guardian_id = p.id)
            AND s.school_id = p.school_id
            AND (s.status = 1 OR s.status = '1')
            AND s.branch_id = ?
        )`;
        parentParams.push(parsedBranchId);
      }
      parentSql += ` ORDER BY p.first_name ASC`;
      const [parents] = await pool.query(parentSql, parentParams);

      // 4. Students
      let studentSql = `
        SELECT 
          s.id,
          CONCAT(TRIM(COALESCE(s.first_name, '')), ' ', TRIM(COALESCE(s.last_name, ''))) AS name,
          'student' AS role,
          'Student' AS role_name,
          s.picture,
          s.email_address AS email,
          s.primary_contact_number AS phone,
          s.admission_number AS code,
          COALESCE(cm.class_name, '') AS class_name,
          COALESCE(sec.section_name, '') AS section_name
        FROM student_master s
        LEFT JOIN class_master cm ON s.class = cm.id
        LEFT JOIN section_master sec ON s.section = sec.id
        WHERE s.school_id = ? AND (s.status = 1 OR s.status = '1')
      `;
      const studentParams = [parsedSchoolId];
      if (parsedBranchId) {
        studentSql += ` AND s.branch_id = ?`;
        studentParams.push(parsedBranchId);
      }
      studentSql += ` ORDER BY cm.class_name ASC, s.first_name ASC`;
      const [students] = await pool.query(studentSql, studentParams);

      contacts = [...admins, ...colleagues, ...parents, ...students];
    } else if (normalizedRole === 'parent') {
      // 1. Teachers
      let teacherSql = `
        SELECT 
          t.id,
          CONCAT(TRIM(COALESCE(t.first_name, '')), ' ', TRIM(COALESCE(t.last_name, ''))) AS name,
          'teacher' AS role,
          'Teacher' AS role_name,
          t.picture,
          t.email_address AS email,
          t.primary_contact_number AS phone,
          t.teacher_id AS code,
          COALESCE(NULLIF(CONCAT_WS(', ',
            NULLIF(TRIM(cm.class_name), ''),
            (
              SELECT GROUP_CONCAT(DISTINCT cm2.class_name ORDER BY cm2.id ASC SEPARATOR ', ')
              FROM teacher_class_assign tca
              JOIN class_master cm2 ON tca.class_id = cm2.id
              WHERE tca.teacher_id = t.id AND tca.school_id = t.school_id
                AND tca.status = 1 AND cm2.status != 4
                AND (cm.class_name IS NULL OR TRIM(cm2.class_name) != TRIM(cm.class_name))
            )
          ), ''), '') AS class_name,
          COALESCE(sec.section_name, '') AS section_name,
          COALESCE(NULLIF(CONCAT_WS(', ',
            NULLIF(TRIM(sub.subject_name), ''),
            (
              SELECT GROUP_CONCAT(DISTINCT sm.subject_name ORDER BY sm.id ASC SEPARATOR ', ')
              FROM teacher_class_assign tca
              JOIN subject_master sm ON tca.subject_id = sm.id
              WHERE tca.teacher_id = t.id AND tca.school_id = t.school_id
                AND tca.status = 1 AND sm.status != 4
                AND (sub.subject_name IS NULL OR TRIM(sm.subject_name) != TRIM(sub.subject_name))
            )
          ), ''), '') AS subject_name
        FROM teacher_master t
        LEFT JOIN class_master cm ON t.class = cm.id
        LEFT JOIN section_master sec ON t.section = sec.id
        LEFT JOIN subject_master sub ON t.subject = sub.id
        WHERE t.school_id = ? AND t.status = 1
      `;
      const teacherParams = [parsedSchoolId];
      if (parsedBranchId) {
        teacherSql += ` AND t.branch_id = ?`;
        teacherParams.push(parsedBranchId);
      }
      teacherSql += ` ORDER BY t.first_name ASC`;
      const [teachers] = await pool.query(teacherSql, teacherParams);

      // 2. Admins & Staff
      let userSql = `
        SELECT 
          u.id,
          CONCAT(TRIM(COALESCE(u.first_name, '')), ' ', TRIM(COALESCE(u.last_name, ''))) AS name,
          'admin' AS role,
          u.admin_type,
          u.picture,
          u.email,
          u.phone,
          CASE 
            WHEN u.admin_type = 1 THEN 'Super Admin'
            WHEN NULLIF(TRIM(r.role_name), '') IS NOT NULL THEN TRIM(r.role_name)
            WHEN u.admin_type = 2 THEN 'Branch Head'
            ELSE 'Staff'
          END AS role_name,
          CASE 
            WHEN u.admin_type = 1 THEN 'Super Admin'
            WHEN NULLIF(TRIM(r.role_name), '') IS NOT NULL THEN TRIM(r.role_name)
            WHEN u.admin_type = 2 THEN 'Branch Head'
            ELSE 'Staff'
          END AS designation,
          bm.branch_name
        FROM user_master u
        LEFT JOIN role_master r ON u.role = r.id
        LEFT JOIN branch_master bm ON u.branch_id = bm.id
        WHERE u.school_id = ? AND u.status = 1
      `;
      const userParams = [parsedSchoolId];
      if (parsedBranchId) {
        userSql += ` AND (u.branch_id = ? OR u.admin_type = 1)`;
        userParams.push(parsedBranchId);
      }
      userSql += ` ORDER BY u.admin_type ASC, u.first_name ASC`;
      const [admins] = await pool.query(userSql, userParams);

      contacts = [...teachers, ...admins];
    } else if (normalizedRole === 'student') {
      // 1. Teachers
      let teacherSql = `
        SELECT 
          t.id,
          CONCAT(TRIM(COALESCE(t.first_name, '')), ' ', TRIM(COALESCE(t.last_name, ''))) AS name,
          'teacher' AS role,
          'Teacher' AS role_name,
          t.picture,
          t.email_address AS email,
          t.primary_contact_number AS phone,
          t.teacher_id AS code,
          COALESCE(NULLIF(CONCAT_WS(', ',
            NULLIF(TRIM(cm.class_name), ''),
            (
              SELECT GROUP_CONCAT(DISTINCT cm2.class_name ORDER BY cm2.id ASC SEPARATOR ', ')
              FROM teacher_class_assign tca
              JOIN class_master cm2 ON tca.class_id = cm2.id
              WHERE tca.teacher_id = t.id AND tca.school_id = t.school_id
                AND tca.status = 1 AND cm2.status != 4
                AND (cm.class_name IS NULL OR TRIM(cm2.class_name) != TRIM(cm.class_name))
            )
          ), ''), '') AS class_name,
          COALESCE(sec.section_name, '') AS section_name,
          COALESCE(NULLIF(CONCAT_WS(', ',
            NULLIF(TRIM(sub.subject_name), ''),
            (
              SELECT GROUP_CONCAT(DISTINCT sm.subject_name ORDER BY sm.id ASC SEPARATOR ', ')
              FROM teacher_class_assign tca
              JOIN subject_master sm ON tca.subject_id = sm.id
              WHERE tca.teacher_id = t.id AND tca.school_id = t.school_id
                AND tca.status = 1 AND sm.status != 4
                AND (sub.subject_name IS NULL OR TRIM(sm.subject_name) != TRIM(sub.subject_name))
            )
          ), ''), '') AS subject_name
        FROM teacher_master t
        LEFT JOIN class_master cm ON t.class = cm.id
        LEFT JOIN section_master sec ON t.section = sec.id
        LEFT JOIN subject_master sub ON t.subject = sub.id
        WHERE t.school_id = ? AND t.status = 1
      `;
      const teacherParams = [parsedSchoolId];
      if (parsedBranchId) {
        teacherSql += ` AND t.branch_id = ?`;
        teacherParams.push(parsedBranchId);
      }
      teacherSql += ` ORDER BY t.first_name ASC`;
      const [teachers] = await pool.query(teacherSql, teacherParams);

      // 2. Admins & Staff
      let userSql = `
        SELECT 
          u.id,
          CONCAT(TRIM(COALESCE(u.first_name, '')), ' ', TRIM(COALESCE(u.last_name, ''))) AS name,
          'admin' AS role,
          u.admin_type,
          u.picture,
          u.email,
          u.phone,
          CASE 
            WHEN u.admin_type = 1 THEN 'Super Admin'
            WHEN NULLIF(TRIM(r.role_name), '') IS NOT NULL THEN TRIM(r.role_name)
            WHEN u.admin_type = 2 THEN 'Branch Head'
            ELSE 'Staff'
          END AS role_name,
          CASE 
            WHEN u.admin_type = 1 THEN 'Super Admin'
            WHEN NULLIF(TRIM(r.role_name), '') IS NOT NULL THEN TRIM(r.role_name)
            WHEN u.admin_type = 2 THEN 'Branch Head'
            ELSE 'Staff'
          END AS designation,
          bm.branch_name
        FROM user_master u
        LEFT JOIN role_master r ON u.role = r.id
        LEFT JOIN branch_master bm ON u.branch_id = bm.id
        WHERE u.school_id = ? AND u.status = 1
      `;
      const userParams = [parsedSchoolId];
      if (parsedBranchId) {
        userSql += ` AND (u.branch_id = ? OR u.admin_type = 1)`;
        userParams.push(parsedBranchId);
      }
      userSql += ` ORDER BY u.admin_type ASC, u.first_name ASC`;
      const [admins] = await pool.query(userSql, userParams);

      contacts = [...teachers, ...admins];
    }

    // Now enrich each contact with last_message, last_message_time, and unread_count
    if (contacts.length === 0) return [];

    // 1. Query unread counts grouped by sender
    const [unreadRows] = await pool.query(
      `SELECT sender, sender_role, COUNT(*) AS unread_count
       FROM message
       WHERE school_id = ?
         AND reciver = ?
         AND receiver_role = ?
         AND seen = 0
         AND status = 1
       GROUP BY sender, sender_role`,
      [parsedSchoolId, parsedUserId, normalizedRole]
    );

    const unreadCountMap = new Map();
    for (const r of unreadRows) {
      unreadCountMap.set(`${r.sender_role}_${r.sender}`, Number(r.unread_count));
    }

    // 2. Query only the latest message for each conversation using MAX(id)
    const [latestMessages] = await pool.query(
      `SELECT 
        m.id,
        m.sender,
        m.sender_role,
        m.reciver,
        m.receiver_role,
        CASE 
          WHEN m.status = 0 THEN 'This message was deleted'
          ELSE CAST(m.message AS CHAR)
        END AS message,
        CASE 
          WHEN m.status = 0 THEN NULL
          ELSE m.file
        END AS file,
        m.file_type,
        m.time,
        m.seen,
        m.status
      FROM message m
      INNER JOIN (
        SELECT MAX(id) AS max_id
        FROM message
        WHERE school_id = ?
          AND (
            (sender = ? AND sender_role = ?)
            OR 
            (reciver = ? AND receiver_role = ?)
          )
          AND status IN (0, 1)
        GROUP BY 
          CASE 
            WHEN sender = ? AND sender_role = ? THEN CONCAT(receiver_role, '_', reciver)
            ELSE CONCAT(sender_role, '_', sender)
          END
      ) latest ON m.id = latest.max_id`,
      [
        parsedSchoolId,
        parsedUserId,
        normalizedRole,
        parsedUserId,
        normalizedRole,
        parsedUserId,
        normalizedRole,
      ]
    );

    const lastMessageMap = new Map();
    for (const msg of latestMessages) {
      const isOutgoing = msg.sender === parsedUserId && msg.sender_role === normalizedRole;
      const contactKey = isOutgoing
        ? `${msg.receiver_role}_${msg.reciver}`
        : `${msg.sender_role}_${msg.sender}`;

      const previewText = msg.status === 0
        ? '🚫 This message was deleted'
        : (msg.message || (msg.file ? '📎 Attachment' : ''));

      lastMessageMap.set(contactKey, {
        message: previewText,
        time: msg.time,
        seen: msg.seen,
        isOutgoing,
        isDeleted: msg.status === 0,
      });
    }

    // Attach enriched data to each contact
    const enrichedContacts = contacts.map((c) => {
      const key = `${c.role}_${c.id}`;
      const lastMsg = lastMessageMap.get(key) || null;
      const unreadCount = unreadCountMap.get(key) || 0;

      return {
        ...c,
        last_message: lastMsg?.message || null,
        last_message_time: lastMsg?.time || null,
        last_message_seen: lastMsg?.seen ?? null,
        last_message_is_outgoing: lastMsg?.isOutgoing ?? false,
        unread_count: unreadCount,
      };
    });

    // Sort contacts: those with recent messages first, then alphabetically
    enrichedContacts.sort((a, b) => {
      if (a.last_message_time && b.last_message_time) {
        return new Date(b.last_message_time) - new Date(a.last_message_time);
      }
      if (a.last_message_time) return -1;
      if (b.last_message_time) return 1;
      return (a.name || '').localeCompare(b.name || '');
    });

    return enrichedContacts;
  }

  /**
   * Get total unread count for current user
   */
  static async getTotalUnreadCount({ school_id, userId, role }) {
    if (!school_id) throw new Error('school_id is required');
    const sql = `
      SELECT COUNT(*) AS total
      FROM message
      WHERE school_id = ?
        AND reciver = ?
        AND receiver_role = ?
        AND seen = 0
        AND status = 1
    `;

    const [rows] = await pool.query(sql, [
      Number(school_id),
      Number(userId),
      String(role).toLowerCase(),
    ]);

    return rows[0]?.total || 0;
  }

  /**
   * Get unread message count and distinct unread conversation count using idx_msg_unread
   */
  static async getUnreadSummary({ school_id, userId, role }) {
    if (!school_id) throw new Error('school_id is required');
    const sql = `
      SELECT COUNT(*) AS unreadCount, COUNT(DISTINCT CONCAT(sender_role, '_', sender)) AS unreadConversations
      FROM message
      WHERE school_id = ? AND reciver = ? AND receiver_role = ? AND seen = 0 AND status = 1
    `;

    const [rows] = await pool.query(sql, [
      Number(school_id),
      Number(userId),
      String(role).toLowerCase(),
    ]);

    return {
      unreadCount: Number(rows[0]?.unreadCount || 0),
      unreadConversations: Number(rows[0]?.unreadConversations || 0),
    };
  }

  /**
   * Mark all unread active incoming messages as read for the current user
   */
  static async markAllMessagesAsRead({ school_id, currentUserId, currentUserRole }) {
    if (!school_id) throw new Error('school_id is required');
    const parsedSchoolId = Number(school_id);
    const parsedUserId = Number(currentUserId);
    const normalizedRole = String(currentUserRole).toLowerCase();

    const [senderRows] = await pool.query(
      `SELECT DISTINCT sender, sender_role
       FROM message
       WHERE school_id = ? AND reciver = ? AND receiver_role = ? AND seen = 0 AND status = 1`,
      [parsedSchoolId, parsedUserId, normalizedRole]
    );

    const [result] = await pool.execute(
      `UPDATE message
       SET seen = 1
       WHERE school_id = ? AND reciver = ? AND receiver_role = ? AND seen = 0 AND status = 1`,
      [parsedSchoolId, parsedUserId, normalizedRole]
    );

    const senders = (senderRows || []).map((row) => ({
      senderId: Number(row.sender),
      senderRole: String(row.sender_role).toLowerCase(),
    }));

    return {
      affectedRows: Number(result.affectedRows || 0),
      senders,
    };
  }

  /**
   * Mark a conversation as unread by setting seen = 0 on the latest active incoming message
   */
  static async markConversationAsUnread({
    school_id,
    currentUserId,
    currentUserRole,
    senderId,
    senderRole,
  }) {
    if (!school_id) throw new Error('school_id is required');
    const parsedSchoolId = Number(school_id);
    const parsedUserId = Number(currentUserId);
    const normalizedUserRole = String(currentUserRole).toLowerCase();
    const parsedSenderId = Number(senderId);
    const normalizedSenderRole = String(senderRole).toLowerCase();

    const [latestRows] = await pool.query(
      `SELECT id
       FROM message
       WHERE school_id = ?
         AND reciver = ?
         AND receiver_role = ?
         AND sender = ?
         AND sender_role = ?
         AND status = 1
       ORDER BY id DESC
       LIMIT 1`,
      [parsedSchoolId, parsedUserId, normalizedUserRole, parsedSenderId, normalizedSenderRole]
    );

    if (!latestRows || latestRows.length === 0) {
      return { affectedRows: 0, messageId: null };
    }

    const messageId = Number(latestRows[0].id);
    const [result] = await pool.execute(
      `UPDATE message
       SET seen = 0
       WHERE id = ? AND school_id = ?`,
      [messageId, parsedSchoolId]
    );

    return {
      affectedRows: Number(result.affectedRows || 0),
      messageId,
    };
  }

  /**
   * Delete a message (soft delete)
   */
  static async deleteMessage({ school_id, messageId, userId, role, branchId = null, isSuperAdmin = false }) {
    if (!school_id) throw new Error('school_id is required');
    const parsedId = Number(messageId);
    if (!parsedId) throw new Error('Invalid message ID');

    // 1. Fetch message
    const [rows] = await pool.query(
      `SELECT id, school_id, branch_id, sender, sender_role, reciver, receiver_role, message, file, status
       FROM message
       WHERE id = ? AND school_id = ?`,
      [parsedId, Number(school_id)]
    );

    if (!rows || rows.length === 0) {
      return { success: false, notFound: true, message: 'Message not found.' };
    }

    const msg = rows[0];

    // Check if already deleted
    if (msg.status === 0) {
      return { success: false, alreadyDeleted: true, message: 'Message is already deleted.' };
    }

    // Permission check: Sender, SuperAdmin, or same-branch Admin
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const isSender =
      Number(msg.sender) === Number(userId) &&
      String(msg.sender_role).toLowerCase() === String(role).toLowerCase();
    const isAdmin = String(role).toLowerCase() === 'admin';
    const isSameBranchAdmin =
      isAdmin &&
      Boolean(cleanBranchId) &&
      msg.branch_id !== null &&
      Number(msg.branch_id) === cleanBranchId;

    if (!isSender && !isSuperAdmin && !isSameBranchAdmin) {
      return { success: false, forbidden: true, message: 'You are not authorized to delete this message.' };
    }

    // 2. Perform soft-delete (status = 0) and clean up attached cloud file
    let delSql = `UPDATE message SET status = 0, file = NULL WHERE id = ? AND school_id = ?`;
    const delParams = [parsedId, Number(school_id)];
    if (!isSender && !isSuperAdmin && isSameBranchAdmin) {
      delSql += ` AND branch_id = ?`;
      delParams.push(cleanBranchId);
    }
    const [delResult] = await pool.query(delSql, delParams);

    if (delResult.affectedRows > 0 && msg.file) {
      await hardDeleteFile(msg.file, { schoolId: Number(school_id) }).catch((err) =>
        console.error('[MessageModel.deleteMessage] Error deleting B2 attachment:', err.message)
      );
    }

    return {
      success: true,
      deletedMessage: {
        id: msg.id,
        sender: msg.sender,
        sender_role: msg.sender_role,
        reciver: msg.reciver,
        receiver_role: msg.receiver_role,
        deletedBy: userId,
        deletedByRole: role,
      },
    };
  }
}

module.exports = MessageModel;
