import process from 'node:process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { groupByArm, median, readRuns, spread } from '../lib/experiment-runs.mjs';
import { formatNumber, groupedBarChart } from '../lib/svg-chart.mjs';

const arms = ['nest-fastify', 'fastify', 'nest-express'];
const entryPoints = {
  'nest-fastify': 'dist-experiments/src/main.js',
  fastify: 'dist-experiments/experiments/e07/fastify-main.js',
  'nest-express': 'dist-experiments/experiments/e07/nest-express-main.js',
};
const runsIn = (directory) => (existsSync(directory) ? readRuns(directory) : []);
const steadyRuns = runsIn('docs/experiments/raw/E07/ingest-steady');
const abandonedSteadyRuns = runsIn('docs/experiments/raw/invalidated/E07/ingest-steady-10000-rps');
const diagnosticRuns = runsIn('docs/experiments/raw/E07/diag/ingest-steady');
const breakpointRuns = runsIn('docs/experiments/raw/E07/breakpoint');
const peaksFile = 'docs/experiments/raw/E07/event-loop-peaks.json';
const eventLoopPeaks = existsSync(peaksFile) ? JSON.parse(readFileSync(peaksFile, 'utf8')) : {};

function envOf(run, name) {
  const pair = (run.env ?? []).find((entry) => entry.startsWith(`${name}=`));
  return pair === undefined ? undefined : pair.slice(name.length + 1);
}

function requestsPerSecond(run) {
  return Number(envOf(run, 'VEHICLE_STAGES')) / Number(envOf(run, 'INTERVAL_SECONDS') ?? '5');
}

function rateTitle(runs) {
  const rates = [...new Set(runs.map(requestsPerSecond))];
  if (rates.length === 0) {
    return 'taxa ainda sem execuções';
  }
  return rates.length === 1 ? `${formatNumber(rates[0], 0)} req/s` : `taxas misturadas (${rates.join(', ')})`;
}

function armProblems(run, arm) {
  const problems = [];
  const container = run.api?.container;
  if (container?.image !== 'vehicle-tracking-service:experiments' || !container.command?.includes(entryPoints[arm])) {
    problems.push(`api ran ${JSON.stringify(container)}`);
  }
  if (run.scrapeCheck?.afterReset?.length > 0) {
    problems.push(`scrape check ${run.scrapeCheck.afterReset.join('; ')}`);
  }
  return problems;
}

function backlogOf(run) {
  return run.api?.listenSockets?.[0]?.backlog ?? null;
}

function steadyMeasures(run, arm) {
  const segment = run.segments.steady_10000;
  const duration = run.k6.metrics['http_req_duration{scenario:steady_10000}'];
  const dropped = run.k6.metrics['dropped_iterations{scenario:steady_10000}']?.count ?? 0;
  const problems = armProblems(run, arm);
  if (![0, 99].includes(run.k6ExitCode)) {
    problems.push(`k6 exit ${String(run.k6ExitCode)}`);
  }
  if (dropped > 0) {
    problems.push(`${String(dropped)} dropped iterations`);
  }
  if (!run.reconciliation?.matches) {
    problems.push('reconciliation does not match');
  }
  return {
    label: run.label,
    problems,
    backlog: backlogOf(run),
    acceptedPerSecond: segment.acceptedPerSecond,
    apiCores: segment.cpuCoresAvgByRole.api,
    microsecondsPerRequest: (1e6 * segment.cpuCoresAvgByRole.api) / segment.acceptedPerSecond,
    p50: duration?.med,
    p95: duration?.['p(95)'],
    p99: duration?.['p(99)'],
    eventLoopP99Max: segment.eventLoopP99MaxMsByRole.api,
    eventLoopLagMax: eventLoopPeaks[run.runId]?.eventLoopLagMax?.ms ?? null,
    maxDuration: duration?.max,
    connectingMax: run.k6.metrics.http_req_connecting?.max,
    dropped,
  };
}

function breakpointMeasures(run, arm) {
  const point = run.breakingPoint;
  return {
    label: run.label,
    problems: armProblems(run, arm),
    backlog: backlogOf(run),
    breakOffered: point?.offeredRequestsPerSecond ?? null,
    breakAccepted: point?.acceptedPerSecond ?? null,
    healthyOffered: point?.lastHealthy?.offeredRequestsPerSecond ?? null,
    apiCoresAtBreak: point?.atBreak?.cpuCoresApi ?? null,
    hostCoresNearBreak: point?.containerCpuNearBreak?.allContainersCores ?? null,
    k6CoresNearBreak: point?.containerCpuNearBreak?.k6Cores ?? null,
    outsideCores: typeof run.dockerStats?.whole?.otherContainers?.cpuPercentSumAvg === 'number' ? run.dockerStats.whole.otherContainers.cpuPercentSumAvg / 100 : null,
    reason: point?.reasons?.join('; ') ?? '—',
  };
}

