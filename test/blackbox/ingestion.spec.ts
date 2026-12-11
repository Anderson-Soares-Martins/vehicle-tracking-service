import { describe, expect, it } from 'vitest';
import type { IncomingPosition, RejectionReason } from './support/contract.js';
import { eventually } from './support/eventually.js';
import { errorCode } from './support/matchers.js';
import { hour, iso, minute, position, positionAt, second, track, withOffset } from './support/positions.js';
import type { RegisteredVehicle } from './support/registry.js';
import { useTrackingSystem } from './support/tracking-system.js';

const tracking = useTrackingSystem({ name: 'ingestion', fleets: { alpha: 80 } });

function batch(vehicle: RegisteredVehicle, positions: unknown[]): { vehicleId: string; positions: unknown[] } {
  return { vehicleId: vehicle.vehicleId, positions };
}

function withoutField(field: keyof IncomingPosition): Record<string, unknown> {
  return Object.fromEntries(Object.entries(position()).filter(([key]) => key !== field));
}

describe('POST /v1/positions: accepted positions', () => {
  it('accepts a valid position with 202 and accepted 1', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.postPositions(vehicle.deviceToken, batch(vehicle, [position()]));

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
  });

  it('accepts every value on the edge of the allowed ranges', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const base = Date.now() - minute;
    const edges: Partial<IncomingPosition>[] = [
      { lat: 90 },
      { lat: -90 },
      { lng: 180 },
      { lng: -180 },
      { speedKmh: 0 },
      { speedKmh: 300 },
      { heading: 0 },
      { heading: 359 },
    ];

    const response = await tracking.api.postPositions(
      vehicle.deviceToken,
      batch(
        vehicle,
        edges.map((edge, index) => positionAt(base + index * second, edge)),
      ),
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: edges.length, duplicates: 0, rejected: [] });
  });

  it('ignores unknown fields in the batch and in each position', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.postPositions(vehicle.deviceToken, {
      vehicleId: vehicle.vehicleId,
      firmware: '1.4.2',
      positions: [{ ...position(), accuracyMeters: 4 }],
    });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
  });
});

describe('POST /v1/positions: rules of each position', () => {
  it('rejects only the position with latitude 91 and accepts the rest of the batch', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const [first, middle, last] = track(3);

    const response = await tracking.api.postPositions(
      vehicle.deviceToken,
      batch(vehicle, [first, { ...middle, lat: 91 }, last]),
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: 2, duplicates: 0, rejected: [{ index: 1, reason: 'lat_out_of_range' }] });
  });

  it.each<[string, RejectionReason, Partial<IncomingPosition>]>([
    ['latitude below -90', 'lat_out_of_range', { lat: -90.0001 }],
    ['longitude above 180', 'lng_out_of_range', { lng: 180.5 }],
    ['longitude below -180', 'lng_out_of_range', { lng: -181 }],
    ['negative speed', 'speed_out_of_range', { speedKmh: -1 }],
    ['speed above 300 km/h', 'speed_out_of_range', { speedKmh: 300.1 }],
    ['negative heading', 'heading_out_of_range', { heading: -1 }],
    ['heading 360', 'heading_out_of_range', { heading: 360 }],
    ['recordedAt without a timezone', 'recorded_at_invalid', { recordedAt: iso(Date.now() - minute).slice(0, 19) }],
    ['recordedAt with an offset instead of Z', 'recorded_at_invalid', { recordedAt: withOffset(Date.now() - minute, '-03:00') }],
    ['recordedAt that is not a date', 'recorded_at_invalid', { recordedAt: 'yesterday' }],
  ])('rejects only the position with %s as %s', async (_case, reason, invalid) => {
    const vehicle = tracking.takeVehicle('alpha');
    const [valid, other] = track(2);

    const response = await tracking.api.postPositions(vehicle.deviceToken, batch(vehicle, [valid, { ...other, ...invalid }]));

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: 1, duplicates: 0, rejected: [{ index: 1, reason }] });
  });

  it('reports a single reason, the first rule broken, when a position breaks several', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.postPositions(
      vehicle.deviceToken,
      batch(vehicle, [position({ lat: 91, lng: 181, speedKmh: 400 })]),
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: 0, duplicates: 0, rejected: [{ index: 0, reason: 'lat_out_of_range' }] });
  });

  it('accepts recordedAt 20 s in the future and rejects 10 min in the future', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const now = Date.now();

    const response = await tracking.api.postPositions(
      vehicle.deviceToken,
      batch(vehicle, [positionAt(now + 20 * second), positionAt(now + 10 * minute)]),
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: 1, duplicates: 0, rejected: [{ index: 1, reason: 'recorded_at_in_future' }] });
  });

  it('accepts recordedAt 23 h old and rejects one older than 24 h', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const now = Date.now();

    const response = await tracking.api.postPositions(
      vehicle.deviceToken,
      batch(vehicle, [positionAt(now - 23 * hour), positionAt(now - 25 * hour)]),
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: 1, duplicates: 0, rejected: [{ index: 1, reason: 'recorded_at_too_old' }] });
  });

  it('answers 202 even when every position is rejected', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.postPositions(
      vehicle.deviceToken,
      batch(vehicle, [position({ heading: 400 }), position({ speedKmh: -5 })]),
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({
      accepted: 0,
      duplicates: 0,
      rejected: [
        { index: 0, reason: 'heading_out_of_range' },
        { index: 1, reason: 'speed_out_of_range' },
      ],
    });
  });
});

