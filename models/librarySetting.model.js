const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');

const createBadRequestError = (message) => {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
};

const escapeLike = (str) => String(str || '').replace(/[\\%_]/g, '\\$&');

const getLocalDateCompact = () => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
};

const requireValidBranchForSchool = async (connOrPool, schoolId, branchId) => {
  if (typeof branchId === 'boolean') {
    throw createBadRequestError('A valid campus branch is required.');
  }
  const parsedBranchId = Number(branchId);
  if (!Number.isInteger(parsedBranchId) || parsedBranchId <= 0) {
    throw createBadRequestError('A valid campus branch is required.');
  }
  const [[validBranch]] = await connOrPool.query(
    `SELECT id FROM branch_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1`,
    [parsedBranchId, Number(schoolId)]
  );
  if (!validBranch) {
    throw createBadRequestError('Selected campus branch is invalid for this school.');
  }
  return parsedBranchId;
};

const parseBoundedInt = (rawVal, { fallback, min = 0, max = 2147483647, label = 'Value' }) => {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallback;
  if (typeof rawVal === 'boolean') {
    throw createBadRequestError(`${label} must be a whole number of at least ${min}.`);
  }
  const str = String(rawVal).trim();
  if (!/^-?\d+$/.test(str)) {
    throw createBadRequestError(`${label} must be a valid whole number.`);
  }
  const parsed = Number(str);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw createBadRequestError(`${label} must be a whole number between ${min} and ${max}.`);
  }
  return parsed;
};

const parseBoundedDecimal = (
  rawVal,
  { fallback = 0, min = 0, max = 99999999.99, nullable = false, label = 'Value' }
) => {
  if (rawVal === undefined || rawVal === null || rawVal === '') {
    return nullable ? null : fallback;
  }
  if (typeof rawVal === 'boolean') {
    throw createBadRequestError(`${label} must be a valid number.`);
  }
  const str = String(rawVal).trim();
  if (!/^-?\d+(\.\d+)?$/.test(str)) {
    throw createBadRequestError(`${label} must be a valid number.`);
  }
  const parsed = Number(str);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw createBadRequestError(`${label} must be between ${min} and ${max}.`);
  }
  return Number(parsed.toFixed(2));
};

const parseAllowedLibraryStatus = (rawVal, fallback = 1) => {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallback;
  if (typeof rawVal === 'boolean') {
    throw createBadRequestError('Status must be 1 (Active) or 2 (Inactive).');
  }
  const str = String(rawVal).trim();
  if (!/^\d+$/.test(str)) {
    throw createBadRequestError('Status must be 1 (Active) or 2 (Inactive).');
  }
  const parsed = Number(str);
  if (parsed !== 1 && parsed !== 2) {
    throw createBadRequestError('Status must be 1 (Active) or 2 (Inactive). Soft-delete via update is not permitted.');
  }
  return parsed;
};

const VALID_POLICY_MEMBER_TYPES = ['STUDENT', 'TEACHER', 'STAFF'];
const ALLOWED_VOUCHER_TARGETS = {
  lib_circulations: 'loan_no',
  lib_reservations: 'reservation_no',
  lib_fines: 'fine_no',
  lib_acquisitions: 'acq_number',
  lib_stock_verifications: 'audit_no',
  lib_clearance_certificates: 'certificate_no',
};
const PREFIX_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,19}$/;
const OPTIONS_CACHE_TTL_MS = 5 * 60 * 1000;
let optionsCache = { data: null, expiresAt: 0 };

