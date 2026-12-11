export interface OutboxTransport {
  readonly bufferedAmount: number;
  send(data: string, onWritten: () => void): void;
  close(code: number, reason: string): void;
}

export interface OutboxLimits {
  softLimitBytes: number;
  hardLimitBytes: number;
  slowClientTimeoutMs: number;
}

export const outboxMessageTypes = ['snapshot', 'position', 'vehicle_offline', 'vehicle_online', 'unsubscribed', 'error'] as const;
export type OutboxMessageType = (typeof outboxMessageTypes)[number];

export const outboxDropReasons = ['superseded', 'unsubscribed', 'slow_client', 'connection_closed'] as const;
export type OutboxDropReason = (typeof outboxDropReasons)[number];

export interface OutboxMessage {
  type: OutboxMessageType;
  data: string;
}

export interface OutboxObserver {
  sent(type: OutboxMessageType, bytes: number): void;
  dropped(reason: OutboxDropReason, count: number): void;
}

interface QueuedMessage {
  message: OutboxMessage;
  bytes: number;
  fleetId: string | undefined;
}

export const slowClientCloseCode = 1013;

export class Outbox {
  private readonly queued = new Map<string, QueuedMessage>();
  private queuedBytes = 0;
  private controlSequence = 0;
  private slowClientTimer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    private readonly transport: OutboxTransport,
    private readonly limits: OutboxLimits,
    private readonly observer: OutboxObserver,
  ) {}

  get backlogBytes(): number {
    return this.transport.bufferedAmount + this.queuedBytes;
  }

  get queuedMessages(): number {
    return this.queued.size;
  }

  pushControl(message: OutboxMessage, fleetId?: string): void {
    this.controlSequence += 1;
    this.push(`control:${String(this.controlSequence)}`, message, fleetId);
  }

  pushLatest(key: string, message: OutboxMessage, fleetId: string): void {
    this.push(key, message, fleetId);
  }

  dropFleet(fleetId: string): void {
    let dropped = 0;
    for (const [key, queued] of this.queued) {
      if (queued.fleetId === fleetId) {
        this.queued.delete(key);
        this.queuedBytes -= queued.bytes;
        dropped += 1;
      }
    }
    this.reportDropped('unsubscribed', dropped);
  }

  dispose(): void {
    this.close('connection_closed');
  }

  private close(reason: OutboxDropReason): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    clearTimeout(this.slowClientTimer);
    this.reportDropped(reason, this.queued.size);
    this.queued.clear();
    this.queuedBytes = 0;
  }

  private push(key: string, message: OutboxMessage, fleetId: string | undefined): void {
    if (this.closed) {
      this.reportDropped('connection_closed', 1);
      return;
    }
    if (this.queued.size === 0 && this.transport.bufferedAmount < this.limits.softLimitBytes) {
      this.send(message, Buffer.byteLength(message.data));
      return;
    }
    const previous = this.queued.get(key);
    if (previous !== undefined) {
      this.queued.delete(key);
      this.queuedBytes -= previous.bytes;
      this.reportDropped('superseded', 1);
    }
    const bytes = Buffer.byteLength(message.data);
    this.queued.set(key, { message, bytes, fleetId });
    this.queuedBytes += bytes;
    this.watchHardLimit();
  }

  private send(message: OutboxMessage, bytes: number): void {
    this.transport.send(message.data, () => {
      this.flush();
    });
    this.observer.sent(message.type, bytes);
    this.watchHardLimit();
  }

  private flush(): void {
    while (!this.closed && this.transport.bufferedAmount < this.limits.softLimitBytes) {
      const next = this.queued.entries().next();
      if (next.done === true) {
        break;
      }
      const [key, queued] = next.value;
      this.queued.delete(key);
      this.queuedBytes -= queued.bytes;
      this.send(queued.message, queued.bytes);
    }
    this.watchHardLimit();
  }

  private reportDropped(reason: OutboxDropReason, count: number): void {
    if (count > 0) {
      this.observer.dropped(reason, count);
    }
  }

  private watchHardLimit(): void {
    if (this.closed) {
      return;
    }
    if (this.backlogBytes <= this.limits.hardLimitBytes) {
      clearTimeout(this.slowClientTimer);
      this.slowClientTimer = undefined;
      return;
    }
    this.slowClientTimer ??= setTimeout(() => {
      this.slowClientTimer = undefined;
      if (!this.closed && this.backlogBytes > this.limits.hardLimitBytes) {
        this.close('slow_client');
        this.transport.close(slowClientCloseCode, 'client too slow');
      }
    }, this.limits.slowClientTimeoutMs);
  }
}
