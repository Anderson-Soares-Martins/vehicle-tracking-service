import { z } from 'zod';

const lastPositionSchema = z.object({
  lat: z.number(),
  lng: z.number(),
  speedKmh: z.number(),
  heading: z.number(),
  recordedAt: z.string(),
  recordedAtMs: z.number(),
});

export type LastPosition = z.infer<typeof lastPositionSchema>;

export interface VehicleState {
  vehicleId: string;
  fleetId: string;
  lat: number;
  lng: number;
  speedKmh: number;
  heading: number;
  recordedAt: string;
  online: boolean;
  lastSeenAt: string;
}

export function encodeLastPosition(position: LastPosition): string {
  return JSON.stringify(position);
}

export function decodeLastPosition(raw: string): LastPosition | undefined {
  try {
    const parsed = lastPositionSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface Presence {
  lastSeenMs: number | null;
  offline: boolean;
}

export function toVehicleState(vehicleId: string, fleetId: string, position: LastPosition, presence: Presence): VehicleState {
  return {
    vehicleId,
    fleetId,
    lat: position.lat,
    lng: position.lng,
    speedKmh: position.speedKmh,
    heading: position.heading,
    recordedAt: position.recordedAt,
    online: !presence.offline,
    lastSeenAt: new Date(presence.lastSeenMs ?? position.recordedAtMs).toISOString(),
  };
}
