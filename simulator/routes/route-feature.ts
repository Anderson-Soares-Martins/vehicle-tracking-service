import { type City, type LatLng, offsetPoint } from './waypoints.ts';

export const maxSnapMeters = 300;
export const minRouteMeters = 5_000;
export const boundsMarginMeters = 3_000;
export const coordinateDecimals = 5;
export const routeAttribution =
  '© OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright). Route computed by the OSRM demo server (router.project-osrm.org).';

export interface OsrmAnswer {
  code: string;
  routes?: { distance: number; geometry: { type: string; coordinates: [number, number][] } }[];
  waypoints?: { distance: number; name: string }[];
}

export interface RouteFeature {
  type: 'Feature';
  properties: {
    routeId: string;
    cityId: string;
    cityName: string;
    distanceMeters: number;
    stops: LatLng[];
    fetchedAt: string;
    attribution: string;
  };
  geometry: { type: 'LineString'; coordinates: [number, number][] };
}

export type RouteCheck = { ok: true; feature: RouteFeature } | { ok: false; reason: string };

function round(value: number): number {
  const factor = 10 ** coordinateDecimals;
  return Math.round(value * factor) / factor;
}

function withoutRepeatedPoints(coordinates: [number, number][]): [number, number][] {
  const result: [number, number][] = [];
  for (const [lng, lat] of coordinates) {
    const point: [number, number] = [round(lng), round(lat)];
    const previous = result.at(-1);
    if (previous === undefined || previous[0] !== point[0] || previous[1] !== point[1]) {
      result.push(point);
    }
  }
  return result;
}

export function toRouteFeature(answer: OsrmAnswer, city: City, routeId: string, stops: LatLng[], fetchedAt: string): RouteCheck {
  const route = answer.routes?.[0];
  if (answer.code !== 'Ok' || route === undefined) {
    return { ok: false, reason: `OSRM code ${answer.code}` };
  }
  const worstSnap = Math.max(...(answer.waypoints ?? []).map((waypoint) => waypoint.distance));
  if (worstSnap > maxSnapMeters) {
    return { ok: false, reason: `a stop snapped ${String(Math.round(worstSnap))} m away from the road` };
  }
  if (route.distance < minRouteMeters) {
    return { ok: false, reason: `route has only ${String(Math.round(route.distance))} m` };
  }
  const reach = city.radiusMeters + boundsMarginMeters;
  const [south, west] = offsetPoint(city.center, -reach, -reach);
  const [north, east] = offsetPoint(city.center, reach, reach);
  const outside = route.geometry.coordinates.some(([lng, lat]) => lat < south || lat > north || lng < west || lng > east);
  if (outside) {
    return { ok: false, reason: `route leaves the area around ${city.name}` };
  }
  return {
    ok: true,
    feature: {
      type: 'Feature',
      properties: {
        routeId,
        cityId: city.id,
        cityName: city.name,
        distanceMeters: Math.round(route.distance),
        stops: stops.map(([lat, lng]) => [round(lat), round(lng)] as const),
        fetchedAt,
        attribution: routeAttribution,
      },
      geometry: { type: 'LineString', coordinates: withoutRepeatedPoints(route.geometry.coordinates) },
    },
  };
}
