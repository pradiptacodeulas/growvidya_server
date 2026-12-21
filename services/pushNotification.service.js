const webpush = require('web-push');
const { firebaseMessaging } = require('../config/firebase.config');
const DeviceTokenModel = require('../models/deviceToken.model');
const AppNotificationModel = require('../models/appNotification.model');
const DataScope = require('../utils/dataScope.util');

/**
 * Lazy loader for Socket.IO helpers to prevent circular dependency
 * (socket.service.js imports PushNotificationService at top level).
 */
function getSocketHelpers() {
  try {
    return require('./socket.service');
  } catch (_) {
    return null;
  }
}

/**
 * Bell notifications must stay strictly separate from chat messages and diagnostic self-tests.
 */
function shouldPersistInApp(category, skipInbox) {
  if (skipInbox === true) return false;
  const normalizedCategory = String(category || '').trim().toLowerCase();
  return !['chat', 'system_test'].includes(normalizedCategory);
}

// Initialize Web Push with VAPID credentials from environment variables (no hardcoded fallback)
const isVapidConfigured = Boolean(
  process.env.VAPID_PUBLIC_KEY &&
  process.env.VAPID_PRIVATE_KEY &&
  process.env.VAPID_SUBJECT
);

if (isVapidConfigured) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
} else {
  console.warn(
    '[PushNotificationService] Web Push disabled: configure VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT in .env.'
  );
}

/**
 * Identify deprecated Expo Push Tokens so they can be cleanly deactivated
 * in favor of native Firebase Cloud Messaging (FCM) tokens.
 */
function isLegacyExpoToken(deviceType, token) {
  return (
    (deviceType === 'android' || deviceType === 'ios') &&
    typeof token === 'string' &&
    token.startsWith('ExponentPushToken')
  );
}

/**
 * Resolve the portal-specific Web Push icon asset path.
 * SaaS Admin (`growvidya_admin`) serves `/favicon.jpg`; School Portal (`growvidya_client`) serves `/favicon.png`.
 */
function resolveWebNotificationIcon(role) {
  return String(role || '').toLowerCase() === 'saas_admin' ? '/favicon.jpg' : '/favicon.png';
}

/**
 * Single source of truth for Web Push click-through URLs per user role and notification category.
 * Always maps to actual registered routes in `growvidya_client` and `growvidya_admin`.
 */
function resolveWebNotificationUrl(role, category, data = {}) {
  const normalizedRole = String(role || '').toLowerCase();
  const normalizedType = String(data.type || category || '').toLowerCase();

  if (normalizedRole === 'saas_admin') {
    return data.url || data.path || '/support-tickets';
  }

  // Route maps matching actual React Router definitions in growvidya_client/src/routes/*.routes.jsx
  const CATEGORY_ROUTES = {
    notice: {
      teacher: '/teacher/announcements/notices',
      student: '/student/notices',
      parent: '/parent/notices',
      admin: '/admin/announcement/notice',
    },
    event: {
      teacher: '/teacher/announcements/events',
      student: '/student/notices',
      parent: '/parent/notices',
      admin: '/admin/announcement/event',
    },
    holiday: {
      teacher: '/teacher/announcements/holidays',
      student: '/student/holidays',
      parent: '/parent/holidays',
      admin: '/admin/announcement/holiday',
    },
    leave: {
      teacher: '/teacher/leaves/my-leaves',
      admin: '/admin/leaves',
    },
    activity: {
      parent: '/parent/activities',
      student: '/student/dashboard',
      teacher: '/teacher/students/activities',
      admin: '/admin/students/activities',
    },
    attendance: {
      parent: '/parent/attendance',
      student: '/student/attendance',
      teacher: '/teacher/attendance/student',
      admin: '/admin/attendance/student',
    },
  };

  const roleMap = CATEGORY_ROUTES[normalizedType];
  if (roleMap) {
    if (normalizedType === 'leave' || normalizedType === 'activity') {
      if (data.url && normalizedRole === 'admin' && String(data.url).startsWith('/admin/')) {
        return data.url;
      }
    }
    const roleKey = roleMap[normalizedRole] ? normalizedRole : 'admin';
    return roleMap[roleKey] || data.url || data.path || '/';
  }

  return data.url || data.path || '/';
}

/**
 * Helper to ensure all values in FCM data dictionary are strings.
 * Firebase Cloud Messaging strictly rejects non-string values in the data payload.
 */
