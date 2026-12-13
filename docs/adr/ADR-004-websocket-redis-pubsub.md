# ADR-004: WebSocket com a lib `ws` e Redis Pub/Sub para escalar o gateway

- **Status:** aceita; revisada na Fase 5 (2026-12-13), com o [E01](../experiments/E01-polling-sse-websocket.md), o [E04](../experiments/E04-broadcast-vs-fleet.md) e o [E03](../experiments/E03-instances.md)
- **Data:** 2026-12-11

## Contexto

Cada atendente acompanha uma ou mais frotas num mapa. Ele precisa:

- receber uma foto inicial (`snapshot`) e depois cada nova posição, com p95 abaixo de 1 s desde `recordedAt`;
- trocar de frota sem reconectar;
- ser avisado quando um veículo fica offline.

A meta é de 500 mapas, o que daria cerca de 100.000 mensagens por segundo se cada mapa assinar uma frota ([capacity.md](../capacity.md)). O gateway precisa rodar em várias instâncias ao mesmo tempo, e um cliente lento não pode fazer a memória do servidor crescer sem limite.

Esta é a pergunta que surgiu na conversa com o avaliador: REST ou WebSocket? A resposta aqui é decidir e, depois, medir as alternativas (E01).

## Opções consideradas

1. **Polling HTTP.** É o mais simples e passa por qualquer proxy. Mas cada mapa busca a frota inteira a cada intervalo, mudando algo ou não (≈ 14 MB/s para 500 mapas). O atraso médio é a metade do intervalo, 2,5 s para 5 s, o que estoura a meta de 1 s.
2. **Server-Sent Events.** É HTTP comum, só servidor → cliente, com reconexão automática no navegador. Mas trocar de frota exige outra requisição. No HTTP/1.1, o navegador limita as conexões por domínio (6), o que pesa com várias abas.
3. **WebSocket com a `ws`.** Canal nos dois sentidos, com assinatura e cancelamento na mesma conexão. Cada mensagem do servidor leva só 2 a 4 bytes de cabeçalho de frame (4 para a `position`, de 158 bytes), contra centenas de bytes de cabeçalhos HTTP por requisição no polling. O `bufferedAmount` mostra quanto falta enviar a cada cliente, o que permite controlar o cliente lento, e o ping/pong é nativo. Precisa cuidar de reconexão e autenticação no cliente.
4. **Socket.IO.** Traz salas, reconexão, fallback e adaptador para Redis prontos. Mas tem protocolo próprio sobre o WebSocket, exige a biblioteca no cliente e esconde a fila de envio. Isso atrapalha medir e controlar o cliente lento.

## Decisão

**WebSocket com a `ws`, e Redis Pub/Sub com um canal por frota (`fleet:{fleetId}`).**

- **Inscrição sob demanda.** O gateway assina o canal de uma frota quando o primeiro cliente local pede aquela frota, e cancela quando o último sai. Uma instância só recebe do Redis as frotas que alguém conectado nela acompanha.
- **Snapshot.** Ao assinar, o cliente recebe um `snapshot` com a última posição e o estado online ou offline de cada veículo das frotas, lidos do Redis ([ADR-011](ADR-011-last-position-and-offline.md)). Depois recebe `position`, `vehicle_offline` e `vehicle_online`.
- **Permissão.** Pedir uma frota sem permissão responde `error` e mantém a conexão. As frotas permitidas vêm do token do atendente ([ADR-010](ADR-010-simplified-auth.md)).
- **Heartbeat.** Um ping a cada intervalo configurável. A conexão que não responder ao pong é derrubada.
- **Cliente lento.** Quando o `bufferedAmount` de um cliente passa de um limite configurável, o gateway deixa de enfileirar mensagens para ele. Guarda só a posição mais recente de cada veículo e envia quando o buffer esvaziar. Cada posição substituída conta em `tracking_ws_messages_dropped_total`. Se o buffer continuar acima de um limite duro por tempo demais, a conexão é fechada com o código 1013, "tente mais tarde", e o cliente reconecta e recebe um `snapshot` novo.
- **Perda no Pub/Sub.** O Redis Pub/Sub entrega no máximo uma vez: se o gateway perder a conexão com o Redis, as mensagens daquele intervalo se perdem. Ao reconectar, o gateway manda um `snapshot` novo aos clientes, e assim o mapa volta a ficar consistente.

Polling e SSE serão implementados atrás de uma configuração, só para o E01 medir CPU, requisições, bytes e latência das três formas.

## Consequências

