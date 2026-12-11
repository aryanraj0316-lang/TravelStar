import { safetySets } from '../../services/content-safety';
import { displayName } from '../../services/trip-payments';
import { Router } from 'express';
import { z } from 'zod';
import { remoteMediaUrl } from '../../lib/validators';
import { RecommendationService } from '../../services/recommendation';
import prisma from '../../services/db';
import { getOrganizerAgreementView, organizerAgreementInputSchema, saveOrganizerAgreement } from '../../services/organizer-agreement';
import { logger } from '../../lib/logger';
import { requireUserId } from '../../lib/auth-context';
import { calculateMidwayPrice } from '../../services/midway-pricing';
import { coordsForCity, haversineKm, stateForCity } from '../../lib/india-city-coords';
import { boundingBox, resolveTripCoordinates } from '../../lib/trip-coordinates';
import { extractRouteWaypoints, findGuidesForRoute } from '../../services/guide-route-matching';
import { computeBalances, paiseToRupeeString, rupeesToPaise, settle } from '../../services/expense-split';
import { env } from '../../config/env';
import { createTripCoverUploadUrl, ObjectStorageNotConfiguredError } from '../../lib/object-storage';
import { sendPushToUsers } from '../../lib/push';
import { canAccessDemoChatRoom, canAccessDemoComponent, canAccessDemoEntity, canReceiveDemoEvent, demoReviewVisibilityWhere, hiddenDemoEntityIds, isDemoAdministrator } from '../../services/demo-visibility';
import { requireApprovedGuide } from '../../services/guide-identity';
import { acceptedTripGuides, removeUnusedGuideGroup } from '../../services/guide-group';
import { ApiError } from '../../lib/http';
import { assertGuideAvailable, requestGuideAssignment, revalidateTripAssignments } from '../../services/guide-engagements';
import { randomUUID } from 'node:crypto';
import { guidePlaceId } from '../../services/guide-places';

const router = Router();

async function gateTripDemoAccess(req: import('express').Request, res: import('express').Response, tripId: string, next: () => void) {
  const userId = req.user?.id ?? null;
  const admin = isDemoAdministrator(req);
  if (!(await canAccessDemoComponent('trip.publicListings', userId, admin))) {
    return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
  }
  const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { id: true, creatorId: true } });
  if (!trip) return next();
  if (!(await canAccessDemoEntity('TRIP', tripId, userId, admin)) ||
      !(await canAccessDemoEntity('USER', trip.creatorId, userId, admin))) {
    return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
  }
  return next();
}

router.param('id', (req, res, next, id) => {
  void gateTripDemoAccess(req, res, id, next).catch(next);
});

router.param('tripId', (req, res, next, id) => {
  void gateTripDemoAccess(req, res, id, next).catch(next);
});

/** Same heuristic used everywhere a Trip needs a display category/travelStyle
 * derived from its name — there is no dedicated column for this, so this is
 * the one place that decides it. */
function deriveCategory(name: string): { travelStyle: string; category: string } {
  const n = name.toLowerCase();
  if (n.includes('spiritual') || n.includes('vrindavan') || n.includes('varanasi')) {
    return { travelStyle: 'RELIGIOUS', category: 'Religious' };
  }
  if (n.includes('kerala') || n.includes('backwaters') || n.includes('nature')) {
    return { travelStyle: 'NATURE', category: 'Nature' };
  }
  if (n.includes('heritage') || n.includes('taj mahal')) {
    return { travelStyle: 'HERITAGE', category: 'Heritage' };
  }
  return { travelStyle: 'ADVENTURE', category: 'Adventure' };
}

// A trip whose organiser uploaded no cover photo has no cover photo. This
// used to match on the trip's *name* and hand back a stock Unsplash shot -
// so a trip called "Ladakh with friends" was presented with a photograph
// nobody on it had taken, of a place it might not even visit. The client
// renders a placeholder from the trip name instead.
function deriveCoverImage(_name: string, coverImage: string | null): string | null {
  return coverImage;
}

type TripWithCreator = {
  id: string;
  name: string;
  creatorId: string;
  creator: { role: string; profile: { firstName: string; lastName: string; avatarUrl?: string | null } | null } | null;
  chatRoom: { id: string } | null;
  cities: string[];
  durationDays: number;
  startDate: Date;
  endDate: Date;
  budget: { toString(): string };
  availableSeats: number;
  totalSeats: number;
  meetingPoint: string;
  guideIncluded: boolean;
  foodIncluded: boolean;
  hotelIncluded: boolean;
  cabIncluded: boolean;
  privacy: string;
  coverImage: string | null;
  category: string | null;
  languages: string[];
};

function mapTrip(t: TripWithCreator, tokenUserId: string | null) {
  const creatorName = t.creator?.profile
    ? `${t.creator.profile.firstName} ${t.creator.profile.lastName} (${t.creator.role === 'GUIDE' ? 'Guide' : 'Organizer'})`
    : 'Unknown Organizer';
  const creatorAvatar = t.creator?.profile?.avatarUrl ?? null;
  const { travelStyle, category } = deriveCategory(t.name);

  return {
    id: t.id,
    name: t.name,
    creator: creatorName,
    creatorId: t.creatorId,
    creatorAvatar,
    isMyTrip: tokenUserId ? t.creatorId === tokenUserId : false,
    chatRoomId: t.chatRoom?.id || null,
    cities: t.cities,
    startDate: t.startDate.toISOString().split('T')[0],
    endDate: t.endDate.toISOString().split('T')[0],
    durationDays: t.durationDays,
    budget: t.budget.toString(), // money crosses the wire as a string — docs/CONVENTIONS.md §3
    availableSeats: t.availableSeats,
    totalSeats: t.totalSeats,
    meetingPoint: t.meetingPoint,
    guideIncluded: t.guideIncluded,
    foodIncluded: t.foodIncluded,
    hotelIncluded: t.hotelIncluded,
    cabIncluded: t.cabIncluded,
    privacy: t.privacy,
    membersCount: t.totalSeats - t.availableSeats,
    coverImage: deriveCoverImage(t.name, t.coverImage),
    category: t.category || category,
    languages: t.languages,
    travelStyle,
  };
}

const TRIP_INCLUDE = {
  creator: { include: { profile: true } },
  chatRoom: true,
} as const;

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;

// List Trips (with optional query filters), pushed into SQL rather than
// loading everything and filtering in JS — docs/REMEDIATION.md §5.9.
// docs/REMEDIATION.md §8.3: search.tsx used to source its "browse all trips"
// list from this route's plain 20-row default and then filter/sort that
// fixed page entirely client-side — so anything past the most recent 20
// trips was invisible to search, category, and budget filters alike, no
// matter what the user typed. `cursor` (same createdAt-keyed pattern as
// feed.ts) makes the full result set reachable via infinite scroll, and
// `guideRequired`/`verifiedOnly` join the filters that were already
// server-side (category/search/maxBudget) so the client no longer needs to
// re-derive them from a possibly-truncated page. `search`'s city match is a
// $queryRaw substring scan (see below), not a real full-text index — fine
// at this table's size, worth revisiting if it grows.
const listTripsQuerySchema = z.object({
  category: z.string().trim().min(1).optional(),
  search: z.string().trim().min(1).max(200).optional(),
  maxBudget: z.coerce.number().positive().optional(),
  guideRequired: z.coerce.boolean().optional(),
  verifiedOnly: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
  cursor: z.coerce.date().optional(),
});

