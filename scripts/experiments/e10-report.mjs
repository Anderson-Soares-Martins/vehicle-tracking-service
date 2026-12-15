import process from 'node:process';
import { existsSync, writeFileSync } from 'node:fs';
import { groupByArm, median, readRuns, spread } from '../lib/experiment-runs.mjs';
import { formatNumber, groupedBarChart } from '../lib/svg-chart.mjs';

const arms = ['ws', 'poll1000', 'poll500', 'none'];
const pollArms = ['poll1000', 'poll500'];
const deliveryArms = ['ws', 'poll1000', 'poll500'];
const armNames = { ws: 'WebSocket', poll1000: 'polling a cada 1 s', poll500: 'polling a cada 0,5 s', none: 'só a ingestão' };
const megabyte = 1e6;
const latencyGoalMs = 1000;
const ingestP95GoalMs = 50;
const ingestP99GoalMs = 150;
const directory = process.argv[2] ?? 'docs/experiments/raw/E10';
const chartDirectory = process.argv[3] ?? 'docs/experiments/assets';
const runs = existsSync(directory) ? readRuns(directory) : [];
const e01Runs = existsSync('docs/experiments/raw/E01') ? readRuns('docs/experiments/raw/E01') : [];
const cell = (value, decimals) => (typeof value === 'number' && Number.isFinite(value) ? formatNumber(value, decimals) : '—');
const percent = (value) => (typeof value === 'number' && Number.isFinite(value) ? `${formatNumber(100 * value, 1)}%` : '—');
const numberOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const sum = (series) => Object.values(series ?? {}).reduce((total, value) => total + value, 0);

function clientMeasures(client) {
  if (!client) {
    return {};
  }
  const hasLatency = client.latencyMs.count > 0;
  const hasRequests = client.requestDurationMs.count > 0;
  return {
    pollRequestsPerSecond: client.perSecond.requests,
    requestP50: hasRequests ? client.requestDurationMs.p50 : null,
    requestP95: hasRequests ? client.requestDurationMs.p95 : null,
    requestP99: hasRequests ? client.requestDurationMs.p99 : null,
    clientMegabytesPerSecond: client.network ? client.network.rxBytes / client.windowSeconds / megabyte : null,
    clientBytesPerPosition: client.network && client.window.ownPositions > 0 ? client.network.rxBytes / client.window.ownPositions : null,
    positionsPerSecond: client.perSecond.ownPositions,
    p50: hasLatency ? client.latencyMs.p50 : null,
    p95: hasLatency ? client.latencyMs.p95 : null,
    p99: hasLatency ? client.latencyMs.p99 : null,
    non200: sum(client.window.non200),
    requestErrors: client.window.requestErrors,
    clientCores: client.client.cpuCores,
    clientEventLoopMax: Math.max(...client.client.shards.map((shard) => shard.eventLoopUtilization)),
  };
}

function measures(run) {
  const { services, machine, loadContainers, prometheus, ingest, outcomes } = run;
  const ingestWindow = ingest?.window;
  const pollRequests = run.client ? run.client.perSecond.requests : 0;
  return {
    label: run.label,
    problems: run.validation.valid ? [] : run.validation.problems,
    saturated: outcomes?.machineSaturated === true,
    notSustained: outcomes?.intervalNotSustained === true,
    serverCores: run.systemUnderTestCpuCores,
    apiCores: services.api.cpuCores,
    workerCores: services.worker.cpuCores,
    gatewayCores: services.gateway.cpuCores,
    redisCores: services.redis.cpuCores,
    postgresCores: services.postgres.cpuCores,
    achievedShare: numberOrNull(outcomes?.achievedRequestShare),
    ingestRequestsPerSecond: numberOrNull(ingestWindow?.requestsPerSecond),
    apiRequestsPerSecond: typeof ingestWindow?.requestsPerSecond === 'number' ? ingestWindow.requestsPerSecond + pollRequests : null,
    ingestP95: numberOrNull(ingestWindow?.httpReqDurationMs?.p95),
    ingestP99: numberOrNull(ingestWindow?.httpReqDurationMs?.p99),
    ingestMax: numberOrNull(ingestWindow?.httpReqDurationMs?.max),
    ingestWindowDropped: numberOrNull(ingestWindow?.droppedIterations),
    ingestDropped: numberOrNull(ingest?.droppedIterations),
    apiLoopP99Max: numberOrNull(prometheus?.eventLoopP99MaxMsByRole?.api),
    apiLoopP99Avg: numberOrNull(prometheus?.eventLoopP99AvgMsByRole?.api),
    apiLoopMax: numberOrNull(prometheus?.eventLoopMaxMsByRole?.api),
    workerLoopP99Max: numberOrNull(prometheus?.eventLoopP99MaxMsByRole?.worker),
    gatewayLoopP99Max: numberOrNull(prometheus?.eventLoopP99MaxMsByRole?.gateway),
    vmCores: numberOrNull(machine?.busyCores),
    vmShare: numberOrNull(machine?.busyShare),
    k6Cores: numberOrNull(loadContainers?.k6Cores),
    ...clientMeasures(run.client),
  };
}

