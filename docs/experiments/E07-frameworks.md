# E07: Nest com Express × Nest com Fastify × Fastify puro na rota de ingestão

- **Status:** concluído. Hipótese e regras registradas em 2026-12-13, antes da primeira execução medida. O Nest com Fastify continua ([Conclusão](#conclusão)).
- **Variável:** o framework HTTP da api na rota `POST /v1/positions`. Nada mais muda.

## Hipótese

A api usa NestJS sobre Fastify ([ADR-001](../adr/ADR-001-nestjs-on-fastify.md)). O ADR diz que, em 2.000 req/s, o framework não é o gargalo, e deixa o custo do Nest para medir aqui. No [perfil da Fase 4](profiling.md), 41,8% das amostras da api são o ioredis escrevendo no socket do Redis e 24,3% são o Fastify escrevendo a resposta. A camada do Nest (roteamento, guardas, pipes, filtros) não aparece entre os maiores custos.

Os três braços fazem o mesmo trabalho:

- o mesmo token de dispositivo, conferido no Redis;
- o mesmo JSON Schema do lote, validado pelo Ajv com as mesmas opções;
- o mesmo serviço de ingestão e o mesmo script Lua;
- a mesma métrica de duração por requisição;
- as mesmas respostas de erro.

Só muda quem recebe a requisição e chama o serviço:

- **`nest-fastify`:** a api de produção, sem mudança ([`src/main.ts`](../../src/main.ts));
- **`fastify`:** Fastify sem o Nest, com hooks e rota escritos à mão ([`experiments/e07/fastify-main.ts`](../../experiments/e07/fastify-main.ts));
- **`nest-express`:** o Nest com o adaptador do Express 5, com guarda, pipe e filtro do Nest ([`experiments/e07/nest-express-main.ts`](../../experiments/e07/nest-express-main.ts)).

O teste [`test/blackbox/frameworks.spec.ts`](../../test/blackbox/frameworks.spec.ts) prova que os três respondem igual: 202, duplicata, 401, 403, 400 com a mesma mensagem, 413, 415 e a métrica de duração. Ele também confere que os três expõem as métricas de processo que o experimento lê (CPU, início do processo e event loop), com o rótulo `role="api"`. O braço `nest-fastify` entra duas vezes: o `dist/main.js` do `nest build` e o `dist-experiments/src/main.js` do `tsc`, que é o que a bateria roda.

Uma diferença fica, e é do próprio Express: o leitor de JSON dele é um middleware, e roda antes das guardas do Nest. Então, no braço `nest-express`, o corpo é lido antes de conferir o token. Na api de produção e no Fastify puro, o token é conferido num hook `onRequest`, antes de ler o corpo. Na carga do experimento, todo token é válido e todo corpo é pequeno, então isso não muda o trabalho medido. Só muda qual erro sai primeiro quando a requisição tem os dois problemas, por exemplo um corpo grande demais sem token.

Espero que:

1. **O Fastify puro gaste no máximo 15% menos CPU por requisição que o Nest com Fastify**, com 10.000 req/s, e quebre no máximo 15% acima no breakpoint. O trabalho que domina é o Redis e a escrita no socket, iguais nos dois.
2. **O Nest com Express gaste pelo menos 30% mais CPU por requisição que o Nest com Fastify**, e quebre pelo menos 25% abaixo. O Express monta mais objetos por requisição, e o body-parser e o roteador dele são mais lentos.
3. **Os três cumpram os limites da Fase 4 na carga fixa de 10.000 req/s** (p95 < 50 ms e p99 < 150 ms no k6). Longe da saturação, a diferença aparece na CPU, e não na latência.

## Setup

- **Ambiente:** o da Fase 4 ([load-tests.md](load-tests.md#ambiente)). Hardware e versões ficam em cada JSON.
- **Imagem:** os três braços rodam da mesma imagem, `vehicle-tracking-service:experiments`. É o estágio `experiments` do [`Dockerfile`](../../Dockerfile), com o código de `src/` e de `experiments/` compilados juntos pelo `tsc`. A imagem de produção não leva o código do experimento nem o Express.
  - Por isso o braço `nest-fastify` também roda dessa imagem, e não da `:local`: as mesmas dependências, o mesmo `node_modules` (com as de desenvolvimento) e o mesmo compilador nos três.
- **Troca do braço:** um arquivo de compose por braço em [`load/e07/`](../../load/e07/), que muda só a imagem e o comando da api.
- **Dependências só de desenvolvimento:** `@nestjs/platform-express` na mesma versão do Nest (12.6.3), e `fastify` e `ajv` nas versões que o `@nestjs/platform-fastify` já usa (5.12.8 e 8.20.0). Assim, o Fastify do braço puro é o mesmo da api.

## Método

Duas medidas, cada uma com 3 execuções por braço, em ordem intercalada ([`scripts/experiments/e07-frameworks.sh`](../../scripts/experiments/e07-frameworks.sh)):

- **Carga fixa:** o `ingest-steady` com 10.000 veículos mandando a cada 1 s, ou seja, 10.000 req/s com uma posição cada, por 3 min. É metade do teto da Fase 4, longe da saturação.
  - Medidas: CPU da api em núcleos e por 1.000 requisições; p50, p95 e p99 da duração no k6; pior p99 do event loop da api.
  - A janela é a do `steady` no runner: começa depois de 30 s de aquecimento.
- **Breakpoint:** a rampa do breakpoint da Fase 4, de 8.000 a 40.000 req/s em 8 min, com o mesmo critério de quebra ([load-tests.md](load-tests.md#quebra-no-breakpoint)).
  - Medidas: oferecidas e aceitas no último ponto saudável e na quebra.
- **Ordem:** r1 `nest-fastify`, `fastify`, `nest-express`; r2 `fastify`, `nest-express`, `nest-fastify`; r3 `nest-express`, `nest-fastify`, `fastify`. Primeiro as 9 de carga fixa, depois as 9 de breakpoint.
- Os comandos: `npm run load -- ingest-steady --compose-file load/e07/<braço>.compose.yml --env VEHICLE_STAGES=10000 --env INTERVAL_SECONDS=1 --env STAGE_MINUTES=3 --results-dir docs/experiments/raw/E07 --label <braço>-r<n>` e `npm run load -- breakpoint --compose-file load/e07/<braço>.compose.yml --env START_RATE=8000 --env END_RATE=40000 --env RAMP_MINUTES=8 --results-dir docs/experiments/raw/E07 --label <braço>-r<n>`.

### Regra de validade

A mesma da Fase 4 para cada cenário, mais duas:

- **a api que respondeu é a do braço:** o runner grava no JSON a imagem e o comando do container da api (`api.container`), e os dois precisam bater com o arquivo de compose do braço;
- **o backlog de escuta é o mesmo nos três braços:** o runner lê o socket dentro do container (`api.listenSockets`). O E09 mostrou que o backlog pesa perto da quebra, então um braço com o padrão do Node (511) mediria outra coisa. Os três passam `HTTP_LISTEN_BACKLOG` ao `listen`.

### Regra de decisão

- **O Nest com Fastify continua**, a menos que o Fastify puro gaste pelo menos 30% menos CPU por requisição e quebre pelo menos 30% acima. Nesse caso, o ADR-001 passa a recomendar o Fastify puro para a api, e a troca fica para depois desta fase.
- **O Express não é candidato**, a menos que gaste menos CPU que o Nest com Fastify.
- O código dos braços fica em `experiments/e07/`, fora de `src/`.

### Mudanças registradas durante a bateria

> **Nota de 2026-12-13, 19:15 UTC, antes de refazer a carga fixa.** O bloco de carga fixa a 10.000 req/s teve 7 execuções inválidas em 9, por iterações descartadas no k6 ([O bloco de 10.000 req/s](#o-bloco-de-10000-reqs)). Mais VUs no k6 piorou, e a carga de fora da bateria estava baixa ([ADR-020](../adr/ADR-020-experiment-method.md#decisões), nota do item 1). A carga fixa passa a ser esta:
>
> - **2.000 req/s, com a frota do E01:** `--env VEHICLE_STAGES=10000 --env INTERVAL_SECONDS=5 --env STAGE_MINUTES=3`. É a taxa que o ADR-001 afirma, e hoje teve 17 execuções válidas em 18;
> - **as mesmas medidas, a mesma regra de validade, a mesma ordem;**
> - **os itens 1 e 2 da hipótese passam a ser medidos a 2.000 req/s.** Nessa taxa, a api gastou 0,18 núcleo no braço `none` do E01, e a parte fixa da CPU pesa mais. A dispersão dessa CPU foi de 7,7% ali, e uma diferença menor que isso não aparece;
> - **o item 3 fica com o bloco de 10.000 req/s,** que é o único medido nessa taxa;
> - **o bloco de 10.000 req/s fica no documento,** e os JSONs vão para `raw/invalidated/E07/ingest-steady-10000-rps/`.
>
> **Nota de 2026-12-13, sobre a rampa.** O método diz "a rampa do breakpoint da Fase 4", mas a Fase 4 usou o padrão do cenário, de 5.000 a 50.000 req/s em 15 min (3.000 req/s a mais por minuto). A rampa do E07, de 8.000 a 40.000 em 8 min, sobe 4.000 req/s por minuto. Os três braços usaram a mesma, e a comparação entre eles vale. A comparação com o teto da Fase 4 é entre rampas diferentes.
>
> **Nota de 2026-12-13, sobre o backlog.** Os três braços passam `HTTP_LISTEN_BACKLOG` ao `listen`, mas a variável não está definida no compose. Então os três rodaram com 511, o padrão do Node, como a Fase 4. A regra de validade pede o mesmo backlog nos três, e isso valeu. A frase sobre "um braço com o padrão do Node" supunha outro valor configurado.

## Resultados

Tabelas geradas por [`scripts/experiments/e07-report.mjs`](../../scripts/experiments/e07-report.mjs) a partir dos JSONs em [`raw/E07/`](raw/E07/) e [`raw/invalidated/E07/`](raw/invalidated/E07/). A pior parada do event loop vem do Prometheus, por [`scripts/experiments/e07-stalls.mjs`](../../scripts/experiments/e07-stalls.mjs), e fica em [`raw/E07/event-loop-peaks.json`](raw/E07/event-loop-peaks.json).

### Carga fixa de 10.000 req/s, bloco abandonado

| Execução | Aceitas/s | CPU api (núcleos) | CPU por requisição (µs) | p50 (ms) | p95 (ms) | p99 (ms) | Event loop p99 máx. (ms) | Pior parada do event loop (ms) | Pior requisição (ms) | Pior conexão (ms) | Iterações descartadas | Backlog | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| nest-fastify-r1 | 10.000 | 0,515 | 51,5 | 1,14 | 5,37 | 13,1 | 16,5 | 42 | 215 | 1.067 | 22 | 511 | **não** (22 dropped iterations) |
| nest-fastify-r2 | 10.000 | 0,452 | 45,2 | 0,93 | 3,99 | 9,34 | 14,1 | 63 | 205 | 1.022 | 0 | 511 | sim |
| nest-fastify-r3 | 9.892 | 0,601 | 60,8 | 1,5 | 14,83 | 62,45 | 103,9 | 370 | 2.073 | 1.036 | 15.679 | 511 | **não** (15679 dropped iterations) |
| fastify-r1 | 9.969 | 0,448 | 45 | 0,88 | 4,21 | 11,13 | 36,9 | 447 | 663 | 18 | 4.467 | 511 | **não** (4467 dropped iterations) |
| fastify-r2 | 10.000 | 0,46 | 46 | 0,97 | 4,72 | 12,73 | 15,3 | 32 | 78 | 3 | 0 | 511 | sim |
| fastify-r3 | 9.997 | 0,48 | 48 | 1,06 | 7 | 23,43 | 25,2 | 52 | 145 | 1.011 | 438 | 511 | **não** (438 dropped iterations) |
| nest-express-r1 | 9.990 | 0,561 | 56,2 | 1,35 | 6,89 | 33,41 | 27,1 | 81 | 217 | 1.064 | 1.656 | 511 | **não** (1656 dropped iterations) |
| nest-express-r2 | 9.993 | 0,624 | 62,4 | 1,6 | 11,38 | 43,37 | 44,2 | 59 | 498 | 1.068 | 1.169 | 511 | **não** (1169 dropped iterations) |
| nest-express-r3 | 9.966 | 0,613 | 61,5 | 1,54 | 11,33 | 52,06 | 41,8 | 223 | 426 | 6 | 4.891 | 511 | **não** (4891 dropped iterations) |

- Backlogs lidos: 511 (iguais em todas as execuções).

### Diagnóstico a 10.000 req/s

| Execução | VUs prontos | Iterações descartadas | p99 (ms) | Pior requisição (ms) | Pior parada do event loop (ms) | CPU k6 (núcleos) | Memória k6 (GB) | CPU de fora do projeto (núcleos) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| nest-fastify-smoke (18:47 UTC) | 5.000 | 92.553 | 859,5 | 1.255 | 2.863 | 3,3 | 3,31 | 1,17 |
| fastify-smoke (18:51 UTC) | 5.000 | 53.327 | 792,6 | 1.159 | 2.231 | 3,65 | 3,23 | 0,96 |
| nest-express-smoke (18:54 UTC) | 5.000 | 51.804 | 793,9 | 1.367 | 3.662 | 2,71 | 3,03 | 0,18 |
| nest-fastify-control (19:03 UTC) | 1.000 (padrão) | 803 | 21,1 | 258 | 66 | 1,92 | 1,04 | 0,9 |

### Carga fixa de 2.000 req/s

| Execução | Aceitas/s | CPU api (núcleos) | CPU por requisição (µs) | p50 (ms) | p95 (ms) | p99 (ms) | Event loop p99 máx. (ms) | Pior parada do event loop (ms) | Pior requisição (ms) | Pior conexão (ms) | Iterações descartadas | Backlog | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| nest-fastify-r1 | 2.000 | 0,166 | 83,2 | 0,58 | 1,37 | 2,83 | 14,9 | 18 | 14 | 1 | 0 | 511 | sim |
| nest-fastify-r2 | 2.000 | 0,16 | 79,8 | 0,57 | 1,36 | 2,46 | 14,9 | 17 | 19 | 2 | 0 | 511 | sim |
| nest-fastify-r4 | 2.000 | 0,157 | 78,2 | 0,52 | 1,17 | 2,17 | 14,3 | 16 | 15 | 1 | 0 | 511 | sim |
| **nest-fastify, mediana de 3** | **2.000** | **0,16** | **79,8** | **0,57** | **1,36** | **2,46** | **14,9** | **17** | **15** | **1** | **0** | | |
| nest-fastify, dispersão | 0% | 6,2% | 6,2% | 11,1% | 14,8% | 27% | 4,3% | 11,8% | 35,9% | 102,6% | — | | |
| fastify-r1 | 2.000 | 0,148 | 74,1 | 0,54 | 1,33 | 2,57 | 14,9 | 19 | 18 | 2 | 0 | 511 | sim |
| fastify-r2 | 2.000 | 0,158 | 79 | 0,57 | 1,35 | 2,49 | 15 | 71 | 20 | 1 | 0 | 511 | sim |
| fastify-r3 | 2.000 | 0,155 | 77,3 | 0,52 | 1,22 | 2,39 | 14,4 | 22 | 16 | 2 | 0 | 511 | sim |
| **fastify, mediana de 3** | **2.000** | **0,155** | **77,3** | **0,54** | **1,33** | **2,49** | **14,9** | **22** | **18** | **2** | **0** | | |
| fastify, dispersão | 0% | 6,3% | 6,3% | 9,3% | 9,8% | 7,6% | 4% | 236,4% | 24% | 66,6% | — | | |
| nest-express-r1 | 2.000 | 0,189 | 94,4 | 0,67 | 1,54 | 2,73 | 15,1 | 20 | 22 | 1 | 0 | 511 | sim |
| nest-express-r2 | 2.000 | 0,187 | 93,6 | 0,65 | 1,53 | 2,7 | 14,8 | 34 | 17 | 2 | 0 | 511 | sim |
| nest-express-r3 | 2.000 | 0,199 | 99,6 | 0,63 | 1,54 | 3,19 | 14,7 | 21 | 20 | 4 | 0 | 511 | sim |
| **nest-express, mediana de 3** | **2.000** | **0,189** | **94,4** | **0,65** | **1,54** | **2,73** | **14,8** | **21** | **20** | **2** | **0** | | |
| nest-express, dispersão | 0% | 6,4% | 6,4% | 5,4% | 0,5% | 17,9% | 2,5% | 66,7% | 24,9% | 120,3% | — | | |

- Backlogs lidos: 511 (iguais em todas as execuções).
- fastify ÷ nest-fastify, CPU por requisição: 0,969.
- nest-express ÷ nest-fastify, CPU por requisição: 1,184.

### Breakpoint, de 8.000 a 40.000 req/s em 8 min

| Execução | Último ponto saudável (req/s) | Quebra, oferecidas (req/s) | Quebra, aceitas (req/s) | CPU api na quebra | CPU de todos os containers perto da quebra | CPU do k6 perto da quebra | CPU de fora do projeto, média | Motivo da quebra | Backlog | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| nest-fastify-r1 | 18.908 | 19.908 | 19.720 | 0,89 | 5,99 | 3,75 | 0,1 | k6 dropped 218.5 iterations/s > 1% of offered | 511 | sim |
| nest-fastify-r2 | 13.932 | 14.932 | 14.393 | 0,74 | 5,6 | 3,39 | 0,08 | k6 dropped 385.4 iterations/s > 1% of offered | 511 | sim |
| nest-fastify-r3 | 15.907 | 16.907 | 16.436 | 0,88 | 6,06 | 3,66 | 0,27 | k6 dropped 398.8 iterations/s > 1% of offered | 511 | sim |
| **nest-fastify, mediana de 3** | **15.907** | **16.907** | **16.436** | **0,88** | **5,99** | **3,66** | **0,1** | **—** | | |
| nest-fastify, dispersão | 31,3% | 29,4% | 32,4% | 17% | 7,7% | 9,8% | 195,9% | — | | |
| fastify-r1 | 15.933 | 16.933 | 16.647 | 0,75 | 4,92 | 2,92 | 0,06 | k6 dropped 264.6 iterations/s > 1% of offered | 511 | sim |
| fastify-r2 | 19.899 | 20.899 | 20.498 | 0,81 | 7,24 | 4,25 | 0,04 | k6 dropped 329.6 iterations/s > 1% of offered | 511 | sim |
| fastify-r3 | 12.910 | 13.910 | 13.567 | 0,79 | 7,11 | 3,86 | 1,17 | k6 dropped 166.3 iterations/s > 1% of offered | 511 | sim |
| **fastify, mediana de 3** | **15.933** | **16.933** | **16.647** | **0,79** | **7,11** | **3,86** | **0,06** | **—** | | |
| fastify, dispersão | 43,9% | 41,3% | 41,6% | 7,6% | 32,6% | 34,5% | 1.980,7% | — | | |
| nest-express-r1 | 15.919 | 16.919 | 16.418 | 0,92 | 4,87 | 2,76 | 0,08 | k6 dropped 204.8 iterations/s > 1% of offered | 511 | sim |
| nest-express-r2 | 16.903 | 17.903 | 15.155 | 1,07 | 5,64 | 3,41 | 0,05 | k6 dropped 1518.2 iterations/s > 1% of offered; accepted 15155/s < 95% of offered 17903/s | 511 | sim |
| nest-express-r3 | 11.893 | 12.893 | 12.473 | 0,78 | 4,77 | 2,48 | 0,1 | k6 dropped 262.2 iterations/s > 1% of offered | 511 | sim |
| **nest-express, mediana de 3** | **15.919** | **16.919** | **15.155** | **0,92** | **4,87** | **2,76** | **0,08** | **—** | | |
| nest-express, dispersão | 31,5% | 29,6% | 26% | 31,5% | 17,9% | 33,7% | 71,1% | — | | |

- Backlogs lidos: 511 (iguais em todas as execuções).
- fastify ÷ nest-fastify, quebra: 1,002.
- nest-express ÷ nest-fastify, quebra: 1,001.

![CPU da api por requisição](assets/E07-cpu-per-request.svg)

![Vazão no último ponto saudável e na quebra](assets/E07-breakpoint.svg)

### Como ler

- **A comparação de CPU é a carga fixa de 2.000 req/s.** As colunas de latência mostram se algum braço sofreu, e a pior parada do event loop mostra se houve parada como no bloco de 10.000.
- **O bloco de 10.000 req/s não entra na comparação,** porque 7 das 9 execuções são inválidas. Ele fica para mostrar o que aconteceu e responder o item 3.
- **O diagnóstico** são as execuções que decidiram o que fazer com o bloco de 10.000: 5.000 VUs prontos no k6 e uma execução de controle com o pool padrão. Não são resultado do experimento.
- **No breakpoint,** "CPU de todos os containers perto da quebra" é a regra de saturação do host do [E03](E03-instances.md#como-ler-a-quebra): acima de 10,5 núcleos, o limite seria a máquina.

### O bloco de 10.000 req/s

As 9 execuções cumpriram os limites de latência da Fase 4: p95 de no máximo 14,8 ms e p99 de no máximo 62,5 ms. Mas 7 descartaram iterações no k6, e a regra de validade não aceita nenhuma.

- **As três que mais descartaram tiveram paradas longas no event loop da api:** 370 ms na `nest-fastify-r3` (15.679 descartadas), 223 ms na `nest-express-r3` (4.891) e 447 ms na `fastify-r1` (4.467). As duas válidas pararam no máximo 63 e 32 ms. Com 1.000 VUs prontos, o k6 cobre 100 ms de espera a 10.000 req/s.
- **Quatro descartaram com paradas menores, de 42 a 81 ms.** A folga de 100 ms não explica essas.
- **Não foi GC:** nenhuma pausa de GC passou de 100 ms em nenhuma das 9.
- **Não foi a conexão:** conexões de 1 s apareceram em 6 das 9, inclusive na `nest-fastify-r2`, válida. A `fastify-r1` e a `nest-express-r3` descartaram com a pior conexão abaixo de 20 ms.
- **Os três braços tiveram paradas.** Não é um framework.

A causa das paradas não foi encontrada. Não achei nada lento no Redis nem no Postgres nesses momentos.

**O diagnóstico.** Com 5.000 VUs prontos, os três braços descartaram de 51.804 a 92.553 iterações, e o p99 passou de 790 ms. O k6 usou de 2,7 a 3,7 núcleos e de 3,0 a 3,3 GB, e o event loop da api chegou a parar de 2,2 a 3,7 s. Com o pool padrão, às 19:03, foram 803 descartadas e p99 de 21 ms. A carga de fora do projeto não acompanha: o teste com 5.000 VUs do `nest-express` teve 0,18 núcleo de fora e descartou 51.804, e o controle teve 0,9 núcleo de fora e descartou 803. Mais VUs fazem o gerador disputar CPU com a api.

### A carga fixa de 2.000 req/s

- **Os três braços cumpriram os limites com folga:** p99 de 2,17 a 3,19 ms, e nenhuma iteração descartada nas 9 execuções da tabela.
- **CPU por requisição, na mediana:** 79,8 µs no Nest com Fastify, 77,3 no Fastify puro e 94,4 no Nest com Express. A dispersão ficou entre 6,2% e 6,4% nos três.
- **O Fastify puro gastou 3,1% menos (0,969).** É metade da dispersão, então não é distinguível.
- **O Nest com Express gastou 18,4% mais (1,184).** É quase 3 vezes a dispersão, e a execução mais barata dele (93,6 µs) ficou acima da mais cara do Nest com Fastify (83,2 µs). Essa diferença é real.
- **As paradas do event loop foram curtas:** no máximo 71 ms, na `fastify-r2`, e nenhuma pausa de GC passou de 100 ms. A 2.000 req/s, os 200 VUs prontos do k6 cobrem 100 ms de espera.
- **A CPU por requisição é maior que a do bloco de 10.000 req/s** (45 a 62 µs): a parte fixa do processo se divide por menos requisições.

**Uma execução foi refeita.** A `nest-fastify-r3`, às 19:54 UTC, descartou 59 iterações, com a pior requisição em 181 ms e a pior parada do event loop em 52 ms. É o mesmo padrão das quatro do bloco de 10.000 que descartaram com paradas pequenas. Ela foi para [`raw/invalidated/E07/ingest-steady/`](raw/invalidated/E07/ingest-steady/) e foi refeita como `nest-fastify-r4`, às 21:15 UTC, depois de todos os outros blocos, fora da ordem intercalada. A `r4` foi a mais barata das três do braço, e a `r3` inválida gastou 88,8 µs. A conclusão não depende de qual entra:

| Nest com Fastify | Mediana (µs) | Fastify puro ÷ | Nest com Express ÷ |
| --- | ---: | ---: | ---: |
| `r1`, `r2` e `r4` (a tabela) | 79,8 | 0,969 | 1,184 |
| só `r1` e `r2` | 81,5 | 0,948 | 1,158 |
| `r1`, `r2` e a `r3` inválida | 83,2 | 0,929 | 1,135 |

Em todas, a diferença do Fastify puro fica abaixo da maior dispersão entre os dois braços comparados, e a do Express fica acima dela.

**Por que refazer só a `r3`, se o bloco de 10.000 foi refeito inteiro.** No bloco de 10.000, 7 de 9 saíram inválidas, e o descarte era o próprio fenômeno: refazer só essas escolheria as execuções sem parada ([ADR-020](../adr/ADR-020-experiment-method.md#decisões)). Aqui, 1 de 9 saiu inválida, e vale a regra 5 do ADR-020: a inválida é refeita, e o documento mostra o que ela mediu.

### O breakpoint

- **Os três braços quebraram no mesmo lugar, na mediana:** 16.907, 16.933 e 16.919 req/s oferecidas. As razões ficaram em 1,002 e 1,001.
- **A dispersão foi de 29% a 41%.** Uma diferença de 0,2% fica muito abaixo disso, e não é distinguível. Uma diferença de 30%, a da regra de decisão, também ficaria no nível da dispersão.
- **Em todas as 9, o primeiro sinal foi o k6 descartando mais de 1%.** Na `nest-express-r2`, as aceitas também ficaram abaixo de 95% das oferecidas.
- **A api não estava no teto em várias quebras.** Ela quebrou com 0,74 a 1,07 núcleo; na Fase 4, foi com 0,90 a 0,92, perto do teto de uma thread de JavaScript. Quatro das 9 quebraram abaixo de 0,8 núcleo. É o mesmo padrão da carga fixa de 10.000: paradas curtas da api fazem o k6 descartar antes de a api saturar.
- **O host não saturou:** todos os containers somaram de 4,8 a 7,2 núcleos perto da quebra, abaixo dos 10,5 da regra.
- **A carga de fora não explica a dispersão.** Ela passou de 0,1 núcleo só nas duas últimas execuções (0,27 e 1,17). A quebra mais baixa, a `nest-express-r3` com 12.893 req/s, teve 0,1 núcleo de fora.
- **As 9 são válidas pela regra registrada,** e ficam. Uma nova bateria só faria sentido com a causa das paradas encontrada e escrita antes.

## Conclusão

- **Item 1 da hipótese: confirmado.** O Fastify puro gastou 3,1% menos CPU por requisição a 2.000 req/s, dentro do limite de 15% e abaixo da dispersão. No breakpoint, quebrou no mesmo ponto (razão 1,002). O custo da camada do Nest sobre o Fastify ficou em perto de 2,5 µs por requisição, dentro do ruído.
- **Item 2: refutado.** O Nest com Express gastou 18% mais CPU por requisição, e não pelo menos 30%. No breakpoint, quebrou no mesmo ponto (1,001), e não 25% abaixo. A diferença de CPU é real, mas a dispersão de 29% a 41% do breakpoint esconde uma diferença desse tamanho.
- **Item 3: não decidido pela regra.** As 9 execuções a 10.000 req/s cumpriram os limites de latência (p95 de no máximo 14,8 ms e p99 de no máximo 62,5 ms), mas 7 são inválidas pelas iterações descartadas. A 2.000 req/s, os três cumpriram com folga.
- **Regra de decisão: o Nest com Fastify continua.** O Fastify puro precisava gastar pelo menos 30% menos CPU e quebrar pelo menos 30% acima. Gastou 3% menos e quebrou no mesmo lugar.
- **O Express não é candidato:** gastou mais CPU que o Nest com Fastify.
- **O achado maior não é de framework:** as paradas do event loop da api apareceram nos três braços e decidiram onde cada breakpoint quebrou. A causa não foi encontrada ([Limitações](#limitações)).

## Limitações

- **As paradas do event loop da api não foram explicadas.** Elas apareceram nos três braços, na carga de 10.000 req/s e no breakpoint, e não são pausas de GC acima de 100 ms. Elas aumentaram a dispersão do breakpoint, de perto de 4% na Fase 4 para 29% a 41% aqui.
- **A rampa do breakpoint não é a da Fase 4:** sobe 4.000 req/s por minuto, contra 3.000.
- **A comparação de CPU é a 2.000 req/s,** onde a api gasta perto de 0,2 núcleo. A parte fixa pesa mais, e só diferenças acima da dispersão aparecem.
- **O item 3 da hipótese só tem o bloco de 10.000 req/s,** que é inválido pela regra.
- **Um banco de outro projeto, na mesma VM, usou perto de 1 núcleo de forma intermitente** a partir das 18:38 UTC. Isso pegou as duas últimas execuções do breakpoint e está na tabela.
- **Comandos durante a bateria:** o monitor que lê o log da bateria rodou durante todas as execuções. No bloco de 10.000 req/s, dentro de janelas medidas, rodaram leituras com `grep` e `sed`, edições de documentos e a escrita de arquivos novos que nada importava. Na `nest-fastify-r1`, que saiu inválida com 22 descartadas, foram edições em Python de três documentos, e não dá para descartar que contribuíram. Nos breakpoints, dentro das rampas da `nest-fastify-r1`, da `fastify-r1` e da `fastify-r2`, rodaram leituras de arquivo, um `node` lendo JSONs e a escrita de dois arquivos novos que nada importava. No bloco de 2.000 req/s, rodou uma listagem dos JSONs às 19:34 UTC; na `nest-fastify-r4`, leituras deste documento e do registro de comandos. O Grafana pode ter ficado aberto a partir das 20:06 UTC, o que só pega a `r4`.
- **A `nest-fastify-r4` rodou fora da ordem intercalada,** 1 h 15 min depois do resto do bloco, e foi a mais barata do braço. Sem ela, a conclusão não muda ([A carga fixa de 2.000 req/s](#a-carga-fixa-de-2000-reqs)).
- **3 execuções por braço**, numa máquina só, com a carga e o serviço dividindo as mesmas CPUs.
