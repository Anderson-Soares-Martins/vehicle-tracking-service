import http from 'k6/http';
import { sleep } from 'k6';
import exec from 'k6/execution';
import { apiUrl, batchBody, deviceAt } from './lib/fleet.js';
import { postBatch } from './lib/ingest.js';
import { createBreakpointGuard } from './lib/breakpoint-guard.js';
import { announceSegments } from './lib/segments.js';

const vehicles = Number(__ENV.VEHICLES_TOTAL ?? '10000');
const startRate = Number(__ENV.START_RATE ?? '5000');
const endRate = Number(__ENV.END_RATE ?? '50000');
const rampSeconds = Math.round(Number(__ENV.RAMP_MINUTES ?? '15') * 60);
const abortQueue = Number(__ENV.ABORT_QUEUE ?? '1000000');
const guardEverySeconds = 5;

export const options = {
  scenarios: {
    ramp: {
      executor: 'ramping-arrival-rate',
      exec: 'sendPosition',
      startRate,
      timeUnit: '1s',
      stages: [{ target: endRate, duration: `${rampSeconds}s` }],
      preAllocatedVUs: Number(__ENV.PREALLOCATED_VUS ?? '600'),
      maxVUs: Number(__ENV.MAX_VUS ?? '3000'),
      gracefulStop: '10s',
    },
    guard: {
      executor: 'constant-vus',
      exec: 'guard',
      vus: 1,
      duration: `${rampSeconds}s`,
      gracefulStop: '0s',
    },
  },
  thresholds: {
    'http_req_failed{name:POST /v1/positions}': [{ threshold: 'rate<0.1', abortOnFail: true, delayAbortEval: '30s' }],
    'http_req_duration{name:POST /v1/positions}': ['p(95)<50', 'p(99)<150'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
};

export function setup() {
  announceSegments([{ name: 'ramp', from: 0, to: rampSeconds, startRate, endRate }]);
}

export function sendPosition() {
  const index = exec.scenario.iterationInTest % vehicles;
  const device = deviceAt(index, vehicles);
  postBatch(device, batchBody(device, index, Date.now(), 1, 0), 1);
}

function sampleValue(text, pattern) {
  const match = pattern.exec(text);
  return match ? Number(match[1]) : undefined;
}

const historyPattern = /^tracking_queue_pending_messages\{[^}]*group="history"[^}]*\} (\S+)$/m;
const acceptedCountPattern = /^tracking_ingest_request_duration_seconds_count\{[^}]*code="202"[^}]*\} (\S+)$/m;
const under150Pattern = /^tracking_ingest_request_duration_seconds_bucket\{le="0\.15",[^}]*code="202"[^}]*\} (\S+)$/m;

const evaluate = createBreakpointGuard({ startRate, endRate, rampSeconds, abortQueue, everySeconds: guardEverySeconds });

const metricsUrls = (__ENV.API_METRICS_URLS ?? `${apiUrl}/metrics`).split(',');

function sumOver(bodies, pattern) {
  let total = 0;
  for (const body of bodies) {
    const value = sampleValue(body, pattern);
    if (value === undefined) {
      return undefined;
    }
    total += value;
  }
  return total;
}

export function guard() {
  const responses = metricsUrls.map((url) => http.get(url, { tags: { name: 'GET /metrics' }, responseType: 'text' }));
  if (responses.every((response) => response.status === 200)) {
    const bodies = responses.map((response) => response.body);
    const reason = evaluate({
      elapsedSeconds: (Date.now() - exec.scenario.startTime) / 1000,
      history: Math.max(...bodies.map((body) => sampleValue(body, historyPattern) ?? 0)),
      acceptedTotal: sumOver(bodies, acceptedCountPattern),
      under150Total: sumOver(bodies, under150Pattern),
    });
    if (reason) {
      exec.test.abort(reason);
    }
  }
  sleep(guardEverySeconds);
}
