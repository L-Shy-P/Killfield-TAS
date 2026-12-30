/**
 * Multi-project background loader & progressive priority queue.
 *
 * Allows users to pre-compile and cache multiple TAS projects concurrently in
 * the background (triggered from Project Manager right-click or by switching
 * away from a loading screen), while handing off any already-compiled partial
 * action cache seamlessly when a project is opened in the foreground.
 */

/**
 * Build a map compilation order expanding outward from `centerIndex`, so the
 * user's last-viewed map and its immediate neighbors become ready first.
 * Example (count=6, center=3): [3, 4, 2, 5, 1, 0].
 */
export function buildProgressiveMapOrder(mapCount, centerIndex = 0) {
  const n = Math.max(0, mapCount | 0);
  if (n === 0) return [];
  const center = Math.max(0, Math.min(n - 1, Number.isInteger(centerIndex) ? centerIndex : 0));
  const order = [center];
  for (let delta = 1; order.length < n; delta++) {
    const right = center + delta;
    const left = center - delta;
    if (right < n) order.push(right);
    if (left >= 0) order.push(left);
  }
  return order;
}

/**
 * Merge two action-cache map arrays, preferring the longer/newer entry per map
 * when both share the same version.
 */
export function mergeActionCaches(baseCache, incomingCache, expectedVersion) {
  const valid = (c) => c && c.version === expectedVersion && Array.isArray(c.maps);
  const a = valid(baseCache) ? baseCache : null;
  const b = valid(incomingCache) ? incomingCache : null;
  if (!a && !b) return null;
  if (!a) return b;
  if (!b) return a;
  const len = Math.max(a.maps.length, b.maps.length);
  const maps = new Array(len);
  let any = false;
  for (let i = 0; i < len; i++) {
    const ma = a.maps[i] ?? null;
    const mb = b.maps[i] ?? null;
    if (mb && (!ma || (mb.frames ?? 0) > (ma.frames ?? 0))) {
      maps[i] = mb;
    } else if (mb && ma && (mb.frames ?? 0) === (ma.frames ?? 0)) {
      maps[i] = { ...ma, ...mb };
    } else {
      maps[i] = ma;
    }
    if (maps[i] && maps[i].frames > 0) any = true;
  }
  const sa = Array.isArray(a.summary?.maps) ? a.summary.maps : null;
  const sb = Array.isArray(b.summary?.maps) ? b.summary.maps : null;
  let summary = null;
  if (sa || sb) {
    const sLen = Math.max(len, sa?.length ?? 0, sb?.length ?? 0);
    const sMaps = new Array(sLen).fill(null);
    let anySummary = false;
    for (let i = 0; i < sLen; i++) {
      const merged = (sa?.[i] || sb?.[i]) ? { ...(sa?.[i] ?? {}), ...(sb?.[i] ?? {}) } : null;
      if (merged) {
        sMaps[i] = merged;
        anySummary = true;
      }
    }
    if (anySummary) summary = { maps: sMaps };
  }
  if (!any && !summary) return null;
  return { version: expectedVersion, maps, ...(summary ? { summary } : {}) };
}

const DONE_LINGER_MS = 4500;
const ERROR_LINGER_MS = 6000;

export class BackgroundProjectLoader {
  /**
   * @param {object} options
   * @param {(ctx: {
   *   id: string,
   *   title: string,
   *   signal: AbortSignal,
   *   resumeCache: object | null,
   *   setProgress: (patch: object) => void,
   *   setPartialCache: (cache: object | null) => void,
   * }) => Promise<object | null>} options.runner
   * @param {number} [options.doneLingerMs]
   * @param {number} [options.errorLingerMs]
   */
  constructor({ runner, doneLingerMs = DONE_LINGER_MS, errorLingerMs = ERROR_LINGER_MS } = {}) {
    if (typeof runner !== 'function') throw new Error('BackgroundProjectLoader requires a runner function');
    this._runner = runner;
    this._doneLingerMs = doneLingerMs;
    this._errorLingerMs = errorLingerMs;
    this._jobs = new Map();
    this._listeners = new Set();
    this._clearTimers = new Map();
  }

  onChange(listener) {
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  }

  _emit(job, removedId = null) {
    const snapshot = job ? this._snapshot(job) : null;
    for (const listener of this._listeners) {
      try { listener(snapshot, removedId); } catch (err) { console.warn('BackgroundProjectLoader listener error', err); }
    }
  }

  _snapshot(job) {
    return {
      id: job.id,
      title: job.title,
      status: job.status, // 'loading' | 'done' | 'error'
      phase: job.phase,   // 'reading' | 'models' | 'compiling' | 'saving' | 'done' | 'error'
      ratio: job.ratio,
      compiledFrames: job.compiledFrames,
      totalFrames: job.totalFrames,
      compiledMaps: job.compiledMaps,
      totalMaps: job.totalMaps,
      detail: job.detail,
      error: job.error,
      startedAt: job.startedAt,
      updatedAt: job.updatedAt,
    };
  }

