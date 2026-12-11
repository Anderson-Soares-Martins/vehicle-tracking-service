import { describe, expect, it } from 'vitest';
import type { HistoryPage, IncomingPosition } from './support/contract.js';
import { eventually } from './support/eventually.js';
import { anyString, errorCode } from './support/matchers.js';
import type { HistoryQuery } from './support/http-client.js';
import { hour, iso, minute, nth, position, second, track } from './support/positions.js';
import type { RegisteredVehicle } from './support/registry.js';
import { useTrackingSystem } from './support/tracking-system.js';

const tracking = useTrackingSystem({ name: 'queries', fleets: { alpha: 40, beta: 5 } });

async function ingest(vehicle: RegisteredVehicle, positions: IncomingPosition[]): Promise<void> {
  const response = await tracking.api.postPositions(vehicle.deviceToken, { vehicleId: vehicle.vehicleId, positions });
  expect(response.status).toBe(202);
  expect(response.body.accepted).toBe(positions.length);
}

async function waitForHistoryCount(vehicle: RegisteredVehicle, count: number, range: { from: string; to: string }): Promise<void> {
  const token = tracking.tokenForFleets('alpha', 'beta');
  await eventually(async () => {
    const response = await tracking.api.history(token, vehicle.vehicleId, { ...range, limit: 1000 });
    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(count);
  });
}

describe('GET /v1/vehicles/:id/last-position', () => {
  it('returns the latest processed position with the vehicle state', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const sent = position({ lat: -27.6, lng: -48.5, speedKmh: 33.3, heading: 45 });
    const sentAt = Date.now();
    await ingest(vehicle, [sent]);

    const state = await eventually(async () => {
      const response = await tracking.api.lastPosition(tracking.tokenForFleets('alpha'), vehicle.vehicleId);
      expect(response.status).toBe(200);
      return response.body;
    });

    expect(state).toEqual({
      vehicleId: vehicle.vehicleId,
      fleetId: vehicle.fleetId,
      ...sent,
      online: true,
      lastSeenAt: anyString(),
    });
    expect(Date.parse(state.lastSeenAt)).toBeGreaterThanOrEqual(sentAt - second);
    expect(Date.parse(state.lastSeenAt)).toBeLessThanOrEqual(Date.now());
  });

  it('answers 404 vehicle_not_found for a vehicle outside the registry', async () => {
    const response = await tracking.api.lastPosition(tracking.tokenForFleets('alpha'), tracking.registry.unregisteredId('bus'));

    expect(response.status).toBe(404);
    expect(errorCode(response)).toBe('vehicle_not_found');
  });

  it('answers 404 position_not_found for a registered vehicle that never sent a position', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.lastPosition(tracking.tokenForFleets('alpha'), vehicle.vehicleId);

    expect(response.status).toBe(404);
    expect(errorCode(response)).toBe('position_not_found');
  });

  it('answers 401 without an attendant token and with a token signed by another secret', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const anonymous = await tracking.api.lastPosition(undefined, vehicle.vehicleId);
    const forged = await tracking.api.lastPosition(tracking.tokenSignedWithAnotherSecret([vehicle.fleetId]), vehicle.vehicleId);
    const deviceToken = await tracking.api.lastPosition(vehicle.deviceToken, vehicle.vehicleId);

    expect(anonymous.status).toBe(401);
    expect(errorCode(anonymous)).toBe('unauthorized');
    expect(forged.status).toBe(401);
    expect(deviceToken.status).toBe(401);
  });

  it('answers 403 when the attendant cannot see the fleet of the vehicle', async () => {
    const vehicle = tracking.takeVehicle('beta');

    const response = await tracking.api.lastPosition(tracking.tokenForFleets('alpha'), vehicle.vehicleId);

    expect(response.status).toBe(403);
    expect(errorCode(response)).toBe('fleet_forbidden');
  });
});

