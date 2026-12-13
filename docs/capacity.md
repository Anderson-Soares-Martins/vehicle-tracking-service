# Estimativa de capacidade

Este documento dimensiona o sistema antes de escrever código. Cada número traz uma das marcas abaixo:

- **medido**: saiu de um comando que está neste documento e pode ser repetido;
- **estimado**: saiu de uma conta mostrada aqui. A fase indicada confirma ou corrige o número com medição.

## Ambiente

Medido em 2026-12-11.

| Item | Valor |
| --- | --- |
| Máquina | Apple M4 Pro, 12 núcleos, 24 GB de RAM |
| Sistema | macOS 26.5.2 |
| Docker | OrbStack, com 12 CPUs e 12,6 GB de memória na máquina virtual |
| Node.js | 26.14.0 |
| Redis | 8.12.2 (`redis:8-alpine`, arm64) |
| PostgreSQL | 18.7, com PostGIS 3.7.0 e TimescaleDB 2.32.3 (`timescale/timescaledb-ha:pg18`, arm64) |

O k6 roda na mesma máquina que o sistema medido e disputa CPU com ele. O plano da Fase 0 previa um limite de CPU por papel no `docker-compose.yml`, mas ele não foi aplicado: na Fase 4, o `docker inspect` mostra `NanoCpus` 0 e `CpuQuota` 0 na api, no worker e no gateway. Os testes de carga rodaram com cada papel podendo usar a VM inteira, e cada resultado traz a CPU do k6 e dos outros containers ao lado. Se o E03 (uma instância × N instâncias) precisar de limite para ser interpretado, ele entra no próprio experimento, na Fase 5.

## Premissas

| Premissa | Valor |
| --- | --- |
| Veículos | 10.000 |
| Intervalo entre posições | 5 s |
| Posições por requisição, em regime normal | 1 |
| Frotas | 10, com 1.000 veículos cada |
| Mapas abertos | 500, cada um assinando 1 frota (50 mapas por frota) |
| Identificador do veículo | 9 caracteres (`bus-00001`) |
| Token do dispositivo | 43 caracteres (32 bytes aleatórios em base64url) |

## 1. Vazão

| Item | Conta | Valor |
| --- | --- | --- |
| Posições por segundo | 10.000 ÷ 5 | **2.000** |
| Requisições por segundo, em regime normal | 1 posição por requisição | **2.000** |
| Posições por dia | 2.000 × 86.400 | **172,8 milhões** |
| Posições em 30 dias | 172,8 milhões × 30 | **5,18 bilhões** |
| Pico de "volta do túnel" (cenário `ingest-spike`) | 5.000 veículos × 60 posições | **300.000** posições de uma vez |

## 2. Tamanho das mensagens (medido)

| Mensagem | Bytes |
| --- | --- |
| Uma posição em JSON | 100 |
| Corpo com 1 posição | 140 |
| Corpo com 60 posições (volta de queda de sinal) | 6.099 |
| Corpo com 500 posições (o máximo do lote) | 50.539 |
| Cabeçalhos HTTP da requisição | 173 |
| Resposta 202 completa, com cabeçalhos | 220 |
| Mensagem WebSocket `position` | 158, mais 4 de cabeçalho do frame = 162 |
| Mensagem WebSocket `position`, medida na Fase 3 | 160 a 166, média 165,0 (1.967 mensagens da frota `SIM01`), mais 4 de cabeçalho |
| Mensagem WebSocket `snapshot` de uma frota com 300 veículos, medida na Fase 3 | 60.961, cerca de 203 por veículo |

A medida da Fase 3 é maior que a conta porque o simulador usa identificadores maiores (`SIM01-0001` e `SIM01`, contra `bus-00001` e `F01`) e coordenadas com 6 casas decimais. Ela foi feita com um cliente WebSocket assinando `SIM01` enquanto o simulador rodava 300 veículos ([ADR-017](adr/ADR-017-simulator-routes-and-synthetic-fleets.md)).

O cabeçalho de um frame do servidor tem 2 bytes quando a mensagem tem até 125 bytes, e 4 bytes entre 126 e 65.535. A `position` tem 158, então leva 4.

