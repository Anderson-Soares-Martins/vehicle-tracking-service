import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { type CityId, type DeviceCredential, planFleets, selectAffected } from './fleet-plan.ts';
import { type LngLat, RoutePath } from './geometry.ts';
import { seededRandom } from './routes/waypoints.ts';
import { SimulatorStats, type IngestAnswer } from './stats.ts';
import {
  type BehaviourMode,
  behaviourModes,
  createTransmitter,
  DeviceBuffer,
  type SimulatedPosition,
  type Transmitter,
  type TransmitterMode,
} from './transmitter.ts';
import { SimulatedVehicle } from './vehicle.ts';

const usage = `usage: npm run simulate -- [options]
  --vehicles <n>              vehicles in total, spread across the fleets (default 200)
  --interval <ms>             time between positions of one vehicle (default 5000)
  --fleets <n>                how many synthetic fleets SIM01, SIM02... to use (default 1)
  --fleet-ids <a,b>           use these fleets instead, e.g. GAR01,GAR02
  --mode <mode>               steady, signal-loss, clock-skew, duplicates, out-of-order or mixed (default steady)
  --affected <0..1>           share of vehicles that follow the mode; the rest stay steady (default 0.1)
  --signal-loss-seconds <s>   how long a vehicle stays without signal (default 300)
  --clock-skew-seconds <s>    largest clock error, ahead or behind (default 60)
  --duration <s>              stop after this many seconds; 0 runs until Ctrl+C (default 0)
  --report-seconds <s>        print a status line this often (default 10)
  --max-in-flight <n>         requests waiting for an answer at the same time (default 256)
  --api-url <url>             (default http://127.0.0.1:3100)
  --tokens <file>             device tokens written by local-credentials (default .local/device-tokens.json)
  --routes <file>             (default simulator/routes/routes.geojson)
  --seed <n>                  (default 1)
`;

const { values } = parseArgs({
  options: {
    vehicles: { type: 'string', default: '200' },
    interval: { type: 'string', default: '5000' },
    fleets: { type: 'string', default: '1' },
    'fleet-ids': { type: 'string' },
    mode: { type: 'string', default: 'steady' },
    affected: { type: 'string', default: '0.1' },
    'signal-loss-seconds': { type: 'string', default: '300' },
    'clock-skew-seconds': { type: 'string', default: '60' },
    duration: { type: 'string', default: '0' },
    'report-seconds': { type: 'string', default: '10' },
    'max-in-flight': { type: 'string', default: '256' },
    'api-url': { type: 'string', default: 'http://127.0.0.1:3100' },
    tokens: { type: 'string', default: '.local/device-tokens.json' },
    routes: { type: 'string', default: 'simulator/routes/routes.geojson' },
    seed: { type: 'string', default: '1' },
    help: { type: 'boolean', default: false },
  },
});

if (values.help) {
  process.stdout.write(usage);
  process.exit(0);
}

function numberOption(name: keyof typeof values, minimum: number): number {
  const parsed = Number(values[name]);
  if (!Number.isFinite(parsed) || parsed < minimum) {
    process.stderr.write(`--${name} must be a number >= ${String(minimum)}\n\n${usage}`);
    process.exit(2);
  }
  return parsed;
}

const modeNames = ['steady', ...behaviourModes, 'mixed'] as const;
type ModeName = (typeof modeNames)[number];
function isModeName(value: string): value is ModeName {
  return modeNames.some((mode) => mode === value);
}
if (!isModeName(values.mode)) {
  process.stderr.write(`--mode must be one of ${modeNames.join(', ')}\n\n${usage}`);
  process.exit(2);
}
const mode = values.mode;

const vehicleCount = numberOption('vehicles', 1);
const intervalMs = numberOption('interval', 100);
const fleetCount = numberOption('fleets', 1);
const affectedShare = mode === 'steady' ? 0 : Math.min(1, numberOption('affected', 0));
const signalLossMs = numberOption('signal-loss-seconds', 1) * 1_000;
const clockSkewMs = numberOption('clock-skew-seconds', 0) * 1_000;
const durationMs = numberOption('duration', 0) * 1_000;
const reportMs = numberOption('report-seconds', 1) * 1_000;
const maxInFlight = numberOption('max-in-flight', 1);
const seed = numberOption('seed', 0);
const ingestUrl = `${values['api-url'].replace(/\/$/, '')}/v1/positions`;
const fleetIds = values['fleet-ids']
  ?.split(',')
  .map((fleetId) => fleetId.trim())
  .filter((fleetId) => fleetId !== '');

interface RouteCollection {
  features: { properties: { cityId: string; routeId: string; attribution: string }; geometry: { coordinates: LngLat[] } }[];
}

function readJson(path: string, what: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    process.stderr.write(`could not read ${what} from ${path}: ${(error as Error).message}\n`);
    process.exit(1);
  }
}

const credentials = readJson(values.tokens, 'device tokens') as DeviceCredential[];
const routeCollection = readJson(values.routes, 'routes') as RouteCollection;
const routesByCity = new Map<string, RoutePath[]>();
for (const feature of routeCollection.features) {
  const paths = routesByCity.get(feature.properties.cityId) ?? [];
  paths.push(new RoutePath(feature.geometry.coordinates));
  routesByCity.set(feature.properties.cityId, paths);
}

let plan;
try {
  plan = planFleets(credentials, { vehicles: vehicleCount, fleets: fleetCount, fleetIds });
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exit(2);
}

interface RunningVehicle {
  vehicle: SimulatedVehicle;
  transmitter: Transmitter;
  buffer: DeviceBuffer;
  nextAtMs: number;
  inFlight: boolean;
}

