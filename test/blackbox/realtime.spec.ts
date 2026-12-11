import { describe, expect, it } from 'vitest';
import type { IncomingPosition, VehicleState } from './support/contract.js';
import { eventually } from './support/eventually.js';
import { anyString } from './support/matchers.js';
import { upgradeStatus } from './support/monitor.js';
import { iso, nth, position, second } from './support/positions.js';
import type { RegisteredVehicle } from './support/registry.js';
import { testTimings, useTrackingSystem } from './support/tracking-system.js';

const tracking = useTrackingSystem({ name: 'realtime', fleets: { alpha: 20, beta: 8, gamma: 4 }, gateways: 2 });

async function ingest(vehicle: RegisteredVehicle, positions: IncomingPosition[]): Promise<void> {
  const response = await tracking.api.postPositions(vehicle.deviceToken, { vehicleId: vehicle.vehicleId, positions });
  expect(response.status).toBe(202);
  expect(response.body.accepted).toBe(positions.length);
}

async function waitForLastPosition(vehicle: RegisteredVehicle, expected: IncomingPosition): Promise<void> {
  const token = tracking.tokenForFleets('alpha', 'beta', 'gamma');
  await eventually(async () => {
    const response = await tracking.api.lastPosition(token, vehicle.vehicleId);
    expect(response.status).toBe(200);
    expect(response.body.recordedAt).toBe(expected.recordedAt);
  });
}

function onlineStateOf(vehicle: RegisteredVehicle, sent: IncomingPosition): Record<keyof VehicleState, unknown> {
  return {
    vehicleId: vehicle.vehicleId,
    fleetId: vehicle.fleetId,
    ...sent,
    online: true,
    lastSeenAt: anyString(),
  };
}

describe('WS /v1/stream: connection', () => {
  it('refuses the upgrade with 401 without a token, with a forged token and with an expired token', async () => {
    const gateway = nth(tracking.gatewayProcesses, 0).streamUrl;
    const fleetIds = [tracking.fleetId('alpha')];

    expect(await upgradeStatus(gateway, undefined)).toBe(401);
    expect(await upgradeStatus(gateway, tracking.tokenSignedWithAnotherSecret(fleetIds))).toBe(401);
    expect(await upgradeStatus(gateway, tracking.attendantToken(fleetIds, { expiresInSeconds: -60 }))).toBe(401);
    expect(await upgradeStatus(gateway, 'not-a-jwt')).toBe(401);
  });

  it('pings the client and drops a connection that does not answer with pong', async () => {
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('alpha'), { autoPong: false });

    await monitor.waitForPing(testTimings.heartbeatIntervalMs * 3);
    const closed = await monitor.waitForClose(testTimings.heartbeatIntervalMs * 4);

    expect(closed.code).not.toBe(1000);
  });

  it('keeps a connection that answers the pings open', async () => {
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('alpha'));

    await monitor.waitForPing(testTimings.heartbeatIntervalMs * 3);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, testTimings.heartbeatIntervalMs * 4));

    expect(monitor.pingCount).toBeGreaterThanOrEqual(3);
    expect(monitor.isOpen).toBe(true);
  });
});

