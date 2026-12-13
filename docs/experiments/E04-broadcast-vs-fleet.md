# E04: envio para todos × assinatura filtrada por frota

- **Status:** concluído. Hipótese e regras registradas em 2026-12-13, antes da primeira execução medida. A assinatura por frota continua o padrão ([Conclusão](#conclusão)).
- **Variável:** a quem o gateway entrega cada posição (`FANOUT_MODE`). Nada mais muda.

## Hipótese

Hoje o gateway assina no Redis só os canais das frotas que algum cliente seguiu, e entrega cada posição só a quem assinou aquela frota ([ADR-004](../adr/ADR-004-websocket-redis-pubsub.md)). A alternativa é o envio para todos:

- **`FANOUT_MODE=broadcast`:** o gateway assina todos os canais de frota com um padrão (`PSUBSCRIBE fleet:*`) e entrega cada posição a todos os clientes conectados. O cliente filtra o que mostra.
- **O token continua valendo:** ninguém recebe frota fora do token. Um envio para todos sem essa checagem vazaria frotas de outros clientes, e isso nem entra na comparação ([ADR-010](../adr/ADR-010-simplified-auth.md)).
- A assinatura só decide qual frota vem no snapshot. O código fica atrás de flag, desligado por padrão, e existe só para este experimento.

Com 50 monitores, cada um com token das 10 frotas e assinando uma só, e 10.000 veículos mandando a cada 5 s, espero que:

1. **O cliente receba de 8 a 10 vezes mais bytes no envio para todos.** As 10 frotas têm o mesmo tamanho, então cada monitor recebe 10 frotas em vez de 1.
2. **O gateway gaste pelo menos 5 vezes mais CPU no envio para todos.** Não chega a 10 vezes, porque receber e decodificar as 2.000 posições/s do Redis custa o mesmo nos dois braços: com os 50 monitores espalhados pelas 10 frotas, o modo filtrado também assina todos os canais.
3. **A latência da própria frota fique abaixo de 1 s de p95 nos dois braços.** O envio para todos manda 100.000 mensagens/s, a mesma vazão do ws-fanout da Fase 4, que teve p95 de 9 ms ([load-tests.md](load-tests.md#ws-fanout)). Nessa carga, ele gasta mais, mas não quebra a meta.

**Por que 50 monitores, e não 500 como no E01:** com 500 monitores, o envio para todos daria 1 milhão de mensagens/s. Na Fase 4, o gateway gastou 0,73 núcleo para 100.000 mensagens/s, e um processo Node usa um núcleo. Ele saturaria, e a CPU ficaria presa em 1 núcleo nos números do braço, sem medir a diferença. Com 50 monitores, o envio para todos fica em 100.000 mensagens/s e o filtrado em 10.000.

## Setup

- **Ambiente:** o da Fase 4 ([load-tests.md](load-tests.md#ambiente)). Hardware e versões ficam em cada JSON.
- **Carga de fundo:** o `ingest-steady` com 10.000 veículos, 2.000 posições/s, 10 frotas de 1.000 veículos.
- **Braços:** `fleet`, o padrão, e `broadcast`. Os dois com 50 monitores WebSocket, 5 por frota, todos com o mesmo token das 10 frotas, cada um assinando uma frota. O gateway roda com `SSE_ENABLED=true` nos dois, como no E01.
- **Cliente de medida:** o mesmo do E01 ([`load/stream-monitors.js`](../../load/stream-monitors.js)). Ele separa as posições da frota assinada das posições de outras frotas.

## Método

- `npm run stream -- --client ws --fanout <braço> --token-scope all --monitors 50 --results-dir docs/experiments/raw/E04 --label <braço>-r<n>`, pelo mesmo runner do E01 e com a mesma janela: 20 s para conectar, 30 s de aquecimento e 120 s de medida.
- **Medidas:**
  - **bytes que entram no container do cliente** por segundo;
  - **CPU do gateway**, em núcleos, pelo cgroup;
  - mensagens e bytes de payload entregues pelo gateway (`tracking_ws_*`), e mensagens descartadas por motivo (`superseded` e `slow_client`);
  - **latência da própria frota até o cliente**, p50, p95 e p99, como no E01;
  - posições da própria frota e de outras frotas por segundo.
- **Ordem intercalada:** `fleet`, `broadcast`; depois `broadcast`, `fleet`; depois `fleet`, `broadcast`. São 3 execuções por braço ([`scripts/experiments/e04-fanout.sh`](../../scripts/experiments/e04-fanout.sh)).

### Regra de validade

As do E01, com duas mudanças:

- no braço `fleet`, nenhuma posição de outra frota;
- no braço `broadcast`, a razão entre posições de outras frotas e da própria fica entre 8 e 10. Abaixo de 8, o gateway descartou ou juntou mensagens, e a medida de bytes sai por baixo.

### Regra de decisão

- **A assinatura por frota continua o padrão**, a menos que o envio para todos gaste no máximo 20% a mais de CPU do gateway e de bytes. Isso só aconteceria se filtrar custasse quase o que entregar custa.
- **O modo `broadcast` fica no código só como flag de experimento**, documentado assim no ADR-012.

## Resultados

Bateria de 2026-12-13, das 17:18 às 17:39 UTC, na ordem do método. As 6 execuções valem. No braço `broadcast`, cada monitor recebeu exatamente 9 posições de outras frotas para cada uma da sua, e nenhuma mensagem foi descartada. As tabelas saem de `node scripts/experiments/e04-report.mjs`, a partir de `raw/E04/`. A linha "dispersão" é (máx. − mín.) ÷ mediana.

### Custo, 50 mapas, janela de 120 s

| Execução | CPU gateway (núcleos) | CPU Redis (núcleos) | MB/s no cliente | MB/s de payload do gateway | Posições enviadas/s | Descartadas/s (`superseded`) | Descartadas/s (`slow_client`) | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| fleet-r1 | 0,14 | 0,157 | 2,34 | 1,64 | 9.996 | 0 | 0 | sim |
| fleet-r2 | 0,136 | 0,159 | 2,34 | 1,64 | 9.997 | 0 | 0 | sim |
| fleet-r3 | 0,133 | 0,157 | 2,34 | 1,64 | 9.993 | 0 | 0 | sim |
| **fleet, mediana de 3** | **0,136** | **0,157** | **2,34** | **1,64** | **9.996** | **0** | **0** | |
| fleet, dispersão | 4,5% | 0,8% | 0% | 0% | 0% | — | — | |
| broadcast-r1 | 0,746 | 0,162 | 23,42 | 16,41 | 99.955 | 0 | 0 | sim |
| broadcast-r2 | 0,741 | 0,156 | 23,42 | 16,41 | 99.966 | 0 | 0 | sim |
| broadcast-r3 | 0,746 | 0,157 | 23,42 | 16,42 | 100.017 | 0 | 0 | sim |
| **broadcast, mediana de 3** | **0,746** | **0,157** | **23,42** | **16,41** | **99.966** | **0** | **0** | |
| broadcast, dispersão | 0,6% | 3,6% | 0% | 0,1% | 0,1% | — | — | |

### Entrega

| Execução | Própria frota/s | Outras frotas/s | Outras ÷ própria | p50 própria (ms) | p95 própria (ms) | p99 própria (ms) | Event loop do cliente, máx. | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| fleet-r1 | 10.000 | 0 | 0 | 1 | 2 | 4 | 0,022 | sim |
| fleet-r2 | 10.000 | 0 | 0 | 1 | 2 | 3 | 0,021 | sim |
| fleet-r3 | 10.000 | 0 | 0 | 1 | 2 | 4 | 0,021 | sim |
| **fleet, mediana de 3** | **10.000** | **0** | **0** | **1** | **2** | **4** | **0,021** | |
| fleet, dispersão | 0% | — | — | 0% | 0% | 25% | 3,8% | |
| broadcast-r1 | 10.000 | 89.998 | 9 | 2 | 4 | 6 | 0,161 | sim |
| broadcast-r2 | 10.000 | 89.998 | 9 | 2 | 4 | 7 | 0,159 | sim |
| broadcast-r3 | 10.000 | 89.997 | 9 | 2 | 4 | 7 | 0,165 | sim |
| **broadcast, mediana de 3** | **10.000** | **89.998** | **9** | **2** | **4** | **7** | **0,161** | |
| broadcast, dispersão | 0% | 0% | 0% | 0% | 0% | 14,3% | 3,8% | |

- broadcast ÷ fleet: CPU do gateway 5,47; MB/s no cliente 10; posições enviadas 10; p95 da própria frota 2.
- Regra de decisão: o envio para todos passa de 20% a mais de CPU do gateway ou de bytes, e a assinatura por frota continua o padrão.

- Estimativa com os dois pontos, supondo custo linear: 6,77 µs de CPU do gateway por mensagem enviada, e 0,069 núcleo que não depende do número de mensagens.

![E04: CPU do gateway, mediana de 3](assets/E04-gateway-cpu.svg)

![E04: bytes recebidos pelos mapas, mediana de 3](assets/E04-client-bytes.svg)

### Como ler

- **CPU do gateway:** em núcleos, lida no cgroup. Com 50 monitores espalhados pelas 10 frotas, o gateway assina todos os canais nos dois braços. O que muda é a quem ele entrega.
- **MB/s no cliente:** os bytes que entraram no container dos monitores, com os cabeçalhos de TCP e IP.
- **A latência é só da própria frota**, como no E01. As posições de outras frotas são contadas, mas não medidas.

### Onde vai o custo

O envio para todos mandou 10 vezes as mensagens e os bytes, e o gateway gastou 5,47 vezes a CPU. Não chega a 10 porque parte do custo não depende de quantas mensagens saem: receber do Redis e decodificar as 2.000 posições por segundo custa o mesmo nos dois braços. A estimativa linear acima separa as duas partes.

O custo por mensagem bate com o do E01. Lá, o WebSocket entregou as mesmas 100.000 posições por segundo a 500 mapas, e o gateway gastou 0,80 núcleo ([E01](E01-polling-sse-websocket.md#resultados)). Aqui, a 50 mapas, foram 0,75. Na mesma vazão, o número de conexões pesou pouco.

## Conclusão

- **Item 1 da hipótese: confirmado, no limite.** O cliente recebeu 10 vezes mais bytes no envio para todos, a borda de cima da faixa de 8 a 10. Nenhuma mensagem foi juntada nem descartada, então cada posição de cada frota chegou a cada monitor.
- **Item 2: confirmado.** O gateway gastou 5,47 vezes mais CPU, acima das 5 vezes previstas e abaixo de 10, pelo motivo previsto.
- **Item 3: confirmado.** O p95 da própria frota ficou em 2 ms no filtrado e em 4 ms no envio para todos, longe da meta de 1 s.
- **Regra de decisão: a assinatura por frota continua o padrão.** O envio para todos gastou 447% a mais de CPU do gateway e 900% a mais de bytes, e o limite era 20%. O modo `broadcast` fica no código só como flag de experimento, desligado por padrão ([ADR-012](../adr/ADR-012-public-contract.md)).
- **O que isso diz:** filtrar no servidor custa pouco perto de entregar. O envio para todos só faria sentido se quase todo mapa seguisse quase toda frota, e aí os dois modos seriam o mesmo.

## Limitações

- **Uma forma de frota só:** 10 frotas do mesmo tamanho, cada monitor seguindo uma. Com frotas desiguais ou mapas seguindo várias frotas, a razão muda.
- **50 monitores, e não 500,** para o envio para todos não saturar o núcleo do gateway (ver [Hipótese](#hipótese)). Com 500 mapas, o envio para todos daria 1 milhão de mensagens por segundo, e o gateway não daria conta. O E04 não mediu esse ponto.
- **O caminho `broadcast` do runner não passou pelo teste rápido** que o [ADR-020](../adr/ADR-020-experiment-method.md) pede. O gateway em `broadcast` tem teste de caixa-preta, e a primeira execução foi conferida campo a campo: braço no container, token de todas as frotas, razão de 9,00, nenhuma mensagem descartada e event loop do cliente em 0,16.
- **Cliente e serviço na mesma máquina,** como no E01.
- **Comandos durante a bateria.** Nos intervalos entre execuções, fora das janelas medidas, rodei o relatório do E01 (17:18 e 17:22) e li um JSON com Node (17:25). Dentro das janelas, rodaram só leituras e edições curtas de arquivo, um laço que lia o log a cada 2 s esperando o resultado, e o monitor que lê os logs da bateria (`tail -F` com `grep`), ligado do começo ao fim.
- **3 execuções por braço**, numa máquina só.
