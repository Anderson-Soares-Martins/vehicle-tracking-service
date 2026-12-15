# E10: polling a cada 1 s e a cada 0,5 s contra o WebSocket

- **Status:** concluído em 2026-12-14. Hipótese e regras registradas antes da primeira execução medida; os resultados vieram depois. O WebSocket continua o padrão ([Conclusão](#conclusão)).
- **Resultado em uma linha:** a 1 s e a 0,5 s, o polling satura a api. A consulta leva perto de 1,5 s, o p95 até o mapa fica perto de 3 s, e o p95 da ingestão vai de 1,23 ms para 1,27 s. Nenhum dos dois é candidato, e o WebSocket fica.
- **Por que existe:** o [E01](E01-polling-sse-websocket.md) comparou o WebSocket com um polling a cada 5 s. Com esse intervalo, o polling não cumpre a meta de 1 s até o mapa por construção, então a comparação de custo não dizia se o polling serve como alternativa. Aqui ele roda a cada 1 s e a cada 0,5 s, os intervalos que podem cumprir a meta.
- **Variável:** o intervalo do polling. A rota, a carga de fundo, os 500 mapas e o cliente de medida são os do E01. O WebSocket roda de novo na mesma sessão, como controle.

## Hipótese

Os números de partida são do E01, mediana de 3, numa sessão de 2026-12-13:

| Braço | CPU api + gateway + Redis, menos a base (núcleos) | p50 até o mapa (ms) | p95 até o mapa (ms) | Requisições/s de polling |
| --- | ---: | ---: | ---: | ---: |
| WebSocket | 0,806 | 2 | 6 | 0 |
| polling a cada 5 s | 0,264 | 2.505 | 4.754 | 100 |

A conta que guia a hipótese:

- No E01, a api foi de 0,176 núcleo na base para 0,428 com o polling a cada 5 s. São 0,252 núcleo para 100 consultas por segundo, perto de 2,5 ms de CPU por consulta.
- Cada consulta devolve as 1.000 posições da frota, cerca de 201 KB de JSON (`poll-r2` do E01).
- Com 500 mapas, o polling a cada 1 s faz 500 consultas por segundo, e a cada 0,5 s, 1.000.

Espero que:

1. **A CPU do polling passe a do WebSocket nos dois intervalos.** Na proporção do E01, a api precisaria de mais 1,26 núcleo a 1 s e de mais 2,52 núcleos a 0,5 s. O WebSocket inteiro gastou 0,806 sem a base.
2. **A api sature a 0,5 s, e provavelmente a 1 s.** As duas contas passam de 0,9 núcleo, onde uma api quebrou na Fase 4, e o JavaScript da api roda numa thread só. Como cada mapa espera a resposta antes de pedir de novo, a saturação aparece assim:
   - requisições por segundo abaixo do nominal;
   - duração da consulta subindo de milissegundos para centenas de milissegundos;
   - p99 do event loop da api acima de 100 ms, a meta da Fase 4;
   - a ingestão, que divide o processo com o polling, com p95 acima de 50 ms e iterações descartadas no k6.

   Com a api saturada, a CPU dela para no teto do processo. Aí a comparação de CPU com o WebSocket mede o teto, e não o custo.
3. **Sem fila, o p95 até o mapa fique perto de 0,95 × intervalo + 4 ms:** 954 ms a 1 s e 479 ms a 0,5 s. É o padrão do E01, em que 4.754 ms = 0,95 × 5.000 + 4. A 1 s, qualquer espera acima de 46 ms põe o p95 acima de 1 s. Com a api saturada, o intervalo efetivo estica, e o p95 sobe junto.
4. **Os bytes no cliente por posição vista cresçam na proporção das consultas:** cerca de 1.000 bytes a 1 s e 2.000 a 0,5 s, contra 202 no E01. Cada consulta traz a frota inteira, mas cada veículo só muda a cada 5 s, então as posições novas por segundo não mudam. O cliente deve receber perto de 100 MB/s e de 200 MB/s.
5. **O WebSocket repita o E01 dentro da dispersão:** CPU sem a base perto de 0,806 e p95 perto de 6 ms. Se não repetir, a sessão é outra, e a comparação com os números do E01 leva essa ressalva.

## Setup

- **Ambiente:** o da Fase 4 e do E01 ([load-tests.md](load-tests.md#ambiente)). Hardware, versões e CPUs da VM ficam em cada JSON. A VM do Docker tem 12 CPUs, e o k6, o cliente e o serviço dividem as mesmas.
- **Carga de fundo, igual em todos os braços:** 10.000 veículos, 2.000 posições/s, 1.000 veículos por frota, em 10 frotas.
  - A taxa, os veículos e o executor (`constant-arrival-rate`) são os do `ingest-steady`.
  - O arquivo é outro: [`load/e10-ingest-window.js`](../../load/e10-ingest-window.js). Ele divide a mesma carga em três cenários seguidos (antes, janela e depois), para o resumo do k6 dar o p95, o p99 e o descarte da ingestão dentro da janela medida.
  - No E01, esses números eram da execução inteira, que inclui 15 s sem monitores.
- **Braços:**
  - `none`: só a ingestão, sem mapas. É a base que se desconta;
  - `ws`: 500 mapas no `/v1/stream`, cada um numa frota. É o controle;
  - `poll1000`: 500 mapas consultando `GET /v1/fleets/{fleetId}/vehicles/positions` a cada 1.000 ms;
  - `poll500`: o mesmo, a cada 500 ms.
- **O polling a cada 5 s não roda de novo.** Na tabela final, ele entra com os números do E01, marcados como de outra sessão.
- **Gateway:** `SSE_ENABLED=true` e `FANOUT_MODE=fleet` em todos os braços, como no E01, para o processo ser o mesmo.
- **Cliente de medida:** [`load/stream-monitors.js`](../../load/stream-monitors.js), sem mudança. O intervalo já era opção dele (`--poll-interval-ms`), mas o runner do E01 não a repassava.
  - Cada mapa começa num instante sorteado dentro do primeiro intervalo e segue um relógio fixo.
  - Cada mapa espera a resposta antes de pedir a próxima. Se a api atrasar, a próxima consulta sai na hora, e um mapa nunca tem duas consultas em voo.

## Método

- **Comando:** `node scripts/experiments/e10-stream-run.mjs --client <ws|poll|none> [--poll-interval-ms 1000] --label <braço>-r<n>`.
- **O runner** ([`scripts/experiments/e10-stream-run.mjs`](../../scripts/experiments/e10-stream-run.mjs)) parte do runner do E01, `scripts/stream-run.mjs`, que fica como estava. As diferenças:
  - repassa o intervalo ao cliente e confere, no JSON do cliente, que foi o usado;
  - usa o k6 do E10 e lê, no log do k6, o instante em que a carga começou. Com isso, confere que o cenário "janela" do k6 caiu dentro da janela do cliente;
  - lê no Prometheus, sobre a janela, o p99 do event loop de cada papel (`nodejs_eventloop_lag_p99_seconds`, coletado a cada 5 s): o pior p99 de 5 s e a média. É a mesma consulta do runner de carga;
  - lê a CPU da VM inteira em `/proc/stat` e a CPU do container do k6, no começo e no fim da janela. A CPU do cliente vem do relatório do próprio cliente, como no E01;
  - correção feita depois da bateria, só no texto: a versão registrada dizia que o runner lia também o container do cliente. Essa leitura saiu antes da bateria, depois do teste rápido do `poll500`, porque o container do cliente já tinha sido removido quando o runner ia lê-lo;
  - não tem as opções de fan-out, de escopo do token e de réplicas, que o E10 não usa.
- **O resto é igual ao E01:**
  - estado zerado, e api, worker e gateway recriados a cada execução;
  - 15 s de ingestão antes de ligar os mapas;
  - 20 s para conectar os 500 mapas, 30 s de aquecimento e 120 s de janela;
  - CPU de cada container lida no cgroup, no começo e no fim da janela.
- **Medidas, na janela de 120 s:**
  - **requisições por segundo na api:** as da ingestão, contadas pelo k6 na janela, mais as do polling, contadas no cliente. No polling, também as alcançadas contra as nominais (500 e 1.000);
  - **CPU por papel:** api, worker e gateway, mais Redis e Postgres. A medida principal é a do E01: api + gateway + Redis, menos a mediana do `none` desta sessão;
  - **latência até o mapa:** p50, p95 e p99, na definição do E01;
  - **duração da consulta do polling,** medida no cliente;
  - **bytes no cliente por posição vista,** na definição do E01;
  - **p99 do event loop da api,** e também do worker e do gateway;
  - **ingestão na janela:** p95, p99 e máximo da duração no k6, iterações descartadas e falhas;
  - **CPU da VM inteira, do k6 e do cliente.**
- **Ordem:**
  - r1: `ws`, `poll1000`, `poll500`, `none`;
  - r2: `poll1000`, `poll500`, `none`, `ws`;
  - r3: `poll500`, `none`, `ws`, `poll1000`.

  São 3 execuções por braço, e cada braço passa por posições diferentes ([`scripts/experiments/e10-poll-intervals.sh`](../../scripts/experiments/e10-poll-intervals.sh)).
- **Teste rápido:** antes da bateria, uma execução de cada braço com a duração da bateria, em `.local/experiments/smoke/`, fora dos resultados ([ADR-020](../adr/ADR-020-experiment-method.md)).
- **Resultado de cada braço:** a mediana das 3 execuções. A dispersão é (máx. − mín.) ÷ mediana.

### Regra de validade

Uma execução vale se:

- o gateway estava com `SSE_ENABLED=true` e `FANOUT_MODE=fleet`;
- no polling, o cliente usou o intervalo do braço;
- o k6 saiu com 0 ou 99 (limite violado);
- o cenário "janela" do k6 ficou dentro da janela do cliente;
- os 500 mapas conectaram, nenhum falhou ao conectar e nenhum caiu antes do fim;
- nenhuma thread do cliente passou de 80% de utilização do event loop. Acima disso, a latência medida é do cliente, e não do serviço;
- nenhum mapa recebeu posição de frota que não assinou;
- o Prometheus tem o event loop da api na janela;
- em `ws` e `none`, o k6 não descartou nenhuma iteração. Nesses braços, descarte quer dizer que a carga de fundo mudou por fora, como no E01.

O que é resultado, e não invalida:

- **no polling, descarte de iteração e piora da ingestão.** A api que responde o polling é a mesma que recebe as posições, e saber se a ingestão sofre é uma das perguntas;
- **no polling, requisições por segundo abaixo de 95% do nominal.** O braço fica marcado como "não sustentou o intervalo";
- **respostas diferentes de 200.**

**Máquina saturada:** se a VM passar de 85% de uso na janela (10,2 dos 12 núcleos), a execução fica na tabela, marcada, mas não entra na conclusão e vai para as limitações. Saturar a api é resultado. Saturar a máquina é limitação, porque aí o k6, o cliente e o serviço disputam CPU, e não dá para saber quem atrasou quem.

Execução inválida é refeita, e a inválida vai para `raw/invalidated/E10/`.

### Regra de decisão

1. **Candidato:** um braço de polling só é candidato se, na mediana das 3 execuções:
   - o p95 até o mapa ficar abaixo de 1.000 ms;
   - a ingestão na janela ficar dentro da meta da Fase 4: p95 abaixo de 50 ms, p99 abaixo de 150 ms e nenhuma iteração descartada.

   A ingestão é a função principal da api. Um polling que a quebra não serve, mesmo que entregue rápido.
2. **Entre os candidatos, entra na comparação o de menor CPU** (api + gateway + Redis, menos a mediana do `none` desta sessão). A comparação é com o WebSocket:
   - a diferença relativa entre as medianas é |polling − WebSocket| ÷ WebSocket;
   - se essa diferença for maior que a maior dispersão dos dois braços nessa medida, e o polling gastar menos, o polling ganha;
   - caso contrário, porque a diferença é menor que a dispersão ou porque o polling gasta mais, o WebSocket fica, porque já está em produção.
3. **Sem candidato, o WebSocket fica.**
4. **Se o polling ganhar,** ele vira uma proposta no [ADR-004](../adr/ADR-004-websocket-redis-pubsub.md), com o intervalo e o custo medidos. Este experimento não muda código do serviço.
5. **Um braço com a máquina saturada** não é candidato nem descartado. Fica sem conclusão, nas limitações.

## Resultados

Tabelas geradas por [`scripts/experiments/e10-report.mjs`](../../scripts/experiments/e10-report.mjs) a partir dos JSONs em [`raw/E10/`](raw/E10/). As 12 execuções foram válidas.

### Custo: CPU em núcleos, janela de 120 s

| Execução | CPU api + gateway + Redis | Menos a base (`none`) | api | worker | gateway | Redis | Postgres | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| ws-r1 | 1,137 | 0,792 | 0,171 | 0,164 | 0,808 | 0,158 | 0,029 | sim |
| ws-r2 | 1,134 | 0,79 | 0,171 | 0,168 | 0,804 | 0,159 | 0,026 | sim |
| ws-r3 | 1,353 | 1,008 | 0,197 | 0,184 | 0,98 | 0,175 | 0,027 | sim |
| **ws, mediana de 3** | **1,137** | **0,792** | **0,171** | **0,168** | **0,808** | **0,159** | **0,027** | |
| ws, dispersão | 19,2% | 27,6% | 15,3% | 12,2% | 21,8% | 10,8% | 10,8% | |
| poll1000-r1 | 1,289 | 0,944 | 1,179 | 0,028 | 0,01 | 0,099 | 0,019 | sim; não sustentou o intervalo |
| poll1000-r2 | 1,3 | 0,955 | 1,186 | 0,032 | 0,011 | 0,102 | 0,018 | sim; não sustentou o intervalo |
| poll1000-r3 | 1,294 | 0,95 | 1,183 | 0,029 | 0,01 | 0,101 | 0,016 | sim; não sustentou o intervalo |
| **poll1000, mediana de 3** | **1,294** | **0,95** | **1,183** | **0,029** | **0,01** | **0,101** | **0,018** | |
| poll1000, dispersão | 0,9% | 1,2% | 0,6% | 14,5% | 13,8% | 2,9% | 16,6% | |
| poll500-r1 | 1,288 | 0,943 | 1,177 | 0,029 | 0,01 | 0,1 | 0,019 | sim; não sustentou o intervalo |
| poll500-r2 | 1,287 | 0,942 | 1,179 | 0,027 | 0,01 | 0,098 | 0,017 | sim; não sustentou o intervalo |
| poll500-r3 | 1,292 | 0,948 | 1,184 | 0,027 | 0,01 | 0,099 | 0,018 | sim; não sustentou o intervalo |
| **poll500, mediana de 3** | **1,288** | **0,943** | **1,179** | **0,027** | **0,01** | **0,099** | **0,018** | |
| poll500, dispersão | 0,5% | 0,6% | 0,6% | 8,4% | 8,8% | 2,1% | 11,6% | |
| none-r1 | 0,345 | 0 | 0,181 | 0,161 | 0,01 | 0,154 | 0,032 | sim |
| none-r2 | 0,334 | -0,01 | 0,171 | 0,159 | 0,01 | 0,153 | 0,029 | sim |
| none-r3 | 0,372 | 0,027 | 0,192 | 0,174 | 0,011 | 0,169 | 0,03 | sim |
| **none, mediana de 3** | **0,345** | **0** | **0,181** | **0,161** | **0,01** | **0,154** | **0,03** | |
| none, dispersão | 11% | — | 11,4% | 9,5% | 7,5% | 10,6% | 7% | |

### Requisições e bytes

| Execução | Polling, req/s | Do nominal | Ingestão, req/s | Total na api, req/s | Consulta p50 (ms) | Consulta p95 (ms) | Consulta p99 (ms) | MB/s no cliente | Bytes no cliente por posição vista | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| ws-r1 | 0 | — | 2.000 | 2.000 | — | — | — | 23,42 | 234 | sim |
| ws-r2 | 0 | — | 2.000 | 2.000 | — | — | — | 23,42 | 234 | sim |
| ws-r3 | 0 | — | 2.000 | 2.000 | — | — | — | 23,42 | 234 | sim |
| **ws, mediana de 3** | **0** | **—** | **2.000** | **2.000** | **—** | **—** | **—** | **23,42** | **234** | |
| ws, dispersão | — | — | 0% | 0% | — | — | — | 0% | 0% | |
| poll1000-r1 | 345,6 | 69,1% | 679,5 | 1.025,1 | 1.435 | 1.513 | 1.585 | 69,88 | 2.042 | sim; não sustentou o intervalo |
| poll1000-r2 | 335,7 | 67,1% | 670,2 | 1.005,9 | 1.480 | 1.625 | 1.933 | 67,77 | 2.017 | sim; não sustentou o intervalo |
| poll1000-r3 | 335,1 | 67% | 647 | 982,1 | 1.486 | 1.561 | 1.631 | 67,74 | 2.072 | sim; não sustentou o intervalo |
| **poll1000, mediana de 3** | **335,7** | **67,1%** | **670,2** | **1.005,9** | **1.480** | **1.561** | **1.631** | **67,77** | **2.042** | |
| poll1000, dispersão | 3,2% | 3,2% | 4,8% | 4,3% | 3,4% | 7,2% | 21,3% | 3,2% | 2,7% | |
| poll500-r1 | 344,5 | 34,4% | 738,5 | 1.083 | 1.445 | 1.557 | 1.591 | 69,63 | 1.926 | sim; não sustentou o intervalo |
| poll500-r2 | 346,9 | 34,7% | 710,9 | 1.057,9 | 1.422 | 1.538 | 1.588 | 70,14 | 2.018 | sim; não sustentou o intervalo |
| poll500-r3 | 345,3 | 34,5% | 745,8 | 1.091,1 | 1.439 | 1.506 | 1.743 | 69,8 | 1.921 | sim; não sustentou o intervalo |
| **poll500, mediana de 3** | **345,3** | **34,5%** | **738,5** | **1.083** | **1.439** | **1.538** | **1.591** | **69,8** | **1.926** | |
| poll500, dispersão | 0,7% | 0,7% | 4,7% | 3,1% | 1,6% | 3,3% | 9,7% | 0,7% | 5% | |
| none-r1 | — | — | 2.000 | 2.000 | — | — | — | — | — | sim |
| none-r2 | — | — | 2.000 | 2.000 | — | — | — | — | — | sim |
| none-r3 | — | — | 2.000 | 2.000 | — | — | — | — | — | sim |
| **none, mediana de 3** | **—** | **—** | **2.000** | **2.000** | **—** | **—** | **—** | **—** | **—** | |
| none, dispersão | — | — | 0% | 0% | — | — | — | — | — | |

### Entrega: latência até o mapa

| Execução | Posições vistas/s | p50 (ms) | p95 (ms) | p99 (ms) | Respostas ≠ 200 | Erros de rede | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| ws-r1 | 99.989 | 2 | 5 | 20 | 0 | 0 | sim |
| ws-r2 | 99.998 | 2 | 5 | 13 | 0 | 0 | sim |
| ws-r3 | 99.994 | 4 | 54 | 85 | 0 | 0 | sim |
| **ws, mediana de 3** | **99.994** | **2** | **5** | **20** | **0** | **0** | |
| ws, dispersão | 0% | 100% | 980% | 360% | — | — | |
| poll1000-r1 | 34.226 | 2.257 | 3.051 | 13.338 | 0 | 0 | sim; não sustentou o intervalo |
| poll1000-r2 | 33.598 | 2.235 | 3.098 | 13.584 | 47 | 0 | sim; não sustentou o intervalo |
| poll1000-r3 | 32.684 | 2.330 | 3.171 | 14.718 | 0 | 0 | sim; não sustentou o intervalo |
| **poll1000, mediana de 3** | **33.598** | **2.257** | **3.098** | **13.584** | **0** | **0** | |
| poll1000, dispersão | 4,6% | 4,2% | 3,9% | 10,2% | — | — | |
| poll500-r1 | 36.160 | 2.277 | 2.996 | 11.664 | 0 | 0 | sim; não sustentou o intervalo |
| poll500-r2 | 34.760 | 2.250 | 2.978 | 15.117 | 0 | 0 | sim; não sustentou o intervalo |
| poll500-r3 | 36.334 | 2.160 | 2.848 | 13.143 | 0 | 0 | sim; não sustentou o intervalo |
| **poll500, mediana de 3** | **36.160** | **2.250** | **2.978** | **13.143** | **0** | **0** | |
| poll500, dispersão | 4,4% | 5,2% | 5% | 26,3% | — | — | |
| none-r1 | — | — | — | — | — | — | sim |
| none-r2 | — | — | — | — | — | — | sim |
| none-r3 | — | — | — | — | — | — | sim |
| **none, mediana de 3** | **—** | **—** | **—** | **—** | **—** | **—** | |
| none, dispersão | — | — | — | — | — | — | |

### Ingestão na janela e event loop

| Execução | Ingestão p95 (ms) | Ingestão p99 (ms) | Ingestão máx. (ms) | Descartadas na janela | Descartadas na execução | Event loop api: pior p99 de 5 s (ms) | Event loop api: média do p99 (ms) | Event loop api: maior parada (ms) | Event loop worker: pior p99 (ms) | Event loop gateway: pior p99 (ms) | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| ws-r1 | 1,1 | 2,59 | 22 | 0 | 0 | 14,3 | 13,8 | 25 | 14,2 | 24,5 | sim |
| ws-r2 | 1,08 | 1,82 | 29 | 0 | 0 | 13,9 | 13,3 | 22 | 13,7 | 41,2 | sim |
| ws-r3 | 1,34 | 3,29 | 47 | 0 | 0 | 13,6 | 13,1 | 17 | 13,1 | 96,2 | sim |
| **ws, mediana de 3** | **1,1** | **2,59** | **29** | **0** | **0** | **13,9** | **13,3** | **22** | **13,7** | **41,2** | |
| ws, dispersão | 23,7% | 56,6% | 84,7% | — | — | 5,3% | 5,5% | 39,5% | 7,7% | 173,8% | |
| poll1000-r1 | 1.266,5 | 17.852,41 | 28.988 | 145.256 | 181.919 | 140,5 | 121 | 145 | 14,5 | 14,8 | sim; não sustentou o intervalo |
| poll1000-r2 | 1.239,9 | 17.735,56 | 28.994 | 146.275 | 185.954 | 143,5 | 124,9 | 216 | 14,3 | 13,6 | sim; não sustentou o intervalo |
| poll1000-r3 | 1.305,74 | 18.752,33 | 28.998 | 148.821 | 186.689 | 140 | 124,5 | 187 | 14,6 | 14,7 | sim; não sustentou o intervalo |
| **poll1000, mediana de 3** | **1.266,5** | **17.852,41** | **28.994** | **146.275** | **185.954** | **140,5** | **124,5** | **187** | **14,5** | **14,7** | |
| poll1000, dispersão | 5,2% | 5,7% | 0% | 2,4% | 2,6% | 2,5% | 3,1% | 38,3% | 2,3% | 8,3% | |
| poll500-r1 | 1.274,35 | 10.726,73 | 29.002 | 138.767 | 195.500 | 142,6 | 122 | 148 | 14,4 | 14,6 | sim; não sustentou o intervalo |
| poll500-r2 | 1.269,46 | 14.709,84 | 28.968 | 141.800 | 198.907 | 149,7 | 125,5 | 192 | 13,7 | 13,5 | sim; não sustentou o intervalo |
| poll500-r3 | 1.142,93 | 12.142,16 | 29.001 | 137.964 | 191.814 | 137,9 | 121,6 | 240 | 15,9 | 16,3 | sim; não sustentou o intervalo |
| **poll500, mediana de 3** | **1.269,46** | **12.142,16** | **29.001** | **138.767** | **195.500** | **142,6** | **122** | **192** | **14,4** | **14,6** | |
| poll500, dispersão | 10,4% | 32,8% | 0,1% | 2,8% | 3,6% | 8,3% | 3,2% | 47,8% | 15,2% | 18,7% | |
| none-r1 | 1,23 | 2,71 | 24 | 0 | 0 | 14,4 | 13,9 | 18 | 14,5 | 22,3 | sim |
| none-r2 | 1,19 | 2,02 | 9 | 0 | 0 | 14,4 | 13,9 | 16 | 14,4 | 15 | sim |
| none-r3 | 1,33 | 2,36 | 19 | 0 | 0 | 14,7 | 13,8 | 17 | 14,5 | 14,4 | sim |
| **none, mediana de 3** | **1,23** | **2,36** | **19** | **0** | **0** | **14,4** | **13,9** | **17** | **14,5** | **15** | |
| none, dispersão | 10,8% | 29,4% | 76,4% | — | — | 2,2% | 0,2% | 11,2% | 0,9% | 52,7% | |

### Máquina e cliente

| Execução | VM, núcleos ocupados | VM, uso | k6, núcleos | Cliente, núcleos | Event loop do cliente, máx. | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| ws-r1 | 3,12 | 26% | 0,36 | 1,04 | 0,143 | sim |
| ws-r2 | 3,08 | 25,6% | 0,35 | 1,04 | 0,143 | sim |
| ws-r3 | 3,47 | 28,9% | 0,38 | 1,25 | 0,172 | sim |
| **ws, mediana de 3** | **3,12** | **26%** | **0,36** | **1,04** | **0,143** | |
| ws, dispersão | 12,5% | 12,5% | 7,6% | 19,9% | 20,3% | |
| poll1000-r1 | 2,37 | 19,8% | 0,14 | 0,33 | 0,054 | sim; não sustentou o intervalo |
| poll1000-r2 | 2,43 | 20,3% | 0,16 | 0,35 | 0,057 | sim; não sustentou o intervalo |
| poll1000-r3 | 2,39 | 19,9% | 0,14 | 0,34 | 0,055 | sim; não sustentou o intervalo |
| **poll1000, mediana de 3** | **2,39** | **19,9%** | **0,14** | **0,34** | **0,055** | |
| poll1000, dispersão | 2,5% | 2,5% | 10,2% | 4,2% | 5,5% | |
| poll500-r1 | 2,4 | 20% | 0,16 | 0,34 | 0,054 | sim; não sustentou o intervalo |
| poll500-r2 | 2,36 | 19,6% | 0,13 | 0,33 | 0,054 | sim; não sustentou o intervalo |
| poll500-r3 | 2,39 | 19,9% | 0,14 | 0,33 | 0,054 | sim; não sustentou o intervalo |
| **poll500, mediana de 3** | **2,39** | **19,9%** | **0,14** | **0,33** | **0,054** | |
| poll500, dispersão | 1,9% | 1,9% | 16,7% | 1,3% | 1,4% | |
| none-r1 | 1,28 | 10,7% | 0,39 | — | — | sim |
| none-r2 | 1,28 | 10,7% | 0,37 | — | — | sim |
| none-r3 | 1,37 | 11,4% | 0,41 | — | — | sim |
| **none, mediana de 3** | **1,28** | **10,7%** | **0,39** | **—** | **—** | |
| none, dispersão | 6,9% | 6,9% | 8,2% | — | — | |

### Comparação: medianas

| Braço | Execuções válidas | CPU sem a base (núcleos) | Dispersão | api | worker | gateway | Polling, req/s | p50 até o mapa (ms) | p95 até o mapa (ms) | p99 até o mapa (ms) | Bytes por posição vista | Event loop api, pior p99 (ms) | Ingestão p95 (ms) | Ingestão p99 (ms) | Descartadas na janela |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| WebSocket | 3 | 0,792 | 27,6% | 0,171 | 0,168 | 0,808 | 0 | 2 | 5 | 20 | 234 | 13,9 | 1,1 | 2,59 | 0 |
| polling a cada 5 s (E01, outra sessão) | 3 | 0,264 | 28,3% | 0,428 | 0,129 | 0,01 | 100 | 2.505 | 4.754 | 4.954 | 202 | não medido | 4,78 ¹ | 7,57 ¹ | 0 ¹ |
| polling a cada 1 s | 3 | 0,95 | 1,2% | 1,183 | 0,029 | 0,01 | 335,7 | 2.257 | 3.098 | 13.584 | 2.042 | 140,5 | 1.266,5 | 17.852,41 | 146.275 |
| polling a cada 0,5 s | 3 | 0,943 | 0,6% | 1,179 | 0,027 | 0,01 | 345,3 | 2.250 | 2.978 | 13.143 | 1.926 | 142,6 | 1.269,46 | 12.142,16 | 138.767 |

¹ No E01, a ingestão foi medida na execução inteira, e não só na janela.

### Regra de decisão, aplicada pelo script

- polling a cada 1 s: não é candidato: p95 até o mapa de 3.098 ms, não abaixo de 1.000; p95 da ingestão de 1.266,5 ms, não abaixo de 50; p99 da ingestão de 17.852,41 ms, não abaixo de 150; 146.275 iterações descartadas na janela, na mediana.
- polling a cada 0,5 s: não é candidato: p95 até o mapa de 2.978 ms, não abaixo de 1.000; p95 da ingestão de 1.269,46 ms, não abaixo de 50; p99 da ingestão de 12.142,16 ms, não abaixo de 150; 138.767 iterações descartadas na janela, na mediana.
- **Sem candidato, o WebSocket fica.**

![E10: CPU do servidor para 500 mapas, mediana de 3](assets/E10-server-cpu.svg)

![E10: duração da ingestão na janela, mediana de 3](assets/E10-ingest.svg)

### Como ler

- **CPU sem a base:** api + gateway + Redis, menos a mediana do `none` desta sessão, como no E01.
- **Polling, req/s e "do nominal":** consultas respondidas por segundo, contadas no cliente, contra as 500 (a cada 1 s) e as 1.000 (a cada 0,5 s) nominais.
- **Consulta p50, p95 e p99:** a duração de cada consulta do polling, medida no cliente.
- **Ingestão:** a duração no k6, só no cenário "janela". "Descartadas" são iterações que o k6 não disparou porque todos os VUs estavam esperando resposta.
- **Event loop da api, pior p99 de 5 s:** o maior valor de `nodejs_eventloop_lag_p99_seconds` na janela, coletado a cada 5 s.
- **Posições vistas/s:** as posições novas que chegaram aos 500 mapas, somadas. Cada posição aparece nos 50 mapas da frota dela.

### A api saturou nos dois intervalos

- A api ficou em 1,18 núcleo nas 6 execuções de polling, com dispersão de 0,6%, o mesmo valor nos dois intervalos. O container da api não tem limite de CPU. O motivo de o valor ficar em 1,18, e não perto dos 0,9 núcleo em que uma api quebrou na Fase 4, não foi medido.
- Cada consulta levou perto de 1,45 s, mais que os dois intervalos. O p50 foi de 1.480 ms a 1 s e de 1.439 ms a 0,5 s.
- Como cada mapa espera a resposta antes de pedir a próxima, os dois braços consultaram no mesmo ritmo. 500 mapas ÷ 1,48 s dão 338 consultas/s, e 500 ÷ 1,439 s dão 347,5. As medidas foram 335,7 e 345,3. Quando a consulta demora mais que o intervalo, o intervalo deixa de importar.
- Por isso o p95 até o mapa ficou perto de 3 s nos dois. A posição espera a próxima consulta e depois a resposta, cada uma perto de 1,5 s.
- **Conta, não medida:** se a ingestão custar na api o mesmo por requisição que no `none` (0,181 núcleo para 2.000 req/s), sobram perto de 1,12 núcleo para 336 consultas/s. São cerca de 3,3 ms de CPU por consulta, contra 2,5 ms no E01. Cada resposta leva as 1.000 posições da frota, 201.019 caracteres de JSON na `poll1000-r2`.

### A ingestão saiu da meta

- A api que responde o polling é a mesma que recebe as posições. Na janela, a ingestão teve p95 de 1,27 s, contra 1,23 ms no `none`, e a meta da Fase 4 é 50 ms.
- O p99 foi de 12 a 18 s, e a pior requisição chegou a 29 s. Uma fila de 1,5 s não explica essa cauda, e a causa não foi medida.
- De 0,2% a 0,8% das requisições de ingestão da janela falharam. Algumas falharam com duração 0, antes de qualquer resposta; a causa também não foi medida.
- O event loop da api teve p99 de 140 ms no pior intervalo de 5 s, acima dos 100 ms da meta da Fase 4, e média de 122 a 125 ms. O worker e o gateway ficaram como na base.

**O quanto entrou é limite do gerador, e não da api.**

- Na janela, a api aceitou de 647 a 746 posições por segundo, das 2.000 oferecidas, e o k6 descartou o resto: 146.275 iterações a 1 s e 138.767 a 0,5 s, na mediana. Aceitas mais descartadas dão as 2.000 por segundo.
- O k6 tem no máximo 1.000 VUs por cenário, e cada VU espera a resposta. Aceitas por segundo × duração média dão os VUs ocupados: de 910 a 930 nas 6 execuções (na `poll1000-r3`, 647 × 1,406 s = 910). O gerador estava no limite.
- Então essas 647 a 746 por segundo medem o limite do gerador com a fila da api, e não quanto a api consegue ingerir. Com aparelhos de verdade, que mandam a posição no horário sem esperar a anterior, chegariam 2.000 por segundo. O que acontece aí não foi medido.
- As posições vistas pelos mapas seguem esse limite: cada posição aceita aparece em 50 mapas, e 670,2 × 50 = 33.510, perto das 33.598 vistas por segundo a 1 s.

### Bytes: perto de 2.000 por posição, mas não pelo motivo previsto

- O cliente recebeu de 67,7 a 70,1 MB/s, e não os 100 e 200 MB/s previstos. A api só respondeu perto de 340 consultas por segundo, de cerca de 201 KB cada.
- Os bytes por posição ficaram perto de 2.000 nos dois braços porque as posições novas caíram junto com a ingestão. Cada resposta trazia a frota inteira, com menos posições novas dentro. Esse número depende do limite do gerador e não vale como custo do polling.

### A `ws-r3`

- Teve p95 de 54 ms e p99 de 85 ms até o mapa, contra 5 ms e de 13 a 20 ms nas outras duas. O pior p99 do event loop do gateway foi de 96 ms, contra 25 e 41 ms.
- Nela, todos os processos gastaram mais CPU para o mesmo trabalho, contra a média da `ws-r1` e da `ws-r2`: gateway +22%, api +15%, worker +11%, Redis +10%, cliente +20% e k6 +7%. O cliente e o k6 ficam fora do serviço, o que aponta para a máquina, e não para o gateway.
- A `none-r3`, logo antes, também gastou mais que as outras duas da base: 0,372 núcleo, contra 0,345 e 0,334.
- A causa não foi encontrada. A `ws-r3` passou na regra de validade e fica. Ela leva a dispersão do WebSocket na CPU sem a base a 27,6%.
- No E01, o WebSocket já tinha tido uma cauda isolada parecida: p99 de 147 ms na `ws-r1`.

### Execuções descartadas

Nenhuma. As 12 passaram na regra de validade, e nenhuma passou de 29% de uso da VM. Os testes rápidos, um por braço, ficaram em `.local/experiments/smoke/E10/`, fora dos resultados.

## Conclusão

- **Pela regra de decisão, o WebSocket fica.** Nenhum dos dois polling é candidato, e eles falham em todos os critérios do item 1. O p95 até o mapa foi de 3.098 e 2.978 ms. A ingestão teve p95 de 1,27 s, contra a meta de 50 ms, e iterações descartadas na janela.
- **Item 1 da hipótese: não distinguível.** A CPU sem a base do polling ficou 19,9% (1 s) e 19,1% (0,5 s) acima da do WebSocket, abaixo da dispersão do WebSocket, de 27,6%. Como o item 2 previa, com a api saturada esse número mede o teto dela, e não o custo do polling.
- **Item 2: confirmado nos dois intervalos.** As consultas ficaram em 67% e 34,5% do nominal, com perto de 1,5 s cada. O event loop da api teve p99 de 140 ms. A ingestão teve p95 de 1,27 s e iterações descartadas.
- **Item 3: a condição "sem fila" não valeu, e o ramo saturado, previsto no próprio item, foi o que aconteceu.** O p95 até o mapa ficou perto de 3 s nos dois, e não em 954 e 479 ms. O intervalo deixou de importar, porque a consulta passou a demorar mais que os dois.
- **Item 4: a premissa, consultas no ritmo nominal, não valeu.** O cliente recebeu perto de 70 MB/s, e não 100 e 200. Os bytes por posição ficaram perto de 2.000 nos dois braços porque as posições novas caíram junto com a ingestão, um número que depende do limite do gerador.
- **Item 5: confirmado.** O WebSocket gastou 0,792 núcleo sem a base, 1,7% abaixo do E01, com p95 de 5 ms.
- **O que muda na leitura do E01:** o polling só foi o mais barato a cada 5 s, intervalo em que ele não cumpre a meta. No intervalo que poderia cumprir, a mesma rota satura a api e tira da meta a ingestão, que é a função principal dela.
- **Nada muda no código.**

## Limitações

- **Uma api só, e a rota como está.** Cada consulta serializa as 1.000 posições da frota. Uma resposta em cache por frota, ou só as posições novas desde a última consulta, mudaria o custo, e isso não foi medido. Com mais instâncias da api ([E03](E03-instances.md)), o teto sobe, mas o polling com mais instâncias não foi medido.
- **O gerador limita o quanto entra.** O k6 tem no máximo 1.000 VUs por cenário, e cada VU espera a resposta. Com a api lenta, o k6 descarta em vez de mandar, e a taxa aceita mede esse limite. Aparelhos de verdade mandariam 2.000 por segundo de qualquer jeito, e o efeito disso na latência e no que entra não foi medido.
- **O polling a cada 5 s é de outra sessão,** a do E01, e a ingestão dele foi medida na execução inteira.
- **A `ws-r3` ficou mais lenta em todos os processos,** e a causa não foi encontrada.
- **As 47 respostas 503 da `poll1000-r2` não têm causa registrada.** Os logs da api se perdem quando o container é recriado, e só os da `poll1000-r3`, a última, foram guardados, em `.local/experiments/e10-api-logs/`. Neles não há `Command timed out` nem linha de erro, e nessa execução o polling não teve 503. No E09, o 503 veio do timeout de 1 s do Redis, mas aqui isso não foi conferido.
- **Comandos durante a bateria.** Um Chrome sem janela rodou três vezes, por cerca de 10 s cada, para gerar imagens de outro projeto. As três vezes foram logo depois do fim de uma execução, fora das janelas medidas: 17:43:24, 17:46:53 e 17:50:23 UTC. Houve também leituras de arquivo e a abertura de um PDF, sem horário registrado. O uso da máquina fora do projeto não foi controlado.
- **Uma máquina só.** O k6, o cliente e o serviço dividem a VM. Ela não passou de 29% de uso, então nenhuma execução ficou com a máquina saturada.
