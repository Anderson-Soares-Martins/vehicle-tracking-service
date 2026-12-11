const leaflet = window.L;

const onlineColor = '#1a9c3c';
const offlineColor = '#8a8a8a';
const latencyWindow = 1_000;
const rateWindowMs = 5_000;
const maxFailedAttempts = 5;
const fitDelayMs = 3_000;
const brazilCenter = [-15.7, -52];

const elements = {
  connection: document.getElementById('connection'),
  notice: document.getElementById('notice'),
  fleets: document.getElementById('fleets'),
  vehicles: document.getElementById('vehicles'),
  online: document.getElementById('online'),
  offline: document.getElementById('offline'),
  rate: document.getElementById('rate'),
  p50: document.getElementById('latency-p50'),
  p95: document.getElementById('latency-p95'),
  p99: document.getElementById('latency-p99'),
};

function readFragment() {
  const parameters = new URLSearchParams(window.location.hash.slice(1));
  return {
    token: parameters.get('token') ?? '',
    gateway: parameters.get('gateway') ?? `ws://${window.location.hostname}:3200`,
  };
}

function decodeClaims(token) {
  try {
    const payload = token.split('.')[1] ?? '';
    const json = atob(payload.replaceAll('-', '+').replaceAll('_', '/'));
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function showNotice(text) {
  elements.notice.textContent = text;
  elements.notice.hidden = text === '';
}

function setConnection(text, state) {
  elements.connection.textContent = text;
  elements.connection.className = `state ${state}`;
}

const map = leaflet.map('map', { preferCanvas: true }).setView(brazilCenter, 5);
leaflet
  .tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>; rotas simuladas calculadas pelo OSRM sobre dados OSM (ODbL)',
  })
  .addTo(map);

const vehicles = new Map();
const latencies = [];
const arrivals = [];
let fitted = false;
let fitTimer;

function percentile(sorted, fraction) {
  if (sorted.length === 0) {
    return undefined;
  }
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))];
}

function formatLatency(milliseconds) {
  if (milliseconds === undefined) {
    return '-';
  }
  return Math.abs(milliseconds) < 1_000 ? `${String(Math.round(milliseconds))} ms` : `${(milliseconds / 1_000).toFixed(1)} s`;
}

function render() {
  let online = 0;
  for (const vehicle of vehicles.values()) {
    if (vehicle.online) {
      online += 1;
    }
  }
  const now = Date.now();
  while (arrivals.length > 0 && arrivals[0] < now - rateWindowMs) {
    arrivals.shift();
  }
  const sorted = [...latencies].sort((left, right) => left - right);
  elements.vehicles.textContent = String(vehicles.size);
  elements.online.textContent = String(online);
  elements.offline.textContent = String(vehicles.size - online);
  elements.rate.textContent = (arrivals.length / (rateWindowMs / 1_000)).toFixed(1);
  elements.p50.textContent = formatLatency(percentile(sorted, 0.5));
  elements.p95.textContent = formatLatency(percentile(sorted, 0.95));
  elements.p99.textContent = formatLatency(percentile(sorted, 0.99));
}

function paint(vehicle) {
  const color = vehicle.online ? onlineColor : offlineColor;
  vehicle.marker.setStyle({ color, fillColor: color });
}

function upsert(state) {
  const existing = vehicles.get(state.vehicleId);
  if (existing === undefined) {
    const marker = leaflet.circleMarker([state.lat, state.lng], { radius: 5, weight: 1, fillOpacity: 0.8 }).addTo(map);
    marker.bindTooltip(`${state.vehicleId} (${state.fleetId})`);
    const vehicle = { fleetId: state.fleetId, online: state.online, marker };
    vehicles.set(state.vehicleId, vehicle);
    paint(vehicle);
    return;
  }
  existing.marker.setLatLng([state.lat, state.lng]);
  if (existing.online !== state.online) {
    existing.online = state.online;
    paint(existing);
  }
}

function removeFleets(fleetIds) {
  const removed = new Set(fleetIds);
  for (const [vehicleId, vehicle] of vehicles) {
    if (removed.has(vehicle.fleetId)) {
      vehicle.marker.remove();
      vehicles.delete(vehicleId);
    }
  }
}

