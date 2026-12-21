const MessageModel = require('../models/message.model');
const ApiResponse = require('../utils/api.response');
const DataScope = require('../utils/dataScope.util');
const { getIO, getUserRoom, isUserOnline, isCommunicationAllowed } = require('../services/socket.service');
const PushNotificationService = require('../services/pushNotification.service');

class MessageController {
  /**
   * Helper to normalize user payload from req.user using verified DataScope (never raw x-branch-id)
   */
  static extractUserInfo(req) {
    const scope = DataScope.getDataScope(req);
    const user = req.user || {};
    let role = 'admin';
    const rawRole = (user.roleName || user.portalType || '').toLowerCase();
    if (rawRole.includes('teacher')) role = 'teacher';
    else if (rawRole.includes('parent')) role = 'parent';
    else if (rawRole.includes('student')) role = 'student';
    else role = 'admin';

    const userId = Number(
      user.userId || user.teacherId || user.parentId || user.studentId || user.id
    );
    if (!userId) {
      const err = new Error('User identity required');
      err.statusCode = 401;
      throw err;
    }

    return {
      userId,
      role,
      schoolId: scope.schoolId,
      branchId: scope.branchId,
      isSuperAdmin: scope.isSuperAdmin,
    };
  }

  /**
   * Get all permitted contacts for the current user
   */
  static async getContacts(req, res, next) {
    try {
      const { userId, role, schoolId, branchId } = MessageController.extractUserInfo(req);

      const contacts = await MessageModel.getContactsForUser({
        school_id: schoolId,
        branch_id: branchId,
        userId,
        role,
      });

      // Enrich with real-time online status
      const enrichedContacts = contacts.map((c) => ({
        ...c,
        is_online: isUserOnline(c.role, c.id, schoolId),
      }));

      return ApiResponse.success(res, 'Contacts retrieved successfully.', enrichedContacts);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get chat history with a specific contact
   */
  static async getConversation(req, res, next) {
    try {
      const { userId, role, schoolId, branchId, isSuperAdmin } = MessageController.extractUserInfo(req);
      const contactId = Number(req.params.contactId || req.query.contactId);
      const contactRole = String(req.params.contactRole || req.query.contactRole || '').toLowerCase();
      const limit = Number(req.query.limit) || 100;
      const offset = Number(req.query.offset) || 0;

      if (!contactId || !contactRole) {
        return ApiResponse.error(res, 'Contact ID and contact role are required.', null, 400);
      }

      if (!isCommunicationAllowed(role, contactRole)) {
        return ApiResponse.error(
          res,
          `Communication between ${role} and ${contactRole} is not permitted.`,
          null,
          403
        );
      }

      const contactAllowed = await MessageModel.isUserInSchool(schoolId, contactRole, contactId, {
        branchId,
        isSuperAdmin,
      });
      if (!contactAllowed) {
        return ApiResponse.error(res, 'Contact not found in your school/branch.', null, 403);
      }

      const { messages, total } = await MessageModel.getConversation({
        school_id: schoolId,
        user1Id: userId,
        user1Role: role,
        user2Id: contactId,
        user2Role: contactRole,
        limit,
        offset,
      });

      // Mark incoming unread messages as read
      const affected = await MessageModel.markMessagesAsRead({
        school_id: schoolId,
        currentUserId: userId,
        currentUserRole: role,
        senderId: contactId,
        senderRole: contactRole,
      });

      // If any messages were marked as read, notify sender AND sync reader's own devices over socket
      if (affected > 0) {
        const { unreadCount, unreadConversations } = await MessageModel.getUnreadSummary({
          school_id: schoolId,
          userId,
          role,
        });

        try {
          const io = getIO();
          io.to(getUserRoom(schoolId, contactRole, contactId)).emit('messages_read', {
            readerId: userId,
            readerRole: role,
          });
          io.to(getUserRoom(schoolId, role, userId)).emit('unread_count_updated', {
            senderId: contactId,
            senderRole: contactRole,
            unreadCount,
            unreadConversations,
          });
        } catch (_) {
          // Socket might not be active in some test environments
        }
      }

      return ApiResponse.success(res, 'Conversation fetched successfully.', {
        messages,
        total,
        hasMore: offset + messages.length < total,
        contact: {
          id: contactId,
          role: contactRole,
          is_online: isUserOnline(contactRole, contactId, schoolId),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Send a new message (REST endpoint fallback or direct call)
   */
  static async sendMessage(req, res, next) {
    try {
      const { userId, role, schoolId, branchId, isSuperAdmin } = MessageController.extractUserInfo(req);
      const { receiverId, receiverRole, message, file, fileType } = req.body;

      if (!receiverId || !receiverRole) {
        return ApiResponse.error(res, 'receiverId and receiverRole are required.', null, 400);
      }

      if (!message && !file && !req.file) {
        return ApiResponse.error(res, 'Message text or attachment is required.', null, 400);
      }

      const normalizedReceiverRole = String(receiverRole).toLowerCase();
      const numericReceiverId = Number(receiverId);

      if (!isCommunicationAllowed(role, normalizedReceiverRole)) {
        return ApiResponse.error(
          res,
          `Communication between ${role} and ${normalizedReceiverRole} is not permitted.`,
          null,
          403
        );
      }

      const recipientBelongsToScope = await MessageModel.isUserInSchool(
        schoolId,
        normalizedReceiverRole,
        numericReceiverId,
        { branchId, isSuperAdmin }
      );
      if (!recipientBelongsToScope) {
        return ApiResponse.error(res, 'Recipient not found in your school/branch.', null, 404);
      }

      let fileUrl = file || null;
      let finalFileType = fileType || null;

      if (req.file) {
        fileUrl = req.file.filePath;
        finalFileType = req.file.mimetype;
      }

      const savedMessage = await MessageModel.saveMessage({
        school_id: schoolId,
        branch_id: branchId,
        sender: userId,
        sender_role: role,
        reciver: numericReceiverId,
        receiver_role: normalizedReceiverRole,
        message: message ? String(message) : '',
        file: fileUrl,
        file_type: finalFileType,
      });

      const senderName = req.user?.firstName
        ? `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim()
        : (req.user?.name || `${role.charAt(0).toUpperCase() + role.slice(1)}`);
      savedMessage.sender_name = senderName;

      // Emit to recipient and sender via Socket.IO
      try {
        const io = getIO();
        io.to(getUserRoom(schoolId, normalizedReceiverRole, numericReceiverId)).emit('receive_message', savedMessage);
        io.to(getUserRoom(schoolId, role, userId)).emit('message_sent', savedMessage);
      } catch (_) {}

      // Dispatch background push notification (Web Push & Mobile FCM)
      try {
        const messagePreview = message
          ? (String(message).length > 100 ? String(message).substring(0, 97) + '...' : String(message))
          : (fileUrl ? '📎 Sent an attachment' : 'Sent you a message');

        let targetPath = null;
        if (normalizedReceiverRole === 'teacher') targetPath = '/teacher/messages';
        else if (normalizedReceiverRole === 'student') targetPath = '/student/messages';
        else if (normalizedReceiverRole === 'parent') targetPath = '/parent/messages';
        else if (normalizedReceiverRole === 'admin') targetPath = '/admin/message';

        PushNotificationService.sendToUser({
          school_id: schoolId,
          branch_id: branchId,
          user_id: Number(receiverId),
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
        }).catch((err) => console.warn('[REST Message Push Error]:', err?.message));
      } catch (_) {}

      return ApiResponse.success(res, 'Message sent successfully.', savedMessage, 201);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Mark messages as read
   */
  static async markAsRead(req, res, next) {
    try {
      const { userId, role, schoolId } = MessageController.extractUserInfo(req);
      const { senderId, senderRole } = req.body;

      if (!senderId || !senderRole) {
        return ApiResponse.error(res, 'senderId and senderRole are required.', null, 400);
      }

      const numericSenderId = Number(senderId);
      const normalizedSenderRole = String(senderRole).toLowerCase();

      const affected = await MessageModel.markMessagesAsRead({
        school_id: schoolId,
        currentUserId: userId,
        currentUserRole: role,
        senderId: numericSenderId,
        senderRole: normalizedSenderRole,
      });

      const { unreadCount, unreadConversations } = await MessageModel.getUnreadSummary({
        school_id: schoolId,
        userId,
        role,
      });

      try {
        const io = getIO();
        io.to(getUserRoom(schoolId, normalizedSenderRole, numericSenderId)).emit('messages_read', {
          readerId: userId,
          readerRole: role,
        });
        io.to(getUserRoom(schoolId, role, userId)).emit('unread_count_updated', {
          senderId: numericSenderId,
          senderRole: normalizedSenderRole,
          unreadCount,
          unreadConversations,
        });
      } catch (_) {}

      return ApiResponse.success(res, 'Messages marked as read.', {
        affectedRows: affected,
        unreadCount,
        unreadConversations,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Mark all incoming unread messages as read for current user
   */
  static async markAllAsRead(req, res, next) {
    try {
      const { userId, role, schoolId } = MessageController.extractUserInfo(req);

      const { affectedRows, senders } = await MessageModel.markAllMessagesAsRead({
        school_id: schoolId,
        currentUserId: userId,
        currentUserRole: role,
      });

      try {
        const io = getIO();
        for (const s of senders) {
          io.to(getUserRoom(schoolId, s.senderRole, s.senderId)).emit('messages_read', {
            readerId: userId,
            readerRole: role,
          });
        }
        io.to(getUserRoom(schoolId, role, userId)).emit('unread_count_updated', {
          unreadCount: 0,
          unreadConversations: 0,
          readAll: true,
        });
      } catch (_) {}

      return ApiResponse.success(res, 'All messages marked as read.', {
        affectedRows,
        unreadCount: 0,
        unreadConversations: 0,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Mark a conversation as unread (latest incoming active message seen = 0)
   */
  static async markAsUnread(req, res, next) {
    try {
      const { userId, role, schoolId } = MessageController.extractUserInfo(req);
      const { senderId, senderRole } = req.body || {};

      if (!senderId || !senderRole) {
        return ApiResponse.error(res, 'senderId and senderRole are required.', null, 400);
      }

      const numericSenderId = Number(senderId);
      const normalizedSenderRole = String(senderRole).toLowerCase();

      const { affectedRows, messageId } = await MessageModel.markConversationAsUnread({
        school_id: schoolId,
        currentUserId: userId,
        currentUserRole: role,
        senderId: numericSenderId,
        senderRole: normalizedSenderRole,
      });

      const { unreadCount, unreadConversations } = await MessageModel.getUnreadSummary({
        school_id: schoolId,
        userId,
        role,
      });

      try {
        const io = getIO();
        io.to(getUserRoom(schoolId, role, userId)).emit('unread_count_updated', {
          senderId: numericSenderId,
          senderRole: normalizedSenderRole,
          unreadCount,
          unreadConversations,
        });
      } catch (_) {}

      return ApiResponse.success(res, 'Conversation marked as unread.', {
        affectedRows,
        messageId,
        unreadCount,
        unreadConversations,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get total unread count and unread conversation count for current user
   */
  static async getUnreadCount(req, res, next) {
    try {
      const { userId, role, schoolId } = MessageController.extractUserInfo(req);
      const { unreadCount, unreadConversations } = await MessageModel.getUnreadSummary({
        school_id: schoolId,
        userId,
        role,
      });
      return ApiResponse.success(res, 'Unread count fetched.', {
        unreadCount,
        unreadConversations,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Delete a message
   */
  static async deleteMessage(req, res, next) {
    try {
      const { userId, role, schoolId, branchId, isSuperAdmin } = MessageController.extractUserInfo(req);
      const messageId = Number(req.params.id || req.body.messageId);

      if (!messageId) {
        return ApiResponse.error(res, 'Message ID is required.', null, 400);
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
        if (result.notFound) {
          return ApiResponse.error(res, result.message, null, 404);
        }
        if (result.forbidden) {
          return ApiResponse.error(res, result.message, null, 403);
        }
        return ApiResponse.error(res, result.message, null, 400);
      }

      // Broadcast real-time deletion event to both sender and receiver
      try {
        const io = getIO();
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
      } catch (socketErr) {
        console.warn('[Socket message_deleted broadcast error]:', socketErr.message);
      }

      return ApiResponse.success(res, 'Message deleted successfully.', { messageId });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = MessageController;
