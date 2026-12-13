import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { parseReplicas, replicaOverride } from './lib/replicas.mjs';
import { composeOverride } from './lib/service-env.mjs';
import { createStack, project, tryOrNull } from './lib/stack.mjs';
import { readAttendantSecret, signAttendantToken } from './sign-attendant-token.mjs';

const { fetch } = globalThis;
const clients = ['none', 'ws', 'sse', 'poll'];
const fanouts = ['fleet', 'broadcast'];
const tokenScopes = ['fleet', 'all'];
const fleets = ['SIM01', 'SIM02', 'SIM03', 'SIM04', 'SIM05', 'SIM06', 'SIM07', 'SIM08', 'SIM09', 'SIM10'];
const measuredServices = ['api', 'gateway', 'redis', 'worker', 'postgres'];
const systemUnderTest = ['api', 'gateway', 'redis'];
const settleSeconds = 15;
const maxShardUtilization = 0.8;
const gatewayMetricsUrl = `http://127.0.0.1:${process.env.GATEWAY_PORT ?? '3200'}/metrics`;

const { values } = parseArgs({
  options: {
    client: { type: 'string' },
    fanout: { type: 'string', default: 'fleet' },
    'token-scope': { type: 'string', default: 'fleet' },
    monitors: { type: 'string', default: '500' },
    vehicles: { type: 'string', default: '10000' },
    shards: { type: 'string', default: '6' },
    'ramp-seconds': { type: 'string', default: '20' },
    'warmup-seconds': { type: 'string', default: '30' },
    seconds: { type: 'string', default: '120' },
    gateways: { type: 'string', default: '1' },
    label: { type: 'string' },
    'results-dir': { type: 'string', default: path.join('docs', 'experiments', 'raw', 'E01') },
  },
});

const replicas = tryParseReplicas();
if (!clients.includes(values.client ?? '') || !fanouts.includes(values.fanout) || !tokenScopes.includes(values['token-scope']) || replicas === null) {
  process.stderr.write(
    `usage: node scripts/stream-run.mjs --client ${clients.join('|')} [--fanout ${fanouts.join('|')}] [--token-scope ${tokenScopes.join('|')}] [--monitors 500] [--vehicles 10000] [--seconds 120] [--gateways 1-8] --label <label>\n`,
  );
  process.exit(2);
}
const gatewayCount = replicas.gateway ?? 1;

function tryParseReplicas() {
  try {
    return parseReplicas([`gateway=${values.gateways}`], ['gateway']);
  } catch {
    return null;
  }
}

const label = values.label ?? values.client;
const rampSeconds = Number(values['ramp-seconds']);
const warmupSeconds = Number(values['warmup-seconds']);
const windowSeconds = Number(values.seconds);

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

const metricsFromInside = "fetch('http://127.0.0.1:3000/metrics').then(async (response) => { if (!response.ok) process.exit(1); process.stdout.write(await response.text()); })";

async function gatewayMetricTexts() {
  if (gatewayCount === 1) {
    return [await (await fetch(gatewayMetricsUrl)).text()];
  }
  return Promise.all(Array.from({ length: gatewayCount }, (_unused, index) => stack.compose('exec', '-T', '--index', String(index + 1), 'gateway', 'node', '-e', metricsFromInside)));
}

async function gatewayCounters() {
  const texts = await gatewayMetricTexts();
  const text = texts.join('\n');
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
  const counters = Object.fromEntries(names.map((name) => [name, metricValues(text, name)]));
  counters.replicaConnections = Object.fromEntries(texts.map((replicaText, index) => [String(index + 1), metricValues(replicaText, 'tracking_ws_connections_active').total ?? 0]));
  return counters;
}

async function serviceReading(service) {
  const count = service === 'gateway' ? gatewayCount : 1;
  const replicaReadings = await Promise.all(Array.from({ length: count }, (_unused, index) => replicaReading(service, index + 1)));
  const sum = (key) => replicaReadings.reduce((total, reading) => total + reading[key], 0);
  return { atMs: Date.now(), cpuSeconds: sum('cpuSeconds'), rxBytes: sum('rxBytes'), txBytes: sum('txBytes'), replicas: replicaReadings };
}

