# ADR-003: PostgreSQL 18 + PostGIS para o histórico, com o TimescaleDB avaliado por experimento

- **Status:** aceita; revisada na Fase 2 (2026-12-11)
- **Data:** 2026-12-11

## Contexto

O histórico recebe 2.000 linhas por segundo, cerca de 24,5 GB por dia, medido na Fase 2 ([capacity.md](../capacity.md)). A consulta pedida é por veículo e período, com paginação por cursor.

A especificação pede PostgreSQL com PostGIS e pede para avaliar o TimescaleDB.

Verificado em 2026-12-11, num Apple M4 Pro (arm64):

- a imagem `postgis/postgis`, nas tags `17-3.5`, `18-3.6` e `latest`, só é publicada para amd64. Ela rodaria emulada, e toda medição de banco (E02, E08) sairia distorcida;
- a `timescale/timescaledb-ha:pg18` é publicada para arm64 e traz PostgreSQL 18.7, PostGIS 3.7.0 e TimescaleDB 2.32.3. Isso foi conferido subindo a imagem e consultando `pg_available_extensions`. A imagem tem 3,9 GB.

## Opções consideradas

1. **PostgreSQL + PostGIS numa tabela comum.** É simples, é a base de comparação, e `ON CONFLICT` e `COPY` funcionam direto. Em produção, exigiria particionamento e retenção feitos à mão.
2. **Hypertable do TimescaleDB.** Particionamento automático por tempo, políticas de retenção e compressão prontas. Acrescenta uma extensão e o comportamento dela precisa ser entendido (chunks, compressão versus inserção atrasada).
3. **Banco de séries temporais separado (InfluxDB, ClickHouse).** Forte para agregações. Mas perde a integração com o PostGIS, acrescenta mais um banco, e as consultas pedidas são simples.

## Decisão

**PostgreSQL 18 + PostGIS, na imagem `timescale/timescaledb-ha:pg18`, começando com uma tabela comum.** O TimescaleDB é avaliado no experimento E08, comparando tabela comum e hypertable em vazão de escrita, espaço em disco com compressão e tempo da consulta de histórico, antes de ser adotado.

A tabela, como ficou na Fase 2 (`src/infra/database/migrations/001_vehicle_positions.sql`):

| Coluna | Tipo | Por quê |
| --- | --- | --- |
| `vehicle_id` | `text` | é o identificador do contrato (`^[A-Za-z0-9_-]+$`), não um número; hoje é o prefixo do veículo, como `40512` |
| `recorded_at` | `timestamptz` | instante da posição, no relógio do veículo |
| `received_at` | `timestamptz` | instante em que a api aceitou a posição |
| `location` | `geography(Point, 4326)` | o ponto, com longitude e latitude |
| `speed_kmh` e `heading` | `double precision` | guardam exatamente o número recebido |

A chave primária é `(vehicle_id, recorded_at)`. Ela é a garantia final contra duplicatas ([ADR-006](ADR-006-ingestion-idempotency.md)) e também serve à consulta por veículo e período, ordenada por `recorded_at`.

O esboço da Fase 0 era outro, e mudou por três motivos:

- **`text` em vez de `bigint`.** O contrato define o veículo como identificador textual. Com `bigint`, um prefixo com letra seria impossível de guardar.
- **Sem FK e sem tabela de cadastro no Postgres.** O cadastro vive no arquivo e no Redis ([ADR-010](ADR-010-simplified-auth.md)). Uma FK exigiria copiar o cadastro para o banco, e um atraso nessa cópia faria uma posição válida virar erro de dado e ir para a dead-letter.
- **`double precision` em vez de `real` e `smallint`.** Com `real`, `33.3` volta como `33.29999923706055`, e o histórico devolveria um número diferente do recebido. Os testes de caixa-preta comparam os valores exatos.

Regras de schema seguidas:

- nada de `CHECK`: as faixas de latitude e velocidade são regras do domínio ([ADR-008](ADR-008-ingestion-validation.md));
- índices só para unicidade, chaves estrangeiras e colunas sabidamente quentes;
- nenhum índice espacial agora.

## Consequências

- **Sobre o PostGIS, com honestidade:** nenhuma consulta pedida hoje (RF01 a RF06) é espacial. O PostGIS entra porque a especificação pede e porque as próximas perguntas naturais são espaciais: veículos num raio, cerca virtual da garagem, desvio de rota. Guardar `geography(Point)` desde já evita migrar dados depois. O índice espacial só entra junto com a primeira consulta que precisar dele.
- **Ponto ou duas colunas.** O ponto em `geography` ocupa 29 bytes por linha (medido com `pg_column_size`), contra 16 de duas colunas `double precision`.
- **Tamanho medido.** 1 milhão de linhas ocupam 141,5 bytes por posição: 101,1 na tabela e 40,3 no índice da chave primária. A estimativa da Fase 0 era 133. O comando está em [capacity.md](../capacity.md).
- **A imagem é grande.** São 3,9 GB, medidos com `docker image inspect`. O primeiro `docker compose up` demora pelo download, e isso fica registrado no README.
- **Retenção e particionamento.** Ficam para a seção "o que eu faria em produção", com o resultado do E08 dizendo se o TimescaleDB vale a extensão.
