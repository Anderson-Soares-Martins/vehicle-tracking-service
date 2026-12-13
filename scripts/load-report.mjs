import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { 'results-dir': { type: 'string', default: 'docs/experiments/raw' } },
});

const scenario = positionals[0];
if (!scenario) {
  process.stderr.write('usage: npm run load:report -- <scenario> [--results-dir dir]\n');
  process.exit(2);
}

const directory = path.join(values['results-dir'], scenario);
const runs = readdirSync(directory)
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => JSON.parse(readFileSync(path.join(directory, file), 'utf8')));

if (runs.length === 0) {
  process.stderr.write(`no runs in ${directory}\n`);
  process.exit(1);
}

function median(numbers) {
  const finite = numbers.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((left, right) => left - right);
  if (finite.length === 0) {
    return null;
  }
  const middle = Math.floor(finite.length / 2);
  return finite.length % 2 === 1 ? finite[middle] : (finite[middle - 1] + finite[middle]) / 2;
}

function format(value, decimals = 1) {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '-';
  }
  return value.toLocaleString('pt-BR', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

const mib = 1024 * 1024;
const roles = ['api', 'worker', 'gateway'];

function k6Trend(run, metric, stat) {
  return run.k6.metrics[metric]?.[stat] ?? null;
}

function k6Count(run, metric) {
  return run.k6.metrics[metric]?.count ?? null;
}

function clientMetric(segmentName) {
  if (segmentName.startsWith('steady_')) {
    return `http_req_duration{scenario:${segmentName}}`;
  }
  if (segmentName === 'hold' || segmentName === 'steady' || segmentName === 'warmup') {
    return 'http_req_duration{scenario:ingest}';
  }
  return 'http_req_duration{name:POST /v1/positions}';
}

function rowsFor(segmentName) {
  const client = clientMetric(segmentName);
  const segment = (run) => run.segments[segmentName] ?? {};
  const rows = [
    ['Aceitas por segundo (api)', (run) => segment(run).acceptedPerSecond, 0],
    ['Gravadas por segundo (worker)', (run) => segment(run).rowsWrittenPerSecond, 0],
    ['Ingestão no cliente k6: mediana (ms)', (run) => k6Trend(run, client, 'med'), 2],
    ['Ingestão no cliente k6: p95 (ms)', (run) => k6Trend(run, client, 'p(95)'), 2],
    ['Ingestão no cliente k6: p99 (ms)', (run) => k6Trend(run, client, 'p(99)'), 2],
    ['Ingestão no cliente k6: máx. (ms)', (run) => k6Trend(run, client, 'max'), 1],
    ['Ingestão na api: p50 (ms)', (run) => segment(run).ingestP50Ms, 2],
    ['Ingestão na api: p95 (ms)', (run) => segment(run).ingestP95Ms, 2],
    ['Ingestão na api: p99 (ms)', (run) => segment(run).ingestP99Ms, 2],
    ['Ingestão na api: fração < 50 ms (%)', (run) => (segment(run).ingestShareUnder50Ms ?? Number.NaN) * 100, 3],
    ['Ingestão na api: fração < 150 ms (%)', (run) => (segment(run).ingestShareUnder150Ms ?? Number.NaN) * 100, 3],
    ['INSERT: p50 (ms)', (run) => segment(run).insertP50Ms, 1],
    ['INSERT: p95 (ms)', (run) => segment(run).insertP95Ms, 1],
    ['INSERT: p99 (ms)', (run) => segment(run).insertP99Ms, 1],
    ['Lote médio do INSERT (posições)', (run) => segment(run).averageBatchSize, 0],
    ['Fila history: máximo', (run) => segment(run).queuePendingMax?.history, 0],
    ['Ponta a ponta no gateway: p50 (ms)', (run) => segment(run).e2eP50Ms, 1],
    ['Ponta a ponta no gateway: p95 (ms)', (run) => segment(run).e2eP95Ms, 1],
    ['Ponta a ponta no gateway: p99 (ms)', (run) => segment(run).e2eP99Ms, 1],
    ['Mensagens WebSocket enviadas por segundo', (run) => segment(run).wsMessagesSentPerSecond, 0],
    ['Conexões WebSocket: máximo', (run) => segment(run).wsConnectionsMax, 0],
    ['Mensagens descartadas (superseded)', (run) => segment(run).wsDroppedByReason?.superseded, 0],
    ['Mensagens descartadas (slow_client)', (run) => segment(run).wsDroppedByReason?.slow_client, 0],
  ];
  for (const role of roles) {
    rows.push([`CPU ${role}: média (núcleos)`, (run) => segment(run).cpuCoresAvgByRole?.[role], 2]);
    rows.push([`CPU ${role}: pico de 30 s (núcleos)`, (run) => segment(run).cpuCoresMaxByRole?.[role], 2]);
    rows.push([`Event loop ${role}: pior p99 de 5 s (ms)`, (run) => segment(run).eventLoopP99MaxMsByRole?.[role], 1]);
    rows.push([`Event loop ${role}: média do p99 (ms)`, (run) => segment(run).eventLoopP99AvgMsByRole?.[role], 1]);
    rows.push([`RSS ${role}: máximo (MiB)`, (run) => (segment(run).rssMaxBytesByRole?.[role] ?? Number.NaN) / mib, 0]);
    rows.push([`Heap ${role}: máximo (MiB)`, (run) => (segment(run).heapUsedMaxBytesByRole?.[role] ?? Number.NaN) / mib, 0]);
  }
  for (const role of roles) {
    rows.push([`Piso do heap ${role}: crescimento (%)`, (run) => (segment(run).memoryFloorGrowth?.[role]?.heapUsed ?? Number.NaN) * 100, 1]);
    rows.push([`Piso do RSS ${role}: crescimento (%)`, (run) => (segment(run).memoryFloorGrowth?.[role]?.rss ?? Number.NaN) * 100, 1]);
  }
  const stats = (run) => run.dockerStats.bySegment[segmentName] ?? {};
  rows.push(['CPU do container k6: média (%)', (run) => stats(run).containers?.k6?.cpuPercentAvg, 0]);
  rows.push(['CPU do container k6: máximo (%)', (run) => stats(run).containers?.k6?.cpuPercentMax, 0]);
  rows.push(['CPU dos outros containers da VM: soma média (%)', (run) => stats(run).otherContainers?.cpuPercentSumAvg, 0]);
  return rows;
}

const runRows = [
  ['Posições aceitas no k6', (run) => run.reconciliation.k6Accepted, 0],
  ['Aceitas no contador da api', (run) => run.reconciliation.apiAcceptedDelta, 0],
  ['Linhas no Postgres', (run) => run.reconciliation.rowsWritten, 0],
  ['Perdidas no serviço (aceitas na api − linhas)', (run) => run.reconciliation.apiAcceptedDelta - run.reconciliation.rowsWritten, 0],
  ['Aceitas na api sem resposta vista pelo k6 (k6 interrompido)', (run) => run.reconciliation.apiAcceptedDelta - run.reconciliation.k6Accepted, 0],
  ['Duplicatas no k6', (run) => run.reconciliation.k6Duplicates, 0],
  ['Não aceitas (status ≠ 202)', (run) => run.reconciliation.k6NotAccepted, 0],
  ['Bytes da tabela por linha', (run) => run.reconciliation.tableBytesPerRow, 0],
  ['Redis usado no fim (MiB)', (run) => run.reconciliation.redisUsedMemoryBytes.after / mib, 0],
  ['Fila vazia depois do k6 em (s)', (run) => run.postDrain.seconds, 1],
  ['Iterações descartadas pelo k6', (run) => k6Count(run, 'dropped_iterations') ?? 0, 0],
  ['Ponta a ponta no cliente k6: mediana (ms)', (run) => k6Trend(run, 'ws_e2e_latency{phase:hold}', 'med') ?? k6Trend(run, 'ws_e2e_latency', 'med'), 1],
  ['Ponta a ponta no cliente k6: p95 (ms)', (run) => k6Trend(run, 'ws_e2e_latency{phase:hold}', 'p(95)') ?? k6Trend(run, 'ws_e2e_latency', 'p(95)'), 1],
  ['Ponta a ponta no cliente k6: p99 (ms)', (run) => k6Trend(run, 'ws_e2e_latency{phase:hold}', 'p(99)') ?? k6Trend(run, 'ws_e2e_latency', 'p(99)'), 1],
  ['Posições recebidas pelos monitores', (run) => k6Count(run, 'ws_positions_received'), 0],
  ['Fechamentos inesperados de WebSocket', (run) => k6Count(run, 'ws_unexpected_closes'), 0],
  ['Pico: duração do envio (s)', (run) => k6Trend(run, 'spike_burst_seconds', 'max'), 2],
  ['Pico: do início até a fila vazia (s)', (run) => k6Trend(run, 'spike_drain_seconds', 'max'), 1],
  ['Pico: maior fila history lida (entradas)', (run) => k6Trend(run, 'spike_history_queue_peak', 'max'), 0],
  ['Breakpoint: taxa oferecida na quebra (req/s)', (run) => run.breakingPoint?.offeredRequestsPerSecond, 0],
  ['Breakpoint: aceitas na quebra (pos/s)', (run) => run.breakingPoint?.acceptedPerSecond, 0],
  ['Breakpoint: última janela saudável (req/s oferecidas)', (run) => run.breakingPoint?.lastHealthy?.offeredRequestsPerSecond, 0],
];

function table(title, rows) {
  const header = `| ${title} | ${runs.map((run) => run.label).join(' | ')} | Mediana |`;
  const divider = `| --- | ${runs.map(() => '---:').join(' | ')} | ---: |`;
  const lines = [];
  for (const [label, extract, decimals] of rows) {
    const measured = runs.map((run) => {
      try {
        const value = extract(run);
        return typeof value === 'number' && Number.isFinite(value) ? value : null;
      } catch {
        return null;
      }
    });
    if (measured.every((value) => value === null)) {
      continue;
    }
    lines.push(`| ${label} | ${measured.map((value) => format(value, decimals)).join(' | ')} | ${format(median(measured), decimals)} |`);
  }
  return [header, divider, ...lines].join('\n');
}

const output = [`# ${scenario}: ${String(runs.length)} execuções`, ''];
output.push(runs.map((run) => `- \`${run.label}\`: ${run.runId}, k6 saiu com ${String(run.k6ExitCode)}, limites violados: ${run.k6.failedThresholds.length === 0 ? 'nenhum' : run.k6.failedThresholds.join('; ')}${run.events.length > 0 ? `, eventos: ${run.events.map((event) => `${event.kind} ${event.at ?? ''}`).join(', ')}` : ''}`).join('\n'));
output.push('', table('Execução', runRows), '');
const segmentNames = [...new Set(runs.flatMap((run) => Object.keys(run.segments)))];
for (const name of segmentNames) {
  output.push(`## Trecho \`${name}\``, '', table('Medida', rowsFor(name)), '');
}
for (const run of runs.filter((entry) => entry.breakingPoint)) {
  output.push(`- ${run.label}: quebra em ${String(run.breakingPoint.at)}: ${run.breakingPoint.reasons.join('; ')}`);
}
process.stdout.write(`${output.join('\n')}\n`);
