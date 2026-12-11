import process from 'node:process';
import { parseArgs } from 'node:util';
import { parseFleetList, readAttendantSecret, signAttendantToken } from './sign-attendant-token.mjs';

const { values } = parseArgs({
  options: {
    fleets: { type: 'string' },
    subject: { type: 'string', default: 'atendente-local' },
    'expires-in': { type: 'string', default: '8h' },
    'secret-file': { type: 'string', default: '.local/attendant-jwt-secret' },
  },
});

const fleetIds = parseFleetList(values.fleets);

if (fleetIds.length === 0) {
  process.stderr.write('usage: npm run token:attendant -- --fleets GAR01,GAR02 [--subject atendente-1] [--expires-in 8h]\n');
  process.exit(2);
}

const token = await signAttendantToken({
  fleetIds,
  subject: values.subject,
  expiresIn: values['expires-in'],
  secret: readAttendantSecret(values['secret-file']),
});

process.stdout.write(`${token}\n`);
