import { readFileSync } from 'node:fs';
import process from 'node:process';
import { parseArgs, TextEncoder } from 'node:util';
import { SignJWT } from 'jose';

const { values } = parseArgs({
  options: {
    fleets: { type: 'string' },
    subject: { type: 'string', default: 'atendente-local' },
    'expires-in': { type: 'string', default: '8h' },
    'secret-file': { type: 'string', default: '.local/attendant-jwt-secret' },
  },
});

const fleetIds = (values.fleets ?? '')
  .split(',')
  .map((fleetId) => fleetId.trim())
  .filter((fleetId) => fleetId !== '');

if (fleetIds.length === 0) {
  process.stderr.write('usage: npm run token:attendant -- --fleets GAR01,GAR02 [--subject atendente-1] [--expires-in 8h]\n');
  process.exit(2);
}

const secret = process.env.ATTENDANT_JWT_SECRET || readFileSync(values['secret-file'], 'utf8').trim();

const token = await new SignJWT({ fleetIds })
  .setProtectedHeader({ alg: 'HS256' })
  .setSubject(values.subject)
  .setIssuedAt()
  .setExpirationTime(values['expires-in'])
  .sign(new TextEncoder().encode(secret));

process.stdout.write(`${token}\n`);
