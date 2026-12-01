const express = require('express');
const router = express.Router();
const authenticateToken = require('../middlewares/auth.middleware');
const rbacMiddleware = require('../middlewares/rbac.middleware');
const AdminLibraryController = require('../controllers/adminLibrary.controller');

router.use(authenticateToken);

// 0. Dynamic Schema Options for All Library Dropdowns
router.get('/options', AdminLibraryController.getOptions);

// 1. Tenant Library Settings & Policies
router.get('/settings', rbacMiddleware(['library/settings', 'library/catalog', 'library/circulation'], 'view'), AdminLibraryController.getSettings);
router.put('/settings', rbacMiddleware('library/settings', 'edit'), AdminLibraryController.updateSettings);

router.get('/policies', rbacMiddleware(['library/policies', 'library/members', 'library/circulation'], 'view'), AdminLibraryController.getPolicies);
router.post('/policies', rbacMiddleware('library/policies', 'add'), AdminLibraryController.createPolicy);
router.put('/policies/:id', rbacMiddleware('library/policies', 'edit'), AdminLibraryController.updatePolicy);
router.delete('/policies/:id', rbacMiddleware('library/policies', 'delete'), AdminLibraryController.deletePolicy);

// 2. Physical Libraries & Racks/Shelves
router.get('/libraries', rbacMiddleware(['library/catalog', 'library/copies', 'library/circulation', 'library/acquisitions', 'library/audits'], 'view'), AdminLibraryController.getLibraries);
router.post('/libraries', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createLibrary);
router.put('/libraries/:id', rbacMiddleware('library/catalog', 'edit'), AdminLibraryController.updateLibrary);
router.delete('/libraries/:id', rbacMiddleware('library/catalog', 'delete'), AdminLibraryController.deleteLibrary);

router.get('/racks', rbacMiddleware(['library/catalog', 'library/copies', 'library/acquisitions'], 'view'), AdminLibraryController.getRacksShelves);
router.post('/racks', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createRackShelf);
router.put('/racks/:id', rbacMiddleware('library/catalog', 'edit'), AdminLibraryController.updateRackShelf);
router.delete('/racks/:id', rbacMiddleware('library/catalog', 'delete'), AdminLibraryController.deleteRackShelf);

// 3. Categories, Authors, Publishers, Tags & Bibliographic Catalog
router.get('/categories', rbacMiddleware(['library/catalog', 'library/copies'], 'view'), AdminLibraryController.getCategories);
router.post('/categories', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createCategory);
router.put('/categories/:id', rbacMiddleware('library/catalog', 'edit'), AdminLibraryController.updateCategory);
router.delete('/categories/:id', rbacMiddleware('library/catalog', 'delete'), AdminLibraryController.deleteCategory);

router.get('/authors', rbacMiddleware('library/catalog', 'view'), AdminLibraryController.getAuthors);
router.post('/authors', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createAuthor);
router.put('/authors/:id', rbacMiddleware('library/catalog', 'edit'), AdminLibraryController.updateAuthor);
router.delete('/authors/:id', rbacMiddleware('library/catalog', 'delete'), AdminLibraryController.deleteAuthor);

router.get('/publishers', rbacMiddleware('library/catalog', 'view'), AdminLibraryController.getPublishers);
router.post('/publishers', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createPublisher);
router.put('/publishers/:id', rbacMiddleware('library/catalog', 'edit'), AdminLibraryController.updatePublisher);
router.delete('/publishers/:id', rbacMiddleware('library/catalog', 'delete'), AdminLibraryController.deletePublisher);

router.get('/tags', rbacMiddleware('library/catalog', 'view'), AdminLibraryController.getTags);
router.post('/tags', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createTag);

router.get('/books', rbacMiddleware(['library/catalog', 'library/copies', 'library/acquisitions', 'library/circulation', 'library/reservations'], 'view'), AdminLibraryController.getBooks);
router.post('/books', rbacMiddleware('library/catalog', 'add'), AdminLibraryController.createBook);
router.put('/books/:id', rbacMiddleware('library/catalog', 'edit'), AdminLibraryController.updateBook);
router.delete('/books/:id', rbacMiddleware('library/catalog', 'delete'), AdminLibraryController.deleteBook);

