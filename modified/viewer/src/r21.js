// R2.1 / T0.5 观测式网络控制器：自带 wasm 与权重，只读取本局渲染缓冲做决策。
// 与 Neon/Prism 一样按席创建实例；为了 TAS 可以回档，实例在检测到帧回退时
// 用自己记录的本回合观测日志重建，整个过程不依赖引擎快照。
// T0.5（KFR2 v3）带安全层与结算搜索层；通过确定性虚拟时钟驱动 kfbot.now()，
// 在保持完整搜索强度的同时保证 TAS 回档、重放与视频导出逐帧一致。
const MAX_BULLETS = 10;
const VIRTUAL_CLOCK_STEP_MS = 0.005;
// Reuse the initialized WASM linear memory when a controller is released or reseeded,
// capped strictly to avoid pinning 500MB–1GB of idle memories per large model.
const idleInstances = new WeakMap();
const MAX_IDLE_INSTANCES = 2;

/** 把 18 动作编号转成引擎的 5 位输入掩码。 */
export function r21ActionToMask(a) {
  const thr = Math.floor(a / 6);
  const trn = Math.floor((a % 6) / 2);
  return (thr === 2 ? 1 : thr === 0 ? 2 : 0) | (trn === 0 ? 4 : trn === 2 ? 8 : 0) | ((a & 1) ? 16 : 0);
}

/** 把引擎的 5 位输入掩码转回 18 动作编号。 */
export function r21MaskToAction(mask) {
  const fwd = mask & 1 ? 1 : 0, back = mask & 2 ? 1 : 0;
  const left = mask & 4 ? 1 : 0, right = mask & 8 ? 1 : 0;
  const thr = fwd > back ? 2 : back > fwd ? 0 : 1;
  const trn = right > left ? 2 : left > right ? 0 : 1;
  return thr * 6 + trn * 2 + (mask & 16 ? 1 : 0);
}

// 与 R2.1 / T0.5 原版一致：渲染缓冲头 138 槽 + 每面墙 4 槽，然后是坦克与子弹。
function readContext(buf, seat, cache) {
  const round = buf[9], count = buf[5], base = 138 + 4 * count;
  if (cache.round !== round) {
    cache.round = round;
    cache.walls = Array.from({ length: count }, (_, i) =>
      Array.from(buf.subarray(138 + 4 * i, 142 + 4 * i)));
  }
  const tanks = [0, 1].map((s) => {
    const p = base + 6 * s;
    return { x: buf[p], y: buf[p + 1], rotation: buf[p + 2], alive: buf[p + 3] > 0.5 };
  });
  const bullets = Array.from({ length: buf[7] }, (_, i) => ({
    x: buf[base + 12 + 2 * i], y: buf[base + 13 + 2 * i],
  }));
  return {
    round, frame: buf[8], mazeW: buf[0], mazeH: buf[1], walls: cache.walls,
    tanks, bullets, seat, frozen: buf[14] > 0.5,
  };
}

function snapshotContext(ctx) {
  return {
    frame: ctx.frame, round: ctx.round, mazeW: ctx.mazeW, mazeH: ctx.mazeH,
    walls: ctx.walls, frozen: ctx.frozen,
    tanks: ctx.tanks.map((t) => ({ ...t })),
    bullets: ctx.bullets.map((b) => ({ ...b })),
  };
}

const MATRIX_KEYS = [
  "TOTAL_MS", "KL", "GAIN", "COMMIT", "REUSE", "ARGMAX", "ITERATIONS", "NODE_CAP",
  "DANGER_WEIGHT", "DODGE_WEIGHT", "SHOT_WEIGHT", "RADIUS", "SHOT_RANGE", "DKO_COST", "STALL_COST",
  "STALL_START", "STALL_RAMP", "SETTLE_RISK", "FORECAST_TICKS", "DODGE_TICKS", "SHOT_TICKS",
];

function configureMatrix(wasm, options = {}) {
  const ptr = wasm.kf_alloc(8 * MATRIX_KEYS.length);
  if (!ptr) throw new Error("matrix configuration allocation failed");
  try {
    const values = new Float64Array(wasm.memory.buffer, ptr, MATRIX_KEYS.length);
    values.set(new Float64Array(wasm.memory.buffer, wasm.kf_matrix_defaults(), values.length));
    for (let i = 0; i < MATRIX_KEYS.length; i++) {
      const value = options[MATRIX_KEYS[i]];
      if (value !== undefined) values[i] = Number(value);
    }
    if (!wasm.kf_matrix_config(ptr)) throw new Error("invalid matrix search configuration");
  } finally {
    wasm.kf_free(ptr);
  }
}

