/** Custom Map Library, canonical hashing (for xN dedup & weights), and
 *  random-map preset/constraint configuration for Killfield TAS.
 *
 *  Cell layout matches the Rust WASM engine exactly:
 *    column-major index = x * height + y
 *    cell = [ground(0|1), bottom_wall(0|1), left_wall(0|1)]
 *  Outer perimeter walls and walls bordering missing/hole cells (`ground === 0`)
 *  are derived automatically by both the editor and the engine.
 */
import { sanitizeColour, MAP_DEFAULTS } from './theme-palette.js?v=tas-release-20261225a';

export const MAP_LIBRARY_STORAGE_KEY = 'killfield-map-library-v1';
export const MAP_LIBRARY_VERSION = 1;
export const MAX_CUSTOM_MAP_W = 16;
export const MAX_CUSTOM_MAP_H = 10;
export const AI_MAX_MAP_W = 12;
export const AI_MAX_MAP_H = 10;
export const MIN_CUSTOM_MAP_W = 2;
export const MIN_CUSTOM_MAP_H = 2;

export function isMapOversizedForAi(map) {
  return Boolean(map && (map.width > AI_MAX_MAP_W || map.height > AI_MAX_MAP_H));
}

export function hasMapHoles(map) {
  if (!map?.cells || !map.width || !map.height) return false;
  for (let i = 0; i < map.width * map.height; i++) {
    if (!map.cells[i]?.[0]) return true;
  }
  return false;
}

/** Complete a holed / non-rectangular custom map into a full solid rectangle
 *  while preserving EVERY original exterior wall so the playable arena and all
 *  original walls stay completely unchanged (allowing neural observer AIs to run). */
export function completeMapToRectangle(map) {
  if (!map || !Array.isArray(map.cells) || !map.width || !map.height) {
    return { map: map ? cloneMapData(map) : null, addedTiles: [] };
  }
  const out = cloneMapData(map);
  const w = out.width;
  const h = out.height;
  const origGround = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) origGround[i] = out.cells[i]?.[0] ? 1 : 0;
  const wasOrig = (gx, gy) => gx >= 0 && gx < w && gy >= 0 && gy < h && origGround[gx * h + gy] === 1;

  const addedTiles = [];
  for (let gx = 0; gx < w; gx++) {
    for (let gy = 0; gy < h; gy++) {
      const idx = gx * h + gy;
      if (origGround[idx]) continue;
      out.cells[idx] = [1, 0, 0];
      addedTiles.push([gx, gy]);
      // Convert every former exterior perimeter wall bordering this hole into an explicit interior wall.
      if (wasOrig(gx, gy - 1)) out.cells[gx * h + (gy - 1)][1] = 1;
      if (wasOrig(gx, gy + 1)) out.cells[gx * h + gy][1] = 1;
      if (wasOrig(gx - 1, gy)) out.cells[gx * h + gy][2] = 1;
      if (wasOrig(gx + 1, gy)) out.cells[(gx + 1) * h + gy][2] = 1;
    }
  }
  if (addedTiles.length) out.updatedAt = Date.now();
  return { map: out, addedTiles };
}

export const DEFAULT_RANDOM_CONFIG = Object.freeze({
  enabled: false,
  includeInPool: true,
  weight: 1,
  floorColors: ['#efede8'],
  wallColors: ['#3f4550'],
  useThemeColors: true,
  constraints: {
    minW: 4,
    maxW: 12,
    minH: 4,
    maxH: 10,
    wallDensity: 50,
    minSpawnDist: 0,
    removeDeadEnds: 0,
    symmetric: false,
  },
});

export const MAP_GEN_MODES = Object.freeze(['seed', 'list-seq', 'list-rand']);