// 4. Physical Book Copies / Accession Register
router.get('/copies', rbacMiddleware(['library/copies', 'library/circulation', 'library/audits'], 'view'), AdminLibraryController.getBookCopies);
router.post('/copies', rbacMiddleware('library/copies', 'add'), AdminLibraryController.createBookCopy);
router.put('/copies/:id', rbacMiddleware('library/copies', 'edit'), AdminLibraryController.updateBookCopy);
router.delete('/copies/:id', rbacMiddleware('library/copies', 'delete'), AdminLibraryController.deleteBookCopy);

// 5. Vendors & Acquisitions
router.get('/vendors', rbacMiddleware('library/acquisitions', 'view'), AdminLibraryController.getVendors);
router.post('/vendors', rbacMiddleware('library/acquisitions', 'add'), AdminLibraryController.createVendor);
router.put('/vendors/:id', rbacMiddleware('library/acquisitions', 'edit'), AdminLibraryController.updateVendor);
router.delete('/vendors/:id', rbacMiddleware('library/acquisitions', 'delete'), AdminLibraryController.deleteVendor);

router.get('/acquisitions', rbacMiddleware('library/acquisitions', 'view'), AdminLibraryController.getAcquisitions);
router.post('/acquisitions', rbacMiddleware('library/acquisitions', 'add'), AdminLibraryController.createAcquisition);

// 6. Library Members, Circulations (Issue, Renew, Return) & Reservations
router.get('/members', rbacMiddleware(['library/members', 'library/circulation', 'library/reservations', 'library/fines'], 'view'), AdminLibraryController.getMembers);
router.get('/members/:id/id-card-pdf', rbacMiddleware(['library/members', 'library/circulation'], 'view'), AdminLibraryController.downloadMemberIdCardPdf);
router.post('/members', rbacMiddleware('library/members', 'add'), AdminLibraryController.enrollMember);
router.put('/members/:id', rbacMiddleware('library/members', 'edit'), AdminLibraryController.updateMember);

router.get('/circulations', rbacMiddleware(['library/circulation', 'library/fines'], 'view'), AdminLibraryController.getCirculations);
router.post('/circulations/issue', rbacMiddleware('library/circulation', 'add'), AdminLibraryController.issueBook);
router.put('/circulations/:id/renew', rbacMiddleware('library/circulation', 'edit'), AdminLibraryController.renewLoan);
router.put('/circulations/:id/return', rbacMiddleware('library/circulation', 'edit'), AdminLibraryController.returnBook);

router.get('/reservations', rbacMiddleware(['library/reservations', 'library/circulation'], 'view'), AdminLibraryController.getReservations);
router.post('/reservations', rbacMiddleware('library/reservations', 'add'), AdminLibraryController.createReservation);
router.put('/reservations/:id/allocate', rbacMiddleware('library/reservations', 'edit'), AdminLibraryController.allocateReservation);
router.post('/reservations/:id/fulfill', rbacMiddleware(['library/reservations', 'library/circulation'], 'add'), AdminLibraryController.fulfillReservation);
router.put('/reservations/:id/cancel', rbacMiddleware('library/reservations', 'edit'), AdminLibraryController.cancelReservation);

// 7. Fines, No-Dues Clearance, Stock Audits & Overview Reports
router.get('/fines', rbacMiddleware('library/fines', 'view'), AdminLibraryController.getFines);
router.post('/fines', rbacMiddleware('library/fines', 'add'), AdminLibraryController.createManualFine);
router.put('/fines/:id/settle', rbacMiddleware('library/fines', 'edit'), AdminLibraryController.settleOrWaiveFine);

router.get('/no-dues', rbacMiddleware(['library/fines', 'library/circulation', 'certificate/certificatecreate'], 'view'), AdminLibraryController.checkNoDues);

router.get('/audits', rbacMiddleware('library/audits', 'view'), AdminLibraryController.getAudits);
router.get('/audits/:id', rbacMiddleware(['library/audits', 'library/reports'], 'view'), AdminLibraryController.getAuditDetails);
router.post('/audits', rbacMiddleware('library/audits', 'add'), AdminLibraryController.createAudit);

router.get('/overview', rbacMiddleware(['library/reports', 'library/catalog', 'library/circulation'], 'view'), AdminLibraryController.getOverviewMetrics);

module.exports = router;