export class R21Instance {
  constructor(module, weights, {
    seat, rngSeed, argmax, label = "R2.1", temperature = 1, heads = false,
    search = null, matrix = false, matrixOptions = null, deterministicClock = true,
  }) {
    this.label = label;
    this.deterministicClock = deterministicClock;
    this.virtualClock = 0;
    const needsClock = WebAssembly.Module.imports(module).some(
      (entry) => entry.module === "kfbot" && entry.name === "now",
    );
    const imports = needsClock ? {
      kfbot: {
        now: () => (this.deterministicClock ? (this.virtualClock += VIRTUAL_CLOCK_STEP_MS) : performance.now()),
      },
    } : {};
    const wasm = new WebAssembly.Instance(module, imports).exports;
    wasm._initialize();
    this.wasm = wasm;
    this.hasConfigure = typeof wasm.kf_configure === "function";
    this.hasSearch = typeof wasm.kf_search_config === "function";
    this.hasMatrix = typeof wasm.kf_matrix_config === "function" && typeof wasm.kf_matrix_defaults === "function";
    this.seat = seat;
    this.argmax = argmax;
    this.temperature = temperature;
    this.heads = heads;
    this.search = search;
    this.matrix = !!matrix && this.hasMatrix;
    this.matrixOptions = matrixOptions ?? {};
    this.executed = 8;
    this.lastFrame = -1;
    this.lastRound = -1;
    this.prevSettleRem = 0;
    this.prevSettleFrame = -1;
    this.lastSettleActive = false;
    this.lastSettleOrigin = false;
    this.lastSettleExit = false;
    this.reinit(weights, seat, rngSeed, {
      argmax, temperature, heads, search, matrix: this.matrix, matrixOptions: this.matrixOptions, deterministicClock,
    });
  }

  _applyConfigure(temp, heads, matrix) {
    if (!this.hasConfigure) return;
    const ok = this.hasMatrix
      ? this.wasm.kf_configure(temp, +heads, +matrix)
      : this.wasm.kf_configure(temp, +heads);
    if (!ok) throw new Error(`${this.label} 参数配置失败`);
    if (this.hasMatrix && matrix) configureMatrix(this.wasm, this.matrixOptions);
  }

  reinit(weights, seat, rngSeed, {
    argmax = this.argmax, temperature = this.temperature, heads = this.heads,
    search = this.search, matrix = this.matrix, matrixOptions = this.matrixOptions,
    deterministicClock = this.deterministicClock,
  } = {}) {
    const wasm = this.wasm;
    // Upstream kfbot.wasm (R2.1 / T0.5 / T0.8r2 / T1.0) exposes kf_logits() / kf_actor_logits() /
    // kf_evaluation() strictly from tank-slot 0. Initializing slot 0 and swapping ctx.tanks[0]<->[1]
    // for seat 1 preserves 100% bit-exact actions while yielding genuine seat-1 logits & WDL eval!
    const swapSeat = seat === 1;
    const internalSeat = swapSeat ? 0 : seat;
    const ptr = wasm.kf_alloc(weights.byteLength);
    if (!ptr) throw new Error(`${this.label} 权重分配失败`);
    try {
      new Uint8Array(wasm.memory.buffer, ptr, weights.byteLength).set(weights);
      if (!wasm.kf_init(ptr, weights.byteLength, internalSeat, rngSeed >>> 0)) {
        throw new Error(`${this.label} 权重无效`);
      }
    } finally {
      wasm.kf_free(ptr);
    }
    const useMatrix = !!matrix && this.hasMatrix;
    this.matrixOptions = matrixOptions ?? {};
    if (this.hasConfigure) {
      const temp = argmax ? 0 : temperature;
      if (!Number.isFinite(temp) || temp < 0) throw new Error(`${this.label} 参数配置失败`);
      this._applyConfigure(temp, heads, useMatrix);
    }
    if (this.hasSearch && search) {
      const settle = search.settle ? 1 : 0;
      const safety = search.safety ? 1 : 0;
      const shadow = search.shadow ? 1 : 0;
      const safetyHorizon = search.safetyHorizon ?? 12;
      const settleMs = search.settleMs ?? 6;
      if (!Number.isInteger(safetyHorizon) || safetyHorizon < 1 || safetyHorizon > 12 ||
          !wasm.kf_search_config(settle, safety, shadow, safetyHorizon, settleMs)) {
        throw new Error(`${this.label} 搜索层配置失败`);
      }
    }
    this.seat = seat;
    this.swapSeat = swapSeat;
    this.argmax = argmax;
    this.temperature = temperature;
    this.heads = heads;
    this.search = search;
    this.matrix = useMatrix;
    this.deterministicClock = deterministicClock;
    this.executed = 8;
    this.lastFrame = -1;
    this.lastRound = -1;
    this.prevSettleRem = 0;
    this.prevSettleFrame = -1;
    this.lastSettleActive = false;
    this.lastSettleOrigin = false;
    this.lastSettleExit = false;
    this.frameView = new Float64Array(wasm.memory.buffer, wasm.kf_input(), 28);
  }

  /** Switch logical seat without re-copying 100-230MB weights (valid because WASM always runs as slot 0). */
  setSeat(seat) {
    if (this.seat === seat) return;
    this.seat = seat;
    this.swapSeat = seat === 1;
    this.lastFrame = -1;
    this.lastRound = -1;
    this.executed = 8;
  }

