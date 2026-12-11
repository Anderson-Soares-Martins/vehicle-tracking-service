import { describe, expect, it } from 'vitest';
import { maxSnapMeters, type OsrmAnswer, routeAttribution, toRouteFeature } from './route-feature.ts';
import { type City, type LatLng, offsetPoint } from './waypoints.ts';

const city: City = { id: 'test', name: 'Test City', center: [-15.6, -56.1], radiusMeters: 5_000, candidateRoutes: 1, seed: 1 };
const stops: LatLng[] = [city.center, offsetPoint(city.center, 2_000, 0), city.center];

function answer(overrides: Partial<OsrmAnswer> = {}, coordinates?: [number, number][]): OsrmAnswer {
  const north = offsetPoint(city.center, 3_000, 0);
  return {
    code: 'Ok',
    routes: [
      {
        distance: 6_000,
        geometry: {
          type: 'LineString',
          coordinates: coordinates ?? [
            [city.center[1], city.center[0]],
            [city.center[1], city.center[0]],
            [north[1], north[0]],
            [city.center[1], city.center[0]],
          ],
        },
      },
    ],
    waypoints: [
      { distance: 10, name: 'A' },
      { distance: 20, name: 'B' },
      { distance: 10, name: 'A' },
    ],
    ...overrides,
  };
}

describe('toRouteFeature', () => {
  it('keeps a valid loop, drops repeated points and records where the data came from', () => {
    const check = toRouteFeature(answer(), city, 'test-00', stops, '2026-12-11');

    expect(check.ok).toBe(true);
    if (!check.ok) {
      return;
    }
    expect(check.feature.geometry.coordinates).toHaveLength(3);
    expect(check.feature.properties).toMatchObject({ routeId: 'test-00', cityName: 'Test City', distanceMeters: 6_000, fetchedAt: '2026-12-11' });
    expect(check.feature.properties.attribution).toBe(routeAttribution);
  });

  it('refuses an answer that is not Ok', () => {
    expect(toRouteFeature(answer({ code: 'NoRoute' }), city, 'test-00', stops, '2026-12-11')).toEqual({ ok: false, reason: 'OSRM code NoRoute' });
  });

  it('refuses a route whose stop snapped too far from the road', () => {
    const far = answer({ waypoints: [{ distance: maxSnapMeters + 1, name: '' }] });

    expect(toRouteFeature(far, city, 'test-00', stops, '2026-12-11').ok).toBe(false);
  });

  it('refuses a short route', () => {
    const short = answer({ routes: [{ distance: 4_000, geometry: { type: 'LineString', coordinates: [[city.center[1], city.center[0]]] } }] });

    expect(toRouteFeature(short, city, 'test-00', stops, '2026-12-11').ok).toBe(false);
  });

  it('refuses a route that leaves the area around the city', () => {
    const elsewhere = offsetPoint(city.center, 20_000, 0);
    const leaving = answer({}, [
      [city.center[1], city.center[0]],
      [elsewhere[1], elsewhere[0]],
    ]);

    expect(toRouteFeature(leaving, city, 'test-00', stops, '2026-12-11').ok).toBe(false);
  });
});
