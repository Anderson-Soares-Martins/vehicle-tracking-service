# ADR-011: A última posição só anda para frente, e o offline é detectado num só lugar

- **Status:** proposta, aguardando aprovação
- **Data:** 2026-12-11

## Contexto

Posições chegam fora de ordem, em lotes atrasados (volta de queda de sinal), duplicadas e, com vários workers, em paralelo. A especificação pede:

- a última posição é sempre a de maior `recordedAt`, e o marcador no mapa nunca volta no tempo;
- quando um veículo volta de queda de sinal com 60 posições em lote, todas vão para o histórico, mas o mapa recebe só a mais recente;
- o atendente recebe `vehicle_offline` quando um veículo passa de N segundos (padrão 30) sem enviar.

Com vários gateways e vários workers, o aviso de offline não pode sair repetido nem depender de qual instância está viva. Ele também não pode disparar só porque o Postgres está fora ou porque a fila está atrasada.

## Opções consideradas

1. **Ler, comparar e gravar a última posição no worker, em comandos separados.** Dois workers podem intercalar as operações, e uma posição mais velha pode sobrescrever uma mais nova.
2. **Comparar e trocar atomicamente no Redis, com um script Lua.**
3. **Usar a tabela do histórico como fonte da última posição** (`ORDER BY recorded_at DESC LIMIT 1`). Põe o Postgres no caminho do tempo real e do snapshot.
4. **Detectar o offline em cada gateway.** Com N gateways, sairiam N avisos, e cada gateway precisaria acompanhar todos os veículos.
5. **Marcar "visto por último" no worker.** Com a fila atrasada (pico de "volta do túnel"), veículos que estão enviando pareceriam offline.
6. **Marcar "visto por último" na própria ingestão e detectar o offline no worker, com marcação atômica.**

## Decisão

**Opções 2 e 6.**

**Última posição** (grupo `realtime` da stream, [ADR-002](ADR-002-redis-streams-queue.md)):

- **Onde fica.** Num hash por frota, `last-positions:{fleetId}`, em que cada campo é o `vehicleId` e o valor é a posição em JSON. O `snapshot` de uma frota é um único `HGETALL`.
- **Agrupamento no lote.** Para cada veículo do lote lido, o laço separa só a posição de maior `recordedAt`. Quando os 60 pontos de uma volta de queda de sinal caem na mesma leitura, viram uma única candidata. Isso vale **por leitura**: se os pontos se dividirem entre duas leituras, ou entre dois workers, o mapa pode receber duas posições. Ainda assim, recebe sempre em ordem crescente de `recordedAt`, nunca uma mais velha que a anterior. O grupo `history` grava todos os 60, de forma independente.
- **O script.** Para cada candidata, um script Lua compara com a posição guardada e só troca se a nova for mais recente. Quando troca, publica no canal da frota (`PUBLISH fleet:{fleetId}`), na mesma execução atômica. Quem não avançou a última posição não é publicado: posições atrasadas e duplicatas tardias vão só para o histórico.

**Offline:**

- **Quando o veículo foi visto.** O próprio script de ingestão da api ([ADR-006](ADR-006-ingestion-idempotency.md)) grava o horário de chegada num sorted set `last-seen`. O critério é "ficou N segundos sem enviar". Por isso vale o relógio do servidor no momento da chegada, não o `recordedAt` do dispositivo, que pode estar adiantado ou atrasado. Também não depende do atraso da fila nem do Postgres.
- **A varredura, nos dois sentidos.** A cada poucos segundos, cada worker faz duas coisas:
  - procura os veículos vistos há mais de N segundos e tenta marcá-los com `SADD offline-vehicles`. Só quem consegue marcar, o primeiro, publica `vehicle_offline`;
  - procura os veículos marcados como offline que foram vistos de novo e tenta desmarcá-los com `SREM`. Só quem consegue desmarcar publica `vehicle_online`.

  Com vários workers, cada aviso sai uma vez só.
- **Por que um aviso de volta.** Sem ele, um veículo que volta mandando só duplicatas, ou posições mais velhas que a última (relógio atrasado), sairia do offline sem o mapa saber, porque nenhuma `position` seria publicada. O `vehicle_online` não está na lista de mensagens da especificação. É um acréscimo, e entra no protocolo da Fase 1.
- **No snapshot.** Cada veículo do `snapshot` traz `online` (lido do conjunto `offline-vehicles`) e `lastSeenAt`. Assim, quem conecta depois de um veículo ficar offline já recebe o estado certo.

## Consequências

- **O tempo real não depende do Postgres.** O snapshot, a última posição, as publicações e o offline usam só o Redis. Com o banco fora, o mapa continua vivo, e o histórico alcança quando o banco volta.
- **O mapa pode estar à frente do histórico.** Uma posição pode aparecer no mapa alguns instantes antes de estar gravada. Ela não se perde: a entrada só sai da stream depois que o grupo `history` confirma.
- **Quanto custa o script.** Ele faz uma chamada por veículo por lote, não por posição. A conta exata fica para a Fase 4.
- **A precisão do offline.** O aviso sai entre N e N mais o intervalo da varredura. Com N = 30 s e varredura de 5 s, sai entre 30 e 35 s. O `vehicle_online` sai até um intervalo de varredura depois da volta.
- **O teste de caixa-preta da volta de queda de sinal** verifica o que o desenho garante: as 60 posições no histórico, em ordem; a última posição recebida pelo mapa igual à mais recente; e nenhuma posição recebida mais velha que a anterior. Ele não exige uma única mensagem.
