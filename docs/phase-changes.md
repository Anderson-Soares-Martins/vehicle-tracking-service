# O que mudou em cada fase em relação ao plano

O plano da Fase 0 está no [README](../README.md) e nos ADRs. Este documento junta, fase por fase, o que mudou durante a implementação e por quê. Cada mudança também está no ADR correspondente.

## Fase 2

Cada mudança está no ADR correspondente, marcado como "revisada na Fase 2".

- **WebSocket com a `ws` direto**, e não pelo `WsAdapter` do Nest ([ADR-001](adr/ADR-001-nestjs-on-fastify.md)).
- **Schema do histórico:** `vehicle_id` em texto, sem FK, e `double precision` em vez de `real` e `smallint` ([ADR-003](adr/ADR-003-postgres-postgis-history.md)).
- **Migrações:** um executor próprio em vez de `node-pg-migrate` ([ADR-009](adr/ADR-009-sql-without-orm.md)).
- **Cadastro:** não há mais cópia no Postgres ([ADR-010](adr/ADR-010-simplified-auth.md)).
- **Contrato:** dois códigos de erro novos, `not_found` e `internal_error`, e a variável `ATTENDANT_JWT_SECRET_FILE` ([ADR-012](adr/ADR-012-public-contract.md)).
- **Desligamento da api:** as conexões keep-alive são drenadas. Sem isso, parar a api sob tráfego às vezes levava `SIGKILL` aos 15 s ([ADR-001](adr/ADR-001-nestjs-on-fastify.md), [ADR-014](adr/ADR-014-libraries-and-runtime-constants.md)).
- **Fila:** a retomada de pendentes usa `XPENDING` e `XCLAIM` em vez de `XAUTOCLAIM`, porque a dead-letter precisa do número de entregas. A entrada que não decodifica também conta para a dead-letter ([ADR-002](adr/ADR-002-redis-streams-queue.md)).
- **Validação:** a autenticação da ingestão ficou num hook `onRequest` do Fastify, e a suíte confere que o token é checado antes do tamanho e do formato do corpo, e o formato antes do 403 ([ADR-008](adr/ADR-008-ingestion-validation.md)).
- **Testes:** o teste de processo do aparato passou a usar um servidor mínimo, porque o serviço agora valida a configuração ao subir. Os testes que precisam mexer por dentro, ou forçar um instante exato, ficaram num projeto novo, `test/integration/`, fora da suíte aprovada na Fase 1 ([ADR-013](adr/ADR-013-blackbox-suite.md)).

## Fase 3

- **Simulador e mapa entraram na Fase 3**, com a sua autorização, junto das métricas. Sem eles, o dashboard só teria dados de teste.
- **Rotas:** a pergunta em aberto foi respondida com ruas reais do OpenStreetMap, baixadas uma vez ([ADR-017](adr/ADR-017-simulator-routes-and-synthetic-fleets.md)).
- **Fila:** o gauge `tracking_queue_pending_messages` conta, por grupo, as entradas entregues e não confirmadas mais as ainda não entregues, em vez do comprimento da stream ([ADR-016](adr/ADR-016-metrics-and-dashboard.md)).
- **Buckets:** o menor bucket da latência ponta a ponta caiu de 50 ms para 5 ms, e o da ingestão de 5 ms para 1 ms, depois que a primeira medição mostrou o Grafana interpolando dentro de um bucket só ([ADR-016](adr/ADR-016-metrics-and-dashboard.md)).
- **Cadastro local:** ganhou as frotas `SIM01` a `SIM10`. Quem já tinha `.local/` mantém os tokens ([ADR-015](adr/ADR-015-local-environment.md)).
- **Mais um container:** o `map`, com nginx, em `127.0.0.1:3500` ([ADR-018](adr/ADR-018-attendant-map.md)).
- **Saída do gateway:** a fila de cada cliente passou a avisar o que envia e o que descarta, para as métricas do WebSocket. O comportamento do cliente lento não mudou, e os 7 testes dele continuam passando.

## Fase 4

