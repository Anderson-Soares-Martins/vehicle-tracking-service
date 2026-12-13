import { describe, expect, it } from 'vitest';
import { crossingTime, drainFinished, valueAt, windowRates } from './drain-analysis.mjs';

const progress = [
  { atMs: 0, value: 0 },
  { atMs: 1_000, value: 0 },
  { atMs: 2_000, value: 100 },
  { atMs: 12_000, value: 900 },
  { atMs: 13_000, value: 1_000 },
];

describe('crossingTime', () => {
  it('interpolates the moment a growing series reaches a value', () => {
    expect(crossingTime(progress, 50)).toBe(1_500);
    expect(crossingTime(progress, 500)).toBe(7_000);
    expect(crossingTime(progress, 1_000)).toBe(13_000);
  });

  it('returns null when the series never reaches the value', () => {
    expect(crossingTime(progress, 1_001)).toBeNull();
  });
});

describe('valueAt', () => {
  it('interpolates between samples and refuses moments outside them', () => {
    const cpu = [
      { atMs: 0, value: 10 },
      { atMs: 4_000, value: 14 },
    ];

    expect(valueAt(cpu, 1_000)).toBe(11);
    expect(valueAt(cpu, 4_000)).toBe(14);
    expect(valueAt(cpu, 4_001)).toBeNull();
    expect(valueAt(cpu, -1)).toBeNull();
  });
});

describe('windowRates', () => {
  it('measures rows per second and cpu per thousand rows between 10% and 90% of the total', () => {
    const cpu = [
      { atMs: 0, value: 0 },
      { atMs: 13_000, value: 13 },
    ];

    const result = windowRates({ progress, total: 1_000, from: 0.1, to: 0.9, cpu: { postgres: cpu } });

    expect(result.fromMs).toBe(2_000);
    expect(result.toMs).toBe(12_000);
    expect(result.rows).toBe(800);
    expect(result.rowsPerSecond).toBe(80);
    expect(result.cpuSeconds.postgres).toBe(10);
    expect(result.cpuMsPerThousandRows.postgres).toBe(12_500);
  });

  it('leaves the cpu of a series without samples in the window as null', () => {
    const result = windowRates({ progress, total: 1_000, from: 0.1, to: 0.9, cpu: { worker: [{ atMs: 5_000, value: 1 }] } });

    expect(result.cpuSeconds.worker).toBeNull();
    expect(result.cpuMsPerThousandRows.worker).toBeNull();
  });
});

describe('drainFinished', () => {
  const settled = { positions: 1_000, pending: 0, lag: 0 };

  it('finishes when the worker counted every position and the stream is settled', () => {
    expect(drainFinished({ ...settled, killed: false, rowsWritten: 1_000, rowsInTable: null })).toBe(true);
  });

  it('keeps waiting while messages are pending or unread', () => {
    expect(drainFinished({ ...settled, pending: 3, killed: false, rowsWritten: 1_000, rowsInTable: null })).toBe(false);
    expect(drainFinished({ ...settled, lag: 3, killed: false, rowsWritten: 1_000, rowsInTable: null })).toBe(false);
  });

  it('keeps waiting while the worker counted fewer rows than positions', () => {
    expect(drainFinished({ ...settled, killed: false, rowsWritten: 999, rowsInTable: 1_000 })).toBe(false);
  });

  it('after a kill trusts the table, because rows written before the kill can be counted twice or never', () => {
    expect(drainFinished({ ...settled, killed: true, rowsWritten: 980, rowsInTable: 1_000 })).toBe(true);
    expect(drainFinished({ ...settled, killed: true, rowsWritten: 1_020, rowsInTable: 999 })).toBe(false);
    expect(drainFinished({ ...settled, killed: true, rowsWritten: 1_000, rowsInTable: null })).toBe(false);
  });
});
