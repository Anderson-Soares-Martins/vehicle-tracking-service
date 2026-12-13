# E03: uma instância × duas, na api e no gateway

- **Status:** concluído. Hipótese e regras registradas em 2026-12-13, antes da primeira execução medida. Duas réplicas da api subiram o teto em 21%, sem gargalo identificado depois disso, e dois gateways dividiram a CPU sem custo a mais ([Conclusão](#conclusão)).
- **Variável:** o número de réplicas de um papel. Dois experimentos separados, um para a api e outro para o gateway. Em cada um, só esse número muda.

## Por que dá para escalar sem mudar código

A api e o gateway não guardam estado entre requisições ([ADR-005](../adr/ADR-005-single-codebase-roles.md)):

- a api confere o token no Redis e põe a posição na fila do Redis;
- o gateway recebe as posições pelo pub/sub do Redis.

Então uma segunda réplica é só mais um processo, e o compose sobe as réplicas com `scale`. O que este experimento mede é se o ganho aparece neste host, e onde ele para.

## E03a: réplicas da api

### Hipótese

Na Fase 4, a api quebrou perto de 20.000 req/s, com 0,9 núcleo, porque um processo Node usa um núcleo ([load-tests.md](load-tests.md#breakpoint)). Ali, o k6 chegou a gastar 4,9 núcleos e o Redis 1,4 núcleo. Com duas réplicas, espero que:

1. **O teto suba, mas não dobre:** a quebra fique entre 1,3 e 1,7 vez a de uma réplica. No breakpoint da Fase 4, o k6 gastou de 190 a 250 µs de CPU por requisição (2,5 núcleos em média para 13.100 req/s, e 4,9 núcleos no pico, perto de 20.000 req/s). Com 30.000 req/s, isso dá de 6 a 7,5 núcleos só para o gerador de carga, e o host tem 12. Antes de a segunda réplica saturar, o host satura.
2. **A CPU somada das réplicas, na mesma vazão, fique a menos de 15% da réplica única.** O trabalho por requisição é o mesmo. Cada processo a mais só soma o próprio custo fixo (event loop, coleta de lixo, métricas).
3. **As duas réplicas recebam a carga dividida ao meio**, com diferença menor que 10%. O k6 escolhe um IP ao acaso a cada conexão nova, e há centenas de conexões.

### Setup

- **Ambiente:** o da Fase 4 ([load-tests.md](load-tests.md#ambiente)). Hardware e versões ficam em cada JSON.
- **Braços:** `api1`, uma réplica, como na Fase 4; e `api2`, duas réplicas. O gateway e o worker ficam com uma réplica.
- **Como o runner sobe as réplicas** (`npm run load -- breakpoint --replicas api=2`, em [`scripts/load-run.mjs`](../../scripts/load-run.mjs)):
  - escreve um compose extra com `scale: 2` e `ports: !reset []`, porque duas réplicas não podem publicar a mesma porta no host ([`scripts/lib/replicas.mjs`](../../scripts/lib/replicas.mjs));
  - lê as métricas de cada réplica por dentro do container (`docker compose exec --index N`) e soma;
  - passa ao k6 o endereço de cada réplica (`API_METRICS_URLS`). A guarda do breakpoint precisa somar as aceitas das duas, senão ela veria metade e abortaria cedo ([`load/breakpoint.js`](../../load/breakpoint.js)).
- **Prometheus:** passou a achar os alvos pelo DNS do compose (`dns_sd_configs`), um alvo por réplica, com o rótulo `service` ([`observability/prometheus.yml`](../../observability/prometheus.yml)). A checagem de alvos depois de recriar os containers espera um alvo por réplica ([`scripts/lib/scrape-targets.mjs`](../../scripts/lib/scrape-targets.mjs)). As consultas da Fase 4 somam por `role`, então seguem valendo com uma ou duas réplicas.

### Método

- `npm run load -- breakpoint --replicas api=<1|2> --env START_RATE=8000 --env END_RATE=40000 --env RAMP_MINUTES=8 --results-dir docs/experiments/raw/E03 --label api<1|2>-r<n>`. É a mesma rampa do E07, com o mesmo critério de quebra da Fase 4 ([load-tests.md](load-tests.md#quebra-no-breakpoint)).
- **Medidas:**
  - oferecidas e aceitas por segundo na quebra e no último ponto saudável;
  - CPU da api somada, por réplica, e a do Redis e a do k6;
  - aceitas por réplica, na janela da rampa;
  - p95 e p99 da ingestão.
- **Medida do item 2:** CPU da api somada por 1.000 aceitas, do início da rampa até o último ponto saudável do braço `api1` (a mediana das 3 execuções), nos dois braços. Assim, as duas medidas cobrem as mesmas vazões. Ela vem das séries de 15 s que o runner já grava.
- **Ordem:** `api1`, `api2`; depois `api2`, `api1`; depois `api1`, `api2` ([`scripts/experiments/e03-instances.sh`](../../scripts/experiments/e03-instances.sh)).

### Regra de validade

A da Fase 4 para o breakpoint, mais:

- o Prometheus viu um alvo por réplica, todos com processo novo;
- no braço `api2`, o k6 recebeu os dois endereços (`api.replicaAddresses` no JSON).

A divisão entre as réplicas é resultado, e não invalida a execução.

### Como ler a quebra

O runner grava a CPU somada de todos os containers do host nas amostras do `docker stats` a até 15 s da quebra (`breakingPoint.containerCpuNearBreak`), separando o k6 e o projeto. Se a soma de todos passar de 10,5 núcleos (dos 12), o limite é o host, e não a api. A tabela diz qual foi o caso em cada execução.

Uma execução pode não quebrar até o fim da rampa, 40.000 req/s. Num teste rápido de 1 min, antes da bateria, o braço `api2` não quebrou. Nesse caso:

- a quebra dela conta como acima de 40.000 req/s, e na mediana ela fica acima de todas as que quebraram;
- se a mediana do `api2` não quebrar, a razão entre os braços vira um limite inferior: pelo menos 40.000 ÷ a quebra do `api1`;
- não há leitura de CPU na quebra, nem de saturação do host. O item 1 da hipótese fica decidido só pelo limite inferior.

## E03b: réplicas do gateway

### Hipótese

Na Fase 4, o gateway gastou 0,73 núcleo para entregar 100.000 mensagens/s a 500 mapas, com p95 de 9 ms ([load-tests.md](load-tests.md#ws-fanout)). Com duas réplicas, cada uma com 250 mapas e todas as 10 frotas, espero que:

1. **A CPU somada dos gateways suba, mas menos de 50%.** Cada réplica assina as 10 frotas e decodifica as 2.000 posições/s do Redis, então essa parte dobra. A entrega, que é a maior parte, se divide.
2. **Cada réplica gaste menos de 65% da CPU da réplica única.** É o que deixa espaço para mais mapas por máquina.
3. **A CPU do Redis suba menos de 20%.** Cada mensagem do pub/sub vai a duas conexões em vez de uma.
4. **A latência até o cliente fique abaixo de 50 ms de p95 nos dois braços.**

### Setup

- **Ambiente e carga de fundo:** os do E01. São 10.000 veículos, 2.000 posições/s e 500 monitores WebSocket, 50 por frota, cada um com token só da própria frota.
- **Braços:** `gw1`, um gateway; e `gw2`, dois gateways. A api e o worker ficam com uma réplica.
- **Como os monitores se dividem** (`npm run stream -- --client ws --gateways 2`, em [`scripts/stream-run.mjs`](../../scripts/stream-run.mjs)):
  - o cliente resolve o nome `gateway` no DNS do compose e divide os monitores em rodadas de 10, uma de cada frota ([`load/stream-monitors.js`](../../load/stream-monitors.js));
  - cada réplica fica com 250 monitores e todas as frotas, como faria um balanceador por conexão;
  - um balanceador que mandasse cada frota para um gateway só seria outro experimento, e esconderia o custo de cada réplica decodificar todas as frotas.
- O runner soma a CPU (cgroup) e os bytes de rede das réplicas, e guarda cada uma separada.

### Método

- `npm run stream -- --client ws --gateways <1|2> --results-dir docs/experiments/raw/E03/gateway --label gw<1|2>-r<n>`, com a mesma janela do E01: 20 s para conectar, 30 s de aquecimento e 120 s de medida.
- **Medidas:**
  - CPU dos gateways, somada e por réplica;
  - CPU do Redis;
  - latência até o cliente (p50, p95 e p99);
  - mensagens entregues e descartadas.
- **Ordem:** `gw1`, `gw2`; depois `gw2`, `gw1`; depois `gw1`, `gw2`.

### Regra de validade

A do E01, mais:

- cada réplica com exatamente 250 conexões no começo da janela (no fim, o cliente já está fechando as conexões);
- as duas réplicas com as variáveis do braço.

## Mudança registrada antes da bateria

> **Nota de 2026-12-13, 19:20 UTC, antes da primeira execução medida.** O E03b roda antes do E03a, em blocos separados (`E03_BLOCK=gateway`, depois `E03_BLOCK=api`, no mesmo script). Os breakpoints do [E07](E07-frameworks.md), que rodaram logo antes com a mesma rampa do E03a, tiveram dispersão de 29% a 41% na quebra. Na Fase 4, com uma rampa mais lenta (de 5.000 a 50.000 req/s em 15 min), foi perto de 4%. O E03b usa a carga do E01, que saiu estável hoje. A ordem dentro de cada bloco, as medidas e as regras não mudam.

## Regra de decisão

- **A api e o gateway seguem sem estado, e escalar é subir réplicas.** Este experimento não muda código. Ele decide o que o ADR-005 diz sobre o ganho e o limite.
- **Se a segunda réplica da api não subir o teto em pelo menos 30%** e o host não estiver saturado (soma abaixo de 10,5 núcleos), há um gargalo compartilhado. O mais provável é o Redis, e isso vira uma pendência registrada no ADR-002.
- **Se a CPU somada dos gateways subir mais de 50%**, o custo de cada réplica decodificar todas as frotas pesa. O ADR-004 passa a dizer que mais gateways compram conexões, e não CPU, e aponta a saída: dividir as frotas entre gateways no balanceador.

## Resultados

Tabelas geradas por [`scripts/experiments/e03-report.mjs`](../../scripts/experiments/e03-report.mjs) a partir dos JSONs em [`raw/E03/`](raw/E03/). O E03b rodou das 20:02 às 20:22 UTC, e o E03a das 20:44 às 21:14 UTC de 2026-12-13. As 12 execuções são válidas.

### E03a: breakpoint com uma e duas réplicas da api

| Execução | Último ponto saudável (req/s) | Quebra, oferecidas (req/s) | Quebra, aceitas (req/s) | CPU api somada na quebra | CPU k6 na quebra | CPU de todos os containers na quebra | Host saturado | Maior fatia de uma réplica | Motivo da quebra | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| api1-r1 | 16.894 | 17.894 | 17.284 | 0,91 | 3,56 | 6,32 | não | 1 | k6 dropped 624.5 iterations/s > 1% of offered | sim |
| api1-r2 | 19.927 | 20.927 | 19.747 | 0,92 | 4,09 | 6,38 | não | 1 | k6 dropped 211.8 iterations/s > 1% of offered; accepted 19747/s < 95% of offered 20927/s | sim |
| api1-r3 | 17.937 | 18.937 | 18.514 | 0,8 | 3,24 | 6 | não | 1 | k6 dropped 265.9 iterations/s > 1% of offered | sim |
| **api1, mediana de 3** | **17.937** | **18.937** | **18.514** | **0,91** | **3,56** | **6,32** | **—** | **1** | **—** | |
| api1, dispersão | 16,9% | 16% | 13,3% | 13,2% | 23,9% | 6% | — | 0% | — | |
| api2-r1 | 21.903 | 22.903 | 22.153 | 1,4 | 4,74 | 8,59 | não | 0,5 | k6 dropped 550.6 iterations/s > 1% of offered | sim |
| api2-r2 | 24.903 | 25.903 | 24.960 | 1,45 | 5,51 | 9,53 | não | 0,518 | k6 dropped 829.3 iterations/s > 1% of offered | sim |
| api2-r3 | 21.888 | 22.888 | 22.181 | 1,35 | 4,77 | 8,33 | não | 0,502 | k6 dropped 630 iterations/s > 1% of offered | sim |
| **api2, mediana de 3** | **21.903** | **22.903** | **22.181** | **1,4** | **4,77** | **8,59** | **—** | **0,502** | **—** | |
| api2, dispersão | 13,8% | 13,2% | 12,7% | 7,1% | 16,1% | 14% | — | 3,5% | — | |

- api2 ÷ api1, quebra: 1,209; último ponto saudável: 1,221.
- api1, CPU da api somada por aceita até 17.937 req/s: 56,2, 47,4, 45,1 µs (mediana 47,4 µs).
- api2, CPU da api somada por aceita até 17.937 req/s: 61,2, 54,3, 59,6 µs (mediana 59,6 µs).

### E03b: 500 mapas com um e dois gateways

| Execução | CPU gateways somada | CPU da réplica mais ocupada | CPU Redis | Mensagens/s | Descartadas/s | p50 (ms) | p95 (ms) | p99 (ms) | Conexões por réplica | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| gw1-r1 | 0,876 | 0,876 | 0,177 | 99.909 | 0 | 3 | 92 | 200 | {"1":500} | sim |
| gw1-r2 | 0,885 | 0,885 | 0,169 | 99.962 | 0 | 2 | 8 | 16 | {"1":500} | sim |
| gw1-r3 | 0,875 | 0,875 | 0,168 | 99.938 | 0 | 3 | 13 | 44 | {"1":500} | sim |
| **gw1, mediana de 3** | **0,876** | **0,876** | **0,169** | **99.938** | **0** | **3** | **13** | **44** | **—** | |
| gw1, dispersão | 1,1% | 1,1% | 5,5% | 0,1% | — | 33,3% | 646,2% | 418,2% | — | |
| gw2-r1 | 0,85 | 0,427 | 0,162 | 99.806 | 0 | 1 | 3 | 6 | {"1":250,"2":250} | sim |
| gw2-r2 | 0,835 | 0,419 | 0,17 | 99.755 | 0 | 1 | 3 | 6 | {"1":250,"2":250} | sim |
| gw2-r3 | 0,94 | 0,481 | 0,176 | 99.756 | 0 | 2 | 4 | 9 | {"1":250,"2":250} | sim |
| **gw2, mediana de 3** | **0,85** | **0,427** | **0,17** | **99.756** | **0** | **1** | **3** | **6** | **—** | |
| gw2, dispersão | 12,4% | 14,6% | 8,2% | 0,1% | — | 100% | 33,3% | 50% | — | |

- gw2 ÷ gw1: CPU somada 0,97; réplica mais ocupada 0,488; Redis 1,011.

![E03a: vazão da api com uma e duas réplicas](assets/E03-api-breakpoint.svg)

![E03b: CPU com um e dois gateways](assets/E03-gateway-cpu.svg)

### Como ler

- **"Maior fatia de uma réplica"** é a parte das aceitas que foi para a réplica mais ocupada, na janela da rampa. Com uma réplica, é 1.
- **A CPU por aceita do E03a** cobre só a rampa até 17.937 req/s, o último ponto saudável mediano do `api1`. Assim, os dois braços são medidos nas mesmas vazões.
- **"Conexões por réplica"** é o número de mapas em cada gateway no começo da janela.

### E03a: a segunda réplica sobe o teto em 21%

- **Quebra:** 18.937 req/s com uma réplica e 22.903 com duas, na mediana. A razão é 1,209, e a do último ponto saudável, 1,221. A dispersão ficou entre 13% e 16% nos dois braços, abaixo da diferença.
- **Pela média, a api tinha folga com duas réplicas; pelos picos, não dá para afirmar.** No ponto da quebra, que é a média de 15 s do Prometheus, elas somavam de 1,35 a 1,45 núcleo, de 0,67 a 0,73 por réplica. Com uma réplica, a api quebrou com 0,80 a 0,92 núcleo, perto do teto de uma thread. Nos picos do `docker stats`, amostrados a cada 15 s na execução inteira, cada uma das duas réplicas chegou de 0,90 a 1,05 núcleo, e a réplica única de 1,19 a 1,21.
- **Em todas as 6, o primeiro sinal foi o k6 descartando mais de 1%.** Na quebra, o p99 da ingestão estava abaixo de 50 ms nas três de duas réplicas, e o k6 tinha de 128 a 227 VUs em uso.
- **O host não saturou pela regra, mas a regra não descarta o host.** Todos os containers somaram de 8,3 a 9,5 núcleos na quebra do `api2`, abaixo de 10,5, e só o k6 gastou de 4,7 a 5,5. A máquina tem 8 núcleos de desempenho e 4 de eficiência. Com mais de 8 ocupados, parte do trabalho já corria nos núcleos de eficiência, que são mais lentos. A regra dos 10,5 núcleos, escrita antes da bateria, não levou isso em conta.
- **O Redis não tem leitura no ponto da quebra.** O runner guarda a CPU dele só como média e pico da execução inteira. O pico foi de 1,1 a 1,5 núcleo, e o `docker stats` conta junto o processo filho que reescreve o AOF. Durante o E03a, o Redis reescreveu o AOF a cada 4 s na mediana (de 2 a 70 s), contra a cada 20 s na carga de 2.000 req/s, pelo log dele. Cada reescrita abre um processo filho.
- **A divisão entre as réplicas foi quase exata:** a mais ocupada recebeu de 50,0% a 51,8% das aceitas.
- **Duas réplicas gastaram 26% mais CPU por aceita** nas mesmas vazões: 59,6 µs contra 47,4 µs. A dispersão foi de 23% no `api1` e de 12% no `api2`, então a diferença fica por pouco acima do ruído.

**Por que duas réplicas gastam mais por requisição.** O custo por requisição de um processo cai quando a vazão dele sobe: no [E07](E07-frameworks.md#a-carga-fixa-de-2000-reqs), a mesma api gastou perto de 80 µs a 2.000 req/s e de 45 a 62 µs a 10.000. Com duas réplicas, cada uma recebe metade da vazão, e fica num ponto mais caro dessa curva. Uma explicação possível, que não isolei, é que cada volta do event loop junta menos requisições para dividir cada escrita no socket do Redis. Outra é o host: com duas réplicas, mais núcleos ficam ocupados, e parte do trabalho vai para os núcleos de eficiência.

### E03b: dois gateways dividem a CPU

- **A CPU somada não subiu:** 0,85 núcleo com dois gateways contra 0,876 com um (razão 0,97), dentro da dispersão de 12%.
- **A réplica mais ocupada gastou 0,488 da réplica única.** Cada gateway com 250 mapas gastou de 0,42 a 0,48 núcleo.
- **O Redis gastou o mesmo** (razão 1,011), mesmo mandando cada mensagem do pub/sub para duas conexões.
- **A latência foi menor com dois gateways em todas as execuções:** p95 de 3 a 4 ms, contra 8 a 92 ms com um. Pela regra do [ADR-020](../adr/ADR-020-experiment-method.md#decisões), a diferença das medianas (3 contra 13 ms) não é distinguível, porque a dispersão do p95 com um gateway foi de 646%. No [E01](E01-polling-sse-websocket.md), o mesmo cenário com um gateway teve p95 de 6 ms. A causa provável, que não isolei, é a fila no event loop de um gateway perto do teto de uma thread (0,88 núcleo).
- **A `gw1-r1` teve a cauda mais alta:** p95 de 92 ms e p99 de 200 ms. Ela foi a primeira execução do bloco. No [E01](E01-polling-sse-websocket.md), a primeira execução de WebSocket do bloco também teve a maior cauda (p99 de 147 ms). A causa não foi isolada.
- **Nenhuma mensagem foi descartada,** e as conexões ficaram exatamente divididas, 250 em cada réplica.

**Por que a CPU somada não subiu.** Cada réplica decodifica as 2.000 posições/s do Redis, então essa parte dobra. Mas ela é pequena: o [E04](E04-broadcast-vs-fleet.md) estimou 0,069 núcleo de custo que não depende das mensagens enviadas. Dobrar isso dá perto de 0,07 núcleo a mais, 8% de 0,88, abaixo da dispersão.

## Conclusão

**E03a, réplicas da api:**

- **Item 1 da hipótese: refutado.** O teto subiu 1,21 vez, abaixo da faixa de 1,3 a 1,7.
- **Item 2: refutado.** A CPU somada por aceita subiu 26%, e não menos de 15%. A causa não foi isolada: pode ser a vazão menor em cada processo ou o trabalho que vai para os núcleos de eficiência.
- **Item 3: confirmado.** As réplicas dividiram a carga com diferença de no máximo 3,6 pontos.
- **Regra de decisão: há um gargalo compartilhado, e ele entra como pendência no [ADR-002](../adr/ADR-002-redis-streams-queue.md).** A segunda réplica subiu o teto em menos de 30%, com o host abaixo de 10,5 núcleos. A regra apontava o Redis como o mais provável. Os dados não identificam o gargalo. Os candidatos são quatro:
  - **o Redis,** sem leitura no ponto da quebra e reescrevendo o AOF a cada 4 s;
  - **o gerador de carga,** que gastou até 5,5 núcleos e foi o primeiro a dar sinal;
  - **o host,** com mais de 8 núcleos ocupados numa máquina de 8 núcleos de desempenho;
  - **as paradas do event loop da api,** que no [E07](E07-frameworks.md#o-breakpoint) fizeram o k6 descartar antes de a api saturar. Aqui, também em todas as 6, o primeiro sinal foi o k6 descartando.

**E03b, réplicas do gateway:**

- **Item 1: refutado na direção.** A CPU somada não subiu (0,97), em vez de subir menos de 50%. O custo de cada réplica decodificar todas as frotas é pequeno demais para aparecer.
- **Item 2: confirmado.** Cada réplica gastou 0,488 da réplica única, abaixo de 0,65.
- **Item 3: confirmado.** O Redis gastou o mesmo (1,011).
- **Item 4: confirmado.** O p95 ficou em 13 ms com um gateway e em 3 ms com dois, na mediana, os dois abaixo de 50 ms. A `gw1-r1` passou disso, com 92 ms. Dois gateways tiveram p95 menor em todas as execuções, mas a dispersão com um gateway não deixa chamar a diferença das medianas de distinguível.
- **Regra de decisão: o [ADR-004](../adr/ADR-004-websocket-redis-pubsub.md) não muda.** A CPU somada não subiu mais de 50%. Mais gateways compram conexões e CPU.

**Para o [ADR-005](../adr/ADR-005-single-codebase-roles.md):** a api e o gateway escalam subindo réplicas, sem mudar código. Dois gateways dividem a CPU sem custo a mais nesta máquina. A api ganha 21% com a segunda réplica, e o que limita depois disso não foi identificado.

## Limitações

- **Uma máquina só,** com o k6 e o serviço dividindo as 12 CPUs, 8 de desempenho e 4 de eficiência. Com duas réplicas da api, o k6 sozinho chegou a 5,5 núcleos. Um gerador em outra máquina separaria o que é do Redis, do host e do gerador.
- **A CPU do Redis na quebra não foi gravada,** só a média e o pico da execução, e o pico inclui a reescrita do AOF.
- **As paradas do event loop da api** apareceram no E07 e fazem o k6 descartar antes de a api saturar. Elas pesam em qualquer breakpoint desta fase ([ADR-020](../adr/ADR-020-experiment-method.md#consequências)). A dispersão do E03a, de 13% a 16%, ficou abaixo da do E07, de 29% a 41%, com a mesma rampa.
- **A rampa não é a da Fase 4:** sobe 4.000 req/s por minuto, contra 3.000.
- **A carga de fora do projeto:** no E03a, a CPU somada dos containers de outros projetos ficou entre 0,04 e 0,09 núcleo em média, com picos de até 0,37. O runner de stream do E03b não grava essa CPU. Um banco de outro projeto estava em 0% às 20:01 e em 109% de um núcleo às 20:22:58 UTC, logo depois do bloco, e não sei quando subiu.
- **Comandos durante as baterias:** o monitor que lê o log da bateria rodou o tempo todo, e o Grafana pode ter ficado aberto a partir das 20:06 UTC. No E03a, rodaram uma edição em Python do ADR-020 na rampa da `api1-r1`, leituras de documentos com `sed`, `grep` e `awk` nas rampas da `api2-r1` e da `api2-r2`, e, perto das 21:00 UTC, na rampa da `api1-r2`, uma edição em Python de um documento fora do repositório e um `grep` no log da bateria. No E03b, não registrei outros comandos.
- **O E03b rodou antes do E03a,** como registrado antes da bateria ([Mudança registrada](#mudança-registrada-antes-da-bateria)).
- **3 execuções por braço.**
