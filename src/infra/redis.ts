import { once } from 'node:events';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis, type RedisOptions } from 'ioredis';
import type { Logger } from './logger.js';

const reconnectDelayMs = (attempt: number): number => Math.min(attempt * 100, 1_000);
const commandTimeoutMs = 1_000;
const blockingCommandGuardMs = 5_000;
const quitTimeoutMs = 500;

export class RedisConnections {
  readonly commands: Redis;
  private readonly clients: Redis[] = [];

  constructor(
    private readonly url: string,
    private readonly logger: Logger,
  ) {
    this.commands = this.open('commands', {
      enableOfflineQueue: false,
      commandTimeout: commandTimeoutMs,
      maxRetriesPerRequest: 1,
    });
  }

  openBlocking(name: string): Redis {
    return this.open(name, { maxRetriesPerRequest: null, blockingTimeout: blockingCommandGuardMs });
  }

  openSubscriber(name: string): Redis {
    return this.open(name, { maxRetriesPerRequest: null, autoResubscribe: true });
  }

  async waitUntilReady(client: Redis = this.commands): Promise<void> {
    if (client.status !== 'ready') {
      await once(client, 'ready');
    }
  }

  async close(): Promise<void> {
    await Promise.all(
      this.clients.map(async (client) => {
        await Promise.race([client.quit().catch(() => undefined), sleep(quitTimeoutMs)]);
        client.disconnect();
      }),
    );
  }

  private open(name: string, options: RedisOptions): Redis {
    const client = new Redis(this.url, {
      connectionName: `${name}-${hostname()}-${String(process.pid)}`,
      retryStrategy: reconnectDelayMs,
      ...options,
    });
    let failing = false;
    client.on('error', (error: Error) => {
      if (!failing) {
        failing = true;
        this.logger.warn({ connection: name, err: error.message }, 'redis connection failing');
      }
    });
    client.on('ready', () => {
      if (failing) {
        failing = false;
        this.logger.info({ connection: name }, 'redis connection restored');
      }
    });
    this.clients.push(client);
    return client;
  }
}
