import WebSocket from 'ws';
import type { ServerMessage } from './contract.js';
import { MessageCollector } from './message-collector.js';

export type { WaitOptions } from './message-collector.js';

export class UpgradeRejectedError extends Error {
  constructor(readonly status: number) {
    super(`the WebSocket upgrade was rejected with HTTP ${String(status)}`);
  }
}

export interface CloseEvent {
  code: number;
  reason: string;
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

export class Monitor extends MessageCollector {
  readonly closed: Promise<CloseEvent>;
  private pings = 0;
  private readonly pingWaiters = new Set<() => void>();

  private constructor(private readonly socket: WebSocket) {
    super();
    this.closed = new Promise((resolveClose) => {
      socket.once('close', (code, reason) => {
        resolveClose({ code, reason: reason.toString() });
      });
    });
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        return;
      }
      this.record(JSON.parse(rawDataToText(data)) as ServerMessage);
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

  send(message: unknown): void {
    this.socket.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  subscribe(fleetIds: string[]): void {
    this.send({ type: 'subscribe', fleetIds });
  }

  unsubscribe(fleetIds: string[]): void {
    this.send({ type: 'unsubscribe', fleetIds });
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
