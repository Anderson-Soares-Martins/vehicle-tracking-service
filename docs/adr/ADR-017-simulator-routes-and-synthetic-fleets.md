# ADR-017: Simulador, rotas reais do OpenStreetMap e frotas sintéticas

- **Status:** aceita
- **Data:** 2026-12-11 (Fase 3)

## Contexto

O RF05 pede um simulador em Node, chamado por `npm run simulate -- --vehicles 1000 --interval 5000 --fleets 10`. Os veículos devem andar por rotas realistas e ter cinco modos: estável, queda de sinal (o veículo fica sem enviar e depois manda o acumulado em lote), relógio adiantado ou atrasado, duplicatas e fora de ordem. O mapa do RF06 mostra esses veículos, e vai virar um GIF.

Três perguntas ficaram em aberto na Fase 0:

- de onde vêm as rotas, já que o sistema de escala não tem coordenadas ([ADR-007](ADR-007-integration-with-trip-scheduling.md));
- quem são os 10.000 veículos, já que o cadastro de exemplo tem 5;
- como o simulador roda sem virar um quarto papel do serviço.

## Rotas

| Opção | Prós | Contras |
| --- | --- | --- |
| Trajetos entre os 6 terminais do sistema de escala | coerente com o sistema | um ônibus de estrada anda cerca de 110 m a cada 5 s e quase não se mexe num mapa do Brasil |
| Grade de ruas sintética | nada externo | não parece cidade nenhuma no GIF |
| **Ruas reais, baixadas uma vez de um roteador público do OpenStreetMap e guardadas em GeoJSON** | parece uma cidade de verdade e roda sem rede | depende de um serviço externo naquela única vez, e o arquivo carrega a licença ODbL |

**Decisão:** ruas reais, com autorização sua na Fase 3.

- **Cidades.** Cuiabá e Brasília, as cidades das duas garagens do cadastro (`GAR01` e `GAR02`).
- **Trajetos.** Para cada cidade, 12 voltas fechadas: três paradas sorteadas num raio de 5 km (Cuiabá) ou 6 km (Brasília) do centro, mais a volta à primeira. O sorteio usa semente fixa (`simulator/routes/waypoints.ts`), então o mesmo comando pede as mesmas rotas.
- **Roteador.** O servidor de demonstração do OSRM (`router.project-osrm.org`), uma requisição por segundo, 24 no total, com um `User-Agent` que identifica o script e nada da máquina ou da pessoa.
- **Filtro.** Uma rota só entra se o OSRM respondeu `Ok`, cada parada caiu a menos de 300 m de uma rua, a volta tem pelo menos 5 km e nenhum ponto sai 3 km além do raio da cidade (`simulator/routes/route-feature.ts`, com 5 testes).
- **Resultado.** 22 das 24 rotas entraram, 11 por cidade: de 11,2 km a 28,4 km em Cuiabá e de 9,4 km a 53,0 km em Brasília. Ficaram de fora `cuiaba-01` (uma parada a 328 m da rua) e `brasilia-01` (412 m). O arquivo `simulator/routes/routes.geojson` tem 325 KB e 14.450 pontos.
- **Licença.** Cada rota traz a atribuição: © OpenStreetMap contributors, ODbL 1.0, e "calculada pelo servidor de demonstração do OSRM". O mapa repete a atribuição no canto ([ADR-018](ADR-018-attendant-map.md)).
- **Refazer.** `node simulator/routes/fetch-routes.ts --out <pasta>` baixa as respostas cruas, e `node simulator/routes/build-routes.ts --raw <pasta> --out simulator/routes/routes.geojson` filtra e grava. O simulador nunca chama o OSRM.

## Frotas sintéticas

O cadastro de exemplo tem 5 veículos em 2 frotas. O teste de carga precisa de 10.000 em 10 frotas, a premissa do [docs/capacity.md](../capacity.md).

| Opção | Prós | Contras |
| --- | --- | --- |
| Cadastro gerado pelo próprio simulador | o simulador fica independente | a api lê o cadastro só ao subir, então seria preciso reiniciá-la |
| **O `local-credentials` gera também as frotas sintéticas** | o `docker compose up` já sobe com os 10.000 veículos | o cadastro local cresce para cerca de 1,7 MB |

**Decisão:** o `scripts/local-credentials.mjs` cria `SIM01` a `SIM10` ("Frota sintética 01" a "10"), com 1.000 veículos cada (`SIM01-0001` a `SIM10-1000`).

- Os veículos de exemplo continuam os mesmos, espelhando o sistema de escala.
- Quem já tinha `.local/` de uma fase anterior mantém os tokens antigos: o script lê os existentes, só cria os que faltam e só regrava o cadastro se algo mudou.
- As frotas ímpares rodam nas rotas de Cuiabá e as pares nas de Brasília. Assim, `GAR01` e `SIM01` aparecem juntas em Cuiabá, e `GAR02` e `SIM02` em Brasília.

## O simulador

