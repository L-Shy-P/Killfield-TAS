const MAP_W = 12;
const MAP_H = 10;
const MAP_C = 7;
const MAP_PLANE = MAP_W * MAP_H;
const MAP_DIM = MAP_PLANE * MAP_C;
const BULLET_OFFSET = 900;
const BULLET_SLOTS = 10;
const BULLET_DIM = 10;
const OBS_DIM = 1028;

// Exact left-to-right IEEE-754 accumulation with 8-way loop unrolling.
function denseInto(input, inputOffset, width, weight, bias, outputs, out, activation = null) {
  const limit = width & ~7;
  for (let o = 0; o < outputs; o += 1) {
    let sum = bias[o];
    const base = o * width;
    let i = 0;
    for (; i < limit; i += 8) {
      const bi = base + i;
      const ii = inputOffset + i;
      sum = (((((((sum + weight[bi] * input[ii])
        + weight[bi + 1] * input[ii + 1])
        + weight[bi + 2] * input[ii + 2])
        + weight[bi + 3] * input[ii + 3])
        + weight[bi + 4] * input[ii + 4])
        + weight[bi + 5] * input[ii + 5])
        + weight[bi + 6] * input[ii + 6])
        + weight[bi + 7] * input[ii + 7];
    }
    for (; i < width; i += 1) sum += weight[base + i] * input[inputOffset + i];
    out[o] = activation === "relu" ? (sum > 0 ? sum : 0)
      : activation === "tanh" ? Math.tanh(sum) : sum;
  }
  return out;
}

// PyTorch Conv2d cross-correlation over a CHW tensor, with OIHW weights.
function conv2dInto(input, inC, inH, inW, weight, bias, outC, stride, out) {
  const outH = Math.floor((inH + 2 - 3) / stride) + 1;
  const outW = Math.floor((inW + 2 - 3) / stride) + 1;
  const inPlane = inH * inW;
  const outPlane = outH * outW;
  const ocStride = inC * 9;
  const inW2 = inW + inW;
  for (let oc = 0; oc < outC; oc += 1) {
    const b = bias[oc];
    const ocWBase = oc * ocStride;
    const ocOutBase = oc * outPlane;
    for (let oy = 0; oy < outH; oy += 1) {
      const iy0 = oy * stride - 1;
      const kyStart = iy0 < 0 ? 1 : 0;
      const kyEnd = iy0 + 2 >= inH ? 2 : 3;
      const fullY = kyStart === 0 && kyEnd === 3;
      const oyOutBase = ocOutBase + oy * outW;
      for (let ox = 0; ox < outW; ox += 1) {
        const ix0 = ox * stride - 1;
        const kxStart = ix0 < 0 ? 1 : 0;
        const kxEnd = ix0 + 2 >= inW ? 2 : 3;
        let sum = b;
        if (fullY && kxStart === 0 && kxEnd === 3) {
          let wBase = ocWBase;
          let inRow0 = iy0 * inW + ix0;
          for (let ic = 0; ic < inC; ic += 1) {
            const inRow1 = inRow0 + inW;
            const inRow2 = inRow0 + inW2;
            sum = ((((((((sum
              + weight[wBase] * input[inRow0])
              + weight[wBase + 1] * input[inRow0 + 1])
              + weight[wBase + 2] * input[inRow0 + 2])
              + weight[wBase + 3] * input[inRow1])
              + weight[wBase + 4] * input[inRow1 + 1])
              + weight[wBase + 5] * input[inRow1 + 2])
              + weight[wBase + 6] * input[inRow2])
              + weight[wBase + 7] * input[inRow2 + 1])
              + weight[wBase + 8] * input[inRow2 + 2];
            wBase += 9;
            inRow0 += inPlane;
          }
        } else {
          for (let ic = 0; ic < inC; ic += 1) {
            const wBase = ocWBase + ic * 9;
            const inBase = ic * inPlane + ix0;
            for (let ky = kyStart; ky < kyEnd; ky += 1) {
              const wRow = wBase + ky * 3;
              const inRow = inBase + (iy0 + ky) * inW;
              for (let kx = kxStart; kx < kxEnd; kx += 1) {
                sum += weight[wRow + kx] * input[inRow + kx];
              }
            }
          }
        }
        out[oyOutBase + ox] = sum > 0 ? sum : 0;
      }
    }
  }
  return out;
}

