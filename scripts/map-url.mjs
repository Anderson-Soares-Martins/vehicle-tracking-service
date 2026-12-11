import process from 'node:process';
import { URLSearchParams } from 'node:url';
import { parseArgs } from 'node:util';
import { parseFleetList, readAttendantSecret, signAttendantToken } from './sign-attendant-token.mjs';

const { values } = parseArgs({
  options: {
    fleets: { type: 'string', default: 'GAR01,SIM01' },
    subject: { type: 'string', default: 'atendente-mapa' },
    'expires-in': { type: 'string', default: '8h' },
    'secret-file': { type: 'string', default: '.local/attendant-jwt-secret' },
    'map-url': { type: 'string', default: `http://127.0.0.1:${process.env.MAP_PORT || '3500'}` },
    gateway: { type: 'string', default: `ws://127.0.0.1:${process.env.GATEWAY_PORT || '3200'}` },
  },
});

const fleetIds = parseFleetList(values.fleets);
if (fleetIds.length === 0) {
  process.stderr.write('usage: npm run map:url -- [--fleets GAR01,SIM01] [--expires-in 8h]\n');
  process.exit(2);
}

const token = await signAttendantToken({
  fleetIds,
  subject: values.subject,
  expiresIn: values['expires-in'],
  secret: readAttendantSecret(values['secret-file']),
});

const fragment = new URLSearchParams({ token, gateway: values.gateway });
process.stdout.write(`${values['map-url'].replace(/\/$/, '')}/#${fragment.toString()}\n`);
