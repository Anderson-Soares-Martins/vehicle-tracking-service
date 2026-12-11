import { readFile } from 'node:fs/promises';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { CONFIG, type ApiConfig } from '../../config/config.js';
import { deviceTokenKey, fleetsKey, vehicleFleetKey } from '../../domain/redis-keys.js';
import { registrySchema, type RegistryFile } from '../../domain/registry.js';
import { LOGGER, type Logger } from '../../infra/logger.js';
import { RedisConnections } from '../../infra/redis.js';
import { ensureStreamGroups } from '../../infra/stream-groups.js';

@Injectable()
export class RegistryLoader implements OnModuleInit {
  constructor(
    @Inject(CONFIG) private readonly config: ApiConfig,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly redis: RedisConnections,
  ) {}

  async onModuleInit(): Promise<void> {
    const registry = await this.readRegistry();
    await this.redis.waitUntilReady();
    await ensureStreamGroups(this.redis.commands);
    await this.mirror(registry);
    this.logger.info({ fleets: registry.fleets.length, vehicles: registry.vehicles.length }, 'registry loaded into redis');
  }

  private async readRegistry(): Promise<RegistryFile> {
    const content = await readFile(this.config.REGISTRY_FILE, 'utf8');
    const parsed = registrySchema.safeParse(JSON.parse(content));
    if (!parsed.success) {
      throw new Error(`invalid registry file ${this.config.REGISTRY_FILE}: ${parsed.error.message}`);
    }
    return parsed.data;
  }

  private async mirror(registry: RegistryFile): Promise<void> {
    const transaction = this.redis.commands.multi();
    for (const fleet of registry.fleets) {
      transaction.sadd(fleetsKey, fleet.fleetId);
    }
    for (const vehicle of registry.vehicles) {
      transaction.set(vehicleFleetKey(vehicle.vehicleId), vehicle.fleetId);
      transaction.hset(deviceTokenKey(vehicle.deviceTokenSha256), { vehicleId: vehicle.vehicleId, fleetId: vehicle.fleetId });
    }
    await transaction.exec();
  }
}
