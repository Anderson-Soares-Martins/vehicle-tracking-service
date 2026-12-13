import { type BeforeApplicationShutdown, Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { CONFIG, type GatewayConfig } from '../config/config.js';
import { fleetChannel, fleetChannelPrefix } from '../domain/redis-keys.js';
import { LOGGER, type Logger } from '../infra/logger.js';
import { RedisConnections } from '../infra/redis.js';
import { GatewayMetrics } from './gateway-metrics.js';

const fleetEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('position'), vehicleId: z.string(), recordedAt: z.string() }),
  z.object({ type: z.literal('vehicle_offline'), vehicleId: z.string() }),
  z.object({ type: z.literal('vehicle_online'), vehicleId: z.string() }),
]);

export interface FleetEvent {
  type: 'position' | 'vehicle_offline' | 'vehicle_online';
  fleetId: string;
  vehicleId: string;
  recordedAtMs: number;
  raw: string;
}

export interface FleetListener {
  onFleetEvent(event: FleetEvent): void;
  onReconnected(): void;
}

function parseFleetEvent(fleetId: string, raw: string): FleetEvent | undefined {
  try {
    const parsed = fleetEventSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return undefined;
    }
    const recordedAtMs = parsed.data.type === 'position' ? Date.parse(parsed.data.recordedAt) : Number.NaN;
    return { type: parsed.data.type, fleetId, vehicleId: parsed.data.vehicleId, recordedAtMs, raw };
  } catch {
    return undefined;
  }
}

@Injectable()
export class FleetHub implements OnModuleInit, BeforeApplicationShutdown {
  private readonly subscriber: Redis;
  private readonly listeners = new Map<string, Set<FleetListener>>();
  private readonly everyone = new Set<FleetListener>();
  private connectedOnce = false;
  readonly broadcast: boolean;

  constructor(
    @Inject(CONFIG) config: GatewayConfig,
    private readonly redis: RedisConnections,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly metrics: GatewayMetrics,
  ) {
    this.subscriber = redis.openSubscriber('fleet-subscriber');
    this.broadcast = config.FANOUT_MODE === 'broadcast';
    this.subscriber.on('message', (channel: string, message: string) => {
      this.dispatch(channel, message);
    });
    this.subscriber.on('pmessage', (_pattern: string, channel: string, message: string) => {
      this.dispatch(channel, message);
    });
    this.subscriber.on('ready', () => {
      if (this.connectedOnce) {
        this.logger.info({ listeners: this.everyone.size }, 'fleet subscriber reconnected, resynchronizing clients');
        for (const listener of this.everyone) {
          listener.onReconnected();
        }
      }
      this.connectedOnce = true;
    });
  }

  async onModuleInit(): Promise<void> {
    await Promise.all([this.redis.waitUntilReady(), this.redis.waitUntilReady(this.subscriber)]);
    if (this.broadcast) {
      await this.subscriber.psubscribe(`${fleetChannelPrefix}*`);
    }
  }

  beforeApplicationShutdown(): void {
    this.listeners.clear();
    this.everyone.clear();
  }

  register(listener: FleetListener): void {
    this.everyone.add(listener);
  }

  unregister(listener: FleetListener): void {
    this.everyone.delete(listener);
    for (const fleetId of [...this.listeners.keys()]) {
      void this.remove(fleetId, listener);
    }
  }

  async add(fleetId: string, listener: FleetListener): Promise<void> {
    if (this.broadcast) {
      return;
    }
    let fleetListeners = this.listeners.get(fleetId);
    if (fleetListeners === undefined) {
      fleetListeners = new Set();
      this.listeners.set(fleetId, fleetListeners);
    }
    fleetListeners.add(listener);
    await this.subscriber.subscribe(fleetChannel(fleetId));
  }

  async remove(fleetId: string, listener: FleetListener): Promise<void> {
    const fleetListeners = this.listeners.get(fleetId);
    if (fleetListeners === undefined || !fleetListeners.delete(listener)) {
      return;
    }
    if (fleetListeners.size === 0) {
      this.listeners.delete(fleetId);
      await this.subscriber.unsubscribe(fleetChannel(fleetId)).catch(() => undefined);
    }
  }

  private dispatch(channel: string, message: string): void {
    const fleetId = channel.slice(fleetChannelPrefix.length);
    const fleetListeners = this.broadcast ? this.everyone : this.listeners.get(fleetId);
    if (fleetListeners === undefined || fleetListeners.size === 0) {
      return;
    }
    const event = parseFleetEvent(fleetId, message);
    if (event === undefined) {
      this.logger.warn({ channel }, 'ignored a malformed fleet message');
      return;
    }
    if (event.type === 'position') {
      this.metrics.positionFannedOut(event.recordedAtMs);
    }
    for (const listener of fleetListeners) {
      listener.onFleetEvent(event);
    }
  }
}
