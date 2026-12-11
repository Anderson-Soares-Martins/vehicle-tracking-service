# ADR-013: Suíte de caixa-preta com Testcontainers, Toxiproxy e processos reais

- **Status:** aceita; revisada na Fase 2 (2026-12-11)
- **Data:** 2026-12-11

## Contexto

A especificação pede uma suíte de caixa-preta, escrita antes da implementação, que fale com o sistema só pelas interfaces públicas (HTTP e WebSocket), com a infraestrutura subindo por Testcontainers ou docker compose. Vários cenários mexem no sistema durante o teste:

- derrubar o worker no meio da ingestão e religá-lo;
- deixar o Postgres lento, ou fora;
- tirar o Redis do ar;
- rodar dois gateways ao mesmo tempo.

Na máquina de desenvolvimento já rodam outros serviços (um compose na porta 8080 e outros Postgres), e os testes não podem colidir com eles.

## Opções consideradas

1. **docker compose com as imagens do próprio serviço.** É o mais parecido com a produção. Mas cada mudança de código exige reconstruir a imagem, o que deixa o ciclo do test-first lento. As portas fixas podem colidir com o que já roda, e derrubar e religar serviços com `docker stop` é lento.
2. **Testcontainers para Postgres e Redis, e o serviço rodando como processos Node a partir do `dist/`.** O ciclo é rápido e as portas são aleatórias. O próprio teste controla os processos: mata o worker com `SIGKILL` e o religa.
3. **O módulo de testes do Nest, dentro do processo do teste.** É o mais rápido, mas não é caixa-preta, e não dá para ter dois gateways nem matar o worker.

Para simular a falha do Postgres e do Redis:

- **parar o container:** ao religar, a porta mapeada pode mudar, e não existe "lento";
- **Toxiproxy entre o serviço e cada dependência:** desligar o proxy corta as conexões abertas e recusa as novas, como numa queda real; um "tóxico" de latência simula a lentidão. Os containers continuam de pé.

## Decisão

**Opção 2, com Toxiproxy.**

- **Ambiente por arquivo de teste.** Cada arquivo sobe Postgres, Redis e Toxiproxy (em cerca de 5 s) e os processos `api`, `worker` e `gateway`. Assim nenhum estado vaza de um arquivo para outro: a stream, os pendentes de um worker morto e o conjunto de offline começam vazios. Os arquivos rodam em sequência, para os testes de tempo (menos de 1 s até o mapa) não disputarem CPU.
- **Tempos encurtados por configuração:**
  - offline em 3 s, com varredura a cada 250 ms;
  - retomada de pendentes depois de 1 s;
  - heartbeat a cada 500 ms;
  - lote do histórico a cada 100 ms.

  Os nomes das variáveis estão no [ADR-012](ADR-012-public-contract.md).
- **Cadastro e tokens gerados pelo teste.** O teste gera o arquivo de cadastro (`REGISTRY_FILE`, só com os hashes dos tokens, [ADR-010](ADR-010-simplified-auth.md)) e assina os JWTs com o segredo que ele mesmo passa ao serviço. Não há passo de semente antes dos testes.
- **Schema.** O serviço aplica as próprias migrações ao subir ([ADR-009](ADR-009-sql-without-orm.md)), e a suíte não roda nada antes.
- **Espera pelo processo.** Só pelo `/health`, não pelo `/ready`, para a suíte não depender da rota que ela mesma testa.
- **Sentinela.** Para provar que posições antigas foram processadas sem gerar mensagem, o teste manda duas posições-marcador de outro veículo e espera as duas no WebSocket. Com um único worker, o grupo `realtime` lê a stream em ordem. Quando o segundo marcador chega, tudo o que foi enviado antes do primeiro já passou.
- **Isolamento das interfaces.** Os testes não importam nada de `src/` nem de `dist/`, e uma regra do ESLint garante isso.
- **Processos órfãos.** Cada processo do serviço sobe com um gancho (`test/support/exit-with-parent.mjs`) que o encerra se o processo do teste morrer.
- **O aparato também é testado.** `npm run test:harness` verifica, fora da suíte do contrato:
  - o assinador de JWT, contra o vetor de referência do jwt.io;
  - o proxy, cortando e atrasando o Redis e o Postgres;
  - o processo, morto e religado na mesma porta. Desde a Fase 2, esse teste sobe um servidor mínimo (`test/harness/fixtures/health-server.mjs`) em vez do serviço, porque o serviço valida a configuração e não sobe sem Redis e cadastro;
  - o cliente WebSocket, com ping e pong.

  Sem isso, na Fase 1, uma falha do próprio aparato se confundiria com "ainda não implementado".

## Consequências

- **Tempo.** Na Fase 1, contra o esqueleto, a suíte rodava em cerca de 45 s, quase todo ele subindo containers. Na Fase 2, com a implementação, ela roda em 71 a 75 s (95 testes, duas rodadas), porque os testes que esperam (offline, retomada de pendentes, volta das dependências) somam tempo. Na Fase 3, com o arquivo de métricas, ela passou a 97 a 111 s (103 testes, duas rodadas). O primeiro download das imagens soma cerca de 4,1 GB, quase tudo da imagem do Postgres (3,86 GB, [ADR-003](ADR-003-postgres-postgis-history.md)).
- **Docker.** Com OrbStack ou Docker Desktop, o `DOCKER_HOST` vem do contexto atual do Docker, automaticamente (`test/support/docker-environment.ts`).
- **O que a caixa-preta não cobre, e onde é coberto:**

  | Comportamento | Por que fica fora | Onde é coberto |
  | --- | --- | --- |
  | Cliente lento (coalescência e fechamento com 1013) | encher o buffer de envio de um socket local depende do tamanho dos buffers do sistema operacional, e o teste ficaria instável | `src/gateway/outbox.spec.ts`, com socket falso e relógio falso (Fase 2), e cenário `ws-fanout` com clientes lentos (Fase 4) |
  | Dead-letter | um erro de dado não chega ao worker pelas interfaces públicas, porque a validação barra antes | `test/integration/dead-letter.spec.ts` (Fase 2): o worker real, com uma entrada que o Postgres recusa e outra que não é JSON postas direto na stream; e o Postgres fora, que não pode contar como tentativa |
  | Desligamento com uma requisição em andamento | depende de o SIGTERM chegar no meio de uma requisição; a suíte aprovada na Fase 1 não foi alterada para isso | `test/integration/graceful-shutdown.spec.ts` (Fase 2): o Redis fica lento pelo Toxiproxy, a requisição recebe 202 com `Connection: close`, e o processo termina sem `SIGKILL` |
  | Métricas específicas | ficaram para a Fase 3 | `test/blackbox/metrics.spec.ts` (Fase 3, 8 testes): lê o `/metrics` de cada papel pelo HTTP, como o Prometheus, e confere os contadores depois de cada ação. Os descartes do cliente lento ficam em `src/gateway/outbox.spec.ts`, e a dead-letter em `test/integration/dead-letter.spec.ts` |
- **Os testes de tempo são de funcionamento, não de desempenho.** "Menos de 1 s até o mapa" num teste com um veículo só prova que o caminho não tem espera embutida. A latência sob carga é medida na Fase 4.
