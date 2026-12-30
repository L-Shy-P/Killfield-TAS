/** A frame is a boundary: input[n] advances state n to state n + 1.
 * Engine snapshots remain opaque and owned by the adapter. Project files
 * contain inputs, never Rust pointers or a raw WebAssembly memory image.
 */
import { TAS_CONTROLLER_IDS, LEGACY_TAS_CONTROLLER_IDS, isPolicyController, normalizeControllerId } from './controllers.js?v=tas-release-20261229f';
import { RANKED_REPLAY_MAX_FRAMES, rankedReplaySettings, validateReplayDetails } from './tas-ranked-replay.js?v=tas-release-20261227a';
export const TAS_FORMAT = "killfield-tas";
export const TAS_VERSION = 1;
export const TAS_FPS = 25; // engine/src/constants.rs: FPS
export const TAS_MAX_FRAMES = RANKED_REPLAY_MAX_FRAMES;
export const TAS_OVERRIDE_BIT = 1 << 5;
export const TAS_ACTION_MASK = TAS_OVERRIDE_BIT - 1;
export const TAS_INPUT_MASK = TAS_ACTION_MASK | TAS_OVERRIDE_BIT;
export const TAS_RANKED_EDIT_BIT = 1 << 6;
export const TAS_GENERATOR_INPUT_MASK = TAS_INPUT_MASK | TAS_RANKED_EDIT_BIT;
/** 注册表会随“模型库”动态增长，校验时读最新内容而不是启动时快照。 */
const isKnownController = (id) => TAS_CONTROLLER_IDS.includes(id);
const copy = (value) => JSON.parse(JSON.stringify(value));
const sameInput = (a, b) => a[0] === b[0] && a[1] === b[1] && a[3] === b[3] &&
  (a[2] === b[2] || (a[2]?.length === b[2]?.length && a[2].every((value, i) => value === b[2][i])));
const canonical = (value) => JSON.stringify(Object.fromEntries(
  Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
));

export function isTasSeed(seed) {
  return Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff;
}

export function throwIfSeekCancelled(signal) {
  if (signal?.aborted) throw new DOMException('TAS seek cancelled', 'AbortError');
}

