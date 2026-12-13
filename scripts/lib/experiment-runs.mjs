import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export function median(values) {
  const sorted = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((left, right) => left - right);
  if (sorted.length === 0) {
    return null;
  }
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function spread(values) {
  const present = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  const middle = median(present);
  return present.length >= 2 && middle ? (Math.max(...present) - Math.min(...present)) / middle : null;
}

export function armOf(label) {
  return label.replace(/-r\d+$/, '');
}

export function groupByArm(runs) {
  const arms = new Map();
  for (const run of runs) {
    const arm = armOf(run.label);
    arms.set(arm, [...(arms.get(arm) ?? []), run]);
  }
  return arms;
}

export function readRuns(directory) {
  return readdirSync(directory)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => JSON.parse(readFileSync(path.join(directory, file), 'utf8')));
}
