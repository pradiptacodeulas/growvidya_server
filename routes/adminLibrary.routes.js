const express = require('express');
const router = express.Router();
const authenticateToken = require('../middlewares/auth.middleware');
const rbacMiddleware = require('../middlewares/rbac.middleware');
const AdminLibraryController = require('../controllers/adminLibrary.controller');

router.use(authenticateToken);

// 0. Dynamic Schema Options, Lightweight Lookups & Location Search for All Library Dropdowns
router.get('/options', rbacMiddleware(['Admin', 'Super Admin']), AdminLibraryController.getOptions);
router.get(
  '/lookups/:entity',
  rbacMiddleware(
    [
      'library/catalog',
      'library/copies',
      'library/circulation',
      'library/members',
      'library/reservations',
      'library/acquisitions',
      'library/fines',
      'library/audits',
      'library/policies',
      'library/settings',
      'library/reports',
    ],
    'view'
  ),
  AdminLibraryController.getLookup
);
router.get('/locations/countries', rbacMiddleware(['library/catalog', 'library/members', 'library/settings'], 'view'), AdminLibraryController.searchCountries);
router.get('/locations/cities', rbacMiddleware(['library/catalog', 'library/members', 'library/settings'], 'view'), AdminLibraryController.searchCities);

// 1. Tenant Library Settings & Policies
router.get('/settings', rbacMiddleware(['library/settings', 'library/policies', 'library/catalog', 'library/circulation'], 'view'), AdminLibraryController.getSettings);
router.put('/settings', rbacMiddleware('library/settings', 'edit'), AdminLibraryController.updateSettings);
router.get('/settings/fee-components', rbacMiddleware(['library/settings', 'library/policies', 'library/catalog'], 'view'), AdminLibraryController.getFeeComponentsForLibrary);

router.get('/policies', rbacMiddleware(['library/policies', 'library/settings', 'library/catalog', 'library/members', 'library/circulation'], 'view'), AdminLibraryController.getPolicies);
router.get('/policies/:id', rbacMiddleware(['library/policies', 'library/settings', 'library/catalog', 'library/members', 'library/circulation'], 'view'), AdminLibraryController.getPolicyById);
router.post('/policies', rbacMiddleware('library/policies', 'add'), AdminLibraryController.createPolicy);
router.put('/policies/:id', rbacMiddleware('library/policies', 'edit'), AdminLibraryController.updatePolicy);
router.delete('/policies/:id', rbacMiddleware('library/policies', 'delete'), AdminLibraryController.deletePolicy);

// 2. Physical Libraries & Racks/Shelves
router.get('/libraries', rbacMiddleware(['library/catalog', 'library/copies', 'library/circulation', 'library/reservations', 'library/acquisitions', 'library/audits'], 'view'), AdminLibraryController.getLibraries);
router.get('/libraries/librarian-candidates', rbacMiddleware('library/catalog', 'view'), AdminLibraryController.searchLibrarianCandidates);
router.get('/libraries/:id', rbacMiddleware(['library/catalog', 'library/copies', 'library/circulation', 'library/acquisitions', 'library/audits'], 'view'), AdminLibraryController.getLibraryById);
router.post('/libraries', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createLibrary);
router.put('/libraries/:id', rbacMiddleware('library/catalog', 'edit'), AdminLibraryController.updateLibrary);
router.delete('/libraries/:id', rbacMiddleware('library/catalog', 'delete'), AdminLibraryController.deleteLibrary);

router.get('/racks', rbacMiddleware(['library/catalog', 'library/copies', 'library/acquisitions'], 'view'), AdminLibraryController.getRacksShelves);
router.get('/racks/:id', rbacMiddleware(['library/catalog', 'library/copies', 'library/acquisitions'], 'view'), AdminLibraryController.getRackShelfById);
router.post('/racks', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createRackShelf);
router.put('/racks/:id', rbacMiddleware('library/catalog', 'edit'), AdminLibraryController.updateRackShelf);
router.delete('/racks/:id', rbacMiddleware('library/catalog', 'delete'), AdminLibraryController.deleteRackShelf);

// 3. Categories, Authors, Publishers, Tags & Bibliographic Catalog
router.get('/categories', rbacMiddleware(['library/catalog', 'library/copies'], 'view'), AdminLibraryController.getCategories);
router.get('/categories/:id', rbacMiddleware(['library/catalog', 'library/copies'], 'view'), AdminLibraryController.getCategoryById);
router.post('/categories', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createCategory);
router.put('/categories/:id', rbacMiddleware('library/catalog', 'edit'), AdminLibraryController.updateCategory);
router.delete('/categories/:id', rbacMiddleware('library/catalog', 'delete'), AdminLibraryController.deleteCategory);

