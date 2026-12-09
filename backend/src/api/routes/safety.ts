import { Router, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import prisma from '../../services/db';
import { logger } from '../../lib/logger';
import { requireUserId, isAdmin } from '../../lib/auth-context';
import { resolveSosAudience, sosAlertAudience, sosAllClearAudience } from '../../services/sos-audience';
import { sendPushToUsers } from '../../lib/push';
import { assessSosLocation } from '../../services/sos-reported-location';
import { canReceiveDemoEvent, emitDemoAwareChatRoomEvent, emitDemoAwareUserEvent, isDemoAdministrator } from '../../services/demo-visibility';

const router = Router();

const sosLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: (req) => req.user?.id ?? req.ip ?? 'unknown',
  message: {
    ok: false,
    error: {
      code: 'RATE_LIMITED',
      message: 'Too many SOS alerts raised. Please wait a few minutes before raising another alert.',
    },
  },
});

function validationError(res: Response, issues: z.ZodIssue[]) {
  return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Please check the submitted data.', details: issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } });
}

// GET /safety/sos — The active SOS alerts the caller is meant to see: their
// own, and ones they were sent (admins see all). This used to hand every
// active alert — the person's name and exact location — to anyone who asked,
// signed in or not, regardless of who that person chose to alert.
router.get('/sos', async (req, res) => {
  const callerId = requireUserId(req);
  const admin = isAdmin(req);
  // Bounded like every other list (docs/REMEDIATION.md §5.9). Keyed on
  // alertTime rather than createdAt because that is this model's ordering
  // column; active alerts are few by nature, but "few by nature" is not a
  // bound.
  const parsedQuery = z
    .object({ limit: z.coerce.number().int().min(1).max(100).default(50) })
    .safeParse(req.query);
  if (!parsedQuery.success) {
    return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid limit.' } });
  }

  try {
    const alerts = await prisma.sOSAlert.findMany({
      where: {
        status: 'ACTIVE',
        // Alerts with no saved audience predate it being recorded; they are
        // checked one by one below.
        ...(admin
          ? {}
          : { OR: [{ userId: callerId }, { audienceUserIds: { has: callerId } }, { audienceUserIds: { isEmpty: true } }] }),
      },
      orderBy: { alertTime: 'desc' },
      take: parsedQuery.data.limit,
      include: {
        user: {
          include: { profile: true },
        },
      },
    });

    const visible: typeof alerts = [];
    for (const a of alerts) {
      const audience = await sosAlertAudience(a);
      const normallyVisible = admin || a.userId === callerId || audience.includes(callerId);
      if (!normallyVisible) continue;

      // SOS alerts include a person's exact location. Safety-audience access
      // remains necessary, and Demo Mode adds a second check for the person
      // and every trip whose group is part of that alert.
      if (!isDemoAdministrator(req)) {
        const tripIds = (await resolveSosAudience(a.userId, { lat: a.latitude, lng: a.longitude })).tripIds;
        const contexts = tripIds.length
          ? tripIds.map((tripId) => ({ tripId, subjectUserId: a.userId }))
          : [{ subjectUserId: a.userId }];
        const allowed = await Promise.all(contexts.map((context) => canReceiveDemoEvent(callerId, context)));
        if (!allowed.every(Boolean)) continue;
      }
      visible.push(a);
    }

    const mapped = visible.map((a) => ({
      id: a.id,
      // Needed so a client can tell whether this is its own alert — only
      // the person who raised it gets the stand-down control.
      userId: a.userId,
      userName: a.user?.profile
        ? `${a.user.profile.firstName} ${a.user.profile.lastName || ''}`.trim()
        : `User ${a.userId.slice(0, 8)}`,
      latitude: a.latitude,
      longitude: a.longitude,
      timestamp: a.alertTime.toLocaleTimeString(),
      status: a.status,
      // What they said was wrong, so a banner raised ten minutes ago still
      // explains itself.
      message: a.message,
    }));

    res.status(200).json({ ok: true, data: mapped });
  } catch (err) {
    logger.error('[Safety] Get SOS alerts error:', err);
    res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve SOS alerts' } });
  }
});

const sosSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  message: z.string().trim().max(500).optional(),
  // Provenance of the fix, carried so the alert can say how much to trust
  // the position rather than presenting a ten-minute-old point as current.
  // The client sends a last-known position labelled stale when it cannot
  // get a fresh one; it never invents coordinates.
  accuracyMeters: z.number().nonnegative().max(100000).optional(),
  capturedAt: z.coerce.date().optional(),
  isStale: z.boolean().default(false),
});

