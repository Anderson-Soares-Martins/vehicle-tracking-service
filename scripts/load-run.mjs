import { spawn } from 'node:child_process';
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { parseArgs } from 'node:util';

import { findBreakingPoint, round } from './lib/breaking-point.mjs';
import { composeOverride, parseServiceEnv } from './lib/service-env.mjs';
import { parseReplicas, replicaOverride } from './lib/replicas.mjs';
import { scrapeMismatchSpans, scrapeProblems } from './lib/scrape-targets.mjs';
import { createStack, project, sh, tcpCounterNames, tryOrNull } from './lib/stack.mjs';

const { fetch } = globalThis;

const scenarios = ['ingest-steady', 'ingest-spike', 'ws-fanout', 'soak', 'breakpoint'];
const webSocketScenarios = new Set(['ws-fanout', 'soak']);
const projectContainerPrefix = `${project}-`;
const k6ContainerPrefix = 'vt-k6-';
const prometheusUrl = process.env.PROMETHEUS_URL ?? `http://127.0.0.1:${process.env.PROMETHEUS_PORT ?? '9090'}`;
const apiMetricsUrl = `http://127.0.0.1:${process.env.API_PORT ?? '3100'}/metrics`;
const workerMetricsUrl = `http://127.0.0.1:${process.env.WORKER_PORT ?? '3300'}/metrics`;
const statsEveryMs = 15_000;
const seriesStepSeconds = 15;
const floorWindowSeconds = 300;
const trackingRoles = ['api', 'worker', 'gateway'];
const restartAttempts = 3;
const scrapeCheckSeconds = 30;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    label: { type: 'string', default: 'run' },
    env: { type: 'string', multiple: true, default: [] },
    'service-env': { type: 'string', multiple: true, default: [] },
    'compose-file': { type: 'string', multiple: true, default: [] },
    replicas: { type: 'string', multiple: true, default: [] },
    'kill-worker-after': { type: 'string' },
    'restart-worker-after': { type: 'string' },
    'keep-state': { type: 'boolean', default: false },
    'results-dir': { type: 'string', default: 'docs/experiments/raw' },
  },
});

const scenario = positionals[0];
if (!scenarios.includes(scenario)) {
  process.stderr.write(
    `usage: npm run load -- <${scenarios.join('|')}> [--label r1] [--env KEY=VALUE] [--service-env service:KEY=VALUE] [--compose-file extra.yml] [--replicas api=2] [--kill-worker-after 120] [--restart-worker-after 120] [--keep-state] [--results-dir dir]\n`,
  );
  process.exit(2);
}

let serviceEnv;
let replicas;
try {
  serviceEnv = parseServiceEnv(values['service-env'], trackingRoles);
  replicas = parseReplicas(values.replicas, ['api', 'gateway']);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(2);
}
const composeFileArgs = ['-f', 'docker-compose.yml'];
const { compose, psql, tcpCounters, listenSockets, collectEnvironment } = createStack(composeFileArgs);

function log(message) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

