// Prism 2 (折光 2), a stateful game controller for schema 24.
import { argBest, PrismModel, PublicDuelWorld, PublicDuelController } from "./duel-common.js?v=tas-release-20261225a";
export { PrismModel, NativePredictor } from "./duel-common.js?v=tas-release-20261225a";

const SEARCH_RANGE = 1.65;

export async function loadPrism2(hybrid, anchor, night) {
  const url = new URL("../assets/prism2.wasm", import.meta.url);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Prism 2 could not load its search engine (HTTP ${response.status})`);
  const wasmBytes = await response.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const factory = createPrism2Factory(instance.exports, hybrid, anchor, night);
  factory.wasmBytes = wasmBytes;
  return factory;
}

// Combine by tensor name. Anchor also supplies the derived-feature residual.
export function blendedModel(hybrid, anchor, night) {
  const parts = [[night, 0.65], [anchor, 0.75], [hybrid, -0.4]];
  const weights = new Float32Array(anchor.weights.length);
  for (const [name, spec] of Object.entries(anchor.manifest.tensors)) {
    const tensors = parts.filter(([policy]) => Object.hasOwn(policy.manifest.tensors, name))
      .map(([policy, factor]) => [policy.tensor(name), factor]);
    for (let i = 0; i < spec.length; i++) {
      let sum = 0;
      for (const [tensor, factor] of tensors) sum += factor * tensor[i];
      weights[spec.offset + i] = halfValue(sum);
    }
  }
  // Match the released policy's signed eight-bit quantization, in blocks of 64.
  for (let start = 0; start < weights.length; start += 64) {
    const end = Math.min(start + 64, weights.length);
    let peak = 0;
    for (let i = start; i < end; i++) peak = Math.max(peak, Math.abs(weights[i]));
    if (!peak) continue;
    const scale = Math.fround(peak / 127);
    for (let i = start; i < end; i++) weights[i] = (Math.round(weights[i] / scale) || 0) * scale;
  }
  return new PrismModel(anchor.manifest, weights);
}

// The two seats share the immutable weights. Each match and each seat owns
// its own search world, opponent history, and settlement plan.
export function createPrism2Factory(api, hybrid, anchor, night) {
  const model = blendedModel(hybrid, anchor, night);
  return (_renderBuffer, context = {}) => new PrismPolicy(api, model, { analysis: !!context?.heads });
}

// Round published FP32 weights to binary16 once, then accumulate in FP32 as
// the viewer does. Round halfway values to even for identical browser weights.
function halfValue(value) {
  if (!value || !Number.isFinite(value)) return value;
  const magnitude = Math.abs(value);
  const unit = 2 ** Math.max(-24, Math.floor(Math.log2(magnitude)) - 10);
  const scaled = magnitude / unit, lower = Math.floor(scaled), fraction = scaled - lower;
  const up = fraction > 0.5 || (fraction === 0.5 && lower % 2 === 1);
  return Math.sign(value) * (lower + Number(up)) * unit;
}

class ImaginedDuel extends PublicDuelWorld {
  predict(seat) {
    const api = this.api;
    const ptr = api.ps_observe(this.handle, seat, 1);
    return this.model.act(new Float32Array(api.memory.buffer, ptr, 1038));
  }
  probe(ours, theirs) {
    return this.api.ps_probe(this.handle, ours, theirs, 8);
  }
  rollout(ours, theirs, horizon, stride) {
    const api = this.api;
    api.ps_reset(this.handle);
    let alive = 3,
      firstDeath = -1;
    for (let tick = 0; tick < horizon; tick++) {
      if (tick >= 1 && (tick - 1) % stride === 0) {
        if (alive & 2) theirs = this.predict(1);
        if (alive & 1) ours = this.predict(0);
      }
      alive = api.ps_step(this.handle, ours, theirs) & 3;
      if (alive !== 3 && firstDeath < 0) firstDeath = tick;
      if (!alive || (firstDeath >= 0 && tick - firstDeath >= 2)) break;
    }
    const score = api.ps_value(this.handle);
    return firstDeath >= 0 ? score / (1 + 0.033 * firstDeath) : score;
  }
}

export class PrismPolicy extends PublicDuelController {
  constructor(api, base, { analysis = false } = {}) {
    super(api, base, ImaginedDuel);
    this.trackAnalysis = analysis;
    this.lastDetails = null;
  }
  lastAnalysis() { return this.lastDetails; }
  act(o, mask = o.subarray(1028), dodge = o.subarray(1018, 1027)) {
    if (!o[865] || o[1005]) {
      this.needsReset = true;
      this.lastDetails = null;
      return 8;
    }
    if (this.needsReset || o[1006] < this.lastClock || o[1006] === 0) this.startRound(o);
    this.lastClock = o[1006];
    const observed = this.record(o, mask);
    const finish = (chosen, rawLogits = null) => {
      if (!this.trackAnalysis && !rawLogits) {
        this.lastDetails = null;
        return chosen;
      }
      const logits = rawLogits ? Float32Array.from(rawLogits) : Float32Array.from(this.world.model.logits(o));
      this.lastDetails = { logits, eval: null, searchOverride: argBest(logits) !== chosen };
      return chosen;
    };
    if (!o[877]) return finish(this.surviveSettlement(o, mask));
    const stationary = this.againstStationary(o, mask, observed, dodge);
    if (stationary !== null) return finish(stationary);

    const world = this.world;
    const rawLogits = world.model.logits(o);
    const logits = rawLogits.slice();
    let baseline = argBest(logits);
    const range = o[885] * (this.width + this.height);
    const reposition = this.breakStandoff(o, mask, range, observed);
    if (reposition !== null) return finish(reposition, rawLogits);

    const pointBlank = range < 1 || (o[895] && o[898] < 0.07);
    if (range > SEARCH_RANGE || (!o[864] && !o[876] && o[1010] < 0.05)) return finish(baseline, rawLogits);

    world.sync(o, mask, this.history);
    const enemy = world.predict(1),
      mayFire = o[864] && !o[1009];
    if (pointBlank && !mayFire) {
      baseline &= ~1;
      for (let i = 0; i < 18; i += 2) logits[i] = Math.max(logits[i], logits[i + 1]);
    }
    const priorWeight = pointBlank ? 0.054 : 0.043;
    const probeWeight = pointBlank ? 0.08 : 0.06;
    const width = pointBlank ? 5 : 4;
    const horizon = pointBlank ? 8 : 10;
    const stride = pointBlank ? 2 : 3;
    const candidates = [];
    for (let movement = 0; movement < 9; movement++) {
      for (let fire = 0; fire <= (mayFire ? 1 : 0); fire++) {
        const action = 2 * movement + fire;
        const likely = world.probe(action, enemy);
        const returnFire = !(enemy % 2) && o[876] ? world.probe(action, enemy + 1) : likely;
        candidates.push({
          action,
          prior: (logits[action] - logits[baseline]) * priorWeight,
          probe: 0.72 * likely + 0.28 * returnFire
        });
      }
    }
    const first = candidates.find((candidate) => candidate.action === baseline) ?? {
      action: baseline,
      prior: 0,
      probe: world.probe(baseline, enemy)
    };
    candidates.sort((a, b) => b.prior + b.probe - (a.prior + a.probe));
    const shortlist = [
      first,
      ...candidates.filter((candidate) => candidate !== first).slice(0, width - 1)
    ];
    let chosen = baseline, best = -Infinity;
    for (const candidate of shortlist) {
      const outcome = world.rollout(candidate.action, enemy, horizon, stride);
      const score = outcome + candidate.prior + probeWeight * candidate.probe;
      if (score > best) {
        best = score;
        chosen = candidate.action;
      }
      if (candidate === first && outcome > 0.86) break;
    }
    return finish(chosen, rawLogits);
  }
}
