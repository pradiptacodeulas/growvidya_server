const { pool } = require('../config/db.config');
const LibrarySettingModel = require('./librarySetting.model');

class LibraryAcquisitionModel {
  // =========================================================
  // 1. VENDORS & DONORS (lib_vendors)
  // =========================================================
  static async getVendors(schoolId, branchId = null) {
    const params = [Number(schoolId)];
    let branchSql = '';
    if (branchId) {
      branchSql = ' AND (v.branch_id = ? OR v.branch_id IS NULL)';
      params.push(Number(branchId));
    }
    const [rows] = await pool.query(
      `SELECT v.*,
              v.gst_no AS gst_tax_no,
              (SELECT COUNT(*) FROM lib_acquisitions a WHERE a.vendor_id = v.id AND a.school_id = v.school_id) AS acquisitions_count
       FROM lib_vendors v
       WHERE v.school_id = ? AND v.status != 4 ${branchSql}
       ORDER BY v.vendor_name ASC`,
      params
    );
    return rows;
  }

  static async createVendor(schoolId, data) {
    const [result] = await pool.query(
      `INSERT INTO lib_vendors
        (school_id, branch_id, vendor_code, vendor_name, contact_person, phone, email, gst_no, address, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(schoolId),
        data.branch_id ? Number(data.branch_id) : null,
        String(data.vendor_code || '').trim().toUpperCase(),
        String(data.vendor_name || '').trim(),
        data.contact_person || null,
        data.phone || null,
        data.email || null,
        data.gst_no || data.gst_tax_no || null,
        data.address || null,
        data.status !== undefined ? Number(data.status) : 1,
      ]
    );
    return result.insertId;
  }

  static async updateVendor(schoolId, id, data) {
    const [result] = await pool.query(
      `UPDATE lib_vendors
       SET branch_id = ?,
           vendor_code = ?,
           vendor_name = ?,
           contact_person = ?,
           phone = ?,
           email = ?,
           gst_no = ?,
           address = ?,
           status = ?
       WHERE id = ? AND school_id = ?`,
      [
        data.branch_id ? Number(data.branch_id) : null,
        String(data.vendor_code || '').trim().toUpperCase(),
        String(data.vendor_name || '').trim(),
        data.contact_person || null,
        data.phone || null,
        data.email || null,
        data.gst_no || data.gst_tax_no || null,
        data.address || null,
        data.status !== undefined ? Number(data.status) : 1,
        Number(id),
        Number(schoolId),
      ]
    );
    return result.affectedRows > 0;
  }

  static async deleteVendor(schoolId, id) {
    const [result] = await pool.query(
      `UPDATE lib_vendors SET status = 4 WHERE id = ? AND school_id = ?`,
      [Number(id), Number(schoolId)]
    );
    return result.affectedRows > 0;
  }

  // =========================================================
  // 2. ACQUISITIONS & AUTO-ACCESSIONING (lib_acquisitions)
  // =========================================================
  static async getAcquisitions(schoolId, { branchId = null, libraryId = null } = {}) {
    const params = [Number(schoolId)];
    let filterSql = '';
    if (branchId) {
      filterSql += ' AND a.branch_id = ?';
      params.push(Number(branchId));
    }
    if (libraryId) {
      filterSql += ' AND a.library_id = ?';
      params.push(Number(libraryId));
    }

    const [acqs] = await pool.query(
      `SELECT a.*,
              a.acq_number AS accession_batch_no,
              a.acq_type AS acquisition_type,
              l.library_name, l.library_code,
              v.vendor_name,
              CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, '')) AS received_by_name,
              (SELECT COUNT(*)
               FROM lib_book_copies bc
               INNER JOIN lib_acquisition_items ai2 ON bc.acquisition_item_id = ai2.id
               WHERE ai2.acquisition_id = a.id AND bc.school_id = a.school_id) AS generated_copies_count
       FROM lib_acquisitions a
       INNER JOIN lib_libraries l ON a.library_id = l.id
       LEFT JOIN lib_vendors v ON a.vendor_id = v.id
       LEFT JOIN user_master u ON a.created_by = u.id
       WHERE a.school_id = ? AND a.status != 4 ${filterSql}
       ORDER BY a.id DESC`,
      params
    );

    if (acqs.length === 0) return [];

    const acqIds = acqs.map((r) => r.id);
    const [items] = await pool.query(
      `SELECT ai.*, bk.title AS book_title, bk.isbn_13
       FROM lib_acquisition_items ai
       INNER JOIN lib_books bk ON ai.book_id = bk.id
       WHERE ai.school_id = ? AND ai.acquisition_id IN (?)`,
      [Number(schoolId), acqIds]
    );

    const itemMap = {};
    for (const item of items) {
      if (!itemMap[item.acquisition_id]) itemMap[item.acquisition_id] = [];
      itemMap[item.acquisition_id].push(item);
    }

    return acqs.map((a) => ({
      ...a,
      items: itemMap[a.id] || [],
    }));
  }

  static async createAcquisition(schoolId, data) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const settings = await LibrarySettingModel.getSettings(schoolId, conn);
      const batchNo = data.acq_number || data.accession_batch_no
        ? String(data.acq_number || data.accession_batch_no).trim().toUpperCase()
        : await LibrarySettingModel.generateVoucherNumber(
            schoolId,
            'lib_acquisitions',
            'acq_number',
            'acq_prefix',
            'ACQ',
            conn
          );

      const items = Array.isArray(data.items) ? data.items : [];
      if (items.length === 0) {
        const err = new Error('At least one book item is required for an acquisition.');
        err.statusCode = 400;
        throw err;
      }

      let totalAmount = 0;
      for (const item of items) {
        const qty = Number(item.received_qty ?? item.ordered_qty ?? 1);
        const price = Number(item.unit_price || 0);
        const disc = Number(item.discount_pct || 0);
        const net = qty * price * (1 - disc / 100);
        totalAmount += net;
      }

      const acqStatus = data.acq_status || 'RECEIVED';
      const acqDate = data.order_date || data.acquisition_date || new Date().toISOString().slice(0, 10);

      let branchId = data.branch_id ? Number(data.branch_id) : null;
      if (!branchId && data.library_id) {
        const [[lib]] = await conn.query(
          `SELECT branch_id FROM lib_libraries WHERE id = ? AND school_id = ? LIMIT 1`,
          [Number(data.library_id), Number(schoolId)]
        );
        branchId = lib?.branch_id || 1;
      }

      const validAcqTypes = ['PURCHASE', 'DONATION', 'SCHOOL_TRANSFER', 'SPECIMEN'];
      const acqType = validAcqTypes.includes(data.acq_type || data.acquisition_type)
        ? data.acq_type || data.acquisition_type
        : 'PURCHASE';

      const [acqRes] = await conn.query(
        `INSERT INTO lib_acquisitions
          (school_id, branch_id, library_id, acq_number, acq_type, vendor_id,
           donor_name, order_date, received_date, invoice_no, total_amount,
           acq_status, created_by, approved_by, remarks, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          Number(schoolId),
          branchId || 1,
          Number(data.library_id),
          batchNo,
          acqType,
          data.vendor_id ? Number(data.vendor_id) : null,
          data.donor_name || null,
          acqDate,
          acqStatus === 'RECEIVED' ? acqDate : null,
          data.invoice_no || null,
          Number(totalAmount.toFixed(2)),
          acqStatus,
          data.received_by || data.created_by ? Number(data.received_by || data.created_by) : null,
          data.received_by || data.approved_by ? Number(data.received_by || data.approved_by) : null,
          data.remarks || null,
        ]
      );
      const acquisitionId = acqRes.insertId;

      const [[copyCountRow]] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM lib_book_copies WHERE school_id = ? FOR UPDATE`,
        [Number(schoolId)]
      );
      let nextSeq = Number(copyCountRow?.cnt || 0) + 1;
      const prefix = (settings?.accession_prefix || 'ACC').replace(/-+$/, '');
      const LibraryCirculationModel = require('./libraryCirculation.model');
      let copiesGenerated = 0;
      let reservationsAllocated = 0;

      for (const item of items) {
        const orderedQty = Math.max(1, Number(item.ordered_qty || item.received_qty || 1));
        const receivedQty =
          acqStatus === 'RECEIVED' ? Math.max(0, Number(item.received_qty ?? orderedQty)) : 0;
        const unitPrice = Number(item.unit_price || 0);
        const discountPct = Number(item.discount_pct || 0);
        const lineTotal = Number(
          ((receivedQty || orderedQty) * unitPrice * (1 - discountPct / 100)).toFixed(2)
        );
        const netUnitCost =
          (receivedQty || orderedQty) > 0
            ? Number((lineTotal / (receivedQty || orderedQty)).toFixed(2))
            : unitPrice;

        const [aiRes] = await conn.query(
          `INSERT INTO lib_acquisition_items
            (school_id, acquisition_id, book_id, ordered_qty, received_qty, unit_price, discount_pct, line_total)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            Number(schoolId),
            acquisitionId,
            Number(item.book_id),
            orderedQty,
            receivedQty,
            unitPrice,
            discountPct,
            lineTotal,
          ]
        );
        const acqItemId = aiRes.insertId;

        if (acqStatus === 'RECEIVED' && receivedQty > 0) {
          for (let i = 0; i < receivedQty; i++) {
            const accNo = `${prefix}-${String(nextSeq).padStart(6, '0')}`;
            const barcode = `BC-${accNo}`;
            nextSeq += 1;
            copiesGenerated += 1;

            const [copyInsertRes] = await conn.query(
              `INSERT INTO lib_book_copies
                (school_id, branch_id, library_id, rack_shelf_id, book_id, acquisition_item_id,
                 accession_no, barcode_code, acquired_date, purchase_price, copy_condition,
                 availability_status, is_reference_only, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NEW', 'AVAILABLE', 0, 1)`,
              [
                Number(schoolId),
                branchId || 1,
                Number(data.library_id),
                item.rack_shelf_id ? Number(item.rack_shelf_id) : null,
                Number(item.book_id),
                acqItemId,
                accNo,
                barcode,
                acqDate,
                netUnitCost,
              ]
            );

            const alloc = await LibraryCirculationModel.allocateCopyToNextQueuedReservation(
              conn,
              schoolId,
              {
                id: copyInsertRes.insertId,
                book_id: Number(item.book_id),
                library_id: Number(data.library_id),
                branch_id: branchId || 1,
                accession_no: accNo,
                availability_status: 'AVAILABLE',
                is_reference_only: 0,
              }
            );
            if (alloc.allocated) {
              reservationsAllocated += 1;
            }
          }
        }
      }

      await conn.commit();
      return {
        id: acquisitionId,
        accession_batch_no: batchNo,
        copies_generated: copiesGenerated,
        reservations_allocated: reservationsAllocated,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }
}

module.exports = LibraryAcquisitionModel;
