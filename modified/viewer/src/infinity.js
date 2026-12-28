/**
 * Infinity tactical AI family adapter (MIT License, from yumingyuan2/killfield):
 *   - `infinity`    : pure search (`kf_infinity.wasm`, 315 KB, zero neural weights)
 *   - `infinity_g1` : beam search guided by MLP v1 (`203→256→160→96→42`, 112,874 params)
 *   - `infinity_g2` : beam search + simultaneous dual-player PUCT tree (`239→160→112→80→64`, 70,656 params + `infinity_g2_tree.wasm`)
 * Builds the exact public Float64Array board expected by `inf_load` directly from
 * Killfield TAS's `readRender()` buffer — leaving `kf_engine.wasm` completely untouched.
 */

export const INFINITY_ACTIONS = Object.freeze([14, 15, 12, 13, 16, 17, 2, 3, 0, 1, 4, 5, 8, 9, 6, 7, 10, 11]);
export const INFINITY_PARAMS = Object.freeze([1, 1.15, 1.45, 1]);
export const INFINITY_DEFAULT_DEPTH = 24;
export const INFINITY_DEFAULT_WIDTH = 3;

export const GUIDE_V1_ID = 'infinity_guide_v1';
export const GUIDE_V1_INPUTS = 203;
export const GUIDE_V2_ID = 'infinity_guide_v2';
export const GUIDE_V2_INPUTS = GUIDE_V1_INPUTS + 36; // 239

const HEADER_SLOTS = 18;
const PAINT_SLOTS = 12 * 10;
const HEADER = HEADER_SLOTS + PAINT_SLOTS; // 138
const BULLET_LIFE = 250;
const BULLET_SUBSTEPS = 7;
const BULLET_SPEED_BASE = 4.5; // px/frame at scale=50
const TANK_BARREL_TIP_Y = (-81.0 / 16.0) * 11.0;
const DEG = Math.PI / 180;
const OBS_VERSION = 1.0;

const sigmoid = (x) => 1 / (1 + Math.exp(-x));
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const unit = (x) => x / (1 + Math.abs(x));

const normRot = (deg) => {
  let a = deg % 360;
  if (a > 180) a -= 360;
  if (a <= -180) a += 360;
  return a;
};

function softmaxSlice(z, offset, n) {
  const p = new Float64Array(n);
  let max = -Infinity;
  for (let i = 0; i < n; i += 1) if (z[offset + i] > max) max = z[offset + i];
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const v = Math.exp(z[offset + i] - max);
    p[i] = v;
    sum += v;
  }
  if (sum > 0) for (let i = 0; i < n; i += 1) p[i] /= sum;
  return p;
}

/** Centre-line wall raycast used solely as neural features (matches upstream infinity-guide.js). */
function featureRay(b, x, y, u, v) {
  const w = b[1], h = b[2], cells = 34 + 10 * b[7];
  let i = Math.floor(x), j = Math.floor(y);
  const sx = u > 0 ? 1 : -1, sy = v > 0 ? 1 : -1;
  const dx = 1 / Math.abs(u), dy = 1 / Math.abs(v);
  let tx = u === 0 ? Infinity : (i + (sx > 0) - x) / u;
  let ty = v === 0 ? Infinity : (j + (sy > 0) - y) / v;
  for (let n = 0; n <= w + h; n += 1) {
    if (tx < ty) {
      if (i + sx < 0 || i + sx >= w || (b[cells + (i + (sx > 0)) * h + j] & 2)) return tx;
      tx += dx; i += sx;
    } else {
      if (j + sy < 0 || j + sy >= h || (b[cells + i * h + j - (sy < 0)] & 1)) return ty;
      ty += dy; j += sy;
    }
  }
  return 0;
}

/** Exact 203-dim feature encoder shared by Infinity G1 and G2. */
export function infinityFeatures(b) {
  const s = b[3], count = b[7];
  const a = [
    b[1] / 12, b[2] / 10, Math.min(1, b[4] / 750), count / 10, unit(b[8] / 10),
    b[9] / s / 0.08, b[10] / s / 0.08, b[11] / 10, ...b.subarray(12, 22),
  ];
  for (const i of [22, 28]) {
    const x = b[i] / s, y = b[i + 1] / s, r = b[i + 2] * DEG;
    a.push(
      x / b[1], y / b[2], Math.sin(r), -Math.cos(r), b[i + 4] / 5, b[i + 5],
      x - Math.floor(x), y - Math.floor(y),
    );
    for (let j = 0; j < 10; j += 1) {
      const angle = j < 8 ? j * Math.PI / 4 : r + (j - 8) * Math.PI;
      a.push(1 / (1 + featureRay(b, x, y, Math.sin(angle), -Math.cos(angle))));
    }
  }
  const x = b[22] / s, y = b[23] / s, dx = b[28] / s - x, dy = b[29] / s - y;
  const d = Math.hypot(dx, dy), heading = Math.atan2(dx, -dy);
  const own = heading - b[24] * DEG, enemy = heading + Math.PI - b[30] * DEG;
  a.push(
    unit(dx), unit(dy), d / 15, 1 / (1 + d), Math.sin(own), Math.cos(own),
    Math.sin(enemy), Math.cos(enemy), Number(featureRay(b, x, y, Math.sin(heading), -Math.cos(heading)) >= d),
  );
  const bullets = [];
  for (let i = 34; i < 34 + 10 * count; i += 10) {
    const rx = b[i + 2] / s - x, ry = b[i + 3] / s - y;
    const vx = b[i + 4] * 7 / s, vy = b[i + 5] * 7 / s;
    const row = [
      b[i + 1] ? 1 : -1, b[i + 6] / 250, b[i + 7], b[i + 8], unit(rx), unit(ry),
      unit(rx - dx), unit(ry - dy), vx / 0.09, vy / 0.09,
    ];
    for (const [u, v] of [[rx, ry], [rx - dx, ry - dy]]) {
      const t = -(u * vx + v * vy) / Math.max(1e-9, vx * vx + vy * vy);
      const dt = Math.max(0, Math.min(24, t, b[i + 6]));
      row.push(unit(t / 12), 1 / (1 + 4 * Math.hypot(u + vx * dt, v + vy * dt)));
    }
    bullets.push({ distance: rx * rx + ry * ry, row });
  }
  for (const bullet of bullets.sort((p, q) => p.distance - q.distance)) a.push(...bullet.row);
  const out = new Float32Array(GUIDE_V1_INPUTS);
  out.set(a);
  return out;
}