| Opção | Prós | Contras |
| --- | --- | --- |
| Dentro de `src/`, como um papel `ROLE=simulator` | reaproveita a configuração | o simulador viraria parte da imagem e do contrato do serviço |
| **Pasta `simulator/`, TypeScript rodado direto pelo Node 26** | sem passo de build, e o serviço não sabe que ele existe | o código precisa caber no subconjunto de TypeScript que o Node remove sozinho |
| k6 | já vai existir na Fase 4 | não roda Node, e os modos com estado (buffer da queda de sinal) ficam desajeitados em JavaScript do k6 |

**Decisão:** `simulator/`, rodado com `node simulator/main.ts`. O Node 26 remove os tipos sozinho, então o `tsconfig` do simulador liga o `erasableSyntaxOnly`, que proíbe o que o Node não sabe remover, como parâmetros de construtor com `private`. O simulador não importa nada de `src/`: ele fala com a api só por HTTP, como um aparelho de verdade. O `npm run typecheck` confere as duas pastas, e os testes dele (29) rodam no `npm test`. A pasta fica fora da imagem Docker.

### Como um veículo anda

- Cada veículo recebe uma rota da cidade da frota, um ponto de partida sorteado e uma velocidade de cruzeiro entre 25 e 45 km/h.
- A cada envio, a velocidade varia ±8 km/h; em 8% das vezes o ônibus está parado (ponto ou semáforo). O teto é de 70 km/h.
- A posição sai com 6 casas decimais, a velocidade com 1, e a direção é a da rua, arredondada para um inteiro de 0 a 359, como o contrato exige.
- Os envios dos veículos são espalhados ao longo do intervalo, para a api não receber 1.000 requisições no mesmo milissegundo.

### Modos

| Modo | O que o aparelho faz | O que a api deve fazer |
| --- | --- | --- |
| `steady` | envia uma posição por intervalo | aceitar |
| `signal-loss` | fica `--signal-loss-seconds` sem rede (padrão 300 s) e online pelo dobro desse tempo, com a fase sorteada; sem rede, acumula; ao voltar, manda o acumulado num lote | aceitar o lote; o mapa só avança para a mais nova |
| `clock-skew` | soma ao `recordedAt` um erro fixo, sorteado entre −`--clock-skew-seconds` e +`--clock-skew-seconds` (padrão 60 s) | aceitar o atraso; recusar com `recorded_at_in_future` o adiantamento acima de 30 s (`INGEST_MAX_FUTURE_SKEW_MS`) |
| `duplicates` | manda cada posição de novo junto com a seguinte | contar as repetidas em `duplicates` |
| `out-of-order` | segura uma posição e a manda depois da seguinte, no mesmo lote | aceitar as duas; o mapa não volta |
| `mixed` | divide os veículos afetados entre os quatro modos acima | |

- `--affected` escolhe a parte dos veículos que segue o modo; os outros ficam estáveis. O padrão é 10%.
- Quando a api responde 429 ou 5xx, ou a rede falha, o aparelho guarda o lote e tenta de novo no envio seguinte, como faria um aparelho real. O buffer guarda no máximo as 500 posições mais novas, o tamanho máximo do lote, e conta as descartadas.
- Cada veículo tem no máximo uma requisição em andamento, e o simulador inteiro no máximo `--max-in-flight` (padrão 256).
- A cada `--report-seconds`, o simulador imprime requisições e posições por segundo, a latência do POST (p50, p95 e p99), aceitas, duplicatas, recusadas e erros. Ao terminar, imprime uma linha `totals` em JSON.

### Conferido

| Execução | Resultado |
| --- | --- |
| `--vehicles 1000 --interval 5000 --fleets 10`, o comando da especificação, 60 s, com o compose recriado do zero | 11.992 aceitas no simulador, no contador da api, na soma dos lotes do worker e nas linhas do Postgres, de 1.000 veículos distintos; 0 erros; fila em 0 no fim; latência do POST no simulador com p99 entre 17 e 22 ms |
| 200 veículos, `steady`, 30 s | 1.199 aceitas no simulador, no contador da api, na soma dos lotes do worker e nas linhas do Postgres; fila em 0 no fim |
| 100 veículos, `mixed`, `--affected 1`, 40 s | 1.895 aceitas, 475 duplicatas e 80 recusadas por `recorded_at_in_future`, os mesmos números nos contadores da api |
| 300 veículos, `signal-loss`, 20% afetados, quedas de 40 s, 4 min | 22.399 requisições levaram 23.896 posições, todas aceitas, sem erro: as que voltaram da queda chegaram em lote; o mapa recebeu `vehicle_offline` e `vehicle_online` dos veículos sem sinal |

## Consequências

- `npm run simulate -- --vehicles 1000 --interval 5000 --fleets 10` funciona logo depois do `docker compose up`, sem passo manual.
- O simulador mede a latência do POST do lado do cliente, o que complementa o histograma da api ([ADR-016](ADR-016-metrics-and-dashboard.md)).
- As rotas são fixas. Trocar de cidade exige rodar o `fetch-routes.ts` de novo, que depende do servidor de demonstração do OSRM estar no ar e da política de uso dele.
- Um único processo Node manda as requisições. Quanto ele aguenta (os 2.000 por segundo da meta) é medido na Fase 4; se não aguentar, o k6 assume a carga e o simulador fica para os modos e para o GIF.
