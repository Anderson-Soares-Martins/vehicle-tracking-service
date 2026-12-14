# ADR-018: Mapa dos atendentes

- **Status:** aceita; visual revisado em 2026-12-13, depois da Fase 5
- **Data:** 2026-12-11 (Fase 3)

## Contexto

O RF06 pede uma página simples, com Leaflet e tiles do OpenStreetMap, que mostre os veículos da frota em tempo real, com indicador de online e offline e a latência medida no cliente. Não precisa ser bonita, mas precisa funcionar, porque vai virar um GIF.

A página fala com o gateway pelo contrato do [docs/websocket-protocol.md](../websocket-protocol.md), com o JWT do atendente ([ADR-010](ADR-010-simplified-auth.md)).

## Quem serve a página

| Opção | Prós | Contras |
| --- | --- | --- |
| O próprio gateway, com `@fastify/static` | um serviço a menos | o papel que mede conexões e bytes passaria a servir arquivos, e os números do E01 e do E03 misturariam as duas coisas |
| Um servidor Node mínimo | mesma linguagem | mais um código para manter, só para servir arquivos |
| Vite, ou outro servidor de desenvolvimento | recarrega sozinho | precisa de Node na máquina e de um passo a mais fora do `docker compose up` |
| **nginx, num serviço `map` do compose** | imagem oficial, sobe com o resto, e os cabeçalhos de segurança ficam num arquivo de configuração | mais um container |

**Decisão:** nginx `1.30.9-alpine`, a versão estável na data (a 1.31 é a linha mainline). Ele fica num estágio próprio do `Dockerfile` e é publicado em `127.0.0.1:3500` (`MAP_PORT`).

## Leaflet