/** Infinity G1 MLP guide (203 → 256 → 160 → 96 → 42, 112,874 float32 parameters). */
export class InfinityGuideV1 {
  constructor(meta, weights) {
    if (meta?.id !== GUIDE_V1_ID || meta?.shape?.join(',') !== '203,256,160,96,42') {
      throw new Error('Unknown Infinity G1 guide layout');
    }
    let offset = 0;
    this.layers = meta.shape.slice(1).map((size, i) => {
      const input = meta.shape[i];
      const layer = { input, size, offset };
      offset += (input + 1) * size;
      return layer;
    });
    if (!(weights instanceof Float32Array) || weights.length !== offset || !weights.every(Number.isFinite)) {
      throw new Error('Invalid Infinity G1 guide weights');
    }
    this.weights = weights;
  }

  forward(x) {
    const w = this.weights;
    for (const { size, input, offset } of this.layers) {
      const y = new Float32Array(size);
      let k = offset;
      for (let j = 0; j < size; j += 1) {
        let sum = w[offset + size * input + j];
        for (let i = 0; i < input; i += 1) sum += w[k++] * x[i];
        y[j] = size === 42 ? sum : Math.max(0, sum);
      }
      x = y;
    }
    return x;
  }

  advise(board, base) {
    if (!board[25] || !board[31]) return { board, params: base };
    const z = this.forward(infinityFeatures(board));
    const policy = softmaxSlice(z, 0, 18);
    const reply = softmaxSlice(z, 18, 18);
    const result = softmaxSlice(z, 36, 4);
    const v = result[0] - result[1];
    const risk = sigmoid(z[40]);
    const pressure = sigmoid(z[41]);
    const view = board.slice();
    let fire = 0, enemyFire = 0, drive = 0;
    for (let i = 0; i < 9; i += 1) {
      const p = policy[2 * i] + policy[2 * i + 1];
      drive += p * (Math.floor(i / 3) - 1);
      fire += policy[2 * i + 1];
      enemyFire += reply[2 * i + 1];
      view[12 + i] = 0.75 * board[12 + i] + 0.25 * (reply[2 * i] + reply[2 * i + 1]);
    }
    if (board[33]) view[21] = 0.75 * board[21] + 0.25 * enemyFire;
    const strike = board[27] ? fire : 0;
    const scale = [
      1 + 0.09 * strike + 0.04 * pressure,
      1 + 0.13 * risk + 0.04 * v,
      1 + 0.035 * v - 0.08 * strike,
      1 + 0.035 * drive + 0.05 * (pressure - risk) - 0.025 * v,
    ];
    const params = base.map((x, i) => clamp(x * scale[i], 0.1, 4));
    return { board: view, params, guide: { v, risk, pressure, fire: strike, enemyFire, params } };
  }
}

class G2Rollout {
  constructor(module) {
    this.w = new WebAssembly.Instance(module, {}).exports;
    this.p = this.w.g2_new();
  }
  load(board) {
    const { p, w } = this;
    if (!p || board.length > 384) throw new Error('Invalid G2 position');
    new Float64Array(w.memory.buffer, w.g2_input(p), board.length).set(board);
    if (!w.g2_load(p, board.length)) throw new Error('Invalid G2 public board');
  }
  step(board, a, b, frames = 1) {
    this.load(board);
    const { p, w } = this;
    const n = w.g2_step(p, a, b, frames);
    if (!n) throw new Error('Invalid G2 joint move');
    return new Float64Array(w.memory.buffer, w.g2_input(p), n).slice();
  }
  input(board, loaded = false) {
    if (!loaded) this.load(board);
    const out = new Float32Array(GUIDE_V2_INPUTS);
    out.set(infinityFeatures(board));
    const ptr = this.w.g2_probes(this.p);
    out.set(new Float64Array(this.w.memory.buffer, ptr, 36), GUIDE_V1_INPUTS);
    return out;
  }
  close() {
    if (this.p) {
      this.w.g2_free(this.p);
      this.p = 0;
    }
  }
}

function g2Edges(board, x, z, side) {
  const canShoot = board[27 + side * 6];
  const shootSoon = sigmoid(z[44 + side]);
  const offset = GUIDE_V1_INPUTS + 18 * side;
  const actions = [];
  let sum = 0;
  for (let a = 0; a < 18; a += canShoot ? 1 : 2) {
    const m = a >> 1;
    const escape = x[offset + m], aim = x[offset + 9 + m];
    const q = side ? 0 : Math.tanh(z[46 + a]);
    const shot = (a & 1) ? (0.45 + 1.25 * aim + 0.8 * shootSoon) : 0;
    const logit = 0.83 * z[side * 18 + a] + shot + 2 * (escape - 1) + 0.35 * q;
    const p = Math.exp(clamp(logit, -14, 14));
    sum += p;
    actions.push({ a, p, n: 0, w: 0, q, escape });
  }
  for (const e of actions) e.p /= sum;
  return actions;
}

