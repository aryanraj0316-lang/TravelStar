import { createGuideNotice, createGuideAdminNotice, deliverGuideNotice } from '../../services/guide-review-notifications';
import { setGuideBroadcast, writeGuideLocation } from '../../services/location-privacy';
import { Router } from 'express';
import { z } from 'zod';
import { remoteMediaUrl } from '../../lib/validators';
import prisma from '../../services/db';
import { logger } from '../../lib/logger';
import { requireUserId, isAdmin } from '../../lib/auth-context';
import { requireRole } from '../../middleware/auth';
import { createGuideMediaUploadUrl, ObjectStorageNotConfiguredError } from '../../lib/object-storage';
import { buildPage, cursorFilter, cursorPageQuerySchema, takeWithLookahead } from '../../lib/pagination';
import { sendPushToUsers } from '../../lib/push';
import {
  checkBookingEligibility,
  checkTripEligibility,
  listEligibleEngagements,
  recomputeGuideRating,
} from '../../services/guide-reviews';
import { canAccessDemoComponent, canAccessDemoEntity, canReceiveDemoEvent, demoReviewVisibilityWhere, hiddenDemoEntityIds, isDemoAdministrator } from '../../services/demo-visibility';
import { decryptGuideIdentity, encryptGuideIdentity, guideIdentitySchema, identityRecord } from '../../services/guide-identity';
import { requireApprovedGuide } from '../../services/guide-identity';
import { canonicalGuidePlaces, guidePlaces } from '../../services/guide-places';
import { changeGuideRate, decideGuideAssignment, revalidateGuideAssignments } from '../../services/guide-engagements';
import { acceptedTripGuides, deliverGuideGroupJoin, ensureGuideGroup } from '../../services/guide-group';
import { ApiError } from '../../lib/http';
import { blockedBetween } from '../../services/content-safety';

const router = Router();

router.post('/assignments/:assignmentId/chat', async (req, res) => {
  const id = z.string().uuid().parse(req.params.assignmentId), userId = requireUserId(req);
  const row = await prisma.tripTimelineStopGuide.findUnique({ where: { id }, include: {
    guideProfile: { select: { userId: true } }, tripTimelineStop: { include: { trip: true } },
  } });
  if (!row || ![row.guideProfile.userId, row.tripTimelineStop.trip.creatorId].includes(userId) ||
      !(await canAccessDemoEntity('TRIP', row.tripTimelineStop.tripId, userId, isDemoAdministrator(req))) ||
      !(await canAccessDemoEntity('GUIDE', row.guideProfileId, userId, isDemoAdministrator(req))) ||
      !(await canAccessDemoEntity('USER', row.guideProfile.userId, userId, isDemoAdministrator(req))) ||
      !(await canAccessDemoEntity('USER', row.tripTimelineStop.trip.creatorId, userId, isDemoAdministrator(req))))
    throw new ApiError(404, 'NOT_FOUND', 'Guide proposal not found.');
  if (await blockedBetween(row.guideProfile.userId, row.tripTimelineStop.trip.creatorId))
    throw new ApiError(403, 'CONTACT_BLOCKED', 'Direct contact is unavailable.');
  const room = await prisma.$transaction(async tx => {
    await requireApprovedGuide(tx, row.guideProfileId);
    const result = await tx.chatRoom.upsert({ where: { guideAssignmentId: id },
      create: { guideAssignmentId: id, name: `Guide proposal · ${row.tripTimelineStop.trip.name}`, isGroup: false }, update: {} });
    await tx.chatRoomMember.createMany({ data: [...new Set([row.guideProfile.userId, row.tripTimelineStop.trip.creatorId])]
      .map(memberId => ({ chatRoomId: result.id, userId: memberId })), skipDuplicates: true });
    return result;
  });
  return res.json({ ok: true, data: { chatRoomId: room.id } });
});

