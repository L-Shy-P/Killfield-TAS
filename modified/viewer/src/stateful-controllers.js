import { isStatefulController } from './controllers.js?v=tas-release-20261225a';

/** 单席位生命周期与 TAS 回档。上下文（种子等）由外部提供，
 *  让 R2.1 之类自带随机数的策略也能在 TAS 中复现。 */
export class StatefulControllers {
  constructor(getPolicy, readRender, getContext = () => ({})) {
    this.getPolicy = getPolicy;
    this.readRender = readRender;
    this.getContext = getContext;
    this.slots = [null, null]; // { controller, instance }
  }
  make(seat, controller) {
    const context = { ...this.getContext(), seat };
    return this.getPolicy(controller).create(this.readRender, context);
  }
  reset(controllers = []) {
    for (let seat = 0; seat < 2; seat += 1) {
      this.clearSeat(seat);
      const controller = controllers[seat];
      if (controller && isStatefulController(controller)) {
        this.slots[seat] = { controller, instance: this.make(seat, controller) };
      }
    }
  }
  clearSeat(seat) {
    this.slots[seat]?.instance.close?.();
    this.slots[seat] = null;
  }
  ensure(seat, controller) {
    const slot = this.slots[seat];
    if (slot && slot.controller === controller) return slot.instance;
    if (slot) slot.instance.close?.();
    const instance = this.make(seat, controller);
    this.slots[seat] = { controller, instance };
    return instance;
  }
  /** True when `seat` already holds an active stateful instance of `controller`.
   *  When `expectedLastFrame` is provided for observer models (which expose
   *  `lastFrame` / `lastRound`), also verifies that the observer has tracked
   *  every frame up through `expectedLastFrame` of the current round. */
  hasSeat(seat, controller, expectedLastFrame = null) {
    const slot = this.slots[seat];
    if (!slot || slot.controller !== controller) return false;
    const inst = slot.instance;
    if (expectedLastFrame !== null && inst && inst.lastFrame !== undefined) {
      const buf = this.readRender?.();
      const round = buf ? buf[9] : inst.lastRound;
      // Engine frame buf[8] is cumulative across maps (not reset to 0 on Map 2+),
      // matching what R21Controller / T0.5 / T0.8r2 / T1.0 record in inst.lastFrame.
      const expected = buf ? (buf[8] - 1) : expectedLastFrame;
      return inst.lastFrame === expected && inst.lastRound === round;
    }
    return true;
  }
  captureSeat(seat) {
    const slot = this.slots[seat];
    if (!slot) return null;
    const inst = slot.instance;
    return {
      controller: slot.controller,
      snap: inst.capture ? inst.capture() : null,
      release: inst.release ? (s) => inst.release(s) : null,
    };
  }
  restoreSeat(seat, entry) {
    if (!entry) {
      this.clearSeat(seat);
      return;
    }
    const inst = this.ensure(seat, entry.controller);
    inst.restore?.(entry.snap);
  }
  releaseSeat(entry) {
    if (entry?.release && entry.snap != null) entry.release(entry.snap);
  }
  act(seat, controller, obs, mask, dodge) {
    return this.ensure(seat, controller).act(obs, mask, dodge, seat);
  }
  /** 仅推进观测器状态（R2.1 / T0.5 走无参 `observeOnly(seat, syncTransition)`；
   *  Prism 2 预热走带观测数组的 `observeOnlyObs(obs, mask)`）；不支持时返回 false。 */
  observeOnly(seat, controller, syncTransition = 0, obs = null, mask = null) {
    const inst = this.ensure(seat, controller);
    if (obs !== null) {
      if (typeof inst.observeOnlyObs !== 'function') return false;
      inst.observeOnlyObs(obs, mask);
      return true;
    }
    if (typeof inst.observeOnly !== 'function') return false;
    inst.observeOnly(seat, syncTransition);
    return true;
  }
  /** 某些策略（R2.1 / T0.5）需要知道引擎实际执行的动作；其他策略忽略即可。 */
  applied(seat, action) {
    this.slots[seat]?.instance.applied?.(action);
  }
  /** 读取该席位最近一次推理输出的 18 动作 logits / 局势评估信息（供操作评分使用）。 */
  lastAnalysis(seat) {
    return this.slots[seat]?.instance.lastAnalysis?.() ?? null;
  }
  /** 返回最近一步中发生内部搜索计划切换（如 T0.5 结算计划进入/退出）的席位位掩码。
   *  bit 0..1: 兼容标记；bit 2..3: 精确结算起点(origin)；bit 4..5: 精确结算退出(exit)。 */
  lastSyncMask() {
    let mask = 0;
    for (let seat = 0; seat < 2; seat += 1) {
      const kind = this.slots[seat]?.instance.lastSyncNeeded?.() ?? 0;
      if (kind) {
        mask |= (1 << seat);
        if (kind === 1) mask |= (4 << seat);
        else if (kind === 2) mask |= (16 << seat);
      }
    }
    return mask;
  }
  capture() {
    return this.slots.map((slot) => {
      if (!slot) return null;
      const inst = slot.instance;
      return {
        controller: slot.controller,
        snap: inst.capture ? inst.capture() : null,
        release: inst.release ? (s) => inst.release(s) : null,
      };
    });
  }
  restore(saved) {
    if (!saved) return;
    for (let seat = 0; seat < 2; seat += 1) {
      const entry = saved[seat];
      if (!entry) {
        if (this.slots[seat]) {
          this.slots[seat].instance.close?.();
          this.slots[seat] = null;
        }
        continue;
      }
      const inst = this.ensure(seat, entry.controller);
      inst.restore?.(entry.snap);
    }
  }
  release(saved) {
    if (!saved) return;
    for (const entry of saved) {
      if (entry?.release && entry.snap != null) entry.release(entry.snap);
    }
  }
}
