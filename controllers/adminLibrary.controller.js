const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');
const ApiResponse = require('../utils/api.response');
const LibrarySettingModel = require('../models/librarySetting.model');
const LibraryCatalogModel = require('../models/libraryCatalog.model');
const LibraryAcquisitionModel = require('../models/libraryAcquisition.model');
const LibraryCirculationModel = require('../models/libraryCirculation.model');
const LibraryFineAuditReportModel = require('../models/libraryFineAuditReport.model');
const LibraryLookupModel = require('../models/libraryLookup.model');
const { toBase64DataUri } = require('../utils/pdfAsset.util');

const parsePositiveBranchId = (rawVal) => {
  if (rawVal === undefined || rawVal === null || rawVal === '' || typeof rawVal === 'boolean') return null;
  if (String(rawVal).trim().toLowerCase() === 'all') return null;
  const parsed = Number(rawVal);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const parsePositiveId = (rawVal) => {
  if (rawVal === undefined || rawVal === null || rawVal === '' || typeof rawVal === 'boolean') return null;
  const parsed = Number(rawVal);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const parseOptionalPositiveId = (rawVal, label = 'ID') => {
  if (rawVal === undefined || rawVal === null || rawVal === '') return null;
  const parsed = parsePositiveId(rawVal);
  if (!parsed) {
    const err = new Error(`Invalid ${label}.`);
    err.statusCode = 400;
    throw err;
  }
  return parsed;
};

class AdminLibraryController {
  static getActorUserId(req) {
    const raw = req.user?.userId ?? req.user?.id ?? null;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  }

  /**
   * Resolves DataScope and strictly blocks non-SuperAdmin accounts that have no
   * assigned campus branch (preventing accidental school-wide ALL_BRANCHES access).
   */
  static getScopedContext(req) {
    const scope = DataScope.getDataScope(req);
    if (!scope.isSuperAdmin && !parsePositiveBranchId(scope.branchId)) {
      const err = new Error('Your account does not have an assigned campus branch.');
      err.statusCode = 403;
      throw err;
    }
    return scope;
  }

  /**
   * Computes the lookup branch_id for PUT endpoints without allowing req.body.branch_id
   * (intended as the target branch) to poison the existing-row lookup for Super Admins.
   */
  static getLookupBranchId(req, scope) {
    if (!scope.isSuperAdmin) {
      return parsePositiveBranchId(scope.branchId);
    }
    if (String(scope.registrationType || '').toLowerCase() !== 'multiple') {
      return null;
    }
    const queryBranch = req.query?.branch_id !== undefined ? req.query.branch_id : req.query?.branchId;
    const headerBranch = req.headers?.['x-branch-id'] || req.headers?.['x-branch'];
    const raw =
      queryBranch !== undefined && queryBranch !== null && queryBranch !== ''
        ? queryBranch
        : headerBranch !== undefined && headerBranch !== null && headerBranch !== ''
        ? headerBranch
        : req.branchId;
    return parsePositiveBranchId(raw);
  }
  /**
   * Hard first rule: every branch-scoped library write (Libraries, Racks, Categories,
   * Authors, Publishers) MUST resolve to an explicit, active branch of the school.
   * Multi-branch Super Admins in "All Branches" consolidated view are rejected with 400
   * instead of silently falling back to Branch 1.
   */
  static async requireBranchForWrite(scope, explicitBranchId = null) {
    const createErr = (msg) => {
      const err = new Error(msg);
      err.statusCode = 400;
      return err;
    };

    const parsedExplicit = parsePositiveBranchId(explicitBranchId);
    let targetBranchId = null;

    if (!scope.isSuperAdmin) {
      targetBranchId = parsePositiveBranchId(scope.userAssignedBranch);
      if (!targetBranchId) {
        throw createErr('Your account does not have an assigned campus branch.');
      }
      if (parsedExplicit && parsedExplicit !== targetBranchId) {
        throw createErr('You cannot create or move library records into another branch.');
      }
    } else if (String(scope.registrationType || '').toLowerCase() === 'multiple') {
      targetBranchId = parsedExplicit || parsePositiveBranchId(scope.branchId);
      if (!targetBranchId) {
        throw createErr('Please select a campus branch before creating library records.');
      }
    } else {
      targetBranchId =
        parsedExplicit ||
        parsePositiveBranchId(scope.branchId) ||
        parsePositiveBranchId(await DataScope.getMainBranchId(scope.schoolId));
      if (!targetBranchId) {
        throw createErr('No active campus branch is configured for this school.');
      }
    }

    const [[validBranch]] = await pool.query(
      `SELECT id FROM branch_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
      [targetBranchId, Number(scope.schoolId)]
    );
    if (!validBranch) {
      throw createErr('Selected campus branch is invalid for this school.');
    }
    return targetBranchId;
  }

  // =========================================================
  // 0. DYNAMIC SCHEMA OPTIONS & TENANT SETTINGS / POLICIES
  // =========================================================
  static async getOptions(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const options = await LibrarySettingModel.getDynamicDropdownOptions(scope.schoolId, scope.branchId);
      return ApiResponse.success(res, 'Library schema options loaded.', options);
    } catch (err) {
      next(err);
    }
  }

  static async searchCountries(req, res, next) {
    try {
      const rows = await LibrarySettingModel.searchCountries(req.query.search, req.query.limit);
      return ApiResponse.success(res, 'Countries retrieved.', rows);
    } catch (err) {
      next(err);
    }
  }

  static async searchCities(req, res, next) {
    try {
      const rows = await LibrarySettingModel.searchCities(req.query.search, req.query.limit);
      return ApiResponse.success(res, 'Cities retrieved.', rows);
    } catch (err) {
      next(err);
    }
  }

  /**
   * Zero-cache, lightweight indexed lookups for all synchronous Library dropdowns.
   * GET /api/admin/library/lookups/:entity
   */
  static async getLookup(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const entity = String(req.params.entity || '').trim().toLowerCase();
      const q = req.query || {};
      let rows = [];

      switch (entity) {
        case 'libraries':
          rows = await LibraryLookupModel.getLibrariesLookup(scope.schoolId, scope.branchId);
          break;
        case 'racks':
          rows = await LibraryLookupModel.getRacksLookup(scope.schoolId, scope.branchId, q.library_id);
          break;
        case 'categories':
          rows = await LibraryLookupModel.getCategoriesLookup(scope.schoolId, scope.branchId);
          break;
        case 'authors':
          rows = await LibraryLookupModel.getAuthorsLookup(scope.schoolId, scope.branchId);
          break;
        case 'publishers':
          rows = await LibraryLookupModel.getPublishersLookup(scope.schoolId, scope.branchId);
          break;
        case 'policies':
          rows = await LibraryLookupModel.getPoliciesLookup(scope.schoolId, scope.branchId, q.member_type);
          break;
        case 'vendors':
          rows = await LibraryLookupModel.getVendorsLookup(scope.schoolId, scope.branchId);
          break;
        case 'books':
          rows = await LibraryLookupModel.getBooksLookup(scope.schoolId, scope.branchId, q.library_id);
          break;
        case 'available-copies':
          rows = await LibraryLookupModel.getAvailableCopiesLookup(scope.schoolId, scope.branchId, {
            libraryId: q.library_id,
            bookId: q.book_id,
          });
          break;
        case 'members':
          rows = await LibraryLookupModel.getMembersLookup(scope.schoolId, scope.branchId, {
            memberType: q.member_type,
            classId: q.class_id,
            sectionId: q.section_id,
            membershipStatus: q.membership_status,
          });
          break;
        case 'member-candidates':
          rows = await LibraryLookupModel.getMemberCandidatesLookup(scope.schoolId, scope.branchId, {
            memberType: q.member_type,
            classId: q.class_id,
            sectionId: q.section_id,
          });
          break;
        case 'no-dues-candidates':
          rows = await LibraryLookupModel.getNoDuesCandidatesLookup(scope.schoolId, scope.branchId, {
            targetType: q.target_type || q.member_type,
            classId: q.class_id,
            sectionId: q.section_id,
          });
          break;
        case 'librarian-candidates':
          rows = await LibraryLookupModel.getLibrarianCandidatesLookup(scope.schoolId, scope.branchId, {
            roleType: q.role_type,
          });
          break;
        case 'countries':
          rows = await LibraryLookupModel.getCountriesLookup();
          break;
        case 'states':
          rows = await LibraryLookupModel.getStatesLookup(q.country_id);
          break;
        case 'cities':
          rows = await LibraryLookupModel.getCitiesLookup(q.state_id);
          break;
        default: {
          const err = new Error(`Unsupported library lookup entity: ${entity}`);
          err.statusCode = 400;
          throw err;
        }
      }

      return ApiResponse.success(res, `Library lookup '${entity}' retrieved.`, rows);
    } catch (err) {
      next(err);
    }
  }

  static async getSettings(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const isMultiSuperWithoutBranch =
        scope.isSuperAdmin &&
        String(scope.registrationType || '').toLowerCase() === 'multiple' &&
        !parsePositiveBranchId(scope.branchId);

      if (isMultiSuperWithoutBranch) {
        return ApiResponse.success(
          res,
          'Please select a campus branch to view or edit branch governance settings.',
          null
        );
      }

      const targetBranchId =
        parsePositiveBranchId(scope.branchId) ||
        parsePositiveBranchId(scope.userAssignedBranch) ||
        parsePositiveBranchId(await DataScope.getMainBranchId(scope.schoolId));

      const settings = targetBranchId
        ? await LibrarySettingModel.getSettings(scope.schoolId, targetBranchId)
        : null;
      return ApiResponse.success(res, 'Library settings retrieved.', settings);
    } catch (err) {
      next(err);
    }
  }

  static async updateSettings(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const updated = await LibrarySettingModel.updateSettings(
        scope.schoolId,
        resolvedBranchId,
        req.body
      );
      return ApiResponse.success(res, 'Library settings updated.', updated);
    } catch (err) {
      next(err);
    }
  }

  static async getFeeComponentsForLibrary(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const list = await LibrarySettingModel.getFeeComponentsForLibrary(
        scope.schoolId,
        scope.branchId
      );
      return ApiResponse.success(res, 'Fee components retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async getPolicies(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibrarySettingModel.getPolicies(scope.schoolId, {
        branchId: scope.branchId,
        memberType: req.query.member_type,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Library member policies retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async getPolicyById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const policyId = parsePositiveId(req.params.id);
      if (!policyId) {
        return ApiResponse.error(res, 'Invalid policy ID.', null, 400);
      }
      const policy = await LibrarySettingModel.getPolicyById(
        scope.schoolId,
        policyId,
        scope.branchId
      );
      if (!policy) {
        return ApiResponse.error(res, 'Library member policy not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library member policy details retrieved.', policy);
    } catch (err) {
      next(err);
    }
  }

  static async createPolicy(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const id = await LibrarySettingModel.createPolicy(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Library member policy created.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updatePolicy(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const lookupBranchId = AdminLibraryController.getLookupBranchId(req, scope);
      const policyId = parsePositiveId(req.params.id);
      if (!policyId) {
        return ApiResponse.error(res, 'Invalid policy ID.', null, 400);
      }
      const payload = { ...req.body };
      if (req.body.branch_id !== undefined && req.body.branch_id !== null && req.body.branch_id !== '') {
        payload.branch_id = await AdminLibraryController.requireBranchForWrite(
          scope,
          req.body.branch_id
        );
      } else {
        delete payload.branch_id;
      }
      const updated = await LibrarySettingModel.updatePolicy(
        scope.schoolId,
        policyId,
        payload,
        lookupBranchId
      );
      if (!updated) {
        return ApiResponse.error(res, 'Library member policy not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library member policy updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deletePolicy(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const policyId = parsePositiveId(req.params.id);
      if (!policyId) {
        return ApiResponse.error(res, 'Invalid policy ID.', null, 400);
      }
      const deleted = await LibrarySettingModel.deletePolicy(
        scope.schoolId,
        policyId,
        scope.branchId
      );
      if (!deleted) {
        return ApiResponse.error(res, 'Library member policy not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library member policy deleted.');
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 1. PHYSICAL LIBRARIES & RACKS/SHELVES
  // =========================================================
  static async getLibraries(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibraryCatalogModel.getLibraries(scope.schoolId, {
        branchId: scope.branchId,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Libraries retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async searchLibrarianCandidates(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const branchId = scope.isSuperAdmin
        ? parsePositiveBranchId(req.query.branch_id) || scope.branchId
        : scope.branchId;
      const list = await LibraryCatalogModel.searchLibrarianCandidates(scope.schoolId, {
        branchId,
        roleType: req.query.role_type,
        search: req.query.search || '',
        limit: req.query.limit || 25,
      });
      return ApiResponse.success(res, 'Librarian candidates retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async getLibraryById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const libraryId = parsePositiveId(req.params.id);
      if (!libraryId) {
        return ApiResponse.error(res, 'Invalid library ID.', null, 400);
      }
      const library = await LibraryCatalogModel.getLibraryById(
        scope.schoolId,
        libraryId,
        scope.branchId
      );
      if (!library) {
        return ApiResponse.error(res, 'Library not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library details retrieved.', library);
    } catch (err) {
      next(err);
    }
  }

  static async createLibrary(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const id = await LibraryCatalogModel.createLibrary(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Library created.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateLibrary(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const lookupBranchId = AdminLibraryController.getLookupBranchId(req, scope);
      const libraryId = parsePositiveId(req.params.id);
      if (!libraryId) {
        return ApiResponse.error(res, 'Invalid library ID.', null, 400);
      }
      const payload = { ...req.body };
      if (req.body.branch_id !== undefined && req.body.branch_id !== null && req.body.branch_id !== '') {
        payload.branch_id = await AdminLibraryController.requireBranchForWrite(
          scope,
          req.body.branch_id
        );
      } else {
        delete payload.branch_id;
      }
      const updated = await LibraryCatalogModel.updateLibrary(
        scope.schoolId,
        libraryId,
        payload,
        lookupBranchId
      );
      if (!updated) {
        return ApiResponse.error(res, 'Library not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteLibrary(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const libraryId = parsePositiveId(req.params.id);
      if (!libraryId) {
        return ApiResponse.error(res, 'Invalid library ID.', null, 400);
      }
      const deleted = await LibraryCatalogModel.deleteLibrary(
        scope.schoolId,
        libraryId,
        scope.branchId
      );
      if (!deleted) {
        return ApiResponse.error(res, 'Library not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library deleted.');
    } catch (err) {
      next(err);
    }
  }

  static async getRacksShelves(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const libraryId = parseOptionalPositiveId(req.query.library_id, 'library_id filter');
      const data = await LibraryCatalogModel.getRacksShelves(scope.schoolId, {
        branchId: scope.branchId,
        libraryId,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Racks and shelves retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async getRackShelfById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const rackId = parsePositiveId(req.params.id);
      if (!rackId) {
        return ApiResponse.error(res, 'Invalid rack/shelf ID.', null, 400);
      }
      const rack = await LibraryCatalogModel.getRackShelfById(
        scope.schoolId,
        rackId,
        scope.branchId
      );
      if (!rack) {
        return ApiResponse.error(res, 'Rack/shelf not found.', null, 404);
      }
      return ApiResponse.success(res, 'Rack/shelf details retrieved.', rack);
    } catch (err) {
      next(err);
    }
  }

  static async createRackShelf(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const id = await LibraryCatalogModel.createRackShelf(
        scope.schoolId,
        { ...req.body, branch_id: resolvedBranchId },
        resolvedBranchId
      );
      return ApiResponse.success(res, 'Rack/shelf created.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateRackShelf(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const lookupBranchId = AdminLibraryController.getLookupBranchId(req, scope);
      const rackId = parsePositiveId(req.params.id);
      if (!rackId) {
        return ApiResponse.error(res, 'Invalid rack/shelf ID.', null, 400);
      }
      const updated = await LibraryCatalogModel.updateRackShelf(
        scope.schoolId,
        rackId,
        req.body,
        lookupBranchId
      );
      if (!updated) {
        return ApiResponse.error(res, 'Rack/shelf not found.', null, 404);
      }
      return ApiResponse.success(res, 'Rack/shelf updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteRackShelf(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const rackId = parsePositiveId(req.params.id);
      if (!rackId) {
        return ApiResponse.error(res, 'Invalid rack/shelf ID.', null, 400);
      }
      const deleted = await LibraryCatalogModel.deleteRackShelf(
        scope.schoolId,
        rackId,
        scope.branchId
      );
      if (!deleted) {
        return ApiResponse.error(res, 'Rack/shelf not found.', null, 404);
      }
      return ApiResponse.success(res, 'Rack/shelf deleted.');
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 2. CATEGORIES, AUTHORS, PUBLISHERS, TAGS & BOOKS
  // =========================================================
  static async getCategories(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibraryCatalogModel.getCategories(scope.schoolId, {
        branchId: scope.branchId,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Library categories retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async getCategoryById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const categoryId = parsePositiveId(req.params.id);
      if (!categoryId) {
        return ApiResponse.error(res, 'Invalid category ID.', null, 400);
      }
      const category = await LibraryCatalogModel.getCategoryById(
        scope.schoolId,
        categoryId,
        scope.branchId
      );
      if (!category) {
        return ApiResponse.error(res, 'Library category not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library category details retrieved.', category);
    } catch (err) {
      next(err);
    }
  }

  static async createCategory(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const id = await LibraryCatalogModel.createCategory(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Library category created.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateCategory(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const lookupBranchId = AdminLibraryController.getLookupBranchId(req, scope);
      const categoryId = parsePositiveId(req.params.id);
      if (!categoryId) {
        return ApiResponse.error(res, 'Invalid category ID.', null, 400);
      }
      const payload = { ...req.body };
      if (req.body.branch_id !== undefined && req.body.branch_id !== null && req.body.branch_id !== '') {
        payload.branch_id = await AdminLibraryController.requireBranchForWrite(
          scope,
          req.body.branch_id
        );
      } else {
        delete payload.branch_id;
      }
      const updated = await LibraryCatalogModel.updateCategory(
        scope.schoolId,
        categoryId,
        payload,
        lookupBranchId
      );
      if (!updated) {
        return ApiResponse.error(res, 'Library category not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library category updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteCategory(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const categoryId = parsePositiveId(req.params.id);
      if (!categoryId) {
        return ApiResponse.error(res, 'Invalid category ID.', null, 400);
      }
      const deleted = await LibraryCatalogModel.deleteCategory(
        scope.schoolId,
        categoryId,
        scope.branchId
      );
      if (!deleted) {
        return ApiResponse.error(res, 'Library category not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library category deleted.');
    } catch (err) {
      next(err);
    }
  }

  static async getAuthors(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibraryCatalogModel.getAuthors(scope.schoolId, {
        branchId: scope.branchId,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Authors retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async getAuthorById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const authorId = parsePositiveId(req.params.id);
      if (!authorId) {
        return ApiResponse.error(res, 'Invalid author ID.', null, 400);
      }
      const author = await LibraryCatalogModel.getAuthorById(
        scope.schoolId,
        authorId,
        scope.branchId
      );
      if (!author) {
        return ApiResponse.error(res, 'Author not found.', null, 404);
      }
      return ApiResponse.success(res, 'Author details retrieved.', author);
    } catch (err) {
      next(err);
    }
  }

  static async createAuthor(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const id = await LibraryCatalogModel.createAuthor(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Author created.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateAuthor(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const lookupBranchId = AdminLibraryController.getLookupBranchId(req, scope);
      const authorId = parsePositiveId(req.params.id);
      if (!authorId) {
        return ApiResponse.error(res, 'Invalid author ID.', null, 400);
      }
      const payload = { ...req.body };
      if (req.body.branch_id !== undefined && req.body.branch_id !== null && req.body.branch_id !== '') {
        payload.branch_id = await AdminLibraryController.requireBranchForWrite(
          scope,
          req.body.branch_id
        );
      } else {
        delete payload.branch_id;
      }
      const updated = await LibraryCatalogModel.updateAuthor(
        scope.schoolId,
        authorId,
        payload,
        lookupBranchId
      );
      if (!updated) {
        return ApiResponse.error(res, 'Author not found.', null, 404);
      }
      return ApiResponse.success(res, 'Author updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteAuthor(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const authorId = parsePositiveId(req.params.id);
      if (!authorId) {
        return ApiResponse.error(res, 'Invalid author ID.', null, 400);
      }
      const deleted = await LibraryCatalogModel.deleteAuthor(
        scope.schoolId,
        authorId,
        scope.branchId
      );
      if (!deleted) {
        return ApiResponse.error(res, 'Author not found.', null, 404);
      }
      return ApiResponse.success(res, 'Author deleted.');
    } catch (err) {
      next(err);
    }
  }

  static async getPublishers(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibraryCatalogModel.getPublishers(scope.schoolId, {
        branchId: scope.branchId,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Publishers retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async getPublisherById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const publisherId = parsePositiveId(req.params.id);
      if (!publisherId) {
        return ApiResponse.error(res, 'Invalid publisher ID.', null, 400);
      }
      const publisher = await LibraryCatalogModel.getPublisherById(
        scope.schoolId,
        publisherId,
        scope.branchId
      );
      if (!publisher) {
        return ApiResponse.error(res, 'Publisher not found.', null, 404);
      }
      return ApiResponse.success(res, 'Publisher details retrieved.', publisher);
    } catch (err) {
      next(err);
    }
  }

  static async createPublisher(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const id = await LibraryCatalogModel.createPublisher(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Publisher created.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updatePublisher(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const lookupBranchId = AdminLibraryController.getLookupBranchId(req, scope);
      const publisherId = parsePositiveId(req.params.id);
      if (!publisherId) {
        return ApiResponse.error(res, 'Invalid publisher ID.', null, 400);
      }
      const payload = { ...req.body };
      if (req.body.branch_id !== undefined && req.body.branch_id !== null && req.body.branch_id !== '') {
        payload.branch_id = await AdminLibraryController.requireBranchForWrite(
          scope,
          req.body.branch_id
        );
      } else {
        delete payload.branch_id;
      }
      const updated = await LibraryCatalogModel.updatePublisher(
        scope.schoolId,
        publisherId,
        payload,
        lookupBranchId
      );
      if (!updated) {
        return ApiResponse.error(res, 'Publisher not found.', null, 404);
      }
      return ApiResponse.success(res, 'Publisher updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deletePublisher(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const publisherId = parsePositiveId(req.params.id);
      if (!publisherId) {
        return ApiResponse.error(res, 'Invalid publisher ID.', null, 400);
      }
      const deleted = await LibraryCatalogModel.deletePublisher(
        scope.schoolId,
        publisherId,
        scope.branchId
      );
      if (!deleted) {
        return ApiResponse.error(res, 'Publisher not found.', null, 404);
      }
      return ApiResponse.success(res, 'Publisher deleted.');
    } catch (err) {
      next(err);
    }
  }

  static async getTags(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const list = await LibraryCatalogModel.getTags(scope.schoolId, scope.branchId);
      return ApiResponse.success(res, 'Tags retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createTag(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const id = await LibraryCatalogModel.createTag(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Tag created.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async getBooks(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibraryCatalogModel.getBooks(scope.schoolId, {
        branchId: scope.branchId,
        categoryId: parseOptionalPositiveId(req.query.category_id, 'category_id filter'),
        authorId: parseOptionalPositiveId(req.query.author_id, 'author_id filter'),
        publisherId: parseOptionalPositiveId(req.query.publisher_id, 'publisher_id filter'),
        libraryId: parseOptionalPositiveId(req.query.library_id, 'library_id filter'),
        classId: parseOptionalPositiveId(req.query.class_id, 'class_id filter'),
        subjectId: parseOptionalPositiveId(req.query.subject_id, 'subject_id filter'),
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Books catalog retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async getBookById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const bookId = parsePositiveId(req.params.id);
      if (!bookId) {
        return ApiResponse.error(res, 'Invalid book ID.', null, 400);
      }
      const book = await LibraryCatalogModel.getBookById(
        scope.schoolId,
        bookId,
        scope.branchId
      );
      if (!book) {
        return ApiResponse.error(res, 'Book not found.', null, 404);
      }
      return ApiResponse.success(res, 'Book details retrieved.', book);
    } catch (err) {
      next(err);
    }
  }

  static async createBook(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const result = await LibraryCatalogModel.createBook(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      const copiesCount = Number(result.copies_created || 0);
      const msg =
        copiesCount > 0
          ? `Book created with ${copiesCount} physical ${copiesCount === 1 ? 'copy' : 'copies'}.`
          : 'Book title created.';
      return ApiResponse.success(res, msg, result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateBook(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const lookupBranchId = AdminLibraryController.getLookupBranchId(req, scope);
      const bookId = parsePositiveId(req.params.id);
      if (!bookId) {
        return ApiResponse.error(res, 'Invalid book ID.', null, 400);
      }
      const payload = { ...req.body };
      if (req.body.branch_id !== undefined && req.body.branch_id !== null && req.body.branch_id !== '') {
        payload.branch_id = await AdminLibraryController.requireBranchForWrite(
          scope,
          req.body.branch_id
        );
      } else {
        delete payload.branch_id;
      }
      const updated = await LibraryCatalogModel.updateBook(
        scope.schoolId,
        bookId,
        payload,
        lookupBranchId
      );
      if (!updated) {
        return ApiResponse.error(res, 'Book not found.', null, 404);
      }
      return ApiResponse.success(res, 'Book updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteBook(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const bookId = parsePositiveId(req.params.id);
      if (!bookId) {
        return ApiResponse.error(res, 'Invalid book ID.', null, 400);
      }
      const deleted = await LibraryCatalogModel.deleteBook(
        scope.schoolId,
        bookId,
        scope.branchId
      );
      if (!deleted) {
        return ApiResponse.error(res, 'Book not found.', null, 404);
      }
      return ApiResponse.success(res, 'Book deleted.');
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 3. PHYSICAL BOOK COPIES / ACCESSION REGISTER
  // =========================================================
  static async getBookCopies(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const rawIssuable = String(req.query.issuable_only ?? '').trim().toLowerCase();
      const issuableOnly = rawIssuable === '1' || rawIssuable === 'true';
      const data = await LibraryCatalogModel.getBookCopies(scope.schoolId, {
        branchId: scope.branchId,
        libraryId: parseOptionalPositiveId(req.query.library_id, 'library_id filter'),
        rackShelfId: parseOptionalPositiveId(req.query.rack_shelf_id, 'rack_shelf_id filter'),
        bookId: parseOptionalPositiveId(req.query.book_id, 'book_id filter'),
        availabilityStatus: req.query.availability_status,
        issuableOnly,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Physical book copies retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async getBookCopyById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const copyId = parsePositiveId(req.params.id);
      if (!copyId) {
        return ApiResponse.error(res, 'Invalid book copy ID.', null, 400);
      }
      const copy = await LibraryCatalogModel.getBookCopyById(
        scope.schoolId,
        copyId,
        scope.branchId
      );
      if (!copy) {
        return ApiResponse.error(res, 'Physical book copy not found.', null, 404);
      }
      return ApiResponse.success(res, 'Physical book copy retrieved.', copy);
    } catch (err) {
      next(err);
    }
  }

  static async createBookCopy(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const result = await LibraryCatalogModel.createBookCopy(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      const qty = Number(result.copies_created || 1);
      const allocCount = Number(result.allocated_reservations_count || 0);
      let msg =
        qty > 1
          ? `${qty} physical book copies added successfully.`
          : `Physical book copy (${result.accession_no}) added successfully.`;
      if (allocCount > 0) {
        msg += ` ${allocCount} queued ${allocCount === 1 ? 'reservation' : 'reservations'} auto-allocated (READY FOR PICKUP).`;
      }
      return ApiResponse.success(res, msg, result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateBookCopy(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const lookupBranchId = AdminLibraryController.getLookupBranchId(req, scope);
      const copyId = parsePositiveId(req.params.id);
      if (!copyId) {
        return ApiResponse.error(res, 'Invalid copy ID.', null, 400);
      }
      const result = await LibraryCatalogModel.updateBookCopy(
        scope.schoolId,
        copyId,
        req.body,
        lookupBranchId
      );
      if (!result.updated) {
        return ApiResponse.error(res, 'Physical book copy not found.', null, 404);
      }
      const msg = result.allocated_reservation
        ? `Physical book copy updated and auto-allocated to reservation ${result.allocated_reservation.reservation_no} (READY FOR PICKUP).`
        : 'Physical book copy updated.';
      return ApiResponse.success(res, msg, result);
    } catch (err) {
      next(err);
    }
  }

  static async deleteBookCopy(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const copyId = parsePositiveId(req.params.id);
      if (!copyId) {
        return ApiResponse.error(res, 'Invalid copy ID.', null, 400);
      }
      const deleted = await LibraryCatalogModel.deleteBookCopy(
        scope.schoolId,
        copyId,
        scope.branchId
      );
      if (!deleted) {
        return ApiResponse.error(res, 'Physical book copy not found.', null, 404);
      }
      return ApiResponse.success(res, 'Physical book copy deleted.');
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 4. VENDORS & ACQUISITIONS (AUTO-ACCESSIONING)
  // =========================================================
  static async getVendors(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibraryAcquisitionModel.getVendors(scope.schoolId, {
        branchId: scope.branchId,
        search: req.query.search,
        status: req.query.status,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Library vendors retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async getVendorById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const vendorId = parsePositiveId(req.params.id);
      if (!vendorId) {
        return ApiResponse.error(res, 'Invalid vendor ID.', null, 400);
      }
      const vendor = await LibraryAcquisitionModel.getVendorById(
        scope.schoolId,
        vendorId,
        scope.branchId
      );
      if (!vendor) {
        return ApiResponse.error(res, 'Library vendor not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library vendor details retrieved.', vendor);
    } catch (err) {
      next(err);
    }
  }

  static async createVendor(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const id = await LibraryAcquisitionModel.createVendor(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Library vendor created.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateVendor(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const lookupBranchId = AdminLibraryController.getLookupBranchId(req, scope);
      const vendorId = parsePositiveId(req.params.id);
      if (!vendorId) {
        return ApiResponse.error(res, 'Invalid vendor ID.', null, 400);
      }
      const payload = { ...req.body };
      if (req.body.branch_id !== undefined && req.body.branch_id !== null && req.body.branch_id !== '') {
        payload.branch_id = await AdminLibraryController.requireBranchForWrite(
          scope,
          req.body.branch_id
        );
      } else {
        delete payload.branch_id;
      }
      const updated = await LibraryAcquisitionModel.updateVendor(
        scope.schoolId,
        vendorId,
        payload,
        lookupBranchId
      );
      if (!updated) {
        return ApiResponse.error(res, 'Library vendor not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library vendor updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteVendor(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const vendorId = parsePositiveId(req.params.id);
      if (!vendorId) {
        return ApiResponse.error(res, 'Invalid vendor ID.', null, 400);
      }
      const deleted = await LibraryAcquisitionModel.deleteVendor(
        scope.schoolId,
        vendorId,
        scope.branchId
      );
      if (!deleted) {
        return ApiResponse.error(res, 'Library vendor not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library vendor deleted.');
    } catch (err) {
      next(err);
    }
  }

  static async getAcquisitions(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibraryAcquisitionModel.getAcquisitions(scope.schoolId, {
        branchId: scope.branchId,
        libraryId: parseOptionalPositiveId(req.query.library_id, 'library_id filter'),
        vendorId: parseOptionalPositiveId(req.query.vendor_id, 'vendor_id filter'),
        acqType: req.query.acq_type,
        acqStatus: req.query.acq_status,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Library acquisitions retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async getAcquisitionById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const acqId = parsePositiveId(req.params.id);
      if (!acqId) {
        return ApiResponse.error(res, 'Invalid acquisition ID.', null, 400);
      }
      const acq = await LibraryAcquisitionModel.getAcquisitionById(
        scope.schoolId,
        acqId,
        scope.branchId
      );
      if (!acq) {
        return ApiResponse.error(res, 'Library acquisition batch not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library acquisition details retrieved.', acq);
    } catch (err) {
      next(err);
    }
  }

  static async createAcquisition(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const actorUserId = AdminLibraryController.getActorUserId(req);
      const result = await LibraryAcquisitionModel.createAcquisition(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
        received_by: actorUserId,
        created_by: actorUserId,
      });
      const allocSuffix =
        result.reservations_allocated > 0
          ? ` ${result.reservations_allocated} queued reservation(s) promoted to READY FOR PICKUP.`
          : '';
      const copySuffix =
        result.copies_generated > 0
          ? ` (${result.copies_generated} physical ${
              result.copies_generated === 1 ? 'copy' : 'copies'
            } auto-accessioned)`
          : '';
      return ApiResponse.success(
        res,
        `Acquisition recorded${copySuffix}.${allocSuffix}`,
        result,
        201
      );
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 5. MEMBERS, CIRCULATIONS (ISSUE, RENEW, RETURN) & RESERVATIONS
  // =========================================================
  static async getMembers(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibraryCirculationModel.getMembers(scope.schoolId, {
        branchId: scope.branchId,
        memberType: req.query.member_type,
        membershipStatus: req.query.membership_status,
        policyId: parseOptionalPositiveId(req.query.policy_id, 'policy_id filter'),
        classId: parseOptionalPositiveId(req.query.class_id, 'class_id filter'),
        sectionId: parseOptionalPositiveId(req.query.section_id, 'section_id filter'),
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Library members retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async searchMemberCandidates(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const branchId = scope.isSuperAdmin
        ? scope.branchId || parsePositiveBranchId(req.query.branch_id)
        : scope.branchId;
      const list = await LibraryCirculationModel.searchMemberCandidates(scope.schoolId, {
        branchId,
        memberType: req.query.member_type || 'STUDENT',
        classId: parseOptionalPositiveId(req.query.class_id, 'class_id filter'),
        sectionId: parseOptionalPositiveId(req.query.section_id, 'section_id filter'),
        search: req.query.search || '',
        limit: req.query.limit || 25,
      });
      return ApiResponse.success(res, 'Member enrollment candidates retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async getMemberById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const memberId = parsePositiveId(req.params.id);
      if (!memberId) {
        return ApiResponse.error(res, 'Invalid library member ID.', null, 400);
      }
      const member = await LibraryCirculationModel.getMemberById(
        scope.schoolId,
        memberId,
        scope.branchId
      );
      if (!member) {
        return ApiResponse.error(res, 'Library member not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library member details retrieved.', member);
    } catch (err) {
      next(err);
    }
  }

  static async enrollMember(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body?.branch_id
      );
      const id = await LibraryCirculationModel.enrollMember(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Library member enrolled.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateMember(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const lookupBranchId = AdminLibraryController.getLookupBranchId(req, scope);
      const memberId = parsePositiveId(req.params.id);
      if (!memberId) {
        return ApiResponse.error(res, 'Invalid library member ID.', null, 400);
      }
      const updated = await LibraryCirculationModel.updateMember(
        scope.schoolId,
        memberId,
        req.body,
        lookupBranchId
      );
      if (!updated) {
        return ApiResponse.error(res, 'Library member not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library member updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteMember(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const memberId = parsePositiveId(req.params.id);
      if (!memberId) {
        return ApiResponse.error(res, 'Invalid library member ID.', null, 400);
      }
      const deleted = await LibraryCirculationModel.deleteMember(
        scope.schoolId,
        memberId,
        scope.branchId
      );
      if (!deleted) {
        return ApiResponse.error(res, 'Library member not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library member deleted.');
    } catch (err) {
      next(err);
    }
  }

  static async downloadMemberIdCardPdf(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const memberId = parsePositiveId(req.params.id);
      if (!memberId) {
        return ApiResponse.error(res, 'Invalid library member ID.', null, 400);
      }
      const member = await LibraryCirculationModel.getMemberById(
        scope.schoolId,
        memberId,
        scope.branchId,
        { includeIdCardMeta: true }
      );
      if (!member) {
        return ApiResponse.error(res, 'Library member not found.', null, 404);
      }

      const [schoolLogoUri, memberPhotoUri] = await Promise.all([
        toBase64DataUri(member.school_logo, scope.schoolId),
        toBase64DataUri(member.member_picture, scope.schoolId),
      ]);
      return ApiResponse.success(res, 'Library ID card data retrieved successfully.', {
        ...member,
        school_logo_data_uri: schoolLogoUri,
        member_photo_data_uri: memberPhotoUri,
      });
    } catch (err) {
      next(err);
    }
  }

  static async getCirculations(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibraryCirculationModel.getCirculations(scope.schoolId, {
        branchId: scope.branchId,
        libraryId: parseOptionalPositiveId(req.query.library_id, 'library_id filter'),
        bookId: parseOptionalPositiveId(req.query.book_id, 'book_id filter'),
        memberId: parseOptionalPositiveId(req.query.member_id, 'member_id filter'),
        loanStatus: req.query.loan_status,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Library circulations retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async getCirculationById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const circulationId = parsePositiveId(req.params.id);
      if (!circulationId) {
        return ApiResponse.error(res, 'Invalid circulation loan ID.', null, 400);
      }
      const record = await LibraryCirculationModel.getCirculationById(
        scope.schoolId,
        circulationId,
        scope.branchId
      );
      if (!record) {
        return ApiResponse.error(res, 'Circulation loan record not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library circulation details retrieved.', record);
    } catch (err) {
      next(err);
    }
  }

  static async issueBook(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body?.branch_id
      );
      const result = await LibraryCirculationModel.issueBook(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
        issued_by: AdminLibraryController.getActorUserId(req),
      });
      return ApiResponse.success(res, 'Book issued successfully.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async renewLoan(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const lookupBranchId = AdminLibraryController.getLookupBranchId(req, scope);
      const circulationId = parsePositiveId(req.params.id);
      if (!circulationId) {
        return ApiResponse.error(res, 'Invalid circulation loan ID.', null, 400);
      }
      const result = await LibraryCirculationModel.renewLoan(scope.schoolId, circulationId, {
        renewedByUserId: AdminLibraryController.getActorUserId(req),
        isSelfRenewal: false,
        remarks: req.body?.remarks,
        scopedBranchId: lookupBranchId,
      });
      return ApiResponse.success(res, 'Book loan renewed successfully.', result);
    } catch (err) {
      next(err);
    }
  }

  static async returnBook(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const lookupBranchId = AdminLibraryController.getLookupBranchId(req, scope);
      const circulationId = parsePositiveId(req.params.id);
      if (!circulationId) {
        return ApiResponse.error(res, 'Invalid circulation loan ID.', null, 400);
      }
      const result = await LibraryCirculationModel.returnBook(
        scope.schoolId,
        circulationId,
        {
          ...req.body,
          returned_to: AdminLibraryController.getActorUserId(req),
        },
        lookupBranchId
      );
      return ApiResponse.success(res, 'Book returned and processed successfully.', result);
    } catch (err) {
      next(err);
    }
  }

  static async getReservations(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibraryCirculationModel.getReservations(scope.schoolId, {
        branchId: scope.branchId,
        libraryId: parseOptionalPositiveId(req.query.library_id, 'library_id filter'),
        memberId: parseOptionalPositiveId(req.query.member_id, 'member_id filter'),
        status: req.query.status,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Library reservations retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async getReservationById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const reservationId = parsePositiveId(req.params.id);
      if (!reservationId) {
        return ApiResponse.error(res, 'Invalid reservation ID.', null, 400);
      }
      const record = await LibraryCirculationModel.getReservationById(
        scope.schoolId,
        reservationId,
        scope.branchId
      );
      if (!record) {
        return ApiResponse.error(res, 'Reservation not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library reservation details retrieved.', record);
    } catch (err) {
      next(err);
    }
  }

  static async createReservation(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body?.branch_id
      );
      const result = await LibraryCirculationModel.createReservation(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      const msg =
        result.reservation_status === 'READY_FOR_PICKUP'
          ? `Book copy (${result.allocated_accession_no}) allocated — reservation ${result.reservation_no} is READY FOR PICKUP.`
          : `Book reservation queued at position #${result.queue_position}.`;
      return ApiResponse.success(res, msg, result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async allocateReservation(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const reservationId = parsePositiveId(req.params.id);
      if (!reservationId) {
        return ApiResponse.error(res, 'Invalid reservation ID.', null, 400);
      }
      const result = await LibraryCirculationModel.allocateAvailableCopyToReservation(
        scope.schoolId,
        reservationId,
        scope.branchId
      );
      return ApiResponse.success(
        res,
        `Copy ${result.allocated_accession_no || ''} allocated — reservation is READY FOR PICKUP.`,
        result
      );
    } catch (err) {
      next(err);
    }
  }

  static async fulfillReservation(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const lookupBranchId = AdminLibraryController.getLookupBranchId(req, scope);
      const reservationId = parsePositiveId(req.params.id);
      if (!reservationId) {
        return ApiResponse.error(res, 'Invalid reservation ID.', null, 400);
      }
      const result = await LibraryCirculationModel.fulfillReservation(
        scope.schoolId,
        reservationId,
        {
          issued_by: AdminLibraryController.getActorUserId(req),
          due_date: req.body?.due_date || null,
          remarks: req.body?.remarks || null,
        },
        lookupBranchId
      );
      return ApiResponse.success(
        res,
        `Reservation ${result.reservation_no} fulfilled! Loan voucher: ${result.circulation_no}.`,
        result,
        201
      );
    } catch (err) {
      next(err);
    }
  }

  static async cancelReservation(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const reservationId = parsePositiveId(req.params.id);
      if (!reservationId) {
        return ApiResponse.error(res, 'Invalid reservation ID.', null, 400);
      }
      const result = await LibraryCirculationModel.cancelReservation(
        scope.schoolId,
        reservationId,
        scope.branchId
      );
      const msg = result?.reassigned_reservation
        ? `Reservation cancelled and held copy auto-allocated to next queued reservation (${result.reassigned_reservation.reservation_no}).`
        : 'Reservation cancelled.';
      return ApiResponse.success(res, msg, result);
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 6. FINES, NO-DUES, STOCK AUDITS & OVERVIEW REPORTS
  // =========================================================
  static async getFines(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibraryFineAuditReportModel.getFines(scope.schoolId, {
        branchId: scope.branchId,
        memberId: parseOptionalPositiveId(req.query.member_id, 'member_id filter'),
        fineStatus: req.query.fine_status,
        fineType: req.query.fine_type,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Library fines retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async getFineById(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const fineId = parsePositiveId(req.params.id);
      if (!fineId) {
        return ApiResponse.error(res, 'Invalid fine ID.', null, 400);
      }
      const fine = await LibraryFineAuditReportModel.getFineById(
        scope.schoolId,
        fineId,
        scope.branchId
      );
      if (!fine) {
        return ApiResponse.error(res, 'Library fine not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library fine details retrieved.', fine);
    } catch (err) {
      next(err);
    }
  }

  static async createManualFine(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const result = await LibraryFineAuditReportModel.createManualFine(
        scope.schoolId,
        req.body,
        resolvedBranchId
      );
      return ApiResponse.success(res, 'Library fine added successfully.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async settleOrWaiveFine(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const fineId = parsePositiveId(req.params.id);
      if (!fineId) {
        return ApiResponse.error(res, 'Invalid fine ID.', null, 400);
      }
      await LibraryFineAuditReportModel.settleOrWaiveFine(
        scope.schoolId,
        fineId,
        {
          ...req.body,
          user_id: AdminLibraryController.getActorUserId(req),
        },
        scope.branchId
      );
      return ApiResponse.success(res, 'Library fine updated.');
    } catch (err) {
      next(err);
    }
  }

  static async searchNoDuesCandidates(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const branchId = scope.isSuperAdmin
        ? scope.branchId || parsePositiveBranchId(req.query.branch_id)
        : scope.branchId;
      const list = await LibraryFineAuditReportModel.searchNoDuesCandidates(scope.schoolId, {
        branchId,
        targetType: req.query.member_type || req.query.target_type || 'STUDENT',
        classId: parseOptionalPositiveId(req.query.class_id, 'class_id filter'),
        sectionId: parseOptionalPositiveId(req.query.section_id, 'section_id filter'),
        search: req.query.search || '',
        limit: req.query.limit || 25,
      });
      return ApiResponse.success(res, 'No-Dues candidates retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async checkNoDues(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const memberType = String(req.query.member_type || req.query.recipient_type || 'STUDENT')
        .trim()
        .toUpperCase();
      if (!['STUDENT', 'TEACHER', 'STAFF'].includes(memberType)) {
        return ApiResponse.error(res, 'Invalid member_type. Must be STUDENT, TEACHER, or STAFF.', null, 400);
      }
      const memberRefId = parsePositiveId(
        req.query.member_ref_id || req.query.recipient_id || req.query.student_id
      );
      if (!memberRefId) {
        return ApiResponse.error(res, 'Valid member_ref_id is required.', null, 400);
      }
      const result = await LibraryFineAuditReportModel.checkLibraryNoDues(scope.schoolId, {
        memberType,
        memberRefId,
        scopedBranchId: scope.branchId,
      });
      return ApiResponse.success(res, 'Library No-Dues clearance checked.', result);
    } catch (err) {
      next(err);
    }
  }

  static async getClearanceCertificates(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibraryFineAuditReportModel.getClearanceCertificates(scope.schoolId, {
        branchId: scope.branchId,
        memberType: req.query.member_type || null,
        search: req.query.search || '',
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Library clearance certificates retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async issueClearanceCertificate(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body.branch_id
      );
      const created = await LibraryFineAuditReportModel.issueClearanceCertificate(
        scope.schoolId,
        req.body,
        resolvedBranchId,
        AdminLibraryController.getActorUserId(req)
      );
      return ApiResponse.success(res, 'Library clearance certificate issued successfully.', created, 201);
    } catch (err) {
      next(err);
    }
  }

  static async viewClearanceCertificatePdf(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const certId = parsePositiveId(req.params.id);
      if (!certId) {
        return ApiResponse.error(res, 'Invalid clearance certificate ID.', null, 400);
      }
      const copyRaw = String(req.query.copy || 'ALL').trim().toUpperCase();
      if (!['OFFICE', 'LIBRARY', 'MEMBER', 'ALL'].includes(copyRaw)) {
        return ApiResponse.error(res, 'Invalid copy type. Must be OFFICE, LIBRARY, MEMBER, or ALL.', null, 400);
      }

      const cert = await LibraryFineAuditReportModel.getClearanceCertificateById(
        scope.schoolId,
        certId,
        scope.branchId
      );
      if (!cert) {
        return ApiResponse.error(res, 'Library clearance certificate not found.', null, 404);
      }

      const schoolLogoUri = await toBase64DataUri(cert.school_logo, scope.schoolId);
      return ApiResponse.success(res, 'Library clearance certificate data retrieved successfully.', {
        certificate: cert,
        copyType: copyRaw,
        school_logo_data_uri: schoolLogoUri,
      });
    } catch (err) {
      next(err);
    }
  }

  static async getAudits(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const data = await LibraryFineAuditReportModel.getAudits(scope.schoolId, {
        branchId: scope.branchId,
        libraryId: parseOptionalPositiveId(req.query.library_id, 'library_id filter'),
        auditStatus: req.query.audit_status,
        search: req.query.search,
        page: req.query.page,
        limit: req.query.limit,
      });
      return ApiResponse.success(res, 'Library shelf stock audits retrieved.', data);
    } catch (err) {
      next(err);
    }
  }

  static async getAuditDetails(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const auditId = parsePositiveId(req.params.id);
      if (!auditId) {
        return ApiResponse.error(res, 'Invalid audit ID.', null, 400);
      }
      const details = await LibraryFineAuditReportModel.getAuditDetails(
        scope.schoolId,
        auditId,
        { ...req.query, scopedBranchId: scope.branchId }
      );
      if (!details) {
        return ApiResponse.error(res, 'Library shelf audit not found.', null, 404);
      }
      return ApiResponse.success(res, 'Library shelf audit details retrieved.', details);
    } catch (err) {
      next(err);
    }
  }

  static async createAudit(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const resolvedBranchId = await AdminLibraryController.requireBranchForWrite(
        scope,
        req.body?.branch_id
      );
      const result = await LibraryFineAuditReportModel.createAudit(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
        user_id: AdminLibraryController.getActorUserId(req),
      });
      return ApiResponse.success(res, 'Library shelf stock verification completed.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async getOverviewMetrics(req, res, next) {
    try {
      const scope = AdminLibraryController.getScopedContext(req);
      const metrics = await LibraryFineAuditReportModel.getLibraryOverviewMetrics(
        scope.schoolId,
        scope.branchId
      );
      return ApiResponse.success(res, 'Library overview metrics retrieved.', metrics);
    } catch (err) {
      next(err);
    }
  }
}

module.exports = AdminLibraryController;
