import { describe, expect, it } from 'vitest';
import type { TrackingApi } from './support/http-client.js';
import { anyString } from './support/matchers.js';
import { iso, position, second } from './support/positions.js';
import { scrapeMetrics } from './support/prometheus.js';
import { useTrackingSystem } from './support/tracking-system.js';

const tracking = useTrackingSystem({
  name: 'frameworks',
  fleets: { alpha: 30 },
  gateways: 0,
  extraApis: {
    'nest-fastify-tsc': 'dist-experiments/src/main.js',
    fastify: 'dist-experiments/experiments/e07/fastify-main.js',
    'nest-express': 'dist-experiments/experiments/e07/nest-express-main.js',
  },
});

const arms: [string, () => TrackingApi, () => string][] = [
  ['nest-fastify', () => tracking.api, () => tracking.apiProcess.baseUrl],
  ['nest-fastify-tsc', () => tracking.extraApi('nest-fastify-tsc'), () => tracking.extraApiProcess('nest-fastify-tsc').baseUrl],
  ['fastify', () => tracking.extraApi('fastify'), () => tracking.extraApiProcess('fastify').baseUrl],
  ['nest-express', () => tracking.extraApi('nest-express'), () => tracking.extraApiProcess('nest-express').baseUrl],
];

describe.each(arms)('E07 ingest route on %s', (_arm, api, baseUrl) => {
  it('accepts a batch with 202 and answers a resend as duplicate', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const sent = position({ recordedAt: iso(Date.now() - second) });

    const first = await api().postPositions(vehicle.deviceToken, { vehicleId: vehicle.vehicleId, positions: [sent] });
    const again = await api().postPositions(vehicle.deviceToken, { vehicleId: vehicle.vehicleId, positions: [sent] });

    expect([first.status, first.body]).toEqual([202, { accepted: 1, duplicates: 0, rejected: [] }]);
    expect([again.status, again.body]).toEqual([202, { accepted: 0, duplicates: 1, rejected: [] }]);
  });

  it('answers the same errors as the production api', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const other = tracking.takeVehicle('alpha');
    const valid = { vehicleId: vehicle.vehicleId, positions: [position({ recordedAt: iso(Date.now() - second) })] };

    const missingToken = await api().postPositions(undefined, valid);
    const otherVehicle = await api().postPositions(other.deviceToken, valid);
    const missingPositions = await api().postPositions(vehicle.deviceToken, { vehicleId: vehicle.vehicleId });
    const brokenJson = await api().postPositions(vehicle.deviceToken, undefined, { rawBody: '{"vehicleId": "x", "positions": [' });
    const plainText = await api().postPositions(vehicle.deviceToken, undefined, { rawBody: 'vehicleId=x', contentType: 'text/plain' });
    const tooLarge = await api().postPositions(vehicle.deviceToken, undefined, { rawBody: `{"pad":"${'x'.repeat(70_000)}"}` });

    expect([missingToken.status, missingToken.body]).toEqual([401, { error: { code: 'unauthorized', message: anyString() } }]);
    expect([otherVehicle.status, otherVehicle.body]).toEqual([403, { error: { code: 'vehicle_forbidden', message: anyString() } }]);
    expect([missingPositions.status, missingPositions.body]).toEqual([
      400,
      { error: { code: 'invalid_body', message: 'O corpo da requisição é inválido: o corpo precisa ter a propriedade positions.' } },
    ]);
    expect([brokenJson.status, brokenJson.body]).toEqual([400, { error: { code: 'invalid_body', message: anyString() } }]);
    expect([plainText.status, plainText.body]).toEqual([415, { error: { code: 'unsupported_media_type', message: anyString() } }]);
    expect([tooLarge.status, tooLarge.body]).toEqual([413, { error: { code: 'payload_too_large', message: anyString() } }]);
  });

  it('times every ingest request in the same metric', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const before = await scrapeMetrics(baseUrl());

    await api().postPositions(vehicle.deviceToken, { vehicleId: vehicle.vehicleId, positions: [position({ recordedAt: iso(Date.now() - second) })] });
    await api().postPositions(undefined, { vehicleId: vehicle.vehicleId, positions: [] });

    const after = await scrapeMetrics(baseUrl());
    expect(after.increaseSince(before, 'tracking_ingest_request_duration_seconds_count', { code: '202' })).toBe(1);
    expect(after.increaseSince(before, 'tracking_ingest_request_duration_seconds_count', { code: '401' })).toBe(1);
  });

  it('exposes the process metrics the experiment reads, labelled with the api role', async () => {
    const metrics = await scrapeMetrics(baseUrl());

    for (const name of ['process_cpu_seconds_total', 'process_start_time_seconds', 'nodejs_eventloop_lag_p99_seconds', 'process_resident_memory_bytes']) {
      expect(metrics.value(name, { role: 'api' }), name).toBeGreaterThan(0);
    }
  });
});
