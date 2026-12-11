import { Injectable } from '@nestjs/common';
import { Counter, Histogram } from 'prom-client';
import { type StreamGroup } from '../domain/redis-keys.js';
import { MetricsRegistry } from '../infra/metrics.js';

export const batchSizeBuckets = [1, 5, 10, 25, 50, 100, 200, 300, 400, 500];
export const writeDurationBucketsSeconds = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

@Injectable()
export class WorkerMetrics {
  private readonly batchSize: Histogram;
  private readonly writeDuration: Histogram<'outcome'>;
  private readonly deadLetters: Counter<'group'>;

  constructor(metrics: MetricsRegistry) {
    const registers = [metrics.registry];
    this.batchSize = new Histogram({
      name: 'tracking_db_batch_size',
      help: 'Positions in each INSERT that Postgres accepted.',
      buckets: batchSizeBuckets,
      registers,
    });
    this.writeDuration = new Histogram({
      name: 'tracking_db_write_duration_seconds',
      help: 'Duration of each history INSERT, by outcome.',
      labelNames: ['outcome'],
      buckets: writeDurationBucketsSeconds,
      registers,
    });
    this.deadLetters = new Counter({
      name: 'tracking_dead_letter_total',
      help: 'Stream entries moved to the dead-letter stream, by consumer group.',
      labelNames: ['group'],
      registers,
    });
    this.writeDuration.zero({ outcome: 'ok' });
    this.writeDuration.zero({ outcome: 'error' });
    this.deadLetters.inc({ group: 'history' }, 0);
  }

  async timeWrite<T>(rows: number, write: () => Promise<T>): Promise<T> {
    const stop = this.writeDuration.startTimer();
    try {
      const result = await write();
      stop({ outcome: 'ok' });
      this.batchSize.observe(rows);
      return result;
    } catch (error) {
      stop({ outcome: 'error' });
      throw error;
    }
  }

  deadLettered(group: StreamGroup, count: number): void {
    this.deadLetters.inc({ group }, count);
  }
}
