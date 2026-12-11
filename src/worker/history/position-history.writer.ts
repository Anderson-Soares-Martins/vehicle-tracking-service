import { Injectable } from '@nestjs/common';
import type { QueuedPosition } from '../../domain/queued-position.js';
import { Database } from '../../infra/database/database.js';
import { WorkerMetrics } from '../worker-metrics.js';

const insertPositions = `
  INSERT INTO vehicle_positions (vehicle_id, recorded_at, received_at, location, speed_kmh, heading)
  SELECT vehicle_id, recorded_at, received_at, ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography, speed_kmh, heading
  FROM unnest($1::text[], $2::timestamptz[], $3::timestamptz[], $4::float8[], $5::float8[], $6::float8[], $7::float8[])
    AS batch(vehicle_id, recorded_at, received_at, lat, lng, speed_kmh, heading)
  ON CONFLICT (vehicle_id, recorded_at) DO NOTHING`;

@Injectable()
export class PositionHistoryWriter {
  constructor(
    private readonly database: Database,
    private readonly metrics: WorkerMetrics,
  ) {}

  async insert(positions: QueuedPosition[]): Promise<number> {
    const result = await this.metrics.timeWrite(positions.length, () => this.run(positions));
    return result.rowCount ?? 0;
  }

  private run(positions: QueuedPosition[]): ReturnType<Database['query']> {
    return this.database.query(insertPositions, [
      positions.map((position) => position.vehicleId),
      positions.map((position) => position.recordedAt),
      positions.map((position) => position.receivedAt),
      positions.map((position) => position.lat),
      positions.map((position) => position.lng),
      positions.map((position) => position.speedKmh),
      positions.map((position) => position.heading),
    ]);
  }
}
