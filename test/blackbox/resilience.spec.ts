import { describe, expect, it } from 'vitest';
import type { IncomingPosition } from './support/contract.js';
import { delay, eventually } from './support/eventually.js';
import { anyString, errorCode } from './support/matchers.js';
import { httpRequest } from './support/http-client.js';
import { hour, iso, minute, nth, position, second, track } from './support/positions.js';
import type { RegisteredVehicle } from './support/registry.js';
import type { ServiceProcess } from './support/service-process.js';
import { useTrackingSystem, type TrackingSystemHandle } from './support/tracking-system.js';

interface Readiness {
  status: string;
  role: string;
  checks: Record<string, string>;
}

async function readiness(service: ServiceProcess): Promise<{ status: number; body: Readiness }> {
  const response = await httpRequest<Readiness>('GET', `${service.baseUrl}/ready`);
  return { status: response.status, body: response.body };
}

async function ingest(system: TrackingSystemHandle, vehicle: RegisteredVehicle, positions: IncomingPosition[]) {
  const response = await system.api.postPositions(vehicle.deviceToken, { vehicleId: vehicle.vehicleId, positions });
  expect(response.status).toBe(202);
  expect(response.body.accepted).toBe(positions.length);
  return response;
}

async function waitForHistory(system: TrackingSystemHandle, vehicle: RegisteredVehicle, expected: IncomingPosition[]): Promise<void> {
  const token = system.tokenForFleets('alpha');
  await eventually(
    async () => {
      const response = await system.api.history(token, vehicle.vehicleId, {
        from: iso(Date.now() - hour),
        to: iso(Date.now() + minute),
        limit: 1000,
      });
      expect(response.status).toBe(200);
      expect(response.body.items).toEqual(expected);
    },
    { timeoutMs: 30_000, intervalMs: 250 },
  );
}

