import { describe, expect, it } from 'vitest';
import type { IncomingPosition, RejectionReason } from './support/contract.js';
import { eventually } from './support/eventually.js';
import { hour, iso, minute, nth, position, second, track } from './support/positions.js';
import { type MetricsSnapshot, scrapeMetrics } from './support/prometheus.js';
import type { RegisteredVehicle } from './support/registry.js';
import { useTrackingSystem } from './support/tracking-system.js';

const tracking = useTrackingSystem({ name: 'metrics', fleets: { alpha: 10 } });

const rejectionReasons: RejectionReason[] = [
  'lat_out_of_range',
  'lng_out_of_range',
  'speed_out_of_range',
  'heading_out_of_range',
  'recorded_at_invalid',
  'recorded_at_in_future',
  'recorded_at_too_old',
];
const messageTypes = ['snapshot', 'position', 'vehicle_offline', 'vehicle_online', 'unsubscribed', 'error'];
const dropReasons = ['superseded', 'unsubscribed', 'slow_client', 'connection_closed'];

function apiMetrics(): Promise<MetricsSnapshot> {
  return scrapeMetrics(tracking.apiProcess.baseUrl);
}

function workerMetrics(): Promise<MetricsSnapshot> {
  return scrapeMetrics(tracking.workerProcess.baseUrl);
}

function gatewayMetrics(): Promise<MetricsSnapshot> {
  return scrapeMetrics(nth(tracking.gatewayProcesses, 0).baseUrl);
}

async function ingest(vehicle: RegisteredVehicle, positions: IncomingPosition[]): Promise<void> {
  const response = await tracking.api.postPositions(vehicle.deviceToken, { vehicleId: vehicle.vehicleId, positions });
  expect(response.status).toBe(202);
  expect(response.body.accepted).toBe(positions.length);
}

async function waitForHistoryCount(vehicle: RegisteredVehicle, count: number): Promise<void> {
  const token = tracking.tokenForFleets('alpha');
  await eventually(async () => {
    const page = await tracking.api.history(token, vehicle.vehicleId, { from: iso(Date.now() - hour), to: iso(Date.now()) });
    expect(page.status).toBe(200);
    expect(page.body.items).toHaveLength(count);
  });
}

describe('GET /metrics', () => {
  it('exposes every labelled series of each role at zero before any traffic', async () => {
    const [api, worker, gateway] = await Promise.all([apiMetrics(), workerMetrics(), gatewayMetrics()]);

    for (const status of ['accepted', 'duplicate', 'rejected']) {
      expect(api.value('tracking_positions_received_total', { status })).toBe(0);
    }
    for (const reason of rejectionReasons) {
      expect(api.value('tracking_positions_rejected_total', { reason })).toBe(0);
    }
    expect(api.value('tracking_ingest_request_duration_seconds_count')).toBe(0);
    for (const group of ['history', 'realtime']) {
      expect(api.value('tracking_queue_pending_messages', { group })).toBe(0);
    }
    expect(worker.value('tracking_db_batch_size_count')).toBe(0);
    expect(worker.value('tracking_db_write_duration_seconds_count')).toBe(0);
    expect(worker.value('tracking_dead_letter_total', { group: 'history' })).toBe(0);
    expect(gateway.value('tracking_ws_connections_active')).toBe(0);
    for (const type of messageTypes) {
      expect(gateway.value('tracking_ws_messages_sent_total', { type })).toBe(0);
    }
    for (const reason of dropReasons) {
      expect(gateway.value('tracking_ws_messages_dropped_total', { reason })).toBe(0);
    }
    expect(gateway.value('tracking_ws_bytes_sent_total')).toBe(0);
    expect(gateway.value('tracking_e2e_latency_seconds_count')).toBe(0);
  });

  it('labels each sample with the role of the process', async () => {
    const [api, worker, gateway] = await Promise.all([apiMetrics(), workerMetrics(), gatewayMetrics()]);

    expect(api.matching('process_cpu_seconds_total').map((sample) => sample.labels.role)).toEqual(['api']);
    expect(worker.matching('process_cpu_seconds_total').map((sample) => sample.labels.role)).toEqual(['worker']);
    expect(gateway.matching('process_cpu_seconds_total').map((sample) => sample.labels.role)).toEqual(['gateway']);
  });
});