async function readMetrics(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url} answered ${String(response.status)}`);
  }
  return response.text();
}

const replicasOf = (service) => replicas[service] ?? 1;
const metricsFromInside = "fetch('http://127.0.0.1:3000/metrics').then(async (response) => { if (!response.ok) process.exit(1); process.stdout.write(await response.text()); })";

async function replicaMetrics(service, url) {
  const count = replicasOf(service);
  if (count === 1) {
    return [await readMetrics(url)];
  }
  return Promise.all(Array.from({ length: count }, (_, index) => compose('exec', '-T', '--index', String(index + 1), service, 'node', '-e', metricsFromInside)));
}

async function replicaTcpCounters(service) {
  const counters = await Promise.all(Array.from({ length: replicasOf(service) }, (_, index) => tcpCounters(service, index + 1)));
  return Object.fromEntries(tcpCounterNames.map((name) => [name, counters.reduce((total, entry) => total + (entry[name] ?? 0), 0)]));
}

async function replicaAddresses(service) {
  const ids = (await compose('ps', '-q', service)).split('\n').filter(Boolean);
  const addresses = await Promise.all(ids.map((id) => sh('docker', ['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', id])));
  return addresses.map((text) => text.trim().split(/\s+/)[0]).sort();
}

function requestsByCode(text) {
  const totals = {};
  for (const [, code, value] of text.matchAll(/^tracking_ingest_request_duration_seconds_count\{[^}]*code="(\d+)"[^}]*\} (\S+)$/gm)) {
    totals[code] = (totals[code] ?? 0) + Number(value);
  }
  return totals;
}

function metricValue(text, name, labels = {}) {
  let total = 0;
  let found = false;
  for (const line of text.split('\n')) {
    if (!line.startsWith(`${name}{`) && !line.startsWith(`${name} `)) {
      continue;
    }
    if (Object.entries(labels).every(([key, value]) => line.includes(`${key}="${value}"`))) {
      total += Number(line.slice(line.lastIndexOf(' ') + 1));
      found = true;
    }
  }
  return found ? total : null;
}

async function queuePending() {
  const text = await compose('exec', '-T', '--index', '1', 'api', 'node', '-e', metricsFromInside);
  return {
    history: metricValue(text, 'tracking_queue_pending_messages', { group: 'history' }) ?? 0,
    realtime: metricValue(text, 'tracking_queue_pending_messages', { group: 'realtime' }) ?? 0,
  };
}

async function waitForDrain(timeoutSeconds) {
  const startedAt = Date.now();
  let emptyReadings = 0;
  let emptySince;
  while ((Date.now() - startedAt) / 1000 < timeoutSeconds) {
    const pending = await tryOrNull(queuePending);
    if (pending && pending.history + pending.realtime === 0) {
      emptySince = emptySince ?? Date.now();
      emptyReadings += 1;
      if (emptyReadings >= 4) {
        return { drained: true, seconds: (emptySince - startedAt) / 1000 };
      }
    } else {
      emptyReadings = 0;
      emptySince = undefined;
    }
    await delay(500);
  }
  return { drained: false, seconds: (Date.now() - startedAt) / 1000 };
}

async function waitForScrapeTargets(restartedAtSeconds) {
  const deadline = Date.now() + scrapeCheckSeconds * 1000;
  let problems = [];
  while (Date.now() < deadline) {
    problems = scrapeProblems(await promQuery('process_start_time_seconds{job="tracking"}', Date.now() / 1000), { roles: trackingRoles, restartedAtSeconds, replicas });
    if (problems.length === 0) {
      return problems;
    }
    await delay(2_000);
  }
  return problems;
}

async function restartServices() {
  for (let attempt = 1; attempt <= restartAttempts; attempt += 1) {
    const restartedAtSeconds = Math.floor(Date.now() / 1000) - 1;
    await compose('up', '-d', '--wait', '--no-deps', '--force-recreate', 'api', 'worker', 'gateway');
    const problems = await tryOrNull(() => waitForScrapeTargets(restartedAtSeconds));
    if (problems === null) {
      log('could not check the Prometheus targets after the restart; going on without the check');
      return [];
    }
    if (problems.length === 0) {
      return problems;
    }
    log(`Prometheus targets wrong after restart ${String(attempt)} of ${String(restartAttempts)}: ${problems.join('; ')}`);
    if (attempt === restartAttempts) {
      return problems;
    }
  }
  return [];
}

async function resetState() {
  await psql('truncate vehicle_positions');
  await compose('exec', '-T', 'redis', 'redis-cli', 'flushall');
  return restartServices();
}

async function snapshotCounters(sinceIso) {
  const api = (await replicaMetrics('api', apiMetricsUrl)).join('\n');
  const worker = await tryOrNull(() => readMetrics(workerMetricsUrl));
  const apiTcp = await tryOrNull(() => replicaTcpCounters('api'));
  const [rows, tableBytes, redisInfo] = await Promise.all([
    psql(`select count(*) from vehicle_positions where received_at >= '${sinceIso}'`),
    psql(`select pg_total_relation_size('vehicle_positions')`),
    compose('exec', '-T', 'redis', 'redis-cli', 'info', 'memory'),
  ]);
  return {
    apiAccepted: metricValue(api, 'tracking_positions_received_total', { status: 'accepted' }),
    apiDuplicate: metricValue(api, 'tracking_positions_received_total', { status: 'duplicate' }),
    apiRejected: metricValue(api, 'tracking_positions_received_total', { status: 'rejected' }),
    apiStartedAt: metricValue(api, 'process_start_time_seconds'),
    apiIngestRequestsByCode: requestsByCode(api),
    workerDeadLetters: worker ? metricValue(worker, 'tracking_dead_letter_total') : null,
    workerStartedAt: worker ? metricValue(worker, 'process_start_time_seconds') : null,
    rowsSinceStart: Number(rows),
    tableBytes: Number(tableBytes),
    redisUsedMemoryBytes: Number(/used_memory:(\d+)/.exec(redisInfo)?.[1] ?? Number.NaN),
    apiTcp,
  };
}

function parseBytes(text) {
  const match = /([\d.]+)\s*([KMGT]?i?B)/.exec(text);
  if (!match) {
    return null;
  }
  const units = { B: 1, kB: 1e3, KB: 1e3, KiB: 1024, MB: 1e6, MiB: 1024 ** 2, GB: 1e9, GiB: 1024 ** 3, TB: 1e12, TiB: 1024 ** 4 };
  return Math.round(Number(match[1]) * (units[match[2]] ?? 1));
}

function startStatsSampler(file) {
  let running = true;
  const loop = async () => {
    while (running) {
      const startedAt = Date.now();
      const output = await tryOrNull(() => sh('docker', ['stats', '--no-stream', '--format', '{{json .}}']));
      if (output) {
        const lines = output
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .map((entry) => ({ t: startedAt, name: entry.Name, cpu: Number.parseFloat(entry.CPUPerc), mem: parseBytes(entry.MemUsage.split('/')[0]) }));
        appendFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
      }
      await delay(Math.max(0, statsEveryMs - (Date.now() - startedAt)));
    }
  };
  const done = loop();
  return async () => {
    running = false;
    await done;
  };
}

function cpuNear(samples, atMs) {
  const near = samples.filter((sample) => Math.abs(sample.t - atMs) <= statsEveryMs && Number.isFinite(sample.cpu));
  const times = new Set(near.map((sample) => sample.t)).size;
  const cores = (predicate) => (times === 0 ? null : round(near.filter(predicate).reduce((total, sample) => total + sample.cpu, 0) / 100 / times, 2));
  return {
    samples: times,
    allContainersCores: cores(() => true),
    k6Cores: cores((sample) => sample.name.startsWith(k6ContainerPrefix)),
    projectCores: cores((sample) => sample.name.startsWith(projectContainerPrefix)),
  };
}

function readStats(file) {
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function summarizeStats(samples, fromMs, toMs) {
  const inWindow = samples.filter((sample) => sample.t >= fromMs && sample.t <= toMs);
  const byContainer = new Map();
  const otherByTime = new Map();
  for (const sample of inWindow) {
    const isProject = sample.name.startsWith(projectContainerPrefix);
    const isK6 = sample.name.startsWith(k6ContainerPrefix);
    if (isProject || isK6) {
      const key = isK6 ? 'k6' : sample.name.slice(projectContainerPrefix.length).replace(/-1$/, '');
      const list = byContainer.get(key) ?? [];
      list.push(sample);
      byContainer.set(key, list);
    } else {
      const entry = otherByTime.get(sample.t) ?? { cpu: 0, mem: 0, count: 0 };
      entry.cpu += Number.isFinite(sample.cpu) ? sample.cpu : 0;
      entry.mem += sample.mem ?? 0;
      entry.count += 1;
      otherByTime.set(sample.t, entry);
    }
  }
  const describe = (list) => ({
    samples: list.length,
    cpuPercentAvg: round(average(list.map((sample) => sample.cpu)), 1),
    cpuPercentMax: round(Math.max(...list.map((sample) => sample.cpu)), 1),
    memoryBytesMax: Math.max(...list.map((sample) => sample.mem ?? 0)),
  });
  const others = [...otherByTime.values()];
  return {
    containers: Object.fromEntries([...byContainer.entries()].map(([key, list]) => [key, describe(list)])),
    otherContainers: others.length === 0 ? null : {
      count: Math.max(...others.map((entry) => entry.count)),
      cpuPercentSumAvg: round(average(others.map((entry) => entry.cpu)), 1),
      cpuPercentSumMax: round(Math.max(...others.map((entry) => entry.cpu)), 1),
      memoryBytesSumMax: Math.max(...others.map((entry) => entry.mem)),
    },
  };
}

function average(numbers) {
  const finite = numbers.filter(Number.isFinite);
  return finite.length === 0 ? null : finite.reduce((sum, value) => sum + value, 0) / finite.length;
}

async function promQuery(query, atSeconds) {
  const url = new URL('/api/v1/query', prometheusUrl);
  url.searchParams.set('query', query);
  url.searchParams.set('time', String(atSeconds));
  const response = await fetch(url);
  const body = await response.json();
  if (body.status !== 'success') {
    throw new Error(`${query}: ${String(body.error)}`);
  }
  return body.data.result;
}

async function promRange(query, fromSeconds, toSeconds) {
  const url = new URL('/api/v1/query_range', prometheusUrl);
  url.searchParams.set('query', query);
  url.searchParams.set('start', String(fromSeconds));
  url.searchParams.set('end', String(toSeconds));
  url.searchParams.set('step', String(seriesStepSeconds));
  const response = await fetch(url);
  const body = await response.json();
  if (body.status !== 'success') {
    throw new Error(`${query}: ${String(body.error)}`);
  }
  return body.data.result;
}

function scalar(result) {
  if (result.length === 0) {
    return null;
  }
  const value = Number(result[0].value[1]);
  return Number.isFinite(value) ? value : null;
}

function byLabel(result, label) {
  return Object.fromEntries(result.map((entry) => [entry.metric[label] ?? 'all', Number(entry.value[1])]).filter(([, value]) => Number.isFinite(value)));
}

function quantileQuery(quantile, metric, filter, window) {
  return `histogram_quantile(${String(quantile)}, sum by (le) (increase(${metric}_bucket${filter}[${window}])))`;
}

function shareBelowQuery(metric, filter, le, window) {
  const bucketFilter = filter === '' ? `{le="${le}"}` : filter.replace('}', `,le="${le}"}`);
  return `sum(increase(${metric}_bucket${bucketFilter}[${window}])) / sum(increase(${metric}_count${filter}[${window}]))`;
}

async function segmentMetrics(runId, fromSeconds, toSeconds) {
  const seconds = Math.max(1, Math.round(toSeconds - fromSeconds));
  const window = `${String(seconds)}s`;
  const at = toSeconds;
  const ingest = 'tracking_ingest_request_duration_seconds';
  const insert = 'tracking_db_write_duration_seconds';
  const e2e = 'tracking_e2e_latency_seconds';
  const k6Ingest = `{testid="${runId}",name="POST /v1/positions"}`;
  const queries = {
    k6CompletedRequestsPerSecond: `sum(increase(http_reqs_total${k6Ingest}[${window}])) / ${String(seconds)}`,
    acceptedPerSecond: `sum(increase(tracking_positions_received_total{status="accepted"}[${window}])) / ${String(seconds)}`,
    ingestP50Ms: `1000 * ${quantileQuery(0.5, ingest, '{code="202"}', window)}`,
    ingestP95Ms: `1000 * ${quantileQuery(0.95, ingest, '{code="202"}', window)}`,
    ingestP99Ms: `1000 * ${quantileQuery(0.99, ingest, '{code="202"}', window)}`,
    ingestShareUnder50Ms: shareBelowQuery(ingest, '{code="202"}', '0.05', window),
    ingestShareUnder150Ms: shareBelowQuery(ingest, '{code="202"}', '0.15', window),
    rowsWrittenPerSecond: `sum(increase(tracking_db_batch_size_sum[${window}])) / ${String(seconds)}`,
    averageBatchSize: `sum(increase(tracking_db_batch_size_sum[${window}])) / sum(increase(tracking_db_batch_size_count[${window}]))`,
    insertP50Ms: `1000 * ${quantileQuery(0.5, insert, '{outcome="ok"}', window)}`,
    insertP95Ms: `1000 * ${quantileQuery(0.95, insert, '{outcome="ok"}', window)}`,
    insertP99Ms: `1000 * ${quantileQuery(0.99, insert, '{outcome="ok"}', window)}`,
    insertErrors: `sum(increase(${insert}_count{outcome="error"}[${window}]))`,
    deadLetters: `sum(increase(tracking_dead_letter_total[${window}]))`,
    e2eP50Ms: `1000 * ${quantileQuery(0.5, e2e, '', window)}`,
    e2eP95Ms: `1000 * ${quantileQuery(0.95, e2e, '', window)}`,
    e2eP99Ms: `1000 * ${quantileQuery(0.99, e2e, '', window)}`,
    e2eShareUnder1s: shareBelowQuery(e2e, '', '1.0', window),
    wsConnectionsMax: `max(max_over_time(tracking_ws_connections_active[${window}]))`,
    wsMessagesSentPerSecond: `sum(increase(tracking_ws_messages_sent_total[${window}])) / ${String(seconds)}`,
    wsBytesSentPerSecond: `sum(increase(tracking_ws_bytes_sent_total[${window}])) / ${String(seconds)}`,
  };
  const grouped = {
    ingestRequestsByCode: [`sum by (code) (increase(${ingest}_count[${window}]))`, 'code'],
    queuePendingMax: [`max by (group) (max_over_time(tracking_queue_pending_messages[${window}]))`, 'group'],
    wsDroppedByReason: [`sum by (reason) (increase(tracking_ws_messages_dropped_total[${window}]))`, 'reason'],
    cpuCoresAvgByRole: [`sum by (role) (increase(process_cpu_seconds_total[${window}])) / ${String(seconds)}`, 'role'],
    cpuCoresMaxByRole: [`max by (role) (max_over_time((sum by (role) (rate(process_cpu_seconds_total[30s])))[${window}:15s]))`, 'role'],
    cpuCoresAvgByInstance: [`sum by (instance) (increase(process_cpu_seconds_total{role="api"}[${window}])) / ${String(seconds)}`, 'instance'],
    acceptedPerSecondByInstance: [`sum by (instance) (increase(tracking_positions_received_total{status="accepted"}[${window}])) / ${String(seconds)}`, 'instance'],
    wsConnectionsMaxByInstance: [`max by (instance) (max_over_time(tracking_ws_connections_active[${window}]))`, 'instance'],
    eventLoopP99MaxMsByRole: [`1000 * max by (role) (max_over_time(nodejs_eventloop_lag_p99_seconds[${window}]))`, 'role'],
    eventLoopP99AvgMsByRole: [`1000 * avg by (role) (avg_over_time(nodejs_eventloop_lag_p99_seconds[${window}]))`, 'role'],
    rssMaxBytesByRole: [`max by (role) (max_over_time(process_resident_memory_bytes[${window}]))`, 'role'],
    heapUsedMaxBytesByRole: [`max by (role) (max_over_time(nodejs_heap_size_used_bytes[${window}]))`, 'role'],
  };
  const result = { from: new Date(fromSeconds * 1000).toISOString(), to: new Date(toSeconds * 1000).toISOString(), seconds };
  for (const [key, query] of Object.entries(queries)) {
    result[key] = round(scalar(await promQuery(query, at)), 4);
  }
  for (const [key, [query, label]] of Object.entries(grouped)) {
    result[key] = Object.fromEntries(Object.entries(byLabel(await promQuery(query, at), label)).map(([name, value]) => [name, round(value, 4)]));
  }
  if (seconds >= floorWindowSeconds * 2) {
    const floor = `${String(floorWindowSeconds)}s`;
    const floors = async (metric, atSeconds) =>
      Object.fromEntries(Object.entries(byLabel(await promQuery(`min by (role) (min_over_time(${metric}[${floor}]))`, atSeconds), 'role')));
    result.memoryFloors = {
      windowSeconds: floorWindowSeconds,
      rssStart: await floors('process_resident_memory_bytes', fromSeconds + floorWindowSeconds),
      rssEnd: await floors('process_resident_memory_bytes', toSeconds),
      heapUsedStart: await floors('nodejs_heap_size_used_bytes', fromSeconds + floorWindowSeconds),
      heapUsedEnd: await floors('nodejs_heap_size_used_bytes', toSeconds),
    };
    result.memoryFloorGrowth = {};
    for (const role of Object.keys(result.memoryFloors.heapUsedStart)) {
      const growth = (start, end) => (start && end ? round((end - start) / start, 4) : null);
      result.memoryFloorGrowth[role] = {
        rss: growth(result.memoryFloors.rssStart[role], result.memoryFloors.rssEnd[role]),
        heapUsed: growth(result.memoryFloors.heapUsedStart[role], result.memoryFloors.heapUsedEnd[role]),
      };
    }
  }
  return result;
}

const seriesQueries = (runId) => ({
  completedRequestsPerSecond: `sum(rate(http_reqs_total{testid="${runId}",name="POST /v1/positions"}[30s]))`,
  k6Vus: `sum(vus{testid="${runId}"})`,
  k6DroppedPerSecond: `sum(rate(dropped_iterations_total{testid="${runId}"}[30s]))`,
  acceptedPerSecond: 'sum(rate(tracking_positions_received_total{status="accepted"}[30s]))',
  non202PerSecond: 'sum(rate(tracking_ingest_request_duration_seconds_count{code!="202"}[30s]))',
  ingestP95Ms: '1000 * histogram_quantile(0.95, sum by (le) (rate(tracking_ingest_request_duration_seconds_bucket{code="202"}[30s])))',
  ingestP99Ms: '1000 * histogram_quantile(0.99, sum by (le) (rate(tracking_ingest_request_duration_seconds_bucket{code="202"}[30s])))',
  rowsWrittenPerSecond: 'sum(rate(tracking_db_batch_size_sum[30s]))',
  insertP99Ms: '1000 * histogram_quantile(0.99, sum by (le) (rate(tracking_db_write_duration_seconds_bucket{outcome="ok"}[30s])))',
  historyPending: 'max(tracking_queue_pending_messages{group="history"})',
  realtimePending: 'max(tracking_queue_pending_messages{group="realtime"})',
  e2eP95Ms: '1000 * histogram_quantile(0.95, sum by (le) (rate(tracking_e2e_latency_seconds_bucket[30s])))',
  wsMessagesSentPerSecond: 'sum(rate(tracking_ws_messages_sent_total[30s]))',
  wsConnections: 'sum(tracking_ws_connections_active)',
  cpuCoresApi: 'sum(rate(process_cpu_seconds_total{role="api"}[30s]))',
  cpuCoresWorker: 'sum(rate(process_cpu_seconds_total{role="worker"}[30s]))',
  cpuCoresGateway: 'sum(rate(process_cpu_seconds_total{role="gateway"}[30s]))',
  eventLoopP99MsApi: '1000 * max(nodejs_eventloop_lag_p99_seconds{role="api"})',
  eventLoopP99MsWorker: '1000 * max(nodejs_eventloop_lag_p99_seconds{role="worker"})',
  eventLoopP99MsGateway: '1000 * max(nodejs_eventloop_lag_p99_seconds{role="gateway"})',
  rssBytesApi: 'max(process_resident_memory_bytes{role="api"})',
  rssBytesWorker: 'max(process_resident_memory_bytes{role="worker"})',
  rssBytesGateway: 'max(process_resident_memory_bytes{role="gateway"})',
  heapUsedBytesApi: 'max(nodejs_heap_size_used_bytes{role="api"})',
  heapUsedBytesWorker: 'max(nodejs_heap_size_used_bytes{role="worker"})',
  heapUsedBytesGateway: 'max(nodejs_heap_size_used_bytes{role="gateway"})',
});

async function collectSeries(runId, fromSeconds, toSeconds) {
  const series = { stepSeconds: seriesStepSeconds, from: fromSeconds, to: toSeconds, values: {} };
  for (const [key, query] of Object.entries(seriesQueries(runId))) {
    const result = await tryOrNull(() => promRange(query, fromSeconds, toSeconds));
    series.values[key] = result?.[0]?.values.map(([t, value]) => [t, Number(value)]) ?? [];
  }
  return series;
}

function parseSegments(consoleFile) {
  if (!existsSync(consoleFile)) {
    return null;
  }
  for (const line of readFileSync(consoleFile, 'utf8').split('\n')) {
    const match = /msg="((?:[^"\\]|\\.)*)"/.exec(line);
    if (!match) {
      continue;
    }
    const message = JSON.parse(JSON.parse(`"${match[1]}"`));
    if (message.event === 'segments') {
      return message;
    }
  }
  return null;
}

async function waitForSegments(consoleFile, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const segments = parseSegments(consoleFile);
    if (segments) {
      return segments;
    }
    await delay(250);
  }
  return null;
}

function scheduleWorkerChaos(consoleFile, events) {
  const plans = [];
  if (values['kill-worker-after']) {
    plans.push({ kind: 'kill', afterSeconds: Number(values['kill-worker-after']) });
  }
  if (values['restart-worker-after']) {
    plans.push({ kind: 'restart', afterSeconds: Number(values['restart-worker-after']) });
  }
  if (plans.length === 0) {
    return Promise.resolve();
  }
  return (async () => {
    const segments = await waitForSegments(consoleFile, 120_000);
    if (!segments) {
      events.push({ kind: 'chaos-skipped', reason: 'k6 never announced its segments' });
      return;
    }
    for (const plan of plans.sort((left, right) => left.afterSeconds - right.afterSeconds)) {
      await delay(Math.max(0, segments.startedAt + plan.afterSeconds * 1000 - Date.now()));
      if (plan.kind === 'kill') {
        events.push({ kind: 'worker-sigkill', at: new Date().toISOString() });
        await compose('kill', '-s', 'SIGKILL', 'worker');
        await delay(5_000);
        await compose('start', 'worker');
        events.push({ kind: 'worker-started', at: new Date().toISOString() });
      } else {
        events.push({ kind: 'worker-restart', at: new Date().toISOString() });
        await compose('restart', 'worker');
        events.push({ kind: 'worker-restarted', at: new Date().toISOString() });
      }
    }
  })();
}

function k6Excerpt(summary) {
  const metrics = summary?.metrics ?? {};
  const keep = Object.keys(metrics).filter(
    (name) =>
      name.startsWith('positions_') ||
      name.startsWith('http_req_duration{') ||
      name.startsWith('http_req_connecting') ||
      name.startsWith('http_req_waiting') ||
      name.startsWith('http_req_blocked') ||
      name.startsWith('http_req_failed') ||
      name.startsWith('dropped_iterations') ||
      name.startsWith('ws_') ||
      name.startsWith('spike_') ||
      ['http_reqs', 'iterations', 'checks', 'vus_max', 'data_received', 'data_sent'].includes(name),
  );
  const failedThresholds = [];
  for (const [name, metric] of Object.entries(metrics)) {
    for (const [threshold, failed] of Object.entries(metric.thresholds ?? {})) {
      if (failed) {
        failedThresholds.push(`${name}: ${threshold}`);
      }
    }
  }
  return { failedThresholds, metrics: Object.fromEntries(keep.map((name) => [name, metrics[name]])) };
}

async function main() {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const runId = `${scenario}-${values.label}-${stamp}`;
  const localDir = path.join('.local', 'experiments', runId);
  mkdirSync(localDir, { recursive: true });
  for (const composeFile of values['compose-file']) {
    composeFileArgs.push('-f', composeFile);
  }
  const scaling = replicaOverride(replicas);
  if (scaling !== null) {
    const scalingFile = path.join(localDir, 'compose.replicas.yml');
    writeFileSync(scalingFile, scaling);
    composeFileArgs.push('-f', scalingFile);
  }
  if (Object.keys(serviceEnv).length > 0) {
    const overrideFile = path.join(localDir, 'compose.override.yml');
    writeFileSync(overrideFile, composeOverride(serviceEnv));
    composeFileArgs.push('-f', overrideFile);
  }
  const resultFile = path.join(values['results-dir'], scenario, `${runId}.json`);
  mkdirSync(path.dirname(resultFile), { recursive: true });

  log(`run ${runId}`);
  const environment = await collectEnvironment();
  if (webSocketScenarios.has(scenario)) {
    await sh('node', ['scripts/load-tokens.mjs']);
  }
  let resetScrapeProblems = [];
  const preDrain = await waitForDrain(900);
  log(`queue before start: ${preDrain.drained ? 'empty' : 'NOT empty'} after ${String(preDrain.seconds)} s`);
  if (!values['keep-state']) {
    log('resetting state: truncate positions, flush redis, restart api, worker and gateway');
    resetScrapeProblems = await resetState();
  }
  const apiListenSockets = await tryOrNull(() => listenSockets('api'));
  log(`api listen sockets: ${JSON.stringify(apiListenSockets)}`);
  const apiContainer = await tryOrNull(async () => {
    const [containerId] = (await compose('ps', '-q', 'api')).split('\n').filter(Boolean);
    const inspected = JSON.parse(await sh('docker', ['inspect', '--format', '{{json .Config}}', containerId]));
    return { image: inspected.Image, command: inspected.Cmd };
  });
  log(`api container: ${JSON.stringify(apiContainer)}`);
  const apiAddresses = replicasOf('api') > 1 ? await replicaAddresses('api') : null;
  if (apiAddresses !== null) {
    log(`api replicas at ${apiAddresses.join(', ')}`);
  }
  const startedAt = new Date();
  const startIso = startedAt.toISOString();
  const before = await snapshotCounters(startIso);

  const statsFile = path.join(localDir, 'docker-stats.jsonl');
  const stopStats = startStatsSampler(statsFile);
  const consoleFile = path.join(localDir, 'console.log');
  const events = [];
  const envFlags = values.env.flatMap((pair) => ['-e', pair]);
  if (apiAddresses !== null) {
    envFlags.push('-e', `API_METRICS_URLS=${apiAddresses.map((address) => `http://${address}:3000/metrics`).join(',')}`);
  }
  const k6Args = [
    'compose', '-p', project, ...composeFileArgs, '--profile', 'load', 'run', '--rm', '--no-deps', '--name', `${k6ContainerPrefix}${runId}`, ...envFlags,
    'k6', 'run', '--tag', `testid=${runId}`, '--summary-export', `/results/${runId}/summary.json`, '--console-output', `/results/${runId}/console.log`,
    `/load/${scenario}.js`,
  ];
  const k6Log = createWriteStream(path.join(localDir, 'k6.log'));
  const k6Process = spawn('docker', k6Args, { stdio: ['ignore', 'pipe', 'pipe'] });
  k6Process.stdout.pipe(k6Log);
  k6Process.stderr.pipe(k6Log);
  const chaos = scheduleWorkerChaos(consoleFile, events);
  const exitCode = await new Promise((resolve) => k6Process.on('close', resolve));
  const k6EndedAt = new Date();
  await chaos;
  log(`k6 exited with ${String(exitCode)}`);

  const postDrain = await waitForDrain(1200);
  log(`queue drained after k6: ${String(postDrain.drained)} in ${String(postDrain.seconds)} s`);
  await delay(6_000);
  const finishedAt = new Date();
  await stopStats();
  const after = await snapshotCounters(startIso);

  const segmentsInfo = parseSegments(consoleFile);
  const summaryFile = path.join(localDir, 'summary.json');
  const summary = existsSync(summaryFile) ? JSON.parse(readFileSync(summaryFile, 'utf8')) : null;
  const k6 = k6Excerpt(summary);
  const k6LogText = readFileSync(path.join(localDir, 'k6.log'), 'utf8');
  k6.logErrors = {
    requestFailed: (k6LogText.match(/msg="Request Failed"/g) ?? []).length,
    connectionReset: (k6LogText.match(/connection reset by peer/g) ?? []).length,
  };
  const k6Accepted = summary?.metrics?.positions_accepted?.count ?? 0;
  const apiAcceptedDelta = before.apiAccepted !== null && after.apiAccepted !== null && before.apiStartedAt === after.apiStartedAt ? after.apiAccepted - before.apiAccepted : null;
  const reconciliation = {
    k6Accepted,
    apiAcceptedDelta,
    rowsWritten: after.rowsSinceStart,
    lost: k6Accepted - after.rowsSinceStart,
    k6Duplicates: summary?.metrics?.positions_duplicate?.count ?? 0,
    k6Rejected: summary?.metrics?.positions_rejected?.count ?? 0,
    k6NotAccepted: summary?.metrics?.positions_not_accepted?.count ?? 0,
    deadLetterDelta: before.workerStartedAt === after.workerStartedAt && after.workerDeadLetters !== null ? after.workerDeadLetters - before.workerDeadLetters : null,
    tableBytesDelta: after.tableBytes - before.tableBytes,
    apiIngestRequestsByCodeDelta:
      before.apiStartedAt === after.apiStartedAt
        ? Object.fromEntries(Object.entries(after.apiIngestRequestsByCode).map(([code, count]) => [code, count - (before.apiIngestRequestsByCode[code] ?? 0)]))
        : null,
    tableBytesPerRow: after.rowsSinceStart > 0 && !values['keep-state'] ? round(after.tableBytes / after.rowsSinceStart, 1) : null,
    redisUsedMemoryBytes: { before: before.redisUsedMemoryBytes, after: after.redisUsedMemoryBytes },
  };
  reconciliation.matches = reconciliation.lost === 0 && (apiAcceptedDelta === null || apiAcceptedDelta === k6Accepted);

  const t0 = (segmentsInfo?.startedAt ?? startedAt.getTime()) / 1000;
  const k6EndSeconds = k6EndedAt.getTime() / 1000;
  const segments = {};
  for (const segment of segmentsInfo?.segments ?? []) {
    const from = t0 + segment.from;
    const to = segment.to === null ? finishedAt.getTime() / 1000 : Math.min(t0 + segment.to, k6EndSeconds);
    if (to - from >= 5) {
      segments[segment.name] = await segmentMetrics(runId, from, to);
    }
  }
  const series = await collectSeries(runId, Math.floor(startedAt.getTime() / 1000) - 30, Math.ceil(finishedAt.getTime() / 1000));
  const scrapeMismatches = await tryOrNull(async () =>
    scrapeMismatchSpans(await promRange('count by (instance, service, role) (process_start_time_seconds{job="tracking"})', Math.floor(startedAt.getTime() / 1000), Math.ceil(finishedAt.getTime() / 1000))),
  );
  writeFileSync(path.join(localDir, 'series.json'), JSON.stringify(series));
  const stats = readStats(statsFile);
  const statsBySegment = Object.fromEntries(
    Object.values(segmentsInfo?.segments ?? []).map((segment) => [
      segment.name,
      summarizeStats(stats, (t0 + segment.from) * 1000, segment.to === null ? finishedAt.getTime() : (t0 + segment.to) * 1000),
    ]),
  );

  const result = {
    runId,
    scenario,
    label: values.label,
    env: values.env,
    serviceEnv,
    composeFiles: values['compose-file'],
    replicas: { api: replicasOf('api'), gateway: replicasOf('gateway') },
    keepState: values['keep-state'],
    startedAt: startIso,
    testStartedAt: new Date(t0 * 1000).toISOString(),
    k6EndedAt: k6EndedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    k6ExitCode: exitCode,
    preDrain,
    postDrain,
    events,
    environment,
    reconciliation,
    scrapeCheck: { afterReset: resetScrapeProblems, duringRun: scrapeMismatches },
    api: {
      listenSockets: apiListenSockets,
      container: apiContainer,
      replicaAddresses: apiAddresses,
      tcpCountersDelta: before.apiTcp && after.apiTcp ? Object.fromEntries(tcpCounterNames.map((name) => [name, after.apiTcp[name] - before.apiTcp[name]])) : null,
      tcpCountersAfter: after.apiTcp,
    },
    k6,
    segments,
    dockerStats: { everySeconds: statsEveryMs / 1000, bySegment: statsBySegment, whole: summarizeStats(stats, startedAt.getTime(), finishedAt.getTime()) },
  };
  const rampSegment = segmentsInfo?.segments?.find((segment) => segment.name === 'ramp');
  if (scenario === 'breakpoint' && rampSegment) {
    result.breakingPoint = findBreakingPoint(series, { t0, seconds: rampSegment.to - rampSegment.from, startRate: rampSegment.startRate, endRate: rampSegment.endRate });
    if (result.breakingPoint?.at) {
      result.breakingPoint.containerCpuNearBreak = cpuNear(stats, Date.parse(result.breakingPoint.at));
    }
    result.rampStartSeconds = t0;
    result.series = series;
  }
  writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
  log(`reconciliation: k6 ${String(k6Accepted)} | api ${String(apiAcceptedDelta)} | rows ${String(after.rowsSinceStart)} | lost ${String(reconciliation.lost)} | failed thresholds ${String(k6.failedThresholds.length)}`);
  log(`result written to ${resultFile}`);
  if (resetScrapeProblems.length > 0 || (scrapeMismatches?.length ?? 0) > 0) {
    log(`PROMETHEUS SCRAPED THE WRONG CONTAINER: ${JSON.stringify(result.scrapeCheck)}`);
    process.exitCode = 3;
  }
}

await main();
