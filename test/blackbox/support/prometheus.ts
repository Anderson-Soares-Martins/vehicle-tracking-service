export interface MetricSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

const samplePattern = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)/;
const labelPattern = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

function parseValue(text: string): number {
  if (text === '+Inf') {
    return Number.POSITIVE_INFINITY;
  }
  if (text === '-Inf') {
    return Number.NEGATIVE_INFINITY;
  }
  return Number(text);
}

export function parsePrometheusText(text: string): MetricSample[] {
  const samples: MetricSample[] = [];
  for (const line of text.split('\n')) {
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    const match = samplePattern.exec(line);
    if (match === null) {
      continue;
    }
    const [, name = '', labelText = '', valueText = ''] = match;
    const labels: Record<string, string> = {};
    for (const [, key = '', value = ''] of labelText.matchAll(labelPattern)) {
      labels[key] = value.replaceAll('\\"', '"').replaceAll('\\n', '\n').replaceAll('\\\\', '\\');
    }
    samples.push({ name, labels, value: parseValue(valueText) });
  }
  return samples;
}

export class MetricsSnapshot {
  constructor(readonly samples: MetricSample[]) {}

  matching(name: string, labels: Record<string, string> = {}): MetricSample[] {
    return this.samples.filter(
      (sample) => sample.name === name && Object.entries(labels).every(([key, value]) => sample.labels[key] === value),
    );
  }

  has(name: string, labels: Record<string, string> = {}): boolean {
    return this.matching(name, labels).length > 0;
  }

  value(name: string, labels: Record<string, string> = {}): number {
    const found = this.matching(name, labels);
    if (found.length === 0) {
      throw new Error(`no sample ${name}${JSON.stringify(labels)} in /metrics`);
    }
    return found.reduce((total, sample) => total + sample.value, 0);
  }

  increaseSince(earlier: MetricsSnapshot, name: string, labels: Record<string, string> = {}): number {
    return this.value(name, labels) - (earlier.has(name, labels) ? earlier.value(name, labels) : 0);
  }
}

export async function scrapeMetrics(baseUrl: string): Promise<MetricsSnapshot> {
  const response = await fetch(`${baseUrl}/metrics`, { signal: AbortSignal.timeout(5_000) });
  if (response.status !== 200) {
    throw new Error(`GET /metrics answered ${String(response.status)}`);
  }
  return new MetricsSnapshot(parsePrometheusText(await response.text()));
}