const guideDetailsSchema = z.object({
  experienceYears: z.number().int().min(0).max(80),
  expertisePlaces: z.array(z.string().trim().min(1).max(120)).min(1).max(50),
  languagesSpoken: z.array(z.string().trim().min(1).max(80)).min(1).max(20),
  hourlyRate: z.number().min(0).max(10_000_000), dailyRate: z.number().min(0).max(10_000_000),
}).strict();
router.put('/profile', async (req, res) => {
  const input = guideDetailsSchema.parse(req.body), userId = requireUserId(req);
  const own = await prisma.guideProfile.findUnique({ where: { userId }, select: { id: true } });
  if (!own) throw new ApiError(404, 'NOT_FOUND', 'Guide profile not found.');
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${own.id} FOR UPDATE`;
    const updated = await tx.guideProfile.update({ where: { id: own.id }, data: {
      ...input, expertisePlaceIds: canonicalGuidePlaces(input.expertisePlaces),
    } });
    await revalidateGuideAssignments(tx, own.id);
    return updated;
  }, { isolationLevel: 'Serializable' });
  return res.json({ ok: true, data: result });
});

for (const endpoint of ['rate', 'rate-decision'] as const) router.post(`/assignments/:assignmentId/${endpoint}`, async (req, res) => {
  const id = z.string().uuid().parse(req.params.assignmentId), userId = requireUserId(req);
  const input = (endpoint === 'rate'
    ? z.object({ revision: z.string().uuid(), amount: z.number().min(0).max(10_000_000) }).strict()
    : z.object({ revision: z.string().uuid(), decision: z.enum(['ACCEPTED', 'DECLINED']) }).strict()).parse(req.body);
  const row = await prisma.tripTimelineStopGuide.findUnique({ where: { id }, include: {
    guideProfile: true, tripTimelineStop: { include: { trip: true } },
  } });
  if (!row || !(endpoint === 'rate' ? row.guideProfile.userId === userId : row.tripTimelineStop.trip.creatorId === userId) ||
      !(await canAccessDemoEntity('TRIP', row.tripTimelineStop.tripId, userId, isDemoAdministrator(req))) ||
      !(await canAccessDemoEntity('GUIDE', row.guideProfileId, userId, isDemoAdministrator(req))) ||
      !(await canAccessDemoEntity('USER', row.guideProfile.userId, userId, isDemoAdministrator(req))) ||
      !(await canAccessDemoEntity('USER', row.tripTimelineStop.trip.creatorId, userId, isDemoAdministrator(req))))
    throw new ApiError(404, 'NOT_FOUND', 'Guide proposal not found.');
  const recipient = endpoint === 'rate' ? row.tripTimelineStop.trip.creatorId : row.guideProfile.userId;
  const title = endpoint === 'rate' ? 'Guide proposed a custom rate' : 'Organizer responded to your guide rate';
  const result = await prisma.$transaction(async tx => {
    const { updated, groupJoin } = await changeGuideRate(tx, id, userId, input.revision, input);
    await tx.notification.create({ data: { userId: recipient, guideAssignmentId: id, tripId: row.tripTimelineStop.tripId,
      type: 'TRIP', title, content: endpoint === 'rate' ? 'Review the custom trip fee in Guides. Chat with the guide if needed.' : updated.status === 'ACCEPTED' ? 'Your custom rate was accepted. You are confirmed as a guide and can open the trip group.' : 'Your custom rate was declined. Contact the organizer if you want to discuss another proposal.', time: 'Just now' } });
    return { updated, groupJoin };
  }, { isolationLevel: 'Serializable' });
  await deliverGuideGroupJoin(req.app.get('socketio'), result.groupJoin);
  await sendPushToUsers([recipient], 'TRIP', { title, body: 'Open your guide proposal to see the update.',
    data: { screen: endpoint === 'rate' ? 'group-organizer' : 'travel-guide', tripId: row.tripTimelineStop.tripId, guideAssignmentId: id } });
  return res.json({ ok: true, data: result.updated });
});

router.get('/places', (_req, res) => res.json({ ok: true, data: guidePlaces }));
router.put('/profile/places', async (req, res) => {
  const input = z.object({ places: z.array(z.string().trim().min(1).max(120)).min(1).max(50) }).parse(req.body);
  const userId = requireUserId(req);
  const own = await prisma.guideProfile.findUnique({ where: { userId } });
  if (!own) throw new ApiError(404, 'NOT_FOUND', 'Guide profile not found.');
  const result = await prisma.$transaction(async tx => {
    await requireApprovedGuide(tx, own.id);
    const updated = await tx.guideProfile.update({ where: { id: own.id }, data: { expertisePlaces: input.places, expertisePlaceIds: canonicalGuidePlaces(input.places) } });
    await revalidateGuideAssignments(tx, own.id);
    return updated;
  }, { isolationLevel: 'Serializable' });
  return res.json({ ok: true, data: result });
});
router.get('/assignments', async (req, res) => {
  const userId = requireUserId(req);
  const guide = await prisma.guideProfile.findUnique({ where: { userId }, select: { id: true } });
  if (!guide) return res.json({ ok: true, data: [] });
  const rows = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${guide.id} FOR UPDATE`;
    await revalidateGuideAssignments(tx, guide.id);
    return tx.tripTimelineStopGuide.findMany({ where: { guideProfileId: guide.id }, orderBy: { updatedAt: 'desc' }, take: 100, include: { tripTimelineStop: { include: { trip: { select: { id: true, name: true, startDate: true, endDate: true, creatorId: true } } } } } });
  });
  const visible = [];
  for (const row of rows) {
    if (!(await canAccessDemoEntity('TRIP', row.tripTimelineStop.tripId, userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('GUIDE', guide.id, userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('USER', row.tripTimelineStop.trip.creatorId, userId, isDemoAdministrator(req)))) continue;
    const chatRoomId = row.status === 'ACCEPTED' ? await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${guide.id} FOR UPDATE`;
      if (!(await acceptedTripGuides(tx, row.tripTimelineStop.tripId)).some(r => r.id === row.id)) return null;
      return (await ensureGuideGroup(tx, row.tripTimelineStop.tripId, userId)).chatRoomId;
    }) : null;
    visible.push({ id: row.id, revision: row.revision, status: row.status, amount: row.offeredAmount.toFixed(2),
      customAmount: row.customAmount?.toFixed(2) ?? null, chatRoomId,
      note: row.note, city: row.tripTimelineStop.city, trip: row.tripTimelineStop.trip });
  }
  return res.set('Cache-Control', 'no-store').json({ ok: true, data: visible });
});
router.post('/assignments/:assignmentId/decision', async (req, res) => {
  const assignmentId = z.string().uuid().parse(req.params.assignmentId);
  const input = z.object({ revision: z.string().uuid(), decision: z.enum(['ACCEPTED', 'DECLINED']) }).parse(req.body);
  const userId = requireUserId(req);
  const record = await prisma.tripTimelineStopGuide.findUnique({ where: { id: assignmentId }, include: { tripTimelineStop: { include: { trip: true } }, guideProfile: true } });
  if (!record || record.guideProfile.userId !== userId || !(await canAccessDemoEntity('TRIP', record.tripTimelineStop.tripId, userId, isDemoAdministrator(req)))) throw new ApiError(404, 'NOT_FOUND', 'Guide request not found.');
  const result = await prisma.$transaction(async tx => {
    const { updated, groupJoin } = await decideGuideAssignment(tx, assignmentId, userId, input.revision, input.decision);
    await tx.notification.create({ data: { userId: record.tripTimelineStop.trip.creatorId, tripId: record.tripTimelineStop.tripId, guideAssignmentId: assignmentId, type: 'TRIP', title: input.decision === 'ACCEPTED' ? 'Guide request accepted' : 'Guide request declined', content: input.decision === 'ACCEPTED' ? 'Your guide accepted the displayed fee and trip dates. Open Guides to view the assignment.' : 'Your guide declined this request. You can request another available guide.', time: 'Just now' } });
    return { updated, groupJoin };
  }, { isolationLevel: 'Serializable' });
  await deliverGuideGroupJoin(req.app.get('socketio'), result.groupJoin);
  await sendPushToUsers([record.tripTimelineStop.trip.creatorId], 'TRIP', { title: input.decision === 'ACCEPTED' ? 'Guide request accepted' : 'Guide request declined', body: 'Open the organizer portal to review your guide request.', data: { screen: 'group-organizer', tripId: record.tripTimelineStop.tripId, guideAssignmentId: assignmentId } });
  return res.json({ ok: true, data: result.updated });
});

router.param('id', (req, res, next, id) => {
  void (async () => {
    const guide = await prisma.guideProfile.findUnique({ where: { id }, select: { id: true, userId: true } });
    if (!guide) return next();
    const userId = req.user?.id ?? null;
    const admin = isDemoAdministrator(req);
    if (!(await canAccessDemoComponent('guide.publicListings', userId, admin)) ||
        !(await canAccessDemoEntity('GUIDE', id, userId, admin)) ||
        !(await canAccessDemoEntity('USER', guide.userId, userId, admin))) {
      return res.status(404).json({ ok: false, error: { code: 'GUIDE_PROFILE_NOT_FOUND', message: 'Guide profile not found.' } });
    }
    return next();
  })().catch(next);
});

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Start of the current week/month/year as a real UTC instant, boundaries
 * computed in Asia/Kolkata local time (docs/CONVENTIONS.md §4 — this app's
 * timezone) rather than the server's own timezone. Shifts "now" into a
 * virtual UTC clock offset by +5:30, does the calendar math with UTC
 * getters/setters (so it can't be perturbed by the host's DST rules), then
 * shifts back to get the real UTC instant of that Kolkata-local midnight.
 * Week starts Monday.
 */
function startOfPeriodIST(range: 'week' | 'month' | 'year'): Date {
  const nowShifted = new Date(Date.now() + IST_OFFSET_MS);
  let startShifted: Date;
  if (range === 'week') {
    const day = nowShifted.getUTCDay(); // 0 Sun .. 6 Sat
    const daysSinceMonday = (day + 6) % 7;
    startShifted = new Date(
      Date.UTC(nowShifted.getUTCFullYear(), nowShifted.getUTCMonth(), nowShifted.getUTCDate() - daysSinceMonday),
    );
  } else if (range === 'month') {
    startShifted = new Date(Date.UTC(nowShifted.getUTCFullYear(), nowShifted.getUTCMonth(), 1));
  } else {
    startShifted = new Date(Date.UTC(nowShifted.getUTCFullYear(), 0, 1));
  }
  return new Date(startShifted.getTime() - IST_OFFSET_MS);
}

// Day-of-week bucket a booking date falls into, Monday-first (index 0 = Mon
// ... 6 = Sun). `Date.getDay()` is Sunday-first (0 = Sun), hence the map.
const MONDAY_FIRST_INDEX = [6, 0, 1, 2, 3, 4, 5] as const;
export function dayOfWeekBucket(date: Date): number {
  return MONDAY_FIRST_INDEX[date.getDay()] ?? 0;
}

/**
 * Asserts the caller owns the guide profile named by :id (admins bypass).
 * Returns the guide profile id on success, or null after having already sent
 * the 403/404 response.
 */
async function assertOwnsGuideProfile(
  req: Parameters<typeof requireUserId>[0],
  res: { status: (c: number) => { json: (b: unknown) => unknown } },
  guideProfileId: string,
): Promise<boolean> {
  const guide = await prisma.guideProfile.findUnique({
    where: { id: guideProfileId },
    select: { archivedAt: true, userId: true, identitySubmittedAt: true, verifiedStatus: true, licenseNumber: true, licenseReviewStatus: true },
  });

  if (!guide) {
    res
      .status(404)
      .json({ ok: false, error: { code: 'GUIDE_PROFILE_NOT_FOUND', message: 'Guide profile not found.' } });
    return false;
  }

  if (guide.userId !== requireUserId(req) && !isAdmin(req)) {
    res
      .status(403)
      .json({ ok: false, error: { code: 'FORBIDDEN', message: 'You do not have access to this guide profile.' } });
    return false;
  }

  if ((guide.archivedAt || !guide.identitySubmittedAt || guide.verifiedStatus !== 'VERIFIED' || (guide.licenseNumber && guide.licenseReviewStatus !== 'APPROVED')) && !isAdmin(req)) {
    res
      .status(403)
      .json({ ok: false, error: { code: 'GUIDE_REVIEW_PENDING', message: 'Guide tools are available after admin approval.' } });
    return false;
  }

  return true;
}

// 0. Get list of all guides for homepage
router.get('/', async (req, res) => {
  const parsedQuery = cursorPageQuerySchema.safeParse(req.query);
  if (!parsedQuery.success) {
    return res
      .status(400)
      .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid limit or cursor.' } });
  }
  const { limit, cursor } = parsedQuery.data;

  try {
    const userId = req.user?.id ?? null;
    const admin = isDemoAdministrator(req);
    if (!(await canAccessDemoComponent('guide.publicListings', userId, admin))) {
      return res.status(200).json({ ok: true, data: [], meta: { cursor: undefined } });
    }
    const [hiddenGuides, hiddenUsers, reviewVisibility] = await Promise.all([
      hiddenDemoEntityIds('GUIDE', userId, admin), hiddenDemoEntityIds('USER', userId, admin),
      demoReviewVisibilityWhere(userId, admin),
    ]);
    const rows = await prisma.guideProfile.findMany({
      where: { AND: [cursorFilter(cursor), { verifiedStatus: 'VERIFIED', identitySubmittedAt: { not: null } }, { OR: [{ licenseNumber: null }, { licenseReviewStatus: 'APPROVED' }] }, { OR: [{ reviewOnly: false }, { userId: req.user?.id ?? '' }] },
        { id: { notIn: hiddenGuides } }, { userId: { notIn: hiddenUsers } }] },
      // Strictly createdAt-desc: cursorFilter pages on `createdAt < cursor`,
      // so any other sort key silently skips rows across pages. Sorting
      // Public results are already restricted to approved guides. Keep a
      // single createdAt sort so cursor pages remain stable.
      orderBy: { createdAt: 'desc' },
      take: takeWithLookahead(limit),
      include: {
        user: { include: { profile: true } },
      },
    });
    const { items: dbGuides, nextCursor } = buildPage(rows, limit);
    const reviewStats = dbGuides.length
      ? await prisma.review.groupBy({
          by: ['guideProfileId'],
          where: { AND: [reviewVisibility, { guideProfileId: { in: dbGuides.map((guide) => guide.id) } }] },
          _avg: { rating: true },
          _count: { _all: true },
        })
      : [];
    const reviewStatsByGuide = new Map(reviewStats.map((stats) => [stats.guideProfileId, stats]));

    // Every field here is either real or explicitly absent. This mapper used
    // to name any guide without a filled-in profile "Verified Guide", give
    // every unrated guide 5.0, and invent Hindi/English and Jaipur/Vrindavan
    // for the two array columns - none of which the guide had said, on the
    // one screen where a traveller decides who to trust with a trip.
    const mapped = dbGuides.map((g) => ({
      id: g.id,
      userId: g.userId,
      name: g.user?.profile?.firstName
        ? `${g.user.profile.firstName} ${g.user.profile.lastName || ''}`.trim()
        : null,
      avatar: g.user?.profile?.avatarUrl ?? null,
      // Only verified profiles reach this public mapper.
      verifiedStatus: g.verifiedStatus,
      // Null means nobody has rated this guide yet, which is not the same
      // as a perfect score.
      rating: reviewStatsByGuide.get(g.id)?._avg.rating ?? null,
      reviewCount: reviewStatsByGuide.get(g.id)?._count._all ?? 0,
      languages: g.languagesSpoken,
      // Money crosses the wire as a string (docs/CONVENTIONS.md §3) so the
      // client never has to guess whether it got a Decimal-as-string or a
      // plain number.
      dailyRate: g.dailyRate.toString(),
      hourlyRate: g.hourlyRate.toString(),
      expertise: g.expertisePlaces,
      experienceYears: g.experienceYears,
    }));

    // An empty list is returned as empty. This used to fall back to a
    // fabricated "Rajesh Kumar" guide, which a user could try to view or
    // contact and which no other endpoint knew anything about.
    return res.status(200).json({ ok: true, data: mapped, meta: { cursor: nextCursor } });
  } catch (err) {
    logger.error('[Guides] Get guides list error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve guides' } });
  }
});

// 1. Get Guide Profile. A GET never creates rows — this used to mint a
// fully VERIFIED guide identity on first read, which is the trust signal
// users pay on.
router.get('/profile', async (req, res) => {
  const userId = requireUserId(req);

  try {
    const guide = await prisma.guideProfile.findUnique({
      where: { userId },
      include: { packages: true },
    });

    if (!guide) {
      return res
        .status(404)
        .json({
          ok: false,
          error: { code: 'GUIDE_PROFILE_NOT_FOUND', message: 'No guide profile yet. Apply to become a guide first.' },
        });
    }

    const restrictions = await prisma.demoEntity.findMany({ where: { OR: [{ entityType: 'GUIDE', entityId: guide.id }, { entityType: 'USER', entityId: userId }] }, include: { access: { select: { userId: true } } } });
    const allowed = restrictions.reduce<Set<string> | null>((previous, rule) => {
      const ids = new Set(rule.access.map(grant => grant.userId));
      return previous === null ? ids : new Set([...previous].filter(id => ids.has(id)));
    }, null);
    return res.set('Cache-Control', 'no-store').status(200).json({ ok: true, data: { ...guide, demoVisibility: { demoMode: restrictions.length > 0, authorizedUserCount: allowed?.size ?? 0 } } });
  } catch (err) {
    logger.error('[Guides] Get profile error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Internal server error' } });
  }
});

// 1b. Apply to become a guide. Every application starts PENDING; any
// supplied licence has its own review status, and guide approval is separate.
const createGuideProfileSchema = z.object({
  identity: guideIdentitySchema,
  licenseNumber: z.preprocess(
    (value) => typeof value === 'string' && value.trim() === '' ? undefined : value,
    z.string().trim().min(4).max(64).optional(),
  ),
  // Public credential URLs are retired. Identity images use the encrypted
  // private application payload instead.
  licensePhotoUrl: z.never().optional(),
  experienceYears: z.number().int().min(0).max(80),
  expertisePlaces: z.array(z.string().trim().min(1)).min(1).max(50),
  languagesSpoken: z.array(z.string().trim().min(1)).min(1).max(20),
  hourlyRate: z.number().nonnegative(),
  dailyRate: z.number().nonnegative(),
});

router.post('/profile', async (req, res) => {
  const parsed = createGuideProfileSchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: parsed.error.issues.some(issue => issue.path[0] === 'identity')
            ? 'Add a government ID image, ID details, a separate portrait and consent. For Aadhaar, enter the full 12-digit number and use a masked image. Update the app if these fields are missing.'
            : 'Please check the guide application details.',
          details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
  }

  const userId = requireUserId(req);

  try {
    const existing = await prisma.guideProfile.findUnique({ where: { userId } });
    if (existing) {
      return res
        .status(409)
        .json({
          ok: false,
          error: { code: 'GUIDE_PROFILE_EXISTS', message: 'You have already applied to become a guide.' },
        });
    }

    const { licenseNumber, identity, experienceYears, expertisePlaces, languagesSpoken, hourlyRate, dailyRate } = parsed.data;
    let encrypted: string;
    try { encrypted = encryptGuideIdentity(identity, userId); }
    catch { return res.status(400).json({ ok: false, error: { code: 'INVALID_IDENTITY_IMAGES', message: 'Both a valid ID image and guide portrait are required. Use JPEG or PNG, under 3 MB and 4096 pixels per side.' } }); }
    const verification = identityRecord(identity, encrypted);
    const { profile: guide, notice } = await prisma.$transaction(async tx => {
      const profile = await tx.guideProfile.create({
      data: {
        userId,
        experienceYears, expertisePlaces, languagesSpoken, hourlyRate, dailyRate,
        expertisePlaceIds: canonicalGuidePlaces(expertisePlaces),
        licenseNumber: licenseNumber ?? null,
        licenseReviewStatus: licenseNumber ? 'PENDING' : 'NOT_PROVIDED',
        identitySubmittedAt: new Date(),
        identityVerification: { create: verification },
        availability: {},
        verifiedStatus: 'PENDING',
      },
      include: { packages: true },
      });
      await tx.consentRecord.create({ data: { userId, category: 'GUIDE_IDENTITY', granted: true, policyVersion: identity.consentVersion } });
      await createGuideAdminNotice(tx, profile.id, verification.revision, false);
      const notice = await createGuideNotice(tx, userId, 'SUBMITTED');
      return { profile, notice };
    });
    await deliverGuideNotice(req.app.get('socketio'), notice);

    return res.status(201).json({ ok: true, data: guide });
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'P2002') return res.status(409).json({ ok: false, error: { code: 'GUIDE_PROFILE_EXISTS', message: 'An application already exists for this account or submitted licence.' } });
    logger.error({ code: err && typeof err === 'object' && 'code' in err ? String(err.code) : 'INTERNAL' }, '[Guides] Could not save application');
    return res
      .status(500)
      .json({ ok: false, error: { code: 'INTERNAL', message: 'Could not submit your application.' } });
  }
});

// Existing applicants can submit missing documents or replace a rejected
// application. Replacement always revokes guide approval atomically.
router.get('/identity', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ownerId = requireUserId(req);
  const identity = await prisma.guideIdentityVerification.findFirst({ where: { guideProfile: { userId: ownerId } } });
  if (!identity) return res.json({ ok: true, data: null });
  let images: { document: string; portrait: string } | null = null;
  let documentNumber: string | null = null;
  if (identity.payloadEncrypted && identity.purgeAfter > new Date()) {
    try {
      const payload = decryptGuideIdentity(identity.payloadEncrypted, ownerId);
      documentNumber = payload.documentType === 'AADHAAR' && payload.documentNumber.length === 4 ? null : payload.documentNumber;
      images = { document: `data:${payload.document.contentType};base64,${payload.document.base64}`, portrait: `data:${payload.portrait.contentType};base64,${payload.portrait.base64}` };
    } catch { return res.status(503).json({ ok: false, error: { code: 'IDENTITY_DOCUMENTS_UNAVAILABLE', message: 'Documents could not be retrieved.' } }); }
  }
  return res.json({ ok: true, data: { documentType: identity.documentType, numberLastFour: identity.numberLastFour, documentNumber, submittedAt: identity.submittedAt, reviewedAt: identity.reviewedAt, images } });
});

router.put('/identity', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const parsed = guideIdentitySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Provide a government ID image, ID details, portrait and consent. Enter the full 12-digit Aadhaar number and use a masked document image.' } });
  let encrypted: string;
  const userId = requireUserId(req);
  try { encrypted = encryptGuideIdentity(parsed.data, userId); }
  catch { return res.status(400).json({ ok: false, error: { code: 'INVALID_IDENTITY_IMAGES', message: 'Choose valid JPEG or PNG images under 3 MB and 4096 pixels per side.' } }); }
  const saved = await prisma.$transaction(async tx => {
    const profile = await tx.guideProfile.findUnique({ where: { userId }, select: { id: true } });
    if (!profile) return null;
    await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${profile.id} FOR UPDATE`;
    const record = identityRecord(parsed.data, encrypted);
    await tx.guideIdentityVerification.upsert({ where: { guideProfileId: profile.id }, create: { guideProfileId: profile.id, ...record }, update: record });
    await tx.consentRecord.create({ data: { userId, category: 'GUIDE_IDENTITY', granted: true, policyVersion: parsed.data.consentVersion } });
    const updated = await tx.guideProfile.update({ where: { id: profile.id }, data: { identitySubmittedAt: record.submittedAt, verifiedStatus: 'PENDING' }, include: { packages: true } });
    await createGuideAdminNotice(tx, profile.id, record.revision, true);
    return { profile: updated, notice: await createGuideNotice(tx, userId, 'RESUBMITTED') };
  });
  if (!saved) return res.status(404).json({ ok: false, error: { code: 'GUIDE_PROFILE_NOT_FOUND', message: 'Apply to become a guide first.' } });
  await deliverGuideNotice(req.app.get('socketio'), saved.notice);
  return res.json({ ok: true, data: saved.profile });
});

