import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';

const seedFleets = [
  { fleetId: 'GAR01', name: 'Garagem Cuiabá' },
  { fleetId: 'GAR02', name: 'Garagem Brasília' },
];

const seedVehicles = [
  { vehicleId: '40512', fleetId: 'GAR01' },
  { vehicleId: '40513', fleetId: 'GAR01' },
  { vehicleId: '40514', fleetId: 'GAR01' },
  { vehicleId: '50101', fleetId: 'GAR02' },
  { vehicleId: '50102', fleetId: 'GAR02' },
];

const syntheticFleetCount = 10;
const syntheticVehiclesPerFleet = 1_000;

const pad = (value, width) => String(value).padStart(width, '0');

const syntheticFleets = Array.from({ length: syntheticFleetCount }, (_, index) => ({
  fleetId: `SIM${pad(index + 1, 2)}`,
  name: `Frota sintética ${pad(index + 1, 2)}`,
}));

const syntheticVehicles = syntheticFleets.flatMap(({ fleetId }) =>
  Array.from({ length: syntheticVehiclesPerFleet }, (_, index) => ({ vehicleId: `${fleetId}-${pad(index + 1, 4)}`, fleetId })),
);

const fleets = [...seedFleets, ...syntheticFleets];
const vehicles = [...seedVehicles, ...syntheticVehicles];

const directory = resolve(process.argv[2] ?? '.local');
const registryPath = join(directory, 'registry.json');
const deviceTokensPath = join(directory, 'device-tokens.json');
const jwtSecretPath = join(directory, 'attendant-jwt-secret');

const randomToken = () => randomBytes(32).toString('base64url');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });

function existingTokens() {
  if (!existsSync(deviceTokensPath)) {
    return new Map();
  }
  const devices = JSON.parse(readFileSync(deviceTokensPath, 'utf8'));
  return new Map(devices.map((device) => [device.vehicleId, device]));
}

mkdirSync(directory, { recursive: true });

const known = existingTokens();
let created = 0;
const devices = vehicles.map((vehicle) => {
  const previous = known.get(vehicle.vehicleId);
  if (previous !== undefined && previous.fleetId === vehicle.fleetId) {
    return previous;
  }
  created += 1;
  return { ...vehicle, deviceToken: randomToken() };
});

if (created === 0 && existsSync(registryPath)) {
  process.stdout.write(`registry kept: ${String(devices.length)} vehicles in ${registryPath}\n`);
} else {
  writeJson(registryPath, {
    fleets,
    vehicles: devices.map(({ vehicleId, fleetId, deviceToken }) => ({ vehicleId, fleetId, deviceTokenSha256: sha256(deviceToken) })),
  });
  writeJson(deviceTokensPath, devices);
  process.stdout.write(`registry written: ${String(devices.length)} vehicles, ${String(created)} new tokens, in ${registryPath} and ${deviceTokensPath}\n`);
}

if (existsSync(jwtSecretPath)) {
  process.stdout.write(`attendant secret kept: ${jwtSecretPath}\n`);
} else {
  writeFileSync(jwtSecretPath, `${randomToken()}\n`, { mode: 0o644 });
  process.stdout.write(`attendant secret written: ${jwtSecretPath}\n`);
}
