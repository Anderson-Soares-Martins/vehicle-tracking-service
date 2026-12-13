const typePattern = /"type":"([a-z_]+)"/;
const fleetPattern = /"fleetId":"([^"]*)"/;

export function createLatencyHistogram(rangeMs) {
  const buckets = new Float64Array(rangeMs + 2);
  return {
    buckets,
    record(valueMs) {
      const rounded = Math.round(Math.max(0, valueMs));
      buckets[Math.min(rounded, rangeMs + 1)] += 1;
    },
    reset() {
      buckets.fill(0);
    },
  };
}

export function mergeHistograms(histograms) {
  const merged = new Float64Array(histograms[0].length);
  for (const histogram of histograms) {
    for (let index = 0; index < histogram.length; index += 1) {
      merged[index] += histogram[index];
    }
  }
  return merged;
}

export function summarizeHistogram(buckets) {
  const count = buckets.reduce((total, value) => total + value, 0);
  const overflow = buckets[buckets.length - 1];
  if (count === 0) {
    return { count: 0, p50: null, p95: null, p99: null, max: null, overflow };
  }
  const ranks = { p50: Math.ceil(count * 0.5), p95: Math.ceil(count * 0.95), p99: Math.ceil(count * 0.99) };
  const result = { count, p50: null, p95: null, p99: null, max: null, overflow };
  let cumulative = 0;
  for (let index = 0; index < buckets.length; index += 1) {
    if (buckets[index] === 0) {
      continue;
    }
    cumulative += buckets[index];
    for (const [name, rank] of Object.entries(ranks)) {
      if (result[name] === null && cumulative >= rank) {
        result[name] = index;
      }
    }
    result.max = index;
  }
  return result;
}

export function eventStreamSplitter() {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    const events = [];
    let comments = 0;
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const lines = buffer.slice(0, boundary).split('\n');
      buffer = buffer.slice(boundary + 2);
      const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart());
      if (data.length > 0) {
        events.push(data.join('\n'));
      } else if (lines.every((line) => line.startsWith(':'))) {
        comments += 1;
      }
      boundary = buffer.indexOf('\n\n');
    }
    return { events, comments };
  };
}

export function messageType(text) {
  return typePattern.exec(text)?.[1];
}

export function fleetOfMessage(text) {
  if (messageType(text) === 'snapshot') {
    return undefined;
  }
  return fleetPattern.exec(text)?.[1];
}

export function freshPositions(seen, vehicles) {
  const fresh = [];
  for (const vehicle of vehicles) {
    const recordedAtMs = Date.parse(vehicle.recordedAt);
    const previous = seen.get(vehicle.vehicleId);
    if (previous === undefined || recordedAtMs > previous) {
      seen.set(vehicle.vehicleId, recordedAtMs);
      fresh.push({ vehicleId: vehicle.vehicleId, recordedAtMs });
    }
  }
  return fresh;
}

export function gatewayFor(index, fleetCount, gateways) {
  return gateways[Math.floor(index / fleetCount) % gateways.length];
}
