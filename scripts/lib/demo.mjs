export function browserOpener(platform) {
  if (platform === 'darwin') {
    return 'open';
  }
  if (platform === 'linux' || platform === 'freebsd' || platform === 'openbsd') {
    return 'xdg-open';
  }
  return null;
}

export function vehiclesPerFleet(total, fleetIds) {
  return new Map(fleetIds.map((fleetId, index) => [fleetId, Math.floor(total / fleetIds.length) + (index < total % fleetIds.length ? 1 : 0)]));
}

export function leftoverVehicles(lastPositionCounts, planned) {
  return [...planned]
    .map(([fleetId, moving]) => ({ fleetId, leftover: Math.max(0, (lastPositionCounts.get(fleetId) ?? 0) - moving) }))
    .filter(({ leftover }) => leftover > 0);
}

export function simulatorArgs({ vehicles, fleetIds, apiUrl, durationSeconds }) {
  return ['simulator/main.ts', '--vehicles', String(vehicles), '--fleet-ids', fleetIds.join(','), '--api-url', apiUrl, '--duration', String(durationSeconds)];
}
