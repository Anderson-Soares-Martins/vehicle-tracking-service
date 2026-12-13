# ADR-005: Um único código, com o papel escolhido por `ROLE`

- **Status:** aceita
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
