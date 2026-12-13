import process from 'node:process';
import { existsSync, writeFileSync } from 'node:fs';
import { groupByArm, median, readRuns, spread } from '../lib/experiment-runs.mjs';
import { formatNumber, groupedBarChart } from '../lib/svg-chart.mjs';

const arms = ['fleet', 'broadcast'];
const megabyte = 1e6;
const runs = existsSync('docs/experiments/raw/E04') ? readRuns('docs/experiments/raw/E04') : [];
const cell = (value, decimals) => (typeof value === 'number' ? formatNumber(value, decimals) : String(value ?? '—'));
const ratio = (numerator, denominator) => (Number.isFinite(numerator) && Number.isFinite(denominator) && denominator !== 0 ? numerator / denominator : null);
const perSecond = (series, key, seconds) => (series?.[key] ?? 0) / seconds;

function measures(run) {
  const { services, client, gateway, window } = run;
  return {
    label: run.label,
    problems: run.validation.valid ? [] : run.validation.problems,
    gatewayCores: services.gateway.cpuCores,
    redisCores: services.redis.cpuCores,
    clientMegabytesPerSecond: client.network.rxBytes / client.windowSeconds / megabyte,
    payloadMegabytesPerSecond: (gateway?.tracking_ws_bytes_sent_total?.total ?? 0) / window.seconds / megabyte,
    sentPerSecond: perSecond(gateway?.tracking_ws_messages_sent_total, 'type="position"', window.seconds),
    supersededPerSecond: perSecond(gateway?.tracking_ws_messages_dropped_total, 'reason="superseded"', window.seconds),
    slowClientPerSecond: perSecond(gateway?.tracking_ws_messages_dropped_total, 'reason="slow_client"', window.seconds),
    ownPerSecond: client.perSecond.ownPositions,
    foreignPerSecond: client.perSecond.foreignPositions,
    foreignPerOwn: ratio(client.perSecond.foreignPositions, client.perSecond.ownPositions),
    p50: client.latencyMs.count > 0 ? client.latencyMs.p50 : null,
    p95: client.latencyMs.count > 0 ? client.latencyMs.p95 : null,
    p99: client.latencyMs.count > 0 ? client.latencyMs.p99 : null,
    clientEventLoopMax: Math.max(...client.client.shards.map((shard) => shard.eventLoopUtilization)),
  };
}

const costColumns = [
  ['gatewayCores', 'CPU gateway (núcleos)', 3],
  ['redisCores', 'CPU Redis (núcleos)', 3],
  ['clientMegabytesPerSecond', 'MB/s no cliente', 2],
  ['payloadMegabytesPerSecond', 'MB/s de payload do gateway', 2],
  ['sentPerSecond', 'Posições enviadas/s', 0],
  ['supersededPerSecond', 'Descartadas/s (`superseded`)', 1],
  ['slowClientPerSecond', 'Descartadas/s (`slow_client`)', 1],
];
const deliveryColumns = [
  ['ownPerSecond', 'Própria frota/s', 0],
  ['foreignPerSecond', 'Outras frotas/s', 0],
  ['foreignPerOwn', 'Outras ÷ própria', 2],
  ['p50', 'p50 própria (ms)', 0],
  ['p95', 'p95 própria (ms)', 0],
  ['p99', 'p99 própria (ms)', 0],
  ['clientEventLoopMax', 'Event loop do cliente, máx.', 3],
];
const columns = [...costColumns, ...deliveryColumns];

const rowsByArm = new Map([...groupByArm(runs)].map(([arm, armRuns]) => [arm, armRuns.map(measures)]));
const validRows = (arm) => (rowsByArm.get(arm) ?? []).filter((row) => row.problems.length === 0);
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

const output = [...table('Custo, 50 mapas, janela de 120 s', costColumns), ...table('Entrega', deliveryColumns)];
const fleet = medians.get('fleet');
const broadcast = medians.get('broadcast');
const cpuRatio = ratio(broadcast.gatewayCores, fleet.gatewayCores);
const bytesRatio = ratio(broadcast.clientMegabytesPerSecond, fleet.clientMegabytesPerSecond);
output.push(
  `- broadcast ÷ fleet: CPU do gateway ${cell(cpuRatio, 2)}; MB/s no cliente ${cell(bytesRatio, 2)}; posições enviadas ${cell(ratio(broadcast.sentPerSecond, fleet.sentPerSecond), 2)}; p95 da própria frota ${cell(ratio(broadcast.p95, fleet.p95), 2)}.`,
  cpuRatio === null || bytesRatio === null
    ? '- Regra de decisão: sem execução válida dos dois braços, não há veredito.'
    : `- Regra de decisão: o envio para todos ${cpuRatio <= 1.2 && bytesRatio <= 1.2 ? 'fica a até 20% de CPU e de bytes, e a assinatura por frota perde o padrão' : 'passa de 20% a mais de CPU do gateway ou de bytes, e a assinatura por frota continua o padrão'}.`,
  '',
);
const perMessageCores = ratio(broadcast.gatewayCores - fleet.gatewayCores, broadcast.sentPerSecond - fleet.sentPerSecond);
if (perMessageCores !== null) {
  output.push(
    `- Estimativa com os dois pontos, supondo custo linear: ${cell(1e6 * perMessageCores, 2)} µs de CPU do gateway por mensagem enviada, e ${cell(fleet.gatewayCores - perMessageCores * fleet.sentPerSecond, 3)} núcleo que não depende do número de mensagens.`,
    '',
  );
}
process.stdout.write(`${output.join('\n')}\n`);

if (fleet.runs > 0 && broadcast.runs > 0) {
  const chart = (file, title, unit, key, decimals) =>
    writeFileSync(
      `docs/experiments/assets/${file}`,
      groupedBarChart({
        title,
        unit,
        categories: ['50 mapas'],
        series: [
          { name: 'por frota', values: [fleet[key]] },
          { name: 'para todos', values: [broadcast[key]] },
        ],
        decimals,
        width: 520,
      }),
    );
  chart('E04-gateway-cpu.svg', 'E04: CPU do gateway, mediana de 3', 'núcleos', 'gatewayCores', 2);
  chart('E04-client-bytes.svg', 'E04: bytes recebidos pelos mapas, mediana de 3', 'MB/s', 'clientMegabytesPerSecond', 1);
}