  /** Reconfigure search layer on the fly (e.g., disable tree search for fast off-thread Watch WDL evaluation). */
  setSearch(search) {
    if (!this.hasSearch) return;
    const settle = search?.settle ? 1 : 0;
    const safety = search?.safety ? 1 : 0;
    const shadow = search?.shadow ? 1 : 0;
    const safetyHorizon = search?.safetyHorizon ?? 12;
    const settleMs = search?.settleMs ?? 6;
    if (Number.isInteger(safetyHorizon) && safetyHorizon >= 1 && safetyHorizon <= 12) {
      this.wasm.kf_search_config(settle, safety, shadow, safetyHorizon, settleMs);
      this.search = search ?? null;
    }
  }

  publicFrame(ctx) {
    if (ctx.tanks.length !== 2 || ctx.bullets.length > MAX_BULLETS) {
      throw new Error(`${this.label} 不支持的公开帧`);
    }
    const view = this.frameView.buffer === this.wasm.memory.buffer
      ? this.frameView
      : (this.frameView = new Float64Array(this.wasm.memory.buffer, this.wasm.kf_input(), 28));
    if (this.swapSeat) {
      const t1 = ctx.tanks[1], t0 = ctx.tanks[0];
      view.set([t1.x, t1.y, t1.rotation, +t1.alive], 0);
      view.set([t0.x, t0.y, t0.rotation, +t0.alive], 4);
    } else {
      const t0 = ctx.tanks[0], t1 = ctx.tanks[1];
      view.set([t0.x, t0.y, t0.rotation, +t0.alive], 0);
      view.set([t1.x, t1.y, t1.rotation, +t1.alive], 4);
    }
    ctx.bullets.forEach((b, i) => view.set([b.x, b.y], 8 + 2 * i));
  }

  _isZh() {
    const lang = typeof document !== "undefined" ? String(document.documentElement?.lang || "").toLowerCase() : "";
    return !lang || lang.startsWith("zh");
  }

