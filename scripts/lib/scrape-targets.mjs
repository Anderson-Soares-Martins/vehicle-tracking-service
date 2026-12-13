function hostOf(instance) {
  return String(instance ?? '').split(':')[0];
}

export function scrapeProblems(result, { roles, restartedAtSeconds }) {
  const problems = [];
  for (const role of roles) {
    const targets = result.filter((entry) => hostOf(entry.metric.instance) === role);
    if (targets.length === 0) {
      problems.push(`${role}: no target scraped`);
      continue;
    }
    for (const entry of targets) {
      if (entry.metric.role !== role) {
        problems.push(`${entry.metric.instance} answered with role ${String(entry.metric.role)}`);
      } else if (Number(entry.value[1]) < restartedAtSeconds) {
        problems.push(`${entry.metric.instance} still shows a process started before the restart`);
      }
    }
  }
  return problems;
}

export function scrapeMismatchSpans(rangeResult) {
  return rangeResult
    .filter((entry) => entry.metric.role !== hostOf(entry.metric.instance) && entry.values.length > 0)
    .map((entry) => ({
      instance: entry.metric.instance,
      role: entry.metric.role,
      from: new Date(entry.values[0][0] * 1000).toISOString(),
      to: new Date(entry.values.at(-1)[0] * 1000).toISOString(),
    }));
}
