export interface IncomingPosition {
  lat: number;
  lng: number;
  speedKmh: number;
  heading: number;
  recordedAt: string;
}

export const rejectionReasons = [
  'lat_out_of_range',
  'lng_out_of_range',
  'speed_out_of_range',
  'heading_out_of_range',
  'recorded_at_invalid',
  'recorded_at_in_future',
  'recorded_at_too_old',
] as const;
export type RejectionReason = (typeof rejectionReasons)[number];

export interface PositionLimits {
  maxFutureSkewMs: number;
  maxAgeMs: number;
}

export type PositionCheck = { valid: true; recordedAtMs: number } | { valid: false; reason: RejectionReason };

const utcTimestampPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

export function parseUtcTimestamp(value: string): number | undefined {
  const match = utcTimestampPattern.exec(value);
  if (match === null) {
    return undefined;
  }
  const [year, month, day, hours, minutes, seconds] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const milliseconds = Number((match[7] ?? '').padEnd(3, '0').slice(0, 3));
  const timestamp = Date.UTC(year, month - 1, day, hours, minutes, seconds, milliseconds);
  const date = new Date(timestamp);
  const sameCalendarInstant =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hours &&
    date.getUTCMinutes() === minutes &&
    date.getUTCSeconds() === seconds;
  return sameCalendarInstant ? timestamp : undefined;
}

function within(value: number, min: number, max: number): boolean {
  return value >= min && value <= max;
}

export function checkPosition(position: IncomingPosition, nowMs: number, limits: PositionLimits): PositionCheck {
  if (!within(position.lat, -90, 90)) {
    return { valid: false, reason: 'lat_out_of_range' };
  }
  if (!within(position.lng, -180, 180)) {
    return { valid: false, reason: 'lng_out_of_range' };
  }
  if (!within(position.speedKmh, 0, 300)) {
    return { valid: false, reason: 'speed_out_of_range' };
  }
  if (!within(position.heading, 0, 359)) {
    return { valid: false, reason: 'heading_out_of_range' };
  }
  const recordedAtMs = parseUtcTimestamp(position.recordedAt);
  if (recordedAtMs === undefined) {
    return { valid: false, reason: 'recorded_at_invalid' };
  }
  if (recordedAtMs > nowMs + limits.maxFutureSkewMs) {
    return { valid: false, reason: 'recorded_at_in_future' };
  }
  if (recordedAtMs < nowMs - limits.maxAgeMs) {
    return { valid: false, reason: 'recorded_at_too_old' };
  }
  return { valid: true, recordedAtMs };
}
