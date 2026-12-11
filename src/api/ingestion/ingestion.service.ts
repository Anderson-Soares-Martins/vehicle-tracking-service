import { Inject, Injectable } from '@nestjs/common';
import { CONFIG, type ApiConfig } from '../../config/config.js';
import { checkPosition, type IncomingPosition, type RejectionReason } from '../../domain/position.js';
import { encodeQueuedPosition } from '../../domain/queued-position.js';
import { dedupKey, lastSeenKey, positionsStream } from '../../domain/redis-keys.js';
import { ApiError, withRedis } from '../../http/api-error.js';
import { RedisConnections } from '../../infra/redis.js';
import { ApiMetrics } from '../api-metrics.js';
import type { Device } from './device-authenticator.js';
import { ingestPositionsScript } from './ingest-positions.lua.js';
import { QueueMonitor, queueSampleIntervalMs } from './queue-monitor.js';

export interface PositionBatch {
  vehicleId: string;
  positions: IncomingPosition[];
}

export interface IngestResult {
  accepted: number;
  duplicates: number;
  rejected: { index: number; reason: RejectionReason }[];
}

const retryAfterSeconds = String(Math.ceil(queueSampleIntervalMs / 1_000));

@Injectable()
export class IngestionService {
  constructor(
    @Inject(CONFIG) private readonly config: ApiConfig,
    private readonly redis: RedisConnections,
    private readonly queue: QueueMonitor,
    private readonly metrics: ApiMetrics,
  ) {}

  async ingest(device: Device, batch: PositionBatch): Promise<IngestResult> {
    const result = await this.evaluate(device, batch);
    this.metrics.recordIngest(result);
    return result;
  }

  private async evaluate(device: Device, batch: PositionBatch): Promise<IngestResult> {
    if (batch.vehicleId !== device.vehicleId) {
      throw new ApiError(403, 'vehicle_forbidden', 'O token do dispositivo não pertence a este veículo.');
    }
    if (this.queue.isFull()) {
      throw new ApiError(503, 'queue_full', 'A fila de processamento está cheia. Tente de novo depois do Retry-After.', {
        'retry-after': retryAfterSeconds,
      });
    }
    const nowMs = Date.now();
    const receivedAt = new Date(nowMs).toISOString();
    const limits = { maxFutureSkewMs: this.config.INGEST_MAX_FUTURE_SKEW_MS, maxAgeMs: this.config.INGEST_MAX_AGE_MS };
    const rejected: IngestResult['rejected'] = [];
    const keys: string[] = [];
    const payloads: string[] = [];
    batch.positions.forEach((position, index) => {
      const check = checkPosition(position, nowMs, limits);
      if (!check.valid) {
        rejected.push({ index, reason: check.reason });
        return;
      }
      keys.push(dedupKey(device.vehicleId, check.recordedAtMs));
      payloads.push(
        encodeQueuedPosition({
          vehicleId: device.vehicleId,
          fleetId: device.fleetId,
          lat: position.lat,
          lng: position.lng,
          speedKmh: position.speedKmh,
          heading: position.heading,
          recordedAt: new Date(check.recordedAtMs).toISOString(),
          recordedAtMs: check.recordedAtMs,
          receivedAt,
        }),
      );
    });
    if (keys.length === 0) {
      return { accepted: 0, duplicates: 0, rejected };
    }
    const accepted = await withRedis(() =>
      ingestPositionsScript.run(
        this.redis.commands,
        [positionsStream, lastSeenKey, ...keys],
        [device.vehicleId, nowMs, this.config.DEDUP_WINDOW_MS, ...payloads],
      ),
    );
    const acceptedCount = Number(accepted);
    return { accepted: acceptedCount, duplicates: keys.length - acceptedCount, rejected };
  }
}
