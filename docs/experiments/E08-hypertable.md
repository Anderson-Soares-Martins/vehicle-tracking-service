# E08: tabela comum × hypertable do TimescaleDB

- **Status:** concluído. Hipótese e regras registradas antes da bateria, em 2026-12-13. A tabela comum continua ([Conclusão](#conclusão)). As conferências feitas depois da bateria estão em [Conferências depois da bateria](#conferências-depois-da-bateria).
- **Variável:** o tipo da tabela `vehicle_positions`: tabela comum ou hypertable do TimescaleDB, particionada por `recorded_at`. A compressão é uma segunda comparação, feita depois, só na hypertable.

## Hipótese

O [ADR-003](../adr/ADR-003-postgres-postgis-history.md) começou com uma tabela comum e deixou o TimescaleDB para este experimento. A tabela recebe cerca de 24,5 GB por dia ([capacity.md](../capacity.md)), e o que a hypertable promete é particionar, apagar o que venceu e comprimir sem trabalho manual. A pergunta é quanto isso custa na escrita e na consulta.

Espero que:

1. **Escrita:** a hypertable grave a menos de 15% da tabela comum em linhas por segundo. Cada lote cai no chunk do momento, e o custo que domina (índice da chave e montagem do `geography`) é o mesmo.
2. **Espaço sem compressão:** os dois fiquem a menos de 10% um do outro.
3. **Espaço com compressão:** a hypertable comprimida, separada por veículo, ocupe pelo menos 3 vezes menos que a tabela comum. Não espero as taxas de 10 vezes ou mais que aparecem em métricas numéricas, porque o ponto `geography` e as coordenadas mudam a cada linha.
4. **Consulta de 1 h:** a hypertable fique a menos de 20% da tabela comum no p95. As duas usam o índice `(vehicle_id, recorded_at)`, e a de 1 h toca um ou dois chunks.
5. **Consulta do dia inteiro:** a hypertable seja mais lenta que a tabela comum, porque toca os 23 chunks do período.

## Setup

- **Ambiente:** o da Fase 4 ([load-tests.md](load-tests.md#ambiente)). O TimescaleDB 2.32.3 já vem na imagem e no `shared_preload_libraries`. Hardware, versões e configuração do Postgres ficam em cada JSON.
- **Braço A (`plain`):** a tabela da migração `001`, recriada antes de cada execução.
- **Braço B (`hypertable`):** a mesma tabela, recriada e convertida com `create_hypertable(..., by_range('recorded_at', INTERVAL '1 hour'))`. Um chunk de 1 h guarda cerca de 7,2 milhões de linhas em 2.000 posições/s, por volta de 1 GB com o índice, abaixo dos 3,7 GB de `shared_buffers`. A conversão é feita pelo runner, fora da migração padrão, para o serviço não mudar enquanto a decisão não sai.
- **Carga:** 4 milhões de posições de 10.000 veículos, com 207 s entre posições do mesmo veículo. Assim, os dados cobrem cerca de 23 h, e a hypertable fica com cerca de 23 chunks, como num dia de operação. As posições entram em ordem de tempo, como no tráfego real.
- **Gravação:** modo `batch`, o padrão do worker ([E02](E02-history-write-modes.md)).

> **Nota posterior à bateria:** a conversão do braço B não passou `create_default_indexes => false`, e o `create_hypertable` criou um segundo índice, em `recorded_at`. O braço B tinha, então, um índice a mais que o A ([O braço B tinha um índice a mais](#o-braço-b-tinha-um-índice-a-mais)). O texto acima fica como foi registrado.

## Método

Cada execução tem três partes, na mesma ordem nos dois braços:

1. **Escrita.** `npm run drain -- --mode batch --table <braço> --step-ms 207000 --positions 4000000`, o mesmo runner do E02: enfileira tudo com o worker parado, liga o worker e mede a drenagem. Medidas: linhas por segundo e CPU do Postgres por 1.000 linhas, na janela de 10% a 90%, e WAL por linha.
2. **Espaço.** Tamanho da tabela, dos índices e do TOAST (`pg_total_relation_size` na tabela comum, `hypertable_detailed_size` na hypertable), depois de `VACUUM ANALYZE`.
3. **Consulta.** `node scripts/experiments/e08-queries.mjs`: a consulta de histórico da api (`src/api/queries/position-history.repository.ts`), igual no texto, rodada pelo `pgbench` dentro do container do Postgres, com 4 clientes, protocolo estendido (como o driver `pg`), 10 s de aquecimento e 30 s medidos. Cada transação sorteia um veículo e uma janela:
   - **1 h:** janela de 1 h em posição aleatória, `LIMIT 101` (a página padrão de 100, mais um para o cursor);
   - **dia:** o período inteiro, `LIMIT 1001` (a página máxima).

   O veículo vem de uma tabela auxiliar, numa consulta pela chave antes da consulta de histórico. O p95 é da transação inteira, com as duas consultas. O `pgbench` também dá a média de cada consulta separada.
4. **Só no braço B, compressão.** `compress_chunk` em todos os chunks, separando por `vehicle_id` e ordenando por `recorded_at`. Depois, medir de novo o espaço e as consultas.

Ordem intercalada: A, B; depois B, A; depois A, B. São 3 execuções por braço. Ao final, a tabela volta a ser a da migração `001`.

### Regra de validade

A escrita segue a regra do [E02](E02-history-write-modes.md#regra-de-validade). A consulta vale se o `pgbench` terminar sem erro, com pelo menos 1.000 transações em cada janela. No braço B, a tabela tem que ser hypertable e ter pelo menos 20 chunks. No braço A, não pode ser hypertable. Execução inválida é refeita, e a inválida vai para `raw/invalidated/`.

### Regra de decisão

A hypertable com compressão passa a ser a recomendação de produção, no ADR-003, se atender os três critérios:

- mediana de linhas por segundo, sem compressão, a menos de 15% abaixo da tabela comum;
- p95 da consulta de 1 h, sem compressão, no máximo 20% acima da tabela comum;
- espaço comprimido pelo menos 3 vezes menor que o da tabela comum.

Mesmo atendida, a migração do serviço não muda nesta fase. A conversão de uma tabela que já tem dados, a política de compressão e a inserção atrasada em chunk comprimido são trabalho de produção, e ficam descritos no ADR-003. Sem os três critérios, a tabela comum fica, e o ADR-003 registra o porquê.

## Resultados

Bateria de 2026-12-13, das 16:00 às 16:37 UTC, na ordem do método. As 6 execuções valem:

- a escrita seguiu a regra do E02;
- a tabela comum não era hypertable, e a hypertable tinha 24 chunks;
- cada janela de consulta teve mais de 1.000 transações.

As tabelas saem de `node scripts/experiments/e08-report.mjs`, a partir de `raw/E08/`. A linha "dispersão" é (máx. − mín.) ÷ mediana.

### Escrita, N = 4 milhões

| Execução | Linhas/s | CPU Postgres (ms/1.000 linhas) | CPU worker (ms/1.000 linhas) | WAL (B/linha) | Escrita somada dos lotes (s) | Chunks | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| plain-r1 | 75.046 | 7,1 | 4,1 | 340 | 36,3 | — | sim |
| plain-r2 | 74.174 | 7,2 | 4,1 | 358 | 36,3 | — | sim |
| plain-r3 | 74.446 | 7,5 | 4,1 | 373 | 35,6 | — | sim |
| **plain, mediana de 3** | **74.446** | **7,2** | **4,1** | **358** | **36,3** | **—** | |
| plain, dispersão | 1,2% | 5,6% | 1,7% | 9% | 1,7% | — | |
| hypertable-r1 | 77.067 | 7,3 | 4 | 378 | 34,7 | 24 | sim |
| hypertable-r2 | 78.584 | 7,3 | 4,1 | 391 | 33,9 | 24 | sim |
| hypertable-r3 | 74.210 | 7,7 | 4,1 | 387 | 37,7 | 24 | sim |
| **hypertable, mediana de 3** | **77.067** | **7,3** | **4,1** | **387** | **34,7** | **24** | |
| hypertable, dispersão | 5,7% | 5,5% | 0,4% | 3,4% | 11% | 0% | |

### Espaço depois de `VACUUM ANALYZE`

| Execução | Tabela (MiB) | Índices (MiB) | Total (MiB) | Índices comprimida (MiB) | Total comprimido (MiB) | Tempo de compressão (s) | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| plain-r1 | 417 | 236 | 653 | — | — | — | sim |
| plain-r2 | 417 | 236 | 653 | — | — | — | sim |
| plain-r3 | 417 | 236 | 653 | — | — | — | sim |
| **plain, mediana de 3** | **417** | **236** | **653** | **—** | **—** | **—** | |
| plain, dispersão | 0% | 0% | 0% | — | — | — | |
| hypertable-r1 | 417 | 268 | 686 | 12,2 | 282 | 3,3 | sim |
| hypertable-r2 | 417 | 269 | 686 | 12,2 | 281 | 3,3 | sim |
| hypertable-r3 | 417 | 270 | 688 | 12,2 | 282 | 3,6 | sim |
| **hypertable, mediana de 3** | **417** | **269** | **686** | **12,2** | **282** | **3,3** | |
| hypertable, dispersão | 0% | 0,7% | 0,3% | 0% | 0,2% | 11,8% | |

### Consulta de histórico, `pgbench` com 4 clientes, latência da transação (ms)

| Execução | 1 h p50 | 1 h p95 | 1 h p99 | Dia p50 | Dia p95 | Dia p99 | 1 h p95 comprimida | Dia p95 comprimida | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| plain-r1 | 0,066 | 0,115 | 0,153 | 0,519 | 0,682 | 1,022 | — | — | sim |
| plain-r2 | 0,077 | 0,161 | 0,204 | 0,536 | 0,694 | 0,981 | — | — | sim |
| plain-r3 | 0,077 | 0,152 | 0,197 | 0,539 | 0,698 | 1,037 | — | — | sim |
| **plain, mediana de 3** | **0,077** | **0,152** | **0,197** | **0,536** | **0,694** | **1,022** | **—** | **—** | |
| plain, dispersão | 14,3% | 30,3% | 25,9% | 3,7% | 2,3% | 5,5% | — | — | |
| hypertable-r1 | 0,124 | 0,234 | 0,306 | 0,922 | 1,108 | 1,292 | 0,289 | 1,377 | sim |
| hypertable-r2 | 0,125 | 0,233 | 0,304 | 0,892 | 1,087 | 1,221 | 0,295 | 1,399 | sim |
| hypertable-r3 | 0,125 | 0,24 | 0,314 | 0,893 | 1,092 | 1,252 | 0,31 | 1,409 | sim |
| **hypertable, mediana de 3** | **0,125** | **0,234** | **0,306** | **0,893** | **1,092** | **1,252** | **0,295** | **1,399** | |
| hypertable, dispersão | 0,8% | 3% | 3,3% | 3,4% | 1,9% | 5,7% | 7,1% | 2,3% | |

### Média só da consulta de histórico, sem a busca do veículo (ms)

| Execução | 1 h | Dia | 1 h comprimida | Dia comprimida | Válida |
| --- | ---: | ---: | ---: | ---: | --- |
| plain-r1 | 0,053 | 0,497 | — | — | sim |
| plain-r2 | 0,062 | 0,503 | — | — | sim |
| plain-r3 | 0,061 | 0,504 | — | — | sim |
| **plain, mediana de 3** | **0,061** | **0,503** | **—** | **—** | |
| plain, dispersão | 14,8% | 1,4% | — | — | |
| hypertable-r1 | 0,113 | 0,881 | 0,16 | 1,103 | sim |
| hypertable-r2 | 0,114 | 0,87 | 0,16 | 1,125 | sim |
| hypertable-r3 | 0,115 | 0,871 | 0,166 | 1,127 | sim |
| **hypertable, mediana de 3** | **0,114** | **0,871** | **0,16** | **1,125** | |
| hypertable, dispersão | 1,8% | 1,3% | 3,8% | 2,1% | |

- hypertable ÷ plain: linhas/s 1,035; CPU do Postgres 1,018; WAL 1,08; espaço sem compressão 1,052; p95 de 1 h 1,539; p95 do dia 1,573; média da consulta de histórico de 1 h 1,869 e do dia 1,732.
- Com compressão: a tabela comum ocupa 2,32 vezes o espaço da hypertable comprimida; p95 de 1 h comprimida ÷ plain 1,941; p95 do dia comprimida ÷ plain 2,016.
- Mesmo sem nenhum byte de índice, a hypertable comprimida ocuparia 270 MiB, e a tabela comum, 2,42 vezes isso.
- E02, `batch` com N = 4 milhões, passo de 5 s e tabela esvaziada com `TRUNCATE` (mediana de 3): 53.156 linhas/s; CPU do Postgres 7,8 ms/1.000 linhas; escrita somada dos lotes 55,1 s.
- Regra de decisão: escrita a menos de 15% abaixo (atende); p95 de 1 h no máximo 20% acima (não atende); espaço comprimido pelo menos 3 vezes menor (não atende).

![E08: espaço da tabela com 4 milhões de linhas, mediana de 3](assets/E08-space.svg)

![E08: p95 da consulta de histórico, mediana de 3](assets/E08-query-p95.svg)

### Como ler

- **Escrita somada dos lotes:** o tempo que o worker passou esperando o Postgres, somado nos 8.000 lotes.
- **Latência da transação:** é a do `pgbench`, medida dentro do container do Postgres, sem rede nem driver. Cada transação tem duas consultas: a busca do veículo e o histórico. A tabela "Média só da consulta de histórico" tira a busca do veículo.
- **"Comprimida":** a mesma hypertable, depois de `compress_chunk` em todos os chunks.

### A carga tem poucas linhas por veículo em cada chunk

São 4 milhões de posições de 10.000 veículos. Isso dá 400 posições por veículo em 23 h, perto de 17 por veículo em cada chunk de 1 h. Em produção, com uma posição a cada 5 s, seriam 720. O setup escolheu o passo de 207 s para ter os 23 chunks de um dia, e não olhou para quantas linhas cada veículo teria em cada chunk. Isso pesa em duas medidas:

- **Compressão:** separada por `vehicle_id`, cada segmento de um chunk tem perto de 17 linhas. As 2,32 vezes valem para essa forma de dado, e não dizem quanto a compressão daria com 720 linhas por segmento.
- **Consultas:** a de 1 h devolve perto de 17 linhas, e a do dia perto de 400. Nenhum dos dois `LIMIT` (101 e 1.001) chega a cortar. Com tão pouco a ler, o custo fixo de cada consulta pesa mais do que pesaria com páginas cheias.

A [conferência com a densidade de produção](#conferências-depois-da-bateria) repete os dois braços com 240 veículos a cada 5 s.

### O braço B tinha um índice a mais

O `create_hypertable` cria, por padrão, um índice na coluna de tempo quando nenhum índice começa por ela. A chave da tabela é `(vehicle_id, recorded_at)`, e o braço B ganhou `vehicle_positions_recorded_at_idx` em `(recorded_at DESC)`. Conferi às 16:40 UTC, repetindo a conversão num banco descartável. O setup não previa esse índice.

O que isso muda:

- **Escrita:** cada linha da hypertable atualizou dois índices, e mesmo assim ela não escreveu mais devagar. Os 8% a mais de WAL e os 33 MiB a mais de índice incluem esse índice. Não medi cada índice separado, então não sei quanto vem dele e quanto vem de cada chunk ter a própria cópia da chave.
- **Consulta:** a consulta filtra por `vehicle_id` e por um intervalo de `recorded_at`, e a chave serve para isso. Não guardei o plano, então não sei se o planejador usou o índice novo em algum chunk.
- **Decisão:** não depende dele. O critério de compressão falha mesmo sem nenhum byte de índice (linha acima das razões).

### Escrita: este E08 contra o E02

A tabela comum gravou cerca de 74.000 linhas/s aqui, e o modo `batch` do E02, com o mesmo N, o mesmo lote e os mesmos 8.000 lotes, cerca de 53.000 (linha do E02 acima). A CPU do Postgres por linha quase não mudou. O que mudou foi o tempo que cada lote esperou. As diferenças conhecidas entre as duas baterias são três:

- o passo entre posições: 5 s no E02 e 207 s aqui;
- a tabela: esvaziada com `TRUNCATE` no E02 e recriada aqui;
- a sessão: o E02 rodou entre 12:47 e 13:10 UTC, e o E08 entre 16:00 e 16:37.

A [conferência depois da bateria](#conferências-depois-da-bateria) separa o passo da sessão. Dentro do E08, os braços rodaram intercalados, e a comparação entre eles vale.

## Conclusão

- **Item 1 da hipótese: confirmado.** A hypertable gravou 3,5% mais linhas por segundo que a tabela comum, dentro da dispersão dela (5,7%). Pela regra do [ADR-020](../adr/ADR-020-experiment-method.md), a diferença não é distinguível. A CPU do Postgres e a do worker por linha foram as mesmas, mesmo com o índice a mais.
- **Item 2: confirmado.** Sem compressão, a hypertable ocupou 5,2% a mais. A tabela tem o mesmo tamanho nos dois braços (417 MiB), e a diferença está nos índices, que incluem o índice a mais.
- **Item 3: não atendido nesta carga.** A hypertable comprimida ocupou 2,32 vezes menos que a tabela comum, abaixo das 3 vezes previstas. Com 17 linhas por segmento, o número diz pouco sobre produção ([A carga tem poucas linhas por veículo](#a-carga-tem-poucas-linhas-por-veículo-em-cada-chunk)).
- **Item 4: não atendido nesta carga.** O p95 da consulta de 1 h ficou 54% acima do da tabela comum, e a média só da consulta de histórico, 87% acima. A execução mais rápida da hypertable (0,233 ms) ficou acima da mais lenta da tabela comum (0,161 ms). Em valor absoluto, são 0,08 ms a mais de p95. A explicação provável, que não isolei, é o planejamento: a cada execução, o Postgres decide quais chunks a janela toca. Um `EXPLAIN (ANALYZE)` que separe o tempo de planejamento do de execução testaria isso.
- **Item 5: confirmado.** A consulta do dia foi 57% mais lenta no p95 na hypertable.
- **A compressão deixou as duas consultas mais lentas:** o p95 de 1 h ficou em 1,94 vezes o da tabela comum, e o do dia em 2,02 vezes. Com tudo na memória, a compressão só acrescenta o trabalho de descomprimir.
- **Regra de decisão: a tabela comum continua.** A escrita atende o critério, mas o p95 de 1 h e a compressão não atendem.
- **O que o E08 não mediu:** o motivo principal para usar o TimescaleDB com 24,5 GB por dia. Apagar o que venceu por chunk, em vez de um `DELETE`, e guardar menos dados do que cabem na memória não entram nesta bateria. O [ADR-003](../adr/ADR-003-postgres-postgis-history.md) registra isso como condição para rever a decisão.

## Limitações

- **Poucas linhas por veículo em cada chunk:** 17, contra 720 em produção ([seção acima](#a-carga-tem-poucas-linhas-por-veículo-em-cada-chunk)).
- **Tudo coube na memória:** 653 MiB de tabela, contra 3,7 GB de `shared_buffers`, e as consultas nunca leram do disco. Com 24,5 GB por dia, os dados não cabem, e uma tabela 2,3 vezes menor pode ler menos do disco. Isso não foi medido.
- **O índice a mais no braço B** ([seção acima](#o-braço-b-tinha-um-índice-a-mais)).
- **As consultas rodaram sozinhas:** o `pgbench` rodou dentro do container do Postgres, disputando a mesma CPU e sem gravações ao mesmo tempo. O serviço grava 2.000 posições/s enquanto responde consultas.
- **A compressão pegou todos os chunks, inclusive o mais recente.** Em produção, o chunk do momento fica sem compressão e recebe as gravações. A inserção atrasada num chunk comprimido não foi testada.
- **O tamanho do chunk, 1 h, saiu de uma conta**, os 7,2 milhões de linhas por hora em produção, e não de uma medida. Outros tamanhos não foram testados.
- **Comandos durante a bateria:** durante as execuções plain-r1 e hypertable-r1, rodei o `eslint` num arquivo e scripts de relatório em Node sobre JSONs de teste. Foram alguns segundos de CPU no total, e não sei se caíram dentro da janela medida. Nenhuma das duas execuções ficou pior que as outras do mesmo braço.
- **3 execuções por braço**, numa máquina só, com a carga e o banco dividindo as mesmas CPUs.

## Conferências depois da bateria

Duas perguntas ficaram abertas na bateria, e cada conferência responde uma. Rodaram entre os dois blocos do [E03](E03-instances.md), das 20:22 às 20:44 UTC de 2026-12-13, por [`scripts/experiments/e08-checks.sh`](../../scripts/experiments/e08-checks.sh), com **uma execução cada**. Por isso não têm dispersão, e não mudam a regra de decisão registrada: dizem o que vale olhar antes de rever a decisão. Os JSONs ficam em [`raw/E08/pilots/`](raw/E08/pilots/), fora dos resultados da bateria.

- **Passo × sessão:** o modo `batch` do E02, com a tabela esvaziada com `TRUNCATE`, N = 4 milhões, com o passo de 5 s do E02 e com o de 207 s do E08, um logo depois do outro.
- **Densidade:** os dois braços com 240 veículos a cada 5 s, o que dá 720 linhas por veículo em cada chunk de 1 h, como em produção, e cerca de 23 h de dados. A hypertable foi criada só com o índice da chave (`create_default_indexes => false`), sem o índice a mais da bateria. As consultas são as do `pgbench` da bateria, e a hypertable foi medida antes e depois de comprimir.

#### Conferência do passo: tabela esvaziada com `TRUNCATE`, N = 4 milhões, uma execução cada

| Execução | Passo (s) | Linhas/s | CPU Postgres (ms/1.000 linhas) | WAL (B/linha) | Escrita somada dos lotes (s) | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| step-5s | 5 | 62.450 | 8 | 354 | 46,8 | sim |
| step-207s | 207 | 57.641 | 8,5 | 337 | 49,8 | sim |

#### Conferência da densidade: 240 veículos a cada 5 s, só o índice da chave, uma execução por braço

| Execução | Veículos | Linhas/s | CPU Postgres (ms/1.000 linhas) | Chunks | Total (MiB) | Comprimida (MiB) | 1 h p95 (ms) | Dia p95 (ms) | 1 h, só histórico (ms) | Dia, só histórico (ms) | 1 h p95 comprimida (ms) | Dia p95 comprimida (ms) | Válida |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| density-plain | 240 | 58.273 | 8,6 | — | 694 | — | 0,222 | 0,956 | 0,133 | 0,76 | — | — | sim |
| density-hypertable | 240 | 62.987 | 8,7 | 24 | 679 | 37 | 0,306 | 1,298 | 0,187 | 1,032 | 0,336 | 1,415 | sim |

- hypertable ÷ plain, com a densidade de produção: linhas/s 1,081; p95 de 1 h 1,378; p95 do dia 1,358; a tabela comum ocupa 18,64 vezes o espaço da hypertable comprimida; p95 de 1 h comprimida ÷ plain 1,514; p95 do dia comprimida ÷ plain 1,48.

### O passo não explica a diferença entre o E02 e o E08

- **Com o passo de 207 s, a escrita foi 8% mais lenta,** e não mais rápida: 57.641 contra 62.450 linhas/s. O passo do E08 não é o que deu a ele as 74.000 linhas/s.
- **A mesma configuração do E02 gravou 62.450 linhas/s nesta sessão,** contra a mediana de 53.156 do E02, às 13:00 UTC. É 17% a mais, sem nada mudado além da hora. A sessão move esse número pelo menos isso.
- **O que sobra** entre as 62.450 desta sessão e as 74.000 do E08 é a tabela recriada no E08 contra a esvaziada aqui, ou outra variação de sessão. Esta conferência não separa as duas.
- A comparação entre braços dentro de cada bateria continua valendo, porque os braços rodaram intercalados. O que não vale é comparar linhas/s entre baterias de sessões diferentes.

### Com a densidade de produção, a compressão atende, e a consulta de 1 h continua mais lenta

- **Compressão:** a tabela comum ocupou 18,64 vezes o espaço da hypertable comprimida (694 contra 37 MiB). Com 17 linhas por segmento, na bateria, foram 2,32 vezes. A regra pedia pelo menos 3 vezes. Com 720 linhas por segmento, o critério passa com folga.
- **Consulta de 1 h:** o p95 da hypertable ficou 38% acima do da tabela comum (0,306 contra 0,222 ms), e 51% acima depois da compressão. A regra pedia no máximo 20%. Em valor absoluto, a diferença continua perto de 0,08 ms.
- **Consulta do dia:** 36% acima, e 48% depois da compressão.
- **Escrita:** a hypertable gravou 8% mais linhas por segundo, numa execução só. A da bateria foi 3,5%, dentro da dispersão.
- **Leitura pela regra:** com a densidade de produção, dois dos três critérios passariam (escrita e espaço), e o de consulta continuaria falhando. A tabela comum continua pela regra. O espaço, que era o argumento fraco na bateria, vira o argumento forte do TimescaleDB, e entra no [ADR-003](../adr/ADR-003-postgres-postgis-history.md).

### Limitações das conferências

- **Uma execução cada,** sem dispersão. Nenhum número delas entra numa comparação contra a regra.
- **Um banco de outro projeto, na mesma VM, usava perto de 1,1 núcleo** às 20:22:58 UTC, no início da conferência do passo, e 0% às 20:44, no fim. O runner de drenagem não grava a CPU de fora por execução, então não sei quais execuções ele pegou. A `step-5s`, a primeira, foi a mais rápida das duas do passo.
- **Comandos durante as conferências:** leituras de arquivo com `grep` e `sed` por volta das 20:28 UTC e o monitor que lê o log da bateria.
- **Tudo coube na memória,** como na bateria: 694 MiB, contra 3,7 GB de `shared_buffers`.