const stackTracePattern = /\bat\s+\S+\s+\(|\.ts:\d+|\.js:\d+|node_modules|ECONNREFUSED|stack/i;

describe('failures of the worker and of the dependencies', () => {
  const tracking = useTrackingSystem({ name: 'resilience', fleets: { alpha: 10 } });

  it('keeps answering 202 while the worker is down and completes the history once it returns', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const beforeCrash = track(20, { stepMs: second, endAt: Date.now() - minute });
    const whileDown = track(20, { stepMs: second, endAt: Date.now() - second });
    try {
      await tracking.infrastructure.addLatency('postgres', 3_000);
      await ingest(tracking, vehicle, beforeCrash);
      await delay(1_000);
      await tracking.workerProcess.kill();

      const response = await ingest(tracking, vehicle, whileDown);
      expect(response.body).toEqual({ accepted: 20, duplicates: 0, rejected: [] });
    } finally {
      await tracking.infrastructure.clearFaults();
      if (!tracking.workerProcess.isRunning) {
        await tracking.workerProcess.start();
      }
    }

    await waitForHistory(tracking, vehicle, [...beforeCrash, ...whileDown]);
  });

  it('answers ingestion quickly while Postgres is slow', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const positions = track(10, { stepMs: second });
    try {
      await tracking.infrastructure.addLatency('postgres', 2_000);

      const response = await ingest(tracking, vehicle, positions);

      expect(response.durationMs).toBeLessThan(500);
    } finally {
      await tracking.infrastructure.clearFaults();
    }

    await waitForHistory(tracking, vehicle, positions);
  });

  it('keeps accepting and serving the map with Postgres down, reports it in /ready and catches up later', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const positions = track(15, { stepMs: second });
    const newest = nth(positions, -1);
    const token = tracking.tokenForFleets('alpha');
    try {
      await tracking.infrastructure.setAvailable('postgres', false);

      const response = await ingest(tracking, vehicle, positions);
      expect(response.durationMs).toBeLessThan(1_000);

      await eventually(async () => {
        const last = await tracking.api.lastPosition(token, vehicle.vehicleId);
        expect(last.status).toBe(200);
        expect(last.body).toMatchObject(newest);
      });
      await eventually(async () => {
        expect(await readiness(tracking.apiProcess)).toEqual({
          status: 200,
          body: { status: 'degraded', role: 'api', checks: { redis: 'up', postgres: 'down' } },
        });
        expect(await readiness(tracking.workerProcess)).toEqual({
          status: 200,
          body: { status: 'degraded', role: 'worker', checks: { redis: 'up', postgres: 'down' } },
        });
      });
      expect(await readiness(nth(tracking.gatewayProcesses, 0))).toEqual({
        status: 200,
        body: { status: 'ok', role: 'gateway', checks: { redis: 'up' } },
      });
      const history = await tracking.api.history(token, vehicle.vehicleId, { from: iso(Date.now() - hour), to: iso(Date.now()) });
      expect(history.status).toBe(503);
      expect(errorCode(history)).toBe('service_unavailable');
    } finally {
      await tracking.infrastructure.clearFaults();
    }

    await waitForHistory(tracking, vehicle, positions);
    await eventually(async () => {
      expect((await readiness(tracking.apiProcess)).body.status).toBe('ok');
    });
  });

  it('keeps WebSocket clients connected while the gateway loses Redis and sends them a fresh snapshot afterwards', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('alpha'));
    monitor.subscribe([tracking.fleetId('alpha')]);
    await monitor.waitFor('snapshot');
    const mark = monitor.mark();
    try {
      await tracking.infrastructure.setAvailable('redis', false);
      await delay(1_000);
      expect(monitor.isOpen).toBe(true);
    } finally {
      await tracking.infrastructure.clearFaults();
    }

    await monitor.waitFor('snapshot', () => true, { after: mark, timeoutMs: 15_000 });
    const sent = position();
    await eventually(() => ingest(tracking, vehicle, [sent]), { timeoutMs: 15_000, intervalMs: 250 });
    const delivered = await monitor.waitFor('position', (message) => message.vehicleId === vehicle.vehicleId, { after: mark });

    expect(delivered).toEqual({ type: 'position', vehicleId: vehicle.vehicleId, fleetId: vehicle.fleetId, ...sent });
    expect(monitor.isOpen).toBe(true);
  });

  it('answers 503 quickly and without internals while Redis is down, and recovers when it returns', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const token = tracking.tokenForFleets('alpha');
    try {
      await tracking.infrastructure.setAvailable('redis', false);

      const refused = await eventually(
        async () => {
          const response = await tracking.api.postPositions(vehicle.deviceToken, {
            vehicleId: vehicle.vehicleId,
            positions: [position()],
          });
          expect(response.status).toBe(503);
          return response;
        },
        { timeoutMs: 5_000 },
      );
      expect(refused.body).toEqual({ error: { code: 'service_unavailable', message: anyString() } });
      expect(refused.durationMs).toBeLessThan(2_000);
      expect(refused.text).not.toMatch(stackTracePattern);

      const query = await tracking.api.lastPosition(token, vehicle.vehicleId);
      expect(query.status).toBe(503);
      expect(errorCode(query)).toBe('service_unavailable');
      expect(query.durationMs).toBeLessThan(2_000);

      await eventually(async () => {
        expect(await readiness(tracking.apiProcess)).toEqual({
          status: 503,
          body: { status: 'unavailable', role: 'api', checks: { redis: 'down', postgres: 'up' } },
        });
        expect((await readiness(tracking.workerProcess)).status).toBe(503);
        expect((await readiness(nth(tracking.gatewayProcesses, 0))).status).toBe(503);
      });
    } finally {
      await tracking.infrastructure.clearFaults();
    }

    await eventually(
      async () => {
        const response = await tracking.api.postPositions(vehicle.deviceToken, {
          vehicleId: vehicle.vehicleId,
          positions: [position()],
        });
        expect(response.status).toBe(202);
      },
      { timeoutMs: 15_000, intervalMs: 250 },
    );
  });
});

describe('queue limit', () => {
  const limited = useTrackingSystem({ name: 'queue-limit', fleets: { alpha: 2 }, environment: { QUEUE_MAX_LENGTH: '30' } });

  it('answers 503 queue_full with Retry-After while the backlog is above the limit and accepts again after it drains', async () => {
    const vehicle = limited.takeVehicle('alpha');
    try {
      await limited.workerProcess.kill();
      await ingest(limited, vehicle, track(20, { stepMs: second, endAt: Date.now() - 2 * minute }));
      await ingest(limited, vehicle, track(20, { stepMs: second, endAt: Date.now() - minute }));

      const refused = await eventually(
        async () => {
          const response = await limited.api.postPositions(vehicle.deviceToken, {
            vehicleId: vehicle.vehicleId,
            positions: [position({ recordedAt: iso(Date.now() - 10 * second) })],
          });
          expect(response.status).toBe(503);
          return response;
        },
        { timeoutMs: 5_000, intervalMs: 250 },
      );

      expect(errorCode(refused)).toBe('queue_full');
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(refused.text).not.toMatch(stackTracePattern);
    } finally {
      if (!limited.workerProcess.isRunning) {
        await limited.workerProcess.start();
      }
    }

    await eventually(
      async () => {
        const response = await limited.api.postPositions(vehicle.deviceToken, {
          vehicleId: vehicle.vehicleId,
          positions: [position()],
        });
        expect(response.status).toBe(202);
      },
      { timeoutMs: 20_000, intervalMs: 500 },
    );
  });
});
