const DeviceTokenModel = require('../models/deviceToken.model');
const AppNotificationModel = require('../models/appNotification.model');
const MessageModel = require('../models/message.model');
const PushNotificationService = require('../services/pushNotification.service');
const { getIO, getUserRoom } = require('../services/socket.service');
const DataScope = require('../utils/dataScope.util');

function emitNotificationUnreadUpdated(actor, payload) {
  try {
    const io = getIO();
    io.to(getUserRoom(actor.schoolId, actor.role, actor.userId)).emit(
      'notification_unread_updated',
      payload
    );
  } catch (_) {
    // Socket.IO may not be active in some standalone/test contexts
  }
}

/**
 * Resolve normalized authenticated actor context from either SaaS Admin (`req.saasAdmin`)
 * or School Portal (`req.user`). Strictly derives `{ schoolId, branchId, isSuperAdmin }`
 * via verified `DataScope` (never trusting raw `req.headers['x-branch-id']`).
 */
function resolveAuthenticatedActor(req) {
  if (req.saasAdmin && req.saasAdmin.id) {
    return {
      isSaasAdmin: true,
      isSuperAdmin: false,
      schoolId: 0,
      branchId: null,
      userId: Number(req.saasAdmin.id),
      role: 'saas_admin',
      parentAccountId: null,
    };
  }

  let scope;
  try {
    scope = DataScope.getDataScope(req);
  } catch (err) {
    return { error: err.message || 'Authentication required.', statusCode: err.statusCode || 401 };
  }

  const rawRole = String(req.user?.roleName || req.user?.role || req.user?.portalType || '').toLowerCase();
  const role = AppNotificationModel.normalizeRole(rawRole);

  const userId = Number(
    req.user?.userId ||
    req.user?.studentId ||
    req.user?.teacherId ||
    req.user?.parentId ||
    req.user?.id
  );
  if (!userId) {
    return { error: 'Unable to resolve authenticated user ID', statusCode: 401 };
  }

  return {
    isSaasAdmin: false,
    isSuperAdmin: scope.isSuperAdmin,
    schoolId: scope.schoolId,
    branchId: scope.branchId,
    userId,
    role,
    parentAccountId: req.user?.parentAccountId ? Number(req.user.parentAccountId) : null,
  };
}

class NotificationController {
  /**
   * Return the public VAPID key for browser PushManager subscription
   */
  static async getVapidPublicKey(req, res) {
    try {
      const publicKey = process.env.VAPID_PUBLIC_KEY;
      if (!publicKey) {
        return res.status(500).json({
          success: false,
          message: 'VAPID public key is not configured on the server.',
        });
      }
      return res.status(200).json({
        success: true,
        vapidPublicKey: publicKey,
      });
    } catch (err) {
      console.error('[getVapidPublicKey Error]:', err);
      return res.status(500).json({ success: false, message: 'Internal server error' });
    }
  }

  /**
   * Register or update an active device push token (Web or Mobile)
   */
  static async registerDeviceToken(req, res) {
    try {
      const { token, device_type, device_name } = req.body || {};

      if (!token) {
        return res.status(400).json({ success: false, message: 'Push token is required' });
      }

      const normalizedDeviceType = String(device_type || '').toLowerCase();
      if (!['web', 'android', 'ios'].includes(normalizedDeviceType)) {
        return res.status(400).json({
          success: false,
          message: 'Valid device_type is required (web, android, ios)',
        });
      }

      const actor = resolveAuthenticatedActor(req);
      if (actor.error) {
        return res.status(actor.statusCode || 401).json({ success: false, message: actor.error });
      }

      const result = await DeviceTokenModel.registerToken({
        school_id: actor.schoolId,
        branch_id: actor.branchId,
        user_id: actor.userId,
        role: actor.role,
        device_type: normalizedDeviceType,
        token,
        device_name: device_name || null,
        user_agent: req.headers['user-agent'] || null,
      });

      return res.status(200).json({
        success: true,
        message: actor.isSaasAdmin
          ? 'SaaS Admin Web Push token registered successfully'
          : 'Device token registered successfully',
        endpointHash: result.endpointHash,
      });
    } catch (err) {
      console.error('[registerDeviceToken Error]:', err);
      return res.status(500).json({ success: false, message: err.message || 'Internal server error' });
    }
  }

