import { describe, expect, it } from 'vitest';
import { armOf, groupByArm, median, spread } from './experiment-runs.mjs';

describe('median', () => {
  it('takes the middle value of an odd list and the mean of the two middle values of an even list', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  it('ignores missing values and returns null for none', () => {
    expect(median([null, 5, undefined, 1, 3])).toBe(3);
    expect(median([null])).toBeNull();
  });
});

describe('spread', () => {
  it('divides the range of the values by their median', () => {
    expect(spread([90, 100, 120])).toBeCloseTo(0.3);
  });
  it('returns null when fewer than two values are present, since one run has no dispersion to show', () => {
    expect(spread([5])).toBeNull();
    expect(spread([null, 5])).toBeNull();
  });

  it('ignores missing values and returns null when there is no median to divide by', () => {
    expect(spread([null, 10, 20, 30])).toBeCloseTo(1);
    expect(spread([null])).toBeNull();
    expect(spread([0, 0, 0])).toBeNull();
  });
});

describe('groupByArm', () => {
  it('groups runs by label without the round suffix, keeping the order of first appearance', () => {
    const runs = [{ label: 'b-r1' }, { label: 'a-r1' }, { label: 'b-r2' }, { label: 'a-r12' }];

    expect(armOf('backlog4096-r4')).toBe('backlog4096');
    expect([...groupByArm(runs).entries()].map(([arm, list]) => [arm, list.map((run) => run.label)])).toEqual([
      ['b', ['b-r1', 'b-r2']],
      ['a', ['a-r1', 'a-r12']],
    ]);
  });
});
