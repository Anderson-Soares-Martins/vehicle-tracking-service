# Serviço de rastreamento veicular em tempo real

Microsserviço que recebe a posição GPS dos ônibus, guarda o histórico e entrega cada nova posição, em tempo real, aos atendentes que acompanham a frota num mapa. Ele se integra ao sistema de escala de viagens que fica ao lado deste repositório (`../trip-scheduling-api`).

É um projeto de estudo e portfólio. O objetivo não é só funcionar: cada decisão importante fica registrada num ADR e, sempre que possível, é medida.

> **Status: Fase 2, implementação mínima, aguardando aprovação.** Os três papéis estão implementados, e tudo sobe com `docker compose up`. Passam os 95 testes da suíte de caixa-preta, mais os testes de unidade, de integração e do aparato. Ainda não existem o simulador, o mapa, os testes de carga, as métricas específicas nem o dashboard. Eles entram nas próximas fases.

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
| 1 | NestJS 12 sobre Fastify, com WebSocket pela lib `ws` direto no servidor HTTP | Mantém a estrutura do boilerplate e troca o Express pelo Fastify, que é mais rápido e valida o corpo por JSON Schema. Em 2.000 req/s o framework não é o gargalo. O custo do Nest vai ser medido (E07). Sem o `WsAdapter`, o gateway controla o cliente lento pelo socket cru e recusa o upgrade com 401 ou 404 no envelope do contrato. Ao desligar, as conexões keep-alive são drenadas, para a api não esperar 72 s nem levar `SIGKILL` (Fase 2). | [ADR-001](docs/adr/ADR-001-nestjs-on-fastify.md) |
| 2 | Redis Streams como fila, lida por dois consumer groups (`history` e `realtime`) | O Redis já é necessário para outras coisas. Confirmação por mensagem, reentrega e dead-letter bastam para 2.000 mensagens/s. Com dois grupos, o tempo real não espera o banco, e a entrada só sai da fila quando os dois confirmam. Kafka só quando houver replay ou retenção longa. | [ADR-002](docs/adr/ADR-002-redis-streams-queue.md) |
| 3 | PostgreSQL 18 + PostGIS, na imagem `timescale/timescaledb-ha`, com `vehicle_id text`, sem FK, e números em `double precision` | É a imagem com PostGIS que roda nativa no Mac M4. A `postgis/postgis` só existe para Intel, rodaria emulada e distorceria as medições. O TimescaleDB vem junto e será comparado (E08). O id é texto no contrato, o cadastro não mora no banco, e o histórico devolve o número exato que recebeu. Medido: 141,5 bytes por posição. | [ADR-003](docs/adr/ADR-003-postgres-postgis-history.md) |
| 4 | WebSocket com Redis Pub/Sub por frota | O servidor empurra posições o tempo todo, e o cliente muda de assinatura no mesmo canal. O Pub/Sub permite vários gateways. Polling e SSE entram como alternativas medidas (E01). | [ADR-004](docs/adr/ADR-004-websocket-redis-pubsub.md) |
| 5 | Um único código, com o papel escolhido por `ROLE` | Escalar e medir cada parte separadamente. Todo papel expõe `/health`, `/ready` e `/metrics`. | [ADR-005](docs/adr/ADR-005-single-codebase-roles.md) |
| 6 | Deduplicação na entrada, com uma janela no Redis, mais chave única no banco | O 202 precisa informar as duplicatas sem consultar o Postgres. Guardar 24 h no Redis custaria cerca de 16 GB (medido), então a janela padrão é de 1 h, e o banco garante o resto. | [ADR-006](docs/adr/ADR-006-ingestion-idempotency.md) |
| 7 | Cadastro próprio de frotas e veículos, espelhando o sistema de escala | O sistema em Go não tem rota que liste veículos. A frota é o código da garagem e o veículo é o prefixo. O sistema existente não muda. | [ADR-007](docs/adr/ADR-007-integration-with-trip-scheduling.md) |
| 8 | Formato inválido dá 400 para o lote; regra violada rejeita só aquela posição | Como pede a especificação: campo ausente é contrato quebrado, latitude fora da faixa é um ponto ruim. | [ADR-008](docs/adr/ADR-008-ingestion-validation.md) |
| 9 | Acesso ao banco com `pg` e SQL, sem ORM; migrações por um executor próprio | Insert em lote, `ON CONFLICT`, `COPY` (E02) e o DDL do PostGIS ficam diretos, e o flamegraph mostra só o driver. As migrações rodam na api e no worker ao subir, sob lock consultivo, sem passo manual. | [ADR-009](docs/adr/ADR-009-sql-without-orm.md) |
| 10 | Autenticação simplificada | Token por dispositivo e JWT do atendente com as frotas permitidas. O caminho de ingestão só consulta o Redis. É uma simplificação declarada. | [ADR-010](docs/adr/ADR-010-simplified-auth.md) |
| 11 | A última posição só anda para frente, e o offline é detectado num só lugar | Comparação e troca atômica no Redis: uma posição atrasada vai para o histórico, mas não volta o marcador no mapa. O "visto por último" é marcado na chegada, então nem a fila atrasada nem o banco fora geram offline falso. | [ADR-011](docs/adr/ADR-011-last-position-and-offline.md) |
| 12 | O contrato fecha o que a especificação deixava aberto | Envelope de erro `{ error: { code, message } }`; JWT do atendente também nas consultas; histórico com `from` e `to` obrigatórios e cursor opaco; tipos estritos (sem coerção) e campos desconhecidos ignorados; nomes e padrões de configuração. Um teste de caixa-preta precisa disso tudo fixado. | [ADR-012](docs/adr/ADR-012-public-contract.md) |
| 13 | Suíte de caixa-preta com Testcontainers, Toxiproxy e o serviço como processos reais | Dá para matar o worker, cortar ou atrasar o Postgres e o Redis e rodar dois gateways, sem reconstruir imagem a cada mudança e sem colidir com o que já roda na máquina. Os testes não importam nada de `src/`. | [ADR-013](docs/adr/ADR-013-blackbox-suite.md) |
| 14 | `ioredis`, `pg`, `jose`, `zod`, `pino` e `prom-client`; constantes de tempo no código marcadas como não medidas | O `ioredis` falha na hora com o Redis fora e volta a assinar sozinho, conferido atrás do Toxiproxy. Cada timeout fixo no código tem o motivo escrito e espera a medição da Fase 4. | [ADR-014](docs/adr/ADR-014-libraries-and-runtime-constants.md) |
| 15 | `docker compose up` gera as credenciais locais na primeira subida, e as portas só abrem em `127.0.0.1` | Nenhum segredo no repositório, e o `up` funciona num clone limpo. As portas evitam a 3000, a 8080 e a 5432, já usadas na máquina. | [ADR-015](docs/adr/ADR-015-local-environment.md) |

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
| ADRs e experimentos | ADR-001 a 005; E01 a E06 | Mais ADR-006 a 015; mais E07 e E08 | Decisões que a especificação deixava implícitas, e a comparação Nest × Fastify e tabela × TimescaleDB |
| Estrutura de `src/` | `api/`, `worker/`, `gateway/`, `domain/` e `infra/`, "sugerida, adapte" | As mesmas, mais `auth/`, `config/`, `http/` e `operations/` | O que os três papéis compartilham (configuração, autenticação, envelope de erro, `/health`, `/ready` e `/metrics`) fica fora das pastas de cada papel |
| Pasta | `tracking-service/` | `vehicle-tracking-service/` | Nome mais claro para o repositório de portfólio |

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
| Grafana | `http://127.0.0.1:3400`, sem login, com o Prometheus já configurado |

