import exec from 'k6/execution';
import { batchBody, deviceAt } from './fleet.js';
import { postBatch } from './ingest.js';
import { stageDeviceIndex } from './stage-index.js';

export const deviceIntervalSeconds = Number(__ENV.INTERVAL_SECONDS ?? '5');

export function steadyScenario({ vehicles, seconds, startSeconds = 0, firstIndex = 0 }) {
  const rate = vehicles / deviceIntervalSeconds;
  return {
    executor: 'constant-arrival-rate',
    exec: 'sendSteadyPosition',
    rate,
    timeUnit: '1s',
    duration: `${seconds}s`,
    startTime: `${startSeconds}s`,
    preAllocatedVUs: Math.max(10, Math.ceil(rate / 10)),
    maxVUs: Math.max(50, Math.ceil(rate / 2)),
    gracefulStop: '10s',
    env: { VEHICLES: String(vehicles), FIRST_INDEX: String(firstIndex) },
  };
}

export function sendSteadyPosition() {
  const vehicles = Number(__ENV.VEHICLES);
  const index = stageDeviceIndex(exec.scenario.iterationInTest, vehicles, Number(__ENV.FIRST_INDEX ?? '0'));
  const device = deviceAt(index, vehicles);
  postBatch(device, batchBody(device, index, Date.now(), 1, 0), 1);
}
