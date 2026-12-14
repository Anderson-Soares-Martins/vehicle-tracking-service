# Serviço de rastreamento veicular em tempo real

Microsserviço que recebe a posição GPS dos ônibus, guarda o histórico e entrega cada nova posição, em tempo real, aos atendentes que acompanham a frota num mapa. Ele se integra ao sistema de escala de viagens que fica ao lado deste repositório (`../trip-scheduling-api`).

É um projeto de estudo e portfólio. O objetivo não é só funcionar: cada decisão importante fica registrada num ADR e, sempre que possível, é medida.

**Em resumo:**

- Uma instância de cada papel aguenta a meta de 2.000 posições/s, com p99 de 2,34 ms na ingestão e p95 de 9 ms até o mapa, e quebra perto de 20.000 req/s.
- Nenhuma posição aceita se perdeu nas 18 execuções válidas de carga, incluindo as 3 que derrubaram o worker no meio.
- Duas metas não fecharam: o pico de volta do túnel passa do p95 de 50 ms, e a memória em 1 h saiu "não conclusiva".
- Sete experimentos compararam alternativas, com a hipótese escrita antes e 3 execuções por braço. Nenhuma decisão de arquitetura mudou, e cada uma agora tem número.

## Ver funcionando

Precisa de Docker (OrbStack ou Docker Desktop) e de Node 26 (`.nvmrc`).

```bash
npm ci
npm run demo
```

