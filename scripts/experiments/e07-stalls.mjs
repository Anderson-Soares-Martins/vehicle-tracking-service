import process from 'node:process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { URL, URLSearchParams } from 'node:url';
import { readRuns } from '../lib/experiment-runs.mjs';

const { fetch } = globalThis;

const prometheusUrl = process.env.PROMETHEUS_URL ?? 'http://127.0.0.1:9090';
const output = 'docs/experiments/raw/E07/event-loop-peaks.json';
const directories = process.argv.slice(2);

async function instant(query, at) {
  const url = new URL('/api/v1/query', prometheusUrl);
  url.search = new URLSearchParams({ query, time: String(Date.parse(at) / 1000) }).toString();
  const body = await (await fetch(url)).json();
  if (body.status !== 'success') {
    throw new Error(`${query}: ${String(body.error)}`);
  }
  return body.data.result.length === 0 ? null : Number(body.data.result[0].value[1]);
}

async function range(query, from, to) {
  const url = new URL('/api/v1/query_range', prometheusUrl);
  url.search = new URLSearchParams({ query, start: from, end: to, step: '5s' }).toString();
  const body = await (await fetch(url)).json();
  if (body.status !== 'success') {
    throw new Error(`${query}: ${String(body.error)}`);
  }
  return body.data.result;
}

function peakOf(series) {
  const points = series.flatMap((entry) => entry.values);
  if (points.length === 0) {
    return null;
  }
  const [time, value] = points.reduce((best, point) => (Number(point[1]) > Number(best[1]) ? point : best));
  return { ms: Math.round(1000 * Number(value)), at: new Date(time * 1000).toISOString() };
}

const peaks = existsSync(output) ? JSON.parse(readFileSync(output, 'utf8')) : {};
for (const directory of directories) {
  for (const run of readRuns(directory)) {
    const from = run.testStartedAt;
    const to = run.k6EndedAt;
    const lag = peakOf(await range('max(nodejs_eventloop_lag_max_seconds{role="api"})', from, to));
    const gc = peakOf(await range('max(increase(nodejs_gc_duration_seconds_sum{role="api"}[10s]))', from, to));
    const seconds = Math.ceil((Date.parse(to) - Date.parse(from)) / 1000);
    const gcPausesOver100ms = await instant(
      `sum(increase(nodejs_gc_duration_seconds_bucket{role="api",le="+Inf"}[${String(seconds)}s])) - sum(increase(nodejs_gc_duration_seconds_bucket{role="api",le="0.1"}[${String(seconds)}s]))`,
      to,
    );
    peaks[run.runId] = { label: run.label, from, to, eventLoopLagMax: lag, gcPer10sMax: gc, gcPausesOver100ms };
    process.stdout.write(`${run.label}: event loop ${String(lag?.ms)} ms at ${String(lag?.at)}, GC ${String(gc?.ms)} ms per 10 s, ${String(gcPausesOver100ms)} GC pauses over 100 ms\n`);
  }
}
writeFileSync(output, `${JSON.stringify(peaks, null, 2)}\n`);
