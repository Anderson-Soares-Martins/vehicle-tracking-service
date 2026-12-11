export function percentile(sortedValues: readonly number[], fraction: number): number | undefined {
  if (sortedValues.length === 0) {
    return undefined;
  }
  const index = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil(fraction * sortedValues.length) - 1));
  return sortedValues[index];
}

function increment(counts: Map<string, number>, key: string, by = 1): void {
  counts.set(key, (counts.get(key) ?? 0) + by);
}

export interface IngestAnswer {
  accepted: number;
  duplicates: number;
  rejected: { reason: string }[];
}

export class SimulatorStats {
  requests = 0;
  positionsSent = 0;
  accepted = 0;
  duplicates = 0;
  networkErrors = 0;
  deferredBatches = 0;
  readonly rejected = new Map<string, number>();
  readonly httpErrors = new Map<string, number>();
  private windowLatenciesMs: number[] = [];
  private windowStartedAt: number;
  private windowRequests = 0;
  private windowPositions = 0;

  constructor(nowMs: number) {
    this.windowStartedAt = nowMs;
  }

  requestSent(positions: number): void {
    this.requests += 1;
    this.positionsSent += positions;
    this.windowRequests += 1;
    this.windowPositions += positions;
  }

  answered(latencyMs: number): void {
    this.windowLatenciesMs.push(latencyMs);
  }

  ingested(answer: IngestAnswer): void {
    this.accepted += answer.accepted;
    this.duplicates += answer.duplicates;
    for (const { reason } of answer.rejected) {
      increment(this.rejected, reason);
    }
  }

  httpError(status: number): void {
    increment(this.httpErrors, String(status));
  }

  networkError(): void {
    this.networkErrors += 1;
  }

  deferred(): void {
    this.deferredBatches += 1;
  }

  report(nowMs: number, inFlight: number): string {
    const seconds = Math.max(0.001, (nowMs - this.windowStartedAt) / 1_000);
    const sorted = [...this.windowLatenciesMs].sort((left, right) => left - right);
    const format = (value: number | undefined): string => (value === undefined ? '-' : value.toFixed(1));
    const line = [
      `req/s ${(this.windowRequests / seconds).toFixed(0)}`,
      `pos/s ${(this.windowPositions / seconds).toFixed(0)}`,
      `latency ms p50 ${format(percentile(sorted, 0.5))} p95 ${format(percentile(sorted, 0.95))} p99 ${format(percentile(sorted, 0.99))}`,
      `in flight ${String(inFlight)}`,
      `accepted ${String(this.accepted)}`,
      `duplicates ${String(this.duplicates)}`,
      `rejected ${String(sumOf(this.rejected))}`,
      `http errors ${String(sumOf(this.httpErrors))}`,
      `network errors ${String(this.networkErrors)}`,
      `deferred ${String(this.deferredBatches)}`,
    ].join(' | ');
    this.windowLatenciesMs = [];
    this.windowRequests = 0;
    this.windowPositions = 0;
    this.windowStartedAt = nowMs;
    return line;
  }

  totals(discardedByDevices: number): Record<string, unknown> {
    return {
      requests: this.requests,
      positionsSent: this.positionsSent,
      accepted: this.accepted,
      duplicates: this.duplicates,
      rejected: Object.fromEntries(this.rejected),
      httpErrors: Object.fromEntries(this.httpErrors),
      networkErrors: this.networkErrors,
      deferredBatches: this.deferredBatches,
      discardedByDevices,
    };
  }
}

function sumOf(counts: Map<string, number>): number {
  let total = 0;
  for (const value of counts.values()) {
    total += value;
  }
  return total;
}
