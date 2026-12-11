import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Outbox,
  type OutboxDropReason,
  type OutboxLimits,
  type OutboxMessage,
  type OutboxMessageType,
  type OutboxObserver,
  type OutboxTransport,
  slowClientCloseCode,
} from './outbox.js';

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

class RecordingObserver implements OutboxObserver {
  readonly sentMessages: { type: OutboxMessageType; bytes: number }[] = [];
  readonly drops = new Map<OutboxDropReason, number>();

  sent(type: OutboxMessageType, bytes: number): void {
    this.sentMessages.push({ type, bytes });
  }

  dropped(reason: OutboxDropReason, count: number): void {
    this.drops.set(reason, (this.drops.get(reason) ?? 0) + count);
  }

  forget(): void {
    this.sentMessages.splice(0);
  }
}

const limits: OutboxLimits = { softLimitBytes: 100, hardLimitBytes: 300, slowClientTimeoutMs: 1_000 };

function positionOf(vehicleId: string, second: number): string {
  return JSON.stringify({ type: 'position', vehicleId, recordedAt: `2026-12-11T12:00:${String(second).padStart(2, '0')}.000Z` });
}

function position(vehicleId: string, second: number): OutboxMessage {
  return { type: 'position', data: positionOf(vehicleId, second) };
}

function control(data: string, type: OutboxMessageType = 'error'): OutboxMessage {
  return { type, data };
}