const random = seededRandom(seed);
const allVehicleIds = plan.flatMap((fleet) => fleet.vehicles.map((vehicle) => vehicle.vehicleId));
const affected = selectAffected(allVehicleIds, affectedShare, seed);
const modeCounts = new Map<string, number>();

function behaviourFor(index: number): TransmitterMode {
  const chosen: BehaviourMode = mode === 'mixed' ? (behaviourModes[index % behaviourModes.length] ?? 'signal-loss') : (mode as BehaviourMode);
  switch (chosen) {
    case 'signal-loss': {
      const onlineMs = 2 * signalLossMs;
      return { mode: 'signal-loss', onlineMs, offlineMs: signalLossMs, phaseMs: Math.floor(random() * (onlineMs + signalLossMs)) };
    }
    case 'clock-skew':
      return { mode: 'clock-skew', skewMs: Math.round((random() * 2 - 1) * clockSkewMs) };
    case 'duplicates':
      return { mode: 'duplicates' };
    case 'out-of-order':
      return { mode: 'out-of-order' };
  }
}

function routesOf(city: CityId): RoutePath[] {
  const paths = routesByCity.get(city);
  if (paths === undefined || paths.length === 0) {
    process.stderr.write(`no routes for ${city} in ${values.routes}\n`);
    process.exit(1);
  }
  return paths;
}

const startedAt = Date.now();
const running: RunningVehicle[] = [];
let affectedIndex = 0;
for (const fleet of plan) {
  const paths = routesOf(fleet.city);
  fleet.vehicles.forEach((credential, index) => {
    const path = paths[index % paths.length] ?? paths[0];
    if (path === undefined) {
      return;
    }
    const behaviour: TransmitterMode = affected.has(credential.vehicleId) ? behaviourFor(affectedIndex++) : { mode: 'steady' };
    modeCounts.set(behaviour.mode, (modeCounts.get(behaviour.mode) ?? 0) + 1);
    running.push({
      vehicle: new SimulatedVehicle(credential, path, random() * path.lengthMeters, 25 + random() * 20, seededRandom(seed + running.length + 1)),
      transmitter: createTransmitter(behaviour),
      buffer: new DeviceBuffer(),
      nextAtMs: 0,
      inFlight: false,
    });
  });
}
running.forEach((entry, index) => {
  entry.nextAtMs = startedAt + Math.floor((index / running.length) * intervalMs);
});

const stats = new SimulatorStats(startedAt);
let inFlight = 0;
let stopping = false;

process.stdout.write(
  `simulating ${String(running.length)} vehicles in ${plan.map((fleet) => `${fleet.fleetId} (${fleet.city}, ${String(fleet.vehicles.length)})`).join(', ')}\n` +
    `one position every ${String(intervalMs)} ms per vehicle, about ${(running.length / (intervalMs / 1_000)).toFixed(0)} positions/s; ` +
    `modes: ${[...modeCounts].map(([name, count]) => `${name} ${String(count)}`).join(', ')}\n` +
    `posting to ${ingestUrl}\n`,
);

function isIngestAnswer(value: unknown): value is IngestAnswer {
  return typeof value === 'object' && value !== null && 'accepted' in value && 'duplicates' in value && 'rejected' in value;
}

async function send(entry: RunningVehicle, batch: SimulatedPosition[]): Promise<void> {
  inFlight += 1;
  entry.inFlight = true;
  stats.requestSent(batch.length);
  const started = performance.now();
  try {
    const response = await fetch(ingestUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${entry.vehicle.credential.deviceToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ vehicleId: entry.vehicle.credential.vehicleId, positions: batch }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await response.json().catch(() => undefined)) as unknown;
    stats.answered(performance.now() - started);
    if (response.status === 202 && isIngestAnswer(body)) {
      stats.ingested(body);
      return;
    }
    stats.httpError(response.status);
    if (response.status === 429 || response.status >= 500) {
      entry.buffer.requeue(batch);
    }
  } catch {
    stats.networkError();
    entry.buffer.requeue(batch);
  } finally {
    inFlight -= 1;
    entry.inFlight = false;
  }
}

function tick(): void {
  const now = Date.now();
  for (const entry of running) {
    if (entry.nextAtMs > now) {
      continue;
    }
    entry.nextAtMs += intervalMs;
    entry.vehicle.advance(intervalMs);
    const fresh = entry.transmitter.next(entry.vehicle.position(now), now);
    if (fresh.length === 0) {
      continue;
    }
    if (entry.inFlight || inFlight >= maxInFlight) {
      entry.buffer.requeue(fresh);
      stats.deferred();
      continue;
    }
    void send(entry, entry.buffer.take(fresh));
  }
}

const ticker = setInterval(tick, Math.min(50, Math.max(10, Math.floor(intervalMs / 20))));
const reporter = setInterval(() => {
  process.stdout.write(`${new Date().toISOString()} ${stats.report(Date.now(), inFlight)}\n`);
}, reportMs);

async function stop(): Promise<void> {
  if (stopping) {
    return;
  }
  stopping = true;
  clearInterval(ticker);
  clearInterval(reporter);
  const deadline = Date.now() + 10_000;
  while (inFlight > 0 && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  const discarded = running.reduce((total, entry) => total + entry.buffer.discarded, 0);
  const totals = { ...stats.totals(discarded), seconds: Math.round((Date.now() - startedAt) / 1_000), unansweredAtExit: inFlight };
  process.stdout.write(`totals ${JSON.stringify(totals)}\n`);
  process.exit(0);
}

process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
if (durationMs > 0) {
  setTimeout(() => void stop(), durationMs);
}
