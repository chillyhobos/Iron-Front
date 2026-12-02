// Random fair maps. A map is drawn in one part only (its "domain") and then mirrored,
// the same way the map editor's mirror painting works, so every army gets exactly the
// same ground: rotated half a turn for 2 players, mirrored into four corners for 3–4,
// and left↔right for 3 vs 3. Each roll is then checked (map rules, every building
// reachable by tanks and infantry from every army's factories, bases not too close);
// a roll that fails is quietly redrawn. Pure and seeded: the same seed and options
// always give the same map.

import { BLOCKED, TERRAIN, type MoveType, type TerrainId } from './data';
import type { MapDef } from './maps';
import { blankGrid, checkMap, fromGrid, mirrorPoints, type EditGrid, type Symmetry } from './mapTools';

export type MapSize = 'small' | 'medium' | 'large';
export interface RandomMapOptions {
  seed: number;
  size: MapSize;
  /** 2 (a duel), 3 or 4 (four corners), or 6 (3 vs 3). */
  players: number;
  /** An airfield for every army (no sea). */
  air?: boolean;
  /** A ring of sea with a port and an airfield for every army (implies air). */
  sea?: boolean;
}

type Pos = { x: number; y: number };

/** Small, fast, repeatable random numbers (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SIZES: Record<'duel' | 'corners' | 'teams', Record<MapSize, [number, number]>> = {
  duel: { small: [16, 16], medium: [20, 20], large: [26, 26] },
  corners: { small: [18, 18], medium: [24, 24], large: [30, 30] },
  teams: { small: [28, 18], medium: [34, 22], large: [40, 26] },
};

/** Make a random fair map. Tries up to 40 rolls; each attempt is seeded from the seed. */
export function generateMap(opts: RandomMapOptions): MapDef {
  let last: MapDef | null = null;
  for (let attempt = 0; attempt < 40; attempt++) {
    const map = build(opts, seeded(opts.seed * 7919 + attempt * 104729 + 1));
    if (!problemWith(map, opts)) return map;
    last = map;
  }
  return last!; // (never seen in testing: every layout and size finds a good roll within a few tries)
}

// ---------------------------------------------------------------- building one roll

