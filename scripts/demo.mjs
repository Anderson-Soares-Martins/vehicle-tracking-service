import { execFile, spawn, spawnSync } from 'node:child_process';
import process from 'node:process';
import { parseArgs, promisify } from 'node:util';
import { browserOpener, leftoverVehicles, simulatorArgs, vehiclesPerFleet } from './lib/demo.mjs';
import { createStack, tryOrNull } from './lib/stack.mjs';
import { parseFleetList } from './sign-attendant-token.mjs';

const usage = `usage: npm run demo -- [options]
  --vehicles <n>     simulated vehicles (default 200)
  --fleets <a,b>     fleets the simulator drives and the map shows (default SIM01,SIM03)
  --duration <s>     stop the simulator after this many seconds; 0 runs until Ctrl+C (default 0)
  --reset            erase the local history and the Redis state first, so the map shows only this run
  --no-open          print the map address instead of opening the browser
`;

const { values } = parseArgs({
  allowNegative: true,
  options: {
    vehicles: { type: 'string', default: '200' },
    fleets: { type: 'string', default: 'SIM01,SIM03' },
    duration: { type: 'string', default: '0' },
    reset: { type: 'boolean', default: false },
    open: { type: 'boolean', default: true },
    help: { type: 'boolean', default: false },
  },
});

if (values.help) {
  process.stdout.write(usage);
  process.exit(0);
}

const vehicles = Number(values.vehicles);
const durationSeconds = Number(values.duration);
const fleetIds = parseFleetList(values.fleets);
if (!Number.isInteger(vehicles) || vehicles < fleetIds.length || !Number.isFinite(durationSeconds) || durationSeconds < 0 || fleetIds.length === 0) {
  process.stderr.write(usage);
  process.exit(2);
}

const apiUrl = `http://127.0.0.1:${process.env.API_PORT || '3100'}`;
const grafanaUrl = `http://127.0.0.1:${process.env.GRAFANA_PORT || '3400'}/d/vehicle-tracking`;
const log = (message) => process.stdout.write(`[demo] ${message}\n`);
const { psql, redisCli } = createStack([]);

function runOrExit(command, args) {
  const { status, error } = spawnSync(command, args, { stdio: 'inherit' });
  if (error !== undefined || status !== 0) {
    log(`${command} ${args.join(' ')} failed${error ? `: ${error.message}` : ''}`);
    process.exit(status || 1);
  }
}

async function resetState() {
  log('erasing the local history and the Redis state');
  await psql('truncate vehicle_positions');
  await redisCli('flushall');
  runOrExit('docker', ['compose', 'up', '-d', '--wait', '--no-deps', '--force-recreate', 'api', 'worker', 'gateway']);
}

async function warnAboutLeftovers() {
  const counts = await tryOrNull(async () => new Map(await Promise.all(fleetIds.map(async (fleetId) => [fleetId, Number(await redisCli('hlen', `last-positions:${fleetId}`))]))));
  if (counts === null) {
    return;
  }
  const leftovers = leftoverVehicles(counts, vehiclesPerFleet(vehicles, fleetIds));
  if (leftovers.length > 0) {
    const total = leftovers.reduce((sum, { leftover }) => sum + leftover, 0);
    log(`${String(total)} vehicles from earlier runs (${leftovers.map(({ fleetId, leftover }) => `${fleetId} ${String(leftover)}`).join(', ')}) will show as offline, in grey`);
    log('npm run demo -- --reset starts from a clean state; the "Mostrar veículos offline" switch on the map hides them');
  }
}

async function openMap(url) {
  const opener = browserOpener(process.platform);
  if (!values.open || opener === null) {
    return false;
  }
  return new Promise((resolve) => {
    execFile(opener, [url], (error) => {
      resolve(error === null);
    });
  });
}

log('starting the stack with docker compose; the first run downloads the images, 3.9 GB for Postgres alone');
runOrExit('docker', ['compose', 'up', '-d', '--build', '--wait']);

if (values.reset) {
  await resetState();
} else {
  await warnAboutLeftovers();
}

const { stdout } = await promisify(execFile)(process.execPath, ['scripts/map-url.mjs', '--fleets', fleetIds.join(',')]);
const mapUrl = stdout.trim();
if (await openMap(mapUrl)) {
  log('map opened in the browser');
} else {
  log(`open the map at ${mapUrl}`);
}
log(`Grafana: ${grafanaUrl}`);
log(`simulating ${String(vehicles)} vehicles in ${fleetIds.join(', ')}; Ctrl+C stops the simulator`);

const simulator = spawn(process.execPath, simulatorArgs({ vehicles, fleetIds, apiUrl, durationSeconds }), { stdio: 'inherit' });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => simulator.kill(signal));
}
simulator.on('exit', (code) => {
  log('simulator stopped; the stack keeps running. docker compose down stops it and keeps the data');
  process.exit(code ?? 0);
});