// docs/REMEDIATION.md §8.17 — a presigned upload URL for a story cover
// photo, a reel video, or a reel thumbnail (the client says which via
// contentType; image/* vs video/mp4|quicktime is what object-storage.ts
// actually enforces). Registered before the /:id routes below so it isn't
// swallowed as `id: 'media-upload-url'`.
const guideMediaUploadUrlSchema = z.object({
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime']),
});

router.post('/media-upload-url', async (req, res) => {
  const guide = await prisma.guideProfile.findUnique({
    where: { userId: requireUserId(req) },
    select: { identitySubmittedAt: true, verifiedStatus: true, licenseNumber: true, licenseReviewStatus: true },
  });
  if (!guide || !guide.identitySubmittedAt || guide.verifiedStatus !== 'VERIFIED' || (guide.licenseNumber && guide.licenseReviewStatus !== 'APPROVED')) {
    return res.status(403).json({ ok: false, error: { code: 'GUIDE_REVIEW_PENDING', message: 'Guide uploads are available after admin approval.' } });
  }
  const parsed = guideMediaUploadUrlSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'contentType must be an image/jpeg|png|webp or video/mp4|quicktime.',
      },
    });
  }

  try {
    const userId = requireUserId(req);
    const { uploadUrl, publicUrl } = await createGuideMediaUploadUrl(userId, parsed.data.contentType);
    return res.status(200).json({ ok: true, data: { uploadUrl, publicUrl } });
  } catch (err) {
    if (err instanceof ObjectStorageNotConfiguredError) {
      return res
        .status(503)
        .json({
          ok: false,
          error: { code: 'STORAGE_UNAVAILABLE', message: 'Media upload is not available right now.' },
        });
    }
    logger.error('[Guides] Media upload URL failed:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not start the upload.' } });
  }
});

