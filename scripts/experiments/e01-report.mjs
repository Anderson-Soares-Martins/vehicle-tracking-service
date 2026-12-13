import process from 'node:process';
import { existsSync, writeFileSync } from 'node:fs';
import { groupByArm, median, readRuns, spread } from '../lib/experiment-runs.mjs';
import { formatNumber, groupedBarChart } from '../lib/svg-chart.mjs';

const arms = ['ws', 'sse', 'poll', 'none'];
const transports = ['ws', 'sse', 'poll'];
const megabyte = 1e6;
const runs = existsSync('docs/experiments/raw/E01') ? readRuns('docs/experiments/raw/E01') : [];
const cell = (value, decimals) => (typeof value === 'number' ? formatNumber(value, decimals) : String(value ?? '—'));
const ratio = (numerator, denominator) => (Number.isFinite(numerator) && Number.isFinite(denominator) && denominator !== 0 ? numerator / denominator : null);
const sum = (series) => Object.values(series ?? {}).reduce((total, value) => total + value, 0);

function measures(run) {
  const { services, client, gateway, window } = run;
  const payloadBytes = sum(gateway?.tracking_ws_bytes_sent_total) + sum(gateway?.tracking_sse_bytes_sent_total);
  const sentPositions = (gateway?.tracking_ws_messages_sent_total?.['type="position"'] ?? 0) + (gateway?.tracking_sse_messages_sent_total?.['type="position"'] ?? 0);
  return {
    label: run.label,
    problems: run.validation.valid ? [] : run.validation.problems,
    serverCores: run.systemUnderTestCpuCores,
    apiCores: services.api.cpuCores,
    gatewayCores: services.gateway.cpuCores,
    redisCores: services.redis.cpuCores,
    requestsPerSecond: client ? client.perSecond.requests : null,
    clientMegabytesPerSecond: client ? client.network.rxBytes / client.windowSeconds / megabyte : null,
    payloadMegabytesPerSecond: payloadBytes / window.seconds / megabyte,
    clientBytesPerPosition: client?.window.ownPositions > 0 ? client.network.rxBytes / client.window.ownPositions : null,
    payloadBytesPerMessage: sentPositions > 0 ? payloadBytes / sentPositions : null,
    positionsPerSecond: client ? client.perSecond.ownPositions : null,
    p50: client?.latencyMs.count > 0 ? client.latencyMs.p50 : null,
    p95: client?.latencyMs.count > 0 ? client.latencyMs.p95 : null,
    p99: client?.latencyMs.count > 0 ? client.latencyMs.p99 : null,
    non200: client ? sum(client.window.non200) : null,
    clientCores: client ? client.client.cpuCores : null,
    clientEventLoopMax: client ? Math.max(...client.client.shards.map((shard) => shard.eventLoopUtilization)) : null,
  };
}

const costColumns = [
  ['serverCores', 'CPU api + gateway + Redis', 3],
  ['netServerCores', 'Menos a base (`none`)', 3],
  ['apiCores', 'api', 3],
  ['gatewayCores', 'gateway', 3],
  ['redisCores', 'Redis', 3],
  ['requestsPerSecond', 'Requisições/s', 1],
  ['clientMegabytesPerSecond', 'MB/s no cliente', 2],
  ['payloadMegabytesPerSecond', 'MB/s de payload do gateway', 2],
  ['clientBytesPerPosition', 'Bytes no cliente por posição vista', 0],
  ['payloadBytesPerMessage', 'Bytes de payload por mensagem', 0],
];
const deliveryColumns = [
  ['positionsPerSecond', 'Posições vistas/s', 0],
  ['p50', 'p50 (ms)', 0],
  ['p95', 'p95 (ms)', 0],
  ['p99', 'p99 (ms)', 0],
  ['non200', 'Respostas ≠ 200', 0],
  ['clientCores', 'CPU do cliente', 2],
  ['clientEventLoopMax', 'Event loop do cliente, máx.', 3],
];
const columns = [...costColumns, ...deliveryColumns];

