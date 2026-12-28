// Du lieu duong tu OpenStreetMap: ten duong, gioi han toc do va camera. Khong co thi de trong, khong doan.
import { bearing, distance, toLocal } from './nav.js';

export const CAMERA = { SPEED: 0, RED_LIGHT: 1 };

export function overpassQuery({ lat, lon }) {
  const at = `${lat.toFixed(5)},${lon.toFixed(5)}`;
  return '[out:json][timeout:20];('
    + `way(around:600,${at})[highway~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service)(_link)?$"];`
    + `node(around:2000,${at})[highway=speed_camera];`
    + ');out tags geom;';
}

export function parseOverpass(data) {
  const ways = [];
  const cameras = [];
  for (const element of data.elements ?? []) {
    const tags = element.tags ?? {};
    if (element.type === 'way' && element.geometry) {
      const limit = /^\d+$/.test(tags.maxspeed ?? '') ? Number(tags.maxspeed) : 0;
      ways.push({ name: tags.name ?? '', limit, points: element.geometry });
    } else if (element.type === 'node' && tags.highway === 'speed_camera') {
      cameras.push({ lat: element.lat, lon: element.lon, kind: CAMERA.SPEED });
    }
  }
  return { ways, cameras };
}

const angleBetween = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

function segmentOffset(position, from, to) {
  const a = toLocal(from, position);
  const b = toLocal(to, position);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq ? Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / lengthSq)) : 0;
  return Math.hypot(a.x + t * dx, a.y + t * dy);
}

// Duong dang di: gan nhat trong 30 m, uu tien doan cung phuong voi huong di.
export function matchRoad(ways, position, heading) {
  let best = null;
  let bestScore = Infinity;
  for (const way of ways) {
    for (let i = 0; i + 1 < way.points.length; i++) {
      const offset = segmentOffset(position, way.points[i], way.points[i + 1]);
      if (offset > 30) continue;
      const difference = angleBetween(bearing(way.points[i], way.points[i + 1]), heading);
      const score = offset + (Math.min(difference, 180 - difference) > 45 ? 25 : 0);
      if (score < bestScore) { best = way; bestScore = score; }
    }
  }
  return best;
}

// Toi da 2 camera o phia truoc (lech huong di khong qua 45 do), gan nhat truoc.
export function camerasAhead(cameras, position, heading, range = 1000) {
  return cameras
    .filter((c) => c.heading == null || angleBetween(c.heading, heading) < 60)
    .map((c) => ({ kind: c.kind, distance: distance(position, c), turn: angleBetween(bearing(position, c), heading) }))
    .filter((c) => c.distance <= range && (c.turn < 45 || c.distance < 15))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 2);
}
