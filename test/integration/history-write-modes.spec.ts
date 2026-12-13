import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eventually } from '../blackbox/support/eventually.js';
import { startInfrastructure, type Infrastructure } from '../blackbox/support/infrastructure.js';
import { scrapeMetrics } from '../blackbox/support/prometheus.js';
import { findFreePort, ServiceProcess } from '../blackbox/support/service-process.js';

const modes = ['row', 'batch', 'copy'] as const;
const maxDeliveries = 3;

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

function queued(vehicleId: string, recordedAt: string, lat = -27.5954, lng = -48.548): QueuedPosition {
  return {
    vehicleId,
    fleetId: 'write-modes-fleet',
    lat,
    lng,
    speedKmh: 42.5,
    heading: 180,
    recordedAt,
    recordedAtMs: Date.parse(recordedAt) || 0,
    receivedAt: '2026-12-13T10:00:00.000Z',
  };
}

interface StoredPosition {
  recordedAt: string;
  lat: number;
  lng: number;
  speedKmh: number;
  heading: number;
}

describe('history write modes', () => {
  let infrastructure: Infrastructure;
  let redis: Redis;
  let database: pg.Pool;

  async function stored(vehicleId: string): Promise<StoredPosition[]> {
    const result = await database.query<{ recorded_at: Date; lat: number; lng: number; speed_kmh: number; heading: number }>(
      `SELECT recorded_at, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, speed_kmh, heading
       FROM vehicle_positions WHERE vehicle_id = $1 ORDER BY recorded_at`,
      [vehicleId],
    );
    return result.rows.map((row) => ({ recordedAt: row.recorded_at.toISOString(), lat: row.lat, lng: row.lng, speedKmh: row.speed_kmh, heading: row.heading }));
  }

  async function enqueue(...positions: QueuedPosition[]): Promise<void> {
    for (const position of positions) {
      await redis.xadd('positions', '*', 'position', JSON.stringify(position));
    }
  }

  beforeAll(async () => {
    infrastructure = await startInfrastructure();
    redis = new Redis(infrastructure.redisUrl);
    database = new pg.Pool({ connectionString: infrastructure.databaseUrl });
    database.on('error', () => undefined);
  }, 180_000);

  afterAll(async () => {
    redis.disconnect();
    await database.end();
    await infrastructure.stop();
  }, 60_000);

  describe.each(modes)('HISTORY_WRITE_MODE=%s', (mode) => {
    let worker: ServiceProcess;

    beforeAll(async () => {
      worker = new ServiceProcess('worker', `integration-write-mode-${mode}`, await findFreePort(), {
        NODE_ENV: 'test',
        LOG_LEVEL: 'info',
        REDIS_URL: infrastructure.redisUrl,
        DATABASE_URL: infrastructure.databaseUrl,
        HISTORY_WRITE_MODE: mode,
        PENDING_CLAIM_IDLE_MS: '300',
        DEAD_LETTER_MAX_DELIVERIES: String(maxDeliveries),
        HISTORY_FLUSH_INTERVAL_MS: '50',
      });
      await worker.start();
      await eventually(async () => {
        expect(await stored(`${mode}-warm-up`)).toEqual([]);
      });
    }, 60_000);

    afterAll(async () => {
      await worker.stop();
    }, 30_000);

    it('stores each position once, with the exact numbers, when the stream redelivers a written position and repeats another', async () => {
      const vehicleId = `${mode}-vehicle`;
      const written = queued(vehicleId, '2026-12-13T09:00:00.000Z');
      const repeated = queued(vehicleId, '2026-12-13T09:00:05.000Z');
      const precise = queued(vehicleId, '2026-12-13T09:00:10.000Z', -27.595412345678902, -48.54798765432101);
      await database.query(
        `INSERT INTO vehicle_positions (vehicle_id, recorded_at, received_at, location, speed_kmh, heading)
         VALUES ($1, $2, $3, ST_SetSRID(ST_MakePoint($5, $4), 4326)::geography, $6, $7)`,
        [written.vehicleId, written.recordedAt, written.receivedAt, written.lat, written.lng, written.speedKmh, written.heading],
      );

      await enqueue(written, repeated, repeated, precise);

      await eventually(
        async () => {
          expect(await stored(vehicleId)).toEqual(
            [written, repeated, precise].map((position) => ({
              recordedAt: position.recordedAt,
              lat: position.lat,
              lng: position.lng,
              speedKmh: position.speedKmh,
              heading: position.heading,
            })),
          );
        },
        { timeoutMs: 20_000, intervalMs: 200 },
      );
      await eventually(async () => {
        expect(await redis.xlen('positions')).toBe(0);
      });
      expect((await scrapeMetrics(worker.baseUrl)).value('tracking_dead_letter_total', { group: 'history' })).toBe(0);
    });

    it('keeps vehicle ids with commas, quotes and backslashes intact', async () => {
      const vehicleId = `${mode},"odd"\\id`;
      const position = queued(vehicleId, '2026-12-13T09:10:00.000Z');

      await enqueue(position);

      await eventually(
        async () => {
          expect((await stored(vehicleId)).map((row) => row.recordedAt)).toEqual([position.recordedAt]);
        },
        { timeoutMs: 20_000, intervalMs: 200 },
      );
    });

    it('stores the good positions of a batch and moves the one the database refuses to the dead-letter stream', async () => {
      const vehicleId = `${mode}-mixed`;
      const before = (await scrapeMetrics(worker.baseUrl)).value('tracking_dead_letter_total', { group: 'history' });
      const good = [queued(vehicleId, '2026-12-13T09:20:00.000Z'), queued(vehicleId, '2026-12-13T09:20:10.000Z')];
      const refused = queued(vehicleId, '2026-99-99T00:00:00.000Z');

      await enqueue(good[0] as QueuedPosition, refused, good[1] as QueuedPosition);

      await eventually(
        async () => {
          expect((await stored(vehicleId)).map((row) => row.recordedAt)).toEqual(good.map((position) => position.recordedAt));
          expect((await scrapeMetrics(worker.baseUrl)).value('tracking_dead_letter_total', { group: 'history' }) - before).toBe(1);
        },
        { timeoutMs: 20_000, intervalMs: 200 },
      );
    });
  });
});
