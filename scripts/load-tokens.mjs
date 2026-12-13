import { writeFileSync } from 'node:fs';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { readAttendantSecret, signAttendantToken } from './sign-attendant-token.mjs';

const { values } = parseArgs({
  options: {
    fleets: { type: 'string', default: 'SIM01,SIM02,SIM03,SIM04,SIM05,SIM06,SIM07,SIM08,SIM09,SIM10' },
    'expires-in': { type: 'string', default: '12h' },
    'secret-file': { type: 'string', default: '.local/attendant-jwt-secret' },
    out: { type: 'string', default: '.local/load-attendant-tokens.json' },
  },
});

const secret = readAttendantSecret(values['secret-file']);
const tokens = {};
for (const fleetId of values.fleets.split(',').map((id) => id.trim()).filter(Boolean)) {
  tokens[fleetId] = await signAttendantToken({ fleetIds: [fleetId], subject: `load-${fleetId}`, expiresIn: values['expires-in'], secret });
}
writeFileSync(values.out, `${JSON.stringify(tokens, null, 2)}\n`, { mode: 0o600 });
process.stdout.write(`${Object.keys(tokens).length} attendant tokens written to ${values.out}\n`);
