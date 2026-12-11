import { collectDefaultMetrics, Registry } from 'prom-client';
import type { Role } from '../config/config.js';

export class MetricsRegistry {
  readonly registry = new Registry();

  constructor(role: Role) {
    this.registry.setDefaultLabels({ role });
    collectDefaultMetrics({ register: this.registry });
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  render(): Promise<string> {
    return this.registry.metrics();
  }
}
