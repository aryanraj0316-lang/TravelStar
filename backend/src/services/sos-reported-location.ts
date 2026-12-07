import { getUserLocation } from '../lib/presence-store';
import { haversineKm } from '../lib/india-city-coords';
import prisma from './db';

export async function assessSosLocation(
  userId: string,
  reported: { lat: number; lng: number },
  stale = false,
) {
  const recent = await getUserLocation(userId).catch(() => null) ?? await prisma.liveLocation.findFirst({
    where: { userId, updatedAt: { gte: new Date(Date.now() - 5 * 60_000) }, user: { profile: { locationSharing: true } } },
    orderBy: { updatedAt: 'desc' },
    select: { latitude: true, longitude: true },
  }).catch(() => null);
  const consistent = !stale && recent && haversineKm(reported, { lat: recent.latitude, lng: recent.longitude }) <= 2;
  return {
    nearbyOrigin: consistent ? reported : null,
    notice: stale ? 'Location reported by the sender and may be out of date.'
      : consistent ? 'Location reported by the sender.' : 'Location reported by the sender and could not be corroborated.',
  };
}