const costColumns = [
  ['serverCores', 'CPU api + gateway + Redis', 3],
  ['netServerCores', 'Menos a base (`none`)', 3],
  ['apiCores', 'api', 3],
  ['workerCores', 'worker', 3],
  ['gatewayCores', 'gateway', 3],
  ['redisCores', 'Redis', 3],
  ['postgresCores', 'Postgres', 3],
];
const requestColumns = [
  ['pollRequestsPerSecond', 'Polling, req/s', 1],
  ['achievedShare', 'Do nominal', 'percent'],
  ['ingestRequestsPerSecond', 'Ingestão, req/s', 1],
  ['apiRequestsPerSecond', 'Total na api, req/s', 1],
  ['requestP50', 'Consulta p50 (ms)', 0],
  ['requestP95', 'Consulta p95 (ms)', 0],
  ['requestP99', 'Consulta p99 (ms)', 0],
  ['clientMegabytesPerSecond', 'MB/s no cliente', 2],
  ['clientBytesPerPosition', 'Bytes no cliente por posição vista', 0],
];
const deliveryColumns = [
  ['positionsPerSecond', 'Posições vistas/s', 0],
  ['p50', 'p50 (ms)', 0],
  ['p95', 'p95 (ms)', 0],
  ['p99', 'p99 (ms)', 0],
  ['non200', 'Respostas ≠ 200', 0],
  ['requestErrors', 'Erros de rede', 0],
];
const ingestColumns = [
  ['ingestP95', 'Ingestão p95 (ms)', 2],
  ['ingestP99', 'Ingestão p99 (ms)', 2],
  ['ingestMax', 'Ingestão máx. (ms)', 0],
  ['ingestWindowDropped', 'Descartadas na janela', 0],
  ['ingestDropped', 'Descartadas na execução', 0],
  ['apiLoopP99Max', 'Event loop api: pior p99 de 5 s (ms)', 1],
  ['apiLoopP99Avg', 'Event loop api: média do p99 (ms)', 1],
  ['apiLoopMax', 'Event loop api: maior parada (ms)', 0],
  ['workerLoopP99Max', 'Event loop worker: pior p99 (ms)', 1],
  ['gatewayLoopP99Max', 'Event loop gateway: pior p99 (ms)', 1],
];
const machineColumns = [
  ['vmCores', 'VM, núcleos ocupados', 2],
  ['vmShare', 'VM, uso', 'percent'],
  ['k6Cores', 'k6, núcleos', 2],
  ['clientCores', 'Cliente, núcleos', 2],
  ['clientEventLoopMax', 'Event loop do cliente, máx.', 3],
];
const columns = [...costColumns, ...requestColumns, ...deliveryColumns, ...ingestColumns, ...machineColumns];
const format = (value, decimals) => (decimals === 'percent' ? percent(value) : cell(value, decimals));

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
      anySaturated: validRows(arm).some((row) => row.saturated),
      anyNotSustained: validRows(arm).some((row) => row.notSustained),
      spreads: Object.fromEntries(columns.map(([key]) => [key, spread(validRows(arm).map((row) => row[key]))])),
      ...Object.fromEntries(columns.map(([key]) => [key, median(validRows(arm).map((row) => row[key]))])),
    },
  ]),
);

function validity(row) {
  if (row.problems.length > 0) {
    return `**não** (${row.problems.join('; ')})`;
  }
  const marks = [row.saturated ? 'máquina saturada' : null, row.notSustained ? 'não sustentou o intervalo' : null].filter(Boolean);
  return marks.length === 0 ? 'sim' : `sim; ${marks.join('; ')}`;
}

