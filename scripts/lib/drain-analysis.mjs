export function crossingTime(series, target) {
  for (let index = 0; index < series.length; index += 1) {
    const current = series[index];
    if (current.value < target) {
      continue;
    }
    const previous = series[index - 1];
    if (!previous || current.value === previous.value) {
      return current.atMs;
    }
    return previous.atMs + ((target - previous.value) / (current.value - previous.value)) * (current.atMs - previous.atMs);
  }
  return null;
}

export function valueAt(series, atMs) {
  for (let index = 0; index < series.length; index += 1) {
    const current = series[index];
    if (current.atMs < atMs) {
      continue;
    }
    if (current.atMs === atMs) {
      return current.value;
    }
    const previous = series[index - 1];
    if (!previous) {
      return null;
    }
    return previous.value + ((atMs - previous.atMs) / (current.atMs - previous.atMs)) * (current.value - previous.value);
  }
  return null;
}

export function windowRates({ progress, total, from, to, cpu }) {
  const fromMs = crossingTime(progress, total * from);
  const toMs = crossingTime(progress, total * to);
  if (fromMs === null || toMs === null || toMs <= fromMs) {
    return null;
  }
  const rows = total * (to - from);
  const cpuSeconds = {};
  const cpuMsPerThousandRows = {};
  for (const [name, series] of Object.entries(cpu)) {
    const start = valueAt(series, fromMs);
    const end = valueAt(series, toMs);
    cpuSeconds[name] = start === null || end === null ? null : end - start;
    cpuMsPerThousandRows[name] = cpuSeconds[name] === null ? null : (cpuSeconds[name] * 1_000 * 1_000) / rows;
  }
  return { fromMs, toMs, rows, rowsPerSecond: rows / ((toMs - fromMs) / 1_000), cpuSeconds, cpuMsPerThousandRows };
}

export function drainFinished({ positions, pending, lag, killed, rowsWritten, rowsInTable }) {
  if (pending + lag !== 0) {
    return false;
  }
  return killed ? rowsInTable === positions : rowsWritten >= positions;
}
