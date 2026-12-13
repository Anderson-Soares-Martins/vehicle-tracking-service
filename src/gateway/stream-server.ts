import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { type BeforeApplicationShutdown, Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { type RawData, WebSocket, WebSocketServer } from 'ws';
import { type Attendant, AttendantTokenVerifier } from '../auth/attendant-token.js';
import { CONFIG, type GatewayConfig } from '../config/config.js';
import { LOGGER, type Logger } from '../infra/logger.js';
import { RedisConnections } from '../infra/redis.js';
import { VehicleStateReader } from '../infra/vehicle-state-reader.js';
import { ClientSession } from './client-session.js';
import { FleetHub } from './fleet-hub.js';
import { GatewayMetrics } from './gateway-metrics.js';
import { Outbox } from './outbox.js';

export const streamPath = '/v1/stream';
const maxClientMessageBytes = 4_096;
const goingAwayCode = 1001;
const shutdownGraceMs = 1_000;

function rawDataToText(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  return Buffer.from(data as ArrayBuffer).toString('utf8');
}

function refuseUpgrade(socket: Duplex, status: 401 | 404, code: string, message: string): void {
  const body = JSON.stringify({ error: { code, message } });
  const reason = status === 401 ? 'Unauthorized' : 'Not Found';
  socket.end(
    `HTTP/1.1 ${String(status)} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\nConnection: close\r\n\r\n${body}`,
  );
}

@Injectable()
export class StreamServer implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly webSockets = new WebSocketServer({ noServer: true, maxPayload: maxClientMessageBytes });
  private readonly sessions = new Map<WebSocket, ClientSession>();
  private readonly verifier: AttendantTokenVerifier;
  private readonly states: VehicleStateReader;
  private heartbeat: NodeJS.Timeout | undefined;
  private shuttingDown = false;

  constructor(
    @Inject(CONFIG) private readonly config: GatewayConfig,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly adapterHost: HttpAdapterHost,
    private readonly hub: FleetHub,
    private readonly metrics: GatewayMetrics,
    redis: RedisConnections,
  ) {
    this.verifier = new AttendantTokenVerifier(config.ATTENDANT_JWT_SECRET);
    this.states = new VehicleStateReader(redis.commands);
  }

  onApplicationBootstrap(): void {
    const server = this.adapterHost.httpAdapter.getHttpServer() as Server;
    server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.upgrade(request, socket, head);
    });
    this.heartbeat = setInterval(() => {
      this.beat();
    }, this.config.WS_HEARTBEAT_INTERVAL_MS);
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.shuttingDown = true;
    clearInterval(this.heartbeat);
    for (const socket of this.sessions.keys()) {
      socket.close(goingAwayCode, 'gateway shutting down');
    }
    if (this.sessions.size > 0) {
      await sleep(shutdownGraceMs);
    }
    for (const socket of this.sessions.keys()) {
      socket.terminate();
    }
    this.webSockets.close();
  }

  private async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => undefined);
    const url = new URL(request.url ?? '/', 'http://gateway');
    if (url.pathname !== streamPath || this.shuttingDown) {
      refuseUpgrade(socket, 404, 'not_found', 'Rota não encontrada.');
      return;
    }
    const attendant = await this.verifier.verify(url.searchParams.get('access_token') ?? undefined);
    if (attendant === undefined) {
      refuseUpgrade(socket, 401, 'unauthorized', 'Credencial ausente ou inválida.');
      return;
    }
    this.webSockets.handleUpgrade(request, socket, head, (webSocket) => {
      this.accept(webSocket, attendant);
    });
  }

  private accept(socket: WebSocket, attendant: Attendant): void {
    const outbox = new Outbox(
      {
        get bufferedAmount() {
          return socket.bufferedAmount;
        },
        send: (data, onWritten) => {
          socket.send(data, () => {
            onWritten();
          });
        },
        close: (code, reason) => {
          socket.close(code, reason);
        },
      },
      {
        softLimitBytes: this.config.WS_BACKPRESSURE_SOFT_LIMIT_BYTES,
        hardLimitBytes: this.config.WS_BACKPRESSURE_HARD_LIMIT_BYTES,
        slowClientTimeoutMs: this.config.WS_SLOW_CLIENT_TIMEOUT_MS,
      },
      this.metrics.webSocket,
    );
    const session = new ClientSession(attendant, this.hub, this.states, outbox, this.logger);
    this.sessions.set(socket, session);
    this.metrics.webSocket.connectionOpened();
    this.hub.register(session);
    socket.on('message', (data, isBinary) => {
      session.receive(isBinary ? '' : rawDataToText(data));
    });
    socket.on('pong', () => {
      session.alive = true;
    });
    socket.on('error', (error) => {
      this.logger.debug({ err: error.message }, 'websocket error');
    });
    socket.on('close', () => {
      session.close();
      this.sessions.delete(socket);
      this.metrics.webSocket.connectionClosed();
    });
  }

  private beat(): void {
    for (const [socket, session] of this.sessions) {
      if (!session.alive) {
        socket.terminate();
        continue;
      }
      session.alive = false;
      socket.ping();
    }
  }
}