// POST /safety/sos — Trigger a new SOS alert (Prisma-backed + socket broadcast)
router.post('/sos', sosLimiter, async (req, res) => {
  const userId = requireUserId(req);
  const parsed = sosSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, parsed.error.issues);
  const { latitude, longitude, message, accuracyMeters, capturedAt, isStale } = parsed.data;

  try {
    const location = await assessSosLocation(userId, { lat: latitude, lng: longitude }, isStale);
    const reportedMessage = message ? `${location.notice} ${message}` : location.notice;
    const audience = await resolveSosAudience(userId, location.nearbyOrigin);
    const recipients = audience.userIds.filter((uid) => uid !== userId);

    const existingAlert = await prisma.sOSAlert.findFirst({
      where: {
        userId,
        status: 'ACTIVE',
        alertTime: { gte: new Date(Date.now() - 15000) },
      },
    });

    // The audience is saved with the alert: it decides who sees it in the
    // Home/Chat banner later and who gets its all-clear.
    const newAlert = existingAlert
      ? await prisma.sOSAlert.update({
          where: { id: existingAlert.id },
          data: { audienceUserIds: [...new Set([...existingAlert.audienceUserIds, ...audience.userIds])] },
        })
      : await prisma.sOSAlert.create({
          // The reason is stored, not just broadcast, so it is still there for
          // anyone who opens the app after the alert fired.
          data: { userId, latitude, longitude, message: reportedMessage, audienceUserIds: audience.userIds },
        });

    const alerting = await prisma.user.findUnique({ where: { id: userId }, include: { profile: true } });
    const displayName =
      (alerting?.profile
        ? `${alerting.profile.firstName} ${alerting.profile.lastName || ''}`.trim()
        : (alerting?.email?.split('@')[0] ?? 'A traveller'));

    const alertPayload = {
      id: newAlert.id,
      alertId: newAlert.id,
      userId,
      userName: displayName,
      latitude: newAlert.latitude,
      longitude: newAlert.longitude,
      accuracyMeters: accuracyMeters ?? null,
      capturedAt: (capturedAt ?? newAlert.alertTime).toISOString(),
      isStale,
      createdAt: newAlert.alertTime.toISOString(),
      timestamp: newAlert.alertTime.toISOString(),
      status: newAlert.status,
      message: newAlert.message,
      chatRoomId: audience.chatRooms[0]?.chatRoomId ?? null,
      tripId: audience.tripIds[0] ?? null,
    };

    // The alert is written into each trip's group chat as a real LOCATION
    // message, not only pushed over the socket. Someone who opens the app
    // ten minutes later must still find it — a socket-only alert is gone
    // for anyone who was offline when it fired.
    for (const room of audience.chatRooms) {
      const body = isStale
        ? `Emergency alert — ${displayName} has requested assistance. Showing their Last known location, which may not be current.`
        : `Emergency alert — ${displayName} has requested assistance.`;
      const saved = await prisma.message.create({
        data: {
          chatRoomId: room.chatRoomId,
          senderId: userId,
          content: `${body} ${reportedMessage}`,
          mediaType: 'LOCATION',
          latitude,
          longitude,
          isSystem: true,
        },
      });

      const io = req.app.get('socketio');
      await emitDemoAwareChatRoomEvent(io, room.chatRoomId, 'messageReceived', {
        roomId: room.chatRoomId,
        message: {
          id: saved.id,
          senderId: userId,
          senderName: 'System',
          senderRole: 'SYSTEM',
          isSystem: true,
          senderAvatar: null,
          avatar: null,
          content: saved.content || '',
          mediaUrl: null,
          mediaType: 'LOCATION',
          latitude: saved.latitude,
          longitude: saved.longitude,
          timestamp: saved.createdAt.toISOString(),
          createdAt: saved.createdAt.toISOString(),
        },
      });
      await emitDemoAwareChatRoomEvent(io, room.chatRoomId, 'sosReceived', { ...alertPayload, tripId: room.tripId });
    }

    // The Home/Chat banner appears live for the audience only. This used to
    // be broadcast to every connected device as well.
    const io = req.app.get('socketio');
    await emitDemoAwareUserEvent(io, audience.userIds, 'sosReceived', alertPayload, {
      tripIds: audience.tripIds,
      subjectUserId: userId,
    });

    if (recipients.length > 0) {
      const title = `Emergency alert — ${displayName}`;
      const content = audience.chatRooms.length > 0
        ? `Emergency alert from ${displayName} on ${audience.chatRooms[0]!.tripName}.`
        : `Emergency alert from ${displayName}.`;

      await sendPushToUsers(recipients, 'HAZARD', {
        title,
        body: content,
        data: {
          screen: 'map',
          alertId: newAlert.id,
          subjectUserId: userId,
          ...(audience.tripIds[0] ? { tripId: audience.tripIds[0] } : {}),
          ...(audience.tripIds.length ? { tripIds: audience.tripIds.join(',') } : {}),
          focusLat: String(latitude),
          focusLng: String(longitude),
        },
      });
    }

    // docs/REMEDIATION.md §8.8/§8.9: this used to claim "police, and
    // emergency support notified". No police force is integrated with
    // this app and none is contacted — the real audience is exactly
    // what resolveSosAudience returns. Telling someone in danger that
    // police are coming when they are not is the worst kind of fake
    // message this codebase can carry. For the same reason the reach is
    // described from what actually resolved, not from the setting alone:
    // "nearby travellers" is only claimed when someone was really found.
    const reachedNearby = audience.reach.mode === 'NEARBY' && audience.reach.nearbyCount > 0;
    const whoWasTold = reachedNearby
      ? `your trip group, ${audience.reach.nearbyCount} traveller${audience.reach.nearbyCount === 1 ? '' : 's'} within ${audience.reach.radiusKm} km`
      : 'your trip group';

    res.status(201).json({
      ok: true,
      data: {
        ...alertPayload,
        notifiedCount: recipients.length,
        reach: audience.reach,
        message: `SOS sent to ${whoWasTold}, your emergency contacts on Yatrenzo, and our safety team. For police, fire, or ambulance, call 112.`,
      },
    });
  } catch (err) {
    logger.error('[Safety] Create SOS alert error:', err);
    res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to create SOS alert' } });
  }
});

