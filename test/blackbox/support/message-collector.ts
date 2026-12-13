import type { MessageOfType, PositionMessage, ServerMessage, ServerMessageType } from './contract.js';

export interface WaitOptions {
  after?: number;
  timeoutMs?: number;
}

interface Waiter {
  matches(message: ServerMessage): boolean;
  resolve(message: ServerMessage): void;
}

export class MessageCollector {
  readonly messages: ServerMessage[] = [];
  private readonly waiters = new Set<Waiter>();

  protected record(message: ServerMessage): void {
    this.messages.push(message);
    for (const waiter of this.waiters) {
      if (waiter.matches(message)) {
        this.waiters.delete(waiter);
        waiter.resolve(message);
      }
    }
  }

  mark(): number {
    return this.messages.length;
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
}