async function replicaReading(service, index) {
  const text = await stack.compose(
    'exec', '-T', '--index', String(index), service, 'sh', '-c',
    'grep usage_usec /sys/fs/cgroup/cpu.stat; cat /sys/class/net/eth0/statistics/rx_bytes /sys/class/net/eth0/statistics/tx_bytes',
  );
  const [usage, rx, tx] = text.trim().split('\n');
  return { atMs: Date.now(), cpuSeconds: Number(/usage_usec (\d+)/.exec(usage)?.[1]) / 1e6, rxBytes: Number(rx), txBytes: Number(tx) };
}

async function snapshot() {
  const [services, gateway] = await Promise.all([
    Promise.all(measuredServices.map(async (service) => [service, await serviceReading(service)])),
    tryOrNull(gatewayCounters),
  ]);
  return { atMs: Date.now(), services: Object.fromEntries(services), gateway };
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
      replicaCpuCores: end.replicas.map((reading, index) => (reading.cpuSeconds - start.replicas[index].cpuSeconds) / seconds),
    };
  }
  return rates;
}

async function writeTokens(tokensFile) {
  const secret = readAttendantSecret(path.join('.local', 'attendant-jwt-secret'));
  const tokens = {};
  const allFleetsToken =
    values['token-scope'] === 'all' ? await signAttendantToken({ fleetIds: fleets, subject: 'stream-all', expiresIn: '2h', secret }) : null;
  for (const fleetId of fleets) {
    tokens[fleetId] = allFleetsToken ?? (await signAttendantToken({ fleetIds: [fleetId], subject: `stream-${fleetId}`, expiresIn: '2h', secret }));
  }
  writeFileSync(tokensFile, `${JSON.stringify(tokens)}\n`, { mode: 0o600 });
}

