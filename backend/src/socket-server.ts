import { createGuideChatNotices, deliverGuideChatNotice } from './services/guide-chat-notifications';
import { assertCanPost, assertRoomContact, blockedBetween } from './services/content-safety';
import { acceptedTripGuides } from './services/guide-group';
import { attachmentId, lockChatRoomWrite } from './services/chat-attachments';
import { withLocationLock } from './services/location-privacy';
import { recordDelivery } from './services/message-status';
import type { Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { z } from 'zod';
import prisma from './services/db';
import { logger } from './lib/logger';
import { env } from './config/env';
import { socketAuthMiddleware, getSocketUserId } from './lib/socket-auth';
import { resolveSosAudience, sosAllClearAudience } from './services/sos-audience';
import { notifyTripEnquiry } from './services/trip-enquiry-notifications';
import { assessSosLocation } from './services/sos-reported-location';
import { canAccessDemoChatRoom, canAccessDemoEntity, canReceiveDemoEvent, emitDemoAwareChatRoomEvent, emitDemoAwareUserEvent } from './services/demo-visibility';

/**
 * Live socket count per connected user, which is what "online" actually
 * means. Per-process: with more than one instance behind a load balancer
 * each sees only its own connections, so this is a presence signal for a
 * single-instance deployment, not a cluster-wide directory.
 */
const onlineSocketCounts = new Map<string, number>();
import { setUserLocation } from './lib/presence-store';

async function emitDemoAwarePresence(io: Server, subjectUserId: string, online: boolean) {
  for (const recipientId of onlineSocketCounts.keys()) {
    if (recipientId === subjectUserId) continue;
    try {
      if (await canReceiveDemoEvent(recipientId, { subjectUserId, componentId: 'map.livePeople' })) {
        io.to(recipientId).emit('presenceChanged', { userId: subjectUserId, online });
      }
    } catch (error) {
      logger.warn('[Socket] Presence visibility check failed; omitting the update.', error);
    }
  }
}

async function resolveChatRoomMembership(roomId: string, userId: string): Promise<{ chatRoomId: string } | null> {
  const account = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  const administrator = account?.role === 'ADMIN';
  const membership = await prisma.chatRoomMember.findUnique({
    where: { chatRoomId_userId: { chatRoomId: roomId, userId } },
  });
  if (membership && await canAccessDemoChatRoom(roomId, userId, administrator)) return { chatRoomId: roomId };

  const stripped = roomId.startsWith('room-') ? roomId.replace('room-', '') : roomId;
  const room = await prisma.chatRoom.findFirst({
    where: { OR: [{ id: roomId }, { id: stripped }, { tripId: roomId }, { tripId: stripped }] },
    include: { trip: { include: { members: true } } },
  });
  if (
    room?.trip &&
    await canAccessDemoChatRoom(room.id, userId, administrator) &&
    (room.trip.creatorId === userId || room.trip.members.some((m) => m.userId === userId))
  ) {
    await prisma.chatRoomMember.upsert({
      where: { chatRoomId_userId: { chatRoomId: room.id, userId } },
      create: { chatRoomId: room.id, userId },
      update: {},
    });
    return { chatRoomId: room.id };
  }
  return null;
}

export function createSocketServer(httpServer: HttpServer): Server {
  const io = new Server(httpServer, {
    cors: {
      origin: env.CORS_ALLOWED_ORIGINS,
      methods: ['GET', 'POST'],
    },
  });

  // Without this, rooms and `io.to(userId).emit(...)` only reach sockets
  // connected to *this* process — a second instance behind a load balancer
  // would silently drop half of every broadcast. REDIS_URL is required for
  // any horizontally scaled deployment (docs/REMEDIATION.md §3.8); a single
  // dev instance runs fine without it.
  const pubClient = env.REDIS_URL ? new Redis(env.REDIS_URL) : null;
  if (pubClient) {
    const subClient = pubClient.duplicate();
    pubClient.on('error', (err) => logger.error('[socket-adapter] Redis pub error:', err));
    subClient.on('error', (err) => logger.error('[socket-adapter] Redis sub error:', err));
    io.adapter(createAdapter(pubClient, subClient));
    httpServer.once('close', () => {
      pubClient.disconnect();
      subClient.disconnect();
    });
  } else {
    logger.warn('[socket-server] REDIS_URL not set — running single-instance (no cross-instance room fan-out).');
  }

  const windows = new Map<string, { count: number; expires: number }>();
  const cleanup = setInterval(() => {
    for (const [key, window] of windows) if (window.expires <= Date.now()) windows.delete(key);
  }, 60_000);
  cleanup.unref();
  httpServer.once('close', () => clearInterval(cleanup));

  async function acceptEvent(key: string, max: number, windowSeconds: number) {
    if (pubClient) {
      const count = await pubClient.eval(
        "local n = redis.call('INCR', KEYS[1]); if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]); end; return n",
        1, 'socket-rate:' + key, windowSeconds,
      );
      return Number(count) <= max;
    }
    const now = Date.now();
    const previous = windows.get(key);
    const window = previous && previous.expires > now ? previous : { count: 0, expires: now + windowSeconds * 1000 };
    window.count += 1;
    windows.set(key, window);
    return window.count <= max;
  }

  io.use(socketAuthMiddleware);

  io.on('connection', (socket) => {
    const userId = getSocketUserId(socket);
    socket.use((_packet, next) => {
      void prisma.userSafetyStatus.findUnique({ where: { userId } }).then(state => {
        if (state?.suspended || (socket.data.sessionVersion ?? 0) !== (state?.sessionVersion ?? 0)) { socket.disconnect(true); next(new Error('ACCOUNT_SUSPENDED')); }
        else next();
      }).catch(() => next(new Error('UNAUTHORIZED')));
    });
    if (!userId) {
      socket.disconnect(true);
      return;
    }
    void socket.join(userId);

    // Who is actually connected right now. Counted per socket, not per user,
    // so a second device or a reconnect does not mark someone offline while
    // they still have a live connection. This is the only real answer to
    // "who is online" — member lists previously implied presence from seat
    // counts, which say nothing about whether anyone is connected.
    const previousSockets = onlineSocketCounts.get(userId) ?? 0;
    onlineSocketCounts.set(userId, previousSockets + 1);
    if (previousSockets === 0) {
      void emitDemoAwarePresence(io, userId, true);
    }
    // The newcomer needs the current picture, not just future changes.
    // Register event handlers synchronously. A client may send joinRoom as
    // soon as the handshake completes, before these database reads finish.
    void Promise.all([...onlineSocketCounts.keys()].map(async (subjectUserId) => {
      try { return await canReceiveDemoEvent(userId, { subjectUserId, componentId: 'map.livePeople' }) ? subjectUserId : null; }
      catch { return null; }
    })).then(visiblePresence => {
      if (socket.connected) socket.emit('presenceSnapshot', { userIds: visiblePresence.filter((id): id is string => id !== null) });
    }).catch(error => logger.warn('[Socket] Presence snapshot omitted after visibility check failed', error));

    socket.on('disconnect', () => {
      const remaining = (onlineSocketCounts.get(userId) ?? 1) - 1;
      if (remaining > 0) {
        onlineSocketCounts.set(userId, remaining);
        return;
      }
      onlineSocketCounts.delete(userId);
      void emitDemoAwarePresence(io, userId, false);
    });

    // Auto-join all chat rooms the user is a member of so they receive
    // real-time message events on all active devices, regardless of current screen/tab.
    prisma.chatRoomMember
      .findMany({
        where: { userId },
        select: { chatRoomId: true },
      })
      .then(async (memberships) => {
        const role = (socket.data as { role?: string }).role;
        for (const membership of memberships) {
          if (await canAccessDemoChatRoom(membership.chatRoomId, userId, role === 'ADMIN')) {
            void socket.join(membership.chatRoomId);
          }
        }
      })
      .catch((err) => {
        logger.warn('[Socket] Failed to auto-join user chat rooms on connect:', err);
      });

    // Join a trip chatroom — only if the caller is actually a member. Message
    // history is not sent over the socket: the client loads it via the
    // paginated REST endpoint (GET /chats/:id/messages) and uses the socket
    // only for live deltas from here on, per docs/REMEDIATION.md §3.5.
    //
    // Accepts an optional ack callback so a caller (including tests) can know
    // the join actually completed, instead of guessing with a fixed delay
    // before sending the first message.
    socket.on('joinRoom', async (roomId: unknown, ack?: (ok: boolean) => void) => {
      if (typeof roomId !== 'string' || !roomId) {
        ack?.(false);
        return;
      }

      try {
        const resolved = await resolveChatRoomMembership(roomId, userId);
        if (!resolved) {
          socket.emit('roomJoinError', { roomId, message: 'You are not a member of this chat room.' });
          ack?.(false);
          return;
        }
        await socket.join(resolved.chatRoomId);
        if (resolved.chatRoomId !== roomId) {
          await socket.join(roomId);
        }
        ack?.(true);
      } catch (e) {
        logger.error('[Socket] joinRoom membership check failed:', e);
        socket.emit('roomJoinError', { roomId, message: 'Could not join room.' });
        ack?.(false);
      }
    });

    const sendMessageSchema = z.object({
      chatRoomId: z.string().min(1),
      content: z.string().trim().max(4000).default(''),
      mediaType: z.enum(['NONE', 'IMAGE', 'VOICE', 'LOCATION']).optional(),
      mediaUrl: z.string().nullable().optional(),
      // Set only for mediaType: 'LOCATION' — a shared meeting-point/live pin.
      latitude: z.number().min(-90).max(90).nullable().optional(),
      longitude: z.number().min(-180).max(180).nullable().optional(),
    });

    socket.on('sendMessage', async (raw: unknown) => {
      const parsed = sendMessageSchema.safeParse(raw);
      if (!parsed.success) {
        socket.emit('sendMessageError', { message: 'Messages must be under 4,000 characters and use valid media.' });
        return;
      }
      const { chatRoomId, content, mediaType, mediaUrl, latitude, longitude } = parsed.data;
      if (!content && (!mediaType || mediaType === 'NONE')) {
        socket.emit('sendMessageError', { message: 'Write a message before sending.' });
        return;
      }
      const isLocation = mediaType === 'LOCATION';
      if (isLocation && (latitude == null || longitude == null)) {
        socket.emit('sendMessageError', { message: 'Location messages require latitude and longitude.' });
        return;
      }

      try {
        // Never accept sender identity from the payload — the socket's own
        // verified identity is the only source of truth.
        if (!(await acceptEvent('chat:' + userId, 30, 30))) {
          socket.emit('sendMessageError', { message: 'You are sending messages too quickly. Try again shortly.' });
          return;
        }
        const resolved = await resolveChatRoomMembership(chatRoomId, userId);
        if (!resolved) {
          socket.emit('sendMessageError', { message: 'You are not a member of this chat room.' });
          return;
        }
        const effectiveChatRoomId = resolved.chatRoomId;
        if (!(await acceptEvent(`chat-room:${userId}:${effectiveChatRoomId}`, 12, 15))) {
          socket.emit('sendMessageError', { message: 'You are sending messages to this chat too quickly. Try again shortly.' });
          return;
        }
        await assertCanPost(userId);
        await assertRoomContact(effectiveChatRoomId, userId);
        const photoId = attachmentId(mediaUrl);
        if ((mediaType === 'IMAGE' && !photoId) || (mediaUrl && mediaType !== 'IMAGE')) {
          socket.emit('sendMessageError', { message: 'Use a private photo uploaded to this room.' });
          return;
        }

        const data = {
          chatRoomId: effectiveChatRoomId,
          senderId: userId,
          content: content || '',
          mediaType: mediaType ?? ('NONE' as const),
          mediaUrl: mediaUrl || null,
          latitude: isLocation ? (latitude ?? null) : null,
          longitude: isLocation ? (longitude ?? null) : null,
        };
        const [sender, chatRoom] = await Promise.all([
          prisma.user.findUnique({ where: { id: userId }, include: { profile: true } }),
          prisma.chatRoom.findUnique({ where: { id: effectiveChatRoomId }, include: { trip: true, inquiryTrip: { select: { id: true, name: true, creatorId: true } } } }),
        ]);
        const saved = await prisma.$transaction(async tx => {
          await lockChatRoomWrite(tx, effectiveChatRoomId, userId);
          if (photoId) {
            const attached = await tx.chatAttachment.updateMany({ where: { id: photoId, ownerId: userId, chatRoomId: effectiveChatRoomId }, data: { attachedAt: new Date() } });
            if (!attached.count) return null;
          }
          const message = await tx.message.create({ data });
          const notices = chatRoom?.guideAssignmentId ? await createGuideChatNotices(tx, message, chatRoom.guideAssignmentId) : [];
          return { message, notices };
        });
        const savedMsg = saved?.message;

        if (!savedMsg) {
          socket.emit('sendMessageError', { message: 'Use a private photo uploaded to this room.' });
          return;
        }

        const senderName = sender?.profile
          ? `${sender.profile.firstName} ${sender.profile.lastName}`.trim()
          : (sender?.email?.split('@')[0] ?? 'Member');
        const creatorId = chatRoom?.trip?.creatorId || chatRoom?.inquiryTrip?.creatorId;
        const guideUsers = chatRoom?.tripId ? await acceptedTripGuides(prisma, chatRoom.tripId) : [];
        const senderRole = userId === creatorId ? 'Organizer' : guideUsers.some(row => row.guideProfile.userId === userId) ? 'Guide' : 'Tourist';
        const senderAvatar = sender?.profile?.avatarUrl ?? null;

        const newMsg = {
          id: savedMsg.id,
          senderId: userId,
          senderName,
          senderRole,
          senderAvatar,
          avatar: senderAvatar,
          content: savedMsg.content || '',
          mediaUrl: savedMsg.mediaUrl,
          timestamp: savedMsg.createdAt.toISOString(),
          createdAt: savedMsg.createdAt.toISOString(),
          mediaType: savedMsg.mediaType || 'NONE',
          latitude: savedMsg.latitude,
          longitude: savedMsg.longitude,
        };

        // Carried on every real-time message so a receiving client can tell,
        // the instant a brand-new enquiry thread's first message arrives,
        // whether *it* is the organizer being asked — without waiting on a
        // GET /chats round trip. Without this, chat.tsx's live-message
        // handler had no way to know a just-created room was an enquiry
        // thread, and synthesized a placeholder room that briefly showed up
        // in the organizer's Chat tab before the next refetch filtered it
        // back out.
        const inquiryTripId = chatRoom?.inquiryTripId ?? null;
        const inquiryOrganizerId = chatRoom?.inquiryTrip?.creatorId ?? null;

        // Deleting a DM removes it from one inbox, rather than blocking the
        // other person from starting a new conversation with a new message.
        if (chatRoom && !chatRoom.isGroup && chatRoom.dmUserAId && chatRoom.dmUserBId) {
          await prisma.chatRoomMember.createMany({
            data: [chatRoom.dmUserAId, chatRoom.dmUserBId].map(id => ({ chatRoomId: effectiveChatRoomId, userId: id })),
            skipDuplicates: true,
          });
        }
        const recipients = await prisma.chatRoomMember.findMany({
          where: { chatRoomId: effectiveChatRoomId, chatRoom: { messages: { some: { id: savedMsg.id } } } },
          select: { userId: true },
        });
        await Promise.all(recipients.map(async member => {
          if (!await blockedBetween(userId, member.userId) && await canAccessDemoChatRoom(effectiveChatRoomId, member.userId)) {
            io.to(member.userId).emit('messageReceived', { roomId: effectiveChatRoomId, message: newMsg, inquiryTripId, inquiryOrganizerId, guideAssignmentId: chatRoom?.guideAssignmentId ?? null });
          }
        }));

        await Promise.all((saved?.notices ?? []).map(notice => deliverGuideChatNotice(io, notice)));

        // A pre-join enquiry needs the organizer to actually come back to
        // it, and a socket broadcast only reaches them if they happen to be
        // connected with the app open. This is what puts it in their
        // notification feed and on their lock screen instead, pointing at
        // the organizer portal's Chats & Approvals section.
        const enquiryTrip = chatRoom?.inquiryTrip;
        if (enquiryTrip && enquiryTrip.creatorId !== userId) {
          void notifyTripEnquiry({
            tripId: enquiryTrip.id,
            tripName: enquiryTrip.name,
            organizerId: enquiryTrip.creatorId,
            chatRoomId,
            travellerName: senderName,
            preview: savedMsg.content || (savedMsg.mediaType === 'IMAGE' ? 'Sent a photo' : null),
            io,
          });
        }
      } catch (e) {
        logger.error('[Socket] sendMessage failed:', e);
        socket.emit('sendMessageError', { message: e instanceof Error ? e.message : 'Failed to send message.' });
      }
    });

    /**
     * A recipient's client telling the server the message actually reached
     * this device — the live half of delivery. The catch-up half is
     * POST /chats/:id/delivered, for anything that arrived while offline.
     *
     * Membership is checked here for the same reason every other socket
     * handler checks it: without it, any connected user could write receipts
     * into a room they are not in.
     */
    const markDeliveredSchema = z.object({
      chatRoomId: z.string().min(1),
      messageIds: z.array(z.string().min(1)).max(500).optional(),
    });

    socket.on('markDelivered', async (raw: unknown) => {
      const parsed = markDeliveredSchema.safeParse(raw);
      if (!parsed.success) return;
      const { chatRoomId, messageIds } = parsed.data;

      try {
        const membership = await prisma.chatRoomMember.findUnique({
          where: { chatRoomId_userId: { chatRoomId, userId } },
        });
        if (!membership) return;

        const newlyDelivered = await recordDelivery(chatRoomId, userId, messageIds);
        if (newlyDelivered.length === 0) return;

        // One batched event for the whole set, so a device coming back
        // online does not emit hundreds of individual tick updates.
        await emitDemoAwareChatRoomEvent(io, chatRoomId, 'messageDelivered', {
          roomId: chatRoomId,
          messageIds: newlyDelivered,
          userId,
        }, userId);
      } catch (e) {
        logger.error('[Socket] markDelivered failed:', e);
      }
    });

    // docs/REMEDIATION.md §8.7 — chat.tsx's typing indicator was a
    // "Typing indicator simulation" (the code's own comment): a
    // setTimeout that showed a hardcoded name ('Aditya'/'Suman', not even
    // a real member of the room) "typing" on a fixed schedule, completely
    // disconnected from whether anyone was actually typing. Same
    // membership check and identity-from-socket pattern as sendMessage —
    // never trust a client-supplied name, and never broadcast to a room
    // the caller isn't in.
    const typingSchema = z.object({
      chatRoomId: z.string().min(1),
      isTyping: z.boolean(),
    });

    socket.on('typing', async (raw: unknown) => {
      const parsed = typingSchema.safeParse(raw);
      if (!parsed.success) return;
      const { chatRoomId, isTyping } = parsed.data;

      try {
        const membership = await prisma.chatRoomMember.findUnique({
          where: { chatRoomId_userId: { chatRoomId, userId } },
        });
        if (!membership) return; // Not a member — nothing to broadcast to.

        const sender = await prisma.user.findUnique({ where: { id: userId }, include: { profile: true } });
        const senderName = sender?.profile
          ? `${sender.profile.firstName} ${sender.profile.lastName}`.trim()
          : (sender?.email?.split('@')[0] ?? 'Member');
        const userAvatar = sender?.profile?.avatarUrl ?? null;

        // `socket.to()`, not `io.to()` — excludes the sender's own socket,
        // so a client never has to filter out its own typing echo.
        const peers = await prisma.chatRoomMember.findMany({ where: { chatRoomId, userId: { not: userId } }, select: { userId: true } });
        for (const peer of peers) if (!await blockedBetween(userId, peer.userId) && await canAccessDemoChatRoom(chatRoomId, peer.userId)) {
          socket.to(peer.userId).emit('userTyping', { roomId: chatRoomId, userId, userName: senderName, userAvatar, isTyping });
        }
      } catch (e) {
        logger.error('[Socket] typing failed:', e);
      }
    });

    const updateLocationSchema = z.object({
      tripId: z.string().min(1),
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
    });

    socket.on('updateLocation', async (raw: unknown) => {
      const parsed = updateLocationSchema.safeParse(raw);
      if (!parsed.success) return;
      const { tripId, latitude, longitude } = parsed.data;

      try {
        await withLocationLock(userId, async tx => {
          const profile = await tx.profile.findUnique({ where: { userId } });
          const membership = await tx.tripMember.findUnique({ where: { tripId_userId: { tripId, userId } } });
          if (!profile?.locationSharing || !membership) return;
          const admin = (socket.data as { role?: string }).role === 'ADMIN';
          if (!(await canAccessDemoEntity('TRIP', tripId, userId, admin))) return;
          await setUserLocation(userId, { latitude, longitude });
          const members = await tx.tripMember.findMany({ where: { tripId }, select: { userId: true } });
          const recipientIds = members.map(m => m.userId).filter(id => id !== userId);
          await emitDemoAwareUserEvent(io, recipientIds, 'locationUpdated', { userId, tripId, latitude, longitude }, {
            tripIds: [tripId],
            subjectUserId: userId,
            componentId: 'map.livePeople',
          });
        });
      } catch (e) {
        logger.error('[Socket] updateLocation failed:', e);
      }
    });

    const sosSchema = z.object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      message: z.string().trim().max(500).nullable().optional(),
    });

    // Trigger SOS — persist to DB and notify only the scoped audience (see
    // services/sos-audience.ts), never everyone. This mirrors POST /safety/sos.
    socket.on('triggerSOS', async (raw: unknown) => {
      const parsed = sosSchema.safeParse(raw);
      if (!parsed.success) return;
      const { latitude, longitude, message } = parsed.data;

      try {
        if (!(await acceptEvent('sos:' + userId, 1, 15).catch(() => true))) return;
        const location = await assessSosLocation(userId, { lat: latitude, lng: longitude });
        const reportedMessage = message ? `${location.notice} ${message}` : location.notice;
        const audience = await resolveSosAudience(userId, location.nearbyOrigin);
        const profile = await prisma.profile.findUnique({ where: { userId }, select: { firstName: true, lastName: true } });
        // Saved with the alert: it decides who sees it in the Home/Chat
        // banner later and who gets its all-clear.
        const dbAlert = await prisma.sOSAlert.create({
          data: { userId, latitude, longitude, message: reportedMessage, audienceUserIds: audience.userIds },
        });

        const alert = {
          id: dbAlert.id,
          userId,
          userName: [profile?.firstName, profile?.lastName].filter(Boolean).join(' ') || 'Traveller',
          latitude,
          longitude,
          timestamp: new Date().toLocaleTimeString(),
          status: 'ACTIVE',
          message: reportedMessage,
          chatRoomId: audience.chatRooms[0]?.chatRoomId ?? null,
          tripId: audience.tripIds[0] ?? null,
        };

        // The audience only — this used to be broadcast to every device too.
        await emitDemoAwareUserEvent(io, audience.userIds, 'sosReceived', alert, {
          tripIds: audience.tripIds,
          subjectUserId: userId,
        });
      } catch (e) {
        logger.error('[Socket] triggerSOS failed:', e);
      }
    });

    // Resolve SOS — only the alert owner or an admin, mirroring
    // POST /safety/sos/:id/resolve. The all-clear goes to everyone who was
    // sent the alert, and nobody else.
    socket.on('resolveSOS', async (raw: unknown) => {
      const parsed = z.object({ id: z.string().min(1) }).safeParse(raw);
      if (!parsed.success) return;
      const { id } = parsed.data;

      try {
        const alert = await prisma.sOSAlert.findUnique({
          where: { id },
          select: {
            userId: true,
            latitude: true,
            longitude: true,
            audienceUserIds: true,
            user: {
              include: { profile: true },
            },
          },
        });
        if (!alert) return;

        const isOwner = alert.userId === userId;
        const isAdmin = (socket.data as { role?: string }).role === 'ADMIN';
        if (!isOwner && !isAdmin) {
          socket.emit('resolveSOSError', { message: 'Not authorised to resolve this alert.' });
          return;
        }

        // Read before resolving: it is worked out from the alerts still active.
        const allClearTo = await sosAllClearAudience(alert);

        await prisma.sOSAlert.updateMany({
          where: { userId: alert.userId, status: 'ACTIVE' },
          data: { status: 'RESOLVED', resolvedAt: new Date() },
        });

        const victimName = alert.user?.profile
          ? `${alert.user.profile.firstName} ${alert.user.profile.lastName || ''}`.trim()
          : (alert.user?.email?.split('@')[0] ?? 'User');

        const audience = await resolveSosAudience(alert.userId, { lat: alert.latitude, lng: alert.longitude });
        await emitDemoAwareUserEvent(io, [...new Set([...allClearTo, userId])], 'sosResolved', {
          id,
          userId: alert.userId,
          userName: victimName,
          resolverName: isOwner ? victimName : 'Admin',
        }, {
          tripIds: audience.tripIds,
          subjectUserId: alert.userId,
        });
      } catch (e) {
        logger.error('[Socket] resolveSOS failed:', e);
      }
    });
  });

  return io;
}