  /**
   * Revoke device token on logout
   */
  static async unregisterDeviceToken(req, res) {
    try {
      const { token, endpointHash } = req.body || {};
      const actor = resolveAuthenticatedActor(req);
      if (actor.error) {
        return res.status(actor.statusCode || 401).json({ success: false, message: actor.error });
      }

      await DeviceTokenModel.unregisterToken({
        user_id: actor.userId,
        role: actor.role,
        token: token || null,
        endpoint_hash: endpointHash || null,
      });

      return res.status(200).json({
        success: true,
        message: actor.isSaasAdmin
          ? 'SaaS Admin Web Push token revoked successfully'
          : 'Device token revoked successfully',
      });
    } catch (err) {
      console.error('[unregisterDeviceToken Error]:', err);
      return res.status(500).json({ success: false, message: err.message || 'Internal server error' });
    }
  }

  /**
   * Self-only diagnostic endpoint: sends a real test push to the authenticated caller's
   * own registered active devices and returns exact delivery status for debugging.
   */
  static async sendTestPush(req, res) {
    try {
      const actor = resolveAuthenticatedActor(req);
      if (actor.error) {
        return res.status(actor.statusCode || 401).json({ success: false, message: actor.error });
      }

      const channels = PushNotificationService.getChannelStatus();
      const title = String(req.body?.title || 'Growvidya Test Notification').trim();
      const body = String(
        req.body?.body || 'Push notifications are active and connected on this device.'
      ).trim();

      const dispatchResult = actor.isSaasAdmin
        ? await PushNotificationService.sendToSaasAdmins({
            targetAdminIds: [actor.userId],
            includeSuperAdmins: false,
            title,
            body,
            category: 'system_test',
            data: { type: 'system_test', url: '/overview' },
          })
        : await PushNotificationService.sendToUser({
            school_id: actor.schoolId,
            user_id: actor.userId,
            role: actor.role,
            title,
            body,
            category: 'system_test',
            data: { type: 'system_test', url: '/' },
          });

      return res.status(200).json({
        success: true,
        message:
          (dispatchResult.sentCount || 0) > 0
            ? `Test notification delivered to ${dispatchResult.sentCount} of ${dispatchResult.totalDevices} active device(s).`
            : dispatchResult.message || 'No active devices received the test notification.',
        diagnostics: {
          actor: { userId: actor.userId, role: actor.role, schoolId: actor.schoolId },
          channels,
          totalDevices: dispatchResult.totalDevices || 0,
          sentCount: dispatchResult.sentCount || 0,
        },
      });
    } catch (err) {
      console.error('[sendTestPush Error]:', err);
      return res.status(500).json({ success: false, message: err.message || 'Internal server error' });
    }
  }

  /**
   * GET / - Paginated in-app notification bell inbox
   */
  static async listNotifications(req, res) {
    try {
      const actor = resolveAuthenticatedActor(req);
      if (actor.error) {
        return res.status(actor.statusCode || 401).json({ success: false, message: actor.error });
      }

      if (actor.isSaasAdmin || !actor.schoolId) {
        return res.status(200).json({
          success: true,
          data: {
            notifications: [],
            unreadCount: 0,
            pagination: { page: 1, limit: 20, total: 0, hasMore: false },
          },
        });
      }

      const { page = 1, limit = 20, filter = 'all', category = null } = req.query || {};
      const result = await AppNotificationModel.listNotifications({
        school_id: actor.schoolId,
        branch_id: actor.branchId,
        user_id: actor.userId,
        role: actor.role,
        isSuperAdmin: actor.isSuperAdmin,
        parentAccountId: actor.parentAccountId,
        page,
        limit,
        filter,
        category,
      });

      return res.status(200).json({
        success: true,
        data: result,
      });
    } catch (err) {
      console.error('[listNotifications Error]:', err);
      return res.status(500).json({ success: false, message: err.message || 'Internal server error' });
    }
  }