- **k6 sem instalar nada:** ele roda num container do compose, no perfil `load`, em vez de `brew install k6`. Isso fecha a pergunta em aberto sobre o k6 ([ADR-019](adr/ADR-019-load-testing-and-profiling.md)).
- **Métricas do k6 por OTLP:** o Prometheus recebe as métricas do k6 pelo receptor OTLP, porque a saída por remote write está obsoleta no k6. O dashboard ganhou uma linha "Gerador de carga (k6)" e a variável `testid`, que separa uma execução da outra ([ADR-016](adr/ADR-016-metrics-and-dashboard.md)).
- **`0x` no lugar do `clinic`:** o `clinic` 13.0.0 sai sem gravar nada no Node 26. Os perfis vêm do `0x` rodando dentro do container, por uma imagem `profiler` e o `docker-compose.profile.yml` ([ADR-019](adr/ADR-019-load-testing-and-profiling.md#profiling)).
- **Event loop:** o número do painel nunca fica abaixo de cerca de 15 ms, por causa da resolução de 10 ms do monitor do Node. A meta de 100 ms foi avaliada sobre esse número, que fica acima do atraso real ([ADR-019](adr/ADR-019-load-testing-and-profiling.md#event-loop-o-que-o-número-quer-dizer)).
- **Critérios antes dos números:** o que conta como "memória estável" no soak e como "quebra" no breakpoint foi escrito em [docs/experiments/load-tests.md](experiments/load-tests.md) antes da primeira execução medida.
- **Sem limite de CPU por papel:** o plano da Fase 0 previa um limite no compose, e ele nunca foi aplicado. Os testes rodaram sem limite, e o [capacity.md](capacity.md) e o [ADR-005](adr/ADR-005-single-codebase-roles.md) foram corrigidos. O teto da api, perto de 0,9 núcleo, vem do event loop único do Node.
- **Conferência do alvo do Prometheus:** no breakpoint r2 da bateria, o alvo do worker respondeu com as métricas da api por 6,5 min. A execução foi descartada e refeita. Agora o runner confere os alvos depois de cada reset e procura troca na janela de cada execução ([ADR-019](adr/ADR-019-load-testing-and-profiling.md#conferência-do-alvo-raspado)).
- **Parada do breakpoint:** a primeira versão parava aos 5.000 descartes acumulados, o que é só 0,3 s de tráfego a 18.000 req/s. Agora ela para quando a api passa 15 s com mais de 1% acima de 150 ms ou 30 s aceitando menos de 90% da rampa ([ADR-019](adr/ADR-019-load-testing-and-profiling.md#breakpoint)).
- **Patamares do `ingest-steady`:** cada patamar agora começa num veículo que o anterior não usou. Antes, a virada de patamar podia gerar uma duplicata de verdade, e gerou uma no r3 ([ADR-019](adr/ADR-019-load-testing-and-profiling.md#regras-comuns)).
- **Sem captura do Grafana no `ingest-spike`:** o pico dura 2 s, menos que a leitura de 5 s do Prometheus, e o painel do r3 mostraria uma fila de 12.500 entradas, quando a leitura direta viu 182.640.

## Fase 5

- **Um método escrito antes:** hipótese, regra de validade e regra de decisão de cada experimento ficaram registradas antes da primeira execução medida, e as mudanças feitas durante as baterias ficaram como notas datadas ([ADR-020](adr/ADR-020-experiment-method.md)).
- **E09 acrescentado:** a fila de conexões da api, que a Fase 4 apontou como uma das causas do pico de volta do túnel ([E09](experiments/E09-listen-backlog.md)).
- **E05 e E06 não feitos,** com o motivo na tabela dos experimentos. Os dois eram opcionais.
- **E03 com duas réplicas, e não N.** O gerador de carga divide a máquina com o serviço, e com duas réplicas da api o k6 já gastou 5,5 núcleos. O E03b rodou antes do E03a ([E03](experiments/E03-instances.md#mudança-registrada-antes-da-bateria)).
- **A carga fixa do E07 passou de 10.000 para 2.000 req/s** durante a bateria, depois de 7 de 9 execuções inválidas. O bloco de 10.000 ficou no documento ([E07](experiments/E07-frameworks.md#mudanças-registradas-durante-a-bateria)).
- **Um alvo do Prometheus por réplica,** pelo DNS do compose, para o E03 ler cada réplica ([ADR-016](adr/ADR-016-metrics-and-dashboard.md#revisão-na-fase-5-um-alvo-por-réplica)).
- **O soak de 4 h ficou de fora** ([Perguntas em aberto](../README.md#perguntas-em-aberto)).

## Depois da Fase 5: o visual do mapa

- **Estilos de mapa:** o padrão passou a ser o Suave, do Stadia Maps, com Escuro, Colorido e OSM num seletor. O Stadia aceita página em `localhost` sem chave. Depois de 8 tiles com erro, o mapa volta sozinho para o OSM ([ADR-018](adr/ADR-018-attendant-map.md#revisão-visual)).
- **Veículos:** seta na cor da frota até o zoom 12, e ônibus visto de cima a partir do 13, ainda desenhados no canvas. Offline fica cinza ([ADR-018](adr/ADR-018-attendant-map.md#revisão-visual)).
- **Painel:** um cartão claro com totais, vazão do último minuto, latência e uma chave por frota.
- **Cache:** o nginx manda `Cache-Control: no-cache`, depois de o navegador misturar o `map.js` antigo com o `index.html` novo.

## Fase 6

- **`npm run demo`:** sobe a stack, abre o mapa e roda o simulador com 200 veículos em `SIM01` e `SIM03`. O `--reset` apaga o estado local antes, porque a última posição não expira e os veículos de execuções anteriores apareceriam cinza ([ADR-015](adr/ADR-015-local-environment.md#revisão-na-fase-6-npm-run-demo)).
- **README:** a demo no topo, uma tabela com os resultados, a seção "o que eu faria em produção" e o diagrama corrigido: as consultas HTTP saem de um cliente do atendente, e não do mapa, que só usa o WebSocket. Este documento saiu do README.
- **Rascunho do post:** fica fora do repositório. O spec pedia `docs/linkedin-post.md`, mas um rascunho de divulgação não é documentação do sistema, e o repositório é público.
