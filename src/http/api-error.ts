import { isUnavailableError } from '../infra/database/database.js';

export type ErrorCode =
  | 'invalid_body'
  | 'invalid_query'
  | 'unauthorized'
  | 'vehicle_forbidden'
  | 'fleet_forbidden'
  | 'vehicle_not_found'
  | 'position_not_found'
  | 'fleet_not_found'
  | 'not_found'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'service_unavailable'
  | 'queue_full'
  | 'internal_error';

export interface ErrorEnvelope {
  error: { code: ErrorCode; message: string };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }

  toEnvelope(): ErrorEnvelope {
    return { error: { code: this.code, message: this.message } };
  }
}

export class DependencyUnavailableError extends Error {
  constructor(
    readonly dependency: 'redis' | 'postgres',
    readonly reason: unknown,
  ) {
    super(`${dependency} is unavailable`);
  }
}

export const serviceUnavailable = (): ApiError =>
  new ApiError(503, 'service_unavailable', 'O serviço está temporariamente indisponível. Tente de novo em instantes.');

export const unauthorized = (): ApiError => new ApiError(401, 'unauthorized', 'Credencial ausente ou inválida.');

export async function withRedis<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }
    throw new DependencyUnavailableError('redis', error);
  }
}

export async function withPostgres<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ApiError || !isUnavailableError(error)) {
      throw error;
    }
    throw new DependencyUnavailableError('postgres', error);
  }
}