function clampInt(v, min, max, fallback) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function makeId(prefix = 'map') {
  const rand = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

/** Deep clone helper safe for plain JSON map records. */
export function cloneMapData(map) {
  return JSON.parse(JSON.stringify(map));
}

/** Create an empty solid grid with no interior walls. */
export function createBlankMap({
  width = 6,
  height = 4,
  name = '',
  group = '',
  defaultFloor = MAP_DEFAULTS.light.arenaGround,
  defaultWall = MAP_DEFAULTS.light.arenaWall,
} = {}) {
  const w = clampInt(width, MIN_CUSTOM_MAP_W, MAX_CUSTOM_MAP_W, 6);
  const h = clampInt(height, MIN_CUSTOM_MAP_H, MAX_CUSTOM_MAP_H, 4);
  const cells = Array.from({ length: w * h }, () => [1, 0, 0]);
  const now = Date.now();
  return {
    id: makeId(),
    name: String(name || '').trim().slice(0, 80),
    group: String(group || '').trim().slice(0, 40),
    archived: false,
    weight: 1,
    createdAt: now,
    updatedAt: now,
    width: w,
    height: h,
    cells,
    tankSpawns: [],
    colours: {
      defaultFloor: sanitizeColour(defaultFloor) ?? MAP_DEFAULTS.light.arenaGround,
      defaultWall: sanitizeColour(defaultWall) ?? MAP_DEFAULTS.light.arenaWall,
      floorCells: {},
      wallSegments: {},
    },
  };
}

/** Normalize any untrusted map object (import / storage / editor snapshot). */
export function sanitizeMapEntry(raw, { preserveId = true } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const rawW = Math.floor(Number(raw.width));
  const rawH = Math.floor(Number(raw.height));
  if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW < MIN_CUSTOM_MAP_W || rawH < MIN_CUSTOM_MAP_H) return null;
  if (!Array.isArray(raw.cells) || raw.cells.length !== rawW * rawH) return null;
  const w = Math.min(rawW, MAX_CUSTOM_MAP_W);
  const h = Math.min(rawH, MAX_CUSTOM_MAP_H);
  const needed = w * h;
  const cells = new Array(needed);
  for (let gx = 0; gx < w; gx++) {
    for (let gy = 0; gy < h; gy++) {
      const c = raw.cells[gx * rawH + gy];
      if (!Array.isArray(c) || c.length < 3) return null;
      cells[gx * h + gy] = [
        c[0] ? 1 : 0,
        gy + 1 < h && c[1] ? 1 : 0,
        gx > 0 && c[2] ? 1 : 0,
      ];
    }
  }
  const tankSpawns = [];
  if (Array.isArray(raw.tankSpawns)) {
    const maxSpawns = w * h;
    for (const sp of raw.tankSpawns) {
      if (tankSpawns.length >= maxSpawns) break;
      if (!sp || typeof sp !== 'object') continue;
      const sx = Number(sp.x);
      const sy = Number(sp.y);
      if (!Number.isInteger(sx) || !Number.isInteger(sy) || sx < 0 || sx >= w || sy < 0 || sy >= h) continue;
      const x = sx;
      const y = sy;
      if (!cells[x * h + y][0]) continue;
      if (tankSpawns.some((e) => e.x === x && e.y === y)) continue;
      const role = sp.role === 'red' || sp.role === 'black' ? sp.role : 'auto';
      const baseRaw = Number(sp.baseAngle);
      const baseAngle = Number.isFinite(baseRaw) ? (((Math.round(baseRaw) % 360) + 360) % 360) : 0;
      const spreadRaw = Number(sp.angleSpread);
      const angleSpread = Number.isFinite(spreadRaw) ? Math.max(0, Math.min(360, Math.round(spreadRaw))) : 360;
      tankSpawns.push({ x, y, role, baseAngle, angleSpread });
    }
  }
  const floorCells = {};
  if (raw.colours?.floorCells && typeof raw.colours.floorCells === 'object') {
    for (const [key, val] of Object.entries(raw.colours.floorCells)) {
      const m = /^(\d+),(\d+)$/.exec(key);
      const col = sanitizeColour(val);
      if (!m || !col) continue;
      const gx = Number(m[1]), gy = Number(m[2]);
      if (gx >= 0 && gx < w && gy >= 0 && gy < h && cells[gx * h + gy][0]) {
        floorCells[`${gx},${gy}`] = col;
      }
    }
  }
  const wallSegments = {};
  if (raw.colours?.wallSegments && typeof raw.colours.wallSegments === 'object') {
    for (const [key, val] of Object.entries(raw.colours.wallSegments)) {
      const m = /^(h|v):(-?\d+):(-?\d+)$/.exec(key);
      const col = sanitizeColour(val);
      if (!m || !col) continue;
      const ori = m[1], gx = Number(m[2]), gy = Number(m[3]);
      // Allow top perimeter horizontal walls (gy === -1) and right perimeter vertical walls (gx === w).
      const inBounds = ori === 'h'
        ? (gx >= 0 && gx < w && gy >= -1 && gy < h)
        : (gx >= 0 && gx <= w && gy >= 0 && gy < h);
      if (inBounds) {
        wallSegments[`${ori}:${gx}:${gy}`] = col;
      }
    }
  }
  const weightRaw = Number(raw.weight);
  const weight = Number.isFinite(weightRaw) && weightRaw >= 0 ? Math.min(1000, Math.round(weightRaw * 100) / 100) : 1;
  const now = Date.now();
  const hasExplicitDefaultFloor = sanitizeColour(raw.colours?.defaultFloor);
  const hasExplicitDefaultWall = sanitizeColour(raw.colours?.defaultWall);
  return {
    id: preserveId && typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : makeId(),
    name: String(raw.name ?? '').trim().slice(0, 80),
    group: String(raw.group ?? '').trim().slice(0, 40),
    archived: Boolean(raw.archived),
    weight: weight === 0 ? 1 : weight,
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : now,
    width: w,
    height: h,
    cells,
    tankSpawns,
    colours: {
      defaultFloor: hasExplicitDefaultFloor ?? MAP_DEFAULTS.light.arenaGround,
      defaultWall: hasExplicitDefaultWall ?? MAP_DEFAULTS.light.arenaWall,
      floorCells,
      wallSegments,
    },
    ...(raw.useThemeColors ? { useThemeColors: true } : {}),
  };
}

