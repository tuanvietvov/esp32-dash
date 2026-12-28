// Logic thuan (khong dung DOM): hinh hoc, bam duong va dong goi tin cho ESP32.
// Dinh dang goi tin phai khop voi firmware/nav/src/protocol.h (so little-endian).

export const MAX_ROUTE_POINTS = 40;
export const MAX_STREET_BYTES = 80;

export const MANEUVER = {
  STRAIGHT: 0, SLIGHT_RIGHT: 1, RIGHT: 2, SHARP_RIGHT: 3, UTURN: 4,
  SHARP_LEFT: 5, LEFT: 6, SLIGHT_LEFT: 7, ARRIVE: 8, ROUNDABOUT: 9,
};

const EARTH_RADIUS = 6371000;
const rad = (d) => (d * Math.PI) / 180;

// Toa do phang (met) quanh goc origin; du chinh xac trong vai km.
export function toLocal(point, origin) {
  return {
    x: rad(point.lon - origin.lon) * Math.cos(rad(origin.lat)) * EARTH_RADIUS,
    y: rad(point.lat - origin.lat) * EARTH_RADIUS,
  };
}

export function distance(a, b) {
  const p = toLocal(b, a);
  return Math.hypot(p.x, p.y);
}

export function bearing(a, b) {
  const p = toLocal(b, a);
  return ((Math.atan2(p.x, p.y) * 180) / Math.PI + 360) % 360;
}

export function maneuverCode(type, modifier) {
  if (type === 'arrive') return MANEUVER.ARRIVE;
  if (type === 'roundabout' || type === 'rotary') return MANEUVER.ROUNDABOUT;
  const byModifier = {
    'slight right': MANEUVER.SLIGHT_RIGHT, right: MANEUVER.RIGHT,
    'sharp right': MANEUVER.SHARP_RIGHT, uturn: MANEUVER.UTURN,
    'sharp left': MANEUVER.SHARP_LEFT, left: MANEUVER.LEFT,
    'slight left': MANEUVER.SLIGHT_LEFT,
  };
  return byModifier[modifier] ?? MANEUVER.STRAIGHT;
}

// Doi phan hoi OSRM (steps=true, geometries=geojson) thanh tuyen co khoang cach cong don.
export function buildRoute(osrmRoute) {
  const points = [];
  const along = [];
  const maneuvers = [];
  for (const leg of osrmRoute.legs) {
    for (const step of leg.steps) {
      const start = along.length ? along[along.length - 1] : 0;
      maneuvers.push({
        at: start,
        code: maneuverCode(step.maneuver.type, step.maneuver.modifier),
        street: step.name || '',
      });
      for (const [lon, lat] of step.geometry.coordinates) {
        const point = { lat, lon };
        const previous = points[points.length - 1];
        const length = previous ? distance(previous, point) : 0;
        if (previous && length < 0.5) continue;
        along.push(previous ? along[along.length - 1] + length : 0);
        points.push(point);
      }
    }
  }
  return { points, along, maneuvers, total: along[along.length - 1] ?? 0 };
}

// Hinh chieu vi tri len tuyen: doan gan nhat, quang duong da di va do lech.
export function matchRoute(route, position) {
  let best = { index: 0, s: 0, offset: Infinity };
  for (let i = 0; i + 1 < route.points.length; i++) {
    const a = toLocal(route.points[i], position);
    const b = toLocal(route.points[i + 1], position);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lengthSq = dx * dx + dy * dy;
    const t = lengthSq ? Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / lengthSq)) : 0;
    const offset = Math.hypot(a.x + t * dx, a.y + t * dy);
    if (offset < best.offset) {
      best = { index: i, s: route.along[i] + t * (route.along[i + 1] - route.along[i]), offset };
    }
  }
  return best;
}

export function nextManeuver(route, s) {
  const next = route.maneuvers.find((m) => m.at > s + 5) ?? route.maneuvers[route.maneuvers.length - 1];
  return {
    code: next.code,
    street: next.street,
    distance: Math.max(0, next.at - s),
    remaining: Math.max(0, route.total - s),
  };
}

export function pointAt(route, s) {
  const { points, along } = route;
  let i = 0;
  while (i + 2 < points.length && along[i + 1] < s) i++;
  const span = along[i + 1] - along[i];
  const t = span ? Math.max(0, Math.min(1, (s - along[i]) / span)) : 0;
  return {
    lat: points[i].lat + t * (points[i + 1].lat - points[i].lat),
    lon: points[i].lon + t * (points[i + 1].lon - points[i].lon),
    heading: bearing(points[i], points[i + 1]),
  };
}