router.post('/sos/:id/resolve', async (req, res) => {
  const { id } = req.params;
  const userId = requireUserId(req);
  try {
    const alert = await prisma.sOSAlert.findUnique({
      where: { id },
      // Coordinates included so the stand-down can reach the same nearby
      // audience the alert itself did.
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

    if (!alert) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'SOS alert not found.' } });
    }

    const resolvedAudience = await resolveSosAudience(alert.userId, { lat: alert.latitude, lng: alert.longitude });
    if (!isDemoAdministrator(req)) {
      const contexts = resolvedAudience.tripIds.length
        ? resolvedAudience.tripIds.map((tripId) => ({ tripId, subjectUserId: alert.userId }))
        : [{ subjectUserId: alert.userId }];
      const allowed = await Promise.all(contexts.map((context) => canReceiveDemoEvent(userId, context)));
      if (!allowed.every(Boolean)) {
        return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'SOS alert not found.' } });
      }
    }

    // The person in distress, an admin, or someone responsible for them on
    // the trip they are on: the organizer, or a guide assigned to one of
    // its checkpoints. Anyone else silently resolving it could leave
    // someone stranded.
    let canResolve = alert.userId === userId || isAdmin(req);
    if (!canResolve) {
      if (resolvedAudience.tripIds.length > 0) {
        const [organizes, guidesAtCheckpoint] = await Promise.all([
          prisma.trip.count({ where: { id: { in: resolvedAudience.tripIds }, creatorId: userId } }),
          prisma.tripTimelineStopGuide.count({
            where: {
              tripTimelineStop: { tripId: { in: resolvedAudience.tripIds } },
              guideProfile: { userId },
            },
          }),
        ]);
        canResolve = organizes > 0 || guidesAtCheckpoint > 0;
      }
    }
    if (!canResolve) {
      return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: 'You are not authorised to resolve this alert.' } });
    }

    // What the person says when standing down ("found my group", "all
    // fine now") is the whole point of the all-clear for everyone who was
    // woken by the alert, so it is stored and broadcast with it.
    const resolutionNote =
      typeof req.body?.resolutionNote === 'string' && req.body.resolutionNote.trim()
        ? req.body.resolutionNote.trim().slice(0, 300)
        : null;

    // Read before resolving: it is worked out from the alerts still active.
    const allClearTo = await sosAllClearAudience(alert);

    // Resolve all active alerts for this user to ensure no orphaned active records remain
    await prisma.sOSAlert.updateMany({
      where: { userId: alert.userId, status: 'ACTIVE' },
      data: { status: 'RESOLVED', resolutionNote, resolvedAt: new Date() },
    });

    const resolver = await prisma.user.findUnique({ where: { id: userId }, include: { profile: true } });
    const resolverName = resolver?.profile
      ? `${resolver.profile.firstName} ${resolver.profile.lastName || ''}`.trim()
      : (resolver?.email?.split('@')[0] ?? 'Someone');

    const victimName = alert.user?.profile
      ? `${alert.user.profile.firstName} ${alert.user.profile.lastName || ''}`.trim()
      : (alert.user?.email?.split('@')[0] ?? 'User');

    // The all-clear goes to everyone who was sent the alert, so their banner
    // clears — and to nobody else, who never saw it.
    const io = req.app.get('socketio');
    const allClear = { id, userId: alert.userId, userName: victimName, resolverName, resolutionNote };
    await emitDemoAwareUserEvent(io, [...allClearTo, userId], 'sosResolved', allClear, {
      tripIds: resolvedAudience.tripIds,
      subjectUserId: alert.userId,
    });

    const audience = resolvedAudience;

    for (const room of audience.chatRooms) {
      const saved = await prisma.message.create({
        data: {
          chatRoomId: room.chatRoomId,
          senderId: userId,
          content: resolutionNote
            ? `Emergency resolved — Marked safe by ${resolverName}. ${resolutionNote}`
            : `Emergency resolved — Marked safe by ${resolverName}.`,
          mediaType: 'NONE',
          isSystem: true,
        },
      });
      await emitDemoAwareChatRoomEvent(io, room.chatRoomId, 'messageReceived', {
        roomId: room.chatRoomId,
        message: {
          id: saved.id,
          senderId: userId,
          senderName: 'System',
          senderRole: 'SYSTEM',
          isSystem: true,
          senderAvatar: null,
          avatar: null,
          content: saved.content || '',
          mediaUrl: null,
          mediaType: 'NONE',
          timestamp: saved.createdAt.toISOString(),
          createdAt: saved.createdAt.toISOString(),
        },
      });
    }

    res.status(200).json({ ok: true, data: { message: `SOS Alert ${id} marked as resolved` } });
  } catch (err) {
    logger.error('[Safety] Resolve SOS error:', err);
    res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to resolve SOS alert' } });
  }
});

