import { describe, expect, it } from 'vitest';
import { httpRequest } from './support/http-client.js';
import type { ServiceProcess } from './support/service-process.js';
import { useTrackingSystem } from './support/tracking-system.js';

const tracking = useTrackingSystem({ name: 'operations', fleets: { alpha: 1 } });

function everyRole(): ServiceProcess[] {
  return [tracking.apiProcess, tracking.workerProcess, ...tracking.gatewayProcesses];
}

describe('operational endpoints of every role', () => {
  it('answers GET /health with 200 and the role of the process', async () => {
    for (const service of everyRole()) {
      const response = await httpRequest('GET', `${service.baseUrl}/health`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ status: 'ok', role: service.role });
    }
  });

  it('answers GET /ready with 200 and the checks the role depends on when everything is up', async () => {
    const expectedChecks: Record<ServiceProcess['role'], Record<string, string>> = {
      api: { redis: 'up', postgres: 'up' },
      worker: { redis: 'up', postgres: 'up' },
      gateway: { redis: 'up' },
    };

    for (const service of everyRole()) {
      const response = await httpRequest('GET', `${service.baseUrl}/ready`);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ status: 'ok', role: service.role, checks: expectedChecks[service.role] });
    }
  });

  it('answers GET /metrics in the Prometheus text format with the role label', async () => {
    for (const service of everyRole()) {
      const response = await httpRequest('GET', `${service.baseUrl}/metrics`);

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toMatch(/^text\/plain; version=0\.0\.4/);
      expect(response.text).toMatch(new RegExp(`^process_cpu_user_seconds_total\\{[^}]*role="${service.role}"`, 'm'));
    }
  });

  it('exposes the business routes only on the api', async () => {
    const onApi = await httpRequest('POST', `${tracking.apiProcess.baseUrl}/v1/positions`, { json: {} });
    expect(onApi.status).toBe(401);

    for (const service of [tracking.workerProcess, ...tracking.gatewayProcesses]) {
      const response = await httpRequest('POST', `${service.baseUrl}/v1/positions`, { json: {} });

      expect(response.status).toBe(404);
    }
  });
});
