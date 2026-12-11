import type { Redis } from 'ioredis';
import { lastPositionsKey, lastSeenKey, offlineVehiclesKey } from '../domain/redis-keys.js';
import { decodeLastPosition, type LastPosition, toVehicleState, type VehicleState } from '../domain/vehicle-state.js';

export class VehicleStateReader {
  constructor(private readonly redis: Redis) {}

  async readFleet(fleetId: string): Promise<VehicleState[]> {
    const stored = await this.redis.hgetall(lastPositionsKey(fleetId));
    const positions = Object.entries(stored)
      .map(([vehicleId, raw]) => ({ vehicleId, position: decodeLastPosition(raw) }))
      .filter((entry): entry is { vehicleId: string; position: LastPosition } => entry.position !== undefined)
      .sort((left, right) => left.vehicleId.localeCompare(right.vehicleId));
    return this.withPresence(fleetId, positions);
  }

  async readVehicle(fleetId: string, vehicleId: string): Promise<VehicleState | undefined> {
    const raw = await this.redis.hget(lastPositionsKey(fleetId), vehicleId);
    const position = raw === null ? undefined : decodeLastPosition(raw);
    if (position === undefined) {
      return undefined;
    }
    const [state] = await this.withPresence(fleetId, [{ vehicleId, position }]);
    return state;
  }

  private async withPresence(fleetId: string, positions: { vehicleId: string; position: LastPosition }[]): Promise<VehicleState[]> {
    if (positions.length === 0) {
      return [];
    }
    const vehicleIds = positions.map(({ vehicleId }) => vehicleId);
    const [lastSeen, offline] = await Promise.all([
      this.redis.zmscore(lastSeenKey, ...vehicleIds),
      this.redis.smismember(offlineVehiclesKey, ...vehicleIds),
    ]);
    return positions.map(({ vehicleId, position }, index) => {
      const score = lastSeen[index];
      return toVehicleState(vehicleId, fleetId, position, {
        lastSeenMs: score === null || score === undefined ? null : Number(score),
        offline: offline[index] === 1,
      });
    });
  }
}
