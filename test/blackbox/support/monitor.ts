import WebSocket from 'ws';
import type { MessageOfType, PositionMessage, ServerMessage, ServerMessageType } from './contract.js';

export class UpgradeRejectedError extends Error {
  constructor(readonly status: number) {
    super(`the WebSocket upgrade was rejected with HTTP ${String(status)}`);
  }
}

export interface CloseEvent {
  code: number;
  reason: string;
}

export interface WaitOptions {
  after?: number;
  timeoutMs?: number;
}

interface Waiter {
  matches(message: ServerMessage): boolean;
  resolve(message: ServerMessage): void;
}

export function rawDataToText(data: WebSocket.RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString('utf8');
  }
  return data.toString('utf8');
}

function streamUrlWithToken(streamUrl: string, token: string | undefined): string {
  return token === undefined ? streamUrl : `${streamUrl}?access_token=${encodeURIComponent(token)}`;
}

export function upgradeStatus(streamUrl: string, token: string | undefined): Promise<number> {
  return new Promise((resolveStatus, reject) => {
    const socket = new WebSocket(streamUrlWithToken(streamUrl, token));
    socket.once('unexpected-response', (_request, response) => {
      resolveStatus(response.statusCode ?? 0);
      response.resume();
      socket.terminate();
    });
    socket.once('open', () => {
      resolveStatus(101);
      socket.terminate();
    });
    socket.once('error', (error) => {
      reject(error);
    });
  });
}

export class Monitor {
  readonly messages: ServerMessage[] = [];
  readonly closed: Promise<CloseEvent>;
  private readonly waiters = new Set<Waiter>();
  private pings = 0;
  private readonly pingWaiters = new Set<() => void>();

  private constructor(private readonly socket: WebSocket) {
    this.closed = new Promise((resolveClose) => {
      socket.once('close', (code, reason) => {
        resolveClose({ code, reason: reason.toString() });
      });
    });
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        return;
      }
      const message = JSON.parse(rawDataToText(data)) as ServerMessage;
      this.messages.push(message);
      for (const waiter of this.waiters) {
        if (waiter.matches(message)) {
          this.waiters.delete(waiter);
          waiter.resolve(message);
        }
      }
    });
    socket.on('ping', () => {
      this.pings += 1;
      for (const notify of this.pingWaiters) {
        notify();
      }
      this.pingWaiters.clear();
    });
  }

  static connect(streamUrl: string, token: string | undefined, options: { autoPong?: boolean } = {}): Promise<Monitor> {
    return new Promise((resolveMonitor, reject) => {
      const socket = new WebSocket(streamUrlWithToken(streamUrl, token), { autoPong: options.autoPong ?? true });
      const monitor = new Monitor(socket);
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        socket.terminate();
        reject(new UpgradeRejectedError(response.statusCode ?? 0));
      });
      socket.once('open', () => {
        resolveMonitor(monitor);
      });
      socket.once('error', (error) => {
        reject(error);
      });
    });
  }

  get isOpen(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  get pingCount(): number {
    return this.pings;
  }

  mark(): number {
    return this.messages.length;
  }

  send(message: unknown): void {
    this.socket.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  subscribe(fleetIds: string[]): void {
    this.send({ type: 'subscribe', fleetIds });
  }

  unsubscribe(fleetIds: string[]): void {
    this.send({ type: 'unsubscribe', fleetIds });
  }

  received<K extends ServerMessageType>(type: K, after = 0): MessageOfType<K>[] {
    return this.messages.slice(after).filter((message): message is MessageOfType<K> => message.type === type);
  }

  positionsOf(vehicleId: string, after = 0): PositionMessage[] {
    return this.received('position', after).filter((message) => message.vehicleId === vehicleId);
  }

  waitFor<K extends ServerMessageType>(
    type: K,
    predicate: (message: MessageOfType<K>) => boolean = () => true,
    options: WaitOptions = {},
  ): Promise<MessageOfType<K>> {
    const timeoutMs = options.timeoutMs ?? 5_000;
    const matches = (message: ServerMessage): message is MessageOfType<K> =>
      message.type === type && predicate(message as MessageOfType<K>);
    const existing = this.messages.slice(options.after ?? 0).find(matches);
    if (existing !== undefined) {
      return Promise.resolve(existing);
    }
    return new Promise((resolveMessage, reject) => {
      const waiter: Waiter = {
        matches,
        resolve: (message) => {
          clearTimeout(timer);
          resolveMessage(message as MessageOfType<K>);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        const seen = this.messages.map((message) => message.type).join(', ') || 'nothing';
        reject(new Error(`no matching ${type} message within ${String(timeoutMs)} ms (received so far: ${seen})`));
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }

  waitForPing(timeoutMs = 5_000): Promise<void> {
    if (this.pings > 0) {
      return Promise.resolve();
    }
    return new Promise((resolvePing, reject) => {
      const timer = setTimeout(() => {
        this.pingWaiters.delete(notify);
        reject(new Error(`no ping within ${String(timeoutMs)} ms`));
      }, timeoutMs);
      const notify = (): void => {
        clearTimeout(timer);
        resolvePing();
      };
      this.pingWaiters.add(notify);
    });
  }

  async waitForClose(timeoutMs = 5_000): Promise<CloseEvent> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`the connection was still open after ${String(timeoutMs)} ms`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([this.closed, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) {
      return;
    }
    this.socket.terminate();
    await this.closed;
  }
}