O lote máximo ocupa 50.539 bytes. Por isso, o limite padrão do corpo será de 64 KiB (65.536 bytes), configurável. Esse limite deixa folga para coordenadas com mais casas decimais.

Comando usado (Node 26):

```bash
node -e '
const p = { lat: -27.5954, lng: -48.548, speedKmh: 42.5, heading: 180, recordedAt: "2026-12-11T11:45:00.000Z" };
const body = n => JSON.stringify({ vehicleId: "bus-00001", positions: Array(n).fill(p) });
const b1 = Buffer.byteLength(body(1));
const head = `POST /v1/positions HTTP/1.1\r\nHost: localhost:3000\r\nAuthorization: Bearer ${"x".repeat(43)}\r\nContent-Type: application/json\r\nContent-Length: ${b1}\r\n\r\n`;
const resBody = JSON.stringify({ accepted: 1, duplicates: 0, rejected: [] });
const resHead = `HTTP/1.1 202 Accepted\r\ncontent-type: application/json; charset=utf-8\r\ncontent-length: ${resBody.length}\r\nDate: Fri, 11 Dec 2026 11:45:00 GMT\r\nConnection: keep-alive\r\nKeep-Alive: timeout=72\r\n\r\n`;
const ws = JSON.stringify({ type: "position", vehicleId: "bus-00001", fleetId: "F01", lat: -27.5954, lng: -48.548, speedKmh: 42.5, heading: 180, recordedAt: "2026-12-11T11:45:00.000Z" });
console.log({ position: Buffer.byteLength(JSON.stringify(p)), body1: b1, body60: Buffer.byteLength(body(60)), body500: Buffer.byteLength(body(500)), reqHeaders: Buffer.byteLength(head), resTotal: Buffer.byteLength(resHead) + resBody.length, wsFrame: Buffer.byteLength(ws) + 4 });
'
```

## 3. Rede na ingestão (estimado na Fase 0, medido na Fase 4)

Os valores são no nível do HTTP, sem contar TCP e IP.

| Item | Conta (Fase 0) | Estimado | Medido na Fase 4 |
| --- | --- | --- | --- |
| Requisição com 1 posição | 173 + 140 bytes | 313 bytes | 341 bytes |
| Entrada | 2.000 × 313 bytes | **≈ 0,63 MB/s** | **≈ 0,68 MB/s** (2.000 × 341) |
| Resposta 202 | | 220 bytes | 220 bytes |
| Saída (respostas 202) | 2.000 × 220 bytes | **≈ 0,44 MB/s** | **≈ 0,44 MB/s** |
| Requisição com 60 posições | 173 + 6.099 bytes | 6.272 bytes | cerca de 6.500 bytes |
| Volume do pico de "volta do túnel" | 5.000 × 6.099 bytes | **≈ 30,5 MB** | **≈ 32,5 MB** |

O medido sai do `data_sent` e do `data_received` do k6, divididos pelo número de requisições: 1.920.003 requisições no `ingest-steady` r1 e 5.012 no `ingest-spike` r3, contando as do `setup`. A requisição medida é maior porque os ids são maiores (`SIM01-0001`, contra `bus-00001`) e o k6 manda o próprio `User-Agent`.

A rede não é o limite na ingestão. O custo está em CPU por requisição e em operações no Redis.

## 4. Redis

Medido por item, estimado no total.

| Estrutura | Por item (medido) | Cenário | Total (estimado) |
| --- | --- | --- | --- |
| Fila (Stream) | 69 bytes por entrada | regime normal, com o worker em dia | perto de zero |
| Fila (Stream) | 69 bytes | pico de 300.000 posições | ≈ 21 MB |
| Fila (Stream) | 69 bytes | Postgres fora por 10 min (1,2 milhão de posições) | ≈ 83 MB |
| Fila (Stream) | 69 bytes | Postgres fora por 1 h (7,2 milhões de posições) | ≈ 497 MB |
| Deduplicação, janela de 10 min | 92 bytes por chave com TTL | 1,2 milhão de chaves | ≈ 110 MB |
| Deduplicação, janela de 1 h | 92 bytes | 7,2 milhões de chaves | ≈ 662 MB |
| Deduplicação, janela de 24 h | 92 bytes | 172,8 milhões de chaves | **≈ 15,9 GB** |

