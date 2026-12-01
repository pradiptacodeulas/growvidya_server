const DataScope = require('../utils/dataScope.util');
const ApiResponse = require('../utils/api.response');
const LibrarySettingModel = require('../models/librarySetting.model');
const LibraryCatalogModel = require('../models/libraryCatalog.model');
const LibraryAcquisitionModel = require('../models/libraryAcquisition.model');
const LibraryCirculationModel = require('../models/libraryCirculation.model');
const LibraryFineAuditReportModel = require('../models/libraryFineAuditReport.model');
const LibraryIdCardPdfService = require('../services/libraryIdCardPdf.service');

class AdminLibraryController {
  // =========================================================
  // 0. DYNAMIC SCHEMA OPTIONS & TENANT SETTINGS / POLICIES
  // =========================================================
  static async getOptions(req, res, next) {
    try {
      const options = await LibrarySettingModel.getDynamicDropdownOptions();
      return ApiResponse.success(res, 'Library schema options loaded.', options);
    } catch (err) {
      next(err);
    }
  }

  static async getSettings(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const settings = await LibrarySettingModel.getSettings(scope.schoolId);
      return ApiResponse.success(res, 'Library settings retrieved.', settings);
    } catch (err) {
      next(err);
    }
  }

  static async updateSettings(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const updated = await LibrarySettingModel.updateSettings(scope.schoolId, req.body);
      return ApiResponse.success(res, 'Library settings updated.', updated);
    } catch (err) {
      next(err);
    }
  }

  static async getPolicies(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await LibrarySettingModel.getPolicies(scope.schoolId, scope.branchId);
      return ApiResponse.success(res, 'Library member policies retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createPolicy(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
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
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      await LibrarySettingModel.updatePolicy(scope.schoolId, req.params.id, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Library member policy updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deletePolicy(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await LibrarySettingModel.deletePolicy(scope.schoolId, req.params.id);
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
      const scope = DataScope.getDataScope(req);
      const list = await LibraryCatalogModel.getLibraries(scope.schoolId, scope.branchId);
      return ApiResponse.success(res, 'Libraries retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createLibrary(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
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
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      await LibraryCatalogModel.updateLibrary(scope.schoolId, req.params.id, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Library updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteLibrary(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await LibraryCatalogModel.deleteLibrary(scope.schoolId, req.params.id);
      return ApiResponse.success(res, 'Library deleted.');
    } catch (err) {
      next(err);
    }
  }

  static async getRacksShelves(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await LibraryCatalogModel.getRacksShelves(scope.schoolId, {
        branchId: scope.branchId,
        libraryId: req.query.library_id,
      });
      return ApiResponse.success(res, 'Racks and shelves retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createRackShelf(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const id = await LibraryCatalogModel.createRackShelf(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Rack/shelf created.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateRackShelf(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      await LibraryCatalogModel.updateRackShelf(scope.schoolId, req.params.id, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Rack/shelf updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteRackShelf(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await LibraryCatalogModel.deleteRackShelf(scope.schoolId, req.params.id);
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
      const scope = DataScope.getDataScope(req);
      const list = await LibraryCatalogModel.getCategories(scope.schoolId, scope.branchId);
      return ApiResponse.success(res, 'Library categories retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createCategory(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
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
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      await LibraryCatalogModel.updateCategory(scope.schoolId, req.params.id, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Library category updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteCategory(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await LibraryCatalogModel.deleteCategory(scope.schoolId, req.params.id);
      return ApiResponse.success(res, 'Library category deleted.');
    } catch (err) {
      next(err);
    }
  }

  static async getAuthors(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await LibraryCatalogModel.getAuthors(scope.schoolId);
      return ApiResponse.success(res, 'Authors retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createAuthor(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const id = await LibraryCatalogModel.createAuthor(scope.schoolId, req.body);
      return ApiResponse.success(res, 'Author created.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateAuthor(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await LibraryCatalogModel.updateAuthor(scope.schoolId, req.params.id, req.body);
      return ApiResponse.success(res, 'Author updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteAuthor(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await LibraryCatalogModel.deleteAuthor(scope.schoolId, req.params.id);
      return ApiResponse.success(res, 'Author deleted.');
    } catch (err) {
      next(err);
    }
  }

  static async getPublishers(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await LibraryCatalogModel.getPublishers(scope.schoolId);
      return ApiResponse.success(res, 'Publishers retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createPublisher(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const id = await LibraryCatalogModel.createPublisher(scope.schoolId, req.body);
      return ApiResponse.success(res, 'Publisher created.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updatePublisher(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await LibraryCatalogModel.updatePublisher(scope.schoolId, req.params.id, req.body);
      return ApiResponse.success(res, 'Publisher updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deletePublisher(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await LibraryCatalogModel.deletePublisher(scope.schoolId, req.params.id);
      return ApiResponse.success(res, 'Publisher deleted.');
    } catch (err) {
      next(err);
    }
  }

  static async getTags(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await LibraryCatalogModel.getTags(scope.schoolId);
      return ApiResponse.success(res, 'Tags retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createTag(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const id = await LibraryCatalogModel.createTag(scope.schoolId, req.body);
      return ApiResponse.success(res, 'Tag created.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async getBooks(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await LibraryCatalogModel.getBooks(scope.schoolId, {
        branchId: scope.branchId,
        categoryId: req.query.category_id,
        classId: req.query.class_id,
        subjectId: req.query.subject_id,
        resourceType: req.query.resource_type,
        search: req.query.search,
      });
      return ApiResponse.success(res, 'Books catalog retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createBook(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const id = await LibraryCatalogModel.createBook(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Book catalog title created.', { id }, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateBook(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      await LibraryCatalogModel.updateBook(scope.schoolId, req.params.id, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Book catalog title updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteBook(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await LibraryCatalogModel.deleteBook(scope.schoolId, req.params.id);
      return ApiResponse.success(res, 'Book catalog title deleted.');
    } catch (err) {
      next(err);
    }
  }

  // =========================================================
  // 3. PHYSICAL BOOK COPIES / ACCESSION REGISTER
  // =========================================================
  static async getBookCopies(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await LibraryCatalogModel.getBookCopies(scope.schoolId, {
        branchId: scope.branchId,
        libraryId: req.query.library_id,
        bookId: req.query.book_id,
        availabilityStatus: req.query.availability_status,
        search: req.query.search,
      });
      return ApiResponse.success(res, 'Physical book copies retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createBookCopy(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const result = await LibraryCatalogModel.createBookCopy(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      const msg = result.allocated_reservation
        ? `Physical book copy (${result.accession_no}) accessioned and auto-allocated to reservation ${result.allocated_reservation.reservation_no} (READY FOR PICKUP).`
        : 'Physical book copy accessioned.';
      return ApiResponse.success(res, msg, result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async updateBookCopy(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const result = await LibraryCatalogModel.updateBookCopy(scope.schoolId, req.params.id, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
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
      const scope = DataScope.getDataScope(req);
      await LibraryCatalogModel.deleteBookCopy(scope.schoolId, req.params.id);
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
      const scope = DataScope.getDataScope(req);
      const list = await LibraryAcquisitionModel.getVendors(scope.schoolId, scope.branchId);
      return ApiResponse.success(res, 'Library vendors retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createVendor(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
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
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      await LibraryAcquisitionModel.updateVendor(scope.schoolId, req.params.id, {
        ...req.body,
        branch_id: resolvedBranchId,
      });
      return ApiResponse.success(res, 'Library vendor updated.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteVendor(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await LibraryAcquisitionModel.deleteVendor(scope.schoolId, req.params.id);
      return ApiResponse.success(res, 'Library vendor deleted.');
    } catch (err) {
      next(err);
    }
  }

  static async getAcquisitions(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await LibraryAcquisitionModel.getAcquisitions(scope.schoolId, {
        branchId: scope.branchId,
        libraryId: req.query.library_id,
      });
      return ApiResponse.success(res, 'Library acquisitions retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createAcquisition(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const result = await LibraryAcquisitionModel.createAcquisition(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
        received_by: scope.userId,
      });
      const allocSuffix =
        result.reservations_allocated > 0
          ? ` ${result.reservations_allocated} queued reservation(s) promoted to READY FOR PICKUP.`
          : '';
      return ApiResponse.success(
        res,
        `Acquisition recorded (${result.copies_generated} physical copies auto-accessioned).${allocSuffix}`,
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
      const scope = DataScope.getDataScope(req);
      const list = await LibraryCirculationModel.getMembers(scope.schoolId, {
        branchId: scope.branchId,
        memberType: req.query.member_type,
        membershipStatus: req.query.membership_status,
        search: req.query.search,
      });
      return ApiResponse.success(res, 'Library members retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async enrollMember(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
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
      const scope = DataScope.getDataScope(req);
      await LibraryCirculationModel.updateMember(scope.schoolId, req.params.id, req.body);
      return ApiResponse.success(res, 'Library member updated.');
    } catch (err) {
      next(err);
    }
  }

  static async downloadMemberIdCardPdf(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const memberId = Number(req.params.id);
      const list = await LibraryCirculationModel.getMembers(scope.schoolId, {
        branchId: scope.branchId,
      });
      const member = list.find((m) => Number(m.id) === memberId);
      if (!member) {
        return ApiResponse.error(res, 'Library member not found.', null, 404);
      }

      const pdfBuffer = await LibraryIdCardPdfService.generateLibraryIdCardPdfBuffer(member);
      const safeCardNo = String(member.library_card_no || member.id).replace(
        /[^a-zA-Z0-9_-]/g,
        '_'
      );
      const fileName = `Library_ID_Card_${safeCardNo}.pdf`;

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      res.setHeader('Content-Length', pdfBuffer.length);
      return res.end(pdfBuffer);
    } catch (err) {
      next(err);
    }
  }

  static async getCirculations(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await LibraryCirculationModel.getCirculations(scope.schoolId, {
        branchId: scope.branchId,
        libraryId: req.query.library_id,
        memberId: req.query.member_id,
        loanStatus: req.query.loan_status,
        search: req.query.search,
      });
      return ApiResponse.success(res, 'Library circulations retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async issueBook(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const result = await LibraryCirculationModel.issueBook(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
        issued_by: scope.userId,
      });
      return ApiResponse.success(res, 'Book issued successfully.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async renewLoan(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const result = await LibraryCirculationModel.renewLoan(scope.schoolId, req.params.id, {
        renewedByUserId: scope.userId,
        isSelfRenewal: false,
        remarks: req.body.remarks,
      });
      return ApiResponse.success(res, 'Book loan renewed successfully.', result);
    } catch (err) {
      next(err);
    }
  }

  static async returnBook(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const result = await LibraryCirculationModel.returnBook(scope.schoolId, req.params.id, {
        ...req.body,
        returned_to: scope.userId,
      });
      return ApiResponse.success(res, 'Book returned and processed successfully.', result);
    } catch (err) {
      next(err);
    }
  }

  static async getReservations(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await LibraryCirculationModel.getReservations(scope.schoolId, {
        branchId: scope.branchId,
        memberId: req.query.member_id,
        status: req.query.status,
      });
      return ApiResponse.success(res, 'Library reservations retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createReservation(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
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
      const scope = DataScope.getDataScope(req);
      const result = await LibraryCirculationModel.allocateAvailableCopyToReservation(
        scope.schoolId,
        req.params.id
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
      const scope = DataScope.getDataScope(req);
      const result = await LibraryCirculationModel.fulfillReservation(scope.schoolId, req.params.id, {
        issued_by: scope.userId,
        due_date: req.body?.due_date || null,
        remarks: req.body?.remarks || null,
      });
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
      const scope = DataScope.getDataScope(req);
      const result = await LibraryCirculationModel.cancelReservation(scope.schoolId, req.params.id);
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
      const scope = DataScope.getDataScope(req);
      const list = await LibraryFineAuditReportModel.getFines(scope.schoolId, {
        branchId: scope.branchId,
        memberId: req.query.member_id,
        fineStatus: req.query.fine_status,
      });
      return ApiResponse.success(res, 'Library fines retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async createManualFine(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const result = await LibraryFineAuditReportModel.createManualFine(scope.schoolId, {
        ...req.body,
        branch_id: req.body.branch_id || scope.branchId,
      });
      return ApiResponse.success(res, 'Library fine added successfully.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async settleOrWaiveFine(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      await LibraryFineAuditReportModel.settleOrWaiveFine(scope.schoolId, req.params.id, {
        ...req.body,
        user_id: scope.userId,
      });
      return ApiResponse.success(res, 'Library fine updated.');
    } catch (err) {
      next(err);
    }
  }

  static async checkNoDues(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const memberType = req.query.member_type || req.query.recipient_type || 'STUDENT';
      const memberRefId = req.query.member_ref_id || req.query.recipient_id || req.query.student_id;
      const result = await LibraryFineAuditReportModel.checkLibraryNoDues(scope.schoolId, {
        memberType,
        memberRefId,
      });
      return ApiResponse.success(res, 'Library No-Dues clearance checked.', result);
    } catch (err) {
      next(err);
    }
  }

  static async getAudits(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const list = await LibraryFineAuditReportModel.getAudits(scope.schoolId, {
        branchId: scope.branchId,
        libraryId: req.query.library_id,
      });
      return ApiResponse.success(res, 'Library shelf stock audits retrieved.', list);
    } catch (err) {
      next(err);
    }
  }

  static async getAuditDetails(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const details = await LibraryFineAuditReportModel.getAuditDetails(
        scope.schoolId,
        req.params.id,
        req.query
      );
      return ApiResponse.success(res, 'Library shelf audit details retrieved.', details);
    } catch (err) {
      next(err);
    }
  }

  static async createAudit(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
      const resolvedBranchId = await scope.resolveBranchForCreate(req.body.branch_id);
      const result = await LibraryFineAuditReportModel.createAudit(scope.schoolId, {
        ...req.body,
        branch_id: resolvedBranchId,
        user_id: scope.userId,
      });
      return ApiResponse.success(res, 'Library shelf stock verification completed.', result, 201);
    } catch (err) {
      next(err);
    }
  }

  static async getOverviewMetrics(req, res, next) {
    try {
      const scope = DataScope.getDataScope(req);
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
