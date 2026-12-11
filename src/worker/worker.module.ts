import { type DynamicModule, Injectable, Module, type OnModuleInit } from '@nestjs/common';
import { CoreModule, type CoreResources } from '../core.module.js';
import { SchemaMigrator } from '../infra/database/schema-migrator.js';
import { RedisConnections } from '../infra/redis.js';
import { ensureStreamGroups } from '../infra/stream-groups.js';
import { HistoryConsumer } from './history/history-consumer.js';
import { PositionHistoryWriter } from './history/position-history.writer.js';
import { PresenceScanner } from './presence/presence-scanner.js';
import { RealtimeConsumer } from './realtime/realtime-consumer.js';
import { WorkerMetrics } from './worker-metrics.js';

@Injectable()
class StreamGroupsSetup implements OnModuleInit {
  constructor(private readonly redis: RedisConnections) {}

  async onModuleInit(): Promise<void> {
    await this.redis.waitUntilReady();
    await ensureStreamGroups(this.redis.commands);
  }
}

@Module({})
export class WorkerModule {
  static register(resources: CoreResources): DynamicModule {
    return {
      module: WorkerModule,
      imports: [CoreModule.register(resources)],
      providers: [WorkerMetrics, StreamGroupsSetup, SchemaMigrator, PositionHistoryWriter, HistoryConsumer, RealtimeConsumer, PresenceScanner],
    };
  }
}
