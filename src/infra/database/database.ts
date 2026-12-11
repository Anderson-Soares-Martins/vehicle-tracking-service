import pg from 'pg';
import type { Logger } from '../logger.js';

const connectionTimeoutMs = 2_000;
const queryTimeoutMs = 10_000;

const unavailableSqlStateClasses = ['08', '53', '57'];

export function isDataError(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && (code.startsWith('22') || code.startsWith('23'));
}

export function isUnavailableError(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) {
    return true;
  }
  return unavailableSqlStateClasses.some((sqlStateClass) => code.startsWith(sqlStateClass));
}

export class Database {
  readonly pool: pg.Pool;

  constructor(connectionString: string, logger: Logger) {
    this.pool = new pg.Pool({
      connectionString,
      max: 10,
      connectionTimeoutMillis: connectionTimeoutMs,
      query_timeout: queryTimeoutMs,
      idleTimeoutMillis: 30_000,
    });
    let failing = false;
    this.pool.on('error', (error) => {
      if (!failing) {
        failing = true;
        logger.warn({ err: error.message }, 'idle postgres connection failed');
      }
    });
    this.pool.on('connect', () => {
      failing = false;
    });
  }

  query<Row extends pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<Row>> {
    return this.pool.query<Row>(text, values);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
