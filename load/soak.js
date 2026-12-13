import { sleep } from 'k6';
import exec from 'k6/execution';
import { readAttendantTokens, syntheticFleetIds } from './lib/fleet.js';
import { ingestThresholds } from './lib/ingest.js';
import { monitorThresholds, watchFleet } from './lib/monitor.js';
import { announceSegments } from './lib/segments.js';
import { sendSteadyPosition, steadyScenario } from './lib/steady.js';

const vehicles = Number(__ENV.VEHICLES_TOTAL ?? '5000');
const monitors = Number(__ENV.MONITORS ?? '100');
const soakSeconds = Math.round(Number(__ENV.SOAK_MINUTES ?? '60') * 60);
const warmupSeconds = Math.round(Number(__ENV.WARMUP_MINUTES ?? '15') * 60);
const sessionSeconds = Number(__ENV.SESSION_SECONDS ?? '120');
const sampleEvery = Number(__ENV.E2E_SAMPLE_EVERY ?? '10');

const tokens = readAttendantTokens();

export const options = {
  scenarios: {
    ingest: steadyScenario({ vehicles, seconds: soakSeconds }),
    monitors: {
      executor: 'constant-vus',
      exec: 'monitor',
      vus: monitors,
      duration: `${soakSeconds}s`,
      gracefulStop: '15s',
    },
  },
  thresholds: Object.assign({}, ingestThresholds, monitorThresholds, {
    ws_e2e_latency: ['p(95)<1000'],
    'http_req_duration{scenario:ingest}': ['p(95)<50', 'p(99)<150'],
    'dropped_iterations{scenario:ingest}': ['count==0'],
  }),
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
};

export { sendSteadyPosition };

export function setup() {
  announceSegments([
    { name: 'warmup', from: 0, to: warmupSeconds },
    { name: 'steady', from: warmupSeconds, to: soakSeconds },
  ]);
}

export function monitor() {
  const fleetId = syntheticFleetIds[(exec.vu.idInTest - 1) % syntheticFleetIds.length];
  const endsAt = exec.scenario.startTime + soakSeconds * 1000;
  const warmupEndsAt = exec.scenario.startTime + warmupSeconds * 1000;
  const jitterMs = (exec.vu.iterationInScenario * 7919 + exec.vu.idInTest * 104729) % 30_000;
  const sessionMs = Math.min(sessionSeconds * 1000 - 15_000 + jitterMs, endsAt - Date.now() - 1000);
  if (sessionMs <= 0) {
    sleep((endsAt - Date.now()) / 1000 + 1);
    return;
  }
  watchFleet({
    token: tokens[fleetId],
    fleetId,
    sessionMs,
    sampleEvery,
    phaseOf: () => (Date.now() < warmupEndsAt ? 'warmup' : 'steady'),
  });
}
