import { type DynamicModule, Inject, Injectable, Module, type OnApplicationShutdown, type OnModuleInit, Optional, type Provider } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { FastifyInstance } from 'fastify';
import { CONFIG, type Config } from './config/config.js';
import { ConnectionDrain } from './http/connection-drain.js';
import { Database } from './infra/database/database.js';
import { LOGGER, type Logger } from './infra/logger.js';
import { MetricsRegistry } from './infra/metrics.js';
import { RedisConnections } from './infra/redis.js';
import { OperationsController } from './operations/operations.controller.js';
import { DEPENDENCY_CHECKS, type DependencyCheck } from './operations/readiness.js';

export interface CoreResources {
  config: Config;
  logger: Logger;
  redis: RedisConnections;
  database?: Database;
  metrics: MetricsRegistry;
}

@Injectable()
class ConnectionsLifecycle implements OnApplicationShutdown {
  constructor(
    private readonly redis: RedisConnections,
    @Inject(LOGGER) private readonly logger: Logger,
    @Optional() private readonly database?: Database,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    await Promise.all([this.redis.close(), this.database?.close()]);
    this.logger.info('connections closed');
  }
}

@Injectable()
class JsonOnlyBodies implements OnModuleInit {
  constructor(private readonly adapterHost: HttpAdapterHost) {}

  onModuleInit(): void {
    const fastify = this.adapterHost.httpAdapter.getInstance<FastifyInstance>();
    for (const contentType of ['text/plain', 'application/x-www-form-urlencoded']) {
      if (fastify.hasContentTypeParser(contentType)) {
        fastify.removeContentTypeParser(contentType);
      }
    }
  }
}

function dependencyChecks(resources: CoreResources): DependencyCheck[] {
  const checks: DependencyCheck[] = [{ name: 'redis', critical: true, probe: () => resources.redis.commands.ping() }];
  const database = resources.database;
  if (database !== undefined) {
    checks.push({ name: 'postgres', critical: false, probe: () => database.query('SELECT 1') });
  }
  return checks;
}

@Module({})
export class CoreModule {
  static register(resources: CoreResources): DynamicModule {
    const providers: Provider[] = [
      { provide: CONFIG, useValue: resources.config },
      { provide: LOGGER, useValue: resources.logger },
      { provide: RedisConnections, useValue: resources.redis },
      { provide: MetricsRegistry, useValue: resources.metrics },
      { provide: DEPENDENCY_CHECKS, useValue: dependencyChecks(resources) },
    ];
    if (resources.database !== undefined) {
      providers.push({ provide: Database, useValue: resources.database });
    }
    return {
      module: CoreModule,
      global: true,
      controllers: [OperationsController],
      providers: [...providers, ConnectionsLifecycle, JsonOnlyBodies, ConnectionDrain],
      exports: providers,
    };
  }
}
