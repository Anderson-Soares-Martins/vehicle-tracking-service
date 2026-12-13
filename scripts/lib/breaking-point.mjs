const warmupPoints = 4;
const p99LimitMs = 150;
const failedShareLimit = 0.01;
const acceptedShareFloor = 0.95;
const queueLimit = 10_000;
const queueGrowthPoints = 4;
const firstPointAfterSeconds = 30;

export function round(value, decimals) {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return null;
  }
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function seriesAt(series, key) {
  return new Map((series.values[key] ?? []).map(([t, value]) => [t, value]));
}

function valuesAt(series, t) {
  return Object.fromEntries(Object.entries(series.values).map(([key, points]) => [key, round(points.find(([time]) => time === t)?.[1] ?? null, 2)]));
}

function rampOffered(ramp, lagSeconds) {
  return (t) => {
    const progress = Math.min(1, Math.max(0, (t - lagSeconds - ramp.t0) / ramp.seconds));
    return ramp.startRate + (ramp.endRate - ramp.startRate) * progress;
  };
}

export function findBreakingPoint(series, ramp) {
  const offeredAt = rampOffered(ramp, series.stepSeconds);
  const completed = seriesAt(series, 'completedRequestsPerSecond');
  const offered = new Map([...completed.keys()].filter((t) => t >= ramp.t0 + firstPointAfterSeconds && t <= ramp.t0 + ramp.seconds).map((t) => [t, offeredAt(t)]));
  const accepted = seriesAt(series, 'acceptedPerSecond');
  const p99 = seriesAt(series, 'ingestP99Ms');
  const non202 = seriesAt(series, 'non202PerSecond');
  const dropped = seriesAt(series, 'k6DroppedPerSecond');
  const pending = seriesAt(series, 'historyPending');
  const times = [...offered.keys()].sort((left, right) => left - right).filter((t) => (offered.get(t) ?? 0) > 0);
  const reasonsAt = (index) => {
    const t = times[index];
    const reasons = [];
    const offeredRate = offered.get(t) ?? 0;
    if ((p99.get(t) ?? 0) > p99LimitMs) {
      reasons.push(`ingest p99 ${String(round(p99.get(t), 1))} ms > ${String(p99LimitMs)} ms`);
    }
    if ((non202.get(t) ?? 0) > offeredRate * failedShareLimit) {
      reasons.push(`non-202 ${String(round(non202.get(t), 1))}/s > 1% of offered`);
    }
    if ((dropped.get(t) ?? 0) > offeredRate * failedShareLimit) {
      reasons.push(`k6 dropped ${String(round(dropped.get(t), 1))} iterations/s > 1% of offered`);
    }
    const before = times[index - queueGrowthPoints];
    if (before !== undefined && (pending.get(t) ?? 0) > queueLimit && (pending.get(t) ?? 0) > (pending.get(before) ?? 0)) {
      reasons.push(`history queue grew to ${String(pending.get(t))} over the last minute`);
    }
    if (index >= warmupPoints && (accepted.get(t) ?? 0) < offeredRate * acceptedShareFloor) {
      reasons.push(`accepted ${String(round(accepted.get(t), 0))}/s < 95% of offered ${String(round(offeredRate, 0))}/s`);
    }
    return reasons;
  };
  let lastHealthy = null;
  for (const [index, t] of times.entries()) {
    const reasons = reasonsAt(index);
    const offeredRate = offered.get(t) ?? 0;
    if (reasons.length > 0 && index + 1 < times.length && reasonsAt(index + 1).length > 0) {
      return {
        at: new Date(t * 1000).toISOString(),
        offeredRequestsPerSecond: round(offeredRate, 0),
        acceptedPerSecond: round(accepted.get(t), 0),
        reasons,
        nextReasons: reasonsAt(index + 1),
        atBreak: valuesAt(series, t),
        lastHealthy,
      };
    }
    if (reasons.length === 0) {
      lastHealthy = { at: new Date(t * 1000).toISOString(), offeredRequestsPerSecond: round(offeredRate, 0), acceptedPerSecond: round(accepted.get(t), 0), ingestP99Ms: round(p99.get(t), 1) };
    }
  }
  return { at: null, reasons: ['did not break within the ramp'], lastHealthy };
}
