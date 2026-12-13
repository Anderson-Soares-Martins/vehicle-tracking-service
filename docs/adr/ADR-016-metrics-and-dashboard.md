# ADR-016: Métricas do serviço e dashboard provisionado

- **Status:** aceita; revisada na Fase 5 (2026-12-13), na coleta pelo Prometheus
- **Data:** 2026-12-11 (Fase 3)

## Contexto

A seção 7 da especificação pede as métricas padrão do Node e uma lista de métricas do serviço, mais um dashboard do Grafana provisionado por JSON no repositório. O dashboard precisa mostrar vazão, latência p50, p95 e p99, CPU e memória por papel, atraso do event loop, conexões WebSocket e a fila. Ele vai ser aberto durante os testes de carga da Fase 4.

As metas da especificação que essas métricas precisam mostrar:

| Meta | Valor |
| --- | --- |
| Latência da ingestão | p95 < 50 ms, p99 < 150 ms |
| Latência ponta a ponta | p95 < 1 s |
| Atraso do event loop | p99 < 100 ms sob carga |

Cada papel já tinha um `Registry` próprio, com o rótulo `role` e as métricas padrão ([ADR-005](ADR-005-single-codebase-roles.md)). Faltava decidir onde mora cada métrica, com que rótulos, onde se mede cada tempo e o que o gauge da fila conta.

## Onde mora cada métrica

Cada métrica fica no papel que vê o fato. Assim, nenhuma métrica precisa de chamada a outro processo.

| Papel | Métrica | Rótulos |
| --- | --- | --- |
| api | `tracking_positions_received_total` | `status`: `accepted`, `duplicate`, `rejected` |
| api | `tracking_positions_rejected_total` | `reason`: os 7 motivos do contrato |
| api | `tracking_ingest_request_duration_seconds` (histograma) | `code`: o status HTTP da resposta |
| api | `tracking_queue_pending_messages` (gauge) | `group`: `history`, `realtime` |
| worker | `tracking_db_batch_size` (histograma) | |
| worker | `tracking_db_write_duration_seconds` (histograma) | `outcome`: `ok`, `error` |
| worker | `tracking_dead_letter_total` | `group`: `history` |
| gateway | `tracking_e2e_latency_seconds` (histograma) | |
| gateway | `tracking_ws_connections_active` (gauge) | |
| gateway | `tracking_ws_messages_sent_total` | `type`: os 6 tipos de mensagem do servidor |
| gateway | `tracking_ws_messages_dropped_total` | `reason`: `superseded`, `unsubscribed`, `slow_client`, `connection_closed` |
| gateway | `tracking_ws_bytes_sent_total` | |
| gateway | `tracking_sse_connections_active`, `tracking_sse_messages_sent_total`, `tracking_sse_messages_dropped_total` e `tracking_sse_bytes_sent_total` | os mesmos do WebSocket. Só existem com `SSE_ENABLED=true` (E01, Fase 5) |

O `tracking_dead_letter_total` não está na especificação. Sem ele, uma entrada movida para a dead-letter só apareceria lendo a stream `positions:dead-letter` no Redis ([ADR-002](ADR-002-redis-streams-queue.md)).

## Rótulos

- **Nenhum rótulo por veículo ou frota.** Com 10.000 veículos, um rótulo `vehicleId` criaria 10.000 séries por métrica, e o Prometheus local passaria a ser o gargalo do teste de carga. A visão por frota fica no mapa.
- **Só rótulos de valores conhecidos.** Status, motivo, tipo, grupo e resultado vêm de listas fixas no código. O `code` da ingestão é o único aberto, e só tem os códigos HTTP que a rota devolve.
- **Toda combinação conhecida começa em zero.** Sem isso, a série só nasce no primeiro evento, o `rate()` e o `increase()` perdem o primeiro ponto, e um painel vazio não diz se "não houve" ou se "não está medindo". O primeiro teste de `test/blackbox/metrics.spec.ts` confere as séries zeradas antes de qualquer tráfego.

## Latência da ingestão

| Opção | Prós | Contras |
| --- | --- | --- |
| Interceptor do Nest no controller | fica no código do Nest | não vê o que o Fastify recusa antes do controller: o 401 do hook de autenticação, o 400 do JSON Schema, o 413 e o 415 |
| **Hook `onResponse` do Fastify, filtrado pela rota** | vê toda resposta da rota, com o `reply.elapsedTime` do próprio Fastify | depende de um detalhe do Fastify (`request.routeOptions.url`) |
| Medir no simulador ou no k6 | inclui a rede | não fica no Prometheus do serviço |

**Decisão:** hook `onResponse`, com o status HTTP no rótulo `code`. O painel de latência usa só `code="202"`, para não misturar respostas recusadas em microssegundos com as aceitas. O painel de requisições por código mostra as recusadas. A suíte confere o 401, o 400 e o 415; o 413 foi conferido à mão no compose.

## Fila: o que o gauge conta