// 1c. Admin review queue + verification decision, recorded in AdminLog.
router.get('/pending', requireRole(['ADMIN']), async (req, res) => {
  try {
    const pending = await prisma.guideProfile.findMany({
      where: { verifiedStatus: 'PENDING' },
      include: { user: { include: { profile: true } } },
      orderBy: { id: 'asc' },
    });
    return res.status(200).json({ ok: true, data: pending });
  } catch (err) {
    logger.error('[Guides] List pending error:', err);
    return res
      .status(500)
      .json({ ok: false, error: { code: 'INTERNAL', message: 'Could not load the review queue.' } });
  }
});

const verifySchema = z.object({ decision: z.enum(['VERIFIED', 'REJECTED']) });

router.post('/:id/verify', requireRole(['ADMIN']), async (req, res) => {
  const parsed = verifySchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'decision must be VERIFIED or REJECTED.' } });
  }
  if (parsed.data.decision === 'VERIFIED') return res.status(409).json({ ok: false, error: { code: 'IDENTITY_REVIEW_REQUIRED', message: 'Use the admin portal to review the current private ID document and portrait before approving a guide.' } });

  const id = req.params.id!;
  const adminId = requireUserId(req);

  try {
    const guide = await prisma.guideProfile.findUnique({ where: { id } });
    if (!guide) {
      return res
        .status(404)
        .json({ ok: false, error: { code: 'GUIDE_PROFILE_NOT_FOUND', message: 'Guide profile not found.' } });
    }

    const [updated] = await prisma.$transaction([
      prisma.guideProfile.update({
        where: { id },
        data: { verifiedStatus: parsed.data.decision },
      }),
      prisma.adminLog.create({
        data: {
          adminId,
          action: `GUIDE_${parsed.data.decision}:${id}`,
          ipAddress: req.ip ?? null,
        },
      }),
    ]);

    return res.status(200).json({ ok: true, data: updated });
  } catch (err) {
    logger.error('[Guides] Verify error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not record the decision.' } });
  }
});

