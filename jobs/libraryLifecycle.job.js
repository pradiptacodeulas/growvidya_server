const { pool } = require('../config/db.config');

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

class LibraryLifecycleJob {
  static _intervalRef = null;
  static _isRunning = false;

  /**
   * Periodic Library lifecycle job:
   * 1. Marks past-due ISSUED loans in lib_circulations as OVERDUE.
   * 2. Expires READY_FOR_PICKUP reservations past hold_expires_at and releases the held copy back to AVAILABLE.
   */
  static async runOnce() {
    if (LibraryLifecycleJob._isRunning) return;
    LibraryLifecycleJob._isRunning = true;

    try {
      // 1. Mark overdue loans
      await pool.query(`
        UPDATE lib_circulations
        SET loan_status = 'OVERDUE'
        WHERE loan_status = 'ISSUED'
          AND due_date < CURDATE()
      `);

      // 2. Release expired reservation holds back to AVAILABLE
      const [expiredHolds] = await pool.query(`
        SELECT id, school_id, assigned_copy_id
        FROM lib_reservations
        WHERE reservation_status = 'READY_FOR_PICKUP'
          AND hold_expires_at IS NOT NULL
          AND hold_expires_at < NOW()
      `);

      for (const hold of expiredHolds) {
        await pool.query(
          `UPDATE lib_reservations SET reservation_status = 'EXPIRED' WHERE id = ?`,
          [hold.id]
        );
        if (hold.assigned_copy_id) {
          await pool.query(
            `UPDATE lib_book_copies
             SET availability_status = 'AVAILABLE'
             WHERE id = ? AND school_id = ? AND availability_status = 'RESERVED_HOLD'`,
            [hold.assigned_copy_id, hold.school_id]
          );
        }
      }
    } catch (err) {
      console.error('[LibraryLifecycleJob Error]:', err.message);
    } finally {
      LibraryLifecycleJob._isRunning = false;
    }
  }

  static start() {
    if (LibraryLifecycleJob._intervalRef) return;

    setImmediate(() => {
      LibraryLifecycleJob.runOnce().catch(() => {});
    });

    LibraryLifecycleJob._intervalRef = setInterval(() => {
      LibraryLifecycleJob.runOnce().catch(() => {});
    }, SIX_HOURS_MS);

    if (typeof LibraryLifecycleJob._intervalRef.unref === 'function') {
      LibraryLifecycleJob._intervalRef.unref();
    }
  }

  static stop() {
    if (LibraryLifecycleJob._intervalRef) {
      clearInterval(LibraryLifecycleJob._intervalRef);
      LibraryLifecycleJob._intervalRef = null;
    }
  }
}

module.exports = LibraryLifecycleJob;
