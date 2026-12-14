# ADR-015: Ambiente local com `docker compose up`, sem segredo no repositório

- **Status:** aceita
- **Data:** 2026-12-11 (Fase 2; revisada nas Fases 3 e 6)

## Contexto

A especificação pede que tudo suba com `docker compose up`: Postgres com PostGIS, Redis, api, worker, gateway, Prometheus e Grafana. Ela também pede que não haja segredo no repositório.

Para a ingestão e o mapa funcionarem logo depois do `up`, o ambiente precisa de três coisas:

- um cadastro de frotas e veículos, com os hashes dos tokens ([ADR-010](ADR-010-simplified-auth.md));
- os tokens em claro, para mandar posições;
- o segredo do JWT do atendente, conhecido pela api, pelo gateway e pelo script que emite o token.

Na máquina de desenvolvimento já rodam outros projetos com compose, um deles na porta 8080, e outros Postgres na 5432.

## Opções para as credenciais locais

| Opção | Prós | Contras |
| --- | --- | --- |
| Segredo fixo de desenvolvimento no `docker-compose.yml`, sobrescrito por `.env` | simples | um segredo conhecido no repositório, abrindo portas publicadas; tokens fixos também |
| Exigir um `.env` antes do `up` | nada no repositório | o `up` falha num clone limpo, até a pessoa criar o arquivo |
| **Gerar na primeira subida** | nada no repositório, e o `up` funciona num clone limpo | um container a mais no compose e suporte a `*_FILE` na configuração |

## Decisão

**Gerar as credenciais na primeira subida.**

- O serviço `local-credentials` roda uma vez, com a mesma imagem da aplicação, o script `scripts/local-credentials.mjs`. Ele grava em `.local/`, que fica fora do repositório:
  - `registry.json`, com as frotas, os veículos e o SHA-256 de cada token;
  - `device-tokens.json`, com os tokens em claro, para o simulador e para testes manuais;
  - `attendant-jwt-secret`, com 32 bytes aleatórios.

  Se os arquivos já existem, ele os mantém. Assim, os tokens não mudam entre um `up` e outro.
- A api e o gateway só sobem depois que esse serviço termina com sucesso. Eles leem o segredo por `ATTENDANT_JWT_SECRET_FILE`, a convenção de Docker secrets. Se `ATTENDANT_JWT_SECRET` vier preenchida, ela vale.
- O cadastro espelha o seed do sistema de escala (`../trip-scheduling-api/migrations/0002_seed.sql`):

  | Frota | Nome | Veículos |
  | --- | --- | --- |
  | `GAR01` | Garagem Cuiabá | `40512`, `40513`, `40514` |
  | `GAR02` | Garagem Brasília | `50101`, `50102` |

  Na Fase 3, o script passou a criar também as frotas sintéticas `SIM01` a `SIM10`, com 1.000 veículos cada, para o simulador e os testes de carga ([ADR-017](ADR-017-simulator-routes-and-synthetic-fleets.md)). Quem já tinha `.local/` mantém os tokens existentes; o script só cria os que faltam.

- O token do atendente sai de `npm run token:attendant -- --fleets GAR01,GAR02`, que lê o segredo de `.local/`. A validade padrão é de 8 h (`--expires-in`).

## Outras escolhas do compose

| Escolha | Por quê |
| --- | --- |
| Portas publicadas só em `127.0.0.1`: api 3100, gateway 3200, worker 3300, Grafana 3400, mapa 3500 (Fase 3) e Prometheus 9090 | Evitam a 3000, a 8080 e a 5432, já usadas na máquina, e não ficam expostas na rede local. Cada uma pode mudar por variável (`API_PORT`, `GATEWAY_PORT`, `WORKER_PORT`, `GRAFANA_PORT`, `MAP_PORT`, `PROMETHEUS_PORT`). |
| Postgres e Redis sem porta publicada | Só os serviços do compose falam com eles. |
| Senha do Postgres com padrão local (`tracking-local`), sobrescrita por `POSTGRES_PASSWORD` | O banco não é publicado no host, então a senha só vale dentro da rede do compose. Gerá-la exigiria montar a `DATABASE_URL` em tempo de execução. |
| Grafana com acesso anônimo de administrador | É um painel local, publicado só em `127.0.0.1`. Sem login, o dashboard abre direto durante o teste de carga. |
| Dashboard provisionado de `observability/grafana/dashboards/`, sem edição pela interface (Fase 3) | O arquivo no repositório é a única fonte ([ADR-016](ADR-016-metrics-and-dashboard.md)). |
| Mapa num serviço `map` com nginx (Fase 3) | O gateway só cuida do WebSocket ([ADR-018](ADR-018-attendant-map.md)). |
| Redis com `appendonly yes`, `appendfsync everysec` e `noeviction` | A fila e a deduplicação não podem sumir num restart, nem ser despejadas por falta de memória ([ADR-002](ADR-002-redis-streams-queue.md)). Com `noeviction`, o Redis cheio recusa a escrita, e a api responde 503. |
| Uma imagem para os três papéis | O mesmo `dist/`, com o papel escolhido por `ROLE` ([ADR-005](ADR-005-single-codebase-roles.md)). |
| Prometheus coletando a cada 5 s | Sem configuração, o Prometheus v3.9.1 coleta a cada 1 min (conferido no `/api/v1/status/config` de uma instância com configuração vazia), e um teste de carga de poucos minutos teria poucos pontos. São três alvos. O custo de coletar a cada 5 s não foi medido. |
| `stop_grace_period` de 15 s | Acima do timeout de consulta do Postgres (10 s, [ADR-014](ADR-014-libraries-and-runtime-constants.md)), para um lote em andamento terminar antes do `SIGKILL`. |
| Imagens com versão fixa | `node:26.14.0-bookworm-slim`, `redis:8.12.2-alpine`, `prom/prometheus:v3.9.1`, `grafana/grafana:12.3.1` e, na Fase 3, `nginx:1.30.9-alpine`. O Postgres usa `timescale/timescaledb-ha:pg18`, a mesma tag da suíte ([ADR-003](ADR-003-postgres-postgis-history.md)). |

