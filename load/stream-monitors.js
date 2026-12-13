import { resolve4 } from 'node:dns/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { createLatencyHistogram, eventStreamSplitter, fleetOfMessage, freshPositions, gatewayFor, mergeHistograms, messageType, summarizeHistogram } from './lib/stream-stats.js';

const latencyRangeMs = 60_000;
const modes = ['ws', 'sse', 'poll'];

function newWindowCounters() {
  return {
    ownPositions: 0,
    foreignPositions: 0,
    otherMessages: {},
    payloadChars: 0,
    heartbeats: 0,
    requests: 0,
    non200: {},
    requestErrors: 0,
  };
}

function runShard({ mode, monitors, options, tokens, startAtMs }) {
  const lifetime = { opened: 0, connectFailures: 0, closedEarly: 0, closeCodes: {} };
  const latency = createLatencyHistogram(latencyRangeMs);
  const requestDuration = createLatencyHistogram(latencyRangeMs);
  const eventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
  const agent = new Agent({ keepAlive: true, maxSockets: Number.POSITIVE_INFINITY });
  const closers = [];
  let window = newWindowCounters();
  let measuring = false;
  let closing = false;
  let utilizationAtStart = performance.eventLoopUtilization();
  eventLoopDelay.enable();

  function closedEarly(code) {
    if (closing) {
      return;
    }
    lifetime.closedEarly += 1;
    lifetime.closeCodes[code] = (lifetime.closeCodes[code] ?? 0) + 1;
  }

  function onText(monitor, text) {
    if (!measuring) {
      return;
    }
    window.payloadChars += text.length;
    const type = messageType(text);
    if (type !== 'position') {
      window.otherMessages[type ?? 'unknown'] = (window.otherMessages[type ?? 'unknown'] ?? 0) + 1;
      return;
    }
    if (fleetOfMessage(text) !== monitor.fleetId) {
      window.foreignPositions += 1;
      return;
    }
    window.ownPositions += 1;
    monitor.ownCount += 1;
    if (monitor.ownCount % options.sampleEvery === 0) {
      latency.record(Date.now() - Date.parse(JSON.parse(text).recordedAt));
    }
  }

  function startWebSocket(monitor) {
    const url = `${monitor.gateway.replace(/^http/, 'ws')}/v1/stream?access_token=${encodeURIComponent(monitor.token)}`;
    const socket = new WebSocket(url);
    let opened = false;
    socket.addEventListener('open', () => {
      opened = true;
      lifetime.opened += 1;
      socket.send(JSON.stringify({ type: 'subscribe', fleetIds: [monitor.fleetId] }));
    });
    socket.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        onText(monitor, event.data);
      }
    });
    socket.addEventListener('close', (event) => {
      if (opened) {
        closedEarly(event.code);
      } else {
        lifetime.connectFailures += 1;
      }
    });
    socket.addEventListener('error', () => undefined);
    return () => {
      socket.close(1000);
    };
  }

  function startEventStream(monitor) {
    const url = `${monitor.gateway}/v1/stream/events?access_token=${encodeURIComponent(monitor.token)}&fleetIds=${encodeURIComponent(monitor.fleetId)}`;
    const split = eventStreamSplitter();
    const clientRequest = request(url, { agent, headers: { accept: 'text/event-stream' } }, (response) => {
      if (response.statusCode !== 200) {
        lifetime.connectFailures += 1;
        response.resume();
        return;
      }
      lifetime.opened += 1;
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        const { events, comments } = split(chunk);
        for (const text of events) {
          onText(monitor, text);
        }
        if (measuring) {
          window.heartbeats += comments;
        }
      });
      response.on('close', () => {
        closedEarly('stream_closed');
      });
    });
    clientRequest.on('error', () => {
      if (!closing) {
        lifetime.connectFailures += 1;
      }
    });
    clientRequest.end();
    return () => {
      clientRequest.destroy();
    };
  }

  function getText(url, token) {
    return new Promise((resolveText, reject) => {
      const clientRequest = request(url, { agent, headers: { authorization: `Bearer ${token}` } }, (response) => {
        const chunks = [];
        response.setEncoding('utf8');
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          resolveText({ status: response.statusCode ?? 0, body: chunks.join('') });
        });
      });
      clientRequest.on('error', reject);
      clientRequest.end();
    });
  }

  function startPolling(monitor) {
    const url = `${options.api}/v1/fleets/${encodeURIComponent(monitor.fleetId)}/vehicles/positions`;
    const seen = new Map();
    let stopped = false;
    let timer;
    let nextDueMs = Date.now() + Math.random() * options.pollIntervalMs;
    lifetime.opened += 1;
    const tick = async () => {
      const startedAt = performance.now();
      try {
        const { status, body } = await getText(url, monitor.token);
        if (measuring) {
          window.requests += 1;
          requestDuration.record(performance.now() - startedAt);
        }
        if (status !== 200) {
          if (measuring) {
            window.non200[status] = (window.non200[status] ?? 0) + 1;
          }
        } else {
          const receivedAtMs = Date.now();
          const fresh = freshPositions(seen, JSON.parse(body).vehicles);
          if (measuring) {
            window.payloadChars += body.length;
            for (const position of fresh) {
              window.ownPositions += 1;
              monitor.ownCount += 1;
              if (monitor.ownCount % options.sampleEvery === 0) {
                latency.record(receivedAtMs - position.recordedAtMs);
              }
            }
          }
        }
      } catch {
        if (measuring) {
          window.requestErrors += 1;
        }
      }
      if (!stopped) {
        nextDueMs += options.pollIntervalMs;
        timer = setTimeout(tick, Math.max(0, nextDueMs - Date.now()));
      }
    };
    timer = setTimeout(tick, Math.max(0, nextDueMs - Date.now()));
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }

  const starters = { ws: startWebSocket, sse: startEventStream, poll: startPolling };
  for (const monitor of monitors) {
    const state = { ...monitor, token: tokens[monitor.fleetId], ownCount: 0 };
    setTimeout(() => {
      if (!closing) {
        closers.push(starters[mode](state));
      }
    }, Math.max(0, startAtMs + monitor.startOffsetMs - Date.now()));
  }

  parentPort.on('message', (message) => {
    if (message.command === 'measure') {
      window = newWindowCounters();
      latency.reset();
      requestDuration.reset();
      eventLoopDelay.reset();
      utilizationAtStart = performance.eventLoopUtilization();
      measuring = true;
      return;
    }
    if (message.command === 'report') {
      measuring = false;
      parentPort.postMessage({
        command: 'report',
        window,
        lifetime,
        latency: latency.buckets,
        requestDuration: requestDuration.buckets,
        eventLoopUtilization: performance.eventLoopUtilization(utilizationAtStart).utilization,
        eventLoopDelayP99Ms: eventLoopDelay.percentile(99) / 1e6,
        eventLoopDelayMaxMs: eventLoopDelay.max / 1e6,
      });
      return;
    }
    if (message.command === 'close') {
      closing = true;
      for (const close of closers) {
        close();
      }
      agent.destroy();
      parentPort.postMessage({ command: 'closed' });
    }
  });
}