function setPresence(vehicleId, online) {
  const vehicle = vehicles.get(vehicleId);
  if (vehicle !== undefined && vehicle.online !== online) {
    vehicle.online = online;
    paint(vehicle);
  }
}

function fitNow() {
  if (fitted || vehicles.size === 0) {
    return;
  }
  const bounds = leaflet.latLngBounds([...vehicles.values()].map((vehicle) => vehicle.marker.getLatLng()));
  map.fitBounds(bounds, { padding: [24, 24], maxZoom: 14 });
  fitted = true;
}

function fitSoon() {
  if (fitted || fitTimer !== undefined) {
    return;
  }
  fitTimer = setTimeout(fitNow, fitDelayMs);
}

function handle(message) {
  switch (message.type) {
    case 'snapshot': {
      removeFleets(message.fleetIds);
      for (const state of message.vehicles) {
        upsert(state);
      }
      fitNow();
      break;
    }
    case 'position': {
      const now = Date.now();
      latencies.push(now - Date.parse(message.recordedAt));
      if (latencies.length > latencyWindow) {
        latencies.shift();
      }
      arrivals.push(now);
      upsert({ ...message, online: true });
      fitSoon();
      break;
    }
    case 'vehicle_offline':
      setPresence(message.vehicleId, false);
      break;
    case 'vehicle_online':
      setPresence(message.vehicleId, true);
      break;
    case 'unsubscribed':
      removeFleets(message.fleetIds);
      break;
    case 'error':
      showNotice(message.message);
      break;
    default:
      break;
  }
}

const { token, gateway } = readFragment();
const claims = decodeClaims(token);
const fleetIds = Array.isArray(claims?.fleetIds) ? claims.fleetIds : [];
const selected = new Set(fleetIds);
let socket;
let failedAttempts = 0;
let retryDelayMs = 1_000;

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

for (const fleetId of fleetIds) {
  const label = document.createElement('label');
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.checked = true;
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) {
      selected.add(fleetId);
      send({ type: 'subscribe', fleetIds: [fleetId] });
    } else {
      selected.delete(fleetId);
      send({ type: 'unsubscribe', fleetIds: [fleetId] });
    }
  });
  label.append(checkbox, ` ${fleetId}`);
  elements.fleets.append(label);
}

function tokenExpired() {
  return typeof claims?.exp === 'number' && claims.exp * 1_000 <= Date.now();
}

function connect() {
  if (tokenExpired()) {
    setConnection('parado', 'closed');
    showNotice('O token expirou. Gere outro com npm run map:url e abra o novo endereço.');
    return;
  }
  setConnection(`conectando em ${gateway}`, '');
  let opened = false;
  socket = new WebSocket(`${gateway}/v1/stream?access_token=${encodeURIComponent(token)}`);
  socket.addEventListener('open', () => {
    opened = true;
    failedAttempts = 0;
    retryDelayMs = 1_000;
    showNotice('');
    setConnection('conectado', 'open');
    if (selected.size > 0) {
      send({ type: 'subscribe', fleetIds: [...selected] });
    }
  });
  socket.addEventListener('message', (event) => {
    try {
      handle(JSON.parse(event.data));
    } catch {
      showNotice('Mensagem do gateway que o mapa não entendeu.');
    }
  });
  socket.addEventListener('close', (event) => {
    if (!opened) {
      failedAttempts += 1;
    }
    if (failedAttempts >= maxFailedAttempts) {
      setConnection('parado', 'closed');
      showNotice(
        `O gateway recusou a conexão ${String(maxFailedAttempts)} vezes seguidas: token inválido ou gateway fora do ar. Recarregue a página para tentar de novo.`,
      );
      return;
    }
    setConnection(`desconectado (código ${String(event.code)}), nova tentativa em ${String(retryDelayMs / 1_000)} s`, 'closed');
    setTimeout(connect, retryDelayMs);
    retryDelayMs = Math.min(retryDelayMs * 2, 30_000);
  });
}

if (token === '' || claims === undefined) {
  setConnection('sem token', 'closed');
  showNotice('Abra o endereço impresso por npm run map:url. O token vai depois do # e não sai do navegador.');
} else {
  connect();
}
setInterval(render, 500);
