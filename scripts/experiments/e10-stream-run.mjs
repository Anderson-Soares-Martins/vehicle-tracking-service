import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { parseArgs } from 'node:util';
import { composeOverride } from '../lib/service-env.mjs';
import { createStack, project, sh, tryOrNull } from '../lib/stack.mjs';
import { readAttendantSecret, signAttendantToken } from '../sign-attendant-token.mjs';

const { fetch } = globalThis;
const clients = ['none', 'ws', 'poll'];
const fleets = ['SIM01', 'SIM02', 'SIM03', 'SIM04', 'SIM05', 'SIM06', 'SIM07', 'SIM08', 'SIM09', 'SIM10'];
const measuredServices = ['api', 'gateway', 'redis', 'worker', 'postgres'];
const systemUnderTest = ['api', 'gateway', 'redis'];
const gatewayEnvironmentExpected = { SSE_ENABLED: 'true', FANOUT_MODE: 'fleet' };
const settleSeconds = 15;
const tailSeconds = 15;
const segmentStepSeconds = 5;
const maxShardUtilization = 0.8;
const machineSaturationShare = 0.85;
const sustainedRequestShare = 0.95;
const prometheusScrapeWaitMs = 7000;
const gatewayMetricsUrl = `http://127.0.0.1:${process.env.GATEWAY_PORT ?? '3200'}/metrics`;
const prometheusUrl = `http://127.0.0.1:${process.env.PROMETHEUS_PORT ?? '9090'}`;

const { values } = parseArgs({
  options: {
    client: { type: 'string' },
    'poll-interval-ms': { type: 'string' },
    monitors: { type: 'string', default: '500' },
    vehicles: { type: 'string', default: '10000' },
    shards: { type: 'string', default: '6' },
    'ramp-seconds': { type: 'string', default: '20' },
    'warmup-seconds': { type: 'string', default: '30' },
    seconds: { type: 'string', default: '120' },
    label: { type: 'string' },
    'results-dir': { type: 'string', default: path.join('docs', 'experiments', 'raw', 'E10') },
  },
});

const pollIntervalMs = values.client === 'poll' ? Number(values['poll-interval-ms']) : null;
if (!clients.includes(values.client ?? '') || values.label === undefined || (values.client === 'poll' && !(pollIntervalMs > 0))) {
  process.stderr.write(`usage: node scripts/experiments/e10-stream-run.mjs --client ${clients.join('|')} [--poll-interval-ms <ms>, required with poll] --label <label> [--results-dir <dir>]\n`);
  process.exit(2);
}

const label = values.label;
const monitorCount = Number(values.monitors);
const rampSeconds = Number(values['ramp-seconds']);
const warmupSeconds = Number(values['warmup-seconds']);
const windowSeconds = Number(values.seconds);
const ingestTotalSeconds = settleSeconds + rampSeconds + warmupSeconds + windowSeconds + tailSeconds;
const ingestLeadSeconds = Math.ceil((settleSeconds + rampSeconds + warmupSeconds + segmentStepSeconds) / segmentStepSeconds) * segmentStepSeconds;
const ingestWindowSeconds = Math.floor((windowSeconds - 2 * segmentStepSeconds) / segmentStepSeconds) * segmentStepSeconds;
const ingestTailSeconds = ingestTotalSeconds - ingestLeadSeconds - ingestWindowSeconds;

function log(message) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

function metricValues(text, name) {
  const found = {};
  for (const line of text.split('\n')) {
    if (line.startsWith(`${name}{`) || line.startsWith(`${name} `)) {
      const labels = line.startsWith(`${name}{`) ? line.slice(name.length + 1, line.indexOf('}')) : '';
      const key = labels.replace(/,?role="[^"]*"/, '').replace(/^,/, '') || 'total';
      found[key] = (found[key] ?? 0) + Number(line.slice(line.lastIndexOf(' ') + 1));
    }
  }
  return found;
}