function g2Select(actions, node, sign) {
  let best = actions[0], score = -Infinity;
  const scale = 1.65 * Math.sqrt(1 + node.n);
  for (const e of actions) {
    const q = e.n ? e.w / e.n : (sign * node.v * 0.75 + e.q * 0.25 - 0.08);
    const s = q + scale * e.p / (1 + e.n);
    if (s > score) {
      best = e;
      score = s;
    }
  }
  return best;
}

function g2Distribution(actions) {
  const p = new Float32Array(18);
  let sum = 0;
  for (const e of actions) sum += (p[e.a] = e.n);
  for (const e of actions) p[e.a] = sum ? p[e.a] / sum : e.p;
  return p;
}

/** Infinity G2 simultaneous dual-player PUCT tree guide (239 → 160 → 112 → 80 → 64, 70,656 params). */
export class InfinityGuideV2 {
  constructor(meta, weights, treeModule) {
    if (meta?.id !== GUIDE_V2_ID || meta?.shape?.join(',') !== '239,160,112,80,64') {
      throw new Error('Unsupported Infinity G2 weights');
    }
    let k = 0;
    this.layers = meta.shape.slice(1).map((n, i) => {
      const d = meta.shape[i], start = k;
      k += (d + 1) * n;
      return { n, d, start };
    });
    if (!(weights instanceof Float32Array) || weights.length !== k || !weights.every(Number.isFinite)) {
      throw new Error('Invalid Infinity G2 model');
    }
    this.weights = weights;
    this.treeModule = treeModule;
  }

  createRunner() {
    const sim = new G2Rollout(this.treeModule);
    const self = this;
    return {
      advise: (board, base, opts = {}) => self._adviseWithSim(sim, board, base, opts),
      select: (records, advice) => self.select(records, advice),
      close: () => sim.close(),
    };
  }

  forward(x) {
    const w = this.weights;
    for (const { n, d, start } of this.layers) {
      const y = new Float32Array(n);
      let k = start;
      for (let j = 0; j < n; j += 1) {
        let s = w[start + d * n + j];
        for (let i = 0; i < d; i += 1) s += w[k++] * x[i];
        y[j] = n === 64 ? s : Math.max(0, s);
      }
      x = y;
    }
    return x;
  }

  _node(sim, board, loaded = false) {
    if (!board[25] || !board[31]) {
      let v = board[25] - board[31];
      if (v && board[7]) {
        const x = sim.input(board, loaded);
        const i = board[25] ? GUIDE_V1_INPUTS : GUIDE_V1_INPUTS + 18;
        let maxEsc = 0;
        for (let m = 0; m < 9; m += 1) if (x[i + m] > maxEsc) maxEsc = x[i + m];
        v *= 0.25 + 0.75 * maxEsc;
      }
      return { terminal: true, v };
    }
    const x = sim.input(board, loaded);
    const z = this.forward(x);
    const max = Math.max(z[36], z[37], z[38], z[39]);
    const win = Math.exp(z[36] - max), loss = Math.exp(z[37] - max);
    const outcome = (win - loss) / (win + loss + Math.exp(z[38] - max) + Math.exp(z[39] - max));
    const risk = sigmoid(z[42]), pressure = sigmoid(z[43]);
    const v = 0.78 * outcome + 0.14 * (pressure - risk) + 0.08 * (sigmoid(z[41]) - sigmoid(z[40]));
    return {
      board, v, n: 0, outcome, risk, pressure,
      soon: sigmoid(z[44]), danger: sigmoid(z[40]),
      own: g2Edges(board, x, z, 0),
      enemy: g2Edges(board, x, z, 1),
      children: new Map(),
    };
  }

  _adviseWithSim(sim, board, base, { visits, frameLimit = Infinity } = {}) {
    if (!board[25] || !board[31]) return { board, params: base };
    const distance = Math.hypot(board[22] - board[28], board[23] - board[29]) / board[3];
    // Deterministic visit budget (never wall-clock gated) so TAS seek/replay stays 100% bit-exact.
    const count = visits ?? (distance < 1.65 ? 48 : distance < 3 ? 24 : 8);
    const root = this._node(sim, board, false);
    if (root.terminal) return { board, params: base };
    let total = 0;
    for (let i = 0; i < count; i += 1) {
      let node = root;
      const path = [];
      while (!node.terminal && path.length < 7) {
        const us = g2Select(node.own, node, 1);
        const them = g2Select(node.enemy, node, -1);
        const key = 18 * us.a + them.a;
        path.push([node, us, them]);
        let child = node.children.get(key);
        if (!child) {
          const frames = path.length === 1 ? 1 : path.length < 4 ? 2 : 3;
          const nextBoard = sim.step(node.board, us.a, them.a, frames);
          child = nextBoard[25] && nextBoard[31] && nextBoard[4] >= frameLimit
            ? { terminal: true, v: 0 }
            : this._node(sim, nextBoard, true);
          node.children.set(key, child);
          node = child;
          break;
        }
        node = child;
      }
      let v = node.v;
      for (let j = path.length - 1; j >= 0; j -= 1) {
        const [parent, us, them] = path[j];
        parent.n += 1; us.n += 1; them.n += 1;
        us.w += v; them.w -= v;
        v *= 0.985;
      }
      total += v;
    }
    const treeValue = root.n ? total / root.n : root.v;
    const policy = g2Distribution(root.own);
    const reply = g2Distribution(root.enemy);
    const view = board.slice();
    const bonus = new Float64Array(18);
    const v = 0.55 * root.outcome + 0.45 * treeValue;
    let fire = 0, enemyFire = 0, drive = 0;
    const near = distance < 1.65;
    for (const e of root.enemy) {
      const prob = 0.65 * e.p + 0.35 * reply[e.a];
      if (e.a & 1) enemyFire += prob;
      view[12 + (e.a >> 1)] += 0.25 * prob;
    }
    for (let m = 0; m < 9; m += 1) view[12 + m] -= 0.25 * board[12 + m];
    if (board[33]) view[21] = 0.75 * board[21] + 0.25 * enemyFire;
    for (const e of root.own) {
      const p = 0.35 * e.p + 0.65 * policy[e.a];
      drive += p * (Math.floor(e.a / 6) - 1);
      if (e.a & 1) fire += p;
      const q = (e.w + 2 * e.q) / (e.n + 2);
      bonus[e.a] = (near ? 0.80 : 0.28) * (q - treeValue + 0.65 * Math.sqrt(p) + 0.1 * (e.escape - 1));
    }
    const strike = board[27] ? fire : 0;
    const scale = [
      1 + 0.10 * strike + 0.04 * root.pressure,
      1 + 0.12 * root.risk + 0.045 * root.danger + 0.03 * v,
      1 + 0.035 * v - 0.08 * strike,
      1 + 0.035 * drive + 0.05 * (root.pressure - root.risk) - 0.025 * v,
    ];
    const params = base.map((x, i) => clamp(x * scale[i], 0.1, 4));
    const guide = {
      v, risk: root.risk, pressure: root.pressure, fire: strike, enemyFire, params,
      visits: root.n, leafValue: root.outcome, treeValue, risk8: root.danger, fire3: root.soon,
    };
    return { board: view, params, guide, bonus };
  }

