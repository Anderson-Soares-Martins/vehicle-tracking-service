import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { top: { type: 'string', default: '20' } },
});

const folder = positionals[0];
if (!folder) {
  process.stderr.write('usage: node scripts/profile-summary.mjs <0x output folder> [--top 20]\n');
  process.exit(2);
}

const tickFile = readdirSync(folder).find((file) => file.endsWith('-v8.log.json'));
if (!tickFile) {
  process.stderr.write(`no *-v8.log.json in ${folder}\n`);
  process.exit(1);
}

const profile = JSON.parse(readFileSync(path.join(folder, tickFile), 'utf8'));
const vmStates = ['js', 'gc', 'parser', 'bytecode compiler', 'compiler', 'other', 'external', 'atomics wait', 'idle', 'logging'];

function frames(tick) {
  const stack = [];
  for (let index = 0; index + 1 < tick.s.length; index += 2) {
    const codeIndex = tick.s[index];
    stack.push(codeIndex >= 0 ? profile.code[codeIndex] : undefined);
  }
  return stack;
}

function packageOf(name) {
  const modules = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(name);
  if (modules) {
    return modules[1];
  }
  if (name.includes('/app/dist/')) {
    return 'service (dist)';
  }
  if (name.includes('node:')) {
    return 'node core';
  }
  return null;
}

function label(code) {
  if (!code) {
    return '(unresolved)';
  }
  if (code.type === 'SHARED_LIB') {
    return `[native] ${path.basename(code.name)}`;
  }
  return code.name.trim().replace('file:///app/', '').replace(/^(\S*) (.*)$/, '$1 $2');
}

const ticks = profile.ticks;
const byState = new Map();
const selfByFunction = new Map();
const inclusiveByPackage = new Map();
const selfByOwner = new Map();
for (const tick of ticks) {
  const state = vmStates[tick.vm] ?? `state ${String(tick.vm)}`;
  byState.set(state, (byState.get(state) ?? 0) + 1);
  if (state === 'idle') {
    continue;
  }
  const stack = frames(tick);
  const firstJs = stack.find((code) => code && (code.type === 'JS' || code.type === 'CODE'));
  const selfLabel = label(firstJs ?? stack[0]);
  selfByFunction.set(selfLabel, (selfByFunction.get(selfLabel) ?? 0) + 1);
  const jsPackages = stack.filter((code) => code?.type === 'JS').map((code) => packageOf(code.name));
  const owner = jsPackages.find((name) => name !== null && name !== 'node core') ?? 'node core only';
  selfByOwner.set(owner, (selfByOwner.get(owner) ?? 0) + 1);
  const packages = new Set(jsPackages.filter(Boolean));
  for (const name of packages) {
    inclusiveByPackage.set(name, (inclusiveByPackage.get(name) ?? 0) + 1);
  }
}

const busy = ticks.length - (byState.get('idle') ?? 0);
const sortedByCount = (counts) => [...counts.entries()].sort((left, right) => right[1] - left[1]);
const percent = (count, total) => `${((count / total) * 100).toFixed(1)}%`;
const top = Number(values.top);
const lines = [];
lines.push(`ticks: ${String(ticks.length)}, not idle: ${String(busy)}`);
lines.push('', '| VM state | ticks | share of all |', '| --- | ---: | ---: |');
for (const [state, count] of sortedByCount(byState)) {
  lines.push(`| ${state} | ${String(count)} | ${percent(count, ticks.length)} |`);
}
lines.push('', '| Nearest package to the top of the stack (self) | ticks | share of busy |', '| --- | ---: | ---: |');
for (const [name, count] of sortedByCount(selfByOwner).slice(0, top)) {
  lines.push(`| ${name} | ${String(count)} | ${percent(count, busy)} |`);
}
lines.push('', '| Package anywhere on the stack (inclusive) | ticks | share of busy |', '| --- | ---: | ---: |');
for (const [name, count] of sortedByCount(inclusiveByPackage).slice(0, top)) {
  lines.push(`| ${name} | ${String(count)} | ${percent(count, busy)} |`);
}
lines.push('', '| Top JS frame (self) | ticks | share of busy |', '| --- | ---: | ---: |');
for (const [name, count] of sortedByCount(selfByFunction).slice(0, top)) {
  lines.push(`| \`${name.replaceAll('|', '\\|')}\` | ${String(count)} | ${percent(count, busy)} |`);
}
process.stdout.write(`${lines.join('\n')}\n`);