describe('api metrics', () => {
  it('counts accepted, duplicate and rejected positions and the reason of each rejection', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const positions = track(3);
    const before = await apiMetrics();

    await ingest(vehicle, positions);
    const mixed = await tracking.api.postPositions(vehicle.deviceToken, {
      vehicleId: vehicle.vehicleId,
      positions: [nth(positions, 0), position({ lat: 91 }), position({ recordedAt: iso(Date.now() + 10 * minute) })],
    });
    expect(mixed.body).toMatchObject({ accepted: 0, duplicates: 1 });

    const after = await apiMetrics();
    expect(after.increaseSince(before, 'tracking_positions_received_total', { status: 'accepted' })).toBe(3);
    expect(after.increaseSince(before, 'tracking_positions_received_total', { status: 'duplicate' })).toBe(1);
    expect(after.increaseSince(before, 'tracking_positions_received_total', { status: 'rejected' })).toBe(2);
    expect(after.increaseSince(before, 'tracking_positions_rejected_total', { reason: 'lat_out_of_range' })).toBe(1);
    expect(after.increaseSince(before, 'tracking_positions_rejected_total', { reason: 'recorded_at_in_future' })).toBe(1);
    expect(after.increaseSince(before, 'tracking_ingest_request_duration_seconds_count', { code: '202' })).toBe(2);
  });

  it('times every ingest request by status code, including the ones refused before the controller, and nothing else', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const before = await apiMetrics();

    expect((await tracking.api.postPositions(undefined, { vehicleId: vehicle.vehicleId, positions: [position()] })).status).toBe(401);
    expect((await tracking.api.postPositions(vehicle.deviceToken, { vehicleId: vehicle.vehicleId, positions: [] })).status).toBe(400);
    expect(
      (await tracking.api.postPositions(vehicle.deviceToken, undefined, { rawBody: 'hello', contentType: 'text/plain' })).status,
    ).toBe(415);
    expect((await tracking.api.lastPosition(tracking.tokenForFleets('alpha'), vehicle.vehicleId)).status).toBe(404);

    const after = await apiMetrics();
    expect(after.increaseSince(before, 'tracking_ingest_request_duration_seconds_count', { code: '401' })).toBe(1);
    expect(after.increaseSince(before, 'tracking_ingest_request_duration_seconds_count', { code: '400' })).toBe(1);
    expect(after.increaseSince(before, 'tracking_ingest_request_duration_seconds_count', { code: '415' })).toBe(1);
    expect(after.increaseSince(before, 'tracking_ingest_request_duration_seconds_count')).toBe(3);
    expect(after.increaseSince(before, 'tracking_ingest_request_duration_seconds_sum')).toBeGreaterThan(0);
  });

  it('reports what each consumer group still has to confirm, and only history grows while Postgres is down', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const positions = track(20, { stepMs: second });
    try {
      await tracking.infrastructure.setAvailable('postgres', false);
      await ingest(vehicle, positions);

      await eventually(async () => {
        const metrics = await apiMetrics();
        expect(metrics.value('tracking_queue_pending_messages', { group: 'history' })).toBeGreaterThanOrEqual(positions.length);
        expect(metrics.value('tracking_queue_pending_messages', { group: 'realtime' })).toBe(0);
      });
    } finally {
      await tracking.infrastructure.clearFaults();
    }

    await waitForHistoryCount(vehicle, positions.length);
    await eventually(async () => {
      expect((await apiMetrics()).value('tracking_queue_pending_messages', { group: 'history' })).toBe(0);
    });
  });
});

describe('worker metrics', () => {
  it('records the size and the duration of each batch written to Postgres', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const positions = track(7, { stepMs: second });
    const before = await workerMetrics();

    await ingest(vehicle, positions);
    await waitForHistoryCount(vehicle, positions.length);

    await eventually(async () => {
      const after = await workerMetrics();
      expect(after.increaseSince(before, 'tracking_db_batch_size_sum')).toBeGreaterThanOrEqual(positions.length);
      expect(after.increaseSince(before, 'tracking_db_batch_size_count')).toBeGreaterThanOrEqual(1);
      expect(after.increaseSince(before, 'tracking_db_write_duration_seconds_count', { outcome: 'ok' })).toBe(
        after.increaseSince(before, 'tracking_db_batch_size_count'),
      );
    });
  });
});

describe('gateway metrics', () => {
  it('counts the open connection, each message by type, the bytes sent and the end-to-end latency of each position', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const before = await gatewayMetrics();
    const monitor = await tracking.connectMonitor(tracking.tokenForFleets('alpha'));
    monitor.subscribe([tracking.fleetId('alpha')]);
    await monitor.waitFor('snapshot');
    const sent = position({ recordedAt: iso(Date.now() - 2 * second) });

    await ingest(vehicle, [sent]);
    await monitor.waitFor('position', (message) => message.vehicleId === vehicle.vehicleId);

    const after = await gatewayMetrics();
    expect(after.value('tracking_ws_connections_active')).toBe(1);
    expect(after.increaseSince(before, 'tracking_ws_messages_sent_total', { type: 'snapshot' })).toBe(1);
    expect(after.increaseSince(before, 'tracking_ws_messages_sent_total', { type: 'position' })).toBe(1);
    expect(after.increaseSince(before, 'tracking_ws_bytes_sent_total')).toBeGreaterThan(0);
    expect(after.increaseSince(before, 'tracking_e2e_latency_seconds_count')).toBe(1);
    const latency = after.increaseSince(before, 'tracking_e2e_latency_seconds_sum');
    expect(latency).toBeGreaterThanOrEqual(2);
    expect(latency).toBeLessThan(10);

    await monitor.close();
    await eventually(async () => {
      expect((await gatewayMetrics()).value('tracking_ws_connections_active')).toBe(0);
    });
  });

  it('does not measure the latency of positions of a fleet that nobody follows', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const before = await gatewayMetrics();

    await ingest(vehicle, [position()]);
    await waitForHistoryCount(vehicle, 1);

    const after = await gatewayMetrics();
    expect(after.increaseSince(before, 'tracking_e2e_latency_seconds_count')).toBe(0);
  });
});