router.get('/', async (req, res) => {
  const parsed = listTripsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid trips query.' } });
  }
  const { category, search, maxBudget, guideRequired, verifiedOnly, cursor } = parsed.data;
  // Public browse route — anonymous callers get isMyTrip: false throughout.
  const tokenUserId = req.user?.id ?? null;

  const pageSize = Math.min(MAX_PAGE_SIZE, parsed.data.limit ?? DEFAULT_PAGE_SIZE);

  try {
    if (!(await canAccessDemoComponent('trip.publicListings', tokenUserId, isDemoAdministrator(req)))) {
      return res.status(200).json({ ok: true, data: [], meta: { cursor: undefined } });
    }
    const [hiddenTrips, hiddenUsers] = await Promise.all([
      hiddenDemoEntityIds('TRIP', tokenUserId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('USER', tokenUserId, isDemoAdministrator(req)),
    ]);
    const where: Record<string, unknown> = {
      status: { not: 'CANCELLED' },
      id: { notIn: hiddenTrips },
      creatorId: { notIn: hiddenUsers },
    };
    if (category && category !== 'All') {
      where.category = { equals: category, mode: 'insensitive' };
    }
    if (maxBudget !== undefined) {
      where.budget = { lte: maxBudget };
    }
    if (search) {
      // Matches every field search.tsx's old client-side filter checked
      // (name, cities, creator, meetingPoint) so moving this server-side
      // doesn't quietly narrow what search can find. Prisma's `has` on a
      // Postgres text[] column is an exact-element match — "jai" would not
      // find a trip whose cities include "Jaipur" — which is worse parity
      // than the client-side filter it replaced (a real .includes()
      // substring check). $queryRaw is the only way to substring-match
      // inside an array column; `search` is passed as a bound parameter
      // (tagged template), not interpolated, so this isn't injectable.
      const cityMatches = await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Trip" WHERE EXISTS (
          SELECT 1 FROM unnest(cities) AS city WHERE city ILIKE ${`%${search}%`}
        )
      `;
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { id: { in: cityMatches.map((t) => t.id) } },
        { meetingPoint: { contains: search, mode: 'insensitive' } },
        { creator: { profile: { firstName: { contains: search, mode: 'insensitive' } } } },
        { creator: { profile: { lastName: { contains: search, mode: 'insensitive' } } } },
      ];
    }
    if (guideRequired) {
      where.guideIncluded = true;
    }
    if (verifiedOnly) {
      // "Verified" here means the trip's creator is a Guide or Organizer
      // account, not a plain Tourist — the same distinction the client used
      // to make by string-matching mapTrip's *display* creator label
      // (`.includes('Organizer')`/`.includes('Guide')`), which broke the
      // moment that label's wording changed. Filtering the real role
      // column is both server-side and more correct.
      where.creator = { role: { in: ['GUIDE', 'ORGANIZER'] } };
    }
    if (cursor) {
      where.createdAt = { lt: cursor };
    }

    const dbTrips = await prisma.trip.findMany({
      where,
      include: TRIP_INCLUDE,
      orderBy: { createdAt: 'desc' },
      take: pageSize,
    });

    const lastTrip = dbTrips[dbTrips.length - 1];
    const nextCursor = dbTrips.length === pageSize && lastTrip ? lastTrip.createdAt.toISOString() : undefined;

    return res
      .status(200)
      .json({ ok: true, data: dbTrips.map((t) => mapTrip(t, tokenUserId)), meta: { cursor: nextCursor } });
  } catch (err) {
    logger.error('[Trips] List error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve trips' } });
  }
});

// Nearby trips — docs/REMEDIATION.md §8.13. Previously returned a hardcoded
// list of Delhi-area places regardless of the caller, and the client
// fabricated a fake Trip object from each place and POSTed a join request
// for a nonexistent trip id. Now returns real public, active, upcoming
// trips. When the caller passes their device location (?lat=&lng=), each
// trip is annotated with an honest straight-line distance from that point
// to the first city on its route that we have reference coordinates for
// (see lib/india-city-coords.ts — no geocoding-service credentials in this
// project), and the list is sorted nearest-first. Trips with no
// recognisable city sort last with distanceKm: null. A real
// routing/geocoding integration would replace the straight-line math.
//
// radiusKm/city/state are three independent, combinable filters — not one
// mode the caller picks between. radiusKm requires an origin (lat/lng) and
// excludes trips with no computable distance, since "within N km" is
// meaningless without a distance. city/state match against ANY city on the
// trip's route (t.cities), not just the nearest one, so a trip is not
// hidden from a state filter just because its nearest-to-user city happens
// to be in a different state than one further along its own route.
const nearbyQuerySchema = z.object({
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
  radiusKm: z.coerce.number().positive().max(5000).optional(),
  city: z.string().trim().min(1).max(200).optional(),
  state: z.string().trim().min(1).max(200).optional(),
});

router.get('/nearby', async (req, res) => {
  const parsed = nearbyQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Invalid location query.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }
  const { lat, lng, limit, radiusKm, city, state } = parsed.data;
  const origin = lat !== undefined && lng !== undefined ? { lat, lng } : null;
  const tokenUserId = req.user?.id ?? null;
  const cityFilter = city?.trim().toLowerCase();
  const stateFilter = state?.trim().toLowerCase();

  try {
    if (!(await canAccessDemoComponent('trip.publicListings', tokenUserId, isDemoAdministrator(req)))) {
      return res.status(200).json({ ok: true, data: [] });
    }
    // A radius search is bounded in the database first: the box always
    // contains the circle, so this narrows the scan on the
    // (latitude, longitude) index without ever excluding a trip the exact
    // haversine pass below would have kept. Trips whose coordinates were
    // never resolved are still admitted here so the per-stop/city fallback
    // can place them — rows created before Trip carried coordinates.
    const box = origin && radiusKm !== undefined ? boundingBox(origin, radiusKm) : null;

    const [hiddenTrips, hiddenUsers] = await Promise.all([
      hiddenDemoEntityIds('TRIP', tokenUserId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('USER', tokenUserId, isDemoAdministrator(req)),
    ]);
    const dbTrips = await prisma.trip.findMany({
      where: {
        privacy: 'PUBLIC',
        status: 'ACTIVE',
        endDate: { gte: new Date() },
        id: { notIn: hiddenTrips },
        creatorId: { notIn: hiddenUsers },
        ...(box
          ? {
              OR: [
                {
                  latitude: { gte: box.minLat, lte: box.maxLat },
                  longitude: { gte: box.minLng, lte: box.maxLng },
                },
                { latitude: null },
              ],
            }
          : {}),
      },
      include: { ...TRIP_INCLUDE, timeline: { select: { city: true, latitude: true, longitude: true }, orderBy: { order: 'asc' } } },
      orderBy: { startDate: 'asc' },
      // City/state filtering and the exact distance pass happen in
      // application code below, so this over-fetches a bounded page rather
      // than the final `limit` when any filter is active — otherwise a
      // filter could legitimately empty an already-limited page even though
      // matching trips exist further down.
      take: cityFilter || stateFilter || radiusKm ? MAX_PAGE_SIZE : (limit ?? DEFAULT_PAGE_SIZE),
    });

    const filtered = dbTrips
      .map((t) => {
        const base = mapTrip(t, tokenUserId);
        let distanceKm: number | null = null;
        let nearestCity: string | null = null;

        if (origin) {
          // Every point we can honestly place on this route, nearest wins:
          // the trip's own stored coordinates first, then each timeline
          // stop, then the city table for routes that carry neither.
          const candidates: { coords: { lat: number; lng: number }; city: string | null }[] = [];

          if (t.latitude !== null && t.longitude !== null) {
            candidates.push({ coords: { lat: t.latitude, lng: t.longitude }, city: t.cities[0] ?? null });
          }
          for (const stop of t.timeline) {
            if (stop.latitude !== null && stop.longitude !== null) {
              candidates.push({ coords: { lat: stop.latitude, lng: stop.longitude }, city: stop.city });
            }
          }
          if (candidates.length === 0) {
            for (const c of t.cities) {
              const coords = coordsForCity(c);
              if (coords) candidates.push({ coords, city: c });
            }
          }

          for (const candidate of candidates) {
            const d = haversineKm(origin, candidate.coords);
            if (distanceKm === null || d < distanceKm) {
              distanceKm = d;
              nearestCity = candidate.city;
            }
          }
        }

        return {
          ...base,
          distanceKm: distanceKm === null ? null : Math.round(distanceKm),
          distanceIsApproximate: distanceKm !== null,
          nearestCity,
          _cities: t.cities,
        };
      })
      .filter((trip) => {
        if (radiusKm !== undefined && (trip.distanceKm === null || trip.distanceKm > radiusKm)) return false;
        if (cityFilter && !trip._cities.some((c) => c.trim().toLowerCase() === cityFilter)) return false;
        if (stateFilter && !trip._cities.some((c) => stateForCity(c)?.toLowerCase() === stateFilter)) return false;
        return true;
      });

    if (origin) {
      filtered.sort((a, b) => {
        if (a.distanceKm === null && b.distanceKm === null) return 0;
        if (a.distanceKm === null) return 1;
        if (b.distanceKm === null) return -1;
        return a.distanceKm - b.distanceKm;
      });
    }

    const annotated = filtered.slice(0, limit ?? DEFAULT_PAGE_SIZE).map(({ _cities, ...trip }) => trip);

    return res.status(200).json({ ok: true, data: annotated });
  } catch (err) {
    logger.error('[Trips] Nearby error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve nearby trips' } });
  }
});

// Get the authenticated user's confirmed trips — the real, payment-free v1
// stand-in for a "booking" (docs/REMEDIATION.md §8.11). Payments/wallet
// were removed for v1 (§5.5/§5.6), so there is no Payment/Booking row to
// read here. "Confirmed" means either: the user organizes the trip
// (Trip.creatorId), or the user has a TripMember row (joined and got a
// seat) — creating a trip does NOT also insert a TripMember row for its
// creator (see services/trip-membership.ts), so both sources are required
// or an organizer's own trips would be invisible on this screen. Status is
// derived from the trip's own dates rather than stored, so it can never
// drift out of sync.
router.get('/mine', async (req, res) => {
  const userId = requireUserId(req);
  try {
    const hiddenTrips = await hiddenDemoEntityIds('TRIP', userId, isDemoAdministrator(req));
    const hiddenUsers = await hiddenDemoEntityIds('USER', userId, isDemoAdministrator(req));
    const trips = await prisma.trip.findMany({
      where: {
        status: { not: 'CANCELLED' },
        id: { notIn: hiddenTrips },
        creatorId: { notIn: hiddenUsers },
        OR: [{ creatorId: userId }, { members: { some: { userId } } }],
      },
      include: { ...TRIP_INCLUDE, members: { where: { userId } } },
      orderBy: { startDate: 'desc' },
    });

    const now = Date.now();
    const data = trips.map((t) => {
      const mapped = mapTrip(t, userId);
      const startMs = t.startDate.getTime();
      // A trip "ends" at the close of its end date, not midnight at the
      // start of it — otherwise the last day of a trip reads as COMPLETED.
      const endMs = t.endDate.getTime() + 24 * 60 * 60 * 1000 - 1;
      const status: 'ONGOING' | 'UPCOMING' | 'COMPLETED' =
        now < startMs ? 'UPCOMING' : now > endMs ? 'COMPLETED' : 'ONGOING';
      const isOrganizer = t.creatorId === userId;
      return {
        ...mapped,
        status,
        joinedAt: (isOrganizer ? t.createdAt : t.members[0]!.joinedAt).toISOString(),
        memberRole: isOrganizer ? ('ORGANIZER' as const) : t.members[0]!.role,
      };
    });

    return res.status(200).json({ ok: true, data });
  } catch (err) {
    logger.error('[Trips] Get my trips error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve your trips.' } });
  }
});

// Get Trip by ID
router.get('/:id', async (req, res) => {
  const { id } = req.params;
  // Public browse route — anonymous callers get isMyTrip: false.
  const tokenUserId = req.user?.id ?? null;
  try {
    await prisma.$transaction(tx => revalidateTripAssignments(tx, id));
    // The route timeline and packing checklist ride along on the detail
    // response, not the list one: someone deciding whether to join needs
    // the full picture (how long at each stop, how they travel between
    // them, what to pack), and this endpoint is public precisely so they
    // can see it before committing. Loading them on the *list* endpoint
    // instead would multiply its payload for data no card renders.
    const t = await prisma.trip.findUnique({
      where: { id },
      include: {
        ...TRIP_INCLUDE,
        timeline: {
          orderBy: { order: 'asc' },
          include: { assignedGuides: { include: { guideProfile: { include: { user: { include: { profile: true } } } } } } },
        },
        checklist: { orderBy: { order: 'asc' } },
      },
    });
    if (!t || t.status === 'CANCELLED') {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found' } });
    }
    const admin = isDemoAdministrator(req);
    const [canSeeGuides, hiddenGuides, hiddenUsers] = await Promise.all([
      canAccessDemoComponent('guide.publicListings', tokenUserId, admin),
      hiddenDemoEntityIds('GUIDE', tokenUserId, admin),
      hiddenDemoEntityIds('USER', tokenUserId, admin),
    ]);
    const hiddenGuideIds = new Set(hiddenGuides);
    const hiddenGuideUserIds = new Set(hiddenUsers);
    return res.status(200).json({
      ok: true,
      data: {
        ...mapTrip(t, tokenUserId),
        description: t.description,
        // `id` is required by every checkpoint picker downstream (Family
        // Connect Midway's stop selector, the join-request fromStopId/
        // toStopId pair, the per-checkpoint guide picker) — it was omitted
        // here before those features existed because nothing read it yet.
        timeline: t.timeline.map((s) => ({
          id: s.id,
          order: s.order,
          city: s.city,
            placeId: s.placeId ?? guidePlaceId(s.city),
          stayDays: s.stayDays,
          transitTimeMinutes: s.transitTimeMinutes,
          transitMode: s.transitMode,
          activities: s.activities,
          latitude: s.latitude,
          longitude: s.longitude,
          assignedGuides: s.assignedGuides
            .filter((g) => canSeeGuides && (g.status === 'ACCEPTED' || tokenUserId === t.creatorId || tokenUserId === g.guideProfile.userId) && !hiddenGuideIds.has(g.guideProfileId) && !hiddenGuideUserIds.has(g.guideProfile.userId))
            .map((g) => ({
            guideProfileId: g.guideProfileId,
            assignmentId: g.id, status: g.status,
            userId: g.guideProfile.userId,
            ...(tokenUserId === t.creatorId || tokenUserId === g.guideProfile.userId ? { amount: g.offeredAmount.toFixed(2), customAmount: g.customAmount?.toFixed(2) ?? null, revision: g.revision } : {}),
            name: g.guideProfile.user.profile
              ? `${g.guideProfile.user.profile.firstName} ${g.guideProfile.user.profile.lastName}`.trim()
              : 'Guide',
            note: g.note,
          })),
        })),
        checklist: t.checklist.map((c) => ({ id: c.id, order: c.order, label: c.label })),
      },
    });
  } catch (err) {
    logger.error('[Trips] Get by id error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to retrieve trip' } });
  }
});

// ──────────────────────────────────────────────────────────
//  PER-CHECKPOINT GUIDE ASSIGNMENT
//
// Organizer-initiated: there is no guide-facing "my availability" console
// in this app, so a guide cannot offer themselves at a stop — only the
// trip's own organizer, who already owns the Timeline tab, can. "Find a
// Guide" and the join-request checkpoint pickers read this back via the
// `assignedGuides` array GET /trips/:id already returns per stop.
// ──────────────────────────────────────────────────────────

/**
 * The guides who actually work this trip's route.
 *
 * Cross-references the organizer's own itinerary (its geocoded timeline
 * stops, falling back to the plain cities array) against every guide's
 * declared service zones, and reports which stops each guide covers plus
 * whether they cover the whole journey. This is what the organizer's
 * checkpoint view lists, instead of offering every guide in the app
 * regardless of whether they have ever worked anywhere near the route.
 *
 * Readable by any signed-in user: it is guide discovery, and the traveller-
 * facing "find a guide for this checkpoint" view needs the same answer.
 */
router.get('/:id/matching-guides', async (req, res) => {
  const parsedParams = z.object({ id: z.string().uuid() }).safeParse(req.params);
  if (!parsedParams.success) {
    return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid trip id.' } });
  }

  try {
    const route = await extractRouteWaypoints(parsedParams.data.id);
    if (!route) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
    }

    const userId = req.user?.id ?? null;
    const admin = isDemoAdministrator(req);
    let guides: Awaited<ReturnType<typeof findGuidesForRoute>> = [];
    if (await canAccessDemoComponent('guide.publicListings', userId, admin)) {
      const [hiddenGuideIds, hiddenUserIds, reviewWhere] = await Promise.all([
        hiddenDemoEntityIds('GUIDE', userId, admin),
        hiddenDemoEntityIds('USER', userId, admin),
        demoReviewVisibilityWhere(userId, admin),
      ]);
      guides = await findGuidesForRoute(route.waypoints, { hiddenGuideIds, hiddenUserIds, reviewWhere });
      const tripWindow = await prisma.trip.findUnique({ where: { id: parsedParams.data.id }, select: { startDate: true, endDate: true, archivedAt: true } });
      const available: typeof guides = [];
      if (tripWindow && !tripWindow.archivedAt) for (const guide of guides) {
        try {
          await prisma.$transaction(async tx => { await requireApprovedGuide(tx, guide.guideProfileId); await assertGuideAvailable(tx, guide.guideProfileId, tripWindow.startDate, tripWindow.endDate, parsedParams.data.id); });
          available.push(guide);
        } catch (error) { if (!(error instanceof ApiError && error.statusCode === 409)) throw error; }
      }
      guides = available;
    }

    return res.status(200).json({
      ok: true,
      data: {
        waypoints: route.waypoints.map((w) => ({
          stopId: w.stopId,
          order: w.order,
          city: w.city,
          placeId: guidePlaceId(w.city),
          latitude: w.coords.lat,
          longitude: w.coords.lng,
        })),
        // Named so the UI can say which stops it could not match on,
        // rather than implying no guide covers them.
        unplacedCities: route.unplacedCities,
        guides,
      },
    });
  } catch (err) {
    logger.error('[Trips] Matching guides error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to match guides to this route' } });
  }
});

/**
 * The pre-join enquiry threads for one trip, for its organizer.
 *
 * Sits beside the join requests in the organizer's Chat & Approvals view so
 * one person's whole picture — what they asked, and whether they have
 * actually requested a seat — reads as a single line, rather than a DM in
 * one place and a request in another with nothing connecting them.
 */
router.get('/:id/inquiries', async (req, res) => {
  const parsedParams = z.object({ id: z.string().uuid() }).safeParse(req.params);
  if (!parsedParams.success) {
    return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid trip id.' } });
  }
  const { id: tripId } = parsedParams.data;
  const userId = requireUserId(req);

  try {
    const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { creatorId: true } });
    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
    }
    if (trip.creatorId !== userId) {
      return res.status(403).json({
        ok: false,
        error: { code: 'FORBIDDEN', message: "Only this trip's organizer can read its enquiries." },
      });
    }

    const rooms = await prisma.chatRoom.findMany({
      where: { inquiryTripId: tripId },
      include: {
        inquiryUser: { include: { profile: true } },
        messages: { orderBy: { createdAt: 'desc' }, take: 10 },
      },
    });
    const roomVisibility = await Promise.all(rooms.map((room) =>
      canAccessDemoChatRoom(room.id, userId, isDemoAdministrator(req))));
    const visibleRooms = rooms.filter((_, index) => roomVisibility[index]);
    if (visibleRooms.length === 0) {
      return res.status(200).json({ ok: true, data: [] });
    }

    // Same MessageReadReceipt-based rule GET /chats uses: unread is what the
    // organizer has not read, excluding their own messages.
    const [unreadRows, joinRequests] = await Promise.all([
      prisma.message.groupBy({
        by: ['chatRoomId'],
        where: {
          chatRoomId: { in: visibleRooms.map((r) => r.id) },
          senderId: { not: userId },
          isSystem: false,
          readBy: { none: { userId } },
        },
        _count: { chatRoomId: true },
      }),
      prisma.joinRequest.findMany({
        where: { tripId, userId: { in: visibleRooms.map((r) => r.inquiryUserId!).filter(Boolean) } },
        select: { userId: true, status: true },
      }),
    ]);

    const unreadByRoom = new Map(unreadRows.map((u) => [u.chatRoomId, u._count.chatRoomId]));
    const requestByUser = new Map(joinRequests.map((j) => [j.userId, j.status]));

    const data = visibleRooms
      .map((room) => {
        const profile = room.inquiryUser?.profile;
        const lastMsg = room.messages[0];
        const isMe = lastMsg?.senderId === userId;
        return {
          chatRoomId: room.id,
          user: {
            id: room.inquiryUserId,
            name: profile
              ? `${profile.firstName} ${profile.lastName || ''}`.trim()
              : (room.inquiryUser?.email?.split('@')[0] ?? 'Traveller'),
            avatar: profile?.avatarUrl ?? null,
          },
          lastMessage: lastMsg?.content ?? null,
          lastMessageSenderId: lastMsg?.senderId ?? null,
          lastMessageIsMe: isMe,
          lastMessageAt: (lastMsg?.createdAt ?? room.createdAt).toISOString(),
          unreadCount: unreadByRoom.get(room.id) ?? 0,
          // So a traveller who asked a question but has not requested a seat
          // is still visible, and one who has shows their status inline.
          hasJoinRequest: requestByUser.has(room.inquiryUserId ?? ''),
          joinRequestStatus: requestByUser.get(room.inquiryUserId ?? '') ?? null,
        };
      })
      .sort((a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime());

    return res.status(200).json({ ok: true, data });
  } catch (err) {
    logger.error('[Trips] Get inquiries error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to load enquiries.' } });
  }
});

// A cheap "do I have anything to answer" signal across every trip the
// caller organizes — for a badge on the organizer entry point itself
// (the home screen's Organizer role card), which otherwise had no way to
// show a pending enquiry without the organizer already being inside the
// portal, on the right trip's Chats & Approvals tab.
router.get('/mine/enquiries-summary', async (req, res) => {
  const userId = requireUserId(req);

  try {
    const myTrips = await prisma.trip.findMany({ where: { creatorId: userId }, select: { id: true, name: true } });
    if (myTrips.length === 0) {
      return res.status(200).json({ ok: true, data: { totalUnread: 0, trips: [] } });
    }
    const tripNameById = new Map(myTrips.map((t) => [t.id, t.name]));

    const rooms = await prisma.chatRoom.findMany({
      where: { inquiryTripId: { in: myTrips.map((t) => t.id) } },
      select: { id: true, inquiryTripId: true },
    });
    const roomVisibility = await Promise.all(rooms.map((room) =>
      canAccessDemoChatRoom(room.id, userId, isDemoAdministrator(req))));
    const visibleRooms = rooms.filter((_, index) => roomVisibility[index]);
    if (visibleRooms.length === 0) {
      return res.status(200).json({ ok: true, data: { totalUnread: 0, trips: [] } });
    }

    const unreadRows = await prisma.message.groupBy({
      by: ['chatRoomId'],
      where: {
        chatRoomId: { in: visibleRooms.map((r) => r.id) },
        senderId: { not: userId },
        isSystem: false,
        readBy: { none: { userId } },
      },
      _count: { chatRoomId: true },
    });
    const unreadByRoom = new Map(unreadRows.map((u) => [u.chatRoomId, u._count.chatRoomId]));

    const byTrip = new Map<string, number>();
    for (const room of visibleRooms) {
      const unread = unreadByRoom.get(room.id) ?? 0;
      if (unread === 0 || !room.inquiryTripId) continue;
      byTrip.set(room.inquiryTripId, (byTrip.get(room.inquiryTripId) ?? 0) + unread);
    }

    const trips = [...byTrip.entries()].map(([tripId, unreadCount]) => ({
      tripId,
      tripName: tripNameById.get(tripId) ?? 'Trip',
      unreadCount,
    }));
    const totalUnread = trips.reduce((sum, t) => sum + t.unreadCount, 0);

    return res.status(200).json({ ok: true, data: { totalUnread, trips } });
  } catch (err) {
    logger.error('[Trips] Get enquiries summary error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to load enquiries summary.' } });
  }
});

// Real money collected, per trip, across every trip the caller organizes —
// bulk rather than one-per-id so the organizer's trip list can show a real
// "Money Collected" figure on every card without an N+1 request per card.
// TripPaymentOrder.amount is a Decimal in rupees (this table predates the
// paise-integer convention used elsewhere — see expense-split.ts — and is
// left as-is rather than migrated in an unrelated fix). Only CAPTURED orders
// are actual cash in hand; an AWAITING_PAYMENT join request has an order
// that is still CREATED/PENDING (or none at all), and must not be counted
// as collected.
router.get('/mine/payment-summaries', async (req, res) => {
  const userId = requireUserId(req);

  try {
    const orders = await prisma.tripPaymentOrder.findMany({
      where: { joinRequest: { trip: { creatorId: userId } } },
      select: {
        amount: true,
        status: true,
        platformFee: true,
        refundedAmount: true,
        joinRequest: { select: { tripId: true } },
      },
    });

    // collected      — money still held after refunds (what travellers paid, net)
    // platformFees   — the 4.5% share of that the platform keeps
    // organizerShare — what the organizer is owed: net collected − platform fee
    //                  (orders from before the split carry no fee)
    type Entry = { collected: number; platformFees: number; organizerShare: number; capturedCount: number; pendingCount: number };
    const byTrip = new Map<string, Entry>();
    for (const order of orders) {
      const tripId = order.joinRequest.tripId;
      const entry = byTrip.get(tripId) ?? { collected: 0, platformFees: 0, organizerShare: 0, capturedCount: 0, pendingCount: 0 };
      if (order.status === 'CAPTURED' || order.status === 'PARTIALLY_REFUNDED' || order.status === 'REFUNDED') {
        const net = Math.max(0, Number(order.amount) - Number(order.refundedAmount ?? 0));
        if (net > 0) {
          const fee = Math.min(net, Number(order.platformFee ?? 0));
          entry.collected += net;
          entry.platformFees += fee;
          entry.organizerShare += net - fee;
        }
        if (order.status === 'CAPTURED') entry.capturedCount += 1;
      } else if (order.status === 'CREATED' || order.status === 'PENDING') {
        entry.pendingCount += 1;
      }
      byTrip.set(tripId, entry);
    }

    const data = [...byTrip.entries()].map(([tripId, s]) => ({
      tripId,
      collected: s.collected.toFixed(2),
      platformFees: s.platformFees.toFixed(2),
      organizerShare: s.organizerShare.toFixed(2),
      capturedCount: s.capturedCount,
      pendingCount: s.pendingCount,
    }));

    return res.status(200).json({ ok: true, data });
  } catch (err) {
    logger.error('[Trips] Get payment summaries error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to load payment summaries.' } });
  }
});

const assignGuideSchema = z.object({
  guideProfileId: z.string().uuid(),
  amount: z.number().nonnegative().max(10_000_000).optional(),
  note: z.string().trim().max(500).optional(),
});

router.post('/:id/timeline/:stopId/guide', async (req, res) => {
  const paramsParsed = z.object({ id: z.string().uuid(), stopId: z.string().uuid() }).safeParse(req.params);
  if (!paramsParsed.success) {
    return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid trip or checkpoint id.' } });
  }
  const bodyParsed = assignGuideSchema.safeParse(req.body);
  if (!bodyParsed.success) {
    return res.status(400).json({
      ok: false,
      error: { code: 'VALIDATION_FAILED', message: 'Invalid guide.', details: bodyParsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
    });
  }
  const { id: tripId, stopId } = paramsParsed.data;
  const { guideProfileId, note } = bodyParsed.data;
  const userId = requireUserId(req);

  try {
    if (!(await canAccessDemoComponent('guide.publicListings', userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide not found.' } });
    }
    const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { creatorId: true } });
    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
    }
    if (trip.creatorId !== userId) {
      return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only this trip\'s organizer can assign a checkpoint guide.' } });
    }

    const stop = await prisma.tripTimelineStop.findUnique({ where: { id: stopId }, select: { id: true, tripId: true } });
    if (!stop || stop.tripId !== tripId) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Checkpoint not found on this trip.' } });
    }

    const guide = await prisma.guideProfile.findUnique({ where: { id: guideProfileId }, select: { id: true, userId: true } });
    if (!guide) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide not found.' } });
    }
    if (!(await canAccessDemoEntity('GUIDE', guide.id, userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('USER', guide.userId, userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide not found.' } });
    }

    const assignment = await prisma.$transaction(async tx => {
      const result = await requestGuideAssignment(tx, tripId, stopId, guideProfileId, bodyParsed.data.amount, note);
      await tx.notification.create({ data: { userId: guide.userId, tripId, guideAssignmentId: result.id, type: 'TRIP', title: 'Guide request received', content: 'An organizer sent a guide request. Open the guide portal to review the dates and fee, then accept or decline.', time: 'Just now' } });
      return result;
    }, { isolationLevel: 'Serializable' });

    await sendPushToUsers([guide.userId], 'TRIP', { title: 'Guide request received', body: 'Review the dates and fee in your guide portal.', data: { screen: 'travel-guide', tripId, guideAssignmentId: assignment.id } });
    return res.status(201).json({ ok: true, data: assignment });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    logger.error('[Trips] Assign checkpoint guide error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to assign guide.' } });
  }
});

router.delete('/:id/timeline/:stopId/guide/:guideProfileId', async (req, res) => {
  const parsedParams = z
    .object({ id: z.string().uuid(), stopId: z.string().uuid(), guideProfileId: z.string().uuid() })
    .safeParse(req.params);
  if (!parsedParams.success) {
    return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid ids.' } });
  }
  const { id: tripId, stopId, guideProfileId } = parsedParams.data;
  const userId = requireUserId(req);

  try {
    if (!(await canAccessDemoComponent('guide.publicListings', userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide not found.' } });
    }
    const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { creatorId: true } });
    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
    }
    if (trip.creatorId !== userId) {
      return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only this trip\'s organizer can remove a checkpoint guide.' } });
    }

    const guide = await prisma.guideProfile.findUnique({ where: { id: guideProfileId }, select: { id: true, userId: true } });
    if (!guide || !(await canAccessDemoEntity('GUIDE', guideProfileId, userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('USER', guide.userId, userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide not found.' } });
    }

    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Trip" WHERE "id" = ${tripId} FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${guideProfileId} FOR UPDATE`;
      const record = await tx.tripTimelineStopGuide.findUnique({ where: { tripTimelineStopId_guideProfileId: { tripTimelineStopId: stopId, guideProfileId } } });
      if (!record) throw new ApiError(404, 'NOT_FOUND', 'Guide request not found.');
      await tx.tripTimelineStopGuide.updateMany({ where: { tripTimelineStopId: stopId, guideProfileId }, data: { status: 'CANCELLED', customAmount: null, revision: randomUUID() } });
      await removeUnusedGuideGroup(tx, tripId, guide.userId);
      await tx.notification.create({ data: { userId: guide.userId, tripId, guideAssignmentId: record.id, type: 'TRIP', title: 'Guide request cancelled', content: 'The organizer cancelled a guide request or assignment. Open the guide portal for details.', time: 'Just now' } });
    });

    return res.status(200).json({ ok: true, data: { message: 'Guide unassigned from checkpoint.' } });
  } catch (err) {
    logger.error('[Trips] Unassign checkpoint guide error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to unassign guide.' } });
  }
});

