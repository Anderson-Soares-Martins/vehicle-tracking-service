import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const defaultDockerSocket = '/var/run/docker.sock';

function currentDockerContextHost(): string | undefined {
  try {
    const host = execFileSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
      encoding: 'utf8',
    }).trim();
    return host.length > 0 ? host : undefined;
  } catch {
    return undefined;
  }
}

if (process.env.DOCKER_HOST === undefined && !existsSync(defaultDockerSocket)) {
  const contextHost = currentDockerContextHost();
  if (contextHost !== undefined) {
    process.env.DOCKER_HOST = contextHost;
    process.env.TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE ??= defaultDockerSocket;
  }
}
