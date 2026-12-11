import { seededRandom } from './routes/waypoints.ts';

export interface DeviceCredential {
  vehicleId: string;
  fleetId: string;
  deviceToken: string;
}

export type CityId = 'cuiaba' | 'brasilia';

export interface PlannedFleet {
  fleetId: string;
  city: CityId;
  vehicles: DeviceCredential[];
}

export interface PlanOptions {
  vehicles: number;
  fleets?: number;
  fleetIds?: string[];
}

const syntheticFleetPrefix = 'SIM';

export function cityOfFleet(fleetId: string): CityId {
  const number = Number(/\d+$/.exec(fleetId)?.[0] ?? '1');
  return number % 2 === 1 ? 'cuiaba' : 'brasilia';
}

function chooseFleets(registered: Map<string, DeviceCredential[]>, options: PlanOptions): string[] {
  if (options.fleetIds !== undefined && options.fleetIds.length > 0) {
    const unknown = options.fleetIds.filter((fleetId) => !registered.has(fleetId));
    if (unknown.length > 0) {
      throw new Error(`fleets not in the registry: ${unknown.join(', ')}`);
    }
    return options.fleetIds;
  }
  const synthetic = [...registered.keys()].filter((fleetId) => fleetId.startsWith(syntheticFleetPrefix)).sort();
  const wanted = options.fleets ?? 1;
  if (wanted > synthetic.length) {
    throw new Error(`asked for ${String(wanted)} fleets but there are only ${String(synthetic.length)} synthetic fleets in the registry`);
  }
  return synthetic.slice(0, wanted);
}

export function planFleets(credentials: DeviceCredential[], options: PlanOptions): PlannedFleet[] {
  const registered = new Map<string, DeviceCredential[]>();
  for (const credential of credentials) {
    const fleet = registered.get(credential.fleetId) ?? [];
    fleet.push(credential);
    registered.set(credential.fleetId, fleet);
  }
  const fleetIds = chooseFleets(registered, options);
  return fleetIds.map((fleetId, index) => {
    const needed = Math.floor(options.vehicles / fleetIds.length) + (index < options.vehicles % fleetIds.length ? 1 : 0);
    const available = registered.get(fleetId) ?? [];
    if (needed > available.length) {
      throw new Error(`${fleetId} has ${String(available.length)} registered vehicles, ${String(needed)} needed`);
    }
    return { fleetId, city: cityOfFleet(fleetId), vehicles: available.slice(0, needed) };
  });
}

export function selectAffected(vehicleIds: string[], share: number, seed: number): Set<string> {
  const random = seededRandom(seed);
  const shuffled = [...vehicleIds];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    const current = shuffled[index];
    const swapped = shuffled[other];
    if (current !== undefined && swapped !== undefined) {
      shuffled[index] = swapped;
      shuffled[other] = current;
    }
  }
  return new Set(shuffled.slice(0, Math.round(Math.min(1, Math.max(0, share)) * shuffled.length)));
}