/** Deterministic geometry + colour fingerprint so identical maps collapse to `×N`. */
export function canonicalMapHash(map) {
  if (!map || !Array.isArray(map.cells)) return '';
  const w = map.width;
  const h = map.height;
  // Normalize irrelevant interior walls adjacent to holes/borders so equivalent visuals hash identically.
  const normCells = map.cells.map((c, idx) => {
    const gx = Math.floor(idx / h);
    const gy = idx % h;
    const here = c[0] ? 1 : 0;
    const bottom = here && gy + 1 < h && map.cells[gx * h + (gy + 1)]?.[0] ? (c[1] ? 1 : 0) : 0;
    const left = here && gx > 0 && map.cells[(gx - 1) * h + gy]?.[0] ? (c[2] ? 1 : 0) : 0;
    return `${here}${bottom}${left}`;
  }).join('');
  const spawns = (map.tankSpawns ?? [])
    .map((s) => {
      const spread = Number.isFinite(Number(s.angleSpread)) ? Math.max(0, Math.min(360, Math.round(Number(s.angleSpread)))) : 360;
      const base = spread >= 360 ? 0 : (((Math.round(Number(s.baseAngle) || 0) % 360) + 360) % 360);
      return `${s.x},${s.y}:${s.role ?? 'auto'}:${base}:${spread}`;
    })
    .sort()
    .join('|');
  const fc = Object.entries(map.colours?.floorCells ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v.toLowerCase()}`)
    .join(',');
  const ws = Object.entries(map.colours?.wallSegments ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v.toLowerCase()}`)
    .join(',');
  const df = (map.colours?.defaultFloor ?? '').toLowerCase();
  const dw = (map.colours?.defaultWall ?? '').toLowerCase();
  const raw = `${w}x${h}|${normCells}|S:${spawns}|F:${df}:${fc}|W:${dw}:${ws}|T:${map.useThemeColors ? 1 : 0}`;
  // Fast 64-bit-ish dual FNV-1a hex digest.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ (ch + (i & 31)), 2246822519) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/** Playability analysis faithfully mirroring TankTrouble's CustomMazeUtils.analyse:
 *  - Unlimited candidate tank spawns are allowed (1 per solid tile).
 *  - Partition ALL solid tiles into connected components (`areas`).
 *  - Every spawn must belong to the SAME connected area, and that area must have >= 2 tiles.
 *  - An isolated 1-tile pocket with NO spawn is only a non-fatal `disconnected_tiles` warning,
 *    never a false `enclosed_spawn`. */
export function analyseCustomMap(map) {
  const warnings = [];
  if (!map || !Array.isArray(map.cells)) {
    return { ok: false, solidCount: 0, reachableCount: 0, spawnCount: 0, warnings: ['invalid'] };
  }
  const { width: w, height: h, cells } = map;
  const hasGround = (gx, gy) => gx >= 0 && gx < w && gy >= 0 && gy < h && !!cells[gx * h + gy]?.[0];
  let solidCount = 0;
  for (let gx = 0; gx < w; gx++) {
    for (let gy = 0; gy < h; gy++) {
      if (hasGround(gx, gy)) solidCount++;
    }
  }
  if (solidCount < 2) {
    warnings.push('too_small');
    return { ok: false, solidCount, reachableCount: solidCount, spawnCount: 0, warnings };
  }

  const areaId = new Int32Array(w * h).fill(-1);
  const areas = [];
  for (let gx = 0; gx < w; gx++) {
    for (let gy = 0; gy < h; gy++) {
      const idx = gx * h + gy;
      if (!hasGround(gx, gy) || areaId[idx] !== -1) continue;
      const id = areas.length;
      const stack = [[gx, gy]];
      areaId[idx] = id;
      let count = 0;
      while (stack.length) {
        const [cx, cy] = stack.pop();
        count++;
        const cur = cells[cx * h + cy];
        if (cx > 0 && hasGround(cx - 1, cy) && !cur[2] && areaId[(cx - 1) * h + cy] === -1) {
          areaId[(cx - 1) * h + cy] = id; stack.push([cx - 1, cy]);
        }
        if (cx + 1 < w && hasGround(cx + 1, cy) && !cells[(cx + 1) * h + cy][2] && areaId[(cx + 1) * h + cy] === -1) {
          areaId[(cx + 1) * h + cy] = id; stack.push([cx + 1, cy]);
        }
        if (cy > 0 && hasGround(cx, cy - 1) && !cells[cx * h + (cy - 1)][1] && areaId[cx * h + (cy - 1)] === -1) {
          areaId[cx * h + (cy - 1)] = id; stack.push([cx, cy - 1]);
        }
        if (cy + 1 < h && hasGround(cx, cy + 1) && !cur[1] && areaId[cx * h + (cy + 1)] === -1) {
          areaId[cx * h + (cy + 1)] = id; stack.push([cx, cy + 1]);
        }
      }
      areas.push({ id, count, spawns: [] });
    }
  }

  const spawns = (map.tankSpawns ?? []).filter((s) => hasGround(s.x, s.y));
  const spawnAreas = new Set();
  for (const sp of spawns) {
    const id = areaId[sp.x * h + sp.y];
    if (id >= 0) {
      areas[id].spawns.push(sp);
      spawnAreas.add(id);
    }
  }

  const primaryArea = spawnAreas.size > 0
    ? areas[[...spawnAreas].sort((a, b) => areas[b].count - areas[a].count)[0]]
    : [...areas].sort((a, b) => b.count - a.count)[0];
  const reachableCount = primaryArea?.count ?? 0;

  // Enclosed spawn check: ANY spawn sitting in a 1-tile sealed box is fatal.
  let hasEnclosedSpawn = false;
  for (const id of spawnAreas) {
    if (areas[id].count < 2) { hasEnclosedSpawn = true; break; }
  }
  if (hasEnclosedSpawn) warnings.push('enclosed_spawn');
  if (spawnAreas.size > 1) warnings.push('spawns_disconnected');
  if (spawnAreas.size === 0 && reachableCount < 2) warnings.push('too_small');
  if (spawnAreas.size > 0 && reachableCount < solidCount) warnings.push('disconnected_tiles');
  if (spawns.length === 1) warnings.push('single_spawn');
  const holes = hasMapHoles(map);
  if (isMapOversizedForAi(map)) warnings.push('oversized_ai');
  if (holes) warnings.push('has_holes');

  const fatal = warnings.includes('too_small') || warnings.includes('enclosed_spawn') || warnings.includes('spawns_disconnected');
  return { ok: !fatal, solidCount, reachableCount, spawnCount: spawns.length, areaCount: areas.length, oversizedAi: isMapOversizedForAi(map), hasHoles: holes, warnings };
}

