import process from 'node:process';
import { existsSync, writeFileSync } from 'node:fs';
import { groupByArm, median, readRuns } from '../lib/experiment-runs.mjs';
import { formatNumber, groupedBarChart } from '../lib/svg-chart.mjs';

const drainRuns = readRuns('docs/experiments/raw/E02/drain');
const killRuns = existsSync('docs/experiments/raw/E02/kill') ? readRuns('docs/experiments/raw/E02/kill') : [];
const comparisons = [
  { title: '`batch` × `copy`, N = 4 milhões', arms: ['batch-4m', 'copy-4m'] },
  { title: '`row` × `batch`, N = 200 mil', arms: ['row-200k', 'batch-200k'] },
];

function measures(run) {
  const { drain } = run;
  return {
    rowsPerSecond: drain.window.rowsPerSecond,
    postgresCpu: drain.window.cpuMsPerThousandRows.postgres,
    workerCpu: drain.window.cpuMsPerThousandRows.worker,
    walBytesPerRow: drain.walBytesPerRow,
    transactionsPerThousandRows: (1000 * drain.writeTransactions) / run.positions,
    totalSeconds: drain.startCommandToAllRowsSeconds,
    tableMegabytes: drain.table.bytes / 2 ** 20,
  };
}

const columns = [
  ['rowsPerSecond', 'Linhas/s', 0],
  ['postgresCpu', 'CPU Postgres (ms/1.000 linhas)', 1],
  ['workerCpu', 'CPU worker (ms/1.000 linhas)', 1],
  ['walBytesPerRow', 'WAL (B/linha)', 0],
  ['transactionsPerThousandRows', 'Transações de escrita/1.000 linhas', 1],
  ['totalSeconds', 'Até a última linha (s)', 1],
  ['tableMegabytes', 'Tabela (MiB)', 0],
];

const cell = (value, decimals) => (typeof value === 'number' ? formatNumber(value, decimals) : String(value ?? '—'));
const spread = (values) => {
  const middle = median(values);
  return middle ? (Math.max(...values) - Math.min(...values)) / middle : null;
};

const grouped = groupByArm(drainRuns);
const medians = new Map();
const output = [];
for (const comparison of comparisons) {
  output.push(`### ${comparison.title}`, '');
  output.push(`| Execução | ${columns.map(([, title]) => title).join(' | ')} | Válida |`, `| --- |${' ---: |'.repeat(columns.length)} --- |`);
  for (const arm of comparison.arms) {
    const runs = grouped.get(arm) ?? [];
    const rows = runs.map((run) => ({ label: run.label, valid: run.validation.valid, ...measures(run) }));
    for (const row of rows) {
      output.push(`| ${row.label} | ${columns.map(([key, , decimals]) => cell(row[key], decimals)).join(' | ')} | ${row.valid ? 'sim' : '**não**'} |`);
    }
    const validRows = rows.filter((row) => row.valid);
    const middle = Object.fromEntries(columns.map(([key]) => [key, median(validRows.map((row) => row[key]))]));
    middle.runs = validRows.length;
    middle.rowsPerSecondSpread = spread(validRows.map((row) => row.rowsPerSecond));
    middle.postgresCpuSpread = spread(validRows.map((row) => row.postgresCpu));
    medians.set(arm, middle);
    output.push(`| **${arm}, mediana de ${String(validRows.length)}** | ${columns.map(([key, , decimals]) => `**${cell(middle[key], decimals)}**`).join(' | ')} | |`);
  }
  output.push('');
  const [first, second] = comparison.arms.map((arm) => medians.get(arm));
  output.push(
    `- ${comparison.arms[1]} ÷ ${comparison.arms[0]}: linhas/s ${cell(second.rowsPerSecond / first.rowsPerSecond, 3)}, CPU do Postgres ${cell(second.postgresCpu / first.postgresCpu, 3)}, CPU do worker ${cell(second.workerCpu / first.workerCpu, 3)}, WAL ${cell(second.walBytesPerRow / first.walBytesPerRow, 3)}.`,
  );
  for (const arm of comparison.arms) {
    const middle = medians.get(arm);
    output.push(`- Dispersão em ${arm} ((máx. − mín.) ÷ mediana): linhas/s ${cell(100 * middle.rowsPerSecondSpread, 1)}%, CPU do Postgres ${cell(100 * middle.postgresCpuSpread, 1)}%.`);
  }
  output.push('');
}

if (killRuns.length > 0) {
  output.push('### Conferência com o worker morto na metade', '');
  output.push('| Execução | N | Linhas na tabela | Dead-letters | Pendentes no fim | Válida |', '| --- | ---: | ---: | ---: | ---: | --- |');
  for (const run of killRuns) {
    const { validation } = run;
    output.push(
      `| ${run.label} | ${formatNumber(run.positions, 0)} | ${formatNumber(validation.rowsInTable, 0)} | ${String(validation.deadLetters)} | ${String(validation.historyPendingAfter)} | ${validation.valid ? 'sim' : '**não**'} |`,
    );
  }
  output.push('');
}
process.stdout.write(`${output.join('\n')}\n`);

const decisionArms = comparisons[0].arms;
const seriesName = (arm) => `${arm.replace(/-4m$/, '')}`;
writeFileSync(
  'docs/experiments/assets/E02-throughput.svg',
  groupedBarChart({
    title: 'E02: linhas gravadas por segundo, N = 4 milhões, mediana de 3',
    unit: '',
    categories: ['Linhas por segundo'],
    series: decisionArms.map((arm) => ({ name: seriesName(arm), values: [medians.get(arm).rowsPerSecond] })),
    decimals: 0,
    width: 520,
  }),
);
writeFileSync(
  'docs/experiments/assets/E02-cpu.svg',
  groupedBarChart({
    title: 'E02: CPU por 1.000 linhas, N = 4 milhões, mediana de 3',
    unit: 'ms',
    categories: ['Postgres', 'Worker'],
    series: decisionArms.map((arm) => ({ name: seriesName(arm), values: [medians.get(arm).postgresCpu, medians.get(arm).workerCpu] })),
    decimals: 1,
    width: 620,
  }),
);