  newRound(ctx) {
    const zh = this._isZh();
    const { mazeW: w, mazeH: h } = ctx;
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || w > 12 || h < 1 || h > 10) {
      throw new Error(zh
        ? `${this.label} 仅支持 12×10 以内地图（当前 ${w}×${h}）`
        : `${this.label} only supports mazes up to 12×10 (got ${w}×${h})`);
    }
    const scale = Math.min(400 / (h + 0.125), 692 / (w + 0.125));
    const xs = Array.from({ length: w + 1 }, (_, i) => Math.floor(i * scale));
    const ys = Array.from({ length: h + 1 }, (_, i) => Math.floor(i * scale));
    const hw = new Uint8Array(this.wasm.memory.buffer, this.wasm.kf_hw(), 132);
    const vw = new Uint8Array(this.wasm.memory.buffer, this.wasm.kf_vw(), 130);
    hw.fill(0);
    vw.fill(0);
    for (const [x1, y1, x2, y2] of ctx.walls) {
      const x = xs.indexOf(Math.min(x1, x2)), y = ys.indexOf(Math.min(y1, y2));
      if (x < 0 || y < 0) throw new Error(zh ? `${this.label} 墙体超出公开网格` : `${this.label} wall outside public grid`);
      if (y1 === y2 && Math.max(x1, x2) === xs[x + 1]) hw[12 * y + x] = 1;
      else if (x1 === x2 && Math.max(y1, y2) === ys[y + 1]) vw[10 * x + y] = 1;
      else throw new Error(zh ? `${this.label} 墙体笔画异常` : `${this.label} unexpected wall stroke`);
    }
    this.publicFrame(ctx);
    try {
      if (!this.wasm.kf_new_round(w, h)) {
        throw new Error(zh
          ? `${this.label} 无法初始化该地图（${w}×${h}）：可能包含空洞或异形边界，建议补全为矩形网格或改用 Hybrid / Killfield`
          : `${this.label} failed to initialize ${w}×${h} map: holes or non-rectangular borders are unsupported by observer AIs (fill holes or switch to Hybrid / Killfield)`);
      }
    } catch (error) {
      if (String(error?.message ?? error).includes("unreachable")) {
        console.error(`[${this.label}] WASM unreachable in kf_new_round`, { w, h, wallCount: ctx.walls?.length, frame: ctx.frame, round: ctx.round, error });
        throw new Error(zh
          ? `${this.label} 运行出错（unreachable）：当前 ${w}×${h} 自定义地图可能包含空洞或异形边界，该模型仅支持完整矩形迷宫；可补全空洞或切换为 Hybrid / Killfield / Laika`
          : `${this.label} trapped (unreachable): ${w}×${h} custom map likely has holes or irregular borders unsupported by observer AIs; fill holes or switch to Hybrid / Killfield / Laika`);
      }
      throw error;
    }
    this.lastFrame = ctx.frame;
    this.lastRound = ctx.round;
    this.executed = 8;
    this.prevSettleRem = 0;
    this.prevSettleFrame = -1;
    this.lastSettleActive = false;
    this.lastSettleOrigin = false;
    this.lastSettleExit = false;
  }

  observe(ctx) {
    const zh = this._isZh();
    if (this.lastRound !== ctx.round) this.newRound(ctx);
    if (ctx.frame === this.lastFrame) return;
    if (ctx.frame !== this.lastFrame + 1) {
      throw new Error(zh
        ? `${this.label} 漏掉了公开帧（期望第 ${this.lastFrame + 1} 帧，实际第 ${ctx.frame} 帧）`
        : `${this.label} missed public frame (expected ${this.lastFrame + 1}, got ${ctx.frame})`);
    }
    this.publicFrame(ctx);
    try {
      if (this.wasm.kf_observe(this.executed, ctx.bullets.length) < 0) {
        throw new Error(zh
          ? `${this.label} 观测无效（第 ${ctx.round} 回合第 ${ctx.frame} 帧）`
          : `${this.label} invalid observation (round ${ctx.round}, frame ${ctx.frame})`);
      }
    } catch (error) {
      if (String(error?.message ?? error).includes("unreachable")) {
        console.error(`[${this.label}] WASM unreachable in kf_observe`, { frame: ctx.frame, round: ctx.round, maze: `${ctx.mazeW}x${ctx.mazeH}`, error });
        throw new Error(zh
          ? `${this.label} 观测异常（unreachable）：第 ${ctx.round} 回合第 ${ctx.frame} 帧（地图 ${ctx.mazeW}×${ctx.mazeH}，可能含空洞/异形边界或模型状态失步，建议重置回合或改用 Hybrid / Killfield）`
          : `${this.label} observation trap (unreachable) at round ${ctx.round} frame ${ctx.frame} (${ctx.mazeW}×${ctx.mazeH} map may have holes/irregular borders or desynced state)`);
      }
      throw error;
    }
    this.lastFrame = ctx.frame;
  }

  decide(ctx) {
    if (ctx.frozen || !ctx.tanks[this.seat].alive) {
      this.executed = 8;
      this.lastDetails = null;
      this.prevSettleRem = 0;
      this.prevSettleFrame = -1;
      this.lastSettleActive = false;
      this.lastSettleOrigin = false;
      this.lastSettleExit = false;
      return 8;
    }
    this.virtualClock = 0;
    if (this.matrix && typeof this.wasm.kf_matrix_start === "function") {
      this.wasm.kf_matrix_start(this.deterministicClock ? 0 : performance.now());
    }
    try {
      this.executed = this.hasConfigure
        ? this.wasm.kf_decide(0)
        : this.wasm.kf_decide(this.argmax ? 1 : 0);
    } catch (error) {
      if (String(error?.message ?? error).includes("unreachable")) {
        console.error(`[${this.label}] WASM unreachable in kf_decide`, { frame: ctx.frame, round: ctx.round, maze: `${ctx.mazeW}x${ctx.mazeH}`, error });
        throw new Error(`${this.label} 推理异常（unreachable）：第 ${ctx.round} 回合第 ${ctx.frame} 帧（地图 ${ctx.mazeW}×${ctx.mazeH} 可能含空洞/异形边界，该模型仅支持完整矩形迷宫；可改用 Hybrid / Killfield / Laika）`);
      }
      throw error;
    }
    if (typeof this.wasm.kf_decision === "function") {
      const dec = new Float64Array(this.wasm.memory.buffer, this.wasm.kf_decision(), 2);
      const active = dec[0] === 1;
      const rem = active ? dec[1] : 0;
      const expectedRem = this.prevSettleRem > 0 && this.prevSettleFrame >= 0
        ? Math.max(0, this.prevSettleRem - (ctx.frame - this.prevSettleFrame))
        : 0;
      this.lastSettleOrigin = active && (expectedRem <= 0 || rem !== expectedRem);
      this.lastSettleExit = !active && this.prevSettleRem > 0;
      this.lastSettleActive = active;
      this.prevSettleRem = rem;
      this.prevSettleFrame = active ? ctx.frame : -1;
    } else {
      this.lastSettleOrigin = false;
      this.lastSettleExit = false;
      this.lastSettleActive = false;
    }
    this.lastDetails = this.readAnalysis();
    return this.executed;
  }

  /** 读取刚完成的这一次推理导出的 18 动作 logits 与（T0.5）WDL 局势评估头。 */
  readAnalysis() {
    const wasm = this.wasm;
    if (typeof wasm.kf_logits !== "function") return null;
    const ptr = wasm.kf_logits();
    if (!ptr) return null;
    const logits = new Float32Array(wasm.memory.buffer, ptr, 18).slice();
    let searchOverride = false;
    if (typeof wasm.kf_actor_logits === "function") {
      const aPtr = wasm.kf_actor_logits();
      if (aPtr) {
        const actorLogits = new Float32Array(wasm.memory.buffer, aPtr, 18);
        let bestIdx = 0, bestVal = actorLogits[0];
        for (let i = 1; i < 18; i++) {
          if (actorLogits[i] > bestVal) { bestVal = actorLogits[i]; bestIdx = i; }
        }
        searchOverride = bestIdx !== this.executed;
      }
    }
    let evaluation = null;
    if (this.heads && typeof wasm.kf_evaluation === "function") {
      const evPtr = wasm.kf_evaluation();
      if (evPtr) {
        const ev = new Float32Array(wasm.memory.buffer, evPtr, 5);
        if (Number.isFinite(ev[0]) && Number.isFinite(ev[1])) {
          evaluation = { win: ev[0], loss: ev[1], draw: ev[2], timeout: ev[3], value: ev[4] };
        }
      }
    }
    return { logits, eval: evaluation, searchOverride };
  }

  applied(action) { this.executed = action; }
}

