const GeneralSettingModel = require('../models/generalSetting.model');
const ApiResponse = require('../utils/api.response');
const DataScope = require('../utils/dataScope.util');

const SCHOOL_MASTER_FIELDS = [
  'school_title',
  'school_name',
  'school_logo',
  'phone',
  'address',
  'country',
  'state',
  'city',
  'postal_code',
  'established_year',
  'website',
  'affiliation_board',
  'qr_code',
  'bank_name',
  'account_holder_name',
  'account_number',
  'ifsc_code',
  'branch_name',
  'upi_id',
];

class AdminGeneralSettingController {
  static async getGeneralSettings(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const settings = await GeneralSettingModel.getSchoolSettings(schoolId, branchId);
      return ApiResponse.success(res, 'General settings fetched successfully.', settings);
    } catch (error) {
      next(error);
    }
  }

  static async getStatesByCountry(req, res, next) {
    try {
      const { countryId } = req.params;
      const states = await GeneralSettingModel.getStatesByCountry(countryId);
      return ApiResponse.success(res, 'States fetched successfully.', states);
    } catch (error) {
      next(error);
    }
  }

  static async getCitiesByState(req, res, next) {
    try {
      const { stateId } = req.params;
      const cities = await GeneralSettingModel.getCitiesByState(stateId);
      return ApiResponse.success(res, 'Cities fetched successfully.', cities);
    } catch (error) {
      next(error);
    }
  }

  static async updateGeneralSettings(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const data = { ...(req.body || {}) };

      // Option A: Only Super Admin (admin_type === 1) can modify school_master fields.
      // Branch Admins may ONLY update branch-specific weekends if the payload contains no school_master fields.
      if (!scope.isSuperAdmin) {
        const attemptsSchoolWideEdit = SCHOOL_MASTER_FIELDS.some((field) => data[field] !== undefined);
        if (attemptsSchoolWideEdit || !Array.isArray(data.weekends)) {
          return ApiResponse.error(
            res,
            'Only the Super Admin can modify school-wide branding, address, bank, or payment settings.',
            null,
            403
          );
        }

        const targetBranchId = await scope.resolveBranchForCreate();
        const updated = await GeneralSettingModel.updateBranchWeekends(schoolId, targetBranchId, data.weekends);
        return ApiResponse.success(res, 'Branch weekend settings updated successfully.', {
          weekends: updated.weekends,
          branchId: targetBranchId,
        });
      }

      // Super Admin: resolve optional target branch for weekends
      let targetBranchId = scope.branchId;
      const rawBodyBranch = data.branch_id !== undefined ? data.branch_id : data.branchId;
      if (rawBodyBranch !== undefined) {
        const parsed = DataScope.parseBranchId(rawBodyBranch);
        targetBranchId = parsed ? await scope.resolveBranchForCreate(parsed) : null;
      }
      data.branch_id = targetBranchId;
      delete data.branchId;

      const updatedSchool = await GeneralSettingModel.updateSchoolSettings(schoolId, data);
      return ApiResponse.success(res, 'General settings updated successfully.', {
        schoolLogo: updatedSchool?.school_logo || data.school_logo,
        qrCode: updatedSchool?.qr_code || data.qr_code,
        schoolName: updatedSchool?.school_name || data.school_title,
        school: updatedSchool,
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = AdminGeneralSettingController;
