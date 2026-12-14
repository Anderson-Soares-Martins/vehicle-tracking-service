# Rascunho de post para o LinkedIn

Rascunho. Cada número vem de um experimento deste repositório: [E01](experiments/E01-polling-sse-websocket.md), [E09](experiments/E09-listen-backlog.md) e [E08](experiments/E08-hypertable.md). Antes de publicar, troque `[link do repositório]` pelo endereço público.

---

Construí um serviço de rastreamento de ônibus em tempo real para responder uma pergunta: quanto custa cada decisão de arquitetura, medido, e não suposto?

A meta: 10.000 veículos mandando posição a cada 5 s, 2.000 posições por segundo, entregues aos atendentes num mapa. NestJS sobre Fastify, Redis Streams, PostgreSQL com PostGIS e WebSocket. Cada alternativa virou um experimento, com a hipótese escrita antes, 3 execuções por braço e a mediana.

Três coisas que os números me ensinaram:

**1. O polling foi o mais barato para o servidor.**
Com 500 mapas, consultar a cada 5 s gastou 67% menos CPU do servidor que o WebSocket: uma resposta leva 1.000 posições numa escrita, e o WebSocket faz 1.000 escritas. O preço é a latência, com p95 de 4,75 s até o mapa, contra 6 ms. O WebSocket ficou, porque a meta era 1 s. O SSE custou o mesmo que o WebSocket, dentro do ruído.

**2. Aumentar a fila de conexões só mudou a espera de lugar.**
Num pico de 5.000 ônibus voltando de um túnel ao mesmo tempo, a fila de conexões do Node (511) transbordava, com resets e 1 s de espera para conectar. Com 4.096, os resets sumiram, e o p95 da conexão caiu de 1.054 ms para 7,8 ms. Mas o p95 da requisição foi de 454,5 ms para 1.621,6 ms, e a rajada terminou quase no mesmo tempo (2,1 s e 2,27 s). O gargalo era um event loop só. O padrão ficou.

**3. Dado sintético com a forma errada dá a resposta errada.**
Na tabela comum contra a hypertable do TimescaleDB, a compressão deu 2,32 vezes, abaixo das 3 que eu pedia. Só que a carga tinha 17 linhas por veículo em cada chunk, e a produção teria 720. Numa execução com essa densidade, a compressão deu 18,64 vezes. A tabela comum ficou, pela regra escrita antes, e o motivo principal para o TimescaleDB, apagar o histórico vencido por chunk, ficou registrado como o que falta medir.

Limitações: tudo rodou numa máquina só, um Apple M4 Pro, com o gerador de carga dividindo a CPU com o serviço. O polling só foi medido a 5 s, e a execução com a densidade de produção é uma só.

Código, ADRs e o JSON de cada execução: [link do repositório]

#backend #nodejs #redis #postgresql