Duas consequências:

- **Deduplicação.** Uma janela de 24 h, do tamanho da janela de aceitação, não cabe nos 12,6 GB da máquina virtual do Docker. A janela padrão será de 1 h, e a chave única no Postgres cobre o que passar dela ([ADR-006](adr/ADR-006-ingestion-idempotency.md)).
- **Fila.** A fila absorve cerca de 1 h de Postgres fora do ar, em carga máxima, com uns 500 MB. Esse será o limite padrão: acima dele a api responde 503, em vez de aceitar o que não conseguiria guardar ([ADR-002](adr/ADR-002-redis-streams-queue.md)).

A última posição de 10.000 veículos é pequena perto disso: cerca de 2,3 MB, medido na Fase 2 (seção 4.1).

**Medido na Fase 4, com o serviço inteiro.** O Redis começa cada execução com 5,8 MiB, depois do `FLUSHALL` e da carga do cadastro. O crescimento até o fim, dividido pelas posições aceitas, deu:

| Cenário | Posições aceitas | Redis no fim | Por posição aceita |
| --- | --- | --- | --- |
| ingest-steady | 1,92 milhão | 176 MiB | 93 bytes |
| soak | 3,6 milhões | 326 MiB | 93 bytes |
| ws-fanout | 1,32 milhão | 130 MiB | 98 bytes |
| ingest-spike | 0,3 milhão | 34 MiB | 99 bytes |
| restart do worker | 0,6 milhão | 64 MiB | 101 bytes |
| breakpoint | 4,55 a 4,67 milhões | 484 a 492 MiB | 109 a 110 bytes |

Na fila vazia, o que sobra é a chave de deduplicação, que vive 1 h. O valor de 93 bytes bate com os 92 medidos por chave isolada.

A diferença nos outros cenários tem uma explicação provável, não conferida: a tabela de chaves do Redis cresce em potências de 2. O espaço reservado por chave muda conforme o número de chaves fica logo acima ou logo abaixo de uma dessas potências. Com 4,5 milhões de chaves, por exemplo, a tabela já tem lugar para 8,4 milhões.

Para a conta da janela de 1 h, 93 bytes por chave em regime continua valendo: 2.000 × 3.600 × 93 ≈ 670 MB.

Comando usado (Redis 8.12.2 num container descartável; 200.000 itens de cada tipo):

```bash
docker run -d --rm --name tracking-redis-check redis:8-alpine
R() { docker exec tracking-redis-check redis-cli "$@" </dev/null; }
mem() { R INFO memory | awk -F: '/^used_memory:/{print $2}' | tr -d '\r'; }
base=$(mem)
docker exec tracking-redis-check sh -c "awk 'BEGIN{for(i=0;i<200000;i++) printf \"SET dedup:bus-%05d:%.0f 1 NX EX 3600\r\n\", i%10000, 1765453500000+int(i/10000)*5000}' | redis-cli --pipe" </dev/null
keys=$(mem); echo "dedup bytes/key: $(( (keys-base)/200000 ))"
docker exec tracking-redis-check sh -c "awk 'BEGIN{for(i=0;i<200000;i++) printf \"XADD positions * v bus-%05d f F%02d lat -27.5954 lng -48.5480 s 42.5 h 180 t %.0f r %.0f\r\n\", i%10000, i%10, 1765453500000+int(i/10000)*5000, 1765453500120+int(i/10000)*5000}' | redis-cli --pipe" </dev/null
stream=$(mem); echo "stream bytes/entry: $(( (stream-keys)/200000 ))"
docker stop tracking-redis-check
```

Os timestamps usam `%.0f` porque o `awk` do BusyBox corta no `%d` os números maiores que 2³¹. Com `%d`, as chaves colidem e a memória medida sai errada.

### 4.1 Última posição (medido na Fase 2)

O worker guarda a última posição de cada veículo num hash por frota (`last-positions:{fleetId}`), em JSON, e o instante em que cada veículo foi visto num sorted set (`last-seen`).

