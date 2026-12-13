import { type DynamicModule, Module } from '@nestjs/common';
import { CoreModule, type CoreResources } from '../core.module.js';
import { EventStreamController } from './event-stream.controller.js';
import { FleetHub } from './fleet-hub.js';
import { GatewayMetrics } from './gateway-metrics.js';
import { StreamServer } from './stream-server.js';

@Module({})
export class GatewayModule {
  static register(resources: CoreResources): DynamicModule {
    return {
      module: GatewayModule,
      imports: [CoreModule.register(resources)],
      controllers: resources.config.ROLE === 'gateway' && resources.config.SSE_ENABLED ? [EventStreamController] : [],
      providers: [GatewayMetrics, FleetHub, StreamServer],
    };
  }
}
