import { describe, expect, it } from 'vitest';
import { cityOfFleet, type DeviceCredential, planFleets, selectAffected } from './fleet-plan.ts';

function credentials(fleetId: string, count: number): DeviceCredential[] {
  return Array.from({ length: count }, (_, index) => ({ vehicleId: `${fleetId}-${String(index)}`, fleetId, deviceToken: `token-${fleetId}-${String(index)}` }));
}

const all = [...credentials('GAR01', 3), ...credentials('GAR02', 2), ...credentials('SIM01', 10), ...credentials('SIM02', 10), ...credentials('SIM03', 10)];

describe('planFleets', () => {
  it('takes the first synthetic fleets and spreads the vehicles across them', () => {
    const plan = planFleets(all, { fleets: 2, vehicles: 5 });

    expect(plan.map((fleet) => [fleet.fleetId, fleet.vehicles.length])).toEqual([
      ['SIM01', 3],
      ['SIM02', 2],
    ]);
  });

  it('uses the fleets named on the command line instead', () => {
    const plan = planFleets(all, { fleetIds: ['GAR01', 'GAR02'], vehicles: 5 });

    expect(plan.map((fleet) => [fleet.fleetId, fleet.vehicles.length])).toEqual([
      ['GAR01', 3],
      ['GAR02', 2],
    ]);
  });

  it('refuses a plan that needs more vehicles than a fleet has registered', () => {
    expect(() => planFleets(all, { fleets: 1, vehicles: 11 })).toThrow(/SIM01 has 10 registered vehicles, 11 needed/);
  });

  it('refuses more synthetic fleets than there are', () => {
    expect(() => planFleets(all, { fleets: 4, vehicles: 4 })).toThrow(/only 3 synthetic fleets/);
  });
});

describe('cityOfFleet', () => {
  it('keeps each garage in its own city and alternates the synthetic fleets', () => {
    expect(['GAR01', 'GAR02', 'SIM01', 'SIM02', 'SIM03'].map((fleetId) => cityOfFleet(fleetId))).toEqual([
      'cuiaba',
      'brasilia',
      'cuiaba',
      'brasilia',
      'cuiaba',
    ]);
  });
});

describe('selectAffected', () => {
  it('picks the same share of vehicles for the same seed', () => {
    const ids = Array.from({ length: 100 }, (_, index) => String(index));

    const first = selectAffected(ids, 0.1, 7);

    expect(first.size).toBe(10);
    expect(selectAffected(ids, 0.1, 7)).toEqual(first);
    expect(selectAffected(ids, 0, 7).size).toBe(0);
    expect(selectAffected(ids, 1, 7).size).toBe(100);
  });
});
