const leaflet = window.L;

const fleetPalette = ['#f59e0b', '#14b8a6', '#ef4444', '#84cc16', '#3b82f6', '#ec4899', '#eab308', '#8b5cf6', '#f97316', '#10b981'];
const offlineColor = '#94a3b8';
const latencyWindow = 1_000;
const rateWindowMs = 5_000;
const rateHistoryLength = 60;
const rateSampleMs = 1_000;
const maxFailedAttempts = 5;
const fitDelayMs = 3_000;
const fitMaxZoom = 14;
const glideMs = 900;
const teleportMeters = 600;
const stillMeters = 3;
const tileErrorLimit = 8;
const previewZoom = 13;
const styleStorageKey = 'vehicle-tracking.map-style';
const brazilCenter = [-15.7, -52];
const compass = ['N', 'NE', 'L', 'SE', 'S', 'SO', 'O', 'NO'];

const osmAttribution = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>';
const stadiaAttribution = `&copy; <a href="https://stadiamaps.com/">Stadia Maps</a> &copy; <a href="https://openmaptiles.org/">OpenMapTiles</a> ${osmAttribution}`;
const routesAttribution = 'rotas simuladas pelo OSRM sobre dados OSM (ODbL)';
const mapStyles = [
  { id: 'smooth', label: 'Suave', theme: 'light', url: 'https://tiles.stadiamaps.com/tiles/alidade_smooth/{z}/{x}/{y}{r}.png', attribution: stadiaAttribution },
  { id: 'dark', label: 'Escuro', theme: 'dark', url: 'https://tiles.stadiamaps.com/tiles/alidade_smooth_dark/{z}/{x}/{y}{r}.png', attribution: stadiaAttribution },
  { id: 'bright', label: 'Colorido', theme: 'light', url: 'https://tiles.stadiamaps.com/tiles/osm_bright/{z}/{x}/{y}{r}.png', attribution: stadiaAttribution },
  { id: 'osm', label: 'OSM', theme: 'light', url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: osmAttribution },
];
const fallbackStyleId = 'osm';

const elements = {
  panel: document.getElementById('panel'),
  connection: document.getElementById('connection'),
  connectionText: document.getElementById('connection-text'),
  notice: document.getElementById('notice'),
  fleets: document.getElementById('fleets'),
  styles: document.getElementById('styles'),
  showOffline: document.getElementById('show-offline'),
  vehicles: document.getElementById('vehicles'),
  online: document.getElementById('online'),
  offline: document.getElementById('offline'),
  onlineBar: document.getElementById('online-bar'),
  rate: document.getElementById('rate'),
  rateChart: document.getElementById('rate-chart'),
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
  elements.connectionText.textContent = text;
  elements.connection.title = text;
  elements.connection.className = `state ${state}`;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className !== undefined) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function rgba(hex, alpha) {
  const value = Number.parseInt(hex.slice(1), 16);
  return `rgba(${String((value >> 16) & 255)}, ${String((value >> 8) & 255)}, ${String(value & 255)}, ${String(alpha)})`;
}

const palettes = new Map();

function paletteFor(fleetId) {
  let palette = palettes.get(fleetId);
  if (palette === undefined) {
    const solid = fleetPalette[palettes.size % fleetPalette.length];
    palette = { solid, halo: rgba(solid, 0.18), trail: rgba(solid, 0.5), clear: rgba(solid, 0) };
    palettes.set(fleetId, palette);
  }
  return palette;
}

let markerShadow = 'rgba(15, 23, 42, 0.28)';
let showOffline = true;

function visible(vehicle) {
  return vehicle.online || showOffline;
}

function detailed(zoom) {
  return zoom >= 13;
}

function arrowSize(zoom) {
  return zoom >= 12 ? 6.5 : 5.5;
}

function busLength(zoom) {
  return Math.min(30, 14 + (zoom - 13) * 4);
}

function vehicleReach(zoom) {
  return detailed(zoom) ? busLength(zoom) * 1.7 : arrowSize(zoom) * 3;
}

function hitRadius(zoom) {
  return detailed(zoom) ? busLength(zoom) * 0.6 + 2 : arrowSize(zoom) + 4;
}

function radiansOf(degrees) {
  return (degrees * Math.PI) / 180;
}

