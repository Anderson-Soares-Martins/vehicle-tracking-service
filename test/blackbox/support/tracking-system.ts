import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll } from 'vitest';
import { signAttendantToken, signHs256Jwt } from './attendant-token.js';
import { TrackingApi } from './http-client.js';
import { startInfrastructure, type Infrastructure } from './infrastructure.js';
import { Monitor } from './monitor.js';
import { SseMonitor, type SseResponse, sseUrl } from './sse-monitor.js';
import { createRegistry, type FleetLayout, type RegisteredVehicle, type Registry } from './registry.js';
import { findFreePort, ServiceProcess } from './service-process.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

export const testTimings = {
  offlineAfterMs: 3_000,
  offlineScanIntervalMs: 250,
  pendingClaimIdleMs: 1_000,
  historyFlushIntervalMs: 100,
  heartbeatIntervalMs: 500,
} as const;

export interface TrackingSystemOptions {
  name: string;
  fleets: FleetLayout;
  gateways?: number;
  environment?: Record<string, string>;
  extraApis?: Record<string, string>;
}

interface RunningSystem {
  infrastructure: Infrastructure;
  registry: Registry;
  api: ServiceProcess;
  worker: ServiceProcess;
  gateways: ServiceProcess[];
  extraApis: Map<string, ServiceProcess>;
  attendantSecret: string;
}

async function startSystem(options: TrackingSystemOptions, registry: Registry): Promise<RunningSystem> {
  const infrastructure = await startInfrastructure();
  const attendantSecret = randomBytes(32).toString('base64url');
  const environment: Record<string, string> = {
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    REDIS_URL: infrastructure.redisUrl,
    DATABASE_URL: infrastructure.databaseUrl,
    REGISTRY_FILE: registry.filePath,
    ATTENDANT_JWT_SECRET: attendantSecret,
    OFFLINE_AFTER_MS: String(testTimings.offlineAfterMs),
    OFFLINE_SCAN_INTERVAL_MS: String(testTimings.offlineScanIntervalMs),
    PENDING_CLAIM_IDLE_MS: String(testTimings.pendingClaimIdleMs),
    HISTORY_FLUSH_INTERVAL_MS: String(testTimings.historyFlushIntervalMs),
    WS_HEARTBEAT_INTERVAL_MS: String(testTimings.heartbeatIntervalMs),
    ...options.environment,
  };
  const processName = (role: string, index?: number): string =>
    `${options.name}-${registry.runId}-${role}${index === undefined ? '' : `-${String(index + 1)}`}`;

  const api = new ServiceProcess('api', processName('api'), await findFreePort(), environment);
  const worker = new ServiceProcess('worker', processName('worker'), await findFreePort(), environment);
  const gateways: ServiceProcess[] = [];
  for (let index = 0; index < (options.gateways ?? 1); index += 1) {
    gateways.push(new ServiceProcess('gateway', processName('gateway', index), await findFreePort(), environment));
  }

  const extraApis = new Map<string, ServiceProcess>();
  for (const [name, entryPoint] of Object.entries(options.extraApis ?? {})) {
    extraApis.set(name, new ServiceProcess('api', processName(`api-${name}`), await findFreePort(), environment, resolve(projectRoot, entryPoint)));
  }
  const everyProcess = [api, worker, ...gateways, ...extraApis.values()];

  try {
    await api.start();
    await Promise.all([worker.start(), ...gateways.map((gateway) => gateway.start()), ...[...extraApis.values()].map((extra) => extra.start())]);
  } catch (error) {
    await Promise.allSettled(everyProcess.map((process) => process.kill()));
    await infrastructure.stop();
    throw error;
  }
  return { infrastructure, registry, api, worker, gateways, extraApis, attendantSecret };
}

export class TrackingSystemHandle {
  private running: RunningSystem | undefined;
  private readonly openMonitors = new Set<{ close(): Promise<void> }>();
  readonly registry: Registry;

  constructor(readonly options: TrackingSystemOptions) {
    this.registry = createRegistry(options.fleets);
  }

  private get system(): RunningSystem {
    if (this.running === undefined) {
      throw new Error(`the tracking system for ${this.options.name} is not running; check the beforeAll error`);
    }
    return this.running;
  }

