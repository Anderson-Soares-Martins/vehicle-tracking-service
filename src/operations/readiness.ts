import { setTimeout as sleep } from 'node:timers/promises';

export type DependencyName = 'redis' | 'postgres';

export interface DependencyCheck {
  name: DependencyName;
  critical: boolean;
  probe(): Promise<unknown>;
}

export interface Readiness {
  status: 'ok' | 'degraded' | 'unavailable';
  role: string;
  checks: Partial<Record<DependencyName, 'up' | 'down'>>;
}

export const DEPENDENCY_CHECKS = Symbol('dependency-checks');

const probeTimeoutMs = 1_000;

async function isUp(check: DependencyCheck): Promise<boolean> {
  const controller = new AbortController();
  try {
    return await Promise.race([
      check.probe().then(() => true),
      sleep(probeTimeoutMs, false, { signal: controller.signal }),
    ]);
  } catch {
    return false;
  } finally {
    controller.abort();
  }
}

export async function evaluateReadiness(role: string, checks: DependencyCheck[]): Promise<Readiness> {
  const results = await Promise.all(checks.map(async (check) => ({ check, up: await isUp(check) })));
  const status = results.some(({ check, up }) => check.critical && !up)
    ? 'unavailable'
    : results.some(({ up }) => !up)
      ? 'degraded'
      : 'ok';
  return {
    status,
    role,
    checks: Object.fromEntries(results.map(({ check, up }) => [check.name, up ? 'up' : 'down'])),
  };
}
