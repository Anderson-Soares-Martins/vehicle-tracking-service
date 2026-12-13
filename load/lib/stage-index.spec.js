import { describe, expect, it } from 'vitest';

import { stageDeviceIndex, stageFirstIndexes } from './stage-index.js';

const stages = [1_000, 5_000, 10_000];
const intervalSeconds = 5;
const stageSeconds = 600;

describe('stageFirstIndexes', () => {
  it('starts each stage at the first vehicle the previous stage never used', () => {
    expect(stageFirstIndexes(stages)).toEqual([0, 1_000, 5_000]);
  });
});

describe('stageDeviceIndex', () => {
  it('walks every vehicle of the stage once per interval', () => {
    const vehicles = 5_000;
    const seen = new Set(Array.from({ length: vehicles }, (_, iteration) => stageDeviceIndex(iteration, vehicles, 1_000)));

    expect(seen.size).toBe(vehicles);
  });

  it('never sends the same vehicle from two stages around a stage change', () => {
    const firstIndexes = stageFirstIndexes(stages);
    for (let stage = 1; stage < stages.length; stage += 1) {
      const previousVehicles = stages[stage - 1];
      const previousIterations = (previousVehicles / intervalSeconds) * stageSeconds;
      const previousTail = [previousIterations - 1, previousIterations].map((iteration) => stageDeviceIndex(iteration, previousVehicles, firstIndexes[stage - 1]));
      const nextHead = Array.from({ length: 100 }, (_, iteration) => stageDeviceIndex(iteration, stages[stage], firstIndexes[stage]));

      expect(nextHead.filter((index) => previousTail.includes(index))).toEqual([]);
    }
  });
});
