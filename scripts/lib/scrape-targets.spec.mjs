import { describe, expect, it } from 'vitest';

import { scrapeMismatchSpans, scrapeProblems } from './scrape-targets.mjs';

const roles = ['api', 'worker', 'gateway'];
const restartedAtSeconds = 1_000;

function sample(instance, role, startedAtSeconds) {
  return { metric: { instance, job: 'tracking', role }, value: [1_010, String(startedAtSeconds)] };
}

describe('scrapeProblems', () => {
  it('accepts targets that each answer with their own role and a process started after the restart', () => {
    const result = [sample('api:3000', 'api', 1_002), sample('worker:3000', 'worker', 1_003), sample('gateway:3000', 'gateway', 1_002)];

    expect(scrapeProblems(result, { roles, restartedAtSeconds })).toEqual([]);
  });

  it('flags a target that answers with the metrics of another role', () => {
    const result = [sample('api:3000', 'api', 1_002), sample('worker:3000', 'api', 1_002), sample('gateway:3000', 'gateway', 1_002)];

    expect(scrapeProblems(result, { roles, restartedAtSeconds })).toEqual(['worker:3000 answered with role api']);
  });

  it('flags a target that still shows the process from before the restart', () => {
    const result = [sample('api:3000', 'api', 900), sample('worker:3000', 'worker', 1_003), sample('gateway:3000', 'gateway', 1_002)];

    expect(scrapeProblems(result, { roles, restartedAtSeconds })).toEqual(['api:3000 still shows a process started before the restart']);
  });

  it('flags a role with no target scraped yet', () => {
    const result = [sample('api:3000', 'api', 1_002), sample('gateway:3000', 'gateway', 1_002)];

    expect(scrapeProblems(result, { roles, restartedAtSeconds })).toEqual(['worker: no target scraped']);
  });
});

describe('scrapeMismatchSpans', () => {
  it('returns each target that answered with another role and when it did', () => {
    const range = [
      { metric: { instance: 'api:3000', role: 'api' }, values: [[1_000, '1'], [1_015, '1'], [1_030, '1']] },
      { metric: { instance: 'worker:3000', role: 'worker' }, values: [[1_000, '1']] },
      { metric: { instance: 'worker:3000', role: 'api' }, values: [[1_015, '1'], [1_030, '1']] },
    ];

    expect(scrapeMismatchSpans(range)).toEqual([{ instance: 'worker:3000', role: 'api', from: new Date(1_015_000).toISOString(), to: new Date(1_030_000).toISOString() }]);
  });

  it('returns nothing when every target answered with its own role', () => {
    const range = [{ metric: { instance: 'gateway:3000', role: 'gateway' }, values: [[1_000, '1']] }];

    expect(scrapeMismatchSpans(range)).toEqual([]);
  });
});