  /**
   * GET /unread-count - In-app bell unread count (strictly excludes chat & system_test)
   */
  static async getUnreadCount(req, res) {
    try {
      const actor = resolveAuthenticatedActor(req);
      if (actor.error) {
        return res.status(actor.statusCode || 401).json({ success: false, message: actor.error });
      }

      if (actor.isSaasAdmin || !actor.schoolId) {
        return res.status(200).json({
          success: true,
          data: { unreadCount: 0 },
          unreadCount: 0,
        });
      }

      const unreadCount = await AppNotificationModel.getUnreadCount({
        school_id: actor.schoolId,
        branch_id: actor.branchId,
        user_id: actor.userId,
        role: actor.role,
        isSuperAdmin: actor.isSuperAdmin,
        parentAccountId: actor.parentAccountId,
      });

      return res.status(200).json({
        success: true,
        data: { unreadCount },
        unreadCount,
      });
    } catch (err) {
      console.error('[getUnreadCount Error]:', err);
      return res.status(500).json({ success: false, message: err.message || 'Internal server error' });
    }
  }

  /**
   * GET /badge-counts - Combined navbar/tab-bar badge counts (bell + chat strictly separated)
   */
  static async getBadgeCounts(req, res) {
    try {
      const actor = resolveAuthenticatedActor(req);
      if (actor.error) {
        return res.status(actor.statusCode || 401).json({ success: false, message: actor.error });
      }

      if (actor.isSaasAdmin || !actor.schoolId) {
        return res.status(200).json({
          success: true,
          data: {
            notificationUnreadCount: 0,
            chatUnreadCount: 0,
            chatUnreadConversations: 0,
          },
        });
      }

      const [notificationUnreadCount, chatSummary] = await Promise.all([
        AppNotificationModel.getUnreadCount({
          school_id: actor.schoolId,
          branch_id: actor.branchId,
          user_id: actor.userId,
          role: actor.role,
          isSuperAdmin: actor.isSuperAdmin,
          parentAccountId: actor.parentAccountId,
        }),
        MessageModel.getUnreadSummary({
          school_id: actor.schoolId,
          userId: actor.userId,
          role: actor.role,
        }),
      ]);

      return res.status(200).json({
        success: true,
        data: {
          notificationUnreadCount,
          chatUnreadCount: chatSummary.unreadCount,
          chatUnreadConversations: chatSummary.unreadConversations,
        },
      });
    } catch (err) {
      console.error('[getBadgeCounts Error]:', err);
      return res.status(500).json({ success: false, message: err.message || 'Internal server error' });
    }
  }

  /**
   * PATCH|POST /read-all - Mark all visible bell notifications as read
   */
  static async markAllAsRead(req, res) {
    try {
      const actor = resolveAuthenticatedActor(req);
      if (actor.error) {
        return res.status(actor.statusCode || 401).json({ success: false, message: actor.error });
      }

      if (actor.isSaasAdmin || !actor.schoolId) {
        return res.status(403).json({
          success: false,
          message: 'In-app school notification inbox is not available for SaaS Admin accounts.',
        });
      }

      const result = await AppNotificationModel.markAllAsRead({
        school_id: actor.schoolId,
        branch_id: actor.branchId,
        user_id: actor.userId,
        role: actor.role,
        isSuperAdmin: actor.isSuperAdmin,
        parentAccountId: actor.parentAccountId,
      });

      emitNotificationUnreadUpdated(actor, {
        unreadCount: 0,
        readAll: true,
      });

      return res.status(200).json({
        success: true,
        message: 'All notifications marked as read.',
        data: { unreadCount: result.unreadCount },
        unreadCount: result.unreadCount,
      });
    } catch (err) {
      console.error('[markAllAsRead Error]:', err);
      return res.status(500).json({ success: false, message: err.message || 'Internal server error' });
    }
  }

