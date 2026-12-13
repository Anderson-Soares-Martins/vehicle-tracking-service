import process from 'node:process';
import { writeFileSync } from 'node:fs';
import { groupByArm, median, readRuns } from '../lib/experiment-runs.mjs';
import { formatNumber, groupedBarChart } from '../lib/svg-chart.mjs';

const runs = readRuns('docs/experiments/raw/E09/ingest-spike');
const armOrder = ['backlog511', 'backlog4096'];
const duration = 'http_req_duration{name:POST /v1/positions}';

function measures(run) {
  const metrics = run.k6.metrics;
  return {
    backlog: run.api.listenSockets?.[0]?.backlog ?? null,
    overflows: run.api.tcpCountersDelta?.ListenOverflows ?? null,
    resets: run.k6.logErrors.connectionReset,
    notAccepted: metrics.positions_not_accepted?.count ?? 0,
    connectingP95: metrics.http_req_connecting?.['p(95)'],
    connectingMax: metrics.http_req_connecting?.max,
    durationP50: metrics[duration]?.med,
    durationP95: metrics[duration]?.['p(95)'],
    durationP99: metrics[duration]?.['p(99)'],
    durationMax: metrics[duration]?.max,
    burstSeconds: metrics.spike_burst_seconds?.max,
    eventLoopP99Max: run.segments.spike?.eventLoopP99MaxMsByRole?.api ?? null,
    accepted: [run.reconciliation.k6Accepted, run.reconciliation.apiAcceptedDelta, run.reconciliation.rowsWritten].map((value) => formatNumber(value, 0)).join(' / '),
  };
}

const columns = [
  ['backlog', 'Backlog lido', 0],
  ['overflows', '`ListenOverflows`', 0],
  ['resets', 'Resets', 0],
  ['notAccepted', 'Posições não aceitas', 0],
  ['connectingP95', 'Conexão p95 (ms)', 1],
  ['connectingMax', 'Conexão máx. (ms)', 1],
  ['durationP50', 'Duração p50 (ms)', 1],
  ['durationP95', 'Duração p95 (ms)', 1],
  ['durationP99', 'Duração p99 (ms)', 1],
  ['durationMax', 'Duração máx. (ms)', 1],
  ['burstSeconds', 'Rajada (s)', 2],
  ['eventLoopP99Max', 'Event loop p99 máx. (ms)', 1],
];

const cell = (value, decimals) => (typeof value === 'number' ? formatNumber(value, decimals) : String(value ?? '—'));
const lines = ['| Execução | ' + columns.map(([, title]) => title).join(' | ') + ' | Aceitas k6 / api / linhas |', '| --- |' + ' ---: |'.repeat(columns.length) + ' --- |'];
const medians = new Map();
const grouped = groupByArm(runs);
for (const arm of armOrder) {
  const list = grouped.get(arm) ?? [];
  const rows = list.map((run) => ({ label: run.label, ...measures(run) }));
  for (const row of rows) {
    lines.push(`| ${row.label} | ${columns.map(([key, , decimals]) => cell(row[key], decimals)).join(' | ')} | ${row.accepted} |`);
  }
  const middle = Object.fromEntries(columns.map(([key]) => [key, median(rows.map((row) => row[key]))]));
  medians.set(arm, middle);
  lines.push(`| **${arm}, mediana** | ${columns.map(([key, , decimals]) => `**${cell(middle[key], decimals)}**`).join(' | ')} | |`);
}
process.stdout.write(`${lines.join('\n')}\n`);

const arms = armOrder;
writeFileSync(
  'docs/experiments/assets/E09-spike.svg',
  groupedBarChart({
    title: 'E09: pico de volta do túnel, mediana de 3 execuções',
    unit: 'ms',
    categories: ['Conexão p95', 'Duração p50', 'Duração p95', 'Duração p99'],
    series: arms.map((arm) => ({
      name: arm === 'backlog511' ? 'backlog 511 (padrão do Node)' : 'backlog 4.096',
      values: ['connectingP95', 'durationP50', 'durationP95', 'durationP99'].map((key) => medians.get(arm)[key]),
    })),
    decimals: 0,
  }),
);
