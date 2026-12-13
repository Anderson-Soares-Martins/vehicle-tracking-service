export function scrapeProblems(result, { roles, restartedAtSeconds, replicas = {} }) {
  const problems = [];
  for (const role of roles) {
    const targets = result.filter((entry) => entry.metric.service === role);
    const expected = replicas[role] ?? 1;
    if (targets.length !== expected) {
      problems.push(`${role}: ${String(targets.length)} of ${String(expected)} targets scraped`);
    }
    for (const entry of targets) {
      const target = `${role} ${String(entry.metric.instance)}`;
      if (entry.metric.role !== role) {
        problems.push(`${target} answered with role ${String(entry.metric.role)}`);
      } else if (Number(entry.value[1]) < restartedAtSeconds) {
        problems.push(`${target} still shows a process started before the restart`);
      }
    }
  }
  return problems;
}

export function scrapeMismatchSpans(rangeResult) {
  return rangeResult
    .filter((entry) => entry.metric.role !== entry.metric.service && entry.values.length > 0)
    .map((entry) => ({
      service: entry.metric.service,
      instance: entry.metric.instance,
      role: entry.metric.role,
      from: new Date(entry.values[0][0] * 1000).toISOString(),
      to: new Date(entry.values.at(-1)[0] * 1000).toISOString(),
    }));
}
