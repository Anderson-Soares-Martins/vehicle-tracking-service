import { createHash } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { bearerToken } from '../../auth/bearer-token.js';
import { deviceTokenKey } from '../../domain/redis-keys.js';
import { unauthorized, withRedis } from '../../http/api-error.js';
import { RedisConnections } from '../../infra/redis.js';

export interface Device {
  vehicleId: string;
  fleetId: string;
}

export const ingestionRoute = '/v1/positions';

const authenticatedDevices = new WeakMap<FastifyRequest, Device>();

export function authenticatedDevice(request: FastifyRequest): Device {
  const device = authenticatedDevices.get(request);
  if (device === undefined) {
    throw unauthorized();
  }
  return device;
}

export async function authenticateDevice(redis: RedisConnections, authorization: string | undefined): Promise<Device> {
  const token = bearerToken(authorization);
  if (token === undefined) {
    throw unauthorized();
  }
  const tokenSha256 = createHash('sha256').update(token).digest('hex');
  const [vehicleId, fleetId] = await withRedis(() => redis.commands.hmget(deviceTokenKey(tokenSha256), 'vehicleId', 'fleetId'));
  if (!vehicleId || !fleetId) {
    throw unauthorized();
  }
  return { vehicleId, fleetId };
}

@Injectable()
export class DeviceAuthenticator implements OnModuleInit {
  constructor(
    private readonly redis: RedisConnections,
    private readonly adapterHost: HttpAdapterHost,
  ) {}

  onModuleInit(): void {
    const fastify = this.adapterHost.httpAdapter.getInstance<FastifyInstance>();
    fastify.addHook('onRequest', async (request) => {
      if (request.routeOptions.url === ingestionRoute) {
        authenticatedDevices.set(request, await authenticateDevice(this.redis, request.headers.authorization));
      }
    });
  }
}
