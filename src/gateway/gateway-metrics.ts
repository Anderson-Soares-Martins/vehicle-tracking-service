import { Inject, Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram, type Registry } from 'prom-client';
import { CONFIG, type GatewayConfig } from '../config/config.js';
import { MetricsRegistry } from '../infra/metrics.js';
import { type OutboxDropReason, outboxDropReasons, type OutboxMessageType, outboxMessageTypes, type OutboxObserver } from './outbox.js';

export const endToEndLatencyBucketsSeconds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 300];

interface TransportNaming {
  prefix: 'ws' | 'sse';
  name: string;
  framing: string;
}

export class ConnectionMetrics implements OutboxObserver {
  private readonly connections: Gauge;
  private readonly messagesSent: Counter<'type'>;
  private readonly messagesDropped: Counter<'reason'>;
  private readonly bytesSent: Counter;

  constructor(registry: Registry, naming: TransportNaming) {
    const registers = [registry];
    this.connections = new Gauge({
      name: `tracking_${naming.prefix}_connections_active`,
      help: `${naming.name} connections open on this gateway.`,
      registers,
    });
    this.messagesSent = new Counter({
      name: `tracking_${naming.prefix}_messages_sent_total`,
      help: `Messages handed to ${naming.name} clients, by message type.`,
      labelNames: ['type'],
      registers,
    });
    this.messagesDropped = new Counter({
      name: `tracking_${naming.prefix}_messages_dropped_total`,
      help: `Messages discarded before reaching a ${naming.name} client, by reason.`,
      labelNames: ['reason'],
      registers,
    });
    this.bytesSent = new Counter({
      name: `tracking_${naming.prefix}_bytes_sent_total`,
      help: `Payload bytes of the messages handed to ${naming.name} clients, without ${naming.framing}.`,
      registers,
    });
    for (const type of outboxMessageTypes) {
      this.messagesSent.inc({ type }, 0);
    }
    for (const reason of outboxDropReasons) {
      this.messagesDropped.inc({ reason }, 0);
    }
  }

  connectionOpened(): void {
    this.connections.inc();
  }

  connectionClosed(): void {
    this.connections.dec();
  }

  sent(type: OutboxMessageType, bytes: number): void {
    this.messagesSent.inc({ type });
    this.bytesSent.inc(bytes);
  }

  dropped(reason: OutboxDropReason, count: number): void {
    this.messagesDropped.inc({ reason }, count);
  }
}

@Injectable()
export class GatewayMetrics {
  readonly webSocket: ConnectionMetrics;
  readonly serverSentEvents: ConnectionMetrics | undefined;
  private readonly endToEndLatency: Histogram;

  constructor(metrics: MetricsRegistry, @Inject(CONFIG) config: GatewayConfig) {
    this.webSocket = new ConnectionMetrics(metrics.registry, { prefix: 'ws', name: 'WebSocket', framing: 'frame headers' });
    this.serverSentEvents = config.SSE_ENABLED
      ? new ConnectionMetrics(metrics.registry, { prefix: 'sse', name: 'SSE', framing: 'the data: framing' })
      : undefined;
    this.endToEndLatency = new Histogram({
      name: 'tracking_e2e_latency_seconds',
      help: 'Time from recordedAt on the device to the gateway fanning the position out to its clients; device clock included.',
      buckets: endToEndLatencyBucketsSeconds,
      registers: [metrics.registry],
    });
  }

  positionFannedOut(recordedAtMs: number, nowMs = Date.now()): void {
    this.endToEndLatency.observe(Math.max(0, nowMs - recordedAtMs) / 1_000);
  }
}