function startIngest(runId) {
  const totalSeconds = settleSeconds + rampSeconds + warmupSeconds + windowSeconds + 15;
  const args = [
    'compose', '-p', project, ...composeFileArgs, '--profile', 'load', 'run', '--rm', '--no-deps', '--name', `vt-k6-${runId}`,
    '-e', `VEHICLE_STAGES=${values.vehicles}`, '-e', `STAGE_MINUTES=${String(totalSeconds / 60)}`,
    'k6', 'run', '--quiet', '--tag', `testid=${runId}`, '--summary-export', `/results/${runId}/k6-summary.json`, '/load/ingest-steady.js',
  ];
  const child = spawn('docker', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  return { exited: new Promise((resolve) => child.on('close', (code) => resolve({ code, stderr: stderr.slice(-4000) }))) };
}

function startClient(runId) {
  const args = [
    'compose', '-p', project, ...composeFileArgs, '--profile', 'load', 'run', '--rm', '--no-deps', '--name', `vt-monitors-${runId}`,
    'stream-monitors',
    '--mode', values.client, '--monitors', values.monitors, '--shards', values.shards,
    '--ramp-seconds', String(rampSeconds), '--warmup-seconds', String(warmupSeconds), '--seconds', String(windowSeconds),
    '--tokens', `/results/${runId}/tokens.json`, '--out', `/results/${runId}/client.json`,
    ...(gatewayCount > 1 ? ['--spread-gateways'] : []),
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

function ingestSummary(summaryFile) {
  if (!existsSync(summaryFile)) {
    return null;
  }
  const metrics = JSON.parse(readFileSync(summaryFile, 'utf8')).metrics ?? {};
  return {
    iterations: metrics.iterations?.count ?? null,
    droppedIterations: metrics.dropped_iterations?.count ?? 0,
    httpReqFailedRate: metrics.http_req_failed?.value ?? null,
    httpReqDurationMs: metrics.http_req_duration ? { p95: metrics.http_req_duration['p(95)'], p99: metrics.http_req_duration['p(99)'] } : null,
  };
}

function validate({ gatewayEnvironment, client, ingest, ingestExit, gatewayAtStart }) {
  const problems = [];
  if (gatewayEnvironment.length !== gatewayCount) {
    problems.push(`${String(gatewayEnvironment.length)} gateway replicas running, expected ${String(gatewayCount)}`);
  }
  for (const replica of gatewayEnvironment) {
    if (replica.FANOUT_MODE !== values.fanout || replica.SSE_ENABLED !== 'true') {
      problems.push(`gateway ${String(replica.index)} ran with FANOUT_MODE=${replica.FANOUT_MODE} SSE_ENABLED=${replica.SSE_ENABLED}`);
    }
  }
  if (gatewayCount > 1 && values.client === 'ws') {
    const expected = Number(values.monitors) / gatewayCount;
    const connections = Object.values(gatewayAtStart?.replicaConnections ?? {});
    if (connections.length !== gatewayCount || connections.some((count) => count !== expected)) {
      problems.push(`connections per gateway replica at the window start ${JSON.stringify(gatewayAtStart?.replicaConnections ?? null)}, expected ${String(expected)} each`);
    }
  }
  if (![0, 99].includes(ingestExit.code)) {
    problems.push(`k6 ingest exited with ${String(ingestExit.code)}`);
  }
  if (ingest === null || ingest.droppedIterations > 0) {
    problems.push(`ingest dropped ${String(ingest?.droppedIterations ?? 'unknown')} iterations`);
  }
  if (values.client !== 'none') {
    const monitors = Number(values.monitors);
    if (client === null) {
      problems.push('no client result');
    } else {
      if (client.connections.opened !== monitors || client.connections.connectFailures > 0 || client.connections.closedEarly > 0) {
        problems.push(`client connections ${JSON.stringify(client.connections)}`);
      }
      const busiest = Math.max(...client.client.shards.map((shard) => shard.eventLoopUtilization));
      if (busiest >= maxShardUtilization) {
        problems.push(`client shard event loop utilization ${busiest.toFixed(2)}`);
      }
      if (values.fanout === 'fleet' && client.window.foreignPositions > 0) {
        problems.push(`${String(client.window.foreignPositions)} positions of other fleets with the fleet fan-out`);
      }
      const foreignPerOwn = client.window.ownPositions === 0 ? 0 : client.window.foreignPositions / client.window.ownPositions;
      if (values.fanout === 'broadcast' && values['token-scope'] === 'all' && (foreignPerOwn < 8 || foreignPerOwn > 10)) {
        problems.push(`other fleets per own fleet ${foreignPerOwn.toFixed(2)} with the broadcast fan-out, expected 8 to 10`);
      }
    }
  }
  return { valid: problems.length === 0, problems };
}

const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
const runId = `stream-${label}-${stamp}`;
const localDir = path.join('.local', 'experiments', runId);
mkdirSync(localDir, { recursive: true });
const overrideFile = path.join(localDir, 'compose.override.yml');
writeFileSync(overrideFile, composeOverride({ gateway: { SSE_ENABLED: 'true', FANOUT_MODE: values.fanout } }));
const composeFileArgs = ['-f', 'docker-compose.yml', '-f', overrideFile];
const scaling = replicaOverride(replicas);
if (scaling !== null) {
  const scalingFile = path.join(localDir, 'compose.replicas.yml');
  writeFileSync(scalingFile, scaling);
  composeFileArgs.push('-f', scalingFile);
}
const stack = createStack(composeFileArgs);

async function main() {
  log(`run ${runId}: client ${values.client}, fan-out ${values.fanout}, tokens ${values['token-scope']}, ${values.monitors} monitors, ${values.vehicles} vehicles`);
  const environment = await stack.collectEnvironment();
  await writeTokens(path.join(localDir, 'tokens.json'));

  log('resetting state: truncate positions, flush redis, recreate api, worker and gateway');
  await stack.psql('truncate vehicle_positions');
  await stack.redisCli('flushall');
  await stack.compose('up', '-d', '--wait', '--no-deps', '--force-recreate', 'api', 'worker', 'gateway');
  const runningGateways = (await stack.containerIds('gateway')).length;
  const gatewayEnvironment = await Promise.all(
    Array.from({ length: runningGateways }, async (_unused, offset) => {
      const index = String(offset + 1);
      return {
        index: offset + 1,
        FANOUT_MODE: (await stack.compose('exec', '-T', '--index', index, 'gateway', 'printenv', 'FANOUT_MODE')).trim(),
        SSE_ENABLED: (await stack.compose('exec', '-T', '--index', index, 'gateway', 'printenv', 'SSE_ENABLED')).trim(),
      };
    }),
  );

  log(`starting the ingest: ${values.vehicles} vehicles every 5 s`);
  const ingest = startIngest(runId);
  await delay(settleSeconds * 1000);

  let before;
  let after;
  let client = null;
  if (values.client === 'none') {
    await delay((rampSeconds + warmupSeconds) * 1000);
    before = await snapshot();
    log('measuring');
    await delay(windowSeconds * 1000);
    after = await snapshot();
  } else {
    log(`starting ${values.monitors} ${values.client} monitors`);
    client = startClient(runId);
    await client.mark('measure-start');
    before = await snapshot();
    log('measuring');
    await client.mark('measure-end');
    after = await snapshot();
  }
  log('window closed, waiting for the client and the ingest to finish');
  const clientExit = client === null ? null : await client.exited;
  const ingestExit = await ingest.exited;
  const clientFile = path.join(localDir, 'client.json');
  const clientResult = existsSync(clientFile) ? JSON.parse(readFileSync(clientFile, 'utf8')) : null;
  const ingestResult = ingestSummary(path.join(localDir, 'k6-summary.json'));

  const services = serviceRates(before, after);
  const gatewayDelta = difference(after.gateway, before.gateway);
  const result = {
    runId,
    label,
    arm: {
      client: values.client,
      fanout: values.fanout,
      tokenScope: values['token-scope'],
      monitors: values.client === 'none' ? 0 : Number(values.monitors),
      vehicles: Number(values.vehicles),
      shards: Number(values.shards),
      rampSeconds,
      warmupSeconds,
      windowSeconds,
      gateways: gatewayCount,
    },
    environment,
    gatewayEnvironment,
    window: { fromMs: before.atMs, toMs: after.atMs, seconds: (after.atMs - before.atMs) / 1000 },
    services,
    systemUnderTestCpuCores: systemUnderTest.reduce((total, service) => total + services[service].cpuCores, 0),
    gateway: gatewayDelta,
    gatewayReplicaConnectionsAtStart: before.gateway?.replicaConnections ?? null,
    client: clientResult,
    clientExit: clientExit === null ? null : { code: clientExit.code, stderr: clientExit.stderr },
    ingest: ingestResult,
    ingestExit: { code: ingestExit.code, stderr: ingestExit.stderr },
  };
  result.validation = validate({ gatewayEnvironment, client: clientResult, ingest: ingestResult, ingestExit, gatewayAtStart: before.gateway });

  mkdirSync(values['results-dir'], { recursive: true });
  const resultFile = path.join(values['results-dir'], `${runId}.json`);
  writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
  const latency = clientResult?.latencyMs;
  log(
    `result: valid ${String(result.validation.valid)}${result.validation.valid ? '' : ` (${result.validation.problems.join('; ')})`} | sut cpu ${result.systemUnderTestCpuCores.toFixed(2)} cores` +
      ` (api ${services.api.cpuCores.toFixed(2)}, gateway ${services.gateway.cpuCores.toFixed(2)}, redis ${services.redis.cpuCores.toFixed(2)})` +
      (latency ? ` | latency p50 ${String(latency.p50)} p95 ${String(latency.p95)} p99 ${String(latency.p99)} ms` : '') +
      (clientResult?.network ? ` | client rx ${(clientResult.network.rxBytes / clientResult.windowSeconds / 1e6).toFixed(2)} MB/s` : '') +
      ` | ${resultFile}`,
  );
}

await main();
