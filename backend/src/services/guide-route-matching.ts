import prisma from './db';
import { Prisma } from '@prisma/client';
import { coordsForCity, haversineKm } from '../lib/india-city-coords';
import { boundingBox, type LatLng } from '../lib/trip-coordinates';
import { guidePlaceId, guidePlaceSearchNames } from './guide-places';

export const normalizeGuidePlace = guidePlaceId;
export function guideCoversStop(guide: { expertisePlaces: string[]; serviceZones: { latitude: number; longitude: number; radiusKm: number }[] }, stop: { city: string; latitude: number | null; longitude: number | null }) {
  if (!guide.expertisePlaces.some(place => normalizeGuidePlace(place) === normalizeGuidePlace(stop.city))) return false;
  if (!guide.serviceZones.length) return true;
  const coords = stop.latitude !== null && stop.longitude !== null ? { lat: stop.latitude, lng: stop.longitude } : coordsForCity(stop.city);
  return Boolean(coords && guide.serviceZones.some(zone => haversineKm({ lat: zone.latitude, lng: zone.longitude }, coords) <= zone.radiusKm));
}

/**
 * Matching a trip's route against the guides who actually work it.
 *
 * Two halves:
 *
 *   1. Waypoint extraction — turn the organizer's itinerary into an ordered
 *      list of placed stops. The organizer's own timeline is preferred
 *      because those coordinates were geocoded for that specific place; the
 *      static city table is the fallback for routes that carry none, and a
 *      stop that can be placed by neither is reported as unplaced rather
 *      than dropped silently, so the caller can say so.
 *
 *   2. Zone matching — a guide covers a stop when that stop falls inside one
 *      of their GuideServiceZone circles. Guides declare those circles
 *      themselves; `expertisePlaces` is free text and cannot answer "does
 *      this guide cover a village 40km outside Jaipur".
 *
 * A guide who covers every placed stop is flagged as covering the whole
 * route, which is what lets the organizer hire one guide for the journey
 * instead of one per checkpoint.
 */

export interface RouteWaypoint {
  /** Null for a trip with no saved timeline — those come from cities[]. */
  stopId: string | null;
  order: number;
  city: string;
  coords: LatLng;
}

export interface ExtractedRoute {
  waypoints: RouteWaypoint[];
  /** Cities on the route that could not be placed, named so the UI can say. */
  unplacedCities: string[];
}

/**
 * The organizer's itinerary as placed waypoints. Falls back to the plain
 * `cities` array for trips created before the Timeline tab existed.
 */
export async function extractRouteWaypoints(tripId: string): Promise<ExtractedRoute | null> {
  const trip = await prisma.trip.findUnique({
    where: { id: tripId },
    select: {
      id: true,
      cities: true,
      timeline: {
        orderBy: { order: 'asc' },
        select: { id: true, order: true, city: true, latitude: true, longitude: true },
      },
    },
  });
  if (!trip) return null;

  const waypoints: RouteWaypoint[] = [];
  const unplacedCities: string[] = [];

  if (trip.timeline.length > 0) {
    for (const stop of trip.timeline) {
      const coords =
        stop.latitude !== null && stop.longitude !== null
          ? { lat: stop.latitude, lng: stop.longitude }
          : coordsForCity(stop.city);
      if (!coords) {
        unplacedCities.push(stop.city);
        continue;
      }
      waypoints.push({ stopId: stop.id, order: stop.order, city: stop.city, coords: { lat: coords.lat, lng: coords.lng } });
    }
  } else {
    trip.cities.forEach((city, index) => {
      const coords = coordsForCity(city);
      if (!coords) {
        unplacedCities.push(city);
        return;
      }
      waypoints.push({ stopId: null, order: index, city, coords: { lat: coords.lat, lng: coords.lng } });
    });
  }

  return { waypoints, unplacedCities };
}

export interface MatchedZone {
  zoneId: string;
  label: string;
  radiusKm: number;
  /** Distance from the waypoint to this zone's centre. */
  distanceKm: number;
}

