import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Inject, Injectable } from '@nestjs/common';
import { from as copyFrom } from 'pg-copy-streams';
import { CONFIG, type WorkerConfig } from '../../config/config.js';
import type { QueuedPosition } from '../../domain/queued-position.js';
import { Database } from '../../infra/database/database.js';
import { WorkerMetrics } from '../worker-metrics.js';

const columns = 'vehicle_id, recorded_at, received_at, location, speed_kmh, heading';
const onConflict = 'ON CONFLICT (vehicle_id, recorded_at) DO NOTHING';

const insertBatch = `
  INSERT INTO vehicle_positions (${columns})
  SELECT vehicle_id, recorded_at, received_at, ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography, speed_kmh, heading
  FROM unnest($1::text[], $2::timestamptz[], $3::timestamptz[], $4::float8[], $5::float8[], $6::float8[], $7::float8[])
    AS batch(vehicle_id, recorded_at, received_at, lat, lng, speed_kmh, heading)
  ${onConflict}`;

const insertOne = `
  INSERT INTO vehicle_positions (${columns})
  VALUES ($1, $2, $3, ST_SetSRID(ST_MakePoint($5, $4), 4326)::geography, $6, $7)
  ${onConflict}`;

const openStaging = `
  BEGIN;
  CREATE TEMP TABLE IF NOT EXISTS history_staging (
    vehicle_id text, recorded_at timestamptz, received_at timestamptz, lat float8, lng float8, speed_kmh float8, heading float8
  ) ON COMMIT DELETE ROWS`;

const copyIntoStaging = 'COPY history_staging (vehicle_id, recorded_at, received_at, lat, lng, speed_kmh, heading) FROM STDIN (FORMAT csv)';

const mergeStaging = `
  INSERT INTO vehicle_positions (${columns})
  SELECT vehicle_id, recorded_at, received_at, ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography, speed_kmh, heading
  FROM history_staging
  ${onConflict}`;

function csvText(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function csvLine(position: QueuedPosition): string {
  return [
    csvText(position.vehicleId),
    csvText(position.recordedAt),
    csvText(position.receivedAt),
    String(position.lat),
    String(position.lng),
    String(position.speedKmh),
    String(position.heading),
  ].join(',');
}

function rowValues(position: QueuedPosition): unknown[] {
  return [position.vehicleId, position.recordedAt, position.receivedAt, position.lat, position.lng, position.speedKmh, position.heading];
}

@Injectable()
export class PositionHistoryWriter {
  constructor(
    @Inject(CONFIG) private readonly config: WorkerConfig,
    private readonly database: Database,
    private readonly metrics: WorkerMetrics,
  ) {}

  insert(positions: QueuedPosition[]): Promise<number> {
    return this.metrics.timeWrite(positions.length, () => this.write(positions));
  }

  private write(positions: QueuedPosition[]): Promise<number> {
    switch (this.config.HISTORY_WRITE_MODE) {
      case 'row':
        return this.insertEach(positions);
      case 'batch':
        return this.insertBatch(positions);
      case 'copy':
        return this.copyAndMerge(positions);
    }
  }

  private async insertEach(positions: QueuedPosition[]): Promise<number> {
    let stored = 0;
    for (const position of positions) {
      const result = await this.database.query(insertOne, rowValues(position));
      stored += result.rowCount ?? 0;
    }
    return stored;
  }

  private async insertBatch(positions: QueuedPosition[]): Promise<number> {
    const result = await this.database.query(insertBatch, [
      positions.map((position) => position.vehicleId),
      positions.map((position) => position.recordedAt),
      positions.map((position) => position.receivedAt),
      positions.map((position) => position.lat),
      positions.map((position) => position.lng),
      positions.map((position) => position.speedKmh),
      positions.map((position) => position.heading),
    ]);
    return result.rowCount ?? 0;
  }

  private async copyAndMerge(positions: QueuedPosition[]): Promise<number> {
    const client = await this.database.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query(openStaging);
      await pipeline(Readable.from([`${positions.map(csvLine).join('\n')}\n`]), client.query(copyFrom(copyIntoStaging)));
      const result = await client.query(mergeStaging);
      await client.query('COMMIT');
      return result.rowCount ?? 0;
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError: unknown) => {
        broken = rollbackError as Error;
      });
      throw error;
    } finally {
      client.release(broken);
    }
  }
}
