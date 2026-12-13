import process from 'node:process';
import { existsSync, writeFileSync } from 'node:fs';
import { groupByArm, median, readRuns, spread } from '../lib/experiment-runs.mjs';
import { formatNumber, groupedBarChart } from '../lib/svg-chart.mjs';

const arms = ['plain', 'hypertable'];
const minimumChunks = 20;
const minimumTransactions = 1000;
const mebibyte = 2 ** 20;
const runsIn = (directory) => (existsSync(directory) ? readRuns(directory) : []);
const drainRuns = runsIn('docs/experiments/raw/E08/drain');
const queryRuns = new Map(runsIn('docs/experiments/raw/E08/queries').map((run) => [run.label, run]));
const cell = (value, decimals) => (typeof value === 'number' ? formatNumber(value, decimals) : String(value ?? '—'));
const ratio = (numerator, denominator) => (Number.isFinite(numerator) && Number.isFinite(denominator) && denominator !== 0 ? numerator / denominator : null);

const historyAverage = (bench) => bench?.statementAverageMs.find((statement) => statement.statement.startsWith('SELECT ST_Y'))?.averageMs ?? null;

function queryProblems(queries, prefix) {
  return ['hour', 'day']
    .filter((window) => (queries?.[window]?.transactions ?? 0) < minimumTransactions)
    .map((window) => `${prefix}${window}: ${String(queries?.[window]?.transactions ?? 0)} transactions`);
}

function measures(run) {
  const arm = run.label.replace(/-r\d+$/, '');
  const wantHypertable = arm === 'hypertable';
  const query = queryRuns.get(run.label);
  const problems = run.validation.valid ? [] : ['drain invalid'];
  if (run.validation.hypertable !== wantHypertable || (query && query.hypertable !== wantHypertable)) {
    problems.push(`hypertable ${String(run.validation.hypertable)} / ${String(query?.hypertable)}`);
  }
  if (wantHypertable && (run.drain.table.chunks ?? 0) < minimumChunks) {
    problems.push(`${String(run.drain.table.chunks)} chunks`);
  }
  if (!query) {
    problems.push('no query result');
  } else {
    problems.push(...queryProblems(query.queries, ''));
    if (wantHypertable) {
      problems.push(...(query.compressed ? queryProblems(query.compressed.queries, 'compressed ') : ['not compressed']));
    }
  }
  return {
    label: run.label,
    problems,
    rowsPerSecond: run.drain.window?.rowsPerSecond ?? null,
    postgresCpu: run.drain.window?.cpuMsPerThousandRows.postgres ?? null,
    workerCpu: run.drain.window?.cpuMsPerThousandRows.worker ?? null,
    walBytesPerRow: run.drain.walBytesPerRow,
    writeSeconds: run.drain.writeSecondsTotal,
    chunks: run.drain.table.chunks,
    totalMiB: query ? query.sizes.totalBytes / mebibyte : null,
    tableMiB: query ? query.sizes.tableBytes / mebibyte : null,
    indexMiB: query ? query.sizes.indexBytes / mebibyte : null,
    compressedMiB: query?.compressed ? query.compressed.sizes.totalBytes / mebibyte : null,
    compressedIndexMiB: query?.compressed ? query.compressed.sizes.indexBytes / mebibyte : null,
    compressSeconds: query?.compressed?.compressSeconds ?? null,
    hourP50: query?.queries.hour.latencyMs.p50 ?? null,
    hourP95: query?.queries.hour.latencyMs.p95 ?? null,
    hourP99: query?.queries.hour.latencyMs.p99 ?? null,
    dayP50: query?.queries.day.latencyMs.p50 ?? null,
    dayP95: query?.queries.day.latencyMs.p95 ?? null,
    dayP99: query?.queries.day.latencyMs.p99 ?? null,
    compressedHourP95: query?.compressed?.queries.hour.latencyMs.p95 ?? null,
    compressedDayP95: query?.compressed?.queries.day.latencyMs.p95 ?? null,
    hourHistoryAverage: historyAverage(query?.queries.hour),
    dayHistoryAverage: historyAverage(query?.queries.day),
    compressedHourHistoryAverage: historyAverage(query?.compressed?.queries.hour),
    compressedDayHistoryAverage: historyAverage(query?.compressed?.queries.day),
  };
}

const rowsByArm = new Map([...groupByArm(drainRuns)].map(([arm, runs]) => [arm, runs.map(measures)]));
const medians = new Map(
  arms.map((arm) => {
    const valid = (rowsByArm.get(arm) ?? []).filter((row) => row.problems.length === 0);
    const keys = Object.keys(valid[0] ?? {}).filter((key) => !['label', 'problems'].includes(key));
    const spreads = Object.fromEntries(keys.map((key) => [key, spread(valid.map((row) => row[key]))]));
    return [arm, { runs: valid.length, spreads, ...Object.fromEntries(keys.map((key) => [key, median(valid.map((row) => row[key]))])) }];
  }),
);