function build(opts: RandomMapOptions, rand: () => number): MapDef {
  const kind = opts.players === 6 ? 'teams' : opts.players === 2 ? 'duel' : 'corners';
  const [w, h] = SIZES[kind][opts.size];
  const g = blankGrid(w, h);
  if (kind === 'teams') g.mode = '3v3';
  const sym: Symmetry = kind === 'duel' ? 'rotate' : kind === 'corners' ? 'quad' : 'mirror-x';
  const inDomain = (x: number, y: number) =>
    kind === 'duel' ? y < h / 2 : kind === 'corners' ? x < w / 2 && y < h / 2 : x < w / 2;
  const between = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
  const at = (x: number, y: number) => g.terrain[y * w + x];
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h;
  /** Set a tile (and an owner slot for buildings) here and on every mirror image. */
  const put = (x: number, y: number, terrain: TerrainId, slot = 0) => {
    for (const p of mirrorPoints(g, x, y, sym)) {
      g.terrain[p.y * w + p.x] = terrain;
      g.owner[p.y * w + p.x] = slot ? p.slot(slot) : 0;
    }
  };
  const margin = opts.sea ? (opts.size === 'large' ? 2 : 1) : 0;

  // 1. Sea ring.
  if (opts.sea) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (x < margin || y < margin || x >= w - margin || y >= h - margin) g.terrain[y * w + x] = 'sea';
    }
  }

  // 2. A river between the sides (duels and 3 vs 3; four-corner maps keep the middle open).
  if (kind !== 'corners' && rand() < 0.7) {
    if (kind === 'duel') {
      // Across the middle: the west half in the top half of the map, the rotated copy finishes it.
      const mid = h / 2 - 1;
      let y = mid - between(0, 2);
      for (let x = margin; x < w / 2; x++) {
        const last = x === w / 2 - 1;
        const next = last ? mid : Math.max(mid - 2, Math.min(mid, y + between(-1, 1)));
        put(x, y, 'river');
        for (let yy = Math.min(y, next); yy <= Math.max(y, next); yy++) put(x, yy, 'river');
        y = next;
      }
      put(w / 2 - 1, h / 2, 'river'); // joins the two halves in the middle
    } else {
      // Down the middle, with a gentle meander.
      let x = w / 2 - 1 - between(0, 1);
      for (let y = margin; y < h - margin; y++) {
        x = Math.max(w / 2 - 3, Math.min(w / 2 - 1, x + between(-1, 1)));
        for (let xx = x; xx <= w / 2 - 1; xx++) put(xx, y, 'river');
      }
    }
  }

  // 3. Bases. The domain's armies: slot 1 (top-left) for duels and four corners, 1–3 down the west for 3 vs 3.
  const buildings: Pos[] = [];
  const free = (x: number, y: number, gap = 2) =>
    inside(x, y) && inDomain(x, y) && at(x, y) === 'plain'
    && x >= margin + 1 && y >= margin + 1 && x < w - margin - 1 && y < h - margin - 1
    && buildings.every(b => Math.max(Math.abs(b.x - x), Math.abs(b.y - y)) >= gap);
  const place = (terrain: TerrainId, slot: number, near: Pos | null, minD: number, maxD: number, ok: (x: number, y: number) => boolean = free) => {
    for (let tries = 0; tries < 400; tries++) {
      const x = near ? near.x + between(-maxD, maxD) : between(0, w - 1);
      const y = near ? near.y + between(-maxD, maxD) : between(0, h - 1);
      const d = near ? Math.abs(x - near.x) + Math.abs(y - near.y) : 99;
      if (d < minD || d > maxD || !ok(x, y)) continue;
      put(x, y, terrain, slot);
      buildings.push({ x, y });
      return { x, y };
    }
    return null;
  };
  const hqs: Array<{ pos: Pos; slot: number }> = [];
  if (kind === 'teams') {
    [0.2, 0.5, 0.8].forEach((f, i) => {
      const pos = { x: margin + between(1, 3), y: Math.round((h - 1) * f) + between(-1, 1) };
      put(pos.x, pos.y, 'hq', i + 1);
      buildings.push(pos);
      hqs.push({ pos, slot: i + 1 });
    });
  } else {
    const reach = kind === 'duel' ? [0.18, 0.12] : [0.12, 0.12];
    const pos = { x: margin + between(1, 1 + Math.round(w * reach[0])), y: margin + between(1, 1 + Math.round(h * reach[1])) };
    put(pos.x, pos.y, 'hq', 1);
    buildings.push(pos);
    hqs.push({ pos, slot: 1 });
  }
  for (const { pos, slot } of hqs) {
    const factories = kind === 'teams' ? 1 : 2;
    for (let i = 0; i < factories; i++) place('factory', slot, pos, 2, 4);
    for (let i = 0; i < (kind === 'teams' ? 1 : 2); i++) place('city', slot, pos, 2, 5);
    if (opts.air && !opts.sea) place('airfield', slot, pos, 2, 6);
    if (opts.sea) {
      // A port on the nearest coast, and an airfield.
      // (The shore row is off-limits to other buildings, so check it directly.)
      const coast = (x: number, y: number) => inside(x, y) && inDomain(x, y) && at(x, y) === 'plain'
        && buildings.every(b => Math.max(Math.abs(b.x - x), Math.abs(b.y - y)) >= 1)
        && [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => inside(x + dx, y + dy) && at(x + dx, y + dy) === 'sea');
      place('port', slot, pos, 1, 7, coast);
      place('airfield', slot, pos, 2, 6);
    }
  }

  // 4. Neutral buildings: cities spread over the domain, and a factory in the contested middle.
  const area = w * h / (kind === 'duel' ? 2 : kind === 'corners' ? 4 : 2);
  const cities = Math.round(area / (kind === 'teams' ? 22 : 24));
  const awayFromBases = (x: number, y: number) => free(x, y) && hqs.every(b => Math.abs(b.pos.x - x) + Math.abs(b.pos.y - y) >= 4);
  for (let i = 0; i < cities; i++) place('city', 0, null, 0, 99, awayFromBases);
  const contested = (x: number, y: number) => free(x, y) && (
    kind === 'duel' ? y >= h / 2 - 5 && y <= h / 2 - 2
      : kind === 'corners' ? x >= w / 2 - 4 && y >= h / 2 - 4
        : x >= w / 2 - 6 && x <= w / 2 - 3);
  place('factory', 0, null, 0, 99, contested);

  // 5. Roads: from each base to meeting points on the domain's edge, where the mirrored
  // copy picks them up (so lanes always join). Rivers get bridges where roads cross.
  const meet: Pos[] = [];
  if (kind === 'duel') {
    const y = h / 2 - 1;
    const lane = between(margin + 2, Math.max(margin + 2, w / 2 - 4));
    // (Far lanes first: the middle ones then join existing roads instead of doubling them.)
    for (const x of [w - 1 - lane, lane, w / 2 - 1, w / 2]) meet.push({ x, y });
  } else if (kind === 'corners') {
    const c = w / 2 - 1;
    const lane = between(margin + 3, Math.max(margin + 3, c - 3));
    meet.push({ x: c, y: c }, { x: c, y: lane }, { x: lane, y: c });
  } else {
    for (const { pos } of hqs) meet.push({ x: w / 2 - 1, y: pos.y });
    if (rand() < 0.5) meet.push({ x: w / 2 - 1, y: Math.round(h / 2) });
  }
  const own = (slot: number) => buildings.filter(b => g.owner[b.y * w + b.x] === slot && at(b.x, b.y) !== 'hq');
  for (const { pos, slot } of hqs) {
    for (const target of meet) layRoad(pos, target);
    for (const b of own(slot)) if (at(b.x, b.y) !== 'port') layRoad(pos, b);
  }
  // In the very middle of duels and four-corner maps, the mirrored lanes meet on a small square.
  if (kind !== 'teams') for (const [x, y] of [[w / 2 - 1, h / 2 - 1], [w / 2 - 1, h / 2]] as [number, number][]) {
    put(x, y, at(x, y) === 'river' || at(x, y) === 'bridge' ? 'bridge' : 'road');
  }

  function layRoad(from: Pos, to: Pos) {
    const path = route(from, to);
    for (const p of path) {
      const t = at(p.x, p.y);
      if (TERRAIN[t].property) continue;
      put(p.x, p.y, t === 'river' || t === 'bridge' ? 'bridge' : 'road');
    }
  }
  /** Cheapest path inside the domain, preferring existing roads and avoiding rough ground. */
  function route(from: Pos, to: Pos): Pos[] {
    const cost = (t: TerrainId) => t === 'road' || t === 'bridge' ? 0.6 : t === 'plain' ? 1 : t === 'forest' ? 3
      : t === 'river' ? 5 : t === 'mountain' ? 30 : TERRAIN[t].property ? 2 : Infinity;
    const key = (p: Pos) => p.y * w + p.x;
    const dist = new Map<number, number>([[key(from), 0]]);
    const prev = new Map<number, number>();
    const open: Array<[number, Pos]> = [[0, from]];
    while (open.length) {
      open.sort((a, b) => a[0] - b[0]);
      const [d, p] = open.shift()!;
      if (p.x === to.x && p.y === to.y) break;
      if (d > (dist.get(key(p)) ?? Infinity)) continue;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const n = { x: p.x + dx, y: p.y + dy };
        if (!inside(n.x, n.y) || !inDomain(n.x, n.y)) continue;
        // Roads cross the mirror line rather than running along it (the mirrored copy would
        // run right beside it, doubling the road), so the band next to it costs extra.
        const seam = kind === 'duel' ? n.y >= h / 2 - 2 : kind === 'teams' ? n.x >= w / 2 - 2 : n.x >= w / 2 - 2 || n.y >= h / 2 - 2;
        const c = cost(at(n.x, n.y)) + (seam ? 2.5 : 0) + (n.x === to.x && n.y === to.y ? 0 : rand() * 0.3);
        if (!Number.isFinite(c)) continue;
        const nd = d + c;
        if (nd < (dist.get(key(n)) ?? Infinity)) {
          dist.set(key(n), nd);
          prev.set(key(n), key(p));
          open.push([nd, n]);
        }
      }
    }
    const out: Pos[] = [];
    let k: number | undefined = key(to);
    if (!prev.has(k) && k !== key(from)) return out;
    while (k !== undefined) {
      out.unshift({ x: k % w, y: Math.floor(k / w) });
      k = prev.get(k);
    }
    return out;
  }

  // 6. Scenery on what's left: clumps of forest and short mountain ridges.
  const plain = (x: number, y: number) => inside(x, y) && inDomain(x, y) && at(x, y) === 'plain';
  /** A random spot in the part of the map being drawn (its mirror images get the rest). */
  const spot = () => {
    for (;;) {
      const p = { x: between(0, w - 1), y: between(0, h - 1) };
      if (inDomain(p.x, p.y)) return p;
    }
  };
  const forestClumps = Math.round(area / 14), ridges = Math.round(area / 45);
  for (let i = 0; i < forestClumps; i++) {
    const c = spot();
    for (let j = between(1, 4); j > 0; j--) {
      const x = c.x + between(-1, 1), y = c.y + between(-1, 1);
      if (plain(x, y)) put(x, y, 'forest');
    }
  }
  for (let i = 0; i < ridges; i++) {
    let { x, y } = spot();
    const [dx, dy] = rand() < 0.5 ? [1, 0] : [0, 1];
    for (let j = between(2, 4); j > 0; j--, x += dx, y += dy) {
      // Keep mountains off the tiles right next to buildings, so no building gets walled in.
      const nextToBuilding = buildings.some(b => Math.abs(b.x - x) + Math.abs(b.y - y) <= 1);
      if (plain(x, y) && !nextToBuilding) put(x, y, 'mountain');
    }
  }

  const map = fromGrid(g);
  const label = kind === 'duel' ? '1v1' : kind === 'corners' ? '2–4P' : '3v3';
  return { ...map, id: `random-${opts.seed}`, name: `Random ${label} #${opts.seed % 10000}` };
}