| Item | Por veículo | 10.000 veículos |
| --- | --- | --- |
| Hash da última posição (JSON de 131 bytes) | ≈ 209 bytes | 2.088.067 bytes (`MEMORY USAGE`) |
| `last-seen` (codificação `btree`, vista com `OBJECT ENCODING` no Redis 8.12.2) | ≈ 21 bytes | 210.203 bytes (`MEMORY USAGE`) |
| **Total** | **≈ 230 bytes** | **≈ 2,3 MB** |

Premissas, não dados reais: 50 frotas de 200 veículos, ids de 5 caracteres, e o JSON no formato que o worker grava. O tamanho da frota pouco muda a conta: como o JSON passa dos 64 bytes de `hash-max-listpack-value`, o hash nunca usa a codificação compacta (`listpack`). Conferido com `OBJECT ENCODING` num hash de um veículo só: `hashtable`.

Comando (Redis do `docker compose`; as chaves `capacity-probe:*` são apagadas no fim):

```bash
docker compose exec -T redis redis-cli EVAL "
local total = 0
for f = 1, 50 do
  local key = 'capacity-probe:last-positions:F' .. f
  for v = 1, 200 do
    local id = tostring(40000 + (f - 1) * 200 + v)
    redis.call('HSET', key, id, string.format('{\"lat\":%.6f,\"lng\":%.6f,\"speedKmh\":%.1f,\"heading\":%d,\"recordedAt\":\"2026-12-11T14:58:%02d.%03dZ\",\"recordedAtMs\":%.0f}', -15.6014 - v / 10000, -56.0979 - f / 10000, (v % 110) + 0.5, v % 360, v % 60, v % 1000, 1797000000000 + v))
    redis.call('ZADD', 'capacity-probe:last-seen', 1797000000000 + v * 7 + f, id)
  end
  total = total + redis.call('MEMORY', 'USAGE', key, 'SAMPLES', 0)
end
local zset = redis.call('MEMORY', 'USAGE', 'capacity-probe:last-seen', 'SAMPLES', 0)
for f = 1, 50 do redis.call('DEL', 'capacity-probe:last-positions:F' .. f) end
redis.call('DEL', 'capacity-probe:last-seen')
return { total, zset }
" 0
```

## 5. PostgreSQL (medido na Fase 2)

**Linhas:** 2.000 por segundo, ou 172,8 milhões por dia. Com lotes de 500, são 4 inserts por segundo.

**A tabela**, como ficou na Fase 2 ([ADR-003](adr/ADR-003-postgres-postgis-history.md)): `vehicle_id text`, `recorded_at timestamptz`, `received_at timestamptz`, `location geography(Point, 4326)`, `speed_kmh double precision` e `heading double precision`, com chave primária `(vehicle_id, recorded_at)`.

**Medido:** 1 milhão de linhas, numa cópia descartável da tabela (`LIKE vehicle_positions INCLUDING ALL`).

| Parte | Por posição |
| --- | --- |
| Tabela (`pg_relation_size`) | 101,1 bytes |
| Índice da chave primária (`pg_indexes_size`) | 40,3 bytes |
| **Total (`pg_total_relation_size`)** | **141,5 bytes** |
| Tupla sozinha (`pg_column_size` da linha) | 96 bytes |
| Ponto em `geography` (`pg_column_size(location)`) | 29 bytes |

| Período | Conta | Valor |
| --- | --- | --- |
| Por dia | 172,8 milhões × 141,5 bytes | **≈ 24,5 GB** |
| Por 30 dias | 24,5 GB × 30 | **≈ 734 GB** |

A estimativa da Fase 0 era de 133 bytes, ou 23 GB por dia, para um esboço com `bigint`, `real` e `smallint`. A diferença ficou em 6%.

Premissas da medição, não dados reais:

- 10.000 veículos com ids de 5 caracteres (`40001` a `50000`), 100 posições cada, a 5 s uma da outra;
- inserção na ordem do tempo, intercalando os veículos, como a ingestão faz. Assim o índice sofre as mesmas divisões de página que sofreria em produção;
- coordenadas aleatórias perto de Cuiabá, velocidade com uma casa decimal e rumo inteiro.

Comando (Postgres do `docker compose`, já com a migração aplicada):

