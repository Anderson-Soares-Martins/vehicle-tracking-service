import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { type DynamicModule, Logger as NestLogger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { ApiModule } from './api/api.module.js';
import { type Config, InvalidConfigError, loadConfig, resolveSecretFiles } from './config/config.js';
import type { CoreResources } from './core.module.js';
import { GatewayModule } from './gateway/gateway.module.js';
import { ErrorEnvelopeFilter } from './http/error-envelope.filter.js';
import { Database } from './infra/database/database.js';
import { createLogger, type Logger, NestPinoLogger } from './infra/logger.js';
import { MetricsRegistry } from './infra/metrics.js';
import { RedisConnections } from './infra/redis.js';
import { WorkerModule } from './worker/worker.module.js';

const defaultBodyLimitBytes = 65_536;

function roleModule(config: Config, logger: Logger): DynamicModule {
  const redis = new RedisConnections(config.REDIS_URL, logger);
  const metrics = new MetricsRegistry(config.ROLE);
  switch (config.ROLE) {
    case 'api':
      return ApiModule.register({ config, logger, redis, metrics, database: new Database(config.DATABASE_URL, logger) } satisfies CoreResources);
    case 'worker':
      return WorkerModule.register({ config, logger, redis, metrics, database: new Database(config.DATABASE_URL, logger) });
    case 'gateway':
      return GatewayModule.register({ config, logger, redis, metrics });
  }
}

async function bootstrap(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig(resolveSecretFiles(process.env, (path) => readFileSync(path, 'utf8')));
  } catch (error) {
    if (error instanceof InvalidConfigError) {
      process.stderr.write(`${JSON.stringify({ level: 'fatal', msg: 'invalid configuration', issues: error.issues })}\n`);
      process.exit(1);
    }
    throw error;
  }
  const logger = createLogger(config);
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandled promise rejection');
  });

  const adapter = new FastifyAdapter({
    bodyLimit: config.ROLE === 'api' ? config.INGEST_MAX_BODY_BYTES : defaultBodyLimitBytes,
    ajv: { customOptions: { coerceTypes: false } },
  });
  NestLogger.overrideLogger(new NestPinoLogger(logger));
  const app = await NestFactory.create<NestFastifyApplication>(roleModule(config, logger), adapter);
  app.useGlobalFilters(new ErrorEnvelopeFilter(logger));
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
  await app.listen({ port: config.PORT, host: '0.0.0.0', backlog: config.HTTP_LISTEN_BACKLOG });
  logger.info({ port: config.PORT }, 'listening');
}

await bootstrap();
