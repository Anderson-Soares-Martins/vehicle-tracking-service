# Protocolo do WebSocket `/v1/stream`

O papel `gateway` entrega as posições aos mapas dos atendentes por este canal ([ADR-004](adr/ADR-004-websocket-redis-pubsub.md)). O contrato HTTP está em [openapi.yaml](openapi.yaml), e a suíte de caixa-preta em `test/blackbox/` verifica os dois.

## Conexão

```text
ws://<gateway>/v1/stream?access_token=<JWT do atendente>
```

- **O token.** É o JWT HS256 do atendente, com `sub`, `fleetIds` e `exp` ([ADR-010](adr/ADR-010-simplified-auth.md)). Ele vai na URL porque o navegador não deixa definir o cabeçalho `Authorization` numa conexão WebSocket. Por isso a URL nunca é registrada em log.
- **Token ausente, malformado, expirado ou com assinatura inválida:** o gateway recusa o upgrade com HTTP **401**, e a conexão nem chega a abrir.
- **Depois de conectar,** o cliente não recebe nada até assinar alguma frota.

## Formato

Cada frame é de texto e carrega uma mensagem JSON com o campo `type`. Uma mensagem do cliente maior que 4 KiB fecha a conexão com o código 1009.

## Mensagens do cliente

### `subscribe`

```json
{ "type": "subscribe", "fleetIds": ["GAR01", "GAR02"] }
```

- `fleetIds` tem de 1 a 50 identificadores.
- Para as frotas permitidas, o gateway responde com um `snapshot` e passa a enviar as novidades delas.
- Para as não permitidas, responde com um `error` de código `fleet_forbidden`, listando essas frotas. A conexão continua aberta.
- Assinar de novo uma frota já assinada é permitido e devolve um `snapshot` novo dela. Serve para ressincronizar.

### `unsubscribe`

```json
{ "type": "unsubscribe", "fleetIds": ["GAR02"] }
```

O gateway responde com `unsubscribed`. Depois dessa resposta, nenhuma mensagem daquelas frotas chega mais.

## Mensagens do servidor

### `snapshot`

O estado atual das frotas que acabaram de ser assinadas. Cada item tem o mesmo formato do `VehicleState` da API HTTP. Só entram os veículos que já têm posição.

```json
{
  "type": "snapshot",
  "fleetIds": ["GAR01"],
  "vehicles": [
    {
      "vehicleId": "40512",
      "fleetId": "GAR01",
      "lat": -27.5954,
      "lng": -48.548,
      "speedKmh": 42.5,
      "heading": 180,
      "recordedAt": "2026-12-11T11:45:00.000Z",
      "online": true,
      "lastSeenAt": "2026-12-11T11:45:00.120Z"
    }
  ]
}
```

### `position`

Uma posição nova, que avançou a última posição do veículo.

```json
{ "type": "position", "vehicleId": "40512", "fleetId": "GAR01", "lat": -27.5954, "lng": -48.548, "speedKmh": 42.5, "heading": 180, "recordedAt": "2026-12-11T11:45:00.000Z" }
```

### `vehicle_offline`

O veículo passou de `OFFLINE_AFTER_MS` (padrão 30 s) sem enviar lote ([ADR-011](adr/ADR-011-last-position-and-offline.md)).

```json
{ "type": "vehicle_offline", "vehicleId": "40512", "fleetId": "GAR01", "lastSeenAt": "2026-12-11T11:45:00.120Z" }
```

### `vehicle_online`

O veículo estava offline e voltou a enviar. Chega mesmo que o primeiro lote da volta só tenha duplicatas ou posições mais velhas que a última, casos em que nenhuma `position` seria publicada. Não está na lista da especificação: é um acréscimo ([ADR-011](adr/ADR-011-last-position-and-offline.md)).

```json
{ "type": "vehicle_online", "vehicleId": "40512", "fleetId": "GAR01", "lastSeenAt": "2026-12-11T11:46:10.050Z" }
```

### `unsubscribed`

Confirma um `unsubscribe`. Também é um acréscimo: sem ele, o cliente não saberia a partir de quando as mensagens da frota pararam.

```json
{ "type": "unsubscribed", "fleetIds": ["GAR02"] }
```

### `error`

Um problema com uma mensagem do cliente. A conexão continua aberta.

```json
{ "type": "error", "code": "fleet_forbidden", "message": "Sem permissão para as frotas: GAR09.", "fleetIds": ["GAR09"] }
```

