import { Inject, Injectable } from '@nestjs/common';
import { type Attendant, AttendantTokenVerifier } from '../../auth/attendant-token.js';
import { bearerToken } from '../../auth/bearer-token.js';
import { CONFIG, type ApiConfig } from '../../config/config.js';
import type { IncomingPosition } from '../../domain/position.js';
import { fleetsKey, vehicleFleetKey } from '../../domain/redis-keys.js';
import type { VehicleState } from '../../domain/vehicle-state.js';
import { ApiError, unauthorized, withPostgres, withRedis } from '../../http/api-error.js';
import { RedisConnections } from '../../infra/redis.js';
import { VehicleStateReader } from '../../infra/vehicle-state-reader.js';
import { encodeCursor, type HistoryQuery } from './history-query.js';
import { PositionHistoryRepository } from './position-history.repository.js';

export interface HistoryPage {
  vehicleId: string;
  items: IncomingPosition[];
  nextCursor: string | null;
}

export interface FleetPositions {
  fleetId: string;
  vehicles: VehicleState[];
}

@Injectable()
export class QueriesService {
  private readonly verifier: AttendantTokenVerifier;
  private readonly states: VehicleStateReader;

  constructor(
    @Inject(CONFIG) config: ApiConfig,
    private readonly redis: RedisConnections,
    private readonly history: PositionHistoryRepository,
  ) {
    this.verifier = new AttendantTokenVerifier(config.ATTENDANT_JWT_SECRET);
    this.states = new VehicleStateReader(redis.commands);
  }

  async authenticate(authorization: string | undefined): Promise<Attendant> {
    const attendant = await this.verifier.verify(bearerToken(authorization));
    if (attendant === undefined) {
      throw unauthorized();
    }
    return attendant;
  }

  async lastPosition(attendant: Attendant, vehicleId: string): Promise<VehicleState> {
    const fleetId = await this.allowedFleetOf(attendant, vehicleId);
    const state = await withRedis(() => this.states.readVehicle(fleetId, vehicleId));
    if (state === undefined) {
      throw new ApiError(404, 'position_not_found', 'O veículo ainda não tem posição processada.');
    }
    return state;
  }

  async historyPage(attendant: Attendant, vehicleId: string, query: HistoryQuery): Promise<HistoryPage> {
    await this.allowedFleetOf(attendant, vehicleId);
    const rows = await withPostgres(() => this.history.find(vehicleId, query, query.limit + 1));
    const items = rows.slice(0, query.limit);
    const last = items.at(-1);
    const nextCursor = rows.length > query.limit && last !== undefined ? encodeCursor(Date.parse(last.recordedAt)) : null;
    return { vehicleId, items, nextCursor };
  }

  async fleetPositions(attendant: Attendant, fleetId: string): Promise<FleetPositions> {
    this.ensureFleetAllowed(attendant, fleetId);
    const exists = await withRedis(() => this.redis.commands.sismember(fleetsKey, fleetId));
    if (exists === 0) {
      throw new ApiError(404, 'fleet_not_found', 'A frota não está no cadastro.');
    }
    return { fleetId, vehicles: await withRedis(() => this.states.readFleet(fleetId)) };
  }

  private async allowedFleetOf(attendant: Attendant, vehicleId: string): Promise<string> {
    const fleetId = await withRedis(() => this.redis.commands.get(vehicleFleetKey(vehicleId)));
    if (fleetId === null) {
      throw new ApiError(404, 'vehicle_not_found', 'O veículo não está no cadastro.');
    }
    this.ensureFleetAllowed(attendant, fleetId);
    return fleetId;
  }

  private ensureFleetAllowed(attendant: Attendant, fleetId: string): void {
    if (!attendant.fleetIds.has(fleetId)) {
      throw new ApiError(403, 'fleet_forbidden', 'Sem permissão para a frota deste recurso.');
    }
  }
}