```bash
docker compose exec -T postgres psql -U tracking -d tracking <<'SQL'
CREATE TABLE capacity_probe (LIKE vehicle_positions INCLUDING ALL);
INSERT INTO capacity_probe (vehicle_id, recorded_at, received_at, location, speed_kmh, heading)
SELECT
  (40000 + v)::text,
  timestamptz '2026-12-11 12:00:00+00' + make_interval(secs => t * 5 + (v % 1000) / 1000.0),
  timestamptz '2026-12-11 12:00:00.3+00' + make_interval(secs => t * 5 + (v % 1000) / 1000.0),
  ST_SetSRID(ST_MakePoint(-56.0979 + random() * 0.2, -15.6014 + random() * 0.2), 4326)::geography,
  round((random() * 110)::numeric, 1)::double precision,
  floor(random() * 360)::double precision
FROM generate_series(0, 99) AS t, generate_series(1, 10000) AS v
ORDER BY t, v;
SELECT pg_relation_size('capacity_probe') AS heap, pg_indexes_size('capacity_probe') AS index,
       pg_total_relation_size('capacity_probe') AS total FROM capacity_probe LIMIT 1;
SELECT avg(pg_column_size(location)) AS location, avg(pg_column_size(capacity_probe.*)) AS tuple FROM capacity_probe;
DROP TABLE capacity_probe;
SQL
```

**Medido na Fase 4, com a ingestão de verdade.** O crescimento de `pg_total_relation_size` dividido pelas linhas gravadas em cada execução:

| Cenário | Linhas | Bytes por linha |
| --- | --- | --- |
| restart do worker | 0,6 milhão | 152 |
| ingest-steady | 1,92 milhão | 169 |
| ws-fanout | 1,32 milhão | 171 |
| ingest-spike | 0,3 milhão | 173 a 174 |
| breakpoint | 4,55 a 4,67 milhões | 174 a 179 |
| soak | 3,6 milhões | 178 |

É mais que os 141,5 bytes da cópia descartável, e varia com a duração e o número de veículos de cada execução.

- **Por que é maior (provável, não conferido).** Os ids têm 10 caracteres (`SIM01-0001`), contra 5 na medição da Fase 2, e o índice recebe as linhas na ordem em que chegam.
- **Por que varia.** No `ingest-steady`, no restart do worker e no soak, as três execuções ficam a até 0,1 byte uma da outra (168,9; 151,5; 177,9 a 178), e no `ws-fanout` a até 0,5. Nesses cenários, a diferença é do cenário, não ruído. No pico, as três vão de 172,9 a 174,2, e no breakpoint, de 174,1 a 178,8. A causa não foi investigada. O valor também não acompanha o número de linhas: o pico, com 0,3 milhão, fica acima do restart do worker, com 0,6 milhão.
- **Por dia, a 2.000 posições/s:** 172,8 milhões × 152 a 179 bytes, cerca de **26 a 31 GB**. No regime de 10.000 veículos (169 bytes), cerca de 29 GB.

Duas consequências:

- **Retenção, particionamento e compressão.** Num sistema real, o histórico precisa de partição por dia e de uma política de retenção, e a compressão do TimescaleDB é candidata. O E08 mede quanto ela economiza, em vez de supor.
- **Índice espacial.** Nenhuma consulta pedida filtra por região, então não haverá índice espacial no histórico. O único índice é o da chave primária, que também atende a consulta por veículo e período.

## 6. WebSocket (estimado; depende do que cada mapa assina; medido na Fase 4 com 1 frota por mapa)

O número de mensagens depende inteiramente de quantas frotas cada mapa assina. As contas abaixo usam a premissa de 1 frota por mapa.

