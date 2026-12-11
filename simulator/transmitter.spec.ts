import { describe, expect, it } from 'vitest';
import { createTransmitter, DeviceBuffer, maxBatchSize, type SimulatedPosition } from './transmitter.ts';

const intervalMs = 5_000;
const startMs = Date.parse('2026-12-11T12:00:00.000Z');

function positionAt(tick: number): SimulatedPosition {
  return { lat: -15.6, lng: -56.1, speedKmh: 30, heading: 90, recordedAt: new Date(startMs + tick * intervalMs).toISOString() };
}

function run(mode: Parameters<typeof createTransmitter>[0], ticks: number): SimulatedPosition[][] {
  const transmitter = createTransmitter(mode);
  return Array.from({ length: ticks }, (_, tick) => transmitter.next(positionAt(tick), startMs + tick * intervalMs));
}

describe('transmitters', () => {
  it('steady sends each position as it is taken', () => {
    expect(run({ mode: 'steady' }, 3)).toEqual([[positionAt(0)], [positionAt(1)], [positionAt(2)]]);
  });

  it('signal-loss keeps quiet while offline and then sends the whole buffer in one batch', () => {
    const batches = run({ mode: 'signal-loss', onlineMs: 2 * intervalMs, offlineMs: 3 * intervalMs, phaseMs: 0 }, 7);

    expect(batches).toEqual([
      [positionAt(0)],
      [positionAt(1)],
      [],
      [],
      [],
      [positionAt(2), positionAt(3), positionAt(4), positionAt(5)],
      [positionAt(6)],
    ]);
  });

  it('clock-skew moves recordedAt by the skew of the device clock', () => {
    const [[ahead]] = run({ mode: 'clock-skew', skewMs: 45_000 }, 1) as [[SimulatedPosition]];
    const [[behind]] = run({ mode: 'clock-skew', skewMs: -90_000 }, 1) as [[SimulatedPosition]];

    expect(ahead.recordedAt).toBe('2026-12-11T12:00:45.000Z');
    expect(behind.recordedAt).toBe('2026-12-11T11:58:30.000Z');
  });

  it('duplicates sends the previous position again with each new one, like a device that missed the answer', () => {
    expect(run({ mode: 'duplicates' }, 3)).toEqual([[positionAt(0)], [positionAt(0), positionAt(1)], [positionAt(1), positionAt(2)]]);
  });

  it('out-of-order holds a position and sends it after the next one', () => {
    expect(run({ mode: 'out-of-order' }, 4)).toEqual([[], [positionAt(1), positionAt(0)], [], [positionAt(3), positionAt(2)]]);
  });
});

describe('DeviceBuffer', () => {
  it('puts back what failed to send in front of the next positions', () => {
    const buffer = new DeviceBuffer();
    buffer.requeue([positionAt(0), positionAt(1)]);

    expect(buffer.take([positionAt(2)])).toEqual([positionAt(0), positionAt(1), positionAt(2)]);
    expect(buffer.take([positionAt(3)])).toEqual([positionAt(3)]);
  });

  it('keeps at most one batch of the newest positions and counts what it discarded', () => {
    const buffer = new DeviceBuffer();
    const many = Array.from({ length: maxBatchSize + 5 }, (_, tick) => positionAt(tick));
    buffer.requeue(many);

    const batch = buffer.take([]);

    expect(batch).toHaveLength(maxBatchSize);
    expect(batch[0]).toEqual(positionAt(5));
    expect(buffer.discarded).toBe(5);
  });
});