class LibrarySettingModel {
  /**
   * Initialize all 23 lib_* tables in MySQL/MariaDB InnoDB.
   * Zero dummy or static seed rows are inserted.
   */
  static async initTable() {
    const conn = await pool.getConnection();
    try {
      // 1. lib_tenant_settings (1:1 per school branch)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_tenant_settings (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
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
          block_staff_exit_on_unreturned_books TINYINT(1) NOT NULL DEFAULT 1,
          reservation_hold_hours INT(11) NOT NULL DEFAULT 48,
          due_reminder_days_before INT(11) NOT NULL DEFAULT 2,
          default_fine_fee_component_id INT(11) DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_settings_school_branch (school_id, branch_id),
          CONSTRAINT fk_lib_set_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_set_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_set_fee_comp FOREIGN KEY (default_fine_fee_component_id) REFERENCES fee_components(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // Idempotent migrations for lib_tenant_settings
      const [setStaffExitCols] = await conn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_tenant_settings' AND COLUMN_NAME = 'block_staff_exit_on_unreturned_books'`
      );
      if (setStaffExitCols.length === 0) {
        await conn.query(
          `ALTER TABLE lib_tenant_settings ADD COLUMN block_staff_exit_on_unreturned_books TINYINT(1) NOT NULL DEFAULT 1 AFTER block_tc_on_unreturned_books`
        );
      }

      const [setBranchCols] = await conn.query(
        `SELECT COLUMN_NAME, IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_tenant_settings' AND COLUMN_NAME = 'branch_id'`
      );
      if (setBranchCols.length === 0) {
        await conn.query(
          `ALTER TABLE lib_tenant_settings ADD COLUMN branch_id INT(11) DEFAULT NULL AFTER school_id`
        );
      }

      // Backfill any NULL branch_id rows on lib_tenant_settings to each school's main branch
      await conn.query(`
        UPDATE lib_tenant_settings s
        INNER JOIN (
          SELECT b1.school_id, b1.id AS main_branch_id
          FROM branch_master b1
          INNER JOIN (
            SELECT school_id,
                   MIN(CASE WHEN is_main_branch = 1 THEN id ELSE NULL END) AS main_id,
                   MIN(id) AS first_id
            FROM branch_master
            WHERE status != 4
            GROUP BY school_id
          ) mb ON b1.school_id = mb.school_id AND b1.id = COALESCE(mb.main_id, mb.first_id)
        ) resolved ON s.school_id = resolved.school_id
        SET s.branch_id = resolved.main_branch_id
        WHERE s.branch_id IS NULL
      `);

      const [[setBranchColNow]] = await conn.query(
        `SELECT IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_tenant_settings' AND COLUMN_NAME = 'branch_id' LIMIT 1`
      );
      if (setBranchColNow?.IS_NULLABLE === 'YES') {
        const [[nullSet]] = await conn.query(
          `SELECT COUNT(*) AS cnt FROM lib_tenant_settings WHERE branch_id IS NULL`
        );
        if (Number(nullSet?.cnt || 0) === 0) {
          await conn.query(`ALTER TABLE lib_tenant_settings MODIFY COLUMN branch_id INT(11) NOT NULL`);
        }
      }

      // Add per-branch unique key BEFORE dropping legacy school-only unique key (so fk_lib_set_school always has an index)
      const [setBranchUq] = await conn.query(
        `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_tenant_settings' AND INDEX_NAME = 'uq_lib_settings_school_branch'`
      );
      if (setBranchUq.length === 0) {
        await conn.query(
          `ALTER TABLE lib_tenant_settings ADD UNIQUE KEY uq_lib_settings_school_branch (school_id, branch_id)`
        );
      }
      const [setOldUq] = await conn.query(
        `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_tenant_settings' AND INDEX_NAME = 'uq_lib_settings_school'`
      );
      if (setOldUq.length > 0) {
        await conn.query(`ALTER TABLE lib_tenant_settings DROP INDEX uq_lib_settings_school`);
      }
      const [setBranchFks] = await conn.query(
        `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_tenant_settings' AND CONSTRAINT_NAME = 'fk_lib_set_branch'`
      );
      if (setBranchFks.length === 0) {
        await conn.query(
          `ALTER TABLE lib_tenant_settings ADD CONSTRAINT fk_lib_set_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE`
        );
      }

      // 2. lib_member_policies (Circulation rules per member type / class, strictly per branch)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_member_policies (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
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
          CONSTRAINT fk_lib_pol_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_pol_class FOREIGN KEY (class_id) REFERENCES class_master(id) ON DELETE SET NULL,
          CONSTRAINT chk_lib_pol_limits CHECK (max_books_allowed > 0 AND loan_duration_days > 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // Backfill any NULL branch_id rows on lib_member_policies to each school's main branch
      await conn.query(`
        UPDATE lib_member_policies p
        INNER JOIN (
          SELECT b1.school_id, b1.id AS main_branch_id
          FROM branch_master b1
          INNER JOIN (
            SELECT school_id,
                   MIN(CASE WHEN is_main_branch = 1 THEN id ELSE NULL END) AS main_id,
                   MIN(id) AS first_id
            FROM branch_master
            WHERE status != 4
            GROUP BY school_id
          ) mb ON b1.school_id = mb.school_id AND b1.id = COALESCE(mb.main_id, mb.first_id)
        ) resolved ON p.school_id = resolved.school_id
        SET p.branch_id = resolved.main_branch_id
        WHERE p.branch_id IS NULL
      `);

      // Enforce branch_id NOT NULL + ON DELETE CASCADE on lib_member_policies
      const [[polBranchCol]] = await conn.query(
        `SELECT IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_member_policies' AND COLUMN_NAME = 'branch_id' LIMIT 1`
      );
      if (polBranchCol?.IS_NULLABLE === 'YES') {
        const [[nullPols]] = await conn.query(
          `SELECT COUNT(*) AS cnt FROM lib_member_policies WHERE branch_id IS NULL`
        );
        if (Number(nullPols?.cnt || 0) === 0) {
          const [polBranchFks] = await conn.query(
            `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_member_policies' AND CONSTRAINT_NAME = 'fk_lib_pol_branch'`
          );
          if (polBranchFks.length > 0) {
            await conn.query(`ALTER TABLE lib_member_policies DROP FOREIGN KEY fk_lib_pol_branch`);
          }
          await conn.query(`ALTER TABLE lib_member_policies MODIFY COLUMN branch_id INT(11) NOT NULL`);
          await conn.query(
            `ALTER TABLE lib_member_policies ADD CONSTRAINT fk_lib_pol_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE`
          );
        }
      }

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

      // 5. lib_categories (Branch-Scoped Book Category / DDC Classification)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_categories (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          category_code VARCHAR(50) NOT NULL,
          category_name VARCHAR(150) NOT NULL,
          ddc_prefix VARCHAR(30) DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_cat_code (school_id, branch_id, category_code),
          INDEX idx_lib_cat_school (school_id, branch_id, status),
          CONSTRAINT fk_lib_cat_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_cat_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      const [descCols] = await conn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_categories' AND COLUMN_NAME = 'description'`
      );
      if (descCols.length > 0) {
        await conn.query(`ALTER TABLE lib_categories DROP COLUMN description`);
      }

      // Drop legacy parent_id FK and column from lib_categories if present
      const [catParentFks] = await conn.query(
        `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_categories' AND CONSTRAINT_NAME = 'fk_lib_cat_parent'`
      );
      if (catParentFks.length > 0) {
        await conn.query(`ALTER TABLE lib_categories DROP FOREIGN KEY fk_lib_cat_parent`);
      }
      const [catParentCols] = await conn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_categories' AND COLUMN_NAME = 'parent_id'`
      );
      if (catParentCols.length > 0) {
        await conn.query(`ALTER TABLE lib_categories DROP COLUMN parent_id`);
      }

      // Backfill any NULL branch_id rows on lib_categories to each school's main branch
      await conn.query(`
        UPDATE lib_categories c
        INNER JOIN (
          SELECT b1.school_id, b1.id AS main_branch_id
          FROM branch_master b1
          INNER JOIN (
            SELECT school_id,
                   MIN(CASE WHEN is_main_branch = 1 THEN id ELSE NULL END) AS main_id,
                   MIN(id) AS first_id
            FROM branch_master
            WHERE status != 4
            GROUP BY school_id
          ) mb ON b1.school_id = mb.school_id AND b1.id = COALESCE(mb.main_id, mb.first_id)
        ) resolved ON c.school_id = resolved.school_id
        SET c.branch_id = resolved.main_branch_id
        WHERE c.branch_id IS NULL
      `);

      // Enforce branch_id NOT NULL + ON DELETE CASCADE on lib_categories
      const [[catBranchCol]] = await conn.query(
        `SELECT IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_categories' AND COLUMN_NAME = 'branch_id' LIMIT 1`
      );
      if (catBranchCol?.IS_NULLABLE === 'YES') {
        const [[nullCats]] = await conn.query(
          `SELECT COUNT(*) AS cnt FROM lib_categories WHERE branch_id IS NULL`
        );
        if (Number(nullCats?.cnt || 0) === 0) {
          const [catBranchFks] = await conn.query(
            `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_categories' AND CONSTRAINT_NAME = 'fk_lib_cat_branch'`
          );
          if (catBranchFks.length > 0) {
            await conn.query(`ALTER TABLE lib_categories DROP FOREIGN KEY fk_lib_cat_branch`);
          }
          await conn.query(`ALTER TABLE lib_categories MODIFY COLUMN branch_id INT(11) NOT NULL`);
          await conn.query(
            `ALTER TABLE lib_categories ADD CONSTRAINT fk_lib_cat_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE`
          );
        }
      }

      // Scope uq_lib_cat_code per branch: (school_id, branch_id, category_code)
      const [catUqCols] = await conn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_categories' AND INDEX_NAME = 'uq_lib_cat_code'`
      );
      if (catUqCols.length > 0 && !catUqCols.some((c) => c.COLUMN_NAME === 'branch_id')) {
        await conn.query(`ALTER TABLE lib_categories DROP INDEX uq_lib_cat_code`);
        await conn.query(
          `ALTER TABLE lib_categories ADD UNIQUE KEY uq_lib_cat_code (school_id, branch_id, category_code)`
        );
      }

      // 6. lib_authors (Branch-Scoped)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_authors (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          author_name VARCHAR(180) NOT NULL,
          nationality VARCHAR(80) DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_lib_author_school (school_id, branch_id, author_name, status),
          CONSTRAINT fk_lib_aut_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_aut_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // Backfill any NULL branch_id rows on lib_authors to each school's main branch
      await conn.query(`
        UPDATE lib_authors a
        INNER JOIN (
          SELECT b1.school_id, b1.id AS main_branch_id
          FROM branch_master b1
          INNER JOIN (
            SELECT school_id,
                   MIN(CASE WHEN is_main_branch = 1 THEN id ELSE NULL END) AS main_id,
                   MIN(id) AS first_id
            FROM branch_master
            WHERE status != 4
            GROUP BY school_id
          ) mb ON b1.school_id = mb.school_id AND b1.id = COALESCE(mb.main_id, mb.first_id)
        ) resolved ON a.school_id = resolved.school_id
        SET a.branch_id = resolved.main_branch_id
        WHERE a.branch_id IS NULL
      `);

      const [[autBranchCol]] = await conn.query(
        `SELECT IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_authors' AND COLUMN_NAME = 'branch_id' LIMIT 1`
      );
      if (autBranchCol?.IS_NULLABLE === 'YES') {
        const [[nullAuts]] = await conn.query(
          `SELECT COUNT(*) AS cnt FROM lib_authors WHERE branch_id IS NULL`
        );
        if (Number(nullAuts?.cnt || 0) === 0) {
          const [autBranchFks] = await conn.query(
            `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_authors' AND CONSTRAINT_NAME = 'fk_lib_aut_branch'`
          );
          if (autBranchFks.length > 0) {
            await conn.query(`ALTER TABLE lib_authors DROP FOREIGN KEY fk_lib_aut_branch`);
          }
          await conn.query(`ALTER TABLE lib_authors MODIFY COLUMN branch_id INT(11) NOT NULL`);
          await conn.query(
            `ALTER TABLE lib_authors ADD CONSTRAINT fk_lib_aut_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE`
          );
        }
      }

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

      // 7. lib_publishers (Branch-Scoped)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_publishers (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          publisher_name VARCHAR(180) NOT NULL,
          city VARCHAR(100) DEFAULT NULL,
          website VARCHAR(200) DEFAULT NULL,
          contact_email VARCHAR(150) DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_lib_pub_school (school_id, branch_id, publisher_name, status),
          CONSTRAINT fk_lib_pub_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_pub_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // Backfill any NULL branch_id rows on lib_publishers to each school's main branch
      await conn.query(`
        UPDATE lib_publishers p
        INNER JOIN (
          SELECT b1.school_id, b1.id AS main_branch_id
          FROM branch_master b1
          INNER JOIN (
            SELECT school_id,
                   MIN(CASE WHEN is_main_branch = 1 THEN id ELSE NULL END) AS main_id,
                   MIN(id) AS first_id
            FROM branch_master
            WHERE status != 4
            GROUP BY school_id
          ) mb ON b1.school_id = mb.school_id AND b1.id = COALESCE(mb.main_id, mb.first_id)
        ) resolved ON p.school_id = resolved.school_id
        SET p.branch_id = resolved.main_branch_id
        WHERE p.branch_id IS NULL
      `);