function arrowPath(context, size) {
  context.beginPath();
  context.moveTo(0, -size);
  context.lineTo(size * 0.82, size * 0.88);
  context.lineTo(0, size * 0.42);
  context.lineTo(-size * 0.82, size * 0.88);
  context.closePath();
}

function drawArrow(context, size, vehicle) {
  const angle = radiansOf(vehicle.heading);
  context.save();
  context.translate(0, 1.2);
  context.rotate(angle);
  arrowPath(context, size);
  context.fillStyle = markerShadow;
  context.fill();
  context.restore();
  context.save();
  context.rotate(angle);
  arrowPath(context, size);
  context.fillStyle = vehicle.palette.solid;
  context.fill();
  context.lineWidth = 1.5;
  context.lineJoin = 'round';
  context.strokeStyle = '#ffffff';
  context.stroke();
  context.restore();
}

function drawDot(context, radius) {
  context.beginPath();
  context.arc(0, 1, radius, 0, Math.PI * 2);
  context.fillStyle = markerShadow;
  context.fill();
  context.globalAlpha = 0.8;
  context.beginPath();
  context.arc(0, 0, radius, 0, Math.PI * 2);
  context.fillStyle = offlineColor;
  context.fill();
  context.lineWidth = 1.5;
  context.strokeStyle = '#ffffff';
  context.stroke();
  context.globalAlpha = 1;
}

function busPath(context, length, width) {
  context.beginPath();
  context.roundRect(-width / 2, -length / 2, width, length, width * 0.32);
}

function drawBus(context, length, vehicle) {
  const width = length * 0.42;
  const inset = Math.max(1.2, width * 0.14);
  const angle = radiansOf(vehicle.heading);
  context.save();
  context.rotate(angle);
  if (vehicle.online && vehicle.speedKmh > 2) {
    const tail = length * Math.min(1, 0.3 + vehicle.speedKmh / 80);
    const gradient = context.createLinearGradient(0, length / 2, 0, length / 2 + tail);
    gradient.addColorStop(0, vehicle.palette.trail);
    gradient.addColorStop(1, vehicle.palette.clear);
    context.strokeStyle = gradient;
    context.lineWidth = width * 0.6;
    context.lineCap = 'round';
    context.beginPath();
    context.moveTo(0, length / 2 - 1);
    context.lineTo(0, length / 2 + tail);
    context.stroke();
  }
  context.restore();
  context.save();
  context.translate(0, 1.6);
  context.rotate(angle);
  busPath(context, length, width);
  context.fillStyle = markerShadow;
  context.fill();
  context.restore();
  context.save();
  context.rotate(angle);
  context.globalAlpha = vehicle.online ? 1 : 0.8;
  busPath(context, length, width);
  context.fillStyle = vehicle.online ? vehicle.palette.solid : offlineColor;
  context.fill();
  context.lineWidth = 1.5;
  context.strokeStyle = '#ffffff';
  context.stroke();
  context.fillStyle = 'rgba(15, 23, 42, 0.78)';
  context.beginPath();
  context.roundRect(-width / 2 + inset, -length / 2 + inset, width - inset * 2, length * 0.2, inset);
  context.fill();
  context.globalAlpha *= 0.55;
  context.beginPath();
  context.roundRect(-width / 2 + inset, length / 2 - inset - length * 0.08, width - inset * 2, length * 0.08, inset * 0.6);
  context.fill();
  if (vehicle.online) {
    context.globalAlpha = 0.45;
    context.fillStyle = '#ffffff';
    context.beginPath();
    context.roundRect(-width * 0.2, -length * 0.04, width * 0.4, length * 0.22, 1);
    context.fill();
  }
  context.restore();
}

function drawFocus(context, vehicle, zoom) {
  const radius = detailed(zoom) ? busLength(zoom) * 0.95 : arrowSize(zoom) * 2.3;
  const color = vehicle.online ? vehicle.palette.solid : offlineColor;
  context.beginPath();
  context.arc(0, 0, radius, 0, Math.PI * 2);
  context.fillStyle = rgba(color, 0.18);
  context.fill();
  context.lineWidth = 2;
  context.strokeStyle = color;
  context.stroke();
}

function drawVehicle(context, point, vehicle, zoom) {
  context.save();
  context.translate(point.x, point.y);
  if (vehicle.focused) {
    drawFocus(context, vehicle, zoom);
  }
  if (detailed(zoom)) {
    drawBus(context, busLength(zoom), vehicle);
  } else if (vehicle.online) {
    drawArrow(context, arrowSize(zoom), vehicle);
  } else {
    drawDot(context, arrowSize(zoom) * 0.7);
  }
  context.restore();
}

