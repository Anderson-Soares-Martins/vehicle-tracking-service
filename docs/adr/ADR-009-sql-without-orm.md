# ADR-009: Acesso ao banco com `pg` e SQL, sem ORM

- **Status:** aceita; revisada na Fase 2 (2026-12-11) e na Fase 5, com o E02 (2026-12-13)
- **Data:** 2026-12-11

## Contexto

O banco recebe 2.000 linhas por segundo em lotes. O experimento E02 compara insert por mensagem, insert em lote e `COPY`. O schema usa tipos do PostGIS (`geography(Point, 4326)`), e o E08 pode criar uma hypertable do TimescaleDB.

As consultas são poucas:

- última posição de um veículo, que vem do Redis;
- histórico por veículo e período, com cursor;
- cadastro de frotas, veículos e tokens.

Nos meus outros projetos com Nest, eu uso TypeORM.

## Opções consideradas

1. **TypeORM.** É o padrão dos meus projetos. Mas `COPY` e o DDL do PostGIS e do TimescaleDB acabariam em SQL cru do mesmo jeito. Montar entidades para cada uma das 2.000 linhas por segundo custa CPU, e a camada do ORM aparece no flamegraph.
2. **Prisma.** Os tipos gerados são bons, mas o motor de consulta é separado. Não tem `COPY`, e o suporte ao PostGIS é limitado.
3. **Kysely ou Drizzle.** SQL tipado e leve, uma boa opção. Ainda assim, o `COPY` fica de fora deles, e é mais uma API para aprender junto com o resto.
4. **`pg` (node-postgres) com SQL escrito à mão,** mais `pg-copy-streams` para o `COPY`.

## Decisão

**Opção 4.**

- **Acesso.** Repositórios com SQL explícito e mapeamento tipado de linha para objeto do domínio, seguindo o padrão de contrato e adaptador do boilerplate.
- **Migrações.** Arquivos `.sql` versionados, aplicados por um executor próprio. A escolha foi feita na Fase 2 e está na seção "Revisão na Fase 2".
- **Insert em lote.** Um `INSERT … SELECT FROM unnest($1::text[], $2::timestamptz[], …) ON CONFLICT DO NOTHING`. Assim o comando tem um número fixo de parâmetros, por maior que seja o lote, e o Postgres pode reaproveitar o plano.

As regras de schema que valem nos meus projetos continuam aqui:

- nada de `CHECK`: os limites de valor ficam no domínio;
- índice só para chave estrangeira, unicidade e colunas sabidamente quentes;
- coluna que pode ficar vazia em algum estado é anulável, e o serviço decide.

## Consequências

- Não há mapeamento automático de entidades. Cada repositório converte as linhas, e os testes de caixa-preta pegam erros de mapeamento.
- O flamegraph do worker mostra o driver e o SQL, sem camada intermediária. Isso facilita ler o E02.
- Se o projeto crescer em número de consultas, o Kysely pode entrar sobre o mesmo `pg` sem trocar o driver.

## Revisão na Fase 2

**Quem aplica as migrações.** Há uma tabela só, e o serviço precisa subir com `docker compose up`, sem passo manual. As opções:

| Opção | Prós | Contras |
| --- | --- | --- |
| `node-pg-migrate` | ferramenta conhecida, com migração de volta | mais uma dependência e mais um passo (CLI) antes de subir, ou código para chamá-la por API |
| Container dedicado (Flyway, dbmate) | separa a migração do serviço | mais uma imagem no compose, e a suíte de caixa-preta teria que rodá-lo também |
| **Executor próprio, dentro do serviço** | umas 90 linhas; nenhuma dependência; a suíte não roda nada antes | só anda para frente, e não confere se um arquivo já aplicado mudou |

**Escolha: o executor próprio** (`src/infra/database/schema-migrator.ts`).

- Ele lê os `.sql` de `src/infra/database/migrations/` em ordem de nome. O `nest-cli.json` os copia para o `dist/`.
- Ele roda numa transação, sob `pg_advisory_xact_lock`, e registra cada versão em `schema_migrations`.
- A api e o worker rodam o executor ao subir, em segundo plano e com novas tentativas. Assim os dois sobem em qualquer ordem, e o Postgres fora não impede a api de subir ([ADR-005](ADR-005-single-codebase-roles.md)). O worker só começa a gravar o histórico depois que o schema está pronto.
- O lock serializa os dois. No `docker compose up` medido, o worker aplicou a `001` e a api, logo depois, viu que não havia nada a aplicar.

O custo aceito: não há migração de volta, e editar um arquivo já aplicado passa despercebido. Uma correção vira um arquivo novo.

## Revisão na Fase 5: o E02 mediu os três modos de gravar

O worker grava de três jeitos, escolhidos por `HISTORY_WRITE_MODE`: `row` (um `INSERT` por posição), `batch` (o `INSERT … SELECT FROM unnest(…)` acima) e `copy` (`COPY` para uma tabela temporária e `INSERT … SELECT` dela, na mesma transação). O [E02](../experiments/E02-history-write-modes.md) mediu os três, com um worker e as posições já na fila:

| Modo | Linhas/s | CPU do Postgres por 1.000 linhas | Comparação |
| --- | ---: | ---: | --- |
| `batch` | 53.156 | 7,8 ms | N = 4 milhões, mediana de 3 |
| `copy` | 45.161 | 9,3 ms | N = 4 milhões, mediana de 3 |
| `batch` | 70.095 | 5,0 ms | N = 200 mil, mediana de 3 |
| `row` | 737 | 238 ms | N = 200 mil, mediana de 3 |

**O padrão continua `batch`.** O `copy` só viraria o padrão se gravasse pelo menos 20% mais linhas por segundo sem gastar mais de 10% a mais de CPU do Postgres. Ele gravou 15% menos e gastou 19% mais. O `COPY` não tem `ON CONFLICT`, então precisa da tabela temporária. A explicação provável, que o E02 não isolou, é que esse passo a mais come o que o `COPY` economiza.

O código dos três modos fica, e o `pg-copy-streams` também, porque o modo `copy` ainda existe. Com N = 4 milhões, o `batch` grava cerca de 26 vezes as 2.000 posições/s da carga nominal, com um worker só.
