const AdminFeesModel = require('../models/adminFees.model');
const ApiResponse = require('../utils/api.response');
const DataScope = require('../utils/dataScope.util');

class AdminFeesController {
  // =========================================================
  // 1. FEE COMPONENTS
  // =========================================================

  static async getAllComponents(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { status, search } = req.query;
      const components = await AdminFeesModel.getAllComponents({ schoolId, branchId, status, search });
      return ApiResponse.success(res, 'Fee components retrieved successfully.', { components });
    } catch (error) {
      next(error);
    }
  }

  static async getComponentById(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const component = await AdminFeesModel.getComponentById(id, schoolId, branchId);
      if (!component) {
        return ApiResponse.error(res, 'Fee component not found.', null, 404);
      }
      return ApiResponse.success(res, 'Fee component retrieved successfully.', component);
    } catch (error) {
      next(error);
    }
  }

  static async createComponent(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      let branchId;
      if (scope.isSuperAdmin) {
        const rawBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
        if (rawBranch !== undefined) {
          const parsed = DataScope.parseBranchId(rawBranch);
          branchId = parsed ? await scope.resolveBranchForCreate(parsed) : null;
        } else {
          branchId = scope.branchId;
        }
      } else {
        branchId = await scope.resolveBranchForCreate();
      }
      const { name, code, tax_rate, taxRate, account_code, accountCode, description, status } = req.body;

      if (!name) {
        return ApiResponse.error(res, 'Component Name is required.', null, 400);
      }

      const id = await AdminFeesModel.createComponent({
        schoolId,
        branchId,
        name,
        code,
        taxRate: tax_rate || taxRate,
        accountCode: account_code || accountCode,
        description,
        status,
      });

      return ApiResponse.success(res, 'Fee component created successfully.', { id }, 201);
    } catch (error) {
      next(error);
    }
  }

  static async updateComponent(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const currentBranchId = scope.isSuperAdmin ? null : scope.branchId;
      const { id } = req.params;
      const { name, code, tax_rate, taxRate, account_code, accountCode, description, status, branch_id, branchId: camelBranchId } = req.body;

      const existing = await AdminFeesModel.getComponentById(id, schoolId, null);
      if (!existing) {
        return ApiResponse.error(res, 'Fee component not found.', null, 404);
      }
      if (!scope.isSuperAdmin && (!existing.branch_id || Number(existing.branch_id) !== Number(scope.branchId))) {
        return ApiResponse.error(
          res,
          !existing.branch_id
            ? 'Only Super Admins can modify school-wide fee components.'
            : 'You do not have permission to modify a fee component from another branch.',
          null,
          403
        );
      }

      let targetBranchId = undefined;
      if (scope.isSuperAdmin) {
        const rawBranch = branch_id !== undefined ? branch_id : camelBranchId;
        if (rawBranch !== undefined) {
          const parsed = DataScope.parseBranchId(rawBranch);
          targetBranchId = parsed ? await scope.resolveBranchForCreate(parsed) : null;
        }
      }

      const success = await AdminFeesModel.updateComponent(id, schoolId, {
        branchId: targetBranchId,
        name,
        code,
        taxRate: tax_rate !== undefined ? tax_rate : taxRate,
        accountCode: account_code !== undefined ? account_code : accountCode,
        description,
        status,
      }, currentBranchId);

      if (!success) {
        return ApiResponse.error(res, 'Fee component not found or no changes made.', null, 404);
      }

      return ApiResponse.success(res, 'Fee component updated successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async deleteComponent(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const currentBranchId = scope.isSuperAdmin ? null : scope.branchId;
      const { id } = req.params;

      const existing = await AdminFeesModel.getComponentById(id, schoolId, null);
      if (!existing) {
        return ApiResponse.error(res, 'Fee component not found.', null, 404);
      }
      if (!scope.isSuperAdmin && (!existing.branch_id || Number(existing.branch_id) !== Number(scope.branchId))) {
        return ApiResponse.error(
          res,
          !existing.branch_id
            ? 'Only Super Admins can delete school-wide fee components.'
            : 'You do not have permission to delete a fee component from another branch.',
          null,
          403
        );
      }

      const success = await AdminFeesModel.deleteComponent(id, schoolId, currentBranchId);
      if (!success) {
        return ApiResponse.error(res, 'Fee component not found.', null, 404);
      }
      return ApiResponse.success(res, 'Fee component deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  // =========================================================
  // 2. FEE STRUCTURES
  // =========================================================

  static async getAllStructures(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { academic_year_id, academicYearId, class_id, classId, status, search } = req.query;
      const structures = await AdminFeesModel.getAllStructures({
        schoolId,
        branchId,
        academicYearId: academic_year_id || academicYearId,
        classId: class_id || classId,
        status,
        search,
      });
      return ApiResponse.success(res, 'Fee structures retrieved successfully.', { structures });
    } catch (error) {
      next(error);
    }
  }

  static async getStructureById(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const structure = await AdminFeesModel.getStructureById(id, schoolId, branchId);
      if (!structure) {
        return ApiResponse.error(res, 'Fee structure not found.', null, 404);
      }
      return ApiResponse.success(res, 'Fee structure retrieved successfully.', structure);
    } catch (error) {
      next(error);
    }
  }

  static async saveStructure(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const isSuperAdmin = scope.isSuperAdmin;

      let branchId = null;
      if (isSuperAdmin) {
        const rawBranch = req.body?.branch_id !== undefined ? req.body?.branch_id : req.body?.branchId;
        if (rawBranch !== undefined) {
          const parsed = DataScope.parseBranchId(rawBranch);
          branchId = parsed ? await scope.resolveBranchForCreate(parsed) : null;
        } else {
          branchId = scope.branchId;
        }
      } else {
        // Non-superadmin branch admin: strictly locked to assigned branch
        branchId = await scope.resolveBranchForCreate();
      }

      const {
        id,
        name,
        class_id,
        classIds,
        section_id,
        sectionId,
        academic_year_id,
        academicYearId,
        frequency,
        start_month,
        due_day,
        dueDay,
        grace_period_days,
        gracePeriodDays,
        late_fee_type,
        lateFeeType,
        late_fee_amount,
        lateFeeAmount,
        allow_partial_payment,
        allowPartialPayment,
        is_published,
        isPublished,
        generate_on_day,
        generateOnDay,
        description,
        status,
        components,
        academic_kits,
        academicKits,
        auto_allocate,
        autoAllocate,
      } = req.body;

      if (!name) {
        return ApiResponse.error(res, 'Structure Name is required.', null, 400);
      }

      if (!frequency || !String(frequency).trim()) {
        return ApiResponse.error(res, 'Billing Frequency is required.', null, 400);
      }

      const targetStructureId = id || req.params?.id;
      if (targetStructureId) {
        const existingStructure = await AdminFeesModel.getStructureById(targetStructureId, schoolId, null);
        if (!existingStructure) {
          return ApiResponse.error(res, 'Fee structure not found.', null, 404);
        }
        if (Number(existingStructure.is_published) === 1) {
          return ApiResponse.error(
            res,
            'A published fee structure cannot be edited.',
            null,
            400
          );
        }
        if (!isSuperAdmin) {
          if (!existingStructure.branch_id) {
            return ApiResponse.error(res, 'Only Super Admins can modify school-wide fee structures.', null, 403);
          }
          if (!scope.branchId || Number(existingStructure.branch_id) !== Number(scope.branchId)) {
            return ApiResponse.error(res, 'You do not have permission to modify a fee structure from another branch.', null, 403);
          }
        }
      }

      const shouldAutoAllocate = auto_allocate !== undefined 
        ? (auto_allocate === true || auto_allocate === 1 || auto_allocate === 'true' || auto_allocate === '1')
        : (autoAllocate !== undefined 
            ? (autoAllocate === true || autoAllocate === 1 || autoAllocate === 'true' || autoAllocate === '1')
            : true);

      const { id: structureId, allocatedCount } = await AdminFeesModel.saveStructure({
        id: targetStructureId,
        schoolId,
        branchId,
        callerBranchId: isSuperAdmin ? null : branchId,
        name,
        classIds: class_id !== undefined ? class_id : classIds,
        sectionId: section_id !== undefined ? section_id : sectionId,
        academicYearId: academic_year_id !== undefined ? academic_year_id : academicYearId,
        frequency,
        start_month: start_month !== undefined ? start_month : 1,
        dueDay: due_day !== undefined ? due_day : dueDay,
        gracePeriodDays: grace_period_days !== undefined ? grace_period_days : gracePeriodDays,
        lateFeeType: late_fee_type !== undefined ? late_fee_type : lateFeeType,
        lateFeeAmount: late_fee_amount !== undefined ? late_fee_amount : lateFeeAmount,
        allowPartialPayment: allow_partial_payment !== undefined ? allow_partial_payment : allowPartialPayment,
        isPublished: is_published !== undefined ? is_published : isPublished,
        generateOnDay: generate_on_day !== undefined ? generate_on_day : generateOnDay,
        description,
        status,
        components,
        academicKits: academic_kits !== undefined ? academic_kits : (academicKits !== undefined ? academicKits : []),
        autoAllocate: shouldAutoAllocate,
      });

      let message = targetStructureId
        ? 'Fee structure updated successfully.'
        : 'Fee structure created successfully.';

      if (allocatedCount > 0) {
        message = `Fee structure saved and automatically assigned to ${allocatedCount} student${allocatedCount === 1 ? '' : 's'}.`;
      }

      return ApiResponse.success(res, message, { id: structureId, allocatedCount });
    } catch (error) {
      if (error && (error.statusCode === 400 || error.statusCode === 403 || error.statusCode === 404)) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async deleteStructure(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const isSuperAdmin = scope.isSuperAdmin;
      const branchId = isSuperAdmin ? null : scope.branchId;
      const { id } = req.params;

      const existingStructure = await AdminFeesModel.getStructureById(id, schoolId, null);
      if (!existingStructure) {
        return ApiResponse.error(res, 'Fee structure not found.', null, 404);
      }

      if (Number(existingStructure.is_published) === 1) {
        return ApiResponse.error(
          res,
          'A published fee structure cannot be deleted by anyone, including Super Admin.',
          null,
          400
        );
      }

      if (!isSuperAdmin) {
        if (!existingStructure.branch_id) {
          return ApiResponse.error(res, 'Only Super Admins can delete school-wide fee structures.', null, 403);
        }
        if (!branchId || Number(existingStructure.branch_id) !== Number(branchId)) {
          return ApiResponse.error(res, 'You do not have permission to delete fee structures of another branch.', null, 403);
        }
      }

      const success = await AdminFeesModel.deleteStructure(id, schoolId, branchId);
      if (!success) {
        return ApiResponse.error(res, 'Fee structure not found.', null, 404);
      }
      return ApiResponse.success(res, 'Fee structure deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async togglePublishStructure(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const isSuperAdmin = scope.isSuperAdmin;
      const branchId = isSuperAdmin ? null : scope.branchId;
      const { id } = req.params;
      const { is_published } = req.body;

      if (!id) {
        return ApiResponse.error(res, 'Structure ID is required.', null, 400);
      }

      const existingStructure = await AdminFeesModel.getStructureById(id, schoolId, null);
      if (!existingStructure) {
        return ApiResponse.error(res, 'Fee structure not found.', null, 404);
      }

      if (Number(existingStructure.is_published) === 1) {
        const isTryingToUnpublish =
          is_published === 0 ||
          is_published === '0' ||
          is_published === false ||
          is_published === null ||
          is_published === undefined;
        if (isTryingToUnpublish) {
          return ApiResponse.error(
            res,
            'A published fee structure cannot be reverted to Draft. A published Fee Structure must remain published.',
            null,
            400
          );
        }
      }

      if (!isSuperAdmin) {
        if (!existingStructure.branch_id) {
          return ApiResponse.error(res, 'Only Super Admins can publish or unpublish school-wide fee structures.', null, 403);
        }
        if (!branchId || Number(existingStructure.branch_id) !== Number(branchId)) {
          return ApiResponse.error(res, 'You do not have permission to modify fee structures of another branch.', null, 403);
        }
      }

      const updated = await AdminFeesModel.togglePublishStructure(id, schoolId, is_published, branchId);
      if (!updated) {
        return ApiResponse.error(res, 'Fee structure not found.', null, 404);
      }

      const statusText = updated.is_published === 1 ? 'Published' : 'Draft';
      let message = `Fee structure "${updated.name}" is now ${statusText}.`;
      if (updated.allocatedCount > 0) {
        message += ` Automatically assigned to ${updated.allocatedCount} student${updated.allocatedCount === 1 ? '' : 's'}.`;
      }

      return ApiResponse.success(res, message, updated);
    } catch (error) {
      next(error);
    }
  }

  static async updateStructureStatus(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const isSuperAdmin = scope.isSuperAdmin;
      const branchId = isSuperAdmin ? null : scope.branchId;
      const { id } = req.params;
      const { status } = req.body;

      if (!id) {
        return ApiResponse.error(res, 'Structure ID is required.', null, 400);
      }

      const numStatus = Number(status);
      if (numStatus !== 1 && numStatus !== 2) {
        return ApiResponse.error(res, 'Status must be 1 (Active) or 2 (Inactive).', null, 400);
      }

      const existingStructure = await AdminFeesModel.getStructureById(id, schoolId, null);
      if (!existingStructure) {
        return ApiResponse.error(res, 'Fee structure not found.', null, 404);
      }

      if (!isSuperAdmin) {
        if (!existingStructure.branch_id) {
          return ApiResponse.error(res, 'Only Super Admins can update status of school-wide fee structures.', null, 403);
        }
        if (!branchId || Number(existingStructure.branch_id) !== Number(branchId)) {
          return ApiResponse.error(res, 'You do not have permission to modify fee structures of another branch.', null, 403);
        }
      }

      const updated = await AdminFeesModel.updateStructureStatus(id, schoolId, numStatus, branchId);
      if (!updated) {
        return ApiResponse.error(res, 'Failed to update fee structure status.', null, 400);
      }

      const label = numStatus === 1 ? 'Active' : 'Inactive';
      return ApiResponse.success(res, `Fee structure "${existingStructure.name}" is now ${label}.`, {
        id: Number(id),
        status: numStatus,
      });
    } catch (error) {
      next(error);
    }
  }

  // =========================================================
  // 3. STUDENT FEE ALLOCATIONS
  // =========================================================

  static async getAllocations(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { class_id, section_id, structure_id, academic_year_id, search, page, limit } = req.query;
      const result = await AdminFeesModel.getAllocations({
        schoolId,
        branchId,
        classId: class_id,
        sectionId: section_id,
        structureId: structure_id,
        academicYearId: academic_year_id,
        search,
        page,
        limit,
      });
      return ApiResponse.success(res, 'Student fee allocations retrieved successfully.', {
        allocations: result.allocations,
        pagination: {
          total: result.total,
          page: result.page,
          limit: result.limit,
          totalPages: result.totalPages,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async allocateStructureToStudents(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      let branchId = scope.branchId;
      if (scope.isSuperAdmin) {
        const rawBodyBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
        const parsedBodyBranch = DataScope.parseBranchId(rawBodyBranch);
        if (parsedBodyBranch) {
          branchId = await scope.resolveBranchForCreate(parsedBodyBranch);
        }
      }
      const {
        academic_year_id,
        academicYearId,
        fee_structure_id,
        feeStructureId,
        student_ids,
        studentIds,
        allow_partial_payment,
        allowPartialPayment,
      } = req.body;

      const targetStructureId = fee_structure_id || feeStructureId;
      const targetYearId = academic_year_id || academicYearId;
      const targetStudentIds = student_ids || studentIds;

      if (!targetStructureId || !Array.isArray(targetStudentIds) || targetStudentIds.length === 0) {
        return ApiResponse.error(res, 'Fee Structure and target students are required.', null, 400);
      }

      const count = await AdminFeesModel.allocateStructureToStudents({
        schoolId,
        branchId,
        academicYearId: targetYearId,
        feeStructureId: targetStructureId,
        studentIds: targetStudentIds,
        allowPartialPayment: allow_partial_payment !== undefined ? allow_partial_payment : allowPartialPayment,
      });

      return ApiResponse.success(res, `Fee structure assigned to ${count} student(s) successfully.`, { count });
    } catch (error) {
      if (error && (error.statusCode === 400 || error.statusCode === 403 || error.statusCode === 404)) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  static async deleteAllocation(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const success = await AdminFeesModel.deleteAllocation(id, schoolId, branchId);
      if (!success) {
        return ApiResponse.error(res, 'Allocation not found.', null, 404);
      }
      return ApiResponse.success(res, 'Student fee allocation removed successfully.');
    } catch (error) {
      next(error);
    }
  }

  // =========================================================
  // 4. FEE INVOICES & GENERATION
  // =========================================================

  static async getAllInvoices(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const {
        class_id,
        section_id,
        structure_id,
        academic_year_id,
        academicYearId,
        status,
        student_id,
        search,
        page,
        limit,
      } = req.query;

      const rawAcademicYearId = academic_year_id || academicYearId || null;
      const resolvedAcademicYearId =
        rawAcademicYearId && String(rawAcademicYearId).toLowerCase() !== 'all'
          ? rawAcademicYearId
          : null;

      const result = await AdminFeesModel.getAllInvoices({
        schoolId,
        branchId,
        classId: class_id,
        sectionId: section_id,
        structureId: structure_id,
        academicYearId: resolvedAcademicYearId,
        status,
        studentId: student_id,
        search,
        page,
        limit,
      });

      return ApiResponse.success(res, 'Fee invoices retrieved successfully.', {
        invoices: result.invoices,
        pagination: {
          total: result.total,
          page: result.page,
          limit: result.limit,
          totalPages: result.totalPages,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getInvoiceById(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      let { id } = req.params;

      if (typeof id === 'string' && !/^\d+$/.test(id)) {
        try {
          const decoded = Buffer.from(id, 'base64').toString('utf-8');
          if (/^\d+$/.test(decoded)) {
            id = decoded;
          }
        } catch (e) {}
      }

      const invoice = await AdminFeesModel.getInvoiceById(id, schoolId, branchId);
      if (!invoice) {
        return ApiResponse.error(res, 'Fee invoice not found.', null, 404);
      }
      return ApiResponse.success(res, 'Fee invoice retrieved successfully.', invoice);
    } catch (error) {
      next(error);
    }
  }

  static async checkDuplicateInvoice(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const paramsSrc = { ...req.query, ...req.body };
      const {
        fee_structure_id,
        feeStructureId,
        academic_year_id,
        academicYearId,
        class_id,
        classId,
        section_id,
        sectionId,
        student_id,
        studentId,
        student_ids,
        studentIds,
        issue_date,
        issueDate,
      } = paramsSrc;

      const targetStructureId = fee_structure_id || feeStructureId;
      const targetIssueDate = issue_date || issueDate;

      if (!targetStructureId || !targetIssueDate) {
        return ApiResponse.success(res, 'Validation passed', { exists: false });
      }

      const result = await AdminFeesModel.checkDuplicateInvoice({
        schoolId,
        branchId,
        feeStructureId: targetStructureId,
        academicYearId: academic_year_id || academicYearId,
        classId: class_id || classId,
        sectionId: section_id || sectionId,
        studentId: student_id || studentId,
        studentIds: student_ids || studentIds,
        issueDate: targetIssueDate,
      });

      return ApiResponse.success(res, 'Duplicate check completed.', result);
    } catch (error) {
      next(error);
    }
  }

  static async generateInvoices(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      let branchId = scope.branchId;
      if (scope.isSuperAdmin) {
        const rawBodyBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
        const parsedBodyBranch = DataScope.parseBranchId(rawBodyBranch);
        if (parsedBodyBranch) {
          branchId = await scope.resolveBranchForCreate(parsedBodyBranch);
        }
      }

      const {
        academic_year_id,
        academicYearId,
        class_id,
        classId,
        section_id,
        sectionId,
        student_id,
        studentId,
        student_ids,
        studentIds,
        fee_structure_id,
        feeStructureId,
        title,
        issue_date,
        issueDate,
        due_date,
        dueDate,
      } = req.body;

      const targetStructureId = fee_structure_id || feeStructureId;
      if (!targetStructureId) {
        return ApiResponse.error(res, 'Fee Structure is required.', null, 400);
      }

      const count = await AdminFeesModel.generateInvoices({
        schoolId,
        branchId,
        academicYearId: academic_year_id || academicYearId,
        classId: class_id || classId,
        sectionId: section_id || sectionId,
        studentId: student_id || studentId,
        studentIds: student_ids || studentIds,
        feeStructureId: targetStructureId,
        title,
        issueDate: issue_date || issueDate,
        dueDate: due_date || dueDate,
      });

      return ApiResponse.success(res, `Successfully generated ${count} invoice(s).`, { count }, 201);
    } catch (error) {
      if (
        error.message &&
        (error.message.includes('Draft mode') ||
          error.message.includes('published') ||
          error.message.includes('not found') ||
          error.message.includes('deleted') ||
          error.message.includes('eligible students') ||
          error.message.includes('already been created') ||
          error.message.includes('already exist') ||
          error.message.includes('Duplicate') ||
          error.message.includes('duplicate'))
      ) {
        return ApiResponse.error(res, error.message, null, 400);
      }
      next(error);
    }
  }

  static async deleteInvoice(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const success = await AdminFeesModel.deleteInvoice(id, schoolId, branchId);
      if (!success) {
        return ApiResponse.error(res, 'Invoice not found.', null, 404);
      }
      return ApiResponse.success(res, 'Fee invoice deleted successfully.');
    } catch (error) {
      next(error);
    }
  }

  static async getBatchInvoiceDetails(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const rawIds = req.body?.invoiceIds || req.body?.ids || req.query.ids || [];
      let parsedIds = [];
      if (Array.isArray(rawIds)) {
        parsedIds = rawIds.map((v) => parseInt(v, 10)).filter(Boolean);
      } else if (typeof rawIds === 'string' && rawIds.trim()) {
        parsedIds = rawIds.split(',').map((v) => parseInt(v.trim(), 10)).filter(Boolean);
      }
      if (parsedIds.length === 0) {
        return ApiResponse.error(res, 'At least one invoice ID is required.', null, 400);
      }
      const results = await Promise.all(
        parsedIds.slice(0, 100).map((invId) => AdminFeesModel.getInvoiceById(invId, schoolId, branchId))
      );
      const invoices = results.filter(Boolean);
      if (invoices.length === 0) {
        return ApiResponse.error(res, 'No matching invoices found.', null, 404);
      }
      return ApiResponse.success(res, 'Batch invoice details retrieved successfully.', invoices);
    } catch (error) {
      next(error);
    }
  }

  // =========================================================
  // 5. FEE PAYMENTS & COLLECTION STATS
  // =========================================================

  static async getCollectionStats(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const rawAcademicYearId = req.query.academic_year_id || req.query.academicYearId || null;
      const academicYearId =
        rawAcademicYearId && String(rawAcademicYearId).toLowerCase() !== 'all'
          ? rawAcademicYearId
          : null;
      const stats = await AdminFeesModel.getCollectionStats(schoolId, branchId, academicYearId);
      return ApiResponse.success(res, 'Collection statistics retrieved successfully.', stats);
    } catch (error) {
      next(error);
    }
  }

  static async getAllPayments(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const {
        academic_year_id,
        academicYearId,
        student_id,
        invoice_id,
        payment_method,
        status,
        date_from,
        date_to,
        search,
      } = req.query;
      const rawAcademicYearId = academic_year_id || academicYearId || null;
      const resolvedAcademicYearId =
        rawAcademicYearId && String(rawAcademicYearId).toLowerCase() !== 'all'
          ? rawAcademicYearId
          : null;

      const payments = await AdminFeesModel.getAllPayments({
        schoolId,
        branchId,
        academicYearId: resolvedAcademicYearId,
        studentId: student_id,
        invoiceId: invoice_id,
        paymentMethod: payment_method,
        status,
        dateFrom: date_from,
        dateTo: date_to,
        search,
      });

      return ApiResponse.success(res, 'Fee payments retrieved successfully.', { payments });
    } catch (error) {
      next(error);
    }
  }

  static async getPaymentById(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const payment = await AdminFeesModel.getPaymentById(id, schoolId, branchId);
      if (!payment) {
        return ApiResponse.error(res, 'Payment record not found.', null, 404);
      }
      return ApiResponse.success(res, 'Payment record retrieved successfully.', payment);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Returns structured payment receipt JSON for client-side @react-pdf/renderer rendering
   */
  static async getPaymentReceiptHtml(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const { id } = req.params;
      const payment = await AdminFeesModel.getPaymentById(id, schoolId, branchId);
      if (!payment) {
        return ApiResponse.error(res, 'Payment record not found.', null, 404);
      }
      return ApiResponse.success(res, 'Receipt data retrieved successfully.', {
        payment,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Returns structured receipt data JSON (Single or Batch) for client-side @react-pdf/renderer generation
   */
  static async downloadReceiptPdf(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const params = { ...req.query, ...req.body, ...req.params };

      // Parse candidate / payment IDs
      let parsedIds = [];
      const singleId = params.id || params.paymentId || params.candidateId;
      const arrayIds = params.paymentIds || params.ids;

      if (singleId) {
        parsedIds = [parseInt(singleId, 10)];
      } else if (Array.isArray(arrayIds)) {
        parsedIds = arrayIds.map((id) => parseInt(id, 10)).filter(Boolean);
      } else if (typeof arrayIds === 'string' && arrayIds.trim()) {
        parsedIds = arrayIds.split(',').map((id) => parseInt(id.trim(), 10)).filter(Boolean);
      }

      const classId = params.classId || params.class_id ? parseInt(params.classId || params.class_id, 10) : null;
      const sectionId = params.sectionId || params.section_id ? parseInt(params.sectionId || params.section_id, 10) : null;

      const receiptData = await AdminFeesModel.getReceiptData({
        schoolId,
        branchId,
        paymentIds: parsedIds,
        classId,
        sectionId,
      });

      if (!receiptData || receiptData.length === 0) {
        return ApiResponse.error(res, 'No active payment receipt records found.', null, 404);
      }

      return ApiResponse.success(res, 'Receipt data retrieved successfully', receiptData);
    } catch (error) {
      console.error('Fee Receipt data retrieval error:', error);
      next(error);
    }
  }

  // Alias for single payment receipt route
  static async getPaymentReceiptPdf(req, res, next) {
    return AdminFeesController.downloadReceiptPdf(req, res, next);
  }

  /**
   * Unified route for receipt: returns PDF or HTML based on query param
   */
  static async getPaymentReceipt(req, res, next) {
    if (req.query.format === 'pdf') {
      return AdminFeesController.downloadReceiptPdf(req, res, next);
    }
    return AdminFeesController.getPaymentReceiptHtml(req, res, next);
  }

  static async recordPayment(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const schoolId = scope.schoolId;
      const collectedBy = req.user.id;
      let branchId = scope.branchId;
      if (scope.isSuperAdmin) {
        const rawBodyBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
        const parsedBodyBranch = DataScope.parseBranchId(rawBodyBranch);
        if (parsedBodyBranch) {
          branchId = await scope.resolveBranchForCreate(parsedBodyBranch);
        }
      }
      const {
        student_id,
        studentId,
        invoice_id,
        invoiceId,
        amount_paid,
        amountPaid,
        payment_method,
        paymentMethod,
        payment_date,
        paymentDate,
        reference_no,
        referenceNo,
        bank_name,
        bankName,
        late_fee_paid,
        lateFeePaid,
        notes,
      } = req.body;

      const targetInvoiceId = invoice_id || invoiceId;
      const targetAmount = amount_paid !== undefined ? amount_paid : amountPaid;

      if (!targetInvoiceId || parseFloat(targetAmount) <= 0) {
        return ApiResponse.error(res, 'Invoice ID and positive payment amount are required.', null, 400);
      }

      const result = await AdminFeesModel.recordPayment({
        schoolId,
        branchId,
        studentId: student_id || studentId,
        invoiceId: targetInvoiceId,
        amountPaid: targetAmount,
        paymentMethod: payment_method || paymentMethod,
        paymentDate: payment_date || paymentDate,
        referenceNo: reference_no || referenceNo,
        bankName: bank_name || bankName,
        lateFeePaid: late_fee_paid || lateFeePaid,
        notes,
        collectedBy,
      });

      return ApiResponse.success(res, `Payment recorded successfully. Receipt No: ${result.receiptNo}`, result, 201);
    } catch (error) {
      if (error && (error.statusCode === 400 || error.statusCode === 403 || error.statusCode === 404)) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }

  /**
   * Verify / Approve or Reject Fee Payment
   * PATCH /admin/fees/payments/:id/verify
   */
  static async verifyPayment(req, res, next) {
    try {
      const { schoolId, branchId } = DataScope.getDataScope(req);
      const paymentId = Number(req.params.id);
      const { action, reason, rejectionReason } = req.body;

      if (!paymentId || isNaN(paymentId)) {
        return ApiResponse.error(res, 'Valid payment ID is required.', null, 400);
      }

      const normalizedAction = (action || '').toLowerCase().trim();
      if (!['approve', 'reject'].includes(normalizedAction)) {
        return ApiResponse.error(res, 'Action must be either "approve" or "reject".', null, 400);
      }

      if (normalizedAction === 'reject' && !reason && !rejectionReason) {
        return ApiResponse.error(res, 'Please provide a reason for rejecting this payment.', null, 400);
      }

      const result = await AdminFeesModel.verifyPayment({
        paymentId,
        schoolId,
        branchId,
        action: normalizedAction,
        rejectionReason: reason || rejectionReason || null,
        verifiedBy: req.user.id || null,
      });

      const message =
        normalizedAction === 'approve'
          ? 'Fee payment approved and verified successfully. Invoice balance and status updated.'
          : 'Fee payment rejected successfully.';

      return ApiResponse.success(res, message, result);
    } catch (error) {
      if (error && (error.statusCode === 400 || error.statusCode === 403 || error.statusCode === 404)) {
        return ApiResponse.error(res, error.message, null, error.statusCode);
      }
      next(error);
    }
  }
}

module.exports = AdminFeesController;
