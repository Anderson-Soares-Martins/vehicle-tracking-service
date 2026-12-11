# ADR-008: Formato inválido dá 400 no lote; regra violada rejeita só a posição

- **Status:** aceita; revisada na Fase 2 (2026-12-11)
- **Data:** 2026-12-11

## Contexto

A especificação pede, para `POST /v1/positions`:

- campo obrigatório ausente → 400;
- latitude 91 → só aquela posição é rejeitada, com o motivo `lat_out_of_range`, e o resto do lote é aceito;
- de 1 a 500 posições por lote, com tamanho máximo do corpo configurável;
- `recordedAt` no máximo 30 s no futuro e no máximo 24 h no passado.

Se as faixas de valor ficassem no JSON Schema da rota, uma latitude 91 derrubaria o lote inteiro com 400, contrariando a especificação.

## Decisão

No Fastify, o ciclo de uma requisição é: `onRequest` → leitura do corpo → validação do JSON Schema → `preHandler` → handler. Os guards do Nest rodam dentro do handler, ou seja, **depois** da validação do schema. Se a autenticação fosse um guard, um corpo inválido daria 400 antes do 401.

Por isso, a verificação do token fica num hook `onRequest`, que roda antes de ler o corpo. Os passos, na ordem em que acontecem:

| Passo | Onde | Resposta |
| --- | --- | --- |
| 1. Token ausente ou desconhecido | hook `onRequest` ([ADR-010](ADR-010-simplified-auth.md)) | 401 |
| 2. Corpo maior que o limite (padrão 64 KiB, configurável) | leitura do corpo pelo Fastify | 413 |
| 3. Formato inválido | JSON Schema da rota | 400 |
| 4. Token de outro veículo que não o do `vehicleId` do corpo | handler, porque precisa do corpo | 403 |
| 5. Regra violada numa posição | domínio | 202, com a posição em `rejected` |

Na Fase 2, a autenticação ficou num hook `onRequest` registrado direto na instância do Fastify (`src/api/ingestion/device-authenticator.ts`). A suíte de caixa-preta confere a ordem: o token é checado antes do tamanho e do formato do corpo, e um corpo malformado com o token de outro veículo dá 400, não 403. Um middleware do Nest não foi testado nesse papel.

**Formato, pelo JSON Schema do Fastify** (`@RouteSchema`, [ADR-001](ADR-001-nestjs-on-fastify.md)). Falhar aqui recusa o lote inteiro.

| Caso | Resposta |
| --- | --- |
| `vehicleId` ausente, ou que não é texto | 400 |
| `positions` ausente, vazio ou com mais de 500 itens | 400 |
| Posição sem `lat`, `lng`, `speedKmh`, `heading` ou `recordedAt` | 400 |
| Campo com o tipo errado (`lat` como texto, por exemplo) | 400 |

**Regras de cada posição, em funções puras do domínio.** Falhar aqui rejeita só aquela posição, que entra em `rejected[{ index, reason }]`:

| Motivo | Regra |
| --- | --- |
| `lat_out_of_range` | fora de −90 a 90 |
| `lng_out_of_range` | fora de −180 a 180 |
| `speed_out_of_range` | fora de 0 a 300 km/h |
| `heading_out_of_range` | fora de 0 a 359 |
| `recorded_at_invalid` | não é uma data ISO 8601 em UTC (com `Z`) |
| `recorded_at_in_future` | mais de 30 s à frente do relógio do servidor |
| `recorded_at_too_old` | mais antiga que a janela de aceitação (padrão 24 h, configurável) |

As posições válidas seguem para a deduplicação e a fila ([ADR-006](ADR-006-ingestion-idempotency.md)). A resposta é 202 com `{ accepted, duplicates, rejected }`, mesmo quando todas as posições foram rejeitadas: o lote foi processado.

## Consequências

- **O risco do lote envenenado.** Um lote com uma posição malformada é recusado inteiro, e o dispositivo que reenviar o mesmo lote vai receber 400 sempre. Foi o problema revisto na D26 do sistema de escala. Aqui a escolha é a oposta, de propósito, porque a especificação pede e porque campo ausente indica firmware ou contrato quebrado, não um ponto ruim. As salvaguardas:
  - o contrato diz que 4xx não deve ser reenviado;
  - a métrica `tracking_ingest_bad_request_total` torna o problema visível.
- **A ordem dos status** fica escrita no contrato: 401, depois 413, depois 400, depois 403. Um corpo malformado enviado com o token de outro veículo recebe 400, não 403, porque o 403 depende de ler o `vehicleId` do corpo.
- **O relógio de referência** para "futuro" e "antiga demais" é o do servidor, no momento em que a requisição chega. O simulador testa relógios adiantados e atrasados (RF05).
- **O 501º item** dá 400, e não 413, porque quem o pega é o `maxItems` do JSON Schema. A especificação aceita os dois.