async function gatewayCounters() {
  const text = await (await fetch(gatewayMetricsUrl)).text();
  const names = [
    'tracking_ws_messages_sent_total',
    'tracking_ws_messages_dropped_total',
    'tracking_ws_bytes_sent_total',
    'tracking_ws_connections_active',
    'tracking_sse_messages_sent_total',
    'tracking_sse_messages_dropped_total',
    'tracking_sse_bytes_sent_total',
    'tracking_sse_connections_active',
    'tracking_e2e_latency_seconds_count',
    'tracking_e2e_latency_seconds_sum',
  ];
  return Object.fromEntries(names.map((name) => [name, metricValues(text, name)]));
}

async function serviceReading(service) {
  const text = await stack.compose(
    'exec', '-T', service, 'sh', '-c',
    'grep usage_usec /sys/fs/cgroup/cpu.stat; cat /sys/class/net/eth0/statistics/rx_bytes /sys/class/net/eth0/statistics/tx_bytes',
  );
  const [usage, rx, tx] = text.trim().split('\n');
  return { atMs: Date.now(), cpuSeconds: Number(/usage_usec (\d+)/.exec(usage)?.[1]) / 1e6, rxBytes: Number(rx), txBytes: Number(tx) };
}

async function machineReading() {
  const text = await stack.compose('exec', '-T', 'api', 'sh', '-c', 'head -1 /proc/stat; grep -c "^cpu[0-9]" /proc/stat; getconf CLK_TCK');
  const [cpuLine, cpuCount, ticks] = text.trim().split('\n');
  const fields = cpuLine.trim().split(/\s+/).slice(1).map(Number);
  const idle = fields[3] + fields[4];
  const total = fields.slice(0, 8).reduce((sum, value) => sum + value, 0);
  return { atMs: Date.now(), cpus: Number(cpuCount), ticksPerSecond: Number(ticks), busyTicks: total - idle, totalTicks: total };
}

async function containerCpuSeconds(name) {
  const text = await sh('docker', ['exec', name, 'cat', '/sys/fs/cgroup/cpu.stat']);
  return Number(/usage_usec (\d+)/.exec(text)?.[1]) / 1e6;
}

async function snapshot(runId) {
  const [services, gateway, machine, k6] = await Promise.all([
    Promise.all(measuredServices.map(async (service) => [service, await serviceReading(service)])),
    tryOrNull(gatewayCounters),
    tryOrNull(machineReading),
    tryOrNull(() => containerCpuSeconds(`vt-k6-${runId}`)),
  ]);
  return { atMs: Date.now(), services: Object.fromEntries(services), gateway, machine, loadContainers: { k6 } };
}

function difference(after, before) {
  if (after === null || before === null) {
    return null;
  }
  return Object.fromEntries(
    Object.entries(after).map(([name, series]) => [
      name,
      Object.fromEntries(Object.entries(series).map(([key, value]) => [key, value - (before[name]?.[key] ?? 0)])),
    ]),
  );
}

function serviceRates(before, after) {
  const rates = {};
  for (const service of measuredServices) {
    const start = before.services[service];
    const end = after.services[service];
    const seconds = (end.atMs - start.atMs) / 1000;
    rates[service] = {
      seconds,
      cpuCores: (end.cpuSeconds - start.cpuSeconds) / seconds,
      rxBytesPerSecond: (end.rxBytes - start.rxBytes) / seconds,
      txBytesPerSecond: (end.txBytes - start.txBytes) / seconds,
    };
  }
  return rates;
}

function machineRates(before, after) {
  if (before.machine === null || after.machine === null) {
    return null;
  }
  const seconds = (after.machine.atMs - before.machine.atMs) / 1000;
  const busyTicks = after.machine.busyTicks - before.machine.busyTicks;
  const totalTicks = after.machine.totalTicks - before.machine.totalTicks;
  const busyShare = totalTicks > 0 ? busyTicks / totalTicks : null;
  return {
    seconds,
    cpus: after.machine.cpus,
    busyShare,
    busyCores: busyShare === null ? null : busyShare * after.machine.cpus,
  };
}

function loadContainerRates(before, after) {
  const seconds = (after.atMs - before.atMs) / 1000;
  const rate = (name) =>
    typeof before.loadContainers[name] === 'number' && typeof after.loadContainers[name] === 'number' ? (after.loadContainers[name] - before.loadContainers[name]) / seconds : null;
  return { k6Cores: rate('k6') };
}

