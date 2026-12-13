# E02: como o worker grava o histórico (uma linha, lote ou `COPY`)

- **Status:** concluído. Hipótese e regras registradas antes da bateria, em 2026-12-13, depois de um piloto que só calibrou o tamanho da carga ([Piloto](#piloto)). O padrão continua `batch` ([Conclusão](#conclusão)).
- **Variável:** como o worker grava um lote de posições no Postgres (`HISTORY_WRITE_MODE`). Nada mais muda.

## Hipótese

O worker lê até 500 posições da fila e grava todas de uma vez, com um `INSERT ... SELECT FROM unnest(...)` ([ADR-009](../adr/ADR-009-sql-without-orm.md)). As alternativas são:

- **`row`:** um `INSERT` por posição, cada um na própria transação;
- **`batch`:** o padrão de hoje, um `INSERT` por lote;
- **`copy`:** `COPY` do lote para uma tabela temporária e um `INSERT ... SELECT` dela para a tabela real, na mesma transação. O `INSERT` final é necessário porque o `COPY` não tem `ON CONFLICT`, e a reentrega da fila exige ignorar o que já foi gravado ([ADR-006](../adr/ADR-006-ingestion-idempotency.md)).

Espero que:

1. **`row` seja pelo menos 5 vezes mais lento que `batch`** em linhas por segundo. Cada linha paga uma ida e volta ao banco e um `COMMIT`, que espera o WAL ir para o disco (`synchronous_commit = on`). Também espero mais WAL por linha, pelo registro de cada `COMMIT`.
2. **`copy` fique a menos de 20% de `batch`**, para mais ou para menos. O `COPY` economiza a montagem dos arrays, mas o custo que domina deve ser o mesmo nos dois: atualizar o índice da chave primária e montar o `geography` de cada ponto. O `copy` ainda soma uma escrita na tabela temporária. Isso contraria a ideia comum de que `COPY` é muito mais rápido, e é por isso que vale medir.
3. **A CPU do Postgres por 1.000 linhas** siga a mesma ordem: `row` bem acima, `batch` e `copy` próximos.

## Setup

- **Ambiente:** o da Fase 4 ([load-tests.md](load-tests.md#ambiente)). Hardware, versões e as configurações do Postgres que pesam na escrita (`synchronous_commit`, `shared_buffers`, `max_wal_size` e outras) ficam em cada JSON.
- **Braços:** `row`, `batch` e `copy`, escolhidos por `HISTORY_WRITE_MODE` só no worker. O código dos três está em `src/worker/history/position-history.writer.ts`, e o teste de integração `test/integration/history-write-modes.spec.ts` prova, para cada um, que uma posição reentregue não duplica, que os números chegam exatos e que um id com vírgula, aspas e barra invertida não quebra o `COPY`.
- **Carga:** N posições de 10.000 veículos, cada veículo com posições a cada 5 s, enfileiradas antes de o worker ligar.
- **Duas comparações, cada uma com o mesmo N nos dois braços**, para a tabela e o índice terminarem do mesmo tamanho:
  - **`batch` × `copy`, com N = 4 milhões.** É a comparação que decide o padrão. Com esse N, a janela de medida do braço mais rápido passa de 30 s.
  - **`row` × `batch`, com N = 200 mil.** Mede quanto o lote vale. No piloto, o `row` gravou 725 linhas/s: com 4 milhões, cada execução levaria cerca de 1 h 30. Com 200 mil, a janela do `batch` fica em cerca de 2,4 s, curta, mas suficiente para uma diferença dessa ordem.

### Piloto

Uma execução de cada modo, antes de fixar N, com os JSONs em [`raw/E02/pilots/`](raw/E02/pilots/). Ela serviu só para escolher N, e não entra nos resultados:

| Modo | N | Linhas/s | CPU do Postgres por 1.000 linhas | CPU do worker por 1.000 linhas |
| --- | ---: | ---: | ---: | ---: |
| `batch` | 1 milhão | 65.997 | 5,1 ms | 3,8 ms |
| `copy` | 1 milhão | 55.785 | 7,1 ms | 4,3 ms |
| `row` | 200 mil | 725 | 224,6 ms | 89,2 ms |

O piloto já aponta contra o item 2 da hipótese (o `copy` saiu mais lento). A hipótese fica como foi escrita antes dele, e a bateria decide.

## Método

- `npm run drain -- --mode <braço> --label <braço>-r<n> --positions N`. O runner ([`scripts/drain-run.mjs`](../../scripts/drain-run.mjs)) faz, a cada execução:
  1. zera o estado (`TRUNCATE` do histórico e `FLUSHALL` no Redis) e recria a api, o worker e o gateway com o braço;
  2. confere dentro do container do worker que a variável é a do braço, e para o worker;
  3. enfileira as N posições pela api, com o `load/preload.js` do k6 (uma posição por requisição, os veículos intercalados como no tráfego real);
  4. confere que o grupo `history` tem exatamente N entradas por ler, e pula o grupo `realtime` para o fim da fila (`XGROUP SETID ... $`). Assim, o worker só grava histórico, e a medida não mistura o trabalho do tempo real;
  5. roda `CHECKPOINT`, lê os contadores do Postgres e liga o worker;
  6. lê a cada 250 ms as linhas gravadas e a CPU do worker no `/metrics` dele, e a CPU do container do Postgres no cgroup;
  7. termina quando o grupo `history` não tem nada pendente nem por ler e o worker contou N linhas gravadas. Na conferência com o worker morto, a contagem do worker não serve, e quem decide é a tabela ter N linhas ([Execuções descartadas](#execuções-descartadas)).
- **Medidas principais**, na janela entre 10% e 90% das linhas, para tirar a partida e a cauda:
  - linhas por segundo;
  - CPU do Postgres por 1.000 linhas (do cgroup do container);
  - CPU do worker por 1.000 linhas (do `process_cpu_seconds_total`).
- **Medidas da execução inteira:** bytes de WAL por linha (o avanço de `pg_current_wal_lsn()`), transações de escrita (o avanço do próximo id de transação, `pg_snapshot_xmax(pg_current_snapshot())`, que só anda quando uma transação escreve), tempo total até a última linha e tamanho final da tabela.
- **Ordem intercalada** em cada comparação, para nenhum braço ficar sempre no mesmo lugar: A, B; depois B, A; depois A, B. São 3 execuções por braço ([`scripts/experiments/e02-write-modes.sh`](../../scripts/experiments/e02-write-modes.sh)).
- **Conferência de correção:** uma execução a mais por modo, sem medir tempo, matando o worker com `SIGKILL` na metade (`--kill-at 0.5`), com 1 milhão de posições (100 mil no `row`). Ela vale se a tabela terminar com exatamente N linhas e nenhuma dead-letter.

### Regra de validade

Uma execução vale se:

- o worker estava no modo do braço;
- o grupo `history` tinha exatamente N entradas antes de o worker ligar;
- a tabela terminou com exatamente N linhas;
- não houve dead-letter;
- o grupo `history` terminou sem pendentes e sem entradas por ler;
- a drenagem terminou antes do limite de tempo.

Execução inválida é refeita, e a inválida vai para `raw/invalidated/`.

### Regra de decisão

- O padrão do worker passa de `batch` para `copy` se a mediana de linhas por segundo do `copy` for pelo menos 20% maior que a do `batch` e a mediana da CPU do Postgres por 1.000 linhas não for mais de 10% maior. Abaixo disso, o ganho não paga a tabela temporária, a conexão dedicada por lote e a dependência a mais (`pg-copy-streams`).
- O `row` não é candidato a padrão. Ele entra para medir quanto o lote vale.
- Se `copy` não virar o padrão, o código dos três modos fica, e o padrão continua `batch`.

## Resultados

As execuções medidas rodaram em 2026-12-13, das 12:47 às 13:31 UTC. Tabelas geradas por `node scripts/experiments/e02-report.mjs`, a partir de [`raw/E02/drain/`](raw/E02/drain/):

### `batch` × `copy`, N = 4 milhões

| Execução | Linhas/s | CPU Postgres (ms/1.000 linhas) | CPU worker (ms/1.000 linhas) | WAL (B/linha) | Transações de escrita/1.000 linhas | Até a última linha (s) | Tabela (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| batch-4m-r1 | 53.336 | 7,8 | 4,8 | 346 | 2 | 77,7 | 653 |
| batch-4m-r2 | 49.071 | 8,2 | 4,6 | 358 | 2 | 79,4 | 653 |
| batch-4m-r3 | 53.156 | 7,7 | 4,3 | 351 | 2 | 74,3 | 653 |
| **batch, mediana** | **53.156** | **7,8** | **4,6** | **351** | **2** | **77,7** | **653** |
| copy-4m-r1 | 45.161 | 9,3 | 4,9 | 355 | 2 | 89,4 | 653 |
| copy-4m-r2 | 43.725 | 9,8 | 4,6 | 353 | 2 | 90,5 | 653 |
| copy-4m-r3 | 50.480 | 8,4 | 4,0 | 355 | 2 | 79,3 | 653 |
| **copy, mediana** | **45.161** | **9,3** | **4,6** | **355** | **2** | **89,4** | **653** |

- `copy` ÷ `batch`, nas medianas: linhas/s 0,85; CPU do Postgres 1,19; CPU do worker 0,99; WAL 1,01.
- Dispersão ((máx. − mín.) ÷ mediana): no `batch`, 8% nas linhas/s e 6% na CPU do Postgres; no `copy`, 15% e 15,4%.

![E02: linhas por segundo, N = 4 milhões, mediana de 3](assets/E02-throughput.svg)

![E02: CPU por 1.000 linhas, N = 4 milhões, mediana de 3](assets/E02-cpu.svg)

### `row` × `batch`, N = 200 mil

| Execução | Linhas/s | CPU Postgres (ms/1.000 linhas) | CPU worker (ms/1.000 linhas) | WAL (B/linha) | Transações de escrita/1.000 linhas | Até a última linha (s) | Tabela (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| row-200k-r1 | 737 | 229,0 | 80,4 | 334 | 1.000,1 | 267,8 | 32 |
| row-200k-r2 | 789 | 238,0 | 76,8 | 334 | 1.000,1 | 250,9 | 32 |
| row-200k-r3 | 469 | 556,4 | 116,2 | 376 | 1.000,1 | 384,1 | 32 |
| **row, mediana** | **737** | **238,0** | **80,4** | **334** | **1.000,1** | **267,8** | **32** |
| batch-200k-r1 | 70.095 | 5,0 | 4,5 | 292 | 2 | 4,0 | 32 |
| batch-200k-r2 | 73.262 | 5,0 | 4,3 | 291 | 2 | 3,8 | 32 |
| batch-200k-r3 | 68.422 | 5,1 | 4,3 | 291 | 2 | 4,1 | 32 |
| **batch, mediana** | **70.095** | **5,0** | **4,3** | **291** | **2** | **4,0** | **32** |

- `batch` ÷ `row`, nas medianas: linhas/s 95; CPU do Postgres por linha 0,021 (47 vezes menos); CPU do worker por linha 0,054; WAL por linha 0,87.

Como ler:

- **Linhas/s e CPU por 1.000 linhas** vêm da janela entre 10% e 90% das linhas. WAL, transações, tempo e tamanho da tabela são da execução inteira.
- **Transações de escrita:** no `batch` e no `copy`, 2 por 1.000 linhas, um lote de 500 por transação. No `row`, uma por linha.
- **As duas comparações não se misturam.** O mesmo `batch` grava 70.095 linhas/s com N = 200 mil e 53.156 com N = 4 milhões, e gasta 5,0 e 7,8 ms de CPU do Postgres por 1.000 linhas. Com 4 milhões, o índice e a tabela são 20 vezes maiores, e o WAL por linha sobe de 291 para 351 bytes. Uma explicação provável, que não medi: 4 milhões de linhas a 351 bytes dão cerca de 1,4 GB de WAL, acima do `max_wal_size` de 1 GB, o que força um checkpoint no meio da execução. Depois de um checkpoint, a primeira escrita em cada página grava a página inteira no WAL.

### Uma execução fora da curva

O `row-200k-r3` gravou 469 linhas/s, contra 737 e 789 das outras duas, e gastou 2,3 vezes mais CPU do Postgres por linha e 1,5 vez mais do worker. Ele passou na regra de validade e fica na tabela. Os dados não dizem a causa:

- os comandos que eu rodei na máquina durante essa janela foram leves: edição de arquivos, `grep` e lint de três arquivos;
- os 12% a mais de WAL por linha batem com a execução ter passado de 300 s, o `checkpoint_timeout`, o que as outras duas não fizeram. Mas isso é consequência da lentidão, e não a causa: no ritmo das outras, ela teria terminado antes dos 300 s.

Ele não muda a conclusão. Mesmo a execução mais rápida do `row` (789 linhas/s) é 87 vezes mais lenta que a mais lenta do `batch` (68.422).

### Conferência com o worker morto na metade

Rodadas às 14:57 e 15:03 UTC, depois da correção descrita abaixo, com os JSONs em [`raw/E02/kill/`](raw/E02/kill/):

| Execução | N | Linhas na tabela | Dead-letters | Pendentes no fim | Válida |
| --- | ---: | ---: | ---: | ---: | --- |
| batch-kill | 1.000.000 | 1.000.000 | 0 | 0 | sim |
| copy-kill | 1.000.000 | 1.000.000 | 0 | 0 | sim |
| row-kill | 100.000 | 100.000 | 0 | 0 | sim |

Nos três modos, o worker novo retomou as mensagens que o morto tinha lido sem confirmar, e o `ON CONFLICT DO NOTHING` descartou as que já estavam gravadas. A tabela terminou sem falta e sem duplicata.

### Execuções descartadas

A primeira rodada da conferência, às 13:31 UTC, não terminava. O `batch-kill` chegou ao limite de 1 h e foi marcado como inválido, e o `copy-kill` foi interrompido à mão depois de 23 min. Nos dois, a tabela já tinha 1 milhão de linhas e a fila estava vazia. O erro era do runner, não do worker:

- o runner somava o contador de linhas gravadas do worker, lido a cada 250 ms, e esperava a soma chegar a N;
- o que o worker morto gravou e confirmou entre a última leitura e o `SIGKILL` nunca entrava na soma, e o worker novo não grava de novo o que já saiu da fila. A soma ficava abaixo de N para sempre.

A correção: depois de um kill, quem decide o fim é a tabela ter N linhas e a fila estar vazia (`drainFinished`, em [`scripts/lib/drain-analysis.mjs`](../../scripts/lib/drain-analysis.mjs), com teste). As execuções medidas não mudam, porque nelas o worker não morre e o contador vale. O JSON descartado está em [`raw/invalidated/E02/kill/`](raw/invalidated/E02/kill/).

## Conclusão

- **Item 1 da hipótese: confirmado, muito além do previsto.** O `row` foi 95 vezes mais lento que o `batch` (737 contra 70.095 linhas/s), e não 5. Cada linha custa uma transação: 47 vezes mais CPU do Postgres e 19 vezes mais do worker por linha. Ele também gerou 15% mais WAL por linha (334 contra 291 bytes), o que bate com um registro de `COMMIT` por linha.
- **Item 2: confirmado.** O `copy` gravou 15% menos linhas por segundo que o `batch`, dentro da faixa de 20%. A ideia comum de que o `COPY` é muito mais rápido não vale aqui. A explicação provável, que não isolei, é a tabela temporária que o `ON CONFLICT` exige: cada linha é gravada nela pelo `COPY` e depois de novo na tabela real pelo `INSERT … SELECT`. Um `COPY` direto na tabela real mostraria quanto esse passo custa, mas não serve ao serviço, porque não descartaria as reentregas.
- **Sobre o [Piloto](#piloto):** lá escrevi que o piloto apontava contra o item 2. Não apontava: a razão do piloto, 0,845, também fica dentro da faixa de 20%. O que ele contrariava era a ideia comum de que o `COPY` é mais rápido, e não a hipótese como foi escrita. O texto do piloto fica como estava, porque foi registrado antes da bateria.
- **Item 3: confirmado para o `row`, e só em parte para o `copy`.** O `copy` gastou 19% mais CPU do Postgres por linha que o `batch`, mais que a diferença de vazão. A economia do lado do worker, que a hipótese atribuía ao `copy` por não montar os arrays, não apareceu: a CPU do worker por linha foi a mesma nos dois (razão de 0,99).
- **Regra de decisão: o padrão continua `batch`.** O `copy` precisava de 20% a mais de vazão e ficou com 15% a menos. Mesmo a execução mais rápida do `copy` (50.480 linhas/s) ficou abaixo da mediana do `batch`. O código dos três modos fica, como a regra previa ([ADR-009](../adr/ADR-009-sql-without-orm.md)).
- **Folga do sistema:** com 4 milhões de linhas na tabela, um worker em `batch` gravou cerca de 53.000 linhas/s nesta bateria, umas 26 vezes as 2.000 posições/s da carga nominal. O número muda com a sessão: a mesma configuração gravou 62.450 linhas/s noutra sessão do mesmo dia, 31 vezes a carga nominal ([conferência do E08](E08-hypertable.md#o-passo-não-explica-a-diferença-entre-o-e02-e-o-e08)). É o que o E02 mede: o ritmo em que uma fila acumulada com o worker parado volta a zero.
- **A recuperação depois de um `SIGKILL` no worker funciona nos três modos** ([Conferência](#conferência-com-o-worker-morto-na-metade)).

## Limitações

- **Uma máquina, um worker.** O Postgres roda num container, na VM do OrbStack, num Mac. O custo de cada `fsync` ali não é o de um servidor com disco próprio, e o `row`, que espera um `fsync` por linha, é o mais sensível a isso. Vários workers gravando juntos disputariam o índice, e isso não foi medido.
- **Uma configuração do Postgres.** Tudo rodou com `synchronous_commit = on` e lotes de 500. Com `synchronous_commit = off`, o `row` mudaria muito. Outros tamanhos de lote também não foram medidos.
- **Comandos de desenvolvimento rodaram durante algumas janelas:** um `tsc` no `batch-4m-r1` e `eslint` no `copy-4m-r2` e no `copy-4m-r3`. Não há padrão: a execução mais rápida do `copy` foi uma das que dividiram a máquina. A dispersão do `copy` (15%) é o dobro da do `batch` (8%), e a causa não foi isolada. A decisão aguenta essa incerteza, porque nenhuma execução do `copy` chegou à mediana do `batch`.
- **Checkpoints não foram contados.** A diferença do `batch` entre N = 200 mil e N = 4 milhões, e a execução fora da curva do `row`, têm explicações prováveis ligadas a checkpoints, mas o runner não lê `pg_stat_checkpointer`.