// One stop on the trip's route, as built on the create screen's Timeline
// tab. `transitTimeMinutes`/`transitMode` describe the leg used to REACH
// this stop and are absent on the first one. Coordinates are optional
// because a city the client could not geocode must arrive without them
// rather than with invented ones (docs/REMEDIATION.md §0.2 rule 4).
const timelineStopSchema = z.object({
  city: z.string().trim().min(1).max(200),
  stayDays: z.number().int().min(0).max(365).default(1),
  transitTimeMinutes: z.number().int().min(0).max(60 * 24 * 30).nullish(),
  transitMode: z.enum(['CAB', 'TRAIN', 'FLIGHT', 'BUS']).nullish(),
  activities: z.string().trim().max(2000).default(''),
  latitude: z.number().min(-90).max(90).nullish(),
  longitude: z.number().min(-180).max(180).nullish(),
});

const createTripSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().max(2000).optional(),
    cities: z.array(z.string().trim().min(1)).min(1).max(20),
    startDate: z.coerce.date(),
    endDate: z.coerce.date(),
    budget: z.number().nonnegative().max(9_999_999_999.99),
    totalSeats: z.number().int().min(1).max(500),
    meetingPoint: z.string().trim().min(1).max(300),
    guideIncluded: z.boolean().default(false),
    foodIncluded: z.boolean().default(false),
    hotelIncluded: z.boolean().default(false),
    cabIncluded: z.boolean().default(false),
    privacy: z.enum(['PUBLIC', 'PRIVATE', 'INVITE_ONLY']).default('PUBLIC'),
    coverImage: remoteMediaUrl.optional(),
    category: z.string().trim().max(100).optional(),
    // The Timeline tab's stops and the Checklist tab's items. Both were
    // previously collected in the create screen's local state and thrown
    // away on submit — no traveller ever saw either.
    timeline: z.array(timelineStopSchema).max(20).optional(),
    checklist: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    // The organizer's code of conduct, accepted in the create screen. No
    // trip — draft or published — exists without one.
    organizerAgreement: organizerAgreementInputSchema,
  })
  .refine((data) => data.endDate.getTime() > data.startDate.getTime(), {
    message: 'endDate must be after startDate',
    path: ['endDate'],
  })
  .refine((data) => data.startDate.getTime() > Date.now(), {
    message: 'startDate must be in the future',
    path: ['startDate'],
  });

