# ADR-003: PostgreSQL 18 + PostGIS para o histórico, com o TimescaleDB avaliado por experimento

- **Status:** proposta, aguardando aprovação
- **Data:** 2026-12-11

## Contexto

O histórico recebe 2.000 linhas por segundo, cerca de 23 GB por dia pela estimativa ([capacity.md](../capacity.md)). A consulta pedida é por veículo e período, com paginação por cursor.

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

Esboço da tabela, a confirmar na Fase 2:

- `vehicle_positions`, com `vehicle_id bigint` (FK para `vehicles`), `recorded_at timestamptz`, `received_at timestamptz`, `location geography(Point, 4326)`, `speed_kmh real` e `heading smallint`;
- chave única `(vehicle_id, recorded_at)`. Ela é a garantia final contra duplicatas ([ADR-006](ADR-006-ingestion-idempotency.md)) e também serve à consulta por veículo e período, ordenada por `recorded_at`.

Regras de schema seguidas:

- nada de `CHECK`: as faixas de latitude e velocidade são regras do domínio ([ADR-008](ADR-008-ingestion-validation.md));
- índices só para unicidade, chaves estrangeiras e colunas sabidamente quentes;
- nenhum índice espacial agora.

## Consequências

- **Sobre o PostGIS, com honestidade:** nenhuma consulta pedida hoje (RF01 a RF06) é espacial. O PostGIS entra porque a especificação pede e porque as próximas perguntas naturais são espaciais: veículos num raio, cerca virtual da garagem, desvio de rota. Guardar `geography(Point)` desde já evita migrar dados depois. O índice espacial só entra junto com a primeira consulta que precisar dele.
- **Ponto ou duas colunas.** O ponto em `geography` ocupa cerca de 32 bytes, contra 16 de duas colunas `double precision`. Essa diferença aparece no tamanho medido na Fase 2.
- **A imagem é grande.** São 3,9 GB, medidos com `docker image inspect`. O primeiro `docker compose up` demora pelo download, e isso fica registrado no README.
- **Retenção e particionamento.** Ficam para a seção "o que eu faria em produção", com o resultado do E08 dizendo se o TimescaleDB vale a extensão.
