const { Server } = require('socket.io');
const { verifyToken } = require('../utils/jwt.util');
const { pool } = require('../config/db.config');
const SubscriptionModel = require('../models/subscription.model');
const MessageModel = require('../models/message.model');
const PushNotificationService = require('./pushNotification.service');
const SessionRevocationService = require('./sessionRevocation.service');
const { resolveActiveStudentRecord } = require('../utils/studentSession.util');

let io = null;

// Tenant-isolated map: schoolId (number) -> Map(key = "${role}_${userId}" -> Set of socket.id strings)
const onlineUsersBySchool = new Map();

function getSchoolOnlineMap(schoolId, createIfMissing = false) {
  const sid = Number(schoolId);
  if (!sid) return null;
  let map = onlineUsersBySchool.get(sid);
  if (!map && createIfMissing) {
    map = new Map();
    onlineUsersBySchool.set(sid, map);
  }
  return map || null;
}

function getUserRoom(schoolId, role, userId) {
  return `school_${Number(schoolId)}_user_${String(role).toLowerCase()}_${Number(userId)}`;
}

function getRoleRoom(schoolId, role) {
  return `school_${Number(schoolId)}_role_${String(role).toLowerCase()}`;
}

/**
 * Check if communication is allowed between two roles
 */
function isCommunicationAllowed(senderRole, receiverRole) {
  const s = String(senderRole).toLowerCase();
  const r = String(receiverRole).toLowerCase();

  // Admin / Staff <-> Admin / Staff (internal staff communication)
  if (s === 'admin' && r === 'admin') return true;

  // Admin / Staff <-> Teacher
  if (s === 'admin' && r === 'teacher') return true;
  if (s === 'teacher' && r === 'admin') return true;

  // Admin / Staff <-> Parent
  if (s === 'admin' && r === 'parent') return true;
  if (s === 'parent' && r === 'admin') return true;

  // Admin / Staff <-> Student
  if (s === 'admin' && r === 'student') return true;
  if (s === 'student' && r === 'admin') return true;

  // Teacher <-> Teacher
  if (s === 'teacher' && r === 'teacher') return true;

  // Teacher <-> Parent
  if (s === 'teacher' && r === 'parent') return true;
  if (s === 'parent' && r === 'teacher') return true;

  // Teacher <-> Student
  if (s === 'teacher' && r === 'student') return true;
  if (s === 'student' && r === 'teacher') return true;

  return false;
}

/**
 * Initialize Socket.IO Server
 */