/** 单个席位的控制器。act(obs, mask, dodge, seat) 与既有策略接口一致。 */
export class R21Controller {
  constructor(module, weights, renderBuffer, {
    seat = 0, seed = 0, argmax = true, label = "R2.1",
    temperature = 1, heads = false, search = null, matrix = false, matrixOptions = null,
    deterministicClock = true,
  } = {}) {
    this.module = module;
    this.weights = weights;
    this.renderBuffer = renderBuffer;
    this.seat = seat;
    this.seed = ((seed >>> 0) ^ Math.imul((seat >>> 0) + 1, 2654435761)) >>> 0;
    this.argmax = argmax;
    this.label = label;
    this.temperature = temperature;
    this.heads = heads;
    this.search = search;
    this.matrix = !!matrix;
    this.matrixOptions = matrixOptions ?? null;
    this.deterministicClock = deterministicClock;
    this.cache = {};
    this.instance = null;
    this.history = null;
    this.syncedHistory = null;
    this.lastFrame = -1;
    this.lastRound = -1;
    this.lastAction = 8;
    this.decidedFrame = -1;
    this.lastDetails = null;
    this.settleOriginFrame = -1;
    this.lastSyncFlag = 0;
  }

  get ctx() { return readContext(this.renderBuffer(), this.seat, this.cache); }

  lastAnalysis() { return this.lastDetails; }

  lastSyncNeeded() { return this.lastSyncFlag; }

  getInstance() {
    if (this.instance) return this.instance;
    const idle = idleInstances.get(this.module);
    let pickIdx = -1;
    if (idle?.length) {
      pickIdx = idle.findIndex((entry) => entry && entry.instance.seat === this.seat && entry.instance.heads === this.heads);
      if (pickIdx < 0) pickIdx = idle.findIndex((entry) => entry && entry.instance.seat === this.seat);
      if (pickIdx < 0) pickIdx = idle.length - 1;
    }
    const saved = pickIdx >= 0 ? idle.splice(pickIdx, 1)[0] : null;
    if (saved) {
      const inst = saved.instance;
      // In argmax mode, kf_init's rngSeed is unused; avoid re-copying 116MB of weights on seed/project changes.
      const needsReinit = inst.seat !== this.seat ||
        inst.argmax !== this.argmax ||
        (!this.argmax && saved.seed !== this.seed);
      if (needsReinit) {
        inst.reinit(this.weights, this.seat, this.seed, {
          argmax: this.argmax,
          temperature: this.temperature,
          heads: this.heads,
          search: this.search,
          matrix: this.matrix,
          matrixOptions: this.matrixOptions,
          deterministicClock: this.deterministicClock,
        });
      } else {
        if ((inst.heads !== this.heads || inst.matrix !== (this.matrix && inst.hasMatrix)) && inst.hasConfigure) {
          const temp = this.argmax ? 0 : this.temperature;
          inst._applyConfigure(temp, this.heads, this.matrix && inst.hasMatrix);
          inst.heads = this.heads;
          inst.matrix = this.matrix && inst.hasMatrix;
        }
        inst.deterministicClock = this.deterministicClock;
      }
      this.instance = inst;
    } else {
      this.instance = new R21Instance(this.module, this.weights, {
        seat: this.seat,
        rngSeed: this.seed,
        argmax: this.argmax,
        label: this.label,
        temperature: this.temperature,
        heads: this.heads,
        search: this.search,
        matrix: this.matrix,
        matrixOptions: this.matrixOptions,
        deterministicClock: this.deterministicClock,
      });
    }
    return this.instance;
  }

  _recordSettleState(ctx) {
    if (this.instance.lastSettleOrigin) this.settleOriginFrame = ctx.frame;
    else if (!this.instance.lastSettleActive) this.settleOriginFrame = -1;
    this.lastSyncFlag = this.instance.lastSettleOrigin ? 1 : (this.instance.lastSettleExit ? 2 : 0);
  }

  resetInstance(ctx) {
    this.getInstance().newRound(ctx);
    this.history = null;
    this.settleOriginFrame = -1;
    this.lastAction = this.instance.decide(ctx);
    this._recordSettleState(ctx);
    this.lastDetails = this.instance.lastDetails ?? null;
    this.decidedFrame = ctx.frame;
    this.saveObservation(ctx);
  }

