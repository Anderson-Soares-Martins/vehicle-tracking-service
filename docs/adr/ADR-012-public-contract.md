# ADR-012: O contrato público, no que a especificação deixava em aberto

- **Status:** aceita; revisada na Fase 2 (2026-12-11)
- **Data:** 2026-12-11

## Contexto

A Fase 1 escreve o contrato ([openapi.yaml](../openapi.yaml) e [websocket-protocol.md](../websocket-protocol.md)) e os testes de caixa-preta antes do código. A especificação define as rotas, o corpo da ingestão, os motivos de rejeição e as mensagens principais do WebSocket. Mas um teste de caixa-preta precisa fixar mais que isso: o formato dos erros, quem pode consultar, como o histórico pagina, e os nomes da configuração. Cada um desses pontos é uma decisão, e ficam registrados aqui com as opções consideradas.

## Decisões

### 1. Formato dos erros

| Opção | Prós | Contras |
| --- | --- | --- |
| O padrão do Nest e do Fastify (`{ statusCode, error, message }`) | não exige código | muda entre camadas (erro do Fastify, do Nest, do domínio) e não tem um código estável para o cliente decidir |
| RFC 9457 (`application/problem+json`) | é um padrão | o campo `type` é uma URI, e cada tipo precisa de uma página publicada |
| **`{ "error": { "code", "message" } }`** | um `code` estável em inglês para o cliente, e uma `message` em português para pessoas | é um formato próprio |

**Escolha: o envelope próprio.** Os códigos estão listados no `openapi.yaml`. A RFC 9457 fica como evolução, se o serviço passar a ser consumido por terceiros.

Na Fase 2 entraram dois códigos, para que nenhuma resposta saia do envelope: `not_found`, para rota inexistente, e `internal_error`, para falha inesperada (500). O 500 nunca traz a mensagem original do erro, que vai só para o log.

### 2. Quem pode consultar (RF03)

A especificação autentica a ingestão e o WebSocket, mas não diz nada sobre as consultas.

| Opção | Prós | Contras |
| --- | --- | --- |
| Consultas abertas | simples | qualquer um lê o histórico de qualquer veículo |
| **JWT do atendente, com checagem da frota** | o mesmo token do WebSocket; o mapa já o tem | a api precisa saber a frota de cada veículo |
| Chave de API por cliente | simples para integrações | não diz quais frotas cada pessoa pode ver |

**Escolha: o JWT do atendente.** Sem token, ou com token inválido, a resposta é 401. Para veículo ou frota fora das frotas do token, é 403 (`fleet_forbidden`). A frota de cada veículo vem do cadastro espelhado no Redis ([ADR-010](ADR-010-simplified-auth.md)), sem passar pelo Postgres.

### 3. Paginação do histórico

| Opção | Prós | Contras |
| --- | --- | --- |
| `offset` e `limit` | conhecido | o custo cresce com o offset, e uma posição atrasada gravada entre duas páginas desloca as seguintes |
| **cursor opaco por chave (`recordedAt` da última posição entregue)** | custo constante por página, sem repetir nem pular | não permite pular para a página N |

**Escolha: o cursor, como a especificação sugere.**

- `from` e `to` são obrigatórios, e o intervalo é `[from, to)`;
- a ordem é crescente de `recordedAt`;
- `limit` vai de 1 a 1.000, com padrão 100;
- a última página traz `nextCursor: null`;
- um cursor que o serviço não emitiu dá 400.

### 4. O formato da última posição e do `snapshot`

O mesmo objeto (`VehicleState`) serve à última posição, à rota da frota e aos itens do `snapshot`. Ele tem os campos da mensagem `position`, mais `online` e `lastSeenAt`, num objeto plano. A alternativa era aninhar (`{ position, status }`). O formato plano permite ao mapa tratar o `snapshot` e as mensagens `position` do mesmo jeito. Ele também deixa a alternativa de polling do E01 com o mesmo conteúdo do WebSocket.

### 5. Duas mensagens de WebSocket a mais

- **`vehicle_online`:** sem ela, o mapa não saberia da volta de um veículo que retorna mandando só duplicatas ([ADR-011](ADR-011-last-position-and-offline.md)).
- **`unsubscribed`:** confirma o `unsubscribe`. Sem a confirmação, o cliente não sabe a partir de quando as mensagens da frota pararam, e o teste do cancelamento teria uma condição de corrida.

### 6. `/health` informa o papel

`GET /health` responde `{ "status": "ok", "role": "api" }`. Com réplicas (E03), isso mostra qual papel respondeu. Não consulta dependências: quem faz isso é o `/ready`.

### 7. Tipos estritos e campos desconhecidos

- **Sem coerção de tipos.** `lat: "-27.5"`, `lat: null` e `speedKmh: true` dão 400. Atenção: o Fastify, por padrão, configura o Ajv com `coerceTypes: 'array'`. Nesse modo, `null` vira `0` e `true` vira `1`, e a posição seria aceita com um valor que o dispositivo nunca mandou. A Fase 2 precisa desligar a coerção, e os testes pegam isso.
- **Campos desconhecidos são ignorados** (leitor tolerante). Um firmware novo que mande um campo a mais (`accuracyMeters`, por exemplo) continua funcionando. A alternativa, recusar com 400, quebraria dispositivos a cada evolução.

### 8. Precisão da deduplicação

A chave usa `recordedAt` em milissegundos. `2026-12-11T11:45:00Z` e `2026-12-11T11:45:00.000Z` são a mesma posição.

### 9. Configuração

Os testes fixam os nomes das variáveis de ambiente, porque encurtam os tempos (offline em 3 s, heartbeat em 500 ms) para a suíte rodar rápido. Os padrões de produção estão no `.env.example`.