function table(title, tableColumns) {
  const lines = [`### ${title}`, '', `| Execução | ${tableColumns.map(([, name]) => name).join(' | ')} | Válida |`, `| --- |${' ---: |'.repeat(tableColumns.length)} --- |`];
  for (const arm of arms) {
    for (const row of rowsByArm.get(arm) ?? []) {
      lines.push(`| ${row.label} | ${tableColumns.map(([key, , decimals]) => format(row[key], decimals)).join(' | ')} | ${validity(row)} |`);
    }
    const middle = medians.get(arm);
    lines.push(`| **${arm}, mediana de ${String(middle.runs)}** | ${tableColumns.map(([key, , decimals]) => `**${format(middle[key], decimals)}**`).join(' | ')} | |`);
    lines.push(`| ${arm}, dispersão | ${tableColumns.map(([key]) => percent(middle.spreads[key])).join(' | ')} | |`);
  }
  lines.push('');
  return lines;
}

function e01PollSummary() {
  const e01ArmRows = (arm) =>
    e01Runs
      .filter((run) => run.label.replace(/-r\d+$/, '') === arm && run.validation.valid)
      .map((run) => ({
        serverCores: run.systemUnderTestCpuCores,
        apiCores: run.services.api.cpuCores,
        workerCores: run.services.worker.cpuCores,
        gatewayCores: run.services.gateway.cpuCores,
        ingestP95: run.ingest?.httpReqDurationMs?.p95 ?? null,
        ingestP99: run.ingest?.httpReqDurationMs?.p99 ?? null,
        ingestDropped: run.ingest?.droppedIterations ?? null,
        ...clientMeasures(run.client),
      }));
  const pollRows = e01ArmRows('poll');
  const e01Baseline = median(e01ArmRows('none').map((row) => row.serverCores));
  if (pollRows.length === 0 || typeof e01Baseline !== 'number') {
    return null;
  }
  for (const row of pollRows) {
    row.netServerCores = row.serverCores - e01Baseline;
  }
  const keys = Object.keys(pollRows[0]);
  return {
    runs: pollRows.length,
    spreads: Object.fromEntries(keys.map((key) => [key, spread(pollRows.map((row) => row[key]))])),
    ...Object.fromEntries(keys.map((key) => [key, median(pollRows.map((row) => row[key]))])),
  };
}

function comparisonTable() {
  const e01Poll = e01PollSummary();
  const lines = [
    '### Comparação: medianas',
    '',
    '| Braço | Execuções válidas | CPU sem a base (núcleos) | Dispersão | api | worker | gateway | Polling, req/s | p50 até o mapa (ms) | p95 até o mapa (ms) | p99 até o mapa (ms) | Bytes por posição vista | Event loop api, pior p99 (ms) | Ingestão p95 (ms) | Ingestão p99 (ms) | Descartadas na janela |',
    `| --- |${' ---: |'.repeat(15)}`,
  ];
  const line = (name, middle, notes = {}) =>
    `| ${name} | ${String(middle.runs)} | ${cell(middle.netServerCores, 3)} | ${percent(middle.spreads.netServerCores)} | ${cell(middle.apiCores, 3)} | ${cell(middle.workerCores, 3)} | ${cell(middle.gatewayCores, 3)} | ${cell(middle.pollRequestsPerSecond ?? 0, 1)} | ${cell(middle.p50, 0)} | ${cell(middle.p95, 0)} | ${cell(middle.p99, 0)} | ${cell(middle.clientBytesPerPosition, 0)} | ${notes.loop ?? cell(middle.apiLoopP99Max, 1)} | ${cell(middle.ingestP95, 2)}${notes.ingest ?? ''} | ${cell(middle.ingestP99, 2)}${notes.ingest ?? ''} | ${notes.dropped ?? cell(middle.ingestWindowDropped, 0)} |`;
  lines.push(line('WebSocket', medians.get('ws')));
  if (e01Poll) {
    lines.push(line('polling a cada 5 s (E01, outra sessão)', e01Poll, { loop: 'não medido', ingest: ' ¹', dropped: `${cell(e01Poll.ingestDropped, 0)} ¹` }));
  }
  lines.push(line('polling a cada 1 s', medians.get('poll1000')));
  lines.push(line('polling a cada 0,5 s', medians.get('poll500')));
  lines.push('', '¹ No E01, a ingestão foi medida na execução inteira, e não só na janela.', '');
  return lines;
}