  select(records, advice) {
    let best = null;
    for (const r of records) {
      if (!r || !Number.isFinite(r[1])) continue;
      if (!best || r[1] > best[1] || (r[1] === best[1] && r[0] < best[0])) best = r;
    }
    if (!advice?.bonus || !best || best[8] || best[1] <= -9000) return best;
    const top = best[1];
    for (const r of records) {
      if (!r || r[8] || r[1] <= -9000 || r[1] < top - 1.25) continue;
      const a = r[1] + advice.bonus[r[0]];
      const b = best[1] + advice.bonus[best[0]];
      if (a > b || (a === b && r[0] < best[0])) best = r;
    }
    return best;
  }
}

/** Reconstruct maze cell bitmask (`bottom=1, left=2`, column-major `gx * h + gy`)
 *  matching `kf_infinity_view()` in `yumingyuan2/killfield` verbatim. */
function buildCellBits(buf) {
  const w = buf[0] | 0;
  const h = buf[1] | 0;
  const nWalls = buf[5] | 0;
  if (w < 1 || w > 12 || h < 1 || h > 10) return null;
  const scale = Math.min(400 / (h + 0.125), 692 / (w + 0.125));
  const xs = Array.from({ length: w + 1 }, (_, i) => Math.floor(i * scale));
  const ys = Array.from({ length: h + 1 }, (_, i) => Math.floor(i * scale));
  const bits = new Uint8Array(w * h);
  for (let i = 0; i < nWalls; i += 1) {
    const o = HEADER + i * 4;
    const x1 = buf[o], y1 = buf[o + 1], x2 = buf[o + 2], y2 = buf[o + 3];
    const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
    const minY = Math.min(y1, y2), maxY = Math.max(y1, y2);
    if (Math.abs(y1 - y2) < 0.01) {
      const gy = ys.indexOf(Math.round(minY));
      const gx = xs.indexOf(Math.round(minX));
      if (gy > 0 && gy <= h && gx >= 0 && gx < w && Math.abs(maxX - xs[gx + 1]) <= 1) {
        bits[gx * h + (gy - 1)] |= 1;
      }
    } else if (Math.abs(x1 - x2) < 0.01) {
      const gx = xs.indexOf(Math.round(minX));
      const gy = ys.indexOf(Math.round(minY));
      if (gx >= 0 && gx < w && gy >= 0 && gy < h && Math.abs(maxY - ys[gy + 1]) <= 1) {
        bits[gx * h + gy] |= 2;
      }
    }
  }
  return { w, h, bits };
}

function readTanksFromBuf(buf) {
  const nWalls = buf[5] | 0;
  const nTanks = buf[6] | 0;
  const base = HEADER + nWalls * 4;
  const tanks = [null, null];
  for (let i = 0; i < nTanks; i += 1) {
    const o = base + i * 6;
    const seat = buf[o + 4] | 0;
    tanks[seat] = {
      seat,
      x: buf[o],
      y: buf[o + 1],
      rot: buf[o + 2],
      alive: buf[o + 3] >= 0.5,
      size: buf[o + 5],
    };
  }
  return tanks;
}

function readBulletsFromBuf(buf) {
  const nWalls = buf[5] | 0;
  const nTanks = buf[6] | 0;
  const nBullets = buf[7] | 0;
  const base = HEADER + nWalls * 4 + nTanks * 6;
  const out = [];
  for (let i = 0; i < nBullets; i += 1) {
    out.push({ x: buf[base + i * 2], y: buf[base + i * 2 + 1] });
  }
  return out;
}

function createEmptyMemory() {
  return {
    hasPrev: false,
    prevMove: 4,
    still: 0,
    motion: [0, 0, 0],
    prior: [0.03, 0.08, 0.03, 0.04, 0.08, 0.04, 0.12, 0.46, 0.12, 0.15],
    hist: Array.from({ length: 12 }, () => new Float64Array(10)),
  };
}

function cloneMemory(m) {
  return {
    hasPrev: m.hasPrev,
    prevMove: m.prevMove,
    still: m.still,
    motion: m.motion.slice(),
    prior: m.prior.slice(),
    hist: m.hist.map((row) => new Float64Array(row)),
  };
}

