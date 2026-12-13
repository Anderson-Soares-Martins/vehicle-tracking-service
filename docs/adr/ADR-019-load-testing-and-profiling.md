# ADR-019: Ferramentas e método dos testes de carga e do profiling

- **Status:** aceita
- **Data:** 2026-12-12 (Fase 4), revisada em 2026-12-13 com a conferência do alvo raspado e as execuções refeitas

## Contexto

A seção 8 da especificação pede:

- cinco cenários de k6 em `load/`;
- os resultados do k6 no Prometheus, no mesmo dashboard do serviço;
- profiling sob carga com `clinic doctor` e `clinic flame`, ou `0x`, com os flamegraphs em `docs/experiments/assets/`;
- hardware, sistema e versões em cada relatório, e a mediana de pelo menos 3 execuções.

As metas vêm da seção 4 e estão no [ADR-016](ADR-016-metrics-and-dashboard.md). Os resultados estão em [docs/experiments/load-tests.md](../experiments/load-tests.md) e [docs/experiments/profiling.md](../experiments/profiling.md).

## Onde o k6 roda

| Opção | Prós | Contras |
| --- | --- | --- |
| k6 instalado no macOS | sem container a mais | cada requisição passa pelo encaminhamento de porta do OrbStack, do macOS para a VM; a versão depende do que está instalado |
| **k6 num serviço do compose, no perfil `load`** | fala com `api:3000` e `gateway:3000` direto na rede do compose; imagem com versão fixa (`grafana/k6:2.4.0`) | divide as CPUs da VM com o serviço medido |
| k6 noutra máquina | não disputa CPU com o serviço | não há outra máquina |

**Decisão:** serviço `k6` no compose, só no perfil `load`. O `docker compose up` continua igual.

- **Versão.** 2.4.0, a última estável na data. A linha 1.x termina na 1.8.3.
- **Estatísticas de uso desligadas.** `K6_NO_USAGE_REPORT=true`: o k6 não manda nada para fora.
- **Mesma máquina.** Gerador e serviço disputam CPU. Por isso, cada execução grava a CPU do container do k6 e a soma dos outros containers da VM (`docker stats` a cada 15 s). Quando o k6 descarta iterações, o relatório diz se foi o serviço que demorou ou o próprio k6 que ficou sem CPU.

## Como os resultados chegam ao Prometheus

O k6 2.4.0 tem duas saídas para o Prometheus. As duas foram testadas com 20 s de carga contra o `/health` e consultadas de volta.

| Opção | O que chegou | Contras |
| --- | --- | --- |
| `experimental-prometheus-rw` (remote write) | gauges por estatística: `k6_http_req_duration_p99`, `_p95`, `_count` | o próprio k6 avisa que a saída está obsoleta e será removida no k6 3 |
| **`opentelemetry` (OTLP por HTTP)** | contadores e histogramas clássicos: `http_reqs_total`, `http_req_duration_milliseconds_bucket`, `vus`, `dropped_iterations_total`, com o rótulo `testid` | os buckets do histograma são fixos: 0, 5, 10, 25, 50, 75, 100, 250 ms e acima |

**Decisão:** OTLP. O Prometheus 3.9.1 recebe por `--web.enable-otlp-receiver`, e o receptor de remote write ficou desligado.

O motivo não é precisão. As latências medidas ficam entre 0,5 ms e 3 ms, abaixo do primeiro bucket útil, e 150 ms nem é fronteira. Por isso:

- **Percentis do cliente** vêm do resumo do k6 (`--summary-export`), que é exato.
- **Percentis do servidor** vêm dos histogramas do próprio serviço, com fronteiras nas metas ([ADR-016](ADR-016-metrics-and-dashboard.md)).
- **As séries do k6 no dashboard** servem para taxa enviada, VUs, iterações descartadas e falhas.

## Token fora dos rótulos