- O mapa nunca "volta no tempo": o worker só publica o que avançou a última posição ([ADR-011](ADR-011-last-position-and-offline.md)).
- A latência de ponta a ponta é medida em dois pontos: no gateway, no momento do envio (`tracking_e2e_latency_seconds`), e no cliente, pela página do mapa.
- Em Redis Cluster, o Pub/Sub comum é repassado a todos os nós. A alternativa nesse caso é o Pub/Sub particionado (`SPUBLISH`/`SSUBSCRIBE`), que fica registrada para produção.

## Revisão na Fase 5: o resultado do E01 e do E04

O [E01](../experiments/E01-polling-sse-websocket.md) mediu as três formas com 500 mapas, 50 por frota, e 10.000 veículos mandando a cada 5 s. Medianas de 3 execuções:

| Medida | WebSocket | SSE | Polling a cada 5 s |
| --- | ---: | ---: | ---: |
| CPU de api + gateway + Redis, menos a base (núcleos) | 0,81 | 0,83 | 0,26 |
| MB/s recebidos pelos mapas, com cabeçalhos | 23,4 | 24,3 | 20,2 |
| p95 até o mapa (ms) | 6 | 5 | 4.754 |
| Requisições/s | 0 | 0 | 100 |

**Decisão: o WebSocket continua o padrão, com assinatura por frota.**

- **O SSE gastou o mesmo que o WebSocket,** dentro da dispersão. A regra pedia pelo menos 20% menos CPU. O código do SSE fica atrás de `SSE_ENABLED`, desligado.
- **O polling foi o mais barato para o servidor,** com 67% menos CPU que o WebSocket, e o mais lento: p95 de 4,75 s. Não é candidato a padrão, porque não cumpre a meta de 1 s por construção. Fica documentado como alternativa para quem aceita segundos de atraso.
- **A assinatura por frota fica.** No [E04](../experiments/E04-broadcast-vs-fleet.md), com 50 mapas, mandar toda frota do token a todo mapa custou 5,47 vezes a CPU do gateway e 10 vezes os bytes, contra o limite de 20%. O modo `broadcast` fica só como flag de experimento (`FANOUT_MODE`).

**Duas previsões das opções consideradas que os números corrigem.** O texto original fica acima, como foi escrito.

- **A opção 1 estimava ≈ 14 MB/s para o polling.** Medido na interface dos mapas, com todos os cabeçalhos, foram 20,2 MB/s.
- **A opção 3 dava ao WebSocket a vantagem de 2 a 4 bytes de frame, contra centenas de bytes de cabeçalho HTTP no polling.** Por posição, o polling trafegou menos: 202 bytes, contra 234 do WebSocket. O frame é pequeno, mas cada mensagem do WebSocket saiu, ao que tudo indica, no seu próprio pacote, com uns 66 bytes de cabeçalho Ethernet, IP e TCP. O polling divide os cabeçalhos entre as 1.000 posições de uma resposta.

**O que o custo do gateway mostra.** No E04, o gateway gastou perto de 7 µs de CPU por mensagem enviada. Na mesma vazão de 100.000 mensagens/s, a CPU dele foi parecida com 50 mapas (E04) e com 500 (E01): o que pesa é o número de mensagens, e não o de conexões. O profiling da Fase 4 já apontava a escrita no socket ([profiling](../experiments/profiling.md#gateway-com-500-monitores)). Juntar as posições de um intervalo numa mensagem, ou usar `cork()` no socket durante um lote, cortaria ao mesmo tempo a CPU e os bytes por posição. Isso não foi medido e fica como o próximo passo, antes de qualquer troca de formato (o E05, MessagePack, não foi feito por esse motivo).

**Mais gateways ([E03b](../experiments/E03-instances.md#e03b-dois-gateways-dividem-a-cpu)).** Com os mesmos 500 mapas divididos entre dois gateways, cada um assinando todas as frotas, a CPU somada ficou igual à de um gateway só (razão 0,97). Cada réplica gastou metade. Decodificar as 2.000 posições/s do Redis em cada réplica custa pouco perto da escrita das mensagens. O p95 até o mapa foi menor com dois gateways em todas as execuções (3 a 4 ms, contra 8 a 92 ms), mas a dispersão com um gateway não deixa chamar a diferença das medianas de distinguível. Dividir as frotas entre gateways no balanceador não é necessário nesta escala.

**Quando rever:** se o mapa aceitar atraso de segundos, o polling custa menos ao servidor. Se o número de mapas por frota crescer muito, juntar mensagens passa a valer mais que trocar o transporte.