const VehicleMarker = leaflet.CircleMarker.extend({
  _updateBounds() {
    const reach = vehicleReach(this._map.getZoom());
    this._pxBounds = leaflet.bounds(this._point.subtract([reach, reach]), this._point.add([reach, reach]));
  },
  _containsPoint(point) {
    return visible(this.vehicle) && point.distanceTo(this._point) <= hitRadius(this._map.getZoom());
  },
  _updatePath() {
    if (!this._renderer._drawing || this._empty() || !visible(this.vehicle)) {
      return;
    }
    drawVehicle(this._renderer._ctx, this._point, this.vehicle, this._map.getZoom());
  },
});

const map = leaflet.map('map', { preferCanvas: true, zoomControl: false }).setView(brazilCenter, 5);

const vehicles = new Map();
const moving = new Set();
const latencies = [];
const arrivals = [];
const rateHistory = [];
const fleetCounts = new Map();
const styleButtons = new Map();
let baseLayer;
let tileErrors = 0;
let lastRateSample = 0;
let focused;
let frameRequested = false;
let fitted = false;
let fitTimer;

function redrawAll() {
  for (const vehicle of vehicles.values()) {
    vehicle.marker.redraw();
  }
}

function tileUrl(template, zoom, center) {
  const tiles = 2 ** zoom;
  const latitude = radiansOf(center.lat);
  const x = Math.floor(((center.lng + 180) / 360) * tiles);
  const y = Math.floor(((1 - Math.log(Math.tan(latitude) + 1 / Math.cos(latitude)) / Math.PI) / 2) * tiles);
  return template.replace('{z}', String(zoom)).replace('{x}', String(x)).replace('{y}', String(y)).replace('{r}', '');
}

function updatePreviews() {
  const center = map.getCenter();
  for (const style of mapStyles) {
    const { preview } = styleButtons.get(style.id);
    const url = tileUrl(style.url, previewZoom, center);
    if (preview.dataset.url !== url) {
      preview.dataset.url = url;
      preview.style.backgroundImage = `url("${url}")`;
    }
  }
}

function onTileError() {
  tileErrors += 1;
  if (tileErrors === tileErrorLimit && baseLayer?.styleId !== fallbackStyleId) {
    showNotice('O provedor deste estilo de mapa não respondeu. Voltei para o OpenStreetMap.');
    applyStyle(fallbackStyleId);
  }
}

function applyStyle(styleId) {
  const style = mapStyles.find((candidate) => candidate.id === styleId) ?? mapStyles[0];
  if (baseLayer !== undefined) {
    baseLayer.remove();
  }
  tileErrors = 0;
  baseLayer = leaflet.tileLayer(style.url, { maxZoom: 19, attribution: `${style.attribution}; ${routesAttribution}` });
  baseLayer.styleId = style.id;
  baseLayer.on('tileerror', onTileError);
  baseLayer.addTo(map);
  document.body.dataset.theme = style.theme;
  markerShadow = style.theme === 'dark' ? 'rgba(0, 0, 0, 0.55)' : 'rgba(15, 23, 42, 0.28)';
  for (const [id, { button }] of styleButtons) {
    button.setAttribute('aria-checked', String(id === style.id));
  }
  rememberStyle(style.id);
  redrawAll();
  drawRateChart();
}

function rememberStyle(styleId) {
  try {
    window.localStorage.setItem(styleStorageKey, styleId);
    return true;
  } catch {
    return false;
  }
}

function savedStyle() {
  try {
    return window.localStorage.getItem(styleStorageKey) ?? mapStyles[0].id;
  } catch {
    return mapStyles[0].id;
  }
}

for (const style of mapStyles) {
  const button = element('button', 'style-option');
  button.type = 'button';
  button.setAttribute('role', 'radio');
  button.setAttribute('aria-checked', 'false');
  const preview = element('span', 'preview');
  button.append(preview, element('span', undefined, style.label));
  button.addEventListener('click', () => {
    applyStyle(style.id);
  });
  styleButtons.set(style.id, { button, preview });
  elements.styles.append(button);
}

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

function formatAge(isoTime) {
  const seconds = Math.round((Date.now() - Date.parse(isoTime)) / 1_000);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return 'agora';
  }
  return seconds < 60 ? `há ${String(seconds)} s` : `há ${String(Math.floor(seconds / 60))} min`;
}