const cell = (value, decimals) => (typeof value === 'number' ? formatNumber(value, decimals) : String(value ?? '—'));
const dispersionCell = (values) => (typeof spread(values) === 'number' ? `${cell(100 * spread(values), 1)}%` : '—');

function table(title, runs, measure, columns, { summary = true } = {}) {
  const output = [`### ${title}`, '', `| Execução | ${columns.map(([, name]) => name).join(' | ')} | Backlog | Válida |`, `| --- |${' ---: |'.repeat(columns.length)} ---: | --- |`];
  const grouped = groupByArm(runs);
  const medians = new Map();
  for (const arm of arms) {
    const rows = (grouped.get(arm) ?? []).map((run) => measure(run, arm));
    for (const row of rows) {
      const valid = row.problems.length === 0 ? 'sim' : `**não** (${row.problems.join('; ')})`;
      output.push(`| ${row.label} | ${columns.map(([key, , decimals]) => cell(row[key], decimals)).join(' | ')} | ${cell(row.backlog, 0)} | ${valid} |`);
    }
    const validRows = rows.filter((row) => row.problems.length === 0);
    const middle = Object.fromEntries(columns.map(([key]) => [key, median(validRows.map((row) => row[key]))]));
    medians.set(arm, { ...middle, runs: validRows.length });
    if (!summary) {
      continue;
    }
    output.push(`| **${arm}, mediana de ${String(validRows.length)}** | ${columns.map(([key, , decimals]) => `**${cell(middle[key], decimals)}**`).join(' | ')} | | |`);
    output.push(`| ${arm}, dispersão | ${columns.map(([key]) => dispersionCell(validRows.map((row) => row[key]))).join(' | ')} | | |`);
  }
  output.push('');
  const backlogs = new Set(runs.map(backlogOf));
  if (backlogs.size > 0) {
    output.push(`- Backlogs lidos: ${[...backlogs].map((value) => cell(value, 0)).join(', ')}${backlogs.size === 1 ? ' (iguais em todas as execuções)' : ' (**diferentes**)'}.`);
  }
  return { output, medians };
}

const steadyColumns = [
  ['acceptedPerSecond', 'Aceitas/s', 0],
  ['apiCores', 'CPU api (núcleos)', 3],
  ['microsecondsPerRequest', 'CPU por requisição (µs)', 1],
  ['p50', 'p50 (ms)', 2],
  ['p95', 'p95 (ms)', 2],
  ['p99', 'p99 (ms)', 2],
  ['eventLoopP99Max', 'Event loop p99 máx. (ms)', 1],
  ['eventLoopLagMax', 'Pior parada do event loop (ms)', 0],
  ['maxDuration', 'Pior requisição (ms)', 0],
  ['connectingMax', 'Pior conexão (ms)', 0],
  ['dropped', 'Iterações descartadas', 0],
];

function diagnosticTable(runs) {
  const header = ['Execução', 'VUs prontos', 'Iterações descartadas', 'p99 (ms)', 'Pior requisição (ms)', 'Pior parada do event loop (ms)', 'CPU k6 (núcleos)', 'Memória k6 (GB)', 'CPU de fora do projeto (núcleos)'];
  const output = [`### Diagnóstico a ${rateTitle(runs)}`, '', `| ${header.join(' | ')} |`, `| --- |${' ---: |'.repeat(header.length - 1)}`];
  for (const run of [...runs].sort((left, right) => left.testStartedAt.localeCompare(right.testStartedAt))) {
    const scenario = Object.keys(run.segments).find((name) => name.startsWith('steady_'));
    const k6 = run.dockerStats?.whole?.containers?.k6;
    const others = run.dockerStats?.whole?.otherContainers;
    const measures = [
      envOf(run, 'PREALLOCATED_VUS') === undefined ? `${cell(Math.ceil(requestsPerSecond(run) / 10), 0)} (padrão)` : cell(Number(envOf(run, 'PREALLOCATED_VUS')), 0),
      cell(run.k6.metrics[`dropped_iterations{scenario:${scenario}}`]?.count ?? 0, 0),
      cell(run.k6.metrics[`http_req_duration{scenario:${scenario}}`]?.['p(99)'], 1),
      cell(run.k6.metrics[`http_req_duration{scenario:${scenario}}`]?.max, 0),
      cell(eventLoopPeaks[run.runId]?.eventLoopLagMax?.ms, 0),
      cell(typeof k6?.cpuPercentAvg === 'number' ? k6.cpuPercentAvg / 100 : null, 2),
      cell(typeof k6?.memoryBytesMax === 'number' ? k6.memoryBytesMax / 1e9 : null, 2),
      cell(typeof others?.cpuPercentSumAvg === 'number' ? others.cpuPercentSumAvg / 100 : null, 2),
    ];
    output.push(`| ${run.label} (${run.testStartedAt.slice(11, 16)} UTC) | ${measures.join(' | ')} |`);
  }
  output.push('');
  return output;
}