describe('POST /v1/positions: malformed batches', () => {
  it.each<[string, (vehicle: RegisteredVehicle) => unknown]>([
    ['vehicleId is missing', () => ({ positions: [position()] })],
    ['vehicleId is not text', () => ({ vehicleId: 40512, positions: [position()] })],
    ['vehicleId has characters outside the identifier pattern', () => ({ vehicleId: 'bus 40512', positions: [position()] })],
    ['positions is missing', (vehicle) => ({ vehicleId: vehicle.vehicleId })],
    ['positions is empty', (vehicle) => batch(vehicle, [])],
    ['positions is an object', (vehicle) => ({ vehicleId: vehicle.vehicleId, positions: position() })],
    ['a position is not an object', (vehicle) => batch(vehicle, [position(), 'here'])],
    ['lat is missing', (vehicle) => batch(vehicle, [withoutField('lat')])],
    ['lng is missing', (vehicle) => batch(vehicle, [withoutField('lng')])],
    ['speedKmh is missing', (vehicle) => batch(vehicle, [withoutField('speedKmh')])],
    ['heading is missing', (vehicle) => batch(vehicle, [withoutField('heading')])],
    ['recordedAt is missing', (vehicle) => batch(vehicle, [withoutField('recordedAt')])],
    ['lat is text', (vehicle) => batch(vehicle, [{ ...position(), lat: '-27.5954' }])],
    ['lat is null', (vehicle) => batch(vehicle, [{ ...position(), lat: null }])],
    ['speedKmh is a boolean', (vehicle) => batch(vehicle, [{ ...position(), speedKmh: true }])],
    ['recordedAt is a number', (vehicle) => batch(vehicle, [{ ...position(), recordedAt: Date.now() }])],
    ['the body is an array', (vehicle) => [batch(vehicle, [position()])]],
  ])('refuses the whole batch with 400 when %s', async (_case, buildBody) => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.postPositions(vehicle.deviceToken, buildBody(vehicle));

    expect(response.status).toBe(400);
    expect(errorCode(response)).toBe('invalid_body');
    expect(response.body.error.message).toEqual(expect.any(String));
  });

  it('refuses a body that is not valid JSON with 400', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.postPositions(vehicle.deviceToken, undefined, { rawBody: '{"vehicleId": "x", "positions": [' });

    expect(response.status).toBe(400);
    expect(errorCode(response)).toBe('invalid_body');
  });

  it('refuses a batch with 501 positions with 400', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.postPositions(vehicle.deviceToken, batch(vehicle, track(501, { stepMs: 100 })));

    expect(response.status).toBe(400);
    expect(errorCode(response)).toBe('invalid_body');
  });

  it('refuses a body larger than 64 KiB with 413', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const body = batch(vehicle, track(700, { stepMs: 100 }));
    expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(64 * 1024);

    const response = await tracking.api.postPositions(vehicle.deviceToken, body);

    expect(response.status).toBe(413);
    expect(errorCode(response)).toBe('payload_too_large');
  });

  it('refuses a body that is not JSON with 415', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.postPositions(vehicle.deviceToken, undefined, {
      rawBody: 'vehicleId=x',
      contentType: 'text/plain',
    });

    expect(response.status).toBe(415);
    expect(errorCode(response)).toBe('unsupported_media_type');
  });
});