function initSocket(server, config = {}) {
  const allowedOrigins = Array.isArray(config?.corsOrigins) ? config.corsOrigins : [];

  io = new Server(server, {
    cors: {
      origin: allowedOrigins,
      credentials: true,
      methods: ['GET', 'POST'],
    },
    pingTimeout: 60000,
    pingInterval: 25000,
  });

  // Socket Authentication, Tenant & Subscription Guard Middleware
  io.use(async (socket, next) => {
    try {
      let token =
        socket.handshake.auth?.token ||
        socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, '') ||
        socket.handshake.query?.token;

      // Also check cookies if passed in handshake headers
      if ((!token || token === 'cookie_session') && socket.handshake.headers?.cookie) {
        const cookieStr = socket.handshake.headers.cookie;
        const cookieMatch = cookieStr.match(
          /(?:growvidya_admin_session|growvidya_teacher_session|growvidya_parent_session|growvidya_student_session|growvidya_session|token)=([^;]+)/
        );
        if (cookieMatch) {
          token = decodeURIComponent(cookieMatch[1]);
        }
      }

      if (!token) {
        return next(new Error('Authentication failed: Missing token'));
      }

      const decoded = verifyToken(token);
      if (!decoded) {
        return next(new Error('Authentication failed: Invalid or expired token'));
      }

      if (decoded.sid && SessionRevocationService.isSessionFamilyRevoked(decoded.sid)) {
        return next(new Error('Authentication failed: Session has been signed out'));
      }

      const sessionPortal = decoded.portalType || 'AdminPortal';
      const sessionActorId =
        sessionPortal === 'ParentPortal'
          ? Number(decoded.parentAccountId || decoded.parentId || decoded.userId || decoded.id)
          : Number(decoded.userId || decoded.studentId || decoded.teacherId || decoded.parentId || decoded.id);
      if (SessionRevocationService.isTokenRevoked(sessionPortal, sessionActorId, decoded.iat)) {
        return next(new Error('Authentication failed: Session invalidated'));
      }

      if (decoded.portalType === 'SaaSAdminPortal') {
        return next(new Error('SaaS Admin portal does not use school chat sockets'));
      }

      const schoolId = Number(decoded.schoolId || decoded.school_id);
      if (!schoolId || schoolId <= 0) {
        return next(new Error('Authentication failed: Missing school tenant context'));
      }

      // Normalize user role
      let role = 'admin';
      const rawRole = (decoded.roleName || decoded.portalType || '').toLowerCase();
      if (rawRole.includes('teacher')) role = 'teacher';
      else if (rawRole.includes('parent')) role = 'parent';
      else if (rawRole.includes('student')) role = 'student';
      else role = 'admin';

      let userId = Number(
        decoded.userId || decoded.teacherId || decoded.parentId || decoded.studentId || decoded.id
      );

      if (!userId) {
        return next(new Error('Authentication failed: Invalid user ID'));
      }

      // Verify school is active & has an active/trial subscription
      const [schoolRows] = await pool.query(
        'SELECT status FROM school_master WHERE id = ? LIMIT 1',
        [schoolId]
      );
      if (!schoolRows.length || Number(schoolRows[0].status) !== 1) {
        return next(new Error('Access denied: School account is inactive'));
      }

      const sub = await SubscriptionModel.getSchoolSubscription(schoolId);
      if (
        !sub ||
        sub.isExpired ||
        ['expired', 'suspended', 'pending', 'rejected'].includes(String(sub.liveStatus || sub.status || '').toLowerCase())
      ) {
        return next(new Error('Subscription inactive: Real-time messaging is paused'));
      }

      let branchId = Number(decoded.branchId || decoded.branch_id) || null;
      let email = decoded.email || decoded.email_address || '';
      let name = `${decoded.firstName || decoded.first_name || ''} ${decoded.lastName || decoded.last_name || ''}`.trim();

      // For students, remap promoted JWTs to the latest active student_master record
      // so reconnecting Socket.IO joins the new active student room immediately.
      if (role === 'student') {
        const resolved = await resolveActiveStudentRecord(
          decoded.studentId || userId,
          schoolId,
          decoded.admissionNumber || decoded.admission_number || null
        );
        if (resolved.status !== 'active' || !resolved.student) {
          return next(new Error('Access denied: Student account is inactive or not found'));
        }
        userId = Number(resolved.student.id);
        if (resolved.student.branch_id) {
          branchId = Number(resolved.student.branch_id);
        }
        if (resolved.student.email_address) {
          email = resolved.student.email_address;
        }
        const liveName = `${resolved.student.first_name || ''} ${resolved.student.last_name || ''}`.trim();
        if (liveName) {
          name = liveName;
        }
      }

      socket.user = {
        userId,
        role,
        schoolId,
        branchId,
        email,
        name,
      };

      next();
    } catch (err) {
      console.error('[Socket Auth Error]:', err.message);
      next(new Error('Socket authentication error'));
    }
  });

  io.on('connection', (socket) => {
    const { userId, role, schoolId, branchId } = socket.user;
    const userRoom = getUserRoom(schoolId, role, userId);
    const roleRoom = getRoleRoom(schoolId, role);
    const schoolRoom = `school_${schoolId}`;
    const userKey = `${role}_${userId}`;

    socket.join(userRoom);
    socket.join(roleRoom);
    socket.join(schoolRoom);

    // Track online presence scoped strictly to this school
    const schoolMap = getSchoolOnlineMap(schoolId, true);
    const userSockets = schoolMap.get(userKey) || new Set();
    const isFirstConnection = userSockets.size === 0;
    userSockets.add(socket.id);
    schoolMap.set(userKey, userSockets);

    // If first socket connection, notify others in the same school
    if (isFirstConnection) {
      socket.to(schoolRoom).emit('user_online', { userId, role });
    }

    // Send current list of online users in THIS school only
    const currentOnline = Array.from(schoolMap.keys());
    socket.emit('online_users_list', currentOnline);

    // Event: send_message
    socket.on('send_message', async (payload, callback) => {
      try {
        const { receiverId, receiverRole, message, file, fileType } = payload || {};

        if (!receiverId || !receiverRole) {
          if (typeof callback === 'function') {
            return callback({ success: false, error: 'Recipient ID and role are required.' });
          }
          return;
        }

        if (!message && !file) {
          if (typeof callback === 'function') {
            return callback({ success: false, error: 'Message content or file attachment is required.' });
          }
          return;
        }

        const normalizedReceiverRole = String(receiverRole).toLowerCase();
        const numericReceiverId = Number(receiverId);

        // Enforce communication matrix
        if (!isCommunicationAllowed(role, normalizedReceiverRole)) {
          const err = `Direct chat between ${role} and ${normalizedReceiverRole} is not permitted.`;
          if (typeof callback === 'function') {
            return callback({ success: false, error: err });
          }
          return socket.emit('chat_error', { message: err });
        }

        // Enforce same-school recipient membership
        const recipientBelongsToSchool = await MessageModel.isUserInSchool(
          schoolId,
          normalizedReceiverRole,
          numericReceiverId
        );
        if (!recipientBelongsToSchool) {
          const err = 'Recipient not found in your school.';
          if (typeof callback === 'function') {
            return callback({ success: false, error: err });
          }
          return socket.emit('chat_error', { message: err });
        }

        // Persist message to database
        const savedMessage = await MessageModel.saveMessage({
          school_id: schoolId,
          branch_id: branchId,
          sender: userId,
          sender_role: role,
          reciver: numericReceiverId,
          receiver_role: normalizedReceiverRole,
          message: message ? String(message) : '',
          file: file || null,
          file_type: fileType || null,
        });

        // Attach sender name for client notification
        savedMessage.sender_name = socket.user?.name || `${role.charAt(0).toUpperCase() + role.slice(1)}`;

        // Target tenant-isolated recipient room
        const receiverRoom = getUserRoom(schoolId, normalizedReceiverRole, numericReceiverId);

        // Emit real-time message to recipient
        io.to(receiverRoom).emit('receive_message', savedMessage);

        // Also broadcast to other sockets of the sender
        socket.to(userRoom).emit('message_sent', savedMessage);

        // Dispatch background push notification
        const messagePreview = message
          ? (String(message).length > 100 ? String(message).substring(0, 97) + '...' : String(message))
          : (file ? '📎 Sent an attachment' : 'Sent you a message');

        let targetPath = null;
        if (normalizedReceiverRole === 'teacher') targetPath = '/teacher/messages';
        else if (normalizedReceiverRole === 'student') targetPath = '/student/messages';
        else if (normalizedReceiverRole === 'parent') targetPath = '/parent/messages';
        else if (normalizedReceiverRole === 'admin') targetPath = '/admin/message';

        PushNotificationService.sendToUser({
          school_id: schoolId,
          user_id: numericReceiverId,
          role: normalizedReceiverRole,
          title: savedMessage.sender_name || 'New Message',
          body: messagePreview,
          data: {
            type: 'chat',
            messageId: savedMessage.id,
            eventKey: `chat_msg_${savedMessage.id}`,
            senderId: userId,
            senderRole: role,
            senderName: savedMessage.sender_name,
            ...(targetPath ? { url: `${targetPath}?contactId=${userId}&contactRole=${role}` } : {}),
          },
          category: 'chat',
        }).catch((err) => console.warn('[Socket Push Error]:', err?.message));

        if (typeof callback === 'function') {
          callback({ success: true, data: savedMessage });
        }
      } catch (err) {
        console.error('[Socket send_message error]:', err);
        if (typeof callback === 'function') {
          callback({ success: false, error: 'Failed to send message.' });
        }
      }
    });

    // Event: typing
    socket.on('typing', ({ receiverId, receiverRole }) => {
      if (!receiverId || !receiverRole) return;
      const receiverRoom = getUserRoom(schoolId, receiverRole, receiverId);
      socket.to(receiverRoom).emit('user_typing', {
        senderId: userId,
        senderRole: role,
      });
    });

    // Event: stop_typing
    socket.on('stop_typing', ({ receiverId, receiverRole }) => {
      if (!receiverId || !receiverRole) return;
      const receiverRoom = getUserRoom(schoolId, receiverRole, receiverId);
      socket.to(receiverRoom).emit('user_stop_typing', {
        senderId: userId,
        senderRole: role,
      });
    });

    // Event: mark_read
    socket.on('mark_read', async ({ senderId, senderRole }, callback) => {
      try {
        if (!senderId || !senderRole) return;
        const normalizedSenderRole = String(senderRole).toLowerCase();

        await MessageModel.markMessagesAsRead({
          school_id: schoolId,
          currentUserId: userId,
          currentUserRole: role,
          senderId: Number(senderId),
          senderRole: normalizedSenderRole,
        });

        const { unreadCount, unreadConversations } = await MessageModel.getUnreadSummary({
          school_id: schoolId,
          userId,
          role,
        });

        const senderRoom = getUserRoom(schoolId, normalizedSenderRole, senderId);
        io.to(senderRoom).emit('messages_read', {
          readerId: userId,
          readerRole: role,
        });

        socket.to(userRoom).emit('unread_count_updated', {
          senderId: Number(senderId),
          senderRole: normalizedSenderRole,
          unreadCount,
          unreadConversations,
        });

        if (typeof callback === 'function') {
          callback({ success: true, unreadCount, unreadConversations });
        }
      } catch (err) {
        console.error('[Socket mark_read error]:', err);
        if (typeof callback === 'function') {
          callback({ success: false, error: 'Failed to mark messages read.' });
        }
      }
    });

    // Event: delete_message
    socket.on('delete_message', async ({ messageId }, callback) => {
      try {
        if (!messageId) {
          if (typeof callback === 'function') {
            return callback({ success: false, error: 'Message ID is required' });
          }
          return;
        }

        const result = await MessageModel.deleteMessage({
          school_id: schoolId,
          messageId,
          userId,
          role,
        });

        if (!result.success) {
          if (typeof callback === 'function') {
            return callback({ success: false, error: result.message });
          }
          return;
        }

        const { deletedMessage } = result;
        const senderRoom = getUserRoom(schoolId, deletedMessage.sender_role, deletedMessage.sender);
        const receiverRoom = getUserRoom(schoolId, deletedMessage.receiver_role, deletedMessage.reciver);

        const deletePayload = {
          messageId: deletedMessage.id,
          senderId: deletedMessage.sender,
          senderRole: deletedMessage.sender_role,
          receiverId: deletedMessage.reciver,
          receiverRole: deletedMessage.receiver_role,
        };

        io.to(senderRoom).emit('message_deleted', deletePayload);
        io.to(receiverRoom).emit('message_deleted', deletePayload);

        if (typeof callback === 'function') {
          callback({ success: true, data: deletePayload });
        }
      } catch (err) {
        console.error('[Socket delete_message error]:', err);
        if (typeof callback === 'function') {
          callback({ success: false, error: 'Failed to delete message.' });
        }
      }
    });

    // Event: disconnect
    socket.on('disconnect', () => {
      const currentSchoolMap = getSchoolOnlineMap(schoolId, false);
      if (currentSchoolMap) {
        const sockets = currentSchoolMap.get(userKey);
        if (sockets) {
          sockets.delete(socket.id);
          if (sockets.size === 0) {
            currentSchoolMap.delete(userKey);
            socket.to(schoolRoom).emit('user_offline', { userId, role });
          }
        }
        if (currentSchoolMap.size === 0) {
          onlineUsersBySchool.delete(Number(schoolId));
        }
      }
    });
  });

  return io;
}

/**
 * Get Socket.IO instance
 */
function getIO() {
  if (!io) {
    throw new Error('Socket.IO is not initialized!');
  }
  return io;
}

/**
 * Check if a specific user is currently online within their school tenant
 */
function isUserOnline(role, userId, schoolId = null) {
  const userKey = `${String(role).toLowerCase()}_${Number(userId)}`;
  if (schoolId) {
    const schoolMap = getSchoolOnlineMap(schoolId, false);
    return Boolean(schoolMap && schoolMap.has(userKey) && schoolMap.get(userKey).size > 0);
  }
  for (const schoolMap of onlineUsersBySchool.values()) {
    if (schoolMap.has(userKey) && schoolMap.get(userKey).size > 0) {
      return true;
    }
  }
  return false;
}

module.exports = {
  initSocket,
  getIO,
  getUserRoom,
  getRoleRoom,
  isUserOnline,
  isCommunicationAllowed,
};
