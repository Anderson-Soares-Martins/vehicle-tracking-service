import { expect } from 'vitest';

export function anyString(): unknown {
  return expect.any(String) as unknown;
}

export function errorCode(response: { body: unknown }): unknown {
  const body = response.body as { error?: { code?: unknown } } | undefined;
  return body?.error?.code;
}
