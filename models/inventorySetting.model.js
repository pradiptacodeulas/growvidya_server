const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');

class InventorySettingModel {
  /**
   * Initialize all 27 inv_* tables in MySQL/MariaDB InnoDB and ensure tenant settings exist for active schools.
   */
  static async initTable() {
    const conn = await pool.getConnection();
    try {
      // 1. inv_tenant_settings (1:1 per school branch)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_tenant_settings (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          valuation_method ENUM('WEIGHTED_AVG','FIFO') NOT NULL DEFAULT 'WEIGHTED_AVG',
          po_prefix VARCHAR(20) NOT NULL DEFAULT 'PO',
          grn_prefix VARCHAR(20) NOT NULL DEFAULT 'GRN',
          issue_prefix VARCHAR(20) NOT NULL DEFAULT 'ISS',
          transfer_prefix VARCHAR(20) NOT NULL DEFAULT 'TRF',
          req_prefix VARCHAR(20) NOT NULL DEFAULT 'REQ',
          return_prefix VARCHAR(20) NOT NULL DEFAULT 'RET',
          audit_prefix VARCHAR(20) NOT NULL DEFAULT 'AUD',
          po_approval_required TINYINT(1) NOT NULL DEFAULT 1,
          po_auto_approve_limit DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          auto_create_student_invoice TINYINT(1) NOT NULL DEFAULT 1,
          block_tc_on_unreturned_asset TINYINT(1) NOT NULL DEFAULT 1,
          expiry_alert_days INT(11) NOT NULL DEFAULT 30,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_settings_school_branch (school_id, branch_id),
          CONSTRAINT fk_inv_settings_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_settings_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 2a. inv_item_types (Dynamic Item Types Master, strictly branch-scoped)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_item_types (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          type_name VARCHAR(150) NOT NULL,
          type_code VARCHAR(50) NOT NULL,
          is_returnable_default TINYINT(1) NOT NULL DEFAULT 0,
          description TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_item_type_branch_code (school_id, branch_id, type_code),
          INDEX idx_inv_item_type_school_branch (school_id, branch_id, status),
          CONSTRAINT fk_inv_item_type_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_item_type_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 2. inv_categories (Item categories, strictly branch-scoped)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_categories (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          category_name VARCHAR(150) NOT NULL,
          category_code VARCHAR(50) NOT NULL,
          default_item_type_id INT(11) DEFAULT NULL,
          default_item_type VARCHAR(50) DEFAULT NULL,
          description TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_cat_branch_code (school_id, branch_id, category_code),
          INDEX idx_inv_cat_school_branch (school_id, branch_id, status),
          CONSTRAINT fk_inv_cat_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_cat_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_cat_default_item_type FOREIGN KEY (default_item_type_id) REFERENCES inv_item_types(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 3. inv_units (Units of Measure, strictly branch-scoped)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_units (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          unit_name VARCHAR(100) NOT NULL,
          unit_symbol VARCHAR(30) NOT NULL,
          allow_decimal TINYINT(1) NOT NULL DEFAULT 0,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_unit_branch_symbol (school_id, branch_id, unit_symbol),
          INDEX idx_inv_unit_school (school_id, branch_id, status),
          CONSTRAINT fk_inv_unit_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_unit_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 4. inv_store_types (Dynamic Campus Store Types Master, strictly branch-scoped)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_store_types (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          type_name VARCHAR(150) NOT NULL,
          type_code VARCHAR(50) NOT NULL,
          description TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_store_type_branch_code (school_id, branch_id, type_code),
          INDEX idx_inv_store_type_school_branch (school_id, branch_id, status),
          CONSTRAINT fk_inv_store_type_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_store_type_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 4b. inv_stores (Strict Campus Ownership: branch_id NOT NULL)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_stores (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          store_name VARCHAR(150) NOT NULL,
          store_code VARCHAR(50) NOT NULL,
          store_type_id INT(11) NOT NULL,
          keeper_user_id INT(11) DEFAULT NULL,
          location_details VARCHAR(255) DEFAULT NULL,
          is_default_store TINYINT(1) NOT NULL DEFAULT 0,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_store_code (school_id, branch_id, store_code),
          INDEX idx_inv_store_school_branch (school_id, branch_id, status),
          INDEX idx_inv_store_type (school_id, store_type_id),
          CONSTRAINT fk_inv_store_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_store_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_store_type FOREIGN KEY (store_type_id) REFERENCES inv_store_types(id) ON DELETE RESTRICT,
          CONSTRAINT fk_inv_store_keeper FOREIGN KEY (keeper_user_id) REFERENCES user_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 5. inv_items (Catalog items, strictly branch-scoped)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_items (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          category_id INT(11) NOT NULL,
          base_unit_id INT(11) NOT NULL,
          purchase_unit_id INT(11) DEFAULT NULL,
          uom_conversion_factor DECIMAL(12,4) NOT NULL DEFAULT 1.0000,
          sku_code VARCHAR(80) NOT NULL,
          item_name VARCHAR(200) NOT NULL,
          description TEXT DEFAULT NULL,
          item_type_id INT(11) DEFAULT NULL,
          item_type VARCHAR(50) DEFAULT NULL,
          is_serialized TINYINT(1) NOT NULL DEFAULT 0,
          is_batch_tracked TINYINT(1) NOT NULL DEFAULT 0,
          standard_purchase_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          student_selling_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          min_reorder_level DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          warranty_expiry_date DATE DEFAULT NULL,
          image_path VARCHAR(255) DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_item_branch_sku (school_id, branch_id, sku_code),
          INDEX idx_inv_item_school_branch (school_id, branch_id, category_id, status),
          INDEX idx_inv_item_type (school_id, item_type_id),
          CONSTRAINT fk_inv_item_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_item_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_item_category FOREIGN KEY (category_id) REFERENCES inv_categories(id),
          CONSTRAINT fk_inv_item_type FOREIGN KEY (item_type_id) REFERENCES inv_item_types(id) ON DELETE RESTRICT,
          CONSTRAINT fk_inv_item_base_unit FOREIGN KEY (base_unit_id) REFERENCES inv_units(id),
          CONSTRAINT fk_inv_item_purch_unit FOREIGN KEY (purchase_unit_id) REFERENCES inv_units(id) ON DELETE SET NULL,
          CONSTRAINT chk_inv_item_uom CHECK (uom_conversion_factor > 0),
          CONSTRAINT chk_inv_item_tracking CHECK (NOT (is_serialized = 1 AND is_batch_tracked = 1))
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 6. inv_suppliers (strictly branch-scoped)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_suppliers (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          supplier_code VARCHAR(50) NOT NULL,
          company_name VARCHAR(200) NOT NULL,
          contact_person VARCHAR(150) DEFAULT NULL,
          phone VARCHAR(50) DEFAULT NULL,
          email VARCHAR(150) DEFAULT NULL,
          tax_reg_no VARCHAR(50) DEFAULT NULL,
          pan_no VARCHAR(30) DEFAULT NULL,
          billing_address TEXT DEFAULT NULL,
          payment_terms_days INT(11) NOT NULL DEFAULT 30,
          bank_account_no VARCHAR(60) DEFAULT NULL,
          bank_ifsc_code VARCHAR(30) DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_supplier_branch_code (school_id, branch_id, supplier_code),
          INDEX idx_inv_supplier_school (school_id, branch_id, status),
          CONSTRAINT fk_inv_supplier_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_supplier_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 7. inv_item_suppliers (M:N Vendor Rate Cards)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_item_suppliers (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          item_id INT(11) NOT NULL,
          supplier_id INT(11) NOT NULL,
          vendor_catalog_sku VARCHAR(80) DEFAULT NULL,
          contracted_unit_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          min_order_qty DECIMAL(12,2) NOT NULL DEFAULT 1.00,
          lead_time_days INT(11) NOT NULL DEFAULT 7,
          is_preferred_vendor TINYINT(1) NOT NULL DEFAULT 0,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_item_supplier (school_id, item_id, supplier_id),
          CONSTRAINT fk_inv_is_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_is_item FOREIGN KEY (item_id) REFERENCES inv_items(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_is_supplier FOREIGN KEY (supplier_id) REFERENCES inv_suppliers(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 8. inv_kit_bundles (strictly branch-scoped)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_kit_bundles (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          bundle_code VARCHAR(50) NOT NULL,
          bundle_name VARCHAR(200) NOT NULL,
          academic_year_id INT(11) DEFAULT NULL,
          class_id INT(11) DEFAULT NULL,
          section_id INT(11) DEFAULT NULL,
          applicable_gender_id INT(11) DEFAULT NULL,
          description TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_kit_branch_code (school_id, branch_id, bundle_code),
          INDEX idx_inv_kit_school_class (school_id, branch_id, class_id, status),
          CONSTRAINT fk_inv_kit_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_kit_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_kit_ay FOREIGN KEY (academic_year_id) REFERENCES academic_year_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_kit_class FOREIGN KEY (class_id) REFERENCES class_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_kit_section FOREIGN KEY (section_id) REFERENCES section_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_kit_gender FOREIGN KEY (applicable_gender_id) REFERENCES gender_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 8b. inv_kit_bundle_classes (M:N Bundle <-> Classes mapping)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_kit_bundle_classes (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          bundle_id INT(11) NOT NULL,
          class_id INT(11) NOT NULL,
          UNIQUE KEY uq_inv_kit_bundle_class (bundle_id, class_id),
          INDEX idx_inv_kbc_school_class (school_id, class_id),
          CONSTRAINT fk_inv_kbc_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_kbc_bundle FOREIGN KEY (bundle_id) REFERENCES inv_kit_bundles(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_kbc_class FOREIGN KEY (class_id) REFERENCES class_master(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 9. inv_kit_bundle_items (M:N Bundle Composition)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_kit_bundle_items (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          bundle_id INT(11) NOT NULL,
          item_id INT(11) NOT NULL,
          quantity DECIMAL(12,2) NOT NULL DEFAULT 1.00,
          unit_price_allocated DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          is_optional TINYINT(1) NOT NULL DEFAULT 0,
          UNIQUE KEY uq_inv_kit_item (bundle_id, item_id),
          CONSTRAINT fk_inv_kbi_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_kbi_bundle FOREIGN KEY (bundle_id) REFERENCES inv_kit_bundles(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_kbi_item FOREIGN KEY (item_id) REFERENCES inv_items(id) ON DELETE CASCADE,
          CONSTRAINT chk_inv_kbi_qty CHECK (quantity > 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 10. inv_stock_balances (M:N Store <-> Item Live Stock Snapshot)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_stock_balances (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          store_id INT(11) NOT NULL,
          item_id INT(11) NOT NULL,
          rack_bin_code VARCHAR(50) DEFAULT NULL,
          on_hand_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          reserved_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          available_qty DECIMAL(14,4) GENERATED ALWAYS AS (on_hand_qty - reserved_qty) VIRTUAL,
          in_transit_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          avg_unit_cost DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          reorder_level_override DECIMAL(14,4) DEFAULT NULL,
          last_movement_at DATETIME DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_stock_store_item (school_id, store_id, item_id),
          INDEX idx_inv_stock_branch (school_id, branch_id, store_id),
          CONSTRAINT fk_inv_sb_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_sb_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_sb_store FOREIGN KEY (store_id) REFERENCES inv_stores(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_sb_item FOREIGN KEY (item_id) REFERENCES inv_items(id) ON DELETE CASCADE,
          CONSTRAINT chk_inv_sb_qty CHECK (on_hand_qty >= 0 AND reserved_qty >= 0 AND in_transit_qty >= 0 AND on_hand_qty >= reserved_qty)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 11. inv_stock_batches (Lot / Expiry Tracking)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_stock_batches (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          store_id INT(11) NOT NULL,
          item_id INT(11) NOT NULL,
          batch_no VARCHAR(80) NOT NULL,
          manufactured_date DATE DEFAULT NULL,
          expiry_date DATE DEFAULT NULL,
          initial_qty DECIMAL(14,4) NOT NULL,
          remaining_qty DECIMAL(14,4) NOT NULL,
          batch_unit_cost DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_batch_no (school_id, store_id, item_id, batch_no),
          INDEX idx_inv_batch_fefo (school_id, store_id, item_id, expiry_date, remaining_qty),
          CONSTRAINT fk_inv_batch_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_batch_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_batch_store FOREIGN KEY (store_id) REFERENCES inv_stores(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_batch_item FOREIGN KEY (item_id) REFERENCES inv_items(id) ON DELETE CASCADE,
          CONSTRAINT chk_inv_batch_qty CHECK (initial_qty > 0 AND remaining_qty >= 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 13. inv_requisitions
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_requisitions (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          requisition_no VARCHAR(50) NOT NULL,
          requisition_type ENUM('STORE_ISSUE','PURCHASE_PROCUREMENT') NOT NULL DEFAULT 'STORE_ISSUE',
          target_store_id INT(11) NOT NULL,
          requester_role_type ENUM('ADMIN_USER','TEACHER','STAFF') NOT NULL DEFAULT 'ADMIN_USER',
          requester_user_id INT(11) DEFAULT NULL,
          requester_teacher_id INT(11) DEFAULT NULL,
          requester_staff_id INT(11) DEFAULT NULL,
          priority ENUM('LOW','NORMAL','HIGH','URGENT') NOT NULL DEFAULT 'NORMAL',
          required_by_date DATE DEFAULT NULL,
          req_status ENUM('DRAFT','PENDING','APPROVED','PARTIALLY_FULFILLED','FULFILLED','REJECTED','CANCELLED') NOT NULL DEFAULT 'PENDING',
          reviewed_by_user_id INT(11) DEFAULT NULL,
          reviewed_at DATETIME DEFAULT NULL,
          remarks TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_req_branch_no (school_id, branch_id, requisition_no),
          INDEX idx_inv_req_school_branch (school_id, branch_id, req_status, status),
          CONSTRAINT fk_inv_req_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_req_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_req_store FOREIGN KEY (target_store_id) REFERENCES inv_stores(id),
          CONSTRAINT fk_inv_req_user FOREIGN KEY (requester_user_id) REFERENCES user_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_req_teacher FOREIGN KEY (requester_teacher_id) REFERENCES teacher_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_req_staff FOREIGN KEY (requester_staff_id) REFERENCES user_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_req_reviewer FOREIGN KEY (reviewed_by_user_id) REFERENCES user_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 14. inv_requisition_items
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_requisition_items (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          requisition_id BIGINT(20) NOT NULL,
          item_id INT(11) NOT NULL,
          requested_qty DECIMAL(12,2) NOT NULL,
          approved_qty DECIMAL(12,2) DEFAULT NULL,
          fulfilled_qty DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          remarks VARCHAR(255) DEFAULT NULL,
          CONSTRAINT fk_inv_ri_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_ri_req FOREIGN KEY (requisition_id) REFERENCES inv_requisitions(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_ri_item FOREIGN KEY (item_id) REFERENCES inv_items(id),
          CONSTRAINT chk_inv_ri_qty CHECK (requested_qty > 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 15. inv_purchase_orders
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_purchase_orders (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          po_number VARCHAR(50) NOT NULL,
          supplier_id INT(11) NOT NULL,
          receiving_store_id INT(11) NOT NULL,
          requisition_id BIGINT(20) DEFAULT NULL,
          order_date DATE NOT NULL,
          expected_delivery_date DATE DEFAULT NULL,
          subtotal_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          discount_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          tax_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          freight_charges DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          grand_total DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          po_status ENUM('DRAFT','PENDING_APPROVAL','APPROVED','SENT_TO_VENDOR','PARTIALLY_RECEIVED','FULLY_RECEIVED','CLOSED','CANCELLED') NOT NULL DEFAULT 'DRAFT',
          created_by INT(11) DEFAULT NULL,
          approved_by INT(11) DEFAULT NULL,
          approved_at DATETIME DEFAULT NULL,
          po_pdf_path VARCHAR(255) DEFAULT NULL,
          remarks TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_po_branch_no (school_id, branch_id, po_number),
          INDEX idx_inv_po_school_branch (school_id, branch_id, po_status, status),
          CONSTRAINT fk_inv_po_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_po_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_po_supplier FOREIGN KEY (supplier_id) REFERENCES inv_suppliers(id),
          CONSTRAINT fk_inv_po_store FOREIGN KEY (receiving_store_id) REFERENCES inv_stores(id),
          CONSTRAINT fk_inv_po_req FOREIGN KEY (requisition_id) REFERENCES inv_requisitions(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_po_creator FOREIGN KEY (created_by) REFERENCES user_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_po_approver FOREIGN KEY (approved_by) REFERENCES user_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 16. inv_po_items
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_po_items (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          po_id BIGINT(20) NOT NULL,
          item_id INT(11) NOT NULL,
          ordered_qty DECIMAL(12,2) NOT NULL,
          received_accepted_qty DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          unit_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          discount_pct DECIMAL(5,2) NOT NULL DEFAULT 0.00,
          tax_pct DECIMAL(5,2) NOT NULL DEFAULT 0.00,
          line_total DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          CONSTRAINT fk_inv_poi_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_poi_po FOREIGN KEY (po_id) REFERENCES inv_purchase_orders(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_poi_item FOREIGN KEY (item_id) REFERENCES inv_items(id),
          CONSTRAINT chk_inv_poi_qty CHECK (ordered_qty > 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 17. inv_grn
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_grn (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          grn_number VARCHAR(50) NOT NULL,
          po_id BIGINT(20) DEFAULT NULL,
          supplier_id INT(11) NOT NULL,
          store_id INT(11) NOT NULL,
          received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          delivery_challan_no VARCHAR(80) DEFAULT NULL,
          vendor_invoice_no VARCHAR(80) DEFAULT NULL,
          vendor_invoice_date DATE DEFAULT NULL,
          invoice_attachment_path VARCHAR(255) DEFAULT NULL,
          total_accepted_value DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          grn_status ENUM('DRAFT','POSTED','REVERSED') NOT NULL DEFAULT 'POSTED',
          payment_status ENUM('UNPAID','PARTIAL','PAID') NOT NULL DEFAULT 'UNPAID',
          idempotency_key VARCHAR(100) DEFAULT NULL,
          received_by INT(11) DEFAULT NULL,
          verified_by INT(11) DEFAULT NULL,
          remarks TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_grn_branch_no (school_id, branch_id, grn_number),
          UNIQUE KEY uq_inv_grn_branch_idem (school_id, branch_id, idempotency_key),
          INDEX idx_inv_grn_school_branch (school_id, branch_id, grn_status, status),
          CONSTRAINT fk_inv_grn_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_grn_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_grn_po FOREIGN KEY (po_id) REFERENCES inv_purchase_orders(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_grn_supplier FOREIGN KEY (supplier_id) REFERENCES inv_suppliers(id),
          CONSTRAINT fk_inv_grn_store FOREIGN KEY (store_id) REFERENCES inv_stores(id),
          CONSTRAINT fk_inv_grn_receiver FOREIGN KEY (received_by) REFERENCES user_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_grn_verifier FOREIGN KEY (verified_by) REFERENCES user_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 18. inv_grn_items
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_grn_items (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          grn_id BIGINT(20) NOT NULL,
          po_item_id BIGINT(20) DEFAULT NULL,
          item_id INT(11) NOT NULL,
          challan_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          accepted_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          rejected_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          free_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          landed_unit_cost DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          batch_id BIGINT(20) DEFAULT NULL,
          rejection_reason VARCHAR(255) DEFAULT NULL,
          CONSTRAINT fk_inv_grni_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_grni_grn FOREIGN KEY (grn_id) REFERENCES inv_grn(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_grni_poi FOREIGN KEY (po_item_id) REFERENCES inv_po_items(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_grni_item FOREIGN KEY (item_id) REFERENCES inv_items(id),
          CONSTRAINT fk_inv_grni_batch FOREIGN KEY (batch_id) REFERENCES inv_stock_batches(id) ON DELETE SET NULL,
          CONSTRAINT chk_inv_grni_qty CHECK (accepted_qty >= 0 AND rejected_qty >= 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 12. inv_asset_serials (Serialized Fixed Assets)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_asset_serials (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          store_id INT(11) NOT NULL,
          item_id INT(11) NOT NULL,
          grn_item_id BIGINT(20) DEFAULT NULL,
          asset_tag_code VARCHAR(80) NOT NULL,
          oem_serial_no VARCHAR(100) DEFAULT NULL,
          acquisition_date DATE DEFAULT NULL,
          acquisition_cost DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          depreciation_rate_pct DECIMAL(5,2) NOT NULL DEFAULT 0.00,
          warranty_expiry_date DATE DEFAULT NULL,
          condition_status ENUM('NEW','GOOD','FAIR','DAMAGED','UNDER_REPAIR','SCRAPPED') NOT NULL DEFAULT 'NEW',
          lifecycle_state ENUM('IN_STORE','ISSUED','IN_TRANSIT','UNDER_MAINTENANCE','DISPOSED') NOT NULL DEFAULT 'IN_STORE',
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_asset_branch_tag (school_id, branch_id, asset_tag_code),
          INDEX idx_inv_asset_school_store (school_id, branch_id, store_id, item_id, lifecycle_state),
          CONSTRAINT fk_inv_asset_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_asset_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_asset_store FOREIGN KEY (store_id) REFERENCES inv_stores(id),
          CONSTRAINT fk_inv_asset_item FOREIGN KEY (item_id) REFERENCES inv_items(id),
          CONSTRAINT fk_inv_asset_grni FOREIGN KEY (grn_item_id) REFERENCES inv_grn_items(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 19. inv_issues (Issuance with Exclusive-Arc Recipient FKs & 1:1 Fee Invoice Link)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_issues (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          issue_number VARCHAR(50) NOT NULL,
          store_id INT(11) NOT NULL,
          requisition_id BIGINT(20) DEFAULT NULL,
          kit_bundle_id INT(11) DEFAULT NULL,
          academic_year_id INT(11) DEFAULT NULL,
          recipient_type ENUM('STUDENT','TEACHER','STAFF','ADMIN_USER','HOSTEL_ROOM','TRANSPORT_BUS') NOT NULL,
          student_id INT(11) DEFAULT NULL,
          teacher_id INT(11) DEFAULT NULL,
          staff_id INT(11) DEFAULT NULL,
          user_id INT(11) DEFAULT NULL,
          hostel_room_id INT(11) DEFAULT NULL,
          bus_id INT(11) DEFAULT NULL,
          issued_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          is_chargeable TINYINT(1) NOT NULL DEFAULT 0,
          total_billable_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          fee_invoice_id INT(11) DEFAULT NULL,
          issue_status ENUM('ISSUED','PARTIALLY_RETURNED','CLOSED_RETURNED','OVERDUE','CANCELLED') NOT NULL DEFAULT 'ISSUED',
          idempotency_key VARCHAR(100) DEFAULT NULL,
          issued_by INT(11) DEFAULT NULL,
          remarks TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_issue_branch_no (school_id, branch_id, issue_number),
          UNIQUE KEY uq_inv_issue_fee_inv (fee_invoice_id),
          UNIQUE KEY uq_inv_issue_branch_idem (school_id, branch_id, idempotency_key),
          INDEX idx_inv_issue_school_branch (school_id, branch_id, recipient_type, issue_status),
          INDEX idx_inv_issue_student (school_id, student_id),
          INDEX idx_inv_issue_teacher (school_id, teacher_id),
          CONSTRAINT fk_inv_iss_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_iss_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_iss_store FOREIGN KEY (store_id) REFERENCES inv_stores(id),
          CONSTRAINT fk_inv_iss_req FOREIGN KEY (requisition_id) REFERENCES inv_requisitions(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_iss_kit FOREIGN KEY (kit_bundle_id) REFERENCES inv_kit_bundles(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_iss_ay FOREIGN KEY (academic_year_id) REFERENCES academic_year_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_iss_student FOREIGN KEY (student_id) REFERENCES student_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_iss_teacher FOREIGN KEY (teacher_id) REFERENCES teacher_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_iss_staff FOREIGN KEY (staff_id) REFERENCES user_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_iss_user FOREIGN KEY (user_id) REFERENCES user_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_iss_room FOREIGN KEY (hostel_room_id) REFERENCES hostel_room_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_iss_bus FOREIGN KEY (bus_id) REFERENCES bus_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_iss_fee_inv FOREIGN KEY (fee_invoice_id) REFERENCES fee_invoices(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_iss_actor FOREIGN KEY (issued_by) REFERENCES user_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 20. inv_issue_items
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_issue_items (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          issue_id BIGINT(20) NOT NULL,
          item_id INT(11) NOT NULL,
          batch_id BIGINT(20) DEFAULT NULL,
          asset_serial_id BIGINT(20) DEFAULT NULL,
          issued_qty DECIMAL(14,4) NOT NULL,
          returned_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          written_off_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          is_returnable TINYINT(1) NOT NULL DEFAULT 0,
          expected_return_date DATE DEFAULT NULL,
          unit_cost_snapshot DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          unit_selling_price DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          line_billable_total DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          CONSTRAINT fk_inv_issi_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_issi_issue FOREIGN KEY (issue_id) REFERENCES inv_issues(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_issi_item FOREIGN KEY (item_id) REFERENCES inv_items(id),
          CONSTRAINT fk_inv_issi_batch FOREIGN KEY (batch_id) REFERENCES inv_stock_batches(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_issi_serial FOREIGN KEY (asset_serial_id) REFERENCES inv_asset_serials(id) ON DELETE SET NULL,
          CONSTRAINT chk_inv_issi_qty CHECK (issued_qty > 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 21. inv_asset_custody (1:1 Active Custody between inv_asset_serials and inv_issue_items)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_asset_custody (
          asset_serial_id BIGINT(20) NOT NULL PRIMARY KEY,
          school_id INT(11) NOT NULL,
          issue_item_id BIGINT(20) NOT NULL,
          assigned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          expected_return_date DATE DEFAULT NULL,
          UNIQUE KEY uq_inv_custody_issue_item (issue_item_id),
          INDEX idx_inv_custody_school (school_id),
          CONSTRAINT fk_inv_cust_serial FOREIGN KEY (asset_serial_id) REFERENCES inv_asset_serials(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_cust_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_cust_issue_item FOREIGN KEY (issue_item_id) REFERENCES inv_issue_items(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 22. inv_returns (Returns, Inspection & 1:1 Damage Penalty Fee Invoice Link)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_returns (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          return_number VARCHAR(50) NOT NULL,
          issue_item_id BIGINT(20) NOT NULL,
          return_to_store_id INT(11) NOT NULL,
          returned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          returned_qty DECIMAL(14,4) NOT NULL,
          return_disposition ENUM('GOOD_RESTOCK','DAMAGED_REPAIR','DAMAGED_SCRAP','LOST_SETTLEMENT') NOT NULL DEFAULT 'GOOD_RESTOCK',
          restocked_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          penalty_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          damage_fee_invoice_id INT(11) DEFAULT NULL,
          inspected_by INT(11) DEFAULT NULL,
          remarks TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_return_branch_no (school_id, branch_id, return_number),
          UNIQUE KEY uq_inv_return_fee_inv (damage_fee_invoice_id),
          INDEX idx_inv_return_school_branch (school_id, branch_id, status),
          CONSTRAINT fk_inv_ret_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_ret_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_ret_issue_item FOREIGN KEY (issue_item_id) REFERENCES inv_issue_items(id),
          CONSTRAINT fk_inv_ret_store FOREIGN KEY (return_to_store_id) REFERENCES inv_stores(id),
          CONSTRAINT fk_inv_ret_fee_inv FOREIGN KEY (damage_fee_invoice_id) REFERENCES fee_invoices(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_ret_inspector FOREIGN KEY (inspected_by) REFERENCES user_master(id) ON DELETE SET NULL,
          CONSTRAINT chk_inv_ret_qty CHECK (returned_qty > 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 23. inv_transfers (Two-Phase Inter-Store & Inter-Branch Transfers)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_transfers (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          transfer_number VARCHAR(50) NOT NULL,
          from_branch_id INT(11) NOT NULL,
          from_store_id INT(11) NOT NULL,
          to_branch_id INT(11) NOT NULL,
          to_store_id INT(11) NOT NULL,
          transfer_status ENUM('REQUESTED','APPROVED','IN_TRANSIT','PARTIALLY_RECEIVED','RECEIVED','REJECTED','CANCELLED') NOT NULL DEFAULT 'REQUESTED',
          requested_by INT(11) DEFAULT NULL,
          approved_by INT(11) DEFAULT NULL,
          dispatched_by INT(11) DEFAULT NULL,
          dispatched_at DATETIME DEFAULT NULL,
          received_by INT(11) DEFAULT NULL,
          received_at DATETIME DEFAULT NULL,
          transit_vehicle_ref VARCHAR(100) DEFAULT NULL,
          remarks TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_transfer_branch_no (school_id, from_branch_id, transfer_number),
          INDEX idx_inv_transfer_school (school_id, from_branch_id, to_branch_id, transfer_status),
          CONSTRAINT fk_inv_trf_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_trf_from_branch FOREIGN KEY (from_branch_id) REFERENCES branch_master(id),
          CONSTRAINT fk_inv_trf_from_store FOREIGN KEY (from_store_id) REFERENCES inv_stores(id),
          CONSTRAINT fk_inv_trf_to_branch FOREIGN KEY (to_branch_id) REFERENCES branch_master(id),
          CONSTRAINT fk_inv_trf_to_store FOREIGN KEY (to_store_id) REFERENCES inv_stores(id),
          CONSTRAINT chk_inv_trf_diff_stores CHECK (from_store_id != to_store_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 24. inv_transfer_items
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_transfer_items (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          transfer_id BIGINT(20) NOT NULL,
          item_id INT(11) NOT NULL,
          source_batch_id BIGINT(20) DEFAULT NULL,
          dest_batch_id BIGINT(20) DEFAULT NULL,
          asset_serial_id BIGINT(20) DEFAULT NULL,
          requested_qty DECIMAL(14,4) NOT NULL,
          dispatched_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          received_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          transit_loss_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          transfer_unit_cost DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          discrepancy_note VARCHAR(255) DEFAULT NULL,
          CONSTRAINT fk_inv_trfi_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_trfi_transfer FOREIGN KEY (transfer_id) REFERENCES inv_transfers(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_trfi_item FOREIGN KEY (item_id) REFERENCES inv_items(id),
          CONSTRAINT fk_inv_trfi_sbatch FOREIGN KEY (source_batch_id) REFERENCES inv_stock_batches(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_trfi_dbatch FOREIGN KEY (dest_batch_id) REFERENCES inv_stock_batches(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_trfi_serial FOREIGN KEY (asset_serial_id) REFERENCES inv_asset_serials(id) ON DELETE SET NULL,
          CONSTRAINT chk_inv_trfi_qty CHECK (requested_qty > 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 25. inv_stock_audits
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_stock_audits (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          store_id INT(11) NOT NULL,
          audit_number VARCHAR(50) NOT NULL,
          audit_date DATE NOT NULL,
          audit_status ENUM('COUNTING','PENDING_APPROVAL','POSTED','CANCELLED') NOT NULL DEFAULT 'COUNTING',
          conducted_by INT(11) DEFAULT NULL,
          approved_by INT(11) DEFAULT NULL,
          posted_at DATETIME DEFAULT NULL,
          remarks TEXT DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_inv_audit_branch_no (school_id, branch_id, audit_number),
          INDEX idx_inv_audit_school_branch (school_id, branch_id, store_id, audit_status),
          CONSTRAINT fk_inv_aud_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_aud_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_aud_store FOREIGN KEY (store_id) REFERENCES inv_stores(id),
          CONSTRAINT fk_inv_aud_conductor FOREIGN KEY (conducted_by) REFERENCES user_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_aud_approver FOREIGN KEY (approved_by) REFERENCES user_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 26. inv_stock_audit_items
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_stock_audit_items (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          audit_id BIGINT(20) NOT NULL,
          item_id INT(11) NOT NULL,
          batch_id BIGINT(20) DEFAULT NULL,
          system_qty_snapshot DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          physical_counted_qty DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          variance_qty DECIMAL(14,4) GENERATED ALWAYS AS (physical_counted_qty - system_qty_snapshot) VIRTUAL,
          unit_cost DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          variance_reason VARCHAR(255) DEFAULT NULL,
          notes VARCHAR(255) DEFAULT NULL,
          CONSTRAINT fk_inv_audi_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_audi_audit FOREIGN KEY (audit_id) REFERENCES inv_stock_audits(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_audi_item FOREIGN KEY (item_id) REFERENCES inv_items(id),
          CONSTRAINT fk_inv_audi_batch FOREIGN KEY (batch_id) REFERENCES inv_stock_batches(id) ON DELETE SET NULL,
          CONSTRAINT chk_inv_audi_qty CHECK (physical_counted_qty >= 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 27. inv_stock_ledger (Immutable Append-Only Bin Card Ledger)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS inv_stock_ledger (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          store_id INT(11) NOT NULL,
          item_id INT(11) NOT NULL,
          batch_id BIGINT(20) DEFAULT NULL,
          asset_serial_id BIGINT(20) DEFAULT NULL,
          txn_type ENUM(
            'OPENING_STOCK',
            'GRN_IN',
            'GRN_REVERSAL_OUT',
            'ISSUE_OUT',
            'RETURN_RESTOCK_IN',
            'TRANSFER_DISPATCH_OUT',
            'TRANSFER_RECEIPT_IN',
            'TRANSIT_LOSS_OUT',
            'AUDIT_SURPLUS_IN',
            'AUDIT_SHORTAGE_OUT',
            'SCRAP_WRITEOFF_OUT'
          ) NOT NULL,
          ref_table VARCHAR(60) NOT NULL,
          ref_id BIGINT(20) NOT NULL,
          ref_voucher_no VARCHAR(60) NOT NULL,
          qty_delta DECIMAL(14,4) NOT NULL,
          qty_before DECIMAL(14,4) NOT NULL,
          qty_after DECIMAL(14,4) NOT NULL,
          unit_cost DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          value_delta DECIMAL(14,2) NOT NULL DEFAULT 0.00,
          actor_user_id INT(11) DEFAULT NULL,
          remarks VARCHAR(255) DEFAULT NULL,
          created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          INDEX idx_inv_ledger_lookup (school_id, store_id, item_id, created_at, id),
          INDEX idx_inv_ledger_branch (school_id, branch_id, created_at),
          CONSTRAINT fk_inv_led_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_led_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_inv_led_store FOREIGN KEY (store_id) REFERENCES inv_stores(id),
          CONSTRAINT fk_inv_led_item FOREIGN KEY (item_id) REFERENCES inv_items(id),
          CONSTRAINT fk_inv_led_batch FOREIGN KEY (batch_id) REFERENCES inv_stock_batches(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_led_serial FOREIGN KEY (asset_serial_id) REFERENCES inv_asset_serials(id) ON DELETE SET NULL,
          CONSTRAINT fk_inv_led_actor FOREIGN KEY (actor_user_id) REFERENCES user_master(id) ON DELETE SET NULL,
          CONSTRAINT chk_inv_led_delta CHECK (qty_delta != 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // Idempotent migration: remove deprecated tax_rate_pct and fee_component_id from inv_items
      const [itemFeeFkRows] = await conn.query(
        `SELECT CONSTRAINT_NAME
         FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'inv_items'
           AND CONSTRAINT_NAME = 'fk_inv_item_fee_comp'
           AND CONSTRAINT_TYPE = 'FOREIGN KEY'
         LIMIT 1`
      );
      if (itemFeeFkRows && itemFeeFkRows.length > 0) {
        await conn.query(`ALTER TABLE inv_items DROP FOREIGN KEY fk_inv_item_fee_comp`);
      }

      const [deprecatedItemCols] = await conn.query(
        `SELECT COLUMN_NAME
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'inv_items'
           AND COLUMN_NAME IN ('tax_rate_pct', 'fee_component_id')`
      );
      for (const col of deprecatedItemCols || []) {
        await conn.query(`ALTER TABLE inv_items DROP COLUMN \`${col.COLUMN_NAME}\``);
      }

      // Idempotent migration: ensure warranty_expiry_date exists on inv_items
      const [warrantyColRows] = await conn.query(
        `SELECT COLUMN_NAME
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'inv_items'
           AND COLUMN_NAME = 'warranty_expiry_date'
         LIMIT 1`
      );
      if (!warrantyColRows || warrantyColRows.length === 0) {
        await conn.query(
          `ALTER TABLE inv_items ADD COLUMN warranty_expiry_date DATE DEFAULT NULL AFTER min_reorder_level`
        );
      }

      // Idempotent migration: remove deprecated bundle_selling_price and fee_component_id from inv_kit_bundles
      const [kitFeeFks] = await conn.query(
        `SELECT CONSTRAINT_NAME
         FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'inv_kit_bundles'
           AND COLUMN_NAME = 'fee_component_id'
           AND REFERENCED_TABLE_NAME IS NOT NULL`
      );
      for (const fk of kitFeeFks || []) {
        await conn.query(`ALTER TABLE inv_kit_bundles DROP FOREIGN KEY \`${fk.CONSTRAINT_NAME}\``);
      }
      const [deprecatedKitCols] = await conn.query(
        `SELECT COLUMN_NAME
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'inv_kit_bundles'
           AND COLUMN_NAME IN ('bundle_selling_price', 'fee_component_id')`
      );
      for (const col of deprecatedKitCols || []) {
        await conn.query(`ALTER TABLE inv_kit_bundles DROP COLUMN \`${col.COLUMN_NAME}\``);
      }

      // Idempotent backfill: ensure existing inv_kit_bundles.class_id rows exist in inv_kit_bundle_classes
      await conn.query(
        `INSERT IGNORE INTO inv_kit_bundle_classes (school_id, bundle_id, class_id)
         SELECT kb.school_id, kb.id, kb.class_id
         FROM inv_kit_bundles kb
         INNER JOIN class_master cm ON cm.id = kb.class_id
         WHERE kb.class_id IS NOT NULL`
      );

      // Ensure 1:1 inv_tenant_settings exists for every active school branch
      const [settingsBranchCol] = await conn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inv_tenant_settings' AND COLUMN_NAME = 'branch_id' LIMIT 1`
      );
      if (settingsBranchCol && settingsBranchCol.length > 0) {
        const [branches] = await conn.query(
          `SELECT id, school_id FROM branch_master WHERE status IN (1, 2)`
        );
        for (const b of branches) {
          await InventorySettingModel.ensureTenantDefaults(b.school_id, b.id, conn);
        }
      }
    } catch (err) {
      console.error('[InventorySettingModel.initTable] Error:', err.message);
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Resolve and validate a concrete branch_id for a school.
   */
  static async requireValidBranch(schoolId, branchId, externalConn = null) {
    const db = externalConn || pool;
    const parsedSchoolId = Number(schoolId);
    const parsedBranchId = DataScope.parseBranchId(branchId);
    if (!parsedSchoolId || !parsedBranchId) {
      const err = new Error('A valid campus branch is required for inventory operations.');
      err.statusCode = 400;
      throw err;
    }
    const [rows] = await db.query(
      `SELECT id FROM branch_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
      [parsedBranchId, parsedSchoolId]
    );
    if (!rows || rows.length === 0) {
      const err = new Error('Selected campus branch is invalid for this school.');
      err.statusCode = 400;
      throw err;
    }
    return parsedBranchId;
  }

  /**
   * Ensure the 1:1 inv_tenant_settings row exists for a specific school branch.
   * Zero static/default master rows are auto-seeded (masters are created manually by admins).
   */
  static async ensureTenantDefaults(schoolId, branchId = null, externalConn = null) {
    const db = externalConn || pool;
    const parsedSchoolId = Number(schoolId);
    if (!parsedSchoolId) return;

    const resolvedBranchId =
      DataScope.parseBranchId(branchId) ||
      DataScope.parseBranchId(await DataScope.getMainBranchId(parsedSchoolId));
    if (!resolvedBranchId) return;

    await db.query(
      `INSERT IGNORE INTO inv_tenant_settings (
        school_id, branch_id, valuation_method, po_prefix, grn_prefix, issue_prefix, transfer_prefix,
        req_prefix, return_prefix, audit_prefix, po_approval_required, po_auto_approve_limit,
        auto_create_student_invoice, block_tc_on_unreturned_asset, expiry_alert_days, status
      ) VALUES (?, ?, 'WEIGHTED_AVG', 'PO', 'GRN', 'ISS', 'TRF', 'REQ', 'RET', 'AUD', 1, 10000.00, 1, 1, 30, 1)`,
      [parsedSchoolId, resolvedBranchId]
    );
  }

  static async getSettings(schoolId, branchIdOrConn = null, maybeConn = null) {
    const isSecondArgConn =
      branchIdOrConn && typeof branchIdOrConn === 'object' && typeof branchIdOrConn.query === 'function';
    const db = (isSecondArgConn ? branchIdOrConn : maybeConn) || pool;
    const rawBranchId = isSecondArgConn ? null : branchIdOrConn;

    const parsedSchoolId = Number(schoolId);
    const resolvedBranchId =
      DataScope.parseBranchId(rawBranchId) ||
      DataScope.parseBranchId(await DataScope.getMainBranchId(parsedSchoolId));
    if (!parsedSchoolId || !resolvedBranchId) return null;

    await InventorySettingModel.ensureTenantDefaults(parsedSchoolId, resolvedBranchId, db);
    const [rows] = await db.query(
      `SELECT * FROM inv_tenant_settings WHERE school_id = ? AND branch_id = ? LIMIT 1`,
      [parsedSchoolId, resolvedBranchId]
    );
    return rows[0] || null;
  }

  static async updateSettings(schoolId, branchId, payload = {}) {
    const parsedSchoolId = Number(schoolId);
    const validBranchId = await InventorySettingModel.requireValidBranch(parsedSchoolId, branchId);
    await InventorySettingModel.ensureTenantDefaults(parsedSchoolId, validBranchId);

    const allowedFields = [
      'valuation_method',
      'po_prefix',
      'grn_prefix',
      'issue_prefix',
      'transfer_prefix',
      'req_prefix',
      'return_prefix',
      'audit_prefix',
      'po_approval_required',
      'po_auto_approve_limit',
      'auto_create_student_invoice',
      'block_tc_on_unreturned_asset',
      'expiry_alert_days',
    ];

    const sets = [];
    const params = [];
    for (const f of allowedFields) {
      if (payload[f] !== undefined) {
        sets.push(`\`${f}\` = ?`);
        if (
          [
            'po_approval_required',
            'auto_create_student_invoice',
            'block_tc_on_unreturned_asset',
          ].includes(f)
        ) {
          params.push(Number(payload[f]) ? 1 : 0);
        } else if (f === 'po_auto_approve_limit') {
          params.push(Math.max(0, parseFloat(payload[f]) || 0));
        } else if (f === 'expiry_alert_days') {
          params.push(Math.max(1, parseInt(payload[f], 10) || 30));
        } else {
          params.push(String(payload[f]).trim());
        }
      }
    }

    if (sets.length > 0) {
      params.push(parsedSchoolId, validBranchId);
      await pool.query(
        `UPDATE inv_tenant_settings SET ${sets.join(', ')} WHERE school_id = ? AND branch_id = ?`,
        params
      );
    }

    return await InventorySettingModel.getSettings(parsedSchoolId, validBranchId);
  }

  /**
   * Generate sequential or timestamp-unique voucher numbers per campus branch using configured branch prefix
   */
  static async generateVoucherNumber(schoolId, branchId, table, colName, prefixKey, defaultPrefix, conn = null) {
    const db = conn || pool;
    const parsedSchoolId = Number(schoolId);
    const parsedBranchId =
      DataScope.parseBranchId(branchId) ||
      DataScope.parseBranchId(await DataScope.getMainBranchId(parsedSchoolId));
    const branchCol = table === 'inv_transfers' ? 'from_branch_id' : 'branch_id';

    const settings = await InventorySettingModel.getSettings(parsedSchoolId, parsedBranchId, db);
    const prefix = (settings && settings[prefixKey] ? String(settings[prefixKey]).trim() : defaultPrefix).toUpperCase();
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');

    const countParams = [parsedSchoolId];
    let countSql = `SELECT COUNT(*) AS cnt FROM \`${table}\` WHERE school_id = ?`;
    if (parsedBranchId) {
      countSql += ` AND \`${branchCol}\` = ?`;
      countParams.push(parsedBranchId);
    }
    const [countRows] = await db.query(countSql, countParams);
    const seq = String(Number(countRows[0]?.cnt || 0) + 1).padStart(4, '0');
    const candidate = `${prefix}-${dateStr}-${seq}`;

    const dupParams = [parsedSchoolId];
    let dupSql = `SELECT id FROM \`${table}\` WHERE school_id = ?`;
    if (parsedBranchId) {
      dupSql += ` AND \`${branchCol}\` = ?`;
      dupParams.push(parsedBranchId);
    }
    dupSql += ` AND \`${colName}\` = ? LIMIT 1`;
    dupParams.push(candidate);

    const [dup] = await db.query(dupSql, dupParams);
    if (dup.length > 0) {
      const rand = Math.floor(1000 + Math.random() * 9000);
      return `${prefix}-${dateStr}-${seq}-${rand}`;
    }
    return candidate;
  }

  /**
   * Dynamically query allowed dropdown options directly from the live MySQL INFORMATION_SCHEMA.COLUMNS
   * so the frontend never uses hardcoded static <option> lists.
   */
  static async getDynamicDropdownOptions() {
    const targetColumns = [
      { key: 'valuationMethods', table: 'inv_tenant_settings', column: 'valuation_method' },
      { key: 'requisitionTypes', table: 'inv_requisitions', column: 'requisition_type' },
      { key: 'priorities', table: 'inv_requisitions', column: 'priority' },
      { key: 'paymentStatuses', table: 'inv_grn', column: 'payment_status' },
      { key: 'recipientTypes', table: 'inv_issues', column: 'recipient_type' },
      { key: 'returnDispositions', table: 'inv_returns', column: 'return_disposition' },
      { key: 'txnTypes', table: 'inv_stock_ledger', column: 'txn_type' },
      { key: 'assetConditions', table: 'inv_asset_serials', column: 'condition_status' },
      { key: 'assetLifecycleStates', table: 'inv_asset_serials', column: 'lifecycle_state' },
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

    const [genderRows] = await pool.query(`SELECT id, gender FROM gender_master ORDER BY id ASC`);
    result.applicableGenders = (genderRows || []).map((g) => ({
      id: g.id,
      value: String(g.id),
      code: String(g.id),
      label: g.gender,
    }));

    return result;
  }
}

module.exports = InventorySettingModel;
