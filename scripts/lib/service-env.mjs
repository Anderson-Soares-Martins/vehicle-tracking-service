const pairPattern = /^([a-z][a-z0-9-]*):([A-Z][A-Z0-9_]*)=(.*)$/s;

export function parseServiceEnv(pairs, services) {
  const result = {};
  for (const pair of pairs) {
    const match = pairPattern.exec(pair);
    if (!match || !services.includes(match[1])) {
      throw new Error(`--service-env expects service:KEY=VALUE with service in ${services.join(', ')}; got ${pair}`);
    }
    const [, service, key, value] = match;
    result[service] = { ...result[service], [key]: value };
  }
  return result;
}

export function composeOverride(serviceEnv) {
  const lines = ['services:'];
  for (const [service, variables] of Object.entries(serviceEnv)) {
    lines.push(`  ${service}:`, '    environment:');
    for (const [key, value] of Object.entries(variables)) {
      lines.push(`      ${key}: ${JSON.stringify(value)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
