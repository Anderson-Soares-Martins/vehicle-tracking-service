import { type DynamicModule, Module } from '@nestjs/common';
import { CoreModule, type CoreResources } from '../core.module.js';
import { SchemaMigrator } from '../infra/database/schema-migrator.js';
import { ApiMetrics } from './api-metrics.js';
import { DeviceAuthenticator } from './ingestion/device-authenticator.js';
import { IngestionController } from './ingestion/ingestion.controller.js';
import { IngestionService } from './ingestion/ingestion.service.js';
import { IngestRequestTimer } from './ingestion/ingest-request-timer.js';
import { QueueMonitor } from './ingestion/queue-monitor.js';
import { PositionHistoryRepository } from './queries/position-history.repository.js';
import { QueriesController } from './queries/queries.controller.js';
import { QueriesService } from './queries/queries.service.js';
import { RegistryLoader } from './registry/registry-loader.js';

@Module({})
export class ApiModule {
  static register(resources: CoreResources): DynamicModule {
    return {
      module: ApiModule,
      imports: [CoreModule.register(resources)],
      controllers: [IngestionController, QueriesController],
      providers: [
        ApiMetrics,
        IngestRequestTimer,
        RegistryLoader,
        DeviceAuthenticator,
        QueueMonitor,
        IngestionService,
        PositionHistoryRepository,
        QueriesService,
        SchemaMigrator,
      ],
    };
  }
}
