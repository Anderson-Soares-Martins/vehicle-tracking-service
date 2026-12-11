import type { Redis } from 'ioredis';
import { positionsStream, streamGroups } from '../domain/redis-keys.js';

export async function ensureStreamGroups(redis: Redis): Promise<void> {
  for (const group of streamGroups) {
    try {
      await redis.xgroup('CREATE', positionsStream, group, '0', 'MKSTREAM');
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('BUSYGROUP')) {
        throw error;
      }
    }
  }
}
