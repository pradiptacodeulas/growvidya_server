const { Server } = require('socket.io');
const { verifyToken } = require('../utils/jwt.util');
const { pool } = require('../config/db.config');
const SubscriptionModel = require('../models/subscription.model');
const MessageModel = require('../models/message.model');
const PushNotificationService = require('./pushNotification.service');
const SessionRevocationService = require('./sessionRevocation.service');
const { resolveActiveStudentRecord } = require('../utils/studentSession.util');
const DataScope = require('../utils/dataScope.util');

let io = null;

// Tenant-isolated map:
// schoolId (number) -> Map(key = "${role}_${userId}" -> { sockets: Set<string>, branchId: number|null, isSuperAdmin: boolean, role: string, userId: number })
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

function getBranchRoom(schoolId, branchId) {
  return `school_${Number(schoolId)}_branch_${Number(branchId)}`;
}

function getBranchRoleRoom(schoolId, branchId, role) {
  return `school_${Number(schoolId)}_branch_${Number(branchId)}_role_${String(role).toLowerCase()}`;
}

function getSuperAdminRoom(schoolId) {
  return `school_${Number(schoolId)}_superadmin`;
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
        'SELECT status, registration_type FROM school_master WHERE id = ? LIMIT 1',
        [schoolId]
      );
      if (!schoolRows.length || Number(schoolRows[0].status) !== 1) {
        return next(new Error('Access denied: School account is inactive'));
      }
      const registrationType = String(schoolRows[0].registration_type || 'single').toLowerCase();

      const sub = await SubscriptionModel.getSchoolSubscription(schoolId);
      if (
        !sub ||
        sub.isExpired ||
        ['expired', 'suspended', 'pending', 'rejected'].includes(String(sub.liveStatus || sub.status || '').toLowerCase())
      ) {
        return next(new Error('Subscription inactive: Real-time messaging is paused'));
      }

      let branchId = null;
      let isSuperAdmin = false;
      let email = decoded.email || decoded.email_address || '';
      let name = `${decoded.firstName || decoded.first_name || ''} ${decoded.lastName || decoded.last_name || ''}`.trim();
      let siblingUserIds = [];
      let siblingBranchIds = [];

      // Live DB verification for status, branch_id, and SuperAdmin role across ALL portals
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
        branchId = DataScope.parseBranchId(resolved.student.branch_id);
        if (resolved.student.email_address) {
          email = resolved.student.email_address;
        }
        const liveName = `${resolved.student.first_name || ''} ${resolved.student.last_name || ''}`.trim();
        if (liveName) {
          name = liveName;
        }
      } else if (role === 'teacher') {
        const [tRows] = await pool.query(
          'SELECT id, branch_id, status, first_name, last_name, email_address FROM teacher_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1',
          [userId, schoolId]
        );
        if (!tRows || tRows.length === 0) {
          return next(new Error('Access denied: Teacher account not found'));
        }
        const tStatus = tRows[0].status;
        const isTeacherActive =
          (typeof tStatus === 'string' && tStatus.trim().toLowerCase() === 'active') ||
          Number(tStatus) === 1;
        if (!isTeacherActive) {
          return next(new Error('Access denied: Teacher account is inactive'));
        }
        branchId = DataScope.parseBranchId(tRows[0].branch_id);
        if (tRows[0].email_address) email = tRows[0].email_address;
        const liveName = `${tRows[0].first_name || ''} ${tRows[0].last_name || ''}`.trim();
        if (liveName) name = liveName;
      } else if (role === 'parent') {
        const [pRows] = await pool.query(
          'SELECT id, parent_id, branch_id, status, first_name, last_name FROM parent_info WHERE id = ? AND school_id = ? LIMIT 1',
          [userId, schoolId]
        );
        if (!pRows || pRows.length === 0 || Number(pRows[0].status) !== 1) {
          return next(new Error('Access denied: Parent account is inactive or not found'));
        }
        if (decoded.parentAccountId && Number(pRows[0].parent_id) !== Number(decoded.parentAccountId)) {
          return next(new Error('Access denied: Parent session mismatch'));
        }
        branchId = DataScope.parseBranchId(pRows[0].branch_id);
        if (!branchId) {
          const [childRows] = await pool.query(
            `SELECT s.branch_id
             FROM student_to_parent stp
             JOIN student_master s ON stp.student_id = s.id
             WHERE (stp.father_id = ? OR stp.mother_id = ? OR stp.guardian_id = ?)
               AND s.school_id = ? AND (s.status = 1 OR s.status = '1') AND s.branch_id IS NOT NULL
             ORDER BY s.id ASC LIMIT 1`,
            [userId, userId, userId, schoolId]
          );
          if (childRows && childRows.length > 0) {
            branchId = DataScope.parseBranchId(childRows[0].branch_id);
          }
        }
        const liveName = `${pRows[0].first_name || ''} ${pRows[0].last_name || ''}`.trim();
        if (liveName) name = liveName;

        const sibUserSet = new Set([userId]);
        const sibBranchSet = new Set();
        if (branchId) sibBranchSet.add(branchId);

        const parentAccountId = pRows[0].parent_id ? Number(pRows[0].parent_id) : null;
        if (parentAccountId && parentAccountId > 0) {
          const [sibRows] = await pool.query(
            'SELECT id, branch_id FROM parent_info WHERE parent_id = ? AND school_id = ? AND status = 1',
            [parentAccountId, schoolId]
          );
          for (const sib of sibRows || []) {
            const sibId = Number(sib.id);
            if (sibId > 0) sibUserSet.add(sibId);
            const sibBid = DataScope.parseBranchId(sib.branch_id);
            if (sibBid) sibBranchSet.add(sibBid);
          }
        }
        siblingUserIds = Array.from(sibUserSet);
        siblingBranchIds = Array.from(sibBranchSet);
      } else {
        // Admin / Staff (user_master)
        const [uRows] = await pool.query(
          'SELECT id, branch_id, admin_type, status, first_name, last_name, email FROM user_master WHERE id = ? AND school_id = ? LIMIT 1',
          [userId, schoolId]
        );
        if (!uRows || uRows.length === 0 || Number(uRows[0].status) !== 1) {
          return next(new Error('Access denied: Account is inactive or not found'));
        }
        isSuperAdmin = Number(uRows[0].admin_type) === 1;
        branchId = isSuperAdmin ? null : DataScope.parseBranchId(uRows[0].branch_id);
        if (uRows[0].email) email = uRows[0].email;
        const liveName = `${uRows[0].first_name || ''} ${uRows[0].last_name || ''}`.trim();
        if (liveName) name = liveName;
      }

      // Single-branch fallback & multi-branch fail-closed verification for non-SuperAdmins
      if (!isSuperAdmin && !branchId) {
        if (registrationType !== 'multiple') {
          branchId = await DataScope.getMainBranchId(schoolId);
        } else if (role !== 'parent') {
          return next(new Error('Access denied: Account is not assigned to an active campus branch'));
        }
      }

      if (!isSuperAdmin && branchId) {
        const [bRows] = await pool.query(
          'SELECT id, status FROM branch_master WHERE id = ? AND school_id = ? AND status != 4 LIMIT 1',
          [branchId, schoolId]
        );
        if (!bRows || bRows.length === 0) {
          return next(new Error('Access denied: Assigned branch is invalid or removed'));
        }
        if (role !== 'parent' && Number(bRows[0].status) !== 1) {
          return next(new Error('Access denied: Assigned campus branch is inactive'));
        }
      }

      if (role === 'parent') {
        if (!siblingUserIds.includes(userId)) siblingUserIds.push(userId);
        if (branchId && !siblingBranchIds.includes(branchId)) siblingBranchIds.push(branchId);
      }

      socket.user = {
        userId,
        role,
        schoolId,
        branchId,
        isSuperAdmin,
        email,
        name,
        siblingUserIds,
        siblingBranchIds,
      };

      next();
    } catch (err) {
      console.error('[Socket Auth Error]:', err.message);
      next(new Error('Socket authentication error'));
    }
  });

  io.on('connection', (socket) => {
    const { userId, role, schoolId, branchId, isSuperAdmin } = socket.user;
    const userRoom = getUserRoom(schoolId, role, userId);
    const roleRoom = getRoleRoom(schoolId, role);
    const schoolRoom = `school_${schoolId}`;
    const superAdminRoom = getSuperAdminRoom(schoolId);
    const branchRoom = branchId ? getBranchRoom(schoolId, branchId) : null;
    const branchRoleRoom = branchId ? getBranchRoleRoom(schoolId, branchId, role) : null;
    const userKey = `${role}_${userId}`;

    socket.join(userRoom);
    socket.join(roleRoom);
    socket.join(schoolRoom);
    if (branchRoom) socket.join(branchRoom);
    if (branchRoleRoom) socket.join(branchRoleRoom);
    if (isSuperAdmin) socket.join(superAdminRoom);

    for (const sibId of socket.user.siblingUserIds || []) {
      const parsedSibId = Number(sibId);
      if (parsedSibId > 0) {
        socket.join(getUserRoom(schoolId, role, parsedSibId));
      }
    }

    if (role === 'parent') {
      for (const bId of socket.user.siblingBranchIds || []) {
        const parsedBranchId = Number(bId);
        if (parsedBranchId > 0) {
          socket.join(getBranchRoom(schoolId, parsedBranchId));
          socket.join(getBranchRoleRoom(schoolId, parsedBranchId, 'parent'));
        }
      }
    }

    // Track online presence scoped strictly to this school + branch metadata
    const schoolMap = getSchoolOnlineMap(schoolId, true);
    let entry = schoolMap.get(userKey);
    const isFirstConnection = !entry || entry.sockets.size === 0;
    if (!entry) {
      entry = {
        sockets: new Set(),
        branchId: branchId || null,
        isSuperAdmin: Boolean(isSuperAdmin),
        role,
        userId,
      };
      schoolMap.set(userKey, entry);
    } else {
      entry.branchId = branchId || null;
      entry.isSuperAdmin = Boolean(isSuperAdmin);
    }
    entry.sockets.add(socket.id);

    // If first socket connection, notify only authorized peers (branch-scoped + SuperAdmins)
    if (isFirstConnection) {
      if (isSuperAdmin) {
        socket.to(schoolRoom).emit('user_online', { userId, role });
      } else if (branchRoom) {
        socket.to(branchRoom).to(superAdminRoom).emit('user_online', { userId, role });
      } else {
        socket.to(superAdminRoom).emit('user_online', { userId, role });
      }
    }

    // Send current list of online users visible to this socket (SuperAdmin sees all; branch users see own branch + SuperAdmins)
    const currentOnline = [];
    for (const [key, info] of schoolMap.entries()) {
      if (!info || info.sockets.size === 0) continue;
      if (
        isSuperAdmin ||
        info.isSuperAdmin ||
        (branchId && info.branchId && Number(info.branchId) === Number(branchId))
      ) {
        currentOnline.push(key);
      }
    }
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

        // Enforce same-school + same-branch recipient membership (SuperAdmin exempt from branch check)
        const recipientBelongsToScope = await MessageModel.isUserInSchool(
          schoolId,
          normalizedReceiverRole,
          numericReceiverId,
          { branchId, isSuperAdmin }
        );
        if (!recipientBelongsToScope) {
          const err = 'Recipient not found in your school/branch.';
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
          branch_id: branchId,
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
    socket.on('typing', async ({ receiverId, receiverRole } = {}) => {
      try {
        if (!receiverId || !receiverRole) return;
        const normalizedReceiverRole = String(receiverRole).toLowerCase();
        const numericReceiverId = Number(receiverId);
        if (!numericReceiverId || !isCommunicationAllowed(role, normalizedReceiverRole)) return;
        const allowed = await MessageModel.isUserInSchool(
          schoolId,
          normalizedReceiverRole,
          numericReceiverId,
          { branchId, isSuperAdmin }
        );
        if (!allowed) return;
        const receiverRoom = getUserRoom(schoolId, normalizedReceiverRole, numericReceiverId);
        socket.to(receiverRoom).emit('user_typing', {
          senderId: userId,
          senderRole: role,
        });
      } catch (_) {}
    });

    // Event: stop_typing
    socket.on('stop_typing', async ({ receiverId, receiverRole } = {}) => {
      try {
        if (!receiverId || !receiverRole) return;
        const normalizedReceiverRole = String(receiverRole).toLowerCase();
        const numericReceiverId = Number(receiverId);
        if (!numericReceiverId || !isCommunicationAllowed(role, normalizedReceiverRole)) return;
        const allowed = await MessageModel.isUserInSchool(
          schoolId,
          normalizedReceiverRole,
          numericReceiverId,
          { branchId, isSuperAdmin }
        );
        if (!allowed) return;
        const receiverRoom = getUserRoom(schoolId, normalizedReceiverRole, numericReceiverId);
        socket.to(receiverRoom).emit('user_stop_typing', {
          senderId: userId,
          senderRole: role,
        });
      } catch (_) {}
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
          branchId,
          isSuperAdmin,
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
        const userEntry = currentSchoolMap.get(userKey);
        if (userEntry && userEntry.sockets) {
          userEntry.sockets.delete(socket.id);
          if (userEntry.sockets.size === 0) {
            currentSchoolMap.delete(userKey);
            if (isSuperAdmin) {
              socket.to(schoolRoom).emit('user_offline', { userId, role });
            } else if (branchRoom) {
              socket.to(branchRoom).to(superAdminRoom).emit('user_offline', { userId, role });
            } else {
              socket.to(superAdminRoom).emit('user_offline', { userId, role });
            }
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
    const entry = schoolMap ? schoolMap.get(userKey) : null;
    return Boolean(entry && entry.sockets && entry.sockets.size > 0);
  }
  for (const schoolMap of onlineUsersBySchool.values()) {
    const entry = schoolMap.get(userKey);
    if (entry && entry.sockets && entry.sockets.size > 0) {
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
  getBranchRoom,
  getBranchRoleRoom,
  getSuperAdminRoom,
  isUserOnline,
  isCommunicationAllowed,
};
