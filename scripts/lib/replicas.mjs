const pairPattern = /^([a-z][a-z0-9-]*)=([1-8])$/;

export function parseReplicas(pairs, services) {
  const result = {};
  for (const pair of pairs) {
    const match = pairPattern.exec(pair);
    if (!match || !services.includes(match[1])) {
      throw new Error(`--replicas expects service=count with service in ${services.join(', ')} and count from 1 to 8; got ${pair}`);
    }
    result[match[1]] = Number(match[2]);
  }
  return result;
}

export function replicaOverride(replicas) {
  const scaled = Object.entries(replicas).filter(([, count]) => count > 1);
  if (scaled.length === 0) {
    return null;
  }
  const lines = ['services:'];
  for (const [service, count] of scaled) {
    lines.push(`  ${service}:`, `    scale: ${String(count)}`, '    ports: !reset []');
  }
  return `${lines.join('\n')}\n`;
}
