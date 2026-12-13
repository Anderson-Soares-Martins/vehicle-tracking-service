# ADR-014: Bibliotecas de runtime e constantes ainda não medidas

- **Status:** aceita
- **Data:** 2026-12-11 (Fase 2), revisada na Fase 4 com a medição de três constantes e na Fase 5 com o `backlog` do `listen`

## Contexto

A Fase 2 escolheu as bibliotecas que o serviço usa em produção e fixou no código vários tempos e limites. Os tempos de configuração (lote, offline, heartbeat, cliente lento) estão no [ADR-012](ADR-012-public-contract.md). Este ADR trata do resto: o que ficou no código, sem variável de ambiente.

A especificação pede para não inventar números. Por isso, cada constante abaixo tem o motivo da escolha e a marca **não medida**, até a Fase 4 medir.

## Bibliotecas

| Peça | Escolha | Alternativa | Por quê |
| --- | --- | --- | --- |
| Cliente Redis | `ioredis` 6 | `redis` (node-redis), o cliente oficial | Testado num spike descartável, atrás do Toxiproxy: com o Redis fora, o comando falha na hora (`enableOfflineQueue: false` e `commandTimeout`); a leitura bloqueante funciona numa conexão própria; o subscriber volta a assinar sozinho (`autoResubscribe`); e `XACKDEL`, que existe desde o Redis 8.2.0 (segundo o `COMMAND DOCS XACKDEL` do Redis 8.12.2), passa por `call()`. No node-redis, reconectar o subscriber e rodar comandos novos dá mais trabalho. |
| Postgres | `pg` 8, com `Pool` | | O [ADR-009](ADR-009-sql-without-orm.md) já fixou SQL direto com o `pg`. Ele também tem `COPY`, pelo `pg-copy-streams`, para o E02. |
| JWT | `jose` 6 | `jsonwebtoken` | O `jose` é ESM, não tem dependências e é mantido. O `jsonwebtoken` é CJS e mais antigo. |
| Configuração | `zod` 4 | `@nestjs/config` com `class-validator` | A validação e o tipo ficam num lugar só, por papel (`discriminatedUnion` em `ROLE`), sem decorators. Com a configuração inválida, o processo sai com código 1 e lista os problemas. |
| Log | `pino` 10 | o logger do Nest | Log estruturado em JSON, como pede a especificação. O logger do Nest é redirecionado para o pino. |
| Métricas | `prom-client` 15 | | Pedido pela especificação. Cada papel tem o próprio `Registry`, com o rótulo `role`. |
| WebSocket | `ws` 8, direto | `WsAdapter` do Nest | No [ADR-001](ADR-001-nestjs-on-fastify.md), na revisão da Fase 2. |

## Constantes no código

