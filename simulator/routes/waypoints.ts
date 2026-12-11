export type LatLng = readonly [lat: number, lng: number];

export interface City {
  id: string;
  name: string;
  center: LatLng;
  radiusMeters: number;
  candidateRoutes: number;
  seed: number;
}

export const cities: readonly City[] = [
  { id: 'cuiaba', name: 'Cuiabá', center: [-15.6014, -56.0979], radiusMeters: 5_000, candidateRoutes: 12, seed: 4051 },
  { id: 'brasilia', name: 'Brasília', center: [-15.7942, -47.8825], radiusMeters: 6_000, candidateRoutes: 12, seed: 5010 },
];

export const stopsPerRoute = 3;

const metersPerDegreeLatitude = 111_320;

export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function offsetPoint(center: LatLng, northMeters: number, eastMeters: number): LatLng {
  const [lat, lng] = center;
  const metersPerDegreeLongitude = metersPerDegreeLatitude * Math.cos((lat * Math.PI) / 180);
  return [lat + northMeters / metersPerDegreeLatitude, lng + eastMeters / metersPerDegreeLongitude];
}

export function candidateLoops(city: City): LatLng[][] {
  const random = seededRandom(city.seed);
  const loops: LatLng[][] = [];
  for (let route = 0; route < city.candidateRoutes; route += 1) {
    const stops: LatLng[] = [];
    for (let stop = 0; stop < stopsPerRoute; stop += 1) {
      const angle = random() * 2 * Math.PI;
      const distance = city.radiusMeters * Math.sqrt(random());
      stops.push(offsetPoint(city.center, distance * Math.cos(angle), distance * Math.sin(angle)));
    }
    const first = stops[0];
    if (first !== undefined) {
      loops.push([...stops, first]);
    }
  }
  return loops;
}