| Item | Conta | Valor |
| --- | --- | --- |
| Posições por frota | 1.000 veículos ÷ 5 s | 200 por segundo |
| Mensagens por mapa | uma frota | 200 por segundo |
| Mensagens enviadas pelos gateways | 500 mapas × 200 | **100.000 por segundo** |
| Bytes enviados pelos gateways | 100.000 × 162 bytes | **≈ 16,2 MB/s (130 Mbit/s)**; com o tamanho medido na Fase 3 (169 bytes com o cabeçalho), ≈ 16,9 MB/s |
| Se cada mapa recebesse todas as frotas | 500 × 2.000 | 1.000.000 mensagens/s, ≈ 162 MB/s |
| **Medido no ws-fanout** (500 monitores, 1 frota cada, mediana de 3) | `tracking_ws_messages_sent_total` e `tracking_ws_bytes_sent_total` | **100.000 mensagens/s e 16,4 MB/s**, cerca de 164 bytes por mensagem |
| Publicações no Redis Pub/Sub | uma por posição que avança a última posição | até 2.000 por segundo |
| Mensagens recebidas do Pub/Sub, pior caso | 2.000 × N gateways | 2.000 × N por segundo |

Polling, para comparação no E01:

| Item | Conta | Valor |
| --- | --- | --- |
| Requisições | 500 mapas, uma a cada 5 s | 100 por segundo |
| Tamanho de cada resposta | 1.000 veículos × ≈ 141 bytes (a mensagem `position` sem o campo `type`) | ≈ 141 KB |
| Tráfego | 100 × 141 KB | ≈ 14 MB/s, mudando algo ou não |
| Atraso médio só pelo intervalo | metade de 5 s | 2,5 s |

Três consequências:

- **Filtro por frota.** O envio para todos (1 milhão de mensagens por segundo) é inviável numa máquina. O filtro por frota é obrigatório, e o E04 mede a diferença.
- **Agrupamento.** Juntar as posições de uma frota num envio a cada intervalo curto reduz o número de mensagens sem mudar muito os bytes. Fica como alternativa a medir, não como padrão.
- **Cliente lento.** Mantém só a posição mais recente de cada veículo para aquele cliente, e os descartes são contados em métrica ([ADR-004](adr/ADR-004-websocket-redis-pubsub.md)).

## 7. CPU e event loop (estimado na Fase 0, medido na Fase 4)

- **Orçamento por requisição (estimado).** Uma instância da api com 2.000 requisições por segundo tem 0,5 ms de CPU por requisição, se usar 100% de um núcleo. Nesse tempo cabem o parse do JSON, a validação, a consulta do token e uma ida ao Redis em pipeline. Se não couber, a api escala horizontalmente (E03).
- **Event loop (estimado).** A meta é p99 abaixo de 100 ms sob carga. Lotes de 500 posições são o caso de risco, porque validam e serializam 500 itens numa só passagem pelo event loop.

**Medido na Fase 4** (CPU média do processo dividida pela taxa, mediana de 3 execuções):

| Papel | Carga | CPU | Por unidade |
| --- | --- | --- | --- |
| api | 2.000 requisições/s, 1 posição cada (`ingest-steady`, 10.000 veículos) | 0,15 núcleo | cerca de 75 µs por requisição |
| api | cerca de 20.000 requisições/s (breakpoint, no ponto de quebra) | 0,90 núcleo | cerca de 45 µs por requisição |
| worker | 2.000 posições/s (`ingest-steady`, 10.000 veículos) | 0,14 núcleo | cerca de 70 µs por posição |
| gateway | 100.000 mensagens/s (`ws-fanout`) | 0,73 núcleo | cerca de 7,3 µs por mensagem |

- **A api gasta perto de 1/7 do orçamento de 0,5 ms.** O teto de uma instância ficou perto de 20.000 requisições/s, com 0,9 núcleo, cerca de 10 vezes a meta.
- **O custo por requisição cai com a carga**, provavelmente porque mais trabalho cabe em cada volta do event loop.
- **Event loop.** O pior p99 de 5 s em regime ficou em cerca de 15 ms, o piso da medição. O lote de 60 posições no pico de volta do túnel levou a api a até 86 ms.
- Os detalhes estão em [docs/experiments/load-tests.md](experiments/load-tests.md).

## O que muda estas contas

- Lotes maiores reduzem as requisições, mas não as posições.
- Mais frotas por mapa multiplicam as mensagens WebSocket.
- Identificadores maiores aumentam as mensagens e o Redis.
- Uma janela de deduplicação maior aumenta o Redis linearmente: 92 a 93 bytes × 2.000 por segundo × duração da janela.
