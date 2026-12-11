import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram } from 'prom-client';
import { rejectionReasons, type RejectionReason } from '../domain/position.js';
import { type StreamGroup, streamGroups } from '../domain/redis-keys.js';
import { MetricsRegistry } from '../infra/metrics.js';

export const ingestDurationBucketsSeconds = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.15, 0.25, 0.5, 1, 2.5];

export interface IngestOutcome {
  accepted: number;
  duplicates: number;
  rejected: { reason: RejectionReason }[];
}

@Injectable()
export class ApiMetrics {
  private readonly received: Counter<'status'>;
  private readonly rejected: Counter<'reason'>;
  private readonly ingestDuration: Histogram<'code'>;
  private readonly queuePending: Gauge<'group'>;

  constructor(metrics: MetricsRegistry) {
    const registers = [metrics.registry];
    this.received = new Counter({
      name: 'tracking_positions_received_total',
      help: 'Positions evaluated in answered ingest batches, by outcome.',
      labelNames: ['status'],
      registers,
    });
    this.rejected = new Counter({
      name: 'tracking_positions_rejected_total',
      help: 'Positions refused by validation, by reason.',
      labelNames: ['reason'],
      registers,
    });
    this.ingestDuration = new Histogram({
      name: 'tracking_ingest_request_duration_seconds',
      help: 'Duration of POST /v1/positions from arrival to response, by HTTP status code.',
      labelNames: ['code'],
      buckets: ingestDurationBucketsSeconds,
      registers,
    });
    this.queuePending = new Gauge({
      name: 'tracking_queue_pending_messages',
      help: 'Stream entries a consumer group has not confirmed yet: delivered and pending plus not yet delivered.',
      labelNames: ['group'],
      registers,
    });
    for (const status of ['accepted', 'duplicate', 'rejected']) {
      this.received.inc({ status }, 0);
    }
    for (const reason of rejectionReasons) {
      this.rejected.inc({ reason }, 0);
    }
    this.ingestDuration.zero({ code: '202' });
    for (const group of streamGroups) {
      this.queuePending.set({ group }, 0);
    }
  }

  recordIngest(outcome: IngestOutcome): void {
    this.received.inc({ status: 'accepted' }, outcome.accepted);
    this.received.inc({ status: 'duplicate' }, outcome.duplicates);
    this.received.inc({ status: 'rejected' }, outcome.rejected.length);
    for (const { reason } of outcome.rejected) {
      this.rejected.inc({ reason });
    }
  }

  observeIngestRequest(statusCode: number, seconds: number): void {
    this.ingestDuration.observe({ code: String(statusCode) }, seconds);
  }

  setQueuePending(pending: ReadonlyMap<StreamGroup, number>): void {
    for (const [group, value] of pending) {
      this.queuePending.set({ group }, value);
    }
  }

  forgetQueuePending(): void {
    this.queuePending.reset();
  }
}