/** Deterministically pick 2 distinct valid spawn candidates for (seat0, seat1)
 *  respecting red/black/auto role hints across unlimited candidate spawns. */
export function pickCustomSpawnPair(map, seatRoles = ['red', 'black'], rng = Math.random) {
  const candidates = (map?.tankSpawns ?? []).filter((sp) => {
    const idx = sp.x * map.height + sp.y;
    return sp.x >= 0 && sp.x < map.width && sp.y >= 0 && sp.y < map.height && !!map.cells[idx]?.[0];
  });
  if (!candidates.length) {
    // If the map has disconnected sealed pockets (e.g. after Complete-to-Rectangle) and the
    // engine's default fallback cell (first solid cell in column-major order) is NOT in the
    // largest connected component, pick two distinct cells from the largest playable area so
    // tanks never spawn trapped inside sealed padding corners.
    const w = map?.width ?? 0;
    const h = map?.height ?? 0;
    const cells = map?.cells;
    if (w > 0 && h > 0 && Array.isArray(cells) && cells.length === w * h) {
      const hasG = (gx, gy) => gx >= 0 && gx < w && gy >= 0 && gy < h && !!cells[gx * h + gy]?.[0];
      const areaId = new Int32Array(w * h).fill(-1);
      const areas = [];
      let firstSolidIdx = -1;
      for (let gx = 0; gx < w; gx++) {
        for (let gy = 0; gy < h; gy++) {
          const idx = gx * h + gy;
          if (!hasG(gx, gy)) continue;
          if (firstSolidIdx === -1) firstSolidIdx = idx;
          if (areaId[idx] !== -1) continue;
          const id = areas.length;
          const members = [];
          const stack = [[gx, gy]];
          areaId[idx] = id;
          while (stack.length) {
            const [cx, cy] = stack.pop();
            members.push([cx, cy]);
            const cur = cells[cx * h + cy];
            if (cx > 0 && hasG(cx - 1, cy) && !cur[2] && areaId[(cx - 1) * h + cy] === -1) {
              areaId[(cx - 1) * h + cy] = id; stack.push([cx - 1, cy]);
            }
            if (cx + 1 < w && hasG(cx + 1, cy) && !cells[(cx + 1) * h + cy][2] && areaId[(cx + 1) * h + cy] === -1) {
              areaId[(cx + 1) * h + cy] = id; stack.push([cx + 1, cy]);
            }
            if (cy > 0 && hasG(cx, cy - 1) && !cells[cx * h + (cy - 1)][1] && areaId[cx * h + (cy - 1)] === -1) {
              areaId[cx * h + (cy - 1)] = id; stack.push([cx, cy - 1]);
            }
            if (cy + 1 < h && hasG(cx, cy + 1) && !cur[1] && areaId[cx * h + (cy + 1)] === -1) {
              areaId[cx * h + (cy + 1)] = id; stack.push([cx, cy + 1]);
            }
          }
          areas.push({ id, members });
        }
      }
      if (areas.length > 1 && firstSolidIdx >= 0) {
        let best = areas[0];
        for (const a of areas) {
          if (a.members.length > best.members.length) best = a;
        }
        if (areaId[firstSolidIdx] !== best.id && best.members.length >= 2) {
          const i0 = Math.floor(rng() * best.members.length) % best.members.length;
          let i1 = Math.floor(rng() * (best.members.length - 1)) % (best.members.length - 1);
          if (i1 >= i0) i1 += 1;
          const [x0, y0] = best.members[i0];
          const [x1, y1] = best.members[i1];
          return [
            { x: x0, y: y0, role: 'auto', baseAngle: 0, angleSpread: 360 },
            { x: x1, y: y1, role: 'auto', baseAngle: 0, angleSpread: 360 },
          ];
        }
      }
    }
    return [null, null];
  }
  const shuffle = (arr) => {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  const r0 = seatRoles[0] === 'black' ? 'black' : 'red';
  const r1 = seatRoles[1] === 'red' ? 'red' : 'black';
  const byRole = (role) => shuffle(candidates.filter((s) => s.role === role));
  const autos = shuffle(candidates.filter((s) => s.role !== 'red' && s.role !== 'black'));
  const pools = [byRole(r0), byRole(r1)];
  let s0 = pools[0].shift() ?? null;
  let s1 = pools[1].shift() ?? null;
  const used = new Set([s0, s1].filter(Boolean));
  const takeUnused = (list) => {
    while (list.length) {
      const pick = list.shift();
      if (!used.has(pick)) { used.add(pick); return pick; }
    }
    return null;
  };
  if (!s0) s0 = takeUnused(autos);
  if (!s1) s1 = takeUnused(autos);
  if (!s0) s0 = takeUnused(shuffle(candidates));
  if (!s1) s1 = takeUnused(shuffle(candidates));
  return [s0, s1];
}

/** Read current maze cells straight from WASM via `kf_tas_maze_cells_len` / `kf_tas_read_maze_cells`. */
export function readMazeFromWasm(wasm, handle, width, height, { floorColor, wallColor } = {}) {
  const w = clampInt(width, MIN_CUSTOM_MAP_W, MAX_CUSTOM_MAP_W, 0);
  const h = clampInt(height, MIN_CUSTOM_MAP_H, MAX_CUSTOM_MAP_H, 0);
  if (!w || !h || !wasm || !handle) return null;
  if (typeof wasm.kf_tas_read_maze_cells !== 'function' || typeof wasm.kf_tas_maze_cells_len !== 'function') {
    return null;
  }
  const needed = wasm.kf_tas_maze_cells_len(handle);
  if (needed < w * h * 3) return null;
  // Borrow the tail of scratch? No, SCRATCH is only 64 f32 (256 B); max maze is 16*10*3 = 480 B.
  // Use kf_scratch_ptr? Wait: max 480 B exceeds 256 B! If we read via wall segments in render buffer
  // OR allocate in JS? No allocator exported — so check if buf exceeds SCRATCH, fall back to wall buffer!
  const ptrFn = typeof wasm.kf_tas_maze_scratch_ptr === 'function' ? wasm.kf_tas_maze_scratch_ptr : wasm.kf_scratch_ptr;
  const maxBytes = typeof wasm.kf_tas_maze_scratch_ptr === 'function' ? 512 : 256;
  if (needed <= maxBytes && typeof ptrFn === 'function') {
    const ptr = ptrFn();
    const written = wasm.kf_tas_read_maze_cells(handle, ptr, maxBytes);
    if (written === w * h * 3) {
      const bytes = new Uint8Array(wasm.memory.buffer, ptr, written);
      const cells = [];
      for (let i = 0; i < w * h; i++) {
        cells.push([bytes[i * 3] ? 1 : 0, bytes[i * 3 + 1] ? 1 : 0, bytes[i * 3 + 2] ? 1 : 0]);
      }
      return sanitizeMapEntry({
        width: w,
        height: h,
        cells,
        colours: {
          defaultFloor: floorColor ?? MAP_DEFAULTS.light.arenaGround,
          defaultWall: wallColor ?? MAP_DEFAULTS.light.arenaWall,
        },
        useThemeColors: true,
      }, { preserveId: false });
    }
  }
  return null;
}

/** Exact integer fallback: reconstruct `[ground, bottom, left]` from render buffer wall segments. */
export function fromEngineRenderBuffer(buf, { floorColor, wallColor, name = '' } = {}) {
  if (!buf || buf.length < 138) return null;
  const w = Math.round(buf[0]);
  const h = Math.round(buf[1]);
  const scale = buf[2];
  const nWalls = Math.round(buf[5]);
  if (w < MIN_CUSTOM_MAP_W || w > MAX_CUSTOM_MAP_W || h < MIN_CUSTOM_MAP_H || h > MAX_CUSTOM_MAP_H) return null;
  if (!(scale > 0)) return null;
  const cells = Array.from({ length: w * h }, () => [1, 0, 0]);
  const header = 18 + 12 * 10;
  for (let i = 0; i < nWalls; i++) {
    const p = header + i * 4;
    if (p + 3 >= buf.length) break;
    const x1 = buf[p], y1 = buf[p + 1], x2 = buf[p + 2], y2 = buf[p + 3];
    const isH = Math.abs(y1 - y2) < 0.5;
    const isV = Math.abs(x1 - x2) < 0.5;
    if (isH) {
      const gx = Math.round(Math.min(x1, x2) / scale);
      const lineY = Math.round(y1 / scale);
      if (gx >= 0 && gx < w && lineY > 0 && lineY < h) {
        cells[gx * h + (lineY - 1)][1] = 1;
      }
    } else if (isV) {
      const lineX = Math.round(x1 / scale);
      const gy = Math.round(Math.min(y1, y2) / scale);
      if (lineX > 0 && lineX < w && gy >= 0 && gy < h) {
        cells[lineX * h + gy][2] = 1;
      }
    }
  }
  return sanitizeMapEntry({
    name,
    width: w,
    height: h,
    cells,
    colours: {
      defaultFloor: floorColor ?? MAP_DEFAULTS.light.arenaGround,
      defaultWall: wallColor ?? MAP_DEFAULTS.light.arenaWall,
    },
    useThemeColors: true,
  }, { preserveId: false });
}

/** Flat Uint8Array (`w * h * 3`) ready for `kf_tas_set_custom_maze`. */
export function toEngineCellBytes(map) {
  const { width: w, height: h, cells } = map;
  const out = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const c = cells[i] ?? [0, 0, 0];
    out[i * 3] = c[0] ? 1 : 0;
    out[i * 3 + 1] = c[1] ? 1 : 0;
    out[i * 3 + 2] = c[2] ? 1 : 0;
  }
  return out;
}