function table(title, columns) {
  const output = [`### ${title}`, '', `| Execução | ${columns.map(([, name]) => name).join(' | ')} | Válida |`, `| --- |${' ---: |'.repeat(columns.length)} --- |`];
  for (const arm of arms) {
    for (const row of rowsByArm.get(arm) ?? []) {
      const valid = row.problems.length === 0 ? 'sim' : `**não** (${row.problems.join('; ')})`;
      output.push(`| ${row.label} | ${columns.map(([key, , decimals]) => cell(row[key], decimals)).join(' | ')} | ${valid} |`);
    }
    const middle = medians.get(arm);
    output.push(`| **${arm}, mediana de ${String(middle.runs)}** | ${columns.map(([key, , decimals]) => `**${cell(middle[key], decimals)}**`).join(' | ')} | |`);
    output.push(`| ${arm}, dispersão | ${columns.map(([key]) => (typeof middle.spreads[key] === 'number' ? `${cell(100 * middle.spreads[key], 1)}%` : '—')).join(' | ')} | |`);
  }
  output.push('');
  return output;
}

const e02Batch = runsIn('docs/experiments/raw/E02/drain').filter((run) => /^batch-4m-r\d+$/.test(run.label) && run.validation.valid);
const plain = medians.get('plain');
const hyper = medians.get('hypertable');
const output = [
  ...table('Escrita, N = 4 milhões', [
    ['rowsPerSecond', 'Linhas/s', 0],
    ['postgresCpu', 'CPU Postgres (ms/1.000 linhas)', 1],
    ['workerCpu', 'CPU worker (ms/1.000 linhas)', 1],
    ['walBytesPerRow', 'WAL (B/linha)', 0],
    ['writeSeconds', 'Escrita somada dos lotes (s)', 1],
    ['chunks', 'Chunks', 0],
  ]),
  ...table('Espaço depois de `VACUUM ANALYZE`', [
    ['tableMiB', 'Tabela (MiB)', 0],
    ['indexMiB', 'Índices (MiB)', 0],
    ['totalMiB', 'Total (MiB)', 0],
    ['compressedIndexMiB', 'Índices comprimida (MiB)', 1],
    ['compressedMiB', 'Total comprimido (MiB)', 0],
    ['compressSeconds', 'Tempo de compressão (s)', 1],
  ]),
  ...table('Consulta de histórico, `pgbench` com 4 clientes, latência da transação (ms)', [
    ['hourP50', '1 h p50', 3],
    ['hourP95', '1 h p95', 3],
    ['hourP99', '1 h p99', 3],
    ['dayP50', 'Dia p50', 3],
    ['dayP95', 'Dia p95', 3],
    ['dayP99', 'Dia p99', 3],
    ['compressedHourP95', '1 h p95 comprimida', 3],
    ['compressedDayP95', 'Dia p95 comprimida', 3],
  ]),
  ...table('Média só da consulta de histórico, sem a busca do veículo (ms)', [
    ['hourHistoryAverage', '1 h', 3],
    ['dayHistoryAverage', 'Dia', 3],
    ['compressedHourHistoryAverage', '1 h comprimida', 3],
    ['compressedDayHistoryAverage', 'Dia comprimida', 3],
  ]),
];

