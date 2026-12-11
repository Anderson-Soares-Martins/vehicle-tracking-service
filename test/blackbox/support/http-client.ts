import type { ErrorBody, FleetPositions, HistoryPage, IngestResult, VehicleState } from './contract.js';

export interface HttpResponse<T = unknown> {
  status: number;
  headers: Headers;
  body: T;
  text: string;
  durationMs: number;
}

export interface RequestOptions {
  token?: string;
  authorization?: string;
  json?: unknown;
  rawBody?: string;
  contentType?: string;
  timeoutMs?: number;
}

function parseBody(text: string): unknown {
  if (text.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export async function httpRequest<T = unknown>(
  method: string,
  url: string,
  options: RequestOptions = {},
): Promise<HttpResponse<T>> {
  const headers: Record<string, string> = {};
  if (options.authorization !== undefined) {
    headers.authorization = options.authorization;
  } else if (options.token !== undefined) {
    headers.authorization = `Bearer ${options.token}`;
  }
  let body: string | undefined;
  if (options.json !== undefined) {
    body = JSON.stringify(options.json);
    headers['content-type'] = options.contentType ?? 'application/json';
  } else if (options.rawBody !== undefined) {
    body = options.rawBody;
    headers['content-type'] = options.contentType ?? 'application/json';
  }
  const startedAt = performance.now();
  const response = await fetch(url, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: parseBody(text) as T,
    text,
    durationMs: performance.now() - startedAt,
  };
}

export interface HistoryQuery {
  from?: string;
  to?: string;
  limit?: number | string;
  cursor?: string;
}

export class TrackingApi {
  constructor(readonly baseUrl: string) {}

  postPositions(
    token: string | undefined,
    body: unknown,
    options: Omit<RequestOptions, 'token' | 'json'> = {},
  ): Promise<HttpResponse<IngestResult & ErrorBody>> {
    if (options.rawBody !== undefined) {
      return httpRequest('POST', `${this.baseUrl}/v1/positions`, { ...options, token });
    }
    return httpRequest('POST', `${this.baseUrl}/v1/positions`, { ...options, token, json: body });
  }

  lastPosition(token: string | undefined, vehicleId: string): Promise<HttpResponse<VehicleState & ErrorBody>> {
    return httpRequest('GET', `${this.baseUrl}/v1/vehicles/${encodeURIComponent(vehicleId)}/last-position`, { token });
  }

  history(token: string | undefined, vehicleId: string, query: HistoryQuery): Promise<HttpResponse<HistoryPage & ErrorBody>> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) {
        search.set(key, String(value));
      }
    }
    return httpRequest('GET', `${this.baseUrl}/v1/vehicles/${encodeURIComponent(vehicleId)}/history?${search.toString()}`, {
      token,
    });
  }

  fleetPositions(token: string | undefined, fleetId: string): Promise<HttpResponse<FleetPositions & ErrorBody>> {
    return httpRequest('GET', `${this.baseUrl}/v1/fleets/${encodeURIComponent(fleetId)}/vehicles/positions`, { token });
  }
}