Na primeira subida, o serviço `local-credentials` cria a pasta `.local/`, fora do git ([ADR-015](docs/adr/ADR-015-local-environment.md)). Ela guarda o cadastro de exemplo, os tokens dos veículos e o segredo do JWT. O cadastro espelha o sistema de escala: `GAR01` (Garagem Cuiabá, veículos `40512`, `40513` e `40514`) e `GAR02` (Garagem Brasília, `50101` e `50102`).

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
| `GRAFANA_PORT`, `PROMETHEUS_PORT` | `3400`, `9090` | portas no host |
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
| Tráfego de entrada | cerca de 0,6 MB/s | estimado |
| Memória no Redis por posição na fila | 69 bytes | medido |
| Memória no Redis por chave de deduplicação | 92 bytes | medido |
| Histórico no Postgres | 141,5 bytes por posição, cerca de 24,5 GB por dia | medido (1 milhão de linhas) |
| Última posição de 10.000 veículos no Redis | cerca de 2,3 MB | medido |
| Mensagens WebSocket, 500 mapas com uma frota cada | 100.000 por segundo, cerca de 16 MB/s | estimado |

## Plano por fases

| Fase | Entrega | Status |
| --- | --- | --- |
| 0 | ADRs, estimativa de capacidade e plano | concluída |
| 1 | Contrato (`docs/openapi.yaml` e `docs/websocket-protocol.md`) e testes de caixa-preta falhando pelo motivo certo | concluída |
| 2 | Implementação mínima até a suíte passar, com tudo subindo por `docker compose up` | concluída, aguardando aprovação |
| 3 | Observabilidade: métricas no Prometheus e dashboard do Grafana provisionado | a fazer |
| 4 | Testes de carga com k6 e profiling | a fazer |
| 5 | Experimentos comparativos, de E01 a E08 | a fazer |
| 6 | README final com números reais, `npm run demo` e rascunho do post | a fazer |

