import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export type Role = 'api' | 'worker' | 'gateway';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const serviceEntryPoint = resolve(projectRoot, 'dist/main.js');
const exitWithParentHook = pathToFileURL(resolve(projectRoot, 'test/support/exit-with-parent.mjs')).href;
export const logDirectory = resolve(projectRoot, 'test/blackbox/.logs');

const runningChildren = new Set<ChildProcess>();

process.on('exit', () => {
  for (const child of runningChildren) {
    child.kill('SIGKILL');
  }
});

export async function findFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('could not read the allocated port'));
        return;
      }
      server.close(() => {
        resolvePort(address.port);
      });
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolveExit(false);
    }, timeoutMs);
    const onExit = (): void => {
      clearTimeout(timer);
      resolveExit(true);
    };
    child.once('exit', onExit);
  });
}

export class ServiceProcess {
  private child: ChildProcess | undefined;

  constructor(
    readonly role: Role,
    readonly name: string,
    readonly port: number,
    private readonly environment: Record<string, string>,
    private readonly entryPoint: string = serviceEntryPoint,
  ) {}

  get baseUrl(): string {
    return `http://127.0.0.1:${String(this.port)}`;
  }

  get streamUrl(): string {
    return `ws://127.0.0.1:${String(this.port)}/v1/stream`;
  }

  get logPath(): string {
    return resolve(logDirectory, `${this.name}.log`);
  }

  get isRunning(): boolean {
    return this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null;
  }

  get exitStatus(): { code: number | null; signal: NodeJS.Signals | null } | undefined {
    const child = this.child;
    if (child === undefined || this.isRunning) {
      return undefined;
    }
    return { code: child.exitCode, signal: child.signalCode };
  }

  async start(): Promise<void> {
    if (this.isRunning) {
      throw new Error(`${this.name} is already running`);
    }
    mkdirSync(logDirectory, { recursive: true });
    const logFile = openSync(this.logPath, 'a');
    const child = spawn(process.execPath, ['--enable-source-maps', '--import', exitWithParentHook, this.entryPoint], {
      cwd: projectRoot,
      env: { PATH: process.env.PATH ?? '', ...this.environment, ROLE: this.role, PORT: String(this.port) },
      stdio: ['ignore', logFile, logFile],
    });
    closeSync(logFile);
    this.child = child;
    runningChildren.add(child);
    child.once('exit', () => {
      runningChildren.delete(child);
    });
    await this.waitUntilAlive(child);
  }

  async kill(): Promise<void> {
    const child = this.child;
    if (child === undefined || !this.isRunning) {
      return;
    }
    child.kill('SIGKILL');
    await waitForExit(child, 5_000);
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (child === undefined || !this.isRunning) {
      return;
    }
    child.kill('SIGTERM');
    if (!(await waitForExit(child, 10_000))) {
      child.kill('SIGKILL');
      await waitForExit(child, 5_000);
    }
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  logTail(lines = 30): string {
    try {
      return readFileSync(this.logPath, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
    } catch {
      return '(no log)';
    }
  }

  private async waitUntilAlive(child: ChildProcess, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `${this.name} exited during startup (code ${String(child.exitCode)}, signal ${String(child.signalCode)}):\n${this.logTail()}`,
        );
      }
      try {
        const response = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(1_000) });
        if (response.status === 200) {
          return;
        }
      } catch {
        await delay(100);
        continue;
      }
      await delay(100);
    }
    throw new Error(`${this.name} did not answer GET /health with 200 within ${String(timeoutMs)} ms:\n${this.logTail()}`);
  }
}
