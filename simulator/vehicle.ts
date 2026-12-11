import type { DeviceCredential } from './fleet-plan.ts';
import type { RoutePath } from './geometry.ts';
import type { SimulatedPosition } from './transmitter.ts';

export const maxSpeedKmh = 70;
const stopChance = 0.08;
const speedSwingKmh = 8;

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export class SimulatedVehicle {
  readonly credential: DeviceCredential;
  private readonly path: RoutePath;
  private readonly cruiseKmh: number;
  private readonly random: () => number;
  private distanceMeters: number;
  private speedKmh = 0;

  constructor(credential: DeviceCredential, path: RoutePath, startMeters: number, cruiseKmh: number, random: () => number) {
    this.credential = credential;
    this.path = path;
    this.distanceMeters = startMeters;
    this.cruiseKmh = cruiseKmh;
    this.random = random;
  }

  advance(elapsedMs: number): void {
    const draw = this.random();
    this.speedKmh = draw < stopChance ? 0 : Math.min(maxSpeedKmh, Math.max(0, this.cruiseKmh + (draw - 0.5) * 2 * speedSwingKmh));
    this.distanceMeters += (this.speedKmh / 3.6) * (elapsedMs / 1_000);
  }

  position(recordedAtMs: number): SimulatedPosition {
    const point = this.path.pointAt(this.distanceMeters);
    return {
      lat: round(point.lat, 6),
      lng: round(point.lng, 6),
      speedKmh: round(this.speedKmh, 1),
      heading: Math.round(point.heading) % 360,
      recordedAt: new Date(recordedAtMs).toISOString(),
    };
  }
}