| Código | Quando | `fleetIds` |
| --- | --- | --- |
| `fleet_forbidden` | o token não dá acesso a alguma frota do `subscribe` | as frotas recusadas |
| `invalid_message` | a mensagem não é JSON, não tem um `type` conhecido ou tem `fleetIds` inválido | ausente |

## Garantias

1. **Filtro.** Só chegam mensagens das frotas assinadas e permitidas para o token.
2. **Snapshot primeiro.** Numa conexão, nenhuma `position`, `vehicle_offline` ou `vehicle_online` de uma frota chega antes do `snapshot` dela.
3. **Nunca volta no tempo.** Numa conexão, para cada veículo, toda `position` tem `recordedAt` maior que a da última `position` ou do `snapshot` daquele veículo.
4. **No máximo uma vez.** O que se perde durante uma queda não é reenviado. Ao reconectar, o cliente assina de novo e recebe um `snapshot` novo, que é o estado atual. Se for o gateway que perde a conexão com o Redis, ao reconectar ele manda um `snapshot` novo das frotas assinadas.
5. **Cliente lento.** Quando o envio para um cliente acumula mais de `WS_BACKPRESSURE_SOFT_LIMIT_BYTES`, o gateway guarda só a posição mais recente de cada veículo e manda quando o buffer esvaziar. O cliente pode pular posições intermediárias, mas a garantia 3 continua valendo. Se o acúmulo passar de `WS_BACKPRESSURE_HARD_LIMIT_BYTES` por mais de `WS_SLOW_CLIENT_TIMEOUT_MS`, a conexão é fechada com o código 1013.

## Heartbeat

O gateway envia um ping a cada `WS_HEARTBEAT_INTERVAL_MS` (padrão 15 s). A conexão que não responder com pong antes do ping seguinte é derrubada. Os navegadores respondem ao ping sozinhos.

## Códigos de fechamento

| Código | Quando |
| --- | --- |
| 1001 | o gateway está desligando. Reconecte, de preferência em outra instância |
| 1009 | mensagem do cliente maior que 4 KiB |
| 1013 | cliente lento demais. Reconecte e assine de novo |

## Reconexão recomendada

Espera exponencial com variação aleatória: começa em 1 s, dobra a cada falha até 30 s, e volta a 1 s depois de uma conexão que durou mais de um minuto. Depois de reconectar, o cliente envia o `subscribe` de novo.

## Exemplo de sessão

```text
cliente  → { "type": "subscribe", "fleetIds": ["GAR01", "GAR09"] }
servidor → { "type": "error", "code": "fleet_forbidden", "fleetIds": ["GAR09"], "message": "…" }
servidor → { "type": "snapshot", "fleetIds": ["GAR01"], "vehicles": [ … ] }
servidor → { "type": "position", "vehicleId": "40512", "fleetId": "GAR01", … }
servidor → { "type": "vehicle_offline", "vehicleId": "40513", "fleetId": "GAR01", … }
cliente  → { "type": "unsubscribe", "fleetIds": ["GAR01"] }
servidor → { "type": "unsubscribed", "fleetIds": ["GAR01"] }
```

## Alternativas medidas na Fase 5, desligadas por padrão

Duas variáveis do gateway mudam a entrega só para os experimentos. Nenhuma faz parte do contrato do mapa.

- **`SSE_ENABLED=true`** liga `GET /v1/stream/events?access_token=<token>&fleetIds=<F1,F2>`, para o [E01](experiments/E01-polling-sse-websocket.md).
  - A resposta é um `text/event-stream`, e cada evento traz em `data:` o mesmo JSON das mensagens do servidor acima. Primeiro vem o `snapshot` das frotas pedidas, depois as mudanças.
  - Frota fora do token gera um evento `error` com `fleet_forbidden`, e as outras seguem.
  - Sem token válido, a resposta é 401. Com `fleetIds` ausente, vazio ou com mais de 50 frotas, é 400 com `invalid_query`. As duas vêm no envelope de erro.
  - O heartbeat é um comentário (`: heartbeat`) a cada `WS_HEARTBEAT_INTERVAL_MS`. Não há mensagem do cliente: trocar de frota é abrir outra conexão.
  - Com a variável desligada, a rota responde 404.
- **`FANOUT_MODE=broadcast`** faz o gateway entregar toda posição a todo cliente conectado, para o [E04](experiments/E04-broadcast-vs-fleet.md). O token continua valendo: ninguém recebe frota fora dele. A assinatura passa a decidir só o `snapshot`. O padrão é `fleet`, o descrito acima.
