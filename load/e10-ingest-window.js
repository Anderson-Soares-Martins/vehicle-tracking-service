import { ingestThresholds } from './lib/ingest.js';
import { announceSegments } from './lib/segments.js';
import { deviceIntervalSeconds, sendSteadyPosition, steadyScenario } from './lib/steady.js';

const vehicles = Number(__ENV.VEHICLES ?? '10000');
const leadSeconds = Number(__ENV.LEAD_SECONDS ?? '70');
const windowSeconds = Number(__ENV.WINDOW_SECONDS ?? '110');
const tailSeconds = Number(__ENV.TAIL_SECONDS ?? '20');
const rate = vehicles / deviceIntervalSeconds;

const segments = [
  { name: 'ingest_lead', from: 0, to: leadSeconds },
  { name: 'ingest_window', from: leadSeconds, to: leadSeconds + windowSeconds },
  { name: 'ingest_tail', from: leadSeconds + windowSeconds, to: leadSeconds + windowSeconds + tailSeconds },
];

function segmentThresholds(name) {
  return {
    [`http_req_duration{scenario:${name}}`]: ['p(95)<50', 'p(99)<150'],
    [`http_req_failed{scenario:${name}}`]: ['rate==0'],
    [`dropped_iterations{scenario:${name}}`]: ['count==0'],
    [`iterations{scenario:${name}}`]: ['count>0'],
  };
}

export const options = {
  scenarios: Object.fromEntries(
    segments.map(({ name, from, to }) => [name, steadyScenario({ vehicles, seconds: to - from, startSeconds: from, firstIndex: Math.round(rate * from) % vehicles })]),
  ),
  thresholds: Object.assign({}, ingestThresholds, ...segments.map(({ name }) => segmentThresholds(name))),
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
};

export { sendSteadyPosition };

export function setup() {
  announceSegments(segments);
}
