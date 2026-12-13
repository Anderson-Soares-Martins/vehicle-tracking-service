import { sleep } from 'k6';
import exec from 'k6/execution';
import { readAttendantTokens, syntheticFleetIds } from './lib/fleet.js';
import { ingestThresholds } from './lib/ingest.js';
import { monitorThresholds, watchFleet } from './lib/monitor.js';
import { announceSegments } from './lib/segments.js';
import { sendSteadyPosition, steadyScenario } from './lib/steady.js';

const monitors = Number(__ENV.MONITORS ?? '500');
const vehicles = Number(__ENV.VEHICLES_TOTAL ?? '10000');
const rampSeconds = Number(__ENV.RAMP_SECONDS ?? '60');
const holdSeconds = Math.round(Number(__ENV.HOLD_MINUTES ?? '10') * 60);
const sampleEvery = Number(__ENV.E2E_SAMPLE_EVERY ?? '10');

const tokens = readAttendantTokens();

export const options = {
  scenarios: {
    ingest: steadyScenario({ vehicles, seconds: rampSeconds + holdSeconds }),
    monitors: {
      executor: 'per-vu-iterations',
      exec: 'monitor',
      vus: monitors,
      iterations: 1,
      maxDuration: `${rampSeconds + holdSeconds + 60}s`,
    },
  },
  thresholds: Object.assign({}, ingestThresholds, monitorThresholds, {
    'ws_e2e_latency{phase:hold}': ['p(95)<1000'],
    'http_req_duration{scenario:ingest}': ['p(95)<50', 'p(99)<150'],
    'dropped_iterations{scenario:ingest}': ['count==0'],
  }),
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
};

export { sendSteadyPosition };

export function setup() {
  announceSegments([{ name: 'hold', from: rampSeconds, to: rampSeconds + holdSeconds }]);
}

export function monitor() {
  const index = exec.scenario.iterationInTest;
  const fleetId = syntheticFleetIds[index % syntheticFleetIds.length];
  const holdStartsAt = exec.scenario.startTime + rampSeconds * 1000;
  const endsAt = holdStartsAt + holdSeconds * 1000;
  sleep((index / monitors) * rampSeconds);
  watchFleet({
    token: tokens[fleetId],
    fleetId,
    sessionMs: endsAt - Date.now(),
    sampleEvery,
    phaseOf: () => (Date.now() < holdStartsAt ? 'ramp' : 'hold'),
  });
}
