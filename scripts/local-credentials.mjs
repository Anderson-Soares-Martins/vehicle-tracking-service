import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

const fleets = [
  { fleetId: 'GAR01', name: 'Garagem Cuiabá' },
  { fleetId: 'GAR02', name: 'Garagem Brasília' },
];

const vehicles = [
  { vehicleId: '40512', fleetId: 'GAR01' },
  { vehicleId: '40513', fleetId: 'GAR01' },
  { vehicleId: '40514', fleetId: 'GAR01' },
  { vehicleId: '50101', fleetId: 'GAR02' },
  { vehicleId: '50102', fleetId: 'GAR02' },
];

const directory = resolve(process.argv[2] ?? '.local');
const registryPath = join(directory, 'registry.json');
const deviceTokensPath = join(directory, 'device-tokens.json');
const jwtSecretPath = join(directory, 'attendant-jwt-secret');

const randomToken = () => randomBytes(32).toString('base64url');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });

mkdirSync(directory, { recursive: true });

if (existsSync(registryPath) && existsSync(deviceTokensPath)) {
  process.stdout.write(`registry kept: ${registryPath}\n`);
} else {
  const devices = vehicles.map((vehicle) => ({ ...vehicle, deviceToken: randomToken() }));
  writeJson(registryPath, {
    fleets,
    vehicles: devices.map(({ vehicleId, fleetId, deviceToken }) => ({ vehicleId, fleetId, deviceTokenSha256: sha256(deviceToken) })),
  });
  writeJson(deviceTokensPath, devices);
  process.stdout.write(`registry written: ${registryPath} and ${deviceTokensPath}\n`);
}

if (existsSync(jwtSecretPath)) {
  process.stdout.write(`attendant secret kept: ${jwtSecretPath}\n`);
} else {
  writeFileSync(jwtSecretPath, `${randomToken()}\n`, { mode: 0o644 });
  process.stdout.write(`attendant secret written: ${jwtSecretPath}\n`);
}
