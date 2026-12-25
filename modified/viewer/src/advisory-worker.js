/** Dedicated Web Worker for heavy observer AI intents & action scoring (T0.5 / R2.1).
 *  Keeps the main UI thread at 60 FPS while running continuous round observation
 *  and neural-net + WDL evaluation off-thread on a separate CPU core.
 */
import { R21Instance, r21ActionToMask } from './r21.js?v=tas-release-20261225a';

const models = new Map(); // source -> { module, weights, search, matrix, label }
const modelLoads = new Map(); // source -> Promise
const modelAborts = new Map(); // source -> AbortController
const instances = new Map(); // source -> single reused R21Instance (halves RAM for 220MB+ models!)
let currentJobId = 0;
let watchState = null; // { sessionId, source, seed, meta, started }
let watchQueue = Promise.resolve();

async function ensureModelReady(source) {
  if (models.has(source)) return models.get(source);
  const pending = modelLoads.get(source);
  if (pending) await pending;
  return models.get(source) ?? null;
}

async function getOrCreateInstance(source, seat, seed, { searchOverride } = {}) {
  const model = await ensureModelReady(source);
  if (!model) return null;
  const desiredSearch = searchOverride !== undefined ? searchOverride : model.search;
  let inst = instances.get(source);
  if (!inst) {
    inst = new R21Instance(model.module, model.weights, {
      seat,
      rngSeed: ((seed >>> 0) ^ Math.imul((seat >>> 0) + 1, 2654435761)) >>> 0,
      argmax: true,
      label: model.label,
      heads: true,
      search: desiredSearch,
      matrix: !!model.matrix,
      deterministicClock: true,
    });
    instances.set(source, inst);
    // The reused WASM instance owns the decoded model. Release its transfer buffer.
    model.weights = null;
  } else {
    inst.setSeat(seat);
    inst.setSearch(desiredSearch);
  }
  return inst;
}

function makeCtx(meta, fData, seat) {
  const t = fData.tanks;
  const b = fData.bullets;
  const bullets = [];
  for (let i = 0; i < b.length; i += 2) bullets.push({ x: b[i], y: b[i + 1] });
  return {
    round: meta.round,
    frame: fData.frame,
    mazeW: meta.mazeW,
    mazeH: meta.mazeH,
    walls: meta.walls,
    tanks: [
      { x: t[0], y: t[1], rotation: t[2], alive: t[3] > 0.5 },
      { x: t[4], y: t[5], rotation: t[6], alive: t[7] > 0.5 },
    ],
    bullets,
    seat,
    frozen: fData.frozen,
  };
}

function evaluateCurrent(inst, ctx, source) {
  if (ctx.frozen || !ctx.tanks[ctx.seat].alive) return null;
  const action = inst.decide(ctx);
  const details = inst.lastDetails;
  const entry = { source, mask: r21ActionToMask(action) };
  if (details?.logits) entry.logits = details.logits;
  if (details?.eval) entry.eval = details.eval;
  if (details?.searchOverride) entry.searchOverride = true;
  return entry;
}