  saveObservation(ctx, synced = true) {
    this.history = {
      ctx: snapshotContext(ctx),
      action: this.lastAction,
      settleOrigin: this.settleOriginFrame,
      previous: this.history,
    };
    if (synced) this.syncedHistory = this.history;
    this.lastFrame = ctx.frame;
    this.lastRound = ctx.round;
  }

  capture() { return { history: this.history, cache: { ...this.cache } }; }

  restore(saved) {
    this.history = saved?.history ?? null;
    this.cache = { ...saved?.cache };
    this.lastFrame = this.history?.ctx.frame ?? -1;
    this.lastRound = this.history?.ctx.round ?? -1;
    this.lastAction = this.history?.action ?? 8;
    this.settleOriginFrame = this.history?.settleOrigin ?? -1;
    this.decidedFrame = -1;
    this.lastDetails = null;
    this.lastSyncFlag = 0;
  }

  /** Argmax uses the observed frames, executed actions, and any active T0.5 settle-plan origin. */
  syncInstance() {
    if (this.history === this.syncedHistory) return;
    const replay = [];
    for (let row = this.history; row; row = row.previous) replay.push(row);
    const first = replay.pop();
    const targetOrigin = this.history?.settleOrigin ?? -1;
    const instance = this.getInstance();
    instance.newRound(first.ctx);
    if (first.ctx.frame === targetOrigin) instance.decide(first.ctx);
    let action = first.action;
    for (let row = replay.pop(); row; row = replay.pop()) {
      instance.applied(action);
      instance.observe(row.ctx);
      if (row.ctx.frame === targetOrigin) instance.decide(row.ctx);
      action = row.action;
    }
    instance.applied(action);
    this.syncedHistory = this.history;
  }

  act(_observation, _mask, _dodge, seat = this.seat) {
    if (seat !== this.seat) this.seat = seat;
    const ctx = this.ctx;
    if (ctx.frozen || !ctx.tanks[this.seat].alive) {
      // A dead tank or frozen settlement frame always outputs neutral (8) and can never
      // revive before the next round, so never pay syncInstance() / WASM replay cost here.
      this.observeOnly(this.seat, 2);
      this.decidedFrame = ctx.frame;
      return 8;
    }
    if (!this.history || ctx.round !== this.lastRound ||
        (ctx.frame !== this.lastFrame && ctx.frame !== this.lastFrame + 1)) {
      this.resetInstance(ctx);
      return this.lastAction;
    }
    if (ctx.frame === this.lastFrame) {
      if (this.decidedFrame === ctx.frame) return this.lastAction;
      this.syncInstance();
      const decided = this.instance.decide(ctx);
      this._recordSettleState(ctx);
      this.lastDetails = this.instance.lastDetails ?? null;
      this.decidedFrame = ctx.frame;
      this.lastAction = decided;
      if (this.history.action !== decided || this.history.settleOrigin !== this.settleOriginFrame) {
        this.history = { ...this.history, action: decided, settleOrigin: this.settleOriginFrame };
        this.syncedHistory = this.history;
      }
      return decided;
    }
    this.syncInstance();
    this.instance.observe(ctx);
    this.lastAction = this.instance.decide(ctx);
    this._recordSettleState(ctx);
    this.lastDetails = this.instance.lastDetails ?? null;
    this.decidedFrame = ctx.frame;
    this.saveObservation(ctx);
    return this.lastAction;
  }

  /** 只推进观测状态不做神经网络推理或 WASM 追帧，供 AI 意图快速追帧与动作缓存重放使用。
   *  仅在后续真正需要神经网络决策（act）时才惰性同步 WASM 实例，避免回退/快进缓存帧时重复重放整局。
   *  syncTransition: 0=无变化, 1=记录本帧为结算计划起点(origin), 2=记录本帧退出结算计划(exit)。 */
  observeOnly(seat = this.seat, syncTransition = 0) {
    if (seat !== this.seat) this.seat = seat;
    const ctx = this.ctx;
    this.lastSyncFlag = 0;
    if (!this.history || ctx.round !== this.lastRound ||
        (ctx.frame !== this.lastFrame && ctx.frame !== this.lastFrame + 1)) {
      this.history = null;
      this.syncedHistory = null;
      this.settleOriginFrame = syncTransition === 1 ? ctx.frame : -1;
      this.lastAction = 8;
      this.decidedFrame = -1;
      this.lastDetails = null;
      this.saveObservation(ctx, false);
      return;
    }
    if (ctx.frame === this.lastFrame) return;
    if (syncTransition === 1) this.settleOriginFrame = ctx.frame;
    else if (syncTransition === 2) this.settleOriginFrame = -1;
    this.lastAction = 8;
    this.decidedFrame = -1;
    this.lastDetails = null;
    this.saveObservation(ctx, false);
  }

