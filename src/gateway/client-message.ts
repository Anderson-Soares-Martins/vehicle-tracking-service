import { z } from 'zod';
import { identifierPattern } from '../domain/registry.js';

const fleetIds = z
  .array(z.string().min(1).max(64).regex(new RegExp(identifierPattern)))
  .min(1)
  .max(50);

const clientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('subscribe'), fleetIds }),
  z.object({ type: z.literal('unsubscribe'), fleetIds }),
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;

export function parseClientMessage(text: string): ClientMessage | undefined {
  try {
    const parsed = clientMessageSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function parseFleetIdList(commaSeparated: unknown): string[] | undefined {
  if (typeof commaSeparated !== 'string') {
    return undefined;
  }
  const parsed = fleetIds.safeParse(commaSeparated.split(','));
  return parsed.success ? parsed.data : undefined;
}