function sanitizeFcmData(data = {}) {
  const sanitized = {};
  for (const [key, val] of Object.entries(data)) {
    if (val !== undefined && val !== null) {
      sanitized[key] = typeof val === 'object' ? JSON.stringify(val) : String(val);
    }
  }
  return sanitized;
}

class PushNotificationService {
  /**
   * Expose live channel readiness for diagnostics (without leaking credentials)
   */
  static getChannelStatus() {
    return {
      webPushConfigured: isVapidConfigured,
      fcmConfigured: Boolean(firebaseMessaging),
    };
  }

  /**
   * Send a free push notification to a single registered device (Web or Mobile via FCM)
   */
  static async sendToDevice(
    deviceRecord,
    {
      title,
      body,
      data = {},
      category = 'general',
    }
  ) {
    const { device_type, token, endpoint_hash, user_id, role } = deviceRecord;

    if (isLegacyExpoToken(device_type, token)) {
      console.warn(`[FCM Warning]: Deactivating legacy Expo token for user ${user_id} (${role})`);
      await DeviceTokenModel.deactivateToken(endpoint_hash).catch(() => {});
      return { success: false, channel: 'fcm', error: 'Legacy Expo token deactivated. App update required.' };
    }

    // 1. Web Push Notification (via W3C Web Push & VAPID)
    if (device_type === 'web') {
      if (!isVapidConfigured) {
        return { success: false, channel: 'web', error: 'Web Push VAPID credentials are not configured', endpoint_hash };
      }

      let subscription = token;
      try {
        if (typeof subscription === 'string') {
          subscription = JSON.parse(subscription);
        }
      } catch (_) {
        subscription = null;
      }

      const isValidSubscription =
        subscription &&
        typeof subscription === 'object' &&
        typeof subscription.endpoint === 'string' &&
        subscription.endpoint.trim().length > 0 &&
        Boolean(subscription.keys?.p256dh) &&
        Boolean(subscription.keys?.auth);

      if (!isValidSubscription) {
        console.warn(
          `[WebPush]: Deactivated invalid subscription payload for user ${user_id} (${role})`
        );
        await DeviceTokenModel.deactivateToken(endpoint_hash).catch(() => {});
        return {
          success: false,
          channel: 'web',
          error: 'Invalid web push subscription payload',
          endpoint_hash,
        };
      }

      try {
        const deterministicTag =
          data.tag ||
          (category === 'chat' || data.type === 'chat'
            ? `chat_${data.senderRole || 'role'}_${data.senderId || 'user'}`
            : `${category}_${data.noticeId || data.eventId || data.holidayId || data.leaveId || data.ticketId || data.id || 'alert'}`);

        const resolvedUrl = resolveWebNotificationUrl(role, category, data);
        const iconUrl = resolveWebNotificationIcon(role);

        const payload = JSON.stringify({
          title: title || 'Growvidya Alert',
          body: body || '',
          data: {
            ...data,
            tag: deterministicTag,
            category,
            url: resolvedUrl,
          },
          icon: iconUrl,
          badge: iconUrl,
          tag: deterministicTag,
          timestamp: Date.now(),
        });

        await webpush.sendNotification(subscription, payload);
        return { success: true, channel: 'web', endpoint_hash };
      } catch (err) {
        const statusCode = err?.statusCode;
        const responseBody = typeof err?.body === 'string' ? err.body.trim().slice(0, 200) : '';
        let endpointHost = 'unknown-host';
        const rawEndpoint = err?.endpoint || subscription?.endpoint;
        if (rawEndpoint) {
          try {
            endpointHost = new URL(rawEndpoint).hostname || 'unknown-host';
          } catch (_) {
            endpointHost = 'invalid-url';
          }
        }

        if (statusCode === 410 || statusCode === 404) {
          await DeviceTokenModel.deactivateToken(endpoint_hash).catch(() => {});
          console.info(
            `[WebPush]: Deactivated expired subscription (HTTP ${statusCode}) for user ${user_id} (${role})`
          );
        } else if (
          (statusCode === 403 && /vapidpkhashmismatch/i.test(responseBody)) ||
          statusCode === 400
        ) {
          await DeviceTokenModel.deactivateToken(endpoint_hash).catch(() => {});
          console.warn(
            `[WebPush]: Deactivated invalid subscription (HTTP ${statusCode}, ${endpointHost}) for user ${user_id} (${role}) - ${responseBody || err.message}`
          );
        } else {
          console.warn(
            `[WebPush Error for user ${user_id} (${role})]: HTTP ${statusCode || 'N/A'} (${endpointHost}) - ${responseBody || err.message}`
          );
        }

        return {
          success: false,
          channel: 'web',
          error: responseBody || err.message,
          statusCode: statusCode ?? null,
          endpoint_hash,
        };
      }
    }

    // 2. Mobile Push Notification (via Firebase Cloud Messaging)
    if (device_type === 'android' || device_type === 'ios') {
      try {
        const sanitizedData = sanitizeFcmData(data);
        sanitizedData.category = String(category);

        const apnsAps = {
          sound: 'default',
          contentAvailable: true,
        };
        if (data.badge !== undefined && Number.isFinite(Number(data.badge))) {
          apnsAps.badge = Number(data.badge);
        }

        const fcmMessage = {
          token,
          notification: {
            title: title || 'Growvidya Alert',
            body: body || '',
          },
          data: sanitizedData,
          android: {
            priority: 'high',
            notification: {
              sound: 'default',
              channelId: 'default',
              priority: 'high',
              defaultSound: true,
              defaultVibrateTimings: true,
            },
          },
          apns: {
            payload: {
              aps: apnsAps,
            },
          },
        };

        if (!firebaseMessaging) {
          console.warn('[FCM Warning]: firebaseMessaging is not initialized on the server.');
          return { success: false, channel: 'fcm', error: 'Firebase messaging not configured' };
        }

        const messageId = await firebaseMessaging.send(fcmMessage);
        return { success: true, channel: 'fcm', messageId };
      } catch (err) {
        console.warn(`[FCM Send Error for user ${user_id}]:`, err.code, err.message);

        const isInvalid =
          err.code === 'messaging/registration-token-not-registered' ||
          err.code === 'messaging/invalid-registration-token' ||
          err.code === 'messaging/invalid-argument';

        if (isInvalid) {
          await DeviceTokenModel.deactivateToken(endpoint_hash).catch(() => {});
        }

        return { success: false, channel: 'fcm', error: err.message };
      }
    }

    return { success: false, error: 'Unsupported device type: ' + device_type };
  }

