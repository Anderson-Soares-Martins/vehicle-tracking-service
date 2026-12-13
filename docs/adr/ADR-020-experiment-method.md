# ADR-020: Método dos experimentos da Fase 5

- **Status:** aceita
- **Data:** 2026-12-13 (Fase 5)

## Contexto

A seção 9 da especificação pede, para cada experimento, um documento com hipótese, setup, método, resultados, conclusão e limitações. Pede também uma variável por vez, hardware e versões registrados, e a mediana de pelo menos 3 execuções. Um resultado que contrarie a hipótese deve ser documentado, e não escondido.

Com 3 execuções por braço, a mesma máquina gerando a carga e rodando o serviço, e decisões tomadas a partir dos números, o risco maior é escolher a régua depois de ver o resultado. Este ADR fixa como os experimentos são feitos, para que todos sigam a mesma regra.

## Decisões

**1. Hipótese e regras escritas antes da primeira execução medida.** Cada documento em `docs/experiments/` registra a hipótese, a regra de validade e a regra de decisão, com a data, antes da bateria. Um piloto pode calibrar o tamanho da carga, mas fica em `raw/<experimento>/pilots/` e não entra nos resultados. Quando os números contrariam a hipótese, o documento diz isso. Quando o próprio texto registrado antes estava errado, a correção vem como nota, e o texto original fica ([E02](../experiments/E02-history-write-modes.md#conclusão)).

> **Nota de 2026-12-13, durante a bateria do E07.** Na carga fixa do [E07](../experiments/E07-frameworks.md), a 10.000 req/s, 7 das 9 execuções saíram inválidas por iterações descartadas no k6. Nas execuções que descartaram mais, o event loop da api parou por centenas de milissegundos, sem GC longo e sem nada registrado no Redis ou no Postgres. Com 1.000 VUs prontos, o k6 cobre 100 ms de espera nessa taxa; uma parada maior faz o k6 descartar iterações. Conexões de 1 s apareceram em execuções que descartaram e numa que não descartou, e não explicam o descarte. Os números estão no [E07](../experiments/E07-frameworks.md#o-bloco-de-10000-reqs). O que tentei e o que mudou:
>
> - **mais VUs no k6 piorou.** Um teste de 3 min de cada braço, com 5.000 VUs prontos, descartou dezenas de milhares de iterações, com o k6 disputando CPU com a api. Uma execução de controle logo depois, com o pool padrão, voltou ao padrão da bateria. Mais folga no gerador não resolve, e a mudança foi desfeita;
> - **a carga de fora da bateria não explica.** O runner grava a CPU dos containers que não são do projeto, e ela ficou baixa durante as 9 execuções. Um banco de outro projeto passou a usar perto de 1 núcleo, de forma intermitente, depois das 18:38 UTC. Isso entra nas limitações das execuções que pegou;
> - **a carga fixa do E07 passa a 2.000 req/s,** a taxa que o [ADR-001](ADR-001-nestjs-on-fastify.md) afirma, com a frota do E01: 10.000 veículos a cada 5 s. Hoje, essa carga teve 17 execuções válidas em 18, no E01 e no E04;
> - **a regra de validade não muda:** nenhuma iteração descartada;
> - **as 9 execuções a 10.000 req/s ficam no documento,** como bloco abandonado. As 9 novas são feitas como um bloco, e não só as que faltam, porque refazer só as inválidas escolheria as execuções sem parada;
> - **o teste rápido passa a durar o mesmo que a bateria.** O do E07 tinha 30 s de carga fixa e não pegou o problema.

**2. Uma variável por experimento, e o runner confere o braço dentro do container.** Cada braço muda uma variável de ambiente, o ponto de entrada ou o número de réplicas. O runner lê o valor no container que rodou: `printenv` no worker e no gateway, imagem e comando pelo `docker inspect` na api, o `backlog` lido no socket e a forma da tabela no próprio Postgres. Uma execução que não prova o braço não vale.

**3. Três execuções por braço, em ordem intercalada, com a mediana.** A ordem é A, B; depois B, A; depois A, B, para nenhum braço ficar sempre no mesmo lugar. O relatório mostra cada execução e a dispersão ((máx. − mín.) ÷ mediana). Uma diferença menor que a dispersão é relatada como não distinguível.

**4. Estado zerado antes de cada execução.** `TRUNCATE` do histórico, `FLUSHALL` no Redis e os containers recriados com o braço.

**5. Execução inválida é refeita, e a válida fica.** A inválida vai para `raw/invalidated/<experimento>/`, e o documento diz por quê. Uma execução válida, mas fora da curva, fica na tabela e é comentada ([E02](../experiments/E02-history-write-modes.md#uma-execução-fora-da-curva)). Tirar só as que atrapalham seria escolher o resultado.

**6. Os números saem dos JSONs, por script.** Cada execução grava um JSON em `docs/experiments/raw/`, versionado. As tabelas e os gráficos de cada documento são gerados por `scripts/experiments/eXX-report.mjs` a partir desses JSONs, e nenhum número é copiado à mão. Os gráficos são SVG gerados sem dependência ([`scripts/lib/svg-chart.mjs`](../../scripts/lib/svg-chart.mjs)).

**7. Teste rápido de cada caminho novo antes da bateria.** Uma execução curta de cada runner ou opção nova, gravada em `.local/experiments/smoke/` e fora dos resultados. A conferência olha os campos que o relatório vai ler, e não só se o comando terminou. Foi assim que apareceu a espera de 900 s antes de cada breakpoint do E03, quando o número de réplicas mudava entre uma execução e outra. Antes desse passo existir, um erro do runner custou 1 h de bateria no E02 ([Execuções descartadas](../experiments/E02-history-write-modes.md#execuções-descartadas)).

**8. Baterias seguidas, sem mexer no que elas executam.** As baterias rodam em sequência por um script. Durante elas, não rodo build nem a suíte de testes, e não edito nada que a bateria em curso executa: os scripts `.sh`, o runner em uso, `load/`, o compose e o Dockerfile. Os scripts de relatório, que só leem os JSONs, foram escritos e conferidos durante as baterias. Comandos curtos, como o teste de um arquivo ou uma consulta num banco descartável, rodaram nos intervalos entre execuções, fora da janela medida. Os que rodaram dentro de uma janela, ou sem que eu saiba se caíram nela, entram nas limitações do experimento. Dentro das janelas também rodaram o monitor que lê o log da bateria (`tail -F` com `grep`) e, em algumas, laços de espera de 2 s; cada documento diz quais.

## Onde fica o código que só existe para um experimento

O E07 compara a rota de ingestão em três servidores. Dois deles não são o serviço.

| Opção | Prós | Contras |
| --- | --- | --- |
| Dentro de `src/`, escolhido por variável | uma imagem só | código morto no serviço, e o Express viraria dependência de produção |
| **Em `experiments/`, compilado numa imagem própria** | o serviço e a imagem `:local` não mudam; o mesmo código de domínio (`src/api/ingestion`) é importado pelos três | mais um estágio no Dockerfile e mais um `tsconfig` |
| Outro repositório | separação total | o código de domínio seria copiado, e a comparação mediria cópias |

**Escolha: `experiments/`.** O estágio `experiments` do Dockerfile compila `src/` e `experiments/` para `dist-experiments/` (`tsconfig.experiments.json`), na imagem `vehicle-tracking-service:experiments`. Os três braços do E07 rodam nessa imagem, inclusive o Nest com Fastify, para a imagem não ser a diferença. O teste de caixa-preta `test/blackbox/frameworks.spec.ts` prova que os três respondem igual: mesmos códigos, mesma mensagem de erro e as mesmas métricas.

## Consequências

- As baterias levaram de 5 min (E09) a pouco mais de 2 h (E02). A Fase 5 ocupou a máquina das 12:17 às 21:19 UTC de 2026-12-13, com intervalos.
- Com 3 execuções, só diferenças maiores que a dispersão aparecem. Os documentos dizem quando a diferença ficou abaixo disso.
- A carga e o serviço dividem as 12 CPUs. Cada execução grava a CPU de cada container, e o documento diz quando o limite foi a máquina, e não o serviço.
- **A VM também roda containers de outros projetos.** O runner de carga grava a CPU somada deles em cada execução. Um banco de outro projeto passou a usar perto de 1 núcleo, de forma intermitente, a partir das 18:38 UTC. O runner de stream e o de drenagem não gravam essa CPU; ela foi amostrada antes e depois de cada bloco, e os documentos dizem quais execuções pegaram o banco ocupado.
- **O Redis reescreve o AOF com frequência sob carga.** Com `auto-aof-rewrite-percentage` 100 e mínimo de 64 MB, o padrão, ele reescreveu a cada 20 s na carga de 2.000 req/s e a cada 4 s na mediana durante os breakpoints do E03, pelo log dele. Cada reescrita abre um processo filho. É um achado, e não uma causa demonstrada de nada.
- **A api teve paradas de event loop sem causa encontrada,** de até 447 ms, nos três braços do E07. Elas invalidaram o bloco de 10.000 req/s e aumentaram a dispersão dos breakpoints ([E07](../experiments/E07-frameworks.md#o-bloco-de-10000-reqs)). Qualquer breakpoint desta fase carrega esse ruído.
