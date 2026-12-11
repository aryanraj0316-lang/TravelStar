import { blockedBetween } from './content-safety';
import type { Prisma } from '@prisma/client';
import { ApiError } from '../lib/http';
import prisma from './db';
import { canAccessDemoChatRoom, canAccessDemoEntity } from './demo-visibility';

export const MAX_CHAT_IMAGE_BYTES = 5 * 1024 * 1024;
const PREFIX = 'chat-private:';
export const attachmentRef = (id: string) => `${PREFIX}${id}`;
export function attachmentId(ref: string | null | undefined): string | null {
  return ref?.match(/^chat-private:([0-9a-f-]{36})$/i)?.[1] ?? null;
}
// Never return legacy public URLs, local file paths or inline data to clients.
export const visibleChatMedia = (ref: string | null | undefined) => (attachmentId(ref) ? ref : null);

export async function lockChatRoomWrite(tx: Prisma.TransactionClient, chatRoomId: string, userId: string) {
  await tx.$queryRaw`SELECT "id" FROM "ChatRoom" WHERE "id" = ${chatRoomId} FOR KEY SHARE`;
  if (!(await tx.chatRoomMember.findUnique({
    where: { chatRoomId_userId: { chatRoomId, userId } }, select: { id: true },
  }))) throw new ApiError(403, 'FORBIDDEN', 'You are not a member of this chat room.');
}

export function decodeChatImage(base64: string, contentType: string): Buffer {
  if (base64.length > Math.ceil(MAX_CHAT_IMAGE_BYTES / 3) * 4) {
    throw new Error('Invalid image or image exceeds 5 MB.');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.toString('base64') !== base64) throw new Error('Invalid base64 image.');
  const valid =
    contentType === 'image/jpeg'
      ? bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
      : contentType === 'image/png'
        ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : contentType === 'image/webp' &&
          bytes.toString('ascii', 0, 4) === 'RIFF' &&
          bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!valid || !bytes.length || bytes.length > MAX_CHAT_IMAGE_BYTES)
    throw new Error('Invalid image or image exceeds 5 MB.');
  return bytes;
}

export async function canSendAttachment(ref: string, ownerId: string, chatRoomId: string): Promise<boolean> {
  const id = attachmentId(ref);
  return (
    !!id && !!(await prisma.chatAttachment.findFirst({ where: { id, ownerId, chatRoomId }, select: { id: true } }))
  );
}

export async function readAttachment(id: string, userId: string) {
  const asset = await prisma.chatAttachment.findFirst({ where: { id, chatRoom: { members: { some: { userId } } } }, select: { bytes: true, contentType: true, ownerId: true, chatRoomId: true } });
  if (!asset || await blockedBetween(userId, asset.ownerId)) return null;
  if (!(await canAccessDemoEntity('USER', asset.ownerId, userId)) || !(await canAccessDemoChatRoom(asset.chatRoomId, userId))) return null;
  const hiddenIds = (await prisma.hiddenContent.findMany({ where: { kind: 'MESSAGE' }, select: { targetId: true } })).map(h => h.targetId);
  const hidden = await prisma.message.findFirst({ where: { mediaUrl: attachmentRef(id), id: { in: hiddenIds } } });
  if (hidden || await prisma.userSafetyStatus.findFirst({ where: { userId: asset.ownerId, suspended: true } })) return null;
  return { bytes: asset.bytes, contentType: asset.contentType };
}