  /**
   * Send push notification to all active devices of a specific user (Mobile & Web)
   */
  static async sendToUser({
    school_id = null,
    branch_id = null,
    user_id,
    role,
    title,
    body,
    data = {},
    category = 'general',
    excludeEndpointHash = null,
    skipInbox = false,
  }) {
    if (!user_id || !role) return { success: false, error: 'User ID and Role are required' };

    const resolvedSchoolId = Number(school_id) || null;
    const rawRoleLower = String(role || '').trim().toLowerCase();

    // Persist in-app bell notification & emit real-time Socket.IO event BEFORE device-token checks
    // so users without push permissions/tokens still receive bell notifications.
    if (resolvedSchoolId && rawRoleLower !== 'saas_admin' && shouldPersistInApp(category, skipInbox)) {
      try {
        const normalizedRole = AppNotificationModel.normalizeRole(role);
        const eventKey = data?.eventKey || null;
        const savedNotification = await AppNotificationModel.createUserNotification({
          school_id: resolvedSchoolId,
          branch_id,
          user_id,
          role: normalizedRole,
          title,
          body,
          category,
          event_key: eventKey,
          data,
        });

        const socketHelpers = getSocketHelpers();
        if (socketHelpers && typeof socketHelpers.getIO === 'function') {
          try {
            const io = socketHelpers.getIO();
            io.to(socketHelpers.getUserRoom(resolvedSchoolId, normalizedRole, user_id)).emit(
              'notification_received',
              savedNotification
            );
          } catch (_) {
            // Socket.IO may not be initialized in standalone scripts/tests
          }
        }
      } catch (inAppErr) {
        console.warn('[PushNotificationService.sendToUser] In-app persistence failed:', inAppErr?.message);
      }
    }

    const activeDevices = await DeviceTokenModel.getActiveTokensForUser(user_id, role, resolvedSchoolId);
    if (!activeDevices || activeDevices.length === 0) {
      return { success: true, sentCount: 0, message: 'No active device tokens found for user' };
    }

    const filteredDevices = excludeEndpointHash
      ? activeDevices.filter((d) => d.endpoint_hash !== excludeEndpointHash)
      : activeDevices;

    const seenEndpoints = new Set();
    const uniqueDevices = [];
    for (const dev of filteredDevices) {
      if (isLegacyExpoToken(dev.device_type, dev.token)) {
        DeviceTokenModel.deactivateToken(dev.endpoint_hash).catch(() => {});
        continue;
      }
      const key = dev.endpoint_hash || dev.token;
      if (key && !seenEndpoints.has(key)) {
        seenEndpoints.add(key);
        uniqueDevices.push(dev);
      }
    }

    if (uniqueDevices.length === 0) {
      return { success: true, sentCount: 0, message: 'No active device tokens found for user' };
    }

    const enrichedData =
      resolvedSchoolId && data && !data.schoolId && !data.school_id
        ? { ...data, schoolId: String(resolvedSchoolId), school_id: String(resolvedSchoolId) }
        : data;

    const results = await Promise.allSettled(
      uniqueDevices.map((device) =>
        this.sendToDevice(device, {
          title,
          body,
          data: enrichedData,
          category,
        })
      )
    );

    let successful = 0;
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value?.success) {
        successful += 1;
      }
    }

    return {
      success: true,
      totalDevices: uniqueDevices.length,
      sentCount: successful,
      details: results,
    };
  }

  /**
   * Send Web Push notifications to active SaaS Super Admins & permitted Sub-Admins
   */
  static async sendToSaasAdmins({
    targetAdminIds = null,
    includeSuperAdmins = true,
    title,
    body,
    data = {},
    category = 'support_ticket',
  }) {
    const activeDevices = await DeviceTokenModel.getActiveWebTokensForSaasAdmins(
      targetAdminIds,
      includeSuperAdmins
    );
    if (!activeDevices || activeDevices.length === 0) {
      return { success: true, sentCount: 0, message: 'No active SaaS Admin web push tokens found' };
    }

    const seenEndpoints = new Set();
    const uniqueDevices = [];
    for (const dev of activeDevices) {
      const key = dev.endpoint_hash || dev.token;
      if (key && !seenEndpoints.has(key)) {
        seenEndpoints.add(key);
        uniqueDevices.push(dev);
      }
    }

    const results = await Promise.allSettled(
      uniqueDevices.map((device) =>
        this.sendToDevice(device, {
          title,
          body,
          data,
          category,
        })
      )
    );

    const successful = results.filter((r) => r.status === 'fulfilled' && r.value?.success).length;
    return {
      success: true,
      totalDevices: uniqueDevices.length,
      sentCount: successful,
      details: results,
    };
  }

  /**
   * Internal shared batch dispatcher:
   * - Deduplicates Web & Mobile devices and cleans up legacy Expo tokens
   * - Dispatches WebPush + 500-token FCM multicast chunks concurrently without any credit limits
   */
  static async _dispatchBatchDevices(
    activeDevices,
    {
      title,
      body,
      data = {},
      category = 'announcement',
      emptyMessage = 'No valid active devices found',
    }
  ) {
    const seenWebEndpoints = new Set();
    const webDevices = [];
    for (const d of activeDevices) {
      if (d.device_type === 'web') {
        const key = d.endpoint_hash || d.token;
        if (key && !seenWebEndpoints.has(key)) {
          seenWebEndpoints.add(key);
          webDevices.push(d);
        }
      }
    }

    const seenMobileTokens = new Set();
    const mobileTokens = [];
    const mobileTokenToRecord = new Map();

    for (const d of activeDevices) {
      if (d.device_type === 'android' || d.device_type === 'ios') {
        if (isLegacyExpoToken(d.device_type, d.token)) {
          DeviceTokenModel.deactivateToken(d.endpoint_hash).catch(() => {});
          continue;
        }

        if (d.token && !seenMobileTokens.has(d.token)) {
          seenMobileTokens.add(d.token);
          mobileTokens.push(d.token);
          mobileTokenToRecord.set(d.token, d);
        }
      }
    }

    const totalCandidateDevices = webDevices.length + mobileTokens.length;
    if (totalCandidateDevices === 0) {
      return { success: true, sentCount: 0, message: emptyMessage };
    }

    const webPromises = webDevices.map((device) =>
      this.sendToDevice(device, {
        title,
        body,
        data,
        category,
      })
    );

    const sanitizedData = sanitizeFcmData(data);
    sanitizedData.category = String(category);

    const mobileChunks = [];
    for (let i = 0; i < mobileTokens.length; i += 500) {
      mobileChunks.push(mobileTokens.slice(i, i + 500));
    }

    const mobilePromises = mobileChunks.map(async (tokensChunk) => {
      try {
        if (!firebaseMessaging) {
          return {
            success: false,
            successCount: 0,
            failureCount: tokensChunk.length,
            error: 'Firebase messaging not configured',
          };
        }

        const apnsAps = { sound: 'default' };
        if (data.badge !== undefined && Number.isFinite(Number(data.badge))) {
          apnsAps.badge = Number(data.badge);
        }

        const response = await firebaseMessaging.sendEachForMulticast({
          tokens: tokensChunk,
          notification: {
            title: title || 'Growvidya Announcement',
            body: body || '',
          },
          data: sanitizedData,
          android: {
            priority: 'high',
            notification: {
              sound: 'default',
              channelId: 'default',
              priority: 'high',
            },
          },
          apns: {
            payload: {
              aps: apnsAps,
            },
          },
        });

        for (let idx = 0; idx < response.responses.length; idx++) {
          const resp = response.responses[idx];
          if (!resp.success) {
            const errorCode = resp.error?.code;
            if (
              errorCode === 'messaging/registration-token-not-registered' ||
              errorCode === 'messaging/invalid-registration-token'
            ) {
              const rec = mobileTokenToRecord.get(tokensChunk[idx]);
              if (rec) {
                DeviceTokenModel.deactivateToken(rec.endpoint_hash).catch(() => {});
              }
            }
          }
        }

        return {
          success: true,
          successCount: response.successCount,
          failureCount: response.failureCount,
        };
      } catch (err) {
        console.error('[FCM Multicast Chunk Error]:', err.message);
        return { success: false, successCount: 0, failureCount: tokensChunk.length, error: err.message };
      }
    });

    const [webResults, mobileResults] = await Promise.all([
      Promise.allSettled(webPromises),
      Promise.allSettled(mobilePromises),
    ]);

    let webSentCount = 0;
    let mobileSentCount = 0;

    for (const r of webResults) {
      if (r.status === 'fulfilled' && r.value?.success) {
        webSentCount += 1;
      }
    }

    for (const r of mobileResults) {
      if (r.status === 'fulfilled') {
        mobileSentCount += Number(r.value?.successCount) || 0;
      }
    }

    const sentCount = webSentCount + mobileSentCount;

    return {
      success: true,
      totalDevices: webDevices.length + mobileTokens.length,
      sentCount,
      webCount: webDevices.length,
      mobileCount: mobileTokens.length,
      webResults,
      mobileResults,
    };
  }

  /**
   * Broadcast push notification to school/branch (or optional target roles)
   */
  static async sendToRoles({
    roles = null,
    school_id = null,
    branch_id = null,
    title,
    body,
    data = {},
    category = 'announcement',
    skipInbox = false,
  }) {
    const resolvedSchoolId = Number(school_id) || null;
    if (!resolvedSchoolId) return { success: false, error: 'Valid school_id is required' };

    // Persist in-app role broadcast & emit real-time Socket.IO event BEFORE device-token checks
    if (shouldPersistInApp(category, skipInbox)) {
      try {
        const eventKey = data?.eventKey || null;
        const { notification, normalizedRoles } =
          await AppNotificationModel.createRoleBroadcastNotification({
            school_id: resolvedSchoolId,
            branch_id,
            roles,
            title,
            body,
            category,
            event_key: eventKey,
            data,
          });

        const socketHelpers = getSocketHelpers();
        if (socketHelpers && typeof socketHelpers.getIO === 'function' && notification) {
          try {
            const io = socketHelpers.getIO();
            const cleanBranchId = DataScope.parseBranchId(notification.branch_id ?? branch_id);
            const payload = {
              ...notification,
              branch_id: cleanBranchId,
            };

            if (cleanBranchId) {
              // Strictly emit to branch-scoped rooms (+ SuperAdmin room when admin role is included)
              const targetRooms = new Set();
              if (normalizedRoles === null) {
                targetRooms.add(socketHelpers.getBranchRoom(resolvedSchoolId, cleanBranchId));
                targetRooms.add(socketHelpers.getSuperAdminRoom(resolvedSchoolId));
              } else {
                for (const r of normalizedRoles) {
                  targetRooms.add(socketHelpers.getBranchRoleRoom(resolvedSchoolId, cleanBranchId, r));
                }
                if (normalizedRoles.includes('admin')) {
                  targetRooms.add(socketHelpers.getSuperAdminRoom(resolvedSchoolId));
                }
              }
              const roomList = Array.from(targetRooms);
              if (roomList.length > 0) {
                let emitter = io;
                for (const rm of roomList) {
                  emitter = emitter.to(rm);
                }
                emitter.emit('notification_received', payload);
              }
            } else if (normalizedRoles === null) {
              io.to(`school_${resolvedSchoolId}`).emit('notification_received', payload);
            } else {
              let emitter = io;
              for (const r of normalizedRoles) {
                emitter = emitter.to(socketHelpers.getRoleRoom(resolvedSchoolId, r));
              }
              emitter.emit('notification_received', payload);
            }
          } catch (_) {
            // Socket.IO may not be initialized in standalone scripts/tests
          }
        }
      } catch (inAppErr) {
        console.warn('[PushNotificationService.sendToRoles] In-app persistence failed:', inAppErr?.message);
      }
    }

    const activeDevices = await DeviceTokenModel.getActiveTokensForRoles(roles, resolvedSchoolId, branch_id);
    if (!activeDevices || activeDevices.length === 0) {
      return { success: true, sentCount: 0, message: 'No active devices found for target roles' };
    }

    const enrichedData =
      resolvedSchoolId && data && !data.schoolId && !data.school_id
        ? { ...data, schoolId: String(resolvedSchoolId), school_id: String(resolvedSchoolId) }
        : data;

    return this._dispatchBatchDevices(activeDevices, {
      title,
      body,
      data: enrichedData,
      category,
      emptyMessage: 'No valid active devices found for target roles',
    });
  }

  /**
   * Broadcast push notification to targeted individual recipients ({ id, role })
   * Used for class/section targeted notices, specific staff, etc.
   */
  static async sendToTargetedRecipients({
    recipients = [],
    school_id = null,
    branch_id = null,
    title,
    body,
    data = {},
    category = 'announcement',
    skipInbox = false,
  }) {
    if (!recipients || recipients.length === 0) {
      return { success: true, sentCount: 0, message: 'No recipients provided' };
    }

    const resolvedSchoolId = Number(school_id) || null;
    if (!resolvedSchoolId) return { success: false, error: 'Valid school_id is required' };

    // Persist in-app targeted notifications & emit real-time Socket.IO events BEFORE device-token checks
    if (shouldPersistInApp(category, skipInbox)) {
      try {
        const eventKey = data?.eventKey || null;
        const createdItems = await AppNotificationModel.createTargetedNotifications({
          school_id: resolvedSchoolId,
          branch_id,
          recipients,
          title,
          body,
          category,
          event_key: eventKey,
          data,
        });

        const socketHelpers = getSocketHelpers();
        if (socketHelpers && typeof socketHelpers.getIO === 'function' && createdItems.length > 0) {
          try {
            const io = socketHelpers.getIO();
            for (const item of createdItems) {
              io.to(socketHelpers.getUserRoom(resolvedSchoolId, item.role, item.user_id)).emit(
                'notification_received',
                item.notification
              );
            }
          } catch (_) {
            // Socket.IO may not be initialized in standalone scripts/tests
          }
        }
      } catch (inAppErr) {
        console.warn(
          '[PushNotificationService.sendToTargetedRecipients] In-app persistence failed:',
          inAppErr?.message
        );
      }
    }

    const activeDevices = await DeviceTokenModel.getActiveTokensForTargetedRecipients(
      recipients,
      resolvedSchoolId,
      branch_id
    );
    if (!activeDevices || activeDevices.length === 0) {
      return { success: true, sentCount: 0, message: 'No active devices found for targeted recipients' };
    }

    const enrichedData =
      resolvedSchoolId && data && !data.schoolId && !data.school_id
        ? { ...data, schoolId: String(resolvedSchoolId), school_id: String(resolvedSchoolId) }
        : data;

    return this._dispatchBatchDevices(activeDevices, {
      title,
      body,
      data: enrichedData,
      category,
      emptyMessage: 'No valid active devices found for targeted recipients',
    });
  }
}

PushNotificationService.resolveWebNotificationUrl = resolveWebNotificationUrl;
PushNotificationService.resolveWebNotificationIcon = resolveWebNotificationIcon;
PushNotificationService.isLegacyExpoToken = isLegacyExpoToken;

module.exports = PushNotificationService;
