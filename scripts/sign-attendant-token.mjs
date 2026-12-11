import { readFileSync } from 'node:fs';
import process from 'node:process';
import { TextEncoder } from 'node:util';
import { SignJWT } from 'jose';

export function readAttendantSecret(secretFile) {
  return process.env.ATTENDANT_JWT_SECRET || readFileSync(secretFile, 'utf8').trim();
}

export function signAttendantToken({ fleetIds, subject, expiresIn, secret }) {
  return new SignJWT({ fleetIds })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(new TextEncoder().encode(secret));
}

export function parseFleetList(text) {
  return (text ?? '')
    .split(',')
    .map((fleetId) => fleetId.trim())
    .filter((fleetId) => fleetId !== '');
}