// Zero-delay MessageChannel yielder (avoids Chromium's 4ms nested setTimeout(0) clamp).
let _yieldChannel = null;
const _yieldQueue = [];
function yieldTurn() {
  if (typeof MessageChannel !== 'function') {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (!_yieldChannel) {
    _yieldChannel = new MessageChannel();
    _yieldChannel.port1.onmessage = () => {
      const fn = _yieldQueue.shift();
      if (fn) fn();
    };
  }
  return new Promise((resolve) => {
    _yieldQueue.push(resolve);
    _yieldChannel.port2.postMessage(0);
  });
}

function maxInIterable(iter, pred = null) {
  let max = -1;
  for (const v of iter) {
    if ((!pred || pred(v)) && v > max) max = v;
  }
  return max;
}

const SLICE_MS = 10;

async function runScan(job) {
  const { jobId, mapId, mapKey, seat, source, seed, round, mazeW, mazeH, walls, cursor, visibleStart, visibleEnd, frames, need } = job;
  const inst = await getOrCreateInstance(source, seat, seed);
  if (jobId !== currentJobId) return;
  if (!inst || !frames?.length || !need?.length) {
    if (jobId === currentJobId) self.postMessage({ type: 'done', jobId, mapId, mapKey, seat, source });
    return;
  }
  const meta = { round, mazeW, mazeH, walls };
  const needSet = new Set(need);
  const totalFrames = frames.length;

  const postItems = (items) => {
    if (!items.length || jobId !== currentJobId) return;
    self.postMessage({ type: 'results', jobId, mapId, mapKey, seat, source, items });
  };

  // Phase 1: Immediate cursor frame response (~30 ms) via fast observeOnly catch-up!
  if (Number.isInteger(cursor) && cursor >= 0 && cursor < totalFrames && needSet.has(cursor)) {
    inst.newRound(makeCtx(meta, frames[0], seat));
    let sliceStart = performance.now();
    for (let f = 1; f <= cursor; f++) {
      const prevAct = frames[f - 1].executedAction;
      inst.applied(prevAct >= 0 ? prevAct : 8);
      inst.observe(makeCtx(meta, frames[f], seat));
      if ((f & 63) === 0 && performance.now() - sliceStart >= SLICE_MS) {
        await yieldTurn();
        if (jobId !== currentJobId) return;
        sliceStart = performance.now();
      }
    }
    const entry = evaluateCurrent(inst, makeCtx(meta, frames[cursor], seat), source);
    needSet.delete(cursor);
    postItems([{ frame: cursor, entry }]);
    await yieldTurn();
    if (jobId !== currentJobId) return;
  }

  if (!needSet.size) {
    self.postMessage({ type: 'done', jobId, mapId, mapKey, seat, source });
    return;
  }

  // Phase 2: Prioritize visible rows if any need frames fall inside the viewport!
  const visStart = Math.max(0, visibleStart ?? 0);
  const visEnd = Math.min(totalFrames, visibleEnd ?? 0);
  const lastVis = visStart > 0 ? maxInIterable(needSet, (f) => f >= visStart && f < visEnd) : -1;
  if (lastVis >= 0) {
    inst.newRound(makeCtx(meta, frames[0], seat));
    let sliceStart = performance.now();
    let visBatch = [];
    for (let f = 0; f <= lastVis; f++) {
      if (jobId !== currentJobId) return;
      const ctx = makeCtx(meta, frames[f], seat);
      if (f > 0) {
        const prevAct = frames[f - 1].executedAction;
        inst.applied(prevAct >= 0 ? prevAct : 8);
        inst.observe(ctx);
      }
      if (f >= visStart && needSet.has(f)) {
        const entry = evaluateCurrent(inst, ctx, source);
        needSet.delete(f);
        visBatch.push({ frame: f, entry });
        if (visBatch.length >= 4 || performance.now() - sliceStart >= SLICE_MS) {
          postItems(visBatch);
          visBatch = [];
          await yieldTurn();
          if (jobId !== currentJobId) return;
          sliceStart = performance.now();
        }
      } else if ((f & 63) === 0 && performance.now() - sliceStart >= SLICE_MS) {
        await yieldTurn();
        if (jobId !== currentJobId) return;
        sliceStart = performance.now();
      }
    }
    if (visBatch.length) postItems(visBatch);
    if (jobId !== currentJobId) return;
  }

  if (!needSet.size) {
    self.postMessage({ type: 'done', jobId, mapId, mapKey, seat, source });
    return;
  }

  // Phase 3: Full continuous sequential pass over remaining frames of the map!
  const lastNeeded = maxInIterable(needSet);
  inst.newRound(makeCtx(meta, frames[0], seat));
  let batch = [];
  let sliceStart = performance.now();
  for (let f = 0; f <= lastNeeded; f++) {
    if (jobId !== currentJobId) return;
    const ctx = makeCtx(meta, frames[f], seat);
    if (f > 0) {
      const prevAct = frames[f - 1].executedAction;
      inst.applied(prevAct >= 0 ? prevAct : 8);
      inst.observe(ctx);
    }
    if (needSet.has(f)) {
      const entry = evaluateCurrent(inst, ctx, source);
      needSet.delete(f);
      batch.push({ frame: f, entry });
      if (batch.length >= 12 || !needSet.size || performance.now() - sliceStart >= SLICE_MS) {
        postItems(batch);
        batch = [];
        await yieldTurn();
        if (jobId !== currentJobId) return;
        sliceStart = performance.now();
      }
    } else if ((f & 63) === 0 && performance.now() - sliceStart >= SLICE_MS) {
      await yieldTurn();
      if (jobId !== currentJobId) return;
      sliceStart = performance.now();
    }
  }
  if (batch.length) postItems(batch);
  if (jobId === currentJobId) {
    self.postMessage({ type: 'done', jobId, mapId, mapKey, seat, source });
  }
}

self.onmessage = (event) => {
  const msg = event.data;
  if (!msg) return;
  if (msg.type === 'init') {
    models.set(msg.source, {
      module: msg.module,
      weights: msg.weights,
      search: msg.search ?? null,
      matrix: !!msg.matrix,
      label: msg.label ?? msg.source,
    });
    return;
  }
  if (msg.type === 'initUrl') {
    if (models.has(msg.source) || modelLoads.has(msg.source)) return;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    if (ctrl) modelAborts.set(msg.source, ctrl);
    const fetchOpts = ctrl ? { signal: ctrl.signal } : undefined;
    const load = (async () => {
      self.postMessage({ type: 'model_progress', source: msg.source, stage: 'download', loaded: 0, total: 0 });
      const [wasmRes, binRes] = await Promise.all([fetch(msg.wasmUrl, fetchOpts), fetch(msg.weightsUrl, fetchOpts)]);
      if (!wasmRes.ok || !binRes.ok) {
        throw new Error(`Worker failed to fetch ${msg.source} (wasm=${wasmRes.status}, weights=${binRes.status})`);
      }
      const totalHeader = Number(binRes.headers?.get?.('content-length') ?? 0);
      const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : 0;
      const readWeights = async () => {
        if (!binRes.body?.getReader) {
          const buf = await binRes.arrayBuffer();
          self.postMessage({ type: 'model_progress', source: msg.source, stage: 'download', loaded: buf.byteLength, total: total || buf.byteLength });
          return new Uint8Array(buf);
        }
        const reader = binRes.body.getReader();
        const chunks = [];
        let loaded = 0;
        let lastEmit = 0;
        if (total > 0) {
          self.postMessage({ type: 'model_progress', source: msg.source, stage: 'download', loaded: 0, total });
        }
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value?.byteLength) {
            chunks.push(value);
            loaded += value.byteLength;
            const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
            if (now - lastEmit >= 90) {
              lastEmit = now;
              self.postMessage({ type: 'model_progress', source: msg.source, stage: 'download', loaded, total });
            }
          }
        }
        const out = new Uint8Array(loaded);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.byteLength;
        }
        self.postMessage({ type: 'model_progress', source: msg.source, stage: 'download', loaded, total: total || loaded });
        return out;
      };
      const [wasmBuf, weights] = await Promise.all([wasmRes.arrayBuffer(), readWeights()]);
      if (modelLoads.get(msg.source) !== load) return;
      self.postMessage({ type: 'model_progress', source: msg.source, stage: 'compile', loaded: weights.byteLength, total: total || weights.byteLength });
      const module = await WebAssembly.compile(wasmBuf);
      if (modelLoads.get(msg.source) !== load) return;
      models.set(msg.source, {
        module,
        weights,
        search: msg.search ?? null,
        matrix: !!msg.matrix,
        label: msg.label ?? msg.source,
      });
      self.postMessage({ type: 'model_ready', source: msg.source });
    })().catch((error) => {
      if (modelLoads.get(msg.source) === load) modelLoads.delete(msg.source);
      if (error?.name !== 'AbortError') {
        self.postMessage({ type: 'model_error', source: msg.source, error: error?.message ?? String(error) });
      }
      throw error;
    }).finally(() => {
      if (modelAborts.get(msg.source) === ctrl) modelAborts.delete(msg.source);
    });
    // A scan may arrive later, after its replay input has been prepared.
    load.catch(() => {});
    modelLoads.set(msg.source, load);
    return;
  }
  if (msg.type === 'unload') {
    for (const source of msg.sources) {
      const ctrl = modelAborts.get(source);
      if (ctrl) {
        try { ctrl.abort(); } catch {}
        modelAborts.delete(source);
      }
      modelLoads.delete(source);
      models.delete(source);
      instances.delete(source);
    }
    return;
  }
  if (msg.type === 'cancel') {
    if (msg.jobId == null || msg.jobId >= currentJobId) currentJobId = (msg.jobId ?? currentJobId) + 1;
    return;
  }
  if (msg.type === 'watch_stop') {
    watchState = null;
    return;
  }
  if (msg.type === 'watch_reset') {
    watchState = {
      sessionId: msg.sessionId,
      source: msg.source,
      seed: msg.seed,
      meta: { round: msg.round, mazeW: msg.mazeW, mazeH: msg.mazeH, walls: msg.walls },
      started: false,
      lastAct: -1,
    };
    const initFrame = msg.frame;
    const sid = msg.sessionId;
    watchQueue = watchQueue.then(async () => {
      if (!watchState || watchState.sessionId !== sid) return;
      // Search disabled (searchOverride: null) for blazing-fast pure WDL neural-net evaluation!
      const inst = await getOrCreateInstance(watchState.source, 0, watchState.seed, { searchOverride: null });
      if (!watchState || watchState.sessionId !== sid) return;
      if (inst && initFrame) {
        const ctx = makeCtx(watchState.meta, initFrame, 0);
        inst.newRound(ctx);
        watchState.started = true;
        if (!ctx.frozen && ctx.tanks[0].alive) {
          inst.decide(ctx);
          const ev = inst.lastDetails?.eval ?? null;
          self.postMessage({ type: 'watch_eval', sessionId: sid, source: watchState.source, round: watchState.meta.round, eval: ev });
          return;
        }
      }
      // The viewer awaits a reply even if the initial scene is already over.
      self.postMessage({ type: 'watch_ack', sessionId: sid });
    }).catch((error) => {
      if (watchState?.sessionId === sid) {
        self.postMessage({ type: 'watch_error', sessionId: sid, error: error?.message ?? String(error) });
      }
    });
    return;
  }
  if (msg.type === 'watch_frames') {
    const sid = msg.sessionId;
    const frames = msg.frames;
    if (!watchState || watchState.sessionId !== sid || !frames?.length) {
      self.postMessage({ type: 'watch_ack', sessionId: sid });
      return;
    }
    watchQueue = watchQueue.then(async () => {
      if (!watchState || watchState.sessionId !== sid) return;
      const inst = await getOrCreateInstance(watchState.source, 0, watchState.seed, { searchOverride: null });
      if (!inst || !watchState || watchState.sessionId !== sid) return;
      let lastCtx = null;
      for (const fData of frames) {
        const ctx = makeCtx(watchState.meta, fData, 0);
        if (!watchState.started) {
          inst.newRound(ctx);
          watchState.started = true;
        } else {
          const prevAct = fData.executedAction;
          inst.applied(prevAct >= 0 ? prevAct : 8);
          inst.observe(ctx);
        }
        lastCtx = ctx;
      }
      let ev = null;
      if (lastCtx && !lastCtx.frozen && lastCtx.tanks[0].alive) {
        inst.decide(lastCtx);
        ev = inst.lastDetails?.eval ?? null;
      }
      self.postMessage({ type: 'watch_eval', sessionId: sid, source: watchState.source, round: watchState.meta.round, eval: ev });
    }).catch((error) => {
      if (watchState?.sessionId === sid) {
        self.postMessage({ type: 'watch_error', sessionId: sid, error: error?.message ?? String(error) });
      }
    });
    return;
  }
  if (msg.type === 'scan') {
    currentJobId = msg.jobId;
    runScan(msg).catch((error) => {
      if (msg.jobId === currentJobId) {
        self.postMessage({ type: 'error', jobId: msg.jobId, source: msg.source, error: error?.message ?? String(error) });
      }
    });
  }
};
