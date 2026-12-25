// Shared schema-24 board reconstruction, own actor and round management.
import { HybridPolicy } from "./prism-hybrid.js?v=t05-perf-20261128";

// Only the two occupied cells and the maze walls enter this encoder. The same
// embedding can be used by both seats and the simulated branches on a board.
export class PrismModel extends HybridPolicy {
  constructor(manifest, weights) {
    super(manifest, weights);
    this.mapWalls = new Uint8Array(120);
    this.mapCells = new Map();
  }

  mapFeatures(observation) {
    let mine = 120, other = 120, changed = false;
    for (let cell = 0; cell < 120; cell++) {
      const start = cell * 7;
      const walls = observation[start] + 2 * observation[start + 1] + 4 * observation[start + 2]
        + 8 * observation[start + 3] + 16 * observation[start + 4];
      if (this.mapWalls[cell] !== walls) {
        this.mapWalls[cell] = walls;
        changed = true;
      }
      if (observation[start + 5]) mine = cell;
      if (observation[start + 6]) other = cell;
    }
    if (changed) this.mapCells.clear();
    const key = mine * 121 + other;
    let embedding = this.mapCells.get(key);
    if (!embedding) {
      if (this.mapCells.size >= 384) this.mapCells.clear();
      embedding = this.encodeMap(observation);
      this.mapCells.set(key, embedding);
    }
    return embedding;
  }
}

// The private rollouts use the same named tensors and public features as the
// learned policy. Dense layers are evaluated in WebAssembly SIMD.
const tensorOrder = [
  'bullets.0.weight',
  'bullets.0.bias',
  'bullets.2.weight',
  'bullets.2.bias',
  'scalars.0.weight',
  'scalars.0.bias',
  'trunk.0.weight',
  'trunk.0.bias',
  'derived_up.weight',
  'derived_up.bias',
  'actor.weight',
  'actor.bias',
  'dodge_delta.0.weight',
  'dodge_delta.0.bias',
  'dodge_delta.2.weight',
  'dodge_delta.2.bias',
  'ammo_delta.0.weight',
  'ammo_delta.0.bias',
  'ammo_delta.2.weight',
  'ammo_delta.2.bias',
  'dodge_alpha_old',
  'ammo_alpha_old',
  'idle_logit_penalty'
];
export class NativePredictor {
  constructor(api, model) {
    this.api = api;
    this.model = model;
    this.hasDerived = !!model.manifest.tensors['derived_up.weight'];
    this.derivedBuf = new Float32Array(27);
    this.h = api.pn_new(model.weights.length);
    new Float32Array(api.memory.buffer, api.pn_weights(this.h), model.weights.length).set(
      model.weights
    );
    const offsets = new Uint32Array(api.memory.buffer, api.pn_offsets(this.h), 24);
    offsets.fill(0xffffffff);
    for (let i = 0; i < tensorOrder.length; i++) {
      const spec = model.manifest.tensors[tensorOrder[i]];
      if (spec) offsets[i] = spec.offset;
    }
    this._inPtr = api.pn_input(this.h);
    this._memBuf = api.memory.buffer;
    this._inbox = new Float32Array(this._memBuf, this._inPtr, 1193);
  }
  close() {
    if (this.h) {
      this.api.pn_free(this.h);
      this.h = 0;
    }
  }
  logits(o) {
    const api = this.api,
      model = this.model;
    if (api.memory.buffer !== this._memBuf) {
      this._memBuf = api.memory.buffer;
      this._inbox = new Float32Array(this._memBuf, this._inPtr, 1193);
    }
    const inbox = this._inbox;
    inbox.set(o.length === 1038 ? o : o.subarray(0, 1038));
    inbox.set(model.mapFeatures(o), 1038);
    if (this.hasDerived) inbox.set(model.derivedFeatures(o, this.derivedBuf), 1166);
    const outPtr = api.pn_infer(this.h);
    return new Float32Array(api.memory.buffer, outPtr, 18);
  }
  act(o) {
    return argBest(this.logits(o));
  }
}

// A movement is throttle × turn. Its low bit requests the trigger.
export function argBest(scores) {
  let best = 0;
  for (let i = 1; i < scores.length; i++) if (scores[i] > scores[best]) best = i;
  return best;
}