/** Resize grid cleanly keeping overlapping tiles & walls. */
export function resizeCustomMap(map, nextW, nextH) {
  const w = clampInt(nextW, MIN_CUSTOM_MAP_W, MAX_CUSTOM_MAP_W, map.width);
  const h = clampInt(nextH, MIN_CUSTOM_MAP_H, MAX_CUSTOM_MAP_H, map.height);
  const nextCells = Array.from({ length: w * h }, () => [1, 0, 0]);
  const copyW = Math.min(w, map.width);
  const copyH = Math.min(h, map.height);
  for (let gx = 0; gx < copyW; gx++) {
    for (let gy = 0; gy < copyH; gy++) {
      const src = map.cells[gx * map.height + gy];
      nextCells[gx * h + gy] = [
        src[0] ? 1 : 0,
        gy + 1 < h ? (src[1] ? 1 : 0) : 0,
        gx > 0 ? (src[2] ? 1 : 0) : 0,
      ];
    }
  }
  const floorCells = {};
  for (const [k, v] of Object.entries(map.colours?.floorCells ?? {})) {
    const [sx, sy] = k.split(',').map(Number);
    if (sx < w && sy < h && nextCells[sx * h + sy][0]) floorCells[k] = v;
  }
  const wallSegments = {};
  for (const [k, v] of Object.entries(map.colours?.wallSegments ?? {})) {
    const [, sx, sy] = k.split(':');
    const gx = Number(sx), gy = Number(sy);
    if (gx < w && gy < h) wallSegments[k] = v;
  }
  const tankSpawns = (map.tankSpawns ?? []).filter((s) => s.x < w && s.y < h && nextCells[s.x * h + s.y][0]);
  return {
    ...map,
    width: w,
    height: h,
    cells: nextCells,
    tankSpawns,
    colours: { ...map.colours, floorCells, wallSegments },
    updatedAt: Date.now(),
  };
}

