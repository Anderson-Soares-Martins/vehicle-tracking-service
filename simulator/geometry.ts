export type LngLat = readonly [lng: number, lat: number];

export interface PathPoint {
  lat: number;
  lng: number;
  heading: number;
}

const earthRadiusMeters = 6_371_008.8;

function radians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

export function distanceMeters(from: LngLat, to: LngLat): number {
  const [fromLng, fromLat] = from;
  const [toLng, toLat] = to;
  const deltaLat = radians(toLat - fromLat);
  const deltaLng = radians(toLng - fromLng);
  const haversine = Math.sin(deltaLat / 2) ** 2 + Math.cos(radians(fromLat)) * Math.cos(radians(toLat)) * Math.sin(deltaLng / 2) ** 2;
  return 2 * earthRadiusMeters * Math.asin(Math.min(1, Math.sqrt(haversine)));
}

export function bearingDegrees(from: LngLat, to: LngLat): number {
  const [fromLng, fromLat] = from;
  const [toLng, toLat] = to;
  const deltaLng = radians(toLng - fromLng);
  const y = Math.sin(deltaLng) * Math.cos(radians(toLat));
  const x = Math.cos(radians(fromLat)) * Math.sin(radians(toLat)) - Math.sin(radians(fromLat)) * Math.cos(radians(toLat)) * Math.cos(deltaLng);
  return (((Math.atan2(y, x) * 180) / Math.PI) % 360 + 360) % 360;
}

interface Segment {
  from: LngLat;
  to: LngLat;
  startsAt: number;
  length: number;
  heading: number;
}

export class RoutePath {
  readonly lengthMeters: number;
  private readonly segments: Segment[] = [];

  constructor(coordinates: readonly LngLat[]) {
    let startsAt = 0;
    for (let index = 1; index < coordinates.length; index += 1) {
      const from = coordinates[index - 1];
      const to = coordinates[index];
      if (from === undefined || to === undefined) {
        continue;
      }
      const length = distanceMeters(from, to);
      if (length === 0) {
        continue;
      }
      this.segments.push({ from, to, startsAt, length, heading: bearingDegrees(from, to) });
      startsAt += length;
    }
    if (this.segments.length === 0) {
      throw new Error('a route needs at least two distinct points');
    }
    this.lengthMeters = startsAt;
  }

  pointAt(distance: number): PathPoint {
    const along = ((distance % this.lengthMeters) + this.lengthMeters) % this.lengthMeters;
    const segment = this.segmentAt(along);
    const fraction = (along - segment.startsAt) / segment.length;
    return {
      lng: segment.from[0] + (segment.to[0] - segment.from[0]) * fraction,
      lat: segment.from[1] + (segment.to[1] - segment.from[1]) * fraction,
      heading: segment.heading,
    };
  }

  private segmentAt(along: number): Segment {
    let low = 0;
    let high = this.segments.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const candidate = this.segments[middle];
      if (candidate !== undefined && candidate.startsAt <= along) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    const found = this.segments[low];
    if (found === undefined) {
      throw new Error('route has no segments');
    }
    return found;
  }
}