// Xoay (dong, bac) sao cho huong dang di nam tren; x sang phai, y ve truoc (met).
export function headingUp(point, position, heading) {
  const p = toLocal(point, position);
  const h = rad(heading);
  return { x: p.x * Math.cos(h) - p.y * Math.sin(h), y: p.x * Math.sin(h) + p.y * Math.cos(h) };
}

function segmentDistance(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

function douglasPeucker(points, tolerance) {
  if (points.length < 3) return points;
  const first = points[0];
  const last = points[points.length - 1];
  let worst = 0;
  let index = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const d = segmentDistance(points[i], first, last);
    if (d > worst) { worst = d; index = i; }
  }
  if (worst <= tolerance) return [first, last];
  return [
    ...douglasPeucker(points.slice(0, index + 1), tolerance).slice(0, -1),
    ...douglasPeucker(points.slice(index), tolerance),
  ];
}

// Doan tuyen quanh vi tri (sau 50 m, truoc 600 m), rut gon con toi da MAX_ROUTE_POINTS diem.
export function routeWindow(route, s, position, heading) {
  const from = Math.max(0, s - 50);
  const to = Math.min(route.total, s + 600);
  const inside = route.points.filter((_, i) => route.along[i] > from && route.along[i] < to);
  let points = [pointAt(route, from), ...inside, pointAt(route, to)]
    .map((p) => headingUp(p, position, heading));
  let tolerance = 2;
  let result = douglasPeucker(points, tolerance);
  while (result.length > MAX_ROUTE_POINTS) {
    tolerance *= 1.5;
    result = douglasPeucker(points, tolerance);
  }
  return result;
}

// Chuoi UTF-8 dang dung san (NFC), cat tai ranh gioi ky tu de khong qua limit byte.
export function utf8Clip(text, limit) {
  const encoder = new TextEncoder();
  let out = '';
  let size = 0;
  for (const char of text.normalize('NFC')) {
    size += encoder.encode(char).length;
    if (size > limit) break;
    out += char;
  }
  return encoder.encode(out);
}

function packet(type, size, write) {
  const view = new DataView(new ArrayBuffer(size + 1));
  view.setUint8(0, type);
  write(view);
  return new Uint8Array(view.buffer);
}

const clamp = (v, low, high) => Math.max(low, Math.min(high, Math.round(v)));

export const encode = {
  state: ({ speed, hasRoute, mapView, maneuver, distance: dist, remaining, limit, heading }) => packet(1, 14, (v) => {
    v.setUint8(1, clamp(speed, 0, 255));
    v.setUint8(2, (hasRoute ? 1 : 0) | (mapView ? 2 : 0));
    v.setUint8(3, maneuver);
    v.setUint32(4, clamp(dist, 0, 0xffffffff), true);
    v.setUint32(8, clamp(remaining, 0, 0xffffffff), true);
    v.setUint8(12, clamp(limit ?? 0, 0, 255));
    v.setUint16(13, clamp(heading ?? 0, 0, 359), true);
  }),
  cameras: (list) => {
    const used = list.slice(0, 2);
    return packet(6, 1 + used.length * 3, (v) => {
      v.setUint8(1, used.length);
      used.forEach((c, i) => {
        v.setUint8(2 + i * 3, c.kind);
        v.setUint16(3 + i * 3, clamp(c.distance, 0, 65535), true);
      });
    });
  },
  currentStreet: (name) => {
    const bytes = utf8Clip(name, MAX_STREET_BYTES);
    const out = new Uint8Array(bytes.length + 1);
    out[0] = 7;
    out.set(bytes, 1);
    return out;
  },
  street: (name) => {
    const bytes = utf8Clip(name, MAX_STREET_BYTES);
    const out = new Uint8Array(bytes.length + 1);
    out[0] = 2;
    out.set(bytes, 1);
    return out;
  },
  route: (points) => {
    const used = points.slice(0, MAX_ROUTE_POINTS);
    return packet(3, 1 + used.length * 4, (v) => {
      v.setUint8(1, used.length);
      used.forEach((p, i) => {
        v.setInt16(2 + i * 4, clamp(p.x, -32768, 32767), true);
        v.setInt16(4 + i * 4, clamp(p.y, -32768, 32767), true);
      });
    });
  },
  time: (epochSeconds, offsetMinutes) => packet(4, 6, (v) => {
    v.setUint32(1, epochSeconds, true);
    v.setInt16(5, offsetMinutes, true);
  }),
  weather: (temperature, code) => packet(5, 2, (v) => {
    v.setInt8(1, clamp(temperature, -128, 127));
    v.setUint8(2, code);
  }),
};