// Create Trip
router.post('/', async (req, res) => {
  const parsed = createTripSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Please check the trip details.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }
  const data = parsed.data;

  try {
    // The creator is always the authenticated caller — a client cannot
    // create a trip on someone else's behalf.
    const userId = requireUserId(req);
    const user = await prisma.user.findUnique({ where: { id: userId }, include: { profile: true } });
    if (!user) {
      return res.status(404).json({ ok: false, error: { code: 'USER_NOT_FOUND', message: 'Account not found.' } });
    }

    // Test fixtures intentionally create trips without payout settings. Every
    // real app runtime (including development and staging) must have an
    // organizer UPI saved first; this is enforced server-side so old clients
    // and direct API requests cannot skip the setup screen.
    if (env.NODE_ENV !== 'test' && !user.organizerUpiId) {
      return res.status(409).json({
        ok: false,
        error: { code: 'INVALID_STATUS', message: 'Set up your organizer UPI ID in Profile → Payouts before creating a trip.' },
      });
    }

    const durationDays = Math.max(
      1,
      Math.round((data.endDate.getTime() - data.startDate.getTime()) / (24 * 60 * 60 * 1000)),
    );

    // Resolved once, here, rather than re-derived from city names on every
    // nearby request — see lib/trip-coordinates.ts.
    const tripCoords = resolveTripCoordinates(data.cities, data.timeline);

    const { newTrip, chatRoom } = await prisma.$transaction(async (tx) => {
      const trip = await tx.trip.create({
        data: {
          // No client-supplied id: ids are database-generated (CONVENTIONS
          // §5). The create screen used to send `trip-${Date.now()}`, which
          // this schema rejected as a non-UUID — every "Create Trip" tap
          // failed with a 400 until that was removed.
          creatorId: user.id,
          name: data.name,
          // The organizer's own words. This used to be a fixed sentence
          // ("Custom travel route created via Yatrenzo app.") written
          // onto every trip while the description the organizer actually
          // typed on the Plan tab was dropped on the floor.
          description: data.description ?? '',
          cities: data.cities,
          startDate: data.startDate,
          endDate: data.endDate,
          durationDays,
          budget: data.budget,
          payoutUpiId: user.organizerUpiId,
          availableSeats: data.totalSeats,
          totalSeats: data.totalSeats,
          meetingPoint: data.meetingPoint,
          guideIncluded: data.guideIncluded,
          foodIncluded: data.foodIncluded,
          hotelIncluded: data.hotelIncluded,
          cabIncluded: data.cabIncluded,
          privacy: data.privacy,
          languages: ['Hindi', 'English'],
          coverImage: data.coverImage ?? null,
          category: data.category ?? null,
          latitude: tripCoords?.lat ?? null,
          longitude: tripCoords?.lng ?? null,
        },
      });

      await saveOrganizerAgreement(tx, trip.id, user.id, data.organizerAgreement);

      // The route timeline and packing checklist are written inside the
      // same transaction as the trip: a trip that exists with half its
      // itinerary missing would be worse than one that failed outright.
      if (data.timeline && data.timeline.length > 0) {
        await tx.tripTimelineStop.createMany({
          data: data.timeline.map((stop, index) => ({
            tripId: trip.id,
            order: index,
            city: stop.city,
            placeId: guidePlaceId(stop.city),
            stayDays: stop.stayDays,
            // The first stop has no inbound leg, so it carries no transit
            // details no matter what the client sent.
            transitTimeMinutes: index === 0 ? null : (stop.transitTimeMinutes ?? null),
            transitMode: index === 0 ? null : (stop.transitMode ?? null),
            activities: stop.activities,
            latitude: stop.latitude ?? null,
            longitude: stop.longitude ?? null,
          })),
        });
      }

      if (data.checklist && data.checklist.length > 0) {
        await tx.tripChecklistItem.createMany({
          data: data.checklist.map((label, index) => ({ tripId: trip.id, order: index, label })),
        });
      }

      const room = await tx.chatRoom.create({
        data: { isGroup: true, name: data.name, tripId: trip.id },
      });
      await tx.chatRoomMember.create({ data: { chatRoomId: room.id, userId: user.id } });
      const organizerName = [user.profile?.firstName, user.profile?.lastName].filter(Boolean).join(' ') || 'The organizer';
      await tx.message.create({ data: {
        chatRoomId: room.id, senderId: user.id, subjectUserId: user.id,
        content: `${organizerName} joined the group as the organizer.`, isSystem: true, mediaType: 'NONE',
      } });

      return { newTrip: trip, chatRoom: room };
    });

    const { travelStyle, category } = deriveCategory(newTrip.name);
    const mappedTrip = {
      id: newTrip.id,
      name: newTrip.name,
      creator: user.profile
        ? `${user.profile.firstName} ${user.profile.lastName} (Organizer)`
        : `${user.email} (Organizer)`,
      creatorId: user.id,
      creatorAvatar: user.profile?.avatarUrl ?? null,
      isMyTrip: true,
      chatRoomId: chatRoom.id,
      cities: newTrip.cities,
      startDate: newTrip.startDate.toISOString().split('T')[0],
      endDate: newTrip.endDate.toISOString().split('T')[0],
      budget: newTrip.budget.toString(),
      availableSeats: newTrip.availableSeats,
      totalSeats: newTrip.totalSeats,
      meetingPoint: newTrip.meetingPoint,
      guideIncluded: newTrip.guideIncluded,
      foodIncluded: newTrip.foodIncluded,
      hotelIncluded: newTrip.hotelIncluded,
      cabIncluded: newTrip.cabIncluded,
      privacy: newTrip.privacy,
      membersCount: 1,
      coverImage: deriveCoverImage(newTrip.name, newTrip.coverImage),
      category: newTrip.category || category,
      languages: newTrip.languages,
      travelStyle,
    };

    return res.status(201).json({ ok: true, data: mappedTrip });
  } catch (err) {
    logger.error('[Trips] Create error:', err);
    return res
      .status(500)
      .json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to create trip. Please try again.' } });
  }
});

