import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const project = 'vehicle-tracking';
export const k6Image = 'grafana/k6:2.4.0';
export const listenBacklogImage = 'timescale/timescaledb-ha:pg18';
export const tcpCounterNames = ['ListenOverflows', 'ListenDrops', 'TCPReqQFullDrop', 'TCPReqQFullDoCookies', 'SyncookiesSent', 'TCPAbortOnData', 'TCPBacklogDrop'];

export async function sh(command, args, options = {}) {
  const { stdout } = await run(command, args, { maxBuffer: 64 * 1024 * 1024, ...options });
  return stdout.trim();
}

export async function tryOrNull(task) {
  try {
    return await task();
  } catch {
    return null;
  }
}

export function createStack(composeFileArgs) {
  const compose = (...args) => sh('docker', ['compose', '-p', project, ...composeFileArgs, ...args]);
  const psql = (sql) => compose('exec', '-T', 'postgres', 'psql', '-U', 'tracking', '-d', 'tracking', '-tAc', sql);
  const redisCli = (...args) => compose('exec', '-T', 'redis', 'redis-cli', ...args);

  async function containerIds(service) {
    return (await compose('ps', '-q', service)).split('\n').filter(Boolean);
  }

  async function cgroupCpuSeconds(service) {
    const text = await compose('exec', '-T', service, 'cat', '/sys/fs/cgroup/cpu.stat');
    return Number(/usage_usec (\d+)/.exec(text)?.[1]) / 1e6;
  }

  async function tcpCounters(service, index = 1) {
    const text = await compose('exec', '-T', '--index', String(index), service, 'cat', '/proc/net/netstat');
    const lines = text.split('\n').filter((line) => line.startsWith('TcpExt:'));
    const names = lines[0].split(/\s+/).slice(1);
    const numbers = lines[1].split(/\s+/).slice(1).map(Number);
    return Object.fromEntries(tcpCounterNames.map((name) => [name, numbers[names.indexOf(name)] ?? null]));
  }

  async function listenSockets(service) {
    const [containerId] = await containerIds(service);
    const script = readFileSync('scripts/listen-backlog.py', 'utf8');
    const stdout = await new Promise((resolve, reject) => {
      const child = execFile('docker', ['run', '--rm', '-i', '--network', `container:${containerId}`, '--entrypoint', 'python3', listenBacklogImage, '-'], (error, out) =>
        error ? reject(error) : resolve(out),
      );
      child.stdin.end(script);
    });
    return JSON.parse(stdout).filter((socket) => socket.port === 3000);
  }

  async function collectEnvironment() {
    const [cpu, cores, performanceCores, efficiencyCores, memory, osVersion, osBuild, dockerInfo, nodeVersion, postgresVersion, postgisVersion, timescaleVersion, redisInfo, k6Version, gitCommit, gitStatus] =
      await Promise.all([
        tryOrNull(() => sh('sysctl', ['-n', 'machdep.cpu.brand_string'])),
        tryOrNull(() => sh('sysctl', ['-n', 'hw.ncpu'])),
        tryOrNull(() => sh('sysctl', ['-n', 'hw.perflevel0.physicalcpu'])),
        tryOrNull(() => sh('sysctl', ['-n', 'hw.perflevel1.physicalcpu'])),
        tryOrNull(() => sh('sysctl', ['-n', 'hw.memsize'])),
        tryOrNull(() => sh('sw_vers', ['-productVersion'])),
        tryOrNull(() => sh('sw_vers', ['-buildVersion'])),
        tryOrNull(async () => JSON.parse(await sh('docker', ['info', '--format', '{{json .}}']))),
        tryOrNull(() => compose('exec', '-T', 'api', 'node', '-v')),
        tryOrNull(() => psql('select version()')),
        tryOrNull(() => psql("select extversion from pg_extension where extname = 'postgis'")),
        tryOrNull(() => psql("select default_version from pg_available_extensions where name = 'timescaledb'")),
        tryOrNull(() => redisCli('info', 'server')),
        tryOrNull(() => sh('docker', ['run', '--rm', k6Image, 'version'])),
        tryOrNull(() => sh('git', ['rev-parse', '--short', 'HEAD'])),
        tryOrNull(() => sh('git', ['status', '--porcelain'])),
      ]);
    return {
      host: {
        cpu,
        logicalCores: Number(cores),
        performanceCores: Number(performanceCores),
        efficiencyCores: Number(efficiencyCores),
        memoryBytes: Number(memory),
        os: `macOS ${String(osVersion)} (${String(osBuild)})`,
      },
      docker: dockerInfo && {
        serverVersion: dockerInfo.ServerVersion,
        operatingSystem: dockerInfo.OperatingSystem,
        kernel: dockerInfo.KernelVersion,
        cpus: dockerInfo.NCPU,
        memoryBytes: dockerInfo.MemTotal,
        runningContainers: dockerInfo.ContainersRunning,
      },
      versions: {
        node: nodeVersion,
        postgres: postgresVersion,
        postgis: postgisVersion,
        timescaledbAvailable: timescaleVersion,
        redis: /redis_version:(\S+)/.exec(redisInfo ?? '')?.[1] ?? null,
        k6: k6Version,
      },
      git: { commit: gitCommit, dirty: Boolean(gitStatus) },
    };
  }

  return { compose, psql, redisCli, containerIds, cgroupCpuSeconds, tcpCounters, listenSockets, collectEnvironment };
}
