import { describe, expect, it } from 'vitest';
import { unconfirmedPerGroup } from './queue-monitor.js';

function group(name: string, pending: number, lag: number | null): unknown[] {
  return ['name', name, 'consumers', 1, 'pending', pending, 'last-delivered-id', '1-0', 'entries-read', 2, 'lag', lag];
}

describe('unconfirmedPerGroup', () => {
  it('adds the entries delivered but not confirmed to the entries not delivered yet', () => {
    const reply = [group('history', 2, 4), group('realtime', 0, 0)];

    expect(unconfirmedPerGroup(reply, 6)).toEqual(
      new Map([
        ['history', 6],
        ['realtime', 0],
      ]),
    );
  });

  it('falls back to the stream length when Redis cannot tell the lag', () => {
    const reply = [group('history', 3, null), group('realtime', 0, 0)];

    expect(unconfirmedPerGroup(reply, 40).get('history')).toBe(40);
  });

  it('uses the stream length for a group that does not exist yet and ignores groups it does not know', () => {
    const reply = [group('realtime', 0, 1), group('someone-else', 9, 9)];

    expect(unconfirmedPerGroup(reply, 5)).toEqual(
      new Map([
        ['history', 5],
        ['realtime', 1],
      ]),
    );
  });
});
