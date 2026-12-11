# ADR-010: Autenticação simplificada de dispositivos e atendentes

- **Status:** aceita; revisada na Fase 2 (2026-12-11)
- **Data:** 2026-12-11

## Contexto

O que precisa ser autenticado:

- o dispositivo, que só pode enviar posições do próprio veículo (401 sem token, 403 com token de outro veículo);
- o atendente, que só pode assinar as frotas permitidas para ele.

O sistema de escala não tem usuários nem autenticação ([ADR-007](ADR-007-integration-with-trip-scheduling.md)). A especificação aceita uma autenticação simplificada, desde que documentada como tal.

A ingestão precisa continuar funcionando com o Postgres fora ([ADR-005](ADR-005-single-codebase-roles.md)), então a verificação do token não pode depender dele.

## Decisão

Esta autenticação é uma **simplificação para estudo**, não um desenho de produção.

**Dispositivo:**

- **O token.** É opaco, aleatório (32 bytes em base64url, 43 caracteres) e há um por veículo.
- **Onde fica.** Em lugar nenhum guardado em claro: o cadastro só tem o SHA-256 do token. A api consulta uma cópia no Redis (`device-token:{sha256}` → `vehicleId` e `fleetId`). O `fleetId` vem junto, para a fila já saber para qual canal publicar.
- **Como o cadastro entra.** Revisto na Fase 1, quando a suíte de caixa-preta precisou criar o próprio cadastro ([ADR-013](ADR-013-blackbox-suite.md)):

  | Opção | Prós | Contras |
  | --- | --- | --- |
  | Script de semente, rodado antes do serviço | não acrescenta nada ao serviço | é um passo a mais para subir, e um passo esquecido deixa a ingestão recusando tudo |
  | **Arquivo JSON (`REGISTRY_FILE`) lido pela api ao subir** | declarativo; pode ir para o repositório, porque só tem hashes; cada teste gera o seu | mudar o cadastro exige reiniciar a api |
  | Rota de administração | muda sem reiniciar | precisa de mais uma autenticação, e é superfície exposta |

  **Escolha: o arquivo.** A api lê o arquivo ao subir e grava o espelho no Redis antes de abrir a porta. Sem Redis, ela não sobe. Não há cópia no Postgres: nenhuma consulta pede, e o histórico não tem FK para o cadastro ([ADR-003](ADR-003-postgres-postgis-history.md)). O formato:

  ```json
  {
    "fleets": [{ "fleetId": "GAR01", "name": "Garagem Cuiabá" }],
    "vehicles": [{ "vehicleId": "40512", "fleetId": "GAR01", "deviceTokenSha256": "9f86d0…" }]
  }
  ```
- **Como o token é criado.** O script `scripts/local-credentials.mjs` gera um token aleatório de 32 bytes por veículo. Os hashes vão para `.local/registry.json`, e os tokens em claro para `.local/device-tokens.json`. A pasta `.local/` fica fora do repositório. No `docker compose up`, um container de uma execução só roda o script antes da api ([ADR-015](ADR-015-local-environment.md)).
- **Onde é verificado.** Num hook `onRequest` do Fastify, antes de ler o corpo, para que o 401 venha antes do 413 e do 400 ([ADR-008](ADR-008-ingestion-validation.md)).

**Atendente:**

- **O token.** É um JWT HS256 com `sub`, `fleetIds` e `exp`. O segredo vem de `ATTENDANT_JWT_SECRET` ou do arquivo apontado por `ATTENDANT_JWT_SECRET_FILE`. No ambiente local, ele é gerado ao subir, em `.local/attendant-jwt-secret` ([ADR-015](ADR-015-local-environment.md)).
- **Como é emitido.** Um script local (`npm run token:attendant -- --fleets GAR01,GAR02`), que lê o segredo de `.local/`. Não há tela de login.
- **Como chega ao gateway.** No parâmetro `access_token` da URL de conexão, porque o navegador não deixa definir o cabeçalho `Authorization` numa conexão WebSocket. Por isso a URL do WebSocket nunca é registrada em log.
- **Também nas consultas.** As rotas de consulta da api exigem o mesmo JWT, no cabeçalho `Authorization: Bearer`, e checam a frota ([ADR-012](ADR-012-public-contract.md)).

## Consequências

- **O que ficou de fora:** não há rotação nem revogação de token de dispositivo além de apagar a chave no Redis, nem renovação de JWT. Também não há login, nem perfis além da lista de frotas.
- **Em produção:**
  - o atendente se autenticaria no provedor de identidade da empresa (OIDC), e o gateway validaria o token pelas chaves públicas (JWKS);
  - o dispositivo usaria certificado (mTLS) ou um token de vida curta emitido por um serviço de provisionamento.
- O README do serviço lista essas simplificações numa seção própria.
