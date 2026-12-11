import { createConnection } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { signHs256Jwt } from '../blackbox/support/attendant-token.js';
import { eventually } from '../blackbox/support/eventually.js';
import { startInfrastructure, type Infrastructure } from '../blackbox/support/infrastructure.js';
import { Monitor, rawDataToText, upgradeStatus, UpgradeRejectedError } from '../blackbox/support/monitor.js';
import { findFreePort, ServiceProcess } from '../blackbox/support/service-process.js';

const healthServerFixture = fileURLToPath(new URL('./fixtures/health-server.mjs', import.meta.url));

function exchange(host: string, port: number, request: Buffer, timeoutMs = 3_000): Promise<{ reply: string; elapsedMs: number }> {
  return new Promise((resolveExchange, reject) => {
    const startedAt = performance.now();
    const socket = createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no reply from ${host}:${String(port)} within ${String(timeoutMs)} ms`));
    }, timeoutMs);
    socket.once('connect', () => socket.write(request));
    socket.once('data', (data) => {
      clearTimeout(timer);
      socket.end();
      resolveExchange({ reply: data.toString('latin1'), elapsedMs: performance.now() - startedAt });
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once('close', () => {
      clearTimeout(timer);
      reject(new Error(`the connection to ${host}:${String(port)} closed without a reply`));
    });
  });
}

function hostAndPort(url: string): { host: string; port: number } {
  const parsed = new URL(url);
  return { host: parsed.hostname, port: Number(parsed.port) };
}

const redisPing = Buffer.from('*1\r\n$4\r\nPING\r\n');
const postgresSslRequest = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);

describe('attendant token signer', () => {
  it('reproduces the HS256 reference token from jwt.io', () => {
    const token = signHs256Jwt({ sub: '1234567890', name: 'John Doe', iat: 1516239022 }, 'your-256-bit-secret');

    expect(token).toBe(
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    );
  });
});

describe('eventually', () => {
  it('retries until the probe passes', async () => {
    let attempts = 0;

    const result = await eventually(
      () => {
        attempts += 1;
        if (attempts < 3) {
          return Promise.reject(new Error('not yet'));
        }
        return Promise.resolve('done');
      },
      { intervalMs: 10 },
    );

    expect(result).toBe('done');
    expect(attempts).toBe(3);
  });

  it('rethrows the last probe error when time runs out', async () => {
    await expect(eventually(() => Promise.reject(new Error('still failing')), { timeoutMs: 100, intervalMs: 10 })).rejects.toThrow(
      'still failing',
    );
  });
});

describe('monitor client', () => {
  let server: WebSocketServer;
  let streamUrl: string;

  beforeAll(async () => {
    const port = await findFreePort();
    server = new WebSocketServer({
      port,
      host: '127.0.0.1',
      verifyClient: (info: { req: { url?: string } }) => (info.req.url ?? '').includes('access_token=good'),
    });
    server.on('connection', (socket) => {
      socket.on('message', (data) => {
        const request = JSON.parse(rawDataToText(data)) as { fleetIds: string[] };
        socket.send(JSON.stringify({ type: 'snapshot', fleetIds: request.fleetIds, vehicles: [] }));
        socket.send(JSON.stringify({ type: 'position', vehicleId: 'v1', fleetId: request.fleetIds[0], lat: 1, lng: 2, speedKmh: 3, heading: 4, recordedAt: '2026-12-11T00:00:00.000Z' }));
      });
      const heartbeat = setInterval(() => {
        socket.ping();
      }, 100);
      let pongs = 0;
      socket.on('pong', () => {
        pongs += 1;
      });
      setTimeout(() => {
        if (pongs === 0) {
          socket.terminate();
        }
      }, 350);
      socket.on('close', () => {
        clearInterval(heartbeat);
      });
    });
    streamUrl = `ws://127.0.0.1:${String(port)}/v1/stream`;
  });

  afterAll(async () => {
    await new Promise((resolveClose) => {
      server.close(resolveClose);
    });
  });

  it('reports the HTTP status of a rejected upgrade', async () => {
    expect(await upgradeStatus(streamUrl, 'bad')).toBe(401);
    expect(await upgradeStatus(streamUrl, 'good')).toBe(101);
    await expect(Monitor.connect(streamUrl, 'bad')).rejects.toBeInstanceOf(UpgradeRejectedError);
  });

  it('collects messages and waits for the matching one', async () => {
    const monitor = await Monitor.connect(streamUrl, 'good');

    monitor.subscribe(['fleet-a']);
    const snapshot = await monitor.waitFor('snapshot');
    const position = await monitor.waitFor('position', (message) => message.vehicleId === 'v1');

    expect(snapshot.fleetIds).toEqual(['fleet-a']);
    expect(position.fleetId).toBe('fleet-a');
    expect(monitor.positionsOf('v1')).toHaveLength(1);
    await expect(monitor.waitFor('vehicle_offline', () => true, { timeoutMs: 100 })).rejects.toThrow('no matching vehicle_offline');
    await monitor.close();
  });

  it('answers pings by default and is dropped when it does not', async () => {
    const alive = await Monitor.connect(streamUrl, 'good');
    const silent = await Monitor.connect(streamUrl, 'good', { autoPong: false });

    await silent.waitForPing(1_000);
    const closeEvent = await silent.waitForClose(2_000);

    expect(closeEvent.code).toBe(1006);
    expect(alive.isOpen).toBe(true);
    await alive.close();
  });
});

describe('infrastructure and service processes', () => {
  let infrastructure: Infrastructure;

  beforeAll(async () => {
    infrastructure = await startInfrastructure();
  }, 180_000);

  afterAll(async () => {
    await infrastructure.stop();
  }, 60_000);

  it('reaches Redis and Postgres through the proxies and can cut or slow them', async () => {
    const redis = hostAndPort(infrastructure.redisUrl);
    const postgres = hostAndPort(infrastructure.databaseUrl);

    expect((await exchange(redis.host, redis.port, redisPing)).reply).toBe('+PONG\r\n');
    expect(['N', 'S']).toContain((await exchange(postgres.host, postgres.port, postgresSslRequest)).reply);

    try {
      await infrastructure.setAvailable('redis', false);
      await expect(exchange(redis.host, redis.port, redisPing, 1_000)).rejects.toThrow();
      await infrastructure.setAvailable('postgres', false);
      await expect(exchange(postgres.host, postgres.port, postgresSslRequest, 1_000)).rejects.toThrow();
    } finally {
      await infrastructure.clearFaults();
    }
    expect((await exchange(redis.host, redis.port, redisPing)).reply).toBe('+PONG\r\n');

    try {
      await infrastructure.addLatency('redis', 400);
      const slow = await exchange(redis.host, redis.port, redisPing);
      expect(slow.elapsedMs).toBeGreaterThanOrEqual(400);
    } finally {
      await infrastructure.clearFaults();
    }
  });

  it('starts a process, kills it and restarts it on the same port', async () => {
    const service = new ServiceProcess('api', 'harness-api', await findFreePort(), {}, healthServerFixture);
    try {
      await service.start();
      expect((await fetch(`${service.baseUrl}/health`)).status).toBe(200);

      await service.kill();
      expect(service.isRunning).toBe(false);
      await expect(fetch(`${service.baseUrl}/health`)).rejects.toThrow();

      await service.restart();
      expect((await fetch(`${service.baseUrl}/health`)).status).toBe(200);
    } finally {
      await service.stop();
    }
    expect(service.isRunning).toBe(false);
  });
});
