# ADR-010: Autenticação simplificada de dispositivos e atendentes

- **Status:** proposta, aguardando aprovação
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
- **Onde fica.** O Postgres guarda só o SHA-256 do token. Uma cópia fica no Redis (`device-token:{sha256}` → `vehicleId` e `fleetId`), e é essa cópia que a api consulta. O `fleetId` vem junto, para a fila já saber para qual canal publicar.
- **Como é criado.** Um script de semente cria os tokens dos veículos do cadastro e do simulador.
- **Onde é verificado.** Num hook `onRequest` do Fastify, antes de ler o corpo, para que o 401 venha antes do 413 e do 400 ([ADR-008](ADR-008-ingestion-validation.md)).

**Atendente:**

- **O token.** É um JWT HS256 com `sub`, `fleetIds` e `exp`, assinado por uma chave de ambiente.
- **Como é emitido.** Um script local (`npm run token:attendant -- --fleets GAR01,GAR02`); não há tela de login.
- **Como chega ao gateway.** No parâmetro `access_token` da URL de conexão, porque o navegador não deixa definir o cabeçalho `Authorization` numa conexão WebSocket. Por isso a URL do WebSocket nunca é registrada em log.

## Consequências

- **O que ficou de fora:** não há rotação nem revogação de token de dispositivo além de apagar a chave no Redis, nem renovação de JWT. Também não há login, nem perfis além da lista de frotas.
- **Em produção:**
  - o atendente se autenticaria no provedor de identidade da empresa (OIDC), e o gateway validaria o token pelas chaves públicas (JWKS);
  - o dispositivo usaria certificado (mTLS) ou um token de vida curta emitido por um serviço de provisionamento.
- O README do serviço lista essas simplificações numa seção própria.