async function promQuery(query, atSeconds) {
  const url = new URL('/api/v1/query', prometheusUrl);
  url.searchParams.set('query', query);
  url.searchParams.set('time', String(atSeconds));
  const body = await (await fetch(url)).json();
  if (body.status !== 'success') {
    throw new Error(`${query}: ${String(body.error)}`);
  }
  return body.data.result;
}

function byLabel(result, label) {
  return Object.fromEntries(result.map((series) => [series.metric[label] ?? 'total', Number(series.value[1])]));
}

async function prometheusWindow(fromMs, toMs) {
  const seconds = Math.round((toMs - fromMs) / 1000);
  const range = `${String(seconds)}s`;
  const at = toMs / 1000;
  const grouped = {
    eventLoopP99MaxMsByRole: `1000 * max by (role) (max_over_time(nodejs_eventloop_lag_p99_seconds[${range}]))`,
    eventLoopP99AvgMsByRole: `1000 * avg by (role) (avg_over_time(nodejs_eventloop_lag_p99_seconds[${range}]))`,
    eventLoopMaxMsByRole: `1000 * max by (role) (max_over_time(nodejs_eventloop_lag_max_seconds[${range}]))`,
    eventLoopSamplesByRole: `sum by (role) (count_over_time(nodejs_eventloop_lag_p99_seconds[${range}]))`,
    cpuCoresByRole: `sum by (role) (increase(process_cpu_seconds_total[${range}])) / ${String(seconds)}`,
  };
  const result = { fromMs, toMs, seconds };
  for (const [key, query] of Object.entries(grouped)) {
    result[key] = byLabel(await promQuery(query, at), 'role');
  }
  result.acceptedPositionsPerSecond = Number(
    (await promQuery(`sum(increase(tracking_positions_received_total{status="accepted"}[${range}])) / ${String(seconds)}`, at))[0]?.value[1] ?? Number.NaN,
  );
  return result;
}

async function writeTokens(tokensFile) {
  const secret = readAttendantSecret(path.join('.local', 'attendant-jwt-secret'));
  const tokens = {};
  for (const fleetId of fleets) {
    tokens[fleetId] = await signAttendantToken({ fleetIds: [fleetId], subject: `stream-${fleetId}`, expiresIn: '2h', secret });
  }
  writeFileSync(tokensFile, `${JSON.stringify(tokens)}\n`, { mode: 0o600 });
}

function parseSegments(text) {
  for (const line of text.split('\n')) {
    const match = /msg="((?:[^"\\]|\\.)*)"/.exec(line);
    if (!match) {
      continue;
    }
    const message = tryParse(() => JSON.parse(JSON.parse(`"${match[1]}"`)));
    if (message?.event === 'segments') {
      return message;
    }
  }
  return null;
}

function tryParse(task) {
  try {
    return task();
  } catch {
    return null;
  }
}