const output = [];
if (abandonedSteadyRuns.length > 0) {
  output.push(...table(`Carga fixa de ${rateTitle(abandonedSteadyRuns)}, bloco abandonado`, abandonedSteadyRuns, steadyMeasures, steadyColumns, { summary: false }).output, '');
}
if (diagnosticRuns.length > 0) {
  output.push(...diagnosticTable(diagnosticRuns));
}
const steady = table(`Carga fixa de ${rateTitle(steadyRuns)}`, steadyRuns, steadyMeasures, steadyColumns);
output.push(...steady.output);
const complete = (medians) => arms.every((arm) => (medians.get(arm)?.runs ?? 0) >= 3);
const incomplete = '- Algum braço tem menos de 3 execuções válidas, e a comparação fica para depois de completar a bateria.';
const base = steady.medians.get('nest-fastify');
if (!complete(steady.medians)) {
  output.push(incomplete);
}
for (const arm of arms.filter((candidate) => candidate !== 'nest-fastify')) {
  const middle = steady.medians.get(arm);
  if (complete(steady.medians) && base?.microsecondsPerRequest && middle?.microsecondsPerRequest) {
    output.push(`- ${arm} ÷ nest-fastify, CPU por requisição: ${cell(middle.microsecondsPerRequest / base.microsecondsPerRequest, 3)}.`);
  }
}
output.push('');

const breakpoint = table('Breakpoint, de 8.000 a 40.000 req/s em 8 min', breakpointRuns, breakpointMeasures, [
  ['healthyOffered', 'Último ponto saudável (req/s)', 0],
  ['breakOffered', 'Quebra, oferecidas (req/s)', 0],
  ['breakAccepted', 'Quebra, aceitas (req/s)', 0],
  ['apiCoresAtBreak', 'CPU api na quebra', 2],
  ['hostCoresNearBreak', 'CPU de todos os containers perto da quebra', 2],
  ['k6CoresNearBreak', 'CPU do k6 perto da quebra', 2],
  ['outsideCores', 'CPU de fora do projeto, média', 2],
  ['reason', 'Motivo da quebra', 0],
]);
output.push(...breakpoint.output);
const baseBreak = breakpoint.medians.get('nest-fastify');
if (!complete(breakpoint.medians)) {
  output.push(incomplete);
}
for (const arm of arms.filter((candidate) => candidate !== 'nest-fastify')) {
  const middle = breakpoint.medians.get(arm);
  if (complete(breakpoint.medians) && baseBreak?.breakOffered && middle?.breakOffered) {
    output.push(`- ${arm} ÷ nest-fastify, quebra: ${cell(middle.breakOffered / baseBreak.breakOffered, 3)}.`);
  }
}
process.stdout.write(`${output.join('\n')}\n`);

if (complete(steady.medians) && arms.every((arm) => steady.medians.get(arm)?.microsecondsPerRequest)) {
  writeFileSync(
    'docs/experiments/assets/E07-cpu-per-request.svg',
    groupedBarChart({
      title: `E07: CPU da api por requisição a ${rateTitle(steadyRuns)}, mediana de 3`,
      unit: 'µs',
      categories: ['CPU por requisição'],
      series: arms.map((arm) => ({ name: arm, values: [steady.medians.get(arm).microsecondsPerRequest] })),
      decimals: 1,
      width: 560,
    }),
  );
}
if (complete(breakpoint.medians) && arms.every((arm) => breakpoint.medians.get(arm)?.breakOffered)) {
  writeFileSync(
    'docs/experiments/assets/E07-breakpoint.svg',
    groupedBarChart({
      title: 'E07: vazão no último ponto saudável e na quebra, mediana de 3',
      unit: 'req/s',
      categories: ['Último ponto saudável', 'Quebra'],
      series: arms.map((arm) => ({ name: arm, values: [breakpoint.medians.get(arm).healthyOffered, breakpoint.medians.get(arm).breakOffered] })),
      decimals: 0,
      width: 640,
    }),
  );
}
