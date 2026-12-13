import { z } from 'zod';

const positiveInt = z.coerce.number().int().positive();
const flag = z.enum(['true', 'false']).transform((value) => value === 'true');

const common = {
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  HTTP_LISTEN_BACKLOG: positiveInt.optional(),
};

const databaseUrl = z.url({ protocol: /^postgres(ql)?$/ });
const attendantJwtSecret = z.string().min(32);

const apiSchema = z.object({
  ROLE: z.literal('api'),
  ...common,
  DATABASE_URL: databaseUrl,
  REGISTRY_FILE: z.string().min(1),
  ATTENDANT_JWT_SECRET: attendantJwtSecret,
  INGEST_MAX_BODY_BYTES: positiveInt.default(65_536),
  INGEST_MAX_FUTURE_SKEW_MS: positiveInt.default(30_000),
  INGEST_MAX_AGE_MS: positiveInt.default(86_400_000),
  DEDUP_WINDOW_MS: positiveInt.default(3_600_000),
  QUEUE_MAX_LENGTH: positiveInt.default(7_200_000),
});

const workerSchema = z.object({
  ROLE: z.literal('worker'),
  ...common,
  DATABASE_URL: databaseUrl,
  HISTORY_BATCH_SIZE: positiveInt.default(500),
  HISTORY_FLUSH_INTERVAL_MS: positiveInt.default(200),
  HISTORY_WRITE_MODE: z.enum(['row', 'batch', 'copy']).default('batch'),
  PENDING_CLAIM_IDLE_MS: positiveInt.default(30_000),
  DEAD_LETTER_MAX_DELIVERIES: positiveInt.default(5),
  OFFLINE_AFTER_MS: positiveInt.default(30_000),
  OFFLINE_SCAN_INTERVAL_MS: positiveInt.default(5_000),
});

const gatewaySchema = z.object({
  ROLE: z.literal('gateway'),
  ...common,
  ATTENDANT_JWT_SECRET: attendantJwtSecret,
  WS_HEARTBEAT_INTERVAL_MS: positiveInt.default(15_000),
  WS_BACKPRESSURE_SOFT_LIMIT_BYTES: positiveInt.default(1_048_576),
  WS_BACKPRESSURE_HARD_LIMIT_BYTES: positiveInt.default(4_194_304),
  WS_SLOW_CLIENT_TIMEOUT_MS: positiveInt.default(10_000),
  SSE_ENABLED: flag.default(false),
  FANOUT_MODE: z.enum(['fleet', 'broadcast']).default('fleet'),
});

const configSchema = z.discriminatedUnion('ROLE', [apiSchema, workerSchema, gatewaySchema]);

export type ApiConfig = z.infer<typeof apiSchema>;
export type WorkerConfig = z.infer<typeof workerSchema>;
export type GatewayConfig = z.infer<typeof gatewaySchema>;
export type Config = z.infer<typeof configSchema>;
export type Role = Config['ROLE'];

export class InvalidConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`invalid configuration: ${issues.join('; ')}`);
  }
}

const secretVariables = ['ATTENDANT_JWT_SECRET'] as const;

export function resolveSecretFiles(environment: NodeJS.ProcessEnv, readText: (path: string) => string): NodeJS.ProcessEnv {
  const resolved = { ...environment };
  for (const name of secretVariables) {
    const path = environment[`${name}_FILE`];
    if (path === undefined || path === '' || (environment[name] ?? '') !== '') {
      continue;
    }
    try {
      resolved[name] = readText(path).trim();
    } catch (error) {
      throw new InvalidConfigError([`${name}_FILE: cannot read ${path}: ${(error as Error).message}`]);
    }
  }
  return resolved;
}

export function loadConfig(environment: NodeJS.ProcessEnv): Config {
  const result = configSchema.safeParse(environment);
  if (!result.success) {
    throw new InvalidConfigError(result.error.issues.map((issue) => `${issue.path.join('.') || 'ROLE'}: ${issue.message}`));
  }
  return result.data;
}

export const CONFIG = Symbol('config');
