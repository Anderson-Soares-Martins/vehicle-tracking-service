# ADR-001: NestJS 12 sobre Fastify, com WebSocket pela lib `ws`

- **Status:** aceita; revisada na Fase 2 (2026-12-11) e na Fase 5 (2026-12-13), com o [E07](../experiments/E07-frameworks.md)
- **Data:** 2026-12-11

## Contexto

Havia duas orientações:

- **A especificação do projeto** pede Node, TypeScript e Fastify, "e por que não Express".
- **O boilerplate** (`../boilerplate`) traz a estrutura que eu já uso: NestJS 12 sobre Express, ESM, TypeScript estrito, Vitest, ESLint com `strictTypeChecked` e organização por funcionalidade. Nele, os casos de uso são classes puras e os repositórios são contratos.

O serviço tem três papéis (api, worker e gateway), metas de vazão e latência, e experimentos que trocam uma implementação por outra: polling × SSE × WebSocket, e insert × lote × `COPY`.

Verificado em 2026-12-11:

- o `@nestjs/platform-fastify` 12.6.3 usa o Fastify 5.12.8 e exporta o decorator `@RouteSchema(schema: FastifySchema)`, então dá para usar o JSON Schema nativo do Fastify por rota;
- o `@nestjs/platform-ws` 12.6.3 usa a `ws` 8.23.0.

## Opções consideradas

1. **NestJS sobre Express (o boilerplate como está).** É a estrutura conhecida. Mas o Express não valida o corpo por JSON Schema, e os benchmarks publicados pelos próprios projetos o colocam atrás do Fastify em requisições por segundo. Aqui isso é hipótese até o E07 medir na rota de ingestão.
2. **Fastify puro, aproveitando só o ferramental do boilerplate.** É o mais leve, o flamegraph fica mais fácil de ler e a especificação pede isso. Por outro lado, a composição (quem cria o quê, ciclo de vida, troca de implementação por configuração) teria que ser escrita à mão, e a organização se afastaria do boilerplate.
3. **NestJS sobre o adaptador Fastify.** Mantém a estrutura e a injeção de dependência do boilerplate e usa o Fastify por baixo: o roteador, o parse e a validação por JSON Schema dele.

## Decisão

**Opção 3: NestJS 12 com o `FastifyAdapter`.** O WebSocket usa a lib `ws` direto sobre o servidor HTTP, sem o `WsAdapter` do Nest. Na Fase 0 isso estava em aberto; a escolha foi feita na Fase 2 e está na seção "Revisão na Fase 2".

Os motivos:

- **O framework não é o gargalo nesta meta.** 2.000 requisições por segundo dão 0,5 ms de CPU por requisição num único núcleo ([capacity.md](../capacity.md)). O custo dominante deve estar no parse e na validação do lote, e na ida ao Redis. O Nest acrescenta algumas chamadas de função por requisição, não uma ordem de grandeza.
- **O Fastify responde ao "por que não Express".** O JSON Schema por rota faz parte da validação pedida ([ADR-008](ADR-008-ingestion-validation.md)), e o hook `onRequest` permite autenticar antes de ler o corpo. A diferença de desempenho é medida no E07, não suposta.
- **A injeção de dependência serve aos experimentos.** Trocar polling, SSE e WebSocket, ou insert e `COPY`, vira trocar um provider por configuração, sem `if` espalhado.
- **O boilerplate já resolve o resto.** Módulos por funcionalidade, ciclo de vida (`onModuleDestroy`, `enableShutdownHooks`) para o desligamento gracioso, e testes. Cada papel vira um módulo raiz ([ADR-005](ADR-005-single-codebase-roles.md)).
- **O custo será medido, não suposto.** O experimento E07 compara Nest com Express, Nest com Fastify e Fastify puro na mesma rota de ingestão, com a mesma carga. Se o Nest custar caro, o resultado fica documentado e a decisão é revista.

## Consequências

- O caminho quente da ingestão não usa `class-validator` nem `class-transformer`. O formato é validado pelo JSON Schema do Fastify, e as regras de cada posição por funções puras do domínio. Instanciar 500 objetos decorados por requisição custaria CPU sem necessidade.
- O boilerplate continua intocado. O projeto parte de uma cópia dele e troca o `@nestjs/platform-express` pelo `@nestjs/platform-fastify`.
- O flamegraph terá uma camada a mais, a do Nest. Isso fica visível no E07.
- O gateway usa um `WebSocketServer` da `ws` preso ao servidor HTTP do Fastify, criado dentro de um provider do Nest. O Nest cuida só do ciclo de vida dele.

## Revisão na Fase 2

**WebSocket: `ws` direto, sem o `WsAdapter`.** O gateway cria um `WebSocketServer({ noServer: true })` e trata o evento `upgrade` do servidor HTTP (`src/gateway/stream-server.ts`). Os motivos:

- **O controle de cliente lento precisa do socket cru.** Ele usa o `bufferedAmount`, o callback de escrita do `send` e o fechamento com 1013 e 1001 (`src/gateway/outbox.ts`). Com o `WebSocketServer` no próprio código, o socket está à mão.
- **A recusa do handshake fica num lugar só.** Caminho errado dá 404 e token inválido dá 401, como resposta HTTP com o JSON `{ error: { code, message } }` ([ADR-012](ADR-012-public-contract.md)), escrita no socket antes do upgrade. O `verifyClient` da `ws` também permitiria corpo e cabeçalhos próprios na recusa (conferido em `node_modules/ws/lib/websocket-server.js`), então este motivo pesa menos que o anterior.
- O `WsAdapter` e o `@SubscribeMessage` não foram experimentados. Os pacotes nem chegaram a ser instalados, porque os dois motivos acima já bastavam.
- **Duas dependências a menos:** `@nestjs/websockets` e `@nestjs/platform-ws`.

**O que o adaptador do Fastify exigiu**, conferido rodando a suíte:

- **Erros do Fastify nem sempre chegam como `HttpException`.** O Nest embrulha alguns, mas o erro de validação do JSON Schema (`FST_ERR_VALIDATION`) chega ao filtro global como um `Error` comum com `statusCode`. O filtro (`src/http/error-envelope.filter.ts`) trata os dois casos e traduz a mensagem do Ajv para o português. Sem isso, os 20 testes de corpo inválido recebiam 500.
- **Só JSON entra.** O Fastify aceita `text/plain` por padrão, e o Nest registra também `application/x-www-form-urlencoded`. Os dois parsers são removidos ao subir, e qualquer outro tipo dá 415, como pede o contrato.
- **Tipos estritos.** O Ajv do Fastify converte tipos por padrão (`"12"` vira `12`). Ele roda com `coerceTypes: false`, como fixado no [ADR-012](ADR-012-public-contract.md).

**Desligamento: drenar as conexões keep-alive.** Achado parando a api com `docker compose stop` sob tráfego contínuo: em parte das vezes ela levava `SIGKILL` aos 15 s, e numa rodada com prazo maior demorou cerca de 72 s. O `close()` do Nest fecha o servidor HTTP antes do Redis e do Postgres, e o `server.close()` do Node espera todas as conexões. As conexões ociosas no instante do sinal são fechadas na hora. Mas uma requisição em andamento recebe a resposta com `keep-alive`, e a conexão dela fica aberta até o `keepAliveTimeout`, que no Fastify é de 72 s por padrão (`node_modules/fastify/lib/config-validator.js`).

| Opção | Prós | Contras |
| --- | --- | --- |
| `forceCloseConnections: true` | uma linha | corta as respostas em andamento: o cliente vê reset sem saber se a posição entrou |
| Baixar o `keepAliveTimeout` | uma linha | a espera encolhe mas continua, e com um keep-alive mais curto que o tempo ocioso do balanceador, ele reusa conexões que a api já fechou |
| **Drenar** | responde quem está em andamento e fecha logo | um provider de cerca de 30 linhas |

A escolha foi **drenar** (`src/http/connection-drain.ts`). Quando o fechamento começa, toda resposta sai com `Connection: close`, e um prazo de 10 s ([ADR-014](ADR-014-libraries-and-runtime-constants.md)) fecha à força o que sobrar, como um cliente que nunca termina de mandar o corpo. O teste está em `test/integration/graceful-shutdown.spec.ts`: o Redis fica lento pelo Toxiproxy, uma requisição está em andamento no SIGTERM, e ela recebe 202 com `Connection: close`, e o processo termina sem `SIGKILL`. Depois da correção, dez paradas pelo host e seis dentro da rede do compose saíram com código 0, todas em menos de 1 s. Os números estão no [ADR-014](ADR-014-libraries-and-runtime-constants.md).

## Revisão na Fase 5: o resultado do E07

O [E07](../experiments/E07-frameworks.md) comparou a rota de ingestão em três servidores, com o mesmo código de domínio. Medianas de 3 execuções por braço:

| Medida | Nest com Fastify | Fastify puro | Nest com Express |
| --- | ---: | ---: | ---: |
| CPU da api por requisição a 2.000 req/s (µs) | 79,8 | 77,3 | 94,4 |
| p99 a 2.000 req/s (ms) | 2,46 | 2,49 | 2,73 |
| Quebra no breakpoint (req/s oferecidas) | 16.907 | 16.933 | 16.919 |

**Decisão: o Nest com Fastify continua.**

- **A camada do Nest custa perto de 2,5 µs por requisição** sobre o Fastify puro, 3% da CPU, dentro da dispersão de 6%. A regra pedia 30% para trocar.
- **O Express custou 18% mais CPU por requisição,** acima da dispersão. Ele não é candidato.
- **Os três quebraram no mesmo lugar.** A dispersão do breakpoint foi de 29% a 41%, por paradas do event loop da api que apareceram nos três braços e cuja causa não foi encontrada ([E07](../experiments/E07-frameworks.md#o-bloco-de-10000-reqs)).

A frase da decisão, "em 2.000 req/s o framework não é o gargalo", fica confirmada: a 2.000 req/s, a api inteira gastou 0,16 núcleo.

**Uma mudança de método.** A carga fixa do E07 foi registrada a 10.000 req/s e passou a 2.000 durante a bateria, porque 7 das 9 execuções a 10.000 saíram inválidas pelas paradas. A nota está no [ADR-020](ADR-020-experiment-method.md#decisões).
