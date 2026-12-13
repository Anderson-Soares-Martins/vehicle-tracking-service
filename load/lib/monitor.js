import { WebSocket } from 'k6/websockets';
import { setInterval, clearInterval, setTimeout, clearTimeout } from 'k6/timers';
import { Counter, Trend } from 'k6/metrics';
import { gatewayUrl } from './fleet.js';

const e2eLatency = new Trend('ws_e2e_latency', true);
const positionsReceived = new Counter('ws_positions_received');
const snapshotsReceived = new Counter('ws_snapshots_received');
const errorsReceived = new Counter('ws_errors_received');
const unexpectedCloses = new Counter('ws_unexpected_closes');
const connectFailures = new Counter('ws_connect_failures');

const positionPrefix = '{"type":"position"';
const snapshotPrefix = '{"type":"snapshot"';
const errorPrefix = '{"type":"error"';
const recordedAtKey = '"recordedAt":"';
const flushIntervalMs = 1000;

export const monitorThresholds = {
  ws_errors_received: ['count==0'],
  ws_unexpected_closes: ['count==0'],
  ws_connect_failures: ['count==0'],
};

export function watchFleet({ token, fleetId, sessionMs, sampleEvery, phaseOf }) {
  const socket = new WebSocket(`${gatewayUrl}/v1/stream?access_token=${token}`, null, { tags: { name: 'WS /v1/stream' } });
  let pendingPositions = 0;
  let seen = 0;
  let closing = false;
  let opened = false;

  const flush = () => {
    if (pendingPositions > 0) {
      positionsReceived.add(pendingPositions);
      pendingPositions = 0;
    }
  };
  const flushTimer = setInterval(flush, flushIntervalMs);
  const sessionTimer = setTimeout(() => {
    closing = true;
    socket.close();
  }, sessionMs);

  socket.onopen = () => {
    opened = true;
    socket.send(JSON.stringify({ type: 'subscribe', fleetIds: [fleetId] }));
  };

  socket.onmessage = (event) => {
    const data = event.data;
    if (data.startsWith(positionPrefix)) {
      pendingPositions += 1;
      seen += 1;
      if (seen % sampleEvery === 0) {
        const at = data.indexOf(recordedAtKey) + recordedAtKey.length;
        const recordedAt = Date.parse(data.substring(at, at + 24));
        e2eLatency.add(Date.now() - recordedAt, { phase: phaseOf() });
      }
      return;
    }
    if (data.startsWith(snapshotPrefix)) {
      snapshotsReceived.add(1);
      return;
    }
    if (data.startsWith(errorPrefix)) {
      errorsReceived.add(1);
    }
  };

  socket.onerror = () => {
    if (!opened) {
      connectFailures.add(1);
    }
  };

  socket.onclose = () => {
    if (!closing) {
      unexpectedCloses.add(1);
    }
    clearTimeout(sessionTimer);
    clearInterval(flushTimer);
    flush();
  };
}