// docs/REMEDIATION.md §8.4 — create.tsx's custom-cover-image picker set the
// picked asset's local file://(/blob:/data: on web) uri directly as
// coverImage: unreachable by anyone browsing the trip other than the
// organizer's own device (before its cache clears). Same fix as the
// avatar-upload route (§8.2): a short-lived presigned PUT URL the client
// uploads straight to the bucket, keyed by the *uploader's* id since the
// trip doesn't have an id yet at pick time — registered before the /:id
// routes below so it isn't swallowed as `id: 'cover-upload-url'`.
const coverUploadUrlSchema = z.object({
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
});

router.post('/cover-upload-url', async (req, res) => {
  const parsed = coverUploadUrlSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: { code: 'VALIDATION_FAILED', message: 'contentType must be image/jpeg, image/png, or image/webp.' },
    });
  }

  try {
    const userId = requireUserId(req);
    const { uploadUrl, publicUrl } = await createTripCoverUploadUrl(userId, parsed.data.contentType);
    return res.status(200).json({ ok: true, data: { uploadUrl, publicUrl } });
  } catch (err) {
    if (err instanceof ObjectStorageNotConfiguredError) {
      return res.status(503).json({
        ok: false,
        error: { code: 'STORAGE_UNAVAILABLE', message: 'Photo upload is not available right now.' },
      });
    }
    logger.error('[Trips] Cover upload URL failed:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not start the upload.' } });
  }
});

// Instant join — retired. Every booking now goes through
// POST /interactions/join-request (consent) → payment (verification token)
// → the organizer's allocation, and only then membership and the group
// chat. Seating someone here would skip payment and allocation entirely, so
// this answers 410 with the path to use instead. The app never called it.
router.post('/:id/join', async (_req, res) => {
  return res.status(410).json({
    ok: false,
    error: {
      code: 'BOOKING_REQUIRED',
      message: 'Joining a trip now requires booking it: POST /interactions/join-request, then payment and organizer allocation.',
    },
  });
});

const updateTripSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(2000).optional(),
  meetingPoint: z.string().trim().min(1).max(300).optional(),
  budget: z.coerce.number().nonnegative().max(9_999_999_999.99).optional(),
  // Every edit is re-accepted against the code of conduct: what the
  // organizer agreed to must match the trip as it now stands.
  organizerAgreement: organizerAgreementInputSchema,
});

// The organizer's signed agreement and profile, as this viewer may see them
// (public — see middleware/auth.ts and services/organizer-agreement.ts).
router.get('/:id/organizer-agreement', async (req, res) => {
  try {
    const view = await getOrganizerAgreementView(req.params.id, req.user?.id ?? null);
    if (!view) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found' } });
    }
    return res.status(200).json({ ok: true, data: view });
  } catch (err) {
    logger.error('[Trips] Get organizer agreement error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not load the organizer agreement.' } });
  }
});

// Update Trip (organizer only)
router.patch('/:id', async (req, res) => {
  const tripId = req.params.id;
  const userId = requireUserId(req);
  const parsed = updateTripSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Invalid trip update parameters.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }

  try {
    const trip = await prisma.trip.findUnique({
      where: { id: tripId },
      include: TRIP_INCLUDE,
    });
    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found' } });
    }
    if (trip.creatorId !== userId) {
      return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only the organizer can edit this trip.' } });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Trip" WHERE "id" = ${tripId} FOR UPDATE`;
      if (!locked) return null;
      const payment = await tx.joinRequest.findFirst({
        where: {
          tripId,
          status: { in: ['PAYMENT_PENDING', 'PAYMENT_COMPLETED', 'ALLOCATION_PENDING', 'CONFIRMED'] },
          OR: [
            { paymentOrder: { status: 'PENDING' } },
            { paymentOrders: { some: { status: 'CAPTURED' } } },
          ],
        },
        select: { id: true },
      });
      if (payment) return null;

      await saveOrganizerAgreement(tx, tripId, userId, parsed.data.organizerAgreement);
      return tx.trip.update({
        where: { id: tripId },
        data: {
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
          ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
          ...(parsed.data.meetingPoint !== undefined ? { meetingPoint: parsed.data.meetingPoint } : {}),
          ...(parsed.data.budget !== undefined ? { budget: parsed.data.budget } : {}),
        },
        include: TRIP_INCLUDE,
      });
    });
    if (!updated) return res.status(409).json({ ok: false, error: { code: 'CONFLICT', message: 'Trip details are locked while a paid booking or checkout is active.' } });

    return res.status(200).json({ ok: true, data: mapTrip(updated, userId) });
  } catch (err) {
    logger.error('[Trips] Update trip error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to update trip.' } });
  }
});

// AI Recommendation generator — now scored against real trips instead of the
// permanently-empty in-memory array (docs/REMEDIATION.md §5.3).
const recommendationSchema = z.object({
  currentLocation: z.string().trim().min(1).max(100).default('Delhi'),
  interests: z.array(z.string()).default([]),
  budgetLimit: z.number().positive().default(30000),
  languages: z.array(z.string()).default(['Hindi']),
  travelStyle: z.string().default('RELIGIOUS'),
});

router.post('/recommendations', async (req, res) => {
  const parsed = recommendationSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid preferences.' } });
  }

  try {
    const userId = req.user?.id ?? null;
    const admin = isDemoAdministrator(req);
    if (!(await canAccessDemoComponent('trip.publicListings', userId, admin))) {
      return res.status(200).json({ ok: true, data: [] });
    }
    const [hiddenTrips, hiddenUsers, safety] = await Promise.all([
      hiddenDemoEntityIds('TRIP', userId, admin),
      hiddenDemoEntityIds('USER', userId, admin),
      safetySets(userId ?? undefined),
    ]);
    const dbTrips = await prisma.trip.findMany({
      where: {
        availableSeats: { gt: 0 }, privacy: 'PUBLIC', status: 'ACTIVE',
        creatorId: { notIn: [...new Set([...safety.users, ...hiddenUsers])] },
        id: { notIn: [...new Set([...safety.content, ...hiddenTrips])] },
      },
      take: 100,
    });
    const groups = dbTrips.map((t) => ({
      id: t.id,
      name: t.name,
      cities: t.cities,
      budget: Number(t.budget),
      languages: t.languages,
      travelStyle: deriveCategory(t.name).travelStyle,
    }));

    const results = RecommendationService.getRecommendations(parsed.data, groups);
    res.status(200).json({ ok: true, data: results });
  } catch (err) {
    logger.error('[Trips] Recommendations error:', err);
    res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to generate recommendations.' } });
  }
});

// Midway Join (Family Connect segment price preview) — now reads the real
// trip instead of the permanently-empty in-memory array
// (docs/REMEDIATION.md §5.3), and shares its pricing math with
// POST /interactions/join-request via calculateMidwayPrice (§8.6) instead
// of each computing its own slightly different formula.
router.post('/:id/midway-join', async (req, res) => {
  const { id } = req.params;
  const { fromCity, toCity } = req.body;

  try {
    const trip = await prisma.trip.findUnique({ where: { id } });
    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found' } });
    }

    const fullPrice = Number(trip.budget);
    const result = calculateMidwayPrice(trip.cities, fullPrice, fromCity, toCity);
    if (!result.ok) {
      return res.status(400).json({
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: 'Invalid midway segments selected for this trip route' },
      });
    }

    res.status(200).json({
      ok: true,
      data: {
        tripId: id,
        fromCity,
        toCity,
        fullPrice: fullPrice.toString(),
        adjustedPrice: result.adjustedPrice.toString(),
        segmentsTraversed: result.segmentsTraversed,
      },
    });
  } catch (err) {
    logger.error('[Trips] Midway-join error:', err);
    res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to calculate midway price.' } });
  }
});

// Get trip members by trip ID
router.get('/:id/members', async (req, res) => {
  const { id } = req.params;
  const callerId = requireUserId(req);
  try {
    const trip = await prisma.trip.findUnique({
      where: { id },
      include: {
        creator: { include: { profile: true } },
        members: { include: { user: { include: { profile: true } } } },
      },
    });

    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found' } });
    }

    const organizer = trip.creatorId === callerId;
    const member = trip.members.some((entry) => entry.userId === callerId);
    const assignedGuides = req.query.includeGuides === 'true' ? await acceptedTripGuides(prisma, id) : [];
    const guideParticipant = assignedGuides.some(row => row.guideProfile.userId === callerId);
    const awaitingAllocation = !organizer && !member && await prisma.joinRequest.findFirst({
      where: { tripId: id, userId: callerId, status: { in: ['PAYMENT_COMPLETED', 'ALLOCATION_PENDING'] } },
      select: { id: true },
    });
    if (!organizer && !member && !awaitingAllocation && !guideParticipant) {
      return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: 'The roster is available to people booked on this trip.' } });
    }

    const [hiddenUsers, hiddenBookings] = await Promise.all([
      hiddenDemoEntityIds('USER', callerId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('TRIP_BOOKING', callerId, isDemoAdministrator(req)),
    ]);
    const hiddenBookingUsers = hiddenBookings.length
      ? await prisma.joinRequest.findMany({
          where: { tripId: id, id: { in: hiddenBookings } },
          select: { userId: true },
        })
      : [];
    const hiddenRosterUsers = new Set([...hiddenUsers, ...hiddenBookingUsers.map((booking) => booking.userId)]);
    const visibleMembers = trip.members.filter((entry) => !hiddenRosterUsers.has(entry.userId));

    const creatorName = trip.creator.profile
      ? `${trip.creator.profile.firstName} ${trip.creator.profile.lastName}`.trim()
      : trip.creator.email
        ? trip.creator.email.split('@')[0]
        : 'Organizer';
    // Null, not a stock photograph of an unrelated person - the client's
    // <Avatar> falls back to initials.
    const creatorAvatar = trip.creator.profile?.avatarUrl ?? null;

    const creatorItem = {
      id: `creator-${trip.creatorId}`,
      userId: trip.creatorId,
      name: creatorName,
      avatar: creatorAvatar,
      isCreator: true,
      // The organizer has no TripMember row (they're the trip itself, not a
      // joiner) — these roster tools don't apply to them.
      checkedIn: null,
      roomAllocated: null,
      seatAllocated: null,
      partySize: 1,
      isPendingCompanion: false,
      companionOf: null as string | null,
    };

    const memberItems = visibleMembers.map((m) => {
      const canViewAllocation = organizer || m.userId === callerId;
      const name = m.user.profile
        ? `${m.user.profile.firstName} ${m.user.profile.lastName}`.trim()
        : m.user.email
          ? m.user.email.split('@')[0]
          : 'Traveler';
      const avatar = m.user.profile?.avatarUrl ?? null;

      return {
        id: m.id,
        userId: m.userId,
        name,
        avatar,
        isCreator: false,
        // docs/REMEDIATION.md §8.6 — real roster state, replacing what used
        // to be client-only useState reset on every refetch.
        checkedIn: canViewAllocation ? m.checkedInAt !== null : null,
        roomAllocated: canViewAllocation ? m.roomAllocated : null,
        seatAllocated: canViewAllocation ? m.seatAllocated : null,
        // How many seats this one person booked, themselves included. A
        // Family Connect / midway join books for a party, and the extra
        // seats belong to people who have no account of their own yet.
        partySize: m.partySize ?? 1,
        isPendingCompanion: false,
        companionOf: null as string | null,
      };
    });

    // The extra seats of a party booking are real, paid-for people who are
    // expected on the trip but have not joined yet. They had no
    // representation at all here, so neither the group chat nor the
    // organizer's roster could show them — the seats simply vanished into
    // the availableSeats arithmetic. One entry per unjoined companion, so
    // every roster that walks this list shows them without having to know
    // how party bookings work.
    const companionItems = visibleMembers.flatMap((m) => {
      const extraSeats = Math.max(0, (m.partySize ?? 1) - 1);
      if (extraSeats === 0) return [];
      const bookerName = m.user.profile
        ? `${m.user.profile.firstName} ${m.user.profile.lastName}`.trim()
        : m.user.email
          ? m.user.email.split('@')[0]
          : 'Traveler';

      return Array.from({ length: extraSeats }, (_, i) => ({
        id: `companion-${m.id}-${i + 1}`,
        // No account exists for them yet, so there is no userId to give.
        userId: null,
        name: `Guest ${i + 1} of ${bookerName}`,
        avatar: null,
        isCreator: false,
        checkedIn: false,
        roomAllocated: null,
        seatAllocated: null,
        partySize: 1,
        isPendingCompanion: true,
        companionOf: bookerName,
      }));
    });

    const guideUsers = new Set<string>();
    const guideItems = [];
    for (const row of assignedGuides) {
      const userId = row.guideProfile.userId;
      if (userId === trip.creatorId || guideUsers.has(userId) || hiddenRosterUsers.has(userId) ||
          !(await canAccessDemoEntity('GUIDE', row.guideProfileId, callerId, isDemoAdministrator(req)))) continue;
      guideUsers.add(userId);
      const existing = memberItems.find(item => item.userId === userId);
      if (existing) continue;
      const user = await prisma.user.findUnique({ where: { id: userId }, include: { profile: true } });
      if (!user) continue;
      guideItems.push({ id: `guide-${userId}`, userId, name: user.profile ? `${user.profile.firstName} ${user.profile.lastName}`.trim() : 'Guide',
        avatar: user.profile?.avatarUrl ?? null, isCreator: false, isGuide: true, checkedIn: null, roomAllocated: null, seatAllocated: null,
        partySize: 0, isPendingCompanion: false, companionOf: null });
    }
    const participants = [creatorItem, ...memberItems.map(item => ({ ...item, isGuide: guideUsers.has(item.userId) })), ...companionItems, ...guideItems];
    if (req.query.chatMembers === 'true') {
      const room = await prisma.chatRoom.findUnique({
        where: { tripId: id },
        select: { id: true, members: { select: { userId: true } } },
      });
      const roomUsers = new Set(room?.members.map(row => row.userId) ?? []);
      if (!room || !roomUsers.has(callerId) || !(await canAccessDemoChatRoom(room.id, callerId, isDemoAdministrator(req)))) {
        return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Chat room not found.' } });
      }
      const safety = await safetySets(callerId);
      const visibleChatUsers = [...roomUsers].filter(userId => !hiddenRosterUsers.has(userId) && !safety.users.has(userId));
      const visibleChatUserSet = new Set(visibleChatUsers);
      const listedUsers = new Set(participants.map(person => person.userId));
      const paidMembers = await prisma.joinRequest.findMany({
        where: {
          tripId: id, userId: { in: visibleChatUsers.filter(userId => !listedUsers.has(userId)) },
          id: { notIn: hiddenBookings }, status: { in: ['PAYMENT_COMPLETED', 'ALLOCATION_PENDING'] },
          paymentOrder: { status: 'CAPTURED' },
        },
        select: { id: true, userId: true, partySize: true, user: { select: { profile: true, email: true } } },
      });
      const paidChatItems = paidMembers.map(({ id, userId, user, partySize }) => ({
        id, userId, name: displayName(user), avatar: user.profile?.avatarUrl ?? null,
        isCreator: false, isGuide: false, checkedIn: null, roomAllocated: null, seatAllocated: null,
        partySize, isPendingCompanion: false, companionOf: null,
      }));
      return res.status(200).json({ ok: true, data: [
        ...participants.filter(person => person.userId
          ? visibleChatUserSet.has(person.userId)
          : person.companionOf && visibleChatUserSet.has(person.companionOf)),
        ...paidChatItems,
      ] });
    }
    return res.status(200).json({ ok: true, data: participants });
  } catch (err) {
    logger.error('[Trips] Get trip members error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to fetch trip members' } });
  }
});

