/** Independent per-map input tapes over the game's real round transitions.
 * The underlying TasSession remains the actual global-frame simulator.
 * No later map's input is ever used to finish an earlier map.
 */
import { TasSession, TAS_FORMAT, TAS_FPS, TAS_MAX_FRAMES, TAS_INPUT_MASK, TAS_OVERRIDE_BIT, TAS_RANKED_EDIT_BIT, TAS_GENERATOR_INPUT_MASK, isTasSeed, inputValue, throwIfSeekCancelled, yieldToHost, DEFAULT_SEAT_ROLES } from './tas.js?v=tas-release-20261229f';
import { mergeReplayDetails } from './tas-ranked-replay.js?v=tas-release-20261227a';
import { TAS_CONTROLLER_IDS, controllerSpec, isPolicyController, isStatefulController, isObserverController, isLocalBridgeController, isInfinityController, normalizeControllerId } from './controllers.js?v=tas-release-20261229f';
import { canonicalMapHash } from './map-library.js?v=tas-release-20261230b';
import { attachCompatEnvelope, sanitizeEmbeddedCustomMap, analyzeAndSalvageProject, COMPAT_CAUSES } from './tas-compat.js?v=tas-release-20261229f';

const _customMapHashCache = new WeakMap();
function customMapHash(cm) {
  if (!cm || typeof cm !== 'object') return null;
  let h = _customMapHashCache.get(cm);
  if (h === undefined) {
    h = canonicalMapHash(cm) || null;
    _customMapHashCache.set(cm, h);
  }
  return h;
}

const ADVISORY_CHECKPOINT_INTERVAL = 10;
const ADVISORY_MAX_CHECKPOINTS = 32;
const isScorablePolicy = (source) => {
  if (isLocalBridgeController(source)) return !!controllerSpec(source)?.hasLogits;
  return isObserverController(source) || (isPolicyController(source) && !isStatefulController(source));
};
const isStatefulAdvisorySource = (source, actor) =>
  (source !== actor || isObserverController(source)) && (isStatefulController(source) || source === 'fable');
const normalizeIntentResult = (source, result) => {
  if (result === null) return null;
  if (typeof result === 'number') return { source, mask: result };
  const entry = { source, mask: result.mask };
  if (result.logits) entry.logits = result.logits;
  if (result.eval) entry.eval = result.eval;
  if (result.searchOverride) entry.searchOverride = true;
  return entry;
};

export const TAS_PROJECT_VERSION = 4;
export const RANKED_REPLAY_PROJECT_VERSION = 5;
const GENERATOR_PROJECT_VERSION = 6;
/** Watch/Play recordings with analog strengths, trigger edges or an
 *  instant-turn snap. Superset of the override format. */
export const RECORDED_PROJECT_VERSION = 7;
const SEEDED_MAP_VERSION = 3;
const LEGACY_MAP_VERSION = 2;
const MAP_VERSIONS = [LEGACY_MAP_VERSION, SEEDED_MAP_VERSION, TAS_PROJECT_VERSION, RANKED_REPLAY_PROJECT_VERSION, GENERATOR_PROJECT_VERSION, RECORDED_PROJECT_VERSION];
export function mapSeed(config, index) {
  if (!config.mapSeeds) return index === 0 ? config.seed : null;
  // An odd stride visits unique u32 values. The engine diffuses each seed.
  return config.mapSeeds[index] ?? ((config.seed + Math.imul(index, 0x9e3779b9)) >>> 0);
}
const copy = value => JSON.parse(JSON.stringify(value));
const pair = input => inputValue(input, TAS_GENERATOR_INPUT_MASK);
const canonicalObject = value => JSON.stringify(Object.fromEntries(
  Object.entries(value ?? {}).sort(([a], [b]) => a.localeCompare(b)),
));
function sameFullInput(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  if (a[0] !== b[0] || a[1] !== b[1] || a[3] !== b[3]) return false;
  if (a[2] === b[2]) return true;
  return Array.isArray(a[2]) && Array.isArray(b[2]) &&
    a[2].length === b[2].length && a[2].every((value, i) => value === b[2][i]);
}
function firstGeneratorDiff(oldMap, newMap) {
  let diff = Infinity;
  for (let seat = 0; seat < 2; seat++) {
    const a = oldMap.generators?.[seat] ?? [];
    const b = newMap.generators?.[seat] ?? [];
    const n = Math.min(a.length, b.length);
    let k = 0;
    while (k < n && a[k][0] === b[k][0] && a[k][1] === b[k][1]) k++;
    if (k < a.length || k < b.length) {
      const fa = k < a.length ? a[k][0] : Infinity;
      const fb = k < b.length ? b[k][0] : Infinity;
      diff = Math.min(diff, fa, fb);
    }
  }
  return diff;
}
// 128-bit chained FNV-1a mix for validating cached per-map simulated actions.
function hashUpdate(lanes, text) {
  let [h0, h1, h2, h3] = lanes;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h0 = Math.imul(h0 ^ c, 16777619) >>> 0;
    h1 = Math.imul(h1 ^ ((c + i) & 0xffff), 2166136261) >>> 0;
    h2 = Math.imul(h2 ^ (c ^ (i >>> 1)), 2246822519) >>> 0;
    h3 = Math.imul(h3 ^ (c + 0x9e37), 3266489917) >>> 0;
  }
  lanes[0] = h0; lanes[1] = h1; lanes[2] = h2; lanes[3] = h3;
  return lanes.map(v => v.toString(16).padStart(8, '0')).join('');
}
function usedIdentityForProject(identity, config, maps) {
  const used = {};
  if (identity?.engine !== undefined) used.engine = identity.engine;
  const ids = new Set(config?.controllers ?? []);
  for (const item of maps ?? []) {
    for (const track of item?.generators ?? []) {
      for (const entry of track ?? []) {
        if (Array.isArray(entry) && entry[1]) ids.add(entry[1]);
      }
    }
  }
  if (config?.ranked?.opponent) ids.add(config.ranked.opponent);
  for (const id of ids) {
    if (identity && Object.hasOwn(identity, id)) used[id] = identity[id];
  }
  return used;
}
export const ACTION_CACHE_VERSION = 3;

export function countNonEmptyActionCacheMaps(actionCache) {
  if (!actionCache || !Array.isArray(actionCache.maps)) return 0;
  let count = 0;
  for (const entry of actionCache.maps) {
    if (entry && entry.frames > 0) count++;
  }
  return count;
}

export function isUsableActionCache(actionCache) {
  return Boolean(
    actionCache &&
    actionCache.version === ACTION_CACHE_VERSION &&
    countNonEmptyActionCacheMaps(actionCache) > 0,
  );
}

function sanitizeCachedMarkers(markers) {
  if (!markers || typeof markers !== 'object') return null;
  const deaths = Array.isArray(markers.deaths)
    ? [0, 1].map((s) => (Number.isInteger(markers.deaths[s]) && markers.deaths[s] >= 0 ? markers.deaths[s] : null))
    : [null, null];
  const settlement = Number.isInteger(markers.settlement) && markers.settlement >= 0 ? markers.settlement : null;
  const end = Number.isInteger(markers.end) && markers.end >= 0 ? markers.end : null;
  if (deaths[0] === null && deaths[1] === null && settlement === null && end === null) return null;
  return { deaths, settlement, end };
}

function sanitizeCachedMapMeta(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const out = {};
  if (meta.winner === 0 || meta.winner === 1 || meta.winner === 2) out.winner = meta.winner;
  if (meta.completed === true) out.completed = true;
  if (Number.isInteger(meta.endFrame) && meta.endFrame >= 1 && meta.endFrame <= TAS_MAX_FRAMES) out.endFrame = meta.endFrame;
  const cleanMarkers = sanitizeCachedMarkers(meta.markers);
  if (cleanMarkers) out.markers = cleanMarkers;
  return Object.keys(out).length ? out : null;
}

export function shouldBackfillActionCache({ diskActionCache = null, builtCache = null, hitCount = 0 } = {}) {
  const builtNonEmpty = countNonEmptyActionCacheMaps(builtCache);
  const builtHasSummary = Boolean(builtCache?.summary?.maps?.some(m => m && m.winner !== undefined));
  const diskHasSummary = Boolean(diskActionCache?.summary?.maps?.some(m => m && m.winner !== undefined));
  if (builtNonEmpty <= 0) return builtHasSummary && !diskHasSummary;
  if (!isUsableActionCache(diskActionCache)) return true;
  if (builtHasSummary && !diskHasSummary) return true;
  return hitCount < builtNonEmpty;
}

/** True when each map in a project has its own deterministic seed and no
 *  controller depends on cumulative cross-round counters, so any map can be
 *  simulated bit-for-bit identically without simulating earlier maps first. */
export function canCompileMapsIndependently(config, maps = []) {
  if (!config || !Array.isArray(config.mapSeeds) || config.ranked) return false;
  for (const ctrl of config.controllers ?? []) {
    if (isInfinityController(normalizeControllerId(ctrl))) return false;
  }
  for (const item of maps ?? []) {
    for (const track of item?.generators ?? []) {
      for (const entry of track ?? []) {
        if (Array.isArray(entry) && entry[1] && isInfinityController(normalizeControllerId(entry[1]))) {
          return false;
        }
      }
    }
  }
  return true;
}

function mergeActionsToUint16(actions, cachedActions) {
  const len = Math.max(actions?.length ?? 0, cachedActions?.length ?? 0);
  if (!len) return null;
  const out = new Uint16Array(len);
  const directLen = actions?.length ?? 0;
  for (let i = 0; i < len; i++) {
    out[i] = i < directLen ? (actions[i] ?? 0xffff) : (cachedActions[i] ?? 0xffff);
  }
  return out;
}

export function mapActionCacheKeys(identity, config, maps, customMapSaltAt = null) {
  const lanes = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
  hashUpdate(lanes, JSON.stringify([
    canonicalObject(usedIdentityForProject(identity, config, maps)),
    config.seed,
    config.controllers,
    config.ranked ?? null,
    Boolean(config.mapSeeds),
  ]));
  return maps.map((item, index) => {
    const salt = customMapHash(item?.customMap) ?? (customMapSaltAt ? (customMapSaltAt(index) ?? null) : null);
    const payload = salt
      ? [index, mapSeed(config, index), item.inputs, item.generators ?? null, salt]
      : [index, mapSeed(config, index), item.inputs, item.generators ?? null];
    return hashUpdate(lanes, JSON.stringify(payload));
  });
}

