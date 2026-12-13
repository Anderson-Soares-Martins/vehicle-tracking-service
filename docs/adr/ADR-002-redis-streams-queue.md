# ADR-002: Redis Streams como fila entre a api e o worker

- **Status:** aceita; revisada na Fase 2 (2026-12-11); pendência registrada na Fase 5 (2026-12-13), com o [E03](../experiments/E03-instances.md)
- **Data:** 2026-12-11

## Contexto

A api só valida e enfileira. O worker grava e publica. Entre os dois precisa haver uma fila que:

- aguente 2.000 posições por segundo e picos de 300.000 posições de uma vez ([capacity.md](../capacity.md));
- permita vários workers dividindo o trabalho;
- só considere uma mensagem tratada depois que ela foi gravada, para que reiniciar o worker não perca posições aceitas com 202;
- tire da frente as mensagens que falham sempre (dead-letter);
- absorva o Postgres lento ou fora do ar sem a api parar de aceitar.

O Redis já é necessário para a última posição, a deduplicação e o Pub/Sub.

## Opções consideradas

1. **Redis Streams.** Consumer groups, lista de pendentes por consumidor (PEL), confirmação por mensagem (`XACK`) e retomada de mensagens de consumidores mortos (`XPENDING` e `XCLAIM`). O Redis 8.2+ tem o `XACKDEL`, que confirma e apaga numa só operação; a versão usada aqui é a 8.12.2, onde ele foi conferido. Não acrescenta infraestrutura. A fila mora na memória e depende da persistência configurada no Redis.
2. **RabbitMQ.** Feito para filas de trabalho, com confirmação por mensagem, dead-letter nativo e roteamento flexível. Mas é mais um broker para operar e medir, e o roteamento dele não é necessário aqui.
3. **Kafka.** Log particionado e durável, retenção longa, replay e muitos grupos de consumidores independentes com alta vazão. Mas precisa de broker (KRaft) e de bastante memória numa máquina virtual de 12,6 GB que já roda Postgres, Redis, Prometheus, Grafana e os três papéis. Os pontos fortes dele não são pedidos aqui.

## Decisão

**Redis Streams**, com uma stream `positions` e **dois consumer groups**, que o papel `worker` roda em laços separados:

| Grupo | O que faz | Quando confirma | Depende do Postgres? |
| --- | --- | --- | --- |
| `history` | grava o lote no Postgres | depois de gravar | sim |
| `realtime` | atualiza a última posição e publica no canal da frota ([ADR-011](ADR-011-last-position-and-offline.md)) | depois das operações no Redis | não |

Com um grupo só, o worker teria de escolher uma ordem entre gravar e publicar. Gravando primeiro, o mapa congelaria com o Postgres fora, e a latência de ponta a ponta incluiria o intervalo do lote e o tempo de escrita. Publicando primeiro, o Postgres fora faria as mensagens voltarem até cair na dead-letter. Com dois grupos, o tempo real não depende do banco, e o histórico continua só confirmando depois de gravar.

O funcionamento:

- **Entrada.** A api grava uma entrada por posição aceita, junto com a deduplicação, num script atômico ([ADR-006](ADR-006-ingestion-idempotency.md)).
- **Leitura.** Cada grupo lê em lote (`XREADGROUP COUNT … BLOCK …`).
- **Remoção.** Os dois grupos confirmam com `XACKDEL … ACKED`. A entrada só sai da stream quando todos os grupos confirmaram. Conferido no Redis 8.12.2 em dois casos:
  - os dois grupos já tinham lido a entrada: a confirmação do primeiro a mantém, e a do segundo a apaga;
  - o `history` ainda não tinha lido, que é o caso do Postgres fora: a confirmação do `realtime` mantém a entrada, o `history` ainda consegue lê-la, e ela só sai quando ele confirma.