  _clearTimer(id) {
    const timer = this._clearTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this._clearTimers.delete(id);
    }
  }

  _scheduleCleanup(id, job, delayMs) {
    this._clearTimer(id);
    if (delayMs <= 0) return;
    const timer = setTimeout(() => {
      this._clearTimers.delete(id);
      if (this._jobs.get(id) === job && job.status !== 'loading') {
        this._jobs.delete(id);
        this._emit(null, id);
      }
    }, delayMs);
    this._clearTimers.set(id, timer);
  }

  has(id) {
    return this._jobs.get(id)?.status === 'loading';
  }

  get(id) {
    const job = this._jobs.get(id);
    return job ? this._snapshot(job) : null;
  }

  list() {
    const out = [];
    for (const job of this._jobs.values()) out.push(this._snapshot(job));
    return out;
  }

  activeCount() {
    let count = 0;
    for (const job of this._jobs.values()) {
      if (job.status === 'loading') count++;
    }
    return count;
  }

  /**
   * Start background loading for `id`. If already loading, returns the existing
   * job snapshot without duplicating work.
   */
  start(id, { title = '', resumeCache = null } = {}) {
    if (!id) return null;
    const existing = this._jobs.get(id);
    if (existing && existing.status === 'loading') {
      if (title && !existing.title) existing.title = title;
      return this._snapshot(existing);
    }
    this._clearTimer(id);

    const controller = new AbortController();
    const now = Date.now();
    const job = {
      id,
      title,
      status: 'loading',
      phase: 'reading',
      ratio: 0,
      compiledFrames: 0,
      totalFrames: 0,
      compiledMaps: 0,
      totalMaps: 0,
      detail: '',
      error: '',
      startedAt: now,
      updatedAt: now,
      controller,
      partialCache: resumeCache ?? null,
      promise: null,
    };
    this._jobs.set(id, job);
    this._emit(job);

    let lastEmitAt = 0;
    const setProgress = (patch = {}, { force = false } = {}) => {
      if (this._jobs.get(id) !== job || job.status !== 'loading') return;
      if (patch.title !== undefined) job.title = patch.title;
      if (patch.phase !== undefined) job.phase = patch.phase;
      if (patch.ratio !== undefined && Number.isFinite(patch.ratio)) {
        job.ratio = Math.max(0, Math.min(1, patch.ratio));
      }
      if (patch.compiledFrames !== undefined) job.compiledFrames = patch.compiledFrames;
      if (patch.totalFrames !== undefined) job.totalFrames = patch.totalFrames;
      if (patch.compiledMaps !== undefined) job.compiledMaps = patch.compiledMaps;
      if (patch.totalMaps !== undefined) job.totalMaps = patch.totalMaps;
      if (patch.detail !== undefined) job.detail = patch.detail;
      job.updatedAt = Date.now();
      const ts = typeof performance !== 'undefined' ? performance.now() : job.updatedAt;
      if (force || ts - lastEmitAt >= 90) {
        lastEmitAt = ts;
        this._emit(job);
      }
    };

    const setPartialCache = (cache) => {
      if (this._jobs.get(id) !== job) return;
      if (cache) job.partialCache = cache;
    };

    job.promise = Promise.resolve().then(() => this._runner({
      id,
      title: job.title,
      signal: controller.signal,
      resumeCache: job.partialCache,
      setProgress,
      setPartialCache,
    })).then((finalCache) => {
      if (this._jobs.get(id) !== job) return;
      if (finalCache) job.partialCache = finalCache;
      if (controller.signal.aborted) {
        this._jobs.delete(id);
        this._emit(null, id);
        return;
      }
      job.status = 'done';
      job.phase = 'done';
      job.ratio = 1;
      if (job.totalFrames > 0) job.compiledFrames = job.totalFrames;
      if (job.totalMaps > 0) job.compiledMaps = job.totalMaps;
      job.updatedAt = Date.now();
      this._emit(job);
      this._scheduleCleanup(id, job, this._doneLingerMs);
    }).catch((err) => {
      if (this._jobs.get(id) !== job) return;
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        this._jobs.delete(id);
        this._emit(null, id);
        return;
      }
      job.status = 'error';
      job.phase = 'error';
      job.error = err?.message ?? String(err);
      job.updatedAt = Date.now();
      this._emit(job);
      this._scheduleCleanup(id, job, this._errorLingerMs);
    });

    return this._snapshot(job);
  }

  /**
   * Hand over any action cache compiled so far (for foreground takeover) and
   * abort the background job cleanly so both never race on the same project.
   */
  takePartialCache(id) {
    const job = this._jobs.get(id);
    if (!job) return null;
    const cache = job.partialCache ?? null;
    this.cancel(id);
    return cache;
  }

  cancel(id) {
    const job = this._jobs.get(id);
    if (!job) return false;
    this._clearTimer(id);
    this._jobs.delete(id);
    if (job.status === 'loading') {
      try { job.controller.abort(Object.assign(new Error('Background load cancelled'), { name: 'AbortError' })); } catch {}
    }
    this._emit(null, id);
    return true;
  }

  cancelAll() {
    for (const id of [...this._jobs.keys()]) this.cancel(id);
  }
}