function observedControl(observation, mask, previous) {
  const forward = (observation[870] * observation[872] + observation[871] * observation[873]) * 0.5;
  let throttle = forward > 0.021 ? 2 : forward < -0.016 ? 0 : 1;
  if (throttle === 1 && observation[878] > 0.5 && previous >= 0) throttle = Math.floor(previous / 6);
  const turn = observation[874] > 0.32 ? 2 : observation[874] < -0.32 ? 0 : 1;
  let fired = 0;
  for (let slot = 0; slot < 10; slot++) {
    const offset = 900 + 10 * slot;
    if (mask[slot] && !observation[offset + 4] && observation[offset + 6] > 0.999) {
      fired = 1;
      break;
    }
  }
  return 6 * throttle + 2 * turn + fired;
}

export class PublicDuelWorld {
  constructor(api, model) {
    this.api = api;
    this.handle = api.ps_new();
    this.model = new NativePredictor(api, model);
  }
  close() {
    if (!this.handle) return;
    this.api.ps_free(this.handle);
    this.handle = 0;
    this.model.close();
  }
  sync(observation, mask, history) {
    const api = this.api;
    const buffer = new Float32Array(api.memory.buffer, api.ps_input(this.handle), 1044);
    buffer.set(observation.subarray(0, 1028));
    buffer.set(mask, 1028);
    buffer.set(history, 1038);
    api.ps_sync(this.handle);
  }
  predictOwn() {
    const address = this.api.ps_observe(this.handle, 0, 1);
    return this.model.act(new Float32Array(this.api.memory.buffer, address, 1038));
  }
}