## Consequências

- Num clone limpo, `docker compose up` sobe tudo. Conferido do zero: os sete serviços ficaram saudáveis, e um POST com o token do `40512` chegou ao WebSocket, à última posição e ao histórico.
- Apagar `.local/` gera tokens e segredo novos no próximo `up`, e os JWTs emitidos antes deixam de valer. A api grava o cadastro novo no Redis ao subir, mas não apaga as chaves dos tokens antigos, que continuam aceitos até o Redis ser limpo (`docker compose down -v`). Isso segue a simplificação do [ADR-010](ADR-010-simplified-auth.md): revogar é apagar a chave.
- No Linux, os arquivos de `.local/` são criados pelo root do container. Eles ficam legíveis, mas apagá-los pode exigir `sudo`.
- A senha padrão do Postgres e o Grafana sem login estão listados nas simplificações declaradas do README.

## Revisão na Fase 6: `npm run demo`

A especificação pede um comando que suba tudo, inicie o simulador com uns 200 veículos e abra o mapa. O `npm run demo` ([`scripts/demo.mjs`](../../scripts/demo.mjs)) faz isso em quatro passos: `docker compose up -d --build --wait`, o endereço do mapa pelo `scripts/map-url.mjs`, o navegador, e o simulador em primeiro plano até o Ctrl+C.

| Escolha | Por quê |
| --- | --- |
| 200 veículos em duas frotas, `SIM01` e `SIM03`, 100 em cada | As duas são de Cuiabá, então o mapa enquadra uma cidade só, e o painel mostra duas cores e uma chave para cada frota. |
| O Ctrl+C para o simulador e deixa a stack no ar | O mapa e o Grafana continuam abertos para olhar. A demo termina dizendo que `docker compose down` para tudo e mantém os dados. |
| `--reset` apaga o histórico e o estado do Redis, e só quando pedido | A última posição de cada veículo fica no Redis sem prazo de validade. Numa máquina que já rodou o simulador ou os testes de carga, os veículos antigos da frota aparecem cinza, como offline. O reset é o mesmo do runner de carga ([ADR-019](ADR-019-load-testing-and-profiling.md)): `truncate` da tabela, `FLUSHALL` e os três papéis recriados. Sem o `--reset`, a demo conta esses veículos e avisa. |
| O navegador abre pelo `open` no macOS e pelo `xdg-open` no Linux, sem shell | Noutro sistema, ou com `--no-open`, a demo imprime o endereço. Ele só é impresso quando não abre, porque leva o token do atendente. |
| O simulador roda no host, e não num container | É o mesmo `npm run simulate` do README, e fala com a api por `127.0.0.1`, como um aparelho ([ADR-017](ADR-017-simulator-routes-and-synthetic-fleets.md)). Por isso a demo precisa de Node 26 e de `npm ci`, além do Docker. |

**Conferido** em 2026-12-14, com as imagens já baixadas:

- **Sem `--reset`:** a demo avisou 1.800 veículos de execuções anteriores (900 de cada frota). O simulador mandou 1.795 posições em 45 s, todas aceitas.
- **Com `--reset`:** num Chromium headless, o painel mostrou "Ao vivo", 200 veículos, 200 online, 0 offline, 100 de 100 em cada frota, 40 posições/s e p95 de 9 ms até a tela. O simulador mandou 3.200 posições em 80 s, todas aceitas.
- **Ctrl+C e SIGTERM:** com um `open` falso no `PATH`, que só anotou que recebeu um endereço do mapa com token, a demo disse que abriu o mapa e não imprimiu o endereço. Um SIGINT no grupo de processos, como o Ctrl+C, parou o simulador; um SIGTERM só na demo também, porque ela repassa os dois sinais. Nas duas vezes, a saída foi 0, e nenhum processo do simulador ficou rodando.
- **O que não foi conferido:** um navegador de verdade abrindo pelo `open`, e um clone limpo, porque as imagens já estavam na máquina.
