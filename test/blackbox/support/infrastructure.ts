import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ToxiProxyContainer, type StartedToxiProxyContainer } from '@testcontainers/toxiproxy';
import { GenericContainer, Network, Wait, type StartedNetwork, type StartedTestContainer } from 'testcontainers';

export const images = {
  postgres: 'timescale/timescaledb-ha:pg18',
  redis: 'redis:8.12.2-alpine',
  toxiproxy: 'ghcr.io/shopify/toxiproxy:2.13.0',
} as const;

export type Dependency = 'postgres' | 'redis';

const upstreams: Record<Dependency, string> = {
  postgres: 'postgres:5432',
  redis: 'redis:6379',
};

export interface Infrastructure {
  readonly redisUrl: string;
  readonly databaseUrl: string;
  setAvailable(dependency: Dependency, available: boolean): Promise<void>;
  addLatency(dependency: Dependency, latencyMs: number): Promise<void>;
  clearFaults(): Promise<void>;
  stop(): Promise<void>;
}

async function toxiproxyCall(controlUrl: string, method: string, path: string, body?: unknown): Promise<void> {
  const response = await fetch(`${controlUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`toxiproxy ${method} ${path} failed with ${String(response.status)}: ${await response.text()}`);
  }
}

export async function startInfrastructure(): Promise<Infrastructure> {
  const network: StartedNetwork = await new Network().start();
  const started: { stop(): Promise<unknown> }[] = [];
  try {
    const [postgres, redis, toxiproxy] = await Promise.all([
      new PostgreSqlContainer(images.postgres)
        .withNetwork(network)
        .withNetworkAliases('postgres')
        .start()
        .then((container: StartedPostgreSqlContainer) => {
          started.push(container);
          return container;
        }),
      new GenericContainer(images.redis)
        .withNetwork(network)
        .withNetworkAliases('redis')
        .withCommand(['redis-server', '--appendonly', 'yes', '--appendfsync', 'everysec', '--maxmemory-policy', 'noeviction'])
        .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
        .start()
        .then((container: StartedTestContainer) => {
          started.push(container);
          return container;
        }),
      new ToxiProxyContainer(images.toxiproxy)
        .withNetwork(network)
        .start()
        .then((container: StartedToxiProxyContainer) => {
          started.push(container);
          return container;
        }),
    ]);

    const postgresProxy = await toxiproxy.createProxy({ name: 'postgres', upstream: upstreams.postgres });
    const redisProxy = await toxiproxy.createProxy({ name: 'redis', upstream: upstreams.redis });
    const controlUrl = `http://${toxiproxy.getHost()}:${String(toxiproxy.getMappedPort(8474))}`;

    const credentials = `${encodeURIComponent(postgres.getUsername())}:${encodeURIComponent(postgres.getPassword())}`;

    return {
      redisUrl: `redis://${redisProxy.host}:${String(redisProxy.port)}`,
      databaseUrl: `postgres://${credentials}@${postgresProxy.host}:${String(postgresProxy.port)}/${postgres.getDatabase()}`,
      async setAvailable(dependency, available) {
        await toxiproxyCall(controlUrl, 'POST', `/proxies/${dependency}`, { enabled: available });
      },
      async addLatency(dependency, latencyMs) {
        await toxiproxyCall(controlUrl, 'POST', `/proxies/${dependency}/toxics`, {
          name: `${dependency}-latency`,
          type: 'latency',
          stream: 'downstream',
          toxicity: 1,
          attributes: { latency: latencyMs, jitter: 0 },
        });
      },
      async clearFaults() {
        await toxiproxyCall(controlUrl, 'POST', '/reset');
      },
      async stop() {
        await Promise.allSettled([postgres.stop(), redis.stop(), toxiproxy.stop()]);
        await network.stop();
      },
    };
  } catch (error) {
    await Promise.allSettled(started.map((container) => container.stop()));
    await network.stop();
    throw error;
  }
}
