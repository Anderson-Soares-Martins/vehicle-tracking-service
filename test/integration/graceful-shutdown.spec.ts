import { randomBytes } from 'node:crypto';
import { Agent, request } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { delay } from '../blackbox/support/eventually.js';
import { startInfrastructure, type Infrastructure } from '../blackbox/support/infrastructure.js';
import { position } from '../blackbox/support/positions.js';
import { type RegisteredVehicle, Registry } from '../blackbox/support/registry.js';
import { findFreePort, ServiceProcess } from '../blackbox/support/service-process.js';

const redisLatencyMs = 400;
const signalAfterRequestMs = 150;

interface KeepAliveResponse {
  status: number;
  connection: string | undefined;
}

function postOnKeepAlive(agent: Agent, baseUrl: string, vehicle: RegisteredVehicle): Promise<KeepAliveResponse> {
  const body = JSON.stringify({ vehicleId: vehicle.vehicleId, positions: [position()] });
  return new Promise((resolveResponse, rejectResponse) => {
    const outgoing = request(
      `${baseUrl}/v1/positions`,
      { method: 'POST', agent, headers: { 'content-type': 'application/json', authorization: `Bearer ${vehicle.deviceToken}` } },
      (incoming) => {
        incoming.resume();
        incoming.on('end', () => {
          resolveResponse({ status: incoming.statusCode ?? 0, connection: incoming.headers.connection });
        });
        incoming.on('error', rejectResponse);
      },
    );
    outgoing.on('error', rejectResponse);
    outgoing.end(body);
  });
}

describe('graceful shutdown of the api', () => {
  let infrastructure: Infrastructure;
  let registry: Registry;
  let api: ServiceProcess;
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });

  beforeAll(async () => {
    infrastructure = await startInfrastructure();
    registry = new Registry(randomBytes(4).toString('hex'), { shutdown: 1 });
    api = new ServiceProcess('api', `integration-shutdown-api-${registry.runId}`, await findFreePort(), {
      NODE_ENV: 'test',
      LOG_LEVEL: 'info',
      REDIS_URL: infrastructure.redisUrl,
      DATABASE_URL: infrastructure.databaseUrl,
      REGISTRY_FILE: registry.filePath,
      ATTENDANT_JWT_SECRET: randomBytes(32).toString('base64url'),
    });
    await api.start();
  }, 180_000);

  afterAll(async () => {
    agent.destroy();
    await api.kill();
    await infrastructure.stop();
  }, 60_000);

  it('answers the request in flight at SIGTERM, closes its keep-alive connection and ends by the signal instead of SIGKILL', async () => {
    const vehicle = registry.takeVehicle('shutdown');
    const warmUp = await postOnKeepAlive(agent, api.baseUrl, vehicle);
    expect(warmUp.status).toBe(202);

    await infrastructure.addLatency('redis', redisLatencyMs);
    const inFlight = postOnKeepAlive(agent, api.baseUrl, vehicle);
    await delay(signalAfterRequestMs);
    const stopped = api.stop();

    const response = await inFlight;
    await stopped;

    expect(response).toEqual({ status: 202, connection: 'close' });
    expect(api.exitStatus).toEqual({ code: null, signal: 'SIGTERM' });
  });
});