router.get('/authors', rbacMiddleware(['library/catalog', 'library/copies'], 'view'), AdminLibraryController.getAuthors);
router.get('/authors/:id', rbacMiddleware(['library/catalog', 'library/copies'], 'view'), AdminLibraryController.getAuthorById);
router.post('/authors', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createAuthor);
router.put('/authors/:id', rbacMiddleware('library/catalog', 'edit'), AdminLibraryController.updateAuthor);
router.delete('/authors/:id', rbacMiddleware('library/catalog', 'delete'), AdminLibraryController.deleteAuthor);

router.get('/publishers', rbacMiddleware(['library/catalog', 'library/copies'], 'view'), AdminLibraryController.getPublishers);
router.get('/publishers/:id', rbacMiddleware(['library/catalog', 'library/copies'], 'view'), AdminLibraryController.getPublisherById);
router.post('/publishers', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createPublisher);
router.put('/publishers/:id', rbacMiddleware('library/catalog', 'edit'), AdminLibraryController.updatePublisher);
router.delete('/publishers/:id', rbacMiddleware('library/catalog', 'delete'), AdminLibraryController.deletePublisher);

router.get('/tags', rbacMiddleware('library/catalog', 'view'), AdminLibraryController.getTags);
router.post('/tags', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createTag);

router.get('/books', rbacMiddleware(['library/catalog', 'library/copies', 'library/acquisitions', 'library/circulation', 'library/reservations'], 'view'), AdminLibraryController.getBooks);
router.get('/books/:id', rbacMiddleware(['library/catalog', 'library/copies', 'library/acquisitions', 'library/circulation', 'library/reservations'], 'view'), AdminLibraryController.getBookById);
router.post('/books', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createBook);
router.put('/books/:id', rbacMiddleware('library/catalog', 'edit'), AdminLibraryController.updateBook);
router.delete('/books/:id', rbacMiddleware('library/catalog', 'delete'), AdminLibraryController.deleteBook);

// 4. Physical Book Copies / Accession Register
router.get('/copies', rbacMiddleware(['library/copies', 'library/catalog', 'library/circulation', 'library/audits'], 'view'), AdminLibraryController.getBookCopies);
router.get('/copies/:id', rbacMiddleware(['library/copies', 'library/catalog', 'library/circulation', 'library/audits'], 'view'), AdminLibraryController.getBookCopyById);
router.post('/copies', rbacMiddleware(['library/copies', 'library/catalog'], 'add'), AdminLibraryController.createBookCopy);
router.put('/copies/:id', rbacMiddleware(['library/copies', 'library/catalog'], 'edit'), AdminLibraryController.updateBookCopy);
router.delete('/copies/:id', rbacMiddleware(['library/copies', 'library/catalog'], 'delete'), AdminLibraryController.deleteBookCopy);

// 5. Vendors & Acquisitions
router.get('/vendors', rbacMiddleware('library/acquisitions', 'view'), AdminLibraryController.getVendors);
router.get('/vendors/:id', rbacMiddleware('library/acquisitions', 'view'), AdminLibraryController.getVendorById);
router.post('/vendors', rbacMiddleware('library/acquisitions', 'add'), AdminLibraryController.createVendor);
router.put('/vendors/:id', rbacMiddleware('library/acquisitions', 'edit'), AdminLibraryController.updateVendor);
router.delete('/vendors/:id', rbacMiddleware('library/acquisitions', 'delete'), AdminLibraryController.deleteVendor);

router.get('/acquisitions', rbacMiddleware('library/acquisitions', 'view'), AdminLibraryController.getAcquisitions);
router.get('/acquisitions/:id', rbacMiddleware('library/acquisitions', 'view'), AdminLibraryController.getAcquisitionById);
router.post('/acquisitions', rbacMiddleware('library/acquisitions', 'add'), AdminLibraryController.createAcquisition);

