# Serviço de rastreamento veicular em tempo real

Microsserviço que recebe a posição GPS dos ônibus, guarda o histórico e entrega cada nova posição, em tempo real, aos atendentes que acompanham a frota num mapa. Ele se integra ao sistema de escala de viagens que fica ao lado deste repositório (`../trip-scheduling-api`).

É um projeto de estudo e portfólio. O objetivo não é só funcionar: cada decisão importante fica registrada num ADR e, sempre que possível, é medida.

> **Status: Fase 5, experimentos comparativos, concluída e aguardando revisão.** Sete experimentos rodaram, com 3 execuções por braço, e dois ficaram de fora com o motivo escrito. Nenhuma decisão de arquitetura mudou, e cada uma agora tem número: o Nest custa 3% de CPU sobre o Fastify puro, o WebSocket e o SSE custam o mesmo, e dois gateways dividem a CPU sem custo a mais. O resumo está na [tabela dos experimentos](#plano-por-fases). A Fase 4 foi aprovada. Tudo sobe com `docker compose up`: os três papéis, o Prometheus, o Grafana com o dashboard e o mapa. Os cinco cenários de k6 rodaram 3 vezes cada, mais 3 execuções com o worker derrubado no meio. Uma instância de cada papel aguenta a meta de 2.000 posições/s com p99 de 2,3 ms e quebra perto de 20.000 req/s. Duas metas não fecharam: o pico de volta do túnel passa do p95 de 50 ms, e a memória em 1 h saiu "não conclusiva" pela regra registrada antes. O resumo está em [Resultados da Fase 4](#resultados-da-fase-4).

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
  gw1 -->|WS /v1/stream| monitors[Mapas dos atendentes]
  gw2 -->|WS /v1/stream| monitors
  monitors -->|consultas HTTP| api
  prometheus[Prometheus] -.->|/metrics de cada papel| api
  prometheus -.-> history
  prometheus -.-> gw1
  grafana[Grafana] -.-> prometheus
```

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
| 15 | `docker compose up` gera as credenciais locais na primeira subida, e as portas só abrem em `127.0.0.1` | Nenhum segredo no repositório, e o `up` funciona num clone limpo. As portas evitam a 3000, a 8080 e a 5432, já usadas na máquina. Na Fase 3, o mesmo script cria as 10 frotas sintéticas. | [ADR-015](docs/adr/ADR-015-local-environment.md) |
| 16 | Cada métrica no papel que vê o fato, sem rótulo por veículo, com toda série começando em zero; a fila conta `pending + lag` por grupo; a latência ponta a ponta é observada uma vez por posição, no gateway; o Prometheus acha um alvo por réplica pelo DNS do compose | Rótulo por veículo criaria 10.000 séries. A soma `pending + lag` mostra qual grupo está parado, o que o `XLEN` e o `XPENDING` não mostram. Observar por cliente faria o histograma medir quantos assistem. Os buckets têm fronteira exata nas metas e foram refinados depois da primeira medição. O dashboard é gerado por script e provisionado. Com alvo fixo, duas réplicas atrás do mesmo nome fariam os contadores saltar entre elas. | [ADR-016](docs/adr/ADR-016-metrics-and-dashboard.md) |
| 17 | Simulador em `simulator/`, TypeScript rodado direto pelo Node 26, por ruas reais do OpenStreetMap baixadas uma vez do OSRM; 10 frotas sintéticas de 1.000 veículos no cadastro local | O sistema de escala não tem coordenadas, e trajetos entre terminais quase não se mexem no mapa. O simulador fala com a api só por HTTP, como um aparelho, e não entra na imagem. 22 das 24 rotas passaram no filtro. | [ADR-017](docs/adr/ADR-017-simulator-routes-and-synthetic-fleets.md) |
| 18 | Mapa em HTML, CSS e JavaScript puros, com Leaflet 1.9.4 servido localmente por um nginx próprio, e o token no fragmento da URL | O gateway só cuida do WebSocket. Sem CDN, a CSP exige `script-src 'self'`. O fragmento não vai para o log nem para o `Referer`. | [ADR-018](docs/adr/ADR-018-attendant-map.md) |
| 19 | k6 2.4.0 num container do compose, com métricas para o Prometheus por OTLP; estado zerado antes de cada execução; 3 execuções por cenário, rodadas intercaladas, mediana; o runner confere o alvo do Prometheus depois de cada reset; profiling com `0x` dentro do container | Sem instalar nada no host, e o k6 fala com os papéis pela rede do compose. O remote write do k6 está obsoleto. Os percentis exatos vêm do resumo do k6 e dos histogramas do serviço, porque os buckets do k6 são largos demais. Uma execução teve o alvo do worker respondendo com as métricas da api, sem causa encontrada, e agora isso faz a execução falhar. O `clinic` não grava nada no Node 26. | [ADR-019](docs/adr/ADR-019-load-testing-and-profiling.md) |
| 20 | Experimentos com hipótese e regras escritas antes da bateria, uma variável por vez, o braço conferido dentro do container, 3 execuções intercaladas com mediana, inválidas refeitas e guardadas à parte, tabelas geradas por script; código só de experimento em `experiments/`, numa imagem própria | Escolher a régua depois de ver o número seria ajustar o resultado. A conferência no container garante que o braço medido é o que o comando pediu, e o teste rápido antes de cada bateria pegou erros do runner que custariam horas. O E07 roda os três servidores na mesma imagem, sem mudar o serviço. | [ADR-020](docs/adr/ADR-020-experiment-method.md) |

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
| ADRs e experimentos | ADR-001 a 005; E01 a E06 | Mais ADR-006 a 018; mais E07 e E08 | Decisões que a especificação deixava implícitas, e a comparação Nest × Fastify e tabela × TimescaleDB |
| Estrutura de `src/` | `api/`, `worker/`, `gateway/`, `domain/` e `infra/`, "sugerida, adapte" | As mesmas, mais `auth/`, `config/`, `http/` e `operations/` | O que os três papéis compartilham (configuração, autenticação, envelope de erro, `/health`, `/ready` e `/metrics`) fica fora das pastas de cada papel |
| Pasta | `tracking-service/` | `vehicle-tracking-service/` | Nome mais claro para o repositório de portfólio |
| Rotas do simulador | As do sistema de ônibus, se existirem, ou trajetos gerados | Ruas reais de Cuiabá e Brasília, calculadas uma vez pelo OSRM sobre o OpenStreetMap e guardadas em GeoJSON | O sistema de escala não tem coordenadas, e trajetos gerados entre terminais quase não se mexem no mapa ([ADR-017](docs/adr/ADR-017-simulator-routes-and-synthetic-fleets.md)) |
| Métricas | A lista da seção 7 | Mais `tracking_dead_letter_total` | Sem ela, a dead-letter só aparece lendo o Redis ([ADR-016](docs/adr/ADR-016-metrics-and-dashboard.md)) |
| Latência ponta a ponta | Até a chegada no cliente (seção 4) e até o envio pelo gateway (seção 7) | A métrica mede até o gateway distribuir; o mapa mede até a chegada no navegador | O Prometheus não vê o navegador, e uma observação por cliente mediria quantos assistem ([ADR-016](docs/adr/ADR-016-metrics-and-dashboard.md)) |

## O que mudou na Fase 2 em relação ao plano

Cada mudança está no ADR correspondente, marcado como "revisada na Fase 2".

- **WebSocket com a `ws` direto**, e não pelo `WsAdapter` do Nest ([ADR-001](docs/adr/ADR-001-nestjs-on-fastify.md)).
- **Schema do histórico:** `vehicle_id` em texto, sem FK, e `double precision` em vez de `real` e `smallint` ([ADR-003](docs/adr/ADR-003-postgres-postgis-history.md)).
- **Migrações:** um executor próprio em vez de `node-pg-migrate` ([ADR-009](docs/adr/ADR-009-sql-without-orm.md)).
- **Cadastro:** não há mais cópia no Postgres ([ADR-010](docs/adr/ADR-010-simplified-auth.md)).
- **Contrato:** dois códigos de erro novos, `not_found` e `internal_error`, e a variável `ATTENDANT_JWT_SECRET_FILE` ([ADR-012](docs/adr/ADR-012-public-contract.md)).
- **Desligamento da api:** as conexões keep-alive são drenadas. Sem isso, parar a api sob tráfego às vezes levava `SIGKILL` aos 15 s ([ADR-001](docs/adr/ADR-001-nestjs-on-fastify.md), [ADR-014](docs/adr/ADR-014-libraries-and-runtime-constants.md)).
- **Fila:** a retomada de pendentes usa `XPENDING` e `XCLAIM` em vez de `XAUTOCLAIM`, porque a dead-letter precisa do número de entregas. A entrada que não decodifica também conta para a dead-letter ([ADR-002](docs/adr/ADR-002-redis-streams-queue.md)).
- **Validação:** a autenticação da ingestão ficou num hook `onRequest` do Fastify, e a suíte confere que o token é checado antes do tamanho e do formato do corpo, e o formato antes do 403 ([ADR-008](docs/adr/ADR-008-ingestion-validation.md)).
- **Testes:** o teste de processo do aparato passou a usar um servidor mínimo, porque o serviço agora valida a configuração ao subir. Os testes que precisam mexer por dentro, ou forçar um instante exato, ficaram num projeto novo, `test/integration/`, fora da suíte aprovada na Fase 1 ([ADR-013](docs/adr/ADR-013-blackbox-suite.md)).

## O que mudou na Fase 3 em relação ao plano

- **Simulador e mapa entraram na Fase 3**, com a sua autorização, junto das métricas. Sem eles, o dashboard só teria dados de teste.
- **Rotas:** a pergunta em aberto foi respondida com ruas reais do OpenStreetMap, baixadas uma vez ([ADR-017](docs/adr/ADR-017-simulator-routes-and-synthetic-fleets.md)).
- **Fila:** o gauge `tracking_queue_pending_messages` conta, por grupo, as entradas entregues e não confirmadas mais as ainda não entregues, em vez do comprimento da stream ([ADR-016](docs/adr/ADR-016-metrics-and-dashboard.md)).
- **Buckets:** o menor bucket da latência ponta a ponta caiu de 50 ms para 5 ms, e o da ingestão de 5 ms para 1 ms, depois que a primeira medição mostrou o Grafana interpolando dentro de um bucket só ([ADR-016](docs/adr/ADR-016-metrics-and-dashboard.md)).
- **Cadastro local:** ganhou as frotas `SIM01` a `SIM10`. Quem já tinha `.local/` mantém os tokens ([ADR-015](docs/adr/ADR-015-local-environment.md)).
- **Mais um container:** o `map`, com nginx, em `127.0.0.1:3500` ([ADR-018](docs/adr/ADR-018-attendant-map.md)).
- **Saída do gateway:** a fila de cada cliente passou a avisar o que envia e o que descarta, para as métricas do WebSocket. O comportamento do cliente lento não mudou, e os 7 testes dele continuam passando.

## O que mudou na Fase 4 em relação ao plano

- **k6 sem instalar nada:** ele roda num container do compose, no perfil `load`, em vez de `brew install k6`. Isso fecha a pergunta em aberto sobre o k6 ([ADR-019](docs/adr/ADR-019-load-testing-and-profiling.md)).
- **Métricas do k6 por OTLP:** o Prometheus recebe as métricas do k6 pelo receptor OTLP, porque a saída por remote write está obsoleta no k6. O dashboard ganhou uma linha "Gerador de carga (k6)" e a variável `testid`, que separa uma execução da outra ([ADR-016](docs/adr/ADR-016-metrics-and-dashboard.md)).
- **`0x` no lugar do `clinic`:** o `clinic` 13.0.0 sai sem gravar nada no Node 26. Os perfis vêm do `0x` rodando dentro do container, por uma imagem `profiler` e o `docker-compose.profile.yml` ([ADR-019](docs/adr/ADR-019-load-testing-and-profiling.md#profiling)).
- **Event loop:** o número do painel nunca fica abaixo de cerca de 15 ms, por causa da resolução de 10 ms do monitor do Node. A meta de 100 ms foi avaliada sobre esse número, que fica acima do atraso real ([ADR-019](docs/adr/ADR-019-load-testing-and-profiling.md#event-loop-o-que-o-número-quer-dizer)).
- **Critérios antes dos números:** o que conta como "memória estável" no soak e como "quebra" no breakpoint foi escrito em [docs/experiments/load-tests.md](docs/experiments/load-tests.md) antes da primeira execução medida.
- **Sem limite de CPU por papel:** o plano da Fase 0 previa um limite no compose, e ele nunca foi aplicado. Os testes rodaram sem limite, e o [capacity.md](docs/capacity.md) e o [ADR-005](docs/adr/ADR-005-single-codebase-roles.md) foram corrigidos. O teto da api, perto de 0,9 núcleo, vem do event loop único do Node.
- **Conferência do alvo do Prometheus:** no breakpoint r2 da bateria, o alvo do worker respondeu com as métricas da api por 6,5 min. A execução foi descartada e refeita. Agora o runner confere os alvos depois de cada reset e procura troca na janela de cada execução ([ADR-019](docs/adr/ADR-019-load-testing-and-profiling.md#conferência-do-alvo-raspado)).
- **Parada do breakpoint:** a primeira versão parava aos 5.000 descartes acumulados, o que é só 0,3 s de tráfego a 18.000 req/s. Agora ela para quando a api passa 15 s com mais de 1% acima de 150 ms ou 30 s aceitando menos de 90% da rampa ([ADR-019](docs/adr/ADR-019-load-testing-and-profiling.md#breakpoint)).
- **Patamares do `ingest-steady`:** cada patamar agora começa num veículo que o anterior não usou. Antes, a virada de patamar podia gerar uma duplicata de verdade, e gerou uma no r3 ([ADR-019](docs/adr/ADR-019-load-testing-and-profiling.md#regras-comuns)).
- **Sem captura do Grafana no `ingest-spike`:** o pico dura 2 s, menos que a leitura de 5 s do Prometheus, e o painel do r3 mostraria uma fila de 12.500 entradas, quando a leitura direta viu 182.640.

## O que mudou na Fase 5 em relação ao plano

- **Um método escrito antes:** hipótese, regra de validade e regra de decisão de cada experimento ficaram registradas antes da primeira execução medida, e as mudanças feitas durante as baterias ficaram como notas datadas ([ADR-020](docs/adr/ADR-020-experiment-method.md)).
- **E09 acrescentado:** a fila de conexões da api, que a Fase 4 apontou como uma das causas do pico de volta do túnel ([E09](docs/experiments/E09-listen-backlog.md)).
- **E05 e E06 não feitos,** com o motivo na tabela dos experimentos. Os dois eram opcionais.
- **E03 com duas réplicas, e não N.** O gerador de carga divide a máquina com o serviço, e com duas réplicas da api o k6 já gastou 5,5 núcleos. O E03b rodou antes do E03a ([E03](docs/experiments/E03-instances.md#mudança-registrada-antes-da-bateria)).
- **A carga fixa do E07 passou de 10.000 para 2.000 req/s** durante a bateria, depois de 7 de 9 execuções inválidas. O bloco de 10.000 ficou no documento ([E07](docs/experiments/E07-frameworks.md#mudanças-registradas-durante-a-bateria)).
- **Um alvo do Prometheus por réplica,** pelo DNS do compose, para o E03 ler cada réplica ([ADR-016](docs/adr/ADR-016-metrics-and-dashboard.md#revisão-na-fase-5-um-alvo-por-réplica)).
- **O soak de 4 h ficou de fora** ([Perguntas em aberto](#perguntas-em-aberto)).

## Como rodar

Precisa de Docker (OrbStack ou Docker Desktop). O primeiro `up` demora pelo download: só a imagem do Postgres tem 3,9 GB.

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

## Resultados da Fase 4

Mediana de 3 execuções, num Apple M4 Pro com o k6 na mesma máquina. Cada cenário, as três execuções e as limitações estão em [docs/experiments/load-tests.md](docs/experiments/load-tests.md), e os perfis de CPU em [docs/experiments/profiling.md](docs/experiments/profiling.md).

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

## Plano por fases

| Fase | Entrega | Status |
| --- | --- | --- |
| 0 | ADRs, estimativa de capacidade e plano | concluída |
| 1 | Contrato (`docs/openapi.yaml` e `docs/websocket-protocol.md`) e testes de caixa-preta falhando pelo motivo certo | concluída |
| 2 | Implementação mínima até a suíte passar, com tudo subindo por `docker compose up` | concluída |
| 3 | Observabilidade (métricas e dashboard do Grafana provisionado), simulador e mapa | concluída |
| 4 | Testes de carga com k6 e profiling | concluída |
| 5 | Experimentos comparativos, de E01 a E09 | concluída, aguardando revisão |
| 6 | README final com números reais, `npm run demo` e rascunho do post | a fazer |

Os experimentos planejados:

| # | Comparação |
| --- | --- |
| E01 | Polling × SSE × WebSocket para 500 mapas. **Feito:** SSE e WebSocket custaram o mesmo, dentro da dispersão. O polling a cada 5 s gastou 67% menos CPU do servidor e trafegou menos bytes por posição, com p95 de 4,75 s até o mapa. O WebSocket fica ([E01](docs/experiments/E01-polling-sse-websocket.md)) |
| E02 | Insert por mensagem × insert em lote × `COPY`. **Feito:** o lote grava 95 vezes mais rápido que uma linha por transação. O `COPY` gravou 15% menos que o lote; a explicação provável é a tabela temporária que ele precisa para o `ON CONFLICT`. O lote fica ([E02](docs/experiments/E02-history-write-modes.md)) |
| E03 | Uma instância × duas, na `api` e no `gateway`. **Feito:** a segunda api subiu o teto em 21%, abaixo dos 30% da regra. O gargalo depois disso fica em aberto: o Redis, o gerador de carga, o host ou as paradas do event loop. Dois gateways gastaram a mesma CPU somada que um ([E03](docs/experiments/E03-instances.md)) |
| E04 | Envio para todos × assinatura filtrada por frota. **Feito:** com 50 mapas, o envio para todos custou 5,47 vezes a CPU do gateway e 10 vezes os bytes. A assinatura por frota fica ([E04](docs/experiments/E04-broadcast-vs-fleet.md)) |
| E05 | JSON × MessagePack no WebSocket (opcional). **Não feito:** no profiling da Fase 4, 71,8% das amostras do gateway estão em `Socket._writeGeneric`, uma escrita no socket por mensagem, e a serialização quase não aparece ([profiling](docs/experiments/profiling.md#gateway-com-500-monitores)). O MessagePack encolheria os bytes, mas não o número de escritas. O perfil aponta para juntar escritas: `cork()` no socket durante um lote, ou um array de posições por mensagem |
| E06 | Ingestão por HTTP × MQTT (opcional). **Não feito:** exige um broker a mais no compose e outro protocolo nos dispositivos, uma mudança de arquitetura maior que as outras comparações. O profiling da api mostra onde ele mexeria: 41,8% das amostras no ioredis e 24,3% no Fastify escrevendo a resposta ([profiling](docs/experiments/profiling.md)) |
| E07 | Nest com Express × Nest com Fastify × Fastify puro na rota de ingestão, para sustentar o ADR-001 com números. **Feito:** a 2.000 req/s, o Fastify puro gastou 3% menos CPU por requisição (dentro do ruído) e o Express 18% a mais; os três quebraram no mesmo ponto. A carga de 10.000 req/s saiu inválida por paradas do event loop da api sem causa encontrada. O Nest com Fastify fica ([E07](docs/experiments/E07-frameworks.md)) |
| E08 | Tabela comum × hypertable do TimescaleDB: vazão de escrita, espaço em disco com compressão e tempo de consulta do histórico. **Feito:** escrita igual; consulta de 1 h 54% mais lenta no p95; compressão de 2,32 vezes, abaixo das 3 pedidas. A tabela comum fica, com ressalvas sobre a forma da carga ([E08](docs/experiments/E08-hypertable.md)) |
| E09 | Fila de conexões da api: `backlog` padrão do Node (511) × maior, medido com o pico de volta do túnel. **Feito:** com 4.096, os resets e a espera de 1 s para conectar somem, mas a duração no pico piora 3,6 vezes. O padrão fica ([E09](docs/experiments/E09-listen-backlog.md)) |

## Simplificações declaradas

A especificação aceita autenticação simplificada, desde que documentada. Estas são as simplificações ([ADR-010](docs/adr/ADR-010-simplified-auth.md)):

- **Dispositivo:** um token opaco por veículo. O cadastro (`REGISTRY_FILE`) guarda só o SHA-256 do token. Não há rotação, e a revogação é apagar a chave no Redis.
- **Atendente:** um JWT HS256 com as frotas permitidas, emitido por um script local. Não há login nem renovação.
- **Cadastro:** recarregar o cadastro não apaga do Redis os tokens que saíram dele. Eles continuam valendo até o Redis ser limpo ([ADR-015](docs/adr/ADR-015-local-environment.md)).
- **Ambiente local:** o Postgres tem uma senha padrão (`tracking-local`), mas não é publicado no host. O Grafana abre sem login, só em `127.0.0.1` ([ADR-015](docs/adr/ADR-015-local-environment.md)).
- **Em produção:** o atendente usaria OIDC, com validação pelas chaves públicas (JWKS), e o dispositivo usaria mTLS ou um token de vida curta.

## Testes

Precisa de Node 26 (`.nvmrc`) e de Docker (OrbStack ou Docker Desktop). O `DOCKER_HOST` é detectado sozinho pelo contexto atual do Docker.

| Comando | O que roda |
| --- | --- |
| `npm test` | testes unitários de `src/`, de `simulator/`, de `scripts/` e de `load/`: o cliente lento no gateway e as métricas dele, a leitura da fila, a geometria das rotas, os modos do simulador, o filtro das rotas, o guarda e o ponto de quebra do breakpoint, a conferência do alvo do Prometheus e os índices dos patamares |
| `npm run test:harness` | o aparato dos testes de caixa-preta, testado sozinho: assinador de JWT, proxy, processos e cliente WebSocket |
| `npm run test:blackbox` | compila e roda a suíte de caixa-preta (`test/blackbox/`) contra os três papéis, com Postgres, Redis e Toxiproxy em containers, incluindo as métricas de cada papel |
| `npm run test:integration` | compila e roda os testes de integração (`test/integration/`): a dead-letter do worker, com entradas inválidas postas direto na stream e o contador `tracking_dead_letter_total`, e o desligamento da api com uma requisição em andamento |

Cada arquivo da suíte sobe o próprio ambiente, com portas aleatórias, e derruba tudo ao terminar. Os logs dos processos ficam em `test/blackbox/.logs/`. Como a suíte é organizada, e por quê, está no [ADR-013](docs/adr/ADR-013-blackbox-suite.md).

## Perguntas em aberto

1. **Rota nova no sistema de escala.** Uma `GET /garages/{code}/vehicles` permitiria sincronizar o cadastro por API. Só entra se você autorizar mexer no projeto entregue.
2. **GitHub.** Os commits são locais. O repositório remoto só é criado quando você pedir, e com o nome e a visibilidade que você escolher.
3. **Soak de 4 h.** Com 1 h, o heap usado oscilou mais que o limite de 10%, e o resultado saiu não conclusivo. Um soak de 4 h, com dois heap snapshots da api, separaria um vazamento lento de ruído. São cerca de 4 h de máquina, e ficou fora da Fase 5.
4. **Paradas do event loop da api.** Sob carga alta, a api parou por até 447 ms, nos três frameworks do E07, sem pausa de GC acima de 100 ms. A causa não foi encontrada, e ela decide onde os breakpoints quebram ([E07](docs/experiments/E07-frameworks.md#o-bloco-de-10000-reqs)).
5. **O teto com duas réplicas da api.** O E03a não separa o Redis, o gerador de carga, o host e as paradas do event loop. Um breakpoint com o k6 em outra máquina começaria a separar ([ADR-002](docs/adr/ADR-002-redis-streams-queue.md#pendência-da-fase-5-o-teto-com-duas-réplicas-da-api)).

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
  adr/                     uma decisão por arquivo: contexto, opções, decisão e consequências
  experiments/             testes de carga e profiling: método, critérios, resultados e flamegraphs
    raw/                   um JSON por execução de carga; as descartadas em invalidated/, as leituras de diagnóstico em diag/ e o INFO commandstats do Redis em redis/
    assets/                flamegraphs do 0x e capturas de tela
load/                      cenários do k6 e as bibliotecas comuns deles
simulator/                 simulador de veículos (TypeScript rodado direto pelo Node)
  routes/                  rotas em GeoJSON e os scripts que as baixaram do OSRM
web/                       mapa dos atendentes: HTML, CSS, JavaScript e a configuração do nginx
test/
  blackbox/                suíte de caixa-preta, só por HTTP e WebSocket
  integration/             testes que precisam mexer por dentro: dead-letter e desligamento
  harness/                 testes do próprio aparato da suíte
scripts/                   credenciais locais, token do atendente, endereço do mapa, gerador do dashboard, runner e relatório da carga, profiling
observability/             prometheus.yml, provisionamento do Grafana e o dashboard em JSON
docker-compose.yml         a stack inteira, e o k6 no perfil load
docker-compose.profile.yml troca a imagem dos papéis pela do 0x, para o profiling
.env.example               todas as variáveis de ambiente, com os padrões
.local/                    credenciais geradas na primeira subida, fora do git
```

Os experimentos da Fase 5 estão em `docs/experiments/`, um documento por experimento, com os JSONs de cada execução em `docs/experiments/raw/` e o método no [ADR-020](docs/adr/ADR-020-experiment-method.md).

Os nomes no código ficam em inglês; a documentação fica em português.