export function encodeActionCacheEntry(key, actions, syncMasks = null, meta = null) {
  const encoded = encodeActionCache(actions, null);
  if (!encoded) return null;
  const sync = syncMasks
    ? [...syncMasks.entries()]
      .filter(([frame, mask]) => frame >= 0 && frame < encoded.frames && (mask & 3))
      .sort((a, b) => a[0] - b[0])
    : [];
  const cleanMeta = sanitizeCachedMapMeta(meta);
  return {
    key,
    frames: encoded.frames,
    data: encoded.data,
    ...(sync.length ? { sync } : {}),
    ...(cleanMeta ?? {}),
  };
}
function encodeActionCache(actions, cachedActions) {
  const len = Math.max(actions?.length ?? 0, cachedActions?.length ?? 0);
  if (!len) return null;
  const bytes = new Uint8Array(len * 2);
  const directLen = actions?.length ?? 0;
  for (let i = 0; i < len; i++) {
    const v = i < directLen ? (actions[i] ?? 0xffff) : (cachedActions[i] ?? 0xffff);
    bytes[i * 2] = v & 255;
    bytes[i * 2 + 1] = (v >>> 8) & 255;
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return { frames: len, data: btoa(bin) };
}
function decodeActionCache(data, frames) {
  if (typeof data !== 'string' || !Number.isInteger(frames) || frames <= 0 || frames > TAS_MAX_FRAMES + 4096) {
    return null;
  }
  let bin;
  try { bin = atob(data); } catch { return null; }
  if (bin.length !== frames * 2) return null;
  const out = new Uint16Array(frames);
  for (let i = 0; i < frames; i++) {
    out[i] = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
  }
  return out;
}
export function applySyncMask(packed, syncMask) {
  if (packed === undefined || !syncMask) return packed;
  let value = packed;
  for (let seat = 0; seat < 2; seat++) {
    const byte = (value >>> (8 * seat)) & 0xff;
    if (syncMask & (4 << seat)) {
      if (byte !== 0xff) value |= (1 << (16 + seat));
    } else if (syncMask & (16 << seat)) {
      if (byte !== 0xff) value |= (1 << (18 + seat));
    } else if (syncMask & (1 << seat)) {
      value = seat === 0 ? ((value & ~0x00ff) | 0x00ff) : ((value & ~0xff00) | 0xff00);
    }
  }
  return (value & 0xffff) === 0xffff ? undefined : value;
}
export function projectVersion({ config, maps, slots = [] }) {
  if (maps.some(map => map.generators || map.inputs.some(input => (input[0] | input[1]) & TAS_RANKED_EDIT_BIT))
      || slots.some(({ project }) => project.version === GENERATOR_PROJECT_VERSION)) return GENERATOR_PROJECT_VERSION;
  if (config.ranked) return RANKED_REPLAY_PROJECT_VERSION;
  if (maps.some(map => map.inputs.some(input => input.length > 2))
      || slots.some(({ project }) => project.version === RECORDED_PROJECT_VERSION)) return RECORDED_PROJECT_VERSION;
  const usesOverrides = maps.some(map => map.inputs.some(input => (input[0] | input[1]) & TAS_OVERRIDE_BIT))
    || slots.some(({ project }) => project.version === TAS_PROJECT_VERSION);
  if (usesOverrides) return TAS_PROJECT_VERSION;
  return config.mapSeeds ? SEEDED_MAP_VERSION : LEGACY_MAP_VERSION;
}
const same = (a, b) => a?.[0] === b[0] && a?.[1] === b[1];
const sizedMap = (value, actions = [], cachedActions = null, syncMasks = new Map(), winner = undefined, cachedWinner = undefined) => Object.defineProperties(value, {
  length: { get() { return this.inputs.length; }, enumerable: true, configurable: true },
  markers: { value: { deaths: [null, null], settlement: null, end: null } },
  actions: { value: actions },
  _cachedActions: { value: cachedActions, writable: true },
  _syncMasks: { value: syncMasks },
  winner: { value: winner, writable: true },
  _cachedWinner: { value: cachedWinner, writable: true },
});
const map = index => sizedMap({ id: `map-${index + 1}`, inputs: [], frame: 0, completed: false, endFrame: null, paddingFrames: 0 });
// NewRound belongs to frame zero of the following map.
const lastLocalFrame = (m, recordedTail = false) => {
  if (m.completed && m.endFrame !== null) return m.endFrame - 1;
  const length = m.inputs.length + m.paddingFrames;
  const end = m.markers?.end ?? length;
  return recordedTail ? Math.min(length, end) : end;
};

export class TasProject {
  constructor(adapter, config, identity, options = {}) {
    this.adapter = adapter;
    this.options = { ...options, allowOverrides: true, allowStrengths: true, frameControllers: frame => {
      const index = this._mapIndexAtAbs(frame);
      return this.controllersAt(frame - this._starts[index], index);
    }, recordedActionsAt: frame => {
      const index = this._mapIndexAtAbs(frame);
      const item = this.maps[index];
      if (!item) return undefined;
      const local = frame - this._starts[index];
      const raw = item.actions[local] ?? (item._cachedActions && local < item._cachedActions.length ? item._cachedActions[local] : undefined);
      return applySyncMask(raw, item._syncMasks?.get(local) ?? 0);
    }, beforeRunFrame: (absFrame, controllers) => {
      const index = this._mapIndexAtAbs(absFrame);
      if (index >= 0 && this._starts[index] !== undefined) {
        this._ensureStatefulPrimed(index, absFrame - this._starts[index], controllers);
        const nextItem = this.maps[index + 1];
        this.adapter.prepareNextCustomMap?.(nextItem?.customMap ?? null, mapSeed(this.config, index + 1));
      }
    } };
    this._primeCache = new Map();
    this._primingSeats = new Set();
    this.lastCompatibilityReport = null;
    this.identity = copy(identity);
    this._core = new TasSession(adapter, config, identity, this.options);
    this.maps = [map(0)];
    this._anchorMap = 0;
    this.activeMapIndex = 0;
    this._starts = [0];
    this._slots = new Map();
    this._slotCaches = new Map();
    this._undo = [];
    this._redo = [];
    this._transaction = null;
    this.busy = false;
    this.disposed = false;
    this.isTas = options.isTas !== false;
    // Resource limits, not game rules. Exceeding either is visible and atomic.
    this.maxPaddingFrames = options.maxPaddingFrames ?? 3000;
    this.historyBudget = options.historyBudgetBytes ?? 32 * 1024 * 1024;
    this.historyTrimmed = 0;
    this.cursorClamped = null;
    // Operation-assist probes keyed by map:frame:seat:source. Stateful advisory
    // sources (T0.5, R2.1, Neon, Prism 2, Fable) keep isolated continuous
    // round observers walked forward from frame 0 with actual executed actions.
    this.intentSources = ['follow', 'follow'];
    this.intentEnabled = false;
    this.intentMode = 'frame'; // 'frame' | 'rollout'
    this.rolloutAnchorMode = 'first_diff'; // 'first_diff' | 'cursor'
    this.rolloutManualAnchor = null; // { mapId, frame }
    this.rolloutHorizon = 60;
    this.intentTracks = new Map();
    this.rolloutTracks = new Map(); // mapId -> [rollout0, rollout1]
    this.intentVersion = 0;
    this._advisoryState = [null, null];
    this._advisoryCheckpoints = [new Map(), new Map()];
  }

  get config() { return this._core.config; }
  /** Keep both the outer project identity and the inner core validator's
   *  identity synchronized whenever models are lazily loaded, imported, or removed. */
  syncIdentity(identity) {
    const next = copy(identity);
    this.identity = next;
    if (this._core) this._core.identity = copy(next);
  }
  /** Display role (red / black) each seat wears. Presentation metadata only —
   *  the engine's spawn cells and random draws stay keyed by seat index, so a
   *  recorded match can never be replayed with its seats swapped. */
  get roles() { return this.config.roles ?? (this.config.ranked ? ['black', 'red'] : DEFAULT_SEAT_ROLES); }
  /** True when seat `seat` wears the red role. */
  isRedSeat(seat) { return this.roles[seat === 1 ? 1 : 0] === 'red'; }
  /** The seat wearing `role` ('red' | 'black'). */
  seatForRole(role) { return this.roles[1] === role ? 1 : 0; }
  _mapIndexAtAbs(absFrame) {
    const current = this.activeMapIndex;
    const curStart = this._starts[current];
    if (curStart !== undefined && curStart <= absFrame && absFrame < (this._starts[current + 1] ?? Infinity)) {
      return current;
    }
    const minIndex = this._anchorMap ?? 0;
    for (let i = this._starts.length - 1; i >= minIndex; i--) {
      const s = this._starts[i];
      if (s !== undefined && s <= absFrame) return i;
    }
    return minIndex;
  }

  get canAnchorIndependently() {
    return Boolean(this.adapter?.supportsAnchoredMap) && canCompileMapsIndependently(this.config, this.maps);
  }

  mapCompiledFrames(index = this.activeMapIndex) {
    const item = this.maps?.[index];
    if (!item) return 0;
    return Math.max(item.actions?.length ?? 0, item._cachedActions?.length ?? 0);
  }

  isMapCompiled(index = this.activeMapIndex) {
    const item = this.maps?.[index];
    if (!item) return false;
    const hasNext = index < this.maps.length - 1;
    const target = item.completed && item.endFrame !== null
      ? item.endFrame
      : (hasNext
        ? Math.max(1, lastLocalFrame(item, this._recordedTail(index)))
        : Math.max(item.inputs.length + item.paddingFrames, item.frame));
    if (target <= 0) return this._starts[index] !== undefined || index === this.activeMapIndex;
    return this.mapCompiledFrames(index) >= target;
  }

  projectCompiledStats() {
    let compiledMaps = 0;
    let compiledFrames = 0;
    let totalFrames = 0;
    const mapStates = this.maps.map((m, i) => {
      const hasNext = i < this.maps.length - 1;
      const total = m.completed && m.endFrame !== null
        ? m.endFrame
        : (hasNext ? Math.max(1, lastLocalFrame(m, this._recordedTail(i))) : Math.max(m.inputs.length + m.paddingFrames, m.frame));
      const compiled = Math.min(total, this.mapCompiledFrames(i));
      const loaded = this.isMapCompiled(i);
      if (loaded) compiledMaps++;
      compiledFrames += compiled;
      totalFrames += total;
      return { index: i, compiled, total, loaded };
    });
    return {
      compiledMaps,
      totalMaps: this.maps.length,
      compiledFrames,
      totalFrames,
      allLoaded: compiledMaps === this.maps.length,
      mapStates,
    };
  }

  effectiveWinner(index = this.activeMapIndex) {
    const item = this.maps?.[index];
    if (!item) return undefined;
    return item.winner !== undefined ? item.winner : item._cachedWinner;
  }

  prefixScores(upToMapIndex = this.activeMapIndex) {
    const anchor = this._anchorMap ?? 0;
    if (anchor === 0) return { ready: true, provisional: false, fromEngine: true, scores: null };
    const limit = Math.min(anchor, upToMapIndex);
    const scores = [0, 0];
    let provisional = false;
    for (let i = 0; i < limit; i++) {
      const item = this.maps[i];
      if (!item) return { ready: false, provisional: false, fromEngine: false, scores: null };
      const w = item.winner !== undefined ? item.winner : item._cachedWinner;
      if (w === undefined || w === null) return { ready: false, provisional: false, fromEngine: false, scores: null };
      if (item.winner === undefined) provisional = true;
      if (w === 0 || w === 1) scores[w]++;
    }
    return { ready: true, provisional, fromEngine: false, scores };
  }

  /** Atomically attach actions & metadata compiled off-anchor by the foreground
   *  progressive hydrator. Verifies the 128-bit map key so concurrent user edits
   *  are never overwritten. Live simulation results always override cached winners. */
  attachMapCacheResult(mapIndex, expectedKey, compiled) {
    if (this.disposed || this.busy || this._transaction) return false;
    const item = this.maps?.[mapIndex];
    if (!item || !compiled?.actions?.length) return false;
    if (expectedKey && this.mapCacheKey(mapIndex) !== expectedKey) return false;
    const incoming = compiled.actions instanceof Uint16Array ? compiled.actions : Uint16Array.from(compiled.actions);
    if (!item._cachedActions || incoming.length > item._cachedActions.length) {
      item._cachedActions = incoming;
    }
    if (compiled.syncMasks) {
      for (const [f, mask] of compiled.syncMasks) {
        item._syncMasks.set(f, (item._syncMasks.get(f) ?? 0) | (mask & 63));
      }
    }
    if (compiled.winner === 0 || compiled.winner === 1 || compiled.winner === 2) {
      item.winner = compiled.winner;
      item._cachedWinner = compiled.winner;
    }
    const isLiveInCore = this._starts[mapIndex] !== undefined;
    if (!isLiveInCore) {
      if (compiled.markers) {
        if (Array.isArray(compiled.markers.deaths)) item.markers.deaths = [...compiled.markers.deaths];
        if (compiled.markers.settlement !== undefined) item.markers.settlement = compiled.markers.settlement;
        if (compiled.markers.end !== undefined) item.markers.end = compiled.markers.end;
      }
      if (compiled.completed) {
        item.completed = true;
        if (Number.isInteger(compiled.endFrame)) item.endFrame = compiled.endFrame;
        if (Number.isInteger(compiled.paddingFrames)) item.paddingFrames = compiled.paddingFrames;
      }
    }
    return true;
  }

  get frame() { return this.maps[this.activeMapIndex].frame; }
  get length() { return this.inputs.length; }
  get cachedFrame() {
    if ((this._anchorMap ?? 0) > 0) return this.projectCompiledStats().compiledFrames;
    return this._core.length;
  }
  get inputs() { return this.maps[this.activeMapIndex].inputs; }
  get canUndo() { return this._undo.length > 0; }
  get canRedo() { return this._redo.length > 0; }
  get totalFrames() { return this.maps.reduce((n, m) => n + m.inputs.length, 0); }
  get totalPaddingFrames() { return this.maps.reduce((n, m) => n + m.paddingFrames, 0); }
  get playableLength() { return lastLocalFrame(this.maps[this.activeMapIndex], this._recordedTail(this.activeMapIndex)); }
  get markers() { return this.maps[this.activeMapIndex].markers; }
  get ammo() { return this.adapter.ammo?.() ?? []; }
  get roundEnded() { return !!this.adapter.roundEnded?.(); }
  get canStepIntoNextMap() {
    return !this.disposed && !this.busy && this.frame === this.markers.end && this.roundEnded;
  }
  currentInput() { return this._replayInput().slice(0, 2); }
  _replayInput() { return this.inputs[this.frame] ?? [0, 0]; }
  _recordedTail(index) { return !!this.config.ranked && index === this.maps.length - 1; }

  get hasGeneratorChanges() { return this.maps.some(item => !!item.generators); }

  convertToTas() {
    this._ready();
    if (this.isTas) return false;
    this.isTas = true;
    return true;
  }

  controllersAt(frame = this.frame, index = this.activeMapIndex) {
    const tracks = this.maps[index].generators;
    if (!tracks) return this.config.controllers;
    return tracks.map((entries, seat) => {
      let lo = 0, hi = entries.length;
      while (lo < hi) {
        const middle = (lo + hi) >>> 1;
        if (entries[middle][0] <= frame) lo = middle + 1;
        else hi = middle;
      }
      return entries[lo - 1]?.[1] ?? this.config.controllers[seat];
    });
  }

  setControllersAtCursor(controllers) {
    this._ready();
    if (!Array.isArray(controllers) || controllers.length !== 2 ||
        controllers.some(controller => !TAS_CONTROLLER_IDS.includes(controller) ||
          (isPolicyController(controller) && !this.identity[controller]))) throw new Error('Invalid TAS controllers');
    const previous = this.controllersAt();
    if (same(previous, controllers)) return;
    return this._syncEdit('switch input generator', () => {
      this.isTas = true;
      const index = this.activeMapIndex, frame = this.frame, item = this.maps[index];
      this._invalidate(index, frame);
      const tracks = controllers.map((controller, seat) => {
        const track = item.generators?.[seat] ?? [];
        if (controller === previous[seat]) return track;
        const entries = [...track.filter(([at]) => at < frame), [frame, controller], ...track.filter(([at]) => at > frame)];
        return entries.filter(([, value], i) => value !== (entries[i - 1]?.[1] ?? this.config.controllers[seat]));
      });
      if (tracks.some(track => track.length)) item.generators = tracks;
      else delete item.generators;
    });
  }

  _clearPrimeCache(fromMapIndex = 0, fromLocalFrame = -1) {
    if (!this._primeCache?.size) return;
    if (fromMapIndex <= 0 && fromLocalFrame < 0) {
      for (const entry of this._primeCache.values()) {
        try { this.adapter.releaseStatefulSeat?.(entry.snap); } catch {}
      }
      this._primeCache.clear();
      return;
    }
    const dropMapIds = new Set();
    for (let i = fromMapIndex + 1; i < this.maps.length; i++) dropMapIds.add(this.maps[i].id);
    const boundaryId = this.maps[fromMapIndex]?.id;
    for (const [key, entry] of this._primeCache) {
      if (dropMapIds.has(entry.mapId) || (entry.mapId === boundaryId && entry.frame > fromLocalFrame)) {
        try { this.adapter.releaseStatefulSeat?.(entry.snap); } catch {}
        this._primeCache.delete(key);
      }
    }
  }

  /** Warm any stateful AI (T1.0 / T0.8r2 / T0.5 / R2.1 / Prism 2 / Neon) switched
   *  into mid-round (`localFrame > 0`) by feeding the exact map prefix `0..localFrame-1`
   *  and actual executed actions, matching continuous Operation Assist bit-for-bit. */
  _ensureStatefulPrimed(mapIndex, localFrame, controllers) {
    if (localFrame <= 0 || !controllers || !this.adapter.hasStatefulSeat || !this.adapter.observePrimeSeat) return;
    if (this.adapter.roundEnded?.()) return;
    const item = this.maps[mapIndex];
    const mapStart = this._starts[mapIndex];
    if (!item || mapStart === undefined) return;
    const expectedLastAbsFrame = mapStart + localFrame - 1;
    const needed = [];
    for (let seat = 0; seat < 2; seat++) {
      const controller = controllers[seat];
      if (!isStatefulController(controller)) continue;
      if (this._primingSeats.has(seat)) continue;
      if (this.adapter.hasStatefulSeat(seat, controller, expectedLastAbsFrame)) continue;
      const cacheKey = `${item.id}:${seat}:${controller}:${localFrame}`;
      const cached = this._primeCache.get(cacheKey);
      if (cached) {
        this.adapter.installStatefulSeat(seat, cached.snap);
        continue;
      }
      needed.push({ seat, controller, cacheKey });
    }
    if (!needed.length) return;

    const savedWorld = this.adapter.capture();
    for (const { seat } of needed) {
      this._primingSeats.add(seat);
      this.adapter.resetPrimeSeat(seat);
    }
    const built = [];
    try {
      const directStart = this._core._snapshotAt?.(mapStart) ?? this._core.checkpoints.get(mapStart)?.snapshot;
      if (directStart) {
        this.adapter.restore(directStart, { background: true });
      } else {
        const nearest = this._core._seekStart(mapStart);
        this.adapter.restore(this._core._snapshotAt(nearest), { background: true });
        for (let abs = nearest; abs < mapStart; abs++) {
          const inp = this._core.inputs[abs] ?? [0, 0];
          const ctrl = this.options.frameControllers(abs);
          const hint = this.options.recordedActionsAt(abs);
          const opts = hint === undefined
            ? { silent: true, background: true, controllers: ctrl }
            : { silent: true, background: true, controllers: ctrl, recordedActions: hint };
          this.adapter.step([...inp], opts);
        }
      }
      for (let f = 0; f < localFrame; f++) {
        for (const { seat, controller } of needed) {
          this.adapter.observePrimeSeat(seat, controller);
        }
        const absF = mapStart + f;
        const ctrlF = this.controllersAt(f, mapIndex);
        if (f > 0) this._ensureStatefulPrimed(mapIndex, f, ctrlF);
        const inpF = this._core.inputs[absF] ?? item.inputs[f] ?? [0, 0];
        const hintF = this.options.recordedActionsAt(absF);
        const opts = hintF === undefined
          ? { silent: true, background: true, controllers: ctrlF }
          : { silent: true, background: true, controllers: ctrlF, recordedActions: hintF };
        this.adapter.step([...inpF], opts);
        const packed = this.adapter.frameActions?.() ?? (hintF ?? 0xffff);
        for (const { seat } of needed) {
          const mask = (packed >>> (8 * seat)) & 255;
          this.adapter.applyPrimeAction?.(seat, mask);
        }
      }
      for (const entry of needed) {
        const snap = this.adapter.capturePrimeSeat(entry.seat);
        if (snap) built.push({ ...entry, snap });
      }
    } finally {
      for (const { seat } of needed) {
        this.adapter.resetPrimeSeat(seat);
        this._primingSeats.delete(seat);
      }
      try { this.adapter.restore(savedWorld, { background: true }); }
      finally { this.adapter.release(savedWorld); }
    }
    for (const { seat, cacheKey, snap } of built) {
      const prev = this._primeCache.get(cacheKey);
      if (prev) {
        try { this.adapter.releaseStatefulSeat?.(prev.snap); } catch {}
      }
      this._primeCache.set(cacheKey, { mapId: item.id, frame: localFrame, snap });
      // Bound cache size so repeated edits never accumulate native Neon snapshots.
      while (this._primeCache.size > 16) {
        const oldestKey = this._primeCache.keys().next().value;
        const oldest = this._primeCache.get(oldestKey);
        this._primeCache.delete(oldestKey);
        try { this.adapter.releaseStatefulSeat?.(oldest?.snap); } catch {}
      }
      this.adapter.installStatefulSeat(seat, snap);
    }
  }

  frameActions(frame, { preview = false } = {}) {
    const item = this.maps[this.activeMapIndex];
    const cached = item.actions[frame]
      ?? (item._cachedActions && frame < item._cachedActions.length ? item._cachedActions[frame] : undefined);
    if (cached !== undefined || !preview || frame !== this.frame || this.busy || this.roundEnded || !this.adapter.frameActions) return cached;
    if (this.actionPreview?.item === item && this.actionPreview.frame === frame) return this.actionPreview.actions;
    const snapshot = this.adapter.capture();
    try {
      const controllers = this.controllersAt();
      this._ensureStatefulPrimed(this.activeMapIndex, frame, controllers);
      const flags = this.adapter.step([...this._replayInput()], { silent: true, background: true, controllers });
      const actions = flags & 1 ? 0xffff : this.adapter.frameActions();
      const syncMask = this.adapter.frameSyncMask?.() ?? 0;
      this.actionPreview = { item, frame, actions, syncMask };
      return actions;
    } finally {
      try { this.adapter.restore(snapshot, { background: true }); }
      finally { this.adapter.release(snapshot); }
    }
  }

  naturalFrameAction(frame, seat, candidate) {
    if (frame !== this.frame || this.busy || this.disposed || this.roundEnded || !this.adapter.frameActions) return null;
    const current = this._replayInput();
    const other = 1 - seat;
    if (!(current[seat] & TAS_OVERRIDE_BIT) && candidate[other] === current[other]) {
      const packed = this.frameActions(frame, { preview: true });
      if (packed === undefined) return null;
      const mask = (packed >>> (seat * 8)) & 255;
      return mask === 255 ? null : mask;
    }
    const input = mergeReplayDetails(current, [...candidate]);
    input[seat] &= ~TAS_OVERRIDE_BIT & ~TAS_RANKED_EDIT_BIT;
    const saved = this.adapter.capture();
    try {
      const controllers = this.controllersAt();
      this._ensureStatefulPrimed(this.activeMapIndex, frame, controllers);
      const flags = this.adapter.step(input, { silent: true, background: true, controllers });
      const mask = (this.adapter.frameActions() >>> (seat * 8)) & 255;
      return (flags & 1) || mask === 255 ? null : mask;
    } finally {
      try { this.adapter.restore(saved, { background: true }); }
      finally { this.adapter.release(saved); }
    }
  }

  intentAt(frame, seat) {
    const mapId = this.maps[this.activeMapIndex]?.id;
    if (!mapId) return undefined;
    if (this.intentMode === 'rollout') {
      const rollout = this.rolloutTracks.get(mapId)?.[seat];
      if (rollout && frame >= rollout.anchorFrame && rollout.entries.has(frame)) {
        return rollout.entries.get(frame);
      }
    }
    return this.intentTracks.get(mapId)?.[seat]?.[frame];
  }

  _releaseRolloutObj(rollout, seat) {
    if (!rollout) return;
    if (rollout.worldSnap != null) {
      try { this.adapter.release(rollout.worldSnap); } catch {}
      rollout.worldSnap = null;
    }
    if (rollout.advisorySnap != null) {
      try { this.adapter.releaseAdvisorySeat?.(seat, rollout.advisorySnap); } catch {}
      rollout.advisorySnap = null;
    }
  }

  _clearRollouts(mapIdFilter = null, seatFilter = undefined) {
    const ids = mapIdFilter === null ? [...this.rolloutTracks.keys()] : (this.rolloutTracks.has(mapIdFilter) ? [mapIdFilter] : []);
    for (const id of ids) {
      const pair = this.rolloutTracks.get(id);
      if (!pair) continue;
      for (const seat of seatFilter === undefined ? [0, 1] : [seatFilter]) {
        if (pair[seat]) {
          this._releaseRolloutObj(pair[seat], seat);
          pair[seat] = null;
        }
      }
      if (!pair[0] && !pair[1]) this.rolloutTracks.delete(id);
    }
  }

  setIntentMode(mode = 'frame', anchorMode = this.rolloutAnchorMode) {
    const nextMode = mode === 'rollout' ? 'rollout' : 'frame';
    const nextAnchor = anchorMode === 'cursor' ? 'cursor' : 'first_diff';
    if (this.intentMode === nextMode && this.rolloutAnchorMode === nextAnchor) return;
    this.intentMode = nextMode;
    this.rolloutAnchorMode = nextAnchor;
    this.rolloutManualAnchor = null;
    this._clearRollouts();
    this.intentVersion++;
    this.intentScan = null;
  }

  setRolloutAnchorFrame(frame) {
    const item = this.maps[this.activeMapIndex];
    if (!item) return;
    const clamped = Math.max(0, Math.min(Math.floor(frame ?? 0), Math.max(item.actions.length, item.frame)));
    this.rolloutManualAnchor = { mapId: item.id, frame: clamped };
    this._clearRollouts(item.id);
    this.intentVersion++;
    this.intentScan = null;
  }

  rolloutAnchorFor(index = this.activeMapIndex, seat = 0) {
    if (this.intentMode !== 'rollout') return null;
    const item = this.maps[index];
    const mapStart = this._starts[index];
    if (!item || mapStart === undefined) return null;
    const settlement = item.markers.settlement ?? Infinity;
    const maxSeekable = Math.max(0, this._core.length - mapStart);
    const limit = Math.min(Math.max(item.actions.length, item.frame + (this.roundEnded ? 0 : 1)), settlement, maxSeekable);
    const existing = this.rolloutTracks.get(item.id)?.[seat];
    if (this.rolloutAnchorMode === 'cursor') {
      if (!this.rolloutManualAnchor || this.rolloutManualAnchor.mapId !== item.id) {
        this.rolloutManualAnchor = { mapId: item.id, frame: Math.min(item.frame, maxSeekable, settlement) };
      }
      const target = Math.max(0, Math.min(this.rolloutManualAnchor.frame, settlement, maxSeekable));
      return existing && existing.anchorFrame === target ? existing.anchorFrame : target;
    }
    // Automatic first-divergence anchor: preserve an active rollout's advanced anchor, else scan prefix 0..limit.
    if (existing && existing.anchorFrame <= maxSeekable) return existing.anchorFrame;
    const track = this.intentTracks.get(item.id)?.[seat];
    if (!track) return limit === 0 ? 0 : null;
    for (let f = 0; f < limit; f++) {
      const base = track[f];
      if (base === undefined) return null; // Prefix not yet evaluated up to frame f.
      if (base === null) continue;
      const act = item.actions[f];
      const rawInput = item.inputs[f]?.[seat] ?? 0;
      const actual = act === undefined ? (rawInput & 31) : ((act >>> (8 * seat)) & 255);
      if (actual !== 255 && actual !== (base.mask & 31)) return f;
    }
    return Math.min(item.frame, limit);
  }

  mapCacheKey(index = this.activeMapIndex) {
    if (!this.maps?.[index]) return null;
    const saltFn = this.options?.customMapSaltAt ?? null;
    const saltFor = (entry, i) => customMapHash(entry?.customMap) ?? (saltFn ? (saltFn(i) ?? null) : null);
    const cached = this._mapCacheKeys?.get(index);
    if (cached && cached.config === this.config && cached.revision === this._mapCacheRevision &&
        cached.identity === this.identity && cached.count === index + 1) {
      let ok = true;
      for (let i = 0; i <= index; i++) {
        const entry = this.maps[i];
        if (entry !== cached.maps[i] || entry.inputs.length !== cached.lengths[i] || entry.generators !== cached.generators[i]) {
          ok = false; break;
        }
        if (saltFor(entry, i) !== cached.salts[i]) {
          ok = false; break;
        }
      }
      if (ok) return cached.key;
    }
    const prefix = this.maps.slice(0, index + 1);
    const salts = prefix.map((entry, i) => saltFor(entry, i));
    const allKeys = mapActionCacheKeys(this.identity, this.config, prefix, (i) => salts[i]);
    this._mapCacheKeys ??= new Map();
    for (let k = 0; k <= index; k++) {
      this._mapCacheKeys.set(k, {
        config: this.config,
        revision: this._mapCacheRevision,
        identity: this.identity,
        count: k + 1,
        maps: prefix.slice(0, k + 1),
        lengths: prefix.slice(0, k + 1).map(item => item.inputs.length),
        generators: prefix.slice(0, k + 1).map(item => item.generators),
        salts: salts.slice(0, k + 1),
        key: allKeys[k] ?? null,
      });
    }
    return allKeys[index] ?? null;
  }

  resolvedIntentSource(seat, frame = this.frame, index = this.activeMapIndex) {
    const configured = this.intentSources[seat];
    if (configured !== 'follow') return configured;
    const actor = this.controllersAt(frame, index)[seat];
    return actor === 'manual' ? 'hybrid' : actor;
  }

  hydrateIntents(index, seat, source, entries) {
    const item = this.maps[index];
    if (!item || !Array.isArray(entries) || !entries.length) return 0;
    let tracks = this.intentTracks.get(item.id);
    if (!tracks) this.intentTracks.set(item.id, tracks = [[], []]);
    const track = tracks[seat];
    const maxRecorded = item.actions.length;
    const limit = Math.min(entries.length, Math.max(maxRecorded, item.frame + 1));
    let filled = 0;
    for (let f = 0; f < limit; f++) {
      if (track[f] !== undefined || entries[f] === undefined) continue;
      if (this.resolvedIntentSource(seat, f, index) !== source) continue;
      const entry = entries[f];
      track[f] = entry === null ? null : normalizeIntentResult(source, entry);
      filled++;
    }
    if (filled) {
      this.intentVersion++;
      this.intentScan = null;
    }
    return filled;
  }

  setIntentResult(mapId, seat, frame, entry, expectedSource = null) {
    const index = this.maps.findIndex(m => m.id === mapId);
    if (index < 0) return false;
    const item = this.maps[index];
    if (!Number.isInteger(frame) || frame < 0 || frame > Math.max(item.actions.length, item.frame)) return false;
    const source = expectedSource ?? entry?.source ?? null;
    if (source && this.resolvedIntentSource(seat, frame, index) !== source) return false;
    let tracks = this.intentTracks.get(mapId);
    if (!tracks) this.intentTracks.set(mapId, tracks = [[], []]);
    tracks[seat][frame] = entry === null ? null : normalizeIntentResult(source ?? entry.source, entry);
    this.intentVersion++;
    return true;
  }

  /** Extract lightweight public-frame snapshots for an entire map so a background
   *  Web Worker can run heavy observer AIs (T0.5 / R2.1) off the main UI thread. */
  extractMapPublicFrames(index = this.activeMapIndex, upToFrame = null) {
    return this.extractMapPublicFrameSlices(index, upToFrame, Infinity).next().value;
  }

  *extractMapPublicFrameSlices(index, upToFrame, budgetMs = 4) {
    if (this.busy || this.disposed || !this.adapter.readRender) return null;
    const item = this.maps[index];
    const mapStart = this._starts[index];
    if (!item || mapStart === undefined) return null;
    const core = this._core;
    const maxCompiledLocal = Math.max(0, core.length - mapStart);
    const settlementCap = item.markers.settlement ?? Infinity;
    const targetLocal = Math.min(
      upToFrame ?? Math.max(item.actions.length, item.frame),
      maxCompiledLocal,
      settlementCap,
    );
    const mapKey = this.mapCacheKey(index);
    let walls = null;
    let round = 0, mazeW = 0, mazeH = 0;
    const frames = [];
    const sampleCurrent = (local) => {
      const buf = this.adapter.readRender();
      const wallCount = buf[5] | 0;
      const base = 138 + 4 * wallCount;
      if (walls === null) {
        round = buf[9];
        mazeW = buf[0];
        mazeH = buf[1];
        walls = Array.from({ length: wallCount }, (_, i) => [
          buf[138 + 4 * i], buf[139 + 4 * i], buf[140 + 4 * i], buf[141 + 4 * i],
        ]);
      }
      const tanks = [
        buf[base], buf[base + 1], buf[base + 2], buf[base + 3],
        buf[base + 6], buf[base + 7], buf[base + 8], buf[base + 9],
      ];
      const bulletCount = buf[7] | 0;
      const bullets = new Array(bulletCount * 2);
      for (let i = 0; i < bulletCount * 2; i++) bullets[i] = buf[base + 12 + i];
      const act = item.actions[local];
      frames.push({
        frame: buf[8],
        frozen: buf[14] > 0.5,
        tanks,
        bullets,
        executedMasks: act === undefined ? [255, 255] : [act & 255, (act >>> 8) & 255],
      });
    };
    let local = 0;
    let replay = null;
    let replayFrame = null;
    let rewind = core._seekFrames(mapStart, { background: true });
    try {
      while (local <= targetLocal) {
        if (this.busy || this.disposed || this._core !== core || this.mapCacheKey(index) !== mapKey) return null;
        const liveFrame = core.frame;
        const live = this.adapter.capture();
        const deadline = performance.now() + budgetMs;
        try {
          if (replay) {
            this.adapter.restore(replay, { background: true });
            core.frame = replayFrame;
            this.adapter.release(replay);
            replay = null;
          }
          do {
            if (rewind) {
              if (!rewind.next().done) continue;
              rewind = null;
            } else {
              core._runFrame(core.inputs[core.frame], true, true, core.recordedActionsAt?.(core.frame));
            }
            sampleCurrent(local++);
          } while (local <= targetLocal && performance.now() < deadline);
          if (local <= targetLocal) {
            replay = this.adapter.capture();
            replayFrame = core.frame;
          }
        } finally {
          try { this.adapter.restore(live, { background: true }); }
          finally { core.frame = liveFrame; this.adapter.release(live); }
        }
        if (local <= targetLocal) yield local;
      }
      return { mapId: item.id, mapKey, round, mazeW, mazeH, walls, frames };
    } finally {
      if (replay) this.adapter.release(replay);
    }
  }

  setIntentSource(seat, source) {
    if (!['follow', 'off'].includes(source) && (source === 'manual' || !TAS_CONTROLLER_IDS.includes(source) ||
        (isPolicyController(source) && !this.identity[source]))) throw new Error('Invalid TAS intent source');
    if (this.intentSources[seat] === source) return;
    this.intentSources[seat] = source;
    for (const tracks of this.intentTracks.values()) tracks[seat].length = 0;
    this._clearRollouts(null, seat);
    this._resetAdvisory(seat);
    this.intentVersion++;
    this.intentVersion++;
    this.intentScan = null;
  }

  setIntentEnabled(enabled) {
    if (this.intentEnabled === enabled) return;
    this.intentEnabled = enabled;
    if (enabled) this.intentScan = null;
    else this._releaseIntentCheckpoint();
  }

  resetIntents() {
    this._releaseIntentCheckpoint();
    this._clearRollouts();
    this.intentTracks.clear();
    this._resetAdvisory();
    this.intentVersion++;
    this.intentVersion++;
    this.intentScan = null;
  }

  _releaseAdvisoryCheckpoints(seat, mapId = null, fromFrame = 0) {
    const store = this._advisoryCheckpoints[seat];
    const mapIds = mapId === null ? [...store.keys()] : (store.has(mapId) ? [mapId] : []);
    for (const id of mapIds) {
      const list = store.get(id);
      const kept = [];
      for (const cp of list) {
        if (cp.frame >= fromFrame) this.adapter.releaseAdvisorySeat?.(seat, cp.snap);
        else kept.push(cp);
      }
      if (kept.length) store.set(id, kept);
      else store.delete(id);
    }
  }

  _resetAdvisory(seatFilter) {
    const seats = seatFilter === undefined ? [0, 1] : [seatFilter];
    for (const seat of seats) {
      this._releaseAdvisoryCheckpoints(seat, null, 0);
      this._advisoryState[seat] = null;
      this.adapter.resetAdvisorySeat?.(seat);
    }
  }

  _saveAdvisoryCheckpoint(seat, mapId, source, frame) {
    if (!this.adapter.captureAdvisorySeat) return;
    const store = this._advisoryCheckpoints[seat];
    let list = store.get(mapId);
    if (!list) store.set(mapId, list = []);
    if (list.some(cp => cp.frame === frame && cp.source === source)) return;
    list.push({ frame, source, snap: this.adapter.captureAdvisorySeat(seat) });
    list.sort((a, b) => a.frame - b.frame);
    while (list.length > ADVISORY_MAX_CHECKPOINTS) {
      const dropIndex = list.length > 2 ? 1 : 0;
      const [removed] = list.splice(dropIndex, 1);
      this.adapter.releaseAdvisorySeat?.(seat, removed.snap);
    }
  }

  intentStats() {
    const item = this.maps[this.activeMapIndex];
    if (!item) return { computed: 0, total: 0, activeSeats: 0, rolloutAnchor: null, rolloutCount: 0 };
    const activeSeats = this.intentSources.filter(source => source !== 'off').length;
    if (!activeSeats) return { computed: 0, total: 0, activeSeats: 0, rolloutAnchor: null, rolloutCount: 0 };
    // Use the full planned map frame count capped at settlement (not just warmed item.actions.length),
    // so progress counts smoothly toward the real target instead of chasing n/n one frame at a time.
    const rawTotal = Math.max(item.inputs.length, item.actions.length, this.frame + (this.roundEnded ? 0 : 1));
    const settlement = item.markers?.settlement;
    const total = settlement != null ? Math.min(rawTotal, settlement) : rawTotal;
    const tracks = this.intentTracks.get(item.id);
    const rollouts = this.intentMode === 'rollout' ? this.rolloutTracks.get(item.id) : null;
    const activeRollout = rollouts?.[0] ?? rollouts?.[1] ?? null;
    const rolloutAnchor = activeRollout?.anchorFrame ?? null;
    const rolloutCount = activeRollout ? activeRollout.entries.size : 0;
    if (!tracks && !rollouts) return { computed: 0, total, activeSeats, rolloutAnchor, rolloutCount };
    let computed = 0;
    for (let f = 0; f < total; f++) {
      let ready = true;
      for (let seat = 0; seat < 2; seat++) {
        if (this.intentSources[seat] !== 'off' && this.intentAt(f, seat) === undefined) {
          ready = false;
          break;
        }
      }
      if (ready) computed++;
    }
    return { computed, total, activeSeats, rolloutAnchor, rolloutCount };
  }

  _releaseIntentCheckpoint() {
    if (!this.intentCheckpoint) return;
    this.adapter.release(this.intentCheckpoint.snapshot);
    this.intentCheckpoint = null;
  }

  _tryPreserveRolloutsOnWrite(mapIndex, frame, nextInput) {
    if (this.intentMode !== 'rollout') return null;
    const item = this.maps[mapIndex];
    if (!item) return null;
    const rollouts = this.rolloutTracks.get(item.id);
    if (!rollouts) return null;
    const prevInput = item.inputs[frame] ?? [0, 0];
    const controllers = this.controllersAt(frame, mapIndex);
    let preserved = null;
    for (let seat = 0; seat < 2; seat++) {
      const r = rollouts[seat];
      if (!r || r.anchorFrame !== frame) continue;
      const predicted = r.entries.get(frame);
      if (!predicted) continue;
      const other = 1 - seat;
      if ((prevInput[other] ?? 0) !== (nextInput[other] ?? 0)) continue;
      let effectiveMask;
      if (controllers[seat] === 'manual' || (nextInput[seat] & TAS_OVERRIDE_BIT)) {
        effectiveMask = nextInput[seat] & 31;
      } else if (controllers[seat] === predicted.source) {
        effectiveMask = predicted.mask & 31;
      } else {
        continue;
      }
      if (effectiveMask !== (predicted.mask & 31)) continue;
      // Exact rollout match! Promote frame into permanent intentTracks and shift anchor forward with ZERO recomputation!
      let tracks = this.intentTracks.get(item.id);
      if (!tracks) this.intentTracks.set(item.id, tracks = [[], []]);
      const promoted = { ...predicted };
      delete promoted.rollout;
      delete promoted.rolloutAnchor;
      tracks[seat][frame] = promoted;
      r.entries.delete(frame);
      r.anchorFrame = frame + 1;
      if (this.rolloutManualAnchor?.mapId === item.id && this.rolloutManualAnchor.frame === frame) {
        this.rolloutManualAnchor.frame = frame + 1;
      }
      preserved ??= new Set();
      preserved.add(seat);
    }
    return preserved;
  }

  _invalidateIntents(index, frame, { keepBoundary = false, preservedRolloutSeats = null } = {}) {
    this._releaseIntentCheckpoint();
    const cut = keepBoundary ? frame + 1 : frame;
    for (let i = index; i < this.maps.length; i++) {
      const id = this.maps[i].id;
      if (i > index) {
        this.intentTracks.delete(id);
        this._clearRollouts(id);
        for (const seat of [0, 1]) {
          this._releaseAdvisoryCheckpoints(seat, id, 0);
          if (this._advisoryState[seat]?.mapId === id) this._advisoryState[seat] = null;
        }
      } else {
        for (const track of this.intentTracks.get(id) ?? []) track.length = Math.min(track.length, cut);
        if (this.rolloutManualAnchor?.mapId === id && frame < this.rolloutManualAnchor.frame) {
          this.rolloutManualAnchor = null;
        }
        const rollouts = this.rolloutTracks.get(id);
        for (const seat of [0, 1]) {
          if (rollouts?.[seat] && !preservedRolloutSeats?.has(seat) && frame < rollouts[seat].frontierFrame) {
            this._releaseRolloutObj(rollouts[seat], seat);
            rollouts[seat] = null;
          }
          // A checkpoint at frame f includes actions[f] applied; editing frame f invalidates cp.frame >= f.
          this._releaseAdvisoryCheckpoints(seat, id, frame);
          const st = this._advisoryState[seat];
          if (st?.mapId !== id) continue;
          if (keepBoundary && st.frame === frame) st.applied = false;
          else if (st.frame >= frame) this._advisoryState[seat] = null;
        }
        if (rollouts && !rollouts[0] && !rollouts[1]) this.rolloutTracks.delete(id);
      }
    }
    this.intentVersion++;
    this.intentScan = null;
  }

  _intentWork(index, frame, useRollout = false) {
    const item = this.maps[index];
    const rollouts = useRollout ? this.rolloutTracks.get(item.id) : null;
    const controllers = this.controllersAt(frame, index);
    const actual = item.actions[frame];
    const input = item.inputs[frame] ?? [0, 0];
    let tracks = this.intentTracks.get(item.id);
    if (!tracks) this.intentTracks.set(item.id, tracks = [[], []]);
    const branches = [];
    let worked = 0;
    for (const [seat, track] of tracks.entries()) {
      if (track[frame] !== undefined || rollouts?.[seat]?.entries.has(frame)) continue;
      const configured = this.intentSources[seat];
      const actor = controllers[seat];
      const source = configured === 'follow' ? (actor === 'manual' ? 'hybrid' : actor) : configured;
      const resolved = actual === undefined ? undefined : (actual >>> (8 * seat)) & 255;
      if (source === 'off' || resolved === 255 || frame >= (item.markers.settlement ?? Infinity)) {
        track[frame] = null;
      } else if (source === actor && !(input[seat] & TAS_OVERRIDE_BIT) && resolved !== undefined && !isScorablePolicy(source)) {
        track[frame] = { source, mask: resolved };
      } else {
        branches.push({ seat, source, actor, track });
        continue;
      }
      worked++;
    }
    return { controllers, input, branches, worked };
  }

  _sampleIntent(seat, source, controllers, input) {
    const snapshot = this.adapter.capture();
    try {
      controllers = [...controllers];
      controllers[seat] = source;
      input = [...input];
      input[seat] = 0;
      const flags = this.adapter.step(input, { silent: true, background: true, controllers, intentSeat: seat });
      const mask = (this.adapter.frameActions() >>> (8 * seat)) & 255;
      return (flags & 1) || mask === 255 ? null : {
        source, mask, pose: mask ? this.adapter.intentPose?.(seat) : null,
      };
    } finally {
      try { this.adapter.restore(snapshot, { background: true }); }
      finally { this.adapter.release(snapshot); }
    }
  }

  _hasRolloutWork(index = this.activeMapIndex) {
    if (this.intentMode !== 'rollout') return false;
    const item = this.maps[index];
    if (!item) return false;
    const settlement = item.markers.settlement ?? Infinity;
    for (let seat = 0; seat < 2; seat++) {
      const source = this.resolvedIntentSource(seat, this.frame, index);
      if (!source || source === 'off') continue;
      const anchor = this.rolloutAnchorFor(index, seat);
      if (anchor === null) continue;
      if (anchor >= settlement) continue;
      const r = this.rolloutTracks.get(item.id)?.[seat];
      if (!r) return true;
      if (r.source !== source) return true;
      const goal = Math.min(r.anchorFrame + this.rolloutHorizon, settlement);
      if (!r.done && r.frontierFrame < goal) return true;
    }
    return false;
  }

  hasIntentWork(currentOnly, { skipSources = null } = {}) {
    if (!this.intentEnabled || !this.adapter.frameActions || this.busy || this.disposed) return false;
    if (this._hasRolloutWork(this.activeMapIndex)) return true;
    const seatNeeds = (seat) => {
      if (this.intentAt(this.frame, seat) !== undefined) return false;
      const src = this.resolvedIntentSource(seat, this.frame, this.activeMapIndex);
      if (skipSources?.has(src) && isStatefulAdvisorySource(src, this.controllersAt()[seat]) &&
          (this.intentMode !== 'rollout' || this.rolloutAnchorFor(this.activeMapIndex, seat) === null)) return false;
      return true;
    };
    if (seatNeeds(0) || seatNeeds(1)) return true;
    if (currentOnly) return false;
    // If every active intent seat is handled by skipSources (e.g., background worker), main thread has no scan work.
    if (skipSources?.size) {
      const anyLocal = [0, 1].some(seat => {
        const src = this.resolvedIntentSource(seat, this.frame, this.activeMapIndex);
        return src !== 'off' && !(skipSources.has(src) && isStatefulAdvisorySource(src, this.controllersAt()[seat]));
      });
      if (!anyLocal) return false;
    }
    const scan = this.intentScan;
    const activeItem = this.maps[this.activeMapIndex];
    const available = `${activeItem?.id ?? ''}/${activeItem?.actions?.length ?? 0}`;
    return scan?.map !== this.activeMapIndex || scan.cursor !== this.frame ||
      scan.ranges.length > 0 || scan.available !== available;
  }

  updateIntents({ budgetMs = 3, currentOnly = false, fastOnly = false, visible = null, skipSources = null } = {}) {
    if (!this.intentEnabled || !this.adapter.frameActions || this.busy || this.disposed) return 0;
    const core = this._core;
    const cursor = this.frame, currentMap = this.activeMapIndex, liveFrame = core.frame;
    const deadline = performance.now() + budgetMs;
    let live = null;
    let worked = 0;
    const seekEngineTo = (absolute) => {
      if (core.frame === absolute) return true;
      live ??= this.adapter.capture();
      const resume = this.intentCheckpoint;
      if (resume && resume.frame <= absolute && resume.frame > core._seekStart(absolute)) {
        this.adapter.restore(resume.snapshot, { background: true });
        core.frame = resume.frame;
      }
      for (const _ of core._seekFrames(absolute, { background: true })) {
        if (core.frame < absolute && performance.now() >= deadline) return false;
      }
      return true;
    };
    // The worker can compute ordinary advice while the first-divergence
    // prefix is pending. A ready rollout still belongs to this seat locally.
    const localRolloutSeats = this.intentMode === 'rollout' && skipSources?.size
      ? [0, 1].map(seat => this.rolloutAnchorFor(currentMap, seat) !== null)
      : [false, false];
    const visit = (index, frame, useRollout = false) => {
      const item = this.maps[index];
      const mapId = item.id;
      const tracks = this.intentTracks.get(mapId);
      if (tracks && tracks[0][frame] !== undefined && tracks[1][frame] !== undefined) return true;
      const plan = this._intentWork(index, frame, useRollout);
      worked += plan.worked;
      if (!plan.branches.length) return true;
      const advisoryBranches = [];
      const directBranches = [];
      for (const branch of plan.branches) {
        if (this.adapter.evaluateAdvisoryPolicy && isStatefulAdvisorySource(branch.source, branch.actor)) {
          if (!skipSources?.has(branch.source) || (index === currentMap && localRolloutSeats[branch.seat])) {
            advisoryBranches.push(branch);
          }
        } else {
          directBranches.push(branch);
        }
      }
      let deferred = false;
      if (advisoryBranches.length) {
        if (fastOnly) {
          deferred = true;
        } else {
          const starts = [];
          for (const { seat, source } of advisoryBranches) {
            const st = this._advisoryState[seat];
            if (st && st.mapId === mapId && st.source === source && st.frame >= 0 && st.frame < frame) {
              if (!st.applied) {
                const prevAct = item.actions[st.frame];
                const prevMask = prevAct === undefined ? 255 : (prevAct >>> (8 * seat)) & 255;
                if (prevMask !== 255) this.adapter.applyAdvisoryAction?.(seat, prevMask);
                st.applied = true;
                if (st.frame > 0 && st.frame % ADVISORY_CHECKPOINT_INTERVAL === 0) {
                  this._saveAdvisoryCheckpoint(seat, mapId, source, st.frame);
                }
              }
              starts.push(st.frame + 1);
            } else if (st && st.mapId === mapId && st.source === source && st.frame === frame && !st.applied) {
              starts.push(frame);
            } else {
              const list = this._advisoryCheckpoints[seat].get(mapId) ?? [];
              let best = null;
              for (const cp of list) {
                if (cp.source === source && cp.frame < frame) best = cp;
              }
              if (best) {
                this.adapter.restoreAdvisorySeat?.(seat, best.snap);
                this._advisoryState[seat] = { mapId, source, frame: best.frame, applied: true };
                starts.push(best.frame + 1);
              } else {
                this.adapter.resetAdvisorySeat?.(seat);
                this._advisoryState[seat] = { mapId, source, frame: -1, applied: true };
                starts.push(0);
              }
            }
          }
          const walkStart = Math.min(...starts);
          for (let f = walkStart; f <= frame; f++) {
            if (!seekEngineTo(this._starts[index] + f)) return false;
            const controllersAtF = this.controllersAt(f, index);
            for (const { seat, source, track } of advisoryBranches) {
              const st = this._advisoryState[seat];
              if (st.frame > f || (st.frame === f && f < frame)) continue;
              if (f === frame) {
                const res = this.adapter.evaluateAdvisoryPolicy(seat, source, controllersAtF[1 - seat]);
                track[f] = normalizeIntentResult(source, res);
                worked++;
                this._advisoryState[seat] = { mapId, source, frame: f, applied: false };
              } else {
                const maybeRes = this.adapter.observeAdvisoryPolicy
                  ? this.adapter.observeAdvisoryPolicy(seat, source, controllersAtF[1 - seat])
                  : this.adapter.evaluateAdvisoryPolicy(seat, source, controllersAtF[1 - seat]);
                if (maybeRes !== undefined && track[f] === undefined) {
                  track[f] = normalizeIntentResult(source, maybeRes);
                  worked++;
                }
                const actAtF = item.actions[f];
                const actualMask = actAtF === undefined ? 255 : (actAtF >>> (8 * seat)) & 255;
                if (actualMask !== 255) this.adapter.applyAdvisoryAction?.(seat, actualMask);
                this._advisoryState[seat] = { mapId, source, frame: f, applied: true };
                if (f > 0 && f % ADVISORY_CHECKPOINT_INTERVAL === 0) {
                  this._saveAdvisoryCheckpoint(seat, mapId, source, f);
                }
              }
            }
            if (f < frame && performance.now() >= deadline) return false;
          }
        }
      }
      if (directBranches.length) {
        const runnable = fastOnly
          ? directBranches.filter(({ source }) => source !== 'killfield' && !isStatefulController(source) && source !== 'fable')
          : directBranches;
        if (runnable.length < directBranches.length) deferred = true;
        if (runnable.length) {
          if (!seekEngineTo(this._starts[index] + frame)) return false;
          for (const { seat, source, track } of runnable) {
            if (this.adapter.evaluateDirectPolicy && isPolicyController(source) &&
                !isStatefulController(source) && source !== 'fable') {
              const res = this.adapter.evaluateDirectPolicy(seat, source, plan.controllers[1 - seat]);
              track[frame] = normalizeIntentResult(source, res);
            } else {
              track[frame] = this._sampleIntent(seat, source, plan.controllers, plan.input);
            }
            worked++;
          }
        }
      }
      return !deferred;
    };
    let cursorDone = true;
    try {
      // Publish advice for the actual cursor state while a longer branch is
      // waiting on history. An existing branch entry already covers the cursor.
      cursorDone = visit(currentMap, cursor, this.intentMode === 'rollout');
      if (!cursorDone || performance.now() >= deadline) return worked;
      if (this.intentMode === 'rollout' && !fastOnly) {
        const item = this.maps[currentMap];
        const mapId = item.id;
        const settlement = item.markers.settlement ?? Infinity;
        for (let seat = 0; seat < 2; seat++) {
          if (performance.now() >= deadline) break;
          const source = this.resolvedIntentSource(seat, cursor, currentMap);
          if (!source || source === 'off') continue;
          const anchor = this.rolloutAnchorFor(currentMap, seat);
          if (anchor === null) {
            if (skipSources?.has(source)) continue;
            // In 'first_diff' mode, evaluate prefix frames from 0 upward until first divergence appears.
            const maxCheck = Math.min(Math.max(item.actions.length, item.frame + (this.roundEnded ? 0 : 1)), settlement);
            for (let f = 0; f < maxCheck && performance.now() < deadline; f++) {
              if (this.intentTracks.get(mapId)?.[seat]?.[f] === undefined) {
                if (!visit(currentMap, f)) break;
              }
              if (this.rolloutAnchorFor(currentMap, seat) !== null) break;
            }
            continue;
          }
          if (anchor >= settlement) continue;
          const maxSeekable = Math.max(0, core.length - this._starts[currentMap]);
          if (anchor > maxSeekable) continue;
          let pair = this.rolloutTracks.get(mapId);
          if (!pair) this.rolloutTracks.set(mapId, pair = [null, null]);
          let r = pair[seat];
          if (r && r.source !== source) {
            this._releaseRolloutObj(r, seat);
            r = pair[seat] = null;
          }
          const isHeavy = isStatefulController(source) || source === 'fable' || source === 'killfield';
          const needsAdvisory = !!(this.adapter.evaluateAdvisoryPolicy && isStatefulAdvisorySource(source, this.controllersAt(anchor, currentMap)[seat]));
          if (!r) {
            if (!seekEngineTo(this._starts[currentMap] + anchor)) continue;
            let advisorySnap = null;
            if (needsAdvisory) {
              // Align advisory observer cleanly from frame 0 (or nearest checkpoint) up to anchor!
              const list = this._advisoryCheckpoints[seat].get(mapId) ?? [];
              let best = null;
              for (const cp of list) if (cp.source === source && cp.frame < anchor) best = cp;
              let walkStart = 0;
              const state = this._advisoryState[seat];
              if (state?.mapId === mapId && state.source === source && state.applied &&
                  state.frame < anchor && (!best || best.frame <= state.frame)) {
                walkStart = state.frame + 1;
              } else if (best) {
                this.adapter.restoreAdvisorySeat?.(seat, best.snap);
                this._advisoryState[seat] = { mapId, source, frame: best.frame, applied: true };
                walkStart = best.frame + 1;
              } else {
                this.adapter.resetAdvisorySeat?.(seat);
                this._advisoryState[seat] = { mapId, source, frame: -1, applied: true };
              }
              let aligned = true;
              for (let f = walkStart; f < anchor; f++) {
                if (!seekEngineTo(this._starts[currentMap] + f)) { aligned = false; break; }
                const ctrlF = this.controllersAt(f, currentMap);
                if (this.adapter.observeAdvisoryPolicy) {
                  this.adapter.observeAdvisoryPolicy(seat, source, ctrlF[1 - seat]);
                } else {
                  this.adapter.evaluateAdvisoryPolicy(seat, source, ctrlF[1 - seat]);
                }
                const actF = item.actions[f];
                const maskF = actF === undefined ? ((item.inputs[f]?.[seat] ?? 0) & 31) : ((actF >>> (8 * seat)) & 255);
                if (maskF !== 255) this.adapter.applyAdvisoryAction?.(seat, maskF);
                this._advisoryState[seat] = { mapId, source, frame: f, applied: true };
                if (f > 0 && f % ADVISORY_CHECKPOINT_INTERVAL === 0) this._saveAdvisoryCheckpoint(seat, mapId, source, f);
                if (performance.now() >= deadline) { aligned = false; break; }
              }
              if (!aligned || !seekEngineTo(this._starts[currentMap] + anchor)) continue;
              advisorySnap = this.adapter.captureAdvisorySeat?.(seat) ?? null;
            }
            live ??= this.adapter.capture();
            r = pair[seat] = {
              source,
              anchorFrame: anchor,
              initialAnchor: anchor,
              frontierFrame: anchor,
              done: false,
              entries: new Map(),
              worldSnap: this.adapter.capture(),
              advisorySnap,
            };
          }
          const goal = Math.min(r.anchorFrame + this.rolloutHorizon, settlement);
          if (r.done || r.frontierFrame >= goal || !r.worldSnap) continue;
          live ??= this.adapter.capture();
          let stepped = 0;
          const maxStepsThisSlice = isHeavy ? 1 : 8;
          while (!r.done && r.frontierFrame < goal && stepped < maxStepsThisSlice) {
            const f = r.frontierFrame;
            const controllersAtF = this.controllersAt(f, currentMap);
            this.adapter.restore(r.worldSnap, { background: true });
            if (needsAdvisory && r.advisorySnap != null) this.adapter.restoreAdvisorySeat?.(seat, r.advisorySnap);
            let entry;
            if (needsAdvisory) {
              const res = this.adapter.evaluateAdvisoryPolicy(seat, source, controllersAtF[1 - seat]);
              entry = normalizeIntentResult(source, res);
            } else if (this.adapter.evaluateDirectPolicy && isPolicyController(source) &&
                !isStatefulController(source) && source !== 'fable') {
              const res = this.adapter.evaluateDirectPolicy(seat, source, controllersAtF[1 - seat]);
              entry = normalizeIntentResult(source, res);
            } else {
              entry = this._sampleIntent(seat, source, controllersAtF, item.inputs[f] ?? [0, 0]);
            }
            if (!entry) {
              this._releaseRolloutObj(r, seat);
              r.done = true;
              break;
            }
            const stepInput = [...(item.inputs[f] ?? [0, 0])];
            stepInput[seat] = controllersAtF[seat] !== 'manual' ? (entry.mask | TAS_OVERRIDE_BIT) : (entry.mask & 31);
            this._ensureStatefulPrimed(currentMap, f, controllersAtF);
            const flags = this.adapter.step(stepInput, { silent: true, background: true, controllers: controllersAtF });
            const pose = entry.mask ? this.adapter.intentPose?.(seat) : null;
            const rolloutEntry = { ...entry, ...(pose ? { pose } : {}), rollout: true, rolloutAnchor: r.initialAnchor };
            r.entries.set(f, rolloutEntry);
            if (needsAdvisory) this.adapter.applyAdvisoryAction?.(seat, entry.mask & 31);
            this._releaseRolloutObj(r, seat);
            r.frontierFrame = f + 1;
            worked++;
            stepped++;
            if ((flags & (1 | 64)) || this.adapter.roundEnded?.()) {
              r.done = true;
            } else {
              r.worldSnap = this.adapter.capture();
              if (needsAdvisory) r.advisorySnap = this.adapter.captureAdvisorySeat?.(seat) ?? null;
            }
            if (performance.now() >= deadline) break;
          }
          if (needsAdvisory) this._advisoryState[seat] = null;
          // core.frame tracks the real tape, not the speculative world.
          // The other seat and ordinary advice must start from the real state.
          this.adapter.restore(live, { background: true });
          core.frame = liveFrame;
        }
      }
      if (currentOnly || performance.now() >= deadline) return worked;
      // Visit only the visible map's forward tape and history so multi-map
      // projects never trigger 10,000+ frame main-thread background storms.
      const activeItem = this.maps[currentMap];
      const available = `${activeItem?.id ?? ''}/${activeItem?.actions?.length ?? 0}`;
      if (this.intentScan?.map !== currentMap || this.intentScan.cursor !== cursor ||
          (this.intentScan.ranges.length === 0 && this.intentScan.available !== available)) {
        const ranges = [[currentMap, cursor + 1, Infinity], [currentMap, 0, cursor]];
        this.intentScan = { map: currentMap, cursor, available, ranges };
      }
      // Scrolling through history does not move the cursor. Fill the displayed
      // rows before continuing farther down the project in idle time.
      if (visible?.map === this.maps[currentMap]) {
        const end = Math.min(visible.end, visible.map.actions.length);
        for (let frame = visible.start; frame < end; frame++) {
          if (performance.now() >= deadline || !visit(currentMap, frame)) return worked;
        }
      }
      const { ranges } = this.intentScan;
      while (ranges.length && performance.now() < deadline) {
        const range = ranges[0];
        const [index, frame, end] = range;
        if (frame >= Math.min(end, this.maps[index].actions.length)) ranges.shift();
        else if (visit(index, frame)) range[1]++;
        else break;
      }
      return worked;
    } finally {
      if (worked) this.intentVersion++;
      // Retain resume progress whenever cursor seek timed out OR background ranges remain;
      // otherwise a multi-frame seek before intentScan initializes would livelock forever.
      const keepCheckpoint = (!fastOnly && !cursorDone) || !!this.intentScan?.ranges.length;
      if (live !== null) {
        try {
          if (keepCheckpoint && this.intentCheckpoint?.frame !== core.frame) {
            this._releaseIntentCheckpoint();
            this.intentCheckpoint = { frame: core.frame, snapshot: this.adapter.capture() };
          }
        } finally {
          try { this.adapter.restore(live, { background: true }); }
          finally { core.frame = liveFrame; this.adapter.release(live); }
        }
      }
      if (!fastOnly && !keepCheckpoint) this._releaseIntentCheckpoint();
    }
  }

  globalTimeline() {
    let length = 0;
    let provisional = false;
    const segments = this.maps.map((m, mapIndex) => {
      const start = length;
      const hasNext = mapIndex < this.maps.length - 1;
      let duration = lastLocalFrame(m, this._recordedTail(mapIndex));
      if (hasNext) {
        if (m.completed && m.endFrame !== null) duration = m.endFrame;
        else {
          provisional = true;
          duration = Math.max(1, duration); // Even empty tapes need a real transition to the next map.
        }
      }
      const compiledFrames = Math.min(duration, this.mapCompiledFrames(mapIndex));
      const loaded = this.isMapCompiled(mapIndex);
      length += duration;
      return { mapIndex, start, length: duration, compiledFrames, loaded };
    });
    const activeSeg = segments[this.activeMapIndex];
    const frame = activeSeg ? (activeSeg.start + this.maps[this.activeMapIndex].frame) : this._core.frame;
    return { segments, length, frame, provisional };
  }

  async seekGlobalAsync(frame, options) {
    this._ready();
    throwIfSeekCancelled(options?.signal);
    const { segments, length } = this.globalTimeline();
    if (!Number.isInteger(frame) || frame < 0 || frame > length) throw new Error('Global frame out of range');
    // Resolve the map the user actually clicked. Editing an earlier tape can
    // change its physical duration while we rebuild the path to that map.
    const segment = segments.findLast(item => item.start <= frame);
    await this._navigate(segment.mapIndex, frame - segment.start, { ...options, estimatedTarget: frame });
    return this._core.frame;
  }

  _ready() {
    if (this.disposed) throw new Error('TAS project is closed');
    if (this.busy) throw new Error('TAS operation in progress / 正在重放，请稍候');
  }

  _data(withSlots = true, { internal = false } = {}) {
    const data = {
      format: TAS_FORMAT, fps: TAS_FPS,
      identity: internal ? { ...this.identity } : copy(this.identity),
      config: copy(this.config),
      activeMapIndex: this.activeMapIndex,
      maps: this.maps.map(m => ({ ...m, inputs: m.inputs.map(v => [...v]),
        ...(m.generators && { generators: m.generators.map(tr => tr.map(e => [e[0], e[1]])) }),
        ...(m.customMap && { customMap: internal ? m.customMap : copy(m.customMap) }) })),
      ...(this.isTas ? { tas: true } : {}),
    };
    // Save slots are immutable snapshots once saved, so internal undo snapshots can share
    // slot project object references (O(K) instead of O(K*F) JSON deep-clone per keystroke!).
    if (withSlots) {
      data.slots = [...this._slots].map(([name, project]) => ({
        name, project: internal ? project : copy(project),
      }));
    }
    data.version = projectVersion(data);
    return data;
  }

  /** Lightweight in-memory action cache for undo/redo transactions (zero Base64/FNV-1a cost per edit). */
  _snapshotActionCache() {
    if (!this.maps?.length) return null;
    let any = false;
    const maps = this.maps.map((item) => {
      const len = Math.max(item.actions?.length ?? 0, item._cachedActions?.length ?? 0);
      const hasMeta = item.winner !== undefined || item._cachedWinner !== undefined;
      if (!len && !hasMeta) return null;
      any = true;
      let buf = null;
      if (len) {
        buf = new Uint16Array(len);
        const directLen = item.actions?.length ?? 0;
        for (let i = 0; i < len; i++) {
          buf[i] = i < directLen ? (item.actions[i] ?? 0xffff) : (item._cachedActions[i] ?? 0xffff);
        }
      }
      const sync = item._syncMasks?.size ? new Map(item._syncMasks) : null;
      return { id: item.id, actions: buf, sync, winner: item.winner, cachedWinner: item._cachedWinner };
    });
    return any ? { _fast: true, maps } : null;
  }

  exportProject({ withSlots = true } = {}) {
    this._ready();
    return attachCompatEnvelope(this._data(withSlots));
  }

  /** Export a self-contained project containing only the chosen map indices (0-based, sorted). */
  exportProjectSubset(mapIndices, { withSlots = false } = {}) {
    this._ready();
    if (!Array.isArray(mapIndices)) return attachCompatEnvelope(this._data(withSlots));
    const selected = [...new Set(mapIndices)]
      .filter(i => Number.isInteger(i) && i >= 0 && i < this.maps.length)
      .sort((a, b) => a - b);
    if (!selected.length) throw new Error('至少需要选择一张地图 / Select at least one map');
    if (selected.length === this.maps.length) return attachCompatEnvelope(this._data(withSlots));

    const full = this._data(false);
    const hadMapSeeds = Array.isArray(full.config.mapSeeds);
    const selectedSeeds = selected.map(i => mapSeed(full.config, i));
    const baseControllers = this.controllersAt(0, selected[0]);
    const isPrefix = selected.every((origIdx, k) => origIdx === k);
    const subsetConfig = copy(full.config);
    subsetConfig.controllers = [...baseControllers];
    if (hadMapSeeds && selectedSeeds.every(isTasSeed)) {
      subsetConfig.seed = selectedSeeds[0];
      subsetConfig.mapSeeds = selectedSeeds;
    } else if (!isPrefix) {
      delete subsetConfig.ranked;
    }
    if (!isPrefix) delete subsetConfig.ranked;

    const subsetMaps = selected.map((origIdx, newIdx) => {
      const src = full.maps[origIdx];
      const origStart = this.controllersAt(0, origIdx);
      const nextMap = {
        ...src,
        id: `map-${newIdx + 1}`,
        frame: 0,
        completed: false,
        endFrame: null,
        paddingFrames: 0,
        inputs: src.inputs.map(v => [...v]),
      };
      const tracks = [0, 1].map(seat => {
        const raw = src.generators?.[seat] ?? [];
        const later = raw.filter(([at]) => at > 0).map(([at, ctrl]) => [at, ctrl]);
        const entries = origStart[seat] !== baseControllers[seat]
          ? [[0, origStart[seat]], ...later]
          : later;
        return entries.filter(([, ctrl], idx) => ctrl !== (entries[idx - 1]?.[1] ?? baseControllers[seat]));
      });
      if (tracks.some(track => track.length)) nextMap.generators = tracks;
      else delete nextMap.generators;
      return nextMap;
    });

    const data = {
      format: TAS_FORMAT,
      fps: TAS_FPS,
      identity: copy(this.identity),
      config: subsetConfig,
      activeMapIndex: 0,
      maps: subsetMaps,
      ...(this.isTas ? { tas: true } : {}),
    };
    data.version = projectVersion(data);
    return attachCompatEnvelope(data);
  }

  exportActionCache() {
    if (!this.maps?.length) return null;
    const keys = mapActionCacheKeys(this.identity, this.config, this.maps, this.options?.customMapSaltAt ?? null);
    let any = false;
    let anySummary = false;
    const summaryMaps = new Array(this.maps.length).fill(null);
    const maps = this.maps.map((item, index) => {
      const winner = item.winner !== undefined ? item.winner : item._cachedWinner;
      const meta = sanitizeCachedMapMeta({
        winner,
        completed: item.completed,
        endFrame: item.endFrame,
        markers: item.markers,
      });
      if (meta) {
        summaryMaps[index] = meta;
        anySummary = true;
      }
      const encoded = encodeActionCache(item.actions, item._cachedActions);
      if (!encoded) return null;
      any = true;
      const sync = [...(item._syncMasks?.entries() ?? [])]
        .filter(([frame, mask]) => frame >= 0 && frame < encoded.frames && (mask & 3))
        .sort((a, b) => a[0] - b[0]);
      return {
        key: keys[index], frames: encoded.frames, data: encoded.data,
        ...(sync.length ? { sync } : {}),
        ...(meta ?? {}),
      };
    });
    if (!any && !anySummary) return null;
    return {
      version: ACTION_CACHE_VERSION,
      maps,
      ...(anySummary ? { summary: { maps: summaryMaps } } : {}),
    };
  }

  _attachActionCache(maps, config, actionCache) {
    this.actionCacheHitCount = 0;
    if (!actionCache || !Array.isArray(actionCache.maps)) return;
    // Fast path for in-memory undo/redo snapshots (avoids Base64 decode & 5x FNV-1a rehashing).
    if (actionCache._fast) {
      const limit = Math.min(maps.length, actionCache.maps.length);
      for (let i = 0; i < limit; i++) {
        const entry = actionCache.maps[i];
        if (!entry || entry.id !== maps[i].id) continue;
        if (entry.winner === 0 || entry.winner === 1 || entry.winner === 2) maps[i].winner = entry.winner;
        if (entry.cachedWinner === 0 || entry.cachedWinner === 1 || entry.cachedWinner === 2) {
          maps[i]._cachedWinner = entry.cachedWinner;
        }
        if (!(entry.actions instanceof Uint16Array)) continue;
        maps[i]._cachedActions = entry.actions;
        this.actionCacheHitCount++;
        if (entry.sync) {
          for (const [f, m] of entry.sync) maps[i]._syncMasks.set(f, m);
        }
      }
      return;
    }
    if (actionCache.version !== ACTION_CACHE_VERSION) return;
    // Provisional basic metadata (winners/scores) from summary: always subordinate to live simulation.
    if (Array.isArray(actionCache.summary?.maps)) {
      const sLimit = Math.min(maps.length, actionCache.summary.maps.length);
      for (let i = 0; i < sLimit; i++) {
        const meta = sanitizeCachedMapMeta(actionCache.summary.maps[i]);
        if (meta?.winner !== undefined) maps[i]._cachedWinner = meta.winner;
      }
    }
    const saltFn = this.options?.customMapSaltAt ?? null;
    const primaryKeys = mapActionCacheKeys(this.identity, config, maps, saltFn);
    let compatKeySets = null;
    const getCompatKeySets = () => {
      if (compatKeySets !== null) return compatKeySets;
      compatKeySets = [];
      const compat = this.options?.compatibleEngines;
      if (Array.isArray(compat)) {
        for (const eng of compat) {
          if (typeof eng === 'string' && eng && eng !== this.identity.engine) {
            compatKeySets.push(mapActionCacheKeys({ ...this.identity, engine: eng }, config, maps, saltFn));
          }
        }
      }
      return compatKeySets;
    };
    const limit = Math.min(maps.length, actionCache.maps.length);
    for (let i = 0; i < limit; i++) {
      const entry = actionCache.maps[i];
      if (!entry) continue;
      const entryMeta = sanitizeCachedMapMeta(entry);
      if (entryMeta?.winner !== undefined && maps[i]._cachedWinner === undefined) {
        maps[i]._cachedWinner = entryMeta.winner;
      }
      if (entry.key !== primaryKeys[i] && !getCompatKeySets().some((keys) => entry.key === keys[i])) continue;
      const decoded = decodeActionCache(entry.data, entry.frames);
      if (!decoded) continue;
      maps[i]._cachedActions = decoded;
      this.actionCacheHitCount++;
      if (Array.isArray(entry.sync)) {
        for (const pairEntry of entry.sync) {
          if (Array.isArray(pairEntry) && Number.isInteger(pairEntry[0]) && Number.isInteger(pairEntry[1])) {
            maps[i]._syncMasks.set(pairEntry[0], pairEntry[1] & 63);
          }
        }
      }
      if (entryMeta) {
        if (entryMeta.winner !== undefined) maps[i]._cachedWinner = entryMeta.winner;
        if (entryMeta.markers) {
          if (maps[i].markers.deaths[0] === null && entryMeta.markers.deaths[0] !== null) maps[i].markers.deaths[0] = entryMeta.markers.deaths[0];
          if (maps[i].markers.deaths[1] === null && entryMeta.markers.deaths[1] !== null) maps[i].markers.deaths[1] = entryMeta.markers.deaths[1];
          if (maps[i].markers.settlement === null && entryMeta.markers.settlement !== null) maps[i].markers.settlement = entryMeta.markers.settlement;
          if (maps[i].markers.end === null && entryMeta.markers.end !== null) maps[i].markers.end = entryMeta.markers.end;
        }
        if (entryMeta.completed && !maps[i].completed) {
          maps[i].completed = true;
          if (entryMeta.endFrame !== undefined && maps[i].endFrame === null) maps[i].endFrame = entryMeta.endFrame;
        }
      }
    }
  }

  _contentEqual(a, b, { includeCursor = false } = {}) {
    if (a === b) return true;
    if (!a || !b) return false;
    if (Boolean(a.tas) !== Boolean(b.tas)) return false;
    if (includeCursor && a.activeMapIndex !== b.activeMapIndex) return false;
    if (a.maps.length !== b.maps.length) return false;
    const aSlots = a.slots ?? [], bSlots = b.slots ?? [];
    if (aSlots.length !== bSlots.length) return false;
    for (let i = 0; i < aSlots.length; i++) {
      if (aSlots[i].name !== bSlots[i].name || aSlots[i].project !== bSlots[i].project) {
        if (JSON.stringify(aSlots[i]) !== JSON.stringify(bSlots[i])) return false;
      }
    }
    if (JSON.stringify(a.config) !== JSON.stringify(b.config)) return false;
    for (let i = 0; i < a.maps.length; i++) {
      const ma = a.maps[i], mb = b.maps[i];
      if (ma.id !== mb.id) return false;
      if (customMapHash(ma.customMap) !== customMapHash(mb.customMap)) return false;
      if (includeCursor && (ma.frame !== mb.frame || ma.completed !== mb.completed || ma.endFrame !== mb.endFrame || ma.paddingFrames !== mb.paddingFrames)) return false;
      if (ma.inputs.length !== mb.inputs.length) return false;
      if (firstGeneratorDiff(ma, mb) !== Infinity) return false;
      for (let f = 0; f < ma.inputs.length; f++) {
        if (!sameFullInput(ma.inputs[f], mb.inputs[f])) return false;
      }
    }
    return true;
  }

  _content(data) {
    // Navigation is not an edit. Keep its position in the saved pre-edit state,
    // but do not create undo records merely because a user browsed a frame.
    return JSON.stringify({ config: data.config, tas: Boolean(data.tas),
      maps: data.maps.map(({ id, inputs, generators, customMap }) => ({
        id, inputs, generators, ...(customMap ? { customMap: customMapHash(customMap) } : {}),
      })), slots: data.slots });
  }

  exportGhosts() {
    if (!this._ghosts?.size) return null;
    const out = [];
    for (const [id, g] of this._ghosts) {
      if (g?.inputs?.length) {
        out.push([id, {
          start: g.start,
          inputs: g.inputs.map(v => v.slice()),
          ...(g.generators ? { generators: g.generators.map(tr => tr.map(e => [e[0], e[1]])) } : {}),
        }]);
      }
    }
    return out.length ? out : null;
  }

  _restoreGhosts(ghosts) {
    if (!this._ghosts) this._ghosts = new Map();
    else this._ghosts.clear();
    if (!ghosts) return;
    for (const [id, g] of ghosts) {
      if (g?.inputs?.length) {
        this._ghosts.set(id, {
          start: g.start,
          inputs: g.inputs.map(v => v.slice()),
          ...(g.generators ? { generators: g.generators.map(tr => tr.map(e => [e[0], e[1]])) } : {}),
        });
      }
    }
  }

  ghostInputAt(frame, mapIndex = this.activeMapIndex) {
    const item = this.maps?.[mapIndex];
    const ghost = item && this._ghosts?.get(item.id);
    if (!ghost?.inputs?.length) return null;
    const offset = frame - ghost.start;
    if (offset < 0 || offset >= ghost.inputs.length) return null;
    return ghost.inputs[offset];
  }

  get ghostEnd() {
    if (this.roundEnded) return 0;
    const item = this.maps?.[this.activeMapIndex];
    const ghost = item && this._ghosts?.get(item.id);
    if (!ghost?.inputs?.length) return 0;
    const end = ghost.start + ghost.inputs.length;
    return end > item.inputs.length ? end : 0;
  }

  get ghostCount() {
    const end = this.ghostEnd;
    return end > this.length ? end - this.length : 0;
  }

  truncateFrom(frame = this.frame) {
    this._ready();
    const index = this.activeMapIndex;
    const item = this.maps[index];
    if (!Number.isInteger(frame) || frame < 0 || frame >= item.inputs.length) return 0;
    return this._syncEdit('truncate frames', () => {
      this.isTas = true;
      const oldLen = item.inputs.length;
      const removed = item.inputs.slice(frame).map(v => v.slice());
      const prevGhost = this._ghosts?.get(item.id);
      if (prevGhost?.inputs?.length) {
        const prevEnd = prevGhost.start + prevGhost.inputs.length;
        if (prevEnd > oldLen) {
          const tailOffset = Math.max(0, oldLen - prevGhost.start);
          for (let i = tailOffset; i < prevGhost.inputs.length; i++) {
            removed.push(prevGhost.inputs[i].slice());
          }
        }
      }
      this._invalidate(index, frame, { keepBoundaryIntent: true });
      item.inputs.length = frame;
      let removedGens = null;
      if (item.generators) {
        removedGens = item.generators.map(track => track.filter(([at]) => at >= frame).map(e => [e[0], e[1]]));
        if (!removedGens.some(track => track.length)) removedGens = null;
        const tracks = item.generators.map(track => track.filter(([at]) => at < frame));
        if (tracks.some(track => track.length)) item.generators = tracks;
        else delete item.generators;
      }
      if (!this._ghosts) this._ghosts = new Map();
      if (removed.length) {
        const mergedGens = removedGens || prevGhost?.generators
          ? [0, 1].map((s) => {
            const a = removedGens?.[s] ?? [];
            const b = (prevGhost?.generators?.[s] ?? []).filter(([at]) => at >= oldLen);
            return [...a, ...b].sort((x, y) => x[0] - y[0]);
          })
          : null;
        this._ghosts.set(item.id, {
          start: frame,
          inputs: removed,
          ...(mergedGens?.some(tr => tr.length) ? { generators: mergedGens } : {}),
        });
      } else {
        this._ghosts.delete(item.id);
      }
      if (this.config.ranked) this.config.ranked.tasEdited = true;
      return oldLen - frame;
    });
  }

  restoreGhosts(upToFrame = this.ghostEnd) {
    this._ready();
    const index = this.activeMapIndex;
    const item = this.maps[index];
    const ghost = item && this._ghosts?.get(item.id);
    if (!ghost?.inputs?.length) return 0;
    const end = Math.min(upToFrame, ghost.start + ghost.inputs.length);
    if (end <= item.inputs.length) return 0;
    const added = end - item.inputs.length;
    if (this.totalFrames + added > TAS_MAX_FRAMES) throw new Error('TAS frame limit reached');
    return this._syncEdit('restore ghost frames', () => {
      this.isTas = true;
      const from = item.inputs.length;
      for (let f = from; f < end; f++) {
        const g = this.ghostInputAt(f, index);
        item.inputs.push(g ? g.slice() : [0, 0]);
      }
      if (ghost.generators) {
        const tracks = [0, 1].map((s) => {
          const cur = item.generators?.[s] ? item.generators[s].map(e => [e[0], e[1]]) : [];
          const restored = (ghost.generators[s] ?? []).filter(([at]) => at >= from && at < end).map(e => [e[0], e[1]]);
          const merged = [...cur, ...restored].sort((a, b) => a[0] - b[0]);
          return merged.filter((e, i) => i === 0 || e[0] !== merged[i - 1][0]);
        });
        if (tracks.some(tr => tr.length)) item.generators = tracks;
      }
      if (item.inputs.length >= ghost.start + ghost.inputs.length) {
        this._ghosts?.delete(item.id);
      }
      if (this.config.ranked) this.config.ranked.tasEdited = true;
      return added;
    });
  }

  clearGhosts() {
    this._ready();
    const item = this.maps?.[this.activeMapIndex];
    if (!item || !this._ghosts?.has(item.id)) return false;
    return this._syncEdit('clear ghost frames', () => {
      this.isTas = true;
      this._transaction.ghostsChanged = true;
      this._ghosts.delete(item.id);
      return true;
    });
  }

  beginTransaction(label = 'edit') {
    this._ready();
    if (this._transaction) { this._transaction.depth++; return; }
    this._transaction = {
      label, before: this._data(true, { internal: true }), beforeCache: this._snapshotActionCache(),
      beforeGhosts: this.exportGhosts(), depth: 1,
    };
  }

  endTransaction() {
    this._ready();
    const tx = this._transaction;
    if (!tx) return;
    if (--tx.depth > 0) return;
    this._transaction = null;
    const after = this._data(true, { internal: true });
    if (!tx.ghostsChanged && this._contentEqual(tx.before, after, { includeCursor: Boolean(tx.force) })) return;
    this._undo.push({ label: tx.label, data: tx.before, cache: tx.beforeCache, ghosts: tx.beforeGhosts, bytes: -1, text: null });
    this._redo = [];
    let bytes = this._undo.reduce((n, item) => n + this._approxEntryBytes(item), 0);
    while (this._undo.length > 1 && (this._undo.length > 50 || bytes > this.historyBudget)) {
      bytes -= this._approxEntryBytes(this._undo.shift());
      this.historyTrimmed++;
    }
  }

  async cancelTransaction() {
    this._ready();
    const tx = this._transaction;
    if (!tx) return;
    this._transaction = null;
    await this._applyData(tx.before, { actionCache: tx.beforeCache });
    this._restoreGhosts(tx.beforeGhosts);
  }

  _syncEdit(label, fn) {
    this._ready();
    const own = !this._transaction;
    if (own) this.beginTransaction(label);
    const restore = own ? {
      snapshot: this.adapter.capture(), data: this._transaction.before, isTas: this.isTas,
      inputs: this._core.inputs.map(v => [...v]), frame: this._core.frame, starts: [...this._starts],
      anchorMap: this._anchorMap,
      markers: this.maps.map(m => copy(m.markers)),
      actions: this.maps.map(m => m.actions.slice()),
      cachedActions: this.maps.map(m => m._cachedActions),
      syncMasks: this.maps.map(m => new Map(m._syncMasks)),
      winners: this.maps.map(m => m.winner),
      cachedWinners: this.maps.map(m => m._cachedWinner),
      ghosts: this._transaction.beforeGhosts,
    } : null;
    try { const result = fn(); if (own) this.endTransaction(); return result; }
    catch (error) {
      if (own) {
        this._transaction = null;
        this._core._invalidate(0);
        this._core.inputs = restore.inputs;
        this._core.frame = restore.frame;
        this.maps = copy(restore.data.maps).map((entry, i) => {
          const restored = sizedMap(entry, restore.actions[i], restore.cachedActions[i], restore.syncMasks[i], restore.winners[i], restore.cachedWinners[i]);
          Object.assign(restored.markers, restore.markers[i]);
          return restored;
        });
        this._restoreGhosts(restore.ghosts);
        this.activeMapIndex = restore.data.activeMapIndex;
        this._anchorMap = restore.anchorMap;
        this.isTas = restore.isTas;
        this._starts = restore.starts;
        this._slots = new Map(restore.data.slots.map(s => [s.name, s.project]));
        this.adapter.restore(restore.snapshot);
      }
      throw error;
    } finally { if (restore) this.adapter.release(restore.snapshot); }
  }

  async _asyncEdit(label, fn) {
    this._ready();
    const own = !this._transaction;
    if (own) this.beginTransaction(label);
    this._transaction.force = true; // Replacement operations also restore the old cursor on undo.
    try { const result = await fn(); if (own) this.endTransaction(); return result; }
    catch (error) { if (own) this._transaction = null; throw error; }
  }

  _invalidate(index, localFrame, { keepBoundaryIntent = false, preservedRolloutSeats = null } = {}) {
    this.actionPreview = null;
    this._clearPrimeCache(index, localFrame);
    this._mapCacheRevision = (this._mapCacheRevision ?? 0) + 1;
    this._mapCacheKeys?.clear();
    this._invalidateIntents(index, localFrame, { keepBoundary: keepBoundaryIntent, preservedRolloutSeats });
    const absolute = this._starts[index] + localFrame;
    // State at the edited boundary itself remains valid. Discard only future
    // simulation caches; map input tapes are separate and remain untouched.
    this._core._invalidate(absolute);
    if (this._core.frame > absolute) this._core.seek(absolute);
    this._core.inputs.length = Math.min(this._core.length, absolute);
    this._starts.length = index + 1;
    for (let i = index; i < this.maps.length; i++) {
      this.maps[i].actions.length = i === index ? Math.min(localFrame, this.maps[i].actions.length) : 0;
      if (i > index) {
        this.maps[i]._cachedActions = null;
        this.maps[i]._syncMasks.clear();
      } else {
        if (this.maps[i]._cachedActions && this.maps[i]._cachedActions.length > localFrame) {
          this.maps[i]._cachedActions = localFrame > 0 ? this.maps[i]._cachedActions.subarray(0, localFrame) : null;
        }
        for (const frame of this.maps[i]._syncMasks.keys()) {
          if (frame >= localFrame) this.maps[i]._syncMasks.delete(frame);
        }
      }
      this.maps[i].completed = false;
      this.maps[i].endFrame = null;
      this.maps[i].paddingFrames = i === index ? 0 : Math.max(0, this.maps[i].frame - this.maps[i].inputs.length);
      const marks = this.maps[i].markers;
      const boundary = i === index ? localFrame : -1;
      marks.deaths = marks.deaths.map(frame => frame !== null && frame <= boundary ? frame : null);
      if (marks.settlement !== null && marks.settlement > boundary) {
        marks.settlement = null;
        marks.end = null;
        this.maps[i].winner = undefined;
        this.maps[i]._cachedWinner = undefined;
      }
      if (i > index) {
        this.maps[i].winner = undefined;
        this.maps[i]._cachedWinner = undefined;
      }
    }
    this.maps[index].frame = Math.min(this.maps[index].frame, localFrame);
  }

  /** Re-anchor the currently active map onto the live engine state (e.g. after
   *  applying a custom maze), clearing stale checkpoints, rewind cache, inputs,
   *  AI history, and advisory caches so frame navigation & AI stay 100% synced. */
  resetActiveMapFromCurrentState({ clearInputs = true } = {}) {
    this._ready();
    const index = this.activeMapIndex;
    const mapStart = this._starts[index] ?? 0;
    const current = this.maps[index];
    if (!current) return;
    this.actionPreview = null;
    this._clearPrimeCache(index, 0);
    this._mapCacheRevision = (this._mapCacheRevision ?? 0) + 1;
    this._mapCacheKeys?.clear();
    this._invalidateIntents(index, 0);
    for (const seat of [0, 1]) {
      this._releaseAdvisoryCheckpoints(seat, current.id, 0);
      if (this._advisoryState[seat]?.mapId === current.id) this._advisoryState[seat] = null;
      this.adapter.resetAdvisorySeat?.(seat);
    }
    this._core._clearRewindCache?.();
    for (const [f, entry] of [...this._core.checkpoints.entries()]) {
      if (f >= mapStart) {
        this._core.adapter.release(entry.snapshot);
        this._core.checkpoints.delete(f);
      }
    }
    this._core.checkpoints.set(mapStart, { snapshot: this.adapter.capture(), bookmark: index > this._anchorMap });
    if (index > this._anchorMap) this._core.pinMapStart?.(mapStart);
    this._core.frame = mapStart;
    this._core.inputs.length = mapStart;
    this._core.warmCheckpointFrame = null;
    if (index === this._anchorMap) this._core.pinnedMapStart = null;
    this.rolloutManualAnchor = null;
    this._starts.length = index + 1;
    for (let i = index; i < this.maps.length; i++) {
      if (i === index && clearInputs) this.maps[i].inputs.length = 0;
      this.maps[i].actions.length = 0;
      this.maps[i]._cachedActions = null;
      this.maps[i]._syncMasks.clear();
      this.maps[i].winner = undefined;
      this.maps[i]._cachedWinner = undefined;
      this.maps[i].completed = false;
      this.maps[i].endFrame = null;
      this.maps[i].paddingFrames = 0;
      this.maps[i].frame = 0;
      this.maps[i].markers.deaths = [null, null];
      this.maps[i].markers.settlement = null;
      this.maps[i].markers.end = null;
    }
    this.cursorClamped = null;
    this.resetHistory();
    this.adapter.syncPresentation?.();
  }

  _advance(input, silent = true, padding = false, background = false, cachedAction = undefined) {
    const index = this.activeMapIndex;
    const current = this.maps[index];
    const local = current.frame;
    const rawHint = cachedAction !== undefined
      ? cachedAction
      : (current.actions[local] !== undefined
        ? current.actions[local]
        : (current._cachedActions && local < current._cachedActions.length ? current._cachedActions[local] : undefined));
    const hint = applySyncMask(rawHint, current._syncMasks?.get(local) ?? 0);
    const flags = this._core.step(input, { silent, background, recordedActions: hint });
    if (background && (flags & 1) && !this.maps[index + 1]) return flags;
    if (this.adapter.frameActions) current.actions[local] = flags & 1 ? 0xffff : this.adapter.frameActions();
    const syncMask = this.adapter.frameSyncMask?.() ?? 0;
    if (syncMask) current._syncMasks.set(local, (current._syncMasks.get(local) ?? 0) | syncMask);
    if (flags & 16) {
      for (const seat of this.adapter.deadSeats?.() ?? []) current.markers.deaths[seat] ??= local + 1;
    }
    if (flags & 64) {
      current.markers.settlement = local + 1;
      const tail = this.adapter.roundTail?.();
      if (tail > 0) current.markers.end = local + tail;
      if (typeof this.adapter.roundWinner === 'function') {
        const w = this.adapter.roundWinner();
        if (w === 0 || w === 1 || w === 2) {
          current.winner = w;
          current._cachedWinner = w;
        }
      }
    }
    if (padding) current.paddingFrames = Math.max(current.paddingFrames, local - current.inputs.length + 1);
    if (flags & 1) {
      current.completed = true;
      current.endFrame = local + 1;
      current.markers.end = local;
      current.paddingFrames = Math.max(0, current.endFrame - current.inputs.length);
      current.frame = Math.min(local, current.inputs.length); // Padding is metadata, not a later map's tape.
      const next = index + 1;
      if (!this.maps[next]) {
        const following = map(next), controllers = this.controllersAt(local, index);
        if (!same(controllers, this.config.controllers)) following.generators = controllers.map((controller, seat) =>
          controller === this.config.controllers[seat] ? [] : [[0, controller]]);
        this.maps.push(following);
      }
      this._starts[next] = this._core.frame;
      this.activeMapIndex = next;
      this.maps[next].frame = 0;
      if (!background) {
        this._core._checkpoint(true);
        this._core.pinMapStart?.(this._starts[next]);
      }
    } else current.frame++;
    return flags;
  }

  _canWarm(index, frame) {
    const item = this.maps[index];
    if (index === this.maps.length - 1) return frame < Math.min(item.inputs.length, lastLocalFrame(item));
    // Neutral intermissions may be needed to reach an existing map. Speculate
    // only across a recorded boundary or a tail the engine has already marked.
    return frame < item.inputs.length || ((item.completed || item.markers.end !== null) &&
      frame - item.inputs.length < this.maxPaddingFrames);
  }

  warmCacheSlice({ budgetMs = 4 } = {}) {
    if (this.disposed || this.busy || this._transaction) return { worked: 0, done: this.disposed };
    const core = this._core;
    const frontier = core.length;
    const index = this._starts.length - 1;
    if (index < this._anchorMap || this._starts[index] === undefined) return { worked: 0, done: true };
    if (!this._canWarm(index, frontier - this._starts[index])) return { worked: 0, done: true };
    const previousFrame = core.frame, previousIndex = this.activeMapIndex, previousStarts = this._starts.length;
    const deadline = performance.now() + budgetMs;
    const savedWorld = this.adapter.capture();
    const journal = new Map();
    let worked = 0;
    let rollback = false;
    const remember = item => {
      if (item && !journal.has(item)) journal.set(item, {
        frame: item.frame, completed: item.completed, endFrame: item.endFrame, paddingFrames: item.paddingFrames,
        actionsLength: item.actions.length,
        winner: item.winner,
        cachedWinner: item._cachedWinner,
        markers: { ...item.markers, deaths: [...item.markers.deaths] },
      });
    };
    try {
      for (const _ of core._seekFrames(frontier, { background: true })) {
        if (performance.now() >= deadline) {
          core._pinWarmCheckpoint();
          return { worked: 0, done: false };
        }
      }
      remember(this.maps[index]);
      this._absolutePosition(frontier);
      while (this._canWarm(this.activeMapIndex, this.frame)) {
        const mapIndex = this.activeMapIndex;
        remember(this.maps[mapIndex]);
        remember(this.maps[mapIndex + 1]);
        const padding = this.frame >= this.length;
        const flags = this._advance(this._replayInput(), true, padding, true);
        if ((flags & 1) && this.activeMapIndex === mapIndex) {
          rollback = true;
          return { worked: 0, done: true };
        }
        worked++;
        if (performance.now() >= deadline) break;
      }
      if (worked) core._pinWarmCheckpoint();
      const timelineChanged = [...journal].some(([item, saved]) =>
        item.completed !== saved.completed || item.endFrame !== saved.endFrame ||
        item.paddingFrames !== saved.paddingFrames || item.markers.end !== saved.markers.end);
      return { worked, done: !this._canWarm(this.activeMapIndex, this.frame), ...(timelineChanged && { timelineChanged }) };
    } catch (error) {
      rollback = true;
      throw error;
    } finally {
      if (rollback) {
        core._invalidate(frontier);
        core.inputs.length = frontier;
        this._starts.length = previousStarts;
      }
      for (const [item, saved] of journal) {
        item.frame = saved.frame;
        if (rollback) {
          item.completed = saved.completed;
          item.endFrame = saved.endFrame;
          item.paddingFrames = saved.paddingFrames;
          item.actions.length = saved.actionsLength;
          item.winner = saved.winner;
          item._cachedWinner = saved.cachedWinner;
          Object.assign(item.markers, saved.markers);
        }
      }
      this.activeMapIndex = previousIndex;
      core.frame = previousFrame;
      try { this.adapter.restore(savedWorld, { background: true }); }
      finally { this.adapter.release(savedWorld); }
    }
  }

  step(masks, { silent = false } = {}) {
    const input = pair(masks ?? this.currentInput());
    return this._syncEdit('record frame', () => {
      this.isTas = true;
      const index = this.activeMapIndex;
      const current = this.maps[index];
      const local = this.frame;
      let previewHint;
      if (this.actionPreview?.item === current && this.actionPreview.frame === local &&
          this.actionPreview.actions !== 0xffff) {
        const prev = this.inputs[local] ?? [0, 0];
        if (prev[3] === undefined) {
          const act = this.actionPreview.actions;
          const prevSync = this.actionPreview.syncMask ?? 0;
          const b0 = (((prev[0] | input[0]) & TAS_OVERRIDE_BIT) || (prevSync & 1)) ? 255 : (act & 255);
          const b1 = (((prev[1] | input[1]) & TAS_OVERRIDE_BIT) || (prevSync & 2)) ? 255 : ((act >>> 8) & 255);
          if (b0 !== 255 || b1 !== 255) previewHint = b0 | (b1 << 8);
        }
      }
      if (!same(this.inputs[local], input)) {
        this._writeInput(index, local, input);
      }
      return this._advance(this._replayInput(), silent, false, false, previewHint);
    });
  }

  replayStep({ roundOnly = false, settleLastMap = false } = {}) {
    this._ready();
    const current = this.maps[this.activeMapIndex];
    if (roundOnly && (this.roundEnded ||
        (current.completed && this.frame >= current.endFrame - 1))) return false;
    const padding = this.frame >= this.length;
    if (this.activeMapIndex + 1 >= this.maps.length) {
      if (settleLastMap) {
        if (current.markers.end === null && this.roundEnded) {
          const tail = this.adapter.roundTail?.();
          if (tail > 0) current.markers.end = this.frame + tail - 1;
        }
        if (current.markers.end !== null) {
          if (this.frame >= current.markers.end) return false;
        } else if (padding) {
          const settling = this.roundEnded || (this.adapter.deadSeats?.().length ?? 0) > 0;
          if (!settling || this.frame - this.length >= 220) return false;
        }
      } else if (this._recordedTail(this.activeMapIndex) && padding ||
          (current.markers.end === null ? padding : this.frame >= current.markers.end)) {
        return false;
      }
    }
    if (padding && this.frame - this.length >= this.maxPaddingFrames) throw new Error('中性过场超过上限，请检查本图操作。');
    this._advance(this._replayInput(), false, padding);
    return true;
  }

  /** Fast synchronous 1-frame backward step inside the active map (O(1) amortized via rolling rewind cache). */
  stepBack({ roundOnly = true, preservePresentation = false } = {}) {
    this._ready();
    if (roundOnly && this.frame <= 0) return false;
    if (this._core.frame <= 0) return false;
    const start = this._starts[this.activeMapIndex] ?? 0;
    if (roundOnly && this._core.frame <= start) return false;
    if (!this._core.stepBack({ preservePresentation })) return false;
    this._absolutePosition(this._core.frame);
    return true;
  }

  stepFrozenFrame() {
    this._ready();
    if (!this.roundEnded) return false;
    const { frame, markers } = this;
    const input = this._replayInput();
    if (markers.end === null) {
      const tail = this.adapter.roundTail?.();
      if (tail > 0) markers.end = frame + tail - 1;
      else {
        // Older adapters cannot report the tail. Test the boundary without
        // committing the next map, consuming its input, or altering the tape.
        const snapshot = this.adapter.capture();
        let flags;
        try { flags = this.adapter.step([...input], { silent: true }); }
        finally {
          try { this.adapter.restore(snapshot); }
          finally { this.adapter.release(snapshot); }
        }
        if (flags & 1) markers.end = frame;
      }
    }
    if (markers.end !== null && frame >= markers.end) return false;
    const padding = frame >= this.length;
    if (padding && frame - this.length >= this.maxPaddingFrames) throw new Error('中性过场超过上限，请检查本图操作。');
    this._advance(input, true, padding);
    return true;
  }

  async stepIntoNextMap(options) {
    this._ready();
    if (!this.canStepIntoNextMap) return false;
    const index = this.activeMapIndex + 1;
    if (index < this.maps.length) await this.seekMapStart(index, options);
    else await this.advanceToNextMap();
    return true;
  }

  canAutoCompleteSettlement() {
    if (this.disposed || this.busy || this._transaction) return false;
    const current = this.maps[this.activeMapIndex];
    if (!current || this.frame < current.inputs.length) return false;
    if (this.roundEnded) {
      return current.markers.end === null || this.frame < current.markers.end;
    }
    const dead = this.adapter.deadSeats?.() ?? [];
    if (dead.length >= 2) return true;
    if (dead.length === 1) {
      const bullets = this.adapter.bulletCount?.();
      return typeof bullets === 'number' && bullets <= 0;
    }
    return false;
  }

  /**
   * Automatically generate neutral settlement frames from a no-agency post-kill
   * or frozen state up to the final frame of the current round (right before
   * NewRound), executing every real physics tick identically and remaining
   * atomically undoable via Ctrl+Z.
   */
  autoCompleteSettlement() {
    this._ready();
    if (!this.canAutoCompleteSettlement()) return 0;
    return this._syncEdit('auto settlement', () => {
      this.isTas = true;
      const index = this.activeMapIndex;
      const current = this.maps[index];
      let added = 0;
      // Phase 1: post-kill with zero bullets (or both dead) -> walk real neutral
      // frames through the residual window until RoundEnd (frozen).
      while (!this.roundEnded && this.activeMapIndex === index && added < 220) {
        this._writeInput(index, this.frame, [0, 0]);
        this._advance([0, 0], true, false);
        added++;
      }
      // Phase 2: frozen settlement pause -> walk padding frames up to markers.end
      // (stopping right before NewRound so no unwanted empty next map is created).
      let guard = 0;
      while (this.roundEnded && this.activeMapIndex === index && guard++ < 220) {
        if (current.markers.end === null) {
          const tail = this.adapter.roundTail?.();
          if (tail > 0) current.markers.end = this.frame + tail - 1;
          else {
            const snapshot = this.adapter.capture();
            let flags = 0;
            try { flags = this.adapter.step([0, 0], { silent: true }); }
            finally {
              try { this.adapter.restore(snapshot); }
              finally { this.adapter.release(snapshot); }
            }
            if (flags & 1) current.markers.end = this.frame;
          }
        }
        if (current.markers.end !== null && this.frame >= current.markers.end) break;
        if (this.frame - this.length >= this.maxPaddingFrames) break;
        this._advance([0, 0], true, true);
        added++;
      }
      return added;
    });
  }

  async advanceToNextMap() {
    this._ready();
    if (!this.roundEnded || this.activeMapIndex !== this.maps.length - 1)
      throw new Error('请先定位到最后一张地图的已结算结尾。');
    return this._syncEdit('advance after round end', () => {
      this.isTas = true;
      const index = this.activeMapIndex;
      while (this.activeMapIndex === index) {
        if (this.frame - this.length >= this.maxPaddingFrames) throw new Error('中性过场超过上限，未能进入下一张地图。');
        this._advance([0, 0], true, true);
      }
      return this.activeMapIndex;
    });
  }

  _writeInput(mapIndex, frame, input) {
    const added = Math.max(0, frame + 1 - this.length);
    if (this.totalFrames + added > TAS_MAX_FRAMES) throw new Error('TAS frame limit reached');
    const preservedRolloutSeats = this._tryPreserveRolloutsOnWrite(mapIndex, frame, input);
    this._invalidate(mapIndex, frame, { keepBoundaryIntent: true, preservedRolloutSeats });
    // An explicit edit inside neutral padding materializes that prefix only.
    while (this.inputs.length < frame) this.inputs.push([0, 0]);
    this.inputs[frame] = mergeReplayDetails(this.inputs[frame], input);
    const item = this.maps[mapIndex];
    const ghost = item && this._ghosts?.get(item.id);
    if (ghost && item.inputs.length >= ghost.start + ghost.inputs.length) {
      this._ghosts.delete(item.id);
    }
    this.isTas = true;
    if (this.config.ranked) this.config.ranked.tasEdited = true;
  }

  edit(index, masks) {
    this._ready();
    if (!Number.isInteger(index) || index < 0 || index > Math.max(this.length, this.playableLength)) throw new Error('Frame out of range');
    const input = pair(masks);
    if (same(this.inputs[index], input)) return;
    return this._syncEdit('edit frame', () => this._writeInput(this.activeMapIndex, index, input));
  }

  /** Insert a single blank (or explicit) frame at `frame`, shifting later inputs & generator switches forward by 1. Undoable. */
  insertFrameAt(frame = this.frame, masks = [0, 0]) {
    this._ready();
    const index = this.activeMapIndex;
    const item = this.maps[index];
    if (!Number.isInteger(frame) || frame < 0 || frame > Math.max(item.inputs.length, this.playableLength)) {
      throw new Error('Frame out of range');
    }
    const input = pair(masks);
    const added = Math.max(1, frame - item.inputs.length + 1);
    if (this.totalFrames + added > TAS_MAX_FRAMES) throw new Error('TAS frame limit reached');
    return this._syncEdit('insert blank frame', () => {
      this.isTas = true;
      this._invalidate(index, frame, { keepBoundaryIntent: true });
      while (item.inputs.length < frame) item.inputs.push([0, 0]);
      item.inputs.splice(frame, 0, input);
      if (item.generators) {
        item.generators = item.generators.map(track =>
          track.map(([at, ctrl]) => [at >= frame ? at + 1 : at, ctrl]),
        );
      }
      this._ghosts?.delete(item.id);
      if (this.config.ranked) this.config.ranked.tasEdited = true;
      return true;
    });
  }

  /** Delete exactly one frame at `frame`, pulling subsequent frames & generator switches backward by 1. Undoable. */
  removeFrameAt(frame = this.frame) {
    this._ready();
    const index = this.activeMapIndex;
    const item = this.maps[index];
    if (!Number.isInteger(frame) || frame < 0 || frame >= item.inputs.length) return false;
    return this._syncEdit('delete single frame', () => {
      this.isTas = true;
      this._invalidate(index, frame, { keepBoundaryIntent: true });
      item.inputs.splice(frame, 1);
      if (item.generators) {
        const tracks = item.generators.map((track, seat) => {
          const shifted = [];
          for (const [at, ctrl] of track) {
            if (at < frame) shifted.push([at, ctrl]);
            else if (at === frame) {
              if (!track.some(([t]) => t === frame + 1)) shifted.push([frame, ctrl]);
            } else {
              shifted.push([at - 1, ctrl]);
            }
          }
          return shifted.filter(([, ctrl], i) => ctrl !== (shifted[i - 1]?.[1] ?? this.config.controllers[seat]));
        });
        if (tracks.some(tr => tr.length)) item.generators = tracks;
        else delete item.generators;
      }
      this._ghosts?.delete(item.id);
      if (this.config.ranked) this.config.ranked.tasEdited = true;
      return true;
    });
  }

  _absolutePosition(absolute) {
    const index = this._mapIndexAtAbs(absolute);
    this.activeMapIndex = index;
    this.maps[index].frame = absolute - this._starts[index];
  }

  async seekAsync(target, options) {
    this._ready();
    if (!Number.isInteger(target) || target < 0 || target > Math.max(this.length, this.playableLength)) throw new Error('Frame out of range');
    return this._navigate(this.activeMapIndex, target, options);
  }

  async selectMap(index, options) {
    this._ready();
    if (!Number.isInteger(index) || index < 0 || index >= this.maps.length) throw new Error('Map out of range');
    const item = this.maps[index];
    const frame = Math.min(item.frame, lastLocalFrame(item, this._recordedTail(index)));
    return this._navigate(index, frame, options);
  }

  async seekMapStart(index, options) {
    this._ready();
    if (!Number.isInteger(index) || index < 0 || index >= this.maps.length) throw new Error('Map out of range');
    return this._navigate(index, 0, options);
  }

  async _navigate(index, target, options) {
    const { signal, estimatedTarget } = options ?? {};
    throwIfSeekCancelled(signal);
    const item = this.maps[index];
    const previousClamp = this.cursorClamped;
    if (this._starts[index + 1] !== undefined && item.endFrame !== null && target >= item.endFrame) {
      const actual = Math.max(0, item.endFrame - 1);
      this.cursorClamped = { mapIndex: index, requested: target, actual };
      target = actual;
    }
    const needReanchor = this.canAnchorIndependently && (
      index < this._anchorMap ||
      (index > this.activeMapIndex && this._starts[index] === undefined)
    );
    const absolute = (needReanchor || this._starts[index] === undefined) ? Infinity : this._starts[index] + target;
    if (!needReanchor && absolute === this._core.frame) {
      this._absolutePosition(absolute);
      return this.frame;
    }

    const frontier = this._core.length;
    const oldFrame = this._core.frame;
    const extending = !needReanchor && absolute > frontier;
    const old = {
      core: this._core, anchor: this._anchorMap,
      maps: this.maps, starts: this._starts, active: this.activeMapIndex,
    };
    const snapshot = this.adapter.capture();
    this.busy = true;
    try {
      if (needReanchor) {
        this.cursorClamped = null;
        this._clearPrimeCache();
        this.maps = old.maps.map((m) => {
          // Preserve all live actions calculated on previously active maps inside _cachedActions
          // so switching away and back hits cache instantly.
          const merged = mergeActionsToUint16(m.actions, m._cachedActions);
          const compiled = sizedMap({ ...m }, [], merged, new Map(m._syncMasks), m.winner, m._cachedWinner);
          Object.assign(compiled.markers, copy(m.markers));
          return compiled;
        });
        const targetMap = this.maps[index];
        if (targetMap.markers.end !== null && target <= targetMap.markers.end) {
          targetMap.paddingFrames = Math.max(targetMap.paddingFrames, target - targetMap.inputs.length);
        }
        const initOpts = {
          ...this.options,
          ...(targetMap?.customMap ? { initialCustomMap: targetMap.customMap } : {}),
          ...(index > 0 ? { startMapIndex: index } : {}),
        };
        this._core = new TasSession(this.adapter, this.config, this.identity, initOpts);
        this._anchorMap = index;
        this._starts = [];
        this._starts[index] = 0;
        this.activeMapIndex = index;
        targetMap.frame = 0;
        await this._compileTo(index, target, options);
        throwIfSeekCancelled(signal);
        this.maps.forEach((m, i) => {
          if (i !== this.activeMapIndex) m.frame = Math.min(old.maps[i]?.frame ?? 0, lastLocalFrame(m, this._recordedTail(i)));
        });
        old.core.dispose();
      } else if (extending) {
        // Only metadata changes during replay. Keep the original metadata for
        // rollback and share the immutable input tapes while navigation is busy.
        this.cursorClamped = null;
        this.maps = old.maps.map(item => {
          const compiled = sizedMap({ ...item }, item.actions.slice(), item._cachedActions, new Map(item._syncMasks), item.winner, item._cachedWinner);
          Object.assign(compiled.markers, copy(item.markers));
          return compiled;
        });
        this._starts = [...old.starts];
        await this._core.seekAsync(frontier, { signal });
        this._absolutePosition(frontier);
        const selected = this.maps[index];
        // A known frozen tail may outlast the recorded input tape.
        if (selected.markers.end !== null && target <= selected.markers.end) {
          selected.paddingFrames = Math.max(selected.paddingFrames, target - selected.inputs.length);
        }
        await this._compileTo(index, target, options);
        throwIfSeekCancelled(signal);
        this.maps.forEach((item, i) => {
          if (i !== this.activeMapIndex) item.frame = Math.min(old.maps[i]?.frame ?? 0, lastLocalFrame(item, this._recordedTail(i)));
        });
      } else {
        const mapStart = this._starts[index] ?? 0;
        const seekStart = this._core._seekStart(absolute);
        const replayed = absolute - seekStart;
        // If this map's start checkpoint was evicted and our rewind starts
        // before it, pause at mapStart along the exact same forward replay pass
        // to pin it — every subsequent upward scroll stays strictly inside this map.
        if (index > this._anchorMap && mapStart > 0 && seekStart <= mapStart && mapStart <= absolute &&
            !this._core.checkpoints.has(mapStart)) {
          await this._core.seekAsync(mapStart, { signal });
          throwIfSeekCancelled(signal);
          this._core.pinMapStart?.(mapStart);
        }
        const cacheRewind = absolute < oldFrame && (oldFrame - absolute) <= 48;
        await this._core.seekAsync(absolute, { ...options, cacheRewind });
        throwIfSeekCancelled(signal);
        if (index > this._anchorMap && absolute === mapStart) this._core.pinMapStart?.(mapStart);
        // A small change to the global slider may still rewind to a distant
        // checkpoint. Preserve such destinations based on replay work too.
        if (Math.abs(absolute - oldFrame) >= this._core.checkpointInterval * 2 ||
            (estimatedTarget !== undefined && replayed >= this._core.checkpointInterval)) this._core._checkpoint(true);
        this._absolutePosition(absolute);
      }
    } catch (error) {
      if (needReanchor) {
        if (this._core !== old.core) this._core.dispose();
        this._core = old.core;
        this._anchorMap = old.anchor;
        this.maps = old.maps;
        this._starts = old.starts;
        this.activeMapIndex = old.active;
      } else if (extending) {
        this._core._invalidate(frontier);
        this._core.inputs.length = frontier;
        this.maps = old.maps;
        this._starts = old.starts;
        this.activeMapIndex = old.active;
      }
      this.adapter.restore(snapshot);
      this._core.frame = oldFrame;
      this.cursorClamped = previousClamp;
      throw error;
    } finally {
      this.adapter.release(snapshot);
      this.busy = false;
    }
    return this.frame;
  }

  _validate(data, { trusted = false } = {}) {
    const generators = data?.version === GENERATOR_PROJECT_VERSION;
    const ranked = !!data?.config?.ranked;
    const recorded = data?.version === RECORDED_PROJECT_VERSION;
    const allowOverrides = generators || ranked || data?.version === TAS_PROJECT_VERSION || recorded;
    // Recorded matches (input.length > 2) that later add mid-round generator switches
    // serialize as GENERATOR_PROJECT_VERSION (6), so version 6 must accept strengths too.
    const allowStrengths = ranked || recorded || generators;
    if (!data || data.format !== TAS_FORMAT || !MAP_VERSIONS.includes(data.version)
        || (!generators && (data.version === RANKED_REPLAY_PROJECT_VERSION) !== ranked)
        || (!allowOverrides && (data.version === SEEDED_MAP_VERSION) !== Array.isArray(data.config?.mapSeeds))
        || data.fps !== TAS_FPS || !Array.isArray(data.maps) || !data.maps.length) throw new Error('Invalid TAS map project');
    // Undo/redo replays a snapshot this project produced itself, so its shape
    // was already validated when it was recorded. Re-walking every frame of a
    // 100k-frame tape three times just to re-prove that is pure overhead.
    if (!trusted) {
      const flat = data.maps.flatMap(m => Array.isArray(m.inputs) ? m.inputs : [null]);
      this._core._validateProject({ format: TAS_FORMAT, version: 1, fps: TAS_FPS, identity: data.identity, config: data.config, inputs: flat, frame: 0 },
        { allowOverrides, allowReplay: ranked, allowGeneratorInputs: generators, allowStrengths });
    }
    if (!Number.isInteger(data.activeMapIndex) || data.activeMapIndex < 0 || data.activeMapIndex >= data.maps.length) throw new Error('Invalid active map');
    const ids = new Set();
    const maps = data.maps.map((m, index) => {
      if (typeof m.id !== 'string' || !m.id || ids.has(m.id) || !Number.isInteger(m.frame) || m.frame < 0) throw new Error('Invalid map input tape or cursor');
      ids.add(m.id);
      const endFrame = m.endFrame ?? null;
      const paddingFrames = m.paddingFrames ?? 0;
      if (endFrame !== null && (!Number.isInteger(endFrame) || endFrame < 1 || endFrame > TAS_MAX_FRAMES)) throw new Error('Invalid map boundary');
      if (!Number.isInteger(paddingFrames) || paddingFrames < 0 || paddingFrames > TAS_MAX_FRAMES) throw new Error('Invalid map padding count');
      if (m.frame > m.inputs.length + paddingFrames) throw new Error('Invalid map cursor');
      let normalizedGenerators;
      if (m.generators !== undefined) {
        if (!generators || !Array.isArray(m.generators) || m.generators.length !== 2) {
          throw new Error('Invalid TAS generator switches');
        }
        normalizedGenerators = m.generators.map(track => {
          if (!Array.isArray(track) || track.length > TAS_MAX_FRAMES) throw new Error('Invalid TAS generator switches');
          return track.map((entry, i) => {
            if (!Array.isArray(entry) || entry.length !== 2 || !Number.isInteger(entry[0]) || entry[0] < 0 ||
                entry[0] > TAS_MAX_FRAMES || (i > 0 && entry[0] <= track[i - 1][0])) {
              throw new Error('Invalid TAS generator switches');
            }
            const ctrl = normalizeControllerId(entry[1]);
            if (!TAS_CONTROLLER_IDS.includes(ctrl) || (isPolicyController(ctrl) && !data.identity[ctrl])) {
              throw new Error('Invalid TAS generator switches');
            }
            return [entry[0], ctrl];
          });
        });
      }
      let cleanCustomMap;
      if (m.customMap !== undefined && m.customMap !== null) {
        if (trusted) {
          cleanCustomMap = m.customMap;
        } else {
          const checked = sanitizeEmbeddedCustomMap(m.customMap);
          if (!checked.ok) throw new Error(`Invalid custom map on ${m.id}: ${checked.reason}`);
          cleanCustomMap = checked.map;
        }
      }
      return Object.assign(map(index), { id: m.id, frame: m.frame, ...(normalizedGenerators && { generators: normalizedGenerators }),
        ...(cleanCustomMap && { customMap: cleanCustomMap }),
        inputs: m.inputs.map(input => inputValue(input, generators ? TAS_GENERATOR_INPUT_MASK : TAS_INPUT_MASK, ranked || allowStrengths, allowStrengths)),
        completed: m.completed === true, endFrame, paddingFrames });
    });
    const slots = new Map();
    for (const slot of data.slots ?? []) {
      if (typeof slot.name !== 'string' || !slot.name || slot.name.length > 64 || slots.has(slot.name) || slots.size >= 8) throw new Error('Invalid save slot');
      this._validate({ ...slot.project, slots: [] });
      slots.set(slot.name, { ...copy(slot.project), slots: [] });
    }
    if (data.tas !== undefined && typeof data.tas !== 'boolean') throw new Error('Invalid TAS flag');
    const out = { ...data, config: copy(data.config), maps, slots: [...slots].map(([name, project]) => ({ name, project })) };
    if (data.tas === true) out.tas = true;
    else delete out.tas;
    return out;
  }

  async _compileTo(index, target, { onProgress, signal, estimatedTarget } = {}) {
    throwIfSeekCancelled(signal);
    const startingFrame = this._core.frame;
    const estimate = onProgress && (estimatedTarget ?? (() => {
      const segs = this.globalTimeline().segments;
      const base = segs[this._anchorMap ?? 0]?.start ?? 0;
      return Math.max(0, (segs[index]?.start ?? base) - base) + target;
    })());
    let batchStart = performance.now();
    while (this.activeMapIndex < index || this.frame < target) {
      const current = this.maps[this.activeMapIndex];
      const padding = current.frame >= current.inputs.length;
      if (padding && this.activeMapIndex === index && current.frame >= lastLocalFrame(current, this._recordedTail(index))) throw new Error('Frame exceeds this map input tape');
      if (padding && current.frame - current.inputs.length >= this.maxPaddingFrames) throw new Error(`地图 ${this.activeMapIndex + 1} 输入结束后，中性补帧 ${this.maxPaddingFrames} 帧仍未结算；未使用后图输入，原工程已保留。`);
      this._advance(padding ? [0, 0] : current.inputs[current.frame], true, padding);
      if (this.activeMapIndex > index) {
        const actual = Math.max(0, current.endFrame - 1);
        this.cursorClamped = { mapIndex: index, requested: target, actual };
        await this._core.seekAsync(this._starts[index] + actual, { signal });
        this.activeMapIndex = index;
        this.maps[index].frame = actual;
        break;
      }
      if (performance.now() - batchStart >= 12) {
        if (onProgress) {
          const frame = this._core.frame;
          const goal = this._starts[index] === undefined ? Math.max(estimate, frame + 1) : this._starts[index] + target;
          onProgress(frame, goal);
        }
        throwIfSeekCancelled(signal);
        await yieldToHost();
        throwIfSeekCancelled(signal);
        batchStart = performance.now();
      }
    }
    if (this._core.frame - startingFrame >= this._core.checkpointInterval * 2) this._core._checkpoint(true);
    onProgress?.(this._core.frame, this._core.frame);
    throwIfSeekCancelled(signal);
  }

  _computeCommonPrefix(normalized) {
    if (!this._core || this._core.disposed) return null;
    if (canonicalObject(normalized.config) !== canonicalObject(this.config)) return null;
    const anchor = this._anchorMap ?? 0;
    if (normalized.activeMapIndex < anchor) return null;
    if (anchor >= this.maps.length || anchor >= normalized.maps.length) return null;
    // Verify pre-anchor maps match so undo/redo after editing/deleting an earlier map re-anchors cleanly.
    for (let i = 0; i < anchor; i++) {
      const oldM = this.maps[i], newM = normalized.maps[i];
      if (!oldM || !newM || oldM.id !== newM.id) return null;
      if (customMapHash(oldM.customMap) !== customMapHash(newM.customMap)) return null;
      if (oldM.inputs.length !== newM.inputs.length) return null;
      if (firstGeneratorDiff(oldM, newM) !== Infinity) return null;
      for (let f = 0; f < oldM.inputs.length; f++) {
        if (!sameFullInput(oldM.inputs[f], newM.inputs[f])) return null;
      }
    }
    let commonMap = anchor;
    let commonLocal = 0;
    let commonAbs = 0;
    const compiledTotal = this._core.length;
    for (let i = anchor; i < this.maps.length && i < normalized.maps.length && this._starts[i] !== undefined; i++) {
      const oldM = this.maps[i];
      const newM = normalized.maps[i];
      if (oldM.id !== newM.id) {
        if (i === anchor) return null;
        break;
      }
      if (customMapHash(oldM.customMap) !== customMapHash(newM.customMap)) {
        if (i === anchor) return null;
        // Rewind to the final frame of map i-1 right before NewRound so
        // prepareNextCustomMap() installs (or clears) map i's custom maze.
        const prevStart = this._starts[i - 1] ?? 0;
        const transitionFrame = Math.max(prevStart, this._starts[i] - 1);
        commonMap = i - 1;
        commonLocal = transitionFrame - prevStart;
        commonAbs = transitionFrame;
        break;
      }
      const mapStart = this._starts[i];
      const nextStart = this._starts[i + 1];
      const compiledLocal = nextStart !== undefined
        ? Math.min(nextStart - mapStart, compiledTotal - mapStart)
        : Math.max(0, compiledTotal - mapStart);
      if (compiledLocal <= 0) {
        commonMap = i;
        commonLocal = 0;
        commonAbs = mapStart;
        break;
      }
      const genDiff = firstGeneratorDiff(oldM, newM);
      const isLastNewMap = i === normalized.maps.length - 1;
      let maxAllowed = Math.min(compiledLocal, genDiff);
      if (isLastNewMap || nextStart === undefined) {
        maxAllowed = Math.min(maxAllowed, newM.inputs.length + newM.paddingFrames);
        if (isLastNewMap && !newM.completed && oldM.completed && oldM.endFrame !== null) {
          maxAllowed = Math.min(maxAllowed, oldM.endFrame - 1);
        }
      }
      let match = 0;
      while (match < maxAllowed) {
        const oldIn = match < oldM.inputs.length ? oldM.inputs[match] : [0, 0];
        const newIn = match < newM.inputs.length ? newM.inputs[match] : [0, 0];
        if (!sameFullInput(oldIn, newIn)) break;
        match++;
      }
      if (!isLastNewMap && nextStart !== undefined && oldM.completed && match === compiledLocal && compiledLocal === nextStart - mapStart) {
        commonMap = i + 1;
        commonLocal = 0;
        commonAbs = nextStart;
      } else {
        commonMap = i;
        commonLocal = match;
        commonAbs = mapStart + match;
        break;
      }
    }
    // Returning commonAbs === 0 (when checkpoint 0 exists and config matches)
    // keeps the live TasSession & custom maze intact across frame-0 undo/redo
    // instead of tearing down and re-creating WASM + AI runtimes!
    return (commonAbs > 0 || (commonAbs === 0 && this._core.checkpoints.has(0)))
      ? { map: commonMap, local: commonLocal, abs: commonAbs }
      : null;
  }

  async _stage(fn) {
    const old = {
      core: this._core, anchorMap: this._anchorMap, maps: this.maps, active: this.activeMapIndex, isTas: this.isTas,
      starts: this._starts, slots: this._slots, slotCaches: new Map(this._slotCaches),
      clamp: this.cursorClamped,
    };
    const rollback = this.adapter.capture();
    const state = { prefixStage: null, intentCut: null };
    this._clearPrimeCache();
    this.busy = true;
    try {
      await fn(state);
      if (state.prefixStage) {
        this._core._commitPrefixStage(state.prefixStage);
      } else if (this._core !== old.core) {
        old.core.dispose();
      }
      this.actionPreview = null;
      if (state.intentCut) {
        this._invalidateIntents(state.intentCut.map, state.intentCut.frame, { keepBoundary: true });
      } else {
        this.resetIntents();
        this._ghosts?.clear();
      }
    } catch (error) {
      this._clearPrimeCache();
      if (this._core !== old.core) this._core.dispose();
      else if (state.prefixStage) this._core._rollbackPrefixStage(state.prefixStage);
      this._core = old.core;
      this._anchorMap = old.anchorMap;
      this.maps = old.maps;
      this.activeMapIndex = old.active;
      this.isTas = old.isTas;
      this._starts = old.starts;
      this._slots = old.slots;
      this._slotCaches = old.slotCaches;
      this.cursorClamped = old.clamp;
      this.adapter.restore(rollback);
      throw error;
    } finally { this.adapter.release(rollback); this.busy = false; }
  }

  async _applyData(data, options) {
    const normalized = this._validate(data, { trusted: !!options?.trusted });
    this._attachActionCache(normalized.maps, normalized.config, options?.actionCache);
    const index = normalized.activeMapIndex;
    const canDirectAnchor = Boolean(this.adapter?.supportsAnchoredMap)
      && canCompileMapsIndependently(normalized.config, normalized.maps);
    const wantDirectAnchor = Boolean(options?.anchorAtActive) && index > 0 && this._starts[index] === undefined && canDirectAnchor;
    const prefix = (options?.forceRebuild || wantDirectAnchor) ? null : this._computeCommonPrefix(normalized);
    await this._stage(async (stage) => {
      this.cursorClamped = null;
      this.isTas = normalized.tas === true;
      const target = normalized.maps[index].frame;
      const cursors = normalized.maps.map(m => m.frame);
      if (prefix) {
        const oldMaps = this.maps;
        const oldStarts = this._starts;
        const anchor = this._anchorMap ?? 0;
        stage.prefixStage = this._core._beginPrefixStage(prefix.abs);
        stage.intentCut = { map: prefix.map, frame: prefix.local };
        this.maps = normalized.maps;
        this.maps.forEach(m => { m.frame = 0; });
        this._starts = oldStarts.slice(0, prefix.map + 1);
        for (let i = 0; i < anchor; i++) {
          const src = oldMaps[i], dst = this.maps[i];
          if (!src || !dst) continue;
          dst.completed = src.completed;
          dst.endFrame = src.endFrame;
          dst.paddingFrames = src.paddingFrames;
          dst.winner = src.winner;
          if (dst._cachedWinner === undefined) dst._cachedWinner = src._cachedWinner;
          if (!dst._cachedActions && src._cachedActions) dst._cachedActions = src._cachedActions;
          for (const [f, mask] of src._syncMasks) dst._syncMasks.set(f, mask);
          Object.assign(dst.markers, copy(src.markers));
        }
        for (let i = anchor; i < prefix.map; i++) {
          const src = oldMaps[i], dst = this.maps[i];
          dst.completed = src.completed;
          dst.endFrame = src.endFrame;
          dst.paddingFrames = src.paddingFrames;
          dst.winner = src.winner;
          if (dst._cachedWinner === undefined) dst._cachedWinner = src._cachedWinner;
          dst.actions.push(...src.actions);
          for (const [f, mask] of src._syncMasks) dst._syncMasks.set(f, mask);
          Object.assign(dst.markers, copy(src.markers));
        }
        if (prefix.map < this.maps.length) {
          const src = oldMaps[prefix.map], dst = this.maps[prefix.map];
          dst.actions.push(...src.actions.slice(0, prefix.local));
          for (const [f, mask] of src._syncMasks) {
            if (f < prefix.local) dst._syncMasks.set(f, mask);
          }
          dst.completed = false;
          dst.endFrame = null;
          dst.winner = undefined;
          dst._cachedWinner = undefined;
          dst.paddingFrames = Math.max(dst.paddingFrames, Math.max(0, prefix.local - dst.inputs.length));
          dst.markers.deaths = src.markers.deaths.map(frame => frame !== null && frame <= prefix.local ? frame : null);
          if (src.markers.settlement !== null && src.markers.settlement <= prefix.local) {
            dst.markers.settlement = src.markers.settlement;
            dst.winner = src.winner;
            dst._cachedWinner = src.winner !== undefined ? src.winner : src._cachedWinner;
            if (src.markers.end !== null && (this.adapter.roundTail || src.markers.end < prefix.local)) {
              dst.markers.end = src.markers.end;
            }
          }
        }
        this._slots = new Map(normalized.slots.map(s => [s.name, s.project]));
        if (index < prefix.map || (index === prefix.map && target <= prefix.local)) {
          let actual = target;
          if (index < prefix.map && this.maps[index].endFrame !== null && target >= this.maps[index].endFrame) {
            actual = Math.max(0, this.maps[index].endFrame - 1);
            this.cursorClamped = { mapIndex: index, requested: target, actual };
          }
          const targetAbs = this._starts[index] + actual;
          await this._core.seekAsync(targetAbs, options);
          this._absolutePosition(targetAbs);
        } else {
          await this._core.seekAsync(prefix.abs, { signal: options?.signal });
          this._absolutePosition(prefix.abs);
          await this._compileTo(index, target, options);
        }
      } else {
        const shouldAnchor = options?.anchorAtActive !== false
          && (options?.anchorAtActive || (this._anchorMap ?? 0) > 0)
          && index > 0
          && canDirectAnchor;
        const anchorIndex = shouldAnchor ? index : 0;
        const initOpts = {
          ...this.options,
          ...(normalized.maps[anchorIndex]?.customMap ? { initialCustomMap: normalized.maps[anchorIndex].customMap } : {}),
          ...(anchorIndex > 0 ? { startMapIndex: anchorIndex } : {}),
        };
        this._core = new TasSession(this.adapter, normalized.config, this.identity, initOpts);
        this.maps = normalized.maps;
        this.maps.forEach(m => { m.frame = 0; });
        this._anchorMap = anchorIndex;
        this.activeMapIndex = anchorIndex;
        this._starts = [];
        this._starts[anchorIndex] = 0;
        this._slots = new Map(normalized.slots.map(s => [s.name, s.project]));
        await this._compileTo(index, target, options);
      }
      this.maps.forEach((m, i) => {
        if (i !== this.activeMapIndex) m.frame = Math.min(cursors[i] ?? 0, lastLocalFrame(m, this._recordedTail(i)));
      });
    });
    this.lastCompatibilityReport = options?.compatibilityReport ?? null;
  }

  async importProjectAsync(data, options) {
    return this._asyncEdit('import project', async () => {
      if (options?.allowSalvage) {
        const res = analyzeAndSalvageProject(data, {
          knownIdentity: this.identity,
          lang: options.lang || 'zh',
        });
        if (!res.ok) {
          const err = new Error(res.report.issues[0]?.title || 'Invalid TAS project');
          err.compatibilityReport = res.report;
          throw err;
        }
        let actionCache = options.actionCache;
        if (res.salvaged && actionCache?.maps?.some(Boolean)) {
          actionCache = null;
          const zh = (options.lang || 'zh') === 'zh';
          res.report.issues.push({
            cause: COMPAT_CAUSES.CORRUPT_DATA,
            severity: 'warn',
            source: zh ? '动作缓存 (actionCache)' : 'Action cache',
            title: zh ? '因兼容降级已弃用旧动作缓存' : 'Dropped stale action cache after compatibility salvage',
            detail: zh ? '工程在部分保留过程中已发生结构或控制器调整，旧缓存不再适用。' : 'Structure/controllers were adapted during salvage.',
            fallback: zh ? '已按保留内容重新演算' : 'Recomputed frames from salvaged data',
          });
          res.report.hasIssues = true;
        }
        await this._applyData(res.project, {
          ...options,
          actionCache,
          compatibilityReport: res.report,
        });
        return res.report;
      }
      if (MAP_VERSIONS.includes(data?.version)) return this._applyData(data, options);
      const legacy = this._core._validateProject(data);
      await this._stage(async () => {
        this.isTas = data?.tas === true;
        this._core = new TasSession(this.adapter, legacy.config, this.identity, this.options);
        this.maps = [map(0)]; this._anchorMap = 0; this.activeMapIndex = 0; this._starts = [0]; this._slots = new Map();
        let batchStart = performance.now();
        for (let i = 0; i < legacy.inputs.length; i++) {
          throwIfSeekCancelled(options?.signal);
          this.inputs.push(legacy.inputs[i]);
          this._advance(legacy.inputs[i], true);
          if (performance.now() - batchStart >= 12) {
            options?.onProgress?.(i + 1, legacy.inputs.length);
            throwIfSeekCancelled(options?.signal);
            await yieldToHost();
            throwIfSeekCancelled(options?.signal);
            batchStart = performance.now();
          }
        }
        await this._core.seekAsync(legacy.frame, options);
        this._absolutePosition(legacy.frame);
      });
      this.lastCompatibilityReport = null;
    });
  }

  /** Set or clear an embedded custom map on a specific map slot. Fully undoable via Ctrl+Z! */
  async setMapCustomMap(customMap, { index = this.activeMapIndex, clearInputs = true, ...options } = {}) {
    this._ready();
    if (!Number.isInteger(index) || index < 0 || index >= this.maps.length) {
      throw new Error('Map out of range');
    }
    let clean = null;
    if (customMap !== null && customMap !== undefined) {
      const checked = sanitizeEmbeddedCustomMap(customMap);
      if (!checked.ok) throw new Error(`Invalid custom map: ${checked.reason}`);
      clean = checked.map;
    }
    return this._asyncEdit(clean ? 'apply custom map' : 'clear custom map', async () => {
      const data = this._data(true, { internal: true });
      const target = data.maps[index];
      if (clean) target.customMap = copy(clean);
      else delete target.customMap;
      if (clearInputs) {
        target.inputs = [];
        target.frame = 0;
        target.completed = false;
        target.endFrame = null;
        target.paddingFrames = 0;
      } else {
        target.frame = 0;
        target.completed = false;
        target.endFrame = null;
        target.paddingFrames = 0;
      }
      for (let i = index + 1; i < data.maps.length; i++) {
        data.maps[i].completed = false;
        data.maps[i].endFrame = null;
      }
      data.activeMapIndex = index;
      data.tas = true;
      data.version = projectVersion(data);
      await this._applyData(data, { ...options, forceRebuild: index === 0 });
    });
  }

  async reconfigure(config, options) {
    return this._asyncEdit('change project seed/controllers', async () => {
      const actionCache = options?.actionCache ?? this.exportActionCache();
      const data = this._data(); data.config = copy(config);
      data.tas = true;
      data.version = projectVersion(data);
      const seekToStart = !!options?.seekToStart;
      data.maps.forEach((m, i) => {
        m.completed = false;
        m.endFrame = null;
        if (seekToStart && i === data.activeMapIndex) m.frame = 0;
        // Recompute from scratch, retaining the neutral prefix needed to
        // restore a physical cursor previously positioned in a transition.
        m.paddingFrames = seekToStart && i === data.activeMapIndex ? 0 : Math.max(0, m.frame - m.inputs.length);
      });
      await this._applyData(data, { ...options, actionCache, forceRebuild: true });
    });
  }

  async setMapSeed(seed, options) {
    if (!isTasSeed(seed)) throw new Error('Invalid map seed');
    const clearCustom = options?.clearCustomMap !== false && !!this.maps[this.activeMapIndex]?.customMap;
    const mapSeeds = [...(this.config.mapSeeds ?? [])];
    while (mapSeeds.length <= this.activeMapIndex) mapSeeds.push(null);
    mapSeeds[this.activeMapIndex] = seed;
    if (!clearCustom) return this.reconfigure({ ...this.config, mapSeeds }, options);
    return this._asyncEdit('change map seed', async () => {
      const actionCache = options?.actionCache ?? this.exportActionCache();
      const data = this._data();
      data.config = copy({ ...this.config, mapSeeds });
      delete data.maps[this.activeMapIndex].customMap;
      const seekToStart = !!options?.seekToStart;
      data.maps.forEach((m, i) => {
        m.completed = false;
        m.endFrame = null;
        if (seekToStart && i === data.activeMapIndex) m.frame = 0;
        m.paddingFrames = seekToStart && i === data.activeMapIndex ? 0 : Math.max(0, m.frame - m.inputs.length);
      });
      data.tas = true;
      data.version = projectVersion(data);
      await this._applyData(data, { ...options, actionCache, forceRebuild: true });
    });
  }

  /** Delete one map (or a map and every map after it). Undoable via Ctrl+Z. */
  async deleteMap(mapIndex = this.activeMapIndex, options = {}) {
    this._ready();
    if (!Number.isInteger(mapIndex) || mapIndex < 0 || mapIndex >= this.maps.length) {
      throw new Error('Map out of range');
    }
    const truncateFollowing = !!options.truncateFollowing;
    const removeCount = truncateFollowing ? (this.maps.length - mapIndex) : 1;
    if (this.maps.length - removeCount < 1) {
      throw new Error('Cannot delete the only map / 至少需要保留一张地图');
    }
    const label = truncateFollowing ? 'delete maps from here' : 'delete map';
    return this._asyncEdit(label, async () => {
      const actionCache = options?.actionCache ?? this.exportActionCache();
      const data = this._data();
      if (data.config?.ranked) data.config.ranked.tasEdited = true;
      const hadMapSeeds = Array.isArray(data.config.mapSeeds);
      const resolvedSeeds = hadMapSeeds ? data.maps.map((_, i) => mapSeed(data.config, i)) : null;
      const startControllers = data.maps.map((_, i) => this.controllersAt(0, i));
      const removedIds = data.maps.slice(mapIndex, mapIndex + removeCount).map(m => m.id);
      const deletingTrailing = mapIndex + removeCount === data.maps.length;
      data.maps.splice(mapIndex, removeCount);
      if (resolvedSeeds) {
        resolvedSeeds.splice(mapIndex, removeCount);
        if (resolvedSeeds.length && resolvedSeeds.every(isTasSeed)) {
          data.config.seed = resolvedSeeds[0];
          data.config.mapSeeds = resolvedSeeds;
        }
      }
      startControllers.splice(mapIndex, removeCount);
      if (startControllers.length) {
        const baseControllers = data.config.controllers;
        data.maps.forEach((item, idx) => {
          const origStart = startControllers[idx];
          const tracks = [0, 1].map(seat => {
            const raw = item.generators?.[seat] ?? [];
            const later = raw.filter(([at]) => at > 0).map(([at, ctrl]) => [at, ctrl]);
            const entries = origStart[seat] !== baseControllers[seat]
              ? [[0, origStart[seat]], ...later]
              : later;
            return entries.filter(([, ctrl], k) => ctrl !== (entries[k - 1]?.[1] ?? baseControllers[seat]));
          });
          if (tracks.some(track => track.length)) item.generators = tracks;
          else delete item.generators;
        });
      }
      if (this.activeMapIndex >= mapIndex + removeCount) {
        data.activeMapIndex = this.activeMapIndex - removeCount;
      } else if (this.activeMapIndex >= mapIndex) {
        data.activeMapIndex = Math.max(0, mapIndex - 1);
      } else {
        data.activeMapIndex = this.activeMapIndex;
      }
      if (deletingTrailing) {
        const tail = data.maps[data.maps.length - 1];
        const prevEnd = tail.endFrame;
        tail.completed = false;
        tail.endFrame = null;
        if (prevEnd !== null) {
          tail.frame = Math.min(tail.frame, Math.max(0, prevEnd - 1));
        }
        tail.paddingFrames = Math.max(0, tail.frame - tail.inputs.length);
      } else {
        for (let i = Math.max(0, mapIndex - 1); i < data.maps.length; i++) {
          const item = data.maps[i];
          const prevEnd = item.endFrame;
          item.completed = false;
          item.endFrame = null;
          if (i === data.maps.length - 1 && prevEnd !== null) {
            item.frame = Math.min(item.frame, Math.max(0, prevEnd - 1));
          }
          item.paddingFrames = Math.max(0, item.frame - item.inputs.length);
        }
      }
      data.tas = true;
      data.version = projectVersion(data);
      await this._applyData(data, { ...options, actionCache });
      if (this._ghosts) {
        for (const id of removedIds) this._ghosts.delete(id);
      }
      return { removedCount: removeCount, activeMapIndex: this.activeMapIndex };
    });
  }

  async newProject(config, options) {
    return this._asyncEdit('new project', async () => {
      const data = this._data();
      data.config = copy(config); data.maps = [map(0)]; data.activeMapIndex = 0;
      if (options?.isTas !== false) data.tas = true;
      else delete data.tas;
      if (options?.clearSlots) { data.slots = []; this._slotCaches.clear(); }
      data.version = projectVersion(data);
      await this._applyData(data, options);
    });
  }

  resetHistory() {
    this._ready();
    if (this._transaction) throw new Error('Finish editing before resetting history');
    this._undo.length = 0;
    this._redo.length = 0;
    this.historyTrimmed = 0;
  }

  saveSlot(name = 'quick') {
    if (typeof name !== 'string' || !name || name.length > 64) throw new Error('Invalid slot name');
    if (!this._slots.has(name) && this._slots.size >= 8) throw new Error('At most eight save slots');
    const cache = this.exportActionCache();
    return this._syncEdit('save slot', () => {
      this.isTas = true;
      this._slots.set(name, { ...this._data(false), slots: [] });
      if (cache) this._slotCaches.set(name, cache);
      else this._slotCaches.delete(name);
    });
  }
  hasSlot(name = 'quick') { return this._slots.has(name); }
  async loadSlot(name = 'quick', options) {
    const slot = this._slots.get(name);
    if (!slot) throw new Error('Empty save slot');
    return this._asyncEdit('load slot', async () => {
      const data = copy(slot); data.slots = this._data().slots;
      await this._applyData(data, { ...options, actionCache: options?.actionCache ?? this._slotCaches.get(name) });
    });
  }

  /** Snapshot the current state for the opposite history stack. Serializing a
   *  100k-frame tape costs ~10 ms, so the text form is produced lazily: the
   *  parsed object is all undo/redo ever needs, and only the memory budget
   *  accounting falls back to the string. */
  _historyEntry(label) {
    const data = this._data(true, { internal: true });
    return { label, data, cache: this._snapshotActionCache(), ghosts: this.exportGhosts(), bytes: -1, text: null };
  }

  /** Fast arithmetic size estimate used by endTransaction so normal edits never run JSON.stringify. */
  _approxEntryBytes(entry) {
    if (entry.bytes >= 0) return entry.bytes;
    if (entry.text) return entry.text.length * 2;
    let frames = 0;
    for (const m of entry.data?.maps ?? []) frames += m.inputs?.length ?? 0;
    let cacheBytes = 0;
    for (const c of entry.cache?.maps ?? []) cacheBytes += c?.actions?.byteLength ?? (c?.frames ? c.frames * 2 : 0);
    return 1024 + frames * 48 + cacheBytes;
  }

  /** Approximate retained size of a history entry in bytes (lazy-serializes `text` when explicitly queried). */
  _entryBytes(entry) {
    if (entry.bytes < 0) {
      entry.text ??= JSON.stringify(entry.data);
      entry.bytes = entry.text.length * 2;
    }
    return entry.bytes;
  }

  /** The snapshot of a history entry. Entries produced by this project carry
   *  `data`; anything deserialized from an older shape only has `text`. */
  _entryData(entry) {
    return entry.data ?? JSON.parse(entry.text);
  }

  async undo(options) {
    this._ready();
    if (this._transaction) throw new Error('Finish recording before undo');
    const entry = this._undo.at(-1);
    if (!entry) return false;
    const current = this._historyEntry(entry.label);
    await this._applyData(this._entryData(entry), { ...options, actionCache: entry.cache, trusted: true });
    this._restoreGhosts(entry.ghosts);
    this._undo.pop(); this._redo.push(current);
    return true;
  }

  async redo(options) {
    this._ready();
    if (this._transaction) throw new Error('Finish recording before redo');
    const entry = this._redo.at(-1);
    if (!entry) return false;
    const current = this._historyEntry(entry.label);
    await this._applyData(this._entryData(entry), { ...options, actionCache: entry.cache, trusted: true });
    this._restoreGhosts(entry.ghosts);
    this._redo.pop(); this._undo.push(current);
    return true;
  }

  dispose() { this._ready(); this._clearPrimeCache(); this.resetIntents(); this._ghosts?.clear(); this._core.dispose(); this._slots.clear(); this._slotCaches.clear(); this.disposed = true; }
}
