const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');
const ApiResponse = require('../utils/api.response');

class TeacherHostelController {
  static getTeacherId(req) {
    return req.user?.teacherId || req.user?.userId || req.user?.id;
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

  static async resolveTeacherBranchId(req, schoolId, teacherId) {
    let branchId = DataScope.parseBranchId(req.branchId || req.user?.branch_id || req.user?.branchId);
    if (!branchId && teacherId && schoolId) {
      try {
        const [rows] = await pool.query(
          'SELECT branch_id FROM teacher_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1',
          [teacherId, schoolId]
        );
        if (rows && rows[0]?.branch_id) {
          branchId = DataScope.parseBranchId(rows[0].branch_id);
        }
      } catch (_) {}
    }
    return branchId;
  }

  /**
   * Get Hostels strictly assigned to the logged-in teacher
   */
  static async getMyAssignedHostel(req, res, next) {
    try {
      const teacherId = TeacherHostelController.getTeacherId(req);
      const schoolId = TeacherHostelController.getSchoolId(req);
      const branchId = await TeacherHostelController.resolveTeacherBranchId(req, schoolId, teacherId);

      // Query assigned hostel(s) for this specific teacher
      let query = `SELECT 
           th.id,
           th.teacher_id,
           th.academic_year AS academic_year_id,
           th.hostel_name AS hostel_id,
           th.room_number AS room_id,
           th.status,
           th.created_at,
           hnm.hostel_name,
           hnm.hostel_fee,
           hrm.room_number,
           aym.academic_year AS academic_year_label
         FROM teacher_hostel th
         LEFT JOIN hostel_name_master hnm ON th.hostel_name = hnm.id
         LEFT JOIN hostel_room_master hrm ON th.room_number = hrm.id
         LEFT JOIN academic_year_master aym ON th.academic_year = aym.id
         WHERE th.teacher_id = ? 
           AND th.school_id = ?
           AND (th.status = 1 OR th.status IS NULL)`;
      const params = [teacherId, schoolId];
      if (branchId) {
        query += ` AND COALESCE(th.branch_id, hnm.branch_id, hrm.branch_id) = ?
                   AND (hnm.id IS NULL OR hnm.branch_id = ?)
                   AND (hrm.id IS NULL OR hrm.branch_id = ?)`;
        params.push(Number(branchId), Number(branchId), Number(branchId));
      }
      query += ` ORDER BY th.id DESC`;

      const [assignedHostels] = await pool.query(query, params);

      return ApiResponse.success(res, 'Assigned hostel fetched successfully', {
        hostels: assignedHostels || [],
        assigned_hostel: assignedHostels && assignedHostels.length > 0 ? assignedHostels[0] : null,
      });
    } catch (error) {
      console.error('Error in TeacherHostelController.getMyAssignedHostel:', error);
      next(error);
    }
  }
}

module.exports = TeacherHostelController;
