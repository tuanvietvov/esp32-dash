// Giao dien: GPS, tim duong, thoi tiet va gui du lieu sang ESP32 qua Web Bluetooth (Bluefy).
import * as nav from './nav.js';

const SERVICE = '6e3f0001-7a2b-4c8e-9d1a-5b0c2f9e4a10';
const RX = '6e3f0002-7a2b-4c8e-9d1a-5b0c2f9e4a10';
const SIMULATION_KMH = 40;

const $ = (id) => document.getElementById(id);
const state = {
  characteristic: null, sending: false, position: null, heading: 0, speed: 0,
  route: null, destination: null, offRouteCount: 0, lastReroute: 0,
  weather: null, lastWeather: 0, simulation: null, watching: false,
};

const showError = (message) => { $('error').textContent = message; };

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Máy chủ trả lỗi ${response.status}`);
  return response.json();
}

// ---------- Bluetooth ----------
async function connect() {
  if (!navigator.bluetooth) throw new Error('Trình duyệt không có Web Bluetooth. Hãy mở bằng Bluefy.');
  const device = await navigator.bluetooth.requestDevice({ filters: [{ services: [SERVICE] }] });
  device.addEventListener('gattserverdisconnected', () => {
    state.characteristic = null;
    $('ble').textContent = 'Mất kết nối, đang thử lại...';
    reconnect(device);
  });
  await open(device);
}

async function open(device) {
  const server = await device.gatt.connect();
  const service = await server.getPrimaryService(SERVICE);
  state.characteristic = await service.getCharacteristic(RX);
  $('ble').textContent = `Đã kết nối ${device.name ?? 'ESP32'}`;
}

async function reconnect(device) {
  for (let attempt = 0; attempt < 30 && !state.characteristic; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    try { await open(device); } catch { /* thu lai o vong sau */ }
  }
  if (!state.characteristic) $('ble').textContent = 'Mất kết nối. Bấm Kết nối lại.';
}

// Web Bluetooth khong cho ghi chong len nhau: bo qua nhip nay neu dang gui.
async function send() {
  if (!state.characteristic || state.sending) return;
  state.sending = true;
  try {
    for (const bytes of packets()) {
      await state.characteristic.writeValue(bytes);
    }
  } catch (error) {
    showError(`Gửi Bluetooth lỗi: ${error.message}`);
  } finally {
    state.sending = false;
  }
}

function packets() {
  const now = new Date();
  const list = [nav.encode.time(Math.floor(now.getTime() / 1000), -now.getTimezoneOffset())];
  if (state.weather) list.push(nav.encode.weather(state.weather.temperature, state.weather.code));
  if (!state.position) return list;

  const guidance = currentGuidance();
  list.push(nav.encode.state({
    speed: state.speed,
    hasRoute: Boolean(guidance),
    maneuver: guidance?.code ?? 0,
    distance: guidance?.distance ?? 0,
    remaining: guidance?.remaining ?? 0,
  }));
  list.push(nav.encode.street(guidance?.street ?? ''));
  list.push(nav.encode.route(guidance
    ? nav.routeWindow(state.route, guidance.s, state.position, state.heading)
    : []));
  return list;
}

// ---------- Vi tri va dan duong ----------
function currentGuidance() {
  if (!state.route || !state.position) return null;
  const match = nav.matchRoute(state.route, state.position);
  return { ...nav.nextManeuver(state.route, match.s), s: match.s, offset: match.offset };
}

function render() {
  $('speed').textContent = state.position ? Math.round(state.speed) : '--';
  const guidance = currentGuidance();
  const names = ['Đi thẳng', 'Chếch phải', 'Rẽ phải', 'Ngoặt phải', 'Quay đầu',
    'Ngoặt trái', 'Rẽ trái', 'Chếch trái', 'Đến nơi', 'Vào vòng xuyến'];
  $('guidance').textContent = guidance
    ? `${names[guidance.code]} sau ${Math.round(guidance.distance)} m ${guidance.street} `
      + `(còn ${(guidance.remaining / 1000).toFixed(1)} km)`
    : 'Chưa có tuyến đường';
}

function update(position, speedKmh, heading) {
  state.position = position;
  state.speed = speedKmh;
  if (heading != null) state.heading = heading;
  checkOffRoute();
  refreshWeather();
  render();
}

function onGps({ coords, timestamp }) {
  if (state.simulation) return;
  const position = { lat: coords.latitude, lon: coords.longitude, time: timestamp };
  const previous = state.position;
  const seconds = previous?.time ? (timestamp - previous.time) / 1000 : 0;
  const speed = coords.speed ?? (seconds > 0 ? nav.distance(previous, position) / seconds : 0);
  // Huong GPS khong dang tin khi dung yen: giu huong cu.
  const heading = speed > 1.5
    ? coords.heading ?? (previous ? nav.bearing(previous, position) : null)
    : null;
  update(position, Math.max(0, speed * 3.6), heading);
}

function startGps() {
  if (state.watching) return;
  state.watching = true;
  navigator.geolocation.watchPosition(onGps, (error) => showError(`GPS: ${error.message}`),
    { enableHighAccuracy: true, maximumAge: 0 });
  keepAwake();
}

async function keepAwake() {
  try { await navigator.wakeLock?.request('screen'); } catch { /* trinh duyet khong ho tro */ }
}

async function findRoute(destination) {
  if (!state.position) throw new Error('Chưa có vị trí. Bấm Bật GPS và đợi vài giây.');
  const { lat, lon } = state.position;
  const data = await getJson('https://router.project-osrm.org/route/v1/driving/'
    + `${lon},${lat};${destination.lon},${destination.lat}?overview=false&steps=true&geometries=geojson`);
  if (data.code !== 'Ok') throw new Error('Không tìm được đường');
  state.route = nav.buildRoute(data.routes[0]);
  state.destination = destination;
  state.offRouteCount = 0;
  render();
}

function checkOffRoute() {
  const guidance = currentGuidance();
  if (!guidance || state.simulation) return;
  state.offRouteCount = guidance.offset > 40 ? state.offRouteCount + 1 : 0;
  if (state.offRouteCount >= 3 && Date.now() - state.lastReroute > 15000) {
    state.lastReroute = Date.now();
    findRoute(state.destination).catch((error) => showError(error.message));
  }
}

async function search(query) {
  const coordinates = query.match(/^\s*(-?\d+(\.\d+)?)\s*,\s*(-?\d+(\.\d+)?)\s*$/);
  if (coordinates) return findRoute({ lat: Number(coordinates[1]), lon: Number(coordinates[3]) });

  const params = new URLSearchParams({ q: query, format: 'jsonv2', limit: '5', 'accept-language': 'vi' });
  if (state.position) {
    const { lat, lon } = state.position;
    params.set('viewbox', `${lon - 0.3},${lat + 0.3},${lon + 0.3},${lat - 0.3}`);
  }
  const places = await getJson(`https://nominatim.openstreetmap.org/search?${params}`);
  if (!places.length) throw new Error('Không tìm thấy địa điểm');
  $('results').replaceChildren(...places.map((place) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = place.display_name;
    button.addEventListener('click', () => run(async () => {
      await findRoute({ lat: Number(place.lat), lon: Number(place.lon) });
      $('results').replaceChildren();
    }));
    return button;
  }));
}