function decision() {
  const ws = medians.get('ws');
  const lines = ['### Regra de decisão, aplicada pelo script', ''];
  if (ws.runs === 0) {
    lines.push('- Sem execução válida do WebSocket, não há veredito.', '');
    return lines;
  }
  const candidates = [];
  for (const arm of pollArms) {
    const middle = medians.get(arm);
    if (middle.runs === 0) {
      lines.push(`- ${armNames[arm]}: sem execução válida.`);
      continue;
    }
    if (middle.anySaturated) {
      lines.push(`- ${armNames[arm]}: sem conclusão, a máquina saturou em pelo menos uma execução.`);
      continue;
    }
    const failures = [];
    if (!(middle.p95 < latencyGoalMs)) {
      failures.push(`p95 até o mapa de ${cell(middle.p95, 0)} ms, não abaixo de ${cell(latencyGoalMs, 0)}`);
    }
    if (!(middle.ingestP95 < ingestP95GoalMs)) {
      failures.push(`p95 da ingestão de ${cell(middle.ingestP95, 2)} ms, não abaixo de ${String(ingestP95GoalMs)}`);
    }
    if (!(middle.ingestP99 < ingestP99GoalMs)) {
      failures.push(`p99 da ingestão de ${cell(middle.ingestP99, 2)} ms, não abaixo de ${String(ingestP99GoalMs)}`);
    }
    if (middle.ingestWindowDropped !== 0) {
      failures.push(`${cell(middle.ingestWindowDropped, 0)} iterações descartadas na janela, na mediana`);
    }
    if (failures.length === 0) {
      candidates.push(arm);
      lines.push(`- ${armNames[arm]}: candidato (p95 até o mapa de ${cell(middle.p95, 0)} ms; ingestão com p95 de ${cell(middle.ingestP95, 2)} ms e p99 de ${cell(middle.ingestP99, 2)} ms, sem descarte).`);
    } else {
      lines.push(`- ${armNames[arm]}: não é candidato: ${failures.join('; ')}.`);
    }
  }
  if (candidates.length === 0) {
    lines.push('- **Sem candidato, o WebSocket fica.**', '');
    return lines;
  }
  const cheapest = candidates.reduce((best, arm) => (medians.get(arm).netServerCores < medians.get(best).netServerCores ? arm : best));
  const middle = medians.get(cheapest);
  const relative = Math.abs(middle.netServerCores - ws.netServerCores) / ws.netServerCores;
  const widest = Math.max(middle.spreads.netServerCores ?? 0, ws.spreads.netServerCores ?? 0);
  const pollingWins = relative > widest && middle.netServerCores < ws.netServerCores;
  lines.push(
    `- Candidato de menor CPU: ${armNames[cheapest]}, com ${cell(middle.netServerCores, 3)} núcleo sem a base, contra ${cell(ws.netServerCores, 3)} do WebSocket. A diferença relativa é ${percent(relative)}, e a maior dispersão dos dois é ${percent(widest)}.`,
    pollingWins
      ? `- **O ${armNames[cheapest]} ganha:** gasta menos, e a diferença passa da dispersão.`
      : `- **O WebSocket fica:** ${middle.netServerCores >= ws.netServerCores ? 'o polling gasta mais' : 'a diferença é menor que a dispersão, e não é distinguível'}.`,
    '',
  );
  return lines;
}

const output = [
  ...table('Custo: CPU em núcleos, janela de 120 s', costColumns),
  ...table('Requisições e bytes', requestColumns),
  ...table('Entrega: latência até o mapa', deliveryColumns),
  ...table('Ingestão na janela e event loop', ingestColumns),
  ...table('Máquina e cliente', machineColumns),
  ...comparisonTable(),
  ...decision(),
];
process.stdout.write(`${output.join('\n')}\n`);

if (deliveryArms.every((arm) => typeof medians.get(arm).netServerCores === 'number')) {
  writeFileSync(
    `${chartDirectory}/E10-server-cpu.svg`,
    groupedBarChart({
      title: 'E10: CPU do servidor para 500 mapas, em núcleos, mediana de 3',
      unit: '',
      categories: ['api', 'worker', 'gateway', 'Redis', 'soma menos a base'],
      series: deliveryArms.map((arm) => {
        const middle = medians.get(arm);
        return { name: armNames[arm], values: [middle.apiCores, middle.workerCores, middle.gatewayCores, middle.redisCores, middle.netServerCores] };
      }),
      decimals: 2,
      width: 900,
    }),
  );
}
if (arms.every((arm) => typeof medians.get(arm).ingestP99 === 'number')) {
  writeFileSync(
    `${chartDirectory}/E10-ingest.svg`,
    groupedBarChart({
      title: 'E10: duração da ingestão na janela, em ms, no k6, mediana de 3',
      unit: '',
      categories: ['p95', 'p99'],
      series: arms.map((arm) => ({ name: armNames[arm], values: [medians.get(arm).ingestP95, medians.get(arm).ingestP99] })),
      decimals: 0,
      width: 820,
    }),
  );
}