function toChwInto(observation, grid) {
  let src = 0;
  for (let y = 0; y < MAP_W; y += 1) {
    const rowBase = y * MAP_H;
    for (let x = 0; x < MAP_H; x += 1) {
      let dst = rowBase + x;
      for (let c = 0; c < MAP_C; c += 1) {
        grid[dst] = observation[src++];
        dst += MAP_PLANE;
      }
    }
  }
  return grid;
}

export class HybridPolicy {
  static async load(manifestUrl = "assets/hybrid.json", weightsUrl = "assets/hybrid.bin") {
    const manifest = await fetch(manifestUrl).then((response) => {
      if (!response.ok) throw new Error(`Hybrid manifest: HTTP ${response.status}`);
      return response.json();
    });
    const resolvedWeightsUrl = new URL(weightsUrl, location.href);
    const weights = new Float32Array(await fetch(resolvedWeightsUrl).then((response) => {
      if (!response.ok) throw new Error(`Hybrid weights: HTTP ${response.status}`);
      return response.arrayBuffer();
    }));
    return new HybridPolicy(manifest, weights);
  }

  constructor(manifest, weights) {
    if (manifest.schema !== 24 || manifest.observation !== OBS_DIM || manifest.actions !== 18) {
      throw new Error("Hybrid model does not match engine schema 24 / 1028 / 18");
    }
    if (weights.length !== manifest.floats) throw new Error("Hybrid weights are truncated");
    this.manifest = manifest;
    this.weights = weights;

    const gated = manifest.gated || { dodge: false, ammo: false };
    const hasDerived = !!(manifest.tensors && manifest.tensors["derived_up.weight"]);
    this._t = {
      map0W: this.tensor("map.0.weight"),
      map0B: this.tensor("map.0.bias"),
      map2W: this.tensor("map.2.weight"),
      map2B: this.tensor("map.2.bias"),
      map5W: this.tensor("map.5.weight"),
      map5B: this.tensor("map.5.bias"),
      bul0W: this.tensor("bullets.0.weight"),
      bul0B: this.tensor("bullets.0.bias"),
      bul2W: this.tensor("bullets.2.weight"),
      bul2B: this.tensor("bullets.2.bias"),
      sca0W: this.tensor("scalars.0.weight"),
      sca0B: this.tensor("scalars.0.bias"),
      trunk0W: this.tensor("trunk.0.weight"),
      trunk0B: this.tensor("trunk.0.bias"),
      hasDerived,
      derivedW: hasDerived ? this.tensor("derived_up.weight") : null,
      derivedB: hasDerived ? this.tensor("derived_up.bias") : null,
      actorW: this.tensor("actor.weight"),
      actorB: this.tensor("actor.bias"),
      idlePenalty: this.scalar("idle_logit_penalty"),
      gatedDodge: !!gated.dodge,
      dodge0W: gated.dodge ? this.tensor("dodge_delta.0.weight") : null,
      dodge0B: gated.dodge ? this.tensor("dodge_delta.0.bias") : null,
      dodge2W: gated.dodge ? this.tensor("dodge_delta.2.weight") : null,
      dodge2B: gated.dodge ? this.tensor("dodge_delta.2.bias") : null,
      dodgeAlphaOld: gated.dodge ? this.scalar("dodge_alpha_old") : 0,
      dodgeScale: gated.dodge ? 0 : this.scalar("dodge_scale"),
      gatedAmmo: !!gated.ammo,
      ammo0W: gated.ammo ? this.tensor("ammo_delta.0.weight") : null,
      ammo0B: gated.ammo ? this.tensor("ammo_delta.0.bias") : null,
      ammo2W: gated.ammo ? this.tensor("ammo_delta.2.weight") : null,
      ammo2B: gated.ammo ? this.tensor("ammo_delta.2.bias") : null,
      ammoAlphaOld: gated.ammo ? this.tensor("ammo_alpha_old") : null,
      ammoScale: gated.ammo ? 0 : this.scalar("ammo_scale"),
      shotQualityScale: gated.ammo ? 0 : this.scalar("shot_quality_scale"),
      ammoLockScale: gated.ammo ? 0 : this.scalar("ammo_lock_scale"),
      suicideScale: gated.ammo ? 0 : this.scalar("suicide_scale"),
    };
    const joined = new Float32Array(320);
    this._s = {
      chw: new Float32Array(MAP_DIM),
      c1: new Float32Array(16 * 12 * 10),
      c2: new Float32Array(32 * 6 * 5),
      joined,
      map: joined.subarray(0, 128),
      scalars: joined.subarray(128, 256),
      mean: joined.subarray(256, 288),
      peak: joined.subarray(288, 320),
      b1: new Float32Array(32),
      bEnc: new Float32Array(32),
      scalarInput: new Float32Array(88),
      features: new Float32Array(256),
      derived: new Float32Array(27),
      derivedDelta: new Float32Array(256),
      dodgeH: new Float32Array(64),
      dodgeD: new Float32Array(1),
      ammoH: new Float32Array(64),
      ammoD: new Float32Array(4),
    };
  }