describe('GET /v1/vehicles/:id/history', () => {
  it('returns only the interval [from, to), in ascending order, across cursor pages', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const positions = track(25, { stepMs: second, endAt: Date.now() - minute });
    await ingest(vehicle, positions);
    const everything = { from: iso(Date.now() - hour), to: iso(Date.now() + minute) };
    await waitForHistoryCount(vehicle, 25, everything);
    const inside = positions.slice(3, 23);
    const range = { from: nth(inside, 0).recordedAt, to: nth(positions, 23).recordedAt };
    const token = tracking.tokenForFleets('alpha');

    const pages: HistoryPage[] = [];
    let cursor: string | undefined;
    do {
      const query: HistoryQuery = { ...range, limit: 7, cursor };
      const response = await tracking.api.history(token, vehicle.vehicleId, query);
      expect(response.status).toBe(200);
      pages.push(response.body);
      cursor = response.body.nextCursor ?? undefined;
    } while (cursor !== undefined && pages.length < 10);

    expect(pages.map((page) => page.items.length)).toEqual([7, 7, 6]);
    expect(pages.at(-1)?.nextCursor).toBeNull();
    expect(pages.every((page) => page.vehicleId === vehicle.vehicleId)).toBe(true);
    expect(pages.flatMap((page) => page.items)).toEqual(inside);
  });

  it('defaults to pages of 100 positions', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    await ingest(vehicle, track(120, { stepMs: second }));
    const range = { from: iso(Date.now() - hour), to: iso(Date.now() + minute) };
    await waitForHistoryCount(vehicle, 120, range);

    const response = await tracking.api.history(tracking.tokenForFleets('alpha'), vehicle.vehicleId, range);

    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(100);
    expect(response.body.nextCursor).toEqual(expect.any(String));
  });

  it('returns an empty page when nothing falls in the interval', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.history(tracking.tokenForFleets('alpha'), vehicle.vehicleId, {
      from: iso(Date.now() - 2 * hour),
      to: iso(Date.now() - hour),
    });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ vehicleId: vehicle.vehicleId, items: [], nextCursor: null });
  });

  it.each<[string, (now: number) => HistoryQuery]>([
    ['from is missing', (now) => ({ to: iso(now) })],
    ['to is missing', (now) => ({ from: iso(now - hour) })],
    ['from is not a date', (now) => ({ from: 'last-week', to: iso(now) })],
    ['from equals to', (now) => ({ from: iso(now), to: iso(now) })],
    ['from is after to', (now) => ({ from: iso(now), to: iso(now - hour) })],
    ['limit is 0', (now) => ({ from: iso(now - hour), to: iso(now), limit: 0 })],
    ['limit is 1001', (now) => ({ from: iso(now - hour), to: iso(now), limit: 1001 })],
    ['limit is not a number', (now) => ({ from: iso(now - hour), to: iso(now), limit: 'ten' })],
    ['the cursor was not issued by the service', (now) => ({ from: iso(now - hour), to: iso(now), cursor: 'forged' })],
  ])('answers 400 invalid_query when %s', async (_case, buildQuery) => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.history(tracking.tokenForFleets('alpha'), vehicle.vehicleId, buildQuery(Date.now()));

    expect(response.status).toBe(400);
    expect(errorCode(response)).toBe('invalid_query');
  });

  it('answers 404 for a vehicle outside the registry and 403 for a fleet the attendant cannot see', async () => {
    const other = tracking.takeVehicle('beta');
    const range = { from: iso(Date.now() - hour), to: iso(Date.now()) };

    const unknown = await tracking.api.history(tracking.tokenForFleets('alpha'), tracking.registry.unregisteredId('bus'), range);
    const forbidden = await tracking.api.history(tracking.tokenForFleets('alpha'), other.vehicleId, range);

    expect(unknown.status).toBe(404);
    expect(errorCode(unknown)).toBe('vehicle_not_found');
    expect(forbidden.status).toBe(403);
    expect(errorCode(forbidden)).toBe('fleet_forbidden');
  });
});

describe('GET /v1/fleets/:fleetId/vehicles/positions', () => {
  it('returns the latest position of each vehicle of the fleet and nothing from other fleets', async () => {
    const first = tracking.takeVehicle('alpha');
    const teammate = tracking.takeVehicle('alpha');
    const outsider = tracking.takeVehicle('beta');
    const firstTrack = track(2);
    const firstLatest = nth(firstTrack, -1);
    await ingest(first, firstTrack);
    const teammateLatest = position();
    await ingest(teammate, [teammateLatest]);
    await ingest(outsider, [position()]);

    const fleet = await eventually(async () => {
      const response = await tracking.api.fleetPositions(tracking.tokenForFleets('alpha'), tracking.fleetId('alpha'));
      expect(response.status).toBe(200);
      const vehicleIds = response.body.vehicles.map((vehicle) => vehicle.vehicleId);
      expect(vehicleIds).toEqual(expect.arrayContaining([first.vehicleId, teammate.vehicleId]));
      return response.body;
    });

    expect(fleet.fleetId).toBe(tracking.fleetId('alpha'));
    expect(fleet.vehicles.every((vehicle) => vehicle.fleetId === tracking.fleetId('alpha'))).toBe(true);
    expect(fleet.vehicles.some((vehicle) => vehicle.vehicleId === outsider.vehicleId)).toBe(false);
    expect(fleet.vehicles.find((vehicle) => vehicle.vehicleId === first.vehicleId)).toMatchObject({ ...firstLatest, online: true });
    expect(fleet.vehicles.find((vehicle) => vehicle.vehicleId === teammate.vehicleId)).toMatchObject({ ...teammateLatest, online: true });
  });

  it('answers 403 for a fleet the attendant cannot see and 404 for a fleet outside the registry', async () => {
    const ghostFleet = tracking.registry.unregisteredId('fleet');

    const forbidden = await tracking.api.fleetPositions(tracking.tokenForFleets('alpha'), tracking.fleetId('beta'));
    const unknown = await tracking.api.fleetPositions(tracking.attendantToken([ghostFleet]), ghostFleet);

    expect(forbidden.status).toBe(403);
    expect(errorCode(forbidden)).toBe('fleet_forbidden');
    expect(unknown.status).toBe(404);
    expect(errorCode(unknown)).toBe('fleet_not_found');
  });

  it('answers 401 without an attendant token', async () => {
    const response = await tracking.api.fleetPositions(undefined, tracking.fleetId('alpha'));

    expect(response.status).toBe(401);
    expect(errorCode(response)).toBe('unauthorized');
  });
});
