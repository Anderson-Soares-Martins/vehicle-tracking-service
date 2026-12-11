import { Injectable, type OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { FastifyInstance } from 'fastify';
import { ApiMetrics } from '../api-metrics.js';
import { ingestRoute } from './ingestion.controller.js';

@Injectable()
export class IngestRequestTimer implements OnModuleInit {
  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly metrics: ApiMetrics,
  ) {}

  onModuleInit(): void {
    const fastify = this.adapterHost.httpAdapter.getInstance<FastifyInstance>();
    fastify.addHook('onResponse', (request, reply, done) => {
      if (request.method === 'POST' && request.routeOptions.url === ingestRoute) {
        this.metrics.observeIngestRequest(reply.statusCode, reply.elapsedTime / 1_000);
      }
      done();
    });
  }
}