  /**
   * PATCH|POST /:id/read - Mark a single visible notification as read
   */
  static async markAsRead(req, res) {
    try {
      const actor = resolveAuthenticatedActor(req);
      if (actor.error) {
        return res.status(actor.statusCode || 401).json({ success: false, message: actor.error });
      }

      if (actor.isSaasAdmin || !actor.schoolId) {
        return res.status(403).json({
          success: false,
          message: 'In-app school notification inbox is not available for SaaS Admin accounts.',
        });
      }

      const notificationId = Number(req.params.id);
      if (!notificationId || !Number.isFinite(notificationId)) {
        return res.status(400).json({ success: false, message: 'Valid notification ID is required.' });
      }

      const result = await AppNotificationModel.markAsRead({
        notification_id: notificationId,
        school_id: actor.schoolId,
        branch_id: actor.branchId,
        user_id: actor.userId,
        role: actor.role,
        isSuperAdmin: actor.isSuperAdmin,
        parentAccountId: actor.parentAccountId,
      });

      if (!result.found) {
        return res.status(404).json({ success: false, message: 'Notification not found.' });
      }

      emitNotificationUnreadUpdated(actor, {
        unreadCount: result.unreadCount,
        notificationId,
        is_read: true,
      });

      return res.status(200).json({
        success: true,
        message: 'Notification marked as read.',
        data: {
          notificationId,
          is_read: true,
          unreadCount: result.unreadCount,
        },
        unreadCount: result.unreadCount,
      });
    } catch (err) {
      console.error('[markAsRead Error]:', err);
      return res.status(500).json({ success: false, message: err.message || 'Internal server error' });
    }
  }

  /**
   * PATCH|POST /:id/unread - Mark a single visible notification as unread
   */
  static async markAsUnread(req, res) {
    try {
      const actor = resolveAuthenticatedActor(req);
      if (actor.error) {
        return res.status(actor.statusCode || 401).json({ success: false, message: actor.error });
      }

      if (actor.isSaasAdmin || !actor.schoolId) {
        return res.status(403).json({
          success: false,
          message: 'In-app school notification inbox is not available for SaaS Admin accounts.',
        });
      }

      const notificationId = Number(req.params.id);
      if (!notificationId || !Number.isFinite(notificationId)) {
        return res.status(400).json({ success: false, message: 'Valid notification ID is required.' });
      }

      const result = await AppNotificationModel.markAsUnread({
        notification_id: notificationId,
        school_id: actor.schoolId,
        branch_id: actor.branchId,
        user_id: actor.userId,
        role: actor.role,
        isSuperAdmin: actor.isSuperAdmin,
        parentAccountId: actor.parentAccountId,
      });

      if (!result.found) {
        return res.status(404).json({ success: false, message: 'Notification not found.' });
      }

      emitNotificationUnreadUpdated(actor, {
        unreadCount: result.unreadCount,
        notificationId,
        is_read: false,
      });

      return res.status(200).json({
        success: true,
        message: 'Notification marked as unread.',
        data: {
          notificationId,
          is_read: false,
          unreadCount: result.unreadCount,
        },
        unreadCount: result.unreadCount,
      });
    } catch (err) {
      console.error('[markAsUnread Error]:', err);
      return res.status(500).json({ success: false, message: err.message || 'Internal server error' });
    }
  }

  /**
   * DELETE /:id - Dismiss (hide) a single visible notification for this user
   */
  static async dismissNotification(req, res) {
    try {
      const actor = resolveAuthenticatedActor(req);
      if (actor.error) {
        return res.status(actor.statusCode || 401).json({ success: false, message: actor.error });
      }

      if (actor.isSaasAdmin || !actor.schoolId) {
        return res.status(403).json({
          success: false,
          message: 'In-app school notification inbox is not available for SaaS Admin accounts.',
        });
      }

      const notificationId = Number(req.params.id);
      if (!notificationId || !Number.isFinite(notificationId)) {
        return res.status(400).json({ success: false, message: 'Valid notification ID is required.' });
      }

      const result = await AppNotificationModel.dismissNotification({
        notification_id: notificationId,
        school_id: actor.schoolId,
        branch_id: actor.branchId,
        user_id: actor.userId,
        role: actor.role,
        isSuperAdmin: actor.isSuperAdmin,
        parentAccountId: actor.parentAccountId,
      });

      if (!result.found) {
        return res.status(404).json({ success: false, message: 'Notification not found.' });
      }

      emitNotificationUnreadUpdated(actor, {
        unreadCount: result.unreadCount,
        notificationId,
        dismissed: true,
      });

      return res.status(200).json({
        success: true,
        message: 'Notification dismissed.',
        data: {
          notificationId,
          dismissed: true,
          unreadCount: result.unreadCount,
        },
        unreadCount: result.unreadCount,
      });
    } catch (err) {
      console.error('[dismissNotification Error]:', err);
      return res.status(500).json({ success: false, message: err.message || 'Internal server error' });
    }
  }
}

module.exports = NotificationController;
