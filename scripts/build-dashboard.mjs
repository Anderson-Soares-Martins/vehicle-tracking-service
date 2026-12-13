import { writeFileSync } from 'node:fs';
import process from 'node:process';

const datasource = { type: 'prometheus', uid: 'prometheus' };
const rate = '$__rate_interval';
let id = 0;
let y = 0;
const panels = [];

function row(title) {
  panels.push({ type: 'row', id: ++id, title, collapsed: false, gridPos: { h: 1, w: 24, x: 0, y }, panels: [] });
  y += 1;
}

function quantiles(metric, filter = '', by = '') {
  const groups = by === '' ? 'le' : `le, ${by}`;
  return [0.5, 0.95, 0.99].map((q) => ({
    expr: `histogram_quantile(${q}, sum by (${groups}) (rate(${metric}_bucket${filter}[${rate}])))`,
    legendFormat: by === '' ? `p${Math.round(q * 100)}` : `p${Math.round(q * 100)} {{${by}}}`,
  }));
}

function timeseries(title, description, unit, targets, x, w = 8, extra = {}) {
  panels.push({
    type: 'timeseries',
    id: ++id,
    title,
    description,
    datasource,
    gridPos: { h: 8, w, x, y },
    fieldConfig: { defaults: { unit, min: 0, custom: { fillOpacity: 10, lineWidth: 1, showPoints: 'never' }, ...extra }, overrides: [] },
    options: { legend: { displayMode: 'list', placement: 'bottom' }, tooltip: { mode: 'multi', sort: 'desc' } },
    targets: targets.map((target, index) => ({ datasource, refId: String.fromCharCode(65 + index), ...target })),
  });
}

function nextLine() {
  y += 8;
}

const k6Run = 'testid=~"$testid"';
row('Gerador de carga (k6)');
timeseries('k6: requisições de ingestão por segundo', 'Requisições que o k6 completou, por cenário, e as que voltaram com status diferente de 202. Os percentis do k6 não aparecem aqui: os buckets dele começam em 5 ms, acima da latência medida. Os percentis do cliente estão no resumo de cada execução.', 'reqps', [
  { expr: `sum by (scenario) (rate(http_reqs_total{${k6Run},name="POST /v1/positions"}[${rate}]))`, legendFormat: '{{scenario}}' },
  { expr: `sum(rate(http_reqs_total{${k6Run},name="POST /v1/positions",expected_response="false"}[${rate}]))`, legendFormat: 'falhas' },
], 0);
timeseries('k6: VUs e iterações descartadas', 'Iterações descartadas são as que o executor de taxa de chegada não conseguiu começar a tempo: o serviço demorou ou o k6 ficou sem CPU.', 'short', [
  { expr: `sum(vus{${k6Run}})`, legendFormat: 'VUs' },
  { expr: `sum(rate(dropped_iterations_total{${k6Run}}[${rate}]))`, legendFormat: 'descartadas/s' },
], 8);
timeseries('k6: posições aceitas e recebidas pelos monitores', 'Aceitas: soma do campo accepted das respostas 202. Recebidas: mensagens position que chegaram aos monitores WebSocket do k6.', 'short', [
  { expr: `sum(rate(positions_accepted_total{${k6Run}}[${rate}]))`, legendFormat: 'aceitas/s' },
  { expr: `sum(rate(ws_positions_received_total{${k6Run}}[${rate}]))`, legendFormat: 'recebidas pelos monitores/s' },
], 16);
nextLine();

row('Ingestão (api)');
timeseries('Posições recebidas por segundo', 'Posições avaliadas nos lotes respondidos com 202, por resultado.', 'short', [
  { expr: `sum by (status) (rate(tracking_positions_received_total[${rate}]))`, legendFormat: '{{status}}' },
], 0);
timeseries('Latência do POST /v1/positions (202)', 'Do recebimento à resposta, medido pelo Fastify. Metas da especificação: p95 < 50 ms e p99 < 150 ms.', 's', quantiles('tracking_ingest_request_duration_seconds', '{code="202"}'), 8);
timeseries('Requisições por código HTTP', 'Inclui as recusadas antes do controller (401, 400, 413, 415).', 'reqps', [
  { expr: `sum by (code) (rate(tracking_ingest_request_duration_seconds_count[${rate}]))`, legendFormat: '{{code}}' },
], 16);
nextLine();
timeseries('Rejeições por motivo', 'Posições recusadas pela validação. Só aparecem os motivos com rejeição no período.', 'short', [
  { expr: `sum by (reason) (rate(tracking_positions_rejected_total[${rate}])) > 0`, legendFormat: '{{reason}}' },
], 0, 8, { noValue: 'nenhuma rejeição' });
timeseries('Fila: entradas sem confirmação por grupo', 'Pendentes mais não entregues, amostrado pela api a cada 1 s (XINFO GROUPS). Cresce no grupo que estiver parado.', 'short', [
  { expr: 'max by (group) (tracking_queue_pending_messages)', legendFormat: '{{group}}' },
], 8);
timeseries('Dead-letter', 'Entradas movidas para positions:dead-letter.', 'short', [
  { expr: `sum by (group) (increase(tracking_dead_letter_total[${rate}]))`, legendFormat: '{{group}}' },
], 16);
nextLine();