if (plain.runs > 0 && hyper.runs > 0) {
  const writeRatio = ratio(hyper.rowsPerSecond, plain.rowsPerSecond);
  const hourRatio = ratio(hyper.hourP95, plain.hourP95);
  const compressionFactor = ratio(plain.totalMiB, hyper.compressedMiB);
  output.push(
    `- hypertable ÷ plain: linhas/s ${cell(writeRatio, 3)}; CPU do Postgres ${cell(ratio(hyper.postgresCpu, plain.postgresCpu), 3)}; WAL ${cell(ratio(hyper.walBytesPerRow, plain.walBytesPerRow), 3)}; espaço sem compressão ${cell(ratio(hyper.totalMiB, plain.totalMiB), 3)}; p95 de 1 h ${cell(hourRatio, 3)}; p95 do dia ${cell(ratio(hyper.dayP95, plain.dayP95), 3)}; média da consulta de histórico de 1 h ${cell(ratio(hyper.hourHistoryAverage, plain.hourHistoryAverage), 3)} e do dia ${cell(ratio(hyper.dayHistoryAverage, plain.dayHistoryAverage), 3)}.`,
    `- Com compressão: a tabela comum ocupa ${cell(compressionFactor, 2)} vezes o espaço da hypertable comprimida; p95 de 1 h comprimida ÷ plain ${cell(ratio(hyper.compressedHourP95, plain.hourP95), 3)}; p95 do dia comprimida ÷ plain ${cell(ratio(hyper.compressedDayP95, plain.dayP95), 3)}.`,
    `- Mesmo sem nenhum byte de índice, a hypertable comprimida ocuparia ${cell(hyper.compressedMiB - hyper.compressedIndexMiB, 0)} MiB, e a tabela comum, ${cell(ratio(plain.totalMiB, hyper.compressedMiB - hyper.compressedIndexMiB), 2)} vezes isso.`,
    `- E02, \`batch\` com N = 4 milhões, passo de 5 s e tabela esvaziada com \`TRUNCATE\` (mediana de ${String(e02Batch.length)}): ${cell(median(e02Batch.map((run) => run.drain.window.rowsPerSecond)), 0)} linhas/s; CPU do Postgres ${cell(median(e02Batch.map((run) => run.drain.window.cpuMsPerThousandRows.postgres)), 1)} ms/1.000 linhas; escrita somada dos lotes ${cell(median(e02Batch.map((run) => run.drain.writeSecondsTotal)), 1)} s.`,
    `- Regra de decisão: escrita a menos de 15% abaixo (${writeRatio !== null && writeRatio >= 0.85 ? 'atende' : 'não atende'}); p95 de 1 h no máximo 20% acima (${hourRatio !== null && hourRatio <= 1.2 ? 'atende' : 'não atende'}); espaço comprimido pelo menos 3 vezes menor (${compressionFactor !== null && compressionFactor >= 3 ? 'atende' : 'não atende'}).`,
    '',
  );
  writeFileSync(
    'docs/experiments/assets/E08-space.svg',
    groupedBarChart({
      title: 'E08: espaço da tabela com 4 milhões de linhas, mediana de 3',
      unit: 'MiB',
      categories: ['Total'],
      series: [
        { name: 'tabela comum', values: [plain.totalMiB] },
        { name: 'hypertable', values: [hyper.totalMiB] },
        { name: 'hypertable comprimida', values: [hyper.compressedMiB] },
      ],
      decimals: 0,
      width: 620,
    }),
  );
  writeFileSync(
    'docs/experiments/assets/E08-query-p95.svg',
    groupedBarChart({
      title: 'E08: p95 da consulta de histórico, mediana de 3',
      unit: 'ms',
      categories: ['Janela de 1 h', 'Dia inteiro'],
      series: [
        { name: 'tabela comum', values: [plain.hourP95, plain.dayP95] },
        { name: 'hypertable', values: [hyper.hourP95, hyper.dayP95] },
        { name: 'hypertable comprimida', values: [hyper.compressedHourP95, hyper.compressedDayP95] },
      ],
      decimals: 2,
      width: 680,
    }),
  );
}
const checksDirectory = process.env.E08_CHECKS_DIR ?? 'docs/experiments/raw/E08/pilots';
const pilotDrains = new Map(runsIn(`${checksDirectory}/drain`).map((run) => [run.label, run]));
const pilotQueries = new Map(runsIn(`${checksDirectory}/queries`).map((run) => [run.label, run]));

function pilotTable(title, labels, columns, measure) {
  const lines = [`### ${title}`, '', `| Execução | ${columns.map(([, name]) => name).join(' | ')} | Válida |`, `| --- |${' ---: |'.repeat(columns.length)} --- |`];
  const rows = new Map();
  for (const label of labels) {
    const run = pilotDrains.get(label);
    if (!run) {
      continue;
    }
    const row = measure(run);
    rows.set(label, row);
    const valid = row.problems.length === 0 ? 'sim' : `**não** (${row.problems.join('; ')})`;
    lines.push(`| ${label} | ${columns.map(([key, , decimals]) => cell(row[key], decimals)).join(' | ')} | ${valid} |`);
  }
  lines.push('');
  return { lines, rows };
}

function stepMeasure(run) {
  return {
    problems: run.validation.valid && run.table === null ? [] : ['drain invalid or table recreated'],
    stepSeconds: run.stepMs / 1000,
    rowsPerSecond: run.drain.window?.rowsPerSecond ?? null,
    postgresCpu: run.drain.window?.cpuMsPerThousandRows.postgres ?? null,
    walBytesPerRow: run.drain.walBytesPerRow,
    writeSeconds: run.drain.writeSecondsTotal,
  };
}

