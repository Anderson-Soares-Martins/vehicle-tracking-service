import Fastify, { type FastifyRequest } from 'fastify';
import { authenticateDevice, type Device } from '../../src/api/ingestion/device-authenticator.js';
import type { PositionBatch } from '../../src/api/ingestion/ingestion.service.js';
import { positionBatchSchema } from '../../src/api/ingestion/position-batch.schema.js';
import { ApiError, unauthorized } from '../../src/http/api-error.js';
import { toApiError } from '../../src/http/error-envelope.filter.js';
import { createIngestionStack, ingestRoute, onShutdownSignal } from './ingestion-stack.js';

const stack = createIngestionStack();
const devices = new WeakMap<FastifyRequest, Device>();
const app = Fastify({ bodyLimit: stack.config.INGEST_MAX_BODY_BYTES, ajv: { customOptions: { coerceTypes: false } } });

for (const contentType of ['text/plain', 'application/x-www-form-urlencoded']) {
  if (app.hasContentTypeParser(contentType)) {
    app.removeContentTypeParser(contentType);
  }
}

app.addHook('onRequest', async (request) => {
  if (request.routeOptions.url === ingestRoute) {
    devices.set(request, await authenticateDevice(stack.redis, request.headers.authorization));
  }
});

app.addHook('onResponse', (request, reply, done) => {
  if (request.method === 'POST' && request.routeOptions.url === ingestRoute) {
    stack.apiMetrics.observeIngestRequest(reply.statusCode, reply.elapsedTime / 1_000);
  }
  done();
});

app.setErrorHandler((exception, request, reply) => {
  const error = toApiError(exception, request, stack.logger);
  void reply.status(error.status).headers(error.headers).send(error.toEnvelope());
});

app.setNotFoundHandler((_request, reply) => {
  const error = new ApiError(404, 'not_found', 'Rota não encontrada.');
  void reply.status(error.status).send(error.toEnvelope());
});

app.post<{ Body: PositionBatch }>(ingestRoute, { schema: { body: positionBatchSchema } }, async (request, reply) => {
  const device = devices.get(request);
  if (device === undefined) {
    throw unauthorized();
  }
  const result = await stack.ingestion.ingest(device, request.body);
  return reply.status(202).send(result);
});

app.get('/health', () => ({ status: 'ok', role: 'api' }));

app.get('/metrics', async (_request, reply) => {
  void reply.header('content-type', stack.metrics.contentType);
  return stack.metrics.render();
});

await stack.start();
await app.listen({ port: stack.config.PORT, host: '0.0.0.0', backlog: stack.config.HTTP_LISTEN_BACKLOG });
stack.logger.info({ port: stack.config.PORT, framework: 'fastify' }, 'listening');
onShutdownSignal(async () => {
  await app.close();
  await stack.stop();
});
