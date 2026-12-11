# ADR-007: Integração com o sistema de escala de viagens

- **Status:** proposta, aguardando aprovação
- **Data:** 2026-12-11

## Contexto

O sistema de ônibus existente é o `../trip-scheduling-api`, uma API em Go 1.27 com PostgreSQL 16. O que foi verificado no código em 2026-12-11:

- **Rotas** (seis):
  - `GET /healthz`
  - `POST /sync/trips`
  - `POST /trips/{id}/allocate`
  - `POST /trips/{id}/cancel`
  - `GET /garages/{code}/daily-schedule`
  - `GET /garages/{code}/export`
- **Entidades:**
  - garagens (`code`, como `GAR01`, e `name`);
  - veículos (`prefix`, como `40512`, e garagem);
  - motoristas;
  - terminais (`code`, como `CBA`, cidade e fuso, sem coordenadas);
  - viagens (linha, origem, destino, horários, motorista e veículo alocados).
- **O que ele não tem:**
  - nenhuma rota lista veículos ou garagens;
  - não há coordenadas, rotas, paradas, usuários, atendentes nem autenticação.

A especificação pede para não acoplar demais e para não alterar o sistema existente sem pedir.

## Opções consideradas

1. **Cadastro próprio no rastreamento, preenchido por um arquivo que espelha o sistema de escala, mais veículos sintéticos para carga.** Não muda nada no sistema existente. A sincronização é manual.
2. **Uma rota nova no sistema em Go (`GET /garages/{code}/vehicles`) e sincronização periódica.** Desacoplado e automático, mas altera um projeto já entregue.
3. **Ler o banco do sistema em Go direto.** Acopla os dois ao schema um do outro. Descartada.
4. **Eventos publicados pelo sistema em Go (outbox para uma stream).** É o desenho certo para produção, mas é uma mudança grande no sistema existente.

## Decisão

**Opção 1 agora.** O rastreamento guarda só o necessário:

| Conceito no rastreamento | Vem de | Exemplo |
| --- | --- | --- |
| `fleetId` | código da garagem | `GAR01` |
| `vehicleId` | prefixo do veículo | `40512` |

O arquivo de cadastro (`REGISTRY_FILE`, formato no [ADR-010](ADR-010-simplified-auth.md)) traz as 2 garagens e os 5 veículos do sistema de escala, mais as frotas e veículos sintéticos para os testes de carga. Os sintéticos seguem o mesmo formato, mas com identificadores que não colidem com os reais.

Nenhum dado de motorista entra no rastreamento.

## Consequências

- O sistema de escala não muda. A opção 2 fica em aberto e só entra com autorização.
- **Mostrar a viagem no mapa.** Sem alterar o sistema em Go, o mapa pode mostrar a viagem atual do veículo: linha e origem → destino. Para isso, basta ler `GET /garages/{code}/daily-schedule?date=`, que já devolve a viagem com o veículo alocado. Entra como melhoria opcional depois da Fase 2.
- **Em produção,** o caminho seria a opção 4: o sistema de escala publica `vehicle.created` e `vehicle.moved_to_garage` numa stream, e o rastreamento consome.
