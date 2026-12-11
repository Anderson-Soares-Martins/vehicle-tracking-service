import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { type BeforeApplicationShutdown, Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { LOGGER, type Logger } from '../logger.js';
import { Database } from './database.js';

const migrationsDirectory = new URL('./migrations/', import.meta.url);
const advisoryLockKey = 7_301_202_612;
const retryDelaysMs = [500, 1_000, 2_000, 5_000];

interface Migration {
  version: string;
  sql: string;
}

async function readMigrations(): Promise<Migration[]> {
  const files = (await readdir(migrationsDirectory)).filter((file) => file.endsWith('.sql')).sort();
  return Promise.all(
    files.map(async (file) => ({
      version: file.replace(/\.sql$/, ''),
      sql: await readFile(new URL(file, migrationsDirectory), 'utf8'),
    })),
  );
}

@Injectable()
export class SchemaMigrator implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly stopController = new AbortController();
  private resolveReady: () => void = () => undefined;
  readonly ready: Promise<void> = new Promise((resolve) => {
    this.resolveReady = resolve;
  });

  constructor(
    private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  onApplicationBootstrap(): void {
    void this.migrateUntilDone();
  }

  beforeApplicationShutdown(): void {
    this.stopController.abort();
  }

  private async migrateUntilDone(): Promise<void> {
    for (let attempt = 0; !this.stopController.signal.aborted; attempt += 1) {
      try {
        const applied = await this.migrate();
        this.logger.info({ applied }, 'database schema is up to date');
        this.resolveReady();
        return;
      } catch (error) {
        const delayMs = retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] ?? 5_000;
        this.logger.warn({ err: (error as Error).message, retryInMs: delayMs }, 'database migration failed');
        await sleep(delayMs, undefined, { signal: this.stopController.signal }).catch(() => undefined);
      }
    }
  }

  private async migrate(): Promise<string[]> {
    const migrations = await readMigrations();
    const client = await this.database.pool.connect();
    let failure: Error | undefined;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [advisoryLockKey]);
      await client.query(
        'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
      );
      const existing = await client.query<{ version: string }>('SELECT version FROM schema_migrations');
      const appliedVersions = new Set(existing.rows.map((row) => row.version));
      const applied: string[] = [];
      for (const migration of migrations) {
        if (!appliedVersions.has(migration.version)) {
          await client.query(migration.sql);
          await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [migration.version]);
          applied.push(migration.version);
        }
      }
      await client.query('COMMIT');
      return applied;
    } catch (error) {
      failure = error as Error;
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release(failure);
    }
  }
}