function readNetworkBytes() {
  try {
    const read = (name) => Number(readFileSync(`/sys/class/net/eth0/statistics/${name}`, 'utf8'));
    return { rx: read('rx_bytes'), tx: read('tx_bytes') };
  } catch {
    return null;
  }
}

function sumCounts(target, source) {
  for (const [key, value] of Object.entries(source)) {
    target[key] = (target[key] ?? 0) + value;
  }
  return target;
}

function waitFor(worker, command) {
  return new Promise((resolveMessage) => {
    const listener = (message) => {
      if (message.command === command) {
        worker.off('message', listener);
        resolveMessage(message);
      }
    };
    worker.on('message', listener);
  });
}

async function gatewayReplicas(baseUrl) {
  const url = new URL(baseUrl);
  const addresses = (await resolve4(url.hostname)).sort();
  return addresses.map((address) => `${url.protocol}//${address}:${url.port}`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string' },
      monitors: { type: 'string', default: '500' },
      shards: { type: 'string', default: '6' },
      'ramp-seconds': { type: 'string', default: '20' },
      'warmup-seconds': { type: 'string', default: '30' },
      seconds: { type: 'string', default: '120' },
      gateway: { type: 'string', default: 'http://gateway:3000' },
      'spread-gateways': { type: 'boolean', default: false },
      api: { type: 'string', default: 'http://api:3000' },
      tokens: { type: 'string' },
      fleets: { type: 'string', default: 'SIM01,SIM02,SIM03,SIM04,SIM05,SIM06,SIM07,SIM08,SIM09,SIM10' },
      'sample-every': { type: 'string', default: '10' },
      'poll-interval-ms': { type: 'string', default: '5000' },
      out: { type: 'string' },
    },
  });
  if (!modes.includes(values.mode ?? '') || values.tokens === undefined || values.out === undefined) {
    process.stderr.write(`usage: node load/stream-monitors.js --mode ${modes.join('|')} --tokens <file> --out <file> [--monitors 500]\n`);
    process.exit(2);
  }
  const monitorCount = Number(values.monitors);
  const shardCount = Math.min(Number(values.shards), monitorCount);
  const rampMs = Number(values['ramp-seconds']) * 1000;
  const fleets = values.fleets.split(',');
  const options = {
    gateway: values.gateway,
    api: values.api,
    sampleEvery: Number(values['sample-every']),
    pollIntervalMs: Number(values['poll-interval-ms']),
  };
  const tokens = JSON.parse(readFileSync(values.tokens, 'utf8'));
  const gateways = values['spread-gateways'] ? await gatewayReplicas(values.gateway) : [values.gateway];
  const startAtMs = Date.now() + 500;
  const workers = Array.from({ length: shardCount }, (_unused, shard) => {
    const monitors = [];
    for (let index = shard; index < monitorCount; index += shardCount) {
      monitors.push({ index, fleetId: fleets[index % fleets.length], gateway: gatewayFor(index, fleets.length, gateways), startOffsetMs: (index / monitorCount) * rampMs });
    }
    return new Worker(new URL(import.meta.url), { workerData: { mode: values.mode, monitors, options, tokens, startAtMs } });
  });

  await delay(startAtMs - Date.now() + rampMs + Number(values['warmup-seconds']) * 1000);
  const networkAtStart = readNetworkBytes();
  const cpuAtStart = process.cpuUsage();
  const measureStartMs = Date.now();
  for (const worker of workers) {
    worker.postMessage({ command: 'measure' });
  }
  process.stdout.write(`measure-start ${String(measureStartMs)}\n`);
  await delay(Number(values.seconds) * 1000);
  const reports = await Promise.all(
    workers.map((worker) => {
      const report = waitFor(worker, 'report');
      worker.postMessage({ command: 'report' });
      return report;
    }),
  );
  const measureEndMs = Date.now();
  const cpu = process.cpuUsage(cpuAtStart);
  const networkAtEnd = readNetworkBytes();
  process.stdout.write(`measure-end ${String(measureEndMs)}\n`);
  await Promise.all(
    workers.map((worker) => {
      const closed = waitFor(worker, 'closed');
      worker.postMessage({ command: 'close' });
      return closed;
    }),
  );

  const windowSeconds = (measureEndMs - measureStartMs) / 1000;
  const window = reports.reduce(
    (total, report) => ({
      ownPositions: total.ownPositions + report.window.ownPositions,
      foreignPositions: total.foreignPositions + report.window.foreignPositions,
      otherMessages: sumCounts(total.otherMessages, report.window.otherMessages),
      payloadChars: total.payloadChars + report.window.payloadChars,
      heartbeats: total.heartbeats + report.window.heartbeats,
      requests: total.requests + report.window.requests,
      non200: sumCounts(total.non200, report.window.non200),
      requestErrors: total.requestErrors + report.window.requestErrors,
    }),
    newWindowCounters(),
  );
  const lifetime = reports.reduce(
    (total, report) => ({
      opened: total.opened + report.lifetime.opened,
      connectFailures: total.connectFailures + report.lifetime.connectFailures,
      closedEarly: total.closedEarly + report.lifetime.closedEarly,
      closeCodes: sumCounts(total.closeCodes, report.lifetime.closeCodes),
    }),
    { opened: 0, connectFailures: 0, closedEarly: 0, closeCodes: {} },
  );
  const result = {
    mode: values.mode,
    monitors: monitorCount,
    shards: shardCount,
    options: { ...options, rampSeconds: rampMs / 1000, warmupSeconds: Number(values['warmup-seconds']), fleets },
    gateways: Object.fromEntries(gateways.map((gateway) => [gateway, Array.from({ length: monitorCount }, (_unused, index) => gatewayFor(index, fleets.length, gateways)).filter((chosen) => chosen === gateway).length])),
    measureStartMs,
    measureEndMs,
    windowSeconds,
    connections: lifetime,
    window,
    perSecond: {
      ownPositions: window.ownPositions / windowSeconds,
      foreignPositions: window.foreignPositions / windowSeconds,
      requests: window.requests / windowSeconds,
      payloadChars: window.payloadChars / windowSeconds,
    },
    latencyMs: summarizeHistogram(mergeHistograms(reports.map((report) => report.latency))),
    requestDurationMs: summarizeHistogram(mergeHistograms(reports.map((report) => report.requestDuration))),
    network:
      networkAtStart && networkAtEnd ? { rxBytes: networkAtEnd.rx - networkAtStart.rx, txBytes: networkAtEnd.tx - networkAtStart.tx } : null,
    client: {
      cpuCores: (cpu.user + cpu.system) / 1e6 / windowSeconds,
      shards: reports.map((report) => ({
        eventLoopUtilization: report.eventLoopUtilization,
        eventLoopDelayP99Ms: report.eventLoopDelayP99Ms,
        eventLoopDelayMaxMs: report.eventLoopDelayMaxMs,
      })),
    },
  };
  writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
  await Promise.all(workers.map((worker) => worker.terminate()));
}

if (isMainThread) {
  await main();
} else {
  runShard(workerData);
}