| Variável | Papel | Padrão | Uso |
| --- | --- | --- | --- |
| `ROLE` | todos | | `api`, `worker` ou `gateway` ([ADR-005](ADR-005-single-codebase-roles.md)) |
| `PORT` | todos | `3000` | porta HTTP |
| `HTTP_LISTEN_BACKLOG` | todos | o do Node (511) | tamanho da fila de conexões do `listen`. Existe para o [E09](../experiments/E09-listen-backlog.md), que manteve o padrão (Fase 5) |
| `REDIS_URL` | todos | | conexão com o Redis |
| `DATABASE_URL` | api, worker | | conexão com o Postgres |
| `LOG_LEVEL` | todos | `info` | nível do pino |
| `REGISTRY_FILE` | api | | arquivo do cadastro ([ADR-010](ADR-010-simplified-auth.md)) |
| `ATTENDANT_JWT_SECRET` | api, gateway | | segredo do JWT do atendente |
| `ATTENDANT_JWT_SECRET_FILE` | api, gateway | | arquivo com o segredo, usado se `ATTENDANT_JWT_SECRET` estiver vazio (Fase 2, [ADR-015](ADR-015-local-environment.md)) |
| `INGEST_MAX_BODY_BYTES` | api | `65536` | limite do corpo, acima dá 413 |
| `INGEST_MAX_FUTURE_SKEW_MS` | api | `30000` | tolerância de relógio adiantado |
| `INGEST_MAX_AGE_MS` | api | `86400000` | posição mais antiga aceita |
| `DEDUP_WINDOW_MS` | api | `3600000` | janela de deduplicação ([ADR-006](ADR-006-ingestion-idempotency.md)) |
| `QUEUE_MAX_LENGTH` | api | `7200000` | tamanho da fila acima do qual a api responde 503 ([ADR-002](ADR-002-redis-streams-queue.md)) |
| `HISTORY_BATCH_SIZE` | worker | `500` | posições por insert |
| `HISTORY_FLUSH_INTERVAL_MS` | worker | `200` | espera máxima por um lote |
| `HISTORY_WRITE_MODE` | worker | `batch` | `row` (um insert por posição), `batch` (um insert por lote) ou `copy` (`COPY` para uma tabela temporária). Existe para o [E02](../experiments/E02-history-write-modes.md) (Fase 5) |
| `PENDING_CLAIM_IDLE_MS` | worker | `30000` | tempo parado antes de outro consumidor retomar os pendentes |
| `DEAD_LETTER_MAX_DELIVERIES` | worker | `5` | entregas com erro de dado antes da dead-letter |
| `OFFLINE_AFTER_MS` | worker | `30000` | silêncio que torna um veículo offline |
| `OFFLINE_SCAN_INTERVAL_MS` | worker | `5000` | intervalo da varredura de offline |
| `WS_HEARTBEAT_INTERVAL_MS` | gateway | `15000` | intervalo do ping |
| `WS_BACKPRESSURE_SOFT_LIMIT_BYTES` | gateway | `1048576` | acima disso, só a posição mais recente de cada veículo |
| `WS_BACKPRESSURE_HARD_LIMIT_BYTES` | gateway | `4194304` | acima disso por tempo demais, fecha com 1013 |
| `WS_SLOW_CLIENT_TIMEOUT_MS` | gateway | `10000` | quanto tempo acima do limite duro |
| `SSE_ENABLED` | gateway | `false` | liga a rota SSE `/v1/stream/events`. Existe para o [E01](../experiments/E01-polling-sse-websocket.md) (Fase 5) e está descrita no [protocolo](../websocket-protocol.md#alternativas-medidas-na-fase-5-desligadas-por-padrão). O E01 manteve o WebSocket como padrão, e a rota continua desligada |
| `FANOUT_MODE` | gateway | `fleet` | `fleet` entrega só as frotas assinadas; `broadcast` entrega toda frota do token a todo cliente. Só para o [E04](../experiments/E04-broadcast-vs-fleet.md) (Fase 5), que manteve `fleet`: o `broadcast` custou 5,47 vezes a CPU do gateway |

De onde vem cada padrão:

- **Da especificação ou de ADRs anteriores:**
  - 30 s no futuro e 24 h no passado ([ADR-008](ADR-008-ingestion-validation.md));
  - 64 KiB de corpo e lotes de 500 ([capacity.md](../capacity.md));
  - janela de deduplicação de 1 h ([ADR-006](ADR-006-ingestion-idempotency.md));
  - fila de 7,2 milhões e dead-letter em 5 entregas ([ADR-002](ADR-002-redis-streams-queue.md));
  - offline em 30 s, com varredura de 5 s ([ADR-011](ADR-011-last-position-and-offline.md)).
- **Pontos de partida sem medição**, a rever com a Fase 4:
  - **flush do lote em 200 ms:** pesa pouco nos 2 s de latência até o histórico;
  - **retomada de pendentes em 30 s:** bem acima do tempo de gravar um lote, para não roubar mensagens de um worker lento mas vivo;
  - **heartbeat em 15 s:** abaixo do tempo de inatividade padrão de proxies reversos (60 s no `proxy_read_timeout` do nginx);
  - **limites de cliente lento (1 MiB, 4 MiB e 10 s):** valores redondos. O cenário `ws-fanout` com clientes lentos vai dizer se servem.

## Consequências

- O contrato é verificado pela suíte de caixa-preta ([ADR-013](ADR-013-blackbox-suite.md)). Mudar qualquer um destes pontos é mudar o contrato, e o teste correspondente muda junto.
- Os acréscimos à especificação (consultas autenticadas, `vehicle_online`, `unsubscribed` e `role` no `/health`) estão na tabela de desvios do README.
