import { setTimeout as sleep } from 'node:timers/promises';
import type { Attendant } from '../auth/attendant-token.js';
import type { VehicleState } from '../domain/vehicle-state.js';
import type { Logger } from '../infra/logger.js';
import type { VehicleStateReader } from '../infra/vehicle-state-reader.js';
import { type ClientMessage, parseClientMessage } from './client-message.js';
import type { FleetEvent, FleetHub, FleetListener } from './fleet-hub.js';
import type { Outbox, OutboxMessageType } from './outbox.js';

interface FleetSubscription {
  live: boolean;
  held: FleetEvent[];
  newestRecordedAt: Map<string, number>;
}

const snapshotRetryDelaysMs = [100, 200, 500, 1_000, 2_000];

export class ClientSession implements FleetListener {
  private readonly subscriptions = new Map<string, FleetSubscription>();
  private readonly broadcastOnly = new Map<string, FleetSubscription>();
  private work: Promise<void> = Promise.resolve();
  private closed = false;
  alive = true;

  constructor(
    private readonly attendant: Attendant,
    private readonly hub: FleetHub,
    private readonly states: VehicleStateReader,
    private readonly outbox: Outbox,
    private readonly logger: Logger,
  ) {}

  receive(text: string): void {
    const message = parseClientMessage(text);
    this.enqueue(async () => {
      if (message === undefined) {
        this.sendControl({
          type: 'error',
          code: 'invalid_message',
          message: 'Mensagem inválida: esperado JSON com type subscribe ou unsubscribe e fleetIds com 1 a 50 frotas.',
        });
        return;
      }
      await this.handle(message);
    });
  }

  onFleetEvent(event: FleetEvent): void {
    const subscription = this.subscriptions.get(event.fleetId) ?? this.broadcastSubscription(event.fleetId);
    if (subscription === undefined) {
      return;
    }
    if (!subscription.live) {
      subscription.held.push(event);
      return;
    }
    this.deliver(subscription, event);
  }

  onReconnected(): void {
    this.enqueue(async () => {
      const fleetIds = [...this.subscriptions.keys()];
      if (fleetIds.length > 0) {
        await this.sendSnapshot(fleetIds);
      }
    });
  }

  close(): void {
    this.closed = true;
    this.outbox.dispose();
    this.hub.unregister(this);
    this.subscriptions.clear();
    this.broadcastOnly.clear();
  }

  private broadcastSubscription(fleetId: string): FleetSubscription | undefined {
    if (!this.hub.broadcast || !this.attendant.fleetIds.has(fleetId)) {
      return undefined;
    }
    let subscription = this.broadcastOnly.get(fleetId);
    if (subscription === undefined) {
      subscription = { live: true, held: [], newestRecordedAt: new Map() };
      this.broadcastOnly.set(fleetId, subscription);
    }
    return subscription;
  }

  private enqueue(task: () => Promise<void>): void {
    this.work = this.work.then(task).catch((error: unknown) => {
      this.logger.warn({ err: (error as Error).message }, 'client message handling failed');
    });
  }

  private async handle(message: ClientMessage): Promise<void> {
    const fleetIds = [...new Set(message.fleetIds)];
    if (message.type === 'unsubscribe') {
      await this.unsubscribe(fleetIds);
      return;
    }
    const forbidden = fleetIds.filter((fleetId) => !this.attendant.fleetIds.has(fleetId));
    const allowed = fleetIds.filter((fleetId) => this.attendant.fleetIds.has(fleetId));
    if (forbidden.length > 0) {
      this.sendControl({
        type: 'error',
        code: 'fleet_forbidden',
        message: `Sem permissão para as frotas: ${forbidden.join(', ')}.`,
        fleetIds: forbidden,
      });
    }
    if (allowed.length > 0) {
      for (const fleetId of allowed) {
        this.subscriptions.set(fleetId, { live: false, held: [], newestRecordedAt: new Map() });
      }
      await Promise.all(allowed.map((fleetId) => this.hub.add(fleetId, this)));
      await this.sendSnapshot(allowed);
    }
  }

  private async unsubscribe(fleetIds: string[]): Promise<void> {
    for (const fleetId of fleetIds) {
      if (this.subscriptions.delete(fleetId)) {
        this.outbox.dropFleet(fleetId);
        await this.hub.remove(fleetId, this);
      }
    }
    this.sendControl({ type: 'unsubscribed', fleetIds });
  }

  private async sendSnapshot(fleetIds: string[]): Promise<void> {
    for (const fleetId of fleetIds) {
      const subscription = this.subscriptions.get(fleetId);
      if (subscription !== undefined) {
        subscription.live = false;
      }
    }
    const vehicles = await this.readSnapshot(fleetIds);
    if (vehicles === undefined) {
      return;
    }
    const current = fleetIds.filter((fleetId) => this.subscriptions.has(fleetId));
    const included = vehicles.filter((vehicle) => this.subscriptions.has(vehicle.fleetId));
    for (const vehicle of included) {
      const newest = this.subscriptions.get(vehicle.fleetId)?.newestRecordedAt;
      newest?.set(vehicle.vehicleId, Math.max(newest.get(vehicle.vehicleId) ?? Number.NEGATIVE_INFINITY, Date.parse(vehicle.recordedAt)));
    }
    if (current.length === 0) {
      return;
    }
    this.sendControl({ type: 'snapshot', fleetIds: current, vehicles: included });
    for (const fleetId of current) {
      const subscription = this.subscriptions.get(fleetId);
      if (subscription === undefined) {
        continue;
      }
      const held = subscription.held;
      subscription.held = [];
      subscription.live = true;
      for (const event of held) {
        this.deliver(subscription, event);
      }
    }
  }

  private async readSnapshot(fleetIds: string[]): Promise<VehicleState[] | undefined> {
    for (let attempt = 0; !this.closed; attempt += 1) {
      try {
        const perFleet = await Promise.all(fleetIds.map((fleetId) => this.states.readFleet(fleetId)));
        return perFleet.flat();
      } catch {
        await sleep(snapshotRetryDelaysMs[Math.min(attempt, snapshotRetryDelaysMs.length - 1)]);
      }
    }
    return undefined;
  }

  private deliver(subscription: FleetSubscription, event: FleetEvent): void {
    if (event.type === 'position') {
      const newest = subscription.newestRecordedAt.get(event.vehicleId);
      if (newest !== undefined && event.recordedAtMs <= newest) {
        return;
      }
      subscription.newestRecordedAt.set(event.vehicleId, event.recordedAtMs);
      this.outbox.pushLatest(`position:${event.vehicleId}`, { type: event.type, data: event.raw }, event.fleetId);
      return;
    }
    this.outbox.pushLatest(`presence:${event.vehicleId}`, { type: event.type, data: event.raw }, event.fleetId);
  }

  private sendControl(message: { type: OutboxMessageType } & Record<string, unknown>): void {
    this.outbox.pushControl({ type: message.type, data: JSON.stringify(message) });
  }
}
