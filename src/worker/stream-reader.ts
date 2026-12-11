import { hostname } from 'node:os';
import type { Redis } from 'ioredis';
import { positionsStream, type StreamGroup } from '../domain/redis-keys.js';

export interface StreamEntry {
  id: string;
  fields: string[];
  deliveries: number;
}

type RawEntry = [id: string, fields: string[]];
type PendingSummary = [id: string, consumer: string, idleMs: number, deliveries: number];

export const consumerName = `${hostname()}-${String(process.pid)}`;

export class StreamReader {
  constructor(
    private readonly group: StreamGroup,
    private readonly blocking: Redis,
    private readonly commands: Redis,
  ) {}

  async readNew(count: number, blockMs: number): Promise<StreamEntry[]> {
    const reply = (await this.blocking.xreadgroup(
      'GROUP',
      this.group,
      consumerName,
      'COUNT',
      count,
      'BLOCK',
      blockMs,
      'STREAMS',
      positionsStream,
      '>',
    )) as [string, RawEntry[]][] | null;
    const entries = reply?.[0]?.[1] ?? [];
    return entries.map(([id, fields]) => ({ id, fields, deliveries: 1 }));
  }

  async claimIdle(minIdleMs: number, count: number): Promise<StreamEntry[]> {
    const pending = (await this.commands.xpending(positionsStream, this.group, 'IDLE', minIdleMs, '-', '+', count)) as PendingSummary[];
    if (pending.length === 0) {
      return [];
    }
    const deliveries = new Map(pending.map(([id, , , delivered]) => [id, delivered + 1]));
    const claimed = (await this.commands.xclaim(
      positionsStream,
      this.group,
      consumerName,
      minIdleMs,
      ...pending.map(([id]) => id),
    )) as (RawEntry | null)[];
    return claimed
      .filter((entry): entry is RawEntry => entry !== null)
      .map(([id, fields]) => ({ id, fields, deliveries: deliveries.get(id) ?? 1 }));
  }

  async append(stream: string, fields: string[]): Promise<void> {
    await this.commands.xadd(stream, '*', ...fields);
  }

  async acknowledge(ids: string[]): Promise<void> {
    if (ids.length > 0) {
      await this.commands.call('XACKDEL', positionsStream, this.group, 'ACKED', 'IDS', ids.length, ...ids);
    }
  }
}