// docs/REMEDIATION.md §8.6 — organizer roster tools (check-in, room/seat
// allocation) used to be pure client-side useState on group-organizer.tsx,
// silently discarded the next time the member list was refetched. This is
// the real, persisted version: organizer-only (the trip's creator), any
// subset of the three fields, applied to one member's TripMember row.
const updateRosterSchema = z
  .object({
    checkedIn: z.boolean().optional(),
    roomAllocated: z.string().trim().max(100).nullable().optional(),
    seatAllocated: z.string().trim().max(100).nullable().optional(),
  })
  .refine(
    (data) => data.checkedIn !== undefined || data.roomAllocated !== undefined || data.seatAllocated !== undefined,
    {
      message: 'At least one of checkedIn, roomAllocated, seatAllocated is required.',
    },
  );

router.patch('/:id/members/:userId', async (req, res) => {
  const { id: tripId, userId: memberUserId } = req.params;
  const parsed = updateRosterSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Invalid roster update.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }

  try {
    const callerId = requireUserId(req);
    const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { creatorId: true } });
    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found' } });
    }
    if (trip.creatorId !== callerId) {
      return res
        .status(403)
        .json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only the trip organizer can edit the roster.' } });
    }

    const member = await prisma.tripMember.findUnique({
      where: { tripId_userId: { tripId, userId: memberUserId! } },
    });
    if (!member) {
      return res
        .status(404)
        .json({ ok: false, error: { code: 'NOT_FOUND', message: 'That user is not a member of this trip.' } });
    }

    const data: { checkedInAt?: Date | null; roomAllocated?: string | null; seatAllocated?: string | null } = {};
    if (parsed.data.checkedIn !== undefined) {
      data.checkedInAt = parsed.data.checkedIn ? new Date() : null;
    }
    if (parsed.data.roomAllocated !== undefined) {
      data.roomAllocated = parsed.data.roomAllocated;
    }
    if (parsed.data.seatAllocated !== undefined) {
      data.seatAllocated = parsed.data.seatAllocated;
    }

    const updated = await prisma.tripMember.update({ where: { id: member.id }, data });
    return res.status(200).json({
      ok: true,
      data: {
        userId: updated.userId,
        checkedIn: updated.checkedInAt !== null,
        roomAllocated: updated.roomAllocated,
        seatAllocated: updated.seatAllocated,
      },
    });
  } catch (err) {
    logger.error('[Trips] Update roster error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not update the roster.' } });
  }
});

// docs/REMEDIATION.md §8.6 — "Group Announcements" used to be pure
// client-side useState with a Alert.alert claiming "broadcasted to all
// participants via Push Notification" — nothing was sent to anyone.
// Organizer-only; fans a real Notification out to every TripMember (not
// the organizer, who wrote it). Real push delivery is still gated on
// §8.18 (no EAS project in this environment) — this lands the
// notification in each member's in-app feed, which is real today.
const createAnnouncementSchema = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(2000),
});

router.post('/:id/announcements', async (req, res) => {
  const { id: tripId } = req.params;
  const parsed = createAnnouncementSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Please provide a title and message.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }

  try {
    const callerId = requireUserId(req);
    const trip = await prisma.trip.findUnique({
      where: { id: tripId },
      include: {
        members: { select: { userId: true } },
        requests: { where: { status: { in: ['PAYMENT_COMPLETED', 'ALLOCATION_PENDING', 'CONFIRMED'] } }, select: { userId: true } },
      },
    });
    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found' } });
    }
    if (trip.creatorId !== callerId) {
      return res
        .status(403)
        .json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only the trip organizer can post announcements.' } });
    }

    const recipientIds = [...new Set([...trip.members, ...trip.requests].map(m => m.userId))].filter(uid => uid !== callerId);
    if (recipientIds.length > 0) {
      await prisma.notification.createMany({
        data: recipientIds.map((userId) => ({
          userId,
          type: 'TRIP' as const,
          title: parsed.data.title,
          content: parsed.data.content,
          time: 'Just now',
          tripId,
        })),
      });
    }

    // Real push on top of the feed rows (docs/REMEDIATION.md §8.18).
    // `pushed` is what actually reached a device — reported separately
    // from recipientCount rather than conflated with it, because a member
    // with no registered device or push switched off still gets the
    // in-app notification and is a genuine recipient.
    const { sent: pushed } = await sendPushToUsers(recipientIds, 'TRIP', {
      title: parsed.data.title,
      body: parsed.data.content,
      data: { screen: 'trip', tripId },
    });

    return res.status(201).json({
      ok: true,
      data: { message: 'Announcement sent to trip members.', recipientCount: recipientIds.length, pushed },
    });
  } catch (err) {
    logger.error('[Trips] Create announcement error:', err);
    return res
      .status(500)
      .json({ ok: false, error: { code: 'INTERNAL', message: 'Could not send the announcement.' } });
  }
});

// --- Guide quotes on this trip (the receiving end of POST /guides/:id/quotes) ---
// Only the organiser sees who bid what, and only they can accept or decline.

router.get('/:tripId/quotes', async (req, res) => {
  const userId = requireUserId(req);
  const { tripId } = req.params;
  try {
    if (!(await canAccessDemoComponent('guide.publicListings', userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Guide listings not found.' } });
    }
    const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { creatorId: true } });
    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found' } });
    }
    if (trip.creatorId !== userId) {
      return res
        .status(403)
        .json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only the trip organizer can see quotes.' } });
    }

    const [hiddenGuides, hiddenUsers, reviewVisibility] = await Promise.all([
      hiddenDemoEntityIds('GUIDE', userId, isDemoAdministrator(req)),
      hiddenDemoEntityIds('USER', userId, isDemoAdministrator(req)),
      demoReviewVisibilityWhere(userId, isDemoAdministrator(req)),
    ]);
    const quotes = await prisma.guideQuote.findMany({
      where: { tripId },
      orderBy: [{ status: 'asc' }, { amount: 'asc' }],
      include: {
        guide: {
          include: { user: { include: { profile: true } } },
        },
      },
    });
    const visibleQuotes = quotes.filter((quote) =>
      !hiddenGuides.includes(quote.guideProfileId) && !hiddenUsers.includes(quote.guide.userId));
    const visibleGuideIds = [...new Set(visibleQuotes.map((quote) => quote.guideProfileId))];
    const reviewStats = visibleGuideIds.length
      ? await prisma.review.groupBy({
          by: ['guideProfileId'],
          where: { AND: [reviewVisibility, { guideProfileId: { in: visibleGuideIds } }] },
          _avg: { rating: true },
          _count: { _all: true },
        })
      : [];
    const reviewStatsByGuide = new Map(reviewStats.map((stats) => [stats.guideProfileId, stats]));

    return res.status(200).json({
      ok: true,
      data: visibleQuotes.map((q) => ({
        id: q.id,
        guideProfileId: q.guideProfileId,
        guideName: q.guide.user?.profile?.firstName
          ? `${q.guide.user.profile.firstName} ${q.guide.user.profile.lastName || ''}`.trim()
          : null,
        guideAvatar: q.guide.user?.profile?.avatarUrl ?? null,
        guideVerifiedStatus: q.guide.verifiedStatus,
        guideRating: reviewStatsByGuide.get(q.guideProfileId)?._avg.rating ?? null,
        guideReviewCount: reviewStatsByGuide.get(q.guideProfileId)?._count._all ?? 0,
        guideExperienceYears: q.guide.experienceYears,
        guideLanguages: q.guide.languagesSpoken,
        amount: q.amount.toFixed(2),
        message: q.message,
        status: q.status,
        createdAt: q.createdAt.toISOString(),
      })),
    });
  } catch (err) {
    logger.error('[Trips] List quotes error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not load quotes.' } });
  }
});

const quoteDecisionSchema = z.object({ status: z.enum(['ACCEPTED', 'DECLINED']) });

