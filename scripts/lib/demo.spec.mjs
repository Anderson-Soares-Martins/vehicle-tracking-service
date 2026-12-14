import { describe, expect, it } from 'vitest';
import { browserOpener, leftoverVehicles, simulatorArgs, vehiclesPerFleet } from './demo.mjs';

describe('browserOpener', () => {
  it.each([
    ['darwin', 'open'],
    ['linux', 'xdg-open'],
    ['freebsd', 'xdg-open'],
    ['win32', null],
    ['aix', null],
  ])('picks the opener for %s', (platform, opener) => {
    expect(browserOpener(platform)).toBe(opener);
  });
});

describe('vehiclesPerFleet', () => {
  it('splits the vehicles like the simulator, extra ones to the first fleets', () => {
    expect(vehiclesPerFleet(200, ['SIM01', 'SIM03'])).toEqual(new Map([['SIM01', 100], ['SIM03', 100]]));
    expect(vehiclesPerFleet(7, ['A', 'B', 'C'])).toEqual(new Map([['A', 3], ['B', 2], ['C', 2]]));
  });
});

describe('leftoverVehicles', () => {
  it('counts the vehicles with a last position that the demo will not move', () => {
    const planned = new Map([['SIM01', 100], ['SIM03', 100]]);
    expect(leftoverVehicles(new Map([['SIM01', 1000], ['SIM03', 100]]), planned)).toEqual([{ fleetId: 'SIM01', leftover: 900 }]);
  });

  it('reports nothing on a clean state', () => {
    expect(leftoverVehicles(new Map(), new Map([['SIM01', 100]]))).toEqual([]);
  });
});

describe('simulatorArgs', () => {
  it('passes the vehicles, fleets, api address and duration to the simulator', () => {
    expect(simulatorArgs({ vehicles: 200, fleetIds: ['SIM01', 'SIM03'], apiUrl: 'http://127.0.0.1:3100', durationSeconds: 0 })).toEqual([
      'simulator/main.ts',
      '--vehicles',
      '200',
      '--fleet-ids',
      'SIM01,SIM03',
      '--api-url',
      'http://127.0.0.1:3100',
      '--duration',
      '0',
    ]);
  });
});
