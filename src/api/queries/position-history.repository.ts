import { Injectable } from '@nestjs/common';
import type { IncomingPosition } from '../../domain/position.js';
import { Database } from '../../infra/database/database.js';
import type { HistoryQuery } from './history-query.js';

interface PositionRow {
  lat: number;
  lng: number;
  speed_kmh: number;
  heading: number;
  recorded_at: Date;
}

const selectHistory = `
  SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, speed_kmh, heading, recorded_at
  FROM vehicle_positions
  WHERE vehicle_id = $1
    AND recorded_at >= $2::timestamptz
    AND recorded_at < $3::timestamptz
    AND ($4::timestamptz IS NULL OR recorded_at > $4::timestamptz)
  ORDER BY recorded_at
  LIMIT $5`;

const isoOf = (ms: number): string => new Date(ms).toISOString();

@Injectable()
export class PositionHistoryRepository {
  constructor(private readonly database: Database) {}

  async find(vehicleId: string, query: HistoryQuery, rows: number): Promise<IncomingPosition[]> {
    const result = await this.database.query<PositionRow>(selectHistory, [
      vehicleId,
      isoOf(query.fromMs),
      isoOf(query.toMs),
      query.afterMs === undefined ? null : isoOf(query.afterMs),
      rows,
    ]);
    return result.rows.map((row) => ({
      lat: row.lat,
      lng: row.lng,
      speedKmh: row.speed_kmh,
      heading: row.heading,
      recordedAt: row.recorded_at.toISOString(),
    }));
  }
}
