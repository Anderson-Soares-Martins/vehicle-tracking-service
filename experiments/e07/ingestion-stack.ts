import { readFileSync } from 'node:fs';
import process from 'node:process';
import { ApiMetrics } from '../../src/api/api-metrics.js';
import { IngestionService } from '../../src/api/ingestion/ingestion.service.js';
import { QueueMonitor } from '../../src/api/ingestion/queue-monitor.js';
import { RegistryLoader } from '../../src/api/registry/registry-loader.js';
import { type ApiConfig, loadConfig, resolveSecretFiles } from '../../src/config/config.js';
import { createLogger, type Logger } from '../../src/infra/logger.js';
import { MetricsRegistry } from '../../src/infra/metrics.js';
import { RedisConnections } from '../../src/infra/redis.js';

export const ingestRoute = '/v1/positions';

export interface IngestionStack {
  config: ApiConfig;
  logger: Logger;
  redis: RedisConnections;
  metrics: MetricsRegistry;
  apiMetrics: ApiMetrics;
  ingestion: IngestionService;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createIngestionStack(): IngestionStack {
  const config = loadConfig(resolveSecretFiles(process.env, (path) => readFileSync(path, 'utf8')));
  if (config.ROLE !== 'api') {
    throw new Error('the E07 servers run with ROLE=api');
  }
  const logger = createLogger(config);
  const redis = new RedisConnections(config.REDIS_URL, logger);
  const metrics = new MetricsRegistry('api');
  const apiMetrics = new ApiMetrics(metrics);
  const queue = new QueueMonitor(config, redis, apiMetrics);
  const ingestion = new IngestionService(config, redis, queue, apiMetrics);
  const registry = new RegistryLoader(config, logger, redis);
  return {
    config,
    logger,
    redis,
    metrics,
    apiMetrics,
    ingestion,
    async start() {
      await registry.onModuleInit();
      queue.onModuleInit();
    },
    async stop() {
      queue.beforeApplicationShutdown();
      await redis.close();
    },
  };
}

export function onShutdownSignal(stop: () => Promise<void>): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void stop().finally(() => process.exit(0));
    });
  }
}