router.post('/:tripId/quotes/:quoteId/status', async (req, res) => {
  const userId = requireUserId(req);
  const { tripId, quoteId } = req.params;
  if (!(await canAccessDemoComponent('guide.publicListings', userId, isDemoAdministrator(req)))) {
    return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'That quote is gone.' } });
  }
  const parsed = quoteDecisionSchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'status must be ACCEPTED or DECLINED.' } });
  }

  try {
    const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { creatorId: true, name: true } });
    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found' } });
    }
    if (trip.creatorId !== userId) {
      return res
        .status(403)
        .json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only the trip organizer can answer a quote.' } });
    }

    const quote = await prisma.guideQuote.findUnique({
      where: { id: quoteId },
      include: { guide: { select: { userId: true } } },
    });
    if (!quote || quote.tripId !== tripId) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'That quote is gone.' } });
    }
    if (!(await canAccessDemoEntity('GUIDE', quote.guideProfileId, userId, isDemoAdministrator(req))) ||
        !(await canAccessDemoEntity('USER', quote.guide.userId, userId, isDemoAdministrator(req)))) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'That quote is gone.' } });
    }
    if (quote.status !== 'PENDING') {
      return res.status(400).json({
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `This quote was already ${quote.status.toLowerCase()}.` },
      });
    }

    const accepted = parsed.data.status === 'ACCEPTED';
    const title = accepted ? 'Your quote was accepted' : 'Your quote was declined';
    const content = accepted
      ? `The organizer accepted your quote for ${trip.name}.`
      : `The organizer declined your quote for ${trip.name}.`;
    const { updated, notice } = await prisma.$transaction(async tx => {
      if (accepted) await requireApprovedGuide(tx, quote.guideProfileId);
      else await tx.$queryRaw`SELECT "id" FROM "GuideProfile" WHERE "id" = ${quote.guideProfileId} FOR UPDATE`;
      const changed = await tx.guideQuote.updateMany({ where: { id: quoteId, status: 'PENDING' }, data: { status: parsed.data.status } });
      if (!changed.count) throw new ApiError(409, 'CONFLICT', 'That quote has changed or been removed.');
      const notice = await tx.notification.create({ data: {
        userId: quote.guide.userId, guideProfileId: quote.guideProfileId, type: 'TRIP', title, content, time: 'Just now', tripId,
      } });
      return { updated: { id: quoteId, status: parsed.data.status }, notice };
    });
    if (await canReceiveDemoEvent(quote.guide.userId, notice)) await sendPushToUsers([quote.guide.userId], 'TRIP', {
      title,
      body: content,
      data: { screen: 'trip', tripId },
    });

    return res.status(200).json({ ok: true, data: { id: updated.id, status: updated.status } });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    logger.error('[Trips] Quote decision error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Could not update the quote.' } });
  }
});

// ─── Trip itinerary / day schedule (docs/REMEDIATION.md §8.6) ───
// group-organizer.tsx's "Day Schedule" tab rendered the same two hardcoded
// days ("Arrival & Welcoming Dinner", "Trekking & Sightseeing") for every
// trip, and "Insert Itinerary Day" only pushed onto local useState — the
// day was gone on unmount and no trip member ever saw it. Reading is open
// to every participant; writing is the organizer's alone. Day numbers are
// assigned server-side from the current maximum, never taken from the
// client, so two organizer devices cannot both claim "Day 3".

const createItineraryDaySchema = z.object({
  title: z.string().trim().min(1).max(200),
  plan: z.string().trim().min(1).max(2000),
});

router.get('/:tripId/itinerary', async (req, res) => {
  const userId = requireUserId(req);
  const { tripId } = req.params;
  try {
    const participants = await loadTripParticipants(tripId);
    if (!participants) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found' } });
    }
    if (!participants.some((p) => p.userId === userId)) {
      return res.status(403).json({ ok: false, error: { code: 'FORBIDDEN', message: 'You are not on this trip.' } });
    }

    const days = await prisma.tripItineraryDay.findMany({ where: { tripId }, orderBy: { day: 'asc' } });
    const isOrganizer = participants.some((p) => p.userId === userId && p.isOrganizer);
    return res.status(200).json({
      ok: true,
      data: {
        tripId,
        canEdit: isOrganizer,
        days: days.map((d) => ({ id: d.id, day: d.day, title: d.title, plan: d.plan })),
      },
    });
  } catch (err) {
    logger.error('[Trips] List itinerary error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to load the itinerary' } });
  }
});

router.post('/:tripId/itinerary', async (req, res) => {
  const userId = requireUserId(req);
  const { tripId } = req.params;
  const parsed = createItineraryDaySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Please provide a day heading and plan.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }
  try {
    const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { creatorId: true } });
    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found' } });
    }
    if (trip.creatorId !== userId) {
      return res
        .status(403)
        .json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only the trip organizer can edit the itinerary.' } });
    }

    // Appending is a read-then-write on the day number, so two concurrent
    // adds could pick the same one — the (tripId, day) unique index turns
    // that into a P2002 the loser retries rather than a duplicate Day 3.
    let created: { id: string; day: number } | null = null;
    for (let attempt = 0; attempt < 3 && created === null; attempt += 1) {
      const last = await prisma.tripItineraryDay.findFirst({
        where: { tripId },
        orderBy: { day: 'desc' },
        select: { day: true },
      });
      try {
        created = await prisma.tripItineraryDay.create({
          data: { tripId, day: (last?.day ?? 0) + 1, title: parsed.data.title, plan: parsed.data.plan },
          select: { id: true, day: true },
        });
      } catch (e) {
        if ((e as { code?: string })?.code !== 'P2002') throw e;
      }
    }
    if (created === null) {
      return res
        .status(409)
        .json({ ok: false, error: { code: 'CONFLICT', message: 'The itinerary changed — please try again.' } });
    }

    return res.status(201).json({ ok: true, data: { id: created.id, day: created.day } });
  } catch (err) {
    logger.error('[Trips] Create itinerary day error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to add the day' } });
  }
});

router.delete('/:tripId/itinerary/:dayId', async (req, res) => {
  const userId = requireUserId(req);
  const { tripId, dayId } = req.params;
  try {
    const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { creatorId: true } });
    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found' } });
    }
    if (trip.creatorId !== userId) {
      return res
        .status(403)
        .json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only the trip organizer can edit the itinerary.' } });
    }

    const day = await prisma.tripItineraryDay.findUnique({ where: { id: dayId } });
    if (!day || day.tripId !== tripId) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'That itinerary day is gone.' } });
    }

    // Deleting Day 2 of 4 must not leave 1, 3, 4 — the remaining days are
    // renumbered so "Day N" keeps meaning the Nth day of the trip. Done in
    // one transaction, descending, so the unique (tripId, day) index never
    // sees a collision mid-shift.
    const later = await prisma.tripItineraryDay.findMany({
      where: { tripId, day: { gt: day.day } },
      orderBy: { day: 'asc' },
      select: { id: true, day: true },
    });
    await prisma.$transaction([
      prisma.tripItineraryDay.delete({ where: { id: day.id } }),
      ...later.map((d) => prisma.tripItineraryDay.update({ where: { id: d.id }, data: { day: d.day - 1 } })),
    ]);

    return res.status(200).json({ ok: true, data: { id: day.id } });
  } catch (err) {
    logger.error('[Trips] Delete itinerary day error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to delete the day' } });
  }
});

router.patch('/:tripId/itinerary/:dayId', async (req, res) => {
  const userId = requireUserId(req);
  const { tripId, dayId } = req.params;
  const parsed = createItineraryDaySchema.partial().safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: { code: 'VALIDATION_FAILED', message: 'Invalid itinerary update data.' },
    });
  }
  try {
    const trip = await prisma.trip.findUnique({ where: { id: tripId }, select: { creatorId: true } });
    if (!trip) {
      return res.status(404).json({ ok: false, error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found' } });
    }
    if (trip.creatorId !== userId) {
      return res
        .status(403)
        .json({ ok: false, error: { code: 'FORBIDDEN', message: 'Only the trip organizer can edit the itinerary.' } });
    }

    const day = await prisma.tripItineraryDay.findUnique({ where: { id: dayId } });
    if (!day || day.tripId !== tripId) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'That itinerary day is gone.' } });
    }

    const updated = await prisma.tripItineraryDay.update({
      where: { id: dayId },
      data: {
        ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
        ...(parsed.data.plan !== undefined ? { plan: parsed.data.plan } : {}),
      },
      select: { id: true, day: true, title: true, plan: true },
    });

    return res.status(200).json({ ok: true, data: updated });
  } catch (err) {
    logger.error('[Trips] Update itinerary day error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to update the day' } });
  }
});

// ─── Shared trip expenses / budget tracker (docs/REMEDIATION.md §8.12) ───
// Every route here requires the caller to be a participant of the trip
// (its creator or a confirmed TripMember). The equal split is computed
// from the current participant set at read time and never stored.

type TripParticipant = { userId: string; name: string; avatar: string | null; isOrganizer: boolean };

async function loadTripParticipants(tripId: string): Promise<TripParticipant[] | null> {
  const trip = await prisma.trip.findUnique({
    where: { id: tripId },
    include: {
      creator: { include: { profile: true } },
      members: { include: { user: { include: { profile: true } } } },
    },
  });
  if (!trip) return null;

  const nameOf = (u: { email: string | null; profile: { firstName: string; lastName: string } | null }) =>
    u.profile ? `${u.profile.firstName} ${u.profile.lastName}`.trim() : (u.email?.split('@')[0] ?? 'Traveler');
  const avatarOf = (u: { profile: { avatarUrl: string | null } | null }) =>
    u.profile?.avatarUrl ?? null;

  const list: TripParticipant[] = [
    { userId: trip.creatorId, name: nameOf(trip.creator), avatar: avatarOf(trip.creator), isOrganizer: true },
  ];
  for (const m of trip.members) {
    if (m.userId === trip.creatorId) continue;
    list.push({ userId: m.userId, name: nameOf(m.user), avatar: avatarOf(m.user), isOrganizer: false });
  }
  return list;
}

const EXPENSE_CATEGORIES = ['TRANSPORT', 'LODGING', 'FOOD', 'ACTIVITY', 'OTHER'] as const;

const expenseShareSchema = z.object({
  userId: z.string().uuid(),
  amount: z.coerce.number().nonnegative().max(10_000_000),
});

const createExpenseSchema = z.object({
  description: z.string().trim().min(1).max(200),
  amount: z.coerce.number().positive().max(10_000_000),
  category: z.enum(EXPENSE_CATEGORIES).default('OTHER'),
  // Defaults to the caller: the common case is "I paid for this".
  paidById: z.string().uuid().optional(),
  splitMode: z.enum(['EQUAL', 'CUSTOM']).default('EQUAL'),
  shares: z.array(expenseShareSchema).max(50).optional(),
});

const updateExpenseSchema = createExpenseSchema.partial();

/**
 * A CUSTOM split has to account for the whole expense and name only people
 * on the trip — otherwise the ledger silently stops adding up, which is the
 * one thing a shared expense tracker cannot do.
 */
function validateCustomShares(
  amountPaise: number,
  shares: { userId: string; amount: number }[],
  participantIds: string[],
): string | null {
  if (shares.length === 0) return 'A custom split needs at least one share.';

  const seen = new Set<string>();
  let sum = 0;
  for (const share of shares) {
    if (seen.has(share.userId)) return 'Each person can appear only once in a custom split.';
    seen.add(share.userId);
    if (!participantIds.includes(share.userId)) return 'A custom split can only include people on this trip.';
    sum += rupeesToPaise(share.amount);
  }
  if (sum !== amountPaise) {
    return `The shares add up to ₹${paiseToRupeeString(sum)}, but the expense is ₹${paiseToRupeeString(amountPaise)}.`;
  }
  return null;
}

/** The one authorization check every expense route goes through. */
async function assertTripParticipant(
  tripId: string,
  userId: string,
  administrator = false,
): Promise<{ ok: true; participants: TripParticipant[]; me: TripParticipant } | { ok: false; status: number; code: string; message: string }> {
  const participants = await loadTripParticipants(tripId);
  if (!participants) {
    return { ok: false, status: 404, code: 'TRIP_NOT_FOUND', message: 'Trip not found' };
  }
  const me = participants.find((p) => p.userId === userId);
  if (!me) {
    return { ok: false, status: 403, code: 'FORBIDDEN', message: 'You are not on this trip.' };
  }
  if (!administrator) {
    const [hiddenUsers, hiddenBookings] = await Promise.all([
      hiddenDemoEntityIds('USER', userId),
      hiddenDemoEntityIds('TRIP_BOOKING', userId),
    ]);
    const hiddenBookingUsers = hiddenBookings.length
      ? await prisma.joinRequest.findMany({ where: { tripId, id: { in: hiddenBookings } }, select: { userId: true } })
      : [];
    const hiddenParticipantIds = new Set([...hiddenUsers, ...hiddenBookingUsers.map((booking) => booking.userId)]);
    if (participants.some((participant) => hiddenParticipantIds.has(participant.userId))) {
      return { ok: false, status: 404, code: 'TRIP_NOT_FOUND', message: 'Trip not found.' };
    }
  }
  return { ok: true, participants, me };
}