function contextIndex(me, enemy, scale) {
  const dx = enemy.x - me.x;
  const dy = enemy.y - me.y;
  const d = Math.hypot(dx, dy) / scale;
  const bEnemy = Math.abs(normRot(Math.atan2(me.y - enemy.y, me.x - enemy.x) / DEG + 90 - enemy.rot));
  const bMe = Math.abs(normRot(Math.atan2(enemy.y - me.y, enemy.x - me.x) / DEG + 90 - me.rot));
  return (d < 1.6 ? 0 : d < 3.5 ? 4 : 8) + (bEnemy < 30 ? 2 : 0) + (bMe < 30 ? 1 : 0);
}

/** Per-seat Infinity planner controller adhering to Killfield TAS StatefulControllers contract. */
export class InfinityController {
  constructor(module, readRender, {
    seat = 0,
    depth = INFINITY_DEFAULT_DEPTH,
    width = INFINITY_DEFAULT_WIDTH,
    adaptive = true,
    guideV1 = null,
    guideV2 = null,
    label = 'Infinity',
  } = {}) {
    this.module = module;
    this.readRender = readRender;
    this.seat = seat;
    this.depth = depth;
    this.width = width;
    this.adaptive = adaptive;
    this.guideV1 = guideV1;
    this.guideV2 = guideV2 ? guideV2.createRunner() : null;
    this.label = label;
    const inst = new WebAssembly.Instance(module, {});
    this.wasm = inst.exports;
    this.planner = this.wasm.inf_new();
    this.recLen = this.wasm.inf_record_len();
    this.resetRound();
    this._lastAnalysis = null;
    this.lastAction = 14;
    this.lastFrame = -1;
    this.lastRound = -1;
  }

  resetRound() {
    this.round = -1;
    this.frame = -1;
    this.cellInfo = null;
    this.bullets = [];
    this.nextBulletId = 1;
    this.prevTanks = null;
    this.prevAmmo = [5, 5];
    this.ownShotLast = false;
    this.warm = [];
    this.mem = createEmptyMemory();
    this.lastFrame = -1;
    this.lastRound = -1;
  }

  _updateTracking(buf, tanks, rawBullets, seat) {
    const round = buf[9] | 0;
    const frame = buf[8] | 0;
    const scale = buf[2];
    const bSpdFrame = BULLET_SPEED_BASE * (scale / 50);
    const bSpdSub = bSpdFrame / BULLET_SUBSTEPS;
    const isNewRound = round !== this.round || frame <= this.frame || !this.cellInfo;

    if (isNewRound) {
      this.round = round;
      this.frame = -1;
      this.cellInfo = buildCellBits(buf);
      this.bullets = [];
      this.nextBulletId = 1;
      this.prevTanks = null;
      this.prevAmmo = [5, 5];
      this.ownShotLast = false;
      this.warm = [];
      this.mem = createEmptyMemory();
    } else if (frame === this.frame) {
      return;
    }

    const prevBullets = this.bullets;
    const usedPrev = new Uint8Array(prevBullets.length);
    const nextBullets = [];
    const maxMatch = bSpdFrame * 2.15 + 1.5;

    const unmatchedRaw = [];
    for (let i = 0; i < rawBullets.length; i += 1) {
      const rb = rawBullets[i];
      let bestJ = -1;
      let bestErr = maxMatch;
      for (let j = 0; j < prevBullets.length; j += 1) {
        if (usedPrev[j]) continue;
        const pb = prevBullets[j];
        const px = pb.justCreated ? pb.x : pb.x + pb.vx * BULLET_SUBSTEPS;
        const py = pb.justCreated ? pb.y : pb.y + pb.vy * BULLET_SUBSTEPS;
        const err = Math.hypot(rb.x - px, rb.y - py);
        const rawD = Math.hypot(rb.x - pb.x, rb.y - pb.y);
        const metric = Math.min(err, rawD);
        if (metric < bestErr) {
          bestErr = metric;
          bestJ = j;
        }
      }
      if (bestJ >= 0 && bestErr <= maxMatch) {
        usedPrev[bestJ] = 1;
        const pb = prevBullets[bestJ];
        const dx = rb.x - pb.x;
        const dy = rb.y - pb.y;
        const dist = Math.hypot(dx, dy);
        let vx = pb.vx;
        let vy = pb.vy;
        let bounced = pb.bounced;
        if (!pb.justCreated && dist > 0.25) {
          const nvx = dx / BULLET_SUBSTEPS;
          const nvy = dy / BULLET_SUBSTEPS;
          const speedErr = Math.abs(Math.hypot(nvx, nvy) - bSpdSub);
          if (speedErr < bSpdSub * 0.25) {
            const dot = (nvx * pb.vx + nvy * pb.vy) / Math.max(1e-9, bSpdSub * bSpdSub);
            if (dot < 0.96) bounced = true;
            vx = nvx;
            vy = nvy;
          } else {
            bounced = true;
            if (Math.abs(nvx) < Math.abs(pb.vx) * 0.7) vx = -pb.vx;
            if (Math.abs(nvy) < Math.abs(pb.vy) * 0.7) vy = -pb.vy;
          }
        }
        nextBullets.push({
          id: pb.id,
          owner: pb.owner,
          x: rb.x,
          y: rb.y,
          vx,
          vy,
          lifetime: Math.max(1, pb.lifetime - 1),
          bounced,
          justCreated: false,
        });
      } else {
        unmatchedRaw.push(rb);
      }
    }

    let observedEnemyFire = false;
    let ownFiredNow = false;
    for (const rb of unmatchedRaw) {
      let bestOwner = seat;
      let bestScore = Infinity;
      for (const s of [0, 1]) {
        const t = tanks[s];
        if (!t?.alive) continue;
        const rad = (t.rot - 90) * DEG;
        const tipDist = Math.abs(TANK_BARREL_TIP_Y) * t.size * 0.85;
        const mx = t.x + Math.cos(rad) * tipDist;
        const my = t.y + Math.sin(rad) * tipDist;
        const d = Math.hypot(rb.x - mx, rb.y - my);
        if (d < bestScore) {
          bestScore = d;
          bestOwner = s;
        }
      }
      const ownerTank = tanks[bestOwner] ?? tanks[seat];
      const rad = ((ownerTank?.rot ?? 0) - 90) * DEG;
      const vx = Math.cos(rad) * bSpdSub;
      const vy = Math.sin(rad) * bSpdSub;
      if (bestOwner !== seat) observedEnemyFire = true;
      else ownFiredNow = true;
      nextBullets.push({
        id: this.nextBulletId++,
        owner: bestOwner,
        x: rb.x,
        y: rb.y,
        vx,
        vy,
        lifetime: BULLET_LIFE,
        bounced: false,
        justCreated: true,
      });
    }
    this.ownShotLast = ownFiredNow;
    this.bullets = nextBullets.slice(0, 10);

    const me = tanks[seat];
    const them = tanks[1 - seat];
    const m = this.mem;
    if (this.prevTanks && this.frame + 1 === frame && me && them) {
      const oldMe = this.prevTanks[seat];
      const oldThem = this.prevTanks[1 - seat];
      if (oldMe && oldThem) {
        const dx = them.x - oldThem.x;
        const dy = them.y - oldThem.y;
        const turn = normRot(them.rot - oldThem.rot);
        m.motion = [dx, dy, turn];
        const a = ((them.rot - turn * 0.5) - 90) * DEG;
        const v = (dx * Math.cos(a) + dy * Math.sin(a)) / scale;
        const movement = v > 0.015 ? 6 : v < -0.015 ? 0 : 3;
        m.prevMove = movement + (turn > 4 ? 2 : turn < -4 ? 0 : 1);
        const hist = m.hist[contextIndex(oldMe, oldThem, scale)];
        for (let k = 0; k < 10; k += 1) hist[k] *= 0.94;
        hist[m.prevMove] += 1;
        hist[9] += observedEnemyFire ? 1 : 0;
        m.still = Math.hypot(me.x - oldMe.x, me.y - oldMe.y) < scale * 0.008 ? m.still + 1 : 0;
        m.hasPrev = true;
      }
    } else {
      m.prevMove = 4;
    }

    if (me && them) {
      const counts = m.hist[contextIndex(me, them, scale)];
      const base = [0.32, 0.72, 0.32, 0.38, 0.7, 0.38, 0.8, 2.8, 0.8];
      let sum = 0;
      const prior = new Array(10).fill(0);
      for (let i = 0; i < 9; i += 1) {
        prior[i] = base[i] + (i === m.prevMove ? 6 : 0) + (this.adaptive ? counts[i] * 0.65 : 0);
        sum += prior[i];
      }
      for (let i = 0; i < 9; i += 1) prior[i] /= sum;
      let histSum = 0;
      for (let i = 0; i < 9; i += 1) histSum += counts[i];
      prior[9] = observedEnemyFire ? 0 : (this.adaptive ? (1.5 + counts[9]) / (10 + histSum) : 0.15);
      m.prior = prior;
    }

    this.prevTanks = tanks.map((t) => (t ? { ...t } : null));
    this.frame = frame;
    this.lastFrame = frame;
    this.lastRound = round;
  }

