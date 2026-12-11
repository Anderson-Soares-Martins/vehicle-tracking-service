import { describe, expect, it } from 'vitest';
import { percentile, SimulatorStats } from './stats.ts';

describe('percentile', () => {
  it('uses the nearest rank', () => {
    const values = Array.from({ length: 100 }, (_, index) => index + 1);

    expect(percentile(values, 0.5)).toBe(50);
    expect(percentile(values, 0.95)).toBe(95);
    expect(percentile(values, 0.99)).toBe(99);
    expect(percentile([], 0.5)).toBeUndefined();
  });
});

describe('SimulatorStats', () => {
  it('adds up what the API answered, by outcome and by reason', () => {
    const stats = new SimulatorStats(0);
    stats.requestSent(3);
    stats.ingested({ accepted: 1, duplicates: 1, rejected: [{ reason: 'recorded_at_in_future' }] });
    stats.requestSent(1);
    stats.httpError(503);

    expect(stats.totals(2)).toEqual({
      requests: 2,
      positionsSent: 4,
      accepted: 1,
      duplicates: 1,
      rejected: { recorded_at_in_future: 1 },
      httpErrors: { '503': 1 },
      networkErrors: 0,
      deferredBatches: 0,
      discardedByDevices: 2,
    });
  });
});