      const [[pubBranchCol]] = await conn.query(
        `SELECT IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_publishers' AND COLUMN_NAME = 'branch_id' LIMIT 1`
      );
      if (pubBranchCol?.IS_NULLABLE === 'YES') {
        const [[nullPubs]] = await conn.query(
          `SELECT COUNT(*) AS cnt FROM lib_publishers WHERE branch_id IS NULL`
        );
        if (Number(nullPubs?.cnt || 0) === 0) {
          const [pubBranchFks] = await conn.query(
            `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_publishers' AND CONSTRAINT_NAME = 'fk_lib_pub_branch'`
          );
          if (pubBranchFks.length > 0) {
            await conn.query(`ALTER TABLE lib_publishers DROP FOREIGN KEY fk_lib_pub_branch`);
          }
          await conn.query(`ALTER TABLE lib_publishers MODIFY COLUMN branch_id INT(11) NOT NULL`);
          await conn.query(
            `ALTER TABLE lib_publishers ADD CONSTRAINT fk_lib_pub_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE`
          );
        }
      }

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

      // 9. lib_books (Physical Book Catalog Titles — strictly branch-scoped)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_books (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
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
          replacement_price DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_lib_book_school_cat (school_id, branch_id, category_id, status),
          INDEX idx_lib_book_isbn (school_id, isbn_13),
          FULLTEXT KEY ft_lib_book_search (title, subtitle, isbn_13, ddc_call_number),
          CONSTRAINT fk_lib_bk_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_bk_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_bk_cat FOREIGN KEY (category_id) REFERENCES lib_categories(id),
          CONSTRAINT fk_lib_bk_pub FOREIGN KEY (publisher_id) REFERENCES lib_publishers(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_bk_class FOREIGN KEY (class_id) REFERENCES class_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_bk_subject FOREIGN KEY (subject_id) REFERENCES subject_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // Idempotent migrations for lib_books:
      // 1. Preserve REFERENCE_ONLY flag onto lib_book_copies before dropping resource_type
      const [bkLegacyCols] = await conn.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_books'
           AND COLUMN_NAME IN ('cover_image_path', 'ebook_file_path', 'description', 'isbn_10', 'resource_type')`
      );
      const bkLegacySet = new Set(bkLegacyCols.map((c) => c.COLUMN_NAME));
      if (bkLegacySet.has('resource_type')) {
        const [cpTbl] = await conn.query(
          `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_book_copies' LIMIT 1`
        );
        if (cpTbl.length > 0) {
          await conn.query(`
            UPDATE lib_book_copies bc
            INNER JOIN lib_books bk ON bc.book_id = bk.id AND bc.school_id = bk.school_id
            SET bc.is_reference_only = 1
            WHERE bk.resource_type = 'REFERENCE_ONLY'
          `);
        }
      }
      for (const colName of ['cover_image_path', 'ebook_file_path', 'description', 'isbn_10', 'resource_type']) {
        if (bkLegacySet.has(colName)) {
          await conn.query(`ALTER TABLE lib_books DROP COLUMN \`${colName}\``);
        }
      }

      // 2. Backfill any NULL branch_id rows on lib_books to each school's main branch
      await conn.query(`
        UPDATE lib_books bk
        INNER JOIN (
          SELECT b1.school_id, b1.id AS main_branch_id
          FROM branch_master b1
          INNER JOIN (
            SELECT school_id,
                   MIN(CASE WHEN is_main_branch = 1 THEN id ELSE NULL END) AS main_id,
                   MIN(id) AS first_id
            FROM branch_master
            WHERE status != 4
            GROUP BY school_id
          ) mb ON b1.school_id = mb.school_id AND b1.id = COALESCE(mb.main_id, mb.first_id)
        ) resolved ON bk.school_id = resolved.school_id
        SET bk.branch_id = resolved.main_branch_id
        WHERE bk.branch_id IS NULL
      `);

      // 3. Enforce branch_id NOT NULL + ON DELETE CASCADE on lib_books
      const [[bkBranchCol]] = await conn.query(
        `SELECT IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_books' AND COLUMN_NAME = 'branch_id' LIMIT 1`
      );
      if (bkBranchCol?.IS_NULLABLE === 'YES') {
        const [[nullBooks]] = await conn.query(
          `SELECT COUNT(*) AS cnt FROM lib_books WHERE branch_id IS NULL`
        );
        if (Number(nullBooks?.cnt || 0) === 0) {
          const [bkBranchFks] = await conn.query(
            `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_books' AND CONSTRAINT_NAME = 'fk_lib_bk_branch'`
          );
          if (bkBranchFks.length > 0) {
            await conn.query(`ALTER TABLE lib_books DROP FOREIGN KEY fk_lib_bk_branch`);
          }
          await conn.query(`ALTER TABLE lib_books MODIFY COLUMN branch_id INT(11) NOT NULL`);
          await conn.query(
            `ALTER TABLE lib_books ADD CONSTRAINT fk_lib_bk_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE`
          );
        }
      }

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

      // 12. lib_vendors (Book Vendors / Publishers / Donors — strictly per branch)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_vendors (
          id INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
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
          UNIQUE KEY uq_lib_vendor_code (school_id, branch_id, vendor_code),
          INDEX idx_lib_vendor_school (school_id, branch_id, status),
          CONSTRAINT fk_lib_ven_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_ven_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // Backfill any NULL branch_id rows on lib_vendors to each school's main branch & enforce NOT NULL
      await conn.query(`
        UPDATE lib_vendors v
        INNER JOIN (
          SELECT b1.school_id, b1.id AS main_branch_id
          FROM branch_master b1
          INNER JOIN (
            SELECT school_id,
                   MIN(CASE WHEN is_main_branch = 1 THEN id ELSE NULL END) AS main_id,
                   MIN(id) AS first_id
            FROM branch_master
            WHERE status != 4
            GROUP BY school_id
          ) mb ON b1.school_id = mb.school_id AND b1.id = COALESCE(mb.main_id, mb.first_id)
        ) resolved ON v.school_id = resolved.school_id
        SET v.branch_id = resolved.main_branch_id
        WHERE v.branch_id IS NULL
      `);

      const [[venBranchCol]] = await conn.query(
        `SELECT IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_vendors' AND COLUMN_NAME = 'branch_id' LIMIT 1`
      );
      if (venBranchCol?.IS_NULLABLE === 'YES') {
        const [[nullVens]] = await conn.query(
          `SELECT COUNT(*) AS cnt FROM lib_vendors WHERE branch_id IS NULL`
        );
        if (Number(nullVens?.cnt || 0) === 0) {
          const [venBranchFks] = await conn.query(
            `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_vendors' AND CONSTRAINT_NAME = 'fk_lib_ven_branch'`
          );
          if (venBranchFks.length > 0) {
            await conn.query(`ALTER TABLE lib_vendors DROP FOREIGN KEY fk_lib_ven_branch`);
          }
          await conn.query(`ALTER TABLE lib_vendors MODIFY COLUMN branch_id INT(11) NOT NULL`);
          await conn.query(
            `ALTER TABLE lib_vendors ADD CONSTRAINT fk_lib_ven_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE`
          );
        }
      }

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

      // 24. lib_voucher_sequences (atomic collision-free voucher & accession sequence counter)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_voucher_sequences (
          school_id INT(11) NOT NULL,
          seq_key VARCHAR(60) NOT NULL,
          seq_date VARCHAR(8) NOT NULL,
          last_seq BIGINT(20) NOT NULL DEFAULT 0,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (school_id, seq_key, seq_date)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // 25. lib_clearance_certificates (Official Library No-Dues Clearance Certificates audit log)
      await conn.query(`
        CREATE TABLE IF NOT EXISTS lib_clearance_certificates (
          id BIGINT(20) NOT NULL AUTO_INCREMENT PRIMARY KEY,
          school_id INT(11) NOT NULL,
          branch_id INT(11) NOT NULL,
          certificate_no VARCHAR(50) NOT NULL,
          member_id BIGINT(20) DEFAULT NULL,
          member_type ENUM('STUDENT','TEACHER','STAFF') NOT NULL,
          member_ref_id INT(11) NOT NULL,
          academic_year_id INT(11) DEFAULT NULL,
          clearance_reason VARCHAR(150) NOT NULL,
          total_books_borrowed INT(11) NOT NULL DEFAULT 0,
          total_overdue_count INT(11) NOT NULL DEFAULT 0,
          total_fines_assessed DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          total_fines_paid DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          total_fines_waived DECIMAL(12,2) NOT NULL DEFAULT 0.00,
          cleared_by INT(11) DEFAULT NULL,
          cleared_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          remarks VARCHAR(500) DEFAULT NULL,
          status INT(11) NOT NULL DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_lib_cert_no (school_id, certificate_no),
          INDEX idx_lib_cert_school_branch (school_id, branch_id, status),
          INDEX idx_lib_cert_member (school_id, member_type, member_ref_id, status),
          CONSTRAINT fk_lib_cert_school FOREIGN KEY (school_id) REFERENCES school_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_cert_branch FOREIGN KEY (branch_id) REFERENCES branch_master(id) ON DELETE CASCADE,
          CONSTRAINT fk_lib_cert_member FOREIGN KEY (member_id) REFERENCES lib_members(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_cert_ay FOREIGN KEY (academic_year_id) REFERENCES academic_year_master(id) ON DELETE SET NULL,
          CONSTRAINT fk_lib_cert_user FOREIGN KEY (cleared_by) REFERENCES user_master(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      // Helper: idempotently ensure active_guard generated column (1 when status != 4, NULL when status = 4)
      // and update unique indexes so soft-deleted rows (status = 4) never block re-creation or re-enrollment.
      const ensureActiveGuardAndUniqueKeys = async (tableName, uniqueKeySpecs) => {
        try {
          const [colRows] = await conn.query(
            `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'active_guard'`,
            [tableName]
          );
          if (colRows.length === 0) {
            await conn.query(
              `ALTER TABLE \`${tableName}\` ADD COLUMN active_guard TINYINT(1) GENERATED ALWAYS AS (IF(status = 4, NULL, 1)) STORED`
            );
          }

          for (const spec of uniqueKeySpecs) {
            const [idxCols] = await conn.query(
              `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.STATISTICS
               WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
               ORDER BY SEQ_IN_INDEX ASC`,
              [tableName, spec.name]
            );
            const currentCols = idxCols.map((r) => r.COLUMN_NAME);
            const expectedCols = [...spec.columns, 'active_guard'];
            const alreadyMatches =
              currentCols.length === expectedCols.length &&
              currentCols.every((c, i) => c === expectedCols[i]);
            if (alreadyMatches) continue;

            if (currentCols.length > 0) {
              // Ensure an auxiliary non-unique index exists if any FK relies on the leading columns
              if (spec.supportIndex) {
                const [supIdx] = await conn.query(
                  `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
                   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
                  [tableName, spec.supportIndex.name]
                );
                if (supIdx.length === 0) {
                  await conn.query(
                    `ALTER TABLE \`${tableName}\` ADD INDEX \`${spec.supportIndex.name}\` (${spec.supportIndex.columns.map((c) => `\`${c}\``).join(', ')})`
                  );
                }
              }
              await conn.query(`ALTER TABLE \`${tableName}\` DROP INDEX \`${spec.name}\``);
            }
            await conn.query(
              `ALTER TABLE \`${tableName}\` ADD UNIQUE KEY \`${spec.name}\` (${expectedCols.map((c) => `\`${c}\``).join(', ')})`
            );
          }
        } catch (migErr) {
          console.warn(`[LibrarySettingModel.initTable] Active-guard migration warning on ${tableName}:`, migErr.message);
        }
      };

      await ensureActiveGuardAndUniqueKeys('lib_libraries', [
        { name: 'uq_lib_library_code', columns: ['school_id', 'branch_id', 'library_code'] },
      ]);
      await ensureActiveGuardAndUniqueKeys('lib_racks_shelves', [
        {
          name: 'uq_lib_rack_shelf',
          columns: ['school_id', 'library_id', 'rack_code', 'shelf_label'],
          supportIndex: { name: 'idx_lib_rack_school_lib', columns: ['school_id', 'library_id'] },
        },
      ]);
      await ensureActiveGuardAndUniqueKeys('lib_categories', [
        { name: 'uq_lib_cat_code', columns: ['school_id', 'branch_id', 'category_code'] },
      ]);
      await ensureActiveGuardAndUniqueKeys('lib_tags', [
        {
          name: 'uq_lib_tag_name',
          columns: ['school_id', 'tag_name'],
          supportIndex: { name: 'idx_lib_tag_school', columns: ['school_id'] },
        },
      ]);
      await ensureActiveGuardAndUniqueKeys('lib_book_copies', [
        { name: 'uq_lib_copy_accession', columns: ['school_id', 'accession_no'] },
        { name: 'uq_lib_copy_barcode', columns: ['school_id', 'barcode_code'] },
        { name: 'uq_lib_copy_rfid', columns: ['school_id', 'rfid_epc'] },
      ]);
      await ensureActiveGuardAndUniqueKeys('lib_members', [
        { name: 'uq_lib_member_card', columns: ['school_id', 'library_card_no'] },
        {
          name: 'uq_lib_member_student',
          columns: ['school_id', 'student_id'],
          supportIndex: { name: 'idx_lib_mem_student', columns: ['student_id'] },
        },
        {
          name: 'uq_lib_member_teacher',
          columns: ['school_id', 'teacher_id'],
          supportIndex: { name: 'idx_lib_mem_teacher', columns: ['teacher_id'] },
        },
        {
          name: 'uq_lib_member_user',
          columns: ['school_id', 'user_id'],
          supportIndex: { name: 'idx_lib_mem_user', columns: ['user_id'] },
        },
      ]);
      await ensureActiveGuardAndUniqueKeys('lib_vendors', [
        { name: 'uq_lib_vendor_code', columns: ['school_id', 'branch_id', 'vendor_code'] },
      ]);
      await ensureActiveGuardAndUniqueKeys('lib_acquisitions', [
        { name: 'uq_lib_acq_no', columns: ['school_id', 'acq_number'] },
      ]);
      await ensureActiveGuardAndUniqueKeys('lib_fines', [
        { name: 'uq_lib_fine_no', columns: ['school_id', 'fine_no'] },
        {
          name: 'uq_lib_fine_fee_inv',
          columns: ['fee_invoice_id'],
          supportIndex: { name: 'idx_lib_fine_fee_inv', columns: ['fee_invoice_id'] },
        },
      ]);
      await ensureActiveGuardAndUniqueKeys('lib_stock_verifications', [
        { name: 'uq_lib_audit_no', columns: ['school_id', 'audit_no'] },
      ]);
      await ensureActiveGuardAndUniqueKeys('lib_clearance_certificates', [
        { name: 'uq_lib_cert_no', columns: ['school_id', 'certificate_no'] },
      ]);

      // Ensure unique (verification_id, copy_id) on lib_stock_verification_items and secondary indexes
      const ensureIndex = async (tableName, indexName, cols, isUnique = false) => {
        try {
          const [exists] = await conn.query(
            `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
            [tableName, indexName]
          );
          if (exists.length === 0) {
            await conn.query(
              `ALTER TABLE \`${tableName}\` ADD ${isUnique ? 'UNIQUE KEY' : 'INDEX'} \`${indexName}\` (${cols.map((c) => `\`${c}\``).join(', ')})`
            );
          }
        } catch (idxErr) {
          console.warn(`[LibrarySettingModel.initTable] Index warning on ${tableName}.${indexName}:`, idxErr.message);
        }
      };

      await ensureIndex('lib_stock_verification_items', 'uq_lib_svi_ver_copy', ['verification_id', 'copy_id'], true);
      await ensureIndex('lib_book_copies', 'idx_lib_cp_school_lib_status', ['school_id', 'library_id', 'status']);
      await ensureIndex('lib_book_copies', 'idx_lib_cp_school_rack_status', ['school_id', 'rack_shelf_id', 'status']);
      await ensureIndex('lib_members', 'idx_lib_mem_school_policy_status', ['school_id', 'policy_id', 'status']);
      await ensureIndex('lib_circulations', 'idx_lib_circ_school_lib_status', ['school_id', 'library_id', 'loan_status', 'status']);
      await ensureIndex('lib_reservations', 'idx_lib_res_member_status', ['school_id', 'member_id', 'reservation_status']);
      await ensureIndex('lib_reservations', 'idx_lib_res_expiry', ['reservation_status', 'hold_expires_at', 'status']);

      // Ensure lib_fines.circulation_id is nullable for standalone manual fines (without a linked loan)
      try {
        const [circCol] = await conn.query(
          `SELECT IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lib_fines' AND COLUMN_NAME = 'circulation_id'
           LIMIT 1`
        );
        if (circCol.length > 0 && String(circCol[0].IS_NULLABLE || '').toUpperCase() !== 'YES') {
          await conn.query(
            `ALTER TABLE lib_fines MODIFY COLUMN circulation_id BIGINT(20) DEFAULT NULL`
          );
        }
      } catch (fineColErr) {
        console.warn(
          '[LibrarySettingModel.initTable] lib_fines.circulation_id nullable migration warning:',
          fineColErr.message
        );
      }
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
  static async getDynamicDropdownOptions(schoolId = null) {
    let baseOptions = null;
    if (optionsCache.data && Date.now() < optionsCache.expiresAt) {
      baseOptions = optionsCache.data;
    } else {
      const targetColumns = [
        { key: 'memberTypes', table: 'lib_member_policies', column: 'member_type' },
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
          .map((w) =>
            w.length <= 2 && w !== 'IN' && w !== 'TO'
              ? w.toUpperCase()
              : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
          )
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
        console.error('[LibrarySettingModel.getDynamicDropdownOptions] countries query failed:', err.message);
        result.countries = [];
      }

      try {
        const [cityRows] = await pool.query(
          `SELECT c.id, c.name, c.name AS city_name, c.state_id
           FROM cities c
           INNER JOIN states s ON c.state_id = s.id_state
           INNER JOIN countries co ON s.country_id = co.id
           WHERE (co.status = 1 OR co.status IS NULL)
           ORDER BY c.name ASC
           LIMIT 500`
        );
        result.cities = cityRows;
      } catch (err) {
        console.error('[LibrarySettingModel.getDynamicDropdownOptions] cities query failed:', err.message);
        result.cities = [];
      }

      optionsCache = { data: result, expiresAt: Date.now() + OPTIONS_CACHE_TTL_MS };
      baseOptions = result;
    }

    // Tenant-scoped paymentMethods (never shared across schools via global cache)
    let paymentMethods = [];
    if (schoolId) {
      try {
        const [pmRows] = await pool.query(
          `SELECT DISTINCT TRIM(payment_method) AS code
           FROM fee_payments
           WHERE school_id = ? AND status != 4
             AND payment_method IS NOT NULL AND TRIM(payment_method) != ''
           ORDER BY code ASC`,
          [Number(schoolId)]
        );
        paymentMethods = pmRows.map((r) => ({ code: r.code, label: r.code }));
      } catch (err) {
        console.error('[LibrarySettingModel.getDynamicDropdownOptions] paymentMethods query failed:', err.message);
      }
    }

    return { ...baseOptions, paymentMethods };
  }

  static async searchCountries(search = '', limit = 25) {
    const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 25));
    const q = String(search || '').trim();
    const params = [];
    let searchSql = '';
    if (q) {
      const like = `%${escapeLike(q)}%`;
      searchSql = " AND (name LIKE ? ESCAPE '\\\\' OR shortname LIKE ? ESCAPE '\\\\')";
      params.push(like, like);
    }
    params.push(safeLimit);
    const [rows] = await pool.query(
      `SELECT id, name, name AS country_name, shortname AS country_code
       FROM countries
       WHERE (status = 1 OR status IS NULL)${searchSql}
       ORDER BY name ASC
       LIMIT ?`,
      params
    );
    return rows;
  }

  static async searchCities(search = '', limit = 25) {
    const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 25));
    const q = String(search || '').trim();
    const params = [];
    let whereSql = ' WHERE (co.status = 1 OR co.status IS NULL)';
    if (q) {
      const like = `%${escapeLike(q)}%`;
      whereSql += " AND (c.name LIKE ? ESCAPE '\\\\' OR co.name LIKE ? ESCAPE '\\\\')";
      params.push(like, like);
    }
    params.push(safeLimit);
    const [rows] = await pool.query(
      `SELECT c.id, c.name, c.name AS city_name, co.name AS country_name
       FROM cities c
       LEFT JOIN states s ON c.state_id = s.id_state
       LEFT JOIN countries co ON s.country_id = co.id
       ${whereSql}
       ORDER BY c.name ASC
       LIMIT ?`,
      params
    );
    return rows;
  }

  static async getSettings(schoolId, branchIdOrConn = null, maybeConn = null) {
    const isSecondArgConn = Boolean(
      branchIdOrConn && typeof branchIdOrConn === 'object' && typeof branchIdOrConn.query === 'function'
    );
    const db = isSecondArgConn ? branchIdOrConn : maybeConn || pool;
    const parsedSchoolId = Number(schoolId);
    let resolvedBranchId = !isSecondArgConn && branchIdOrConn ? Number(branchIdOrConn) : null;

    if (!resolvedBranchId) {
      resolvedBranchId = await DataScope.getMainBranchId(parsedSchoolId);
    }
    if (!resolvedBranchId) return null;

    const selectSql = `
      SELECT s.*,
             b.branch_name,
             fc.name AS default_fine_fee_component_name
      FROM lib_tenant_settings s
      INNER JOIN branch_master b ON s.branch_id = b.id AND b.school_id = s.school_id AND b.status != 4
      LEFT JOIN fee_components fc ON s.default_fine_fee_component_id = fc.id AND fc.school_id = s.school_id AND fc.status != 4
      WHERE s.school_id = ? AND s.branch_id = ? AND s.status != 4
      LIMIT 1
    `;

    const [rows] = await db.query(selectSql, [parsedSchoolId, resolvedBranchId]);
    if (rows.length > 0) return rows[0];

    await requireValidBranchForSchool(db, parsedSchoolId, resolvedBranchId);
    await db.query(
      `INSERT IGNORE INTO lib_tenant_settings (school_id, branch_id) VALUES (?, ?)`,
      [parsedSchoolId, resolvedBranchId]
    );
    const [newRows] = await db.query(selectSql, [parsedSchoolId, resolvedBranchId]);
    return newRows[0] || null;
  }

  static async updateSettings(schoolId, branchIdOrPayload = null, maybePayload = null) {
    const parsedSchoolId = Number(schoolId);
    const isExplicitBranch = maybePayload !== null && typeof maybePayload === 'object';
    const payload = isExplicitBranch ? maybePayload : branchIdOrPayload || {};
    const rawBranchId = isExplicitBranch ? branchIdOrPayload : payload.branch_id;

    const validBranchId = await requireValidBranchForSchool(pool, parsedSchoolId, rawBranchId);
    await LibrarySettingModel.getSettings(parsedSchoolId, validBranchId);

    const prefixFields = [
      'accession_prefix',
      'loan_prefix',
      'acq_prefix',
      'fine_prefix',
      'res_prefix',
      'audit_prefix',
    ];
    const booleanFields = [
      'exclude_holidays_in_fine',
      'exclude_weekends_in_fine',
      'auto_create_student_fee_invoice',
      'block_tc_on_unreturned_books',
      'block_staff_exit_on_unreturned_books',
    ];

    const sets = [];
    const params = [];

    for (const f of prefixFields) {
      if (payload[f] !== undefined) {
        const cleanPrefix = String(payload[f] || '').trim().toUpperCase();
        if (!cleanPrefix) {
          throw createBadRequestError(`${f.replace(/_/g, ' ')} cannot be empty.`);
        }
        if (cleanPrefix.length > 20 || !PREFIX_REGEX.test(cleanPrefix)) {
          throw createBadRequestError(
            `${f.replace(/_/g, ' ')} must start with a letter/number and contain only A-Z, 0-9, _ or - (max 20 chars).`
          );
        }
        sets.push(`\`${f}\` = ?`);
        params.push(cleanPrefix);
      }
    }

    for (const f of booleanFields) {
      if (payload[f] !== undefined) {
        sets.push(`\`${f}\` = ?`);
        params.push(
          Number(payload[f]) === 1 || payload[f] === true || payload[f] === 'true' ? 1 : 0
        );
      }
    }

    if (payload.reservation_hold_hours !== undefined) {
      const holdHours = parseBoundedInt(payload.reservation_hold_hours, {
        fallback: 48,
        min: 1,
        max: 720,
        label: 'Reservation hold expiry (hours)',
      });
      sets.push(`\`reservation_hold_hours\` = ?`);
      params.push(holdHours);
    }

    if (payload.due_reminder_days_before !== undefined) {
      const reminderDays = parseBoundedInt(payload.due_reminder_days_before, {
        fallback: 2,
        min: 0,
        max: 90,
        label: 'Due reminder days before',
      });
      sets.push(`\`due_reminder_days_before\` = ?`);
      params.push(reminderDays);
    }

    if (payload.default_fine_fee_component_id !== undefined) {
      const rawCompId = payload.default_fine_fee_component_id;
      if (rawCompId === null || rawCompId === '') {
        sets.push(`\`default_fine_fee_component_id\` = ?`);
        params.push(null);
      } else {
        const compId = Number(rawCompId);
        if (typeof rawCompId === 'boolean' || !Number.isInteger(compId) || compId <= 0) {
          throw createBadRequestError('Selected Library Fine Fee Component is invalid.');
        }
        const [[validComp]] = await pool.query(
          `SELECT id FROM fee_components
           WHERE id = ? AND school_id = ? AND (branch_id = ? OR branch_id IS NULL) AND status = 1
           LIMIT 1`,
          [compId, parsedSchoolId, validBranchId]
        );
        if (!validComp) {
          throw createBadRequestError(
            'Selected Library Fine Fee Component is inactive or does not belong to this branch.'
          );
        }
        sets.push(`\`default_fine_fee_component_id\` = ?`);
        params.push(compId);
      }
    }

    if (sets.length > 0) {
      params.push(parsedSchoolId, validBranchId);
      await pool.query(
        `UPDATE lib_tenant_settings SET ${sets.join(', ')} WHERE school_id = ? AND branch_id = ?`,
        params
      );
    }

    return await LibrarySettingModel.getSettings(parsedSchoolId, validBranchId);
  }

  static async getFeeComponentsForLibrary(schoolId, branchId = null) {
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND (fc.branch_id = ? OR fc.branch_id IS NULL)';
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT fc.id, fc.name, fc.code, fc.branch_id
       FROM fee_components fc
       WHERE fc.school_id = ? AND fc.status = 1${branchSql}
       ORDER BY fc.name ASC`,
      params
    );
    return rows;
  }

  // =========================================================
  // MEMBER POLICIES (lib_member_policies)
  // =========================================================
  static async getPolicies(schoolId, branchIdOrOpts = null) {
    const opts =
      branchIdOrOpts && typeof branchIdOrOpts === 'object'
        ? branchIdOrOpts
        : { branchId: branchIdOrOpts };
    const { branchId = null, memberType = null, search = '', page = null, limit = null } = opts;

    const whereParts = ['p.school_id = ?', 'p.status != 4'];
    const whereParams = [Number(schoolId)];

    if (branchId) {
      whereParts.push('p.branch_id = ?');
      whereParams.push(Number(branchId));
    }

    if (memberType) {
      const cleanType = String(memberType).trim().toUpperCase();
      if (VALID_POLICY_MEMBER_TYPES.includes(cleanType)) {
        whereParts.push('p.member_type = ?');
        whereParams.push(cleanType);
      }
    }

    const cleanSearch = String(search || '').trim();
    if (cleanSearch) {
      const like = `%${escapeLike(cleanSearch)}%`;
      whereParts.push(
        "(p.policy_name LIKE ? ESCAPE '\\\\' OR p.member_type LIKE ? ESCAPE '\\\\' OR COALESCE(cm.class_name, '') LIKE ? ESCAPE '\\\\')"
      );
      whereParams.push(like, like, like);
    }

    const whereSql = whereParts.join(' AND ');
    const isPaginated =
      (page !== null && page !== undefined && page !== '') ||
      (limit !== null && limit !== undefined && limit !== '');

    let total = 0;
    let safePage = 1;
    let safeLimit = 10;
    let limitSql = '';
    const queryParams = [...whereParams];

    if (isPaginated) {
      safePage = Math.max(1, Number.parseInt(page, 10) || 1);
      safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 10));
      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM lib_member_policies p
         LEFT JOIN class_master cm ON p.class_id = cm.id AND cm.school_id = p.school_id AND cm.status != 4
         WHERE ${whereSql}`,
        whereParams
      );
      total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / safeLimit));
      if (safePage > totalPages) safePage = totalPages;
      const offset = (safePage - 1) * safeLimit;
      limitSql = ' LIMIT ? OFFSET ?';
      queryParams.push(safeLimit, offset);
    }

    const [rows] = await pool.query(
      `SELECT p.*,
              p.loan_duration_days AS max_loan_days,
              p.renewal_extension_days AS renewal_days,
              p.grace_period_days AS overdue_grace_days,
              p.max_fine_cap AS max_fine_per_book,
              p.max_active_reservations AS max_reservations,
              cm.class_name,
              bm.branch_name,
              (SELECT COUNT(*) FROM lib_members m WHERE m.policy_id = p.id AND m.school_id = p.school_id AND m.status != 4) AS members_count
       FROM lib_member_policies p
       LEFT JOIN class_master cm ON p.class_id = cm.id AND cm.school_id = p.school_id AND cm.status != 4
       LEFT JOIN branch_master bm ON p.branch_id = bm.id AND bm.school_id = p.school_id AND bm.status != 4
       WHERE ${whereSql}
       ORDER BY p.id DESC${limitSql}`,
      queryParams
    );

    if (isPaginated) {
      return {
        items: rows,
        pagination: {
          total,
          page: safePage,
          limit: safeLimit,
          totalPages: Math.max(1, Math.ceil(total / safeLimit)),
        },
      };
    }
    return rows;
  }

  static async getPolicyById(schoolId, id, branchId = null) {
    const params = [Number(id), Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND p.branch_id = ?';
      params.push(Number(branchId));
    }

    const [[row]] = await pool.query(
      `SELECT p.*,
              p.loan_duration_days AS max_loan_days,
              p.renewal_extension_days AS renewal_days,
              p.grace_period_days AS overdue_grace_days,
              p.max_fine_cap AS max_fine_per_book,
              p.max_active_reservations AS max_reservations,
              cm.class_name,
              bm.branch_name,
              (SELECT COUNT(*)
               FROM lib_members m
               WHERE m.policy_id = p.id AND m.school_id = p.school_id AND m.status != 4) AS members_count,
              (SELECT COUNT(*)
               FROM lib_members m
               WHERE m.policy_id = p.id AND m.school_id = p.school_id AND m.status = 1 AND m.membership_status = 'ACTIVE') AS active_members_count,
              (SELECT COUNT(*)
               FROM lib_active_loans al
               INNER JOIN lib_members m ON al.member_id = m.id AND m.school_id = p.school_id AND m.status != 4
               WHERE m.policy_id = p.id AND al.school_id = p.school_id) AS active_loans_count
       FROM lib_member_policies p
       LEFT JOIN class_master cm ON p.class_id = cm.id AND cm.school_id = p.school_id AND cm.status != 4
       LEFT JOIN branch_master bm ON p.branch_id = bm.id AND bm.school_id = p.school_id AND bm.status != 4
       WHERE p.id = ? AND p.school_id = ? AND p.status != 4 ${branchSql}
       LIMIT 1`,
      params
    );

    return row || null;
  }

  static async createPolicy(schoolId, resolvedBranchIdOrPayload, maybePayload) {
    const payload = maybePayload || resolvedBranchIdOrPayload || {};
    const rawBranchId = maybePayload ? resolvedBranchIdOrPayload : payload.branch_id;
    const validBranchId = await requireValidBranchForSchool(pool, schoolId, rawBranchId);

    const policyName = String(payload.policy_name || '').trim();
    if (!policyName) {
      throw createBadRequestError('Policy name is required.');
    }
    if (policyName.length > 150) {
      throw createBadRequestError('Policy name must be 150 characters or fewer.');
    }

    const memberType = String(payload.member_type || '').trim().toUpperCase();
    if (!VALID_POLICY_MEMBER_TYPES.includes(memberType)) {
      throw createBadRequestError('Member type must be STUDENT, TEACHER, or STAFF.');
    }

    let classId = null;
    if (memberType === 'STUDENT' && payload.class_id !== undefined && payload.class_id !== null && payload.class_id !== '') {
      const parsedClassId = Number(payload.class_id);
      if (typeof payload.class_id === 'boolean' || !Number.isInteger(parsedClassId) || parsedClassId <= 0) {
        throw createBadRequestError('Selected class is invalid.');
      }
      const [[validClass]] = await pool.query(
        `SELECT id FROM class_master
         WHERE id = ? AND school_id = ? AND (branch_id = ? OR branch_id IS NULL) AND status = 1
         LIMIT 1`,
        [parsedClassId, Number(schoolId), validBranchId]
      );
      if (!validClass) {
        throw createBadRequestError('Selected class is inactive or does not belong to this branch.');
      }
      classId = parsedClassId;
    }

    const [[dupName]] = await pool.query(
      `SELECT id FROM lib_member_policies
       WHERE school_id = ? AND branch_id = ? AND LOWER(TRIM(policy_name)) = LOWER(TRIM(?)) AND status != 4
       LIMIT 1`,
      [Number(schoolId), validBranchId, policyName]
    );
    if (dupName) {
      throw createBadRequestError(`A borrowing policy named "${policyName}" already exists in this branch.`);
    }

    const maxBooks = parseBoundedInt(payload.max_books_allowed, {
      fallback: 2,
      min: 1,
      max: 500,
      label: 'Max books allowed',
    });
    const loanDays = parseBoundedInt(payload.loan_duration_days ?? payload.max_loan_days, {
      fallback: 14,
      min: 1,
      max: 3650,
      label: 'Max loan days',
    });
    const maxRenewals = parseBoundedInt(payload.max_renewals, {
      fallback: 1,
      min: 0,
      max: 100,
      label: 'Max renewals',
    });
    const renewalDays = parseBoundedInt(payload.renewal_extension_days ?? payload.renewal_days, {
      fallback: maxRenewals > 0 ? 7 : 0,
      min: maxRenewals > 0 ? 1 : 0,
      max: 3650,
      label: 'Renewal extension days',
    });
    const finePerDay = parseBoundedDecimal(payload.fine_per_day, {
      fallback: 0,
      min: 0,
      label: 'Fine per day',
    });
    const graceDays = parseBoundedInt(payload.grace_period_days ?? payload.overdue_grace_days, {
      fallback: 0,
      min: 0,
      max: 365,
      label: 'Grace period days',
    });
    const maxFineCap = parseBoundedDecimal(payload.max_fine_cap ?? payload.max_fine_per_book, {
      nullable: true,
      min: 0,
      label: 'Max fine cap',
    });
    const maxReservations = parseBoundedInt(
      payload.max_active_reservations ?? payload.max_reservations,
      {
        fallback: 2,
        min: 0,
        max: 100,
        label: 'Max active reservations',
      }
    );
    const allowSelfRenewal =
      payload.allow_self_renewal === undefined
        ? 1
        : Number(payload.allow_self_renewal) === 1 ||
          payload.allow_self_renewal === true ||
          payload.allow_self_renewal === 'true'
        ? 1
        : 0;
    const statusVal = parseAllowedLibraryStatus(payload.status, 1);

    const [res] = await pool.query(
      `INSERT INTO lib_member_policies (
        school_id, branch_id, policy_name, member_type, class_id,
        max_books_allowed, loan_duration_days, max_renewals, renewal_extension_days,
        fine_per_day, grace_period_days, max_fine_cap, max_active_reservations, allow_self_renewal, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(schoolId),
        validBranchId,
        policyName,
        memberType,
        classId,
        maxBooks,
        loanDays,
        maxRenewals,
        renewalDays,
        finePerDay,
        graceDays,
        maxFineCap,
        maxReservations,
        allowSelfRenewal,
        statusVal,
      ]
    );
    return res.insertId;
  }

  static async updatePolicy(schoolId, id, payload = {}, scopedBranchId = null) {
    const parsedSchoolId = Number(schoolId);
    const parsedId = Number(id);

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const findParams = [parsedId, parsedSchoolId];
      let branchScopeSql = '';
      if (scopedBranchId) {
        branchScopeSql = ' AND branch_id = ?';
        findParams.push(Number(scopedBranchId));
      }

      const [[existing]] = await conn.query(
        `SELECT *
         FROM lib_member_policies
         WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}
         FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const policyName =
        payload.policy_name !== undefined
          ? String(payload.policy_name || '').trim()
          : String(existing.policy_name || '').trim();
      if (!policyName) {
        throw createBadRequestError('Policy name is required.');
      }
      if (policyName.length > 150) {
        throw createBadRequestError('Policy name must be 150 characters or fewer.');
      }

      const memberType =
        payload.member_type !== undefined
          ? String(payload.member_type || '').trim().toUpperCase()
          : String(existing.member_type || '').trim().toUpperCase();
      if (!VALID_POLICY_MEMBER_TYPES.includes(memberType)) {
        throw createBadRequestError('Member type must be STUDENT, TEACHER, or STAFF.');
      }

      let targetBranchId = Number(existing.branch_id);
      if (payload.branch_id !== undefined && payload.branch_id !== null && payload.branch_id !== '') {
        targetBranchId = await requireValidBranchForSchool(conn, parsedSchoolId, payload.branch_id);
      }

      const isBranchChanged = targetBranchId !== Number(existing.branch_id);
      const isTypeChanged = memberType !== String(existing.member_type || '').toUpperCase();
      if (isBranchChanged || isTypeChanged) {
        const [[assigned]] = await conn.query(
          `SELECT COUNT(*) AS cnt FROM lib_members WHERE policy_id = ? AND school_id = ? AND status != 4`,
          [parsedId, parsedSchoolId]
        );
        if (Number(assigned?.cnt || 0) > 0) {
          throw createBadRequestError(
            `Cannot change ${isBranchChanged ? 'campus branch' : 'member type'} while ${assigned.cnt} library member(s) are assigned to this policy.`
          );
        }
      }

      const [[dupName]] = await conn.query(
        `SELECT id FROM lib_member_policies
         WHERE school_id = ? AND branch_id = ? AND LOWER(TRIM(policy_name)) = LOWER(TRIM(?)) AND id != ? AND status != 4
         LIMIT 1`,
        [parsedSchoolId, targetBranchId, policyName, parsedId]
      );
      if (dupName) {
        throw createBadRequestError(`A borrowing policy named "${policyName}" already exists in this branch.`);
      }

      let classId = memberType === 'STUDENT' ? existing.class_id : null;
      if (payload.class_id !== undefined) {
        if (memberType !== 'STUDENT' || payload.class_id === null || payload.class_id === '') {
          classId = null;
        } else {
          const parsedClassId = Number(payload.class_id);
          if (typeof payload.class_id === 'boolean' || !Number.isInteger(parsedClassId) || parsedClassId <= 0) {
            throw createBadRequestError('Selected class is invalid.');
          }
          const [[validClass]] = await conn.query(
            `SELECT id FROM class_master
             WHERE id = ? AND school_id = ? AND (branch_id = ? OR branch_id IS NULL) AND status = 1
             LIMIT 1`,
            [parsedClassId, parsedSchoolId, targetBranchId]
          );
          if (!validClass) {
            throw createBadRequestError('Selected class is inactive or does not belong to this branch.');
          }
          classId = parsedClassId;
        }
      } else if (isBranchChanged && classId) {
        const [[validExistingClass]] = await conn.query(
          `SELECT id FROM class_master
           WHERE id = ? AND school_id = ? AND (branch_id = ? OR branch_id IS NULL) AND status = 1
           LIMIT 1`,
          [Number(classId), parsedSchoolId, targetBranchId]
        );
        if (!validExistingClass) {
          throw createBadRequestError(
            'Existing linked class does not belong to the target branch. Please select a valid class or clear it.'
          );
        }
      }

      const maxBooks =
        payload.max_books_allowed !== undefined
          ? parseBoundedInt(payload.max_books_allowed, {
              fallback: Number(existing.max_books_allowed),
              min: 1,
              max: 500,
              label: 'Max books allowed',
            })
          : Number(existing.max_books_allowed);

      const rawLoanDays =
        payload.loan_duration_days !== undefined ? payload.loan_duration_days : payload.max_loan_days;
      const loanDays =
        rawLoanDays !== undefined
          ? parseBoundedInt(rawLoanDays, {
              fallback: Number(existing.loan_duration_days),
              min: 1,
              max: 3650,
              label: 'Max loan days',
            })
          : Number(existing.loan_duration_days);

      const maxRenewals =
        payload.max_renewals !== undefined
          ? parseBoundedInt(payload.max_renewals, {
              fallback: Number(existing.max_renewals),
              min: 0,
              max: 100,
              label: 'Max renewals',
            })
          : Number(existing.max_renewals);

      const rawRenewalDays =
        payload.renewal_extension_days !== undefined ? payload.renewal_extension_days : payload.renewal_days;
      const renewalDays =
        rawRenewalDays !== undefined
          ? parseBoundedInt(rawRenewalDays, {
              fallback: Number(existing.renewal_extension_days),
              min: maxRenewals > 0 ? 1 : 0,
              max: 3650,
              label: 'Renewal extension days',
            })
          : Number(existing.renewal_extension_days);

      const finePerDay =
        payload.fine_per_day !== undefined
          ? parseBoundedDecimal(payload.fine_per_day, {
              fallback: Number(existing.fine_per_day || 0),
              min: 0,
              label: 'Fine per day',
            })
          : Number(existing.fine_per_day || 0);

      const rawGrace =
        payload.grace_period_days !== undefined ? payload.grace_period_days : payload.overdue_grace_days;
      const graceDays =
        rawGrace !== undefined
          ? parseBoundedInt(rawGrace, {
              fallback: Number(existing.grace_period_days || 0),
              min: 0,
              max: 365,
              label: 'Grace period days',
            })
          : Number(existing.grace_period_days || 0);

      const rawMaxFineCap =
        payload.max_fine_cap !== undefined ? payload.max_fine_cap : payload.max_fine_per_book;
      const maxFineCap =
        rawMaxFineCap !== undefined
          ? parseBoundedDecimal(rawMaxFineCap, {
              nullable: true,
              min: 0,
              label: 'Max fine cap',
            })
          : existing.max_fine_cap !== null
          ? Number(existing.max_fine_cap)
          : null;

      const rawMaxRes =
        payload.max_active_reservations !== undefined
          ? payload.max_active_reservations
          : payload.max_reservations;
      const maxReservations =
        rawMaxRes !== undefined
          ? parseBoundedInt(rawMaxRes, {
              fallback: Number(existing.max_active_reservations || 0),
              min: 0,
              max: 100,
              label: 'Max active reservations',
            })
          : Number(existing.max_active_reservations || 0);

      const allowSelfRenewal =
        payload.allow_self_renewal === undefined
          ? Number(existing.allow_self_renewal ?? 1)
          : Number(payload.allow_self_renewal) === 1 ||
            payload.allow_self_renewal === true ||
            payload.allow_self_renewal === 'true'
          ? 1
          : 0;
      const statusVal = parseAllowedLibraryStatus(payload.status, Number(existing.status || 1));

      const updParams = [
        targetBranchId,
        policyName,
        memberType,
        classId,
        maxBooks,
        loanDays,
        maxRenewals,
        renewalDays,
        finePerDay,
        graceDays,
        maxFineCap,
        maxReservations,
        allowSelfRenewal,
        statusVal,
        parsedId,
        parsedSchoolId,
      ];
      if (scopedBranchId) updParams.push(Number(scopedBranchId));

      const [res] = await conn.query(
        `UPDATE lib_member_policies
         SET branch_id = ?, policy_name = ?, member_type = ?, class_id = ?,
             max_books_allowed = ?, loan_duration_days = ?, max_renewals = ?, renewal_extension_days = ?,
             fine_per_day = ?, grace_period_days = ?, max_fine_cap = ?, max_active_reservations = ?,
             allow_self_renewal = ?, status = ?
         WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}`,
        updParams
      );
      await conn.commit();
      return res.affectedRows > 0;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async deletePolicy(schoolId, id, scopedBranchId = null) {
    const parsedSchoolId = Number(schoolId);
    const parsedId = Number(id);

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const findParams = [parsedId, parsedSchoolId];
      let branchScopeSql = '';
      if (scopedBranchId) {
        branchScopeSql = ' AND branch_id = ?';
        findParams.push(Number(scopedBranchId));
      }

      const [[existing]] = await conn.query(
        `SELECT id FROM lib_member_policies WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql} FOR UPDATE`,
        findParams
      );
      if (!existing) {
        await conn.rollback();
        return false;
      }

      const [members] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM lib_members WHERE policy_id = ? AND school_id = ? AND status != 4`,
        [parsedId, parsedSchoolId]
      );
      if (Number(members[0]?.cnt || 0) > 0) {
        throw createBadRequestError(
          `Cannot delete this policy while ${members[0].cnt} library member(s) are assigned to it.`
        );
      }

      const [res] = await conn.query(
        `UPDATE lib_member_policies SET status = 4 WHERE id = ? AND school_id = ? AND status != 4 ${branchScopeSql}`,
        findParams
      );
      await conn.commit();
      return res.affectedRows > 0;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Atomically reserves a contiguous range [startSeq, endSeq] of sequence numbers
   * using a dedicated single-row lock in lib_voucher_sequences (eliminates table-wide locks & races).
   */
  static async allocateSequenceRange(schoolId, seqKey, seqDate, count = 1, conn = null) {
    const parsedSchoolId = Number(schoolId);
    const safeCount = Math.max(1, Number.parseInt(count, 10) || 1);
    const cleanKey = String(seqKey || 'DEFAULT').slice(0, 60);
    const cleanDate = String(seqDate || getLocalDateCompact()).slice(0, 8);

    const runWithConn = async (db) => {
      await db.query(
        `INSERT INTO lib_voucher_sequences (school_id, seq_key, seq_date, last_seq)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE last_seq = last_seq + VALUES(last_seq)`,
        [parsedSchoolId, cleanKey, cleanDate, safeCount]
      );
      const [[row]] = await db.query(
        `SELECT last_seq FROM lib_voucher_sequences
         WHERE school_id = ? AND seq_key = ? AND seq_date = ? LIMIT 1`,
        [parsedSchoolId, cleanKey, cleanDate]
      );
      const endSeq = Number(row?.last_seq || safeCount);
      return { startSeq: endSeq - safeCount + 1, endSeq };
    };

    if (conn) {
      return await runWithConn(conn);
    }

    const ownConn = await pool.getConnection();
    try {
      await ownConn.beginTransaction();
      const range = await runWithConn(ownConn);
      await ownConn.commit();
      return range;
    } catch (err) {
      await ownConn.rollback();
      throw err;
    } finally {
      ownConn.release();
    }
  }

  static async generateVoucherNumber(
    schoolId,
    table,
    colName,
    prefixKey,
    defaultPrefix,
    conn = null,
    branchId = null
  ) {
    if (ALLOWED_VOUCHER_TARGETS[table] !== colName) {
      throw createBadRequestError('Unsupported voucher target table or column.');
    }
    const db = conn || pool;
    const settings = await LibrarySettingModel.getSettings(schoolId, branchId, db);
    const prefix = (settings && settings[prefixKey] ? String(settings[prefixKey]).trim() : defaultPrefix).toUpperCase();
    const dateStr = getLocalDateCompact();
    const seqKey = `${table}:${prefix}`;

    for (let attempt = 0; attempt < 20; attempt++) {
      const { endSeq } = await LibrarySettingModel.allocateSequenceRange(
        schoolId,
        seqKey,
        dateStr,
        1,
        db
      );
      const seq = String(endSeq).padStart(4, '0');
      const candidate = `${prefix}-${dateStr}-${seq}`;
      const [dup] = await db.query(
        `SELECT id FROM \`${table}\` WHERE school_id = ? AND \`${colName}\` = ? LIMIT 1`,
        [Number(schoolId), candidate]
      );
      if (dup.length === 0) {
        return candidate;
      }
    }

    const { endSeq } = await LibrarySettingModel.allocateSequenceRange(
      schoolId,
      seqKey,
      dateStr,
      1,
      db
    );
    return `${prefix}-${dateStr}-${String(endSeq).padStart(4, '0')}-${Date.now().toString().slice(-4)}`;
  }
}

module.exports = LibrarySettingModel;
