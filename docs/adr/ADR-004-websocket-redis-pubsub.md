# ADR-004: WebSocket com a lib `ws` e Redis Pub/Sub para escalar o gateway

- **Status:** proposta, aguardando aprovação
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
