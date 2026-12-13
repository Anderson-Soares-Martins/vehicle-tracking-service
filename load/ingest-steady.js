import { ingestThresholds } from './lib/ingest.js';
import { announceSegments } from './lib/segments.js';
import { stageFirstIndexes } from './lib/stage-index.js';
import { sendSteadyPosition, steadyScenario } from './lib/steady.js';

const vehicleStages = (__ENV.VEHICLE_STAGES ?? '1000,5000,10000').split(',').map(Number);
const stageSeconds = Math.round(Number(__ENV.STAGE_MINUTES ?? '10') * 60);
const stageWarmupSeconds = Math.min(30, Math.floor(stageSeconds / 4));
const firstIndexes = stageFirstIndexes(vehicleStages);

function stageName(vehicles) {
  return `steady_${vehicles}`;
}

function stageThresholds(vehicles) {
  const scenario = stageName(vehicles);
  return {
    [`http_req_duration{scenario:${scenario}}`]: ['p(95)<50', 'p(99)<150'],
    [`dropped_iterations{scenario:${scenario}}`]: ['count==0'],
  };
}

export const options = {
  scenarios: Object.fromEntries(
    vehicleStages.map((vehicles, index) => [stageName(vehicles), steadyScenario({ vehicles, seconds: stageSeconds, startSeconds: index * stageSeconds, firstIndex: firstIndexes[index] })]),
  ),
  thresholds: Object.assign({}, ingestThresholds, ...vehicleStages.map(stageThresholds)),
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
};

export { sendSteadyPosition };

export function setup() {
  announceSegments(
    vehicleStages.map((vehicles, index) => ({
      name: stageName(vehicles),
      from: index * stageSeconds + stageWarmupSeconds,
      to: (index + 1) * stageSeconds,
    })),
  );
}
