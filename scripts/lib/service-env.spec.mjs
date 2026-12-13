import { describe, expect, it } from 'vitest';
import { composeOverride, parseServiceEnv } from './service-env.mjs';

const services = ['api', 'worker', 'gateway'];

describe('parseServiceEnv', () => {
  it('groups KEY=VALUE pairs by service', () => {
    expect(parseServiceEnv(['api:HTTP_LISTEN_BACKLOG=4096', 'worker:HISTORY_WRITE_MODE=copy', 'api:LOG_LEVEL=warn'], services)).toEqual({
      api: { HTTP_LISTEN_BACKLOG: '4096', LOG_LEVEL: 'warn' },
      worker: { HISTORY_WRITE_MODE: 'copy' },
    });
  });

  it('keeps an equals sign inside the value', () => {
    expect(parseServiceEnv(['api:QUERY=a=b'], services)).toEqual({ api: { QUERY: 'a=b' } });
  });

  it('returns nothing for no pairs', () => {
    expect(parseServiceEnv([], services)).toEqual({});
  });

  it.each(['HTTP_LISTEN_BACKLOG=4096', 'api:=1', 'api:KEY', 'postgres:KEY=1'])('refuses %s', (pair) => {
    expect(() => parseServiceEnv([pair], services)).toThrow(/service-env/);
  });
});

describe('composeOverride', () => {
  it('writes each service environment with quoted values', () => {
    expect(composeOverride({ api: { HTTP_LISTEN_BACKLOG: '4096' }, worker: { NOTE: 'say "hi"' } })).toBe(
      'services:\n  api:\n    environment:\n      HTTP_LISTEN_BACKLOG: "4096"\n  worker:\n    environment:\n      NOTE: "say \\"hi\\""\n',
    );
  });
});
