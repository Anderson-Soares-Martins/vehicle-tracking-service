import { setTimeout as sleep } from 'node:timers/promises';

const retryDelaysMs = [100, 200, 500, 1_000, 2_000, 5_000];

export function retryDelayMs(attempt: number): number {
  return retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] ?? 5_000;
}

export class BackgroundTask {
  private readonly controller = new AbortController();
  private running: Promise<void> | undefined;

  get stopping(): boolean {
    return this.controller.signal.aborted;
  }

  start(body: () => Promise<void>): void {
    this.running = body();
  }

  async stop(): Promise<void> {
    this.controller.abort();
    await this.running;
  }

  async pause(ms: number): Promise<void> {
    await sleep(ms, undefined, { signal: this.controller.signal }).catch(() => undefined);
  }

  async until<T>(promise: Promise<T>): Promise<T | undefined> {
    const aborted = new Promise<undefined>((resolve) => {
      if (this.stopping) {
        resolve(undefined);
      }
      this.controller.signal.addEventListener(
        'abort',
        () => {
          resolve(undefined);
        },
        { once: true },
      );
    });
    return Promise.race([promise, aborted]);
  }
}
