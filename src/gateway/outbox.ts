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

interface QueuedMessage {
  data: string;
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
  ) {}

  get backlogBytes(): number {
    return this.transport.bufferedAmount + this.queuedBytes;
  }

  get queuedMessages(): number {
    return this.queued.size;
  }

  pushControl(data: string, fleetId?: string): void {
    this.controlSequence += 1;
    this.push(`control:${String(this.controlSequence)}`, data, fleetId);
  }

  pushLatest(key: string, data: string, fleetId: string): void {
    this.push(key, data, fleetId);
  }

  dropFleet(fleetId: string): void {
    for (const [key, message] of this.queued) {
      if (message.fleetId === fleetId) {
        this.queued.delete(key);
        this.queuedBytes -= message.bytes;
      }
    }
  }

  dispose(): void {
    this.closed = true;
    clearTimeout(this.slowClientTimer);
    this.queued.clear();
    this.queuedBytes = 0;
  }

  private push(key: string, data: string, fleetId: string | undefined): void {
    if (this.closed) {
      return;
    }
    if (this.queued.size === 0 && this.transport.bufferedAmount < this.limits.softLimitBytes) {
      this.send(data);
      return;
    }
    const previous = this.queued.get(key);
    if (previous !== undefined) {
      this.queued.delete(key);
      this.queuedBytes -= previous.bytes;
    }
    const bytes = Buffer.byteLength(data);
    this.queued.set(key, { data, bytes, fleetId });
    this.queuedBytes += bytes;
    this.watchHardLimit();
  }

  private send(data: string): void {
    this.transport.send(data, () => {
      this.flush();
    });
    this.watchHardLimit();
  }

  private flush(): void {
    while (!this.closed && this.transport.bufferedAmount < this.limits.softLimitBytes) {
      const next = this.queued.entries().next();
      if (next.done === true) {
        break;
      }
      const [key, message] = next.value;
      this.queued.delete(key);
      this.queuedBytes -= message.bytes;
      this.send(message.data);
    }
    this.watchHardLimit();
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
        this.dispose();
        this.transport.close(slowClientCloseCode, 'client too slow');
      }
    }, this.limits.slowClientTimeoutMs);
  }
}