export function sanitizeRandomConfig(raw) {
  const base = cloneMapData(DEFAULT_RANDOM_CONFIG);
  if (!raw || typeof raw !== 'object') return base;
  base.includeInPool = typeof raw.includeInPool === 'boolean' ? raw.includeInPool : true;
  base.enabled = Boolean(raw.enabled);
  const w = Number(raw.weight);
  base.weight = Number.isFinite(w) && w > 0 ? Math.min(1000, Math.round(w * 100) / 100) : 1;
  base.useThemeColors = typeof raw.useThemeColors === 'boolean' ? raw.useThemeColors : true;
  if (Array.isArray(raw.floorColors)) {
    const list = raw.floorColors.map(sanitizeColour).filter(Boolean);
    if (list.length) base.floorColors = [...new Set(list)];
  }
  if (Array.isArray(raw.wallColors)) {
    const list = raw.wallColors.map(sanitizeColour).filter(Boolean);
    if (list.length) base.wallColors = [...new Set(list)];
  }
  const c = raw.constraints ?? {};
  const minW = clampInt(c.minW, 3, 16, 4);
  const maxW = clampInt(c.maxW, minW, 16, Math.max(minW, 12));
  const minH = clampInt(c.minH, 3, 10, 4);
  const maxH = clampInt(c.maxH, minH, 10, Math.max(minH, 10));
  base.constraints = {
    minW,
    maxW,
    minH,
    maxH,
    wallDensity: clampInt(c.wallDensity, 0, 100, 50),
    minSpawnDist: clampInt(c.minSpawnDist, 0, 24, 0),
    removeDeadEnds: clampInt(c.removeDeadEnds, 0, 100, 0),
    symmetric: Boolean(c.symmetric),
  };
  return base;
}

export function filterMapsByGroup(maps, group = '', { includeArchived = false } = {}) {
  return (maps ?? []).filter((m) => {
    if (!includeArchived && m.archived) return false;
    if (!group || group === '__all__') return true;
    if (group === '__ungrouped__') return !m.group;
    return m.group === group;
  });
}

/** Merge identical maps (same canonical geometry + colours) into grouped rows with `count` (`×N`). */
export function groupIdenticalMaps(maps, { includeArchived = false, separateGroups = false } = {}) {
  const groups = new Map();
  for (const map of maps) {
    if (!includeArchived && map.archived) continue;
    const hash = canonicalMapHash(map);
    const key = separateGroups ? `${map.group || ''}\0${hash}` : hash;
    if (!groups.has(key)) {
      groups.set(key, {
        hash,
        key,
        representative: map,
        ids: [map.id],
        count: 1,
        totalWeight: Number(map.weight) || 1,
        entries: [map],
      });
    } else {
      const g = groups.get(key);
      g.ids.push(map.id);
      g.count += 1;
      g.totalWeight += Number(map.weight) || 1;
      g.entries.push(map);
    }
  }
  return [...groups.values()];
}

/** Compute normalized selection probabilities (%) for every active pool item (including optional random entry). */
export function computePoolProbabilities(maps, randomConfig = null, { group = '' } = {}) {
  const scoped = filterMapsByGroup(maps, group, { includeArchived: false });
  const grouped = groupIdenticalMaps(scoped, { includeArchived: false });
  const items = grouped.map((g) => ({
    kind: 'custom',
    hash: g.hash,
    id: g.representative.id,
    weight: Math.max(0, g.totalWeight),
    count: g.count,
  }));
  const includeRandom = (!group || group === '__all__') && randomConfig?.includeInPool && (randomConfig.weight ?? 0) > 0;
  if (includeRandom) {
    items.push({ kind: 'random', hash: '__random__', id: '__random__', weight: Number(randomConfig.weight), count: 1 });
  }
  const sum = items.reduce((acc, item) => acc + item.weight, 0);
  const probs = new Map();
  for (const item of items) {
    probs.set(item.hash, sum > 0 ? (item.weight / sum) * 100 : 0);
  }
  return probs;
}

/** Draw the next map spec according to map generation mode (`seed` | `list-seq` | `list-rand`) and optional group filter. */
export function pickNextMapFromPool({ mode = 'seed', index = 0, maps = [], randomConfig = null, group = '', rng = Math.random } = {}) {
  if (mode === 'seed') return { kind: 'seed' };
  const scoped = filterMapsByGroup(maps, group, { includeArchived: false });
  const grouped = groupIdenticalMaps(scoped, { includeArchived: false });
  const pool = grouped.map((g) => ({ kind: 'custom', map: g.representative, weight: Math.max(0.01, g.totalWeight) }));
  const includeRandom = (!group || group === '__all__') && randomConfig?.includeInPool && (randomConfig.weight ?? 0) > 0;
  if (includeRandom) {
    pool.push({ kind: 'random', randomConfig, weight: Number(randomConfig.weight) });
  }
  if (!pool.length) return { kind: 'seed' };
  if (mode === 'list-seq') {
    const slot = pool[((index % pool.length) + pool.length) % pool.length];
    return slot;
  }
  // list-rand: weighted random
  const total = pool.reduce((acc, entry) => acc + entry.weight, 0);
  let r = rng() * total;
  for (const entry of pool) {
    r -= entry.weight;
    if (r <= 0) return entry;
  }
  return pool[pool.length - 1];
}