  get api(): TrackingApi {
    return new TrackingApi(this.system.api.baseUrl);
  }

  extraApi(name: string): TrackingApi {
    const extra = this.system.extraApis.get(name);
    if (extra === undefined) {
      throw new Error(`no extra api named ${name}`);
    }
    return new TrackingApi(extra.baseUrl);
  }

  extraApiProcess(name: string): ServiceProcess {
    const extra = this.system.extraApis.get(name);
    if (extra === undefined) {
      throw new Error(`no extra api named ${name}`);
    }
    return extra;
  }

  get apiProcess(): ServiceProcess {
    return this.system.api;
  }

  get workerProcess(): ServiceProcess {
    return this.system.worker;
  }

  get gatewayProcesses(): ServiceProcess[] {
    return this.system.gateways;
  }

  get infrastructure(): Infrastructure {
    return this.system.infrastructure;
  }

  fleetId(fleetName: string): string {
    return this.registry.fleetId(fleetName);
  }

  takeVehicle(fleetName: string): RegisteredVehicle {
    return this.registry.takeVehicle(fleetName);
  }

  attendantToken(fleetIds: string[], options: { expiresInSeconds?: number } = {}): string {
    return signAttendantToken(this.system.attendantSecret, fleetIds, options);
  }

  tokenForFleets(...fleetNames: string[]): string {
    return this.attendantToken(fleetNames.map((fleetName) => this.fleetId(fleetName)));
  }

  tokenSignedWithAnotherSecret(fleetIds: string[]): string {
    return signHs256Jwt(
      { sub: 'blackbox-attendant', fleetIds, exp: Math.floor(Date.now() / 1000) + 3600 },
      randomBytes(32).toString('base64url'),
    );
  }

  async connectMonitor(token: string, options: { gateway?: number; autoPong?: boolean } = {}): Promise<Monitor> {
    const gateway = this.system.gateways[options.gateway ?? 0];
    if (gateway === undefined) {
      throw new Error(`gateway ${String(options.gateway)} is not running`);
    }
    const monitor = await Monitor.connect(gateway.streamUrl, token, { autoPong: options.autoPong });
    this.openMonitors.add(monitor);
    return monitor;
  }

  async connectSseMonitor(token: string, fleetIds: string[], options: { gateway?: number } = {}): Promise<SseMonitor> {
    const monitor = await SseMonitor.connect(sseUrl(this.gatewayBaseUrl(options.gateway), token, fleetIds.join(',')));
    this.openMonitors.add(monitor);
    return monitor;
  }

  async sseRejection(token: string | undefined, fleetIds: string | undefined, options: { gateway?: number } = {}): Promise<SseResponse | undefined> {
    const { monitor, rejected } = await SseMonitor.open(sseUrl(this.gatewayBaseUrl(options.gateway), token, fleetIds));
    await monitor?.close();
    return rejected;
  }

  private gatewayBaseUrl(index = 0): string {
    const gateway = this.system.gateways[index];
    if (gateway === undefined) {
      throw new Error(`gateway ${String(index)} is not running`);
    }
    return gateway.baseUrl;
  }

  async start(): Promise<void> {
    this.running = await startSystem(this.options, this.registry);
  }

  async closeMonitors(): Promise<void> {
    await Promise.allSettled([...this.openMonitors].map((monitor) => monitor.close()));
    this.openMonitors.clear();
  }

  async stop(): Promise<void> {
    await this.closeMonitors();
    const running = this.running;
    this.running = undefined;
    if (running === undefined) {
      return;
    }
    await Promise.allSettled([running.api.stop(), running.worker.stop(), ...running.gateways.map((gateway) => gateway.stop()), ...[...running.extraApis.values()].map((extra) => extra.stop())]);
    await running.infrastructure.stop();
  }
}

export function useTrackingSystem(options: TrackingSystemOptions): TrackingSystemHandle {
  const handle = new TrackingSystemHandle(options);
  beforeAll(async () => {
    await handle.start();
  }, 180_000);
  afterEach(async () => {
    await handle.closeMonitors();
  });
  afterAll(async () => {
    await handle.stop();
  }, 60_000);
  return handle;
}
