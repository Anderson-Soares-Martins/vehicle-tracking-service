import { type BeforeApplicationShutdown, Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { CONFIG, type WorkerConfig } from '../../config/config.js';
import { decodeQueuedPosition, type QueuedPosition } from '../../domain/queued-position.js';
import { fleetChannel, lastPositionsKey } from '../../domain/redis-keys.js';
import { encodeLastPosition } from '../../domain/vehicle-state.js';
import { LOGGER, type Logger } from '../../infra/logger.js';
import { RedisConnections } from '../../infra/redis.js';
import { BackgroundTask, retryDelayMs } from '../background-task.js';
import { type StreamEntry, StreamReader } from '../stream-reader.js';
import { advanceLastPositionScript } from './advance-last-position.lua.js';

const readBlockMs = 1_000;

function newestPerVehicle(entries: StreamEntry[]): QueuedPosition[] {
  const newest = new Map<string, QueuedPosition>();
  for (const entry of entries) {
    const position = decodeQueuedPosition(entry.fields);
    if (position === undefined) {
      continue;
    }
    const current = newest.get(position.vehicleId);
    if (current === undefined || position.recordedAtMs > current.recordedAtMs) {
      newest.set(position.vehicleId, position);
    }
  }
  return [...newest.values()];
}

function positionMessage(position: QueuedPosition): string {
  return JSON.stringify({
    type: 'position',
    vehicleId: position.vehicleId,
    fleetId: position.fleetId,
    lat: position.lat,
    lng: position.lng,
    speedKmh: position.speedKmh,
    heading: position.heading,
    recordedAt: position.recordedAt,
  });
}

@Injectable()
export class RealtimeConsumer implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly task = new BackgroundTask();
  private readonly reader: StreamReader;
  private lastClaimAt = 0;

  constructor(
    @Inject(CONFIG) private readonly config: WorkerConfig,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly redis: RedisConnections,
  ) {
    this.reader = new StreamReader('realtime', redis.openBlocking('realtime-reader'), redis.commands);
  }

  onApplicationBootstrap(): void {
    this.task.start(() => this.run());
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.task.stop();
  }

  private async run(): Promise<void> {
    let failures = 0;
    let entries: StreamEntry[] = [];
    while (!this.task.stopping) {
      try {
        if (entries.length === 0) {
          entries = await this.nextEntries();
        }
        if (entries.length > 0) {
          await this.advance(entries);
          await this.reader.acknowledge(entries.map((entry) => entry.id));
          entries = [];
        }
        failures = 0;
      } catch (error) {
        if (failures === 0) {
          this.logger.warn({ err: (error as Error).message, consumer: 'realtime' }, 'realtime iteration failed, retrying');
        }
        await this.task.pause(retryDelayMs(failures));
        failures += 1;
      }
    }
  }

  private async nextEntries(): Promise<StreamEntry[]> {
    if (Date.now() - this.lastClaimAt >= this.config.PENDING_CLAIM_IDLE_MS) {
      this.lastClaimAt = Date.now();
      const claimed = await this.reader.claimIdle(this.config.PENDING_CLAIM_IDLE_MS, this.config.HISTORY_BATCH_SIZE);
      if (claimed.length > 0) {
        return claimed;
      }
    }
    return this.reader.readNew(this.config.HISTORY_BATCH_SIZE, readBlockMs);
  }

  private async advance(entries: StreamEntry[]): Promise<void> {
    await Promise.all(
      newestPerVehicle(entries).map((position) =>
        advanceLastPositionScript.run(
          this.redis.commands,
          [lastPositionsKey(position.fleetId)],
          [
            position.vehicleId,
            position.recordedAtMs,
            encodeLastPosition({
              lat: position.lat,
              lng: position.lng,
              speedKmh: position.speedKmh,
              heading: position.heading,
              recordedAt: position.recordedAt,
              recordedAtMs: position.recordedAtMs,
            }),
            fleetChannel(position.fleetId),
            positionMessage(position),
          ],
        ),
      ),
    );
  }
}
