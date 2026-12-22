const StaffModel = require('../models/staff.model');
const ApiResponse = require('../utils/api.response');
const DataScope = require('../utils/dataScope.util');
const { pool } = require('../config/db.config');

class AdminStaffController {
  static async validateStaffRole(schoolId, roleId) {
    const parsedRoleId = Number(roleId);
    if (!Number.isInteger(parsedRoleId) || parsedRoleId <= 0) {
      return false;
    }
    const [rows] = await pool.query(
      `SELECT id FROM role_master WHERE id = ? AND school_id = ? AND status != 4 AND IFNULL(is_system_role, 0) = 0 LIMIT 1`,
      [parsedRoleId, schoolId]
    );
    return Array.isArray(rows) && rows.length > 0;
  }
  static async getAllStaff(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const paramsSrc = { ...req.query, ...req.body };

      const search = paramsSrc.search || paramsSrc.name || '';
      const role = paramsSrc.role || paramsSrc.role_id || '';
      const status = paramsSrc.status !== undefined ? paramsSrc.status : '';
      const branchId = scope.branchId;
      const page = paramsSrc.page || 1;
      const limit = paramsSrc.limit || 12;
      const offset = (Number(page) - 1) * Number(limit);

      const { staff, total } = await StaffModel.getAll(schoolId, {
        search: String(search).trim(),
        role,
        status,
        branchId,
        isSuperAdmin: scope.isSuperAdmin,
        limit: Number(limit),
        offset,
      });

      return ApiResponse.success(res, 'Staff members fetched successfully.', {
        staff,
        pagination: {
          total,
          page: Number(page),
          limit: Number(limit),
          totalPages: Math.ceil(total / Number(limit)) || 1,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getStaffById(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const lookupBranchId = scope.isSuperAdmin ? null : scope.branchId;
      const staffId = req.params.id;

      const staffMember = await StaffModel.getById(staffId, schoolId, lookupBranchId, {
        isSuperAdmin: scope.isSuperAdmin,
        excludeSuperAdmin: true,
      });

      if (!staffMember) {
        return ApiResponse.error(res, 'Staff member record not found.', null, 404);
      }

      return ApiResponse.success(res, 'Staff member details fetched successfully.', {
        staff: staffMember,
      });
    } catch (error) {
      next(error);
    }
  }

  static async checkEmail(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      const email = req.body?.email || req.query?.email || '';
      const excludeId = req.body?.exclude_id || req.query?.exclude_id || null;
      if (!email) {
        return ApiResponse.success(res, 'Email is valid.', { exists: false });
      }
      const exists = await StaffModel.checkEmail(schoolId, email, excludeId, branchId);
      return ApiResponse.success(res, exists ? 'Email address already exists.' : 'Email is available.', {
        exists,
        message: exists ? 'Email address already registered' : '',
      });
    } catch (error) {
      next(error);
    }
  }

  static async checkPhone(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      const phone = req.body?.phone || req.query?.phone || '';
      const excludeId = req.body?.exclude_id || req.query?.exclude_id || null;
      if (!phone) {
        return ApiResponse.success(res, 'Phone is valid.', { exists: false });
      }
      const exists = await StaffModel.checkPhone(schoolId, phone, excludeId, branchId);
      return ApiResponse.success(res, exists ? 'Mobile number already exists.' : 'Mobile number is available.', {
        exists,
        message: exists ? 'Mobile number already registered' : '',
      });
    } catch (error) {
      next(error);
    }
  }

  static async checkDuplicate(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const branchId = scope.branchId;
      const email = req.body?.email || req.query?.email || '';
      const phone = req.body?.phone || req.query?.phone || '';
      const excludeId = req.body?.exclude_id || req.query?.exclude_id || null;

      const { isEmailDuplicate, isPhoneDuplicate } = await StaffModel.checkDuplicate(
        schoolId,
        { email, phone },
        excludeId,
        branchId
      );

      return ApiResponse.success(res, 'Duplicate check completed.', {
        isEmailDuplicate,
        isPhoneDuplicate,
        message: isEmailDuplicate
          ? 'Email address already registered'
          : isPhoneDuplicate
          ? 'Mobile number already registered'
          : '',
      });
    } catch (error) {
      next(error);
    }
  }