// ---------------------------------------------------------------- checking a roll

/** Why this roll isn't good enough to play, or null if it is. */
export function problemWith(map: MapDef, opts: RandomMapOptions): string | null {
  const bad = checkMap(map);
  if (bad) return bad;
  const h = map.terrain.length, w = map.terrain[0].length;
  const byChar = new Map(Object.entries(TERRAIN).map(([id, t]) => [t.char, id as TerrainId]));
  const terrain = map.terrain.flatMap(r => [...r].map(c => byChar.get(c)!));
  const owner = map.owners.flatMap(r => [...r].map(c => Number(c) || 0));
  const distances = (from: number, moveType: MoveType) => {
    const d = new Array<number>(w * h).fill(Infinity);
    d[from] = 0;
    const open = [from];
    while (open.length) {
      open.sort((a, b) => d[a] - d[b]);
      const i = open.shift()!;
      const x = i % w, y = Math.floor(i / w);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const n = ny * w + nx, c = TERRAIN[terrain[n]].cost[moveType];
        if (c >= BLOCKED || d[i] + c >= d[n]) continue;
        d[n] = d[i] + c;
        open.push(n);
      }
    }
    return d;
  };
  const props = terrain.map((t, i) => (TERRAIN[t].property ? i : -1)).filter(i => i >= 0);
  const factories = terrain.map((t, i) => (t === 'factory' && owner[i] ? i : -1)).filter(i => i >= 0);
  // Every army starts with exactly the same buildings (a crowded roll can't fit one in somewhere).
  const kit = new Map<number, string>();
  terrain.forEach((t, i) => { if (owner[i]) kit.set(owner[i], (kit.get(owner[i]) ?? '') + TERRAIN[t].char); });
  const kits = [...kit.values()].map(k => [...k].sort().join(''));
  if (kits.some(k => k !== kits[0])) return 'armies start with different buildings';
  // Every army's factories reach every building over land, with tanks and on foot.
  for (const f of factories) {
    for (const moveType of ['treads', 'foot'] as MoveType[]) {
      const d = distances(f, moveType);
      if (props.some(p => terrain[p] !== 'port' && !Number.isFinite(d[p]))) return `a building can't be reached by ${moveType}`;
    }
  }
  // Bases far enough apart that nobody is rushed on day 1.
  const hqs = terrain.map((t, i) => (t === 'hq' ? i : -1)).filter(i => i >= 0);
  const minGap = opts.players === 2 ? w * 0.9 : w * 0.5;
  for (const a of hqs) {
    const d = distances(a, 'treads');
    for (const b of hqs) {
      if (a === b || (opts.players === 6 && (a % w < w / 2) === (b % w < w / 2))) continue; // (teammates may be close)
      if (d[b] < minGap) return 'bases too close';
    }
  }
  return null;
}
