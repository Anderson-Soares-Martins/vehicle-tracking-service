import { z } from 'zod';

export const identifierPattern = '^[A-Za-z0-9_-]+$';
const identifier = z.string().min(1).max(64).regex(new RegExp(identifierPattern));

export const registrySchema = z
  .object({
    fleets: z.array(z.object({ fleetId: identifier, name: z.string().min(1) })),
    vehicles: z.array(
      z.object({
        vehicleId: identifier,
        fleetId: identifier,
        deviceTokenSha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    ),
  })
  .superRefine((registry, context) => {
    const fleetIds = new Set(registry.fleets.map((fleet) => fleet.fleetId));
    registry.vehicles.forEach((vehicle, index) => {
      if (!fleetIds.has(vehicle.fleetId)) {
        context.addIssue({ code: 'custom', path: ['vehicles', index, 'fleetId'], message: `unknown fleet ${vehicle.fleetId}` });
      }
    });
  });

export type RegistryFile = z.infer<typeof registrySchema>;