- **Versão 1.9.4**, a última estável. A 2.0 ainda está em beta.
- **Sem CDN.** O Leaflet entra como dependência de desenvolvimento com a versão exata, e o build da imagem copia `leaflet.js`, `leaflet.css`, as imagens e a licença (BSD-2-Clause) para `vendor/leaflet/`. Assim, a página não depende de um terceiro para o JavaScript, e a CSP pode exigir `script-src 'self'`.
- **Canvas.** Os veículos são desenhados num canvas (`preferCanvas`), e não como ícones no DOM. Com 1.000 veículos de uma frota sintética, são 1.000 elementos a menos para o navegador mover a cada posição. Na primeira versão, eram `circleMarker`; desde a [revisão visual](#revisão-visual), cada um é um ônibus desenhado no mesmo canvas.
- **Sem framework e sem build.** São três arquivos: `web/index.html`, `web/map.css` e `web/map.js`, um módulo ES que o ESLint confere.

## Token

| Opção | Prós | Contras |
| --- | --- | --- |
| Campo para colar o token | nada na URL | cada abertura pede o token de novo, e o GIF mostraria o campo |
| Token na query string (`?token=`) | um link basta | a query vai para o log do nginx e para o `Referer` dos pedidos de tile |
| **Token no fragmento (`#token=`)** | um link basta, e o fragmento não sai do navegador | quem vê a tela vê o link |

**Decisão:** fragmento. `npm run map:url` emite um JWT de 8 h para `GAR01` e `SIM01`, as duas frotas de Cuiabá, e imprime o endereço do mapa com o token e o endereço do gateway depois do `#`. O mapa lê as frotas do próprio token, sem validar a assinatura: quem valida é o gateway. Na conexão, o token vai como `access_token` na query do WebSocket, como o contrato já define, porque o navegador não deixa pôr cabeçalho no WebSocket.

## Comportamento

- Ao conectar, o mapa assina todas as frotas do token. Uma caixa por frota assina ou cancela aquela frota.
- O mapa se enquadra uma vez nos veículos: logo no `snapshot`, se ele trouxer veículos, ou 3 s depois da primeira posição, se vier vazio (stack recém-criada). Enquadrar na primeira posição deixaria o mapa no zoom máximo sobre um veículo só.
- O `snapshot` desenha os veículos; a `position` move o marcador e o deixa verde; o `vehicle_offline` deixa o marcador cinza, e o `vehicle_online` o volta a verde ([ADR-011](ADR-011-last-position-and-offline.md)).
- O painel mostra veículos, online, offline, posições por segundo (janela de 5 s) e a latência p50, p95 e p99 das últimas 1.000 posições: a hora de chegada no navegador menos o `recordedAt` do aparelho. Ela inclui o relógio do aparelho, como a métrica do gateway ([ADR-016](ADR-016-metrics-and-dashboard.md)), e pode ficar negativa com um relógio adiantado.
- Se a conexão cai, o mapa tenta de novo com espera dobrando de 1 s a 30 s. Ele para, com uma mensagem na tela, quando o token expira ou depois de 5 tentativas seguidas sem abrir, que é o que acontece com um token recusado.

## Segurança da página

- **CSP.** `script-src 'self'`; `img-src` só para `tile.openstreetmap.org`; `connect-src 'self' ws: wss:`, porque o endereço do gateway vem do fragmento; `frame-ancestors 'none'`. O `style-src` aceita `'unsafe-inline'` por cautela, porque o Leaflet escreve estilo direto nos elementos. A página não foi testada sem ele.
- **`X-Content-Type-Options: nosniff`** em todas as respostas.
- **`Cache-Control: no-cache`** em todas as respostas. Sem ele, o navegador reaproveitou o `map.js` e o `map.css` antigos depois da revisão visual, com o `index.html` novo, e a página quebrou. Com ele, o navegador confere o `ETag` a cada abertura, e só baixa o arquivo de novo quando ele mudou.
- **Origem.** O gateway não confere o cabeçalho `Origin`, e é por isso que a página em `:3500` conecta em `:3200`. Como a autenticação é o token, e não um cookie, outra página só conecta se tiver o token; o ataque de sequestro de WebSocket entre sites depende de cookie. Em produção, o gateway conferiria a origem de qualquer forma.

## Tiles e atribuição

- Os tiles vêm de `tile.openstreetmap.org`, como pede o RF06. A política de uso desse servidor pede atribuição visível e não aceita uso pesado. Um mapa local de demonstração fica dentro dela; uma central de verdade precisaria de um provedor de tiles próprio ou contratado.
- O canto do mapa mostra "© OpenStreetMap contributors" com o link para a licença, e avisa que as rotas simuladas foram calculadas pelo OSRM sobre dados do OSM, sob a ODbL ([ADR-017](ADR-017-simulator-routes-and-synthetic-fleets.md)).

## Conferido

- O nginx entrega a página, o CSS, o JavaScript e as imagens do Leaflet com 200, e um caminho com `..` recebe 400. O healthcheck do serviço `map` passa.
- **Num navegador.** A extensão do Chrome não conectou nesta fase. A página foi aberta no Chromium que o Playwright já tinha baixado na máquina (Chrome for Testing), em modo headless e com perfil próprio, controlado pelo protocolo de depuração, com o simulador rodando 300 veículos de `SIM01` (20% com quedas de 40 s) e os 5 das garagens:
  - o painel mostrou "conectado", 303 veículos, de 8 a 10 offline, cerca de 94 posições por segundo e latência p50 de 6 ms, p95 de 13 a 15 ms e p99 de 25 a 29 ms;
  - a captura de tela mostrou as ruas de Cuiabá com os marcadores verdes ao longo das rotas e alguns cinzas, e a atribuição no canto;
  - os 50 tiles pedidos voltaram com 200, e o log do navegador não teve violação de CSP nem erro de JavaScript (o único erro, um 404 do `favicon.ico`, sumiu com um ícone vazio na página).
- **A primeira versão abria nas duas cidades.** Com `GAR01`, `GAR02` e `SIM01`, o enquadramento cobria Cuiabá e Brasília, a 880 km uma da outra, e cada cidade virava um ponto só. Por isso o link padrão ficou só com as frotas de Cuiabá.
- Um cliente Node que segue o mesmo caminho do `map.js` ficou 75 s conectado e recebeu o `snapshot` com 303 veículos, 7.062 posições, 43 `vehicle_offline` e 38 `vehicle_online`.
- O modo headless não é uma janela que alguém olhou: o desempenho de desenho com 1.000 marcadores e a gravação do GIF ficam para quando você abrir o mapa.

## Revisão visual

Depois da Fase 5, você pediu o mapa mais bonito e os veículos mais representativos. A primeira tentativa, um tema escuro feito com filtro CSS sobre os tiles do OpenStreetMap, ficou escura demais e foi trocada. O que ficou:

**Estilos de mapa.** Um seletor no painel troca entre quatro estilos, e o navegador lembra a escolha (`localStorage`):

| Estilo | Tiles | Por quê |
| --- | --- | --- |
| **Suave, o padrão** | Stadia Maps, Alidade Smooth | cinza claro, com as ruas legíveis e sem cor competindo com os veículos |
| Escuro | Stadia Maps, Alidade Smooth Dark | para sala escura ou telão; o painel muda para o tema escuro junto |
| Colorido | Stadia Maps, OSM Bright | ruas e bairros em cores, mais perto de um mapa de navegação |
| OSM | `tile.openstreetmap.org` | o mapa do RF06, e a reserva quando o Stadia não responde |

- **Por que o Stadia.** Ele aceita página em `localhost` sem chave e sem conta: conferi que um tile com `Referer: http://127.0.0.1:3500/` volta 200, e sem o `Referer` volta 401. O CARTO, a outra opção comum, passou a devolver um tile escrito "API key required".
- **O que isso custa.** A CSP ganhou `https://tiles.stadiamaps.com` em `img-src`, e o navegador passa a pedir tiles a mais um terceiro, que vê a área olhada e o IP, como o OpenStreetMap já via. Aberto por outro endereço que não `localhost`, o Stadia recusa. Depois de 8 tiles com erro, o mapa volta sozinho para o OSM e avisa no painel. Uma central de verdade teria conta num provedor.
- **Atribuição.** Os estilos do Stadia mostram "© Stadia Maps © OpenMapTiles © OpenStreetMap contributors", como os termos dele pedem.

**Veículos.** O desenho continua no canvas do Leaflet. Uma subclasse de `circleMarker` troca o círculo pelo desenho, sobrescrevendo `_updatePath`, `_updateBounds` e `_containsPoint`. São métodos internos do Leaflet, e a versão fixa (1.9.4) é o que segura isso. Uma atualização do Leaflet precisa conferir o mapa.

- **Até o zoom 12,** cada veículo é uma seta de navegação na cor da frota, com contorno branco, apontando para onde vai. Com 1.000 veículos numa cidade, um ônibus desenhado nesse tamanho viraria uma mancha.
- **Do zoom 13 em diante,** cada um é um ônibus visto de cima, com para-brisa, e um rastro que cresce com a velocidade.
- **Offline,** a seta vira um ponto cinza, e o ônibus fica cinza. Uma chave no painel esconde os offline.
- **A direção** é o rumo entre a posição anterior e a nova. Parado (menos de 3 m), vale o `heading` do aparelho.
- **O veículo desliza até a posição nova em 0,9 s,** em vez de saltar. Ele chega na tela até 0,9 s depois da mensagem. A latência do painel continua medindo a chegada da mensagem, e não o fim do deslize. Um salto de mais de 600 m, ou uma posição que chega com a aba em segundo plano, vai direto, sem deslizar.
- **Passar o mouse** marca o veículo com um anel e mostra velocidade, rumo e a idade da última posição.

**Painel.** Um cartão claro sobre o mapa, com o total, os online e os offline, a vazão do último minuto num gráfico, a latência, as frotas com quantos veículos estão online e uma chave para cada uma, e o seletor de estilo. Um botão no canto enquadra os veículos de novo. As fontes são as do sistema (SF Pro no macOS, Segoe UI no Windows): a CSP só aceita arquivos da própria origem, e uma fonte empacotada seria mais uma dependência.

**Cache.** O `index.html` pede `map.css?v=3` e `map.js?v=3`. Mudar o número a cada versão obriga o navegador a baixar os arquivos novos, mesmo que ele tenha guardado os antigos antes do `Cache-Control: no-cache`.

**Conferido** no Chromium headless, a 1.600 × 1.000, com o simulador mandando os 1.000 veículos de `SIM01` e os 3 de `GAR01`: o painel mostrou "Ao vivo", 1.003 online e cerca de 200 posições/s. As capturas no estilo Suave, de perto (zoom 15) e no Escuro mostraram as ruas e os ônibus. A dica abriu sobre um veículo, e o console não teve erro nem violação de CSP.

## Consequências

- `docker compose up` sobe o mapa junto, e `npm run map:url` imprime o endereço pronto.
- O mapa não tem teste automatizado. O que ele faz de lógica (contagem, percentis, reconexão) é pequeno; o protocolo que ele usa é coberto pela suíte de caixa-preta.
- Para o GIF, o link padrão mostra Cuiabá. Para Brasília: `npm run map:url -- --fleets GAR02,SIM02`.
