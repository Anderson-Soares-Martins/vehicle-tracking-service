# Profiling sob carga (Fase 4)

O porquê da ferramenta (0x e não clinic) está no [ADR-019](../adr/ADR-019-load-testing-and-profiling.md#profiling). Este arquivo traz o que foi medido e o que os perfis mostram.

## Ambiente

| Item | Valor |
| --- | --- |
| Máquina | Apple M4 Pro, 12 núcleos (8 de desempenho, 4 de eficiência), 24 GiB |
| Sistema | macOS 26.5.2 (25F84) |
| Contêineres | Docker 29.8.2 no OrbStack, VM com 12 CPUs e 11,7 GiB, kernel 7.2.12-orbstack |
| Node | v26.14.0 (dentro do contêiner) |
| PostgreSQL | 18.7 com PostGIS 3.7.0 |
| Redis | 8.12.2 |
| k6 | v2.4.0, no mesmo host |
| 0x | 6.0.0, `--collect-only` dentro do contêiner |
| Código | commit `e924dfd` com as mudanças da Fase 4 |

Outros 18 contêineres, sem relação com este projeto, rodavam na mesma VM. Somados, usaram em média 13,9% de um núcleo durante a verificação de ws-fanout feita minutos antes.

## Como foi coletado

- **Execuções separadas:** os perfis vêm de execuções próprias, nunca das medidas. O 0x liga o `--prof` do V8, que custa CPU.
  - No perfil de ingestão, o k6 descartou 728 de 1.199.276 iterações (0,06%), o que já reprova o limite de zero descartes dos testes medidos.
  - Por isso nenhum número de latência deste arquivo entra nos resultados.
- **Comando:** `scripts/load-profile.sh ingest` ou `scripts/load-profile.sh ws`. O script:
  - sobe os papéis com a imagem `profiler` (`docker-compose.profile.yml`);
  - roda o k6;
  - para os papéis com `SIGINT`, para o 0x fechar o arquivo;
  - gera o flamegraph;
  - volta os papéis para a imagem normal.
- **Resumo:** `node scripts/profile-summary.mjs <pasta do 0x>` lê o arquivo de amostras do V8 e conta por estado da VM, por pacote e por função. As tabelas abaixo saíram dele.

| Perfil | Papéis perfilados | Carga | Duração |
| --- | --- | --- | --- |
| Ingestão | api e worker | 10.000 veículos, 1 posição por segundo cada: 10.000 requisições/s, 5 vezes a meta | 2 min |
| Distribuição | gateway | ws-fanout: 500 monitores em 10 frotas e 2.000 posições/s, ou seja 200 mensagens/s por monitor e 100.000 mensagens/s no total | 1 min de entrada dos monitores + 2 min |

Nos dois perfis todas as 1.199.276 e 360.001 posições enviadas foram aceitas. No de distribuição não houve fechamento inesperado, e o gateway não descartou mensagem por nenhum motivo (`tracking_ws_messages_dropped_total` em zero).

## Como ler as tabelas

- **Pacote mais próximo do topo:** para cada amostra, o primeiro pacote encontrado descendo a pilha a partir do topo, sem contar o núcleo do Node. Responde "quem pediu esse trabalho".
  - Uma escrita em socket feita pelo ioredis conta para o ioredis, não para `node:net`.
  - A coluna soma 100%.
- **Função no topo:** a primeira função JavaScript da pilha. O tempo nativo abaixo dela, como a chamada de sistema de escrita, conta para ela.
- **Em %:** a porcentagem é das amostras do perfil, não de um núcleo.

Os flamegraphs interativos são páginas HTML autocontidas, para abrir no navegador:

- [`assets/flamegraph-api.html`](assets/flamegraph-api.html)
- [`assets/flamegraph-worker.html`](assets/flamegraph-worker.html)
- [`assets/flamegraph-gateway.html`](assets/flamegraph-gateway.html)

## api a 10.000 requisições/s

32.258 amostras. Estado da VM: JavaScript 89,5%, coleta de lixo 6,0%, compilador 1,0%.

| Pacote mais próximo do topo | Amostras |
| --- | ---: |
| ioredis | 41,8% |
| fastify | 24,3% |
| só núcleo do Node (parser HTTP, timers) | 18,3% |
| código do serviço | 10,1% |
| secure-json-parse (corpo JSON) | 1,9% |
| @nestjs/core | 1,3% |
| prom-client | 1,0% |

| Função no topo | Amostras |
| --- | ---: |
| `writeOrBuffer` (`node:internal/streams/writable`) | 24,3% |
| `Socket._writeGeneric` (`node:net`) | 16,8% |
| `writeGeneric` (`node:internal/stream_base_commons`) | 6,4% |
| código nativo do Node | 5,3% |
| `Commander` do ioredis | 1,9% |
| laço sobre as posições do lote em `ingestion.service.js` (validação e montagem do payload) | 1,9% |

## worker a 10.000 posições/s

18.992 amostras. Estado da VM: JavaScript 88,8%, coleta de lixo 8,1%.

| Pacote mais próximo do topo | Amostras |
| --- | ---: |
| ioredis | 72,1% |
| só núcleo do Node | 14,2% |
| código do serviço | 9,1% |
| pg, pg-protocol e pg-pool | 3,9% |

| Função no topo | Amostras |
| --- | ---: |
| `writeGeneric` (`node:internal/stream_base_commons`) | 43,0% |
| código nativo do Node | 6,6% |
| `onReply` do ioredis | 3,6% |
| `newestPerVehicle` (consumidor de tempo real) | 3,4% |
| `Commander` do ioredis | 2,8% |
| `sendCommand` do ioredis | 2,7% |

## gateway com 500 monitores

60.019 amostras. Estado da VM: JavaScript 95,8%, coleta de lixo 1,6%.

| Pacote mais próximo do topo | Amostras |
| --- | ---: |
| ws | 78,3% |
| código do serviço (outbox, hub de frotas) | 13,0% |
| só núcleo do Node | 6,0% |
| ioredis (assinatura dos canais) | 1,9% |
| zod (validação de cada evento de frota vindo do Redis) | 0,4% |

| Função no topo | Amostras |
| --- | ---: |
| `Socket._writeGeneric` (`node:net`) | 71,8% |
| `Outbox.send` | 4,1% |
| `Outbox.pushLatest` | 4,0% |
| `send` do ws | 3,3% |
| `bufferedAmount` (leitura) | 1,3% |
| `FleetHub.dispatch` | 1,2% |

## O que os perfis mostram

1. **O custo dominante nos três papéis é escrever muitas mensagens pequenas no socket, uma chamada de sistema por mensagem.**
   - Na api: 41,8% vêm do ioredis e 24,3% do fastify escrevendo a resposta.
   - No worker: 72,1% vêm do ioredis.
   - No gateway: 78,3% vêm do ws, e `Socket._writeGeneric` sozinho está no topo em 71,8% das amostras.
   - Validação, regras de negócio, JSON, métricas e coleta de lixo somam pouco perto disso.
2. **api:** cada requisição faz dois comandos no Redis, um depois do outro, e cada um vira uma escrita própria:
   - `HMGET` do token do dispositivo;
   - `EVALSHA` do script de ingestão.
   - O pipeline do Nest e do fastify (`@nestjs/core`, `@nestjs/platform-fastify`, `find-my-way`, `@fastify/middie`) soma 2,3% como dono do trabalho.
3. **worker:**
   - O consumidor de tempo real chama o script `advance-last-position` uma vez por veículo do lote, então são cerca de 10.000 `EVALSHA` por segundo, cada um com sua escrita.
   - O Postgres custa pouco do lado do worker: `pg`, `pg-protocol` e `pg-pool` somam 3,9%. O `INSERT` em lote não é o gargalo.
4. **gateway:**
   - Cada posição vira um frame WebSocket por cliente, escrito na hora: 500 monitores × 200 mensagens/s = 100.000 escritas/s.
   - A lógica do outbox (fila por veículo, limites) fica em torno de 8%.

## O que mudaria se fosse preciso mais vazão

Nada disso foi feito nem medido nesta fase. Os perfis mostram para onde vai a CPU em regime; o que passou e o que não passou nas metas está em [load-tests.md](load-tests.md). Cada item precisaria de uma medição de antes e depois com o mesmo cenário.

| Mudança | Onde | Efeito esperado | Custo |
| --- | --- | --- | --- |
| `enableAutoPipelining: true` no cliente ioredis de comandos | api e worker | comandos emitidos no mesmo ciclo do event loop saem numa escrita só; com milhares de requisições por segundo, vários `HMGET` e `EVALSHA` concorrentes se juntam | uma opção; o envio de cada comando espera só o fim do ciclo atual do event loop |
| Mandar os `EVALSHA` de um lote num `pipeline()` ou num script que trate todos os veículos de uma frota | worker, consumidor de tempo real | de um comando por veículo para um envio por lote (até 500 entradas) | erro de um veículo deixa de ser isolado; o script precisa devolver o resultado por veículo |
| `cork()` no socket enquanto um lote de mensagens do Redis é distribuído e `uncork()` no fim | gateway | frames para o mesmo cliente no mesmo ciclo saem num `writev` | o protocolo não muda; o controle de backpressure (`bufferedAmount`) passa a ver o lote |
| Mandar um array de posições por mensagem, em vez de uma por mensagem | gateway e cliente | menos frames e menos cabeçalhos | muda o protocolo do mapa e dos clientes |