row('Histórico (worker)');
timeseries('Posições gravadas por segundo e tamanho médio do lote', 'Soma e média dos INSERTs aceitos pelo Postgres.', 'short', [
  { expr: `sum(rate(tracking_db_batch_size_sum[${rate}]))`, legendFormat: 'posições/s' },
  { expr: `sum(rate(tracking_db_batch_size_sum[${rate}])) / sum(rate(tracking_db_batch_size_count[${rate}]))`, legendFormat: 'posições por lote' },
], 0);
timeseries('Duração do INSERT', 'Só INSERTs aceitos.', 's', quantiles('tracking_db_write_duration_seconds', '{outcome="ok"}'), 8);
timeseries('INSERTs com erro por segundo', 'Postgres fora ou dado recusado; o worker tenta de novo.', 'short', [
  { expr: `sum(rate(tracking_db_write_duration_seconds_count{outcome="error"}[${rate}]))`, legendFormat: 'erros/s' },
], 16);
nextLine();

row('Tempo real (gateway)');
timeseries('Latência ponta a ponta', 'De recordedAt no aparelho até o gateway distribuir a posição. Inclui o relógio do aparelho; só conta frotas com alguém assistindo. Meta: p95 < 1 s.', 's', quantiles('tracking_e2e_latency_seconds'), 0);
timeseries('Conexões WebSocket', 'Conexões abertas somando todos os gateways.', 'short', [
  { expr: 'sum(tracking_ws_connections_active)', legendFormat: 'conexões' },
], 8);
timeseries('Mensagens enviadas por tipo', 'Mensagens entregues ao socket dos clientes.', 'short', [
  { expr: `sum by (type) (rate(tracking_ws_messages_sent_total[${rate}]))`, legendFormat: '{{type}}' },
], 16);
nextLine();
timeseries('Mensagens descartadas por motivo', 'superseded: posição trocada por outra mais nova do mesmo veículo; slow_client: cliente lento desconectado; unsubscribed e connection_closed: fila de quem saiu.', 'short', [
  { expr: `sum by (reason) (rate(tracking_ws_messages_dropped_total[${rate}]))`, legendFormat: '{{reason}}' },
], 0, 12);
timeseries('Bytes enviados por segundo', 'Payload das mensagens, sem cabeçalho de frame.', 'Bps', [
  { expr: `sum(rate(tracking_ws_bytes_sent_total[${rate}]))`, legendFormat: 'bytes/s' },
], 12, 12);
nextLine();

row('Processos');
timeseries('CPU por papel', 'Segundos de CPU por segundo de relógio: 100% = um núcleo inteiro.', 'percentunit', [
  { expr: `sum by (role) (rate(process_cpu_seconds_total[${rate}]))`, legendFormat: '{{role}}' },
], 0);
timeseries('Memória por papel', 'RSS do processo e heap usado do V8.', 'bytes', [
  { expr: 'sum by (role) (process_resident_memory_bytes)', legendFormat: 'rss {{role}}' },
  { expr: 'sum by (role) (nodejs_heap_size_used_bytes)', legendFormat: 'heap {{role}}' },
], 8);
timeseries('Atraso do event loop (p99)', 'p99 de cada coleta de 5 s, medido pelo prom-client com monitorEventLoopDelay. A resolução de 10 ms entra no número: parado, o container marca cerca de 15 ms.', 's', [
  { expr: 'max by (role) (nodejs_eventloop_lag_p99_seconds)', legendFormat: '{{role}}' },
], 16);
nextLine();

const dashboard = {
  uid: 'vehicle-tracking',
  title: 'Rastreamento de veículos',
  tags: ['tracking'],
  timezone: 'browser',
  editable: false,
  refresh: '5s',
  schemaVersion: 41,
  time: { from: 'now-15m', to: 'now' },
  templating: {
    list: [
      {
        name: 'testid',
        label: 'Execução do k6',
        type: 'query',
        datasource,
        query: { query: 'label_values(vus, testid)', refId: 'testid' },
        definition: 'label_values(vus, testid)',
        includeAll: true,
        allValue: '.*',
        current: { text: 'All', value: '$__all' },
        refresh: 2,
        sort: 2,
      },
    ],
  },
  panels,
};

const output = process.argv[2] ?? 'observability/grafana/dashboards/tracking.json';
writeFileSync(output, `${JSON.stringify(dashboard, null, 2)}\n`);
process.stdout.write(`${String(panels.length)} panels\n`);