describe('POST /v1/positions: device authentication', () => {
  it('answers 401 without a token', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.postPositions(undefined, batch(vehicle, [position()]));

    expect(response.status).toBe(401);
    expect(errorCode(response)).toBe('unauthorized');
  });

  it('answers 401 with an unknown token', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.postPositions('not-a-registered-token', batch(vehicle, [position()]));

    expect(response.status).toBe(401);
    expect(errorCode(response)).toBe('unauthorized');
  });

  it('answers 401 when the Authorization header is not a bearer token', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const response = await tracking.api.postPositions(undefined, batch(vehicle, [position()]), {
      authorization: `Basic ${Buffer.from(`${vehicle.vehicleId}:${vehicle.deviceToken}`).toString('base64')}`,
    });

    expect(response.status).toBe(401);
    expect(errorCode(response)).toBe('unauthorized');
  });

  it('answers 403 when the token belongs to another vehicle', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const other = tracking.takeVehicle('alpha');

    const response = await tracking.api.postPositions(other.deviceToken, batch(vehicle, [position()]));

    expect(response.status).toBe(403);
    expect(errorCode(response)).toBe('vehicle_forbidden');
  });

  it('checks the token before the size and the format of the body', async () => {
    const vehicle = tracking.takeVehicle('alpha');

    const oversized = await tracking.api.postPositions(undefined, batch(vehicle, track(700, { stepMs: 100 })));
    const malformed = await tracking.api.postPositions(undefined, { positions: 'none' });

    expect(oversized.status).toBe(401);
    expect(malformed.status).toBe(401);
  });

  it('answers 400, not 403, to a malformed body sent with the token of another vehicle', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const other = tracking.takeVehicle('alpha');

    const response = await tracking.api.postPositions(other.deviceToken, { vehicleId: vehicle.vehicleId, positions: [] });

    expect(response.status).toBe(400);
    expect(errorCode(response)).toBe('invalid_body');
  });
});

describe('POST /v1/positions: idempotency', () => {
  it('counts a resent batch as duplicates and keeps a single copy in the history', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const positions = track(5);
    const body = batch(vehicle, positions);

    const original = await tracking.api.postPositions(vehicle.deviceToken, body);
    const resent = await tracking.api.postPositions(vehicle.deviceToken, body);

    expect(original.status).toBe(202);
    expect(original.body).toEqual({ accepted: 5, duplicates: 0, rejected: [] });
    expect(resent.status).toBe(202);
    expect(resent.body).toEqual({ accepted: 0, duplicates: 5, rejected: [] });

    const token = tracking.tokenForFleets('alpha');
    const page = await eventually(async () => {
      const response = await tracking.api.history(token, vehicle.vehicleId, {
        from: iso(Date.now() - hour),
        to: iso(Date.now() + minute),
      });
      expect(response.status).toBe(200);
      expect(response.body.items).toHaveLength(5);
      return response.body;
    });
    expect(page.items.map((item) => item.recordedAt)).toEqual(positions.map((item) => item.recordedAt));
  });

  it('counts a repeated position inside the same batch as a duplicate', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const repeated = position();

    const response = await tracking.api.postPositions(vehicle.deviceToken, batch(vehicle, [repeated, { ...repeated }]));

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ accepted: 1, duplicates: 1, rejected: [] });
  });

  it('treats the same recordedAt written with and without milliseconds as the same position', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const instant = Math.floor((Date.now() - minute) / second) * second;

    const withMilliseconds = await tracking.api.postPositions(
      vehicle.deviceToken,
      batch(vehicle, [position({ recordedAt: iso(instant) })]),
    );
    const withoutMilliseconds = await tracking.api.postPositions(
      vehicle.deviceToken,
      batch(vehicle, [position({ recordedAt: iso(instant).replace('.000Z', 'Z') })]),
    );

    expect(withMilliseconds.status).toBe(202);
    expect(withMilliseconds.body).toEqual({ accepted: 1, duplicates: 0, rejected: [] });
    expect(withoutMilliseconds.status).toBe(202);
    expect(withoutMilliseconds.body).toEqual({ accepted: 0, duplicates: 1, rejected: [] });
  });

  it('does not count a rejected position as a duplicate when it is resent', async () => {
    const vehicle = tracking.takeVehicle('alpha');
    const body = batch(vehicle, [position({ lat: 95 })]);

    const original = await tracking.api.postPositions(vehicle.deviceToken, body);
    const resent = await tracking.api.postPositions(vehicle.deviceToken, body);

    expect(original.status).toBe(202);
    expect(original.body).toEqual({ accepted: 0, duplicates: 0, rejected: [{ index: 0, reason: 'lat_out_of_range' }] });
    expect(resent.status).toBe(202);
    expect(resent.body).toEqual({ accepted: 0, duplicates: 0, rejected: [{ index: 0, reason: 'lat_out_of_range' }] });
  });
});
