import { type ClientRequest, type IncomingMessage, request } from 'node:http';
import type { ServerMessage } from './contract.js';
import { MessageCollector } from './message-collector.js';

export interface SseResponse {
  status: number;
  contentType: string | undefined;
  body: unknown;
}

export class SseRejectedError extends Error {
  constructor(readonly response: SseResponse) {
    super(`the SSE request was answered with HTTP ${String(response.status)}`);
  }
}

export function sseUrl(baseUrl: string, token: string | undefined, fleetIds: string | undefined): string {
  const url = new URL('/v1/stream/events', baseUrl);
  if (token !== undefined) {
    url.searchParams.set('access_token', token);
  }
  if (fleetIds !== undefined) {
    url.searchParams.set('fleetIds', fleetIds);
  }
  return url.toString();
}

function parseJsonOrText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function readBody(response: IncomingMessage): Promise<SseResponse> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => chunks.push(chunk));
    response.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolveBody({ status: response.statusCode ?? 0, contentType: response.headers['content-type'], body: parseJsonOrText(text) });
    });
  });
}

export class SseMonitor extends MessageCollector {
  readonly ended: Promise<void>;
  heartbeats = 0;
  private buffer = '';

  private constructor(
    private readonly clientRequest: ClientRequest,
    readonly response: IncomingMessage,
  ) {
    super();
    this.ended = new Promise((resolveEnd) => {
      response.once('close', () => {
        resolveEnd();
      });
    });
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => {
      this.consume(chunk);
    });
  }

  static open(url: string): Promise<{ monitor?: SseMonitor; rejected?: SseResponse }> {
    return new Promise((resolveOpen, reject) => {
      const clientRequest = request(url, { headers: { Accept: 'text/event-stream' } }, (response) => {
        if (response.statusCode !== 200) {
          void readBody(response).then((rejected) => {
            resolveOpen({ rejected });
          });
          return;
        }
        resolveOpen({ monitor: new SseMonitor(clientRequest, response) });
      });
      clientRequest.once('error', reject);
      clientRequest.end();
    });
  }

  static async connect(url: string): Promise<SseMonitor> {
    const { monitor, rejected } = await SseMonitor.open(url);
    if (monitor === undefined) {
      throw new SseRejectedError(rejected ?? { status: 0, contentType: undefined, body: undefined });
    }
    return monitor;
  }

  get contentType(): string | undefined {
    return this.response.headers['content-type'];
  }

  async waitForHeartbeats(count: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.heartbeats < count) {
      if (Date.now() > deadline) {
        throw new Error(`only ${String(this.heartbeats)} heartbeats within ${String(timeoutMs)} ms`);
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    }
  }

  async close(): Promise<void> {
    this.clientRequest.destroy();
    await this.ended;
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    let boundary = this.buffer.indexOf('\n\n');
    while (boundary >= 0) {
      const block = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trimStart())
        .join('\n');
      if (data.length > 0) {
        this.record(JSON.parse(data) as ServerMessage);
      } else if (block.startsWith(':')) {
        this.heartbeats += 1;
      }
      boundary = this.buffer.indexOf('\n\n');
    }
  }
}
