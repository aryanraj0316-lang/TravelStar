import type { Notification, Prisma } from '@prisma/client';
import type { Server } from 'socket.io';
import prisma from './db';
import { emitDemoAwareNotification } from './demo-visibility';
import { sendPushToUsers } from '../lib/push';
import { logger } from '../lib/logger';

/** Called inside the message transaction, before a read receipt can race it. */
export async function createGuideChatNotices(tx: Prisma.TransactionClient, message: { id: string; chatRoomId: string; senderId: string }, guideAssignmentId: string) {
  const members = await tx.chatRoomMember.findMany({ where: { chatRoomId: message.chatRoomId, userId: { not: message.senderId }, muted: false }, select: { userId: true } });
  return Promise.all(members.map(member => tx.notification.create({ data: {
    userId: member.userId, subjectUserId: message.senderId, sourceMessageId: message.id,
    chatRoomId: message.chatRoomId, guideAssignmentId, type: 'TRIP', category: 'GUIDE_MESSAGE',
    title: 'New guide conversation message', content: 'You have a new message about your guide proposal. Open the conversation to reply.', time: 'Just now',
  } })));
}

export async function deliverGuideChatNotice(io: Server, notice: Notification) {
  if (!notice.userId || !notice.sourceMessageId || !notice.chatRoomId) return;
  try {
    const read = await prisma.messageReadReceipt.findUnique({ where: { messageId_userId: { messageId: notice.sourceMessageId, userId: notice.userId } }, select: { id: true } });
    if (read) { await prisma.notification.updateMany({ where: { id: notice.id }, data: { unread: false } }); return; }
    await emitDemoAwareNotification(io, notice.userId, notice);
    await sendPushToUsers([notice.userId], 'TRIP', { title: notice.title, body: notice.content,
      data: { screen: 'chat', chatRoomId: notice.chatRoomId, notificationId: notice.id, guideAssignmentId: notice.guideAssignmentId! },
    });
  } catch { logger.warn({ notificationId: notice.id }, '[Guides] Live chat alert failed; the saved notification remains available.'); }
}
