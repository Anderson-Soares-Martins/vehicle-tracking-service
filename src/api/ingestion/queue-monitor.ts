import { type BeforeApplicationShutdown, Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { CONFIG, type ApiConfig } from '../../config/config.js';
import { positionsStream } from '../../domain/redis-keys.js';
import { RedisConnections } from '../../infra/redis.js';

export const queueSampleIntervalMs = 1_000;

@Injectable()
export class QueueMonitor implements OnModuleInit, BeforeApplicationShutdown {
  private length = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    @Inject(CONFIG) private readonly config: ApiConfig,
    private readonly redis: RedisConnections,
  ) {}

  onModuleInit(): void {
    void this.sample();
    this.timer = setInterval(() => void this.sample(), queueSampleIntervalMs);
  }

  beforeApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  isFull(): boolean {
    return this.length > this.config.QUEUE_MAX_LENGTH;
  }

  private async sample(): Promise<void> {
    try {
      this.length = await this.redis.commands.xlen(positionsStream);
    } catch {
      return;
    }
  }
}