describe('WS /v1/stream: subscriptions', () => {
  it('sends the snapshot of fleet A and then only positions of fleet A, never of fleet B', async () => {
    const inA = tracking.takeVehicle('alpha');
    const inB = tracking.takeVehicle('beta');
    const firstInA = position({ recordedAt: iso(Date.now() - 3 * second) });
    const firstInB = position({ recordedAt: iso(Date.now() - 3 * second) });
    await ingest(inA, [firstInA]);
    await ingest(inB, [firstInB]);
    await waitForLastPosition(inA, firstInA);
    await waitForLastPosition(inB, firstInB);
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('alpha', 'beta'));

    monitor.subscribe([tracking.fleetId('alpha')]);
    const snapshot = await monitor.waitFor('snapshot');

    expect(snapshot.fleetIds).toEqual([tracking.fleetId('alpha')]);
    expect(snapshot.vehicles).toContainEqual(onlineStateOf(inA, firstInA));
    expect(snapshot.vehicles.every((vehicle) => vehicle.fleetId === tracking.fleetId('alpha'))).toBe(true);
    expect(monitor.messages.indexOf(snapshot)).toBe(0);

    const nextInB = position({ recordedAt: iso(Date.now() - 2 * second) });
    const nextInA = position({ recordedAt: iso(Date.now() - second) });
    await ingest(inB, [nextInB]);
    await ingest(inA, [nextInA]);
    const delivered = await monitor.waitFor('position', (message) => message.vehicleId === inA.vehicleId);
    const closingInA = position({ recordedAt: iso(Date.now()) });
    await ingest(inA, [closingInA]);
    await monitor.waitFor('position', (message) => message.vehicleId === inA.vehicleId && message.recordedAt === closingInA.recordedAt);

    expect(delivered).toEqual({ type: 'position', vehicleId: inA.vehicleId, fleetId: inA.fleetId, ...nextInA });
    expect(monitor.messages.filter((message) => 'fleetId' in message && message.fleetId === tracking.fleetId('beta'))).toEqual([]);
  });

  it('answers a forbidden fleet with error and keeps the connection usable', async () => {
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('alpha'));
    const forbidden = tracking.fleetId('beta');

    monitor.subscribe([forbidden]);
    const error = await monitor.waitFor('error');

    expect(error).toEqual({ type: 'error', code: 'fleet_forbidden', fleetIds: [forbidden], message: anyString() });
    expect(monitor.isOpen).toBe(true);

    monitor.subscribe([tracking.fleetId('alpha')]);
    const snapshot = await monitor.waitFor('snapshot');
    expect(snapshot.fleetIds).toEqual([tracking.fleetId('alpha')]);
  });

  it('subscribes the allowed fleets and refuses only the forbidden ones in a mixed request', async () => {
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('alpha'));
    const allowed = tracking.fleetId('alpha');
    const forbidden = tracking.fleetId('beta');

    monitor.subscribe([allowed, forbidden]);
    const error = await monitor.waitFor('error');
    const snapshot = await monitor.waitFor('snapshot');

    expect(error.fleetIds).toEqual([forbidden]);
    expect(snapshot.fleetIds).toEqual([allowed]);
  });

  it('answers an invalid message with error and keeps the connection usable', async () => {
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('alpha'));

    monitor.send('not json');
    const notJson = await monitor.waitFor('error');
    const mark = monitor.mark();
    monitor.send({ type: 'teleport', fleetIds: [tracking.fleetId('alpha')] });
    const unknownType = await monitor.waitFor('error', () => true, { after: mark });

    expect(notJson.code).toBe('invalid_message');
    expect(unknownType.code).toBe('invalid_message');
    monitor.subscribe([tracking.fleetId('alpha')]);
    await monitor.waitFor('snapshot');
  });

  it('stops sending a fleet after unsubscribe is confirmed', async () => {
    const inAlpha = tracking.takeVehicle('alpha');
    const inGamma = tracking.takeVehicle('gamma');
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('alpha', 'gamma'));
    monitor.subscribe([tracking.fleetId('alpha'), tracking.fleetId('gamma')]);
    await monitor.waitFor('snapshot');

    monitor.unsubscribe([tracking.fleetId('alpha')]);
    const confirmation = await monitor.waitFor('unsubscribed');
    const mark = monitor.mark();
    await ingest(inAlpha, [position()]);
    await ingest(inGamma, [position()]);
    await monitor.waitFor('position', (message) => message.vehicleId === inGamma.vehicleId, { after: mark });

    expect(confirmation.fleetIds).toEqual([tracking.fleetId('alpha')]);
    expect(monitor.positionsOf(inAlpha.vehicleId, mark)).toEqual([]);
  });
});

