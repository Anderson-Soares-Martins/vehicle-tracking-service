import http from 'k6/http';
import { sleep } from 'k6';
import { apiUrl } from './fleet.js';

const requiredEmptyReadings = 4;
const pendingPattern = /^tracking_queue_pending_messages\{[^}]*group="(\w+)"[^}]*\} (\S+)$/gm;

export function readQueuePending() {
  const response = http.get(`${apiUrl}/metrics`, { tags: { name: 'GET /metrics' }, responseType: 'text' });
  if (response.status !== 200) {
    return undefined;
  }
  const pending = {};
  for (const match of response.body.matchAll(pendingPattern)) {
    pending[match[1]] = Number(match[2]);
  }
  return pending;
}

export function waitForDrain(timeoutSeconds, onSample) {
  const startedAt = Date.now();
  let peak = 0;
  let emptySince;
  let emptyReadings = 0;
  while ((Date.now() - startedAt) / 1000 < timeoutSeconds) {
    const pending = readQueuePending();
    if (pending !== undefined) {
      const total = (pending.history ?? 0) + (pending.realtime ?? 0);
      peak = Math.max(peak, pending.history ?? 0);
      if (onSample) {
        onSample(pending);
      }
      if (total === 0) {
        emptySince = emptySince ?? Date.now();
        emptyReadings += 1;
        if (emptyReadings >= requiredEmptyReadings) {
          return { drained: true, seconds: (emptySince - startedAt) / 1000, peak };
        }
      } else {
        emptySince = undefined;
        emptyReadings = 0;
      }
    }
    sleep(0.5);
  }
  return { drained: false, seconds: (Date.now() - startedAt) / 1000, peak };
}
