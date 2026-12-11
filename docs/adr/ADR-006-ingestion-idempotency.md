# ADR-006: Deduplicação na entrada, com janela no Redis, mais chave única no banco

- **Status:** proposta, aguardando aprovação
- **Data:** 2026-12-11

## Contexto

A especificação pede três coisas que se chocam:

- a chave `(vehicleId, recordedAt)` é única, e reenvios são ignorados e contados em `duplicates` **na própria resposta 202**;
- a api só valida e enfileira, e continua aceitando com o Postgres fora;
- uma posição é aceita até 24 h depois de `recordedAt`.

Ou seja, a api precisa saber na hora se uma posição já chegou, sem consultar o Postgres, num intervalo que pode chegar a 24 h.

Medido em 2026-12-11 ([capacity.md](../capacity.md)): uma chave de deduplicação com expiração ocupa 92 bytes no Redis 8.12. Com 2.000 posições por segundo:

| Janela | Chaves | Memória |
| --- | --- | --- |
| 10 min | 1,2 milhão | ≈ 110 MB |
| 1 h | 7,2 milhões | ≈ 662 MB |
| 24 h | 172,8 milhões | ≈ 15,9 GB, mais que os 12,6 GB da máquina virtual do Docker |

## Opções consideradas

1. **Consultar o Postgres na hora.** Fica exato, mas faz a api depender do banco, o que quebra a exigência de aceitar com o Postgres fora, e põe uma consulta no caminho quente.
2. **Uma chave no Redis por posição, com expiração de 24 h.** Fica exato, mas não cabe na memória.
3. **Bloom filter no Redis 8.** Ocupa pouca memória, mas tem falso positivo: uma posição nova seria tratada como duplicata e descartada sem aviso. Perder uma posição verdadeira é pior que contar errado uma duplicata.
4. **Guardar só a posição mais recente de cada veículo e rejeitar o que for mais antigo.** Ocupa pouca memória, mas confunde "fora de ordem" com "repetida". A especificação manda aceitar posições fora de ordem.
5. **Uma chave no Redis por posição, com janela configurável menor que 24 h, mais a chave única no Postgres como garantia final.**

## Decisão

**Opção 5, com janela padrão de 1 h** (`DEDUP_WINDOW`).

- **Atomicidade.** Para cada posição válida, um script Lua faz duas coisas juntas: `SET dedup:{vehicleId}:{recordedAtMs} 1 NX PX <janela>` e, só se a chave for nova, o `XADD` na stream ([ADR-002](ADR-002-redis-streams-queue.md)). As posições de uma requisição vão numa única chamada.
- **Visto por último.** No mesmo script, uma vez por requisição, o veículo é marcado como visto agora (`ZADD last-seen`), o que alimenta a detecção de offline e de volta ([ADR-011](ADR-011-last-position-and-offline.md)).
- **Por que atômico.** Se a deduplicação e o enfileiramento fossem comandos separados, uma falha entre os dois marcaria a posição como recebida sem tê-la enfileirado. O reenvio do dispositivo seria então contado como duplicata e a posição se perderia.
- **Depois da janela.** Uma repetição mais antiga que a janela é aceita na resposta, mas o worker a descarta no insert (`ON CONFLICT DO NOTHING`) e conta em `tracking_positions_duplicate_late_total`. O histórico nunca duplica, e a última posição não volta no tempo ([ADR-011](ADR-011-last-position-and-offline.md)).
- **Precisão.** A comparação é feita em milissegundos. Duas posições do mesmo veículo no mesmo milissegundo contam como duplicata.

## Consequências

- O `duplicates` do 202 é exato dentro da janela e pode vir menor fora dela. Isso fica escrito no contrato (`docs/openapi.yaml`, Fase 1).
- O caso comum, em que o dispositivo reenvia logo após um timeout ou volta de uma queda de sinal de minutos, cai dentro da janela.
- A memória do Redis cresce linearmente com a janela: 92 bytes × 2.000 por segundo × duração.
- Em Redis Cluster, o script precisa que todas as chaves fiquem no mesmo slot. Isso exigiria dividir a stream por frota e usar hash tags. Fica anotado para produção.
