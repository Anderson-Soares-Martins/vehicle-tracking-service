# ADR-005: Um único código, com o papel escolhido por `ROLE`

- **Status:** aceita; revisada na Fase 5 (2026-12-13), com o [E03](../experiments/E03-instances.md)
- **Data:** 2026-12-11, revisada na Fase 4 (sem limite de CPU por papel)

## Contexto

A ingestão, o processamento e a entrega têm perfis de carga diferentes:

- a api usa CPU por requisição;
- o worker depende da escrita no banco;
- o gateway depende do número de conexões e de mensagens.

Para medir e escalar cada parte separadamente (E03), elas precisam rodar como processos separados, com limites de CPU próprios. Ao mesmo tempo, elas compartilham domínio, configuração, métricas e clientes de Redis e Postgres.

## Opções consideradas

1. **Três aplicações num monorepo.** A separação fica explícita, mas triplica o ferramental (build, configuração, imagem) e duplica o que é comum.
2. **Um processo só, com tudo dentro.** É o mais simples, mas não dá para escalar nem medir as partes separadamente, e uma parte disputa o event loop com a outra.
3. **`node:cluster`.** Escala uma aplicação em vários processos, mas não separa os papéis.
4. **Um código e uma imagem, com o papel escolhido por variável de ambiente.**

## Decisão

**Opção 4.** O `main.ts` lê `ROLE` (`api`, `worker` ou `gateway`) e sobe o módulo raiz daquele papel:

| Papel | O que roda | Porta HTTP |
| --- | --- | --- |
| `api` | ingestão (`POST /v1/positions`) e consultas (`GET /v1/vehicles/...` e `/v1/fleets/...`) | sim |
| `worker` | os dois grupos da stream: `history` (gravação em lote) e `realtime` (última posição e publicação), mais a detecção de offline | sim, só para `/health`, `/ready` e `/metrics` |
| `gateway` | WebSocket `/v1/stream` | sim, para o WebSocket e para `/health`, `/ready` e `/metrics` |

Todo papel expõe `/health`, `/ready` e `/metrics`, inclusive o worker, que não tem rota de negócio. Sem isso, o Prometheus não teria o que coletar dele.

### O que `/ready` verifica em cada papel

A especificação pede duas coisas ao mesmo tempo: que a ingestão continue aceitando com o Postgres fora, e que o `/ready` reflita o problema. Se o `/ready` da api respondesse 503 com o Postgres fora, um balanceador tiraria a api do ar e a ingestão pararia. Por isso, cada papel só responde 503 pelo que ele precisa para funcionar:

| Papel | 503 quando | Só informado no corpo |
| --- | --- | --- |
| `api` | Redis fora | Postgres fora: a resposta é 200 com `"status": "degraded"` e o componente com problema. As consultas ao histórico respondem 503. |
| `worker` | Redis fora | Postgres fora: o grupo `realtime` continua funcionando, então a resposta é 200 com `"status": "degraded"`. |
| `gateway` | Redis fora | |

## Consequências

- O `docker-compose.yml` sobe a mesma imagem três vezes, com `ROLE` diferente. O plano previa um limite de CPU por serviço, mas ele não foi aplicado: na Fase 4, o `docker inspect` mostra `NanoCpus` 0 e `CpuQuota` 0 nos três papéis, e os testes de carga rodaram sem limite. No teste de quebra, a api parou perto de 0,9 núcleo, pelo event loop único do Node, não por limite do Docker. O E03 aumenta as réplicas de `api` e `gateway` e decide se precisa de limite.
- As métricas levam o rótulo `role`, para o dashboard separar CPU, memória e event loop por papel.
- O desligamento gracioso depende do papel:
  - a api para de aceitar e termina as requisições em andamento;
  - o worker termina o lote atual e confirma só o que gravou;
  - o gateway fecha as conexões com o código 1001, "indo embora", para os clientes reconectarem em outra instância.

## Revisão na Fase 5: o resultado do E03

O [E03](../experiments/E03-instances.md) subiu uma segunda réplica da api e do gateway, sem mudar código. Medianas de 3 execuções por braço:

| Medida | Uma réplica | Duas réplicas | Razão |
| --- | ---: | ---: | ---: |
| api: quebra no breakpoint (req/s oferecidas) | 18.937 | 22.903 | 1,21 |
| api: CPU somada por aceita, nas mesmas vazões (µs) | 47,4 | 59,6 | 1,26 |
| gateway: CPU somada com 500 mapas (núcleos) | 0,876 | 0,85 | 0,97 |
| gateway: p95 até o mapa, por execução (ms) | 92, 8, 13 | 3, 3, 4 | — |

**O que isso diz sobre escalar:**

- **O gateway escala subindo réplicas.** A CPU se divide entre elas, sem custo a mais. O p95 foi menor com duas réplicas em todas as execuções, mas a dispersão com uma não deixa chamar a diferença de distinguível.
- **A api ganha 21% com a segunda réplica nesta máquina.** O que limita depois disso não foi identificado: o Redis, o gerador de carga, o host ou as paradas do event loop da api. A pendência está no [ADR-002](ADR-002-redis-streams-queue.md#pendência-da-fase-5-o-teto-com-duas-réplicas-da-api).
- **Duas réplicas da api gastaram 26% mais CPU por requisição** nas mesmas vazões. A causa não foi isolada: o custo por requisição de um processo cai com a vazão dele, e com duas réplicas parte do trabalho vai para os núcleos de eficiência. Para a meta de 2.000 posições/s, uma réplica tem folga de mais de 9 vezes. A segunda réplica serve a disponibilidade antes de servir a vazão.
- **O limite de CPU por serviço continua sem uso.** O E03 não precisou dele: o teto de uma réplica é o event loop, e não o Docker.