  /** 引擎实际执行的动作可能被 TAS 覆盖或延迟队列改写，用它修正下一步观测。 */
  applied(action) {
    if (!Number.isInteger(action) || action < 0 || action > 17) return;
    this.lastAction = action;
    const last = this.history;
    if (!last || last.action === action) return;
    this.history = { ...last, action };
    if (this.syncedHistory === last) {
      this.instance.applied(action);
      this.syncedHistory = this.history;
    }
  }

  close() {
    if (this.instance && this.argmax) {
      let idle = idleInstances.get(this.module);
      if (!idle) idleInstances.set(this.module, idle = []);
      idle.push({ seed: this.seed, instance: this.instance });
      while (idle.length > MAX_IDLE_INSTANCES) idle.shift();
    }
    this.instance = null;
    this.history = null;
    this.syncedHistory = null;
  }
}

export async function readResponseBytes(resp, onChunk) {
  const encoding = resp.headers?.get?.("content-encoding");
  const declared = Number(resp.headers?.get?.("content-length"));
  const total = (!encoding || encoding === "identity") && Number.isSafeInteger(declared) && declared > 0 ? declared : 0;
  if (!resp.body?.getReader || !onChunk) {
    const bytes = new Uint8Array(await resp.arrayBuffer());
    onChunk?.(bytes.byteLength, bytes.byteLength);
    return bytes;
  }

  // For normal disk-served weights, write each network chunk directly into the final buffer.
  let bytes = null;
  if (total) {
    try { bytes = new Uint8Array(total); }
    catch (error) { if (!(error instanceof RangeError)) throw error; }
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let loaded = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      if (bytes && loaded + value.byteLength > bytes.byteLength) {
        chunks.push(bytes.subarray(0, loaded));
        bytes = null;
      }
      if (bytes) bytes.set(value, loaded);
      else chunks.push(value);
      loaded += value.byteLength;
      onChunk(loaded, loaded <= total ? total : 0);
    }
  } finally {
    reader.releaseLock();
  }
  onChunk(loaded, loaded);
  if (bytes) return loaded === bytes.byteLength ? bytes : bytes.slice(0, loaded);

  const output = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function createSharedModelLoader(wasmUrl, weightsUrl, label, defaults = {}) {
  let promise = null;
  let loadedModule = null;
  let lastProgress = null;
  let activeAbort = null;
  const listeners = new Set();
  const notify = (info) => {
    lastProgress = info;
    for (const fn of listeners) {
      try { fn(info); } catch { /* ignore UI progress listener errors */ }
    }
  };
  const start = () => {
    if (!promise) {
      const abortCtrl = typeof AbortController === "function" ? new AbortController() : null;
      activeAbort = abortCtrl;
      const fetchOpts = abortCtrl ? { signal: abortCtrl.signal } : undefined;
      promise = (async () => {
        notify({ label, stage: "fetch", loaded: 0, total: 0 });
        const [wasmResp, weightsResp] = await Promise.all([fetch(wasmUrl, fetchOpts), fetch(weightsUrl, fetchOpts)]);
        if (!wasmResp.ok || !weightsResp.ok) {
          throw new Error(`${label} 资源加载失败: wasm=${wasmResp.status}, weights=${weightsResp.status}`);
        }
        let lastReport = -Infinity;
        const [wasmBytes, weights] = await Promise.all([
          wasmResp.arrayBuffer(),
          readResponseBytes(weightsResp, (loaded, total) => {
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            if (!(total && loaded >= total) && now - lastReport < 60) return;
            lastReport = now;
            notify({ label, stage: "download", loaded, total });
          }),
        ]);
        if (abortCtrl?.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        notify({ label, stage: "compile", loaded: weights.byteLength, total: weights.byteLength });
        const module = await WebAssembly.compile(wasmBytes);
        if (abortCtrl?.signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }
        loadedModule = module;
        return {
          module,
          wasmBytes,
          weights,
          create: (renderBuffer, context = {}) => new R21Controller(module, weights, renderBuffer, {
            ...defaults,
            label,
            seat: context.seat ?? 0,
            seed: context.seed ?? 0,
            argmax: context.argmax !== false,
            heads: context.heads ?? defaults.heads ?? false,
            deterministicClock: context.deterministicClock !== false,
          }),
        };
      })().catch((error) => {
        if (activeAbort === abortCtrl) activeAbort = null;
        promise = null;
        loadedModule = null;
        lastProgress = null;
        throw error;
      }).finally(() => {
        if (activeAbort === abortCtrl) activeAbort = null;
      });
    }
    return promise;
  };
  const loader = ({ onProgress, signal } = {}) => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      return Promise.reject(err);
    }
    const task = start();
    if (!onProgress && !signal) return task;
    if (onProgress) {
      listeners.add(onProgress);
      if (lastProgress) {
        try { onProgress(lastProgress); } catch { /* ignore */ }
      }
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        if (onProgress) listeners.delete(onProgress);
        signal?.removeEventListener?.("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        const err = signal.reason instanceof Error ? signal.reason : new Error("Aborted");
        if (err.name !== "AbortError") err.name = "AbortError";
        reject(err);
      };
      signal?.addEventListener?.("abort", onAbort, { once: true });
      task.then(
        (result) => { cleanup(); resolve(result); },
        (error) => { cleanup(); reject(error); },
      );
    });
  };
  loader.clear = () => {
    if (activeAbort) {
      try { activeAbort.abort(); } catch {}
      activeAbort = null;
    }
    if (loadedModule) {
      idleInstances.delete(loadedModule);
      loadedModule = null;
    }
    promise = null;
    lastProgress = null;
    listeners.clear();
  };
  return loader;
}

