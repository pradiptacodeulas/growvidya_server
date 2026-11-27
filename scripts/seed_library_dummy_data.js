const { pool } = require('../config/db.config');
const LibrarySettingModel = require('../models/librarySetting.model');
const LibraryCatalogModel = require('../models/libraryCatalog.model');
const LibraryAcquisitionModel = require('../models/libraryAcquisition.model');
const LibraryCirculationModel = require('../models/libraryCirculation.model');
const LibraryFineAuditReportModel = require('../models/libraryFineAuditReport.model');

function addDays(dateStrOrObj, days) {
  const d = new Date(dateStrOrObj);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

async function seedSchoolLibrary(schoolId) {
  console.log(`\n--- Seeding Library Management data for School ID: ${schoolId} ---`);

  // Check if already fully seeded for this school
  const [[existingAudits]] = await pool.query(
    `SELECT COUNT(*) AS cnt FROM lib_stock_verifications WHERE school_id = ? AND status != 4`,
    [schoolId]
  );
  if (Number(existingAudits?.cnt || 0) > 0) {
    console.log(`School ${schoolId} already has ${existingAudits.cnt} shelf audits. Skipping duplicate seed.`);
    return;
  }

  // Clean up any partial seed rows for this school before seeding
  const libTables = [
    'lib_stock_verification_items',
    'lib_stock_verifications',
    'lib_fines',
    'lib_reservations',
    'lib_renewals',
    'lib_active_loans',
    'lib_circulations',
    'lib_members',
    'lib_book_copies',
    'lib_acquisition_items',
    'lib_acquisitions',
    'lib_vendors',
    'lib_book_tags',
    'lib_book_authors',
    'lib_books',
    'lib_tags',
    'lib_publishers',
    'lib_authors',
    'lib_categories',
    'lib_racks_shelves',
    'lib_libraries',
    'lib_member_policies',
  ];
  for (const tbl of libTables) {
    await pool.query(`DELETE FROM \`${tbl}\` WHERE school_id = ?`, [schoolId]);
  }

  // Fetch school's branches, classes, subjects, academic years, students, teachers, users
  const [branches] = await pool.query(
    `SELECT id, branch_name, is_main_branch FROM branch_master WHERE school_id = ? AND status != 4 ORDER BY is_main_branch DESC, id ASC`,
    [schoolId]
  );
  const mainBranchId = branches[0]?.id || 1;
  const secondaryBranchId = branches[1]?.id || mainBranchId;

  const [classes] = await pool.query(
    `SELECT id, class_name FROM class_master WHERE school_id = ? AND status = 1 ORDER BY id ASC`,
    [schoolId]
  );
  const [subjects] = await pool.query(
    `SELECT id, subject_name FROM subject_master WHERE school_id = ? AND status = 1 ORDER BY id ASC`,
    [schoolId]
  );
  const [academicYears] = await pool.query(
    `SELECT id FROM academic_year_master WHERE school_id = ? AND status = 1 ORDER BY is_current DESC, id DESC`,
    [schoolId]
  );
  const currentAyId = academicYears[0]?.id || null;

  const [students] = await pool.query(
    `SELECT id, branch_id, first_name, last_name, class, section FROM student_master WHERE school_id = ? AND status = 1 ORDER BY id ASC LIMIT 15`,
    [schoolId]
  );
  const [teachers] = await pool.query(
    `SELECT id, branch_id, first_name, last_name FROM teacher_master WHERE school_id = ? AND status = 1 ORDER BY id ASC LIMIT 10`,
    [schoolId]
  );
  const [users] = await pool.query(
    `SELECT id, branch_id, first_name, last_name FROM user_master WHERE school_id = ? AND status = 1 ORDER BY id ASC LIMIT 10`,
    [schoolId]
  );
  const librarianUserId = users[0]?.id || null;

  // 1. Initialize Tenant Settings
  await LibrarySettingModel.getSettings(schoolId);
  await LibrarySettingModel.updateSettings(schoolId, {
    accession_prefix: 'ACC',
    loan_prefix: 'LOAN',
    acq_prefix: 'ACQ',
    fine_prefix: 'FINE',
    res_prefix: 'RES',
    audit_prefix: 'LAUD',
    exclude_holidays_in_fine: 1,
    exclude_weekends_in_fine: 1,
    auto_create_student_fee_invoice: 1,
    block_tc_on_unreturned_books: 1,
    reservation_hold_hours: 48,
    due_reminder_days_before: 2,
  });

  // 2. Create Borrowing & Fine Policies
  const studentPolicyId = await LibrarySettingModel.createPolicy(schoolId, mainBranchId, {
    policy_name: 'Standard Student Borrowing Policy',
    member_type: 'STUDENT',
    max_books_allowed: 3,
    loan_duration_days: 14,
    max_renewals: 1,
    renewal_extension_days: 7,
    fine_per_day: 5,
    grace_period_days: 1,
    max_fine_cap: 500,
    max_active_reservations: 2,
    allow_self_renewal: 1,
  });

  const scholarStudentPolicyId = await LibrarySettingModel.createPolicy(schoolId, mainBranchId, {
    policy_name: 'Senior Scholar Student Policy',
    member_type: 'STUDENT',
    max_books_allowed: 4,
    loan_duration_days: 21,
    max_renewals: 2,
    renewal_extension_days: 7,
    fine_per_day: 3,
    grace_period_days: 2,
    max_fine_cap: 300,
    max_active_reservations: 3,
    allow_self_renewal: 1,
  });

  const teacherPolicyId = await LibrarySettingModel.createPolicy(schoolId, mainBranchId, {
    policy_name: 'Faculty & Teacher Research Policy',
    member_type: 'TEACHER',
    max_books_allowed: 6,
    loan_duration_days: 30,
    max_renewals: 2,
    renewal_extension_days: 14,
    fine_per_day: 0,
    grace_period_days: 5,
    max_fine_cap: 0,
    max_active_reservations: 4,
    allow_self_renewal: 1,
  });

  const staffPolicyId = await LibrarySettingModel.createPolicy(schoolId, mainBranchId, {
    policy_name: 'Administrative Staff Policy',
    member_type: 'STAFF',
    max_books_allowed: 3,
    loan_duration_days: 21,
    max_renewals: 1,
    renewal_extension_days: 7,
    fine_per_day: 2,
    grace_period_days: 2,
    max_fine_cap: 250,
    max_active_reservations: 2,
    allow_self_renewal: 1,
  });

  // 3. Create Physical Campus Libraries
  const mainLibId = await LibraryCatalogModel.createLibrary(schoolId, {
    branch_id: mainBranchId,
    library_code: 'MAIN-LIB',
    library_name: 'Central Academic Library',
    building_floor: 'Main Academic Block - 1st Floor',
    librarian_user_id: librarianUserId,
    seating_capacity: 80,
    is_default_library: 1,
  });

  const sciLibId = await LibraryCatalogModel.createLibrary(schoolId, {
    branch_id: mainBranchId,
    library_code: 'STEM-LIB',
    library_name: 'Science & Reference Wing Library',
    building_floor: 'Science Block - 2nd Floor',
    librarian_user_id: users[1]?.id || librarianUserId,
    seating_capacity: 45,
  });

  const jrLibId = await LibraryCatalogModel.createLibrary(schoolId, {
    branch_id: secondaryBranchId,
    library_code: 'JUNIOR-LIB',
    library_name: 'Junior Readers & Kids Library',
    building_floor: 'Primary Wing - Ground Floor',
    librarian_user_id: librarianUserId,
    seating_capacity: 40,
  });

  // 4. Create Racks & Shelves
  const rackSci = await LibraryCatalogModel.createRackShelf(schoolId, {
    branch_id: mainBranchId,
    library_id: mainLibId,
    rack_code: 'RACK-A1',
    shelf_label: 'SHELF-01',
    ddc_range_start: '500',
    ddc_range_end: '599',
    capacity_books: 120,
  });

  const rackLit = await LibraryCatalogModel.createRackShelf(schoolId, {
    branch_id: mainBranchId,
    library_id: mainLibId,
    rack_code: 'RACK-B1',
    shelf_label: 'SHELF-01',
    ddc_range_start: '800',
    ddc_range_end: '899',
    capacity_books: 150,
  });

  const rackComp = await LibraryCatalogModel.createRackShelf(schoolId, {
    branch_id: mainBranchId,
    library_id: sciLibId,
    rack_code: 'RACK-C1',
    shelf_label: 'SHELF-01',
    ddc_range_start: '000',
    ddc_range_end: '099',
    capacity_books: 100,
  });

  const rackRef = await LibraryCatalogModel.createRackShelf(schoolId, {
    branch_id: mainBranchId,
    library_id: sciLibId,
    rack_code: 'RACK-REF',
    shelf_label: 'SHELF-02',
    ddc_range_start: '030',
    ddc_range_end: '039',
    capacity_books: 60,
  });

  const rackJr = await LibraryCatalogModel.createRackShelf(schoolId, {
    branch_id: secondaryBranchId,
    library_id: jrLibId,
    rack_code: 'RACK-J1',
    shelf_label: 'SHELF-01',
    ddc_range_start: '820',
    ddc_range_end: '899',
    capacity_books: 100,
  });

  // 5. Create Categories
  const catPhy = await LibraryCatalogModel.createCategory(schoolId, {
    branch_id: mainBranchId,
    category_code: 'SCI-PHY',
    category_name: 'Physics & Natural Sciences',
    ddc_prefix: '530',
    description: 'Core Physics, Mechanics, Optics, and Natural Science textbooks',
  });
  const catMath = await LibraryCatalogModel.createCategory(schoolId, {
    branch_id: mainBranchId,
    category_code: 'SCI-MAT',
    category_name: 'Mathematics & Olympiad',
    ddc_prefix: '510',
    description: 'Algebra, Geometry, Calculus, and Quantitative Aptitude',
  });
  const catComp = await LibraryCatalogModel.createCategory(schoolId, {
    branch_id: mainBranchId,
    category_code: 'COMP-CS',
    category_name: 'Computer Science & AI',
    ddc_prefix: '004',
    description: 'Programming, Algorithms, Data Structures, and Information Technology',
  });
  const catEngLit = await LibraryCatalogModel.createCategory(schoolId, {
    branch_id: mainBranchId,
    category_code: 'LIT-ENG',
    category_name: 'English Literature & Fiction',
    ddc_prefix: '820',
    description: 'Classic novels, short stories, poetry, and grammar',
  });
  const catBenLit = await LibraryCatalogModel.createCategory(schoolId, {
    branch_id: mainBranchId,
    category_code: 'LIT-BEN',
    category_name: 'Bengali Literature & Classics',
    ddc_prefix: '891.44',
    description: 'Bengali novels, detective fiction, poetry, and anthologies',
  });
  const catHist = await LibraryCatalogModel.createCategory(schoolId, {
    branch_id: mainBranchId,
    category_code: 'HIST-BIO',
    category_name: 'History & Biographies',
    ddc_prefix: '920',
    description: 'World history, Indian freedom movement, and inspiring biographies',
  });
  const catRef = await LibraryCatalogModel.createCategory(schoolId, {
    branch_id: mainBranchId,
    category_code: 'REF-ENC',
    category_name: 'Reference & Encyclopedias',
    ddc_prefix: '030',
    description: 'In-library reference encyclopedias, dictionaries, and atlases',
  });

  // 6. Create Authors
  const autVerma = await LibraryCatalogModel.createAuthor(schoolId, {
    author_name: 'Dr. H.C. Verma',
    nationality: 'Indian',
    biography: 'Renowned Experimental Physicist and Professor at IIT Kanpur',
  });
  const autSharma = await LibraryCatalogModel.createAuthor(schoolId, {
    author_name: 'Dr. R.D. Sharma',
    nationality: 'Indian',
    biography: 'Mathematics Educator and Author of Standard School Textbooks',
  });
  const autKalam = await LibraryCatalogModel.createAuthor(schoolId, {
    author_name: 'Dr. A.P.J. Abdul Kalam',
    nationality: 'Indian',
    biography: 'Aerospace Scientist and 11th President of India',
  });
  const autTagore = await LibraryCatalogModel.createAuthor(schoolId, {
    author_name: 'Rabindranath Tagore',
    nationality: 'Indian',
    biography: 'Nobel Laureate Poet, Writer, Playwright, and Philosopher',
  });
  const autRay = await LibraryCatalogModel.createAuthor(schoolId, {
    author_name: 'Satyajit Ray',
    nationality: 'Indian',
    biography: 'Acclaimed Author of Feluda & Professor Shonku and Academy Award Filmmaker',
  });
  const autBala = await LibraryCatalogModel.createAuthor(schoolId, {
    author_name: 'E. Balagurusamy',
    nationality: 'Indian',
    biography: 'Computer Scientist, IT Consultant, and Former Vice Chancellor of Anna University',
  });
  const autBond = await LibraryCatalogModel.createAuthor(schoolId, {
    author_name: 'Ruskin Bond',
    nationality: 'Indian',
    biography: 'Padma Bhushan Awardee Children and Nature Fiction Author',
  });
  const autHawking = await LibraryCatalogModel.createAuthor(schoolId, {
    author_name: 'Stephen Hawking',
    nationality: 'British',
    biography: 'Theoretical Physicist, Cosmologist, and Author of A Brief History of Time',
  });

  // 7. Create Publishers
  const pubBharati = await LibraryCatalogModel.createPublisher(schoolId, {
    publisher_name: 'Bharati Bhawan Publishers & Distributors',
    city: 'New Delhi / Patna',
    contact_email: 'info@bharatibhawan.in',
    website: 'https://bharatibhawan.in',
  });
  const pubDhanpat = await LibraryCatalogModel.createPublisher(schoolId, {
    publisher_name: 'Dhanpat Rai Publications',
    city: 'New Delhi',
    contact_email: 'sales@dhanpatrai.com',
  });
  const pubOup = await LibraryCatalogModel.createPublisher(schoolId, {
    publisher_name: 'Oxford University Press India',
    city: 'New Delhi',
    contact_email: 'education.in@oup.com',
  });
  const pubAnanda = await LibraryCatalogModel.createPublisher(schoolId, {
    publisher_name: 'Ananda Publishers Pvt Ltd',
    city: 'Kolkata',
    contact_email: 'contact@anandapub.in',
  });
  const pubMcGraw = await LibraryCatalogModel.createPublisher(schoolId, {
    publisher_name: 'McGraw Hill Education India',
    city: 'Noida',
    contact_email: 'support.india@mheducation.com',
  });
  const pubPenguin = await LibraryCatalogModel.createPublisher(schoolId, {
    publisher_name: 'Penguin Random House India',
    city: 'Gurugram',
    contact_email: 'care@penguinrandomhouse.in',
  });

  // 8. Create Bibliographic Book Titles
  const findSubj = (kw) =>
    subjects.find((s) => s.subject_name.toLowerCase().includes(kw.toLowerCase()))?.id || subjects[0]?.id || null;

  const bookPhysics = await LibraryCatalogModel.createBook(schoolId, {
    branch_id: mainBranchId,
    category_id: catPhy,
    publisher_id: pubBharati,
    class_id: classes[3]?.id || classes[0]?.id || null,
    subject_id: findSubj('math') || null,
    title: 'Concepts of Physics (Volume 1)',
    subtitle: 'Mechanics, Waves, and Thermodynamics',
    isbn_13: '9788177091878',
    edition: '2026 Revised Edition',
    publication_year: 2026,
    language: 'English',
    pages: 462,
    resource_type: 'PHYSICAL_BOOK',
    ddc_call_number: '530.1 VER',
    replacement_price: 480,
    author_ids: [autVerma],
  });

  const bookMath = await LibraryCatalogModel.createBook(schoolId, {
    branch_id: mainBranchId,
    category_id: catMath,
    publisher_id: pubDhanpat,
    class_id: classes[2]?.id || classes[0]?.id || null,
    subject_id: findSubj('math'),
    title: 'Comprehensive Mathematics & Geometry',
    subtitle: 'With Solved Exercises and Olympiad Problems',
    isbn_13: '9788194192640',
    edition: '18th Edition',
    publication_year: 2026,
    language: 'English',
    pages: 720,
    resource_type: 'PHYSICAL_BOOK',
    ddc_call_number: '510.7 SHA',
    replacement_price: 650,
    author_ids: [autSharma],
  });

  const bookComputer = await LibraryCatalogModel.createBook(schoolId, {
    branch_id: mainBranchId,
    category_id: catComp,
    publisher_id: pubMcGraw,
    class_id: classes[3]?.id || classes[0]?.id || null,
    subject_id: findSubj('comp'),
    title: 'Fundamentals of Computing & Python Programming',
    subtitle: 'Problem Solving and Algorithmic Thinking for Schools',
    isbn_13: '9789353165130',
    edition: '8th Edition',
    publication_year: 2025,
    language: 'English',
    pages: 540,
    resource_type: 'PHYSICAL_BOOK',
    ddc_call_number: '005.13 BAL',
    replacement_price: 550,
    author_ids: [autBala],
  });

  const bookKalam = await LibraryCatalogModel.createBook(schoolId, {
    branch_id: mainBranchId,
    category_id: catHist,
    publisher_id: pubOup,
    class_id: classes[1]?.id || null,
    subject_id: findSubj('eng'),
    title: 'Wings of Fire: An Autobiography',
    subtitle: 'Inspiring Journey of India’s Missile Man',
    isbn_13: '9788173711466',
    edition: '25th Anniversary Edition',
    publication_year: 2024,
    language: 'English',
    pages: 180,
    resource_type: 'PHYSICAL_BOOK',
    ddc_call_number: '923.1 KAL',
    replacement_price: 350,
    author_ids: [autKalam],
  });

  const bookTagore = await LibraryCatalogModel.createBook(schoolId, {
    branch_id: mainBranchId,
    category_id: catBenLit,
    publisher_id: pubAnanda,
    class_id: classes[0]?.id || null,
    subject_id: findSubj('beng'),
    title: 'Sanchayita & Gitanjali Selected Works',
    subtitle: 'Classic Bengali Poetry and Lyrical Verse',
    isbn_13: '9788171676767',
    edition: 'Centenary Hardcover',
    publication_year: 2023,
    language: 'Bengali',
    pages: 610,
    resource_type: 'PHYSICAL_BOOK',
    ddc_call_number: '891.441 TAG',
    replacement_price: 420,
    author_ids: [autTagore],
  });

  const bookFeluda = await LibraryCatalogModel.createBook(schoolId, {
    branch_id: mainBranchId,
    category_id: catBenLit,
    publisher_id: pubAnanda,
    class_id: classes[1]?.id || null,
    subject_id: findSubj('beng'),
    title: 'The Complete Adventures of Feluda (Vol 1)',
    subtitle: 'Classic Detective Stories & Mysteries',
    isbn_13: '9780143032779',
    edition: 'Collector Edition',
    publication_year: 2024,
    language: 'English',
    pages: 816,
    resource_type: 'PHYSICAL_BOOK',
    ddc_call_number: '891.443 RAY',
    replacement_price: 499,
    author_ids: [autRay],
  });

  const bookBond = await LibraryCatalogModel.createBook(schoolId, {
    branch_id: secondaryBranchId,
    category_id: catEngLit,
    publisher_id: pubPenguin,
    class_id: classes[0]?.id || null,
    subject_id: findSubj('eng'),
    title: 'The Blue Umbrella & Stories from the Hills',
    subtitle: 'Illustrated Children’s Reader',
    isbn_13: '9788171673407',
    edition: 'Illustrated Edition',
    publication_year: 2025,
    language: 'English',
    pages: 140,
    resource_type: 'PHYSICAL_BOOK',
    ddc_call_number: '823.91 BON',
    replacement_price: 220,
    author_ids: [autBond],
  });

  const bookEncyclopedia = await LibraryCatalogModel.createBook(schoolId, {
    branch_id: mainBranchId,
    category_id: catRef,
    publisher_id: pubOup,
    class_id: null,
    subject_id: null,
    title: 'Oxford Illustrated Science & Cosmos Encyclopedia',
    subtitle: 'Library Reading Room Reference Edition',
    isbn_13: '9780199568758',
    edition: '4th Reference Edition',
    publication_year: 2025,
    language: 'English',
    pages: 960,
    resource_type: 'REFERENCE_ONLY',
    is_reference_only: true,
    ddc_call_number: '032 HAW',
    replacement_price: 2200,
    author_ids: [autHawking],
  });

  // 9. Create Book Vendors & Donors
  const vendorNbd = await LibraryAcquisitionModel.createVendor(schoolId, {
    branch_id: mainBranchId,
    vendor_code: 'VEN-NBD-01',
    vendor_name: 'National Book Distributors Pvt Ltd',
    contact_person: 'Rajesh Khanna',
    phone: '9830011223',
    email: 'orders@nationalbooks.in',
    gst_no: '19AAACN1234F1Z5',
    address: '14 College Street, Boipara, Kolkata - 700073',
  });

  const vendorScholastic = await LibraryAcquisitionModel.createVendor(schoolId, {
    branch_id: mainBranchId,
    vendor_code: 'VEN-ESA-02',
    vendor_name: 'Eastern Scholastic & Academic Suppliers',
    contact_person: 'Subir Sen',
    phone: '9831144556',
    email: 'supply@easternscholastic.com',
    gst_no: '19AABCE5678G1Z2',
    address: 'Salt Lake Sector V, Kolkata - 700091',
  });

  const donorAlumni = await LibraryAcquisitionModel.createVendor(schoolId, {
    branch_id: mainBranchId,
    vendor_code: 'DON-ALU-01',
    vendor_name: 'School Alumni & Parent Book Foundation',
    contact_person: 'Dr. Anirban Ghosh',
    phone: '9830099887',
    email: 'alumni.trust@growvidya.edu',
    address: 'Campus Alumni Cell',
  });

  // 10. Create Acquisitions (Auto-Accessions Physical Copies!)
  await LibraryAcquisitionModel.createAcquisition(schoolId, {
    branch_id: mainBranchId,
    library_id: mainLibId,
    vendor_id: vendorNbd,
    acquisition_type: 'PURCHASE',
    acq_status: 'RECEIVED',
    invoice_no: 'INV-NBD-2026-104',
    order_date: addDays(new Date(), -45),
    created_by: librarianUserId,
    remarks: 'Annual STEM & Literature catalog stock replenishment',
    items: [
      { book_id: bookPhysics, ordered_qty: 4, received_qty: 4, unit_price: 480, discount_pct: 10, rack_shelf_id: rackSci },
      { book_id: bookMath, ordered_qty: 4, received_qty: 4, unit_price: 650, discount_pct: 10, rack_shelf_id: rackSci },
      { book_id: bookTagore, ordered_qty: 3, received_qty: 3, unit_price: 420, discount_pct: 5, rack_shelf_id: rackLit },
      { book_id: bookFeluda, ordered_qty: 3, received_qty: 3, unit_price: 499, discount_pct: 5, rack_shelf_id: rackLit },
    ],
  });

  await LibraryAcquisitionModel.createAcquisition(schoolId, {
    branch_id: mainBranchId,
    library_id: sciLibId,
    vendor_id: vendorScholastic,
    acquisition_type: 'PURCHASE',
    acq_status: 'RECEIVED',
    invoice_no: 'INV-ESA-2026-219',
    order_date: addDays(new Date(), -30),
    created_by: librarianUserId,
    remarks: 'Computer Lab & Reference Wing book procurement',
    items: [
      { book_id: bookComputer, ordered_qty: 3, received_qty: 3, unit_price: 550, discount_pct: 8, rack_shelf_id: rackComp },
    ],
  });

  await LibraryAcquisitionModel.createAcquisition(schoolId, {
    branch_id: mainBranchId,
    library_id: mainLibId,
    vendor_id: donorAlumni,
    donor_name: 'School Alumni & Parent Book Foundation',
    acquisition_type: 'DONATION',
    acq_status: 'RECEIVED',
    invoice_no: 'DON-GIFT-2026-08',
    order_date: addDays(new Date(), -25),
    created_by: librarianUserId,
    remarks: 'Donated inspirational & children reading books',
    items: [
      { book_id: bookKalam, ordered_qty: 3, received_qty: 3, unit_price: 350, discount_pct: 100, rack_shelf_id: rackLit },
      { book_id: bookBond, ordered_qty: 2, received_qty: 2, unit_price: 220, discount_pct: 100, rack_shelf_id: rackJr },
    ],
  });

  // Also manually accession 2 copies of the Reference-Only Encyclopedia
  await LibraryCatalogModel.createBookCopy(schoolId, {
    branch_id: mainBranchId,
    library_id: sciLibId,
    book_id: bookEncyclopedia,
    rack_shelf_id: rackRef,
    copy_condition: 'NEW',
    availability_status: 'AVAILABLE',
    is_reference_only: 1,
    purchase_price: 2200,
    acquired_date: addDays(new Date(), -20),
  });
  await LibraryCatalogModel.createBookCopy(schoolId, {
    branch_id: mainBranchId,
    library_id: mainLibId,
    book_id: bookEncyclopedia,
    rack_shelf_id: rackSci,
    copy_condition: 'NEW',
    availability_status: 'AVAILABLE',
    is_reference_only: 1,
    purchase_price: 2200,
    acquired_date: addDays(new Date(), -20),
  });

  // 11. Enroll Library Members (Students, Teachers, Staff)
  const enrolledStudentMemberIds = [];
  for (let i = 0; i < Math.min(students.length, 10); i++) {
    const stu = students[i];
    const mId = await LibraryCirculationModel.enrollMember(schoolId, {
      branch_id: stu.branch_id || mainBranchId,
      member_type: 'STUDENT',
      student_id: stu.id,
      policy_id: i % 3 === 0 ? scholarStudentPolicyId : studentPolicyId,
      joined_date: addDays(new Date(), -60),
    });
    enrolledStudentMemberIds.push({ memberId: mId, student: stu });
  }

  const enrolledTeacherMemberIds = [];
  for (let i = 0; i < teachers.length; i++) {
    const tch = teachers[i];
    const mId = await LibraryCirculationModel.enrollMember(schoolId, {
      branch_id: tch.branch_id || mainBranchId,
      member_type: 'TEACHER',
      teacher_id: tch.id,
      policy_id: teacherPolicyId,
      joined_date: addDays(new Date(), -90),
    });
    enrolledTeacherMemberIds.push({ memberId: mId, teacher: tch });
  }

  const enrolledStaffMemberIds = [];
  const schoolUsers = users.filter((u) => Number(u.school_id || schoolId) === Number(schoolId));
  for (let i = 0; i < Math.min(schoolUsers.length, 3); i++) {
    const usr = schoolUsers[i];
    const mId = await LibraryCirculationModel.enrollMember(schoolId, {
      branch_id: usr.branch_id || mainBranchId,
      member_type: 'STAFF',
      user_id: usr.id,
      policy_id: staffPolicyId,
      joined_date: addDays(new Date(), -90),
    });
    enrolledStaffMemberIds.push({ memberId: mId, user: usr });
  }

  // Fetch all available non-reference copies so we can create realistic circulation transactions
  const allCopies = await LibraryCatalogModel.getBookCopies(schoolId, { availabilityStatus: 'AVAILABLE' });
  const borrowableCopies = allCopies
    .filter((cp) => !cp.is_reference_only && cp.resource_type !== 'REFERENCE_ONLY')
    .reverse();

  // 12. Create Circulations, Renewals, Overdue Loans, Returns, Fines & Reservations (when members exist)
  if (enrolledStudentMemberIds.length > 0 && borrowableCopies.length >= 10) {
    const stu1 = enrolledStudentMemberIds[0].memberId;
    const stu2 = (enrolledStudentMemberIds[1] || enrolledStudentMemberIds[0]).memberId;
    const stu3 = (enrolledStudentMemberIds[2] || enrolledStudentMemberIds[0]).memberId;
    const stu4 = (enrolledStudentMemberIds[3] || enrolledStudentMemberIds[0]).memberId;
    const stu5 = (enrolledStudentMemberIds[4] || enrolledStudentMemberIds[0]).memberId;
    const tch1 = enrolledTeacherMemberIds[0]?.memberId || stu1;
    const tch2 = enrolledTeacherMemberIds[1]?.memberId || tch1;

    // A) Loan 1: Issued to Student 1, then Returned on time in GOOD condition (0 fine)
    const loan1 = await LibraryCirculationModel.issueBook(schoolId, {
      member_id: stu1,
      copy_id: borrowableCopies[0].id,
      academic_year_id: currentAyId,
      issue_date: addDays(new Date(), -20),
      due_date: addDays(new Date(), -6),
      issued_by: librarianUserId,
      remarks: 'Regular physics textbook issue',
    });
    await LibraryCirculationModel.returnBook(schoolId, loan1.id, {
      return_date: addDays(new Date(), -7),
      return_condition: 'GOOD',
      damage_fine_amount: 0,
      returned_to: librarianUserId,
      remarks: 'Returned on time in good condition',
    });

    // B) Loan 2: Issued to Student 2 in the past, Returned late (Overdue fine + Damage fine -> UNPAID so admin can test Collect/Waive & TC No-Dues Hold!)
    const loan2 = await LibraryCirculationModel.issueBook(schoolId, {
      member_id: stu2,
      copy_id: borrowableCopies[1].id,
      academic_year_id: currentAyId,
      issue_date: addDays(new Date(), -25),
      due_date: addDays(new Date(), -12),
      issued_by: librarianUserId,
      remarks: 'Mathematics practice book loan',
    });
    await LibraryCirculationModel.returnBook(schoolId, loan2.id, {
      return_date: addDays(new Date(), -1),
      return_condition: 'FAIR',
      damage_fine_amount: 40,
      returned_to: librarianUserId,
      remarks: 'Returned late with minor cover crease',
    });

    // C) Loan 3: Issued to Student 3 in the past, Returned late -> Fine Assessed -> Fine Collected (PAID)!
    const loan3 = await LibraryCirculationModel.issueBook(schoolId, {
      member_id: stu3,
      copy_id: borrowableCopies[2].id,
      academic_year_id: currentAyId,
      issue_date: addDays(new Date(), -28),
      due_date: addDays(new Date(), -14),
      issued_by: librarianUserId,
      remarks: 'Bengali literature reading assignment',
    });
    const ret3 = await LibraryCirculationModel.returnBook(schoolId, loan3.id, {
      return_date: addDays(new Date(), -3),
      return_condition: 'GOOD',
      damage_fine_amount: 25,
      returned_to: librarianUserId,
      remarks: 'Returned past due date; fine settled at counter',
    });
    if (Array.isArray(ret3.created_fine_ids) && ret3.created_fine_ids.length > 0) {
      for (const fId of ret3.created_fine_ids) {
        await LibraryFineAuditReportModel.settleOrWaiveFine(schoolId, fId, {
          action: 'PAY',
          user_id: librarianUserId,
          remarks: 'Collected in cash at circulation counter',
        });
      }
    }

    // D) Loan 4: Currently ACTIVE loan for Student 1, and RENEWED once!
    const loan4 = await LibraryCirculationModel.issueBook(schoolId, {
      member_id: stu1,
      copy_id: borrowableCopies[4].id,
      academic_year_id: currentAyId,
      issue_date: addDays(new Date(), -5),
      due_date: addDays(new Date(), 9),
      issued_by: librarianUserId,
      remarks: 'Active student reading loan',
    });
    await LibraryCirculationModel.renewLoan(schoolId, loan4.id, {
      renewedByUserId: librarianUserId,
      isSelfRenewal: false,
      remarks: 'Extended for project work',
    });

    // E) Loan 5: Currently ACTIVE loan for Teacher 1
    await LibraryCirculationModel.issueBook(schoolId, {
      member_id: tch1,
      copy_id: borrowableCopies[5].id,
      academic_year_id: currentAyId,
      issue_date: addDays(new Date(), -4),
      due_date: addDays(new Date(), 26),
      issued_by: librarianUserId,
      remarks: 'Faculty classroom reference',
    });

    // F) Loan 6: Currently OVERDUE loan for Student 4 (due date 8 days ago, still unreturned!)
    const loan6 = await LibraryCirculationModel.issueBook(schoolId, {
      member_id: stu4,
      copy_id: borrowableCopies[6].id,
      academic_year_id: currentAyId,
      issue_date: addDays(new Date(), -22),
      due_date: addDays(new Date(), -8),
      issued_by: librarianUserId,
      remarks: 'Exam preparation loan (now overdue)',
    });
    await pool.query(
      `UPDATE lib_circulations SET loan_status = 'OVERDUE', issued_at = ? WHERE id = ?`,
      [addDays(new Date(), -22) + ' 10:30:00', loan6.id]
    );

    // G) Loan 7: Currently OVERDUE loan for Student 5 (due date 4 days ago, still unreturned!)
    const loan7 = await LibraryCirculationModel.issueBook(schoolId, {
      member_id: stu5,
      copy_id: borrowableCopies[7].id,
      academic_year_id: currentAyId,
      issue_date: addDays(new Date(), -18),
      due_date: addDays(new Date(), -4),
      issued_by: librarianUserId,
      remarks: 'Computer programming practice book (overdue)',
    });
    await pool.query(
      `UPDATE lib_circulations SET loan_status = 'OVERDUE', issued_at = ? WHERE id = ?`,
      [addDays(new Date(), -18) + ' 11:15:00', loan7.id]
    );

    // H) Loan 8 + Reservation Promotion: Issue a book, place Teacher 2 in the FIFO Reservation Queue, then Return the book so Teacher 2's reservation automatically upgrades to READY_FOR_PICKUP (RESERVED_HOLD)!
    const holdTargetCopy = borrowableCopies[8];
    const loan8 = await LibraryCirculationModel.issueBook(schoolId, {
      member_id: stu3,
      copy_id: holdTargetCopy.id,
      academic_year_id: currentAyId,
      issue_date: addDays(new Date(), -10),
      due_date: addDays(new Date(), 4),
      issued_by: librarianUserId,
      remarks: 'Short-term loan before reservation hold',
    });

    // Queue 2 reservations for that book title
    await LibraryCirculationModel.createReservation(schoolId, {
      branch_id: mainBranchId,
      library_id: holdTargetCopy.library_id,
      book_id: holdTargetCopy.book_id,
      member_id: tch2,
      notes: 'Requested for upcoming science seminar',
    });

    await LibraryCirculationModel.createReservation(schoolId, {
      branch_id: mainBranchId,
      library_id: holdTargetCopy.library_id,
      book_id: holdTargetCopy.book_id,
      member_id: stu1,
      notes: 'Waitlisted in FIFO queue position #2',
    });

    // Return loan 8 so reservation #1 (Teacher 2) is automatically promoted to READY_FOR_PICKUP and reservation #2 stays QUEUED!
    await LibraryCirculationModel.returnBook(schoolId, loan8.id, {
      return_date: new Date().toISOString().slice(0, 10),
      return_condition: 'GOOD',
      damage_fine_amount: 0,
      returned_to: librarianUserId,
      remarks: 'Returned and auto-allocated to FIFO reservation queue #1',
    });
  }

  // 13. Create Physical Shelf Stock Verification Audits
  await LibraryFineAuditReportModel.createAudit(schoolId, {
    branch_id: mainBranchId,
    library_id: mainLibId,
    academic_year_id: currentAyId,
    audit_date: addDays(new Date(), -5),
    user_id: librarianUserId,
    remarks: 'Monthly physical barcode verification of Central Academic Library — All copies accounted for',
    missing_copy_ids: [],
  });

  await LibraryFineAuditReportModel.createAudit(schoolId, {
    branch_id: mainBranchId,
    library_id: sciLibId,
    academic_year_id: currentAyId,
    audit_date: new Date().toISOString().slice(0, 10),
    user_id: librarianUserId,
    remarks: 'STEM & Reference Wing shelf verification audit completed',
    missing_copy_ids: [],
  });

  console.log(`Completed seeding Library Management data for School ID: ${schoolId}`);
}

(async () => {
  try {
    const [schools] = await pool.query(`SELECT id, school_name FROM school_master WHERE status != 4 ORDER BY id ASC`);
    for (const s of schools) {
      await seedSchoolLibrary(s.id);
    }

    // Print verification summary for all schools
    const [summary] = await pool.query(`
      SELECT
        school_id,
        (SELECT COUNT(*) FROM lib_libraries l WHERE l.school_id = sm.id AND l.status != 4) AS libraries,
        (SELECT COUNT(*) FROM lib_racks_shelves r WHERE r.school_id = sm.id AND r.status != 4) AS racks,
        (SELECT COUNT(*) FROM lib_categories c WHERE c.school_id = sm.id AND c.status != 4) AS categories,
        (SELECT COUNT(*) FROM lib_authors a WHERE a.school_id = sm.id AND a.status != 4) AS authors,
        (SELECT COUNT(*) FROM lib_publishers p WHERE p.school_id = sm.id AND p.status != 4) AS publishers,
        (SELECT COUNT(*) FROM lib_books b WHERE b.school_id = sm.id AND b.status != 4) AS books,
        (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.school_id = sm.id AND bc.status != 4) AS copies,
        (SELECT COUNT(*) FROM lib_acquisitions acq WHERE acq.school_id = sm.id AND acq.status != 4) AS acquisitions,
        (SELECT COUNT(*) FROM lib_member_policies mp WHERE mp.school_id = sm.id AND mp.status != 4) AS policies,
        (SELECT COUNT(*) FROM lib_members m WHERE m.school_id = sm.id AND m.status != 4) AS members,
        (SELECT COUNT(*) FROM lib_circulations ci WHERE ci.school_id = sm.id AND ci.status != 4) AS circulations,
        (SELECT COUNT(*) FROM lib_reservations rs WHERE rs.school_id = sm.id AND rs.status != 4) AS reservations,
        (SELECT COUNT(*) FROM lib_fines fn WHERE fn.school_id = sm.id AND fn.status != 4) AS fines,
        (SELECT COUNT(*) FROM lib_stock_verifications sv WHERE sv.school_id = sm.id AND sv.status != 4) AS audits
      FROM (SELECT id, id AS school_id FROM school_master WHERE status != 4) sm
    `);
    console.log('\n=== LIBRARY SEED SUMMARY BY SCHOOL ===');
    console.table(summary);
    process.exit(0);
  } catch (err) {
    console.error('Failed to seed library dummy data:', err);
    process.exit(1);
  }
})();
