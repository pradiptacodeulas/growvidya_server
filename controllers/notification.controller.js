const DeviceTokenModel = require('../models/deviceToken.model');
const PushNotificationService = require('../services/pushNotification.service');

/**
 * Resolve normalized authenticated actor context from either SaaS Admin (`req.saasAdmin`)
 * or School Portal (`req.user`). Kept in one helper so register, unregister, and test
 * endpoints always agree on user ID, role, school ID, and branch ID.
 */
function resolveAuthenticatedActor(req) {
  if (req.saasAdmin && req.saasAdmin.id) {
    return {
      isSaasAdmin: true,
      schoolId: 0,
      branchId: null,
      userId: Number(req.saasAdmin.id),
      role: 'saas_admin',
    };
  }

  const schoolId = Number(req.user?.schoolId || req.user?.school_id) || 0;
  if (!schoolId) {
    return { error: 'Authentication required: school ID missing.', statusCode: 401 };
  }

  const rawRole = String(req.user?.roleName || req.user?.role || req.user?.portalType || '').toLowerCase();
  let role = 'admin';
  if (rawRole.includes('student')) role = 'student';
  else if (rawRole.includes('parent')) role = 'parent';
  else if (rawRole.includes('teacher')) role = 'teacher';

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

  const branchId = req.user?.branch_id || req.user?.branchId || req.branchId || null;

  return {
    isSaasAdmin: false,
    schoolId,
    branchId,
    userId,
    role,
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
}

module.exports = NotificationController;