const earningsQuerySchema = z.object({
  range: z.enum(['week', 'month', 'year']).default('week'),
});

/**
 * What counts as a "lead" for a guide: a public, active, not-yet-departed
 * trip going somewhere the guide lists as their expertise.
 *
 * This deliberately reads only trip fields. It used to be built from
 * JoinRequest rows, which meant every guide whose expertise city overlapped
 * a trip could see the full name and photo of every traveller who had asked
 * to join it - people who had never contacted that guide, had no
 * relationship with them, and never agreed to be shown to them. A guide
 * needs to know that demand exists and where it is going, not who is asking.
 */
function leadTripsWhere(expertisePlaces: string[]) {
  return {
    status: 'ACTIVE' as const,
    privacy: 'PUBLIC' as const,
    startDate: { gte: new Date() },
    cities: { hasSome: expertisePlaces ?? [] },
  };
}

// 2. GET Hub & Earnings details
router.get('/:id/earnings', async (req, res) => {
  const { id } = req.params;
  const parsedQuery = earningsQuerySchema.safeParse(req.query);
  if (!parsedQuery.success) {
    return res
      .status(400)
      .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid range parameter.' } });
  }
  const { range } = parsedQuery.data;

  try {
    if (!(await assertOwnsGuideProfile(req, res, id!))) return;

    const guideProfile = await prisma.guideProfile.findUnique({
      where: { id },
      include: {
        user: {
          include: { wallet: true },
        },
      },
    });

    if (!guideProfile) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide profile not found' } });
    }

    const walletBalance = (guideProfile.user?.wallet?.balance ?? 0).toString();
    const periodStart = startOfPeriodIST(range);

    // Fetch confirmed bookings for this guide within the selected period —
    // previously this bucketed every booking ever made into 7 weekday
    // slots regardless of age (docs/REMEDIATION.md §5.7).
    const bookings = await prisma.booking.findMany({
      where: {
        guideProfileId: id,
        status: 'CONFIRMED',
        bookingDate: { gte: periodStart },
      },
      include: {
        payments: true,
      },
    });

    // Chart/display aggregation only — precision loss here doesn't affect
    // anything stored (bookings.amount stays Decimal in the database).
    const totalEarnings = bookings.reduce((sum, b) => sum + Number(b.amount), 0);

    const completedTripsCount = await prisma.booking.count({
      where: {
        guideProfileId: id,
        status: 'COMPLETED',
        bookingDate: { gte: periodStart },
      },
    });

    // Exactly the set GET /:id/leads returns, via one shared definition, so
    // the dashboard tile and the list underneath it can never disagree.
    const activeLeadsCount = await prisma.trip.count({
      where: leadTripsWhere(guideProfile.expertisePlaces),
    });

    // Populate daily chart heights based on day of week of booking date
    const chartData = [
      { day: 'Mon', amt: 0, height: 5, amtText: '₹0' },
      { day: 'Tue', amt: 0, height: 5, amtText: '₹0' },
      { day: 'Wed', amt: 0, height: 5, amtText: '₹0' },
      { day: 'Thu', amt: 0, height: 5, amtText: '₹0' },
      { day: 'Fri', amt: 0, height: 5, amtText: '₹0' },
      { day: 'Sat', amt: 0, height: 5, amtText: '₹0' },
      { day: 'Sun', amt: 0, height: 5, amtText: '₹0' },
    ];

    bookings.forEach((b) => {
      const target = chartData[dayOfWeekBucket(new Date(b.bookingDate))];
      if (target) {
        target.amt += Number(b.amount);
      }
    });

    const maxAmt = Math.max(...chartData.map((c) => c.amt), 1);
    chartData.forEach((c) => {
      c.height = Math.round((c.amt / maxAmt) * 100) || 5;
      c.amtText = c.amt > 0 ? `₹${Math.round(c.amt / 100) / 10}k` : '₹0';
    });

    return res.status(200).json({
      ok: true,
      data: {
        range,
        walletBalance,
        // A string like walletBalance beside it - this was the one money
        // field on the payload leaving as a float (docs/CONVENTIONS.md §3).
        totalEarnings: totalEarnings.toFixed(2),
        completedTripsCount,
        activeLeadsCount,
        chartData,
        hasActivity: bookings.length > 0 || completedTripsCount > 0,
      },
    });
  } catch (err) {
    logger.error('[Guides] Get earnings error:', err);
    return res
      .status(500)
      .json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve earnings stats' } });
  }
});

// 3. Packages CRUD
router.get('/:id/packages', async (req, res) => {
  const { id } = req.params;
  try {
    const guide = await prisma.guideProfile.findUnique({ where: { id }, select: { identitySubmittedAt: true, verifiedStatus: true, licenseNumber: true, licenseReviewStatus: true } });
    if (!guide || !guide.identitySubmittedAt || guide.verifiedStatus !== 'VERIFIED' || (guide.licenseNumber && guide.licenseReviewStatus !== 'APPROVED')) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide listing not found.' } });
    }
    const packages = await prisma.guidePackage.findMany({
      where: { guideProfileId: id },
      orderBy: { createdAt: 'desc' },
    });
    return res.status(200).json({ ok: true, data: packages });
  } catch (err) {
    logger.error('[Guides] Get packages error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve packages' } });
  }
});

// ──────────────────────────────────────────────────────────
//  REVIEWS
//
//  A review has to be earned: the reviewer must have travelled with this
//  guide, and that engagement must be over. See services/guide-reviews.ts.
// ──────────────────────────────────────────────────────────

router.get('/:id/reviews', async (req, res) => {
  const { id } = req.params;
  const parsedQuery = cursorPageQuerySchema.safeParse(req.query);
  if (!parsedQuery.success) {
    return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid limit or cursor.' } });
  }
  const { limit, cursor } = parsedQuery.data;

  try {
    const reviewVisibility = await demoReviewVisibilityWhere(req.user?.id ?? null, isDemoAdministrator(req));
    const rows = await prisma.review.findMany({
      where: { AND: [{ guideProfileId: id }, reviewVisibility, cursorFilter(cursor)] },
      orderBy: { createdAt: 'desc' },
      take: takeWithLookahead(limit),
      include: { reviewer: { include: { profile: true } }, trip: { select: { name: true } } },
    });
    const { items, nextCursor } = buildPage(rows, limit);

    const mapped = items.map((r) => ({
      id: r.id,
      rating: r.rating,
      comment: r.comment,
      reviewerName: r.reviewer?.profile
        ? `${r.reviewer.profile.firstName} ${r.reviewer.profile.lastName || ''}`.trim()
        : r.reviewerName,
      reviewerAvatar: r.reviewer?.profile?.avatarUrl ?? null,
      tripName: r.trip?.name ?? null,
      createdAt: r.createdAt,
    }));

    return res.status(200).json({ ok: true, data: mapped, meta: { cursor: nextCursor } });
  } catch (err) {
    logger.error('[Guides] Get reviews error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve reviews' } });
  }
});

/**
 * What the caller could review this guide for. The client asks before
 * offering a "write a review" action, rather than letting someone compose
 * one and then be refused on submit.
 */
router.get('/:id/reviews/eligibility', async (req, res) => {
  const { id } = req.params;
  try {
    const userId = requireUserId(req);
    const [engagements, hiddenTrips, hiddenBookings] = await Promise.all([
      listEligibleEngagements(id!, userId),
      hiddenDemoEntityIds('TRIP', userId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('GUIDE_BOOKING', userId, isDemoAdministrator(req)),
    ]);
    const data = engagements.filter((engagement) =>
      engagement.kind === 'TRIP' ? !hiddenTrips.includes(engagement.id) : !hiddenBookings.includes(engagement.id));
    return res.status(200).json({ ok: true, data });
  } catch (err) {
    logger.error('[Guides] Review eligibility error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to check review eligibility' } });
  }
});