const rowsByArm = new Map([...groupByArm(runs)].map(([arm, armRuns]) => [arm, armRuns.map(measures)]));
const validRows = (arm) => (rowsByArm.get(arm) ?? []).filter((row) => row.problems.length === 0);
const baseline = median(validRows('none').map((row) => row.serverCores));
for (const rows of rowsByArm.values()) {
  for (const row of rows) {
    row.netServerCores = typeof baseline === 'number' ? row.serverCores - baseline : null;
  }
}
const medians = new Map(
  arms.map((arm) => [
    arm,
    {
      runs: validRows(arm).length,
      spreads: Object.fromEntries(columns.map(([key]) => [key, spread(validRows(arm).map((row) => row[key]))])),
      ...Object.fromEntries(columns.map(([key]) => [key, median(validRows(arm).map((row) => row[key]))])),
    },
  ]),
);

function table(title, tableColumns) {
  const lines = [`### ${title}`, '', `| Execução | ${tableColumns.map(([, name]) => name).join(' | ')} | Válida |`, `| --- |${' ---: |'.repeat(tableColumns.length)} --- |`];
  for (const arm of arms) {
    for (const row of rowsByArm.get(arm) ?? []) {
      const valid = row.problems.length === 0 ? 'sim' : `**não** (${row.problems.join('; ')})`;
      lines.push(`| ${row.label} | ${tableColumns.map(([key, , decimals]) => cell(row[key], decimals)).join(' | ')} | ${valid} |`);
    }
    const middle = medians.get(arm);
    lines.push(`| **${arm}, mediana de ${String(middle.runs)}** | ${tableColumns.map(([key, , decimals]) => `**${cell(middle[key], decimals)}**`).join(' | ')} | |`);
    lines.push(`| ${arm}, dispersão | ${tableColumns.map(([key]) => (typeof middle.spreads[key] === 'number' ? `${cell(100 * middle.spreads[key], 1)}%` : '—')).join(' | ')} | |`);
  }
  lines.push('');
  return lines;
}

const output = [
  ...table('Custo: CPU em núcleos e bytes, janela de 120 s', costColumns),
  ...table('Entrega: latência até o mapa e o próprio cliente', deliveryColumns),
];

const ws = medians.get('ws');
const sse = medians.get('sse');
const poll = medians.get('poll');
for (const [name, middle] of [
  ['sse', sse],
  ['poll', poll],
]) {
  output.push(
    `- ${name} ÷ ws: CPU do servidor sem a base ${cell(ratio(middle.netServerCores, ws.netServerCores), 3)}; MB/s no cliente ${cell(ratio(middle.clientMegabytesPerSecond, ws.clientMegabytesPerSecond), 3)}; p95 ${cell(ratio(middle.p95, ws.p95), 1)}.`,
  );
}
const sseWins = typeof sse.p95 === 'number' && sse.p95 < 1000 && ratio(sse.netServerCores, ws.netServerCores) !== null && ratio(sse.netServerCores, ws.netServerCores) <= 0.8;
output.push(
  ws.runs > 0 && sse.runs > 0
    ? `- Regra de decisão: o SSE ${sseWins ? 'atende' : 'não atende'} os dois critérios (p95 abaixo de 1 s e pelo menos 20% menos CPU do servidor que o WebSocket).`
    : '- Regra de decisão: sem execução válida de `ws` e de `sse`, não há veredito.',
  '',
);
process.stdout.write(`${output.join('\n')}\n`);

if (transports.every((arm) => typeof medians.get(arm).netServerCores === 'number')) {
  writeFileSync(
    'docs/experiments/assets/E01-server-cpu.svg',
    groupedBarChart({
      title: 'E01: CPU do servidor para 500 mapas, sem a base, mediana de 3',
      unit: 'núcleos',
      categories: ['api', 'gateway', 'Redis', 'Soma menos a base'],
      series: transports.map((arm) => {
        const middle = medians.get(arm);
        return { name: arm, values: [middle.apiCores, middle.gatewayCores, middle.redisCores, middle.netServerCores] };
      }),
      decimals: 2,
      width: 720,
    }),
  );
  writeFileSync(
    'docs/experiments/assets/E01-client-bytes.svg',
    groupedBarChart({
      title: 'E01: bytes recebidos pelos 500 mapas, mediana de 3',
      unit: 'MB/s',
      categories: ['Rede do cliente'],
      series: transports.map((arm) => ({ name: arm, values: [medians.get(arm).clientMegabytesPerSecond] })),
      decimals: 1,
      width: 560,
    }),
  );
}