  static async createStaff(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const { admin_type: _ignoredAdminType, ...data } = req.body || {};

      if (!data.first_name || !data.last_name) {
        return ApiResponse.error(res, 'First name and Last name are required.', null, 400);
      }
      if (!data.email) {
        return ApiResponse.error(res, 'Email address is required.', null, 400);
      }
      if (!data.role) {
        return ApiResponse.error(res, 'Role is required.', null, 400);
      }
      const isValidRole = await AdminStaffController.validateStaffRole(schoolId, data.role);
      if (!isValidRole) {
        return ApiResponse.error(res, 'Invalid or unauthorized role selected.', null, 400);
      }
      const parsedGender = Number(data.gender);
      if (!parsedGender || Number.isNaN(parsedGender)) {
        return ApiResponse.error(res, 'Gender is required.', null, 400);
      }

      const branchId = await scope.resolveBranchForCreate(data.branch_id || data.branchId);
      const createdStaff = await StaffModel.create(schoolId, {
        ...data,
        role: Number(data.role),
        admin_type: 2,
        branch_id: branchId,
      });
      return ApiResponse.success(res, 'Staff member registered successfully.', {
        staff: createdStaff,
      }, 201);
    } catch (error) {
      next(error);
    }
  }

  static async updateStaff(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const staffId = req.params.id;
      const {
        admin_type: _ignoredAdminType,
        branch_id: rawBranchId,
        branchId: rawBranchIdCamel,
        ...data
      } = req.body || {};

      if (data.gender !== undefined) {
        const parsedGender = Number(data.gender);
        if (!parsedGender || Number.isNaN(parsedGender)) {
          return ApiResponse.error(res, 'Gender is required.', null, 400);
        }
      }

      if (data.role !== undefined) {
        const isValidRole = await AdminStaffController.validateStaffRole(schoolId, data.role);
        if (!isValidRole) {
          return ApiResponse.error(res, 'Invalid or unauthorized role selected.', null, 400);
        }
        data.role = Number(data.role);
      }

      let targetBranchId = undefined;
      if (rawBranchId !== undefined || rawBranchIdCamel !== undefined) {
        const rawCandidate = rawBranchId !== undefined ? rawBranchId : rawBranchIdCamel;
        const parsedCandidate = DataScope.parseBranchId(rawCandidate);
        if (!scope.isSuperAdmin) {
          if (parsedCandidate && scope.branchId && parsedCandidate !== Number(scope.branchId)) {
            return ApiResponse.error(res, 'Only Super Admin can reassign staff to a different branch.', null, 403);
          }
        } else if (rawCandidate !== null && String(rawCandidate).trim() !== '') {
          if (!parsedCandidate) {
            return ApiResponse.error(res, 'Invalid branch selected for this school.', null, 400);
          }
          targetBranchId = await scope.resolveBranchForCreate(parsedCandidate);
        }
      }

      // Super Admin owns all branches in the school and may reassign a staff member across branches;
      // pass lookupBranchId = null for Super Admin so changing branch_id does not cause a 404 on lookup.
      const lookupBranchId = scope.isSuperAdmin ? null : scope.branchId;

      const updatedStaff = await StaffModel.update(
        staffId,
        schoolId,
        {
          ...data,
          ...(targetBranchId !== undefined ? { branch_id: targetBranchId } : {}),
        },
        lookupBranchId,
        {
          isSuperAdmin: scope.isSuperAdmin,
          excludeSuperAdmin: true,
        }
      );

      if (!updatedStaff) {
        return ApiResponse.error(res, 'Staff member record not found or could not be updated.', null, 404);
      }

      return ApiResponse.success(res, 'Staff member details updated successfully.', {
        staff: updatedStaff,
      });
    } catch (error) {
      next(error);
    }
  }

  static async deleteStaff(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const staffId = req.params.id;
      const lookupBranchId = scope.isSuperAdmin ? null : scope.branchId;

      const success = await StaffModel.delete(staffId, schoolId, lookupBranchId, {
        isSuperAdmin: scope.isSuperAdmin,
      });

      if (!success) {
        return ApiResponse.error(res, 'Staff member not found or already deleted.', null, 404);
      }

      return ApiResponse.success(res, 'Staff member deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async getRoles(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const roles = await StaffModel.getRoles(scope.schoolId, { isSuperAdmin: scope.isSuperAdmin });
      return ApiResponse.success(res, 'Staff roles fetched successfully.', { roles });
    } catch (error) {
      next(error);
    }
  }

  static async getOptions(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const branchId = scope.branchId;
      const options = await StaffModel.getOptions(scope.schoolId, branchId, { isSuperAdmin: scope.isSuperAdmin });
      return ApiResponse.success(res, 'Staff options fetched successfully.', options);
    } catch (error) {
      next(error);
    }
  }

  static async getStates(req, res, next) {
    try {
      const countryId = req.params.countryId || req.query.country_id;
      const states = await StaffModel.getStates(countryId);
      return ApiResponse.success(res, 'States fetched successfully.', { states });
    } catch (error) {
      next(error);
    }
  }

  static async getCities(req, res, next) {
    try {
      const stateId = req.params.stateId || req.query.state_id;
      const cities = await StaffModel.getCities(stateId);
      return ApiResponse.success(res, 'Cities fetched successfully.', { cities });
    } catch (error) {
      next(error);
    }
  }

  static async getRooms(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const hostelId = req.params.hostelId || req.query.hostel_id;
      const rooms = await StaffModel.getRooms(hostelId, scope.schoolId, scope.branchId);
      return ApiResponse.success(res, 'Hostel rooms fetched successfully.', { rooms });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = AdminStaffController;
