import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram } from 'prom-client';
import { MetricsRegistry } from '../infra/metrics.js';
import { type OutboxDropReason, outboxDropReasons, type OutboxMessageType, outboxMessageTypes, type OutboxObserver } from './outbox.js';

export const endToEndLatencyBucketsSeconds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 300];

@Injectable()
export class GatewayMetrics implements OutboxObserver {
  private readonly connections: Gauge;
  private readonly messagesSent: Counter<'type'>;
  private readonly messagesDropped: Counter<'reason'>;
  private readonly bytesSent: Counter;
  private readonly endToEndLatency: Histogram;

  constructor(metrics: MetricsRegistry) {
    const registers = [metrics.registry];
    this.connections = new Gauge({
      name: 'tracking_ws_connections_active',
      help: 'WebSocket connections open on this gateway.',
      registers,
    });
    this.messagesSent = new Counter({
      name: 'tracking_ws_messages_sent_total',
      help: 'Messages handed to WebSocket clients, by message type.',
      labelNames: ['type'],
      registers,
    });
    this.messagesDropped = new Counter({
      name: 'tracking_ws_messages_dropped_total',
      help: 'Messages discarded before reaching a WebSocket client, by reason.',
      labelNames: ['reason'],
      registers,
    });
    this.bytesSent = new Counter({
      name: 'tracking_ws_bytes_sent_total',
      help: 'Payload bytes of the messages handed to WebSocket clients, without frame headers.',
      registers,
    });
    this.endToEndLatency = new Histogram({
      name: 'tracking_e2e_latency_seconds',
      help: 'Time from recordedAt on the device to the gateway fanning the position out to its clients; device clock included.',
      buckets: endToEndLatencyBucketsSeconds,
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

  positionFannedOut(recordedAtMs: number, nowMs = Date.now()): void {
    this.endToEndLatency.observe(Math.max(0, nowMs - recordedAtMs) / 1_000);
  }
}