A especificação chama o gauge de "lag da stream/consumer group". Com dois grupos, a pergunta útil é: quantas entradas cada grupo ainda não confirmou?

| Opção | O que mede | Problema |
| --- | --- | --- |
| `XLEN` | entradas ainda na stream | com o `XACKDEL ACKED`, a entrada só sai quando os dois grupos confirmam. Não diz qual grupo está parado |
| `XPENDING` | entregues e não confirmadas | com o worker parado, nada é entregue, e o número fica baixo enquanto a fila cresce |
| **`XINFO GROUPS`: `pending` + `lag`** | entregues e não confirmadas, mais as ainda não entregues, por grupo | o `lag` pode vir nulo, segundo a documentação do Redis |

**Decisão:** `pending + lag` por grupo. Conferido no Redis 8.12.2: o `lag` continua certo depois que o `XACKDEL ACKED` apaga entradas. Se o `lag` vier nulo ou o grupo não existir, o gauge usa o `XLEN`, que é um teto. Se a stream não existir, a fila está vazia.

- **Quem lê.** A api, no mesmo `QueueMonitor` que já lia o `XLEN` a cada 1 s para o `queue_full` ([ADR-014](ADR-014-libraries-and-runtime-constants.md)). Ler o Redis a cada coleta do Prometheus também funcionaria, mas cada réplica da api faria a mesma leitura, e uma coleta dependeria do Redis responder. O valor pode estar até 1 s atrasado, mais os 5 s da coleta.
- **Redis fora.** O gauge é apagado, e o painel fica sem dado. Mostrar o último valor esconderia que ninguém está medindo.
- **Várias réplicas da api.** Todas leem a mesma fila. O painel usa `max by (group)`, e não `sum`.

A suíte confere os dois lados: com o Postgres cortado, o grupo `history` passa de 20 enquanto o `realtime` fica em 0; quando o Postgres volta, o `history` volta a 0.

## Latência ponta a ponta

A especificação define a métrica como "do `recordedAt` até o envio pelo gateway".

| Opção | Prós | Contras |
| --- | --- | --- |
| No worker, ao publicar | um ponto só | não inclui o Pub/Sub nem o gateway |
| No gateway, para cada cliente | inclui a fila de cada cliente | uma observação por cliente: com 500 mapas, a mesma posição conta 50 vezes, e o histograma passa a medir quantos assistem |
| **No gateway, uma vez por posição, ao distribuir** | uma observação por posição e por gateway | não inclui a fila de saída de cada cliente |
| No navegador | é a latência que o atendente vê | não chega ao Prometheus |

**Decisão:** uma observação por posição, no gateway, quando ele recebe a posição do Pub/Sub e a distribui aos clientes locais. O mapa mede também no navegador ([ADR-018](ADR-018-attendant-map.md)), o que cobre a parte que falta.

Limites dessa medida, que o painel e o README repetem:

- **Usa o relógio do aparelho.** Um relógio adiantado diminui a latência; ela é cortada em zero, para não ficar negativa. Um atrasado aumenta. O simulador tem um modo para isso ([ADR-017](ADR-017-simulator-routes-and-synthetic-fleets.md)).
- **Só conta frotas com alguém assistindo.** O gateway só assina no Redis as frotas que têm cliente ([ADR-004](ADR-004-websocket-redis-pubsub.md)). Sem mapa aberto, não há observação, e o teste de carga precisa manter clientes conectados. A suíte confere que nada é observado sem assinatura.
- **Volta de queda de sinal.** O canal de tempo real só publica a posição que avança a última posição do veículo ([ADR-011](ADR-011-last-position-and-offline.md)). Do lote acumulado, só a mais nova é observada, com a idade que ela tem.

## Buckets

Os buckets cobrem as metas com uma fronteira exata em cada uma. Assim, a fração abaixo da meta sai do contador do bucket, sem interpolação.

| Histograma | Buckets | Por quê |
| --- | --- | --- |
| Ingestão | 1 ms a 2,5 s, com 50 ms e 150 ms | as metas p95 e p99. O 1 ms e o 2,5 ms entraram depois da primeira medição: com o simulador, o p50 ficou perto de 3 ms, e com o menor bucket em 5 ms o Grafana interpolava dentro de um bucket só |
| Ponta a ponta | 5 ms a 300 s, com 1 s | a meta p95. Medido num cliente WebSocket na mesma máquina, com o simulador: p50 5 ms, p95 15 ms e p99 34 ms. Com o menor bucket em 50 ms, o painel mostrava p50 de 25 ms, um número que nenhuma posição teve. Os de 30 s a 300 s cobrem relógio atrasado e queda de sinal |
| Tamanho do lote | 1 a 500 | o `HISTORY_BATCH_SIZE` vai até 500 |
| Duração do INSERT | 1 ms a 5 s | medido com 100 posições por segundo: p50 8 ms, p95 22 ms. O teto de 5 s fica abaixo do timeout de consulta de 10 s |

O histograma do tamanho do lote só observa os INSERTs aceitos. Assim, a soma dele é o total de posições gravadas, e o painel de "posições gravadas por segundo" sai dela.