export class PublicDuelController {
  constructor(api, base, World = PublicDuelWorld) {
    this.world = new World(api, base);
    this.history = new Float32Array(6);
    this.needsReset = true;
    this.lastClock = -1;
    this.width = 0;
    this.height = 0;
    this.escapePlan = null;
    this.settlementAge = 0;
    this.idleFrames = 0;
    this.repositionFrames = 0;
    this.quietOpponentFrames = 0;
  }
  capture() {
    return {
      needsReset: this.needsReset,
      lastClock: this.lastClock,
      width: this.width,
      height: this.height,
      history: Array.from(this.history),
      escapePlan: this.escapePlan ? { ...this.escapePlan } : null,
      settlementAge: this.settlementAge,
      idleFrames: this.idleFrames,
      repositionFrames: this.repositionFrames,
      quietOpponentFrames: this.quietOpponentFrames,
    };
  }
  restore(saved) {
    if (!saved) return;
    this.needsReset = saved.needsReset;
    this.lastClock = saved.lastClock;
    this.width = saved.width;
    this.height = saved.height;
    this.history.set(saved.history);
    this.escapePlan = saved.escapePlan ? { ...saved.escapePlan } : null;
    this.settlementAge = saved.settlementAge;
    this.idleFrames = saved.idleFrames;
    this.repositionFrames = saved.repositionFrames;
    this.quietOpponentFrames = saved.quietOpponentFrames;
  }
  release() {}
  close() {
    this.world.close();
  }
  startRound(observation) {
    this.needsReset = false;
    this.width = 0;
    this.height = 0;
    for (let cell = 0; cell < 120; cell++)
      if (observation[cell * 7]) {
        this.width = Math.max(this.width, Math.floor(cell / 10) + 1);
        this.height = Math.max(this.height, (cell % 10) + 1);
      }
    this.history.set([-1, -1, -1, 0, 0, 0]);
    this.escapePlan = null;
    this.settlementAge = 0;
    this.idleFrames = 0;
    this.repositionFrames = 0;
    this.quietOpponentFrames = 0;
  }
  record(observation, mask) {
    const history = this.history,
      previous = history[0];
    const action = observedControl(observation, mask, previous);
    if (observation[1006] > 0) {
      history[2] = history[1];
      history[1] = previous;
      history[0] = action;
      history[3] += Number(previous >= 0 && previous !== action);
      history[4]++;
      history[5] = action >> 1 === 4 ? history[5] + 1 : 0;
    }
    return action;
  }
  /** Fast observation-only advance for Prism 2 mid-round priming (skips expensive WASM rollouts
   *  while preserving both `history` and the lightweight standoff/settlement scalar counters). */
  observeOnlyObs(o, mask) {
    if (!o || !o[865] || o[1005]) {
      this.needsReset = true;
      return;
    }
    if (this.needsReset || o[1006] < this.lastClock || o[1006] === 0) this.startRound(o);
    this.lastClock = o[1006];
    const observed = this.record(o, mask);
    if (!o[877]) {
      this.settlementAge++;
      return;
    }
    const motionless = Math.hypot(o[872], o[873]) < 0.004 && Math.abs(o[874]) < 0.01 && !(observed & 1);
    this.quietOpponentFrames = motionless ? this.quietOpponentFrames + 1 : 0;
    if (this.quietOpponentFrames >= 360 && !(o[1000] > 0.35 && o[1028])) return;
    const range = o[885] * (this.width + this.height);
    const wallDetour = o[880] >= 0.032 && !o[890] && !o[895];
    const still = Math.hypot(o[860], o[861]) < 0.018 && Math.hypot(o[872], o[873]) < 0.018;
    this.idleFrames = still ? this.idleFrames + 1 : 0;
    if (this.idleFrames >= 65 && !this.repositionFrames && (range > 1.35 || wallDetour) && !o[1028]) {
      this.repositionFrames = 16;
    }
    if (!this.repositionFrames) return;
    this.repositionFrames--;
    if (!this.repositionFrames) this.idleFrames = 0;
    if (!((range <= 1.25 && !wallDetour) || o[1028] || (o[895] && o[898] < 0.08)) && o[890] && !o[891] && o[864] && !o[1009]) {
      this.repositionFrames = 0;
      this.idleFrames = 0;
    }
  }
  surviveSettlement(observation, mask) {
    const age = this.settlementAge++;
    if (!observation[1028]) return 8;
    if (!this.escapePlan || (!this.escapePlan.safe && age - this.escapePlan.start >= 2)) {
      this.world.sync(observation, mask, this.history);
      const code = this.world.api.ps_escape(this.world.handle, Math.max(1, 75 - age));
      this.escapePlan = {
        first: code & 31,
        next: (code >> 5) & 31,
        switchAt: (code >> 10) & 127,
        safe: Boolean(code & (1 << 17)),
        start: age
      };
    }
    const plan = this.escapePlan;
    return age - plan.start < plan.switchAt ? plan.first : plan.next;
  }
  breakStandoff(o, mask, range, observed) {
    const wallDetour = o[880] >= 0.032 && !o[890] && !o[895];
    const still = Math.hypot(o[860], o[861]) < 0.018 && Math.hypot(o[872], o[873]) < 0.018;
    this.idleFrames = still ? this.idleFrames + 1 : 0;
    if (this.idleFrames >= 65 && !this.repositionFrames && (range > 1.35 || wallDetour) && !o[1028])
      this.repositionFrames = 16;
    if (!this.repositionFrames) return null;
    this.repositionFrames--;
    if (!this.repositionFrames) this.idleFrames = 0;
    if ((range <= 1.25 && !wallDetour) || o[1028] || (o[895] && o[898] < 0.08)) return null;
    if (o[890] && !o[891] && o[864]) {
      if (o[1009]) return 8;
      this.repositionFrames = 0;
      this.idleFrames = 0;
      return 9;
    }
    this.world.sync(o, mask, this.history);
    return this.world.api.ps_reposition(this.world.handle, observed);
  }
  againstStationary(o, mask, observed, dodge) {
    const motionless = Math.hypot(o[872], o[873]) < 0.004 && Math.abs(o[874]) < 0.01 && !(observed & 1);
    this.quietOpponentFrames = motionless ? this.quietOpponentFrames + 1 : 0;
    if (this.quietOpponentFrames < 360 || (o[1000] > 0.35 && o[1028])) return null;
    const world = this.world;
    world.sync(o, mask, this.history);
    if (o[864] && !o[1009]) {
      let chosen = -1,
        best = 0.2;
      for (let m = 0; m < 9; m++) {
        if (dodge[m] < 0) continue;
        const action = m * 2 + 1;
        const value = world.api.ps_probe(world.handle, action, 8, 38);
        if (value > best) {
          best = value;
          chosen = action;
        }
      }
      if (chosen >= 0) return chosen;
    }
    const route = world.api.ps_reposition(world.handle, 8);
    return dodge[route >> 1] >= 0 ? route : null;
  }
}
