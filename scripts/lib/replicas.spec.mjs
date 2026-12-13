import { describe, expect, it } from 'vitest';

import { parseReplicas, replicaOverride } from './replicas.mjs';

const services = ['api', 'worker', 'gateway'];

describe('parseReplicas', () => {
  it('reads service=count pairs', () => {
    expect(parseReplicas(['api=2', 'gateway=3'], services)).toEqual({ api: 2, gateway: 3 });
  });

  it('returns no replicas when none are asked for', () => {
    expect(parseReplicas([], services)).toEqual({});
  });

  it.each(['api', 'api=0', 'api=9', 'api=1.5', 'postgres=2', 'api=two'])('refuses %s', (pair) => {
    expect(() => parseReplicas([pair], services)).toThrow(/--replicas expects service=count/);
  });
});

describe('replicaOverride', () => {
  it('scales each service and drops its host port, which replicas cannot share', () => {
    expect(replicaOverride({ api: 2 })).toBe('services:\n  api:\n    scale: 2\n    ports: !reset []\n');
  });

  it('leaves a single replica as it is', () => {
    expect(replicaOverride({ api: 1, gateway: 2 })).toBe('services:\n  gateway:\n    scale: 2\n    ports: !reset []\n');
  });

  it('writes nothing when no service has more than one replica', () => {
    expect(replicaOverride({ api: 1 })).toBeNull();
  });
});