  _buildBoard(buf, tanks, seat) {
    if (!this.cellInfo) return null;
    const { w, h, bits } = this.cellInfo;
    const scale = buf[2];
    const frame = buf[8] | 0;
    const round = buf[9] | 0;
    const nB = this.bullets.length;
    const aliveCount = (tanks[0]?.alive ? 1 : 0) + (tanks[1]?.alive ? 1 : 0);
    const remaining = aliveCount < 2 ? 75 : -1;

    const fired = [0, 0];
    for (const b of this.bullets) fired[b.owner === 1 ? 1 : 0] += 1;

    const board = new Float64Array(34 + nB * 10 + w * h);
    board[0] = OBS_VERSION;
    board[1] = w;
    board[2] = h;
    board[3] = scale;
    board[4] = Math.max(0, frame);
    board[5] = round;
    board[6] = remaining;
    board[7] = nB;
    board[8] = this.mem.still;
    board[9] = this.mem.motion[0];
    board[10] = this.mem.motion[1];
    board[11] = this.mem.motion[2];
    for (let i = 0; i < 10; i += 1) board[12 + i] = Math.max(0, Math.min(1, this.mem.prior[i]));

    const slots = [seat, 1 - seat];
    for (let i = 0; i < 2; i += 1) {
      const s = slots[i];
      const t = tanks[s];
      const off = 22 + i * 6;
      const ammo = Math.max(0, Math.min(5, 5 - fired[s]));
      const justFired = this.bullets.some((b) => b.owner === s && b.justCreated);
      const ready = ammo > 0 && !justFired ? 1 : 0;
      if (t) {
        board[off] = Math.max(-scale, Math.min((w + 1) * scale, t.x));
        board[off + 1] = Math.max(-scale, Math.min((h + 1) * scale, t.y));
        board[off + 2] = Math.max(-360, Math.min(360, t.rot));
        board[off + 3] = t.alive ? 1 : 0;
        board[off + 4] = ammo;
        board[off + 5] = ready;
      } else {
        board[off + 3] = 0;
      }
    }

    for (let i = 0; i < nB; i += 1) {
      const b = this.bullets[i];
      const off = 34 + i * 10;
      board[off] = b.id;
      board[off + 1] = b.owner !== seat ? 1 : 0;
      board[off + 2] = b.x;
      board[off + 3] = b.y;
      board[off + 4] = Math.max(-scale, Math.min(scale, b.vx));
      board[off + 5] = Math.max(-scale, Math.min(scale, b.vy));
      board[off + 6] = Math.max(1, Math.min(BULLET_LIFE, b.lifetime));
      board[off + 7] = b.bounced ? 1 : 0;
      board[off + 8] = b.justCreated ? 1 : 0;
      board[off + 9] = 0;
    }

    const cellOff = 34 + nB * 10;
    for (let i = 0; i < w * h; i += 1) board[cellOff + i] = bits[i];
    return board;
  }

