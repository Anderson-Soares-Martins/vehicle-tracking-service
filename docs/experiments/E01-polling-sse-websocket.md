# E01: polling × SSE × WebSocket para 500 mapas

- **Status:** concluído. Hipótese e regras registradas em 2026-12-13, antes da primeira execução medida. O WebSocket continua o padrão ([Conclusão](#conclusão)).
- **Variável:** como o mapa do atendente recebe as posições. Nada mais muda: a mesma carga de ingestão, o mesmo número de monitores e o mesmo cliente de medida.

## Hipótese

Hoje o mapa usa WebSocket com assinatura por frota ([ADR-004](../adr/ADR-004-websocket-redis-pubsub.md)). As alternativas são:

- **SSE:** `GET /v1/stream/events?access_token=...&fleetIds=...`, um `text/event-stream` com o mesmo JSON do WebSocket. Fica atrás de `SSE_ENABLED`, desligado por padrão. Usa a mesma fila por cliente e a mesma sessão do WebSocket, então muda só o transporte.
- **Polling:** o mapa pede `GET /v1/fleets/{fleetId}/vehicles/positions` à api a cada 5 s, o mesmo intervalo em que cada veículo manda posição.

Com 500 monitores (50 por frota) e 10.000 veículos mandando a cada 5 s, espero que:

1. **SSE e WebSocket fiquem a menos de 20% um do outro** em CPU do servidor e em bytes. O caminho é o mesmo até o socket. O SSE escreve mais bytes por mensagem: `data: `, `\n\n` e o cabeçalho do chunk do HTTP/1.1. O frame do WebSocket do servidor tem 2 a 4 bytes.
2. **O polling gaste menos CPU do servidor que o WebSocket**, pelo menos 30% a menos. Isso contraria a ideia de que polling desperdiça. Com o intervalo igual ao do veículo, quase toda posição devolvida é nova, e uma resposta junta 1.000 veículos numa escrita, contra 1.000 mensagens separadas no WebSocket.
3. **Os bytes na rede fiquem a menos de 30% entre os três.** Pelo mesmo motivo do item 2, cada posição viaja mais ou menos uma vez em qualquer dos três.
4. **A latência do polling seja dezenas de vezes pior:** p50 perto de 2,5 s e p95 perto de 5 s, porque a posição espera em média meio intervalo até a próxima consulta. No WebSocket e no SSE, o p95 fica abaixo de 50 ms. Na Fase 4, o WebSocket teve p95 de 9 ms com essa carga ([load-tests.md](load-tests.md#ws-fanout)).
5. **O polling faça 100 requisições por segundo** (500 monitores ÷ 5 s). O WebSocket e o SSE não fazem nenhuma depois de conectar.

## Setup

- **Ambiente:** o da Fase 4 ([load-tests.md](load-tests.md#ambiente)). Hardware e versões ficam em cada JSON.
- **Carga de fundo, igual em todos os braços:** o `ingest-steady` do k6 com 10.000 veículos, 2.000 posições/s, 1.000 veículos por frota, por 10 frotas.
- **Braços:**
  - `none`: só a ingestão, sem monitores. É a linha de base que se desconta dos outros;
  - `ws`: 500 monitores no `/v1/stream`, cada um assinando uma frota;
  - `sse`: 500 monitores no `/v1/stream/events`, cada um com uma frota;
  - `poll`: 500 monitores consultando a própria frota a cada 5 s.
- **O gateway roda com `SSE_ENABLED=true` em todos os braços**, para o processo ser o mesmo. A rota só custa quando é usada.
- **Token:** cada monitor usa um token só da sua frota.
- **Cliente de medida:** [`load/stream-monitors.js`](../../load/stream-monitors.js), em Node, num container na rede do compose. É o mesmo cliente nos três braços, dividido em 6 threads, e cada uma tem o próprio event loop. O k6 não serve aqui, porque não tem cliente SSE.
  - No polling, cada monitor começa num instante sorteado dentro dos primeiros 5 s. Assim, as 500 consultas não chegam juntas nem ficam em fase com os veículos. As conexões são keep-alive.

## Método

- `npm run stream -- --client <braço> --label <braço>-r<n>`. O runner ([`scripts/stream-run.mjs`](../../scripts/stream-run.mjs)) faz, a cada execução:
  1. zera o estado e recria a api, o worker e o gateway;
  2. confere dentro do container do gateway as variáveis do braço;
  3. liga a ingestão e espera 15 s, para todo veículo ter posição;
  4. liga o cliente: 20 s para conectar os 500 monitores, 30 s de aquecimento e 120 s de janela de medida;
  5. no começo e no fim da janela, lê a CPU de cada container (cgroup), os bytes da interface de rede de cada container e as métricas do gateway.
- **Medidas, na janela de 120 s:**
  - **CPU do servidor:** soma de api, gateway e Redis, em núcleos, menos a mediana do braço `none`. A CPU do worker e do Postgres vai no JSON, mas fica fora da soma, porque a ingestão é a mesma;
  - **requisições por segundo**, contadas no cliente;
  - **bytes na rede:** os bytes que entram no container do cliente, que só conversa com o serviço. Inclui os cabeçalhos de TCP e IP. Os bytes de payload do gateway (`tracking_ws_bytes_sent_total` e `tracking_sse_bytes_sent_total`) entram como medida secundária;
  - **latência até o cliente:** agora − `recordedAt`, na primeira vez que o monitor vê aquela posição. Entra 1 de cada 10 posições da frota, por monitor, em buckets de 1 ms. No polling, posição repetida de uma consulta para a outra não conta;
  - **posições vistas por segundo**, somando os monitores. No polling, a posição que é substituída antes da próxima consulta nunca é vista;
  - **CPU e utilização do event loop do cliente**, para saber se o próprio cliente virou gargalo.
- **Ordem:** r1 `ws`, `sse`, `poll`, `none`; r2 `sse`, `poll`, `none`, `ws`; r3 `poll`, `none`, `ws`, `sse`. São 3 execuções por braço, e cada braço passa por posições diferentes da sequência ([`scripts/experiments/e01-transports.sh`](../../scripts/experiments/e01-transports.sh)).
- Resultado de cada braço = mediana das 3 execuções.

### Regra de validade

Uma execução vale se:

- o gateway estava com as variáveis do braço;
- o k6 da ingestão não descartou nenhuma iteração e saiu com 0 ou 99 (limite violado). Iteração descartada quer dizer que a carga de fundo mudou;
- os 500 monitores conectaram, nenhum falhou ao conectar e nenhum caiu antes do fim;
- nenhuma thread do cliente passou de 80% de utilização do event loop na janela. Acima disso, a latência medida é do cliente, e não do serviço;
- nenhum monitor recebeu posição de frota que não assinou.

Resposta diferente de 200 no polling não invalida a execução: é resultado, e vai para a tabela. Execução inválida é refeita, e a inválida vai para `raw/invalidated/`.

### Regra de decisão

- **O WebSocket continua o padrão**, a menos que o SSE tenha p95 de latência abaixo de 1 s, a meta da Fase 4, e gaste pelo menos 20% menos CPU do servidor que o WebSocket.
- **Se o SSE ganhar, ele vira o padrão** e o WebSocket fica atrás de flag, com a ressalva no ADR-004 de que trocar de frota no SSE exige abrir outra conexão.
- **O polling não é candidato a padrão.** Com consulta a cada 5 s, ele não cumpre a meta de 1 s por construção. Ele entra para medir o custo e a latência, e fica documentado como alternativa para quem aceita atraso de segundos.
- **O código do SSE fica**, atrás de `SSE_ENABLED`, desligado por padrão.

## Resultados

Bateria de 2026-12-13, das 16:36 às 17:18 UTC, na ordem do método. Valeram 11 das 12 execuções. A `ws-r2` foi inválida e foi refeita depois das outras baterias ([Execuções descartadas](#execuções-descartadas)). As tabelas saem de `node scripts/experiments/e01-report.mjs`, a partir de `raw/E01/`. A linha "dispersão" é (máx. − mín.) ÷ mediana.

### Custo: CPU em núcleos e bytes, janela de 120 s

| Execução | CPU api + gateway + Redis | Menos a base (`none`) | api | gateway | Redis | Requisições/s | MB/s no cliente | MB/s de payload do gateway | Bytes no cliente por posição vista | Bytes de payload por mensagem | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| ws-r1 | 1,218 | 0,886 | 0,2 | 0,842 | 0,176 | 0 | 23,42 | 16,42 | 234 | 164 | sim |
| ws-r2 | 1,095 | 0,764 | 0,174 | 0,77 | 0,152 | 0 | 23,42 | 16,42 | 234 | 164 | sim |
| ws-r3 | 1,138 | 0,806 | 0,178 | 0,798 | 0,162 | 0 | 23,42 | 16,41 | 234 | 164 | sim |
| **ws, mediana de 3** | **1,138** | **0,806** | **0,178** | **0,798** | **0,162** | **0** | **23,42** | **16,42** | **234** | **164** | |
| ws, dispersão | 10,8% | 15,2% | 14,7% | 9% | 15,1% | — | 0% | 0,1% | 0% | 0% | |
| sse-r1 | 1,173 | 0,841 | 0,194 | 0,801 | 0,177 | 0 | 24,31 | 16,42 | 243 | 164 | sim |
| sse-r2 | 1,161 | 0,829 | 0,201 | 0,786 | 0,174 | 0 | 24,34 | 16,41 | 243 | 164 | sim |
| sse-r3 | 1,037 | 0,705 | 0,165 | 0,721 | 0,151 | 0 | 24,37 | 16,42 | 244 | 164 | sim |
| **sse, mediana de 3** | **1,161** | **0,829** | **0,194** | **0,786** | **0,174** | **0** | **24,34** | **16,42** | **243** | **164** | |
| sse, dispersão | 11,7% | 16,3% | 18,6% | 10,2% | 14,8% | — | 0,3% | 0,1% | 0,3% | 0% | |
| poll-r1 | 0,632 | 0,3 | 0,459 | 0,011 | 0,162 | 100 | 20,16 | 0 | 202 | — | sim |
| poll-r2 | 0,595 | 0,264 | 0,428 | 0,01 | 0,157 | 100 | 20,17 | 0 | 202 | — | sim |
| poll-r3 | 0,558 | 0,226 | 0,402 | 0,01 | 0,145 | 100 | 20,17 | 0 | 202 | — | sim |
| **poll, mediana de 3** | **0,595** | **0,264** | **0,428** | **0,01** | **0,157** | **100** | **20,17** | **0** | **202** | **—** | |
| poll, dispersão | 12,5% | 28,3% | 13,3% | 5% | 11% | 0% | 0% | — | 0% | — | |
| none-r1 | 0,332 | 0 | 0,176 | 0,01 | 0,146 | — | — | 0 | — | — | sim |
| none-r2 | 0,333 | 0,001 | 0,177 | 0,01 | 0,145 | — | — | 0 | — | — | sim |
| none-r3 | 0,323 | -0,008 | 0,163 | 0,01 | 0,151 | — | — | 0 | — | — | sim |
| **none, mediana de 3** | **0,332** | **0** | **0,176** | **0,01** | **0,146** | **—** | **—** | **0** | **—** | **—** | |
| none, dispersão | 2,7% | — | 7,7% | 5,6% | 3,5% | — | — | — | — | — | |

### Entrega: latência até o mapa e o próprio cliente

| Execução | Posições vistas/s | p50 (ms) | p95 (ms) | p99 (ms) | Respostas ≠ 200 | CPU do cliente | Event loop do cliente, máx. | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| ws-r1 | 99.998 | 2 | 6 | 147 | 0 | 1,12 | 0,156 | sim |
| ws-r2 | 99.998 | 2 | 5 | 8 | 0 | 0,99 | 0,135 | sim |
| ws-r3 | 99.999 | 2 | 6 | 16 | 0 | 1,03 | 0,143 | sim |
| **ws, mediana de 3** | **99.998** | **2** | **6** | **16** | **0** | **1,03** | **0,143** | |
| ws, dispersão | 0% | 0% | 16,7% | 868,8% | — | 12,2% | 14,3% | |
| sse-r1 | 99.993 | 2 | 5 | 9 | 0 | 1,04 | 0,163 | sim |
| sse-r2 | 99.998 | 3 | 5 | 7 | 0 | 1,02 | 0,159 | sim |
| sse-r3 | 99.995 | 2 | 4 | 7 | 0 | 0,87 | 0,133 | sim |
| **sse, mediana de 3** | **99.995** | **2** | **5** | **7** | **0** | **1,02** | **0,159** | |
| sse, dispersão | 0% | 50% | 20% | 28,6% | — | 17,2% | 18,9% | |
| poll-r1 | 99.962 | 2.505 | 4.754 | 4.954 | 0 | 0,13 | 0,02 | sim |
| poll-r2 | 99.977 | 2.505 | 4.755 | 4.955 | 0 | 0,13 | 0,02 | sim |
| poll-r3 | 99.991 | 2.505 | 4.754 | 4.954 | 0 | 0,13 | 0,018 | sim |
| **poll, mediana de 3** | **99.977** | **2.505** | **4.754** | **4.954** | **0** | **0,13** | **0,02** | |
| poll, dispersão | 0% | 0% | 0% | 0% | — | 5,7% | 6,6% | |
| none-r1 | — | — | — | — | — | — | — | sim |
| none-r2 | — | — | — | — | — | — | — | sim |
| none-r3 | — | — | — | — | — | — | — | sim |
| **none, mediana de 3** | **—** | **—** | **—** | **—** | **—** | **—** | **—** | |
| none, dispersão | — | — | — | — | — | — | — | |

- sse ÷ ws: CPU do servidor sem a base 1,029; MB/s no cliente 1,039; p95 0,8.
- poll ÷ ws: CPU do servidor sem a base 0,327; MB/s no cliente 0,861; p95 792,3.
- Regra de decisão: o SSE não atende os dois critérios (p95 abaixo de 1 s e pelo menos 20% menos CPU do servidor que o WebSocket).

![E01: CPU do servidor para 500 mapas, sem a base, mediana de 3](assets/E01-server-cpu.svg)

![E01: bytes recebidos pelos 500 mapas, mediana de 3](assets/E01-client-bytes.svg)

### Como ler

- **CPU api + gateway + Redis:** a soma dos três containers, em núcleos, lida no cgroup. "Menos a base" desconta a mediana do braço `none`, que só tem a ingestão.
- **MB/s no cliente:** os bytes que entraram no container dos monitores, com os cabeçalhos de TCP e IP. "MB/s de payload do gateway" conta só o texto das mensagens, sem o enquadramento do WebSocket ou do SSE.
- **Latência:** agora − `recordedAt`, na primeira vez que o monitor vê a posição, em 1 de cada 10 posições.

### Onde fica o custo de cada braço

- **WebSocket e SSE:** o custo está no gateway, perto de 0,8 núcleo para entregar 100.000 posições por segundo. A api fica no nível da base, e o Redis quase não muda.
- **Polling:** o custo vai para a api, que sobe de 0,18 núcleo na base para 0,43, com 100 consultas por segundo. Cada consulta devolve as 1.000 posições da frota. O gateway não faz nada.

### Bytes: o que pesa é o cabeçalho de cada mensagem

No WebSocket e no SSE, cada posição é uma mensagem. O payload é o mesmo, 164 bytes por mensagem, mas chegam ao cliente 234 bytes por posição no WebSocket e 243 no SSE. A diferença entre os dois, perto de 9 bytes, vem do enquadramento. O SSE acrescenta 14 bytes por mensagem: `data: `, a linha em branco e o tamanho do chunk do HTTP/1.1. O WebSocket acrescenta 4, de frame. No WebSocket, o resto são 66 bytes por mensagem, o tamanho dos cabeçalhos Ethernet, IP e TCP com timestamps (14 + 20 + 32) de um pacote. Isso sugere uma mensagem por pacote. No SSE, sobra um pouco menos, como se algumas mensagens tivessem ido juntas. Não contei pacotes, então isso é inferência.

O polling junta as 1.000 posições da frota numa resposta, e o cabeçalho se divide entre elas. Ele ficou com 202 bytes por posição, menos que os outros dois, mesmo com o JSON de cada posição sendo maior.

### A cauda do WebSocket

O p95 ficou igual no WebSocket e no SSE (6 e 5 ms), mas o p99 do WebSocket variou de uma execução para outra: 147 ms na `ws-r1`, 8 ms na `ws-r2` e 16 ms na `ws-r3`. No SSE, ficou entre 7 e 9 ms nas três. A mesma variação apareceu na `ws-r2` descartada (125 ms). O caminho no gateway é o mesmo até o socket, e não investiguei de onde vêm esses picos. Com tão poucas execuções, não dá para dizer se são do WebSocket ou da máquina.

### Execuções descartadas

| Execução | Motivo | O que foi feito |
| --- | --- | --- |
| `ws-r2` (17:01 UTC) | o k6 da ingestão descartou 208 das cerca de 400.000 iterações. A carga de fundo mudou, e a regra invalida a execução | o JSON foi para `raw/invalidated/E01/`, e a execução foi refeita às 19:08 UTC, depois das outras baterias |

Durante essa janela, só rearmei o monitor que lê os logs. O JSON não diz em que momento as iterações caíram.

## Conclusão

- **Item 1 da hipótese: confirmado.** SSE e WebSocket ficaram a menos de 20% um do outro: o SSE gastou 103% da CPU do servidor do WebSocket, sem a base, e recebeu 104% dos bytes. A diferença de CPU está dentro da dispersão dos dois braços, e não é distinguível.
- **Item 2: confirmado.** O polling gastou 67% menos CPU do servidor que o WebSocket, sem a base. Uma resposta leva 1.000 posições, e o WebSocket escreve 1.000 mensagens.
- **Item 3: confirmado.** Os bytes ficaram a menos de 30% entre os três: o polling recebeu 14% menos que o WebSocket, e o SSE, 4% mais.
- **Item 4: confirmado.** O polling teve p50 de 2,5 s e p95 de 4,75 s. É o que dá uma espera uniforme entre 0 e 5 s: o p50 é meio intervalo, e o p95 é 95% dele. No WebSocket e no SSE, o p95 ficou em 6 e 5 ms.
- **Item 5: confirmado.** O polling fez 100 requisições por segundo.
- **Regra de decisão: o WebSocket continua o padrão.** O SSE teria de gastar pelo menos 20% menos CPU do servidor, e gastou praticamente o mesmo. O código do SSE fica, atrás de `SSE_ENABLED`, desligado por padrão.
- **O polling foi o mais barato para o servidor, e o mais lento.** Com consulta a cada 5 s, ele não cumpre a meta de 1 s por construção. Serve a quem aceita segundos de atraso. O custo dele cresce com a frequência da consulta, e o E01 só mediu 5 s.
- **Para a pergunta "REST ou WebSocket":** com o intervalo igual ao do veículo, o push não ganha em custo. Ganha em latência, de segundos para milissegundos.

## Limitações

- **Um intervalo de polling só, 5 s,** igual ao dos veículos. Intervalos menores não foram medidos.
- **Uma forma de frota só:** 500 mapas, 50 por frota, com 1.000 veículos cada.
- **Cliente e serviço na mesma máquina.** Não há rede de verdade, e a latência não inclui a internet nem o navegador. O cliente gastou perto de 1 núcleo no WebSocket e no SSE, com no máximo 16% de utilização do event loop, abaixo do limite de 80%.
- **A cauda do WebSocket não foi explicada** ([seção acima](#a-cauda-do-websocket)).
- **A `ws-r2` foi refeita em outro momento,** às 19:08 UTC, depois das outras baterias, e não na posição da ordem intercalada. Na janela dela, editei documentos e scripts que a bateria não executa, movi JSONs de outro experimento e rodei o eslint duas vezes, por poucos segundos cada. Um banco de outro projeto, que usou perto de 1 núcleo em outros momentos da tarde, estava em 0% antes e depois dela.
- **Comandos durante a bateria.** Nos intervalos entre execuções, fora das janelas medidas, rodei:
  - às 16:40, a criação e a remoção de um banco descartável no mesmo Postgres, e o teste de um arquivo;
  - às 16:43, o teste de um arquivo e scripts de relatório;
  - às 16:50, 16:54 e 16:57, scripts de relatório em Node sobre JSONs.

  Durante a rampa da `ws-r1`, antes da janela, rodei uma consulta no Postgres (16:37). Dentro das janelas, rodaram só leituras e edições curtas de arquivo, e o monitor que lê os logs da bateria (`tail -F` com `grep`), ligado do começo ao fim.
- **3 execuções por braço**, numa máquina só.