  tensor(name) {
    const spec = this.manifest.tensors[name];
    if (!spec) throw new Error(`Missing Hybrid tensor ${name}`);
    return this.weights.subarray(spec.offset, spec.offset + spec.length);
  }

  scalar(name) { return this.tensor(name)[0]; }

  // 27 derived floats mirroring training/night/hybrid_model.py derived(): ETA
  // weighted threats, both fire windows, clock encoding, dodge safety stats.
  // Slot columns per duel_obs.rs: 4 mine, 5 bounced, 7 reaches_me, 9 eta.
  derivedFeatures(observation, out = new Float32Array(27)) {
    let threatIn = 0;
    let threatAll = 0;
    for (let slot = 0; slot < BULLET_SLOTS; slot += 1) {
      const base = BULLET_OFFSET + slot * BULLET_DIM;
      const eta = observation[base + 9];
      const reach = observation[base + 7];
      const invEta = eta < 0.999 ? 1 - eta : 0;
      const w = reach * invEta;
      threatAll += w;
      if (reach <= 0.5) continue;
      const mine = observation[base + 4] > 0.5;
      const bounced = observation[base + 5] > 0.5;
      if (mine && !bounced) continue;
      threatIn += w;
    }
    out[0] = Math.tanh(6 * threatIn);
    out[1] = Math.tanh(6 * threatAll);
    const etaS = Math.max(0, Math.min(1, observation[893] * 3));
    const oppEta = Math.max(0, Math.min(1, observation[898] * 3));
    out[2] = observation[890] * (1 - etaS);
    out[3] = (1 - etaS) * observation[892];
    out[4] = observation[895] * (1 - oppEta);
    out[5] = observation[895] * (1 - oppEta) * observation[876];
    out[6] = etaS;
    out[7] = oppEta;
    out[8] = observation[863];
    const clock = observation[1006] * 6.28318530718;
    out[9] = Math.sin(clock);
    out[10] = Math.cos(clock);
    out[11] = observation[1010];
    let dMin = Infinity;
    let dMax = -Infinity;
    let dSum = 0;
    let dSumSq = 0;
    let dArg = 0;
    for (let i = 0; i < 9; i += 1) {
      const d = observation[1018 + i];
      if (d < dMin) { dMin = d; dArg = i; }
      if (d > dMax) dMax = d;
      dSum += d;
      dSumSq += d * d;
    }
    const dMean = dSum / 9;
    const dVar = Math.max(0, dSumSq / 9 - dMean * dMean);
    out[12] = dMin;
    out[13] = dMax;
    out[14] = dMean;
    out[15] = Math.sqrt(dVar);
    for (let i = 0; i < 9; i += 1) out[16 + i] = i === dArg ? 1 : 0;
    out[25] = observation[890];
    out[26] = observation[895];
    return out;
  }

  encodeMap(observation, out = new Float32Array(128)) {
    const t = this._t;
    const s = this._s;
    toChwInto(observation, s.chw);
    conv2dInto(s.chw, 7, 12, 10, t.map0W, t.map0B, 16, 1, s.c1);
    conv2dInto(s.c1, 16, 12, 10, t.map2W, t.map2B, 32, 2, s.c2);
    return denseInto(s.c2, 0, 960, t.map5W, t.map5B, 128, out, "tanh");
  }

