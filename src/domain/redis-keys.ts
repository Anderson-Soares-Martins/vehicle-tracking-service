export const positionsStream = 'positions';
export const deadLetterStream = 'positions:dead-letter';
export const lastSeenKey = 'last-seen';
export const offlineVehiclesKey = 'offline-vehicles';
export const fleetsKey = 'fleets';

export const streamGroups = ['history', 'realtime'] as const;
export type StreamGroup = (typeof streamGroups)[number];

export function deviceTokenKey(tokenSha256: string): string {
  return `device-token:${tokenSha256}`;
}

export function vehicleFleetKey(vehicleId: string): string {
  return `vehicle-fleet:${vehicleId}`;
}

export function lastPositionsKey(fleetId: string): string {
  return `last-positions:${fleetId}`;
}

export function dedupKey(vehicleId: string, recordedAtMs: number): string {
  return `dedup:${vehicleId}:${String(recordedAtMs)}`;
}

export function fleetChannel(fleetId: string): string {
  return `fleet:${fleetId}`;
}

export const fleetChannelPrefix = 'fleet:';