  _decideFromRender(seat) {
    const buf = this.readRender();
    if (!buf) return 8;
    const tanks = readTanksFromBuf(buf);
    const rawBullets = readBulletsFromBuf(buf);
    this._updateTracking(buf, tanks, rawBullets, seat);
    if (!tanks[seat]?.alive) {
      this._lastAnalysis = null;
      return 8;
    }
    const baseBoard = this._buildBoard(buf, tanks, seat);
    if (!baseBoard) return 8;

    let board = baseBoard;
    let params = INFINITY_PARAMS;
    let advice = null;
    if (this.guideV2) {
      advice = this.guideV2.advise(baseBoard, INFINITY_PARAMS);
      board = advice.board;
      params = advice.params;
    } else if (this.guideV1) {
      advice = this.guideV1.advise(baseBoard, INFINITY_PARAMS);
      board = advice.board;
      params = advice.params;
    }

    const w = this.wasm;
    const warm = this.warm.length ? this.warm : [];
    const ptr = w.inf_input(this.planner);
    const dst = new Float64Array(w.memory.buffer, ptr, board.length + 4 + warm.length);
    dst.set(board);
    dst.set(params, board.length);
    if (warm.length) dst.set(warm, board.length + 4);
    if (!w.inf_load(this.planner, board.length, warm.length)) {
      return 8;
    }

    const canFire = board[27] > 0 && board[31] > 0;
    const legal = canFire ? INFINITY_ACTIONS : INFINITY_ACTIONS.filter((a) => !(a & 1));
    const records = [];
    let best = null;
    for (const a of legal) {
      const rptr = w.inf_search(this.planner, a, this.depth, this.width);
      const r = new Float64Array(w.memory.buffer, rptr, this.recLen).slice();
      records.push(r);
      if (!Number.isFinite(r[1])) continue;
      if (!best || r[1] > best[1] || (r[1] === best[1] && r[0] < best[0])) best = r;
    }
    if (this.guideV2 && advice) {
      best = this.guideV2.select(records, advice) ?? best;
    }
    if (!best) {
      const fb = w.inf_fallback(this.planner);
      this.lastAction = fb;
      this.warm = [];
      return fb;
    }
    const CONTROL_OFFSET = 58;
    this.warm = Array.from(best.slice(CONTROL_OFFSET + 1, CONTROL_OFFSET + Math.max(0, best[2] | 0)));
    this.lastAction = best[0] | 0;
    return this.lastAction;
  }

  act(_obs, _mask, _dodge, seat = this.seat) {
    this.seat = seat;
    return this._decideFromRender(seat);
  }

  observeOnly(seat = this.seat) {
    this.seat = seat;
    const buf = this.readRender();
    if (!buf) return;
    const tanks = readTanksFromBuf(buf);
    const rawBullets = readBulletsFromBuf(buf);
    this._updateTracking(buf, tanks, rawBullets, seat);
  }

  applied(_action) {}

  lastAnalysis() {
    return this._lastAnalysis;
  }

  capture() {
    return {
      round: this.round,
      frame: this.frame,
      lastFrame: this.lastFrame,
      lastRound: this.lastRound,
      cellInfo: this.cellInfo ? { w: this.cellInfo.w, h: this.cellInfo.h, bits: this.cellInfo.bits.slice() } : null,
      bullets: this.bullets.map((b) => ({ ...b })),
      nextBulletId: this.nextBulletId,
      prevTanks: this.prevTanks ? this.prevTanks.map((t) => (t ? { ...t } : null)) : null,
      prevAmmo: this.prevAmmo.slice(),
      ownShotLast: this.ownShotLast,
      warm: this.warm.slice(),
      mem: cloneMemory(this.mem),
      lastAction: this.lastAction,
    };
  }

  restore(snap) {
    if (!snap) {
      this.resetRound();
      return;
    }
    this.round = snap.round;
    this.frame = snap.frame;
    this.lastFrame = snap.lastFrame;
    this.lastRound = snap.lastRound;
    this.cellInfo = snap.cellInfo ? { w: snap.cellInfo.w, h: snap.cellInfo.h, bits: snap.cellInfo.bits.slice() } : null;
    this.bullets = snap.bullets.map((b) => ({ ...b }));
    this.nextBulletId = snap.nextBulletId;
    this.prevTanks = snap.prevTanks ? snap.prevTanks.map((t) => (t ? { ...t } : null)) : null;
    this.prevAmmo = snap.prevAmmo.slice();
    this.ownShotLast = snap.ownShotLast;
    this.warm = snap.warm.slice();
    this.mem = cloneMemory(snap.mem);
    this.lastAction = snap.lastAction;
  }

  release() {}

  close() {
    if (this.guideV2) {
      this.guideV2.close();
      this.guideV2 = null;
    }
    if (this.planner) {
      this.wasm.inf_free(this.planner);
      this.planner = 0;
    }
  }
}

let cachedBasePromise = null;
let cachedBaseModule = null;
let cachedG1Promise = null;
let cachedG2Promise = null;

