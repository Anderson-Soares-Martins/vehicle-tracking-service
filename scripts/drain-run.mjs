import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { drainFinished, windowRates } from './lib/drain-analysis.mjs';
import { composeOverride, parseServiceEnv } from './lib/service-env.mjs';
import { createStack, project, tryOrNull } from './lib/stack.mjs';

const { fetch } = globalThis;
const workerMetricsUrl = `http://127.0.0.1:${process.env.WORKER_PORT ?? '3300'}/metrics`;
const modes = ['row', 'batch', 'copy'];
const tables = ['plain', 'hypertable'];
const hypertableIndexes = ['default', 'key-only'];
const pollEveryMs = 250;

const { values } = parseArgs({
  options: {
    mode: { type: 'string' },
    label: { type: 'string' },
    'results-dir': { type: 'string', default: path.join('docs', 'experiments', 'raw', 'E02') },
    positions: { type: 'string', default: '1000000' },
    vehicles: { type: 'string', default: '10000' },
    vus: { type: 'string', default: '200' },
    'kill-at': { type: 'string' },
    table: { type: 'string' },
    'step-ms': { type: 'string', default: '5000' },
    'hypertable-indexes': { type: 'string', default: 'default' },
    'timeout-seconds': { type: 'string', default: '3600' },
  },
});

if (!modes.includes(values.mode ?? '') || (values.table !== undefined && !tables.includes(values.table)) || !hypertableIndexes.includes(values['hypertable-indexes'])) {
  process.stderr.write(
    `usage: node scripts/drain-run.mjs --mode ${modes.join('|')} --label <label> [--positions N] [--kill-at 0.5] [--table ${tables.join('|')}] [--hypertable-indexes ${hypertableIndexes.join('|')}] [--step-ms 5000]\n`,
  );
  process.exit(2);
}

const positions = Number(values.positions);
const killAt = values['kill-at'] === undefined ? null : Number(values['kill-at']);
const label = values.label ?? values.mode;

function log(message) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

function metricSum(text, name) {
  let total = null;
  for (const line of text.split('\n')) {
    if (line.startsWith(`${name}{`) || line.startsWith(`${name} `)) {
      total = (total ?? 0) + Number(line.slice(line.lastIndexOf(' ') + 1));
    }
  }
  return total;
}

async function workerReading() {
  const response = await fetch(workerMetricsUrl);
  if (!response.ok) {
    throw new Error(`worker metrics answered ${String(response.status)}`);
  }
  const text = await response.text();
  return {
    atMs: Date.now(),
    rows: metricSum(text, 'tracking_db_batch_size_sum') ?? 0,
    batches: metricSum(text, 'tracking_db_batch_size_count') ?? 0,
    writeSeconds: metricSum(text, 'tracking_db_write_duration_seconds_sum') ?? 0,
    cpuSeconds: metricSum(text, 'process_cpu_seconds_total'),
    deadLetters: metricSum(text, 'tracking_dead_letter_total') ?? 0,
    startedAt: metricSum(text, 'process_start_time_seconds'),
  };
}

function startCgroupSampler(service) {
  const samples = [];
  const child = spawn(
    'docker',
    ['compose', '-p', project, ...composeFileArgs, 'exec', '-T', service, 'sh', '-c', 'while :; do grep usage_usec /sys/fs/cgroup/cpu.stat; sleep 0.25; done'],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const micros = /usage_usec (\d+)/.exec(line)?.[1];
      if (micros) {
        samples.push({ atMs: Date.now(), value: Number(micros) / 1e6 });
      }
    }
  });
  return {
    samples,
    stop: () => {
      child.kill('SIGTERM');
    },
  };
}

async function groups() {
  const text = await stack.redisCli('--json', 'xinfo', 'groups', 'positions');
  return Object.fromEntries(JSON.parse(text).map((group) => [group.name, { pending: group.pending, lag: group.lag }]));
}

async function recreateTable(table) {
  const migration = readFileSync('src/infra/database/migrations/001_vehicle_positions.sql', 'utf8');
  await stack.psql(`DROP TABLE IF EXISTS vehicle_positions; ${migration}`);
  if (table === 'hypertable') {
    const createDefaultIndexes = values['hypertable-indexes'] === 'default' ? 'true' : 'false';
    await stack.psql(
      `CREATE EXTENSION IF NOT EXISTS timescaledb; SELECT create_hypertable('vehicle_positions', by_range('recorded_at', INTERVAL '1 hour'), create_default_indexes => ${createDefaultIndexes})`,
    );
  }
}

async function tableShape() {
  const timescale = Number(await stack.psql("select count(*) from pg_extension where extname = 'timescaledb'")) === 1;
  const hypertable = timescale && Number(await stack.psql("select count(*) from timescaledb_information.hypertables where hypertable_name = 'vehicle_positions'")) === 1;
  const chunks = hypertable ? Number(await stack.psql("select count(*) from show_chunks('vehicle_positions')")) : null;
  const bytes = Number(await stack.psql(hypertable ? "select hypertable_size('vehicle_positions')" : "select pg_total_relation_size('vehicle_positions')"));
  const indexes = (await stack.psql("select string_agg(indexname, ',' order by indexname) from pg_indexes where tablename = 'vehicle_positions'")).split(',');
  return { hypertable, chunks, bytes, indexes };
}

