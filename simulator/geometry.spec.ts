import { describe, expect, it } from 'vitest';
import { bearingDegrees, distanceMeters, RoutePath } from './geometry.ts';

const origin: [number, number] = [-56.1, -15.6];
const north: [number, number] = [-56.1, -15.59];
const northEast: [number, number] = [-56.09, -15.59];

describe('distanceMeters', () => {
  it('measures about 1,112 m for 0.01 degree of latitude', () => {
    expect(distanceMeters(origin, north)).toBeCloseTo(1_112, -1);
  });
});

describe('bearingDegrees', () => {
  it('points north, east, south and west', () => {
    expect(bearingDegrees(origin, north)).toBeCloseTo(0, 5);
    expect(bearingDegrees(north, northEast)).toBeCloseTo(90, 0);
    expect(bearingDegrees(north, origin)).toBeCloseTo(180, 5);
    expect(bearingDegrees(northEast, north)).toBeCloseTo(270, 0);
  });
});

describe('RoutePath', () => {
  const path = new RoutePath([origin, north, northEast]);

  it('adds up the length of its segments', () => {
    expect(path.lengthMeters).toBeCloseTo(distanceMeters(origin, north) + distanceMeters(north, northEast), 6);
  });

  it('interpolates a point along a segment and keeps the heading of that segment', () => {
    const halfway = path.pointAt(distanceMeters(origin, north) / 2);

    expect(halfway.lat).toBeCloseTo(-15.595, 6);
    expect(halfway.lng).toBeCloseTo(-56.1, 6);
    expect(halfway.heading).toBeCloseTo(0, 5);
  });

  it('wraps around after the end, because routes are loops', () => {
    const start = path.pointAt(0);
    const afterOneLap = path.pointAt(path.lengthMeters + 10);
    const tenMetersIn = path.pointAt(10);

    expect(start).toMatchObject({ lat: -15.6, lng: -56.1 });
    expect(afterOneLap.lat).toBeCloseTo(tenMetersIn.lat, 9);
    expect(afterOneLap.lng).toBeCloseTo(tenMetersIn.lng, 9);
  });

  it('refuses a path with fewer than two distinct points', () => {
    expect(() => new RoutePath([origin, origin])).toThrow();
  });
});
