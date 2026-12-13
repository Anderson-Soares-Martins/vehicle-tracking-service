import { describe, expect, it } from 'vitest';

import { createBreakpointGuard } from './breakpoint-guard.js';

const settings = { startRate: 5_000, endRate: 50_000, rampSeconds: 900, abortQueue: 1_000_000 };

function feed(guard, readings) {
  let reason = null;
  for (const reading of readings) {
    reason = guard({ history: 0, ...reading }) ?? reason;
    if (reason) {
      return reason;
    }
  }
  return reason;
}

function steadyReadings({ fromSeconds, toSeconds, acceptedRateAt, slowShareAt = () => 0, everySeconds = 5 }) {
  const readings = [];
  let acceptedTotal = 0;
  let under150Total = 0;
  for (let elapsedSeconds = fromSeconds; elapsedSeconds <= toSeconds; elapsedSeconds += everySeconds) {
    if (readings.length > 0) {
      const accepted = acceptedRateAt(elapsedSeconds) * everySeconds;
      acceptedTotal += accepted;
      under150Total += accepted * (1 - slowShareAt(elapsedSeconds));
    }
    readings.push({ elapsedSeconds, acceptedTotal, under150Total });
  }
  return readings;
}

const rampRate = (elapsedSeconds) => settings.startRate + ((settings.endRate - settings.startRate) * Math.min(elapsedSeconds, settings.rampSeconds)) / settings.rampSeconds;

describe('createBreakpointGuard', () => {
  it('lets the ramp run while the api accepts the ramp rate quickly', () => {
    const reason = feed(createBreakpointGuard(settings), steadyReadings({ fromSeconds: 0, toSeconds: 900, acceptedRateAt: (t) => rampRate(t - 2.5) }));

    expect(reason).toBeNull();
  });

  it('stops when the history queue passes the limit', () => {
    const guard = createBreakpointGuard(settings);

    expect(guard({ elapsedSeconds: 10, history: 1_000_001, acceptedTotal: 0, under150Total: 0 })).toBe('history queue at 1000001, above 1000000: the worker is not keeping up');
  });

  it('stops after three windows in a row with more than 1% of requests above 150 ms', () => {
    const slowFrom = 300;
    const reason = feed(
      createBreakpointGuard(settings),
      steadyReadings({ fromSeconds: 0, toSeconds: 900, acceptedRateAt: (t) => rampRate(t - 2.5), slowShareAt: (t) => (t > slowFrom ? 0.02 : 0) }),
    );

    expect(reason).toBe('more than 1% of ingest requests above 150 ms for 15 s');
  });

  it('stops after 30 s of accepting less than 90% of the ramp rate, whether the service or the generator falls behind', () => {
    const plateau = 20_000;
    const readings = steadyReadings({ fromSeconds: 0, toSeconds: 900, acceptedRateAt: (t) => Math.min(rampRate(t - 2.5), plateau) });
    const guard = createBreakpointGuard(settings);
    let stoppedAt = null;
    for (const reading of readings) {
      const reason = guard({ history: 0, ...reading });
      if (reason) {
        stoppedAt = { elapsedSeconds: reading.elapsedSeconds, reason };
        break;
      }
    }

    expect(stoppedAt?.reason).toMatch(/^accepted 20000\/s, below 90% of the ramp rate \d+\/s, for 30 s$/);
    const firstShortWindowEnd = readings.find((reading) => reading.elapsedSeconds > 0 && plateau < 0.9 * rampRate(reading.elapsedSeconds - 2.5))?.elapsedSeconds;
    expect(stoppedAt?.elapsedSeconds).toBe((firstShortWindowEnd ?? 0) + 25);
  });

  it('counts a window with no accepted request at all as falling behind', () => {
    const readings = [
      { elapsedSeconds: 60, acceptedTotal: 100_000, under150Total: 100_000 },
      ...Array.from({ length: 6 }, (_, index) => ({ elapsedSeconds: 65 + index * 5, acceptedTotal: 100_000, under150Total: 100_000 })),
    ];

    expect(feed(createBreakpointGuard(settings), readings)).toMatch(/^accepted 0\/s, below 90% of the ramp rate \d+\/s, for 30 s$/);
  });

  it('does not judge the accepted rate during the first 30 s', () => {
    const readings = Array.from({ length: 7 }, (_, index) => ({ elapsedSeconds: index * 5, acceptedTotal: 0, under150Total: 0 }));

    expect(feed(createBreakpointGuard(settings), readings)).toBeNull();
  });
});
