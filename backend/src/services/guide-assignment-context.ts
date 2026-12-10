import { createHash } from 'node:crypto';
import { guidePlaceId } from './guide-places';

export function guideContextHash(
  stop: {
    id: string;
    tripId: string;
    city: string;
    latitude: number | null;
    longitude: number | null;
    stayDays: number;
    order: number;
    trip: { startDate: Date; endDate: Date };
  },
  guideId: string,
) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        stopId: stop.id,
        tripId: stop.tripId,
        start: stop.trip.startDate,
        end: stop.trip.endDate,
        placeId: guidePlaceId(stop.city),
        lat: stop.latitude,
        lon: stop.longitude,
        days: stop.stayDays,
        order: stop.order,
        guideId,
      }),
    )
    .digest('hex');
}