async function refreshWeather() {
  if (!state.position || Date.now() - state.lastWeather < 15 * 60 * 1000) return;
  state.lastWeather = Date.now();
  try {
    const { lat, lon } = state.position;
    const data = await getJson('https://api.open-meteo.com/v1/forecast'
      + `?latitude=${lat.toFixed(2)}&longitude=${lon.toFixed(2)}&current=temperature_2m,weather_code`);
    state.weather = { temperature: data.current.temperature_2m, code: data.current.weather_code };
    $('weather').textContent = `Nhiệt độ ${state.weather.temperature}°C`;
  } catch (error) {
    state.lastWeather = Date.now() - 14 * 60 * 1000; // thu lai sau 1 phut
    showError(`Thời tiết: ${error.message}`);
  }
}

// ---------- Mo phong: chay doc tuyen de thu khi ngoi mot cho ----------
function stopSimulation() {
  clearInterval(state.simulation);
  state.simulation = null;
}

function simulate() {
  if (!state.route) throw new Error('Hãy tìm đường trước.');
  stopSimulation();
  let s = 0;
  state.simulation = setInterval(() => {
    s += SIMULATION_KMH / 3.6;
    if (s >= state.route.total) return stopSimulation();
    const point = nav.pointAt(state.route, s);
    update({ lat: point.lat, lon: point.lon }, SIMULATION_KMH, point.heading);
  }, 1000);
}

// ---------- Su kien ----------
async function run(action) {
  showError('');
  try { await action(); } catch (error) { showError(error.message); }
}

$('connect').addEventListener('click', () => run(connect));
$('start').addEventListener('click', () => run(startGps));
$('simulate').addEventListener('click', () => run(simulate));
$('stop').addEventListener('click', () => run(() => {
  stopSimulation();
  state.route = null;
  state.destination = null;
  render();
}));
$('search').addEventListener('submit', (event) => {
  event.preventDefault();
  run(() => search($('query').value.trim()));
});
setInterval(send, 1000);