Os experimentos planejados:

| # | Comparação |
| --- | --- |
| E01 | Polling × SSE × WebSocket para 500 mapas |
| E02 | Insert por mensagem × insert em lote × `COPY` |
| E03 | Uma instância × N instâncias de `api` e `gateway` |
| E04 | Envio para todos × assinatura filtrada por frota |
| E05 | JSON × MessagePack no WebSocket (opcional) |
| E06 | Ingestão por HTTP × MQTT (opcional) |
| E07 | Nest com Express × Nest com Fastify × Fastify puro na rota de ingestão, para sustentar o ADR-001 com números |
| E08 | Tabela comum × hypertable do TimescaleDB: vazão de escrita, espaço em disco com compressão e tempo de consulta do histórico |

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
| `npm test` | testes unitários (`src/**/*.spec.ts`), entre eles o do cliente lento no gateway |
| `npm run test:harness` | o aparato dos testes de caixa-preta, testado sozinho: assinador de JWT, proxy, processos e cliente WebSocket |
| `npm run test:blackbox` | compila e roda a suíte de caixa-preta (`test/blackbox/`) contra os três papéis, com Postgres, Redis e Toxiproxy em containers; leva de 71 a 75 s |
| `npm run test:integration` | compila e roda os testes de integração (`test/integration/`): a dead-letter do worker, com entradas inválidas postas direto na stream, e o desligamento da api com uma requisição em andamento |

Cada arquivo da suíte sobe o próprio ambiente, com portas aleatórias, e derruba tudo ao terminar. Os logs dos processos ficam em `test/blackbox/.logs/`. Como a suíte é organizada, e por quê, está no [ADR-013](docs/adr/ADR-013-blackbox-suite.md).

## Perguntas em aberto

1. **Rotas do simulador.** O sistema de escala não tem coordenadas. As opções:
   - trajetos gerados entre os 6 terminais. É coerente com o sistema, mas um ônibus de estrada anda cerca de 110 m a cada 5 s e quase não se mexe num mapa do Brasil;
   - ruas reais de uma cidade, baixadas uma única vez de um roteador público do OpenStreetMap e guardadas em GeoJSON no repositório. Fica bom para o GIF, mas depende de um serviço externo naquela única vez;
   - uma grade de ruas sintética, sem depender de nada externo.
2. **Rota nova no sistema de escala.** Uma `GET /garages/{code}/vehicles` permitiria sincronizar o cadastro por API. Só entra se você autorizar mexer no projeto entregue.
3. **k6.** Ele não está instalado. A Fase 4 precisa de `brew install k6`.
4. **GitHub.** Os commits são locais. O repositório remoto só é criado quando você pedir, e com o nome e a visibilidade que você escolher.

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
test/
  blackbox/                suíte de caixa-preta, só por HTTP e WebSocket
  integration/             testes que precisam mexer por dentro: dead-letter e desligamento
  harness/                 testes do próprio aparato da suíte
scripts/                   credenciais locais e token do atendente
observability/             prometheus.yml e provisionamento do Grafana
docker-compose.yml         a stack inteira
.env.example               todas as variáveis de ambiente, com os padrões
.local/                    credenciais geradas na primeira subida, fora do git
```

Nas próximas fases entra `docs/experiments/`.

Os nomes no código ficam em inglês; a documentação fica em português.
