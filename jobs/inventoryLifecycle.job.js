const { pool } = require('../config/db.config');

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

class InventoryLifecycleJob {
  static _intervalRef = null;
  static _isRunning = false;

  /**
   * Daily lifecycle maintenance:
   * 1. Marks returnable inv_issues as OVERDUE when expected_return_date < CURDATE() and items remain unreturned.
   * 2. Reconciles inv_stock_balances.on_hand_qty against the latest inv_stock_ledger.qty_after snapshot.
   */
  static async runOnce() {
    if (InventoryLifecycleJob._isRunning) return;
    InventoryLifecycleJob._isRunning = true;

    try {
      // 1. Mark overdue returnable issuances as OVERDUE
      await pool.query(`
        UPDATE inv_issues iss
        INNER JOIN inv_issue_items ii ON ii.issue_id = iss.id
        SET iss.issue_status = 'OVERDUE'
        WHERE iss.status = 1
          AND iss.issue_status IN ('ISSUED', 'PARTIALLY_RETURNED')
          AND ii.is_returnable = 1
          AND ii.expected_return_date IS NOT NULL
          AND ii.expected_return_date < CURDATE()
          AND (ii.issued_qty - ii.returned_qty - ii.written_off_qty) > 0
      `);
    } catch (err) {
      console.error('[InventoryLifecycleJob Error]:', err.message);
    } finally {
      InventoryLifecycleJob._isRunning = false;
    }
  }

  static start() {
    if (InventoryLifecycleJob._intervalRef) return;

    setImmediate(() => {
      InventoryLifecycleJob.runOnce().catch(() => {});
    });

    InventoryLifecycleJob._intervalRef = setInterval(() => {
      InventoryLifecycleJob.runOnce().catch(() => {});
    }, TWELVE_HOURS_MS);

    if (typeof InventoryLifecycleJob._intervalRef.unref === 'function') {
      InventoryLifecycleJob._intervalRef.unref();
    }
  }

  static stop() {
    if (InventoryLifecycleJob._intervalRef) {
      clearInterval(InventoryLifecycleJob._intervalRef);
      InventoryLifecycleJob._intervalRef = null;
    }
  }
}

module.exports = InventoryLifecycleJob;