const loadR21Shared = createSharedModelLoader(
  new URL("../assets/r21/kfbot.wasm", import.meta.url),
  new URL("../assets/r21/kfnet.bin", import.meta.url),
  "R2.1",
);

const loadT05Shared = createSharedModelLoader(
  new URL("../assets/t05/kfbot.wasm", import.meta.url),
  new URL("../assets/t05/kfnet.bin", import.meta.url),
  "T0.5",
  {
    heads: false,
    search: { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 },
  },
);

const loadT08r2Shared = createSharedModelLoader(
  new URL("../assets/t08r2/kfbot.wasm", import.meta.url),
  new URL("../assets/t08r2/kfnet.bin", import.meta.url),
  "T0.8r2",
  {
    heads: false,
    search: { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 },
    matrix: false,
  },
);

const loadT10Shared = createSharedModelLoader(
  new URL("../assets/t10/kfbot.wasm", import.meta.url),
  new URL("../assets/t10/kfnet.bin", import.meta.url),
  "T1.0",
  {
    heads: false,
    search: { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 },
    matrix: false,
  },
);

/** 读取一次 R2.1 wasm 与权重，之后给每个席位建立独立实例。支持流式进度回调与取消等待。 */
export function loadR21(options) {
  return loadR21Shared(options);
}

/** 读取一次 T0.5 wasm 与权重，开启完整结算搜索与安全层（与独立版 KF_PAGE_SEARCH=true 一致）。
 *  对局席默认关闭辅助评估头以节省 ~5 ms/帧；AI 意图与评分运行时再按需开启 heads: true。 */
export function loadT05(options) {
  return loadT05Shared(options);
}

/** 读取一次 T0.8r2 wasm 与权重（KFR2 v4，带结算搜索、安全层及 WDL 局势评估头）。 */
export function loadT08r2(options) {
  return loadT08r2Shared(options);
}

/** 读取一次 T1.0 wasm 与权重（KFR2 v3 bf16，带结算搜索、安全层及 WDL 局势评估头）。 */
export function loadT10(options) {
  return loadT10Shared(options);
}

/** 释放指定观测式模型的共享缓存与闲置 WASM 实例，便于垃圾回收释放数百 MB 内存。 */
export function unloadSharedObserver(id, module = null) {
  if (module) idleInstances.delete(module);
  if (id === "t10") loadT10Shared.clear();
  else if (id === "t08r2") loadT08r2Shared.clear();
  else if (id === "t05") loadT05Shared.clear();
  else if (id === "r21") loadR21Shared.clear();
}

/** 将从单文件 HTML 导入的观测式 AI（kfbot.wasm + kfnet.bin）编译并包装为运行时策略对象。 */
export async function createObserverPolicy(wasmBytes, weightsBytes, {
  label = "Imported AI",
  search = null,
  matrix = false,
  matrixOptions = null,
} = {}) {
  const rawWasm = wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes);
  const weights = weightsBytes instanceof Uint8Array ? weightsBytes : new Uint8Array(weightsBytes);
  const module = await WebAssembly.compile(rawWasm);
  const exports = WebAssembly.Module.exports(module).map((e) => e.name);
  const hasSearch = exports.includes("kf_search_config");
  const hasLogits = exports.includes("kf_logits");
  const hasEval = exports.includes("kf_evaluation") && exports.includes("kf_configure");
  const effectiveSearch = hasSearch
    ? (search ?? { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 })
    : null;
  return {
    module,
    wasmBytes: rawWasm.buffer.slice(rawWasm.byteOffset, rawWasm.byteOffset + rawWasm.byteLength),
    weights,
    search: effectiveSearch,
    matrix: !!matrix && exports.includes("kf_matrix_config"),
    matrixOptions: matrixOptions ?? null,
    label,
    hasLogits,
    hasEval,
    create: (renderBuffer, context = {}) => new R21Controller(module, weights, renderBuffer, {
      label,
      seat: context.seat ?? 0,
      seed: context.seed ?? 0,
      argmax: context.argmax !== false,
      heads: context.heads ?? false,
      search: effectiveSearch,
      matrix: !!matrix && exports.includes("kf_matrix_config"),
      matrixOptions: matrixOptions ?? null,
      deterministicClock: context.deterministicClock !== false,
    }),
  };
}
