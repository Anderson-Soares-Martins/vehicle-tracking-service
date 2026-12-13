import { describe, expect, it } from 'vitest';

import { scrapeMismatchSpans, scrapeProblems } from './scrape-targets.mjs';

const roles = ['api', 'worker', 'gateway'];
const restartedAtSeconds = 1_000;

function sample(service, address, role, startedAtSeconds) {
  return { metric: { instance: `${address}:3000`, job: 'tracking', service, role }, value: [1_010, String(startedAtSeconds)] };
}

const healthy = [sample('api', '10.0.0.2', 'api', 1_002), sample('worker', '10.0.0.3', 'worker', 1_003), sample('gateway', '10.0.0.4', 'gateway', 1_002)];

describe('scrapeProblems', () => {
  it('accepts targets that each answer with the role of their service and a process started after the restart', () => {
    expect(scrapeProblems(healthy, { roles, restartedAtSeconds })).toEqual([]);
  });

  it('flags a target that answers with the metrics of another role', () => {
    const result = [sample('api', '10.0.0.2', 'api', 1_002), sample('worker', '10.0.0.3', 'api', 1_002), sample('gateway', '10.0.0.4', 'gateway', 1_002)];

    expect(scrapeProblems(result, { roles, restartedAtSeconds })).toEqual(['worker 10.0.0.3:3000 answered with role api']);
  });

  it('flags a target that still shows the process from before the restart', () => {
    const result = [sample('api', '10.0.0.2', 'api', 900), sample('worker', '10.0.0.3', 'worker', 1_003), sample('gateway', '10.0.0.4', 'gateway', 1_002)];

    expect(scrapeProblems(result, { roles, restartedAtSeconds })).toEqual(['api 10.0.0.2:3000 still shows a process started before the restart']);
  });

  it('flags a role with no target scraped yet', () => {
    const result = [sample('api', '10.0.0.2', 'api', 1_002), sample('gateway', '10.0.0.4', 'gateway', 1_002)];

    expect(scrapeProblems(result, { roles, restartedAtSeconds })).toEqual(['worker: 0 of 1 targets scraped']);
  });

  it('expects one target per replica', () => {
    const result = [...healthy, sample('api', '10.0.0.5', 'api', 1_004)];

    expect(scrapeProblems(result, { roles, restartedAtSeconds, replicas: { api: 2 } })).toEqual([]);
    expect(scrapeProblems(healthy, { roles, restartedAtSeconds, replicas: { api: 2 } })).toEqual(['api: 1 of 2 targets scraped']);
  });

  it('flags a leftover target of a replica that no longer exists', () => {
    const result = [...healthy, sample('gateway', '10.0.0.6', 'gateway', 1_005)];

    expect(scrapeProblems(result, { roles, restartedAtSeconds })).toEqual(['gateway: 2 of 1 targets scraped']);
  });
});

describe('scrapeMismatchSpans', () => {
  it('returns each target that answered with another role and when it did', () => {
    const range = [
      { metric: { instance: '10.0.0.2:3000', service: 'api', role: 'api' }, values: [[1_000, '1'], [1_015, '1'], [1_030, '1']] },
      { metric: { instance: '10.0.0.3:3000', service: 'worker', role: 'worker' }, values: [[1_000, '1']] },
      { metric: { instance: '10.0.0.3:3000', service: 'worker', role: 'api' }, values: [[1_015, '1'], [1_030, '1']] },
    ];

    expect(scrapeMismatchSpans(range)).toEqual([
      { service: 'worker', instance: '10.0.0.3:3000', role: 'api', from: new Date(1_015_000).toISOString(), to: new Date(1_030_000).toISOString() },
    ]);
  });

  it('returns nothing when every target answered with its own role', () => {
    const range = [{ metric: { instance: '10.0.0.4:3000', service: 'gateway', role: 'gateway' }, values: [[1_000, '1']] }];

    expect(scrapeMismatchSpans(range)).toEqual([]);
  });
});
