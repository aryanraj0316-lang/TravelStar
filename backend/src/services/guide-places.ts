import { INDIA_CITY_COORDS } from '../lib/india-city-coords';
const aliases: Record<string, string> = {
  bangalore: 'bengaluru',
  gurgaon: 'gurugram',
  'new delhi': 'delhi',
  bombay: 'mumbai',
  benaras: 'varanasi',
  banaras: 'varanasi',
  calcutta: 'kolkata',
  madras: 'chennai',
};
const normalize = (name: string) => name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
export function guidePlaceId(name: string) {
  const key = normalize(name);
  const canonical = aliases[key] ?? key;
  return `${INDIA_CITY_COORDS[canonical] ? 'city' : 'custom'}:${canonical}`;
}
export const guidePlaces = Object.entries(INDIA_CITY_COORDS)
  .filter(([name]) => !aliases[name])
  .map(([name, coords]) => ({
    id: guidePlaceId(name),
    name: name.replace(/\b\w/g, (c) => c.toUpperCase()),
    state: coords.state,
  }))
  .sort((a, b) => a.name.localeCompare(b.name));
export function canonicalGuidePlaces(names: string[]) {
  return [...new Set(names.map(guidePlaceId))];
}
export function guidePlaceSearchNames(names: string[]) {
  const ids = new Set(names.map(guidePlaceId));
  return [
    ...new Set(
      [...Object.keys(INDIA_CITY_COORDS), ...Object.keys(aliases), ...names.map(normalize)].filter((name) =>
        ids.has(guidePlaceId(name)),
      ),
    ),
  ];
}
