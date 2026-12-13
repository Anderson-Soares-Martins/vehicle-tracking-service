import { describe, expect, it } from 'vitest';
import { InvalidConfigError, loadConfig, resolveSecretFiles } from './config.js';

describe('resolveSecretFiles', () => {
  const files: Record<string, string> = { '/run/secrets/jwt': 'from-file-secret\n' };
  const readText = (path: string): string => {
    const content = files[path];
    if (content === undefined) {
      throw new Error('ENOENT');
    }
    return content;
  };

  it('reads the secret from the file named by the _FILE variable and trims the trailing newline', () => {
    const resolved = resolveSecretFiles({ ATTENDANT_JWT_SECRET_FILE: '/run/secrets/jwt' }, readText);

    expect(resolved.ATTENDANT_JWT_SECRET).toBe('from-file-secret');
  });

  it('keeps a secret given directly over the file', () => {
    const resolved = resolveSecretFiles({ ATTENDANT_JWT_SECRET: 'direct', ATTENDANT_JWT_SECRET_FILE: '/run/secrets/jwt' }, readText);

    expect(resolved.ATTENDANT_JWT_SECRET).toBe('direct');
  });

  it('fails the configuration when the file cannot be read', () => {
    expect(() => resolveSecretFiles({ ATTENDANT_JWT_SECRET_FILE: '/missing' }, readText)).toThrow(InvalidConfigError);
  });
});

describe('HTTP_LISTEN_BACKLOG', () => {
  const gateway = { ROLE: 'gateway', REDIS_URL: 'redis://redis:6379', ATTENDANT_JWT_SECRET: 'x'.repeat(32) };

  it('stays unset by default, so Node keeps its own listen backlog', () => {
    expect(loadConfig(gateway).HTTP_LISTEN_BACKLOG).toBeUndefined();
  });

  it('reads a positive integer', () => {
    expect(loadConfig({ ...gateway, HTTP_LISTEN_BACKLOG: '4096' }).HTTP_LISTEN_BACKLOG).toBe(4096);
  });

  it.each(['0', '-1', '12.5', 'many'])('refuses %s', (value) => {
    expect(() => loadConfig({ ...gateway, HTTP_LISTEN_BACKLOG: value })).toThrow(InvalidConfigError);
  });
});

describe('HISTORY_WRITE_MODE', () => {
  const worker = { ROLE: 'worker', REDIS_URL: 'redis://redis:6379', DATABASE_URL: 'postgres://tracking@postgres:5432/tracking' };

  it('writes the history in batches by default', () => {
    expect(loadConfig(worker)).toMatchObject({ HISTORY_WRITE_MODE: 'batch' });
  });

  it.each(['row', 'batch', 'copy'])('accepts %s', (mode) => {
    expect(loadConfig({ ...worker, HISTORY_WRITE_MODE: mode })).toMatchObject({ HISTORY_WRITE_MODE: mode });
  });

  it('refuses an unknown mode', () => {
    expect(() => loadConfig({ ...worker, HISTORY_WRITE_MODE: 'bulk' })).toThrow(InvalidConfigError);
  });
});

describe('gateway stream alternatives', () => {
  const gateway = { ROLE: 'gateway', REDIS_URL: 'redis://redis:6379', ATTENDANT_JWT_SECRET: 'x'.repeat(32) };

  it('keeps SSE off and the fan-out filtered by fleet by default', () => {
    expect(loadConfig(gateway)).toMatchObject({ SSE_ENABLED: false, FANOUT_MODE: 'fleet' });
  });

  it('turns SSE on only with true and accepts the broadcast fan-out', () => {
    expect(loadConfig({ ...gateway, SSE_ENABLED: 'true', FANOUT_MODE: 'broadcast' })).toMatchObject({ SSE_ENABLED: true, FANOUT_MODE: 'broadcast' });
    expect(loadConfig({ ...gateway, SSE_ENABLED: 'false' })).toMatchObject({ SSE_ENABLED: false });
  });

  it.each([
    ['SSE_ENABLED', 'yes'],
    ['SSE_ENABLED', '1'],
    ['FANOUT_MODE', 'everyone'],
  ])('refuses %s=%s', (name, value) => {
    expect(() => loadConfig({ ...gateway, [name]: value })).toThrow(InvalidConfigError);
  });
});