  logits(observation, mask, dodge) {
    const t = this._t;
    const s = this._s;
    this.encodeMap(observation, s.map);

    const mean = s.mean;
    const peak = s.peak;
    mean.fill(0);
    peak.fill(-Infinity);
    let count = 0;
    for (let slot = 0; slot < BULLET_SLOTS; slot += 1) {
      if (!mask[slot]) continue;
      denseInto(observation, BULLET_OFFSET + slot * BULLET_DIM, BULLET_DIM, t.bul0W, t.bul0B, 32, s.b1, "relu");
      denseInto(s.b1, 0, 32, t.bul2W, t.bul2B, 32, s.bEnc, "relu");
      for (let i = 0; i < 32; i += 1) {
        const v = s.bEnc[i];
        mean[i] += v;
        if (v > peak[i]) peak[i] = v;
      }
      count += 1;
    }
    if (count) {
      for (let i = 0; i < 32; i += 1) mean[i] /= count;
    } else {
      peak.fill(0);
    }

    const scalarInput = s.scalarInput;
    for (let i = 0; i < 60; i += 1) scalarInput[i] = observation[MAP_DIM + i];
    for (let i = 0; i < 28; i += 1) scalarInput[60 + i] = observation[BULLET_OFFSET + 100 + i];
    denseInto(scalarInput, 0, 88, t.sca0W, t.sca0B, 128, s.scalars, "tanh");
    denseInto(s.joined, 0, 320, t.trunk0W, t.trunk0B, 256, s.features, "tanh");
    if (t.hasDerived) {
      this.derivedFeatures(observation, s.derived);
      denseInto(s.derived, 0, 27, t.derivedW, t.derivedB, 256, s.derivedDelta);
      for (let i = 0; i < 256; i += 1) s.features[i] += s.derivedDelta[i];
    }
    const logits = new Float32Array(18);
    denseInto(s.features, 0, 256, t.actorW, t.actorB, 18, logits);

    let dodgeScale;
    if (t.gatedDodge) {
      denseInto(s.features, 0, 256, t.dodge0W, t.dodge0B, 64, s.dodgeH, "tanh");
      denseInto(s.dodgeH, 0, 64, t.dodge2W, t.dodge2B, 1, s.dodgeD);
      dodgeScale = t.dodgeAlphaOld + s.dodgeD[0];
    } else {
      dodgeScale = t.dodgeScale;
    }
    const ammo = observation[863];
    const hit = observation[890];
    const suicide = observation[891];
    const eta = Math.max(0, Math.min(1, observation[893] * 3));
    const hitSoon = hit * (1 - eta);
    let ammoScale; let shotQualityScale; let ammoLockScale; let suicideScale;
    if (t.gatedAmmo) {
      denseInto(s.features, 0, 256, t.ammo0W, t.ammo0B, 64, s.ammoH, "tanh");
      denseInto(s.ammoH, 0, 64, t.ammo2W, t.ammo2B, 4, s.ammoD);
      const a = t.ammoAlphaOld;
      ammoScale = a[0] + s.ammoD[0];
      shotQualityScale = a[1] + s.ammoD[1];
      ammoLockScale = a[2] + s.ammoD[2];
      suicideScale = a[3] + s.ammoD[3];
    } else {
      ammoScale = t.ammoScale;
      shotQualityScale = t.shotQualityScale;
      ammoLockScale = t.ammoLockScale;
      suicideScale = t.suicideScale;
    }
    const fireBias = ammoScale * ammo
      + shotQualityScale * hitSoon
      - ammoLockScale * ((1 - ammo) ** 2) * (1 - hitSoon)
      - suicideScale * suicide;
    for (let action = 0; action < 18; action += 1) {
      logits[action] += dodgeScale * dodge[action >> 1];
      if ((action & 1) === 1) logits[action] += fireBias;
    }
    const idlePressure = Math.max(0, Math.min(1, (observation[1027] * 25 - 8) / 17));
    const idleDelta = idlePressure * t.idlePenalty;
    logits[8] -= idleDelta;
    logits[9] -= idleDelta;
    return logits;
  }

  act(observation, mask, dodge) {
    const logits = this.logits(observation, mask, dodge);
    let best = 0;
    for (let i = 1; i < logits.length; i += 1) if (logits[i] > logits[best]) best = i;
    return best;
  }
}