// 6. Library Members, Circulations (Issue, Renew, Return) & Reservations
router.get('/members', rbacMiddleware(['library/members', 'library/circulation', 'library/reservations', 'library/fines'], 'view'), AdminLibraryController.getMembers);
router.get('/members/candidates', rbacMiddleware('library/members', 'add'), AdminLibraryController.searchMemberCandidates);
router.get('/members/:id/id-card-pdf', rbacMiddleware(['library/members', 'library/circulation'], 'view'), AdminLibraryController.downloadMemberIdCardPdf);
router.get('/members/:id', rbacMiddleware(['library/members', 'library/circulation', 'library/reservations', 'library/fines'], 'view'), AdminLibraryController.getMemberById);
router.post('/members', rbacMiddleware('library/members', 'add'), AdminLibraryController.enrollMember);
router.put('/members/:id', rbacMiddleware('library/members', 'edit'), AdminLibraryController.updateMember);
router.delete('/members/:id', rbacMiddleware('library/members', 'delete'), AdminLibraryController.deleteMember);

router.get('/circulations', rbacMiddleware(['library/circulation', 'library/members', 'library/fines', 'library/catalog', 'library/copies'], 'view'), AdminLibraryController.getCirculations);
router.get('/circulations/:id', rbacMiddleware(['library/circulation', 'library/members', 'library/fines'], 'view'), AdminLibraryController.getCirculationById);
router.post('/circulations/issue', rbacMiddleware('library/circulation', 'add'), AdminLibraryController.issueBook);
router.put('/circulations/:id/renew', rbacMiddleware('library/circulation', 'edit'), AdminLibraryController.renewLoan);
router.put('/circulations/:id/return', rbacMiddleware('library/circulation', 'edit'), AdminLibraryController.returnBook);

router.get('/reservations', rbacMiddleware(['library/reservations', 'library/circulation', 'library/members'], 'view'), AdminLibraryController.getReservations);
router.get('/reservations/:id', rbacMiddleware(['library/reservations', 'library/circulation'], 'view'), AdminLibraryController.getReservationById);
router.post('/reservations', rbacMiddleware('library/reservations', 'add'), AdminLibraryController.createReservation);
router.put('/reservations/:id/allocate', rbacMiddleware('library/reservations', 'edit'), AdminLibraryController.allocateReservation);
router.post('/reservations/:id/fulfill', rbacMiddleware(['library/reservations', 'library/circulation'], 'add'), AdminLibraryController.fulfillReservation);
router.put('/reservations/:id/cancel', rbacMiddleware('library/reservations', 'edit'), AdminLibraryController.cancelReservation);

// 7. Fines, No-Dues Clearance, Stock Audits & Overview Reports
router.get('/fines', rbacMiddleware(['library/fines', 'library/members', 'library/circulation'], 'view'), AdminLibraryController.getFines);
router.get('/fines/:id', rbacMiddleware(['library/fines', 'library/members', 'library/circulation'], 'view'), AdminLibraryController.getFineById);
router.post('/fines', rbacMiddleware('library/fines', 'add'), AdminLibraryController.createManualFine);
router.put('/fines/:id/settle', rbacMiddleware('library/fines', 'edit'), AdminLibraryController.settleOrWaiveFine);

router.get('/no-dues/candidates', rbacMiddleware(['library/fines', 'library/circulation', 'library/members', 'library/audits', 'library/reports', 'certificate/certificatecreate'], 'view'), AdminLibraryController.searchNoDuesCandidates);
router.get('/no-dues/certificates', rbacMiddleware(['library/fines', 'library/circulation', 'library/members', 'library/audits', 'library/reports', 'certificate/certificatecreate'], 'view'), AdminLibraryController.getClearanceCertificates);
router.post('/no-dues/certificates', rbacMiddleware(['library/fines', 'library/circulation', 'library/members', 'certificate/certificatecreate'], 'add'), AdminLibraryController.issueClearanceCertificate);
router.get('/no-dues/certificates/:id/pdf', rbacMiddleware(['library/fines', 'library/circulation', 'library/members', 'library/audits', 'library/reports', 'certificate/certificatecreate'], 'view'), AdminLibraryController.viewClearanceCertificatePdf);
router.get('/no-dues', rbacMiddleware(['library/fines', 'library/circulation', 'library/members', 'library/audits', 'library/reports', 'certificate/certificatecreate'], 'view'), AdminLibraryController.checkNoDues);

router.get('/audits', rbacMiddleware(['library/audits', 'library/reports'], 'view'), AdminLibraryController.getAudits);
router.get('/audits/:id', rbacMiddleware(['library/audits', 'library/reports'], 'view'), AdminLibraryController.getAuditDetails);
router.post('/audits', rbacMiddleware('library/audits', 'add'), AdminLibraryController.createAudit);

router.get('/overview', rbacMiddleware(['library/reports', 'library/catalog', 'library/circulation', 'library/audits', 'library/acquisitions', 'library/fines'], 'view'), AdminLibraryController.getOverviewMetrics);

module.exports = router;
