const { pool } = require('../config/db.config');

class LibraryCatalogModel {
  // =========================================================
  // 1. PHYSICAL LIBRARIES (lib_libraries)
  // =========================================================
  static async getLibraries(schoolId, branchId = null) {
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND (l.branch_id = ? OR l.branch_id IS NULL)';
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT l.*,
              l.building_floor AS location_details,
              COALESCE(
                l.librarian_role_type,
                CASE WHEN l.librarian_user_id IS NOT NULL OR NULLIF(l.librarian_user_ids, '') IS NOT NULL THEN 'STAFF' ELSE NULL END
              ) AS librarian_role_type,
              COALESCE(
                l.librarian_role_type,
                CASE WHEN l.librarian_user_id IS NOT NULL OR NULLIF(l.librarian_user_ids, '') IS NOT NULL THEN 'STAFF' ELSE NULL END
              ) AS member_role_type,
              COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR)) AS librarian_user_ids_csv,
              b.branch_name,
              CASE
                WHEN l.librarian_role_type = 'TEACHER' THEN (
                  SELECT GROUP_CONCAT(TRIM(CONCAT(COALESCE(tm.first_name, ''), ' ', COALESCE(tm.last_name, ''))) ORDER BY tm.first_name ASC SEPARATOR ', ')
                  FROM teacher_master tm
                  WHERE FIND_IN_SET(tm.id, COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR))) > 0
                )
                ELSE (
                  SELECT GROUP_CONCAT(TRIM(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) ORDER BY u.first_name ASC SEPARATOR ', ')
                  FROM user_master u
                  WHERE FIND_IN_SET(u.id, COALESCE(NULLIF(l.librarian_user_ids, ''), CAST(l.librarian_user_id AS CHAR))) > 0
                )
              END AS librarian_name,
              (SELECT COUNT(*) FROM lib_racks_shelves rs WHERE rs.library_id = l.id AND rs.school_id = l.school_id AND rs.status = 1) AS total_racks,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.library_id = l.id AND bc.school_id = l.school_id AND bc.status = 1) AS total_copies
       FROM lib_libraries l
       LEFT JOIN branch_master b ON l.branch_id = b.id
       WHERE l.school_id = ? AND l.status != 4 ${branchSql}
       ORDER BY l.is_default_library DESC, l.library_name ASC`,
      params
    );
    return rows.map((r) => ({
      ...r,
      librarian_user_ids: r.librarian_user_ids_csv
        ? String(r.librarian_user_ids_csv)
            .split(',')
            .map((idStr) => Number(idStr.trim()))
            .filter(Boolean)
        : [],
    }));
  }

  static async createLibrary(schoolId, data) {
    let branchId = data.branch_id ? Number(data.branch_id) : null;
    if (!branchId) {
      const [[bRow]] = await pool.query(
        `SELECT id FROM branch_master WHERE school_id = ? ORDER BY is_main_branch DESC, id ASC LIMIT 1`,
        [Number(schoolId)]
      );
      branchId = bRow?.id || 1;
    }

    const seatingCapacity =
      data.seating_capacity !== undefined && data.seating_capacity !== ''
        ? Math.max(0, parseInt(data.seating_capacity, 10) || 0)
        : 0;
    const isDefault =
      Number(data.is_default_library) === 1 ||
      data.is_default_library === true ||
      data.is_default_library === 'true'
        ? 1
        : 0;

    if (isDefault === 1) {
      await pool.query(
        `UPDATE lib_libraries
         SET is_default_library = 0
         WHERE school_id = ? AND branch_id = ? AND is_default_library = 1`,
        [Number(schoolId), branchId]
      );
    }

    const rawIds = Array.isArray(data.librarian_user_ids)
      ? data.librarian_user_ids
      : typeof data.librarian_user_ids === 'string' && data.librarian_user_ids.trim()
      ? data.librarian_user_ids.split(',')
      : data.librarian_user_id
      ? [data.librarian_user_id]
      : [];
    const cleanIds = [...new Set(rawIds.map((x) => Number(String(x).trim())).filter(Boolean))];

    const rawRoleType = String(data.librarian_role_type || data.member_role_type || '')
      .trim()
      .toUpperCase();
    const librarianRoleType =
      cleanIds.length > 0
        ? ['TEACHER', 'STAFF'].includes(rawRoleType)
          ? rawRoleType
          : 'STAFF'
        : ['TEACHER', 'STAFF'].includes(rawRoleType)
        ? rawRoleType
        : null;
    const librarianUserId = librarianRoleType && cleanIds.length > 0 ? cleanIds[0] : null;
    const librarianUserIdsCsv = librarianRoleType && cleanIds.length > 0 ? cleanIds.join(',') : null;

    const [result] = await pool.query(
      `INSERT INTO lib_libraries
        (school_id, branch_id, library_code, library_name, building_floor, librarian_role_type, librarian_user_id, librarian_user_ids, seating_capacity, is_default_library, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(schoolId),
        branchId,
        String(data.library_code || '').trim().toUpperCase(),
        String(data.library_name || '').trim(),
        data.building_floor || data.location_details || null,
        librarianRoleType,
        librarianUserId,
        librarianUserIdsCsv,
        seatingCapacity,
        isDefault,
        data.status !== undefined ? Number(data.status) : 1,
      ]
    );
    return result.insertId;
  }

  static async updateLibrary(schoolId, id, data) {
    const [[existing]] = await pool.query(
      `SELECT branch_id, seating_capacity, is_default_library, librarian_role_type
       FROM lib_libraries
       WHERE id = ? AND school_id = ? LIMIT 1`,
      [Number(id), Number(schoolId)]
    );

    const targetBranchId = data.branch_id
      ? Number(data.branch_id)
      : existing?.branch_id || null;

    const seatingCapacity =
      data.seating_capacity !== undefined && data.seating_capacity !== ''
        ? Math.max(0, parseInt(data.seating_capacity, 10) || 0)
        : Number(existing?.seating_capacity || 0);

    const isDefault =
      data.is_default_library !== undefined
        ? Number(data.is_default_library) === 1 ||
          data.is_default_library === true ||
          data.is_default_library === 'true'
          ? 1
          : 0
        : Number(existing?.is_default_library || 0);

    if (isDefault === 1 && targetBranchId) {
      await pool.query(
        `UPDATE lib_libraries
         SET is_default_library = 0
         WHERE school_id = ? AND branch_id = ? AND id != ?`,
        [Number(schoolId), targetBranchId, Number(id)]
      );
    }

    const rawIds = Array.isArray(data.librarian_user_ids)
      ? data.librarian_user_ids
      : typeof data.librarian_user_ids === 'string' && data.librarian_user_ids.trim()
      ? data.librarian_user_ids.split(',')
      : data.librarian_user_id
      ? [data.librarian_user_id]
      : [];
    const cleanIds = [...new Set(rawIds.map((x) => Number(String(x).trim())).filter(Boolean))];

    const rawRoleType = String(data.librarian_role_type ?? data.member_role_type ?? '')
      .trim()
      .toUpperCase();
    const librarianRoleType =
      cleanIds.length > 0
        ? ['TEACHER', 'STAFF'].includes(rawRoleType)
          ? rawRoleType
          : existing?.librarian_role_type || 'STAFF'
        : ['TEACHER', 'STAFF'].includes(rawRoleType)
        ? rawRoleType
        : null;
    const librarianUserId = librarianRoleType && cleanIds.length > 0 ? cleanIds[0] : null;
    const librarianUserIdsCsv = librarianRoleType && cleanIds.length > 0 ? cleanIds.join(',') : null;

    const [result] = await pool.query(
      `UPDATE lib_libraries
       SET branch_id = COALESCE(?, branch_id),
           library_code = ?,
           library_name = ?,
           building_floor = ?,
           librarian_role_type = ?,
           librarian_user_id = ?,
           librarian_user_ids = ?,
           seating_capacity = ?,
           is_default_library = ?,
           status = ?
       WHERE id = ? AND school_id = ?`,
      [
        data.branch_id ? Number(data.branch_id) : null,
        String(data.library_code || '').trim().toUpperCase(),
        String(data.library_name || '').trim(),
        data.building_floor || data.location_details || null,
        librarianRoleType,
        librarianUserId,
        librarianUserIdsCsv,
        seatingCapacity,
        isDefault,
        data.status !== undefined ? Number(data.status) : 1,
        Number(id),
        Number(schoolId),
      ]
    );
    return result.affectedRows > 0;
  }

  static async deleteLibrary(schoolId, id) {
    const [result] = await pool.query(
      `UPDATE lib_libraries SET status = 4 WHERE id = ? AND school_id = ?`,
      [Number(id), Number(schoolId)]
    );
    return result.affectedRows > 0;
  }

  // =========================================================
  // 2. RACKS & SHELVES (lib_racks_shelves)
  // =========================================================
  static async getRacksShelves(schoolId, { branchId = null, libraryId = null } = {}) {
    const params = [Number(schoolId)];
    let filterSql = '';
    if (branchId) {
      filterSql += ' AND (rs.branch_id = ? OR rs.branch_id IS NULL)';
      params.push(Number(branchId));
    }
    if (libraryId) {
      filterSql += ' AND rs.library_id = ?';
      params.push(Number(libraryId));
    }
    const [rows] = await pool.query(
      `SELECT rs.*,
              rs.shelf_label AS shelf_code,
              rs.capacity_books AS capacity,
              l.library_name, l.library_code,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.rack_shelf_id = rs.id AND bc.school_id = rs.school_id AND bc.status = 1) AS copies_stored
       FROM lib_racks_shelves rs
       INNER JOIN lib_libraries l ON rs.library_id = l.id
       WHERE rs.school_id = ? AND rs.status != 4 ${filterSql}
       ORDER BY l.library_name ASC, rs.rack_code ASC, rs.shelf_label ASC`,
      params
    );
    return rows;
  }

  static async createRackShelf(schoolId, data) {
    let branchId = data.branch_id ? Number(data.branch_id) : null;
    if (!branchId && data.library_id) {
      const [[lib]] = await pool.query(
        `SELECT branch_id FROM lib_libraries WHERE id = ? AND school_id = ? LIMIT 1`,
        [Number(data.library_id), Number(schoolId)]
      );
      branchId = lib?.branch_id || 1;
    }
    const [result] = await pool.query(
      `INSERT INTO lib_racks_shelves
        (school_id, branch_id, library_id, rack_code, shelf_label, ddc_range_start, ddc_range_end, capacity_books, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(schoolId),
        branchId || 1,
        Number(data.library_id),
        String(data.rack_code || '').trim().toUpperCase(),
        String(data.shelf_label || data.shelf_code || '').trim().toUpperCase(),
        data.ddc_range_start || null,
        data.ddc_range_end || null,
        data.capacity_books ?? data.capacity ? Number(data.capacity_books ?? data.capacity) : 100,
        data.status !== undefined ? Number(data.status) : 1,
      ]
    );
    return result.insertId;
  }

  static async updateRackShelf(schoolId, id, data) {
    const [result] = await pool.query(
      `UPDATE lib_racks_shelves
       SET library_id = ?,
           rack_code = ?,
           shelf_label = ?,
           capacity_books = ?,
           status = ?
       WHERE id = ? AND school_id = ?`,
      [
        Number(data.library_id),
        String(data.rack_code || '').trim().toUpperCase(),
        String(data.shelf_label || data.shelf_code || '').trim().toUpperCase(),
        data.capacity_books ?? data.capacity ? Number(data.capacity_books ?? data.capacity) : 100,
        data.status !== undefined ? Number(data.status) : 1,
        Number(id),
        Number(schoolId),
      ]
    );
    return result.affectedRows > 0;
  }

  static async deleteRackShelf(schoolId, id) {
    const [result] = await pool.query(
      `UPDATE lib_racks_shelves SET status = 4 WHERE id = ? AND school_id = ?`,
      [Number(id), Number(schoolId)]
    );
    return result.affectedRows > 0;
  }

  // =========================================================
  // 3. CATEGORIES (lib_categories)
  // =========================================================
  static async getCategories(schoolId, branchId = null) {
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND (c.branch_id = ? OR c.branch_id IS NULL)';
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT c.*,
              c.ddc_prefix AS ddc_code,
              p.category_name AS parent_category_name,
              (SELECT COUNT(*) FROM lib_books bk WHERE bk.category_id = c.id AND bk.school_id = c.school_id AND bk.status = 1) AS total_books
       FROM lib_categories c
       LEFT JOIN lib_categories p ON c.parent_id = p.id
       WHERE c.school_id = ? AND c.status != 4 ${branchSql}
       ORDER BY c.category_name ASC`,
      params
    );
    return rows;
  }

  static async createCategory(schoolId, data) {
    const [result] = await pool.query(
      `INSERT INTO lib_categories
        (school_id, branch_id, parent_id, category_code, category_name, ddc_prefix, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(schoolId),
        data.branch_id ? Number(data.branch_id) : null,
        data.parent_id ? Number(data.parent_id) : null,
        String(data.category_code || '').trim().toUpperCase(),
        String(data.category_name || '').trim(),
        data.ddc_prefix || data.ddc_code ? String(data.ddc_prefix || data.ddc_code).trim() : null,
        data.status !== undefined ? Number(data.status) : 1,
      ]
    );
    return result.insertId;
  }

  static async updateCategory(schoolId, id, data) {
    const [result] = await pool.query(
      `UPDATE lib_categories
       SET branch_id = ?,
           parent_id = ?,
           category_code = ?,
           category_name = ?,
           ddc_prefix = ?,
           status = ?
       WHERE id = ? AND school_id = ?`,
      [
        data.branch_id ? Number(data.branch_id) : null,
        data.parent_id ? Number(data.parent_id) : null,
        String(data.category_code || '').trim().toUpperCase(),
        String(data.category_name || '').trim(),
        data.ddc_prefix || data.ddc_code ? String(data.ddc_prefix || data.ddc_code).trim() : null,
        data.status !== undefined ? Number(data.status) : 1,
        Number(id),
        Number(schoolId),
      ]
    );
    return result.affectedRows > 0;
  }

  static async deleteCategory(schoolId, id) {
    const [result] = await pool.query(
      `UPDATE lib_categories SET status = 4 WHERE id = ? AND school_id = ?`,
      [Number(id), Number(schoolId)]
    );
    return result.affectedRows > 0;
  }

  // =========================================================
  // 4. AUTHORS, PUBLISHERS & TAGS
  // =========================================================
  static async getAuthors(schoolId) {
    const [rows] = await pool.query(
      `SELECT a.*,
              co.id AS country_id,
              COALESCE(co.name, a.nationality) AS country_name,
              (SELECT COUNT(*) FROM lib_book_authors ba WHERE ba.author_id = a.id AND ba.school_id = a.school_id) AS books_count
       FROM lib_authors a
       LEFT JOIN countries co ON a.nationality = CAST(co.id AS CHAR) OR a.nationality = co.id
       WHERE a.school_id = ? AND a.status != 4
       ORDER BY a.author_name ASC`,
      [Number(schoolId)]
    );
    return rows;
  }

  static async createAuthor(schoolId, data) {
    const rawCountryId = data.country_id ?? data.nationality;
    const countryIdVal =
      rawCountryId !== undefined && rawCountryId !== null && String(rawCountryId).trim() !== ''
        ? String(rawCountryId).trim()
        : null;

    const [result] = await pool.query(
      `INSERT INTO lib_authors (school_id, branch_id, author_name, nationality, status)
       VALUES (?, ?, ?, ?, ?)`,
      [
        Number(schoolId),
        data.branch_id ? Number(data.branch_id) : null,
        String(data.author_name || '').trim(),
        countryIdVal,
        data.status !== undefined ? Number(data.status) : 1,
      ]
    );
    return result.insertId;
  }

  static async updateAuthor(schoolId, id, data) {
    const rawCountryId = data.country_id ?? data.nationality;
    const countryIdVal =
      rawCountryId !== undefined && rawCountryId !== null && String(rawCountryId).trim() !== ''
        ? String(rawCountryId).trim()
        : null;

    const [result] = await pool.query(
      `UPDATE lib_authors
       SET author_name = ?, nationality = ?, status = ?
       WHERE id = ? AND school_id = ?`,
      [
        String(data.author_name || '').trim(),
        countryIdVal,
        data.status !== undefined ? Number(data.status) : 1,
        Number(id),
        Number(schoolId),
      ]
    );
    return result.affectedRows > 0;
  }

  static async deleteAuthor(schoolId, id) {
    const [result] = await pool.query(
      `UPDATE lib_authors SET status = 4 WHERE id = ? AND school_id = ?`,
      [Number(id), Number(schoolId)]
    );
    return result.affectedRows > 0;
  }

  static async getPublishers(schoolId) {
    const [rows] = await pool.query(
      `SELECT p.*,
              ct.id AS city_id,
              COALESCE(ct.name, p.city) AS city_name,
              (SELECT COUNT(*) FROM lib_books bk WHERE bk.publisher_id = p.id AND bk.school_id = p.school_id AND bk.status = 1) AS books_count
       FROM lib_publishers p
       LEFT JOIN cities ct ON p.city = CAST(ct.id AS CHAR) OR p.city = ct.id
       WHERE p.school_id = ? AND p.status != 4
       ORDER BY p.publisher_name ASC`,
      [Number(schoolId)]
    );
    return rows;
  }

  static async createPublisher(schoolId, data) {
    const rawCityId = data.city_id ?? data.city ?? data.address;
    const cityIdVal =
      rawCityId !== undefined && rawCityId !== null && String(rawCityId).trim() !== ''
        ? String(rawCityId).trim()
        : null;

    const [result] = await pool.query(
      `INSERT INTO lib_publishers (school_id, branch_id, publisher_name, city, website, contact_email, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(schoolId),
        data.branch_id ? Number(data.branch_id) : null,
        String(data.publisher_name || '').trim(),
        cityIdVal,
        data.website ? String(data.website).trim() : null,
        data.contact_email ? String(data.contact_email).trim() : null,
        data.status !== undefined ? Number(data.status) : 1,
      ]
    );
    return result.insertId;
  }

  static async updatePublisher(schoolId, id, data) {
    const rawCityId = data.city_id ?? data.city ?? data.address;
    const cityIdVal =
      rawCityId !== undefined && rawCityId !== null && String(rawCityId).trim() !== ''
        ? String(rawCityId).trim()
        : null;

    const [result] = await pool.query(
      `UPDATE lib_publishers
       SET publisher_name = ?, city = ?, website = ?, contact_email = ?, status = ?
       WHERE id = ? AND school_id = ?`,
      [
        String(data.publisher_name || '').trim(),
        cityIdVal,
        data.website ? String(data.website).trim() : null,
        data.contact_email ? String(data.contact_email).trim() : null,
        data.status !== undefined ? Number(data.status) : 1,
        Number(id),
        Number(schoolId),
      ]
    );
    return result.affectedRows > 0;
  }

  static async deletePublisher(schoolId, id) {
    const [result] = await pool.query(
      `UPDATE lib_publishers SET status = 4 WHERE id = ? AND school_id = ?`,
      [Number(id), Number(schoolId)]
    );
    return result.affectedRows > 0;
  }

  static async getTags(schoolId) {
    const [rows] = await pool.query(
      `SELECT t.* FROM lib_tags t WHERE t.school_id = ? ORDER BY t.tag_name ASC`,
      [Number(schoolId)]
    );
    return rows;
  }

  static async createTag(schoolId, data) {
    const [result] = await pool.query(
      `INSERT INTO lib_tags (school_id, tag_name) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE tag_name = VALUES(tag_name)`,
      [Number(schoolId), String(data.tag_name || '').trim()]
    );
    return result.insertId;
  }

  // =========================================================
  // 5. BIBLIOGRAPHIC CATALOG (lib_books + M:N authors/tags)
  // =========================================================
  static async getBooks(schoolId, { branchId = null, categoryId = null, classId = null, subjectId = null, resourceType = null, search = null } = {}) {
    const params = [Number(schoolId)];
    let filterSql = '';
    if (branchId) {
      filterSql += ' AND (bk.branch_id = ? OR bk.branch_id IS NULL)';
      params.push(Number(branchId));
    }
    if (categoryId) {
      filterSql += ' AND bk.category_id = ?';
      params.push(Number(categoryId));
    }
    if (classId) {
      filterSql += ' AND bk.class_id = ?';
      params.push(Number(classId));
    }
    if (subjectId) {
      filterSql += ' AND bk.subject_id = ?';
      params.push(Number(subjectId));
    }
    if (resourceType) {
      filterSql += ' AND bk.resource_type = ?';
      params.push(String(resourceType));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      filterSql += ` AND (bk.title LIKE ? OR bk.subtitle LIKE ? OR bk.isbn_13 LIKE ? OR bk.isbn_10 LIKE ? OR bk.ddc_call_number LIKE ?
                          OR EXISTS (SELECT 1 FROM lib_book_authors ba2 INNER JOIN lib_authors a2 ON ba2.author_id = a2.id WHERE ba2.book_id = bk.id AND a2.author_name LIKE ?))`;
      params.push(q, q, q, q, q, q);
    }

    const [rows] = await pool.query(
      `SELECT bk.*,
              bk.ddc_call_number AS ddc_classification,
              bk.replacement_price AS default_price,
              (bk.resource_type = 'REFERENCE_ONLY') AS is_reference_only,
              c.category_name, c.category_code,
              p.publisher_name,
              cm.class_name,
              sm.subject_name,
              (SELECT GROUP_CONCAT(a.author_name ORDER BY a.author_name ASC SEPARATOR ', ')
               FROM lib_book_authors ba
               INNER JOIN lib_authors a ON ba.author_id = a.id
               WHERE ba.book_id = bk.id AND ba.school_id = bk.school_id) AS authors_list,
              (SELECT GROUP_CONCAT(ba.author_id SEPARATOR ',')
               FROM lib_book_authors ba
               WHERE ba.book_id = bk.id AND ba.school_id = bk.school_id) AS author_ids_csv,
              (SELECT GROUP_CONCAT(t.tag_name ORDER BY t.tag_name ASC SEPARATOR ', ')
               FROM lib_book_tags bt
               INNER JOIN lib_tags t ON bt.tag_id = t.id
               WHERE bt.book_id = bk.id AND bt.school_id = bk.school_id) AS tags_list,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.book_id = bk.id AND bc.school_id = bk.school_id AND bc.status = 1) AS total_copies,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.book_id = bk.id AND bc.school_id = bk.school_id AND bc.status = 1 AND bc.availability_status = 'AVAILABLE') AS available_copies,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.book_id = bk.id AND bc.school_id = bk.school_id AND bc.status = 1 AND bc.availability_status = 'ISSUED') AS issued_copies,
              (SELECT COUNT(*) FROM lib_book_copies bc WHERE bc.book_id = bk.id AND bc.school_id = bk.school_id AND bc.status = 1 AND bc.availability_status = 'RESERVED_HOLD') AS reserved_copies
       FROM lib_books bk
       INNER JOIN lib_categories c ON bk.category_id = c.id
       LEFT JOIN lib_publishers p ON bk.publisher_id = p.id
       LEFT JOIN class_master cm ON bk.class_id = cm.id
       LEFT JOIN subject_master sm ON bk.subject_id = sm.id
       WHERE bk.school_id = ? AND bk.status != 4 ${filterSql}
       ORDER BY bk.title ASC`,
      params
    );
    return rows.map((r) => ({
      ...r,
      author_ids: r.author_ids_csv ? r.author_ids_csv.split(',').map(Number) : [],
    }));
  }

  static async createBook(schoolId, data) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const validTypes = ['PHYSICAL_BOOK', 'REFERENCE_ONLY', 'PERIODICAL', 'EBOOK_DIGITAL'];
      let resType = data.resource_type;
      if (data.is_reference_only) resType = 'REFERENCE_ONLY';
      if (!validTypes.includes(resType)) resType = 'PHYSICAL_BOOK';

      const [result] = await conn.query(
        `INSERT INTO lib_books
          (school_id, branch_id, category_id, publisher_id, class_id, subject_id,
           title, subtitle, isbn_10, isbn_13, edition, publication_year, language,
           pages, resource_type, ddc_call_number, replacement_price,
           cover_image_path, ebook_file_path, description, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          Number(schoolId),
          data.branch_id ? Number(data.branch_id) : null,
          Number(data.category_id),
          data.publisher_id ? Number(data.publisher_id) : null,
          data.class_id ? Number(data.class_id) : null,
          data.subject_id ? Number(data.subject_id) : null,
          String(data.title || '').trim(),
          data.subtitle || null,
          data.isbn_10 || null,
          data.isbn_13 || null,
          data.edition || null,
          data.publication_year ? Number(data.publication_year) : null,
          data.language ? String(data.language).trim() : 'English',
          data.pages ? Number(data.pages) : null,
          resType,
          data.ddc_call_number || data.ddc_classification || null,
          data.replacement_price ?? data.default_price ? Number(data.replacement_price ?? data.default_price) : 0,
          data.cover_image_path || data.cover_image_url || null,
          data.ebook_file_path || data.ebook_url || null,
          data.description || null,
          data.status !== undefined ? Number(data.status) : 1,
        ]
      );
      const bookId = result.insertId;

      if (Array.isArray(data.author_ids) && data.author_ids.length > 0) {
        const cleanAuthorIds = [...new Set(data.author_ids.map(Number).filter(Boolean))];
        for (let i = 0; i < cleanAuthorIds.length; i++) {
          await conn.query(
            `INSERT INTO lib_book_authors (school_id, book_id, author_id, author_role)
             VALUES (?, ?, ?, ?)`,
            [Number(schoolId), bookId, cleanAuthorIds[i], i === 0 ? 'PRIMARY' : 'CO_AUTHOR']
          );
        }
      }

      if (Array.isArray(data.tag_ids) && data.tag_ids.length > 0) {
        const cleanTagIds = [...new Set(data.tag_ids.map(Number).filter(Boolean))];
        for (const tagId of cleanTagIds) {
          await conn.query(
            `INSERT INTO lib_book_tags (school_id, book_id, tag_id) VALUES (?, ?, ?)`,
            [Number(schoolId), bookId, tagId]
          );
        }
      }

      await conn.commit();
      return bookId;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async updateBook(schoolId, id, data) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const validTypes = ['PHYSICAL_BOOK', 'REFERENCE_ONLY', 'PERIODICAL', 'EBOOK_DIGITAL'];
      let resType = data.resource_type;
      if (data.is_reference_only) resType = 'REFERENCE_ONLY';
      if (!validTypes.includes(resType)) resType = 'PHYSICAL_BOOK';

      await conn.query(
        `UPDATE lib_books
         SET branch_id = ?,
             category_id = ?,
             publisher_id = ?,
             class_id = ?,
             subject_id = ?,
             title = ?,
             subtitle = ?,
             isbn_10 = ?,
             isbn_13 = ?,
             edition = ?,
             publication_year = ?,
             language = ?,
             pages = ?,
             resource_type = ?,
             ddc_call_number = ?,
             replacement_price = ?,
             cover_image_path = ?,
             ebook_file_path = ?,
             description = ?,
             status = ?
         WHERE id = ? AND school_id = ?`,
        [
          data.branch_id ? Number(data.branch_id) : null,
          Number(data.category_id),
          data.publisher_id ? Number(data.publisher_id) : null,
          data.class_id ? Number(data.class_id) : null,
          data.subject_id ? Number(data.subject_id) : null,
          String(data.title || '').trim(),
          data.subtitle || null,
          data.isbn_10 || null,
          data.isbn_13 || null,
          data.edition || null,
          data.publication_year ? Number(data.publication_year) : null,
          data.language ? String(data.language).trim() : 'English',
          data.pages ? Number(data.pages) : null,
          resType,
          data.ddc_call_number || data.ddc_classification || null,
          data.replacement_price ?? data.default_price ? Number(data.replacement_price ?? data.default_price) : 0,
          data.cover_image_path || data.cover_image_url || null,
          data.ebook_file_path || data.ebook_url || null,
          data.description || null,
          data.status !== undefined ? Number(data.status) : 1,
          Number(id),
          Number(schoolId),
        ]
      );

      if (Array.isArray(data.author_ids)) {
        await conn.query(
          `DELETE FROM lib_book_authors WHERE school_id = ? AND book_id = ?`,
          [Number(schoolId), Number(id)]
        );
        const cleanAuthorIds = [...new Set(data.author_ids.map(Number).filter(Boolean))];
        for (let i = 0; i < cleanAuthorIds.length; i++) {
          await conn.query(
            `INSERT INTO lib_book_authors (school_id, book_id, author_id, author_role)
             VALUES (?, ?, ?, ?)`,
            [Number(schoolId), Number(id), cleanAuthorIds[i], i === 0 ? 'PRIMARY' : 'CO_AUTHOR']
          );
        }
      }

      if (Array.isArray(data.tag_ids)) {
        await conn.query(
          `DELETE FROM lib_book_tags WHERE school_id = ? AND book_id = ?`,
          [Number(schoolId), Number(id)]
        );
        const cleanTagIds = [...new Set(data.tag_ids.map(Number).filter(Boolean))];
        for (const tagId of cleanTagIds) {
          await conn.query(
            `INSERT INTO lib_book_tags (school_id, book_id, tag_id) VALUES (?, ?, ?)`,
            [Number(schoolId), Number(id), tagId]
          );
        }
      }

      await conn.commit();
      return true;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async deleteBook(schoolId, id) {
    const [result] = await pool.query(
      `UPDATE lib_books SET status = 4 WHERE id = ? AND school_id = ?`,
      [Number(id), Number(schoolId)]
    );
    return result.affectedRows > 0;
  }

  // =========================================================
  // 6. PHYSICAL COPIES / ACCESSION REGISTER (lib_book_copies)
  // =========================================================
  static async getBookCopies(schoolId, { branchId = null, libraryId = null, bookId = null, availabilityStatus = null, search = null } = {}) {
    const params = [Number(schoolId)];
    let filterSql = '';
    if (branchId) {
      filterSql += ' AND (bc.branch_id = ? OR bc.branch_id IS NULL)';
      params.push(Number(branchId));
    }
    if (libraryId) {
      filterSql += ' AND bc.library_id = ?';
      params.push(Number(libraryId));
    }
    if (bookId) {
      filterSql += ' AND bc.book_id = ?';
      params.push(Number(bookId));
    }
    if (availabilityStatus) {
      filterSql += ' AND bc.availability_status = ?';
      params.push(String(availabilityStatus));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      filterSql += ' AND (bc.accession_no LIKE ? OR bc.barcode_code LIKE ? OR bk.title LIKE ? OR bk.isbn_13 LIKE ?)';
      params.push(q, q, q, q);
    }

    const [rows] = await pool.query(
      `SELECT bc.*,
              bc.purchase_price AS cost_price,
              bc.is_reference_only AS is_reference_copy,
              bk.title AS book_title, bk.isbn_13, bk.resource_type,
              c.category_name,
              l.library_name, l.library_code,
              rs.rack_code, rs.shelf_label AS shelf_code
       FROM lib_book_copies bc
       INNER JOIN lib_books bk ON bc.book_id = bk.id
       INNER JOIN lib_categories c ON bk.category_id = c.id
       INNER JOIN lib_libraries l ON bc.library_id = l.id
       LEFT JOIN lib_racks_shelves rs ON bc.rack_shelf_id = rs.id
       WHERE bc.school_id = ? AND bc.status != 4 ${filterSql}
       ORDER BY bc.id DESC`,
      params
    );
    return rows;
  }

  static async createBookCopy(schoolId, data) {
    const LibrarySettingModel = require('./librarySetting.model');
    const LibraryCirculationModel = require('./libraryCirculation.model');
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      let accessionNo = data.accession_no ? String(data.accession_no).trim().toUpperCase() : '';
      if (!accessionNo) {
        accessionNo = await LibrarySettingModel.generateVoucherNumber(
          schoolId,
          'lib_book_copies',
          'accession_no',
          'accession_prefix',
          'ACC',
          conn
        );
      }
      const barcodeCode = data.barcode_code
        ? String(data.barcode_code).trim().toUpperCase()
        : `BC-${accessionNo}`;

      let branchId = data.branch_id ? Number(data.branch_id) : null;
      if (!branchId && data.library_id) {
        const [[lib]] = await conn.query(
          `SELECT branch_id FROM lib_libraries WHERE id = ? AND school_id = ? LIMIT 1`,
          [Number(data.library_id), Number(schoolId)]
        );
        branchId = lib?.branch_id || 1;
      }

      const availabilityStatus = data.availability_status || 'AVAILABLE';
      const isReferenceOnly = data.is_reference_only ?? data.is_reference_copy ? 1 : 0;
      const copyStatus = data.status !== undefined ? Number(data.status) : 1;

      const [result] = await conn.query(
        `INSERT INTO lib_book_copies
          (school_id, branch_id, library_id, book_id, rack_shelf_id, acquisition_item_id,
           accession_no, barcode_code, rfid_epc, copy_condition, availability_status,
           is_reference_only, purchase_price, acquired_date, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          Number(schoolId),
          branchId || 1,
          Number(data.library_id),
          Number(data.book_id),
          data.rack_shelf_id ? Number(data.rack_shelf_id) : null,
          data.acquisition_item_id ? Number(data.acquisition_item_id) : null,
          accessionNo,
          barcodeCode,
          data.rfid_epc || null,
          data.copy_condition || 'NEW',
          availabilityStatus,
          isReferenceOnly,
          data.purchase_price ?? data.cost_price ? Number(data.purchase_price ?? data.cost_price) : 0,
          data.acquired_date || data.accession_date || new Date().toISOString().slice(0, 10),
          copyStatus,
        ]
      );

      const copyId = result.insertId;
      let allocatedReservation = null;

      if (copyStatus === 1 && availabilityStatus === 'AVAILABLE' && isReferenceOnly === 0) {
        const alloc = await LibraryCirculationModel.allocateCopyToNextQueuedReservation(
          conn,
          schoolId,
          {
            id: copyId,
            book_id: Number(data.book_id),
            library_id: Number(data.library_id),
            branch_id: branchId || 1,
            accession_no: accessionNo,
            availability_status: 'AVAILABLE',
            is_reference_only: 0,
          }
        );
        if (alloc.allocated) {
          allocatedReservation = alloc;
        }
      }

      await conn.commit();
      return {
        id: copyId,
        accession_no: accessionNo,
        availability_status: allocatedReservation ? 'RESERVED_HOLD' : availabilityStatus,
        allocated_reservation: allocatedReservation,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async updateBookCopy(schoolId, id, data) {
    const LibraryCirculationModel = require('./libraryCirculation.model');
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [[existing]] = await conn.query(
        `SELECT id, book_id, library_id, branch_id, accession_no, availability_status
         FROM lib_book_copies
         WHERE id = ? AND school_id = ? FOR UPDATE`,
        [Number(id), Number(schoolId)]
      );
      if (!existing) {
        await conn.rollback();
        return { updated: false, allocated_reservation: null };
      }

      const nextLibraryId = Number(data.library_id || existing.library_id);
      const nextAvailability = data.availability_status || 'AVAILABLE';
      const nextIsRef = data.is_reference_only ?? data.is_reference_copy ? 1 : 0;
      const nextStatus = data.status !== undefined ? Number(data.status) : 1;

      const [result] = await conn.query(
        `UPDATE lib_book_copies
         SET library_id = ?,
             rack_shelf_id = ?,
             rfid_epc = ?,
             copy_condition = ?,
             availability_status = ?,
             is_reference_only = ?,
             purchase_price = ?,
             status = ?
         WHERE id = ? AND school_id = ?`,
        [
          nextLibraryId,
          data.rack_shelf_id ? Number(data.rack_shelf_id) : null,
          data.rfid_epc || null,
          data.copy_condition || 'GOOD',
          nextAvailability,
          nextIsRef,
          data.purchase_price ?? data.cost_price ? Number(data.purchase_price ?? data.cost_price) : 0,
          nextStatus,
          Number(id),
          Number(schoolId),
        ]
      );

      let allocatedReservation = null;
      if (
        result.affectedRows > 0 &&
        nextStatus === 1 &&
        nextAvailability === 'AVAILABLE' &&
        nextIsRef === 0
      ) {
        const alloc = await LibraryCirculationModel.allocateCopyToNextQueuedReservation(
          conn,
          schoolId,
          {
            id: existing.id,
            book_id: existing.book_id,
            library_id: nextLibraryId,
            branch_id: data.branch_id ? Number(data.branch_id) : existing.branch_id,
            accession_no: existing.accession_no,
            availability_status: 'AVAILABLE',
            is_reference_only: 0,
          }
        );
        if (alloc.allocated) {
          allocatedReservation = alloc;
        }
      }

      await conn.commit();
      return {
        updated: result.affectedRows > 0,
        allocated_reservation: allocatedReservation,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  static async deleteBookCopy(schoolId, id) {
    const [result] = await pool.query(
      `UPDATE lib_book_copies SET status = 4 WHERE id = ? AND school_id = ? AND availability_status != 'ISSUED'`,
      [Number(id), Number(schoolId)]
    );
    return result.affectedRows > 0;
  }
}

module.exports = LibraryCatalogModel;
