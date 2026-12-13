import { describe, expect, it } from 'vitest';
import type { IncomingPosition } from './support/contract.js';
import { eventually } from './support/eventually.js';
import { anyString } from './support/matchers.js';
import { iso, nth, position, second } from './support/positions.js';
import { scrapeMetrics } from './support/prometheus.js';
import type { RegisteredVehicle } from './support/registry.js';
import { testTimings, useTrackingSystem } from './support/tracking-system.js';

const tracking = useTrackingSystem({ name: 'stream-events', fleets: { alpha: 6, beta: 4 }, environment: { SSE_ENABLED: 'true' } });

async function ingest(vehicle: RegisteredVehicle, positions: IncomingPosition[]): Promise<void> {
  const response = await tracking.api.postPositions(vehicle.deviceToken, { vehicleId: vehicle.vehicleId, positions });
  expect(response.status).toBe(202);
}

async function waitForLastPosition(vehicle: RegisteredVehicle, expected: IncomingPosition): Promise<void> {
  const token = tracking.tokenForFleets('alpha', 'beta');
  await eventually(async () => {
    const response = await tracking.api.lastPosition(token, vehicle.vehicleId);
    expect(response.status).toBe(200);
    expect(response.body.recordedAt).toBe(expected.recordedAt);
  });
}

describe('GET /v1/stream/events: connection', () => {
  it('answers 401 in the error envelope without a token, with a forged token and with an expired token', async () => {
    const fleetIds = [tracking.fleetId('alpha')];
    const tokens = [
      undefined,
      tracking.tokenSignedWithAnotherSecret(fleetIds),
      tracking.attendantToken(fleetIds, { expiresInSeconds: -60 }),
      'not-a-jwt',
    ];

    for (const token of tokens) {
      const rejected = await tracking.sseRejection(token, fleetIds.join(','));
      expect(rejected?.status).toBe(401);
      expect(rejected?.body).toEqual({ error: { code: 'unauthorized', message: anyString() } });
    }
  });

  it('answers 400 when fleetIds is missing, empty or has more than 50 fleets', async () => {
    const token = tracking.tokenForFleets('alpha');
    const tooMany = Array.from({ length: 51 }, (_unused, index) => `F${String(index)}`).join(',');

    for (const fleetIds of [undefined, '', ',', tooMany]) {
      const rejected = await tracking.sseRejection(token, fleetIds);
      expect(rejected?.status).toBe(400);
      expect(rejected?.body).toEqual({ error: { code: 'invalid_query', message: anyString() } });
    }
  });

  it('opens a text/event-stream and sends a heartbeat comment at the heartbeat interval', async () => {
    const monitor = await tracking.connectSseMonitor(tracking.tokenForFleets('alpha'), [tracking.fleetId('alpha')]);

    await monitor.waitForHeartbeats(2, testTimings.heartbeatIntervalMs * 4);

    expect(monitor.contentType).toMatch(/^text\/event-stream/);
  });
});

describe('GET /v1/stream/events: delivery', () => {
  it('sends the snapshot of the requested fleets first and then only their positions, in the same JSON as the WebSocket', async () => {
    const inA = tracking.takeVehicle('alpha');
    const inB = tracking.takeVehicle('beta');
    const firstInA = position({ recordedAt: iso(Date.now() - 3 * second) });
    await ingest(inA, [firstInA]);
    await waitForLastPosition(inA, firstInA);

    const monitor = await tracking.connectSseMonitor(tracking.tokenForFleets('alpha', 'beta'), [tracking.fleetId('alpha')]);
    const snapshot = await monitor.waitFor('snapshot');

    expect(monitor.messages.indexOf(snapshot)).toBe(0);
    expect(snapshot.fleetIds).toEqual([tracking.fleetId('alpha')]);
    expect(snapshot.vehicles).toContainEqual(expect.objectContaining({ vehicleId: inA.vehicleId, recordedAt: firstInA.recordedAt }));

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

  it('answers forbidden fleets with an error event and still streams the allowed ones', async () => {
    const forbidden = tracking.fleetId('beta');
    const monitor = await tracking.connectSseMonitor(tracking.tokenForFleets('alpha'), [tracking.fleetId('alpha'), forbidden]);

    const error = await monitor.waitFor('error');
    const snapshot = await monitor.waitFor('snapshot');

    expect(error).toEqual({ type: 'error', code: 'fleet_forbidden', fleetIds: [forbidden], message: anyString() });
    expect(snapshot.fleetIds).toEqual([tracking.fleetId('alpha')]);
  });
});

describe('GET /v1/stream/events: metrics', () => {
  it('counts SSE connections, messages and bytes apart from the WebSocket ones', async () => {
    const gatewayUrl = nth(tracking.gatewayProcesses, 0).baseUrl;
    const vehicle = tracking.takeVehicle('alpha');
    const before = await scrapeMetrics(gatewayUrl);
    const monitor = await tracking.connectSseMonitor(tracking.tokenForFleets('alpha'), [tracking.fleetId('alpha')]);
    await monitor.waitFor('snapshot');

    await ingest(vehicle, [position({ recordedAt: iso(Date.now() - second) })]);
    await monitor.waitFor('position', (message) => message.vehicleId === vehicle.vehicleId);

    const after = await scrapeMetrics(gatewayUrl);
    expect(after.value('tracking_sse_connections_active')).toBe(1);
    expect(after.increaseSince(before, 'tracking_sse_messages_sent_total', { type: 'snapshot' })).toBe(1);
    expect(after.increaseSince(before, 'tracking_sse_messages_sent_total', { type: 'position' })).toBe(1);
    expect(after.increaseSince(before, 'tracking_sse_bytes_sent_total')).toBeGreaterThan(0);
    expect(after.value('tracking_ws_connections_active')).toBe(0);
    expect(after.increaseSince(before, 'tracking_ws_bytes_sent_total')).toBe(0);

    await monitor.close();
    await eventually(async () => {
      expect((await scrapeMetrics(gatewayUrl)).value('tracking_sse_connections_active')).toBe(0);
    });
  });
});