const reviewSchema = z
  .object({
    rating: z.number().min(1).max(5),
    comment: z.string().trim().max(2000).default(''),
    tripId: z.string().uuid().optional(),
    bookingId: z.string().uuid().optional(),
  })
  .refine((v) => !!v.tripId !== !!v.bookingId, {
    // Exactly one: a review is about a specific engagement, and the server
    // checks that engagement concluded before accepting it.
    message: 'Provide exactly one of tripId or bookingId.',
  });

const ELIGIBILITY_MESSAGES: Record<string, { status: number; code: string; message: string }> = {
  NOT_FOUND: { status: 404, code: 'NOT_FOUND', message: 'That booking or trip was not found for this guide.' },
  NOT_YOURS: { status: 403, code: 'FORBIDDEN', message: 'You can only review a trip or booking you were part of.' },
  NOT_CONCLUDED: { status: 400, code: 'NOT_CONCLUDED', message: 'You can review this guide once the trip has finished.' },
  SELF_REVIEW: { status: 400, code: 'SELF_REVIEW', message: 'You cannot review your own guide profile.' },
  NO_ENGAGEMENT: { status: 400, code: 'NO_ENGAGEMENT', message: 'This guide was not assigned to that trip.' },
};

router.post('/:id/reviews', async (req, res) => {
  const { id } = req.params;
  const parsed = reviewSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Please check the review details.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }

  try {
    const userId = requireUserId(req);
    const { rating, comment, tripId, bookingId } = parsed.data;

    const admin = isDemoAdministrator(req);
    if (tripId) {
      const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { creatorId: true } });
      if (!trip || !(await canAccessDemoEntity('TRIP', tripId, userId, admin)) ||
          !(await canAccessDemoEntity('USER', trip.creatorId, userId, admin))) {
        return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'That booking or trip was not found for this guide.' } });
      }
    }
    if (bookingId) {
      const booking = await prisma.booking.findUnique({
        where: { id: bookingId },
        select: { id: true, userId: true, guideProfileId: true, tripId: true },
      });
      const bookingGuide = booking?.guideProfileId
        ? await prisma.guideProfile.findUnique({ where: { id: booking.guideProfileId }, select: { userId: true } })
        : null;
      if (!booking || !(await canAccessDemoEntity('GUIDE_BOOKING', booking.id, userId, admin)) ||
          !(await canAccessDemoEntity('USER', booking.userId, userId, admin)) ||
          (booking.tripId && !(await canAccessDemoEntity('TRIP', booking.tripId, userId, admin))) ||
          (bookingGuide && !(await canAccessDemoEntity('USER', bookingGuide.userId, userId, admin))) ||
          (booking.guideProfileId && !(await canAccessDemoEntity('GUIDE', booking.guideProfileId, userId, admin)))) {
        return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'That booking or trip was not found for this guide.' } });
      }
    }

    const eligibility = bookingId
      ? await checkBookingEligibility(id!, userId, bookingId)
      : await checkTripEligibility(id!, userId, tripId!);

    if (!eligibility.ok) {
      const mapped = ELIGIBILITY_MESSAGES[eligibility.reason]!;
      return res.status(mapped.status).json({ ok: false, error: { code: mapped.code, message: mapped.message } });
    }

    const reviewer = await prisma.user.findUnique({ where: { id: userId }, include: { profile: true } });
    const reviewerName = reviewer?.profile
      ? `${reviewer.profile.firstName} ${reviewer.profile.lastName || ''}`.trim()
      : (reviewer?.email ? reviewer.email.split('@')[0]! : 'Traveller');

    const review = await prisma.review.create({
      data: {
        guideProfileId: id!,
        reviewerId: userId,
        reviewerName,
        rating,
        comment,
        tripId: eligibility.tripId,
        bookingId: eligibility.bookingId,
      },
    });

    const averageRating = await recomputeGuideRating(id!);

    return res.status(201).json({ ok: true, data: { ...review, guideAverageRating: averageRating } });
  } catch (err) {
    // The (guide, reviewer, engagement) unique indexes are what stop the
    // same trip being reviewed twice, including under a concurrent retry.
    if ((err as { code?: string }).code === 'P2002') {
      return res.status(409).json({
        ok: false,
        error: { code: 'ALREADY_REVIEWED', message: 'You have already reviewed this guide for that trip.' },
      });
    }
    logger.error('[Guides] Create review error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to submit review' } });
  }
});

// ──────────────────────────────────────────────────────────
//  SERVICE ZONES
//
//  Where a guide will actually work, as a circle they define. This is what
//  route matching queries against — `expertisePlaces` is free text and
//  cannot answer whether a guide covers a stop 40km outside a named city.
// ──────────────────────────────────────────────────────────

const serviceZoneSchema = z.object({
  label: z.string().trim().min(1).max(120),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  // Capped so one guide cannot declare a zone covering the subcontinent and
  // appear as a match for every route in the app.
  radiusKm: z.number().int().min(1).max(500),
});

router.get('/:id/service-zones', async (req, res) => {
  const { id } = req.params;
  try {
    const guide = await prisma.guideProfile.findUnique({ where: { id }, select: { identitySubmittedAt: true, verifiedStatus: true, licenseNumber: true, licenseReviewStatus: true } });
    if (!guide || !guide.identitySubmittedAt || guide.verifiedStatus !== 'VERIFIED' || (guide.licenseNumber && guide.licenseReviewStatus !== 'APPROVED')) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide listing not found.' } });
    }
    const zones = await prisma.guideServiceZone.findMany({
      where: { guideProfileId: id },
      orderBy: { createdAt: 'asc' },
    });
    return res.status(200).json({ ok: true, data: zones });
  } catch (err) {
    logger.error('[Guides] Get service zones error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve service zones' } });
  }
});

router.post('/:id/service-zones', async (req, res) => {
  const { id } = req.params;
  const parsed = serviceZoneSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Please check the service area details.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }
  try {
    if (!(await assertOwnsGuideProfile(req, res, id!))) return;

    const zone = await prisma.$transaction(async tx => {
      await requireApprovedGuide(tx, id!);
      const created = await tx.guideServiceZone.create({ data: { guideProfileId: id!, ...parsed.data } });
      await revalidateGuideAssignments(tx, id!);
      return created;
    }, { isolationLevel: 'Serializable' });
    return res.status(201).json({ ok: true, data: zone });
  } catch (err) {
    logger.error('[Guides] Create service zone error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to create service zone' } });
  }
});

router.delete('/:id/service-zones/:zoneId', async (req, res) => {
  const { id, zoneId } = req.params;
  try {
    if (!(await assertOwnsGuideProfile(req, res, id!))) return;

    // Scoped to this guide's own zones: the :id segment only proves the
    // caller owns *a* profile, so deleting by zoneId alone would let one
    // guide remove another's zone.
    const deleted = await prisma.$transaction(async tx => {
      await requireApprovedGuide(tx, id!);
      const removed = await tx.guideServiceZone.deleteMany({ where: { id: zoneId, guideProfileId: id! } });
      await revalidateGuideAssignments(tx, id!);
      return removed;
    }, { isolationLevel: 'Serializable' });
    if (deleted.count === 0) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Service zone not found.' } });
    }
    return res.status(200).json({ ok: true, data: { message: 'Service zone removed.' } });
  } catch (err) {
    logger.error('[Guides] Delete service zone error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to delete service zone' } });
  }
});

const packageSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).default(''),
  price: z.number().positive(),
  durationDays: z.number().int().min(1),
  citiesIncluded: z.array(z.string().trim().min(1)).default([]),
});
const packageUpdateSchema = packageSchema.partial();

/**
 * A package's :id path segment only proves the caller owns *a* guide
 * profile — without also checking the package itself belongs to that same
 * profile, an owner of guide profile A could update or delete guide profile
 * B's package just by supplying A's id and B's packageId.
 */
