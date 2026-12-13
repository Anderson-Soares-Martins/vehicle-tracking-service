import type { ServerResponse } from 'node:http';
import { type BeforeApplicationShutdown, Controller, Get, Inject, type OnApplicationBootstrap, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { AttendantTokenVerifier } from '../auth/attendant-token.js';
import { CONFIG, type GatewayConfig } from '../config/config.js';
import { ApiError, unauthorized } from '../http/api-error.js';
import { LOGGER, type Logger } from '../infra/logger.js';
import { RedisConnections } from '../infra/redis.js';
import { VehicleStateReader } from '../infra/vehicle-state-reader.js';
import { parseFleetIdList } from './client-message.js';
import { ClientSession } from './client-session.js';
import { FleetHub } from './fleet-hub.js';
import { type ConnectionMetrics, GatewayMetrics } from './gateway-metrics.js';
import { Outbox, type OutboxTransport } from './outbox.js';

export const eventStreamPath = 'v1/stream/events';
const heartbeatComment = ': heartbeat\n\n';

function eventStreamTransport(response: ServerResponse): OutboxTransport {
  return {
    get bufferedAmount() {
      return response.writableLength;
    },
    send: (data, onWritten) => {
      response.write(`data: ${data}\n\n`, () => {
        onWritten();
      });
    },
    close: () => {
      response.destroy();
    },
  };
}

@Controller()
export class EventStreamController implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly streams = new Map<ServerResponse, ClientSession>();
  private readonly verifier: AttendantTokenVerifier;
  private readonly states: VehicleStateReader;
  private readonly metrics: ConnectionMetrics;
  private heartbeat: NodeJS.Timeout | undefined;

  constructor(
    @Inject(CONFIG) private readonly config: GatewayConfig,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly hub: FleetHub,
    gatewayMetrics: GatewayMetrics,
    redis: RedisConnections,
  ) {
    if (gatewayMetrics.serverSentEvents === undefined) {
      throw new Error('the SSE route is registered but SSE_ENABLED is false');
    }
    this.metrics = gatewayMetrics.serverSentEvents;
    this.verifier = new AttendantTokenVerifier(config.ATTENDANT_JWT_SECRET);
    this.states = new VehicleStateReader(redis.commands);
  }

  onApplicationBootstrap(): void {
    this.heartbeat = setInterval(() => {
      for (const response of this.streams.keys()) {
        response.write(heartbeatComment);
      }
    }, this.config.WS_HEARTBEAT_INTERVAL_MS);
  }

  beforeApplicationShutdown(): void {
    clearInterval(this.heartbeat);
    for (const response of this.streams.keys()) {
      response.end();
    }
  }

  @Get(eventStreamPath)
  async open(@Query('access_token') token: unknown, @Query('fleetIds') fleetIdsParameter: unknown, @Res() reply: FastifyReply): Promise<void> {
    const attendant = await this.verifier.verify(typeof token === 'string' ? token : undefined);
    if (attendant === undefined) {
      throw unauthorized();
    }
    const fleetIds = parseFleetIdList(fleetIdsParameter);
    if (fleetIds === undefined) {
      throw new ApiError(400, 'invalid_query', 'fleetIds deve trazer de 1 a 50 frotas separadas por vírgula.');
    }
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
    response.flushHeaders();
    const outbox = new Outbox(
      eventStreamTransport(response),
      {
        softLimitBytes: this.config.WS_BACKPRESSURE_SOFT_LIMIT_BYTES,
        hardLimitBytes: this.config.WS_BACKPRESSURE_HARD_LIMIT_BYTES,
        slowClientTimeoutMs: this.config.WS_SLOW_CLIENT_TIMEOUT_MS,
      },
      this.metrics,
    );
    const session = new ClientSession(attendant, this.hub, this.states, outbox, this.logger);
    this.streams.set(response, session);
    this.metrics.connectionOpened();
    this.hub.register(session);
    response.on('error', (error) => {
      this.logger.debug({ err: error.message }, 'event stream error');
    });
    response.on('close', () => {
      session.close();
      this.streams.delete(response);
      this.metrics.connectionClosed();
    });
    session.receive(JSON.stringify({ type: 'subscribe', fleetIds }));
  }
}
