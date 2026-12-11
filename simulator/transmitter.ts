export const maxBatchSize = 500;

export interface SimulatedPosition {
  lat: number;
  lng: number;
  speedKmh: number;
  heading: number;
  recordedAt: string;
}

export const behaviourModes = ['signal-loss', 'clock-skew', 'duplicates', 'out-of-order'] as const;
export type BehaviourMode = (typeof behaviourModes)[number];

export type TransmitterMode =
  | { mode: 'steady' }
  | { mode: 'signal-loss'; onlineMs: number; offlineMs: number; phaseMs: number }
  | { mode: 'clock-skew'; skewMs: number }
  | { mode: 'duplicates' }
  | { mode: 'out-of-order' };

export interface Transmitter {
  next(position: SimulatedPosition, nowMs: number): SimulatedPosition[];
}

class Steady implements Transmitter {
  next(position: SimulatedPosition): SimulatedPosition[] {
    return [position];
  }
}

class SignalLoss implements Transmitter {
  private readonly held: SimulatedPosition[] = [];
  private readonly onlineMs: number;
  private readonly offlineMs: number;
  private readonly phaseMs: number;
  private originMs: number | undefined;

  constructor(onlineMs: number, offlineMs: number, phaseMs: number) {
    this.onlineMs = onlineMs;
    this.offlineMs = offlineMs;
    this.phaseMs = phaseMs;
  }

  next(position: SimulatedPosition, nowMs: number): SimulatedPosition[] {
    this.originMs ??= nowMs;
    const cycleMs = this.onlineMs + this.offlineMs;
    const inCycle = (nowMs - this.originMs + this.phaseMs) % cycleMs;
    this.held.push(position);
    if (inCycle >= this.onlineMs) {
      return [];
    }
    return this.held.splice(0);
  }
}

class ClockSkew implements Transmitter {
  private readonly skewMs: number;

  constructor(skewMs: number) {
    this.skewMs = skewMs;
  }

  next(position: SimulatedPosition): SimulatedPosition[] {
    return [{ ...position, recordedAt: new Date(Date.parse(position.recordedAt) + this.skewMs).toISOString() }];
  }
}

class Duplicates implements Transmitter {
  private previous: SimulatedPosition | undefined;

  next(position: SimulatedPosition): SimulatedPosition[] {
    const batch = this.previous === undefined ? [position] : [this.previous, position];
    this.previous = position;
    return batch;
  }
}

class OutOfOrder implements Transmitter {
  private held: SimulatedPosition | undefined;

  next(position: SimulatedPosition): SimulatedPosition[] {
    if (this.held === undefined) {
      this.held = position;
      return [];
    }
    const batch = [position, this.held];
    this.held = undefined;
    return batch;
  }
}

export function createTransmitter(mode: TransmitterMode): Transmitter {
  switch (mode.mode) {
    case 'steady':
      return new Steady();
    case 'signal-loss':
      return new SignalLoss(mode.onlineMs, mode.offlineMs, mode.phaseMs);
    case 'clock-skew':
      return new ClockSkew(mode.skewMs);
    case 'duplicates':
      return new Duplicates();
    case 'out-of-order':
      return new OutOfOrder();
  }
}

export class DeviceBuffer {
  private pending: SimulatedPosition[] = [];
  discarded = 0;

  requeue(positions: SimulatedPosition[]): void {
    this.pending = [...positions, ...this.pending];
  }

  take(fresh: SimulatedPosition[]): SimulatedPosition[] {
    const batch = [...this.pending, ...fresh];
    this.pending = [];
    if (batch.length <= maxBatchSize) {
      return batch;
    }
    this.discarded += batch.length - maxBatchSize;
    return batch.slice(batch.length - maxBatchSize);
  }
}