async function assertPackageBelongsToGuide(
  res: { status: (c: number) => { json: (b: unknown) => unknown } },
  packageId: string,
  guideProfileId: string,
): Promise<boolean> {
  const pkg = await prisma.guidePackage.findUnique({ where: { id: packageId }, select: { guideProfileId: true } });
  if (!pkg || pkg.guideProfileId !== guideProfileId) {
    res.status(404).json({ ok: false, error: { code: 'PACKAGE_NOT_FOUND', message: 'Package not found.' } });
    return false;
  }
  return true;
}

router.post('/:id/packages', async (req, res) => {
  const { id } = req.params;
  const parsed = packageSchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Please check the package details.' } });
  }
  try {
    if (!(await assertOwnsGuideProfile(req, res, id!))) return;

    const newPackage = await prisma.guidePackage.create({
      data: {
        guideProfileId: id!,
        ...parsed.data,
      },
    });
    return res.status(201).json({ ok: true, data: newPackage });
  } catch (err) {
    logger.error('[Guides] Create package error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to create package' } });
  }
});

router.put('/:id/packages/:packageId', async (req, res) => {
  const { id, packageId } = req.params;
  const parsed = packageUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Please check the package details.' } });
  }
  try {
    if (!(await assertOwnsGuideProfile(req, res, id!))) return;
    if (!(await assertPackageBelongsToGuide(res, packageId!, id!))) return;

    // Strip undefined keys — zod's .partial() types them as `T | undefined`,
    // which exactOptionalPropertyTypes treats as distinct from "absent" and
    // Prisma's *UpdateInput types reject outright.
    const data = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined));

    const updated = await prisma.guidePackage.update({
      where: { id: packageId },
      data,
    });
    return res.status(200).json({ ok: true, data: updated });
  } catch (err) {
    logger.error('[Guides] Update package error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to update package' } });
  }
});

router.delete('/:id/packages/:packageId', async (req, res) => {
  const { id, packageId } = req.params;
  try {
    if (!(await assertOwnsGuideProfile(req, res, id!))) return;
    if (!(await assertPackageBelongsToGuide(res, packageId!, id!))) return;

    await prisma.guidePackage.delete({
      where: { id: packageId },
    });
    return res.status(200).json({ ok: true, data: { message: 'Package deleted successfully' } });
  } catch (err) {
    logger.error('[Guides] Delete package error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to delete package' } });
  }
});

// 4. Reels CRUD
router.get('/:id/reels', async (req, res) => {
  const { id } = req.params;
  const parsedQuery = cursorPageQuerySchema.safeParse(req.query);
  if (!parsedQuery.success) {
    return res
      .status(400)
      .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid limit or cursor.' } });
  }
  const { limit, cursor } = parsedQuery.data;

  try {
    const guide = await prisma.guideProfile.findUnique({ where: { id }, select: { identitySubmittedAt: true, verifiedStatus: true, licenseNumber: true, licenseReviewStatus: true } });
    if (!guide || !guide.identitySubmittedAt || guide.verifiedStatus !== 'VERIFIED' || (guide.licenseNumber && guide.licenseReviewStatus !== 'APPROVED')) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide listing not found.' } });
    }
    const rows = await prisma.guideReel.findMany({
      where: { guideProfileId: id, ...cursorFilter(cursor) },
      orderBy: { createdAt: 'desc' },
      take: takeWithLookahead(limit),
    });
    const { items, nextCursor } = buildPage(rows, limit);
    return res.status(200).json({ ok: true, data: items, meta: { cursor: nextCursor } });
  } catch (err) {
    logger.error('[Guides] Get reels error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve reels' } });
  }
});

// docs/REMEDIATION.md §5.1: this route had zero input validation
// (destructured straight off req.body, unbounded strings, no URL check) —
// found in passing while wiring the real upload flow that produces these
// URLs (§8.17).
const createReelSchema = z.object({
  videoUrl: remoteMediaUrl,
  thumbnailUrl: remoteMediaUrl.optional(),
  caption: z.string().trim().max(500).optional(),
});

router.post('/:id/reels', async (req, res) => {
  const { id } = req.params;
  const parsed = createReelSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Please check the reel details.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }

  try {
    if (!(await assertOwnsGuideProfile(req, res, id!))) return;

    const newReel = await prisma.guideReel.create({
      data: {
        guideProfileId: id,
        videoUrl: parsed.data.videoUrl,
        thumbnailUrl: parsed.data.thumbnailUrl ?? null,
        caption: parsed.data.caption ?? '',
      },
    });
    return res.status(201).json({ ok: true, data: newReel });
  } catch (err) {
    logger.error('[Guides] Create reel error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to publish reel' } });
  }
});

// 5. Live Status (Coordinates & Booking link)
router.get('/:id/live-status', async (req, res) => {
  const { id } = req.params;
  try {
    // This route returns the guide's exact current location, so it must use
    // the same visibility switch as the live-people map and socket updates.
    if (!(await canAccessDemoComponent('map.livePeople', req.user?.id ?? null, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide profile not found' } });
    }
    const guideProfile = await prisma.guideProfile.findUnique({
      where: { id },
    });

    if (!guideProfile) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide profile not found' } });
    }

    const latestLoc = await prisma.liveLocation.findFirst({
      where: { userId: guideProfile.userId,
        updatedAt: { gte: new Date(Date.now() - 60_000) },
        user: { profile: { locationSharing: true, guideLocationActive: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });

    // Check if there is an active guiding booking right now
    const activeBooking = await prisma.booking.findFirst({
      where: {
        guideProfileId: id,
        status: 'CONFIRMED',
      },
      orderBy: { bookingDate: 'desc' },
      select: { id: true, targetId: true, amount: true, userId: true, tripId: true },
    });
    const viewerId = req.user?.id ?? null;
    const admin = isDemoAdministrator(req);
    const bookingVisible = activeBooking ? await Promise.all([
      canAccessDemoEntity('GUIDE_BOOKING', activeBooking.id, viewerId, admin),
      canAccessDemoEntity('USER', activeBooking.userId, viewerId, admin),
      ...(activeBooking.tripId ? [canAccessDemoEntity('TRIP', activeBooking.tripId, viewerId, admin)] : []),
    ]).then((checks) => checks.every(Boolean)) : false;

    return res.status(200).json({
      ok: true,
      data: {
        location: latestLoc,
        activeGuiding: activeBooking && bookingVisible
          ? {
              bookingId: activeBooking.id,
              targetId: activeBooking.targetId,
              amount: activeBooking.amount,
            }
          : null,
      },
    });
  } catch (err) {
    logger.error('[Guides] Get live status error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve live status' } });
  }
});

// docs/REMEDIATION.md §5.1 — this route took `latitude`/`longitude` straight
// off req.body and ran them through parseFloat, so a missing or non-numeric
// value became NaN and was written to the guide's LiveLocation row, and a
// value outside the real coordinate range was accepted as-is. Both put a
// guide's pin somewhere that is not a place, on a map other users navigate
// by (§8.8).
const liveStatusSchema = z.object({
  latitude: z.coerce.number().min(-90).max(90),
  longitude: z.coerce.number().min(-180).max(180),
});

router.post('/:id/live-status', async (req, res) => {
  const { id } = req.params;
  const parsed = liveStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'latitude must be between -90 and 90, and longitude between -180 and 180.',
      },
    });
  }
  const { latitude, longitude } = parsed.data;
  try {
    // Without this, anyone could spoof any guide's GPS position.
    if (!(await assertOwnsGuideProfile(req, res, id!))) return;

    const guideProfile = await prisma.guideProfile.findUnique({
      where: { id },
    });

    if (!guideProfile) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide profile not found' } });
    }

    const updatedLoc = await writeGuideLocation(guideProfile.userId, latitude, longitude);
    if (!updatedLoc) return res.status(403).json({ ok: false, error: { code: 'LOCATION_SHARING_DISABLED', message: 'Enable location sharing and start broadcasting first.' } });

    return res.status(200).json({ ok: true, data: updatedLoc });
  } catch (err) {
    logger.error('[Guides] Post live status error:', err);
    return res
      .status(500)
      .json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to update live location status' } });
  }
});

