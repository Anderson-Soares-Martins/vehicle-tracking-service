import { createHmac } from 'node:crypto';

export interface AttendantClaims {
  sub: string;
  fleetIds: string[];
  exp: number;
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function signHs256Jwt(payload: object, secret: string): string {
  const signingInput = `${base64UrlJson({ alg: 'HS256', typ: 'JWT' })}.${base64UrlJson(payload)}`;
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

export function signAttendantToken(
  secret: string,
  fleetIds: string[],
  options: { subject?: string; expiresInSeconds?: number } = {},
): string {
  const claims: AttendantClaims = {
    sub: options.subject ?? 'blackbox-attendant',
    fleetIds,
    exp: Math.floor(Date.now() / 1000) + (options.expiresInSeconds ?? 3600),
  };
  return signHs256Jwt(claims, secret);
}