No primeiro teste com WebSocket, o token do atendente apareceu nos rótulos `url` e `name` de 390 séries do Prometheus, porque vai na query da conexão ([docs/websocket-protocol.md](../websocket-protocol.md)).

- A conexão agora tem o nome fixo `WS /v1/stream`.
- O compose define `K6_SYSTEM_TAGS` sem o `url`.

As séries antigas ficaram só no Prometheus local, com tokens locais de 12 h.

## Cenários

| Arquivo | O que faz | Executor |
| --- | --- | --- |
| `load/ingest-steady.js` | 1.000, 5.000 e 10.000 veículos, uma posição a cada 5 s, 10 min por patamar | `constant-arrival-rate` por patamar |
| `load/ingest-spike.js` | 5.000 veículos mandam, ao mesmo tempo, um lote de 60 posições cobrindo os últimos 5 min | `per-vu-iterations` com `http.batch` de 20 requisições por VU |
| `load/ws-fanout.js` | 500 monitores, 50 por frota sintética, enquanto 10.000 veículos mandam 2.000 posições/s; 1 min de entrada e 10 min medidos | `per-vu-iterations` com `k6/websockets` |
| `load/soak.js` | 5.000 veículos (1.000 posições/s) e 100 monitores que reconectam a cada cerca de 2 min, por 1 h | `constant-arrival-rate` e `constant-vus` |
| `load/breakpoint.js` | de 5.000 a 50.000 requisições/s em 15 min, uma posição por requisição | `ramping-arrival-rate` e um guarda |

Os executores de taxa de chegada mantêm a taxa mesmo quando o serviço fica lento: a iteração que não cabe vira `dropped_iterations`, em vez de o teste aliviar a carga sozinho.

### Regras comuns

- **Veículos.** As 10 frotas sintéticas, intercaladas: 1.000 veículos são 100 de cada frota.
- **Patamares do `ingest-steady`.** Cada patamar começa no primeiro veículo que o patamar anterior nunca usou (`load/lib/stage-index.js`, com teste). Antes, cada patamar recomeçava no veículo 0, porque cada um é um cenário do k6 com o próprio contador de iterações. A última posição de um patamar e a primeira do seguinte saíam para o mesmo veículo e, no mesmo milissegundo, geravam uma duplicata de verdade. Isso aconteceu uma vez, no `ingest-steady` r3. As três execuções medidas usaram o script antigo, e a correção foi conferida numa execução curta.
- **`recordedAt`.** É o `Date.now()` do k6 na hora do envio. Assim ele não se repete nem volta no tempo para o mesmo veículo, e fica dentro dos 30 s de relógio adiantado e das 24 h de idade.
- **Limites (`thresholds`).** São as metas da seção 4: p95 < 50 ms e p99 < 150 ms na ingestão, p95 < 1 s ponta a ponta, nenhuma iteração descartada, nenhuma duplicata, recusa ou resposta diferente de 202, nenhum fechamento inesperado de WebSocket. Uma meta violada faz o k6 sair com o código 99, e o resultado lista qual foi.
- **Trechos medidos.** No `setup()`, cada cenário anuncia os trechos que importam, e o runner calcula as medidas só dentro deles:
  - `ingest-steady`: cada patamar, sem os primeiros 30 s;
  - `ws-fanout`: os 10 min depois da entrada dos monitores;
  - `soak`: o aquecimento de 15 min e o resto;
  - `ingest-spike` e `breakpoint`: o teste inteiro.

### Latência ponta a ponta no cliente

- Cada monitor assina uma frota e calcula `Date.now() − recordedAt` nas mensagens `position`. O relógio é o mesmo, porque o próprio k6 gerou o `recordedAt`.
- Com 500 monitores, são cerca de 100.000 mensagens por segundo. Para o k6 aguentar:
  - a mensagem é reconhecida pelo começo do texto e o `recordedAt` é recortado, sem `JSON.parse`;
  - a latência é registrada em 1 de cada 10 posições de cada monitor (`E2E_SAMPLE_EVERY`);
  - a contagem de posições vai para a métrica uma vez por segundo.