router.post('/:id/live-status/start', async (req, res) => {
  if (!await assertOwnsGuideProfile(req, res, req.params.id!)) return;
  const guide = await prisma.guideProfile.findUniqueOrThrow({ where: { id: req.params.id! } });
  const active = await setGuideBroadcast(guide.userId, guide.id, true);
  return res.status(active ? 200 : 403).json(active ? { ok: true, data: { active } } : { ok: false, error: { code: 'LOCATION_SHARING_DISABLED', message: 'Enable location sharing in Privacy Settings first.' } });
});
router.delete('/:id/live-status', async (req, res) => {
  if (!await assertOwnsGuideProfile(req, res, req.params.id!)) return;
  const guide = await prisma.guideProfile.findUniqueOrThrow({ where: { id: req.params.id! } });
  await setGuideBroadcast(guide.userId, guide.id, false);
  return res.json({ ok: true, data: { active: false } });
});

// 6. Guide leads - public trips matching this guide's expertise, with the
// guide's own quote (if any) attached so the "Send Quote" button reflects
// server truth rather than component state that dies on unmount.
router.get('/:id/leads', async (req, res) => {
  const { id } = req.params;
  try {
    if (!(await assertOwnsGuideProfile(req, res, id!))) return;

    const guideProfile = await prisma.guideProfile.findUnique({ where: { id } });
    if (!guideProfile) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide profile not found' } });
    }

    const userId = requireUserId(req);
    if (!(await canAccessDemoComponent('trip.publicListings', userId, isDemoAdministrator(req)))) {
      return res.status(200).json({ ok: true, data: [] });
    }
    const [hiddenTrips, hiddenUsers, hiddenBookings] = await Promise.all([
      hiddenDemoEntityIds('TRIP', userId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('USER', userId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('TRIP_BOOKING', userId, isDemoAdministrator(req)),
    ]);
    const trips = await prisma.trip.findMany({
      where: { AND: [leadTripsWhere(guideProfile.expertisePlaces), { id: { notIn: hiddenTrips } }, { creatorId: { notIn: hiddenUsers } }] },
      orderBy: { startDate: 'asc' },
      take: 20,
      include: {
        _count: { select: { requests: { where: { id: { notIn: hiddenBookings }, userId: { notIn: hiddenUsers } } } } },
        quotes: { where: { guideProfileId: id! } },
      },
    });

    const leads = trips.map((t) => {
      const myQuote = t.quotes[0];
      return {
        id: t.id,
        tripId: t.id,
        tripName: t.name,
        destination: t.cities.join(' → '),
        cities: t.cities,
        groupSize: t.totalSeats,
        seatsFilled: t.totalSeats - t.availableSeats,
        interestedCount: t._count.requests,
        durationDays: t.durationDays,
        // Money as a string (docs/CONVENTIONS.md §3).
        budget: t.budget.toFixed(2),
        startDate: t.startDate.toISOString().split('T')[0],
        // The organiser's own words about their trip, or nothing. The old
        // version invented "Looking for a guide for this trip." and
        // attributed it to a traveller who never wrote it.
        description: t.description || null,
        quote: myQuote
          ? { id: myQuote.id, amount: myQuote.amount.toFixed(2), status: myQuote.status, message: myQuote.message }
          : null,
      };
    });

    return res.status(200).json({ ok: true, data: leads });
  } catch (err) {
    logger.error('[Guides] Get leads error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve leads' } });
  }
});

// 7. Quotes. travel-guide.tsx has always had a "Send Quote" button; until
// now it set a local Set<string> and toasted "your bid has been sent to the
// traveler. They will be notified immediately." Nothing was sent, nothing
// was stored, and no endpoint existed to receive it.
const createQuoteSchema = z.object({
  tripId: z.string().uuid(),
  amount: z.number().positive().max(10_000_000),
  message: z.string().trim().max(1000).optional(),
});

router.post('/:id/quotes', async (req, res) => {
  const { id } = req.params;
  const parsed = createQuoteSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Please enter a quote amount in rupees.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }

  try {
    if (!(await assertOwnsGuideProfile(req, res, id!))) return;

    const guide = await prisma.guideProfile.findUnique({
      where: { id },
      include: { user: { include: { profile: true } } },
    });
    if (!guide) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide profile not found' } });
    }

    const { tripId, amount, message } = parsed.data;
    const trip = await prisma.trip.findUnique({ where: { id: tripId } });
    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
    }
    if (!(await canAccessDemoComponent('trip.publicListings', guide.userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('TRIP', tripId, guide.userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('USER', trip.creatorId, guide.userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('GUIDE', guide.id, guide.userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
    }
    // Only quote on what the guide could actually see as a lead - not on a
    // private trip, a finished one, or their own.
    if (trip.creatorId === guide.userId) {
      return res
        .status(400)
        .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'You cannot quote on your own trip.' } });
    }
    if (trip.privacy !== 'PUBLIC' || trip.status !== 'ACTIVE' || trip.startDate.getTime() < Date.now()) {
      return res
        .status(400)
        .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'This trip is no longer open to quotes.' } });
    }

    // Re-quoting replaces the guide's standing offer and puts it back to
    // PENDING, rather than stacking rows in the organiser's inbox.
    const guideName = guide.user?.profile?.firstName
      ? `${guide.user.profile.firstName} ${guide.user.profile.lastName || ''}`.trim()
      : 'A guide';
    const title = 'New guide quote';
    const { quote, notice } = await prisma.$transaction(async tx => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "GuideProfile" WHERE "id" = ${guide.id} FOR UPDATE`;
      if (!locked.length) throw new ApiError(404, 'NOT_FOUND', 'Guide profile not found.');
      const quote = await tx.guideQuote.upsert({
        where: { guideProfileId_tripId: { guideProfileId: guide.id, tripId } },
        create: { guideProfileId: guide.id, tripId, amount, message: message ?? null, status: 'PENDING' },
        update: { amount, message: message ?? null, status: 'PENDING' },
      });
      const notice = await tx.notification.create({ data: {
        userId: trip.creatorId, guideProfileId: guide.id, subjectUserId: guide.userId, type: 'TRIP', title,
        content: `${guideName} quoted ₹${quote.amount.toFixed(2)} to guide ${trip.name}.`, time: 'Just now', tripId,
      } });
      return { quote, notice };
    });
    if (await canReceiveDemoEvent(trip.creatorId, notice)) await sendPushToUsers([trip.creatorId], 'TRIP', {
      title,
      body: notice.content,
      data: { screen: 'trip', tripId },
    });

    return res.status(201).json({
      ok: true,
      data: {
        id: quote.id,
        tripId: quote.tripId,
        amount: quote.amount.toFixed(2),
        message: quote.message,
        status: quote.status,
      },
    });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    logger.error('[Guides] Create quote error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not send your quote.' } });
  }
});

// The guide's own outbox, so they can see what an organiser did with a bid.
router.get('/:id/quotes', async (req, res) => {
  const { id } = req.params;
  try {
    if (!(await assertOwnsGuideProfile(req, res, id!))) return;

    const userId = requireUserId(req);
    const [hiddenTrips, hiddenUsers] = await Promise.all([
      hiddenDemoEntityIds('TRIP', userId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('USER', userId, isDemoAdministrator(req)),
    ]);

    const quotes = await prisma.guideQuote.findMany({
      where: { guideProfileId: id, tripId: { notIn: hiddenTrips }, trip: { is: { creatorId: { notIn: hiddenUsers } } } },
      orderBy: { updatedAt: 'desc' },
      include: { trip: { select: { id: true, name: true, cities: true, startDate: true } } },
    });

    return res.status(200).json({
      ok: true,
      data: quotes.map((q) => ({
        id: q.id,
        tripId: q.tripId,
        tripName: q.trip.name,
        destination: q.trip.cities.join(' → '),
        startDate: q.trip.startDate.toISOString().split('T')[0],
        amount: q.amount.toFixed(2),
        message: q.message,
        status: q.status,
      })),
    });
  } catch (err) {
    logger.error('[Guides] List quotes error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not load your quotes.' } });
  }
});

export default router;
