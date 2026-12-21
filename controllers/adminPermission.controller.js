const PermissionModel = require('../models/permission.model');
const ApiResponse = require('../utils/api.response');
const DataScope = require('../utils/dataScope.util');

class AdminPermissionController {
  static isSchoolSuperAdmin(req) {
    const adminType = Number(req.user?.adminType ?? req.user?.admin_type);
    return req.isSuperAdmin === true || adminType === 1;
  }

  // ==========================================
  // 1. ROLES
  // ==========================================

  static async getAllRoles(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      // Roles & Permissions are school-wide; keep user_count school-wide for Super Admin regardless of active navbar branch
      const roleBranchScope = scope.isSuperAdmin ? null : scope.branchId;
      const roles = await PermissionModel.getAllRoles(scope.schoolId, roleBranchScope);
      return ApiResponse.success(res, 'Roles fetched successfully.', { roles });
    } catch (error) {
      next(error);
    }
  }

  static async getRolePermissions(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const { roleId } = req.params;
      const schoolId = scope.schoolId;

      const role = await PermissionModel.getRoleById(roleId, schoolId);
      if (!role) {
        return ApiResponse.error(res, 'Role not found.', null, 404);
      }

      const allModules = await PermissionModel.getAllDefinedModules();
      const existingPermissions = await PermissionModel.getPermissionsByRoleId(roleId);

      const isSuperAdminRole = Boolean(role.is_system_role);

      // Create a fast lookup map for exact permissions stored in the database
      const permissionMap = {};
      existingPermissions.forEach((p) => {
        permissionMap[p.module] = {
          add_access: Boolean(Number(p.add_access)),
          view_access: Boolean(Number(p.view_access)),
          edit_access: Boolean(Number(p.edit_access)),
          delete_access: Boolean(Number(p.delete_access)),
        };
      });

      // Group modules by section with their actual database values (or full access if Super Admin)
      const grouped = {};
      allModules.forEach((mod) => {
        let section = 'General';
        let name = mod;
        if (mod.includes('/')) {
          const parts = mod.split('/');
          section = parts[0];
          name = parts.slice(1).join('/');
        }

        // Format section title
        const sectionTitle = section.charAt(0).toUpperCase() + section.slice(1);

        if (!grouped[sectionTitle]) {
          grouped[sectionTitle] = [];
        }

        const perm = isSuperAdminRole
          ? {
              add_access: true,
              view_access: true,
              edit_access: true,
              delete_access: true,
            }
          : permissionMap[mod] || {
              add_access: false,
              view_access: false,
              edit_access: false,
              delete_access: false,
            };

        grouped[sectionTitle].push({
          fullModule: mod,
          name: name,
          ...perm,
        });
      });

      return ApiResponse.success(res, 'Role permissions retrieved.', {
        role: {
          ...role,
          is_system_role: isSuperAdminRole,
        },
        groupedModules: grouped,
        rawPermissions: existingPermissions,
      });
    } catch (error) {
      next(error);
    }
  }

  static async getAllModules(req, res, next) {
    try {
      const allModules = await PermissionModel.getAllDefinedModules();

      const grouped = {};
      allModules.forEach((mod) => {
        let section = 'General';
        let name = mod;
        if (mod.includes('/')) {
          const parts = mod.split('/');
          section = parts[0];
          name = parts.slice(1).join('/');
        }

        const sectionTitle = section.charAt(0).toUpperCase() + section.slice(1);
        if (!grouped[sectionTitle]) {
          grouped[sectionTitle] = [];
        }

        grouped[sectionTitle].push({
          fullModule: mod,
          name: name,
          add_access: false,
          view_access: false,
          edit_access: false,
          delete_access: false,
        });
      });

      return ApiResponse.success(res, 'System modules retrieved.', {
        groupedModules: grouped,
        totalModules: allModules.length,
      });
    } catch (error) {
      next(error);
    }
  }

  // ==========================================
  // 2. SAVE ROLE & PERMISSION MATRIX
  // ==========================================

  static async saveRoleAndPermissions(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;

      if (!AdminPermissionController.isSchoolSuperAdmin(req)) {
        return ApiResponse.error(
          res,
          'Access denied. Only School Super Admin can create or modify roles and permissions.',
          null,
          403
        );
      }

      const { roleId, role_name, permissions } = req.body || {};

      if (!role_name || !String(role_name).trim()) {
        return ApiResponse.error(res, 'Role name is required.', null, 400);
      }

      const trimmedName = String(role_name).trim();

      // Guard 1: Prevent creating or renaming a role to 'Super Admin'
      if (trimmedName.toLowerCase() === 'super admin') {
        return ApiResponse.error(
          res,
          'The role name "Super Admin" is reserved for the system and cannot be modified.',
          null,
          403
        );
      }

      let activeRoleId = roleId;

      if (activeRoleId) {
        // Guard 2: Verify role belongs to this school and is not a system role
        const targetRole = await PermissionModel.getRoleById(activeRoleId, schoolId);
        if (!targetRole) {
          return ApiResponse.error(res, 'Role not found.', null, 404);
        }
        if (targetRole.is_system_role) {
          return ApiResponse.error(
            res,
            'The Super Admin role is protected and its permissions cannot be modified.',
            null,
            403
          );
        }
        if (Number(targetRole.school_id) !== Number(schoolId)) {
          return ApiResponse.error(res, 'Role not found.', null, 404);
        }

        // Update existing role strictly scoped to schoolId
        const updated = await PermissionModel.updateRole(activeRoleId, { roleName: trimmedName }, schoolId);
        if (!updated) {
          return ApiResponse.error(res, 'Role not found or could not be updated.', null, 404);
        }
      } else {
        // Create new role strictly scoped to schoolId
        activeRoleId = await PermissionModel.insertRole({
          schoolId,
          roleName: trimmedName,
        });
      }

      // Save permissions list strictly scoped to schoolId
      if (Array.isArray(permissions)) {
        await PermissionModel.saveRolePermissions(activeRoleId, permissions, schoolId);
      }

      return ApiResponse.success(res, 'Role and permissions saved successfully.', {
        roleId: activeRoleId,
      });
    } catch (error) {
      next(error);
    }
  }

  // ==========================================
  // 3. DELETE ROLE
  // ==========================================

  static async deleteRole(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;

      if (!AdminPermissionController.isSchoolSuperAdmin(req)) {
        return ApiResponse.error(
          res,
          'Access denied. Only School Super Admin can delete roles.',
          null,
          403
        );
      }

      const { roleId } = req.params;
      const role = await PermissionModel.getRoleById(roleId, schoolId);

      if (!role) {
        return ApiResponse.error(res, 'Role not found.', null, 404);
      }

      // Guard: System roles cannot be deleted
      if (role.is_system_role) {
        return ApiResponse.error(
          res,
          'The Super Admin role is system-protected and cannot be deleted.',
          null,
          403
        );
      }

      if (Number(role.school_id) !== Number(schoolId)) {
        return ApiResponse.error(res, 'Role not found.', null, 404);
      }

      const deleted = await PermissionModel.deleteRole(roleId, schoolId);
      if (!deleted) {
        return ApiResponse.error(res, 'Role not found or already deleted.', null, 404);
      }

      return ApiResponse.success(res, 'Role soft-deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  // ==========================================
  // 4. CURRENT LOGGED IN USER PERMISSIONS
  // ==========================================

  static async getMyPermissions(req, res, next) {
    try {
      const roleId = req.user.roleId;
      const roleName = req.user.roleName || req.user.userType || '';
      const isSuperAdmin = AdminPermissionController.isSchoolSuperAdmin(req);

      if (isSuperAdmin) {
        return ApiResponse.success(res, 'Super Admin permissions.', {
          isSuperAdmin: true,
          roleName: 'Super Admin',
          permissions: {},
        });
      }

      const permMap = roleId ? await PermissionModel.getUserPermissionMap(roleId) : {};
      return ApiResponse.success(res, 'User permissions retrieved.', {
        isSuperAdmin: false,
        roleName,
        roleId,
        permissions: permMap,
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = AdminPermissionController;
