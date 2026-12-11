import { jwtVerify } from 'jose';
import { z } from 'zod';

const claimsSchema = z.object({
  sub: z.string().min(1),
  fleetIds: z.array(z.string()),
  exp: z.number(),
});

export interface Attendant {
  subject: string;
  fleetIds: ReadonlySet<string>;
}

export class AttendantTokenVerifier {
  private readonly key: Uint8Array;

  constructor(secret: string) {
    this.key = new TextEncoder().encode(secret);
  }

  async verify(token: string | undefined): Promise<Attendant | undefined> {
    if (token === undefined || token === '') {
      return undefined;
    }
    try {
      const { payload } = await jwtVerify(token, this.key, { algorithms: ['HS256'], requiredClaims: ['sub', 'exp'] });
      const claims = claimsSchema.safeParse(payload);
      return claims.success ? { subject: claims.data.sub, fleetIds: new Set(claims.data.fleetIds) } : undefined;
    } catch {
      return undefined;
    }
  }
}