### Breakpoint

O runner lê as séries do Prometheus com um ponto a cada 15 s, e cada ponto tem a taxa dos 30 s anteriores. **Quebrar** é o primeiro ponto, confirmado pelo ponto seguinte (15 s depois), em que acontece qualquer destas coisas:

- o p99 da api passa de 150 ms;
- mais de 1% das respostas não é 202;
- o k6 descarta mais de 1% das iterações;
- a fila `history` passa de 10.000 e cresce por 1 min;
- a api aceita menos de 95% da taxa oferecida. Este só vale a partir do quinto ponto, porque os primeiros pegam a rampa começando.

A taxa oferecida vem da rampa, e não do que o k6 conseguiu completar, porque a taxa completada achata junto com o serviço. Ela é calculada 15 s atrás do ponto, porque a taxa de 30 s do Prometheus tem o meio da janela 15 s antes.

Para não encher o Redis e o Postgres depois da quebra, nem a memória do k6, o teste para sozinho quando:

- mais de 1% das requisições passa de 150 ms em três leituras seguidas de 5 s (o guarda lê o `/metrics` da api);
- a api aceita menos de 90% da taxa da rampa por 30 s seguidos, contados a partir de 30 s de teste. Isso pega tanto o serviço saturado quanto o gerador que não consegue mais mandar a taxa. Sem essa parada, um gerador saturado iria até o fim da rampa: a memória do k6 foi de 128 MB a 1,27 GB em 3,6 milhões de requisições, cerca de 340 bytes por requisição, e a rampa inteira (24,75 milhões de requisições) passaria de 8 GB numa VM de 11,7 GB;
- ou a fila passa de 1 milhão de entradas.

O resultado registra por que parou e o estado de cada recurso no ponto da quebra: CPU de cada papel, fila, VUs e CPU do k6.

A lógica do guarda está em `load/lib/breakpoint-guard.js`, com teste unitário, e o cálculo do ponto de quebra em `scripts/lib/breaking-point.mjs`, também com teste.

O k6 começa com 600 VUs prontos (`PREALLOCATED_VUS`). Com 200, ele já descartava iterações a partir de 7.600 req/s com poucos VUs ocupados: uma pausa de 11 ms a 18.000 req/s ocupa 200 VUs, e criar VU no meio do teste é lento.

Iteração descartada pelo k6 não aciona parada. Ela só tira carga do serviço, então não enche nem o Redis nem o Postgres. Ela entra só no critério de quebra, como fração da taxa de cada ponto.

Com 600 VUs prontos a 20.000 req/s, o k6 aguenta uma parada de cerca de 30 ms antes de descartar. Por isso, perto do teto, o descarte no k6 tende a ser o primeiro sinal, e o ponto exato depende desse número. Os resultados mostram, ao lado dele, o sinal do lado do serviço (aceitas abaixo de 95% ou p99 acima de 150 ms), que apareceu no mesmo ponto ou no seguinte.

Duas execuções da bateria foram descartadas e refeitas. As refeitas rodaram em sequência na manhã seguinte, e não intercaladas com os outros cenários como o r3. Os JSONs descartados estão em `docs/experiments/raw/invalidated/`.

