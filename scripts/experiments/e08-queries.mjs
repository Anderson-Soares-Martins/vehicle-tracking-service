import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { median } from '../lib/experiment-runs.mjs';
import { createStack, project } from '../lib/stack.mjs';

const { values } = parseArgs({
  options: {
    label: { type: 'string' },
    'results-dir': { type: 'string', default: path.join('docs', 'experiments', 'raw', 'E08', 'queries') },
    seconds: { type: 'string', default: '30' },
    'warmup-seconds': { type: 'string', default: '10' },
    clients: { type: 'string', default: '4' },
    compress: { type: 'boolean', default: false },
  },
});

const composeFileArgs = ['-f', 'docker-compose.yml'];
const stack = createStack(composeFileArgs);
const pgbenchDir = '/tmp/e08';

function log(message) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

function postgresShell(script, input = '') {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'docker',
      ['compose', '-p', project, ...composeFileArgs, 'exec', '-T', 'postgres', 'sh', '-c', script],
      { maxBuffer: 256 * 1024 * 1024 },
      (error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout)),
    );
    child.stdin.end(input);
  });
}

async function isHypertable() {
  const extension = Number(await stack.psql("select count(*) from pg_extension where extname = 'timescaledb'"));
  if (extension === 0) {
    return false;
  }
  return Number(await stack.psql("select count(*) from timescaledb_information.hypertables where hypertable_name = 'vehicle_positions'")) === 1;
}

async function sizes(hypertable) {
  if (hypertable) {
    const [tableBytes, indexBytes, toastBytes, totalBytes] = (await stack.psql("select table_bytes, index_bytes, toast_bytes, total_bytes from hypertable_detailed_size('vehicle_positions')"))
      .split('|')
      .map(Number);
    const chunks = Number(await stack.psql("select count(*) from show_chunks('vehicle_positions')"));
    return { tableBytes, indexBytes, toastBytes, totalBytes, chunks };
  }
  const [tableBytes, indexBytes, toastBytes, totalBytes] = (
    await stack.psql(
      "select pg_relation_size('vehicle_positions'), pg_indexes_size('vehicle_positions'), coalesce(pg_total_relation_size(nullif(reltoastrelid, 0)), 0), pg_total_relation_size('vehicle_positions') from pg_class where relname = 'vehicle_positions'",
    )
  )
    .split('|')
    .map(Number);
  return { tableBytes, indexBytes, toastBytes, totalBytes, chunks: null };
}

const selectHistory = `SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, speed_kmh, heading, recorded_at
  FROM vehicle_positions
  WHERE vehicle_id = :vehicle
    AND recorded_at >= :from_at::timestamptz
    AND recorded_at < :to_at::timestamptz
    AND (NULL::timestamptz IS NULL OR recorded_at > NULL::timestamptz)
  ORDER BY recorded_at
  LIMIT :rows;`;

function benchScript({ vehicles, spanStartEpoch, spanSeconds, windowSeconds, rows }) {
  const lastStart = Math.max(0, spanSeconds - windowSeconds);
  return [
    `\\set n random(1, ${String(vehicles)})`,
    `\\set offset random(0, ${String(lastStart)})`,
    `\\set fromEpoch ${String(spanStartEpoch)} + :offset`,
    `\\set toEpoch :fromEpoch + ${String(windowSeconds)}`,
    `\\set rows ${String(rows)}`,
    'SELECT vehicle_id AS vehicle, to_timestamp(:fromEpoch) AS from_at, to_timestamp(:toEpoch) AS to_at FROM e08_vehicles WHERE n = :n \\gset',
    selectHistory.replaceAll('\n', ' ').replaceAll(/\s+/g, ' '),
    '',
  ].join('\n');
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) {
    return null;
  }
  return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)];
}

