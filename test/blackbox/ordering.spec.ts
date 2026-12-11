import { describe, expect, it } from 'vitest';
import type { IncomingPosition } from './support/contract.js';
import { eventually } from './support/eventually.js';
import type { Monitor } from './support/monitor.js';
import { hour, iso, minute, nth, position, second, shuffled, track } from './support/positions.js';
import type { RegisteredVehicle } from './support/registry.js';
import { useTrackingSystem } from './support/tracking-system.js';

const tracking = useTrackingSystem({ name: 'ordering', fleets: { alpha: 10 } });

async function ingest(vehicle: RegisteredVehicle, positions: IncomingPosition[]): Promise<void> {
  const response = await tracking.api.postPositions(vehicle.deviceToken, { vehicleId: vehicle.vehicleId, positions });
  expect(response.status).toBe(202);
  expect(response.body.accepted).toBe(positions.length);
}

async function subscribedMonitor(): Promise<Monitor> {
  const monitor = await tracking.connectMonitor(tracking.tokenForFleets('alpha'));
  monitor.subscribe([tracking.fleetId('alpha')]);
  await monitor.waitFor('snapshot');
  return monitor;
}

async function waitUntilRealtimeProcessedEverythingSentSoFar(monitor: Monitor, sentinel: RegisteredVehicle): Promise<void> {
  for (let round = 0; round < 2; round += 1) {
    const marker = position({ recordedAt: iso(Date.now() - 100 + round) });
    await ingest(sentinel, [marker]);
    await monitor.waitFor('position', (message) => message.vehicleId === sentinel.vehicleId && message.recordedAt === marker.recordedAt);
  }
}

async function historyOf(vehicle: RegisteredVehicle, expectedCount: number): Promise<IncomingPosition[]> {
  return eventually(async () => {
    const response = await tracking.api.history(tracking.tokenForFleets('alpha'), vehicle.vehicleId, {
      from: iso(Date.now() - hour),
      to: iso(Date.now() + minute),
      limit: 1000,
    });
    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(expectedCount);
    return response.body.items;
  });
}

describe('positions out of order', () => {
  it('keeps the highest recordedAt as the last position when older positions arrive later', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const sentinel = tracking.takeVehicle('alpha');
    const ordered = track(3);
    const [oldest, middle, newest] = [nth(ordered, 0), nth(ordered, 1), nth(ordered, 2)];
    const token = tracking.tokenForFleets('alpha');

    await ingest(vehicle, [newest]);
    await eventually(async () => {
      const response = await tracking.api.lastPosition(token, vehicle.vehicleId);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject(newest);
    });
    const monitor = await subscribedMonitor();
    const mark = monitor.mark();
    await ingest(vehicle, [oldest]);
    await ingest(vehicle, [middle]);
    await waitUntilRealtimeProcessedEverythingSentSoFar(monitor, sentinel);

    const last = await tracking.api.lastPosition(token, vehicle.vehicleId);
    expect(last.status).toBe(200);
    expect(last.body).toMatchObject(newest);
    expect(monitor.positionsOf(vehicle.vehicleId, mark)).toEqual([]);
    expect(await historyOf(vehicle, 3)).toEqual(ordered);
  });
});

describe('vehicle back from a signal loss', () => {
  it('stores all 60 buffered positions in order and never moves the map back in time', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const buffered = track(60, { stepMs: 5 * second });
    const newest = nth(buffered, -1);
    const monitor = await subscribedMonitor();
    const mark = monitor.mark();

    await ingest(vehicle, shuffled(buffered));

    await monitor.waitFor('position', (message) => message.vehicleId === vehicle.vehicleId && message.recordedAt === newest.recordedAt);
    const received = monitor.positionsOf(vehicle.vehicleId, mark).map((message) => Date.parse(message.recordedAt));
    expect(received.every((recordedAt, index) => index === 0 || recordedAt > (received[index - 1] ?? Infinity))).toBe(true);
    expect(received.at(-1)).toBe(Date.parse(newest.recordedAt));

    const last = await tracking.api.lastPosition(tracking.tokenForFleets('alpha'), vehicle.vehicleId);
    expect(last.status).toBe(200);
    expect(last.body).toMatchObject(newest);
    expect(await historyOf(vehicle, 60)).toEqual(buffered);
  });
});
