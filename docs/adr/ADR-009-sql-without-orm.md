# ADR-009: Acesso ao banco com `pg` e SQL, sem ORM

- **Status:** proposta, aguardando aprovação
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
- **Migrações.** Arquivos `.sql` versionados. A ferramenta que os aplica (`node-pg-migrate` ou um executor pequeno) é escolhida na Fase 2, depois de conferir se funciona em ESM com Node 26.
- **Insert em lote.** Um `INSERT … SELECT FROM unnest($1::bigint[], $2::timestamptz[], …) ON CONFLICT DO NOTHING`. Assim o comando tem um número fixo de parâmetros, por maior que seja o lote, e o Postgres pode reaproveitar o plano.

As regras de schema que valem nos meus projetos continuam aqui:

- nada de `CHECK`: os limites de valor ficam no domínio;
- índice só para chave estrangeira, unicidade e colunas sabidamente quentes;
- coluna que pode ficar vazia em algum estado é anulável, e o serviço decide.

## Consequências

- Não há mapeamento automático de entidades. Cada repositório converte as linhas, e os testes de caixa-preta pegam erros de mapeamento.
- O flamegraph do worker mostra o driver e o SQL, sem camada intermediária. Isso facilita ler o E02.
- Se o projeto crescer em número de consultas, o Kysely pode entrar sobre o mesmo `pg` sem trocar o driver.
