# Testes de carga (Fase 4)

Método, ferramentas e motivos estão no [ADR-019](../adr/ADR-019-load-testing-and-profiling.md). Os resultados de cada execução estão em [`raw/`](raw/), um JSON por execução, e o resumo está a partir de [Ambiente](#ambiente). O profiling está em [profiling.md](profiling.md).

## Critérios definidos antes de rodar

Esta seção foi escrita antes da primeira execução medida, para que o critério não fosse escolhido depois de ver o número.

### Metas (seção 4 da especificação)

| Meta | Como é medida | Passa se |
| --- | --- | --- |
| Vazão de ingestão ≥ 2.000 posições/s | posições aceitas por segundo no contador da api, no patamar de 10.000 veículos | a api aceita ≥ 2.000/s sem descartar iterações nem recusar |
| Latência HTTP da ingestão | p95 e p99 no cliente k6 (resumo exato) e na api (histograma com fronteiras em 50 e 150 ms) | p95 < 50 ms e p99 < 150 ms nos dois |
| Latência ponta a ponta | `Date.now() − recordedAt` no cliente k6, uma amostra a cada 10 posições de cada monitor, só nos 10 min depois da entrada dos monitores | p95 < 1 s |
| Conexões WebSocket | conexões abertas no gateway | 500 abertas, sem fechamento inesperado |
| Event loop | pior p99 de 5 s de cada papel (`nodejs_eventloop_lag_p99_seconds`), que inclui cerca de 15 ms da resolução do monitor | < 100 ms |
| Nenhuma posição aceita perdida com restart do worker | aceitas no k6 = aceitas na api = linhas no Postgres, com o worker morto por `SIGKILL` e reiniciado por `SIGTERM` no meio da carga | diferença zero |
| Memória estável em 1 h | ver abaixo | ver abaixo |

### Memória estável no soak

- **O que é olhado:** o piso do heap usado (`nodejs_heap_size_used_bytes`) e o piso do RSS (`process_resident_memory_bytes`) de cada papel (api, worker, gateway). O piso é o menor valor numa janela de 5 min.
  - O heap sobe e desce a cada coleta de lixo, e o piso é o que sobra depois dela.
  - Um vazamento aparece como piso subindo.
- **Comparação:** o piso dos 5 min logo depois do aquecimento (minutos 15 a 20) contra o piso dos últimos 5 min (minutos 55 a 60).
- **Estável** quer dizer:
  - o piso do heap de cada papel cresce no máximo 10%;
  - **e** o piso do RSS de cada papel cresce no máximo 15%. O RSS inclui memória que o V8 e o alocador seguram e devolvem devagar, então a folga é maior.
- **Fora do critério:** o Redis. As chaves de deduplicação vivem 1 h e o soak dura 1 h, então a memória do Redis sobe a hora inteira por desenho. O valor do fim é registrado e comparado com a conta de 1.000 posições/s × 3.600 s chaves.
- As 3 execuções precisam passar. Se uma passar e outra não, o resultado é "não conclusivo", com os números das três.

### Quebra no breakpoint

Definida no [ADR-019](../adr/ADR-019-load-testing-and-profiling.md#breakpoint). É o primeiro ponto da série de 15 s, confirmado pelo ponto seguinte, em que aparece qualquer um destes sinais:

- p99 da api acima de 150 ms;
- mais de 1% de respostas diferentes de 202;
- mais de 1% de iterações descartadas;
- fila crescendo acima de 10.000 entradas;
- menos de 95% da taxa oferecida aceita.

Cada ponto da série tem a taxa dos 30 s anteriores.

## Como ler os percentis

- **No cliente k6:** o resumo do k6 guarda todas as amostras, então p50, p95 e p99 são exatos. Na ponta a ponta, a resolução é de 1 ms, porque o `recordedAt` e o `Date.now()` são em milissegundos.
- **Na api e no gateway:** os percentis saem de histogramas, por interpolação linear dentro do bucket onde o percentil cai.
  - Abaixo do primeiro bucket (1 ms na ingestão, 5 ms na ponta a ponta), o número é uma reta entre zero e a fronteira, não uma medida. Por exemplo, o gateway mostra p50 de 2,7 ms onde o cliente mediu 1 ms.
  - Por isso, nos valores pequenos, o número do cliente é o que vale.
- **A fração abaixo da meta não tem esse problema.** Ela sai direto do contador do bucket de 50 ms, 150 ms e 1 s, que têm fronteira exata ([ADR-016](../adr/ADR-016-metrics-and-dashboard.md)).

## Ambiente

| Item | Valor |
| --- | --- |
| Máquina | Apple M4 Pro, 12 núcleos (8 de desempenho e 4 de eficiência), 24 GiB |
| Sistema | macOS 26.5.2 (25F84) |
| Containers | Docker 29.8.2 no OrbStack, VM com 12 CPUs e 11,7 GiB, kernel 7.2.12-orbstack |
| Node | v26.14.0, dentro do container |
| PostgreSQL | 18.7, com PostGIS 3.7.0 |
| Redis | 8.12.2, com AOF a cada segundo |
| k6 | v2.4.0 (go1.27.3, linux/arm64), num container da mesma VM |
| Código | o serviço (`src/`) é o do commit `e924dfd`: a Fase 4 não mudou o serviço. Os scripts de carga mudaram durante a bateria: a conferência do alvo do Prometheus entrou na rodada 3, e a correção dos patamares depois dela |
| Quando | bateria de 2026-12-12, das 16:33 às 22:15 UTC. O breakpoint r1 e o r2 foram refeitos em 2026-12-13, das 08:02 às 08:15 UTC |

- **Sem limite de CPU.** A api, o worker e o gateway rodaram sem limite de CPU no compose: o `docker inspect` mostra `NanoCpus` 0 e `CpuQuota` 0 nos três. Cada papel podia usar a VM inteira.
- **Outros containers.** Containers de outros projetos, sem relação com este, rodavam na mesma VM. A soma de CPU deles aparece nas tabelas de cada cenário: a mediana ficou entre 2% e 13% de um núcleo.
- **O k6 na mesma máquina.** Cada tabela traz também a CPU do container do k6.

## Resultado contra as metas

| Meta | Resultado (mediana de 3 execuções) | Passa? |
| --- | --- | --- |
| Vazão ≥ 2.000 posições/s | 2.000 aceitas/s com 10.000 veículos, sem iteração descartada nem recusa, nas 3 execuções | sim |
| Latência da ingestão, p95 < 50 ms e p99 < 150 ms | **Regime:** p95 de 1,36 ms e p99 de 2,34 ms no cliente; p99 de 2,25 ms na api. **Pico de volta do túnel:** p95 de 513 ms e p99 de 582 ms, mais cerca de 1,05 s só para abrir a conexão | **regime sim, pico não** |
| Ponta a ponta, p95 < 1 s | p95 de 9 ms e p99 de 14 ms no cliente, com 500 monitores | sim |
| ≥ 500 conexões WebSocket | 500 conexões, 100.000 mensagens/s, nenhum descarte, nenhum fechamento inesperado | sim |
| Event loop, p99 < 100 ms | pior p99 de 5 s: 15,0 ms na api em regime e 23,4 ms no gateway com 500 monitores. No pico de volta do túnel, a api chegou a 62,0, 86,2 e 61,9 ms nas três execuções. O valor é lido a cada 5 s, então uma parada mais curta pode ter escapado | sim |
| Nenhuma posição aceita perdida no restart do worker | 600.001, 600.000 e 599.998 aceitas, e as mesmas contagens em linhas no Postgres, com `SIGKILL` e `SIGTERM` no meio da carga | sim |
| Memória estável em 1 h | pela regra registrada antes: **não conclusivo**. A análise feita depois, com o old space do V8, não mostra crescimento | não conclusivo |

Em nenhuma das 18 execuções válidas uma posição aceita pela api deixou de chegar ao Postgres.

## ingest-steady

1.000, 5.000 e 10.000 veículos, uma posição a cada 5 s, 10 min em cada patamar. Os números são de cada patamar, sem os 30 s iniciais.

![Grafana durante o ingest-steady r3](assets/grafana-ingest-steady.png)

| Patamar (mediana de 3) | 1.000 veículos | 5.000 | 10.000 |
| --- | ---: | ---: | ---: |
| Aceitas por segundo (api) | 200 | 1.000 | 2.000 |
| Cliente k6: p50 (ms) | 0,55 | 0,44 | 0,56 |
| Cliente k6: p95 (ms) | 1,26 | 1,40 | 1,36 |
| Cliente k6: p99 (ms) | 1,86 | 2,24 | 2,34 |
| Cliente k6: máximo (ms) | 16,0 | 45,2 | 21,0 |
| api: p99 (ms) | 2,27 | 2,26 | 2,25 |
| api: fração abaixo de 50 ms | 100% | 100% | 100% |
| INSERT: p50 (ms) | 4,0 | 4,4 | 5,2 |
| INSERT: p99 (ms) | 10,0 | 16,7 | 22,4 |
| Lote médio do INSERT (posições) | 41 | 206 | 416 |
| Fila `history`: máximo | 43 | 213 | 429 |
| CPU da api (núcleos) | 0,07 | 0,12 | 0,15 |
| CPU do worker (núcleos) | 0,05 | 0,11 | 0,14 |
| Event loop da api: pior p99 de 5 s (ms) | 15,5 | 15,3 | 15,0 |
| CPU do container k6 (média) | 11% | 27% | 36% |

As três execuções no patamar de 10.000 veículos:

| 10.000 veículos | r1 | r2 | r3 |
| --- | ---: | ---: | ---: |
| Cliente k6: p95 / p99 (ms) | 1,36 / 2,34 | 1,36 / 2,72 | 1,35 / 2,31 |
| api: p99 (ms) | 2,25 | 2,32 | 2,23 |
| INSERT: p99 (ms) | 22,4 | 21,5 | 24,5 |
| CPU da api (núcleos) | 0,15 | 0,18 | 0,15 |

**Reconciliação:** 1.920.003, 1.920.004 e 1.920.001 posições, iguais no k6, no contador da api e no Postgres. Nenhuma perdida e nenhuma recusada.

**A duplicata do r3.** O r3 saiu com o código 99 porque o k6 contou 1 duplicata. A causa estava no gerador, não no serviço:

- cada patamar é um cenário separado do k6, e o índice de iteração (`exec.scenario.iterationInTest`) recomeça em 0;
- a última iteração de um patamar e a primeira do seguinte usavam o mesmo veículo 0 quase no mesmo instante;
- quando as duas caíram no mesmo milissegundo, a chave de deduplicação foi a mesma, e o serviço respondeu certo: 1 duplicata.

**Correção:** cada patamar agora começa no primeiro veículo que o anterior nunca usou (`load/lib/stage-index.js`, com teste). As três execuções medidas rodaram com o script antigo. A correção foi conferida só numa execução curta, de 1 min por patamar.

## ingest-spike: meta não atingida

5.000 veículos mandam, ao mesmo tempo, um lote de 60 posições cada: 300.000 posições de uma vez.

| Execução | r1 | r2 | r3 | Mediana |
| --- | ---: | ---: | ---: | ---: |
| Posições aceitas (k6 = api = Postgres) | 293.940 | 295.500 | 300.000 | 295.500 |
| Requisições que falharam (conexão resetada) | 101 | 75 | 0 | 75 |
| Duração (`http_req_duration`): p50 (ms) | 209 | 269 | 172 | 209 |
| Duração: p95 (ms) | 513 | 526 | 349 | 513 |
| Duração: p99 (ms) | 582 | 606 | 398 | 582 |
| Espera da resposta (`http_req_waiting`): p95 (ms) | 496 | 526 | 346 | 496 |
| Abertura da conexão (`http_req_connecting`): p95 (ms) | 1.047 | 1.055 | 1.057 | 1.055 |
| Abertura da conexão: p99 (ms) | 1.063 | 2.056 | 1.064 | 1.064 |
| Do primeiro ao último envio (s) | 1,92 | 2,51 | 1,94 | 1,94 |
| Maior fila `history`, lida a cada 100 ms | 200.940 | 188.580 | 182.640 | 188.580 |
| Do início até a fila vazia (s) | 5,0 | 5,1 | 6,0 | 5,1 |

Nenhuma posição aceita se perdeu: o que a api aceitou está no Postgres. As posições que faltam para 300.000 são as das requisições que falharam, 60 em cada uma.

### O que mede o quê

O `http_req_duration` do k6, que é o número do limite, **não inclui** a abertura da conexão. Um aparelho voltando do túnel espera as duas coisas. Na mediana, isso dá cerca de 1,05 s para conectar mais 0,5 s de resposta no p95. São dois problemas com causas diferentes:

1. **Conexões resetadas e espera de 1 s para conectar: fila de conexões cheia.**
   - As 5.000 conexões chegam juntas, e a fila de conexões aceitas tem 511 lugares. É o padrão do Node, e `src/main.ts` não passa outro valor. Dentro do container, o `somaxconn` é 4096, então o limite efetivo é o do Node.
   - Numa execução de diagnóstico com o mesmo cenário, o `ListenOverflows` da api subiu 4.647 num só pico ([`raw/diag/`](raw/diag/listen-queue-counters.txt)).
   - As 176 falhas do r1 e do r2 são todas `connection reset by peer` no log do k6.
   - O SYN descartado é reenviado 1 s depois, e de novo 2 s depois. Isso bate com o p95 de cerca de 1,05 s e com o p99 de 2,06 s do r2.
   - As falhas variam entre execuções (101, 75 e 0), o que combina com uma corrida na fila de conexões.
2. **Resposta de 350 a 530 ms no p95: 5.000 lotes na fila de um só event loop.**
   - Cada requisição valida 60 posições e faz as idas ao Redis. As 5.000 entram quase juntas e são atendidas uma depois da outra pelo único processo da api.
   - Aumentar a fila de conexões resolveria o item 1, mas não este. Pode até piorá-lo, porque mais requisições ficariam esperando juntas.

### O que mudaria (nada disso foi feito nem medido)

- **Fila de conexões maior.** Passar o `backlog` no `listen` e subir o `somaxconn` do container. Isso tira os resets e a espera de 1 s para conectar. É uma mudança de código e de configuração, e precisa de uma execução de antes e depois.
- **Mais instâncias da api** (E03, Fase 5). Dividem a fila de requisições entre processos.
- **Espalhar a chegada no cliente.** O aparelho espera um tempo aleatório antes de reenviar o que acumulou. Isso muda o contrato do aparelho, não o serviço.

Uma conta, não uma medida, mostra por que o terceiro item pesa mais:

- para o p95 ficar abaixo de 50 ms com as 5.000 requisições chegando juntas, a api precisaria terminar 4.750 delas em 50 ms, ou seja, 95.000 requisições de 60 posições por segundo;
- na medida, as 5.000 terminaram em cerca de 1,9 s, perto de 2.600 por segundo. Essa taxa inclui a espera das conexões, então subestima o que a api processa.
- Mesmo assim, a distância é grande demais para fechar só com mais instâncias numa máquina.

### Por que não há números do servidor nem print do Grafana neste cenário

- O envio dura cerca de 2 s. O Prometheus lê a cada 5 s, e as taxas usam janelas de 30 s, então os agregados do servidor ficam sem sentido.
- No r3, por exemplo, o painel mostra a fila com 12.500 entradas, quando a leitura direta a cada 100 ms viu 182.640.
- Valem o resumo do k6, a reconciliação e a fila lida pelo runner. Os agregados do servidor ficam só no JSON de cada execução.

## ws-fanout

500 monitores, 50 por frota, enquanto 10.000 veículos mandam 2.000 posições/s. Os números são dos 10 min depois da entrada dos monitores.

![Grafana durante o ws-fanout r3](assets/grafana-ws-fanout.png)

| Execução | r1 | r2 | r3 | Mediana |
| --- | ---: | ---: | ---: | ---: |
| Ponta a ponta no cliente: p50 (ms) | 1 | 2 | 1 | 1 |
| Ponta a ponta no cliente: p95 (ms) | 9 | 9 | 9 | 9 |
| Ponta a ponta no cliente: p99 (ms) | 33 | 14 | 14 | 14 |
| Ponta a ponta no gateway: p95 / p99 (ms) | 8,2 / 35,9 | 7,5 / 18,1 | 7,2 / 17,0 | 7,5 / 18,1 |
| Conexões | 500 | 500 | 500 | 500 |
| Mensagens enviadas por segundo | 99.932 | 100.000 | 100.000 | 100.000 |
| Bytes enviados por segundo (MB/s) | 16,41 | 16,42 | 16,42 | 16,42 |
| Mensagens descartadas (qualquer motivo) | 0 | 0 | 0 | 0 |
| Fechamentos inesperados | 0 | 0 | 0 | 0 |
| Posições recebidas pelos monitores | 62.963.932 | 63.004.375 | 63.004.989 | 63.004.375 |
| CPU do gateway (núcleos) | 0,72 | 0,74 | 0,73 | 0,73 |
| Event loop do gateway: pior p99 de 5 s (ms) | 69,9 | 23,4 | 22,5 | 23,4 |
| Iterações descartadas pelo k6 | 820 | 0 | 0 | 0 |
| CPU do container k6 (média) | 238% | 236% | 242% | 238% |
| CPU dos outros containers (média) | 13% | 7% | 7% | 7% |

**Reconciliação:** 1.319.176, 1.320.001 e 1.319.998 posições, iguais no k6, na api e no Postgres.

**O r1.** O k6 descartou 820 iterações entre 17:14:15 e 17:14:44 UTC:

- nesse intervalo, o event loop subiu nos três papéis ao mesmo tempo: api 53,5 ms, worker 22 ms, gateway 69,9 ms;
- o Redis registrou um comando parado 103 ms fora da CPU ("off-CPU (starvation)");
- os outros containers da VM somaram 13% de CPU nessa execução, contra 7% no r2 e no r3.

Isso é consistente com uma parada da VM inteira, e não de um papel só. Não foi confirmado. O r2 e o r3 não tiveram nada parecido.

O gerador gasta mais CPU que o serviço: com 100.000 mensagens/s, o k6 usa cerca de 2,4 núcleos e o gateway 0,73.

## Soak (1 h)

5.000 veículos (1.000 posições/s) e 100 monitores que reconectam a cada cerca de 2 min, por 1 h. Os primeiros 15 min são aquecimento.

![Grafana durante o soak r3](assets/grafana-soak.png)

| Execução | r1 | r2 | r3 | Mediana |
| --- | ---: | ---: | ---: | ---: |
| Posições aceitas (k6 = api = Postgres) | 3.600.001 | 3.599.930 | 3.600.001 | 3.600.001 |
| Iterações descartadas pelo k6 | 0 | 71 | 0 | 0 |
| Ingestão no cliente, teste inteiro: p95 / p99 (ms) | 1,02 / 1,93 | 1,03 / 1,80 | 1,04 / 1,82 | 1,03 / 1,82 |
| Ponta a ponta no cliente: p95 / p99 (ms) | 2 / 3 | 2 / 3 | 2 / 3 | 2 / 3 |
| Posições recebidas pelos monitores | 35.988.452 | 35.987.712 | 35.988.465 | 35.988.452 |
| Fechamentos inesperados | 0 | 0 | 0 | 0 |
| Redis no fim (MiB) | 326 | 326 | 326 | 326 |

O Redis no fim bate com a conta das chaves de deduplicação: 3,6 milhões de chaves de cerca de 93 bytes ([capacity.md](../capacity.md#4-redis)).

### Memória pela regra registrada antes

Piso de 5 min nos minutos 15 a 20 contra o piso nos minutos 55 a 60. Passa com até 10% no heap e 15% no RSS.

| Crescimento do piso | r1 | r2 | r3 |
| --- | ---: | ---: | ---: |
| Heap da api | **+11,9%** | +6,0% | −1,4% |
| Heap do worker | −6,9% | −3,7% | −6,6% |
| Heap do gateway | +5,8% | **+10,8%** | −9,2% |
| RSS da api | −6,6% | +0,5% | +0,1% |
| RSS do worker | +1,2% | +1,0% | +0,9% |
| RSS do gateway | +1,4% | +1,1% | +0,6% |

O r1 e o r2 passam do limite no heap, e o r3 não. Pela regra, o resultado é **não conclusivo**.

### Análise feita depois de ver os números

Esta análise não fazia parte do critério. Ela foi escolhida depois de ver os números acima, e por isso não muda o resultado.

- **Reta sobre o heap usado.** Ajustando uma reta sobre os 9 pisos de 5 min de cada execução, o heap da api subiu nas três (+12,5, +4,8 e +10,5 %/h). Só que o worker e o gateway, que fazem outro trabalho, variaram de −19,6 a +12,1 %/h na mesma medida. A inclinação da api cabe dentro desse ruído, e com 1 h essa métrica não separa vazamento de ruído.
- **Old space do V8** (`nodejs_heap_space_size_used_bytes{space="old"}`). É onde ficam os objetos que sobrevivem às coletas, e onde um vazamento se acumularia. O ruído é bem menor:

  | Old space: piso dos minutos 15–20 → 55–60 | r1 | r2 | r3 |
  | --- | --- | --- | --- |
  | api | 22,4 → 22,4 MiB (+0,2%) | 22,3 → 22,5 MiB (+0,6%) | 22,7 → 22,7 MiB (+0,2%) |
  | worker | 21,7 → 22,0 MiB (+1,4%) | 21,9 → 21,8 MiB (−0,4%) | 21,8 → 21,9 MiB (+0,4%) |
  | gateway | 24,5 → 24,7 MiB (+1,1%) | 24,6 → 24,5 MiB (−0,5%) | 24,4 → 24,5 MiB (+0,1%) |

  A maior inclinação foi de +3,0 %/h (api, r1).
- **Leitura provável, não confirmada.** O que oscila no heap usado é a geração nova, que depende de onde a coleta caiu dentro da janela, e não memória retida. Para fechar a questão, falta um soak mais longo, de 4 h, com dois heap snapshots da api.

### As 71 iterações descartadas no r2

- O contador do k6 aparece pela primeira vez no envio das 19:44:47 UTC, já com 47. No envio seguinte, das 19:44:52, chega a 71, e não muda mais até o fim do teste. Os descartes cabem em cerca de 10 s, terminando às 19:44:52.
- Nesse intervalo, o event loop dos três papéis ficou em 14 a 15 ms, e a maior requisição de ingestão do teste inteiro levou 40,7 ms.
- A CPU dos outros containers variou de 7% a 29% em volta desse horário, com valores iguais em momentos sem descarte.

A causa não foi encontrada. O serviço não mostra lentidão no intervalo, o que aponta para o gerador, sem confirmação. A reconciliação fechou (3.599.930 nos três lados).

## Restart do worker

Um `ingest-steady` com 10.000 veículos por 5 min. O worker morre por `SIGKILL` aos 120 s e volta 5 s depois, e leva um restart normal (`SIGTERM`) aos 200 s.

| Execução | chaos-r1 | chaos-r2 | chaos-r3 |
| --- | ---: | ---: | ---: |
| Posições aceitas no k6 | 600.001 | 600.000 | 599.998 |
| Aceitas na api | 600.001 | 600.000 | 599.998 |
| Linhas no Postgres | 600.001 | 600.000 | 599.998 |
| Perdidas | 0 | 0 | 0 |
| Worker de pé de novo depois do `SIGKILL`, com a espera de 5 s (s) | 5,8 | 5,6 | 5,5 |
| Worker de pé de novo depois do `SIGTERM` (s) | 0,9 | 0,8 | 0,8 |
| Maior fila `history` | 7.289 | 7.595 | 3.818 |
| Ingestão no cliente: p99 (ms) | 2,74 | 2,65 | 2,86 |

A ingestão não percebe a queda do worker: a api continua respondendo 202 em 2 a 3 ms no p99, e a fila absorve os segundos sem worker. As entradas entregues ao worker morto e não confirmadas são retomadas pelo worker novo ([ADR-002](../adr/ADR-002-redis-streams-queue.md)).

## Breakpoint

Rampa de 5.000 a 50.000 requisições/s em 15 min, uma posição por requisição, até quebrar. Estas são as três execuções válidas:

- r3, da bateria de 2026-12-12;
- r1 e r2, refeitas em sequência na manhã de 2026-12-13, com o runner já checando o alvo do Prometheus. Ao contrário do r3, elas não ficaram intercaladas com outros cenários.

![Grafana durante o breakpoint r1](assets/grafana-breakpoint.png)

| Execução | r1 | r2 | r3 |
| --- | ---: | ---: | ---: |
| Último ponto saudável: oferecidas (req/s) | 19.951 | 19.915 | 19.200 |
| Último ponto saudável: p99 da api (ms) | 49,4 | 41,9 | 43,5 |
| Quebra: oferecidas (req/s) | 20.701 | 20.665 | 19.950 |
| Quebra: aceitas (req/s) | 19.833 | 18.907 | 19.662 |
| Sinal na quebra | k6 descartou > 1% | k6 descartou > 1%; aceitas < 95% | k6 descartou > 1% |
| Sinal no ponto seguinte, 15 s depois | p99 de 157 ms; aceitas 17.254 de 21.451 | aceitas 17.807 de 21.415 | aceitas 18.510 de 20.700 |
| Maior taxa aceita (30 s) | 19.833 | 19.812 | 19.662 |
| Na quebra: CPU da api (núcleos) | 0,90 | 0,91 | 0,92 |
| Na quebra: event loop da api, p99 (ms) | 61,3 | 77,8 | 26,9 |
| Na quebra: p99 da api (ms) | 92,4 | 110,8 | 49,0 |
| Na quebra: CPU do worker (núcleos) | 0,32 | 0,32 | 0,32 |
| Na quebra: INSERT p99 (ms) | 28,8 | 47,1 | 48,0 |
| Na quebra: fila `history` | 196 | 287 | 305 |
| Na quebra: VUs do k6 em uso | 20 | 76 | 78 |
| CPU do container k6: média / máximo | 245% / 493% | 228% / 478% | 210% / 471% |
| Por que o guarda parou | > 1% acima de 150 ms por 15 s | aceitas 16.203/s, abaixo de 90% da rampa | aceitas 17.622/s, abaixo de 90% da rampa |

**Onde quebra.** Entre 19.950 e 20.700 requisições/s oferecidas. A maior taxa aceita ficou entre 19.662 e 19.833 por segundo, cerca de 10 vezes a meta de 2.000.

**Quem disparou primeiro.** Nas três execuções, o primeiro sinal foi o descarte de iterações no k6, que é medido no gerador e não no serviço. Três coisas mostram que a causa foi o serviço:

- **Margem dos VUs.** O k6 tinha 600 VUs prontos, e a 20.000 req/s isso cobre 30 ms de espera. Na quebra, só 20 a 78 estavam em uso na média. Os descartes vêm das paradas da api acima de cerca de 30 ms, que ocupam todos os VUs de uma vez.
- **A api estava no teto.** Event loop da api entre 27 e 78 ms no p99, contra cerca de 15 ms em regime, e CPU da api em 0,9 núcleo. É o teto de um processo Node, com uma thread de JavaScript, numa VM de 12 CPUs sem limite.
- **Critério do próprio serviço.** Um sinal do lado do serviço (aceitas abaixo de 95% da taxa oferecida, ou p99 acima de 150 ms) aparece no mesmo ponto no r2 e no ponto seguinte no r1 e no r3, entre 20.665 e 21.451 req/s oferecidas.

O ponto exato depende do número de VUs prontos (`PREALLOCATED_VUS`). Com mais VUs, o k6 aguentaria paradas mais longas antes de descartar.

**O que não era o gargalo:**

- **o worker:** 0,32 núcleo, fila abaixo de 310 entradas e INSERT p99 abaixo de 50 ms;
- **o Postgres e o Redis**, pelo mesmo motivo: o worker gravava a taxa aceita sem acumular fila;
- **o k6:** usou em média de 2,1 a 2,5 dos 12 núcleos, com pico perto de 5.

**Depois da quebra.** Nos pontos seguintes, a taxa aceita caiu para 13.750 a 18.510 por segundo. Parte disso é o próprio k6: ele subiu até 3.000 VUs, que abrem conexões novas numa fila de conexões já cheia.

- A requisição mais lenta no cliente levou de 17,8 a 26,9 s.
- O `ListenOverflows` da api estava em 4.884 logo depois do r2, lido antes de qualquer restart ([`raw/diag/`](raw/diag/listen-queue-counters.txt)). O r2 foi a única carga desde o último restart da api, então a fila de conexões transbordou também aqui, não só no spike.

**Reconciliação.** O que a api aceitou está todo no Postgres: 4.551.306, 4.671.346 e 4.556.292 linhas.

- O k6 contou de 2.007 a 2.364 a menos, porque o guarda interrompeu o teste com requisições em andamento: a api aceitou, e o k6 não chegou a ver a resposta.
- No r3, 15 requisições falharam sem resposta 202. Elas não foram investigadas uma a uma.

**Por quê.** O gargalo é o processo único da api. O [perfil](profiling.md) mostra para onde vai a CPU: 41,8% das amostras da api são escrita no socket do Redis pelo ioredis, e 24,3% são o fastify escrevendo a resposta, uma chamada de sistema por mensagem. O que mudaria está lá, e mais instâncias da api são o E03, da Fase 5. Nada disso foi medido nesta fase.

## Execuções descartadas

Ficam em [`raw/invalidated/`](raw/invalidated/), fora das medianas. As leituras feitas para diagnóstico estão em [`raw/diag/`](raw/diag/README.md).

- **breakpoint r1 da bateria** (2026-12-12, 17:15 UTC). Uma parada aos 5.000 descartes acumulados encerrou o teste a 18.453 req/s, com o serviço ainda aceitando 99% da taxa e p99 de 19,4 ms. O critério de parada foi corrigido ([ADR-019](../adr/ADR-019-load-testing-and-profiling.md#breakpoint)).
- **breakpoint r2 da bateria** (2026-12-12, 19:08 UTC).
  - Das 19:08:45 às 19:15:15, o alvo `worker:3000` do Prometheus respondeu com as métricas da api (`role="api"`).
  - A api entrou duas vezes nas somas, e o JSON registrou 38.256 aceitas/s onde o real era cerca de 19.000. As séries do worker ficaram vazias.
  - A causa não foi encontrada.
  - Desde então, o runner confere o alvo depois de cada reset e procura essa troca na janela de cada execução ([ADR-019](../adr/ADR-019-load-testing-and-profiling.md#conferência-do-alvo-raspado)). As 8 execuções medidas feitas com essa conferência, e 2 de diagnóstico, saíram limpas. Para as execuções anteriores a ela, uma varredura do Prometheus desde a subida achou troca só nessa janela.

## Limites destes números

- **Gerador e serviço na mesma máquina.** Cada tabela traz a CPU do k6 e dos outros containers para isso ser levado em conta.
- **Uma VM de desenvolvimento.** Com containers de outros projetos ao lado. A parada do ws-fanout r1 mostra o efeito disso.
- **Execuções em sequência.** As três execuções de cada cenário são intercaladas em rodadas, exceto o breakpoint r1 e o r2, refeitos em sequência.
- **Pico de volta do túnel.** O servidor não tem resolução para ver um evento de 2 s. Ali valem só o cliente, a reconciliação e a fila lida a cada 100 ms.
- **Event loop.** O número nunca fica abaixo de cerca de 15 ms, pela resolução do monitor ([ADR-019](../adr/ADR-019-load-testing-and-profiling.md#event-loop-o-que-o-número-quer-dizer)).