async function databaseCounters() {
  const [walPosition, nextTransactionId, rows] = (
    await stack.psql("select pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0'), pg_snapshot_xmax(pg_current_snapshot()), (select count(*) from vehicle_positions)")
  )
    .split('|')
    .map(Number);
  return { walPosition, nextTransactionId, rows };
}

async function redisCpuSeconds() {
  const text = await stack.redisCli('info', 'cpu');
  const read = (name) => Number(new RegExp(`${name}:([\\d.]+)`).exec(text)?.[1] ?? Number.NaN);
  return read('used_cpu_sys') + read('used_cpu_user');
}

async function preload(runId) {
  const startedAt = Date.now();
  const k6Args = [
    'compose', '-p', project, ...composeFileArgs, '--profile', 'load', 'run', '--rm', '--no-deps', '--name', `vt-k6-${runId}`,
    '-e', `PRELOAD_POSITIONS=${String(positions)}`, '-e', `PRELOAD_VEHICLES=${values.vehicles}`, '-e', `PRELOAD_VUS=${values.vus}`, '-e', `PRELOAD_STEP_MS=${values['step-ms']}`,
    'k6', 'run', '--quiet', '--tag', `testid=${runId}`, '--summary-export', `/results/${runId}/summary.json`, '/load/preload.js',
  ];
  const exitCode = await new Promise((resolve) => {
    const child = spawn('docker', k6Args, { stdio: 'ignore' });
    child.on('close', resolve);
  });
  return { exitCode, seconds: (Date.now() - startedAt) / 1000 };
}

async function settled(rowsWritten, killed) {
  const state = await tryOrNull(groups);
  if (!state) {
    return false;
  }
  const { pending, lag } = state.history;
  const rowsInTable = killed && pending + lag === 0 ? await tryOrNull(async () => Number(await stack.psql('select count(*) from vehicle_positions'))) : null;
  return drainFinished({ positions, pending, lag, killed, rowsWritten, rowsInTable });
}

async function drain() {
  const progress = [];
  const workerCpu = [];
  let offsetRows = 0;
  let offsetCpu = 0;
  let lastReading = null;
  let killed = false;
  let deadLetters = 0;
  const startedAt = Date.now();
  await stack.compose('start', 'worker');
  const deadline = startedAt + Number(values['timeout-seconds']) * 1000;
  while (Date.now() < deadline) {
    const reading = await tryOrNull(workerReading);
    if (reading) {
      if (lastReading && reading.startedAt !== lastReading.startedAt) {
        offsetRows += lastReading.rows;
        offsetCpu += lastReading.cpuSeconds ?? 0;
        deadLetters += lastReading.deadLetters;
      }
      lastReading = reading;
      const rows = offsetRows + reading.rows;
      progress.push({ atMs: reading.atMs, value: rows });
      if (reading.cpuSeconds !== null) {
        workerCpu.push({ atMs: reading.atMs, value: offsetCpu + reading.cpuSeconds });
      }
      if (killAt !== null && !killed && rows >= positions * killAt) {
        killed = true;
        log(`killing the worker with SIGKILL at ${String(rows)} rows`);
        await stack.compose('kill', '-s', 'SIGKILL', 'worker');
        await stack.compose('start', 'worker');
      }
      if ((killed || rows >= positions) && (await settled(rows, killed))) {
        break;
      }
    } else if (killed && (await settled(null, killed))) {
      break;
    }
    await delay(pollEveryMs);
  }
  const finishedAt = Date.now();
  deadLetters += lastReading?.deadLetters ?? 0;
  return { startedAt, finishedAt, progress, workerCpu, lastReading, killed, deadLetters, timedOut: finishedAt >= deadline };
}

const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
const runId = `drain-${label}-${stamp}`;
const localDir = path.join('.local', 'experiments', runId);
mkdirSync(localDir, { recursive: true });
const overrideFile = path.join(localDir, 'compose.override.yml');
writeFileSync(overrideFile, composeOverride(parseServiceEnv([`worker:HISTORY_WRITE_MODE=${values.mode}`], ['api', 'worker', 'gateway'])));
const composeFileArgs = ['-f', 'docker-compose.yml', '-f', overrideFile];
const stack = createStack(composeFileArgs);

