import { describe, expect, it } from 'vitest';
import { RoutePath } from './geometry.ts';
import { maxSpeedKmh, SimulatedVehicle } from './vehicle.ts';

const loop = new RoutePath([
  [-56.1, -15.6],
  [-56.1, -15.59],
  [-56.09, -15.59],
  [-56.1, -15.6],
]);

function vehicle(random: () => number): SimulatedVehicle {
  return new SimulatedVehicle({ vehicleId: 'v1', fleetId: 'SIM01', deviceToken: 'token' }, loop, 0, 36, random);
}

describe('SimulatedVehicle', () => {
  it('moves along the route at its speed', () => {
    const moving = vehicle(() => 0.5);

    moving.advance(10_000);
    const position = moving.position(Date.parse('2026-12-11T12:00:00.000Z'));

    expect(position.speedKmh).toBe(36);
    expect(position.lat).toBeCloseTo(-15.6 + 100 / 111_195, 5);
    expect(position.heading).toBe(0);
    expect(position.recordedAt).toBe('2026-12-11T12:00:00.000Z');
  });

  it('stops now and then, like at a traffic light', () => {
    const stopped = vehicle(() => 0);

    stopped.advance(10_000);

    expect(stopped.position(0).speedKmh).toBe(0);
    expect(stopped.position(0).lat).toBe(-15.6);
  });

  it('reports values the API accepts: whole heading from 0 to 359, speed within limits, 6 decimals', () => {
    const values = [0.99, 0.3, 0.7, 0.05, 0.5];
    let next = 0;
    const driving = vehicle(() => values[next++ % values.length] ?? 0.5);

    for (let step = 0; step < 200; step += 1) {
      driving.advance(5_000);
      const position = driving.position(0);
      expect(Number.isInteger(position.heading)).toBe(true);
      expect(position.heading).toBeGreaterThanOrEqual(0);
      expect(position.heading).toBeLessThanOrEqual(359);
      expect(position.speedKmh).toBeGreaterThanOrEqual(0);
      expect(position.speedKmh).toBeLessThanOrEqual(maxSpeedKmh);
      expect(position.lat).toBe(Number(position.lat.toFixed(6)));
    }
  });
});
