import process from 'node:process';
import { existsSync, writeFileSync } from 'node:fs';
import { groupByArm, median, readRuns, spread } from '../lib/experiment-runs.mjs';
import { formatNumber, groupedBarChart } from '../lib/svg-chart.mjs';

const hostSaturatedCores = 10.5;
const apiArms = ['api1', 'api2'];
const gatewayArms = ['gw1', 'gw2'];
const runsIn = (directory) => (existsSync(directory) ? readRuns(directory) : []);
const apiRuns = runsIn('docs/experiments/raw/E03/breakpoint');
const gatewayRuns = runsIn('docs/experiments/raw/E03/gateway');
const cell = (value, decimals) => {
  if (value === Number.POSITIVE_INFINITY) {
    return 'não quebrou';
  }
  return typeof value === 'number' ? formatNumber(value, decimals) : String(value ?? '—');
};

const ratio = (numerator, denominator) => (Number.isFinite(numerator) && Number.isFinite(denominator) && denominator !== 0 ? numerator / denominator : null);

function medianWithUnbroken(values) {
  const sorted = values.filter((value) => typeof value === 'number' && !Number.isNaN(value)).sort((left, right) => left - right);
  if (sorted.length === 0) {
    return null;
  }
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function rampRateAt(run, seconds) {
  const segment = run.segments.ramp;
  const env = Object.fromEntries((run.env ?? []).map((pair) => pair.split('=')));
  const startRate = Number(env.START_RATE);
  const endRate = Number(env.END_RATE);
  return startRate + ((endRate - startRate) * Math.min(seconds, segment.seconds)) / segment.seconds;
}

function microsecondsPerAccepted(run, upToRate) {
  const { values } = run.series;
  const startRate = rampRateAt(run, 0);
  const endRate = rampRateAt(run, Number.POSITIVE_INFINITY);
  const cutoff = run.rampStartSeconds + ((upToRate - startRate) / (endRate - startRate)) * run.segments.ramp.seconds;
  const inRange = ([time]) => time >= run.rampStartSeconds + 30 && time <= cutoff;
  const cores = values.cpuCoresApi.filter(inRange).reduce((total, [, value]) => total + value, 0);
  const accepted = values.acceptedPerSecond.filter(inRange).reduce((total, [, value]) => total + value, 0);
  return accepted > 0 ? (1e6 * cores) / accepted : null;
}

function apiMeasures(run) {
  const replicas = run.replicas?.api ?? 1;
  const point = run.breakingPoint ?? {};
  const near = point.containerCpuNearBreak ?? {};
  const byInstance = Object.values(run.segments.ramp?.acceptedPerSecondByInstance ?? {});
  const problems = [];
  if (run.scrapeCheck?.afterReset?.length > 0) {
    problems.push(`scrape check ${run.scrapeCheck.afterReset.join('; ')}`);
  }
  if (replicas > 1 && run.api?.replicaAddresses?.length !== replicas) {
    problems.push(`k6 got ${JSON.stringify(run.api?.replicaAddresses)}`);
  }
  if (byInstance.length !== replicas) {
    problems.push(`${String(byInstance.length)} api instances accepted positions`);
  }
  return {
    label: run.label,
    problems,
    healthyOffered: point.lastHealthy?.offeredRequestsPerSecond ?? null,
    breakOffered: point.offeredRequestsPerSecond ?? (point.reasons?.some((reason) => reason.startsWith('did not break')) ? Number.POSITIVE_INFINITY : null),
    rampEndRate: rampRateAt(run, Number.POSITIVE_INFINITY),
    breakAccepted: point.acceptedPerSecond ?? null,
    apiCoresAtBreak: point.atBreak?.cpuCoresApi ?? null,
    allCoresNearBreak: near.allContainersCores ?? null,
    k6CoresNearBreak: near.k6Cores ?? null,
    hostSaturated: typeof near.allContainersCores === 'number' ? (near.allContainersCores >= hostSaturatedCores ? 'sim' : 'não') : '—',
    largestShare: byInstance.length > 0 ? Math.max(...byInstance) / byInstance.reduce((total, value) => total + value, 0) : null,
    reason: point.reasons?.join('; ') ?? '—',
    run,
  };
}

function gatewayMeasures(run) {
  const { services, client, gateway, window } = run;
  const sent = gateway?.tracking_ws_messages_sent_total ?? {};
  const dropped = gateway?.tracking_ws_messages_dropped_total ?? {};
  const total = (series) => Object.values(series).reduce((sum, value) => sum + value, 0);
  return {
    label: run.label,
    problems: run.validation.valid ? [] : run.validation.problems,
    gatewayCores: services.gateway.cpuCores,
    busiestReplicaCores: Math.max(...services.gateway.replicaCpuCores),
    redisCores: services.redis.cpuCores,
    messagesPerSecond: total(sent) / window.seconds,
    droppedPerSecond: total(dropped) / window.seconds,
    p50: client?.latencyMs?.p50,
    p95: client?.latencyMs?.p95,
    p99: client?.latencyMs?.p99,
    connections: JSON.stringify(run.gatewayReplicaConnectionsAtStart ?? {}),
  };
}

function dispersionCell(values) {
  const value = values.includes(Infinity) ? null : spread(values);
  return typeof value === 'number' ? `${cell(100 * value, 1)}%` : '—';
}

function table(title, runs, arms, measure, columns, medianOf = {}) {
  const output = [`### ${title}`, '', `| Execução | ${columns.map(([, name]) => name).join(' | ')} | Válida |`, `| --- |${' ---: |'.repeat(columns.length)} --- |`];
  const grouped = groupByArm(runs);
  const medians = new Map();
  const rowsByArm = new Map();
  for (const arm of arms) {
    const rows = (grouped.get(arm) ?? []).map(measure);
    rowsByArm.set(arm, rows);
    for (const row of rows) {
      const valid = row.problems.length === 0 ? 'sim' : `**não** (${row.problems.join('; ')})`;
      output.push(`| ${row.label} | ${columns.map(([key, , decimals]) => cell(row[key], decimals)).join(' | ')} | ${valid} |`);
    }
    const validRows = rows.filter((row) => row.problems.length === 0);
    const middle = Object.fromEntries(columns.map(([key]) => [key, (medianOf[key] ?? median)(validRows.map((row) => row[key]))]));
    middle.rampEndRate = median(validRows.map((row) => row.rampEndRate));
    medians.set(arm, middle);
    output.push(`| **${arm}, mediana de ${String(validRows.length)}** | ${columns.map(([key, , decimals]) => `**${cell(middle[key], decimals)}**`).join(' | ')} | |`);
    output.push(`| ${arm}, dispersão | ${columns.map(([key]) => dispersionCell(validRows.map((row) => row[key]))).join(' | ')} | |`);
  }
  output.push('');
  return { output, medians, rowsByArm };
}

const output = [];
const api = table('E03a: breakpoint com uma e duas réplicas da api', apiRuns, apiArms, apiMeasures, [
  ['healthyOffered', 'Último ponto saudável (req/s)', 0],
  ['breakOffered', 'Quebra, oferecidas (req/s)', 0],
  ['breakAccepted', 'Quebra, aceitas (req/s)', 0],
  ['apiCoresAtBreak', 'CPU api somada na quebra', 2],
  ['k6CoresNearBreak', 'CPU k6 na quebra', 2],
  ['allCoresNearBreak', 'CPU de todos os containers na quebra', 2],
  ['hostSaturated', 'Host saturado', 0],
  ['largestShare', 'Maior fatia de uma réplica', 3],
  ['reason', 'Motivo da quebra', 0],
], { breakOffered: medianWithUnbroken });
output.push(...api.output);
const [single, double] = apiArms.map((arm) => api.medians.get(arm));
if (single?.breakOffered && double?.breakOffered) {
  const breakRatio =
    double.breakOffered === Number.POSITIVE_INFINITY
      ? `acima de ${cell(ratio(double.rampEndRate, single.breakOffered), 3)}, porque a mediana do api2 não quebrou até ${cell(double.rampEndRate, 0)} req/s`
      : cell(ratio(double.breakOffered, single.breakOffered), 3);
  output.push(`- api2 ÷ api1, quebra: ${breakRatio}; último ponto saudável: ${cell(ratio(double.healthyOffered, single.healthyOffered), 3)}.`);
}
if (single?.healthyOffered) {
  for (const arm of apiArms) {
    const values = api.rowsByArm
      .get(arm)
      .filter((row) => row.problems.length === 0)
      .map((row) => microsecondsPerAccepted(row.run, single.healthyOffered));
    output.push(`- ${arm}, CPU da api somada por aceita até ${cell(single.healthyOffered, 0)} req/s: ${values.map((value) => cell(value, 1)).join(', ')} µs (mediana ${cell(median(values), 1)} µs).`);
  }
}
output.push('');

const gateway = table('E03b: 500 mapas com um e dois gateways', gatewayRuns, gatewayArms, gatewayMeasures, [
  ['gatewayCores', 'CPU gateways somada', 3],
  ['busiestReplicaCores', 'CPU da réplica mais ocupada', 3],
  ['redisCores', 'CPU Redis', 3],
  ['messagesPerSecond', 'Mensagens/s', 0],
  ['droppedPerSecond', 'Descartadas/s', 1],
  ['p50', 'p50 (ms)', 0],
  ['p95', 'p95 (ms)', 0],
  ['p99', 'p99 (ms)', 0],
  ['connections', 'Conexões por réplica', 0],
]);
output.push(...gateway.output);
const [oneGateway, twoGateways] = gatewayArms.map((arm) => gateway.medians.get(arm));
if (oneGateway?.gatewayCores && twoGateways?.gatewayCores) {
  output.push(
    `- gw2 ÷ gw1: CPU somada ${cell(twoGateways.gatewayCores / oneGateway.gatewayCores, 3)}; réplica mais ocupada ${cell(twoGateways.busiestReplicaCores / oneGateway.gatewayCores, 3)}; Redis ${cell(twoGateways.redisCores / oneGateway.redisCores, 3)}.`,
  );
}
process.stdout.write(`${output.join('\n')}\n`);

if (single?.breakOffered && double?.breakOffered) {
  writeFileSync(
    'docs/experiments/assets/E03-api-breakpoint.svg',
    groupedBarChart({
      title: 'E03a: vazão da api com uma e duas réplicas, mediana de 3',
      unit: 'req/s',
      categories: ['Último ponto saudável', 'Quebra'],
      series: apiArms.map((arm) => {
        const middle = api.medians.get(arm);
        return { name: arm === 'api1' ? '1 réplica' : '2 réplicas', values: [middle.healthyOffered, Math.min(middle.breakOffered, middle.rampEndRate)] };
      }),
      decimals: 0,
      width: 600,
    }),
  );
}
if (oneGateway?.gatewayCores && twoGateways?.gatewayCores) {
  writeFileSync(
    'docs/experiments/assets/E03-gateway-cpu.svg',
    groupedBarChart({
      title: 'E03b: CPU com um e dois gateways, 500 mapas, mediana de 3',
      unit: 'núcleos',
      categories: ['Gateways somados', 'Réplica mais ocupada', 'Redis'],
      series: gatewayArms.map((arm) => {
        const middle = gateway.medians.get(arm);
        return { name: arm === 'gw1' ? '1 gateway' : '2 gateways', values: [middle.gatewayCores, middle.busiestReplicaCores, middle.redisCores] };
      }),
      decimals: 2,
      width: 680,
    }),
  );
}