async function main() {
  log(`run ${runId}: mode ${values.mode}, ${String(positions)} positions`);
  const environment = await stack.collectEnvironment();
  environment.postgresSettings = Object.fromEntries(
    (
      await stack.psql(
        "select name, setting || coalesce(unit, '') from pg_settings where name in ('synchronous_commit', 'fsync', 'wal_level', 'shared_buffers', 'max_wal_size', 'checkpoint_timeout', 'wal_compression', 'full_page_writes', 'work_mem', 'shared_preload_libraries') order by name",
      )
    )
      .split('\n')
      .map((line) => line.split('|')),
  );

  log('resetting state: truncate positions, flush redis, recreate api, worker and gateway');
  await stack.psql('truncate vehicle_positions');
  if (values.table) {
    log(`recreating the history table as ${values.table}`);
    await recreateTable(values.table);
  }
  await stack.redisCli('flushall');
  await stack.compose('up', '-d', '--wait', '--no-deps', '--force-recreate', 'api', 'worker', 'gateway');
  const writeMode = (await stack.compose('exec', '-T', 'worker', 'printenv', 'HISTORY_WRITE_MODE')).trim();
  await stack.compose('stop', 'worker');

  log('preloading the queue with the worker stopped');
  const preloadResult = await preload(runId);
  const afterPreload = await groups();
  const streamLength = Number(await stack.redisCli('xlen', 'positions'));
  log(`preload: k6 exited with ${String(preloadResult.exitCode)} in ${String(preloadResult.seconds)} s; history lag ${String(afterPreload.history.lag)}, stream length ${String(streamLength)}`);
  await stack.redisCli('xgroup', 'setid', 'positions', 'realtime', '$');
  await tryOrNull(() => stack.psql('checkpoint'));

  const before = { database: await databaseCounters(), redisCpuSeconds: await redisCpuSeconds() };
  const postgresCpu = startCgroupSampler('postgres');
  await delay(1_000);
  log('starting the worker');
  const drained = await drain();
  await delay(1_000);
  postgresCpu.stop();
  const after = { database: await databaseCounters(), redisCpuSeconds: await redisCpuSeconds(), groups: await groups(), table: await tableShape() };
  log(`drain finished in ${String((drained.finishedAt - drained.startedAt) / 1000)} s; rows in table ${String(after.database.rows)}`);

  const rowsWritten = after.database.rows - before.database.rows;
  const window = drained.killed ? null : windowRates({ progress: drained.progress, total: positions, from: 0.1, to: 0.9, cpu: { postgres: postgresCpu.samples, worker: drained.workerCpu } });
  const firstRowAtMs = drained.progress.find((sample) => sample.value > 0)?.atMs ?? null;
  const reachedAllAtMs = drained.progress.find((sample) => sample.value >= positions)?.atMs ?? null;
  const validation = {
    writeModeInContainer: writeMode,
    preloadedHistoryLag: afterPreload.history.lag,
    rowsInTable: after.database.rows,
    deadLetters: drained.deadLetters,
    historyPendingAfter: after.groups.history.pending,
    historyLagAfter: after.groups.history.lag,
    timedOut: drained.timedOut,
    hypertable: after.table.hypertable,
  };
  validation.valid =
    writeMode === values.mode &&
    afterPreload.history.lag === positions &&
    after.database.rows === positions &&
    drained.deadLetters === 0 &&
    after.groups.history.pending + after.groups.history.lag === 0 &&
    !drained.timedOut &&
    (values.table === undefined || after.table.hypertable === (values.table === 'hypertable'));

  const result = {
    runId,
    label,
    mode: values.mode,
    positions,
    vehicles: Number(values.vehicles),
    killAt,
    table: values.table ?? null,
    hypertableIndexes: values.table === 'hypertable' ? values['hypertable-indexes'] : null,
    stepMs: Number(values['step-ms']),
    environment,
    preload: { ...preloadResult, streamLength, groups: afterPreload },
    drain: {
      startCommandToFirstRowSeconds: firstRowAtMs === null ? null : (firstRowAtMs - drained.startedAt) / 1000,
      startCommandToAllRowsSeconds: reachedAllAtMs === null ? null : (reachedAllAtMs - drained.startedAt) / 1000,
      window,
      batches: drained.lastReading?.batches ?? null,
      averageBatchSize: drained.lastReading?.batches ? drained.lastReading.rows / drained.lastReading.batches : null,
      writeSecondsTotal: drained.lastReading?.writeSeconds ?? null,
      walBytesPerRow: rowsWritten > 0 ? (after.database.walPosition - before.database.walPosition) / rowsWritten : null,
      writeTransactions: after.database.nextTransactionId - before.database.nextTransactionId,
      table: after.table,
      redisCpuSeconds: after.redisCpuSeconds - before.redisCpuSeconds,
      postgresCpuSamples: postgresCpu.samples.length,
    },
    validation,
  };
  const resultFile = path.join(values['results-dir'], `${runId}.json`);
  mkdirSync(path.dirname(resultFile), { recursive: true });
  writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(path.join(localDir, 'progress.json'), JSON.stringify({ progress: drained.progress, workerCpu: drained.workerCpu, postgresCpu: postgresCpu.samples }));
  log(
    `result: valid ${String(validation.valid)} | ${window ? `${window.rowsPerSecond.toFixed(0)} rows/s, postgres ${String(window.cpuMsPerThousandRows.postgres?.toFixed(1))} ms cpu/1k rows, worker ${String(window.cpuMsPerThousandRows.worker?.toFixed(1))} ms cpu/1k rows` : 'no window'} | wal ${String(result.drain.walBytesPerRow?.toFixed(0))} B/row | ${resultFile}`,
  );
}

await main();