// GET /safety/contacts — Get user's emergency contacts (Prisma-backed, user-scoped)
router.get('/contacts', async (req, res) => {
  const userId = requireUserId(req);

  try {
    const contacts = await prisma.emergencyContact.findMany({
      where: { userId },
      orderBy: { name: 'asc' },
    });
    return res.status(200).json({ ok: true, data: contacts });
  } catch (err) {
    logger.error('[Safety] Get contacts error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve emergency contacts' } });
  }
});

const contactSchema = z.object({
  name: z.string().trim().min(1).max(100),
  relation: z.string().trim().min(1).max(50).default('Other'),
  phoneNumber: z.string().trim().regex(/^\+?[0-9\s-]{7,15}$/, 'Enter a valid phone number'),
});

// POST /safety/contacts — Create a new emergency contact
router.post('/contacts', async (req, res) => {
  const userId = requireUserId(req);

  const parsed = contactSchema.safeParse(req.body);
  if (!parsed.success) return validationError(res, parsed.error.issues);
  const { name, relation, phoneNumber } = parsed.data;

  try {
    const contact = await prisma.emergencyContact.create({
      data: {
        userId,
        name,
        relation,
        phoneNumber,
      },
    });
    return res.status(201).json({ ok: true, data: contact });
  } catch (err) {
    logger.error('[Safety] Create contact error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to create emergency contact' } });
  }
});

// DELETE /safety/contacts/:id — Delete an emergency contact
router.delete('/contacts/:id', async (req, res) => {
  const { id } = req.params;
  const userId = requireUserId(req);
  try {
    // Scoped by userId so one user cannot delete another's contacts.
    const result = await prisma.emergencyContact.deleteMany({ where: { id, userId } });
    if (result.count === 0) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Contact not found.' } });
    }
    return res.status(200).json({ ok: true, data: { message: 'Contact deleted' } });
  } catch (err) {
    logger.error('[Safety] Delete contact error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to delete contact' } });
  }
});

// GET /safety/monsoon-advisory — reference data seeded once via
// `npm run seed:reference`, not implicitly on read (docs/REMEDIATION.md §4.9).
// Note: no client screen currently reads this endpoint — travel-guide.tsx
// fetches it but discards the result, and the screen actually named
// "monsoon-advisory" renders Alert-shaped data instead (see §4.10 fix in
// src/app/monsoon-advisory.tsx). Left in place rather than deleted since
// removing a whole model/endpoint is a bigger call than this cleanup pass.
router.get('/monsoon-advisory', async (req, res) => {
  try {
    const advisories = await prisma.monsoonAdvisory.findMany({
      orderBy: { createdAt: 'desc' },
    });
    res.status(200).json({ ok: true, data: advisories });
  } catch (err) {
    logger.error('[Safety] Get monsoon advisories error:', err);
    res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve monsoon advisories' } });
  }
});

export default router;
