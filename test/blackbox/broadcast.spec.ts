import { describe, expect, it } from 'vitest';
import type { IncomingPosition } from './support/contract.js';
import { anyString } from './support/matchers.js';
import { iso, position, second } from './support/positions.js';
import type { RegisteredVehicle } from './support/registry.js';
import { useTrackingSystem } from './support/tracking-system.js';

const tracking = useTrackingSystem({ name: 'broadcast', fleets: { alpha: 6, beta: 4 }, environment: { FANOUT_MODE: 'broadcast' } });

async function ingest(vehicle: RegisteredVehicle, positions: IncomingPosition[]): Promise<void> {
  const response = await tracking.api.postPositions(vehicle.deviceToken, { vehicleId: vehicle.vehicleId, positions });
  expect(response.status).toBe(202);
}

describe('WS /v1/stream with FANOUT_MODE=broadcast', () => {
  it('delivers positions of every fleet the token allows, even to a client subscribed to only one of them', async () => {
    const inB = tracking.takeVehicle('beta');
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('alpha', 'beta'));
    monitor.subscribe([tracking.fleetId('alpha')]);
    await monitor.waitFor('snapshot');

    const sent = position({ recordedAt: iso(Date.now() - second) });
    await ingest(inB, [sent]);
    const delivered = await monitor.waitFor('position', (message) => message.vehicleId === inB.vehicleId);

    expect(delivered).toEqual({ type: 'position', vehicleId: inB.vehicleId, fleetId: inB.fleetId, ...sent });
  });

  it('never delivers a fleet the token does not allow', async () => {
    const inA = tracking.takeVehicle('alpha');
    const inB = tracking.takeVehicle('beta');
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('alpha'));
    monitor.subscribe([tracking.fleetId('alpha')]);
    await monitor.waitFor('snapshot');

    await ingest(inB, [position({ recordedAt: iso(Date.now() - 2 * second) })]);
    const closing = position({ recordedAt: iso(Date.now() - second) });
    await ingest(inA, [closing]);
    await monitor.waitFor('position', (message) => message.vehicleId === inA.vehicleId && message.recordedAt === closing.recordedAt);

    expect(monitor.messages.filter((message) => 'fleetId' in message && message.fleetId === tracking.fleetId('beta'))).toEqual([]);
  });
});

describe('GET /v1/stream/events with SSE off, the default', () => {
  it('answers 404 in the error envelope', async () => {
    const rejected = await tracking.sseRejection(tracking.tokenForFleets('alpha'), tracking.fleetId('alpha'));

    expect(rejected?.status).toBe(404);
    expect(rejected?.body).toEqual({ error: { code: 'not_found', message: anyString() } });
  });
});
