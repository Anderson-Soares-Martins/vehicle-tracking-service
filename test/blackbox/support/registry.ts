import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface RegisteredVehicle {
  vehicleId: string;
  fleetId: string;
  deviceToken: string;
}

export interface RegistryFile {
  fleets: { fleetId: string; name: string }[];
  vehicles: { vehicleId: string; fleetId: string; deviceTokenSha256: string }[];
}

export type FleetLayout = Record<string, number>;

export class Registry {
  private readonly fleetIds = new Map<string, string>();
  private readonly vehiclesByFleet = new Map<string, RegisteredVehicle[]>();
  private readonly nextVehicleIndex = new Map<string, number>();
  readonly filePath: string;

  constructor(
    readonly runId: string,
    layout: FleetLayout,
  ) {
    for (const [fleetName, vehicleCount] of Object.entries(layout)) {
      const fleetId = `${fleetName}-${runId}`;
      this.fleetIds.set(fleetName, fleetId);
      this.vehiclesByFleet.set(
        fleetName,
        Array.from({ length: vehicleCount }, (_, index) => ({
          vehicleId: `${fleetId}-v${String(index + 1).padStart(3, '0')}`,
          fleetId,
          deviceToken: randomBytes(32).toString('base64url'),
        })),
      );
      this.nextVehicleIndex.set(fleetName, 0);
    }
    const directory = mkdtempSync(join(tmpdir(), 'vehicle-tracking-blackbox-'));
    this.filePath = join(directory, 'registry.json');
    writeFileSync(this.filePath, JSON.stringify(this.toFile(), null, 2));
  }

  fleetId(fleetName: string): string {
    const fleetId = this.fleetIds.get(fleetName);
    if (fleetId === undefined) {
      throw new Error(`fleet ${fleetName} is not in the registry layout`);
    }
    return fleetId;
  }

  takeVehicle(fleetName: string): RegisteredVehicle {
    const vehicles = this.vehiclesByFleet.get(fleetName);
    const index = this.nextVehicleIndex.get(fleetName);
    if (vehicles === undefined || index === undefined) {
      throw new Error(`fleet ${fleetName} is not in the registry layout`);
    }
    const vehicle = vehicles[index];
    if (vehicle === undefined) {
      throw new Error(`fleet ${fleetName} has no unused vehicles left; raise its count in the layout`);
    }
    this.nextVehicleIndex.set(fleetName, index + 1);
    return vehicle;
  }

  unregisteredId(prefix: string): string {
    return `${prefix}-${this.runId}-unregistered-${randomBytes(3).toString('hex')}`;
  }

  private toFile(): RegistryFile {
    return {
      fleets: [...this.fleetIds.entries()].map(([fleetName, fleetId]) => ({ fleetId, name: `Blackbox ${fleetName}` })),
      vehicles: [...this.vehiclesByFleet.values()].flat().map((vehicle) => ({
        vehicleId: vehicle.vehicleId,
        fleetId: vehicle.fleetId,
        deviceTokenSha256: createHash('sha256').update(vehicle.deviceToken).digest('hex'),
      })),
    };
  }
}

export function createRegistry(layout: FleetLayout): Registry {
  return new Registry(randomBytes(3).toString('hex'), layout);
}