- **Sem perda ao reiniciar.** Se o worker cair antes de confirmar, a mensagem volta ao mesmo grupo. O insert ignora a repetida (`ON CONFLICT DO NOTHING`), e a última posição não anda para trás. A entrega é "pelo menos uma vez", com efeito idempotente.
- **Retomada.** Ao subir, e depois a cada `PENDING_CLAIM_IDLE_MS`, cada laço lista com `XPENDING … IDLE` as entradas pendentes paradas há mais que esse limite, de qualquer consumidor, e as toma para si com `XCLAIM`. Isso cobre o worker que morreu e também o próprio processo antes de reiniciar. O `XAUTOCLAIM` faria o mesmo num comando só, mas não devolve o número de entregas, que a dead-letter precisa (`src/worker/stream-reader.ts`).
- **Banco fora não é mensagem ruim.** Erro de conexão ou de indisponibilidade do Postgres faz o grupo `history` esperar e tentar de novo com espera crescente. Ele tenta de novo o mesmo lote, sem reler da stream, então isso não conta como entrega. Só contam o erro de dado (classes `22` e `23` do SQLSTATE) e a entrada que não decodifica.
- **Dead-letter.** Quando uma entrada falha por erro de dado na entrega de número `DEAD_LETTER_MAX_DELIVERIES` (padrão 5), o grupo `history` a copia para a stream `positions:dead-letter` e a confirma. A cópia leva `entry-id`, `group`, `deliveries`, `failed-at` e os campos originais. Antes do limite, ela fica pendente e volta pela retomada. O grupo `realtime` só pula a entrada que não decodifica e a confirma: quem guarda a evidência é o `history`. Hoje a dead-letter aparece no log de erro e no `XLEN positions:dead-letter`. A métrica entra na Fase 3.
- **Sem corte por tamanho.** O `XADD` não usa `MAXLEN`. Cortar por tamanho apagaria mensagens ainda não gravadas e quebraria a meta de perda zero. A stream só diminui pelo `XACKDEL`.
- **Persistência do Redis.** `appendonly yes` com `appendfsync everysec`, e `maxmemory-policy noeviction`. Com isso o Redis recusa escrita quando fica sem memória, em vez de apagar dados.
- **Limite de fila.** A api lê o tamanho da stream uma vez por segundo, não por requisição. Acima do limite (padrão 7,2 milhões de entradas, cerca de 1 h de Postgres fora em carga máxima, ≈ 500 MB medidos), ela responde 503 com `Retry-After`. Assim ela nunca aceita o que não conseguiria guardar.

## Consequências

- **O que está garantido.** Reiniciar o worker não perde nada. Se o próprio Redis cair, perde-se até cerca de 1 s de posições aceitas, por causa do `everysec`. Essa diferença fica escrita no README. O `appendfsync always` pode virar um experimento de custo.
- **Postgres fora.** O mapa continua recebendo posições, e só o grupo `history` acumula pendentes. Como a entrada só sai quando os dois grupos confirmam, o tamanho da stream mede exatamente o atraso do histórico, que é o número usado no limite de fila.
- **Ordem.** Dentro da stream, a ordem é a de chegada. A ordem que importa, por `recordedAt`, é tratada na última posição ([ADR-011](ADR-011-last-position-and-offline.md)) e na consulta do histórico, não na fila.
- **Escala.** Uma stream só funciona bem num único nó de Redis. Para Redis Cluster, a stream seria dividida por frota.
- **Quando eu migraria para Kafka:**
  - quando a fila precisar guardar dias, para replay ou reprocessamento;
  - quando houver vários consumidores independentes do mesmo fluxo (analytics, cobrança, alertas);
  - quando o volume de backlog deixar de caber com folga na memória do Redis.

## Pendência da Fase 5: o teto com duas réplicas da api

No [E03a](../experiments/E03-instances.md#e03a-a-segunda-réplica-sobe-o-teto-em-21), uma segunda réplica da api subiu o teto de 18.937 para 22.903 req/s, 21%. A regra registrada antes da bateria diz que menos de 30%, com o host abaixo de 10,5 núcleos, aponta um gargalo compartilhado, e que o mais provável é o Redis.

O que os dados mostram:

- **pela média de 15 s, a api tinha folga:** cada réplica estava com 0,67 a 0,73 núcleo na quebra. Nos picos do `docker stats`, cada uma chegou de 0,90 a 1,05 núcleo;
- **o primeiro sinal foi o k6 descartando iterações,** e o k6 gastou até 5,5 núcleos;
- **o host tinha mais de 8 núcleos ocupados,** numa máquina com 8 de desempenho e 4 de eficiência;
- **a CPU do Redis não tem leitura no ponto da quebra.** O pico da execução foi de 1,1 a 1,5 núcleo, e ele reescreveu o AOF a cada 4 s na mediana.

Então o gargalo não está identificado. Os candidatos são o Redis, o gerador de carga, o host e as paradas do event loop da api que o [E07](../experiments/E07-frameworks.md#o-breakpoint) mostrou fazendo o k6 descartar antes de a api saturar. Isso fica em aberto. A meta é 2.000 posições/s, e uma réplica tem mais de 9 vezes isso. A pendência não muda nada no serviço.

**Como fechar:** um breakpoint com o k6 em outra máquina, gravando a CPU do Redis por ponto da série, o `INFO commandstats` antes e depois, e uma execução com a reescrita do AOF fora da janela. Se o Redis estiver perto de um núcleo na quebra, a saída é dividir a stream e a deduplicação por frota, como a seção Escala já prevê para Redis Cluster.
