import { parseUtcTimestamp } from '../../domain/position.js';
import { ApiError } from '../../http/api-error.js';

export interface HistoryQuery {
  fromMs: number;
  toMs: number;
  limit: number;
  afterMs: number | undefined;
}

const defaultLimit = 100;
const maxLimit = 1_000;

const invalidQuery = (detail: string): ApiError =>
  new ApiError(400, 'invalid_query', `Os parâmetros da consulta são inválidos: ${detail}.`);

export function encodeCursor(recordedAtMs: number): string {
  return Buffer.from(JSON.stringify({ after: recordedAtMs })).toString('base64url');
}

function decodeCursor(cursor: string): number | undefined {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    const after = (decoded as { after?: unknown } | null)?.after;
    return typeof after === 'number' && Number.isSafeInteger(after) ? after : undefined;
  } catch {
    return undefined;
  }
}

function timestamp(query: Record<string, unknown>, name: 'from' | 'to'): number {
  const value = query[name];
  const parsed = typeof value === 'string' ? parseUtcTimestamp(value) : undefined;
  if (parsed === undefined) {
    throw invalidQuery(`${name} precisa ser uma data ISO 8601 em UTC`);
  }
  return parsed;
}

function limit(value: unknown): number {
  if (value === undefined) {
    return defaultLimit;
  }
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!(parsed >= 1 && parsed <= maxLimit)) {
    throw invalidQuery(`limit precisa ser um inteiro de 1 a ${String(maxLimit)}`);
  }
  return parsed;
}

function cursor(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const after = typeof value === 'string' ? decodeCursor(value) : undefined;
  if (after === undefined) {
    throw invalidQuery('cursor inválido');
  }
  return after;
}

export function parseHistoryQuery(query: Record<string, unknown>): HistoryQuery {
  const fromMs = timestamp(query, 'from');
  const toMs = timestamp(query, 'to');
  if (fromMs >= toMs) {
    throw invalidQuery('from precisa ser anterior a to');
  }
  return { fromMs, toMs, limit: limit(query.limit), afterMs: cursor(query.cursor) };
}
