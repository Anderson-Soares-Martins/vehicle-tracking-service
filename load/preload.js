import exec from 'k6/execution';
import { deviceAt, positionAt } from './lib/fleet.js';
import { ingestThresholds, postBatch } from './lib/ingest.js';

const vehicles = Number(__ENV.PRELOAD_VEHICLES ?? '10000');
const positions = Number(__ENV.PRELOAD_POSITIONS ?? '1000000');
const stepMs = Number(__ENV.PRELOAD_STEP_MS ?? '5000');
const rounds = Math.ceil(positions / vehicles);

export const options = {
  scenarios: {
    preload: {
      executor: 'shared-iterations',
      exec: 'send',
      vus: Number(__ENV.PRELOAD_VUS ?? '200'),
      iterations: positions,
      maxDuration: '30m',
    },
  },
  thresholds: ingestThresholds,
  summaryTrendStats: ['avg', 'min', 'med', 'p(95)', 'p(99)', 'max', 'count'],
};

export function setup() {
  return { oldestAtMs: Date.now() - rounds * stepMs };
}

export function send(data) {
  const iteration = exec.scenario.iterationInTest;
  const index = iteration % vehicles;
  const round = Math.floor(iteration / vehicles);
  const device = deviceAt(index, vehicles);
  const position = positionAt(device, index, data.oldestAtMs + round * stepMs);
  postBatch(device, JSON.stringify({ vehicleId: device.vehicleId, positions: [position] }), 1);
}