export interface GuideRouteMatch {
  guideProfileId: string;
  name: string;
  avatar: string | null;
  verifiedStatus: string;
  rating: number | null;
  reviewCount: number;
  languages: string[];
  dailyRate: string;
  /** Stop ids (or route positions, for timeline-less trips) this guide covers. */
  coveredStopIds: string[];
  coveredOrders: number[];
  /** True when the guide's zones cover every placed waypoint on the route. */
  coversEntireRoute: boolean;
  matchedZones: MatchedZone[];
}

/**
 * The guides whose service zones intersect this route, annotated with which
 * stops each one covers.
 *
 * The database query is bounded by a box around the whole route, widened by
 * the largest radius any zone declares, so the scan stays on the
 * (latitude, longitude) index. The box only ever admits extra candidates —
 * the exact per-waypoint distance check below is what decides coverage.
 */
export async function findGuidesForRoute(
  waypoints: RouteWaypoint[],
  visibility: { hiddenGuideIds?: string[]; hiddenUserIds?: string[]; reviewWhere?: Prisma.ReviewWhereInput } = {},
): Promise<GuideRouteMatch[]> {
  if (waypoints.length === 0) return [];

  const maxRadius = await prisma.guideServiceZone.aggregate({ _max: { radiusKm: true } });
  const widestZoneKm = maxRadius._max.radiusKm ?? 0;

  const lats = waypoints.map((w) => w.coords.lat);
  const lngs = waypoints.map((w) => w.coords.lng);
  const routeCentre: LatLng = {
    lat: (Math.min(...lats) + Math.max(...lats)) / 2,
    lng: (Math.min(...lngs) + Math.max(...lngs)) / 2,
  };
  // Half the route's own diagonal, plus the widest zone anyone declares:
  // any zone that could touch any waypoint has its centre inside this box.
  const routeSpanKm = haversineKm(
    { lat: Math.min(...lats), lng: Math.min(...lngs) },
    { lat: Math.max(...lats), lng: Math.max(...lngs) },
  );
  const box = boundingBox(routeCentre, routeSpanKm / 2 + widestZoneKm);

  const zones = await prisma.guideServiceZone.findMany({
    where: {
      guide: { archivedAt: null, user: { safetyStatus: { isNot: { suspended: true } } }, verifiedStatus: 'VERIFIED', identitySubmittedAt: { not: null }, OR: [{ licenseNumber: null }, { licenseReviewStatus: 'APPROVED' }] },
      latitude: { gte: box.minLat, lte: box.maxLat },
      longitude: { gte: box.minLng, lte: box.maxLng },
    },
    include: {
      guide: {
        include: {
          user: { include: { profile: true } },
        },
      },
    },
  });

  // Guides without geographic zones use exact declared place names. No
  // Substring/fuzzy matching is forbidden; explicit catalog aliases are allowed.
  const keys = guidePlaceSearchNames(waypoints.map(w => w.city));
  const candidates = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT g.id FROM "GuideProfile" g
    WHERE g."verifiedStatus" = 'VERIFIED' AND g."identitySubmittedAt" IS NOT NULL AND g."archivedAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "UserSafetyStatus" s WHERE s."userId" = g."userId" AND s.suspended = true)
      AND (g."licenseNumber" IS NULL OR g."licenseReviewStatus" = 'APPROVED')
      AND NOT EXISTS (SELECT 1 FROM "GuideServiceZone" z WHERE z."guideProfileId" = g.id)
      AND EXISTS (SELECT 1 FROM unnest(g."expertisePlaces") p
        WHERE lower(btrim(regexp_replace(normalize(p, NFKC), '[[:space:]]+', ' ', 'g'))) IN (${Prisma.join(keys)}))
  `);
  const placeGuides = await prisma.guideProfile.findMany({
    where: { id: { in: candidates.map(c => c.id), notIn: visibility.hiddenGuideIds ?? [] }, userId: { notIn: visibility.hiddenUserIds ?? [] }, reviewOnly: false },
    include: { user: { include: { profile: true } } },
  });
  const visibleGuideIds = [...new Set([...placeGuides.map(g => g.id), ...zones
    .filter((zone) => !visibility.hiddenGuideIds?.includes(zone.guideProfileId) && !visibility.hiddenUserIds?.includes(zone.guide.userId))
    .map((zone) => zone.guideProfileId)])];
  const reviewStats = visibleGuideIds.length
    ? await prisma.review.groupBy({
        by: ['guideProfileId'],
        where: { AND: [visibility.reviewWhere ?? {}, { guideProfileId: { in: visibleGuideIds } }] },
        _avg: { rating: true },
        _count: { _all: true },
      })
    : [];
  const reviewStatsByGuide = new Map(reviewStats.map((stats) => [stats.guideProfileId, stats]));

  const byGuide = new Map<string, GuideRouteMatch>();

  for (const zone of zones) {
    if (visibility.hiddenGuideIds?.includes(zone.guideProfileId) || visibility.hiddenUserIds?.includes(zone.guide.userId)) continue;
    const zoneCentre = { lat: zone.latitude, lng: zone.longitude };

    for (const waypoint of waypoints) {
      if (!guideCoversStop({ expertisePlaces: zone.guide.expertisePlaces, serviceZones: [zone] }, { city: waypoint.city, latitude: waypoint.coords.lat, longitude: waypoint.coords.lng })) continue;
      const distanceKm = haversineKm(zoneCentre, waypoint.coords);
      if (distanceKm > zone.radiusKm) continue;

      let match = byGuide.get(zone.guideProfileId);
      if (!match) {
        const profile = zone.guide.user.profile;
        match = {
          guideProfileId: zone.guideProfileId,
          name: profile ? `${profile.firstName} ${profile.lastName || ''}`.trim() : 'Guide',
          avatar: profile?.avatarUrl ?? null,
          verifiedStatus: zone.guide.verifiedStatus,
          rating: reviewStatsByGuide.get(zone.guideProfileId)?._avg.rating ?? null,
          reviewCount: reviewStatsByGuide.get(zone.guideProfileId)?._count._all ?? 0,
          languages: zone.guide.languagesSpoken,
          dailyRate: zone.guide.dailyRate.toString(),
          coveredStopIds: [],
          coveredOrders: [],
          coversEntireRoute: false,
          matchedZones: [],
        };
        byGuide.set(zone.guideProfileId, match);
      }

      if (waypoint.stopId && !match.coveredStopIds.includes(waypoint.stopId)) {
        match.coveredStopIds.push(waypoint.stopId);
      }
      if (!match.coveredOrders.includes(waypoint.order)) {
        match.coveredOrders.push(waypoint.order);
      }
      if (!match.matchedZones.some((z) => z.zoneId === zone.id)) {
        match.matchedZones.push({
          zoneId: zone.id,
          label: zone.label,
          radiusKm: zone.radiusKm,
          distanceKm: Math.round(distanceKm),
        });
      }
    }
  }

  for (const guide of placeGuides) {
    const covered = waypoints.filter(w => guideCoversStop({ expertisePlaces: guide.expertisePlaces, serviceZones: [] }, { city: w.city, latitude: w.coords.lat, longitude: w.coords.lng }));
    if (!covered.length) continue;
    const stats = reviewStatsByGuide.get(guide.id);
    byGuide.set(guide.id, { guideProfileId: guide.id, name: `${guide.user.profile?.firstName ?? 'Guide'} ${guide.user.profile?.lastName ?? ''}`.trim(), avatar: guide.user.profile?.avatarUrl ?? null, verifiedStatus: guide.verifiedStatus, rating: stats?._avg.rating ?? null, reviewCount: stats?._count._all ?? 0, languages: guide.languagesSpoken, dailyRate: guide.dailyRate.toString(), coveredStopIds: covered.flatMap(w => w.stopId ? [w.stopId] : []), coveredOrders: covered.map(w => w.order), coversEntireRoute: false, matchedZones: [] });
  }
  const results = [...byGuide.values()];
  for (const match of results) {
    match.coveredOrders.sort((a, b) => a - b);
    match.coversEntireRoute = match.coveredOrders.length === waypoints.length;
  }

  // Widest coverage first, then the better-reviewed guide — an organizer
  // picking one guide for the journey wants the ones who can actually do it
  // at the top.
  return results.sort((a, b) => {
    if (b.coveredOrders.length !== a.coveredOrders.length) {
      return b.coveredOrders.length - a.coveredOrders.length;
    }
    return (b.rating ?? 0) - (a.rating ?? 0);
  });
}
