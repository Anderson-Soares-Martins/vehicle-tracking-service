# E09: fila de conexões da api (backlog do `listen`)

- **Status:** concluído em 2026-12-13. A hipótese e as regras foram registradas antes das execuções; os resultados vieram depois.
- **Resultado em uma linha:** o `backlog` maior acaba com os resets e com a espera de 1 s para conectar, mas a duração da requisição piora 3,6 vezes. A espera só muda de lugar, e o padrão do Node fica.
- **Variável:** o `backlog` do `listen` do servidor HTTP da api. Nada mais muda.

## Hipótese

Na Fase 4, o pico de volta do túnel ([load-tests.md](load-tests.md#ingest-spike-meta-não-atingida)) teve p95 de 513 ms e mais cerca de 1 s só para abrir a conexão. O `ListenOverflows` da api subiu 4.647 num só pico ([raw/diag](raw/diag/listen-queue-counters.txt)), e houve até 101 conexões resetadas por execução. A api chama `listen` sem `backlog`, e vale o padrão do Node, 511.

Com `backlog` de 4.096, espero que:

1. o `ListenOverflows` fique em 0 e os resets desapareçam;
2. o p95 do tempo de conexão (`http_req_connecting`) caia de cerca de 1 s para menos de 100 ms, porque o SYN deixa de ser descartado e reenviado depois de 1 s;
3. o p95 da duração da requisição (`http_req_duration`, que não inclui a conexão) **não** melhore: a espera continua no event loop único. A meta do pico (p95 < 50 ms) continua não atingida. A duração pode até piorar, porque mais requisições entram ao mesmo tempo na fila do processo.

## Setup

- **Ambiente:** o mesmo da Fase 4 ([load-tests.md](load-tests.md#ambiente)). Os números de hardware e versões ficam em cada JSON.
- **Braço A (`backlog511`):** sem `HTTP_LISTEN_BACKLOG`. O Node usa 511.
- **Braço B (`backlog4096`):** `HTTP_LISTEN_BACKLOG=4096` só na api. O `somaxconn` do container já é 4.096 ([raw/diag](raw/diag/listen-queue-counters.txt)), e o kernel usa o menor dos dois, então B não precisa de `sysctl`.
- **Carga:** o `ingest-spike` da Fase 4, sem mudança: 5.000 veículos, cada um com um lote de 60 posições, mandados por 250 VUs com 20 requisições em paralelo cada.

## Método

- `npm run load -- ingest-spike --results-dir docs/experiments/raw/E09 --label <braço>-r<n> [--service-env api:HTTP_LISTEN_BACKLOG=4096]`.
- O runner zera o estado e **recria** os containers da api, do worker e do gateway a cada execução, com a configuração do braço. Container novo também quer dizer contadores de TCP zerados.
- Antes da carga, o runner lê o `backlog` efetivo do socket da porta 3000 pelo `sock_diag` do kernel (`scripts/listen-backlog.py`, rodado na rede do container da api), e grava no JSON.
- Ordem intercalada: A, B; depois B, A; depois A, B. São 3 execuções por braço.
- **Medidas, por execução:** variação do `ListenOverflows` e do `ListenDrops` da api; linhas `connection reset by peer` no log do k6; p95 e máximo de `http_req_connecting`; p95 de `http_req_waiting`; p95 e p99 de `http_req_duration`; duração da rajada; pior p99 do event loop da api; reconciliação.

### Regra de validade

Uma execução vale se:

- a reconciliação bate (aceitas no k6 = aceitas na api = linhas no Postgres, perda 0);
- a conferência do alvo do Prometheus sai limpa;
- o `backlog` lido no socket é o do braço (511 ou 4.096);
- o k6 sai com 0 ou 99 (limites violados). Qualquer outro código invalida.

Execução inválida é refeita, e a inválida vai para `raw/invalidated/`.

### Regra de decisão

O braço B vira o padrão da api no `docker-compose.yml` se, nas três execuções de B, o `ListenOverflows` ficar em 0 e não houver resets, a mediana do p95 de conexão ficar abaixo de 100 ms e a mediana do p95 da duração não crescer mais de 20% sobre A. Caso contrário, o padrão continua o do Node, e o resultado fica documentado.

## Resultados

As execuções rodaram em 2026-12-13, das 12:17 às 12:23 UTC, com o código desta fase (o serviço muda só pela leitura de `HTTP_LISTEN_BACKLOG`). Tabela gerada por `node scripts/experiments/e09-report.mjs`, a partir de [`raw/E09/`](raw/E09/ingest-spike/):

| Execução | Backlog lido | `ListenOverflows` | Resets | Posições não aceitas | Conexão p95 (ms) | Conexão máx. (ms) | Duração p50 (ms) | Duração p95 (ms) | Duração p99 (ms) | Duração máx. (ms) | Rajada (s) | Event loop p99 máx. (ms) | Aceitas k6 / api / linhas |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| backlog511-r1 | 511 | 3.780 | 29 | 1.740 | 1.051,6 | 1.068,7 | 219,3 | 379,9 | 543,8 | 859,3 | 1,98 | 64,7 | 298.260 / 298.260 / 298.260 |
| backlog511-r2 | 511 | 7.168 | 453 | 27.180 | 1.054 | 1.068,6 | 310,5 | 714,2 | 901,8 | 922,6 | 2,1 | 108,1 | 272.820 / 272.820 / 272.820 |
| backlog511-r3 | 511 | 4.749 | 58 | 3.480 | 1.074,7 | 2.073,5 | 228,4 | 454,5 | 695,1 | 790,7 | 2,48 | 92,2 | 296.520 / 296.520 / 296.520 |
| **backlog511, mediana** | **511** | **4.749** | **58** | **3.480** | **1.054** | **1.068,7** | **228,4** | **454,5** | **695,1** | **859,3** | **2,1** | **92,2** | |
| backlog4096-r1 | 4.096 | 0 | 0 | 0 | 6,7 | 26,6 | 744 | 1.544,7 | 1.632,7 | 1.648,9 | 2,27 | 205,5 | 300.000 / 300.000 / 300.000 |
| backlog4096-r2 | 4.096 | 0 | 0 | 0 | 11,6 | 60,5 | 1.173,7 | 1.736 | 1.813,2 | 1.821,3 | 2,37 | 154,8 | 300.000 / 300.000 / 300.000 |
| backlog4096-r4 | 4.096 | 0 | 0 | 0 | 7,8 | 29,5 | 955,5 | 1.621,6 | 1.692,3 | 1.706,3 | 2,22 | 92,5 | 300.000 / 300.000 / 300.000 |
| **backlog4096, mediana** | **4.096** | **0** | **0** | **0** | **7,8** | **29,5** | **955,5** | **1.621,6** | **1.692,3** | **1.706,3** | **2,27** | **154,8** | |

![E09: conexão e duração no pico, mediana de 3 execuções](assets/E09-spike.svg)

Como ler:

- **Conexão** é o `http_req_connecting` do k6, só o aperto de mão TCP. **Duração** é o `http_req_duration`, do envio do pedido ao fim da resposta, sem a conexão.
- **Posições não aceitas** são as das requisições que não voltaram com 202. Com 511, todas são de conexões resetadas, e nenhuma delas chegou ao Redis: aceitas no k6, na api e no Postgres batem.
- **Rajada** é o tempo do início do teste até a última resposta.
- O event loop é o maior p99 de 5 s lido pelo Prometheus. Num pico de 2 s, esse número é grosseiro.

### Execução descartada

O `backlog4096-r3` não passou na regra de validade. O k6 e a api contaram 285.300 aceitas, mas o Postgres tem 300.000 linhas. A diferença é de 245 requisições, com 60 posições cada, que receberam **503 com as posições já na fila** ([leitura do `/metrics` e do log](raw/invalidated/E09/ingest-spike/backlog4096-r3-api-after.txt)):

- o log da api diz `Command timed out` em todas: o timeout de comando do Redis, de 1 s ([ADR-014](../adr/ADR-014-libraries-and-runtime-constants.md)), disparou;
- o script Lua já tinha rodado no Redis, porque as posições estão no histórico;
- o Redis não foi lento: o slowlog dele, que registra todo comando acima de 10 ms, não tem nenhum comando do serviço nesse pico;
- então o atraso foi dentro do processo da api, onde corre o relógio do timeout. Com 5.000 requisições aceitas de uma vez, a resposta do Redis esperou mais de 1 s para ser lida pelo event loop. Essa é a explicação que os dados permitem; o tempo de cada etapa dentro do processo não foi medido.

A execução foi refeita como `backlog4096-r4`, e a descartada está em [`raw/invalidated/E09/`](raw/invalidated/E09/ingest-spike/). Ela não muda a conclusão: o p95 dela, 1.738 ms, fica no mesmo patamar das outras três.

## Conclusão

- **Itens 1 e 2 da hipótese: confirmados.** Com 4.096, o `ListenOverflows` ficou em 0, não houve resets, e o p95 de conexão caiu de 1.054 ms para 7,8 ms.
- **Item 3: confirmado, e pior do que o previsto.** A mediana do p95 da duração foi de 454,5 ms para 1.621,6 ms (3,6 vezes), e a do p50 de 228,4 ms para 955,5 ms.
- **A espera só mudou de lugar.** A rajada terminou no mesmo tempo nos dois braços (2,1 s e 2,27 s): a api processa o mesmo volume por segundo. Com 511, parte dos clientes espera no kernel, que descarta o SYN e o cliente reenvia depois de 1 s, e alguns levam reset. Com 4.096, todos entram e esperam dentro do processo, disputando o mesmo event loop.
- **Regra de decisão: não atendida.** O p95 da duração cresceu bem mais que 20%, então o `docker-compose.yml` continua sem `HTTP_LISTEN_BACKLOG`, e vale o 511 do Node. A variável fica no código, desligada por padrão.
- **Um efeito que a hipótese não previa:** com mais requisições dentro do processo, a espera pode passar de 1 s e disparar o timeout do Redis. A api responde 503 para posições que já estão na fila. Reenviar é seguro, porque a deduplicação ([ADR-006](../adr/ADR-006-ingestion-idempotency.md)) devolve essas posições como duplicatas. O contrato do 503 ([openapi.yaml](../openapi.yaml)) e o [ADR-014](../adr/ADR-014-libraries-and-runtime-constants.md) foram atualizados com isso.

**O que mudaria o pico.** O gargalo é um único processo, que leva cerca de 2 s para processar 300.000 posições. O que divide essa espera é ter mais processos ([E03](E03-instances.md)). Do lado do dispositivo, espalhar a volta do túnel com um atraso aleatório antes de reenviar também reduziria a rajada. Isso não foi medido.

## Limitações

- Só a api foi testada. O gateway também recebe muitas conexões, mas de monitores, que não chegam todos de uma vez.
- O pico dura cerca de 2 s, e o Prometheus raspa a cada 5 s. Por isso, os números do pico vêm do k6 e dos contadores lidos direto, não do dashboard, e não há print do Grafana.
- Não testei `backlog` acima de 4.096, nem valores entre 511 e 4.096. Com 4.096, não houve transbordo, mesmo com até 5.000 conexões abertas pelo k6. A ocupação máxima da fila durante o pico não foi medida, só o valor antes da carga.
- O k6 roda na mesma máquina e disputa CPU com a api, como na Fase 4.
