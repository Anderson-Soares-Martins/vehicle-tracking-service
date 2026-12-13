import http from 'k6/http';
import exec from 'k6/execution';
import { Trend } from 'k6/metrics';
import { batchBody, deviceAt } from './lib/fleet.js';
import { ingestRequest, ingestThresholds, recordOutcome } from './lib/ingest.js';
import { waitForDrain } from './lib/queue.js';
import { announceSegments } from './lib/segments.js';

const vehicles = Number(__ENV.SPIKE_VEHICLES ?? '5000');
const positionsPerBatch = Number(__ENV.SPIKE_POSITIONS ?? '60');
const stepMs = Number(__ENV.SPIKE_STEP_MS ?? '5000');
const requestsPerVu = Number(__ENV.SPIKE_REQUESTS_PER_VU ?? '20');
const drainTimeoutSeconds = Number(__ENV.DRAIN_TIMEOUT_SECONDS ?? '600');

const burstSeconds = new Trend('spike_burst_seconds');
const drainSeconds = new Trend('spike_drain_seconds');
const historyPeak = new Trend('spike_history_queue_peak');

export const options = {
  scenarios: {
    spike: {
      executor: 'per-vu-iterations',
      exec: 'burst',
      vus: Math.ceil(vehicles / requestsPerVu),
      iterations: 1,
      maxDuration: '5m',
    },
  },
  batch: requestsPerVu,
  batchPerHost: requestsPerVu,
  teardownTimeout: `${drainTimeoutSeconds + 60}s`,
  thresholds: Object.assign({}, ingestThresholds, {
    'http_req_duration{name:POST /v1/positions}': ['p(95)<50', 'p(99)<150'],
  }),
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
};

export function setup() {
  announceSegments([{ name: 'spike', from: 0, to: null }]);
  return { startedAt: Date.now() };
}

export function burst() {
  const first = (exec.vu.idInTest - 1) * requestsPerVu;
  const newestAt = Date.now();
  const requests = [];
  const counts = [];
  for (let offset = 0; offset < requestsPerVu && first + offset < vehicles; offset += 1) {
    const index = first + offset;
    const device = deviceAt(index, vehicles);
    const request = ingestRequest(device, batchBody(device, index, newestAt, positionsPerBatch, stepMs));
    requests.push([request.method, request.url, request.body, request.params]);
    counts.push(positionsPerBatch);
  }
  const responses = http.batch(requests);
  responses.forEach((response, position) => recordOutcome(response, counts[position]));
}

export function teardown(data) {
  const burstEndedAt = Date.now();
  burstSeconds.add((burstEndedAt - data.startedAt) / 1000);
  const drain = waitForDrain(drainTimeoutSeconds);
  drainSeconds.add((burstEndedAt - data.startedAt) / 1000 + drain.seconds, { drained: String(drain.drained) });
  historyPeak.add(drain.peak);
}