/**
 * A trip's shared expenses, with each person's balance and the smallest set
 * of payments that settles up.
 *
 * All arithmetic is in integer paise (services/expense-split.ts) and only
 * becomes rupee strings here at the boundary. The previous version divided
 * in floating point and rounded each row, so the shares of an amount that
 * did not divide evenly summed to less than the total.
 */
router.get('/:tripId/expenses', async (req, res) => {
  const userId = requireUserId(req);
  const { tripId } = req.params;
  try {
    const access = await assertTripParticipant(tripId!, userId, isDemoAdministrator(req));
    if (!access.ok) {
      return res.status(access.status).json({ ok: false, error: { code: access.code, message: access.message } });
    }
    const { participants, me } = access;

    const expenses = await prisma.tripExpense.findMany({
      where: { tripId },
      orderBy: { createdAt: 'desc' },
      include: { paidBy: { include: { profile: true } }, shares: true },
    });

    const participantIds = participants.map((p) => p.userId);
    const balances = computeBalances(
      expenses.map((e) => ({
        id: e.id,
        amountPaise: rupeesToPaise(e.amount.toString()),
        paidById: e.paidById,
        splitMode: e.splitMode,
        shares: e.shares.map((sh) => ({ userId: sh.userId, amountPaise: rupeesToPaise(sh.amount.toString()) })),
      })),
      participantIds,
    );

    const nameById = new Map(participants.map((p) => [p.userId, p.name]));
    const avatarById = new Map(participants.map((p) => [p.userId, p.avatar]));

    const totalPaise = expenses.reduce((acc, e) => acc + rupeesToPaise(e.amount.toString()), 0);
    const settlements = settle(balances).map((t) => ({
      fromUserId: t.fromUserId,
      fromName: nameById.get(t.fromUserId) ?? 'Traveller',
      toUserId: t.toUserId,
      toName: nameById.get(t.toUserId) ?? 'Traveller',
      amount: paiseToRupeeString(t.amountPaise),
    }));

    const items = expenses.map((e) => ({
      id: e.id,
      description: e.description,
      amount: paiseToRupeeString(rupeesToPaise(e.amount.toString())),
      category: e.category,
      splitMode: e.splitMode,
      shares:
        e.splitMode === 'CUSTOM'
          ? e.shares.map((sh) => ({
              userId: sh.userId,
              name: nameById.get(sh.userId) ?? 'Traveller',
              amount: paiseToRupeeString(rupeesToPaise(sh.amount.toString())),
            }))
          : [],
      createdAt: e.createdAt.toISOString(),
      paidById: e.paidById,
      paidByName: e.paidBy.profile
        ? `${e.paidBy.profile.firstName} ${e.paidBy.profile.lastName}`.trim()
        : (e.paidBy.email?.split('@')[0] ?? 'Traveller'),
      paidByAvatar: avatarById.get(e.paidById) ?? null,
      canEdit: e.paidById === userId,
      canDelete: e.paidById === userId || me.isOrganizer,
    }));

    const myBalance = balances.find((b) => b.userId === userId);

    return res.status(200).json({
      ok: true,
      data: {
        tripId,
        headCount: participants.length,
        total: paiseToRupeeString(totalPaise),
        // Rounded down to the paisa; the per-person shares themselves always
        // sum to the exact total, which this average cannot.
        perPersonAverage: paiseToRupeeString(
          participants.length > 0 ? Math.floor(totalPaise / participants.length) : 0,
        ),
        participantCount: participants.length,
        // The caller's own share of everything so far — their real owed
        // amount, which for a custom split is not the per-person average.
        yourShare: paiseToRupeeString(myBalance?.owesPaise ?? 0),
        yourNet: paiseToRupeeString(myBalance?.netPaise ?? 0),
        expenses: items,
        balances: balances.map((b) => ({
          userId: b.userId,
          name: nameById.get(b.userId) ?? 'Traveller',
          avatar: avatarById.get(b.userId) ?? null,
          isOrganizer: participants.find((p) => p.userId === b.userId)?.isOrganizer ?? false,
          paid: paiseToRupeeString(b.paidPaise),
          owes: paiseToRupeeString(b.owesPaise),
          /** Alias of owes, kept for clients written against the original shape. */
          share: paiseToRupeeString(b.owesPaise),
          net: paiseToRupeeString(b.netPaise),
        })),
        settlements,
      },
    });
  } catch (err) {
    logger.error('[Trips] List expenses error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to load expenses' } });
  }
});

// Add a shared expense. Defaults to the caller having paid, but any
// participant can be named as the payer — someone else's card at dinner is
// the ordinary case, not an edge case.
router.post('/:tripId/expenses', async (req, res) => {
  const userId = requireUserId(req);
  const { tripId } = req.params;
  const parsed = createExpenseSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Please check the expense details.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }
  try {
    const access = await assertTripParticipant(tripId!, userId, isDemoAdministrator(req));
    if (!access.ok) {
      return res.status(access.status).json({ ok: false, error: { code: access.code, message: access.message } });
    }
    const { participants } = access;
    const participantIds = participants.map((p) => p.userId);

    const paidById = parsed.data.paidById ?? userId;
    if (paidById !== userId) {
      return res
        .status(403)
        .json({ ok: false, error: { code: 'FORBIDDEN', message: 'Each traveller records expenses they paid for.' } });
    }

    const amountPaise = rupeesToPaise(parsed.data.amount);
    if (parsed.data.splitMode === 'CUSTOM') {
      const problem = validateCustomShares(amountPaise, parsed.data.shares ?? [], participantIds);
      if (problem) {
        return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: problem } });
      }
    }

    const expense = await prisma.tripExpense.create({
      data: {
        tripId: tripId!,
        description: parsed.data.description,
        amount: parsed.data.amount,
        category: parsed.data.category,
        paidById,
        splitMode: parsed.data.splitMode,
        ...(parsed.data.splitMode === 'CUSTOM' && parsed.data.shares
          ? { shares: { create: parsed.data.shares.map((sh) => ({ userId: sh.userId, amount: sh.amount })) } }
          : {}),
      },
    });
    return res.status(201).json({ ok: true, data: { id: expense.id } });
  } catch (err) {
    logger.error('[Trips] Create expense error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to add expense' } });
  }
});

// Edit a shared expense — only the payer or the trip organizer.
router.patch('/:tripId/expenses/:expenseId', async (req, res) => {
  const userId = requireUserId(req);
  const { tripId, expenseId } = req.params;
  const parsed = updateExpenseSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Please check the expense details.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }

  try {
    const access = await assertTripParticipant(tripId!, userId, isDemoAdministrator(req));
    if (!access.ok) {
      return res.status(access.status).json({ ok: false, error: { code: access.code, message: access.message } });
    }
    const { participants } = access;
    const participantIds = participants.map((p) => p.userId);

    const expense = await prisma.tripExpense.findUnique({ where: { id: expenseId }, include: { shares: true } });
    if (!expense || expense.tripId !== tripId) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Expense not found' } });
    }
    if (expense.paidById !== userId) {
      return res.status(403).json({
        ok: false,
        error: { code: 'FORBIDDEN', message: 'Only the person who paid can edit this expense.' },
      });
    }

    const nextAmount = parsed.data.amount ?? Number(expense.amount);
    const nextSplitMode = parsed.data.splitMode ?? expense.splitMode;
    const nextPaidById = parsed.data.paidById ?? expense.paidById;
    if (nextPaidById !== userId) {
      return res
        .status(403)
        .json({ ok: false, error: { code: 'FORBIDDEN', message: 'An expense cannot be assigned to another payer.' } });
    }

    const nextShares =
      parsed.data.shares ??
      expense.shares.map((sh) => ({ userId: sh.userId, amount: Number(sh.amount) }));

    if (nextSplitMode === 'CUSTOM') {
      const problem = validateCustomShares(rupeesToPaise(nextAmount), nextShares, participantIds);
      if (problem) {
        return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: problem } });
      }
    }

    // Shares are replaced wholesale rather than merged: a partial update of
    // a custom split is how one stops summing to its total.
    await prisma.$transaction(async (tx) => {
      await tx.tripExpense.update({
        where: { id: expenseId },
        data: {
          ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
          ...(parsed.data.amount !== undefined ? { amount: parsed.data.amount } : {}),
          ...(parsed.data.category !== undefined ? { category: parsed.data.category } : {}),
          paidById: nextPaidById,
          splitMode: nextSplitMode,
        },
      });
      await tx.tripExpenseShare.deleteMany({ where: { tripExpenseId: expenseId } });
      if (nextSplitMode === 'CUSTOM') {
        await tx.tripExpenseShare.createMany({
          data: nextShares.map((sh) => ({ tripExpenseId: expenseId!, userId: sh.userId, amount: sh.amount })),
        });
      }
    });

    return res.status(200).json({ ok: true, data: { id: expenseId } });
  } catch (err) {
    logger.error('[Trips] Update expense error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to update expense' } });
  }
});

// Delete a shared expense — only the payer or the trip organizer.
router.delete('/:tripId/expenses/:expenseId', async (req, res) => {
  const userId = requireUserId(req);
  const { tripId, expenseId } = req.params;
  try {
    const access = await assertTripParticipant(tripId!, userId, isDemoAdministrator(req));
    if (!access.ok) {
      return res.status(access.status).json({ ok: false, error: { code: access.code, message: access.message } });
    }
    const { me } = access;

    const expense = await prisma.tripExpense.findUnique({ where: { id: expenseId } });
    if (!expense || expense.tripId !== tripId) {
      return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Expense not found' } });
    }
    if (expense.paidById !== userId && !me.isOrganizer) {
      return res.status(403).json({
        ok: false,
        error: { code: 'FORBIDDEN', message: 'Only the person who paid or the organizer can remove this.' },
      });
    }

    await prisma.tripExpense.delete({ where: { id: expenseId } });
    return res.status(200).json({ ok: true, data: { id: expenseId } });
  } catch (err) {
    logger.error('[Trips] Delete expense error:', err);
    return res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: 'Failed to remove expense' } });
  }
});

// Remove a mistakenly created trip while retaining its audit history.
router.delete('/:id', async (req, res) => {
  const userId = requireUserId(req);
  const parsed = z.string().uuid().safeParse(req.params.id);
  if (!parsed.success) return res.status(400).json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid trip id.' } });
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Trip" WHERE id = ${parsed.data} FOR UPDATE`;
    const trip = await tx.trip.findUnique({ where: { id: parsed.data }, include: { _count: { select: { members: true, requests: true, bookings: true, expenses: true, inquiryRooms: true, quotes: true } } } });
    if (!trip) return 404;
    if (trip.creatorId !== userId) return 403;
    if (trip.status === 'CANCELLED') return 200;
    if (Object.values(trip._count).some((count) => count > 0)) return 409;
    await tx.trip.update({ where: { id: trip.id }, data: { status: 'CANCELLED' } });
    return 200;
  });
  if (result !== 200) return res.status(result).json({ ok: false, error: { code: result === 409 ? 'CONFLICT' : result === 403 ? 'FORBIDDEN' : 'NOT_FOUND', message: result === 409 ? 'This trip has traveller requests, bookings, enquiries, guide quotes, or expenses and cannot be deleted.' : 'Trip not found or you do not own it.' } });
  return res.json({ ok: true, data: { deleted: true } });
});

export default router;