function densityMeasure(run) {
  const wantHypertable = run.table === 'hypertable';
  const query = pilotQueries.get(run.label);
  const problems = run.validation.valid ? [] : ['drain invalid'];
  if (run.validation.hypertable !== wantHypertable || (query && query.hypertable !== wantHypertable)) {
    problems.push('wrong table shape');
  }
  if (run.drain.table.indexes?.join(',') !== 'pk_vehicle_positions') {
    problems.push(`indexes ${String(run.drain.table.indexes)}`);
  }
  if (wantHypertable && (run.drain.table.chunks ?? 0) < minimumChunks) {
    problems.push(`${String(run.drain.table.chunks)} chunks`);
  }
  if (!query) {
    problems.push('no query result');
  } else {
    problems.push(...queryProblems(query.queries, ''));
    if (wantHypertable) {
      problems.push(...(query.compressed ? queryProblems(query.compressed.queries, 'compressed ') : ['not compressed']));
    }
  }
  return {
    problems,
    vehicles: run.vehicles,
    rowsPerSecond: run.drain.window?.rowsPerSecond ?? null,
    postgresCpu: run.drain.window?.cpuMsPerThousandRows.postgres ?? null,
    chunks: run.drain.table.chunks,
    totalMiB: query ? query.sizes.totalBytes / mebibyte : null,
    compressedMiB: query?.compressed ? query.compressed.sizes.totalBytes / mebibyte : null,
    hourP95: query?.queries.hour.latencyMs.p95 ?? null,
    dayP95: query?.queries.day.latencyMs.p95 ?? null,
    hourHistoryAverage: historyAverage(query?.queries.hour),
    dayHistoryAverage: historyAverage(query?.queries.day),
    compressedHourP95: query?.compressed?.queries.hour.latencyMs.p95 ?? null,
    compressedDayP95: query?.compressed?.queries.day.latencyMs.p95 ?? null,
  };
}

if (pilotDrains.size > 0) {
  const step = pilotTable('Conferência do passo: tabela esvaziada com `TRUNCATE`, N = 4 milhões, uma execução cada', ['step-5s', 'step-207s'], [
    ['stepSeconds', 'Passo (s)', 0],
    ['rowsPerSecond', 'Linhas/s', 0],
    ['postgresCpu', 'CPU Postgres (ms/1.000 linhas)', 1],
    ['walBytesPerRow', 'WAL (B/linha)', 0],
    ['writeSeconds', 'Escrita somada dos lotes (s)', 1],
  ], stepMeasure);
  const density = pilotTable('Conferência da densidade: 240 veículos a cada 5 s, só o índice da chave, uma execução por braço', ['density-plain', 'density-hypertable'], [
    ['vehicles', 'Veículos', 0],
    ['rowsPerSecond', 'Linhas/s', 0],
    ['postgresCpu', 'CPU Postgres (ms/1.000 linhas)', 1],
    ['chunks', 'Chunks', 0],
    ['totalMiB', 'Total (MiB)', 0],
    ['compressedMiB', 'Comprimida (MiB)', 0],
    ['hourP95', '1 h p95 (ms)', 3],
    ['dayP95', 'Dia p95 (ms)', 3],
    ['hourHistoryAverage', '1 h, só histórico (ms)', 3],
    ['dayHistoryAverage', 'Dia, só histórico (ms)', 3],
    ['compressedHourP95', '1 h p95 comprimida (ms)', 3],
    ['compressedDayP95', 'Dia p95 comprimida (ms)', 3],
  ], densityMeasure);
  output.push(...step.lines, ...density.lines);
  const densityPlain = density.rows.get('density-plain');
  const densityHyper = density.rows.get('density-hypertable');
  if (densityPlain?.problems.length === 0 && densityHyper?.problems.length === 0) {
    output.push(
      `- hypertable ÷ plain, com a densidade de produção: linhas/s ${cell(ratio(densityHyper.rowsPerSecond, densityPlain.rowsPerSecond), 3)}; p95 de 1 h ${cell(ratio(densityHyper.hourP95, densityPlain.hourP95), 3)}; p95 do dia ${cell(ratio(densityHyper.dayP95, densityPlain.dayP95), 3)}; a tabela comum ocupa ${cell(ratio(densityPlain.totalMiB, densityHyper.compressedMiB), 2)} vezes o espaço da hypertable comprimida; p95 de 1 h comprimida ÷ plain ${cell(ratio(densityHyper.compressedHourP95, densityPlain.hourP95), 3)}; p95 do dia comprimida ÷ plain ${cell(ratio(densityHyper.compressedDayP95, densityPlain.dayP95), 3)}.`,
      '',
    );
  }
}
process.stdout.write(`${output.join('\n')}\n`);
