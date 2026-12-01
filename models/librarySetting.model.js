const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');

class LibrarySettingModel {
  /**
   * Initialize all 23 lib_* tables in MySQL/MariaDB InnoDB.
   * Zero dummy or static seed rows are inserted.
   */
  static async initTable() {
    const conn = await pool.getConnection();
    try {
      // 1. lib_tenant_settings (1:1 per school)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_tenant_settings (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          accession_prefix VARCHAR(20) NOT NULL DEFAULT 'ACC',
          loan_prefix VARCHAR(20) NOT NULL DEFAULT 'LOAN',
          acq_prefix VARCHAR(20) NOT NULL DEFAULT 'ACQ',
          fine_prefix VARCHAR(20) NOT NULL DEFAULT 'FINE',
          res_prefix VARCHAR(20) NOT NULL DEFAULT 'RES',
          audit_prefix VARCHAR(20) NOT NULL DEFAULT 'LAUD',
          exclude_holidays_in_fine TINYINT(1) NOT NULL DEFAULT 1,
          exclude_weekends_in_fine TINYINT(1) NOT NULL DEFAULT 1,
          auto_create_student_fee_invoice TINYINT(1) NOT NULL DEFAULT 1,
          block_tc_on_unreturned_books TINYINT(1) NOT NULL DEFAULT 1,
          reservation_hold_hours INT(11) NOT NULL DEFAULT 48,
          due_reminder_days_before INT(11) NOT NULL DEFAULT 2,
          default_fine_fee_component_id INT(11) DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_settings_school (school_id),
          CONSTRAINT fk_lib_set_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_set_fee_comp FOREIGN KEY (default_fine_fee_component_id) REFERENCES fee_components(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 2. lib_member_policies (Circulation rules per member type / class)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_member_policies (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) DEFAULT NULL,
          policy_name VARCHAR(150) NOT NULL,
          member_type ENUM('STUDENT','TEACHER','STAFF') NOT NULL DEFAULT 'STUDENT',
          class_id INT(11) DEFAULT NULL,
          max_books_allowed INT(11) NOT NULL DEFAULT 2,
          loan_duration_days INT(11) NOT NULL DEFAULT 14,
          max_renewals INT(11) NOT NULL DEFAULT 1,
          renewal_extension_days INT(11) NOT NULL DEFAULT 7,
          fine_per_day DECIMAL(10,2) NOT NULL DEFAULT 0.00,
          grace_period_days INT(11) NOT NULL DEFAULT 0,
          max_fine_cap DECIMAL(10,2) DEFAULT NULL,
          max_active_reservations INT(11) NOT NULL DEFAULT 2,
          allow_self_renewal TINYINT(1) NOT NULL DEFAULT 1,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_lib_pol_school (school_id, branch_id, member_type, class_id, status),
          CONSTRAINT fk_lib_pol_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_pol_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_pol_class FOREIGN KEY (class_id) REFERENCES class_master(id) ON DELETE SET NULL,
          CONSTRAINT chk_lib_pol_limits CHECK (max_books_allowed > 0 AND loan_duration_days > 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 3. lib_libraries (Physical Campus Library Rooms)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_libraries (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          library_code VARCHAR(50) NOT NULL,
          library_name VARCHAR(150) NOT NULL,
          building_floor VARCHAR(150) DEFAULT NULL,
          librarian_role_type VARCHAR(20) DEFAULT NULL,
          librarian_user_id INT(11) DEFAULT NULL,
          librarian_user_ids VARCHAR(500) DEFAULT NULL,
          seating_capacity INT(11) NOT NULL DEFAULT 0,
          is_default_library TINYINT(1) NOT NULL DEFAULT 0,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_library_code (school_id, branch_id, library_code),
          INDEX idx_lib_library_school_branch (school_id, branch_id, status),
          CONSTRAINT fk_lib_lib_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_lib_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      const [libRoleCols] = await conn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_libraries' AND COLUMN_NAME = 'librarian_role_type'`
      );
      if (libRoleCols.length === 0) {
        await conn.query(
          `ALTER TABLE lib_libraries ADD COLUMN librarian_role_type VARCHAR(20) DEFAULT NULL AFTER building_floor`
        );
      }

      const [libIdsCols] = await conn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_libraries' AND COLUMN_NAME = 'librarian_user_ids'`
      );
      if (libIdsCols.length === 0) {
        await conn.query(
          `ALTER TABLE lib_libraries ADD COLUMN librarian_user_ids VARCHAR(500) DEFAULT NULL AFTER librarian_user_id`
        );
      }

      const [libFks] = await conn.query(
        `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_libraries' AND CONSTRAINT_NAME = 'fk_lib_lib_librarian'`
      );
      if (libFks.length > 0) {
        await conn.query(`ALTER TABLE lib_libraries DROP FOREIGN KEY fk_lib_lib_librarian`);
      }

      await conn.query(
        `UPDATE lib_libraries
         SET librarian_role_type = 'STAFF'
         WHERE librarian_user_id IS NOT NULL AND (librarian_role_type IS NULL OR librarian_role_type = '')`
      );

      await conn.query(
        `UPDATE lib_libraries
         SET librarian_user_ids = CAST(librarian_user_id AS CHAR)
         WHERE librarian_user_id IS NOT NULL AND (librarian_user_ids IS NULL OR librarian_user_ids = '')`
      );

      // 4. lib_racks_shelves (Rack & Shelf Locations inside a Library)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_racks_shelves (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          library_id INT(11) NOT NULL,
          rack_code VARCHAR(50) NOT NULL,
          shelf_label VARCHAR(50) NOT NULL,
          ddc_range_start VARCHAR(30) DEFAULT NULL,
          ddc_range_end VARCHAR(30) DEFAULT NULL,
          capacity_books INT(11) NOT NULL DEFAULT 0,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_rack_shelf (school_id, library_id, rack_code, shelf_label),
          INDEX idx_lib_rack_library (school_id, branch_id, library_id, status),
          CONSTRAINT fk_lib_rack_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_rack_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_rack_library FOREIGN KEY (library_id) REFERENCES lib_libraries(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 5. lib_categories (Hierarchical DDC / Subject / Genre Classification)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_categories (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) DEFAULT NULL,
          parent_id INT(11) DEFAULT NULL,
          category_code VARCHAR(50) NOT NULL,
          category_name VARCHAR(150) NOT NULL,
          ddc_prefix VARCHAR(30) DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_cat_code (school_id, category_code),
          INDEX idx_lib_cat_school (school_id, branch_id, status),
          CONSTRAINT fk_lib_cat_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_cat_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_cat_parent FOREIGN KEY (parent_id) REFERENCES lib_categories(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      const [descCols] = await conn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_categories' AND COLUMN_NAME = 'description'`
      );
      if (descCols.length > 0) {
        await conn.query(`ALTER TABLE lib_categories DROP COLUMN description`);
      }

      // 6. lib_authors
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_authors (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) DEFAULT NULL,
          author_name VARCHAR(180) NOT NULL,
          nationality VARCHAR(80) DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_lib_author_school (school_id, branch_id, author_name, status),
          CONSTRAINT fk_lib_aut_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_aut_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      const [bioCols] = await conn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_authors' AND COLUMN_NAME = 'biography'`
      );
      if (bioCols.length > 0) {
        await conn.query(`ALTER TABLE lib_authors DROP COLUMN biography`);
      }

      // Normalize any legacy country/demonym strings in lib_authors.nationality to countries.id
      try {
        await conn.query(`
          UPDATE lib_authors a
          INNER JOIN countries co
            ON LOWER(TRIM(a.nationality)) = LOWER(co.name)
            OR (LOWER(TRIM(a.nationality)) = 'indian' AND LOWER(co.name) = 'india')
            OR (LOWER(TRIM(a.nationality)) IN ('british', 'uk') AND LOWER(co.name) = 'united kingdom')
            OR (LOWER(TRIM(a.nationality)) IN ('american', 'usa', 'us') AND LOWER(co.name) = 'united states')
          SET a.nationality = CAST(co.id AS CHAR)
          WHERE a.nationality IS NOT NULL
            AND a.nationality NOT REGEXP '^[0-9]+$'
        `);
      } catch (e) {
        // Ignore if countries table is not yet populated
      }

      // 7. lib_publishers
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_publishers (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) DEFAULT NULL,
          publisher_name VARCHAR(180) NOT NULL,
          city VARCHAR(100) DEFAULT NULL,
          website VARCHAR(200) DEFAULT NULL,
          contact_email VARCHAR(150) DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_lib_pub_school (school_id, branch_id, publisher_name, status),
          CONSTRAINT fk_lib_pub_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_pub_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // Normalize any legacy city names in lib_publishers.city to cities.id
      try {
        await conn.query(`
          UPDATE lib_publishers p
          INNER JOIN cities ct
            ON LOWER(TRIM(p.city)) = LOWER(ct.name)
            OR (LOWER(TRIM(p.city)) = 'new delhi / patna' AND LOWER(ct.name) = 'patna')
            OR (LOWER(TRIM(p.city)) = 'gurugram' AND LOWER(ct.name) = 'gurgaon')
          INNER JOIN states s ON ct.state_id = s.id_state AND s.country_id = 101
          SET p.city = CAST(ct.id AS CHAR)
          WHERE p.city IS NOT NULL
            AND p.city NOT REGEXP '^[0-9]+$'
        `);
      } catch (e) {
        // Ignore if cities table is not yet populated
      }

      // 8. lib_tags
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_tags (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) DEFAULT NULL,
          tag_name VARCHAR(100) NOT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_tag_name (school_id, tag_name),
          CONSTRAINT fk_lib_tag_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_tag_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 9. lib_books (Bibliographic Catalog Titles)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_books (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) DEFAULT NULL,
          isbn_10 VARCHAR(20) DEFAULT NULL,
          isbn_13 VARCHAR(30) DEFAULT NULL,
          title VARCHAR(255) NOT NULL,
          subtitle VARCHAR(255) DEFAULT NULL,
          category_id INT(11) NOT NULL,
          publisher_id INT(11) DEFAULT NULL,
          class_id INT(11) DEFAULT NULL,
          subject_id INT(11) DEFAULT NULL,
          edition VARCHAR(60) DEFAULT NULL,
          publication_year SMALLINT DEFAULT NULL,
          language VARCHAR(50) DEFAULT NULL,
          pages INT(11) DEFAULT NULL,
          ddc_call_number VARCHAR(60) DEFAULT NULL,
          resource_type ENUM('PHYSICAL_BOOK','REFERENCE_ONLY','PERIODICAL','EBOOK_DIGITAL') NOT NULL DEFAULT 'PHYSICAL_BOOK',
          cover_image_path VARCHAR(255) DEFAULT NULL,
          ebook_file_path VARCHAR(255) DEFAULT NULL,
          replacement_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          description TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_lib_book_school_cat (school_id, branch_id, category_id, status),
          INDEX idx_lib_book_isbn (school_id, isbn_13),
          FULLTEXT KEY ft_lib_book_search (title, subtitle, isbn_13, ddc_call_number),
          CONSTRAINT fk_lib_bk_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_bk_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_bk_cat FOREIGN KEY (category_id) REFERENCES lib_categories(id),
          CONSTRAINT fk_lib_bk_pub FOREIGN KEY (publisher_id) REFERENCES lib_publishers(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_bk_class FOREIGN KEY (class_id) REFERENCES class_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_bk_subject FOREIGN KEY (subject_id) REFERENCES subject_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 10. lib_book_authors (M:N Books <-> Authors)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_book_authors (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          book_id BIGINT(20) NOT NULL,
          author_id INT(11) NOT NULL,
          author_role ENUM('PRIMARY','CO_AUTHOR','EDITOR','TRANSLATOR') NOT NULL DEFAULT 'PRIMARY',
          UNIQUE KEY uq_lib_book_author (book_id, author_id),
          CONSTRAINT fk_lib_ba_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_ba_book FOREIGN KEY (book_id) REFERENCES lib_books(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_ba_author FOREIGN KEY (author_id) REFERENCES lib_authors(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 11. lib_book_tags (M:N Books <-> Tags)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_book_tags (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          book_id BIGINT(20) NOT NULL,
          tag_id INT(11) NOT NULL,
          UNIQUE KEY uq_lib_book_tag (book_id, tag_id),
          CONSTRAINT fk_lib_bt_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_bt_book FOREIGN KEY (book_id) REFERENCES lib_books(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_bt_tag FOREIGN KEY (tag_id) REFERENCES lib_tags(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 12. lib_vendors (Book Vendors / Publishers / Donors)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_vendors (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) DEFAULT NULL,
          vendor_code VARCHAR(50) NOT NULL,
          vendor_name VARCHAR(200) NOT NULL,
          contact_person VARCHAR(150) DEFAULT NULL,
          phone VARCHAR(50) DEFAULT NULL,
          email VARCHAR(150) DEFAULT NULL,
          gst_no VARCHAR(50) DEFAULT NULL,
          address TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_vendor_code (school_id, vendor_code),
          INDEX idx_lib_vendor_school (school_id, branch_id, status),
          CONSTRAINT fk_lib_ven_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_ven_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 13. lib_acquisitions (Purchase Orders / Donations / Book Receiving)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_acquisitions (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          library_id INT(11) NOT NULL,
          acq_number VARCHAR(50) NOT NULL,
          acq_type ENUM('PURCHASE','DONATION','SCHOOL_TRANSFER','SPECIMEN') NOT NULL DEFAULT 'PURCHASE',
          vendor_id INT(11) DEFAULT NULL,
          donor_name VARCHAR(150) DEFAULT NULL,
          order_date DATE NOT NULL,
          received_date DATE DEFAULT NULL,
          invoice_no VARCHAR(80) DEFAULT NULL,
          invoice_attachment_path VARCHAR(255) DEFAULT NULL,
          total_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          acq_status ENUM('REQUESTED','APPROVED','ORDERED','PARTIALLY_RECEIVED','RECEIVED','CANCELLED') NOT NULL DEFAULT 'RECEIVED',
          created_by INT(11) DEFAULT NULL,
          approved_by INT(11) DEFAULT NULL,
          remarks TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_acq_no (school_id, acq_number),
          INDEX idx_lib_acq_school_branch (school_id, branch_id, acq_status, status),
          CONSTRAINT fk_lib_acq_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_acq_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_acq_library FOREIGN KEY (library_id) REFERENCES lib_libraries(id),
          CONSTRAINT fk_lib_acq_vendor FOREIGN KEY (vendor_id) REFERENCES lib_vendors(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_acq_creator FOREIGN KEY (created_by) REFERENCES user_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_acq_approver FOREIGN KEY (approved_by) REFERENCES user_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 14. lib_acquisition_items
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_acquisition_items (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          acquisition_id BIGINT(20) NOT NULL,
          book_id BIGINT(20) NOT NULL,
          ordered_qty INT(11) NOT NULL,
          received_qty INT(11) NOT NULL DEFAULT 0,
          unit_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          discount_pct DECIMAL(5,2) NOT NULL DEFAULT 0.00,
          line_total DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          CONSTRAINT fk_lib_acqi_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_acqi_acq FOREIGN KEY (acquisition_id) REFERENCES lib_acquisitions(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_acqi_book FOREIGN KEY (book_id) REFERENCES lib_books(id),
          CONSTRAINT chk_lib_acqi_qty CHECK (ordered_qty > 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 15. lib_book_copies (Physical Accession Register & Barcode / RFID Tracking)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_book_copies (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          library_id INT(11) NOT NULL,
          rack_shelf_id INT(11) DEFAULT NULL,
          book_id BIGINT(20) NOT NULL,
          acquisition_item_id BIGINT(20) DEFAULT NULL,
          accession_no VARCHAR(60) NOT NULL,
          barcode_code VARCHAR(80) NOT NULL,
          rfid_epc VARCHAR(100) DEFAULT NULL,
          acquired_date DATE DEFAULT NULL,
          purchase_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          copy_condition ENUM('NEW','GOOD','FAIR','POOR','DAMAGED') NOT NULL DEFAULT 'NEW',
          availability_status ENUM('AVAILABLE','ISSUED','RESERVED_HOLD','UNDER_REPAIR','LOST','WEEDED') NOT NULL DEFAULT 'AVAILABLE',
          is_reference_only TINYINT(1) NOT NULL DEFAULT 0,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_copy_accession (school_id, accession_no),
          UNIQUE KEY uq_lib_copy_barcode (school_id, barcode_code),
          INDEX idx_lib_copy_book_avail (school_id, branch_id, book_id, availability_status, status),
          CONSTRAINT fk_lib_cp_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_cp_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_cp_library FOREIGN KEY (library_id) REFERENCES lib_libraries(id),
          CONSTRAINT fk_lib_cp_shelf FOREIGN KEY (rack_shelf_id) REFERENCES lib_racks_shelves(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_cp_book FOREIGN KEY (book_id) REFERENCES lib_books(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_cp_acqi FOREIGN KEY (acquisition_item_id) REFERENCES lib_acquisition_items(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 16. lib_members (1:1 Exclusive-Arc Identity Reuse from student_master, teacher_master, user_master)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_members (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          member_type ENUM('STUDENT','TEACHER','STAFF') NOT NULL,
          student_id INT(11) DEFAULT NULL,
          teacher_id INT(11) DEFAULT NULL,
          user_id INT(11) DEFAULT NULL,
          library_card_no VARCHAR(50) NOT NULL,
          rfid_card_id INT(11) DEFAULT NULL,
          policy_id INT(11) NOT NULL,
          membership_status ENUM('ACTIVE','SUSPENDED','CLEARED') NOT NULL DEFAULT 'ACTIVE',
          joined_date DATE NOT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_member_card (school_id, library_card_no),
          UNIQUE KEY uq_lib_member_student (school_id, student_id),
          UNIQUE KEY uq_lib_member_teacher (school_id, teacher_id),
          UNIQUE KEY uq_lib_member_user (school_id, user_id),
          INDEX idx_lib_member_branch (school_id, branch_id, member_type, membership_status),
          CONSTRAINT fk_lib_mem_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_mem_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_mem_student FOREIGN KEY (student_id) REFERENCES student_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_mem_teacher FOREIGN KEY (teacher_id) REFERENCES teacher_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_mem_user FOREIGN KEY (user_id) REFERENCES user_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_mem_policy FOREIGN KEY (policy_id) REFERENCES lib_member_policies(id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 17. lib_circulations (Core Issue / Return / Loan Transaction Table)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_circulations (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          library_id INT(11) NOT NULL,
          loan_no VARCHAR(50) NOT NULL,
          book_id BIGINT(20) NOT NULL,
          copy_id BIGINT(20) NOT NULL,
          member_id BIGINT(20) NOT NULL,
          academic_year_id INT(11) DEFAULT NULL,
          issued_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          due_date DATE NOT NULL,
          returned_at DATETIME DEFAULT NULL,
          renewal_count INT(11) NOT NULL DEFAULT 0,
          return_condition ENUM('GOOD','FAIR','DAMAGED','LOST') DEFAULT NULL,
          loan_status ENUM('ISSUED','OVERDUE','RETURNED','DAMAGED_RETURN','LOST_REPORTED') NOT NULL DEFAULT 'ISSUED',
          issued_by INT(11) DEFAULT NULL,
          returned_to INT(11) DEFAULT NULL,
          idempotency_key VARCHAR(100) DEFAULT NULL,
          remarks TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_loan_no (school_id, loan_no),
          UNIQUE KEY uq_lib_loan_idem (school_id, idempotency_key),
          INDEX idx_lib_circ_school_branch (school_id, branch_id, loan_status, due_date),
          INDEX idx_lib_circ_member (school_id, member_id, loan_status),
          CONSTRAINT fk_lib_circ_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_circ_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_circ_library FOREIGN KEY (library_id) REFERENCES lib_libraries(id),
          CONSTRAINT fk_lib_circ_book FOREIGN KEY (book_id) REFERENCES lib_books(id),
          CONSTRAINT fk_lib_circ_copy FOREIGN KEY (copy_id) REFERENCES lib_book_copies(id),
          CONSTRAINT fk_lib_circ_member FOREIGN KEY (member_id) REFERENCES lib_members(id),
          CONSTRAINT fk_lib_circ_ay FOREIGN KEY (academic_year_id) REFERENCES academic_year_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_circ_issuer FOREIGN KEY (issued_by) REFERENCES user_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_circ_receiver FOREIGN KEY (returned_to) REFERENCES user_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 18. lib_active_loans (1:1 Concurrency Lock Table preventing double-issue of the same copy)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_active_loans (
          copy_id BIGINT(20) NOT NULL PRIMARY KEY,
          school_id INT(11) NOT NULL,
          circulation_id BIGINT(20) NOT NULL,
          member_id BIGINT(20) NOT NULL,
          due_date DATE NOT NULL,
          UNIQUE KEY uq_lib_active_circ (circulation_id),
          INDEX idx_lib_active_member (school_id, member_id),
          CONSTRAINT fk_lib_act_copy FOREIGN KEY (copy_id) REFERENCES lib_book_copies(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_act_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_act_circ FOREIGN KEY (circulation_id) REFERENCES lib_circulations(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_act_member FOREIGN KEY (member_id) REFERENCES lib_members(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 19. lib_renewals (Audit Trail of Loan Due-Date Extensions)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_renewals (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          circulation_id BIGINT(20) NOT NULL,
          old_due_date DATE NOT NULL,
          new_due_date DATE NOT NULL,
          renewed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          renewal_channel ENUM('DESK','SELF_PORTAL') NOT NULL DEFAULT 'DESK',
          renewed_by_user_id INT(11) DEFAULT NULL,
          remarks VARCHAR(255) DEFAULT NULL,
          CONSTRAINT fk_lib_ren_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_ren_circ FOREIGN KEY (circulation_id) REFERENCES lib_circulations(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_ren_user FOREIGN KEY (renewed_by_user_id) REFERENCES user_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 20. lib_reservations (OPAC Hold Queue)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_reservations (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          library_id INT(11) NOT NULL,
          reservation_no VARCHAR(50) NOT NULL,
          book_id BIGINT(20) NOT NULL,
          member_id BIGINT(20) NOT NULL,
          assigned_copy_id BIGINT(20) DEFAULT NULL,
          queue_position INT(11) NOT NULL DEFAULT 1,
          requested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          ready_at DATETIME DEFAULT NULL,
          hold_expires_at DATETIME DEFAULT NULL,
          reservation_status ENUM('QUEUED','READY_FOR_PICKUP','FULFILLED','EXPIRED','CANCELLED') NOT NULL DEFAULT 'QUEUED',
          remarks VARCHAR(255) DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          UNIQUE KEY uq_lib_res_no (school_id, reservation_no),
          INDEX idx_lib_res_queue (school_id, book_id, reservation_status, queue_position),
          CONSTRAINT fk_lib_res_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_res_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_res_library FOREIGN KEY (library_id) REFERENCES lib_libraries(id),
          CONSTRAINT fk_lib_res_book FOREIGN KEY (book_id) REFERENCES lib_books(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_res_member FOREIGN KEY (member_id) REFERENCES lib_members(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_res_copy FOREIGN KEY (assigned_copy_id) REFERENCES lib_book_copies(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 21. lib_fines (Overdue, Damage & Lost Book Assessments + 1:1 Fee Invoice Link)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_fines (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          fine_no VARCHAR(50) NOT NULL,
          circulation_id BIGINT(20) DEFAULT NULL,
          member_id BIGINT(20) NOT NULL,
          fine_type ENUM('OVERDUE','DAMAGE','LOST_BOOK') NOT NULL DEFAULT 'OVERDUE',
          overdue_days INT(11) NOT NULL DEFAULT 0,
          assessed_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          waived_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          paid_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          balance_amount DECIMAL(12,2) GENERATED ALWAYS AS (assessed_amount - waived_amount - paid_amount) VIRTUAL,
          fine_status ENUM('UNPAID','PARTIAL','PAID','WAIVED') NOT NULL DEFAULT 'UNPAID',
          fee_invoice_id INT(11) DEFAULT NULL,
          waived_by INT(11) DEFAULT NULL,
          waiver_reason VARCHAR(255) DEFAULT NULL,
          remarks VARCHAR(255) DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_fine_no (school_id, fine_no),
          UNIQUE KEY uq_lib_fine_fee_inv (fee_invoice_id),
          INDEX idx_lib_fine_school_branch (school_id, branch_id, fine_status, status),
          CONSTRAINT fk_lib_fn_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_fn_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_fn_circ FOREIGN KEY (circulation_id) REFERENCES lib_circulations(id),
          CONSTRAINT fk_lib_fn_member FOREIGN KEY (member_id) REFERENCES lib_members(id),
          CONSTRAINT fk_lib_fn_fee_inv FOREIGN KEY (fee_invoice_id) REFERENCES fee_invoices(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_fn_waiver FOREIGN KEY (waived_by) REFERENCES user_master(id) ON DELETE SET NULL,
          CONSTRAINT chk_lib_fn_amt CHECK (assessed_amount >= 0 AND waived_amount >= 0 AND paid_amount >= 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 22. lib_stock_verifications (Shelf Stock Verification / Barcode Audits)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_stock_verifications (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          library_id INT(11) NOT NULL,
          audit_no VARCHAR(50) NOT NULL,
          audit_date DATE NOT NULL,
          audit_status ENUM('IN_PROGRESS','PENDING_APPROVAL','COMPLETED','CANCELLED') NOT NULL DEFAULT 'IN_PROGRESS',
          total_expected_copies INT(11) NOT NULL DEFAULT 0,
          total_scanned_copies INT(11) NOT NULL DEFAULT 0,
          total_missing_copies INT(11) NOT NULL DEFAULT 0,
          conducted_by INT(11) DEFAULT NULL,
          approved_by INT(11) DEFAULT NULL,
          remarks TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_audit_no (school_id, audit_no),
          INDEX idx_lib_audit_school (school_id, branch_id, library_id, audit_status),
          CONSTRAINT fk_lib_sv_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_sv_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_sv_library FOREIGN KEY (library_id) REFERENCES lib_libraries(id),
          CONSTRAINT fk_lib_sv_conductor FOREIGN KEY (conducted_by) REFERENCES user_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_sv_approver FOREIGN KEY (approved_by) REFERENCES user_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 23. lib_stock_verification_items
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_stock_verification_items (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          verification_id BIGINT(20) NOT NULL,
          copy_id BIGINT(20) NOT NULL,
          expected_status VARCHAR(30) NOT NULL,
          scan_result ENUM('PRESENT','MISSING','MISPLACED_SHELF','DAMAGED_FOUND') NOT NULL DEFAULT 'PRESENT',
          scanned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          notes VARCHAR(255) DEFAULT NULL,
          CONSTRAINT fk_lib_svi_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_svi_ver FOREIGN KEY (verification_id) REFERENCES lib_stock_verifications(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_svi_copy FOREIGN KEY (copy_id) REFERENCES lib_book_copies(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
    } catch (err) {
      console.error('[LibrarySettingModel.initTable] Error:', err.message);
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Dynamically query allowed dropdown options directly from MySQL INFORMATION_SCHEMA.COLUMNS
   * so the frontend never uses hardcoded static <option> lists.
   */
  static async getDynamicDropdownOptions() {
    const targetColumns = [
      { key: 'memberTypes', table: 'lib_member_policies', column: 'member_type' },
      { key: 'resourceTypes', table: 'lib_books', column: 'resource_type' },
      { key: 'authorRoles', table: 'lib_book_authors', column: 'author_role' },
      { key: 'acquisitionTypes', table: 'lib_acquisitions', column: 'acq_type' },
      { key: 'acquisitionStatuses', table: 'lib_acquisitions', column: 'acq_status' },
      { key: 'copyConditions', table: 'lib_book_copies', column: 'copy_condition' },
      { key: 'availabilityStatuses', table: 'lib_book_copies', column: 'availability_status' },
      { key: 'membershipStatuses', table: 'lib_members', column: 'membership_status' },
      { key: 'returnConditions', table: 'lib_circulations', column: 'return_condition' },
      { key: 'loanStatuses', table: 'lib_circulations', column: 'loan_status' },
      { key: 'reservationStatuses', table: 'lib_reservations', column: 'reservation_status' },
      { key: 'fineTypes', table: 'lib_fines', column: 'fine_type' },
      { key: 'fineStatuses', table: 'lib_fines', column: 'fine_status' },
      { key: 'auditStatuses', table: 'lib_stock_verifications', column: 'audit_status' },
      { key: 'scanResults', table: 'lib_stock_verification_items', column: 'scan_result' },
    ];

    const tableNames = Array.from(new Set(targetColumns.map((t) => t.table)));
    const [rows] = await pool.query(
      `SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name, COLUMN_TYPE AS column_type
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME IN (?)`,
      [tableNames]
    );

    const colMap = {};
    for (const r of rows) {
      colMap[`${r.table_name}.${r.column_name}`] = r.column_type;
    }

    const formatEnumLabel = (rawCode) =>
      String(rawCode)
        .split('_')
        .filter(Boolean)
        .map((w) => (w.length <= 2 && w !== 'IN' && w !== 'TO' ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
        .join(' ');

    const parseEnumValues = (columnTypeStr) => {
      if (!columnTypeStr) return [];
      const match = String(columnTypeStr).match(/^enum\((.*)\)$/i);
      if (!match) return [];
      const values = [];
      const regex = /'((?:[^'\\]|\\.|'')*)'/g;
      let m;
      while ((m = regex.exec(match[1])) !== null) {
        const code = m[1].replace(/''/g, "'");
        values.push({
          code,
          label: formatEnumLabel(code),
        });
      }
      return values;
    };

    const result = {};
    for (const tc of targetColumns) {
      const colType = colMap[`${tc.table}.${tc.column}`];
      result[tc.key] = parseEnumValues(colType);
    }

    try {
      const [countryRows] = await pool.query(
        `SELECT id, name, name AS country_name, shortname AS country_code
         FROM countries
         WHERE status = 1 OR status IS NULL
         ORDER BY name ASC`
      );
      result.countries = countryRows;
    } catch (err) {
      result.countries = [];
    }

    try {
      const [cityRows] = await pool.query(
        `SELECT c.id, c.name, c.name AS city_name, c.state_id
         FROM cities c
         INNER JOIN states s ON c.state_id = s.id_state
         WHERE s.country_id = 101
         ORDER BY c.name ASC`
      );
      result.cities = cityRows;
    } catch (err) {
      result.cities = [];
    }

    return result;
  }

  static async getSettings(schoolId, conn = null) {
    const db = conn || pool;
    const parsedSchoolId = Number(schoolId);
    const [rows] = await db.query(
      `SELECT * FROM lib_tenant_settings WHERE school_id = ? LIMIT 1`,
      [parsedSchoolId]
    );
    if (rows.length > 0) return rows[0];

    await db.query(
      `INSERT IGNORE INTO lib_tenant_settings (school_id) VALUES (?)`,
      [parsedSchoolId]
    );
    const [newRows] = await db.query(
      `SELECT * FROM lib_tenant_settings WHERE school_id = ? LIMIT 1`,
      [parsedSchoolId]
    );
    return newRows[0] || null;
  }

  static async updateSettings(schoolId, payload = {}) {
    const parsedSchoolId = Number(schoolId);
    await LibrarySettingModel.getSettings(parsedSchoolId);

    const allowedFields = [
      'accession_prefix',
      'loan_prefix',
      'acq_prefix',
      'fine_prefix',
      'res_prefix',
      'audit_prefix',
      'exclude_holidays_in_fine',
      'exclude_weekends_in_fine',
      'auto_create_student_fee_invoice',
      'block_tc_on_unreturned_books',
      'reservation_hold_hours',
      'due_reminder_days_before',
      'default_fine_fee_component_id',
    ];

    const sets = [];
    const params = [];
    for (const f of allowedFields) {
      if (payload[f] !== undefined) {
        sets.push(`\`${f}\` = ?`);
        if (
          [
            'exclude_holidays_in_fine',
            'exclude_weekends_in_fine',
            'auto_create_student_fee_invoice',
            'block_tc_on_unreturned_books',
          ].includes(f)
        ) {
          params.push(Number(payload[f]) ? 1 : 0);
        } else if (['reservation_hold_hours', 'due_reminder_days_before'].includes(f)) {
          params.push(Math.max(1, parseInt(payload[f], 10) || 24));
        } else if (f === 'default_fine_fee_component_id') {
          params.push(payload[f] ? Number(payload[f]) : null);
        } else {
          params.push(String(payload[f]).trim());
        }
      }
    }

    if (sets.length > 0) {
      params.push(parsedSchoolId);
      await pool.query(
        `UPDATE lib_tenant_settings SET ${sets.join(', ')} WHERE school_id = ?`,
        params
      );
    }

    return await LibrarySettingModel.getSettings(parsedSchoolId);
  }

  // =========================================================
  // MEMBER POLICIES (lib_member_policies)
  // =========================================================
  static async getPolicies(schoolId, branchId = null) {
    let sql = `
      SELECT p.*,
             p.loan_duration_days AS max_loan_days,
             p.renewal_extension_days AS renewal_days,
             p.grace_period_days AS overdue_grace_days,
             p.max_fine_cap AS max_fine_per_book,
             p.max_active_reservations AS max_reservations,
             cm.class_name, bm.branch_name
      FROM lib_member_policies p
      LEFT JOIN class_master cm ON p.class_id = cm.id
      LEFT JOIN branch_master bm ON p.branch_id = bm.id
      WHERE p.school_id = ? AND p.status != 4
    `;
    const params = [schoolId];
    if (branchId) {
      sql += ` AND (p.branch_id = ? OR p.branch_id IS NULL)`;
      params.push(Number(branchId));
    }
    sql += ` ORDER BY p.id DESC`;
    const [rows] = await pool.query(sql, params);
    return rows;
  }

  static async createPolicy(schoolId, resolvedBranchIdOrPayload, maybePayload) {
    const payload = maybePayload || resolvedBranchIdOrPayload || {};
    const resolvedBranchId = maybePayload
      ? resolvedBranchIdOrPayload
      : payload.branch_id
      ? Number(payload.branch_id)
      : null;
    const policyName = String(payload.policy_name || '').trim();
    if (!policyName) {
      const err = new Error('Policy name is required.');
      err.statusCode = 400;
      throw err;
    }

    const loanDays = payload.loan_duration_days ?? payload.max_loan_days ?? 14;
    const renDays = payload.renewal_extension_days ?? payload.renewal_days ?? 7;
    const graceDays = payload.grace_period_days ?? payload.overdue_grace_days ?? 0;
    const fineCap = payload.max_fine_cap ?? payload.max_fine_per_book;
    const maxRes = payload.max_active_reservations ?? payload.max_reservations ?? 2;

    const [res] = await pool.query(
      `INSERT INTO lib_member_policies (
        school_id, branch_id, policy_name, member_type, class_id,
        max_books_allowed, loan_duration_days, max_renewals, renewal_extension_days,
        fine_per_day, grace_period_days, max_fine_cap, max_active_reservations, allow_self_renewal, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        schoolId,
        resolvedBranchId,
        policyName,
        payload.member_type || 'STUDENT',
        payload.class_id ? Number(payload.class_id) : null,
        Math.max(1, parseInt(payload.max_books_allowed, 10) || 2),
        Math.max(1, parseInt(loanDays, 10) || 14),
        Math.max(0, parseInt(payload.max_renewals, 10) || 1),
        Math.max(1, parseInt(renDays, 10) || 7),
        Math.max(0, parseFloat(payload.fine_per_day) || 0),
        Math.max(0, parseInt(graceDays, 10) || 0),
        fineCap !== undefined && fineCap !== '' ? Math.max(0, parseFloat(fineCap) || 0) : null,
        Math.max(0, parseInt(maxRes, 10) || 2),
        Number(payload.allow_self_renewal ?? 1) ? 1 : 0,
      ]
    );
    return res.insertId;
  }

  static async updatePolicy(schoolIdOrId, idOrSchoolId, resolvedBranchIdOrPayload, maybePayload) {
    let schoolId = Number(schoolIdOrId);
    let id = Number(idOrSchoolId);
    let payload = maybePayload || resolvedBranchIdOrPayload || {};
    let resolvedBranchId = maybePayload
      ? resolvedBranchIdOrPayload
      : payload.branch_id
      ? Number(payload.branch_id)
      : null;

    const policyName = String(payload.policy_name || '').trim();
    if (!policyName) {
      const err = new Error('Policy name is required.');
      err.statusCode = 400;
      throw err;
    }

    const loanDays = payload.loan_duration_days ?? payload.max_loan_days ?? 14;
    const renDays = payload.renewal_extension_days ?? payload.renewal_days ?? 7;
    const graceDays = payload.grace_period_days ?? payload.overdue_grace_days ?? 0;
    const fineCap = payload.max_fine_cap ?? payload.max_fine_per_book;
    const maxRes = payload.max_active_reservations ?? payload.max_reservations ?? 2;

    const [res] = await pool.query(
      `UPDATE lib_member_policies
       SET branch_id = ?, policy_name = ?, member_type = ?, class_id = ?,
           max_books_allowed = ?, loan_duration_days = ?, max_renewals = ?, renewal_extension_days = ?,
           fine_per_day = ?, grace_period_days = ?, max_fine_cap = ?, max_active_reservations = ?, allow_self_renewal = ?
       WHERE id = ? AND school_id = ? AND status != 4`,
      [
        resolvedBranchId,
        policyName,
        payload.member_type || 'STUDENT',
        payload.class_id ? Number(payload.class_id) : null,
        Math.max(1, parseInt(payload.max_books_allowed, 10) || 2),
        Math.max(1, parseInt(loanDays, 10) || 14),
        Math.max(0, parseInt(payload.max_renewals, 10) || 1),
        Math.max(1, parseInt(renDays, 10) || 7),
        Math.max(0, parseFloat(payload.fine_per_day) || 0),
        Math.max(0, parseInt(graceDays, 10) || 0),
        fineCap !== undefined && fineCap !== '' ? Math.max(0, parseFloat(fineCap) || 0) : null,
        Math.max(0, parseInt(maxRes, 10) || 2),
        Number(payload.allow_self_renewal ?? 1) ? 1 : 0,
        id,
        schoolId,
      ]
    );
    return res.affectedRows > 0;
  }

  static async deletePolicy(schoolId, id) {
    const [members] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM lib_members WHERE policy_id = ? AND school_id = ? AND status != 4`,
      [Number(id), Number(schoolId)]
    );
    if (Number(members[0]?.cnt || 0) > 0) {
      const err = new Error('Cannot delete circulation policy while library members are assigned to it.');
      err.statusCode = 400;
      throw err;
    }
    const [res] = await pool.query(
      `UPDATE lib_member_policies SET status = 4 WHERE id = ? AND school_id = ?`,
      [Number(id), Number(schoolId)]
    );
    return res.affectedRows > 0;
  }

  static async generateVoucherNumber(schoolId, table, colName, prefixKey, defaultPrefix, conn = null) {
    const db = conn || pool;
    const settings = await LibrarySettingModel.getSettings(schoolId, db);
    const prefix = (settings && settings[prefixKey] ? String(settings[prefixKey]).trim() : defaultPrefix).toUpperCase();
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const [countRows] = await db.query(
      `SELECT COUNT(*) AS cnt FROM \`${table}\` WHERE school_id = ?`,
      [schoolId]
    );
    const seq = String(Number(countRows[0]?.cnt || 0) + 1).padStart(4, '0');
    const candidate = `${prefix}-${dateStr}-${seq}`;
    const [dup] = await db.query(
      `SELECT id FROM \`${table}\` WHERE school_id = ? AND \`${colName}\` = ? LIMIT 1`,
      [schoolId, candidate]
    );
    if (dup.length > 0) {
      const rand = Math.floor(1000 + Math.random() * 9000);
      return `${prefix}-${dateStr}-${seq}-${rand}`;
    }
    return candidate;
  }
}

module.exports = LibrarySettingModel;