describe('Outbox', () => {
  let socket: FakeSocket;
  let observer: RecordingObserver;
  let outbox: Outbox;

  function occupy(bytes: number): void {
    outbox.pushControl(control('x'.repeat(bytes)));
    socket.forget();
    observer.forget();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    socket = new FakeSocket();
    observer = new RecordingObserver();
    outbox = new Outbox(socket, limits, observer);
  });

  afterEach(() => {
    outbox.dispose();
    vi.useRealTimers();
  });

  it('sends right away while the socket backlog is below the soft limit', () => {
    outbox.pushLatest('position:v1', position('v1', 1), 'fleet-a');
    outbox.pushControl(control('{"type":"unsubscribed","fleetIds":["fleet-b"]}', 'unsubscribed'));

    expect(socket.sent).toEqual([positionOf('v1', 1), '{"type":"unsubscribed","fleetIds":["fleet-b"]}']);
    expect(outbox.queuedMessages).toBe(0);
  });

  it('keeps only the newest position of each vehicle above the soft limit and sends it once the socket drains', () => {
    occupy(limits.softLimitBytes);
    outbox.pushLatest('position:v1', position('v1', 1), 'fleet-a');
    outbox.pushLatest('position:v2', position('v2', 1), 'fleet-a');
    outbox.pushLatest('position:v1', position('v1', 2), 'fleet-a');
    outbox.pushLatest('position:v1', position('v1', 3), 'fleet-a');

    expect(socket.sent).toEqual([]);
    expect(outbox.queuedMessages).toBe(2);

    socket.drain();

    expect(socket.sent).toEqual([positionOf('v2', 1), positionOf('v1', 3)]);
    expect(outbox.queuedMessages).toBe(0);
  });

  it('never merges control messages', () => {
    occupy(limits.softLimitBytes);
    outbox.pushControl(control('{"type":"error","code":"invalid_message"}'));
    outbox.pushControl(control('{"type":"error","code":"invalid_message"}'));

    socket.drain();

    expect(socket.sent).toHaveLength(2);
  });

  it('sends queued messages only while the backlog stays below the soft limit', () => {
    occupy(limits.softLimitBytes);
    for (let index = 0; index < 5; index += 1) {
      outbox.pushLatest(`position:v${String(index)}`, position(`v${String(index)}`, index), 'fleet-a');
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
    outbox.pushLatest('position:a1', position('a1', 1), 'fleet-a');
    outbox.pushLatest('position:b1', position('b1', 1), 'fleet-b');

    outbox.dropFleet('fleet-a');
    socket.drain();

    expect(socket.sent).toEqual([positionOf('b1', 1)]);
  });

  it('closes with 1013 when the backlog stays above the hard limit for longer than the timeout', () => {
    occupy(limits.hardLimitBytes + 1);
    outbox.pushLatest('position:v1', position('v1', 1), 'fleet-a');

    vi.advanceTimersByTime(limits.slowClientTimeoutMs - 1);
    expect(socket.closedWith).toBeUndefined();

    vi.advanceTimersByTime(1);
    expect(socket.closedWith?.code).toBe(slowClientCloseCode);
  });

  it('keeps the connection when the backlog falls below the hard limit before the timeout', () => {
    occupy(limits.hardLimitBytes + 1);
    outbox.pushLatest('position:v1', position('v1', 1), 'fleet-a');

    vi.advanceTimersByTime(limits.slowClientTimeoutMs / 2);
    socket.drain();
    vi.advanceTimersByTime(limits.slowClientTimeoutMs);

    expect(socket.closedWith).toBeUndefined();
    expect(socket.sent).toEqual([positionOf('v1', 1)]);
  });

  describe('observer', () => {
    it('reports each message handed to the socket with its type and its size in bytes', () => {
      outbox.pushLatest('position:v1', position('v1', 1), 'fleet-a');
      outbox.pushControl(control('{"message":"não"}', 'error'));

      expect(observer.sentMessages).toEqual([
        { type: 'position', bytes: Buffer.byteLength(positionOf('v1', 1)) },
        { type: 'error', bytes: 18 },
      ]);
    });

    it('reports a queued message only when it reaches the socket', () => {
      occupy(limits.softLimitBytes);
      outbox.pushLatest('position:v1', position('v1', 1), 'fleet-a');

      expect(observer.sentMessages).toEqual([]);

      socket.drain();

      expect(observer.sentMessages.map((message) => message.type)).toEqual(['position']);
    });

    it('reports a queued position replaced by a newer one of the same vehicle as superseded', () => {
      occupy(limits.softLimitBytes);
      outbox.pushLatest('position:v1', position('v1', 1), 'fleet-a');
      outbox.pushLatest('position:v1', position('v1', 2), 'fleet-a');
      outbox.pushLatest('position:v1', position('v1', 3), 'fleet-a');

      expect(observer.drops).toEqual(new Map([['superseded', 2]]));
    });

    it('reports the queued messages of an unsubscribed fleet as unsubscribed', () => {
      occupy(limits.softLimitBytes);
      outbox.pushLatest('position:a1', position('a1', 1), 'fleet-a');
      outbox.pushLatest('position:a2', position('a2', 1), 'fleet-a');
      outbox.pushLatest('position:b1', position('b1', 1), 'fleet-b');

      outbox.dropFleet('fleet-a');

      expect(observer.drops).toEqual(new Map([['unsubscribed', 2]]));
    });

    it('reports the backlog it discards when it closes a slow client as slow_client', () => {
      occupy(limits.hardLimitBytes + 1);
      outbox.pushLatest('position:v1', position('v1', 1), 'fleet-a');
      outbox.pushLatest('position:v2', position('v2', 1), 'fleet-a');

      vi.advanceTimersByTime(limits.slowClientTimeoutMs);

      expect(observer.drops).toEqual(new Map([['slow_client', 2]]));
    });

    it('reports what was queued or pushed after the connection closed as connection_closed', () => {
      occupy(limits.softLimitBytes);
      outbox.pushLatest('position:v1', position('v1', 1), 'fleet-a');
      outbox.pushLatest('position:v2', position('v2', 1), 'fleet-a');

      outbox.dispose();
      outbox.pushLatest('position:v3', position('v3', 1), 'fleet-a');

      expect(observer.drops).toEqual(new Map([['connection_closed', 3]]));
      expect(observer.sentMessages).toEqual([]);
    });
  });
});