async function fetchBaseInfinity(url = 'assets/infinity/kf_infinity.wasm', wasmBytes = null) {
  if (wasmBytes) {
    const bytes = new Uint8Array(wasmBytes);
    const module = await WebAssembly.compile(bytes);
    return { wasmBytes: bytes, module };
  }
  if (!cachedBasePromise) {
    cachedBasePromise = (async () => {
      const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
      const module = await WebAssembly.compile(bytes);
      cachedBaseModule = module;
      return { wasmBytes: bytes, module };
    })();
    cachedBasePromise.catch(() => { cachedBasePromise = null; });
  }
  return cachedBasePromise;
}

export async function loadInfinity({ url = 'assets/infinity/kf_infinity.wasm', wasmBytes = null, depth = INFINITY_DEFAULT_DEPTH, width = INFINITY_DEFAULT_WIDTH } = {}) {
  const base = await fetchBaseInfinity(url, wasmBytes);
  return {
    wasmBytes: base.wasmBytes,
    module: base.module,
    create: (readRender, ctx = {}) => new InfinityController(base.module, readRender, {
      seat: ctx.seat ?? 0,
      depth,
      width,
      adaptive: true,
      label: 'Infinity',
    }),
  };
}

export async function loadInfinityGuide({
  baseUrl = 'assets/infinity/kf_infinity.wasm',
  metaUrl = 'assets/infinity/infinity_guide_v1.json',
  weightsUrl = 'assets/infinity/infinity_guide_v1.bin',
  wasmBytes = null,
  meta = null,
  weightsBytes = null,
  depth = INFINITY_DEFAULT_DEPTH,
  width = INFINITY_DEFAULT_WIDTH,
} = {}) {
  if (!wasmBytes && !meta && !weightsBytes && cachedG1Promise && depth === INFINITY_DEFAULT_DEPTH && width === INFINITY_DEFAULT_WIDTH) {
    return cachedG1Promise;
  }
  const load = async () => {
    const [base, resolvedMeta, wBytes] = await Promise.all([
      fetchBaseInfinity(baseUrl, wasmBytes),
      meta ? Promise.resolve(meta) : fetch(metaUrl).then((r) => r.json()),
      weightsBytes ? Promise.resolve(new Uint8Array(weightsBytes)) : fetch(weightsUrl).then(async (r) => new Uint8Array(await r.arrayBuffer())),
    ]);
    const copy = new Float32Array(wBytes.buffer.slice(wBytes.byteOffset, wBytes.byteOffset + wBytes.byteLength));
    const guide = new InfinityGuideV1(resolvedMeta, copy);
    return {
      wasmBytes: base.wasmBytes,
      weights: wBytes,
      module: base.module,
      create: (readRender, ctx = {}) => new InfinityController(base.module, readRender, {
        seat: ctx.seat ?? 0,
        depth,
        width,
        adaptive: true,
        guideV1: guide,
        label: 'Infinity G1',
      }),
    };
  };
  const task = load();
  if (!wasmBytes && !meta && !weightsBytes && depth === INFINITY_DEFAULT_DEPTH && width === INFINITY_DEFAULT_WIDTH) {
    cachedG1Promise = task;
    task.catch(() => { cachedG1Promise = null; });
  }
  return task;
}

export async function loadInfinityG2({
  baseUrl = 'assets/infinity/kf_infinity.wasm',
  treeUrl = 'assets/infinity/infinity_g2_tree.wasm',
  metaUrl = 'assets/infinity/infinity_guide_v2.json',
  weightsUrl = 'assets/infinity/infinity_guide_v2.bin',
  wasmBytes = null,
  treeWasmBytes = null,
  meta = null,
  weightsBytes = null,
  depth = INFINITY_DEFAULT_DEPTH,
  width = INFINITY_DEFAULT_WIDTH,
} = {}) {
  if (!wasmBytes && !treeWasmBytes && !meta && !weightsBytes && cachedG2Promise && depth === INFINITY_DEFAULT_DEPTH && width === INFINITY_DEFAULT_WIDTH) {
    return cachedG2Promise;
  }
  const load = async () => {
    const [base, tBytes, resolvedMeta, wBytes] = await Promise.all([
      fetchBaseInfinity(baseUrl, wasmBytes),
      treeWasmBytes ? Promise.resolve(new Uint8Array(treeWasmBytes)) : fetch(treeUrl).then(async (r) => new Uint8Array(await r.arrayBuffer())),
      meta ? Promise.resolve(meta) : fetch(metaUrl).then((r) => r.json()),
      weightsBytes ? Promise.resolve(new Uint8Array(weightsBytes)) : fetch(weightsUrl).then(async (r) => new Uint8Array(await r.arrayBuffer())),
    ]);
    const treeModule = await WebAssembly.compile(tBytes);
    const copy = new Float32Array(wBytes.buffer.slice(wBytes.byteOffset, wBytes.byteOffset + wBytes.byteLength));
    const guide = new InfinityGuideV2(resolvedMeta, copy, treeModule);
    return {
      wasmBytes: base.wasmBytes,
      treeWasmBytes: tBytes,
      weights: wBytes,
      module: base.module,
      create: (readRender, ctx = {}) => new InfinityController(base.module, readRender, {
        seat: ctx.seat ?? 0,
        depth,
        width,
        adaptive: true,
        guideV2: guide,
        label: 'Infinity G2',
      }),
    };
  };
  const task = load();
  if (!wasmBytes && !treeWasmBytes && !meta && !weightsBytes && depth === INFINITY_DEFAULT_DEPTH && width === INFINITY_DEFAULT_WIDTH) {
    cachedG2Promise = task;
    task.catch(() => { cachedG2Promise = null; });
  }
  return task;
}

export function unloadInfinity() {
  cachedBasePromise = null;
  cachedBaseModule = null;
}

export function unloadInfinityGuide() {
  cachedG1Promise = null;
}

export function unloadInfinityG2() {
  cachedG2Promise = null;
}

export function getInfinityModule() {
  return cachedBaseModule;
}
