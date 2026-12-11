import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import { RouteSchema } from '@nestjs/platform-fastify';
import type { FastifyRequest } from 'fastify';
import { authenticatedDevice } from './device-authenticator.js';
import { type IngestResult, IngestionService, type PositionBatch } from './ingestion.service.js';
import { positionBatchSchema } from './position-batch.schema.js';

export const ingestRoute = '/v1/positions';

@Controller(ingestRoute)
export class IngestionController {
  constructor(private readonly ingestion: IngestionService) {}

  @Post()
  @HttpCode(202)
  @RouteSchema({ body: positionBatchSchema })
  ingest(@Req() request: FastifyRequest, @Body() batch: PositionBatch): Promise<IngestResult> {
    return this.ingestion.ingest(authenticatedDevice(request), batch);
  }
}