/** Macro-task yield without Chromium's 4ms nested setTimeout clamping. */
let _yieldChannel = null;
const _yieldWaiters = [];
export function yieldToHost() {
  if (typeof window === 'undefined' || typeof MessageChannel !== 'function') {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (!_yieldChannel) {
    _yieldChannel = new MessageChannel();
    _yieldChannel.port1.onmessage = () => {
      const next = _yieldWaiters.shift();
      if (next) next();
    };
  }
  return new Promise((resolve) => {
    _yieldWaiters.push(resolve);
    _yieldChannel.port2.postMessage(null);
  });
}

export const DEFAULT_SEAT_ROLES = Object.freeze(['red', 'black']);

/** Which display role (red / black) each seat wears. The engine derives spawn
 *  cells and random draws from the seat index, so a recorded match cannot be
 *  replayed with its seats swapped — only the presentation may be remapped.
 *  This is metadata only: it never changes simulation, cached actions or any
 *  action-cache key. */
export function seatRolesValue(roles) {
  if (roles === undefined || roles === null) return undefined;
  if (!Array.isArray(roles) || roles.length !== 2
      || !roles.every((role) => role === 'red' || role === 'black')
      || roles[0] === roles[1]) {
    throw new Error("Invalid seat role mapping / 阵营显示映射无效");
  }
  return [...roles];
}

function configValue(config) {
  const normalizedControllers = Array.isArray(config?.controllers)
    ? config.controllers.map((c) => normalizeControllerId(c))
    : null;
  if (!config || !Number.isInteger(config.seed) || config.seed < 0 || config.seed > 0xffffffff
      || !normalizedControllers || normalizedControllers.length !== 2
      || normalizedControllers.some((c) => !isKnownController(c))) {
    throw new Error("Invalid TAS seed or controllers / TAS 种子或控制器无效");
  }
  const value = { seed: config.seed, controllers: normalizedControllers };
  if (config.ranked !== undefined) value.ranked = rankedReplaySettings(config.ranked);
  if (config.mapSeeds !== undefined) {
    if (!Array.isArray(config.mapSeeds) || config.mapSeeds.length > TAS_MAX_FRAMES ||
        ![...config.mapSeeds].every(seed => seed === null || isTasSeed(seed))) {
      throw new Error("Invalid per-map seed list / 地图种子列表无效");
    }
    value.mapSeeds = [...config.mapSeeds];
  }
  const roles = seatRolesValue(config.roles);
  // Only a non-default mapping is stored, so files written by earlier builds
  // and every project created here keep the exact legacy bytes.
  if (roles && (roles[0] !== DEFAULT_SEAT_ROLES[0] || roles[1] !== DEFAULT_SEAT_ROLES[1])) value.roles = roles;
  return value;
}

export function inputValue(input, maxMask = TAS_ACTION_MASK, allowReplay = false, allowStrengths = false) {
  const longest = allowStrengths ? 4 : allowReplay ? 3 : 2;
  if (!Array.isArray(input) || input.length < 2 || input.length > longest
      || ![input[0], input[1]].every(m => Number.isInteger(m) && m >= 0 && m <= maxMask)) {
    throw new Error(`Invalid frame input (two masks, 0–${maxMask}) / 帧输入无效`);
  }
  const value = [...input];
  if (value.length >= 3) value[2] = validateReplayDetails(value[2], value[1]);
  if (value.length === 4) {
    if (!Number.isFinite(value[3]) || value[3] < -360 || value[3] > 360) {
      throw new Error('Invalid instant-turn snap / 瞬间转向角度无效');
    }
  }
  return value;
}

function frameValue(frame, max) {
  if (!Number.isInteger(frame) || frame < 0 || frame > max) {
    throw new Error(`Frame must be within 0–${max} / 帧号超出范围`);
  }
  return frame;
}

function identityValue(identity) {
  if (!identity || typeof identity !== "object" || Array.isArray(identity)
      || typeof identity.engine !== "string" || !identity.engine
      || typeof identity.hybrid !== "string" || !identity.hybrid
      || Object.values(identity).some((v) => typeof v !== "string" || v.length > 1024)) {
    throw new Error("Missing engine/policy identity / 缺少引擎或模型指纹");
  }
  return copy(identity);
}

function requireControllerFingerprints(config, identity) {
  for (const controller of config.controllers) {
    if (isPolicyController(controller) && (typeof identity[controller] !== 'string' || !identity[controller])) {
      throw new Error(`Missing policy fingerprint for ${controller} / 缺少模型指纹，请使用对应版本的 TAS 工程`);
    }
  }
}

export class TasSession {
  constructor(adapter, config, identity, options = {}) {
    this.adapter = adapter;
    this.config = configValue(config);
    this.identity = identityValue(identity);
    this.legacyEngine = options.legacyEngine;
    this.legacySeededEngine = options.legacySeededEngine;
    this.compatibleEngines = options.compatibleEngines ?? [options.compatibleEngine];
    this.frameControllers = options.frameControllers;
    this.recordedActionsAt = options.recordedActionsAt;
    this.beforeRunFrame = options.beforeRunFrame;
    this.maxInputMask = options.allowOverrides ? TAS_GENERATOR_INPUT_MASK : TAS_ACTION_MASK;
    this.allowStrengths = !!options.allowStrengths || !!this.config.ranked;
    requireControllerFingerprints(this.config, this.identity);
    // Resource budgets only; neither changes the simulated input or physics.
    this.checkpointInterval = options.checkpointInterval ?? 25;
    this.maxCheckpoints = options.maxCheckpoints ?? 60;
    if (!Number.isInteger(this.checkpointInterval) || this.checkpointInterval < 1
        || !Number.isInteger(this.maxCheckpoints) || this.maxCheckpoints < 2) {
      throw new Error("Invalid checkpoint budget");
    }
    const available = this.maxCheckpoints - 1; // Frame zero never expires.
    this.bookmarkBudget = Math.floor(available / 8);
    this.archiveBudget = available - this.bookmarkBudget - Math.floor(available / 5);
    this.frame = 0;
    this.inputs = [];
    this.checkpoints = new Map();
    this._rewindCache = new Map();
    this._rewindBudget = this.maxCheckpoints >= 8 ? Math.max(16, Math.min(25, this.checkpointInterval)) : 16;
    this._cacheForwardRewind = this.maxCheckpoints >= 8;
    this.warmCheckpointFrame = null;
    this.pinnedMapStart = null;
    this.slots = new Map();
    this.busy = false;
    this.disposed = false;
    const resetOpts = {};
    if (options.initialCustomMap) resetOpts.customMap = options.initialCustomMap;
    if (Number.isInteger(options.startMapIndex) && options.startMapIndex > 0) resetOpts.startMapIndex = options.startMapIndex;
    adapter.reset(this.config, (resetOpts.customMap || resetOpts.startMapIndex) ? resetOpts : undefined);
    this.checkpoints.set(0, { snapshot: adapter.capture(), bookmark: false });
  }

  get length() { return this.inputs.length; }
  currentInput() { return [...(this.inputs[this.frame] ?? [0, 0])]; }

  _ready() {
    if (this.disposed) throw new Error("TAS session is closed");
    if (this.busy) throw new Error("TAS seek/import in progress / 正在定位或导入");
  }

  _releaseSnapshot(snapshot) {
    if (this._stagedHeld?.has(snapshot)) {
      this._stagedDeferred.add(snapshot);
      return;
    }
    this.adapter.release(snapshot);
  }

  _beginPrefixStage(keepThrough) {
    this._clearRewindCache();
    const held = new Set();
    const savedCheckpoints = new Map();
    const keptCheckpoints = new Map();
    for (const [frame, entry] of this.checkpoints) {
      held.add(entry.snapshot);
      savedCheckpoints.set(frame, entry);
      if (frame <= keepThrough) keptCheckpoints.set(frame, { ...entry });
    }
    const stage = {
      frame: this.frame,
      inputs: this.inputs.slice(),
      warm: this.warmCheckpointFrame,
      pinnedMapStart: this.pinnedMapStart,
      checkpoints: savedCheckpoints,
      held,
      deferred: new Set(),
    };
    this._stagedHeld = held;
    this._stagedDeferred = stage.deferred;
    this.checkpoints = keptCheckpoints;
    this.inputs = this.inputs.slice(0, keepThrough);
    if (this.warmCheckpointFrame !== null && this.warmCheckpointFrame > keepThrough) {
      this.warmCheckpointFrame = null;
    }
    if (this.pinnedMapStart !== null && this.pinnedMapStart > keepThrough) {
      this.pinnedMapStart = null;
    }
    if (this.frame > keepThrough) {
      let nearest = 0;
      for (const frame of this.checkpoints.keys()) {
        if (frame <= keepThrough && frame > nearest) nearest = frame;
      }
      this.adapter.restore(this.checkpoints.get(nearest).snapshot, { background: true });
      this.frame = nearest;
    }
    return stage;
  }

  _commitPrefixStage(stage) {
    this._stagedHeld = null;
    this._stagedDeferred = null;
    const live = new Set();
    for (const { snapshot } of this.checkpoints.values()) live.add(snapshot);
    for (const snapshot of stage.held) {
      if (!live.has(snapshot)) this.adapter.release(snapshot);
    }
  }

  _rollbackPrefixStage(stage) {
    this._stagedHeld = null;
    this._stagedDeferred = null;
    for (const { snapshot } of this.checkpoints.values()) {
      if (!stage.held.has(snapshot)) this.adapter.release(snapshot);
    }
    this.frame = stage.frame;
    this.inputs = stage.inputs;
    this.warmCheckpointFrame = stage.warm;
    this.pinnedMapStart = stage.pinnedMapStart;
    this.checkpoints = stage.checkpoints;
  }

  _releaseMap(map) {
    for (const { snapshot } of map.values()) this._releaseSnapshot(snapshot);
    map.clear();
  }

  _checkpoint(bookmark = false) {
    const frame = this.frame;
    if (frame === 0 || (bookmark ? !this.bookmarkBudget :
      frame % this.checkpointInterval !== 0 && frame !== this.warmCheckpointFrame && frame !== this.pinnedMapStart)) return;
    const existing = this.checkpoints.get(frame);
    if (existing && !bookmark) return;
    const entry = existing ?? { snapshot: this.adapter.capture(), bookmark: false };
    if (bookmark) {
      entry.bookmark = true;
      this.checkpoints.delete(frame);
    }
    this.checkpoints.set(frame, entry);

    if (bookmark) {
      const bookmarked = [...this.checkpoints.values()].filter(saved => saved.bookmark);
      if (bookmarked.length > this.bookmarkBudget) bookmarked[0].bookmark = false;
    }
    if (this.checkpoints.size <= this.maxCheckpoints) return;

    // Each coarser grid is a subset of the previous grid. Keep old frames
    // spread across the whole tape, with denser checkpoints around recent work.
    let stride = this.checkpointInterval;
    const frontier = Math.max(frame, this.length);
    while (Math.floor(frontier / stride) > this.archiveBudget) stride *= 2;
    let removable;
    for (const [candidate, saved] of this.checkpoints) {
      if (candidate === 0 || candidate === this.warmCheckpointFrame || candidate === this.pinnedMapStart || saved.bookmark) continue;
      removable ??= candidate;
      if (candidate % stride !== 0) { removable = candidate; break; }
    }
    if (removable !== undefined) {
      this._releaseSnapshot(this.checkpoints.get(removable).snapshot);
      this.checkpoints.delete(removable);
    }
  }

  _pinWarmCheckpoint() {
    if (this.frame === 0 || this.frame === this.warmCheckpointFrame) return;
    const previous = this.warmCheckpointFrame;
    this.warmCheckpointFrame = this.frame;
    try { this._checkpoint(); }
    catch (error) { this.warmCheckpointFrame = previous; throw error; }
    const old = this.checkpoints.get(previous);
    if (old && !old.bookmark && previous !== this.pinnedMapStart && previous % this.checkpointInterval !== 0) {
      this._releaseSnapshot(old.snapshot);
      this.checkpoints.delete(previous);
    }
  }

  /** Pin the start frame of the currently edited map so upward scrolling
   *  within this map never needs to rewind into an earlier map. */
  pinMapStart(frame = this.frame) {
    if (frame <= 0 || frame !== this.frame || frame === this.pinnedMapStart) return;
    const previous = this.pinnedMapStart;
    this.pinnedMapStart = frame;
    try { this._checkpoint(); }
    catch (error) { this.pinnedMapStart = previous; throw error; }
    const old = previous != null ? this.checkpoints.get(previous) : null;
    if (old && !old.bookmark && previous !== this.warmCheckpointFrame && previous % this.checkpointInterval !== 0) {
      this._releaseSnapshot(old.snapshot);
      this.checkpoints.delete(previous);
    }
  }

  _clearRewindCache(after = -1) {
    if (!this._rewindCache?.size) return;
    for (const [frame, snapshot] of this._rewindCache) {
      if (frame > after) {
        this._releaseSnapshot(snapshot);
        this._rewindCache.delete(frame);
      }
    }
  }

  _cacheRewindFrame(frame) {
    if (frame <= 0 || this.checkpoints.has(frame) || this._rewindCache.has(frame)) return;
    this._rewindCache.set(frame, this.adapter.capture());
    while (this._rewindCache.size > this._rewindBudget) {
      let evict = -1;
      let maxDist = -1;
      for (const k of this._rewindCache.keys()) {
        const dist = Math.abs(k - this.frame);
        if (dist > maxDist || (dist === maxDist && k > evict)) {
          maxDist = dist;
          evict = k;
        }
      }
      if (evict < 0) break;
      this._releaseSnapshot(this._rewindCache.get(evict));
      this._rewindCache.delete(evict);
    }
  }

  _invalidate(after) {
    this._clearRewindCache(after);
    for (const [frame, { snapshot }] of this.checkpoints) {
      if (frame > after) {
        this._releaseSnapshot(snapshot);
        this.checkpoints.delete(frame);
      }
    }
    if (this.warmCheckpointFrame > after) this.warmCheckpointFrame = null;
    if (this.pinnedMapStart !== null && this.pinnedMapStart > after) this.pinnedMapStart = null;
  }

  _runFrame(input, silent, background = false, recordedActions = undefined, cachePreStep = false) {
    // Keep a rolling window of pre-step snapshots during interactive forward replay
    // so reversing direction (scroll down then up) hits O(1) snapshot restore instead
    // of replaying up to 24 frames from the previous checkpoint.
    if (cachePreStep && this._cacheForwardRewind && !background && this.frame > 0 &&
        !this.checkpoints.has(this.frame) && !this._rewindCache.has(this.frame)) {
      this._cacheRewindFrame(this.frame);
    }
    const controllers = this.frameControllers?.(this.frame);
    if (controllers) this.beforeRunFrame?.(this.frame, controllers, { background });
    const options = recordedActions === undefined
      ? { silent, background, controllers }
      : { silent, background, controllers, recordedActions };
    const flags = this.adapter.step([...input], options);
    this.frame += 1;
    this._checkpoint();
    return flags;
  }

  /** Omit masks to replay. Supply masks to record/edit this exact frame. */
  step(masks, { silent = false, background = false, recordedActions = undefined } = {}) {
    this._ready();
    if (this.frame === TAS_MAX_FRAMES) throw new Error("TAS frame limit reached / 已达到帧数上限");
    const input = masks === undefined ? this.currentInput() : inputValue(masks, this.maxInputMask, !!this.config.ranked, this.allowStrengths);
    let replaying = false;
    if (this.frame < this.length) {
      if (!sameInput(this.inputs[this.frame], input)) {
        this.inputs[this.frame] = input;
        this._invalidate(this.frame);
      } else {
        replaying = true;
      }
    } else {
      this.inputs.push(input);
    }
    const hint = recordedActions !== undefined
      ? recordedActions
      : (replaying ? this.recordedActionsAt?.(this.frame) : undefined);
    return this._runFrame(input, silent, background, hint, replaying);
  }

  _seekStart(target) {
    let nearest = 0;
    for (const frame of this.checkpoints.keys()) {
      if (frame <= target && frame > nearest) nearest = frame;
    }
    if (this._rewindCache?.size) {
      for (const frame of this._rewindCache.keys()) {
        if (frame <= target && frame > nearest) nearest = frame;
      }
    }
    return this.frame <= target && this.frame >= nearest ? this.frame : nearest;
  }

  _snapshotAt(frame) {
    return this.checkpoints.get(frame)?.snapshot ?? this._rewindCache?.get(frame) ?? null;
  }

  *_seekFrames(target, { background = false, cacheRewind = false } = {}) {
    frameValue(target, this.length);
    const start = this._seekStart(target);
    if (start !== this.frame) {
      this.adapter.restore(this._snapshotAt(start), { background });
      this.frame = start;
    }
    const cacheFrom = cacheRewind ? Math.max(start + 1, target - this._rewindBudget) : Infinity;
    while (this.frame < target) {
      this._runFrame(this.inputs[this.frame], true, background, this.recordedActionsAt?.(this.frame));
      if (cacheRewind && this.frame >= cacheFrom && this.frame < target) {
        this._cacheRewindFrame(this.frame);
      }
      yield this.frame;
    }
  }

  stepBack({ preservePresentation = false } = {}) {
    this._ready();
    if (this.frame <= 0) return false;
    const target = this.frame - 1;
    // Fast O(1) restore if target is already in checkpoints or the rolling rewind cache.
    const direct = this._snapshotAt(target);
    if (direct) {
      this.adapter.restore(direct, { background: preservePresentation });
      this.frame = target;
      return true;
    }
    // Refill the rolling rewind window along the single checkpoint replay pass.
    this._clearRewindCache();
    for (const _ of this._seekFrames(target, { cacheRewind: true, background: preservePresentation })) { /* synchronous refill */ }
    return true;
  }

  seek(target) {
    this._ready();
    for (const _ of this._seekFrames(target)) { /* synchronous short seek */ }
    return this.frame;
  }

  async _drainSeek(target, { onProgress, signal, cacheRewind = false } = {}) {
    throwIfSeekCancelled(signal);
    let batchStart = performance.now();
    // Run intermediate rewind/replay ticks in background mode so yielding
    // across a 12ms slice never triggers presentation redraws of an earlier map.
    const background = typeof this.adapter.syncPresentation === 'function';
    for (const frame of this._seekFrames(target, { background, cacheRewind })) {
      if (performance.now() - batchStart >= 12) {
        onProgress?.(frame, target);
        throwIfSeekCancelled(signal);
        await yieldToHost();
        throwIfSeekCancelled(signal);
        batchStart = performance.now();
      }
    }
    if (background) this.adapter.syncPresentation();
    onProgress?.(this.frame, target);
    throwIfSeekCancelled(signal);
    return this.frame;
  }

  async seekAsync(target, options) {
    this._ready();
    frameValue(target, this.length);
    this.busy = true;
    try { return await this._drainSeek(target, options); }
    finally { this.busy = false; }
  }

  edit(index, masks) {
    this._ready();
    frameValue(index, this.length);
    if (index === TAS_MAX_FRAMES) throw new Error("TAS frame limit reached");
    const input = inputValue(masks, this.maxInputMask, !!this.config.ranked, this.allowStrengths);
    if (index < this.length && sameInput(this.inputs[index], input)) return;
    this._invalidate(index);
    // Rewind before replacing an input that produced the current state.
    if (this.frame > index) this.seek(index);
    this.inputs[index] = input;
  }

  saveSlot(name = "quick") {
    this._ready();
    if (typeof name !== "string" || !name || name.length > 64) throw new Error("Invalid slot name");
    if (!this.slots.has(name) && this.slots.size >= 8) throw new Error("At most eight save slots");
    const slot = { frame: this.frame, config: copy(this.config), inputs: this.inputs.map((v) => [...v]), snapshot: this.adapter.capture() };
    const previous = this.slots.get(name);
    this.slots.set(name, slot);
    if (previous) this.adapter.release(previous.snapshot);
  }

  hasSlot(name = "quick") { return this.slots.has(name); }

  loadSlot(name = "quick") {
    this._ready();
    const slot = this.slots.get(name);
    if (!slot) throw new Error("Empty save slot / 这个存档槽为空");
    const changedConfig = canonical(this.config) !== canonical(slot.config);
    if (changedConfig) {
      this.config = copy(slot.config);
      this.adapter.reset(this.config);
      this._releaseMap(this.checkpoints);
      this.checkpoints.set(0, { snapshot: this.adapter.capture(), bookmark: false });
    }
    this.adapter.restore(slot.snapshot);
    this.frame = slot.frame;
    this.inputs = slot.inputs.map((v) => [...v]);
    this._invalidate(0);
    if (this.frame !== 0) this.checkpoints.set(this.frame, { snapshot: this.adapter.capture(), bookmark: false });
    return this.frame;
  }

  exportProject() {
    this._ready();
    return {
      format: TAS_FORMAT, version: TAS_VERSION, fps: TAS_FPS,
      identity: copy(this.identity), config: copy(this.config),
      frame: this.frame, inputs: this.inputs.map((v) => [...v]),
    };
  }

  _validateProject(project, { allowOverrides = false, allowReplay = false, allowGeneratorInputs = false, allowStrengths = false } = {}) {
    if (!project || project.format !== TAS_FORMAT || project.version !== TAS_VERSION || project.fps !== TAS_FPS) {
      throw new Error("Unsupported TAS project version / 不支持的 TAS 文件版本");
    }
    const config = configValue(project.config);
    if (config.ranked && !allowReplay) throw new Error("Unsupported replay project version / 不支持的录像工程版本");
    const savedIdentity = identityValue(project.identity);
    if (this.compatibleEngines.includes(savedIdentity.engine)) savedIdentity.engine = this.identity.engine;
    if (!allowOverrides && (savedIdentity.engine === this.legacySeededEngine
        || (!config.mapSeeds && savedIdentity.engine === this.legacyEngine))) {
      savedIdentity.engine = this.identity.engine;
    }
    requireControllerFingerprints(config, savedIdentity);
    // A genuine old three-AI file only contains engine/hybrid fingerprints.
    // Preserve it only when those match and every selected controller existed
    // in that viewer. Added policies always require the complete new identity.
    const legacy = Object.keys(savedIdentity).length === 2
      && savedIdentity.engine === this.identity.engine && savedIdentity.hybrid === this.identity.hybrid
      && config.controllers.every((controller) => LEGACY_TAS_CONTROLLER_IDS.includes(controller));
    const sixAiKeys = ['engine', 'hybrid', 'hybridnight', 'anchor', 'anchor2'];
    const sixAiLegacy = Object.keys(savedIdentity).length === sixAiKeys.length
      && sixAiKeys.every(key => savedIdentity[key] === this.identity[key])
      && !config.controllers.includes('fable');
    const priorKeys = [...sixAiKeys, 'fable'];
    const priorRelease = Object.keys(savedIdentity).length === priorKeys.length
      && priorKeys.every(key => savedIdentity[key] === this.identity[key])
      && config.controllers.every(controller => !isPolicyController(controller) || priorKeys.includes(controller));
    // Projects saved when only a subset of built-in models were registered (e.g.
    // older auto-load builds or pre-T0.5/T1.0 releases) remain compatible as long
    // as engine & hybrid match, every present known fingerprint matches without
    // tampering, and every actually used policy controller carries its fingerprint.
    const compatibleRelease = savedIdentity.engine === this.identity.engine
      && savedIdentity.hybrid === this.identity.hybrid
      && Object.entries(savedIdentity).every(([key, value]) =>
        Object.hasOwn(this.identity, key)
          ? this.identity[key] === value
          : (key.startsWith('imported-') && !config.controllers.includes(key)))
      && config.controllers.every(controller => !isPolicyController(controller) || Object.hasOwn(savedIdentity, controller));
    if (canonical(savedIdentity) !== canonical(this.identity) && !legacy && !sixAiLegacy && !priorRelease && !compatibleRelease) {
      throw new Error("Engine/policy differs from this project / 引擎或模型版本与文件不一致");
    }
    if (!Array.isArray(project.inputs) || project.inputs.length > TAS_MAX_FRAMES) {
      throw new Error(`Invalid input log (maximum ${TAS_MAX_FRAMES} frames) / 输入记录过大或无效`);
    }
    return {
      config,
      inputs: project.inputs.map(input => inputValue(input, allowGeneratorInputs ? TAS_GENERATOR_INPUT_MASK
        : allowOverrides ? TAS_INPUT_MASK : TAS_ACTION_MASK, allowReplay || allowStrengths, allowStrengths)),
      frame: frameValue(project.frame, project.inputs.length),
    };
  }

  _beginImport(project) {
    const data = this._validateProject(project); // Validation must not mutate a running project.
    this._clearRewindCache();
    const old = {
      config: this.config, frame: this.frame, inputs: this.inputs,
      checkpoints: this.checkpoints, slots: this.slots,
      warm: this.warmCheckpointFrame, pinnedMapStart: this.pinnedMapStart,
      rollback: this.adapter.capture(),
    };
    this.config = data.config;
    this.inputs = data.inputs;
    this.frame = 0;
    this.warmCheckpointFrame = null;
    this.pinnedMapStart = null;
    this.checkpoints = new Map();
    this.slots = new Map();
    try {
      this.adapter.reset(this.config);
      this.checkpoints.set(0, { snapshot: this.adapter.capture(), bookmark: false });
    } catch (error) {
      this._abortImport(old);
      throw error;
    }
    return { old, target: data.frame };
  }

  _finishImport(old) {
    this._releaseMap(old.checkpoints);
    for (const slot of old.slots.values()) this.adapter.release(slot.snapshot);
    this.adapter.release(old.rollback);
  }

  _abortImport(old) {
    this._releaseMap(this.checkpoints);
    this.config = old.config;
    this.inputs = old.inputs;
    this.frame = old.frame;
    this.warmCheckpointFrame = old.warm ?? null;
    this.pinnedMapStart = old.pinnedMapStart ?? null;
    this.checkpoints = old.checkpoints;
    this.slots = old.slots;
    try {
      this.adapter.reset(this.config);
      this.adapter.restore(old.rollback);
    } finally { this.adapter.release(old.rollback); }
  }

  importProject(project) {
    this._ready();
    const { old, target } = this._beginImport(project);
    try { this.seek(target); }
    catch (error) { this._abortImport(old); throw error; }
    this._finishImport(old);
    return this.frame;
  }

  async importProjectAsync(project, options) {
    this._ready();
    const { old, target } = this._beginImport(project);
    this.busy = true;
    try { await this._drainSeek(target, options); }
    catch (error) { this._abortImport(old); throw error; }
    finally { this.busy = false; }
    this._finishImport(old);
    return this.frame;
  }

  /** Recompute the same movie with new controllers, preserving old save slots. */
  async reconfigure(config, options) {
    this._ready();
    const project = this.exportProject();
    project.config = configValue(config);
    const { old, target } = this._beginImport(project);
    this.busy = true;
    try { await this._drainSeek(target, options); }
    catch (error) { this._abortImport(old); throw error; }
    finally { this.busy = false; }
    this._releaseMap(old.checkpoints);
    this.adapter.release(old.rollback);
    this.slots = old.slots;
    return this.frame;
  }

  dispose() {
    this._ready();
    this._clearRewindCache();
    this._releaseMap(this.checkpoints);
    for (const slot of this.slots.values()) this.adapter.release(slot.snapshot);
    this.slots.clear();
    this.disposed = true;
  }
}