export class MapLibrary {
  constructor(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
    this.storage = storage;
    this.maps = [];
    this.groupNames = [];
    this.randomConfig = sanitizeRandomConfig(null);
    this.genMode = 'seed';
    this.genGroup = '';
    this.genOrder = 'seq';
    this.listeners = new Set();
    this.load();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) fn(this);
  }

  load() {
    try {
      const rawText = this.storage?.getItem(MAP_LIBRARY_STORAGE_KEY);
      if (!rawText) return;
      const parsed = JSON.parse(rawText);
      if (Array.isArray(parsed?.maps)) {
        this.maps = parsed.maps.map((m) => sanitizeMapEntry(m)).filter(Boolean);
      }
      if (Array.isArray(parsed?.groupNames)) {
        this.groupNames = [...new Set(parsed.groupNames.map((g) => String(g ?? '').trim().slice(0, 40)).filter(Boolean))];
      }
      if (parsed?.randomConfig) this.randomConfig = sanitizeRandomConfig(parsed.randomConfig);
      if (MAP_GEN_MODES.includes(parsed?.genMode)) this.genMode = parsed.genMode;
      if (typeof parsed?.genGroup === 'string') this.genGroup = parsed.genGroup.trim().slice(0, 40);
      if (parsed?.genOrder === 'seq' || parsed?.genOrder === 'rand') {
        this.genOrder = parsed.genOrder;
      } else {
        this.genOrder = this.genMode === 'list-rand' ? 'rand' : 'seq';
      }
    } catch { /* ignore corrupt storage */ }
  }

  save() {
    try {
      this.storage?.setItem(MAP_LIBRARY_STORAGE_KEY, JSON.stringify({
        version: MAP_LIBRARY_VERSION,
        genMode: this.genMode,
        genGroup: this.genGroup,
        genOrder: this.genOrder,
        groupNames: this.groupNames,
        randomConfig: this.randomConfig,
        maps: this.maps,
      }));
    } catch { /* quota / private mode */ }
    this.emit();
  }

  list({ includeArchived = false, group = '', search = '' } = {}) {
    const q = search.trim().toLowerCase();
    return filterMapsByGroup(this.maps, group, { includeArchived }).filter((m) => {
      if (q && !m.name.toLowerCase().includes(q) && !m.group.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  groups() {
    const ordered = [];
    const seen = new Set();
    for (const g of this.groupNames) {
      const clean = String(g ?? '').trim();
      if (clean && !seen.has(clean)) { seen.add(clean); ordered.push(clean); }
    }
    const extra = [];
    for (const m of this.maps) {
      if (m.group && !seen.has(m.group)) { seen.add(m.group); extra.push(m.group); }
    }
    extra.sort((a, b) => a.localeCompare(b));
    return [...ordered, ...extra];
  }

  createGroupFolder(name) {
    const clean = String(name ?? '').trim().slice(0, 40);
    if (!clean || clean === '__all__' || clean === '__ungrouped__') return '';
    if (!this.groupNames.includes(clean)) {
      this.groupNames.push(clean);
      this.save();
    }
    return clean;
  }

  renameGroupFolder(oldName, nextName) {
    const from = String(oldName ?? '').trim();
    const to = String(nextName ?? '').trim().slice(0, 40);
    if (!from || !to || from === to || to === '__all__' || to === '__ungrouped__') return false;
    this.groupNames = [...new Set(this.groupNames.map((g) => (g === from ? to : g)).concat(to))];
    for (const m of this.maps) {
      if (m.group === from) {
        m.group = to;
        m.updatedAt = Date.now();
      }
    }
    if (this.genGroup === from) this.genGroup = to;
    this.save();
    return true;
  }

  removeGroupFolder(name) {
    const target = String(name ?? '').trim();
    if (!target) return false;
    const beforeLen = this.groupNames.length;
    this.groupNames = this.groupNames.filter((g) => g !== target);
    let touched = this.groupNames.length !== beforeLen;
    for (const m of this.maps) {
      if (m.group === target) {
        m.group = '';
        m.updatedAt = Date.now();
        touched = true;
      }
    }
    if (this.genGroup === target) {
      this.genGroup = '';
      touched = true;
    }
    if (touched) this.save();
    return touched;
  }

  setGroupForIds(ids, group) {
    const clean = String(group ?? '').trim().slice(0, 40);
    const set = new Set(ids);
    let changed = false;
    for (const m of this.maps) {
      if (set.has(m.id) && m.group !== clean) {
        m.group = clean;
        m.updatedAt = Date.now();
        changed = true;
      }
    }
    if (clean && !this.groupNames.includes(clean)) {
      this.groupNames.push(clean);
      changed = true;
    }
    if (changed) this.save();
    return changed;
  }

  getById(id) {
    return this.maps.find((m) => m.id === id) ?? null;
  }

  /** Save or update a map entry. If `upsertById` matches an existing entry, updates in place; else appends. */
  saveMap(raw, { upsertById = true } = {}) {
    const clean = sanitizeMapEntry(raw, { preserveId: upsertById });
    if (!clean) throw new Error('Invalid map data');
    if (clean.group && !this.groupNames.includes(clean.group)) {
      this.groupNames.push(clean.group);
    }
    if (upsertById) {
      const idx = this.maps.findIndex((m) => m.id === clean.id);
      if (idx >= 0) {
        clean.createdAt = this.maps[idx].createdAt;
        clean.updatedAt = Date.now();
        this.maps[idx] = clean;
        this.save();
        return clean;
      }
    }
    this.maps.unshift(clean);
    this.save();
    return clean;
  }

  renameMap(id, name) {
    const entry = this.getById(id);
    if (!entry) return null;
    entry.name = String(name ?? '').trim().slice(0, 80);
    entry.updatedAt = Date.now();
    this.save();
    return entry;
  }

  setGroup(id, group) {
    const entry = this.getById(id);
    if (!entry) return null;
    entry.group = String(group ?? '').trim().slice(0, 40);
    if (entry.group && !this.groupNames.includes(entry.group)) {
      this.groupNames.push(entry.group);
    }
    entry.updatedAt = Date.now();
    this.save();
    return entry;
  }

  setWeight(id, weight) {
    const entry = this.getById(id);
    if (!entry) return null;
    const w = Number(weight);
    entry.weight = Number.isFinite(w) && w > 0 ? Math.min(1000, Math.round(w * 100) / 100) : 1;
    entry.updatedAt = Date.now();
    this.save();
    return entry;
  }

  cloneMap(id) {
    const entry = this.getById(id);
    if (!entry) return null;
    const copy = sanitizeMapEntry({ ...cloneMapData(entry), createdAt: Date.now(), updatedAt: Date.now() }, { preserveId: false });
    this.maps.unshift(copy);
    this.save();
    return copy;
  }

  /** Remove one duplicate copy from a merged `×N` group, or delete the sole map. */
  removeOneById(id) {
    const idx = this.maps.findIndex((m) => m.id === id);
    if (idx < 0) return false;
    this.maps.splice(idx, 1);
    this.save();
    return true;
  }

  setArchived(id, archived) {
    const entry = this.getById(id);
    if (!entry) return null;
    entry.archived = Boolean(archived);
    entry.updatedAt = Date.now();
    this.save();
    return entry;
  }

  setArchivedGroup(ids, archived) {
    const set = new Set(ids);
    let changed = false;
    for (const m of this.maps) {
      if (set.has(m.id)) {
        m.archived = Boolean(archived);
        m.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) this.save();
  }

  deleteGroup(ids) {
    const set = new Set(ids);
    const before = this.maps.length;
    this.maps = this.maps.filter((m) => !set.has(m.id));
    if (this.maps.length !== before) this.save();
    return before - this.maps.length;
  }

  setGenMode(next) {
    if (!MAP_GEN_MODES.includes(next)) return;
    this.genMode = next;
    if (next === 'list-seq') this.genOrder = 'seq';
    else if (next === 'list-rand') this.genOrder = 'rand';
    this.save();
  }

  setGenPlaylist({ source, order } = {}) {
    if (order === 'seq' || order === 'rand') {
      this.genOrder = order;
      if (this.genMode !== 'seed') this.genMode = order === 'rand' ? 'list-rand' : 'list-seq';
    }
    if (typeof source === 'string') {
      if (source === 'seed') {
        this.genMode = 'seed';
        this.genGroup = '';
      } else if (source === 'group:__all__') {
        this.genGroup = '';
        this.genMode = this.genOrder === 'rand' ? 'list-rand' : 'list-seq';
      } else if (source.startsWith('group:')) {
        this.genGroup = source.slice(6);
        this.genMode = this.genOrder === 'rand' ? 'list-rand' : 'list-seq';
      }
    }
    this.save();
  }

  getGenSource() {
    if (this.genMode === 'seed') return 'seed';
    return this.genGroup ? `group:${this.genGroup}` : 'group:__all__';
  }

  setRandomConfig(patch) {
    this.randomConfig = sanitizeRandomConfig({
      ...this.randomConfig,
      ...patch,
      constraints: { ...this.randomConfig.constraints, ...(patch?.constraints ?? {}) },
    });
    this.save();
    return this.randomConfig;
  }

  exportJson({ ids = null, includeRandom = true } = {}) {
    const selected = ids ? this.maps.filter((m) => ids.includes(m.id)) : this.maps;
    return JSON.stringify({
      format: 'killfield-maps',
      version: MAP_LIBRARY_VERSION,
      exportedAt: new Date().toISOString(),
      groupNames: this.groupNames,
      ...(includeRandom ? { randomConfig: this.randomConfig } : {}),
      maps: selected,
    }, null, 2);
  }

  importJson(text) {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.maps)
        ? parsed.maps
        : (parsed?.width && parsed?.height && parsed?.cells ? [parsed] : null);
    if (!list) throw new Error('Invalid map JSON');
    const added = [];
    if (Array.isArray(parsed?.groupNames)) {
      for (const g of parsed.groupNames) {
        const clean = String(g ?? '').trim().slice(0, 40);
        if (clean && !this.groupNames.includes(clean)) this.groupNames.push(clean);
      }
    }
    for (const raw of list) {
      const clean = sanitizeMapEntry(raw, { preserveId: false });
      if (clean) {
        if (clean.group && !this.groupNames.includes(clean.group)) this.groupNames.push(clean.group);
        this.maps.unshift(clean);
        added.push(clean);
      }
    }
    if (parsed?.randomConfig) this.randomConfig = sanitizeRandomConfig(parsed.randomConfig);
    if (added.length || parsed?.randomConfig) this.save();
    return added;
  }
}
