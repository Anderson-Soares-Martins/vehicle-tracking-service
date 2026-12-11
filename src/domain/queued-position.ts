import { z } from 'zod';

const queuedPositionSchema = z.object({
  vehicleId: z.string(),
  fleetId: z.string(),
  lat: z.number(),
  lng: z.number(),
  speedKmh: z.number(),
  heading: z.number(),
  recordedAt: z.string(),
  recordedAtMs: z.number(),
  receivedAt: z.string(),
});

export type QueuedPosition = z.infer<typeof queuedPositionSchema>;

export const queuedPositionField = 'position';

export function encodeQueuedPosition(position: QueuedPosition): string {
  return JSON.stringify(position);
}

export function decodeQueuedPosition(fields: string[]): QueuedPosition | undefined {
  const index = fields.indexOf(queuedPositionField);
  const raw = index >= 0 && index % 2 === 0 ? fields[index + 1] : undefined;
  if (raw === undefined) {
    return undefined;
  }
  try {
    const parsed = queuedPositionSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
