import { type BeforeApplicationShutdown, Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { CONFIG, type WorkerConfig } from '../../config/config.js';
import { decodeQueuedPosition, type QueuedPosition } from '../../domain/queued-position.js';
import { deadLetterStream } from '../../domain/redis-keys.js';
import { isDataError } from '../../infra/database/database.js';
import { SchemaMigrator } from '../../infra/database/schema-migrator.js';
import { LOGGER, type Logger } from '../../infra/logger.js';
import { RedisConnections } from '../../infra/redis.js';
import { BackgroundTask, retryDelayMs } from '../background-task.js';
import { type StreamEntry, StreamReader } from '../stream-reader.js';
import { WorkerMetrics } from '../worker-metrics.js';
import { PositionHistoryWriter } from './position-history.writer.js';

interface DecodedEntry {
  entry: StreamEntry;
  position: QueuedPosition;
}

@Injectable()
export class HistoryConsumer implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly task = new BackgroundTask();
  private readonly reader: StreamReader;
  private lastClaimAt = 0;

  constructor(
    @Inject(CONFIG) private readonly config: WorkerConfig,
    @Inject(LOGGER) private readonly logger: Logger,
    redis: RedisConnections,
    private readonly migrator: SchemaMigrator,
    private readonly writer: PositionHistoryWriter,
    private readonly metrics: WorkerMetrics,
  ) {
    this.reader = new StreamReader('history', redis.openBlocking('history-reader'), redis.commands);
  }

  onApplicationBootstrap(): void {
    this.task.start(() => this.run());
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.task.stop();
  }

  private async run(): Promise<void> {
    await this.task.until(this.migrator.ready);
    let failures = 0;
    while (!this.task.stopping) {
      try {
        const entries = await this.nextEntries();
        if (entries.length > 0) {
          await this.persist(entries);
        }
        failures = 0;
      } catch (error) {
        this.logger.warn({ err: (error as Error).message, consumer: 'history' }, 'history iteration failed');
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
    return this.readBatch();
  }

  private async readBatch(): Promise<StreamEntry[]> {
    const batch: StreamEntry[] = [];
    let deadline: number | undefined;
    while (batch.length < this.config.HISTORY_BATCH_SIZE && !this.task.stopping) {
      const blockMs = deadline === undefined ? this.config.HISTORY_FLUSH_INTERVAL_MS : deadline - Date.now();
      if (blockMs <= 0) {
        break;
      }
      const entries = await this.reader.readNew(this.config.HISTORY_BATCH_SIZE - batch.length, blockMs);
      if (entries.length === 0) {
        break;
      }
      batch.push(...entries);
      deadline ??= Date.now() + this.config.HISTORY_FLUSH_INTERVAL_MS;
    }
    return batch;
  }

  private async persist(entries: StreamEntry[]): Promise<void> {
    const decoded: DecodedEntry[] = [];
    const bad: StreamEntry[] = [];
    for (const entry of entries) {
      const position = decodeQueuedPosition(entry.fields);
      if (position === undefined) {
        bad.push(entry);
      } else {
        decoded.push({ entry, position });
      }
    }
    const written = await this.writeUntilDone(decoded);
    if (written === undefined) {
      return;
    }
    for (const failed of written.failed) {
      bad.push(failed.entry);
    }
    const exhausted = bad.filter((entry) => entry.deliveries >= this.config.DEAD_LETTER_MAX_DELIVERIES);
    await this.deadLetter(exhausted);
    await this.reader.acknowledge([...written.stored.map(({ entry }) => entry.id), ...exhausted.map((entry) => entry.id)]);
    if (bad.length > exhausted.length) {
      this.logger.warn({ entries: bad.length - exhausted.length }, 'entries with bad data stay pending for another delivery');
    }
  }

  private async writeUntilDone(entries: DecodedEntry[]): Promise<{ stored: DecodedEntry[]; failed: DecodedEntry[] } | undefined> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.write(entries);
      } catch (error) {
        if (this.task.stopping) {
          return undefined;
        }
        if (attempt === 0) {
          this.logger.warn({ err: (error as Error).message, entries: entries.length }, 'history write failed, retrying');
        }
        await this.task.pause(retryDelayMs(attempt));
      }
    }
  }

  private async write(entries: DecodedEntry[]): Promise<{ stored: DecodedEntry[]; failed: DecodedEntry[] }> {
    if (entries.length === 0) {
      return { stored: [], failed: [] };
    }
    try {
      await this.writer.insert(entries.map(({ position }) => position));
      return { stored: entries, failed: [] };
    } catch (error) {
      if (!isDataError(error)) {
        throw error;
      }
    }
    const stored: DecodedEntry[] = [];
    const failed: DecodedEntry[] = [];
    for (const entry of entries) {
      try {
        await this.writer.insert([entry.position]);
        stored.push(entry);
      } catch (error) {
        if (!isDataError(error)) {
          throw error;
        }
        this.logger.warn({ entryId: entry.entry.id, err: (error as Error).message }, 'position rejected by the database');
        failed.push(entry);
      }
    }
    return { stored, failed };
  }

  private async deadLetter(entries: StreamEntry[]): Promise<void> {
    for (const entry of entries) {
      await this.reader.append(deadLetterStream, [
        'entry-id',
        entry.id,
        'group',
        'history',
        'deliveries',
        String(entry.deliveries),
        'failed-at',
        new Date().toISOString(),
        ...entry.fields,
      ]);
      this.metrics.deadLettered('history', 1);
      this.logger.error({ entryId: entry.id, deliveries: entry.deliveries }, 'entry moved to the dead-letter stream');
    }
  }
}
