import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Outbox, type OutboxLimits, type OutboxTransport, slowClientCloseCode } from './outbox.js';

class FakeSocket implements OutboxTransport {
  bufferedAmount = 0;
  readonly sent: string[] = [];
  closedWith: { code: number; reason: string } | undefined;
  private readonly writeCallbacks: (() => void)[] = [];

  send(data: string, onWritten: () => void): void {
    this.sent.push(data);
    this.bufferedAmount += Buffer.byteLength(data);
    this.writeCallbacks.push(onWritten);
  }

  close(code: number, reason: string): void {
    this.closedWith = { code, reason };
  }

  drain(): void {
    this.bufferedAmount = 0;
    for (const callback of this.writeCallbacks.splice(0)) {
      callback();
    }
  }

  forget(): void {
    this.sent.splice(0);
  }
}

const limits: OutboxLimits = { softLimitBytes: 100, hardLimitBytes: 300, slowClientTimeoutMs: 1_000 };

function positionOf(vehicleId: string, second: number): string {
  return JSON.stringify({ type: 'position', vehicleId, recordedAt: `2026-12-11T12:00:${String(second).padStart(2, '0')}.000Z` });
}

describe('Outbox', () => {
  let socket: FakeSocket;
  let outbox: Outbox;

  function occupy(bytes: number): void {
    outbox.pushControl('x'.repeat(bytes));
    socket.forget();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    socket = new FakeSocket();
    outbox = new Outbox(socket, limits);
  });

  afterEach(() => {
    outbox.dispose();
    vi.useRealTimers();
  });

  it('sends right away while the socket backlog is below the soft limit', () => {
    outbox.pushLatest('position:v1', positionOf('v1', 1), 'fleet-a');
    outbox.pushControl('{"type":"unsubscribed","fleetIds":["fleet-b"]}');

    expect(socket.sent).toEqual([positionOf('v1', 1), '{"type":"unsubscribed","fleetIds":["fleet-b"]}']);
    expect(outbox.queuedMessages).toBe(0);
  });

  it('keeps only the newest position of each vehicle above the soft limit and sends it once the socket drains', () => {
    occupy(limits.softLimitBytes);
    outbox.pushLatest('position:v1', positionOf('v1', 1), 'fleet-a');
    outbox.pushLatest('position:v2', positionOf('v2', 1), 'fleet-a');
    outbox.pushLatest('position:v1', positionOf('v1', 2), 'fleet-a');
    outbox.pushLatest('position:v1', positionOf('v1', 3), 'fleet-a');

    expect(socket.sent).toEqual([]);
    expect(outbox.queuedMessages).toBe(2);

    socket.drain();

    expect(socket.sent).toEqual([positionOf('v2', 1), positionOf('v1', 3)]);
    expect(outbox.queuedMessages).toBe(0);
  });

  it('never merges control messages', () => {
    occupy(limits.softLimitBytes);
    outbox.pushControl('{"type":"error","code":"invalid_message"}');
    outbox.pushControl('{"type":"error","code":"invalid_message"}');

    socket.drain();

    expect(socket.sent).toHaveLength(2);
  });

  it('sends queued messages only while the backlog stays below the soft limit', () => {
    occupy(limits.softLimitBytes);
    for (let index = 0; index < 5; index += 1) {
      outbox.pushLatest(`position:v${String(index)}`, positionOf(`v${String(index)}`, index), 'fleet-a');
    }

    socket.drain();

    expect(socket.sent.length).toBeGreaterThan(0);
    expect(socket.sent.length).toBeLessThan(5);
    expect(outbox.queuedMessages).toBe(5 - socket.sent.length);

    while (outbox.queuedMessages > 0) {
      socket.drain();
    }
    expect(socket.sent).toHaveLength(5);
  });

  it('drops the queued messages of a fleet that was unsubscribed', () => {
    occupy(limits.softLimitBytes);
    outbox.pushLatest('position:a1', positionOf('a1', 1), 'fleet-a');
    outbox.pushLatest('position:b1', positionOf('b1', 1), 'fleet-b');

    outbox.dropFleet('fleet-a');
    socket.drain();

    expect(socket.sent).toEqual([positionOf('b1', 1)]);
  });

  it('closes with 1013 when the backlog stays above the hard limit for longer than the timeout', () => {
    occupy(limits.hardLimitBytes + 1);
    outbox.pushLatest('position:v1', positionOf('v1', 1), 'fleet-a');

    vi.advanceTimersByTime(limits.slowClientTimeoutMs - 1);
    expect(socket.closedWith).toBeUndefined();

    vi.advanceTimersByTime(1);
    expect(socket.closedWith?.code).toBe(slowClientCloseCode);
  });

  it('keeps the connection when the backlog falls below the hard limit before the timeout', () => {
    occupy(limits.hardLimitBytes + 1);
    outbox.pushLatest('position:v1', positionOf('v1', 1), 'fleet-a');

    vi.advanceTimersByTime(limits.slowClientTimeoutMs / 2);
    socket.drain();
    vi.advanceTimersByTime(limits.slowClientTimeoutMs);

    expect(socket.closedWith).toBeUndefined();
    expect(socket.sent).toEqual([positionOf('v1', 1)]);
  });
});