function bearing(from, to) {
  const fromLat = radiansOf(from.lat);
  const toLat = radiansOf(to.lat);
  const deltaLng = radiansOf(to.lng - from.lng);
  const y = Math.sin(deltaLng) * Math.cos(toLat);
  const x = Math.cos(fromLat) * Math.sin(toLat) - Math.sin(fromLat) * Math.cos(toLat) * Math.cos(deltaLng);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function shortestTurn(from, to) {
  return ((to - from + 540) % 360) - 180;
}

function easeInOut(progress) {
  return progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2;
}

function finiteOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function describe(vehicle) {
  const container = element('div');
  const head = element('div', 'tip-head');
  const fleet = element('span', 'tip-fleet', vehicle.fleetId);
  fleet.style.setProperty('--fleet-color', vehicle.palette.solid);
  head.append(element('span', 'tip-id', vehicle.id), fleet);
  const details = element('dl', 'tip-grid');
  const rows = vehicle.online
    ? [
        ['Velocidade', `${String(Math.round(vehicle.speedKmh))} km/h`],
        ['Rumo', `${String(Math.round(vehicle.heading))}° ${compass[Math.round(vehicle.heading / 45) % compass.length]}`],
      ]
    : [];
  rows.push(['Última posição', formatAge(vehicle.recordedAt)]);
  for (const [term, value] of rows) {
    details.append(element('dt', undefined, term), element('dd', undefined, value));
  }
  container.append(head);
  if (!vehicle.online) {
    container.append(element('div', 'tip-offline', 'Offline: sem posição nova há mais de 30 s'));
  }
  container.append(details);
  return container;
}

function setFocus(vehicle, focusedNow) {
  vehicle.focused = focusedNow;
  vehicle.marker.redraw();
  if (focusedNow) {
    focused = vehicle;
  } else if (focused === vehicle) {
    focused = undefined;
  }
}

function createVehicle(state) {
  const vehicle = {
    id: state.vehicleId,
    fleetId: state.fleetId,
    palette: paletteFor(state.fleetId),
    online: state.online,
    speedKmh: finiteOr(state.speedKmh, 0),
    heading: finiteOr(state.heading, 0),
    recordedAt: state.recordedAt,
    focused: false,
    glide: undefined,
    marker: undefined,
  };
  const marker = new VehicleMarker([state.lat, state.lng], { radius: 8, stroke: false, fill: false });
  marker.vehicle = vehicle;
  vehicle.marker = marker;
  marker.bindTooltip(() => describe(vehicle), { className: 'vehicle-tip', direction: 'top', offset: [0, -14], opacity: 1 });
  marker.on('tooltipopen', () => {
    setFocus(vehicle, true);
  });
  marker.on('tooltipclose', () => {
    setFocus(vehicle, false);
  });
  marker.addTo(map);
  vehicles.set(vehicle.id, vehicle);
}

function scheduleFrame() {
  if (!frameRequested) {
    frameRequested = true;
    window.requestAnimationFrame(step);
  }
}

function step(now) {
  frameRequested = false;
  for (const vehicle of moving) {
    const { glide } = vehicle;
    const progress = Math.min(1, Math.max(0, (now - glide.start) / glideMs));
    const eased = easeInOut(progress);
    vehicle.heading = (glide.fromHeading + glide.turn * Math.min(1, progress * 2.5) + 360) % 360;
    vehicle.marker.setLatLng([
      glide.from.lat + (glide.to.lat - glide.from.lat) * eased,
      glide.from.lng + (glide.to.lng - glide.from.lng) * eased,
    ]);
    if (progress === 1) {
      vehicle.glide = undefined;
      moving.delete(vehicle);
    }
  }
  if (moving.size > 0) {
    scheduleFrame();
  }
}

function moveVehicle(vehicle, state) {
  const target = leaflet.latLng(state.lat, state.lng);
  const current = vehicle.marker.getLatLng();
  const distance = map.distance(current, target);
  const heading = distance > stillMeters ? bearing(current, target) : finiteOr(state.heading, vehicle.heading);
  vehicle.speedKmh = finiteOr(state.speedKmh, vehicle.speedKmh);
  vehicle.recordedAt = state.recordedAt ?? vehicle.recordedAt;
  if (distance > teleportMeters || document.hidden) {
    vehicle.glide = undefined;
    moving.delete(vehicle);
    vehicle.heading = heading;
    vehicle.marker.setLatLng(target);
    return;
  }
  vehicle.glide = {
    from: current,
    to: target,
    fromHeading: vehicle.heading,
    turn: shortestTurn(vehicle.heading, heading),
    start: window.performance.now(),
  };
  moving.add(vehicle);
  scheduleFrame();
}

function upsert(state) {
  const existing = vehicles.get(state.vehicleId);
  if (existing === undefined) {
    createVehicle(state);
    return;
  }
  existing.online = state.online;
  moveVehicle(existing, state);
}

function removeFleets(fleetIds) {
  const removed = new Set(fleetIds);
  for (const [vehicleId, vehicle] of vehicles) {
    if (removed.has(vehicle.fleetId)) {
      moving.delete(vehicle);
      vehicle.marker.remove();
      vehicles.delete(vehicleId);
    }
  }
}

function setPresence(vehicleId, online) {
  const vehicle = vehicles.get(vehicleId);
  if (vehicle !== undefined && vehicle.online !== online) {
    vehicle.online = online;
    vehicle.marker.redraw();
  }
}

function fitPadding() {
  const panel = elements.panel.getBoundingClientRect();
  if (window.innerWidth > 720) {
    return { paddingTopLeft: [panel.right + 40, 40], paddingBottomRight: [80, 40] };
  }
  return { paddingTopLeft: [24, 24], paddingBottomRight: [24, window.innerHeight - panel.top + 16] };
}

function fitToVehicles() {
  if (vehicles.size === 0) {
    return;
  }
  const bounds = leaflet.latLngBounds([...vehicles.values()].map((vehicle) => vehicle.marker.getLatLng()));
  map.fitBounds(bounds, { ...fitPadding(), maxZoom: fitMaxZoom });
}

function fitNow() {
  if (fitted || vehicles.size === 0) {
    return;
  }
  fitToVehicles();
  fitted = true;
}

function fitSoon() {
  if (fitted || fitTimer !== undefined) {
    return;
  }
  fitTimer = setTimeout(fitNow, fitDelayMs);
}

const FitControl = leaflet.Control.extend({
  options: { position: 'bottomright' },
  onAdd() {
    const container = leaflet.DomUtil.create('div', 'map-button leaflet-control');
    const button = leaflet.DomUtil.create('button', '', container);
    button.type = 'button';
    button.title = 'Enquadrar os veículos';
    button.setAttribute('aria-label', 'Enquadrar os veículos');
    button.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4" /><circle cx="12" cy="12" r="2.5" /></svg>';
    leaflet.DomEvent.disableClickPropagation(container);
    leaflet.DomEvent.on(button, 'click', fitToVehicles);
    return container;
  },
});

leaflet.control.zoom({ position: 'bottomright', zoomInTitle: 'Aproximar', zoomOutTitle: 'Afastar' }).addTo(map);
new FitControl().addTo(map);
map.on('moveend', updatePreviews);

function cssColor(name) {
  return window.getComputedStyle(document.body).getPropertyValue(name).trim();
}

function drawRateChart() {
  const canvas = elements.rateChart;
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width === 0 || height === 0) {
    return;
  }
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const accent = cssColor('--accent');
  const context = canvas.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  context.strokeStyle = cssColor('--border');
  context.lineWidth = 1;
  context.setLineDash([2, 3]);
  for (const fraction of [0.25, 0.6]) {
    context.beginPath();
    context.moveTo(0, Math.round(height * fraction) + 0.5);
    context.lineTo(width, Math.round(height * fraction) + 0.5);
    context.stroke();
  }
  context.setLineDash([]);
  if (rateHistory.length < 2) {
    return;
  }
  const top = Math.max(10, ...rateHistory) * 1.25;
  const spacing = width / (rateHistoryLength - 1);
  const points = rateHistory.map((rate, index) => [
    width - 3 - (rateHistory.length - 1 - index) * spacing,
    height - 2 - (rate / top) * (height - 8),
  ]);
  const area = context.createLinearGradient(0, 0, 0, height);
  area.addColorStop(0, rgba(accent, 0.28));
  area.addColorStop(1, rgba(accent, 0));
  context.beginPath();
  context.moveTo(points[0][0], height);
  for (const [x, y] of points) {
    context.lineTo(x, y);
  }
  context.lineTo(points[points.length - 1][0], height);
  context.closePath();
  context.fillStyle = area;
  context.fill();
  context.beginPath();
  points.forEach(([x, y], index) => {
    if (index === 0) {
      context.moveTo(x, y);
    } else {
      context.lineTo(x, y);
    }
  });
  context.strokeStyle = accent;
  context.lineWidth = 2;
  context.lineJoin = 'round';
  context.stroke();
  const [lastX, lastY] = points[points.length - 1];
  context.beginPath();
  context.arc(lastX, lastY, 3, 0, Math.PI * 2);
  context.fillStyle = accent;
  context.fill();
  context.lineWidth = 2;
  context.strokeStyle = cssColor('--surface-raised');
  context.stroke();
}