function startIngest(runId) {
  const args = [
    'compose', '-p', project, ...composeFileArgs, '--profile', 'load', 'run', '--rm', '--no-deps', '--name', `vt-k6-${runId}`,
    '-e', `VEHICLES=${values.vehicles}`,
    '-e', `LEAD_SECONDS=${String(ingestLeadSeconds)}`,
    '-e', `WINDOW_SECONDS=${String(ingestWindowSeconds)}`,
    '-e', `TAIL_SECONDS=${String(ingestTailSeconds)}`,
    'k6', 'run', '--quiet', '--tag', `testid=${runId}`, '--summary-export', `/results/${runId}/k6-summary.json`, '/load/e10-ingest-window.js',
  ];
  const child = spawn('docker', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  return { exited: new Promise((resolve) => child.on('close', (code) => resolve({ code, stderr }))) };
}

function startClient(runId) {
  const args = [
    'compose', '-p', project, ...composeFileArgs, '--profile', 'load', 'run', '--rm', '--no-deps', '--name', `vt-monitors-${runId}`,
    'stream-monitors',
    '--mode', values.client, '--monitors', values.monitors, '--shards', values.shards,
    '--ramp-seconds', String(rampSeconds), '--warmup-seconds', String(warmupSeconds), '--seconds', String(windowSeconds),
    '--tokens', `/results/${runId}/tokens.json`, '--out', `/results/${runId}/client.json`,
    ...(pollIntervalMs === null ? [] : ['--poll-interval-ms', String(pollIntervalMs)]),
  ];
  const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const marks = {};
  const waiters = [];
  let buffer = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const match = /^(measure-start|measure-end) (\d+)$/.exec(line.trim());
      if (match) {
        marks[match[1]] = Number(match[2]);
        for (const waiter of waiters.filter((candidate) => candidate.mark === match[1])) {
          waiter.resolve(marks[match[1]]);
        }
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const exited = new Promise((resolve) => child.on('close', (code) => resolve({ code, stderr: stderr.slice(-4000) })));
  const mark = (name) =>
    marks[name] !== undefined
      ? Promise.resolve(marks[name])
      : Promise.race([
          new Promise((resolve) => waiters.push({ mark: name, resolve })),
          exited.then(({ code, stderr: tail }) => {
            throw new Error(`the stream client exited with ${String(code)} before ${name}: ${tail}`);
          }),
        ]);
  return { mark, exited };
}

function segmentSummary(metrics, name, seconds) {
  const duration = metrics[`http_req_duration{scenario:${name}}`];
  const iterations = metrics[`iterations{scenario:${name}}`]?.count ?? null;
  return {
    seconds,
    iterations,
    requestsPerSecond: iterations === null ? null : iterations / seconds,
    droppedIterations: metrics[`dropped_iterations{scenario:${name}}`]?.count ?? 0,
    httpReqFailedRate: metrics[`http_req_failed{scenario:${name}}`]?.value ?? null,
    httpReqDurationMs: duration ? { p50: duration.med, p95: duration['p(95)'], p99: duration['p(99)'], max: duration.max } : null,
  };
}

function ingestSummary(summaryFile) {
  if (!existsSync(summaryFile)) {
    return null;
  }
  const metrics = JSON.parse(readFileSync(summaryFile, 'utf8')).metrics ?? {};
  return {
    iterations: metrics.iterations?.count ?? null,
    droppedIterations: metrics.dropped_iterations?.count ?? 0,
    httpReqFailedRate: metrics.http_req_failed?.value ?? null,
    httpReqDurationMs: metrics.http_req_duration ? { p95: metrics.http_req_duration['p(95)'], p99: metrics.http_req_duration['p(99)'], max: metrics.http_req_duration.max } : null,
    lead: segmentSummary(metrics, 'ingest_lead', ingestLeadSeconds),
    window: segmentSummary(metrics, 'ingest_window', ingestWindowSeconds),
    tail: segmentSummary(metrics, 'ingest_tail', ingestTailSeconds),
  };
}

function validate({ gatewayEnvironment, client, ingest, ingestExit, ingestWindow, measureWindow, prometheus }) {
  const problems = [];
  for (const [key, expected] of Object.entries(gatewayEnvironmentExpected)) {
    if (gatewayEnvironment[key] !== expected) {
      problems.push(`gateway ran with ${key}=${String(gatewayEnvironment[key])}`);
    }
  }
  if (![0, 99].includes(ingestExit.code)) {
    problems.push(`k6 ingest exited with ${String(ingestExit.code)}`);
  }
  if (ingest === null) {
    problems.push('no k6 summary');
  } else if (values.client !== 'poll' && ingest.droppedIterations > 0) {
    problems.push(`ingest dropped ${String(ingest.droppedIterations)} iterations`);
  }
  if (ingestWindow === null) {
    problems.push('the k6 segments line was not found');
  } else if (ingestWindow.fromMs < measureWindow.fromMs || ingestWindow.toMs > measureWindow.toMs) {
    problems.push(`the k6 window ${JSON.stringify(ingestWindow)} is outside the client window ${JSON.stringify(measureWindow)}`);
  }
  if (typeof prometheus?.eventLoopP99MaxMsByRole?.api !== 'number' || !(prometheus.eventLoopSamplesByRole?.api > 0)) {
    problems.push('no api event loop samples in Prometheus for the window');
  }
  if (values.client !== 'none') {
    if (client === null) {
      problems.push('no client result');
    } else {
      if (client.connections.opened !== monitorCount || client.connections.connectFailures > 0 || client.connections.closedEarly > 0) {
        problems.push(`client connections ${JSON.stringify(client.connections)}`);
      }
      const busiest = Math.max(...client.client.shards.map((shard) => shard.eventLoopUtilization));
      if (busiest >= maxShardUtilization) {
        problems.push(`client shard event loop utilization ${busiest.toFixed(2)}`);
      }
      if (client.window.foreignPositions > 0) {
        problems.push(`${String(client.window.foreignPositions)} positions of other fleets`);
      }
      if (values.client === 'poll' && client.options.pollIntervalMs !== pollIntervalMs) {
        problems.push(`the client polled every ${String(client.options.pollIntervalMs)} ms, expected ${String(pollIntervalMs)}`);
      }
    }
  }
  return { valid: problems.length === 0, problems };
}

function outcomes({ client, ingest, machine }) {
  const nominalRequestsPerSecond = pollIntervalMs === null ? null : (monitorCount * 1000) / pollIntervalMs;
  const achievedRequestsPerSecond = client?.perSecond.requests ?? null;
  return {
    machineSaturated: machine?.busyShare == null ? null : machine.busyShare >= machineSaturationShare,
    nominalRequestsPerSecond,
    achievedRequestShare: nominalRequestsPerSecond === null || achievedRequestsPerSecond === null ? null : achievedRequestsPerSecond / nominalRequestsPerSecond,
    intervalNotSustained: nominalRequestsPerSecond === null || achievedRequestsPerSecond === null ? null : achievedRequestsPerSecond < sustainedRequestShare * nominalRequestsPerSecond,
    ingestDroppedIterations: ingest?.droppedIterations ?? null,
    ingestWindowWithinTarget:
      ingest?.window.httpReqDurationMs == null
        ? null
        : ingest.window.httpReqDurationMs.p95 < 50 && ingest.window.httpReqDurationMs.p99 < 150 && ingest.window.droppedIterations === 0,
  };
}

const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
const runId = `e10-${label}-${stamp}`;
const localDir = path.join('.local', 'experiments', runId);
mkdirSync(localDir, { recursive: true });
const overrideFile = path.join(localDir, 'compose.override.yml');
writeFileSync(overrideFile, composeOverride({ gateway: gatewayEnvironmentExpected }));
const composeFileArgs = ['-f', 'docker-compose.yml', '-f', overrideFile];
const stack = createStack(composeFileArgs);

async function main() {
  log(`run ${runId}: client ${values.client}${pollIntervalMs === null ? '' : ` every ${String(pollIntervalMs)} ms`}, ${String(monitorCount)} monitors, ${values.vehicles} vehicles`);
  const environment = await stack.collectEnvironment();
  await writeTokens(path.join(localDir, 'tokens.json'));

  log('resetting state: truncate positions, flush redis, recreate api, worker and gateway');
  await stack.psql('truncate vehicle_positions');
  await stack.redisCli('flushall');
  await stack.compose('up', '-d', '--wait', '--no-deps', '--force-recreate', 'api', 'worker', 'gateway');
  const gatewayEnvironment = Object.fromEntries(
    await Promise.all(Object.keys(gatewayEnvironmentExpected).map(async (key) => [key, (await stack.compose('exec', '-T', 'gateway', 'printenv', key)).trim()])),
  );

  log(`starting the ingest: ${values.vehicles} vehicles every 5 s for ${String(ingestTotalSeconds)} s (lead ${String(ingestLeadSeconds)} s, window ${String(ingestWindowSeconds)} s, tail ${String(ingestTailSeconds)} s)`);
  const ingest = startIngest(runId);
  await delay(settleSeconds * 1000);

  let before;
  let after;
  let client = null;
  if (values.client === 'none') {
    await delay((rampSeconds + warmupSeconds) * 1000);
    before = await snapshot(runId);
    log('measuring');
    await delay(windowSeconds * 1000);
    after = await snapshot(runId);
  } else {
    log(`starting ${String(monitorCount)} ${values.client} monitors`);
    client = startClient(runId);
    await client.mark('measure-start');
    before = await snapshot(runId);
    log('measuring');
    await client.mark('measure-end');
    after = await snapshot(runId);
  }
  log('window closed, waiting for the client and the ingest to finish');
  const clientExit = client === null ? null : await client.exited;
  const ingestExit = await ingest.exited;
  await delay(Math.max(0, after.atMs + prometheusScrapeWaitMs - Date.now()));
  const prometheus = await tryOrNull(() => prometheusWindow(before.atMs, after.atMs));
  const clientFile = path.join(localDir, 'client.json');
  const clientResult = existsSync(clientFile) ? JSON.parse(readFileSync(clientFile, 'utf8')) : null;
  const ingestResult = ingestSummary(path.join(localDir, 'k6-summary.json'));
  const segments = parseSegments(ingestExit.stderr);
  const ingestWindow =
    segments === null ? null : { fromMs: segments.startedAt + ingestLeadSeconds * 1000, toMs: segments.startedAt + (ingestLeadSeconds + ingestWindowSeconds) * 1000 };
  const measureWindow = clientResult === null ? { fromMs: before.atMs, toMs: after.atMs } : { fromMs: clientResult.measureStartMs, toMs: clientResult.measureEndMs };

  const services = serviceRates(before, after);
  const machine = machineRates(before, after);
  const result = {
    runId,
    label,
    experiment: 'E10',
    arm: {
      client: values.client,
      pollIntervalMs,
      fanout: 'fleet',
      tokenScope: 'fleet',
      monitors: values.client === 'none' ? 0 : monitorCount,
      vehicles: Number(values.vehicles),
      shards: Number(values.shards),
      rampSeconds,
      warmupSeconds,
      windowSeconds,
      gateways: 1,
      ingestScript: 'load/e10-ingest-window.js',
      ingestSegmentsSeconds: { lead: ingestLeadSeconds, window: ingestWindowSeconds, tail: ingestTailSeconds },
    },
    environment,
    gatewayEnvironment,
    window: { fromMs: before.atMs, toMs: after.atMs, seconds: (after.atMs - before.atMs) / 1000 },
    measureWindow,
    ingestWindow,
    services,
    systemUnderTestCpuCores: systemUnderTest.reduce((total, service) => total + services[service].cpuCores, 0),
    machine,
    loadContainers: loadContainerRates(before, after),
    prometheus,
    gateway: difference(after.gateway, before.gateway),
    client: clientResult,
    clientExit: clientExit === null ? null : { code: clientExit.code, stderr: clientExit.stderr },
    ingest: ingestResult,
    ingestExit: { code: ingestExit.code, stderr: ingestExit.stderr.slice(-4000) },
  };
  result.validation = validate({ gatewayEnvironment, client: clientResult, ingest: ingestResult, ingestExit, ingestWindow, measureWindow, prometheus });
  result.outcomes = outcomes({ client: clientResult, ingest: ingestResult, machine });

  mkdirSync(values['results-dir'], { recursive: true });
  const resultFile = path.join(values['results-dir'], `${runId}.json`);
  writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
  const latency = clientResult?.latencyMs;
  const ingestWindowDuration = ingestResult?.window.httpReqDurationMs;
  log(
    `result: valid ${String(result.validation.valid)}${result.validation.valid ? '' : ` (${result.validation.problems.join('; ')})`}` +
      ` | sut cpu ${result.systemUnderTestCpuCores.toFixed(2)} cores (api ${services.api.cpuCores.toFixed(2)}, gateway ${services.gateway.cpuCores.toFixed(2)}, redis ${services.redis.cpuCores.toFixed(2)}, worker ${services.worker.cpuCores.toFixed(2)})` +
      (machine?.busyCores == null ? '' : ` | vm ${machine.busyCores.toFixed(2)} of ${String(machine.cpus)} cores`) +
      (clientResult ? ` | requests ${clientResult.perSecond.requests.toFixed(1)}/s` : '') +
      (latency ? ` | latency p50 ${String(latency.p50)} p95 ${String(latency.p95)} p99 ${String(latency.p99)} ms` : '') +
      (ingestWindowDuration ? ` | ingest window p95 ${ingestWindowDuration.p95.toFixed(2)} p99 ${ingestWindowDuration.p99.toFixed(2)} ms, dropped ${String(ingestResult.droppedIterations)}` : '') +
      (typeof prometheus?.eventLoopP99MaxMsByRole?.api === 'number' ? ` | api event loop p99 max ${prometheus.eventLoopP99MaxMsByRole.api.toFixed(1)} ms` : '') +
      ` | ${resultFile}`,
  );
}

await main();
