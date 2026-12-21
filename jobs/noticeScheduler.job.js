const { pool } = require('../config/db.config');
const AnnouncementModel = require('../models/announcement.model');
const { nowInTz, DEFAULT_TZ } = require('../utils/schoolTime.util');

const CHECK_INTERVAL_MS = 60 * 1000; // Check every 60 seconds

/**
 * NoticeSchedulerJob
 * Automatically publishes scheduled notices (`status = 3`) once their `publish_on`
 * timestamp (in the school's timezone) has arrived, and dispatches Push Notifications
 * and Socket.IO broadcasts atomically with zero risk of duplicate sends.
 */
class NoticeSchedulerJob {
  static _intervalRef = null;
  static _startupTimeoutRef = null;
  static _isRunning = false;

  static async runOnce() {
    if (NoticeSchedulerJob._isRunning) return { published: 0 };
    NoticeSchedulerJob._isRunning = true;

    let publishedCount = 0;
    try {
      const nowStr = nowInTz(DEFAULT_TZ).dateTimeStr;

      // Find all scheduled notices for active schools & active (or All-Campuses NULL) branches whose publish_on has arrived
      const [dueRows] = await pool.query(
        `SELECT n.id, n.school_id
         FROM notice n
         INNER JOIN school_master sm ON sm.id = n.school_id AND sm.status = 1
         LEFT JOIN branch_master bm ON bm.id = n.branch_id AND bm.school_id = n.school_id
         WHERE n.status = 3
           AND n.publish_on IS NOT NULL
           AND n.publish_on <= ?
           AND (n.branch_id IS NULL OR bm.status = 1)
         ORDER BY n.publish_on ASC, n.id ASC
         LIMIT 50`,
        [nowStr]
      );

      if (!dueRows || dueRows.length === 0) {
        return { published: 0 };
      }

      // Lazy-require to avoid circular load order issues at boot
      const { dispatchNoticeNotifications } = require('../controllers/adminAnnouncement.controller');

      for (const row of dueRows) {
        // Atomic claim: only ONE worker / tick can transition status 3 -> 1 (tenant-scoped)
        const [claimResult] = await pool.query(
          `UPDATE notice SET status = 1 WHERE id = ? AND school_id = ? AND status = 3`,
          [row.id, row.school_id]
        );
        if (!claimResult || claimResult.affectedRows !== 1) {
          continue;
        }

        publishedCount += 1;

        try {
          const notice = await AnnouncementModel.getNoticeById(row.id, row.school_id, null);
          if (notice) {
            await dispatchNoticeNotifications({
              noticeId: Number(notice.id),
              schoolId: Number(notice.school_id),
              branchId: notice.branch_id ? Number(notice.branch_id) : null,
              title: notice.title || 'School Notice',
              message: notice.message || '',
              notice_date: notice.notice_date,
              publish_on: notice.publish_on,
              message_to: notice.message_to || [],
              target_type: notice.target_type || 'all',
              target_classes: notice.target_classes || [],
              target_sections: notice.target_sections || [],
              target_roles: notice.target_roles || [],
              target_user_ids: notice.target_user_ids || [],
            });
          }
        } catch (dispatchErr) {
          console.warn(`[NoticeSchedulerJob] Notification dispatch error for notice #${row.id}:`, dispatchErr.message);
        }
      }

      if (publishedCount > 0) {
        console.log(`[NoticeSchedulerJob] Published ${publishedCount} scheduled notice(s) at ${nowStr} (${DEFAULT_TZ})`);
      }

      return { published: publishedCount };
    } catch (err) {
      console.error('[NoticeSchedulerJob] Error:', err.message);
      return { published: publishedCount, error: err.message };
    } finally {
      NoticeSchedulerJob._isRunning = false;
    }
  }

  static start() {
    if (NoticeSchedulerJob._intervalRef) return;

    // Run once shortly after startup to catch any notices scheduled while server was restarting
    NoticeSchedulerJob._startupTimeoutRef = setTimeout(() => {
      NoticeSchedulerJob.runOnce().catch(() => {});
    }, 5000);
    if (typeof NoticeSchedulerJob._startupTimeoutRef.unref === 'function') {
      NoticeSchedulerJob._startupTimeoutRef.unref();
    }

    NoticeSchedulerJob._intervalRef = setInterval(() => {
      NoticeSchedulerJob.runOnce().catch(() => {});
    }, CHECK_INTERVAL_MS);
    if (typeof NoticeSchedulerJob._intervalRef.unref === 'function') {
      NoticeSchedulerJob._intervalRef.unref();
    }
  }

  static stop() {
    if (NoticeSchedulerJob._startupTimeoutRef) {
      clearTimeout(NoticeSchedulerJob._startupTimeoutRef);
      NoticeSchedulerJob._startupTimeoutRef = null;
    }
    if (NoticeSchedulerJob._intervalRef) {
      clearInterval(NoticeSchedulerJob._intervalRef);
      NoticeSchedulerJob._intervalRef = null;
    }
  }
}

module.exports = NoticeSchedulerJob;