function render() {
  let online = 0;
  const perFleet = new Map();
  for (const vehicle of vehicles.values()) {
    const counts = perFleet.get(vehicle.fleetId) ?? { online: 0, total: 0 };
    counts.total += 1;
    if (vehicle.online) {
      online += 1;
      counts.online += 1;
    }
    perFleet.set(vehicle.fleetId, counts);
  }
  const now = Date.now();
  while (arrivals.length > 0 && arrivals[0] < now - rateWindowMs) {
    arrivals.shift();
  }
  const rate = arrivals.length / (rateWindowMs / 1_000);
  if (now - lastRateSample >= rateSampleMs) {
    rateHistory.push(rate);
    if (rateHistory.length > rateHistoryLength) {
      rateHistory.shift();
    }
    lastRateSample = now;
  }
  const sorted = [...latencies].sort((left, right) => left - right);
  elements.vehicles.textContent = vehicles.size.toLocaleString('pt-BR');
  elements.online.textContent = online.toLocaleString('pt-BR');
  elements.offline.textContent = (vehicles.size - online).toLocaleString('pt-BR');
  elements.onlineBar.style.width = vehicles.size === 0 ? '0%' : `${String((100 * online) / vehicles.size)}%`;
  elements.rate.textContent = rate.toLocaleString('pt-BR', { maximumFractionDigits: 0 });
  elements.p50.textContent = formatLatency(percentile(sorted, 0.5));
  elements.p95.textContent = formatLatency(percentile(sorted, 0.95));
  elements.p99.textContent = formatLatency(percentile(sorted, 0.99));
  for (const [fleetId, count] of fleetCounts) {
    const counts = perFleet.get(fleetId);
    count.textContent = selected.has(fleetId)
      ? `${(counts?.online ?? 0).toLocaleString('pt-BR')} de ${(counts?.total ?? 0).toLocaleString('pt-BR')}`
      : 'oculta';
  }
  drawRateChart();
  if (focused !== undefined) {
    focused.marker.getTooltip()?.update();
  }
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

elements.showOffline.addEventListener('change', () => {
  showOffline = elements.showOffline.checked;
  for (const vehicle of vehicles.values()) {
    if (!vehicle.online) {
      vehicle.marker.redraw();
    }
  }
});

for (const fleetId of fleetIds) {
  const label = element('label', 'fleet');
  label.style.setProperty('--fleet-color', paletteFor(fleetId).solid);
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
  const count = element('span', 'count', '0 de 0');
  fleetCounts.set(fleetId, count);
  label.append(checkbox, element('span', 'swatch'), element('span', 'name', fleetId), count, element('span', 'switch'));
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
  setConnection('conectando', '');
  let opened = false;
  socket = new WebSocket(`${gateway}/v1/stream?access_token=${encodeURIComponent(token)}`);
  socket.addEventListener('open', () => {
    opened = true;
    failedAttempts = 0;
    retryDelayMs = 1_000;
    showNotice('');
    setConnection('Ao vivo', 'open');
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
    setConnection(`reconectando em ${String(retryDelayMs / 1_000)} s`, 'closed');
    elements.connection.title = `desconectado (código ${String(event.code)})`;
    setTimeout(connect, retryDelayMs);
    retryDelayMs = Math.min(retryDelayMs * 2, 30_000);
  });
}

applyStyle(savedStyle());
updatePreviews();

if (token === '' || claims === undefined) {
  setConnection('sem token', 'closed');
  showNotice('Abra o endereço impresso por npm run map:url. O token vai depois do # e não sai do navegador.');
} else {
  connect();
}
setInterval(render, 500);
