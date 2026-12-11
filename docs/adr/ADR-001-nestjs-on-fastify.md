# ADR-001: NestJS 12 sobre Fastify, com WebSocket pela lib `ws`

- **Status:** proposta, aguardando aprovação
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

**Opção 3: NestJS 12 com o `FastifyAdapter`.** O WebSocket usa a lib `ws`, pelo `WsAdapter` do `@nestjs/platform-ws`, ou direto sobre o servidor HTTP se o adaptador esconder o `bufferedAmount` que o controle de cliente lento precisa. Isso é conferido na Fase 2.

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
- Se o `WsAdapter` não expuser o que o controle de cliente lento precisa, o gateway usa um `WebSocketServer` da `ws` preso ao servidor HTTP do Fastify, criado dentro de um provider do Nest.