- **r1.** Tinha uma parada aos 5.000 descartes acumulados. Ela parou o teste a 18.453 req/s, quando o serviço ainda aceitava 99% da taxa com p99 de 19,4 ms, porque 5.000 descartes são 0,3 s de tráfego nessa taxa. Refeita com o critério acima.
- **r2.** O Prometheus leu as métricas da api no alvo do worker, e os números do servidor saíram errados. Ver [a conferência do alvo raspado](#conferência-do-alvo-raspado).

## Uma execução: `npm run load -- <cenário>`

`scripts/load-run.mjs` roda um cenário de ponta a ponta:

1. Grava o ambiente: CPU, núcleos, memória, macOS, Docker e a VM do OrbStack, e as versões do Node, do Postgres, do PostGIS, do Redis e do k6, mais o commit.
2. **Zera o estado:** `TRUNCATE` da tabela de posições, `FLUSHALL` no Redis e restart da api, do worker e do gateway, esperando os três ficarem saudáveis. A api recarrega o cadastro no Redis ao subir, e a api e o worker recriam os grupos de consumo. Depois, confere se o Prometheus está lendo cada papel no alvo certo ([abaixo](#conferência-do-alvo-raspado)).
3. Lê os contadores antes, sobe o k6 com o `testid` da execução e amostra o `docker stats`.
4. Com `--kill-worker-after N`, mata o worker com `SIGKILL` N segundos depois do início e o sobe de novo 5 s depois. Com `--restart-worker-after N`, faz um restart normal (`SIGTERM`).
5. Espera a fila esvaziar e confere as contas: aceitas no k6 = aceitas no contador da api = linhas no Postgres com `received_at` depois do início.
6. Consulta o Prometheus em cada trecho: vazão, percentis da api, do INSERT e ponta a ponta, fila, WebSocket, e CPU, event loop, RSS e heap por papel.
7. Grava o resultado em `docs/experiments/raw/<cenário>/<execução>.json`. O resumo completo do k6, as séries de 15 s e o `docker stats` cru ficam em `.local/experiments/`, fora do Git.

`npm run load:report -- <cenário>` junta as execuções de um cenário numa tabela com cada execução e a mediana.

### Conferência do alvo raspado

Problema visto no breakpoint r2 da bateria:

- das 19:08:45 às 19:15:15 UTC, o alvo `worker:3000` do Prometheus respondeu com as métricas da api (`role="api"`);
- a api entrou duas vezes nas somas por papel: 38.256 aceitas/s no JSON, onde o real era cerca de 19.000;
- as séries do worker ficaram vazias.

O que foi investigado, sem chegar à causa:

- **Varredura do Prometheus inteiro**, desde a subida: a troca aconteceu só nessa janela.
- **Hipótese:** no restart das três, um container pegou o IP que era de outro, e a conexão do Prometheus continuou indo para o container antigo.
- **Teste da hipótese:** 12 restarts seguidos, registrando os IPs e o que cada alvo respondia.
  - A api e o gateway trocaram de IP entre si em 4 dos 12.
  - Em nenhum deles o Prometheus leu o papel errado.
- **Conclusão:** a troca de IP acontece, mas não reproduziu o problema. A causa fica em aberto.

Em vez de explicar, o runner passou a conferir (`scripts/lib/scrape-targets.mjs`, com teste):

- **Depois de cada reset:** espera até 30 s por uma leitura em que cada alvo (`api:3000`, `worker:3000`, `gateway:3000`) responde com o próprio papel e com um processo iniciado depois do restart (`process_start_time_seconds`). Se isso não acontece, reinicia as três de novo, até 3 vezes.
- **Depois de cada execução:** procura, na janela dela, qualquer alvo que tenha respondido com outro papel. Se acha, grava o intervalo em `scrapeCheck` no JSON e sai com o código 3, e a bateria marca a execução como falha.

As execuções medidas a partir da rodada 3 e as duas refeitas do breakpoint têm `scrapeCheck` vazio. As anteriores foram conferidas pela varredura.

No Prometheus 3, o rótulo `le` dos histogramas clássicos é normalizado como número decimal: o bucket de 1 s se chama `le="1.0"`, e não `le="1"`. Uma consulta com `le="1"` não acha a série e devolve vazio sem erro. Foi assim que a parcela de entregas abaixo de 1 s saiu vazia na primeira verificação de ws-fanout.

### Bateria: `npm run load:battery`

`scripts/load-battery.sh` roda as três rodadas em sequência. Cada rodada roda uma execução de cada cenário: `ingest-steady`, `ingest-spike`, `ws-fanout`, `breakpoint`, a de restart do worker e o `soak`.

- **Rodadas intercaladas.** As três execuções de um cenário ficam separadas por cerca de 2 h, e não seguidas. Se a máquina mudar ao longo do dia (temperatura, outro processo), a mudança aparece espalhada entre os cenários, e não concentrada num só.
- **Restart do worker.** A execução de restart é um `ingest-steady` com 10.000 veículos por 5 min:
  - o worker morre por `SIGKILL` aos 120 s e volta 5 s depois;
  - leva um restart normal aos 200 s.
  - O resultado vai para `docs/experiments/raw/chaos/`, para não entrar na mediana do `ingest-steady`.
- **Falhas.** Uma execução que falha não interrompe a bateria. O script conta as falhas e imprime o total no fim.
- **Duração.** Cerca de 2 h 10 min por rodada, e perto de 7 h no total.

### Por que zerar o estado a cada execução

| Opção | Problema |
| --- | --- |
| Não zerar | as chaves de deduplicação vivem 1 h. Um pico logo depois de outra execução reusa veículo e instante, e conta duplicatas que não existem. O heap e a tabela crescem de uma execução para a outra, e a terceira não é comparável com a primeira |
| Zerar só o Postgres | resolve a tabela, mas não as chaves nem o heap |
| **Zerar Postgres e Redis e reiniciar os papéis** | as três execuções partem do mesmo estado. Os primeiros segundos pegam o processo frio, e é por isso que os 30 s iniciais de cada patamar ficam fora |

Consequência para o soak: com o Redis vazio no início, a memória do Redis sobe a hora inteira, por desenho. Cada posição aceita deixa uma chave de deduplicação que vive 1 h ([ADR-006](ADR-006-ingestion-idempotency.md)), e o soak dura exatamente 1 h. O critério de vazamento olha os processos Node, não o Redis.

## Capturas do Grafana

As capturas em `docs/experiments/assets/` são do dashboard provisionado, no intervalo de uma execução e com a variável `testid` dela. `scripts/grafana-shot.sh <endereço> <arquivo> [altura]` abre o endereço no Chrome for Testing headless (o caminho vem de `CHROME`, com o cache do Playwright como padrão), com um perfil temporário. O endereço é:

```text
http://127.0.0.1:3400/d/vehicle-tracking?orgId=1&from=<início em ms>&to=<fim em ms>&timezone=utc&var-testid=<execução>&kiosk&theme=light&refresh=
```

- **Tempo de renderização.** Com janelas de 30 min ou 1 h, os painéis saíam em branco com 25 s, e só renderizaram com 90 s (`--virtual-time-budget=90000`).
- **Sem atualização automática.** O `refresh=` vazio desliga a atualização a cada 5 s, que reiniciava as consultas antes de terminarem.
- **Sem captura do `ingest-spike`.** O pico dura cerca de 2 s, menos que o intervalo de leitura de 5 s. No r3, o painel mostraria uma fila de 12.500 entradas, quando a leitura direta, a cada 100 ms, viu 182.640.

## Event loop: o que o número quer dizer

- O `prom-client` mede com o `monitorEventLoopDelay` do Node, com resolução de 10 ms, e zera o histograma a cada coleta. O valor é o p99 de cada janela de 5 s.
- O Node registra o intervalo inteiro do timer, e não só o atraso. Medido parado, sem carga:
  - no macOS: p99 de 12 ms com resolução de 10 ms, e de 1,3 ms com resolução de 1 ms;
  - no container: 15 ms e 4,7 ms.
- Por isso o painel nunca fica abaixo de cerca de 15 ms. A meta (p99 < 100 ms) é avaliada sobre esse número, que fica acima do atraso real.
- A resolução não mudou para 1 ms porque isso acordaria cada processo 1.000 vezes por segundo durante o teste.

## Profiling

| Opção | Resultado |
| --- | --- |
| `clinic doctor` e `clinic flame` 13.0.0 (última versão de 28/06/2023) | no Node 26.14.0, saíram com código 0 e não gravaram nada, nem a pasta `.clinic`. Testado com ESM e CommonJS |
| `clinic` num Node mais antigo | mediria outro runtime, e não o que roda em produção |
| `node --cpu-prof` | embutido, mas gera `.cpuprofile`, que precisa de um visualizador à parte |
| **`0x` 6.0.0 (07/07/2025)** | funciona no Node 26 e gera o `flamegraph.html` direto |

**Decisão:** `0x`, como dependência de desenvolvimento com versão exata.

- **Coleta no container.** O estágio `profiler` do `Dockerfile` roda `0x --collect-only` em volta do `node dist/main.js`, e o `docker-compose.profile.yml` troca a imagem da api, do worker e do gateway por ele. O flamegraph é montado no macOS com `npx 0x --visualize-only`.
- **Desligar o processo.** O `0x` roda o Node como processo filho e só grava o perfil quando o filho sai.
  - Sem `init: true` e `TINI_KILL_PROCESS_GROUP=1`, o `docker compose stop` não chegava ao filho e esperava os 120 s de tolerância.
  - O `0x` grava o log do V8 na pasta de trabalho, então `/app` precisa ser gravável pelo usuário `node`. Sem isso, o log ia para a saída padrão.
- **Execuções separadas.** O `--prof` do V8 custa CPU. As execuções com profiler nunca entram nas medianas.
  - A 10.000 requisições/s com a api e o worker perfilados, o k6 descartou 728 de 1.199.276 iterações. Isso já reprova o limite de zero descartes dos testes medidos. Não há execução sem profiler nessa mesma taxa para comparar, então o número não mede o custo do profiler, só mostra que a execução perfilada não serve de medida.
- **Um comando.** `npm run load:profile -- ingest` perfila a api e o worker a 10.000 requisições/s. `npm run load:profile -- ws` perfila o gateway com 500 monitores. O script:
  - troca a imagem;
  - roda o k6;
  - para os papéis com `SIGINT`;
  - gera o flamegraph;
  - volta os papéis para a imagem normal, mesmo se o k6 falhar.
  - Ele não zera o estado, porque o reset do runner subiria os papéis de novo sem o override do profiler.
- **Resumo em texto.** `npm run profile:summary -- <pasta do 0x>` lê o arquivo de amostras do V8 e conta por estado da VM, por pacote e por função.
  - A coluna que mais ajuda é "pacote mais próximo do topo". Ela atribui cada amostra ao primeiro pacote da pilha que não é o núcleo do Node.
  - Assim, uma escrita em socket aparece como custo do ioredis, do fastify ou do ws, e não como `node:net`.
  - O flamegraph mostra o mesmo, mas não dá números para citar.
- **O papel do `clinic doctor`.** Event loop, GC, heap e uso de CPU já estão no dashboard, por papel.

Os perfis e o que eles mostram estão em [`docs/experiments/profiling.md`](../experiments/profiling.md).

## Consequências

- Os cinco cenários, o runner e o agregador rodam com `docker compose up` mais `npm run load -- <cenário>`.
- O gerador de carga divide a máquina com o serviço, e cada número vem junto com a CPU do k6 e dos outros containers.
- As medições ficam versionadas em JSON, uma por execução, e podem ser refeitas com o mesmo comando.
- O que foi medido, e o que passou e não passou nas metas, está em [docs/experiments/load-tests.md](../experiments/load-tests.md#resultado-contra-as-metas).
- Uma execução com o alvo do Prometheus trocado não entra mais nas medianas sem aviso: ela sai com código 3.