async function bench(name, script) {
  const file = `${pgbenchDir}/${name}.sql`;
  await postgresShell(`mkdir -p ${pgbenchDir} && rm -f ${pgbenchDir}/${name}_log* && cat > ${file}`, script);
  const common = `pgbench -U tracking -d tracking -n -M extended -c ${values.clients} -j ${values.clients} -f ${file}`;
  await postgresShell(`${common} -T ${values['warmup-seconds']} > /dev/null`);
  const report = await postgresShell(`cd ${pgbenchDir} && ${common} -T ${values.seconds} -r -l --log-prefix=${name}_log`);
  const logText = await postgresShell(`cat ${pgbenchDir}/${name}_log*`);
  const latenciesMs = logText
    .split('\n')
    .filter(Boolean)
    .map((line) => Number(line.split(' ')[2]) / 1000)
    .sort((left, right) => left - right);
  const statementAverageMs = report
    .split('\n')
    .map((line) => /^\s+([\d.]+)\s+\d+\s+(SELECT.*)$/.exec(line))
    .filter(Boolean)
    .map((match) => ({ averageMs: Number(match[1]), statement: match[2].slice(0, 60) }));
  return {
    transactions: latenciesMs.length,
    transactionsPerSecond: Number(/tps = ([\d.]+)/.exec(report)?.[1] ?? Number.NaN),
    latencyMs: {
      p50: median(latenciesMs),
      p95: percentile(latenciesMs, 0.95),
      p99: percentile(latenciesMs, 0.99),
      max: latenciesMs.at(-1) ?? null,
    },
    statementAverageMs,
  };
}

async function queries(span) {
  const base = { vehicles: span.vehicles, spanStartEpoch: span.startEpoch, spanSeconds: span.seconds };
  return {
    hour: await bench('hour', benchScript({ ...base, windowSeconds: 3600, rows: 101 })),
    day: await bench('day', benchScript({ ...base, windowSeconds: 86_400, rows: 1001 })),
  };
}

async function main() {
  const hypertable = await isHypertable();
  const label = values.label ?? (hypertable ? 'hypertable' : 'plain');
  log(`e08 queries: ${label}, hypertable ${String(hypertable)}`);
  await stack.psql('vacuum analyze vehicle_positions');
  await stack.psql(
    'drop table if exists e08_vehicles; create table e08_vehicles as select row_number() over (order by vehicle_id) as n, vehicle_id from (select distinct vehicle_id from vehicle_positions) v; alter table e08_vehicles add primary key (n)',
  );
  const [vehicles, startEpoch, endEpoch, rows] = (
    await stack.psql("select (select count(*) from e08_vehicles), floor(extract(epoch from min(recorded_at))), ceil(extract(epoch from max(recorded_at))), count(*) from vehicle_positions")
  )
    .split('|')
    .map(Number);
  const span = { vehicles, startEpoch, seconds: endEpoch - startEpoch + 1 };
  const result = { label, hypertable, rows, span, sizes: await sizes(hypertable), queries: await queries(span) };
  log(`plain sizes ${JSON.stringify(result.sizes)}; hour p95 ${String(result.queries.hour.latencyMs.p95)} ms; day p95 ${String(result.queries.day.latencyMs.p95)} ms`);

  if (hypertable && values.compress) {
    await stack.psql(
      "alter table vehicle_positions set (timescaledb.compress, timescaledb.compress_segmentby = 'vehicle_id', timescaledb.compress_orderby = 'recorded_at')",
    );
    const startedAt = Date.now();
    await stack.psql("select count(compress_chunk(chunk)) from show_chunks('vehicle_positions') as chunk");
    const compressSeconds = (Date.now() - startedAt) / 1000;
    await stack.psql('vacuum analyze vehicle_positions');
    result.compressed = { compressSeconds, sizes: await sizes(true), queries: await queries(span) };
    log(`compressed in ${String(compressSeconds)} s; sizes ${JSON.stringify(result.compressed.sizes)}; hour p95 ${String(result.compressed.queries.hour.latencyMs.p95)} ms; day p95 ${String(result.compressed.queries.day.latencyMs.p95)} ms`);
  }
  await stack.psql('drop table if exists e08_vehicles');
  result.versions = { timescaledb: await stack.psql("select extversion from pg_extension where extname = 'timescaledb'").catch(() => null) };

  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const resultFile = path.join(values['results-dir'], `e08-queries-${label}-${stamp}.json`);
  mkdirSync(path.dirname(resultFile), { recursive: true });
  writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`);
  log(`wrote ${resultFile}`);
}

await main();
