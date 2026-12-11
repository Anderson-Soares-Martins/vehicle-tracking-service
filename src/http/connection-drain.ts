import { Injectable, type OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { FastifyInstance } from 'fastify';

export const drainDeadlineMs = 10_000;

@Injectable()
export class ConnectionDrain implements OnModuleInit {
  constructor(private readonly adapterHost: HttpAdapterHost) {}

  onModuleInit(): void {
    const fastify = this.adapterHost.httpAdapter.getInstance<FastifyInstance>();
    let draining = false;
    fastify.addHook('onSend', (_request, reply, payload, done) => {
      if (draining) {
        reply.header('connection', 'close');
      }
      done(null, payload);
    });
    fastify.addHook('preClose', (done) => {
      draining = true;
      const deadline = setTimeout(() => {
        fastify.server.closeAllConnections();
      }, drainDeadlineMs);
      deadline.unref();
      fastify.server.once('close', () => {
        clearTimeout(deadline);
      });
      done();
    });
  }
}
