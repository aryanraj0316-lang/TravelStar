import { guideCoversStop } from '../src/services/guide-route-matching';
const stop = { city: 'Jaipur', latitude: 26.9124, longitude: 75.7873 };
test('requires exact normalized names rather than partial or fuzzy matches', () => {
  expect(guideCoversStop({ expertisePlaces: ['  jAiPuR '], serviceZones: [] }, stop)).toBe(true);
  expect(guideCoversStop({ expertisePlaces: ['Jaipur Road', 'New Jaipur'], serviceZones: [] }, stop)).toBe(false);
  expect(guideCoversStop({ expertisePlaces: [], serviceZones: [] }, stop)).toBe(false);
});
test('geographic service zones further restrict an exact declared place match', () => {
  const local = { latitude: stop.latitude!, longitude: stop.longitude!, radiusKm: 5 };
  expect(guideCoversStop({ expertisePlaces: [], serviceZones: [local] }, stop)).toBe(false);
  expect(guideCoversStop({ expertisePlaces: ['Jaipur'], serviceZones: [local] }, stop)).toBe(true);
  expect(
    guideCoversStop(
      { expertisePlaces: ['Jaipur'], serviceZones: [{ latitude: 22.5726, longitude: 88.3639, radiusKm: 50 }] },
      stop,
    ),
  ).toBe(false);
  expect(
    guideCoversStop(
      { expertisePlaces: ['Unknown city'], serviceZones: [local] },
      { city: 'Unknown city', latitude: null, longitude: null },
    ),
  ).toBe(false);
});
