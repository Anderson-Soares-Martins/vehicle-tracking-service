import type { IncomingPosition } from './contract.js';

export const second = 1_000;
export const minute = 60 * second;
export const hour = 60 * minute;

export function iso(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

export function position(overrides: Partial<IncomingPosition> = {}): IncomingPosition {
  return {
    lat: -27.5954,
    lng: -48.548,
    speedKmh: 42.5,
    heading: 180,
    recordedAt: iso(Date.now() - second),
    ...overrides,
  };
}

export function positionAt(epochMs: number, overrides: Partial<IncomingPosition> = {}): IncomingPosition {
  return position({ ...overrides, recordedAt: iso(epochMs) });
}

export function track(count: number, options: { endAt?: number; stepMs?: number } = {}): IncomingPosition[] {
  const stepMs = options.stepMs ?? 5 * second;
  const endAt = options.endAt ?? Date.now() - second;
  return Array.from({ length: count }, (_, index) => {
    const recordedAt = endAt - (count - 1 - index) * stepMs;
    return position({
      lat: -27.5954 + index * 0.0001,
      lng: -48.548 + index * 0.0001,
      speedKmh: 30 + (index % 20),
      heading: (index * 7) % 360,
      recordedAt: iso(recordedAt),
    });
  });
}

export function nth<T>(items: readonly T[], index: number): T {
  const item = items.at(index);
  if (item === undefined) {
    throw new Error(`there is no item at index ${String(index)} of ${String(items.length)}`);
  }
  return item;
}

export function shuffled<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    const current = copy[index] as T;
    copy[index] = copy[other] as T;
    copy[other] = current;
  }
  return copy;
}

export function withOffset(epochMs: number, offset: string): string {
  const shift = offset.startsWith('-') ? -1 : 1;
  const [hours = '0', minutes = '0'] = offset.slice(1).split(':');
  const local = new Date(epochMs + shift * (Number(hours) * hour + Number(minutes) * minute));
  return `${local.toISOString().slice(0, 23)}${offset}`;
}