describe('WS /v1/stream: delivery', () => {
  it('delivers a new position to the client in less than 1 s', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('alpha'));
    monitor.subscribe([tracking.fleetId('alpha')]);
    await monitor.waitFor('snapshot');

    const sent = position({ recordedAt: iso(Date.now()) });
    const startedAt = performance.now();
    await ingest(vehicle, [sent]);
    await monitor.waitFor('position', (message) => message.vehicleId === vehicle.vehicleId, { timeoutMs: 3_000 });

    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it('delivers the same position to clients connected to different gateways', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const token = tracking.tokenForFleets('alpha');
    const onFirst = await tracking.connectMonitor(token, { gateway: 0 });
    const onSecond = await tracking.connectMonitor(token, { gateway: 1 });
    onFirst.subscribe([tracking.fleetId('alpha')]);
    onSecond.subscribe([tracking.fleetId('alpha')]);
    await Promise.all([onFirst.waitFor('snapshot'), onSecond.waitFor('snapshot')]);

    const sent = position();
    await ingest(vehicle, [sent]);
    const [fromFirst, fromSecond] = await Promise.all([
      onFirst.waitFor('position', (message) => message.vehicleId === vehicle.vehicleId),
      onSecond.waitFor('position', (message) => message.vehicleId === vehicle.vehicleId),
    ]);

    expect(fromFirst).toEqual({ type: 'position', vehicleId: vehicle.vehicleId, fleetId: vehicle.fleetId, ...sent });
    expect(fromSecond).toEqual(fromFirst);
  });

  it('gives a reconnecting client a fresh snapshot with what happened while it was away', async () => {
    const first = tracking.takeVehicle('alpha');
    const teammate = tracking.takeVehicle('alpha');
    const token = tracking.tokenForFleets('alpha');
    const before = await tracking.connectMonitor(token);
    before.subscribe([tracking.fleetId('alpha')]);
    await before.waitFor('snapshot');
    await before.close();

    const latestOfFirst = position({ recordedAt: iso(Date.now() - 2 * second) });
    const latestOfTeammate = position({ recordedAt: iso(Date.now() - second) });
    await ingest(first, [latestOfFirst]);
    await ingest(teammate, [latestOfTeammate]);
    await waitForLastPosition(first, latestOfFirst);
    await waitForLastPosition(teammate, latestOfTeammate);

    const after = await tracking.connectMonitor(token);
    after.subscribe([tracking.fleetId('alpha')]);
    const snapshot = await after.waitFor('snapshot');

    expect(snapshot.vehicles).toContainEqual(onlineStateOf(first, latestOfFirst));
    expect(snapshot.vehicles).toContainEqual(onlineStateOf(teammate, latestOfTeammate));
  });
});

describe('WS /v1/stream: offline detection', () => {
  it('announces vehicle_offline after the silence limit, shows it in new snapshots and announces the return', async () => {
    const vehicle = tracking.takeVehicle('beta');
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('beta'));
    monitor.subscribe([tracking.fleetId('beta')]);
    await monitor.waitFor('snapshot');
    const lastSent = position();
    const silenceStartedAt = Date.now();
    await ingest(vehicle, [lastSent]);

    const offline = await monitor.waitFor('vehicle_offline', (message) => message.vehicleId === vehicle.vehicleId, {
      timeoutMs: testTimings.offlineAfterMs + testTimings.offlineScanIntervalMs + 3_000,
    });

    expect(Date.now() - silenceStartedAt).toBeGreaterThanOrEqual(testTimings.offlineAfterMs);
    expect(offline).toEqual({
      type: 'vehicle_offline',
      vehicleId: vehicle.vehicleId,
      fleetId: vehicle.fleetId,
      lastSeenAt: anyString(),
    });

    const latecomer = await tracking.connectMonitor(tracking.tokenForFleets('beta'));
    latecomer.subscribe([tracking.fleetId('beta')]);
    const snapshot = await latecomer.waitFor('snapshot');
    expect(snapshot.vehicles.find((state) => state.vehicleId === vehicle.vehicleId)).toMatchObject({ ...lastSent, online: false });

    const mark = monitor.mark();
    await ingest(vehicle, [position()]);
    const online = await monitor.waitFor('vehicle_online', (message) => message.vehicleId === vehicle.vehicleId, {
      after: mark,
      timeoutMs: testTimings.offlineScanIntervalMs + 3_000,
    });
    expect(online).toEqual({
      type: 'vehicle_online',
      vehicleId: vehicle.vehicleId,
      fleetId: vehicle.fleetId,
      lastSeenAt: anyString(),
    });
  });

  it('announces the return even when the vehicle comes back sending only a duplicate', async () => {
    const vehicle = tracking.takeVehicle('beta');
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('beta'));
    monitor.subscribe([tracking.fleetId('beta')]);
    await monitor.waitFor('snapshot');
    const lastSent = position();
    await ingest(vehicle, [lastSent]);
    await monitor.waitFor('vehicle_offline', (message) => message.vehicleId === vehicle.vehicleId, {
      timeoutMs: testTimings.offlineAfterMs + testTimings.offlineScanIntervalMs + 3_000,
    });

    const mark = monitor.mark();
    const resent = await tracking.api.postPositions(vehicle.deviceToken, { vehicleId: vehicle.vehicleId, positions: [lastSent] });
    expect(resent.body).toEqual({ accepted: 0, duplicates: 1, rejected: [] });

    await monitor.waitFor('vehicle_online', (message) => message.vehicleId === vehicle.vehicleId, {
      after: mark,
      timeoutMs: testTimings.offlineScanIntervalMs + 3_000,
    });
    expect(monitor.positionsOf(vehicle.vehicleId, mark)).toEqual([]);
  });
});
