import { type BeforeApplicationShutdown, Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { CONFIG, type WorkerConfig } from '../../config/config.js';
import { fleetChannel, lastSeenKey, offlineVehiclesKey, vehicleFleetKey } from '../../domain/redis-keys.js';
import { LOGGER, type Logger } from '../../infra/logger.js';
import type { LuaScript } from '../../infra/lua-script.js';
import { RedisConnections } from '../../infra/redis.js';
import { BackgroundTask } from '../background-task.js';
import { markOfflineScript, markOnlineScript } from './presence.lua.js';

interface Sighting {
  vehicleId: string;
  lastSeenMs: number;
}

type PresenceEvent = 'vehicle_offline' | 'vehicle_online';

@Injectable()
export class PresenceScanner implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly task = new BackgroundTask();
  private failing = false;

  constructor(
    @Inject(CONFIG) private readonly config: WorkerConfig,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly redis: RedisConnections,
  ) {}

  onApplicationBootstrap(): void {
    this.task.start(() => this.run());
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.task.stop();
  }

  private async run(): Promise<void> {
    while (!this.task.stopping) {
      try {
        await this.scan(Date.now() - this.config.OFFLINE_AFTER_MS);
        this.failing = false;
      } catch (error) {
        if (!this.failing) {
          this.failing = true;
          this.logger.warn({ err: (error as Error).message }, 'presence scan failed');
        }
      }
      await this.task.pause(this.config.OFFLINE_SCAN_INTERVAL_MS);
    }
  }

  private async scan(thresholdMs: number): Promise<void> {
    const redis = this.redis.commands;
    const staleReply = await redis.zrangebyscore(lastSeenKey, '-inf', thresholdMs, 'WITHSCORES');
    const stale: Sighting[] = [];
    for (let index = 0; index + 1 < staleReply.length; index += 2) {
      stale.push({ vehicleId: staleReply[index] ?? '', lastSeenMs: Number(staleReply[index + 1]) });
    }
    const offlineIds = await redis.smembers(offlineVehiclesKey);
    const offlineScores = offlineIds.length === 0 ? [] : await redis.zmscore(lastSeenKey, ...offlineIds);
    const returned: Sighting[] = offlineIds
      .map((vehicleId, index) => ({ vehicleId, lastSeenMs: Number(offlineScores[index] ?? Number.NaN) }))
      .filter((sighting) => sighting.lastSeenMs > thresholdMs);
    await this.publish(stale, 'vehicle_offline', markOfflineScript, thresholdMs);
    await this.publish(returned, 'vehicle_online', markOnlineScript, thresholdMs);
  }

  private async publish(sightings: Sighting[], type: PresenceEvent, script: LuaScript, thresholdMs: number): Promise<void> {
    if (sightings.length === 0) {
      return;
    }
    const redis = this.redis.commands;
    const fleetIds = await redis.mget(...sightings.map(({ vehicleId }) => vehicleFleetKey(vehicleId)));
    await Promise.all(
      sightings.map(async ({ vehicleId, lastSeenMs }, index) => {
        const fleetId = fleetIds[index];
        if (fleetId === null || fleetId === undefined) {
          return;
        }
        const message = JSON.stringify({ type, vehicleId, fleetId, lastSeenAt: new Date(lastSeenMs).toISOString() });
        const changed = await script.run(redis, [offlineVehiclesKey, lastSeenKey], [vehicleId, thresholdMs, fleetChannel(fleetId), message]);
        if (changed === 1) {
          this.logger.debug({ vehicleId, fleetId, type }, 'presence changed');
        }
      }),
    );
  }
}
