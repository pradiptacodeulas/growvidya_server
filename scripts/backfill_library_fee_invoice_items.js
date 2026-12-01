/**
 * One-time idempotent migration & backfill script:
 * 1. Allow NULL in lib_fines.circulation_id for standalone manual library fines.
 * 2. Backfill missing fee_invoice_items rows for existing library fine invoices.
 * 3. Normalize lowercase status values ('unpaid'/'paid'/'partial') on library invoices to Title Case.
 */
const { pool } = require('../config/db.config');

async function run() {
  const conn = await pool.getConnection();
  try {
    // 1. Ensure lib_fines.circulation_id allows NULL
    const [cols] = await conn.query(
      `SELECT IS_NULLABLE
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'lib_fines'
         AND COLUMN_NAME = 'circulation_id'
       LIMIT 1`
    );
    if (cols.length > 0 && cols[0].IS_NULLABLE === 'NO') {
      await conn.query(`ALTER TABLE lib_fines MODIFY COLUMN circulation_id BIGINT(20) DEFAULT NULL`);
      console.log('Updated lib_fines.circulation_id to DEFAULT NULL.');
    } else {
      console.log('lib_fines.circulation_id already allows NULL.');
    }

    // 2. Backfill missing fee_invoice_items for existing library fine invoices
    const [missingInvoices] = await conn.query(
      `SELECT fi.id AS invoice_id, fi.school_id, fi.branch_id, fi.subtotal, fi.title,
              f.fine_type, bc.accession_no
       FROM lib_fines f
       INNER JOIN fee_invoices fi ON f.fee_invoice_id = fi.id
       LEFT JOIN lib_circulations c ON f.circulation_id = c.id
       LEFT JOIN lib_book_copies bc ON c.copy_id = bc.id
       LEFT JOIN fee_invoice_items fii ON fii.invoice_id = fi.id
       WHERE f.fee_invoice_id IS NOT NULL
         AND fii.id IS NULL`
    );

    let insertedCount = 0;
    for (const row of missingInvoices) {
      const [[libComp]] = await conn.query(
        `SELECT id, name
         FROM fee_components
         WHERE school_id = ? AND status = 1
           AND (UPPER(code) = 'LF' OR LOWER(name) LIKE '%library%')
         ORDER BY (branch_id = ?) DESC, id ASC
         LIMIT 1`,
        [row.school_id, row.branch_id || 0]
      );

      const fineTypeLabel =
        row.fine_type === 'OVERDUE'
          ? 'Overdue Fine'
          : row.fine_type === 'LOST_BOOK'
          ? 'Lost Book Fine'
          : 'Damage Fine';
      const suffix = row.accession_no ? ` (${row.accession_no})` : '';
      const componentName = (
        libComp?.name
          ? `${libComp.name} - ${fineTypeLabel}${suffix}`
          : row.title || `Library ${fineTypeLabel}${suffix}`
      ).slice(0, 150);

      await conn.query(
        `INSERT INTO fee_invoice_items (branch_id, invoice_id, fee_component_id, component_name, amount)
         VALUES (?, ?, ?, ?, ?)`,
        [row.branch_id || null, row.invoice_id, libComp?.id || null, componentName, row.subtotal]
      );
      insertedCount++;
    }
    console.log(`Backfilled ${insertedCount} missing fee_invoice_items row(s) for library invoices.`);

    // 3. Normalize lowercase statuses on library invoices
    const [normRes] = await conn.query(
      `UPDATE fee_invoices fi
       INNER JOIN lib_fines f ON f.fee_invoice_id = fi.id
       SET fi.status = CASE
         WHEN LOWER(fi.status) = 'paid' THEN 'Paid'
         WHEN LOWER(fi.status) = 'partial' THEN 'Partial'
         WHEN LOWER(fi.status) = 'unpaid' THEN 'Unpaid'
         ELSE fi.status
       END
       WHERE fi.status IN ('paid', 'partial', 'unpaid')`
    );
    console.log(`Normalized status casing on ${normRes.affectedRows} library invoice(s).`);
  } finally {
    conn.release();
    await pool.end();
  }
}

run().catch((err) => {
  console.error('Backfill failed:', err);
  process.exit(1);
});
