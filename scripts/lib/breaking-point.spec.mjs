import { describe, expect, it } from 'vitest';

import { findBreakingPoint } from './breaking-point.mjs';

const t0 = 1_000;
const ramp = { t0, seconds: 900, startRate: 5_000, endRate: 50_000 };
const stepSeconds = 15;
const times = Array.from({ length: 61 }, (_, index) => t0 + index * stepSeconds);
const offeredAt = (t) => ramp.startRate + (ramp.endRate - ramp.startRate) * Math.min(1, Math.max(0, (t - stepSeconds - t0) / ramp.seconds));

function buildSeries(overrides = {}) {
  const healthy = {
    completedRequestsPerSecond: (t) => offeredAt(t),
    acceptedPerSecond: (t) => offeredAt(t),
    ingestP99Ms: () => 10,
    non202PerSecond: () => 0,
    k6DroppedPerSecond: () => 0,
    historyPending: () => 0,
  };
  const generators = { ...healthy, ...overrides };
  const values = Object.fromEntries(Object.entries(generators).map(([key, valueAt]) => [key, times.map((t) => [t, valueAt(t)])]));
  return { stepSeconds, from: t0, to: t0 + ramp.seconds, values };
}

const at = (t) => new Date(t * 1000).toISOString();
const between = (from, to, inside, outside) => (t) => (t >= from && t <= to ? inside(t) : outside(t));

describe('findBreakingPoint', () => {
  it('reports no break and the last healthy point when every point is healthy', () => {
    const result = findBreakingPoint(buildSeries(), ramp);

    expect(result.at).toBeNull();
    expect(result.reasons).toEqual(['did not break within the ramp']);
    expect(result.lastHealthy).toEqual({ at: at(1_900), offeredRequestsPerSecond: 49_250, acceptedPerSecond: 49_250, ingestP99Ms: 10 });
  });

  it('ignores a single bad point that the next point does not confirm', () => {
    const result = findBreakingPoint(buildSeries({ ingestP99Ms: (t) => (t === 1_150 ? 200 : 10) }), ramp);

    expect(result.at).toBeNull();
  });

  it('breaks at the first of two consecutive points with p99 above 150 ms, with the offered rate taken from the ramp', () => {
    const result = findBreakingPoint(buildSeries({ ingestP99Ms: (t) => (t >= 1_150 ? 200 : 10) }), ramp);

    expect(result.at).toBe(at(1_150));
    expect(result.offeredRequestsPerSecond).toBe(11_750);
    expect(result.reasons).toEqual(['ingest p99 200 ms > 150 ms']);
    expect(result.nextReasons).toEqual(['ingest p99 200 ms > 150 ms']);
    expect(result.atBreak.ingestP99Ms).toBe(200);
    expect(result.lastHealthy).toEqual({ at: at(1_135), offeredRequestsPerSecond: 11_000, acceptedPerSecond: 11_000, ingestP99Ms: 10 });
  });

  it('breaks when the api accepts less than 95% of the ramp rate even though completed requests flatten with it', () => {
    const plateau = (t) => Math.min(offeredAt(t), 20_000);
    const result = findBreakingPoint(buildSeries({ completedRequestsPerSecond: plateau, acceptedPerSecond: plateau }), ramp);

    expect(result.at).toBe(at(1_345));
    expect(result.offeredRequestsPerSecond).toBe(21_500);
    expect(result.acceptedPerSecond).toBe(20_000);
    expect(result.reasons).toEqual(['accepted 20000/s < 95% of offered 21500/s']);
  });

  it('does not count an accepted shortfall during the first four points of the ramp', () => {
    const result = findBreakingPoint(buildSeries({ acceptedPerSecond: between(1_030, 1_075, () => 0, offeredAt) }), ramp);

    expect(result.at).toBeNull();
  });

  it('counts a queue above 10,000 only while it keeps growing over the last minute', () => {
    const flat = findBreakingPoint(buildSeries({ historyPending: () => 20_000 }), ramp);
    const growing = findBreakingPoint(buildSeries({ historyPending: (t) => ((t - t0) / stepSeconds) * 1_000 }), ramp);

    expect(flat.at).toBeNull();
    expect(growing.at).toBe(at(1_165));
    expect(growing.reasons).toEqual(['history queue grew to 11000 over the last minute']);
  });

  it('breaks on refused responses or dropped iterations above 1% of the offered rate', () => {
    const refused = findBreakingPoint(buildSeries({ non202PerSecond: between(1_300, 1_315, (t) => offeredAt(t) * 0.02, () => 0) }), ramp);
    const dropped = findBreakingPoint(buildSeries({ k6DroppedPerSecond: between(1_300, 1_315, (t) => offeredAt(t) * 0.02, () => 0) }), ramp);

    expect(refused.at).toBe(at(1_300));
    expect(refused.reasons).toEqual(['non-202 385/s > 1% of offered']);
    expect(dropped.at).toBe(at(1_300));
    expect(dropped.reasons).toEqual(['k6 dropped 385 iterations/s > 1% of offered']);
  });
});
