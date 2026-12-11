import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { delay, eventually } from '../blackbox/support/eventually.js';
import { startInfrastructure, type Infrastructure } from '../blackbox/support/infrastructure.js';
import { scrapeMetrics } from '../blackbox/support/prometheus.js';
import { findFreePort, ServiceProcess } from '../blackbox/support/service-process.js';

const maxDeliveries = 3;
const claimIdleMs = 300;

interface QueuedPosition {
  vehicleId: string;
  fleetId: string;
  lat: number;
  lng: number;
  speedKmh: number;
  heading: number;
  recordedAt: string;
  recordedAtMs: number;
  receivedAt: string;
}

function queued(vehicleId: string, recordedAt: string): QueuedPosition {
  return {
    vehicleId,
    fleetId: 'dead-letter-fleet',
    lat: -27.5954,
    lng: -48.548,
    speedKmh: 42.5,
    heading: 180,
    recordedAt,
    recordedAtMs: Date.parse(recordedAt) || 0,
    receivedAt: new Date().toISOString(),
  };
}

function fieldsToRecord(fields: string[]): Record<string, string> {
  const record: Record<string, string> = {};
  for (let index = 0; index + 1 < fields.length; index += 2) {
    record[fields[index] ?? ''] = fields[index + 1] ?? '';
  }
  return record;
}

describe('worker dead-letter', () => {
  let infrastructure: Infrastructure;
  let redis: Redis;
  let database: pg.Pool;
  let worker: ServiceProcess;

  async function deadLetters(): Promise<Record<string, string>[]> {
    const entries = (await redis.xrange('positions:dead-letter', '-', '+')) as [string, string[]][];
    return entries.map(([, fields]) => fieldsToRecord(fields));
  }

  async function storedRecordedAt(vehicleId: string): Promise<string[]> {
    const result = await database.query<{ recorded_at: Date }>(
      'SELECT recorded_at FROM vehicle_positions WHERE vehicle_id = $1 ORDER BY recorded_at',
      [vehicleId],
    );
    return result.rows.map((row) => row.recorded_at.toISOString());
  }

  beforeAll(async () => {
    infrastructure = await startInfrastructure();
    redis = new Redis(infrastructure.redisUrl);
    database = new pg.Pool({ connectionString: infrastructure.databaseUrl });
    database.on('error', () => undefined);
    worker = new ServiceProcess('worker', 'integration-dead-letter-worker', await findFreePort(), {
      NODE_ENV: 'test',
      LOG_LEVEL: 'info',
      REDIS_URL: infrastructure.redisUrl,
      DATABASE_URL: infrastructure.databaseUrl,
      PENDING_CLAIM_IDLE_MS: String(claimIdleMs),
      DEAD_LETTER_MAX_DELIVERIES: String(maxDeliveries),
      HISTORY_FLUSH_INTERVAL_MS: '50',
    });
    await worker.start();
    await eventually(async () => {
      expect(await storedRecordedAt('warm-up')).toEqual([]);
    });
  }, 180_000);

  afterAll(async () => {
    await worker.stop();
    redis.disconnect();
    await database.end();
    await infrastructure.stop();
  }, 60_000);

  async function deadLetterCount(): Promise<number> {
    return (await scrapeMetrics(worker.baseUrl)).value('tracking_dead_letter_total', { group: 'history' });
  }

  it('moves entries the database refuses and entries that do not decode to the dead-letter stream after the delivery limit', async () => {
    const countedBefore = await deadLetterCount();
    const good = queued('good-vehicle', '2026-12-11T12:00:00.000Z');
    const refusedByDatabase = queued('poison-vehicle', '2026-99-99T00:00:00.000Z');
    const refusedId = await redis.xadd('positions', '*', 'position', JSON.stringify(refusedByDatabase));
    const garbageId = await redis.xadd('positions', '*', 'position', 'not json');
    await redis.xadd('positions', '*', 'position', JSON.stringify(good));

    await eventually(
      async () => {
        expect(await deadLetters()).toHaveLength(2);
      },
      { timeoutMs: 20_000, intervalMs: 200 },
    );

    const letters = await deadLetters();
    expect(letters.map((letter) => letter['entry-id']).sort()).toEqual([refusedId, garbageId].sort());
    expect(letters.every((letter) => letter.group === 'history' && letter.deliveries === String(maxDeliveries))).toBe(true);
    expect(letters.find((letter) => letter['entry-id'] === refusedId)?.position).toBe(JSON.stringify(refusedByDatabase));
    expect(await storedRecordedAt('good-vehicle')).toEqual([good.recordedAt]);
    expect((await deadLetterCount()) - countedBefore).toBe(2);
    await eventually(async () => {
      expect(await redis.xlen('positions')).toBe(0);
    });
  });

  it('does not count deliveries that failed because Postgres was down', async () => {
    const before = (await deadLetters()).length;
    const countedBefore = await deadLetterCount();
    const position = queued('outage-vehicle', '2026-12-11T12:30:00.000Z');
    try {
      await infrastructure.setAvailable('postgres', false);
      await redis.xadd('positions', '*', 'position', JSON.stringify(position));
      await delay(claimIdleMs * (maxDeliveries + 3));
    } finally {
      await infrastructure.clearFaults();
    }

    await eventually(
      async () => {
        expect(await storedRecordedAt('outage-vehicle')).toEqual([position.recordedAt]);
      },
      { timeoutMs: 20_000, intervalMs: 200 },
    );
    expect(await deadLetters()).toHaveLength(before);
    expect(await deadLetterCount()).toBe(countedBefore);
  });
});