- **O que a demo faz:** sobe a stack com `docker compose`, abre o mapa no navegador e roda o simulador com 200 ônibus em duas frotas de Cuiabá, `SIM01` e `SIM03`.
- **Na primeira vez,** o `up` demora pelo download: só a imagem do Postgres tem 3,9 GB.
- **Ctrl+C** para o simulador e deixa a stack no ar. `docker compose down` para tudo e mantém os dados.
- **Numa máquina que já rodou o simulador ou os testes de carga,** os veículos antigos aparecem cinza, como offline, porque a última posição não expira. A demo avisa quantos são, e `npm run demo -- --reset` apaga o estado local antes de começar.
- `npm run demo -- --help` lista as opções. Sem Node, a stack sobe só com `docker compose up -d --build --wait` ([Como rodar](#como-rodar)).

![O mapa dos atendentes durante a demo: 200 veículos online em duas frotas, 40 posições por segundo e p95 de 9 ms até a tela](docs/assets/map-demo.jpg)

## O problema

- Cada ônibus envia a posição a cada 5 segundos. A meta é aguentar 10.000 veículos, ou seja, 2.000 posições por segundo.
- Os atendentes de uma central acompanham os veículos num mapa, cada um vendo só as frotas que tem permissão para ver.
- O histórico precisa ficar disponível para consulta.
- Durante os testes de carga, eu quero ver CPU, memória, event loop, conexões WebSocket, latência e vazão.

## Arquitetura

A ideia central é separar quem recebe de quem processa:

- a **api** só autentica, valida, descarta duplicatas e enfileira, e já responde 202;
- o **worker** lê a fila em dois grupos independentes: um grava o histórico no Postgres, o outro atualiza a última posição e publica a novidade. Assim, o mapa continua vivo mesmo com o banco fora;
- o **gateway** só entrega as posições aos mapas, por WebSocket.

Os três são o mesmo código, rodando com papéis diferentes (`ROLE=api|worker|gateway`).

```mermaid
flowchart LR
  device[Veículo ou simulador] -->|POST /v1/positions| api[api]
  api -->|deduplica e enfileira| stream[(Redis Stream)]
  stream -->|grupo history| history[worker: histórico]
  stream -->|grupo realtime| realtime[worker: tempo real]
  history -->|insert em lote| pg[(PostgreSQL + PostGIS)]
  realtime -->|última posição, só se for mais nova| last[(Redis: última posição)]
  realtime -->|publica por frota| pubsub[(Redis Pub/Sub)]
  pubsub --> gw1[gateway 1]
  pubsub --> gw2[gateway N]
  last -->|snapshot ao assinar| gw1
  gw1 -->|WS /v1/stream| monitors[Mapas dos atendentes]
  gw2 -->|WS /v1/stream| monitors
  nginx[map: nginx] -->|HTML, CSS e JavaScript| monitors
  client[Cliente HTTP do atendente] -->|última posição e histórico| api
  prometheus[Prometheus] -.->|/metrics de cada papel| api
  prometheus -.-> history
  prometheus -.-> gw1
  grafana[Grafana] -.-> prometheus
```

O mapa só fala com o gateway, pelo WebSocket. As consultas HTTP de última posição e de histórico são para outros clientes, com o mesmo JWT do atendente.

## Resultados

Tudo rodou num Apple M4 Pro, com o k6 na mesma máquina. Salvo onde indicado, cada número é a mediana de 3 execuções e vem de uma sessão de medida. Números de linhas diferentes das tabelas vêm de sessões diferentes e não se comparam direto: o teto de uma api, por exemplo, deu perto de 20.000 req/s na Fase 4 e 18.937 no E03.

### Metas da especificação (Fase 4)

Cada cenário, as três execuções e as limitações estão em [docs/experiments/load-tests.md](docs/experiments/load-tests.md), e os perfis de CPU em [docs/experiments/profiling.md](docs/experiments/profiling.md).

| Meta (seção 4 da especificação) | Resultado | Passa? |
| --- | --- | --- |
| ≥ 2.000 posições/s | 2.000/s com 10.000 veículos, sem descarte nem recusa | sim |
| Ingestão: p95 < 50 ms e p99 < 150 ms | regime: p95 de 1,36 ms e p99 de 2,34 ms. Pico de 5.000 veículos × 60 posições: p95 de 513 ms, mais cerca de 1 s para conectar, e até 101 requisições com a conexão resetada | regime sim, **pico não** |
| Ponta a ponta: p95 < 1 s | p95 de 9 ms e p99 de 14 ms, medidos no cliente | sim |
| ≥ 500 conexões WebSocket | 500 conexões e 100.000 mensagens/s, sem descarte | sim |
| Event loop: p99 < 100 ms | cerca de 15 ms em regime, 23 ms no gateway com 500 monitores, de 62 a 86 ms na api durante o pico | sim |
| Memória estável em 1 h | heap da api +11,9% numa execução e do gateway +10,8% noutra, contra o limite de 10%. O old space do V8, olhado depois, ficou estável | **não conclusivo** |
| Nenhuma posição aceita perdida no restart do worker | 0 perdidas em 3 execuções com `SIGKILL` e `SIGTERM` | sim |

- **Teto de uma instância:** quebra entre 19.950 e 20.700 req/s oferecidas, com a api em 0,9 núcleo e o event loop subindo. O worker e o Postgres seguiam com folga. O gargalo é o processo único da api.
- **O pico de volta do túnel tem duas causas.** A fila de conexões do Node (511) transborda, e as 5.000 requisições esperam num só event loop. Aumentar a fila foi medido na Fase 5 ([E09](docs/experiments/E09-listen-backlog.md)): acaba com os resets, mas a espera só muda de lugar.
- **Nenhuma posição aceita se perdeu** nas 18 execuções válidas.

![Grafana durante o ws-fanout: 500 monitores e 100.000 mensagens por segundo](docs/experiments/assets/grafana-ws-fanout.png)

Mais capturas: [ingest-steady](docs/experiments/assets/grafana-ingest-steady.png), [soak](docs/experiments/assets/grafana-soak.png) e [breakpoint](docs/experiments/assets/grafana-breakpoint.png). Os flamegraphs do `0x` estão em [`docs/experiments/assets/`](docs/experiments/assets/).

### Experimentos (Fase 5)

Cada experimento teve a hipótese, a regra de validade e a regra de decisão escritas antes da primeira execução medida, uma variável por vez e 3 execuções intercaladas por braço ([ADR-020](docs/adr/ADR-020-experiment-method.md)). Uma diferença menor que a dispersão entre as execuções conta como "não distinguível".

| # | Pergunta | O que a medida mostrou | Decisão |
| --- | --- | --- | --- |
| [E01](docs/experiments/E01-polling-sse-websocket.md) | Polling, SSE ou WebSocket para 500 mapas? | SSE e WebSocket custaram o mesmo, dentro da dispersão. O polling a cada 5 s gastou 67% menos CPU do servidor, com p95 de 4,75 s até o mapa, contra 6 ms do WebSocket | o WebSocket fica |
| [E02](docs/experiments/E02-history-write-modes.md) | Gravar o histórico por linha, em lote ou com `COPY`? | o lote gravou 95 vezes mais que uma linha por transação. O `COPY` gravou 15% menos que o lote; a explicação provável é a tabela temporária que o `ON CONFLICT` exige | o lote fica |
| [E03](docs/experiments/E03-instances.md) | Uma ou duas instâncias da api e do gateway? | a segunda api subiu o teto de 18.937 para 22.903 req/s, 21%, e o gargalo seguinte não foi identificado. Dois gateways gastaram a mesma CPU somada que um | escalar por réplica; o gargalo fica em aberto no [ADR-002](docs/adr/ADR-002-redis-streams-queue.md#pendência-da-fase-5-o-teto-com-duas-réplicas-da-api) |
| [E04](docs/experiments/E04-broadcast-vs-fleet.md) | Mandar todas as frotas a todo mapa, ou só as assinadas? | com 50 mapas, mandar tudo custou 5,47 vezes a CPU do gateway e 10 vezes os bytes | a assinatura por frota fica |
| E05 | JSON ou MessagePack no WebSocket? (opcional) | **não feito:** 71,8% das amostras do gateway são escritas no socket, uma por mensagem, e a serialização quase não aparece ([profiling](docs/experiments/profiling.md#gateway-com-500-monitores)). O MessagePack encolheria os bytes, não o número de escritas | — |
| E06 | HTTP ou MQTT na ingestão? (opcional) | **não feito:** exige um broker a mais e outro protocolo nos aparelhos, uma mudança maior que as outras comparações | — |
| [E07](docs/experiments/E07-frameworks.md) | Nest com Express, Nest com Fastify ou Fastify puro? | a 2.000 req/s, o Fastify puro gastou 3% menos CPU por requisição, dentro do ruído, e o Express 18% a mais. Os três quebraram no mesmo ponto | o Nest com Fastify fica |
| [E08](docs/experiments/E08-hypertable.md) | Tabela comum ou hypertable do TimescaleDB? | escrita igual; consulta de 1 h 54% mais lenta no p95; compressão de 2,32 vezes, abaixo das 3 pedidas. Numa execução só, com a densidade de produção, a compressão deu 18,64 vezes e a consulta de 1 h ficou 38% mais lenta | a tabela comum fica, com ressalvas no [ADR-003](docs/adr/ADR-003-postgres-postgis-history.md#revisão-na-fase-5-o-resultado-do-e08) |
| [E09](docs/experiments/E09-listen-backlog.md) | Fila de conexões da api: 511, o padrão do Node, ou 4.096? | com 4.096, os resets e a espera de 1 s para conectar somem, mas a duração no pico piora 3,6 vezes | o padrão fica |

## Decisões

Cada linha resume uma decisão. O ADR correspondente traz o contexto, as opções consideradas e as consequências.

| # | Decisão | Por quê | ADR |
| --- | --- | --- | --- |
| 1 | NestJS 12 sobre Fastify, com WebSocket pela lib `ws` direto no servidor HTTP | Mantém a estrutura do boilerplate e troca o Express pelo Fastify, que é mais rápido e valida o corpo por JSON Schema. Em 2.000 req/s o framework não é o gargalo. No E07, a camada do Nest custou 3% de CPU por requisição sobre o Fastify puro, dentro do ruído, e o Express custou 18% a mais; os três quebraram no mesmo ponto. Sem o `WsAdapter`, o gateway controla o cliente lento pelo socket cru e recusa o upgrade com 401 ou 404 no envelope do contrato. Ao desligar, as conexões keep-alive são drenadas, para a api não esperar 72 s nem levar `SIGKILL` (Fase 2). | [ADR-001](docs/adr/ADR-001-nestjs-on-fastify.md) |
| 2 | Redis Streams como fila, lida por dois consumer groups (`history` e `realtime`) | O Redis já é necessário para outras coisas. Confirmação por mensagem, reentrega e dead-letter bastam para 2.000 mensagens/s. Com dois grupos, o tempo real não espera o banco, e a entrada só sai da fila quando os dois confirmam. Kafka só quando houver replay ou retenção longa. | [ADR-002](docs/adr/ADR-002-redis-streams-queue.md) |
| 3 | PostgreSQL 18 + PostGIS, na imagem `timescale/timescaledb-ha`, com `vehicle_id text`, sem FK, e números em `double precision` | É a imagem com PostGIS que roda nativa no Mac M4. A `postgis/postgis` só existe para Intel, rodaria emulada e distorceria as medições. O TimescaleDB vem junto e foi comparado no E08: a hypertable gravou no mesmo ritmo, mas a consulta de 1 h ficou 54% mais lenta no p95 e a compressão deu 2,32 vezes, abaixo das 3 pedidas. A tabela comum fica. Numa conferência com a densidade de produção, a compressão deu 18,6 vezes, e a consulta de 1 h continuou 38% mais lenta. A carga do E08 tinha poucas linhas por veículo em cada chunk e coube na memória, e a retenção por chunk, o motivo principal para o TimescaleDB, não foi medida. O id é texto no contrato, o cadastro não mora no banco, e o histórico devolve o número exato que recebeu. Medido: 141,5 bytes por posição numa cópia descartável, e de 152 a 179 com a ingestão de verdade e ids de 10 caracteres (Fase 4). | [ADR-003](docs/adr/ADR-003-postgres-postgis-history.md) |
| 4 | WebSocket com Redis Pub/Sub por frota | O servidor empurra posições o tempo todo, e o cliente muda de assinatura no mesmo canal. O Pub/Sub permite vários gateways. No E01, o SSE gastou o mesmo que o WebSocket, e o polling a cada 5 s gastou 67% menos CPU, com p95 de 4,75 s até o mapa. No E04, mandar todas as frotas a todo mapa custou 5,47 vezes a CPU do gateway. O WebSocket e a assinatura por frota ficam. | [ADR-004](docs/adr/ADR-004-websocket-redis-pubsub.md) |
| 5 | Um único código, com o papel escolhido por `ROLE` | Escalar e medir cada parte separadamente. Todo papel expõe `/health`, `/ready` e `/metrics`. No E03, dois gateways dividiram a CPU sem custo a mais, e uma segunda api subiu o teto em 21%; o que limita depois disso não foi identificado (em aberto no ADR-002). | [ADR-005](docs/adr/ADR-005-single-codebase-roles.md) |
| 6 | Deduplicação na entrada, com uma janela no Redis, mais chave única no banco | O 202 precisa informar as duplicatas sem consultar o Postgres. Guardar 24 h no Redis custaria cerca de 16 GB (medido), então a janela padrão é de 1 h, e o banco garante o resto. | [ADR-006](docs/adr/ADR-006-ingestion-idempotency.md) |
| 7 | Cadastro próprio de frotas e veículos, espelhando o sistema de escala | O sistema em Go não tem rota que liste veículos. A frota é o código da garagem e o veículo é o prefixo. O sistema existente não muda. | [ADR-007](docs/adr/ADR-007-integration-with-trip-scheduling.md) |
| 8 | Formato inválido dá 400 para o lote; regra violada rejeita só aquela posição | Como pede a especificação: campo ausente é contrato quebrado, latitude fora da faixa é um ponto ruim. | [ADR-008](docs/adr/ADR-008-ingestion-validation.md) |
| 9 | Acesso ao banco com `pg` e SQL, sem ORM; migrações por um executor próprio; o histórico gravado em lote | Insert em lote, `ON CONFLICT`, `COPY` (E02) e o DDL do PostGIS ficam diretos, e o flamegraph mostra só o driver. No E02, com 4 milhões de linhas, o lote gravou 53 mil linhas/s e o `COPY` 45 mil; com 200 mil, o lote gravou 95 vezes mais que uma linha por transação. As migrações rodam na api e no worker ao subir, sob lock consultivo, sem passo manual. | [ADR-009](docs/adr/ADR-009-sql-without-orm.md) |
| 10 | Autenticação simplificada | Token por dispositivo e JWT do atendente com as frotas permitidas. O caminho de ingestão só consulta o Redis. É uma simplificação declarada. | [ADR-010](docs/adr/ADR-010-simplified-auth.md) |
| 11 | A última posição só anda para frente, e o offline é detectado num só lugar | Comparação e troca atômica no Redis: uma posição atrasada vai para o histórico, mas não volta o marcador no mapa. O "visto por último" é marcado na chegada, então nem a fila atrasada nem o banco fora geram offline falso. | [ADR-011](docs/adr/ADR-011-last-position-and-offline.md) |
| 12 | O contrato fecha o que a especificação deixava aberto | Envelope de erro `{ error: { code, message } }`; JWT do atendente também nas consultas; histórico com `from` e `to` obrigatórios e cursor opaco; tipos estritos (sem coerção) e campos desconhecidos ignorados; nomes e padrões de configuração. Um teste de caixa-preta precisa disso tudo fixado. | [ADR-012](docs/adr/ADR-012-public-contract.md) |
| 13 | Suíte de caixa-preta com Testcontainers, Toxiproxy e o serviço como processos reais | Dá para matar o worker, cortar ou atrasar o Postgres e o Redis e rodar dois gateways, sem reconstruir imagem a cada mudança e sem colidir com o que já roda na máquina. Os testes não importam nada de `src/`. | [ADR-013](docs/adr/ADR-013-blackbox-suite.md) |
| 14 | `ioredis`, `pg`, `jose`, `zod`, `pino` e `prom-client`; constantes de tempo no código marcadas como não medidas | O `ioredis` falha na hora com o Redis fora e volta a assinar sozinho, conferido atrás do Toxiproxy. Cada timeout fixo no código tem o motivo escrito. Os três que pesam sob carga foram medidos na Fase 4, com folga de pelo menos 9 vezes, e não mudaram. Na Fase 5, a fila de conexões da api ficou no padrão do Node (511): com 4.096, a espera só muda de lugar (E09). | [ADR-014](docs/adr/ADR-014-libraries-and-runtime-constants.md) |
| 15 | `docker compose up` gera as credenciais locais na primeira subida, e as portas só abrem em `127.0.0.1` | Nenhum segredo no repositório, e o `up` funciona num clone limpo. As portas evitam a 3000, a 8080 e a 5432, já usadas na máquina. Na Fase 3, o mesmo script cria as 10 frotas sintéticas. Na Fase 6, o `npm run demo` sobe tudo, abre o mapa e roda o simulador, e só apaga o estado local com `--reset`. | [ADR-015](docs/adr/ADR-015-local-environment.md) |
| 16 | Cada métrica no papel que vê o fato, sem rótulo por veículo, com toda série começando em zero; a fila conta `pending + lag` por grupo; a latência ponta a ponta é observada uma vez por posição, no gateway; o Prometheus acha um alvo por réplica pelo DNS do compose | Rótulo por veículo criaria 10.000 séries. A soma `pending + lag` mostra qual grupo está parado, o que o `XLEN` e o `XPENDING` não mostram. Observar por cliente faria o histograma medir quantos assistem. Os buckets têm fronteira exata nas metas e foram refinados depois da primeira medição. O dashboard é gerado por script e provisionado. Com alvo fixo, duas réplicas atrás do mesmo nome fariam os contadores saltar entre elas. | [ADR-016](docs/adr/ADR-016-metrics-and-dashboard.md) |
| 17 | Simulador em `simulator/`, TypeScript rodado direto pelo Node 26, por ruas reais do OpenStreetMap baixadas uma vez do OSRM; 10 frotas sintéticas de 1.000 veículos no cadastro local | O sistema de escala não tem coordenadas, e trajetos entre terminais quase não se mexem no mapa. O simulador fala com a api só por HTTP, como um aparelho, e não entra na imagem. 22 das 24 rotas passaram no filtro. | [ADR-017](docs/adr/ADR-017-simulator-routes-and-synthetic-fleets.md) |
| 18 | Mapa em HTML, CSS e JavaScript puros, com Leaflet 1.9.4 servido localmente por um nginx próprio, e o token no fragmento da URL | O gateway só cuida do WebSocket. Sem CDN, a CSP exige `script-src 'self'`. O fragmento não vai para o log nem para o `Referer`. Desde a revisão visual, os tiles vêm do Stadia Maps, que aceita `localhost` sem chave, com o OpenStreetMap de reserva. | [ADR-018](docs/adr/ADR-018-attendant-map.md) |
| 19 | k6 2.4.0 num container do compose, com métricas para o Prometheus por OTLP; estado zerado antes de cada execução; 3 execuções por cenário, rodadas intercaladas, mediana; o runner confere o alvo do Prometheus depois de cada reset; profiling com `0x` dentro do container | Sem instalar nada no host, e o k6 fala com os papéis pela rede do compose. O remote write do k6 está obsoleto. Os percentis exatos vêm do resumo do k6 e dos histogramas do serviço, porque os buckets do k6 são largos demais. Uma execução teve o alvo do worker respondendo com as métricas da api, sem causa encontrada, e agora isso faz a execução falhar. O `clinic` não grava nada no Node 26. | [ADR-019](docs/adr/ADR-019-load-testing-and-profiling.md) |
| 20 | Experimentos com hipótese e regras escritas antes da bateria, uma variável por vez, o braço conferido dentro do container, 3 execuções intercaladas com mediana, inválidas refeitas e guardadas à parte, tabelas geradas por script; código só de experimento em `experiments/`, numa imagem própria | Escolher a régua depois de ver o número seria ajustar o resultado. A conferência no container garante que o braço medido é o que o comando pediu, e o teste rápido antes de cada bateria pegou erros do runner que custariam horas. O E07 roda os três servidores na mesma imagem, sem mudar o serviço. | [ADR-020](docs/adr/ADR-020-experiment-method.md) |

## O que eu faria em produção

O serviço roda numa máquina só, com um processo de cada papel. Os itens abaixo vêm dos ADRs e dos experimentos. Onde não há número medido, isso está dito.

### Fila: Redis Streams até precisar de Kafka

Na Fase 4, uma api aguentou perto de 10 vezes a meta antes de quebrar, e o gargalo foi o próprio processo dela. Eu migraria para Kafka quando ([ADR-002](docs/adr/ADR-002-redis-streams-queue.md)):

- a fila precisar guardar dias, para replay ou reprocessamento;
- houver vários consumidores independentes do mesmo fluxo, como analytics, cobrança e alertas;
- o backlog deixar de caber com folga na memória do Redis.

Antes disso, o Redis precisaria de réplica e de failover. Com `appendfsync everysec`, um Redis que cai perde até cerca de 1 s de posições aceitas ([ADR-002](docs/adr/ADR-002-redis-streams-queue.md)). Num Redis Cluster, a stream e a deduplicação seriam divididas por frota, com hash tags ([ADR-006](docs/adr/ADR-006-ingestion-idempotency.md)), e o Pub/Sub passaria ao particionado, `SPUBLISH` e `SSUBSCRIBE` ([ADR-004](docs/adr/ADR-004-websocket-redis-pubsub.md)).

### Autenticação de verdade

Hoje a autenticação é a [simplificação declarada](#simplificações-declaradas). Em produção ([ADR-010](docs/adr/ADR-010-simplified-auth.md)):

- **o atendente** entraria pelo provedor de identidade da empresa (OIDC), e a api e o gateway validariam o token pelas chaves públicas (JWKS), com renovação e revogação;
- **o aparelho** usaria certificado (mTLS) ou um token de vida curta emitido por um serviço de provisionamento, com rotação;
- **o gateway** conferiria o cabeçalho `Origin` ([ADR-018](docs/adr/ADR-018-attendant-map.md));
- **o Grafana** teria login, e o Postgres, uma senha gerada e guardada fora do compose.

### Retenção e particionamento do histórico

- **Volume:** no regime de 10.000 veículos, cada posição ocupou 169 bytes, cerca de 29 GB por dia ([capacity.md](docs/capacity.md)), que se acumulam enquanto não houver retenção.
- **Duas saídas:** particionamento nativo do Postgres por dia, com `DROP` das partições vencidas, ou a hypertable do TimescaleDB, com retenção por chunk e compressão. Nenhuma das duas teve a retenção medida.
- **O que o E08 mostrou:** na carga do experimento, a hypertable perdeu, com a consulta de 1 h 54% mais lenta no p95 e compressão de 2,32 vezes. Numa execução só, com 720 linhas por veículo em cada chunk, como na produção, a compressão deu 18,64 vezes, e a consulta de 1 h ficou 38% mais lenta, cerca de 0,08 ms a mais ([ADR-003](docs/adr/ADR-003-postgres-postgis-history.md#revisão-na-fase-5-o-resultado-do-e08)).
- **O que eu faria:** medir as duas saídas com dados maiores que a memória e com a retenção ligada, e só então escolher. O prazo de retenção é uma decisão do negócio. Se a hypertable entrar, a conversão usa `create_default_indexes => false`, para não criar um índice que nenhuma consulta pede.

### Várias regiões

Não foi desenhado nem medido neste projeto. O ponto de partida seria:

- **cada frota numa região,** a da garagem, com o caminho inteiro dela ali: api, fila, deduplicação, última posição, Pub/Sub e histórico. Assim, nada do caminho quente atravessa regiões;
- **o mapa conecta no gateway da região de cada frota que acompanha.** Uma central que segue frotas de duas regiões abre duas conexões;
- **em aberto:** o failover de uma região inteira e a réplica do cadastro, que hoje é um arquivo local.

### O resto

- **Mais réplicas dentro da região.** A api e o gateway escalam por réplica sem mudar código ([E03](docs/experiments/E03-instances.md)). Antes de contar com isso, eu fecharia a pendência do teto com duas apis, com o k6 em outra máquina ([ADR-002](docs/adr/ADR-002-redis-streams-queue.md#pendência-da-fase-5-o-teto-com-duas-réplicas-da-api)).
- **Cadastro por eventos.** O sistema de escala publicaria `vehicle.created` e `vehicle.moved_to_garage` numa stream, e o rastreamento consumiria ([ADR-007](docs/adr/ADR-007-integration-with-trip-scheduling.md)). Isso exige mudar o sistema de escala.
- **Alertas.** O dashboard existe, mas não há regras de alerta. As primeiras seriam sobre a fila acumulando (`tracking_queue_pending_messages`) e a dead-letter crescendo (`tracking_dead_letter_total`).

## Perguntas em aberto

1. **Rota nova no sistema de escala.** Uma `GET /garages/{code}/vehicles` permitiria sincronizar o cadastro por API. Ficou de fora porque este projeto não altera o sistema de escala.
2. **Soak de 4 h.** Com 1 h, o heap usado oscilou mais que o limite de 10%, e o resultado saiu não conclusivo. Um soak de 4 h, com dois heap snapshots da api, separaria um vazamento lento de ruído. São cerca de 4 h de máquina.
3. **Paradas do event loop da api.** Sob carga alta, a api parou por até 447 ms, nos três frameworks do E07, sem pausa de GC acima de 100 ms. A causa não foi encontrada, e ela decide onde os breakpoints quebram ([E07](docs/experiments/E07-frameworks.md#o-bloco-de-10000-reqs)).
4. **O teto com duas réplicas da api.** O E03a não separa o Redis, o gerador de carga, o host e as paradas do event loop. Um breakpoint com o k6 em outra máquina começaria a separar ([ADR-002](docs/adr/ADR-002-redis-streams-queue.md#pendência-da-fase-5-o-teto-com-duas-réplicas-da-api)).

## Como rodar

A [demo](#ver-funcionando) faz tudo com um comando. Esta seção é o caminho passo a passo. Precisa de Docker (OrbStack ou Docker Desktop). O primeiro `up` demora pelo download: só a imagem do Postgres tem 3,9 GB.

```bash
docker compose up -d --build --wait
```

| Serviço | Endereço |
| --- | --- |
| api | `http://127.0.0.1:3100` |
| gateway | `ws://127.0.0.1:3200/v1/stream` |
| worker | `http://127.0.0.1:3300` (só `/health`, `/ready` e `/metrics`) |
| Prometheus | `http://127.0.0.1:9090` |
| Grafana | `http://127.0.0.1:3400/d/vehicle-tracking`, sem login, com o dashboard "Rastreamento de veículos" |
| Mapa | `http://127.0.0.1:3500`, aberto pelo endereço que `npm run map:url` imprime |

Na primeira subida, o serviço `local-credentials` cria a pasta `.local/`, fora do git ([ADR-015](docs/adr/ADR-015-local-environment.md)). Ela guarda o cadastro, os tokens dos veículos e o segredo do JWT. O cadastro espelha o sistema de escala, `GAR01` (Garagem Cuiabá, veículos `40512`, `40513` e `40514`) e `GAR02` (Garagem Brasília, `50101` e `50102`), e traz as frotas sintéticas `SIM01` a `SIM10`, com 1.000 veículos cada (`SIM01-0001` a `SIM10-1000`).

### Simulador, mapa e dashboard

Os comandos precisam de Node 26 e de `npm ci`.

```bash
npm run simulate -- --vehicles 1000 --interval 5000 --fleets 10
npm run map:url
```

- O simulador manda posições até o Ctrl+C (ou `--duration <s>`) e imprime a vazão e a latência do POST a cada 10 s. `npm run simulate -- --help` lista as opções. Os modos são `steady`, `signal-loss`, `clock-skew`, `duplicates`, `out-of-order` e `mixed`, com `--affected` escolhendo a parte dos veículos afetados ([ADR-017](docs/adr/ADR-017-simulator-routes-and-synthetic-fleets.md)).
- `npm run map:url` imprime o endereço do mapa com um token de 8 h para `GAR01` e `SIM01`, as frotas de Cuiabá. Para Brasília: `npm run map:url -- --fleets GAR02,SIM02`. Misturar as duas cidades deixa cada uma como um ponto só, porque o mapa se enquadra em todos os veículos.
- O simulador com `--fleets 10` não inclui as garagens. Para elas aparecerem também, rode um segundo simulador: `npm run simulate -- --vehicles 5 --fleet-ids GAR01,GAR02`.
- Um veículo sem posição por 30 s fica cinza no mapa. Para ver isso: `npm run simulate -- --vehicles 300 --fleet-ids SIM01 --mode signal-loss --affected 0.2 --signal-loss-seconds 40`.
- O dashboard fica em `http://127.0.0.1:3400/d/vehicle-tracking`. A latência ponta a ponta só aparece com algum mapa aberto, porque o gateway só observa as frotas que alguém assiste ([ADR-016](docs/adr/ADR-016-metrics-and-dashboard.md)).

### Testes de carga

Precisam do compose no ar, de Node 26 e de `npm ci`. O k6 não precisa ser instalado.

```bash
npm run load -- ingest-steady --label r1
npm run load:report -- ingest-steady
```

- **Cenários:** `ingest-steady`, `ingest-spike`, `ws-fanout`, `soak` e `breakpoint`, em `load/`.
  - Cada um aceita variáveis com `--env NOME=valor`. Exemplos: `--env STAGE_MINUTES=1` encurta os patamares; `--env MONITORS=50` reduz os monitores.
  - O que cada cenário faz e por quê está no [ADR-019](docs/adr/ADR-019-load-testing-and-profiling.md#cenários).
- **Antes de cada execução**, o runner apaga a tabela de posições, limpa o Redis e reinicia a api, o worker e o gateway. `--keep-state` pula isso.
- **Resultado:** `docs/experiments/raw/<cenário>/<execução>.json`, com o ambiente, a reconciliação (aceitas no k6 = aceitas na api = linhas no Postgres), os números de cada trecho e o `docker stats`.
- **Worker caindo no meio:**
  - `--kill-worker-after 120` mata o worker com `SIGKILL` 120 s depois do início e o sobe de novo;
  - `--restart-worker-after 200` faz um restart normal.
- **Bateria inteira:** `npm run load:battery`. São 3 rodadas de tudo, perto de 7 h.
- **Profiling:**
  - `npm run load:profile -- ingest` perfila a api e o worker;
  - `npm run load:profile -- ws` perfila o gateway;
  - `npm run profile:summary -- <pasta>` resume um perfil em tabelas.
- **No Grafana**, a linha "Gerador de carga (k6)" mostra o que o k6 manda. A variável `testid` escolhe a execução.

### Uma posição à mão

Para acompanhar uma frota e mandar uma posição (os scripts precisam de Node 26 e de `npm ci`):

```bash
DEVICE_TOKEN=$(node -e "console.log(require('./.local/device-tokens.json').find((d) => d.vehicleId === '40512').deviceToken)")
ATTENDANT_TOKEN=$(npm run -s token:attendant -- --fleets GAR01)

node -e "const ws = new WebSocket('ws://127.0.0.1:3200/v1/stream?access_token=' + process.argv[1]); ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', fleetIds: ['GAR01'] })); ws.onmessage = (event) => console.log(event.data)" "$ATTENDANT_TOKEN" &

curl -s -X POST http://127.0.0.1:3100/v1/positions \
  -H "authorization: Bearer $DEVICE_TOKEN" -H 'content-type: application/json' \
  -d "{\"vehicleId\":\"40512\",\"positions\":[{\"lat\":-15.6014,\"lng\":-56.0979,\"speedKmh\":62.5,\"heading\":90,\"recordedAt\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}]}"

curl -s http://127.0.0.1:3100/v1/vehicles/40512/last-position -H "authorization: Bearer $ATTENDANT_TOKEN"
```

Sem Node na máquina, o token do atendente sai do próprio container:

```bash
docker compose run --rm --no-deps api node scripts/attendant-token.mjs --fleets GAR01 --secret-file /local/attendant-jwt-secret
```

Para parar: `docker compose down`, que mantém os dados, ou `docker compose down -v`, que apaga o Postgres, o Redis e as métricas.

Variáveis do compose, todas opcionais:

| Variável | Padrão | Uso |
| --- | --- | --- |
| `API_PORT`, `GATEWAY_PORT`, `WORKER_PORT` | `3100`, `3200`, `3300` | portas no host |
| `GRAFANA_PORT`, `MAP_PORT`, `PROMETHEUS_PORT` | `3400`, `3500`, `9090` | portas no host |
| `POSTGRES_PASSWORD` | `tracking-local` | senha do Postgres, que não é publicado no host |
| `LOG_LEVEL` | `info` | nível do log dos três papéis |

As variáveis do próprio serviço estão no `.env.example` e no [ADR-012](docs/adr/ADR-012-public-contract.md).

## Integração com o sistema de escala

O sistema de escala (`../trip-scheduling-api`, em Go) tem garagens, veículos (prefixo e garagem), motoristas, terminais (código, cidade e fuso) e viagens. Ele não tem coordenadas, rotas, atendentes nem autenticação, e nenhuma rota dele lista veículos ou garagens.

Por isso, o rastreamento mantém um cadastro próprio, com só o necessário:

- **frota (`fleetId`)**: o código da garagem, por exemplo `GAR01`;
- **veículo (`vehicleId`)**: o prefixo do veículo, por exemplo `40512`.

Os veículos sintéticos dos testes de carga seguem o mesmo formato. O sistema de escala não é alterado. Os detalhes e as opções de sincronização estão no [ADR-007](docs/adr/ADR-007-integration-with-trip-scheduling.md).

## Capacidade em uma tabela

Os números vêm de [docs/capacity.md](docs/capacity.md). Lá cada número está marcado como **medido** (com o comando que o produziu) ou **estimado** (com a conta e a fase em que será confirmado).

| Item | Valor | Origem |
| --- | --- | --- |
| Posições por segundo | 2.000 | conta |
| Posições por dia | 172,8 milhões | conta |
| Uma posição em JSON | 100 bytes | medido |
| Tráfego de entrada | cerca de 0,68 MB/s, com 341 bytes por requisição | medido (Fase 4) |
| Memória no Redis por posição na fila | 69 bytes | medido |
| Memória no Redis por chave de deduplicação | 92 bytes isolada, 93 por posição aceita em regime | medido |
| Histórico no Postgres | 152 a 179 bytes por posição sob carga, 169 no regime de 10.000 veículos, cerca de 29 GB por dia | medido (Fase 4; 141,5 numa cópia descartável) |
| Última posição de 10.000 veículos no Redis | cerca de 2,3 MB | medido |
| Uma mensagem WebSocket `position` | 165 bytes em média, mais 4 de cabeçalho | medido (Fase 3) |
| Mensagens WebSocket, 500 mapas com uma frota cada | 100.000 por segundo, 16,4 MB/s | medido (Fase 4) |
| CPU da api por requisição de ingestão | cerca de 75 µs a 2.000 req/s | medido (Fase 4) |
| Teto de uma instância da api | cerca de 20.000 requisições/s | medido (Fase 4) |

## Simplificações declaradas

A especificação aceita autenticação simplificada, desde que documentada. Estas são as simplificações ([ADR-010](docs/adr/ADR-010-simplified-auth.md)):

- **Dispositivo:** um token opaco por veículo. O cadastro (`REGISTRY_FILE`) guarda só o SHA-256 do token. Não há rotação, e a revogação é apagar a chave no Redis.
- **Atendente:** um JWT HS256 com as frotas permitidas, emitido por um script local. Não há login nem renovação.
- **Cadastro:** recarregar o cadastro não apaga do Redis os tokens que saíram dele. Eles continuam valendo até o Redis ser limpo ([ADR-015](docs/adr/ADR-015-local-environment.md)).
- **Ambiente local:** o Postgres tem uma senha padrão (`tracking-local`), mas não é publicado no host. O Grafana abre sem login, só em `127.0.0.1` ([ADR-015](docs/adr/ADR-015-local-environment.md)).
- **Em produção:** o atendente usaria OIDC, com validação pelas chaves públicas (JWKS), e o dispositivo usaria mTLS ou um token de vida curta. O resto está em [O que eu faria em produção](#o-que-eu-faria-em-produção).

## Testes

Precisa de Node 26 (`.nvmrc`) e de Docker (OrbStack ou Docker Desktop). O `DOCKER_HOST` é detectado sozinho pelo contexto atual do Docker.

| Comando | O que roda |
| --- | --- |
| `npm test` | testes unitários de `src/`, de `simulator/`, de `scripts/` e de `load/`: o cliente lento no gateway e as métricas dele, a leitura da fila, a geometria das rotas, os modos do simulador, o filtro das rotas, o guarda e o ponto de quebra do breakpoint, a conferência do alvo do Prometheus, os índices dos patamares e os auxiliares da demo |
| `npm run test:harness` | o aparato dos testes de caixa-preta, testado sozinho: assinador de JWT, proxy, processos e cliente WebSocket |
| `npm run test:blackbox` | compila e roda a suíte de caixa-preta (`test/blackbox/`) contra os três papéis, com Postgres, Redis e Toxiproxy em containers, incluindo as métricas de cada papel |
| `npm run test:integration` | compila e roda os testes de integração (`test/integration/`): a dead-letter do worker, com entradas inválidas postas direto na stream e o contador `tracking_dead_letter_total`, e o desligamento da api com uma requisição em andamento |

Cada arquivo da suíte sobe o próprio ambiente, com portas aleatórias, e derruba tudo ao terminar. Os logs dos processos ficam em `test/blackbox/.logs/`. Como a suíte é organizada, e por quê, está no [ADR-013](docs/adr/ADR-013-blackbox-suite.md).

## Onde o plano se afasta da especificação

A especificação original está em `prompt-rastreamento-claude-code.md`, fora deste repositório. Estes são os pontos em que o plano não segue a letra dela, cada um com o motivo:

| Ponto | Especificação | Plano | Por quê |
| --- | --- | --- | --- |
| Framework | Fastify | NestJS 12 sobre Fastify | Aproveita o boilerplate; o custo do Nest é medido no E07 ([ADR-001](docs/adr/ADR-001-nestjs-on-fastify.md)) |
| Confirmação na fila | Só depois de gravar | O grupo `history` só confirma depois de gravar; o grupo `realtime` confirma depois de publicar | O mapa não congela com o Postgres fora. A entrada só sai da fila quando os dois confirmam, então nada se perde ([ADR-002](docs/adr/ADR-002-redis-streams-queue.md)) |
| `duplicates` no 202 | Exato | Exato dentro de uma janela de 1 h | 24 h de janela custariam cerca de 16 GB de Redis; o banco descarta as repetições mais antigas ([ADR-006](docs/adr/ADR-006-ingestion-idempotency.md)) |
| `/ready` com o Postgres fora | Reflete o problema | 200 com `"status": "degraded"` na api e no worker | Com 503, um balanceador tiraria a api do ar e a ingestão pararia ([ADR-005](docs/adr/ADR-005-single-codebase-roles.md)) |
| Ordem dos erros na ingestão | Não definida | 401 → 413 → 400 → 403 | O token é verificado antes de ler o corpo; o 403 precisa do corpo ([ADR-008](docs/adr/ADR-008-ingestion-validation.md)) |
| Mensagens WebSocket | `snapshot`, `position`, `vehicle_offline`, `error` | Mais `vehicle_online`, e estado online no `snapshot` | Sem isso, um veículo que volta mandando só duplicatas ficaria offline no mapa ([ADR-011](docs/adr/ADR-011-last-position-and-offline.md)) |
| Cancelar assinatura | `unsubscribe` sem resposta | O servidor confirma com `unsubscribed` | Sem a confirmação, o cliente não sabe a partir de quando as mensagens da frota pararam ([ADR-012](docs/adr/ADR-012-public-contract.md)) |
| Consultas HTTP | Autenticação não definida | JWT do atendente, com checagem da frota (401 e 403) | Sem isso, qualquer um leria o histórico de qualquer veículo ([ADR-012](docs/adr/ADR-012-public-contract.md)) |
| `/health` | Só o estado | Também o papel (`role`) | Com réplicas, mostra qual papel respondeu ([ADR-012](docs/adr/ADR-012-public-contract.md)) |
| Acesso ao banco | Não definido | `pg` e SQL, sem ORM | `COPY`, insert em lote e PostGIS diretos ([ADR-009](docs/adr/ADR-009-sql-without-orm.md)) |
| ADRs e experimentos | ADR-001 a 005; E01 a E06 | Mais ADR-006 a 020; mais E07, E08 e E09; E05 e E06, opcionais, não feitos | Decisões que a especificação deixava implícitas; as comparações Nest × Fastify, tabela × TimescaleDB e a fila de conexões da api; e os motivos de E05 e E06 na [tabela dos experimentos](#experimentos-fase-5) |
| Estrutura de `src/` | `api/`, `worker/`, `gateway/`, `domain/` e `infra/`, "sugerida, adapte" | As mesmas, mais `auth/`, `config/`, `http/` e `operations/` | O que os três papéis compartilham (configuração, autenticação, envelope de erro, `/health`, `/ready` e `/metrics`) fica fora das pastas de cada papel |
| Pasta | `tracking-service/` | `vehicle-tracking-service/` | Nome mais claro para o repositório de portfólio |
| Rotas do simulador | As do sistema de ônibus, se existirem, ou trajetos gerados | Ruas reais de Cuiabá e Brasília, calculadas uma vez pelo OSRM sobre o OpenStreetMap e guardadas em GeoJSON | O sistema de escala não tem coordenadas, e trajetos gerados entre terminais quase não se mexem no mapa ([ADR-017](docs/adr/ADR-017-simulator-routes-and-synthetic-fleets.md)) |
| Métricas | A lista da seção 7 | Mais `tracking_dead_letter_total` | Sem ela, a dead-letter só aparece lendo o Redis ([ADR-016](docs/adr/ADR-016-metrics-and-dashboard.md)) |
| Latência ponta a ponta | Até a chegada no cliente (seção 4) e até o envio pelo gateway (seção 7) | A métrica mede até o gateway distribuir; o mapa mede até a chegada no navegador | O Prometheus não vê o navegador, e uma observação por cliente mediria quantos assistem ([ADR-016](docs/adr/ADR-016-metrics-and-dashboard.md)) |
| Rascunho do post | Em `docs/linkedin-post.md` | Fora do repositório | Um rascunho de divulgação não é documentação do sistema, e o repositório é público ([docs/phase-changes.md](docs/phase-changes.md#fase-6)) |

## Fases

O projeto foi feito em fases, com um commit por fase. O que mudou em cada uma, em relação ao plano, está em [docs/phase-changes.md](docs/phase-changes.md).

| Fase | Entrega |
| --- | --- |
| 0 | ADRs, estimativa de capacidade e plano |
| 1 | Contrato (`docs/openapi.yaml` e `docs/websocket-protocol.md`) e testes de caixa-preta falhando pelo motivo certo |
| 2 | Implementação mínima até a suíte passar, com tudo subindo por `docker compose up` |
| 3 | Observabilidade (métricas e dashboard do Grafana provisionado), simulador e mapa |
| 4 | Testes de carga com k6 e profiling |
| 5 | Experimentos comparativos, de E01 a E09 |
| 6 | Este README e `npm run demo` |

## Documentação

```text
src/
  main.ts                  escolhe o papel por ROLE
  api/                     ingestão, consultas e carga do cadastro
  worker/                  grupos history e realtime, e a varredura de offline
  gateway/                 WebSocket, assinaturas e cliente lento
  domain/                  regras puras: validação da posição, chaves do Redis, formatos
  infra/                   Redis, Postgres e migrações, métricas, logger
  config/ auth/ http/      configuração, tokens e envelope de erro
  operations/              /health, /ready e /metrics
docs/
  openapi.yaml             contrato HTTP: ingestão, consultas, /health, /ready e /metrics
  websocket-protocol.md    contrato do WebSocket: mensagens, garantias, heartbeat e reconexão
  capacity.md              estimativa de capacidade, com números medidos e estimados
  phase-changes.md         o que mudou em cada fase em relação ao plano
  adr/                     uma decisão por arquivo: contexto, opções, decisão e consequências
  experiments/             testes de carga, profiling e os experimentos E01 a E09: método, critérios, resultados e flamegraphs
    raw/                   um JSON por execução; as descartadas em invalidated/, as leituras de diagnóstico em diag/ e o INFO commandstats do Redis em redis/
    assets/                flamegraphs do 0x, gráficos dos experimentos e capturas do Grafana
  assets/                  captura do mapa usada neste README
experiments/               código só de experimento, numa imagem própria (E07)
load/                      cenários do k6 e as bibliotecas comuns deles
simulator/                 simulador de veículos (TypeScript rodado direto pelo Node)
  routes/                  rotas em GeoJSON e os scripts que as baixaram do OSRM
web/                       mapa dos atendentes: HTML, CSS, JavaScript e a configuração do nginx
test/
  blackbox/                suíte de caixa-preta, só por HTTP e WebSocket
  integration/             testes que precisam mexer por dentro: dead-letter e desligamento
  harness/                 testes do próprio aparato da suíte
scripts/                   demo, credenciais locais, token do atendente, endereço do mapa, gerador do dashboard, runners e relatórios da carga e dos experimentos, profiling
observability/             prometheus.yml, provisionamento do Grafana e o dashboard em JSON
docker-compose.yml         a stack inteira, e o k6 no perfil load
docker-compose.profile.yml troca a imagem dos papéis pela do 0x, para o profiling
.env.example               todas as variáveis de ambiente, com os padrões
.local/                    credenciais geradas na primeira subida, fora do git
```

Os nomes no código ficam em inglês; a documentação fica em português.