Na Fase 2, todas eram **não medidas**. A Fase 4 mediu as três que pesam sob carga: o timeout de comando Redis, o timeout de consulta Postgres e a amostragem da fila. Os números estão em [Medido na Fase 4](#medido-na-fase-4). Nenhuma precisou mudar, então nenhuma virou variável de ambiente. As outras continuam não medidas.

| Constante | Valor | Onde | Por quê |
| --- | --- | --- | --- |
| Timeout de comando Redis | 1 s | `src/infra/redis.ts` | Passar de 1 s indica Redis fora ou travado, e a api responde 503 em vez de segurar a requisição. **Medido:** o comando mais lento que o serviço manda levou 107 ms, e a média fica em microssegundos. O relógio corre no processo, então um event loop congestionado também dispara o timeout ([Medido na Fase 5](#medido-na-fase-5)). |
| Guarda da leitura bloqueante | 5 s | `src/infra/redis.ts` | Maior que o maior `BLOCK` usado (1 s), para só cortar uma conexão de fato perdida. |
| Espera da reconexão Redis | 100 ms × tentativa, até 1 s | `src/infra/redis.ts` | Volta rápido de uma queda curta, sem martelar o Redis numa queda longa. |
| Espera do `QUIT` ao desligar | 500 ms | `src/infra/redis.ts` | Com o Redis fora, o `QUIT` nunca responde. Depois disso a conexão é cortada. |
| Pool do Postgres | 10 conexões | `src/infra/database/database.ts` | O padrão do `pg` (`node_modules/pg-pool/index.js`). O worker grava um lote por vez, e a api só usa o banco nas consultas de histórico. |
| Timeout de conexão Postgres | 2 s | `src/infra/database/database.ts` | Com o banco fora, a consulta de histórico falha em 2 s com 503, e não no timeout do sistema operacional. |
| Timeout de consulta Postgres | 10 s | `src/infra/database/database.ts` | Folga grande sobre um insert de 500 linhas. Serve para pegar um banco travado. **Medido:** p99 de 22 ms em regime, até 48 ms no ponto de quebra, e 490 ms na pior janela de 30 s da bateria. |
| Conexão ociosa no pool | 30 s | `src/infra/database/database.ts` | Devolve conexões depois de um pico. |
| Timeout de cada checagem do `/ready` | 1 s | `src/operations/readiness.ts` | O `/ready` responde em 1 s mesmo com uma dependência pendurada, abaixo do timeout comum de um balanceador. |
| Amostragem do tamanho da fila | 1 s | `src/api/ingestion/queue-monitor.ts` | Ler o `XLEN` a cada requisição custaria uma ida ao Redis a mais em 2.000 req/s. Com 1 s, a fila pode passar do limite por até 1 s de ingestão, o que é pouco perto dos 7,2 milhões de entradas do limite. **Medido:** a maior fila vista foi de 200.940 entradas, no pico de volta do túnel. |
| `Retry-After` do `queue_full` | 1 s | `src/api/ingestion/ingestion.service.ts` | Vem da amostragem: antes de 1 s, a api ainda não reavaliou a fila. |
| Leitura do grupo `realtime` | `HISTORY_BATCH_SIZE` entradas, `BLOCK` de 1 s | `src/worker/realtime/realtime-consumer.ts` | Reaproveita o tamanho do lote do histórico, para os dois grupos andarem no mesmo passo. O `BLOCK` de 1 s só define quanto o laço demora a perceber o desligamento. |
| Novas tentativas do worker | 100, 200, 500 ms, 1, 2 e 5 s | `src/worker/background-task.ts` | Volta rápido de uma falha curta e, numa queda longa, tenta a cada 5 s. |
| Novas tentativas da migração | 500 ms, 1, 2 e 5 s | `src/infra/database/schema-migrator.ts` | Idem, para o banco que ainda está subindo. |
| Novas tentativas do snapshot | 100, 200, 500 ms, 1 e 2 s | `src/gateway/client-session.ts` | O cliente espera o snapshot logo depois de assinar. Enquanto o Redis não volta, o gateway continua tentando. |
| Prazo para drenar as conexões HTTP ao desligar | 10 s | `src/http/connection-drain.ts` | Igual ao timeout de consulta do Postgres, para uma consulta de histórico em andamento terminar ou falhar antes. Na api, somado ao resto do desligamento, fica abaixo do `stop_grace_period` de 15 s ([ADR-015](ADR-015-local-environment.md)). No worker, um lote em andamento no Postgres (até 10 s) e este prazo poderiam, em tese, passar dos 15 s, mas lá o servidor HTTP só atende `/health`, `/ready` e `/metrics`. A decisão de drenar está no [ADR-001](ADR-001-nestjs-on-fastify.md). |
| Espera do gateway ao desligar | 1 s | `src/gateway/stream-server.ts` | Tempo para o fechamento com 1001 chegar ao cliente antes de cortar a conexão. |
| Mensagem do cliente no WS | 4 KiB | `src/gateway/stream-server.ts` | Já fixado no [protocolo](../websocket-protocol.md). Uma assinatura de 50 frotas com ids de 64 caracteres, o máximo, tem cerca de 3,4 KiB. |
| Corpo HTTP fora da ingestão | 64 KiB | `src/main.ts` | Nenhuma outra rota recebe corpo. É o mesmo limite padrão da ingestão. |
| Fila de conexões do `listen` | 511, o padrão do Node | `src/main.ts`, trocável por `HTTP_LISTEN_BACKLOG` | **Medido no [E09](../experiments/E09-listen-backlog.md):** com 4.096, os resets e a espera de 1 s para conectar somem, mas a duração da requisição no pico piora 3,6 vezes. O padrão fica. |

## Medido na Fase 4

Os números vêm dos testes de carga ([docs/experiments/load-tests.md](../experiments/load-tests.md)).

| Constante | Valor | Medido | Folga |
| --- | --- | --- | --- |
| Timeout de comando Redis | 1 s | Média de execução no Redis por chamada: `EVALSHA` 7,08 µs, `XREADGROUP` 4,93 µs, `XACKDEL` 3,99 µs, `SET` 1,64 µs, `HMGET` 0,78 µs. Entre os comandos que o serviço manda, o mais lento no slowlog levou 106,6 ms (`EVALSHA`), seguido de 103,7 ms (`SET`). O `FLUSHALL`, que chegou a 569 ms, é o reset do runner, não do serviço. A requisição de ingestão inteira, com as duas idas ao Redis, teve p99 de 2,25 ms na api | cerca de 9 vezes sobre o pior comando, e mais de 100.000 vezes sobre a média |
| Timeout de consulta Postgres | 10 s | INSERT em lote: p99 de 22,4 ms no trecho de 10.000 veículos (lote médio de 416 posições), e até 48 ms no ponto de quebra, perto de 20.000 posições/s. A pior janela de 30 s da bateria inteira teve p99 de 490 ms, no soak r1, por volta das 17:29 UTC, e não foi investigada | cerca de 20 vezes sobre a pior janela, e mais de 200 vezes sobre o p99 dos trechos |
| Amostragem do tamanho da fila | 1 s | a maior fila foi de 200.940 entradas, no pico de volta do túnel. A maior entrada vista foi de cerca de 150.000 posições/s, nesse pico | 1 s dessa entrada é cerca de 2% do limite de 7,2 milhões |

Como ler:

- **Redis.** Os tempos são do `INFO commandstats` acumulado desde a subida do Redis, que inclui a bateria inteira, as execuções refeitas e os resets do runner ([`raw/redis/`](../experiments/raw/redis/commandstats-after-battery.txt)). Eles contam só a execução dentro do Redis, sem a ida e a volta pela rede. A ida e a volta está dentro do p99 da requisição na api.
- **Falhas registradas.** O `INFO` também registra 1.948 `EVALSHA` com falha e 1.948 `EVAL`. Isso combina com o ioredis reenviando o script quando o Redis não o conhece (`NOSCRIPT`), mas não foi investigado.
- **Pool do Postgres.** As 10 conexões não foram medidas: o worker grava um lote por vez, e nenhum teste de carga exercita as consultas de histórico.

## Medido na Fase 5

O [E09](../experiments/E09-listen-backlog.md) comparou a fila de conexões da api com 511 e com 4.096, no pico de volta do túnel. Mediana de 3 execuções por braço:

| Medida | 511 | 4.096 |
| --- | ---: | ---: |
| `ListenOverflows` | 4.749 | 0 |
| Conexões resetadas | 58 | 0 |
| Conexão p95 | 1.054 ms | 7,8 ms |
| Duração p95 | 454,5 ms | 1.621,6 ms |

Com 4.096, a espera sai do kernel e entra no processo. Numa das quatro execuções desse braço, 245 requisições esperaram mais de 1 s pela resposta do Redis e receberam 503, embora as posições já estivessem na fila. O slowlog do Redis não registrou nenhum comando do serviço acima de 10 ms nesse instante, então o atraso foi no processo da api, não no Redis. O timeout de 1 s não mudou. Com o `backlog` padrão, que é o que fica, nenhuma das três execuções teve esse 503: aceitas e gravadas bateram.

## Consequências

- Os tempos de desligamento foram conferidos no `docker compose stop`, com tráfego contínuo, em duas rodadas (a segunda já com a drenagem): o worker parou em 0,8 e 1,1 s, e o gateway em 1,8 e 1,9 s, sempre com código 0 e fechando o WebSocket com 1001. Nenhuma posição aceita se perdeu (91.380 de 91.380 e 88.660 de 88.660 no histórico). Isso é funcionamento, não desempenho.
- A api, antes da drenagem, foi parada sete vezes pelo host sob quatro laços de POST: duas vezes levou `SIGKILL` aos 15 s (código 137), e uma vez demorou cerca de 72 s. Com a drenagem, foram dez paradas pelo host, todas com código 0, com o container saindo de 0,50 a 0,82 s depois do sinal. Em duas delas, alguns pedidos do cliente ficaram pendurados depois que o container já tinha saído: é o proxy de portas do Docker Desktop, não a api.
- Para ver o que o cliente recebe sem esse proxy, a api foi parada mais seis vezes com o cliente dentro da rede do compose. Ela parou em 0,82 a 0,88 s, sempre com código 0, e sem nenhum 5xx. Em cada rodada, o histórico bateu com a soma de `accepted` (de 94.140 a 110.900 posições). Apareceram de 0 a 4 `ECONNRESET` por rodada, e nenhuma posição dessas requisições está no histórico: o servidor fechou a conexão ociosa antes de ler o pedido, que é a corrida normal do keep-alive. Como a ingestão é idempotente ([ADR-006](ADR-006-ingestion-idempotency.md)), o cliente pode repetir.
- O prazo de 10 s da drenagem, o caso de um cliente que nunca termina de mandar, não tem teste automatizado.
- Os timeouts de Redis e Postgres são exercitados pela suíte de caixa-preta, com o Toxiproxy cortando e atrasando as dependências. Os testes provam o comportamento (503, `degraded`, retomada), não que o valor é o melhor.
