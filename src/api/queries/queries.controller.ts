import { Controller, Get, Headers, Param, Query } from '@nestjs/common';
import type { VehicleState } from '../../domain/vehicle-state.js';
import { parseHistoryQuery } from './history-query.js';
import { type FleetPositions, type HistoryPage, QueriesService } from './queries.service.js';

@Controller('v1')
export class QueriesController {
  constructor(private readonly queries: QueriesService) {}

  @Get('vehicles/:vehicleId/last-position')
  async lastPosition(@Headers('authorization') authorization: string | undefined, @Param('vehicleId') vehicleId: string): Promise<VehicleState> {
    const attendant = await this.queries.authenticate(authorization);
    return this.queries.lastPosition(attendant, vehicleId);
  }

  @Get('vehicles/:vehicleId/history')
  async history(
    @Headers('authorization') authorization: string | undefined,
    @Param('vehicleId') vehicleId: string,
    @Query() query: Record<string, unknown>,
  ): Promise<HistoryPage> {
    const attendant = await this.queries.authenticate(authorization);
    return this.queries.historyPage(attendant, vehicleId, parseHistoryQuery(query));
  }

  @Get('fleets/:fleetId/vehicles/positions')
  async fleetPositions(@Headers('authorization') authorization: string | undefined, @Param('fleetId') fleetId: string): Promise<FleetPositions> {
    const attendant = await this.queries.authenticate(authorization);
    return this.queries.fleetPositions(attendant, fleetId);
  }
}
