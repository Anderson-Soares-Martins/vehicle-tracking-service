import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { CONFIG, type Config } from '../config/config.js';
import { MetricsRegistry } from '../infra/metrics.js';
import { DEPENDENCY_CHECKS, type DependencyCheck, evaluateReadiness, type Readiness } from './readiness.js';

@Controller()
export class OperationsController {
  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(DEPENDENCY_CHECKS) private readonly checks: DependencyCheck[],
    private readonly metrics: MetricsRegistry,
  ) {}

  @Get('health')
  health(): { status: 'ok'; role: string } {
    return { status: 'ok', role: this.config.ROLE };
  }

  @Get('ready')
  async ready(@Res({ passthrough: true }) reply: FastifyReply): Promise<Readiness> {
    const readiness = await evaluateReadiness(this.config.ROLE, this.checks);
    void reply.status(readiness.status === 'unavailable' ? 503 : 200);
    return readiness;
  }

  @Get('metrics')
  async render(@Res({ passthrough: true }) reply: FastifyReply): Promise<string> {
    void reply.header('content-type', this.metrics.contentType);
    return this.metrics.render();
  }
}
