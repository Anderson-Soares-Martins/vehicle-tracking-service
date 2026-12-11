import { type BeforeApplicationShutdown, Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { CONFIG, type ApiConfig } from '../../config/config.js';
import { positionsStream, type StreamGroup, streamGroups } from '../../domain/redis-keys.js';
import { RedisConnections } from '../../infra/redis.js';
import { ApiMetrics } from '../api-metrics.js';

export const queueSampleIntervalMs = 1_000;

function fieldsOf(entry: unknown): Map<string, unknown> {
  const fields = new Map<string, unknown>();
  if (!Array.isArray(entry)) {
    return fields;
  }
  for (let index = 0; index + 1 < entry.length; index += 2) {
    fields.set(String(entry[index]), entry[index + 1]);
  }
  return fields;
}

function isKnownGroup(name: unknown): name is StreamGroup {
  return streamGroups.some((group) => group === name);
}

export function unconfirmedPerGroup(xinfoGroupsReply: unknown, streamLength: number): Map<StreamGroup, number> {
  const unconfirmed = new Map<StreamGroup, number>(streamGroups.map((group) => [group, streamLength]));
  const groups: unknown[] = Array.isArray(xinfoGroupsReply) ? xinfoGroupsReply : [];
  for (const entry of groups) {
    const fields = fieldsOf(entry);
    const name = fields.get('name');
    const pending = Number(fields.get('pending'));
    const lag = fields.get('lag');
    if (isKnownGroup(name) && lag !== null && lag !== undefined && Number.isFinite(pending)) {
      unconfirmed.set(name, pending + Number(lag));
    }
  }
  return unconfirmed;
}

@Injectable()
export class QueueMonitor implements OnModuleInit, BeforeApplicationShutdown {
  private length = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    @Inject(CONFIG) private readonly config: ApiConfig,
    private readonly redis: RedisConnections,
    private readonly metrics: ApiMetrics,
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
    let groups: unknown;
    try {
      this.length = await this.redis.commands.xlen(positionsStream);
      groups = await this.readGroups();
    } catch {
      this.metrics.forgetQueuePending();
      return;
    }
    this.metrics.setQueuePending(unconfirmedPerGroup(groups, this.length));
  }

  private async readGroups(): Promise<unknown> {
    try {
      return await this.redis.commands.call('XINFO', 'GROUPS', positionsStream);
    } catch (error) {
      if (error instanceof Error && error.message.includes('no such key')) {
        return [];
      }
      throw error;
    }
  }
}
