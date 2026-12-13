import { SharedArray } from 'k6/data';

const cities = {
  cuiaba: { lat: -15.6014, lng: -56.0979 },
  brasilia: { lat: -15.7942, lng: -47.8825 },
};

export const apiUrl = __ENV.API_URL ?? 'http://api:3000';
export const gatewayUrl = __ENV.GATEWAY_URL ?? 'ws://gateway:3000';

export const syntheticFleetIds = ['SIM01', 'SIM02', 'SIM03', 'SIM04', 'SIM05', 'SIM06', 'SIM07', 'SIM08', 'SIM09', 'SIM10'];

export const devices = new SharedArray('devices', () => {
  const all = JSON.parse(open(__ENV.DEVICE_TOKENS ?? '/local/device-tokens.json'));
  const byFleet = syntheticFleetIds.map((fleetId) =>
    all.filter((device) => device.fleetId === fleetId).sort((left, right) => left.vehicleId.localeCompare(right.vehicleId)),
  );
  const interleaved = [];
  const perFleet = Math.min(...byFleet.map((fleet) => fleet.length));
  for (let index = 0; index < perFleet; index += 1) {
    for (const fleet of byFleet) {
      interleaved.push(fleet[index]);
    }
  }
  return interleaved;
});

export function deviceAt(index, vehicleCount) {
  if (vehicleCount > devices.length) {
    throw new Error(`asked for ${vehicleCount} vehicles but only ${devices.length} synthetic devices exist`);
  }
  return devices[index % vehicleCount];
}

function cityOf(fleetId) {
  return Number(fleetId.slice(-2)) % 2 === 1 ? cities.cuiaba : cities.brasilia;
}

function round(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function positionAt(device, index, recordedAtMs) {
  const city = cityOf(device.fleetId);
  const spread = ((index * 7919) % 1000) / 1000 - 0.5;
  const drift = ((recordedAtMs / 5000) % 200) * 0.0002;
  return {
    lat: round(city.lat + spread * 0.08 + drift, 6),
    lng: round(city.lng + ((index * 104729) % 1000) / 1000 * 0.08 - 0.04, 6),
    speedKmh: round(20 + ((index + recordedAtMs / 5000) % 40), 1),
    heading: Math.floor(index + recordedAtMs / 5000) % 360,
    recordedAt: new Date(recordedAtMs).toISOString(),
  };
}

export function batchBody(device, index, newestAtMs, count, stepMs) {
  const positions = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    positions.push(positionAt(device, index, newestAtMs - offset * stepMs));
  }
  return JSON.stringify({ vehicleId: device.vehicleId, positions });
}

export function readAttendantTokens() {
  return JSON.parse(open(__ENV.ATTENDANT_TOKENS ?? '/local/load-attendant-tokens.json'));
}
