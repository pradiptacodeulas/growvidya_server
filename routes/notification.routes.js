const express = require('express');
const router = express.Router();
const authMiddleware = require('../middlewares/auth.middleware');
const NotificationController = require('../controllers/notification.controller');

// Public route to retrieve VAPID public key for Web PushManager subscription
router.get('/vapid-public-key', NotificationController.getVapidPublicKey);

// Authenticated routes to register, revoke, and self-test push notification tokens
router.post('/device-token', authMiddleware, NotificationController.registerDeviceToken);
router.delete('/device-token', authMiddleware, NotificationController.unregisterDeviceToken);
router.post('/test', authMiddleware, NotificationController.sendTestPush);

// Authenticated in-app notification bell inbox & badge endpoints
router.get('/', authMiddleware, NotificationController.listNotifications);
router.get('/unread-count', authMiddleware, NotificationController.getUnreadCount);
router.get('/badge-counts', authMiddleware, NotificationController.getBadgeCounts);

// Bulk read-all (registered BEFORE /:id/* routes)
router.patch('/read-all', authMiddleware, NotificationController.markAllAsRead);
router.post('/read-all', authMiddleware, NotificationController.markAllAsRead);

// Per-notification read / unread / dismiss actions
router.patch('/:id/read', authMiddleware, NotificationController.markAsRead);
router.post('/:id/read', authMiddleware, NotificationController.markAsRead);
router.patch('/:id/unread', authMiddleware, NotificationController.markAsUnread);
router.post('/:id/unread', authMiddleware, NotificationController.markAsUnread);
router.delete('/:id', authMiddleware, NotificationController.dismissNotification);

module.exports = router;