## WebSocket

- **Enviada** quer dizer entregue ao `ws.send`, não recebida pelo cliente. Os bytes contam só o payload, sem o cabeçalho do frame.
- **Descartadas** são as mensagens que entraram na fila de um cliente e não saíram:
  - `superseded`: o cliente lento recebeu uma posição mais nova do mesmo veículo, e a antiga saiu da fila ([ADR-004](ADR-004-websocket-redis-pubsub.md));
  - `unsubscribed`: a fila daquela frota foi limpa quando o cliente saiu dela;
  - `slow_client`: a conexão foi fechada por lentidão com mensagens na fila;
  - `connection_closed`: a conexão fechou com mensagens na fila, ou alguém tentou enfileirar depois de fechar.

A posição mais antiga que o tempo real não publica nunca vira mensagem, então não é um descarte do WebSocket. Ela vai para o histórico normalmente.

## Dashboard

- O JSON fica em `observability/grafana/dashboards/tracking.json`, e o Grafana o carrega ao subir. A edição pela interface está desligada, para o arquivo ser a única fonte.
- O JSON é gerado por `npm run dashboard:build` (`scripts/build-dashboard.mjs`). São 25 painéis no JSON (20 gráficos e 5 linhas de agrupamento; eram 21 antes da linha do k6), e as consultas ficam legíveis num arquivo só, em vez de espalhadas num JSON de quase 1.000 linhas.
- As linhas do dashboard: gerador de carga (k6, desde a Fase 4, ver [ADR-019](ADR-019-load-testing-and-profiling.md)), ingestão (api), histórico (worker), tempo real (gateway) e processos. A linha do k6 filtra pela variável `testid`, que separa uma execução da outra. Os painéis de processo usam as métricas padrão do `prom-client`: `process_cpu_seconds_total`, `process_resident_memory_bytes`, `nodejs_heap_size_used_bytes` e `nodejs_eventloop_lag_p99_seconds`.
- **Conferido:** cada consulta foi rodada no Prometheus com o simulador mandando cerca de 100 posições por segundo e um cliente WebSocket conectado, e todas devolveram dados. A exceção é "Rejeições por motivo", que só mostra os motivos com rejeição no período e fica com "nenhuma rejeição" quando não há. O Grafana carregou o dashboard na pasta "Rastreamento", e uma captura de tela num Chromium headless mostrou os 21 painéis com dados. Depois da troca dos buckets, o p50 da latência ponta a ponta passou a 5,3 ms nos mesmos dados.

## Revisão na Fase 5: um alvo por réplica

Até a Fase 4, o Prometheus raspava três alvos fixos: `api:3000`, `worker:3000` e `gateway:3000`. O E03 sobe duas réplicas da api e do gateway, e aí o nome `api` resolve para dois endereços. Com alvo fixo, cada raspagem cairia numa réplica, e os contadores iriam e voltariam entre os valores das duas. As opções:

| Opção | Prós | Contras |
| --- | --- | --- |
| Alvos fixos por réplica (`vehicle-tracking-api-1`, `-2`) | sem mudança de mecanismo | o arquivo muda a cada número de réplicas, e o nome do container depende do projeto do compose |
| Descoberta pelo Docker (`docker_sd_configs`) | acha qualquer container | o Prometheus precisaria do socket do Docker, que dá controle da máquina |
| **Descoberta pelo DNS do compose (`dns_sd_configs`)** | um alvo por réplica, sem nada a mais montado; vale para 1 ou N réplicas | o rótulo `instance` passa a ser o IP, que muda quando o container é recriado |

**Escolha: o DNS do compose** ([`observability/prometheus.yml`](../../observability/prometheus.yml)). O Prometheus pergunta a cada 5 s pelos nomes `api`, `worker` e `gateway`, e cada endereço vira um alvo. Um `relabel` grava o nome no rótulo `service`, que diz de qual serviço o alvo veio sem depender do IP.

- Toda consulta do dashboard já agregava as séries, por papel ou por um rótulo de lista fixa: soma, ou máximo no event loop e na fila. Por isso todas seguem valendo com uma ou várias réplicas.
- O runner da carga confere, depois de recriar os containers, que há um alvo por réplica e que todos mostram um processo novo ([`scripts/lib/scrape-targets.mjs`](../../scripts/lib/scrape-targets.mjs)).
- Um painel por `instance` mostraria IPs, e um container recriado vira outra série. Nenhum painel usa `instance` hoje.

## Consequências

- Os testes de carga da Fase 4 têm onde olhar sem código novo.
- A latência ponta a ponta depende de haver mapas abertos e do relógio dos aparelhos. O k6 da Fase 4 precisa abrir conexões WebSocket, ou o painel fica vazio.
- O custo das métricas no caminho quente, um `inc` por lote e um `observe` por requisição, não foi medido. O E07 compara a rota com e sem o Nest, e o flamegraph da Fase 4 mostra se o `prom-client` aparece.
