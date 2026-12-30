import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  TasProject, ACTION_CACHE_VERSION, mapSeed, canCompileMapsIndependently,
} from '../src/tas-project.js';
import {
  BackgroundProjectLoader, buildProgressiveMapOrder, mergeActionCaches,
} from '../src/tas-bg-loader.js';

const wasmBytes = await readFile(new URL('../kf_engine.wasm', import.meta.url));
const engineHash = createHash('sha256').update(wasmBytes).digest('hex');
const identity = { engine: engineHash, hybrid: 'test-hybrid' };

async function makeSeededHarness(config) {
  const e = (await WebAssembly.instantiate(wasmBytes)).instance.exports;
  let handle = null;
  let anchorMap = 0;
  let curRound = 1;
  let curConfig = config;
  let stepCalls = 0;
  const live = new Set();
  const read = () => new Float32Array(e.memory.buffer, e.kf_render_ptr(handle), e.kf_render_len(handle));

  const adapter = {
    supportsAnchoredMap: true,
    reset(cfg, opts = {}) {
      if (handle !== null) e.kf_free(handle);
      curConfig = cfg;
      anchorMap = Number.isInteger(opts?.startMapIndex) && opts.startMapIndex > 0 ? opts.startMapIndex : 0;
      const mask = cfg.controllers.reduce((b, c, s) => b | (c === 'laika' ? (1 << s) : 0), 0);
      handle = e.kf_new(mapSeed(cfg, anchorMap), mask);
      curRound = read()[9];
    },
    capture() {
      const snap = { engine: e.kf_snapshot(handle), anchorMap, curRound, curConfig };
      live.add(snap);
      return snap;
    },
    restore(snap) {
      assert.ok(live.has(snap));
      assert.equal(e.kf_restore(handle, snap.engine), 1);
      anchorMap = snap.anchorMap;
      curRound = snap.curRound;
      curConfig = snap.curConfig;
    },
    release(snap) {
      assert.ok(live.delete(snap));
      e.kf_snapshot_free(snap.engine);
    },
    step(inputs) {
      stepCalls++;
      curConfig.controllers.forEach((ctrl, seat) => {
        if (ctrl !== 'manual') return;
        const m = inputs[seat] & 31;
        e.kf_set_input(handle, seat, m & 1 ? 1 : 0, m & 2 ? 1 : 0, m & 4 ? 1 : 0, m & 8 ? 1 : 0, m & 16 ? 1 : 0, 0);
      });
      const nextSeed = curConfig.mapSeeds ? mapSeed(curConfig, anchorMap + curRound) : null;
      const flags = nextSeed !== null ? e.kf_tas_step(handle, nextSeed) : e.kf_step(handle);
      curRound = read()[9];
      return flags;
    },
    roundEnded: () => read()[14] > 0.5,
    roundTail: () => e.kf_tas_round_tail(handle),
    roundWinner: () => {
      const w = read()[15];
      return (w === 0 || w === 1 || w === 2) ? w : null;
    },
    deadSeats: () => {
      const r = read(), base = 138 + r[5] * 4;
      return [0, 1].filter((s) => r[base + s * 6 + 3] < 0.5);
    },
    frameActions: () => e.kf_tas_actions(handle),
  };

  const project = new TasProject(adapter, config, identity, { checkpointInterval: 20, maxCheckpoints: 10 });
  return {
    project,
    readPose() {
      const r = read(), base = 138 + r[5] * 4;
      return [r[0], r[1], r[5], r[base], r[base + 1], r[base + 2], r[base + 6], r[base + 7], r[base + 8]];
    },
    stepCalls: () => stepCalls,
    resetStepCalls: () => { stepCalls = 0; },
    close() {
      project.dispose();
      assert.equal(live.size, 0, 'all snapshots must be freed');
      if (handle !== null) e.kf_free(handle);
    },
  };
}

test('buildProgressiveMapOrder expands outward from user last map and mergeActionCaches keeps best entries', () => {
  assert.deepEqual(buildProgressiveMapOrder(6, 3), [3, 4, 2, 5, 1, 0]);
  assert.deepEqual(buildProgressiveMapOrder(5, 0), [0, 1, 2, 3, 4]);
  assert.deepEqual(buildProgressiveMapOrder(5, 4), [4, 3, 2, 1, 0]);
  assert.deepEqual(buildProgressiveMapOrder(0, 0), []);

  const c1 = { version: ACTION_CACHE_VERSION, maps: [{ key: 'k0', frames: 50, data: 'AA==' }, null] };
  const c2 = { version: ACTION_CACHE_VERSION, maps: [{ key: 'k0', frames: 20, data: 'BB==' }, { key: 'k1', frames: 90, data: 'CC==' }] };
  const merged = mergeActionCaches(c1, c2, ACTION_CACHE_VERSION);
  assert.equal(merged.maps[0].frames, 50, 'keeps longer entry for map 0');
  assert.equal(merged.maps[1].frames, 90, 'merges newly compiled map 1');
  assert.equal(mergeActionCaches({ version: 2, maps: [{ frames: 99 }] }, null, ACTION_CACHE_VERSION), null);
});

test('canCompileMapsIndependently guards chained-RNG, ranked replays, and Infinity controllers', () => {
  assert.equal(canCompileMapsIndependently({ seed: 1, mapSeeds: [], controllers: ['manual', 't05'] }), true);
  assert.equal(canCompileMapsIndependently({ seed: 1, controllers: ['manual', 't05'] }), false);
  assert.equal(canCompileMapsIndependently({ seed: 1, mapSeeds: [], controllers: ['manual', 'hybrid'], ranked: { opponent: 'hybrid' } }), false);
  assert.equal(canCompileMapsIndependently({ seed: 1, mapSeeds: [], controllers: ['manual', 'infinity'] }), false);
  assert.equal(canCompileMapsIndependently(
    { seed: 1, mapSeeds: [], controllers: ['manual', 't05'] },
    [{ generators: [[], [[10, 'infinity_g1']]] }],
  ), false);
});

test('BackgroundProjectLoader runs multiple projects concurrently, cancels independently, and hands off partial cache', async () => {
  const resolvers = new Map();
  const events = [];
  const loader = new BackgroundProjectLoader({
    doneLingerMs: 0,
    errorLingerMs: 0,
    runner: ({ id, signal, setProgress, setPartialCache }) => new Promise((resolve, reject) => {
      setProgress({ phase: 'compiling', ratio: 0.25, compiledMaps: 1, totalMaps: 4, compiledFrames: 100, totalFrames: 400 }, { force: true });
      const partial = { version: ACTION_CACHE_VERSION, maps: [{ key: id, frames: 100, data: 'AA==' }] };
      setPartialCache(partial);
      signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
      resolvers.set(id, () => resolve({ version: ACTION_CACHE_VERSION, maps: [{ key: id, frames: 400, data: 'BB==' }] }));
    }),
  });
  loader.onChange((job, removedId) => events.push({ id: job?.id ?? removedId, status: job?.status ?? 'removed' }));

  loader.start('proj-a', { title: 'A' });
  loader.start('proj-b', { title: 'B' });
  loader.start('proj-c', { title: 'C' });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(loader.activeCount(), 3, 'all 3 projects run concurrently');
  assert.equal(loader.get('proj-a').compiledMaps, 1);

  // Take over proj-a into foreground -> receives partial cache & stops background job without affecting B or C.
  const handedOff = loader.takePartialCache('proj-a');
  assert.equal(handedOff.maps[0].key, 'proj-a');
  assert.equal(handedOff.maps[0].frames, 100);
  assert.equal(loader.has('proj-a'), false);
  assert.equal(loader.activeCount(), 2);

  // Cancel proj-b -> proj-c keeps running and finishes cleanly.
  assert.equal(loader.cancel('proj-b'), true);
  assert.equal(loader.activeCount(), 1);
  resolvers.get('proj-c')();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(loader.get('proj-c').status, 'done');
  assert.equal(loader.get('proj-c').ratio, 1);
  assert.ok(events.some((e) => e.id === 'proj-c' && e.status === 'done'));
});

test('TasProject anchorAtActive opens deep map bit-exactly without compiling earlier maps, supports jumping, undo/redo, and hydration', async () => {
  const cfg = { seed: 424242, mapSeeds: [null, 111111, 222222, 333333], controllers: ['laika', 'laika'] };
  const ref = await makeSeededHarness(cfg);
  const anchored = await makeSeededHarness(cfg);
  try {
    // 1. Build a real 4-map project sequentially by stepping until map index 3, frame 12.
    let guard = 0;
    while (ref.project.maps.length < 4 && guard++ < 5000) {
      ref.project.step([0, 0]);
    }
    assert.equal(ref.project.maps.length, 4, 'reached 4th map');
    for (let f = 0; f < 25; f++) ref.project.step([0, 0]);
    // Move cursor to Map 2 (index 2), frame 14 as user's saved last position.
    await ref.project.selectMap(2);
    await ref.project.seekAsync(14);
    const refMap2Pose = ref.readPose();
    const refGlobalFrame = ref.project.globalTimeline().frame;
    const saved = ref.project.exportProject();
    assert.equal(saved.activeMapIndex, 2);
    assert.equal(saved.maps[2].frame, 14);
    assert.equal(saved.maps.length, 4);

    // 2. Open with anchorAtActive: true (NO actionCache!) -> compiles ONLY 14 frames of Map 2, NOT Maps 0..1!
    anchored.resetStepCalls();
    await anchored.project.importProjectAsync(saved, { anchorAtActive: true });
    assert.equal(anchored.project._anchorMap, 2);
    assert.equal(anchored.project.activeMapIndex, 2);
    assert.equal(anchored.project.frame, 14);
    assert.equal(anchored.stepCalls(), 14, 'only simulated the 14 frames up to cursor on Map 2');
    assert.deepEqual(anchored.readPose(), refMap2Pose, 'anchored Map 2 physics pose is bit-exact with full linear run');
    assert.equal(anchored.project.globalTimeline().frame, refGlobalFrame, 'globalTimeline().frame accounts for earlier maps');

    // Maps 0, 1, 3 are unloaded (greyed out), while full 4-map structure exports losslessly.
    assert.equal(anchored.project.isMapCompiled(0), false);
    assert.equal(anchored.project.isMapCompiled(1), false);
    assert.equal(anchored.project.isMapCompiled(3), false);
    assert.equal(anchored.project.prefixScores(2).ready, false);
    const earlyExport = anchored.project.exportProject();
    assert.equal(earlyExport.maps.length, 4);
    assert.equal(earlyExport.maps[0].inputs.length, saved.maps[0].inputs.length);
    assert.equal(earlyExport.maps[3].inputs.length, saved.maps[3].inputs.length);

    // 3. Edit + undo + redo while anchored stays on Map 2 without compiling Maps 0..1.
    anchored.resetStepCalls();
    anchored.project.step([1 | 32, 0]);
    assert.equal(anchored.project.frame, 15);
    await anchored.project.undo();
    assert.equal(anchored.project.activeMapIndex, 2);
    assert.equal(anchored.project.frame, 14);
    assert.deepEqual(anchored.readPose(), refMap2Pose, 'undo restores exact pose while staying anchored');
    assert.ok(anchored.stepCalls() <= 20, 'undo stayed incremental without compiling Maps 0..1');

    // 4. Hydrate Map 0 & Map 1 via attachMapCacheResult -> prefixScores becomes ready and stale keys are rejected!
    const key0 = anchored.project.mapCacheKey(0);
    const key1 = anchored.project.mapCacheKey(1);
    const fakeLen0 = saved.maps[0].endFrame ?? saved.maps[0].inputs.length;
    const fakeLen1 = saved.maps[1].endFrame ?? saved.maps[1].inputs.length;
    assert.equal(anchored.project.attachMapCacheResult(0, 'wrong-key', { actions: new Uint16Array(fakeLen0), winner: 0 }), false);
    assert.equal(anchored.project.attachMapCacheResult(0, key0, { actions: new Uint16Array(fakeLen0), completed: true, endFrame: fakeLen0, winner: 0 }), true);
    assert.equal(anchored.project.attachMapCacheResult(1, key1, { actions: new Uint16Array(fakeLen1), completed: true, endFrame: fakeLen1, winner: 1 }), true);
    assert.equal(anchored.project.isMapCompiled(0), true);
    assert.equal(anchored.project.isMapCompiled(1), true);
    assert.deepEqual(anchored.project.prefixScores(2), { ready: true, provisional: false, fromEngine: false, scores: [1, 1] });

    // 5. Jump backward to unloaded/anchored Map 0 and forward to unloaded Map 3 directly!
    await anchored.project.selectMap(3);
    assert.equal(anchored.project._anchorMap, 3);
    assert.equal(anchored.project.activeMapIndex, 3);
    // Map 2's compiled actions were promoted into _cachedActions before re-anchoring!
    assert.ok(anchored.project.mapCompiledFrames(2) >= 14, 'Map 2 cached frames preserved across re-anchor');

    await anchored.project.selectMap(0);
    assert.equal(anchored.project._anchorMap, 0);
    assert.equal(anchored.project.activeMapIndex, 0);
  } finally {
    ref.close();
    anchored.close();
  }
});

test('cached map winners & scores load immediately on deep-map open and are overridden by live simulation', async () => {
  const cfg = { seed: 42, controllers: ['laika', 'laika'], mapSeeds: [42, 1337, 9999] };
  const ref = await makeSeededHarness(cfg);
  const anchored = await makeSeededHarness(cfg);
  try {
    // Advance across 3 maps so we have a valid multi-map project with real winners.
    for (let m = 0; m < 2; m++) {
      let guard = 0;
      while (ref.project.activeMapIndex === m && guard++ < 2500) {
        ref.project.step([0, 0]);
      }
      assert.equal(ref.project.activeMapIndex, m + 1);
    }
    for (let i = 0; i < 6; i++) ref.project.step([1, 0]);
    const saved = ref.project.exportProject();
    const exportedCache = ref.project.exportActionCache();
    assert.ok(exportedCache?.summary?.maps?.length === 3, 'exportActionCache includes per-map summary metadata');

    // Deliberately tamper cached winners on Maps 0 and 1 to simulate stale/wrong cache!
    const tamperedCache = structuredClone(exportedCache);
    tamperedCache.maps[0].winner = 0;
    tamperedCache.maps[1].winner = 0;
    tamperedCache.summary.maps[0].winner = 0;
    tamperedCache.summary.maps[1].winner = 0;

    // 1. Anchored open to Map 2 immediately shows cached provisional score [2, 0] (not "- vs -")!
    await anchored.project.importProjectAsync(saved, { anchorAtActive: true, actionCache: tamperedCache });
    assert.equal(anchored.project._anchorMap, 2);
    assert.deepEqual(anchored.project.prefixScores(2), { ready: true, provisional: true, fromEngine: false, scores: [2, 0] });
    assert.equal(anchored.project.effectiveWinner(0), 0);
    assert.equal(anchored.project.maps[0].winner, undefined, 'live winner remains undefined until simulated');

    // 2. Live simulation results (attachMapCacheResult) unconditionally override wrong cached winners!
    const key0 = anchored.project.mapCacheKey(0);
    const key1 = anchored.project.mapCacheKey(1);
    const len0 = saved.maps[0].endFrame ?? saved.maps[0].inputs.length;
    const len1 = saved.maps[1].endFrame ?? saved.maps[1].inputs.length;
    assert.equal(anchored.project.attachMapCacheResult(0, key0, { actions: new Uint16Array(len0), completed: true, endFrame: len0, winner: 1 }), true);
    assert.equal(anchored.project.effectiveWinner(0), 1, 'live winner overrides stale cached winner on Map 0');
    assert.deepEqual(anchored.project.prefixScores(2), { ready: true, provisional: true, fromEngine: false, scores: [1, 1] });

    assert.equal(anchored.project.attachMapCacheResult(1, key1, { actions: new Uint16Array(len1), completed: true, endFrame: len1, winner: 1 }), true);
    assert.deepEqual(anchored.project.prefixScores(2), { ready: true, provisional: false, fromEngine: false, scores: [0, 2] });
  } finally {
    ref.close();
    anchored.close();
  }
});

test('forward interactive replayStep populates rolling rewind cache for O(1) upward scroll without snapshot leaks', async () => {
  const h = await makeSeededHarness({ seed: 777, controllers: ['manual', 'manual'], mapSeeds: [777] });
  try {
    for (let i = 0; i < 40; i++) h.project.step([i & 1 ? 1 : 0, 0]);
    await h.project.seekAsync(10);
    // Scroll forward 12 frames via replayStep (10 -> 22)
    for (let i = 0; i < 12; i++) h.project.replayStep({ roundOnly: true });
    assert.equal(h.project.frame, 22);

    // Immediately reverse direction and scroll back 12 frames (22 -> 10): MUST use 0 step() replays!
    const stepsBeforeBack = h.stepCalls();
    for (let i = 0; i < 12; i++) assert.equal(h.project.stepBack({ roundOnly: true }), true);
    assert.equal(h.project.frame, 10);
    assert.equal(h.stepCalls(), stepsBeforeBack, 'reversing direction after forward scroll runs 0 replays');

    // Re-forward 1 frame then back 1 frame: still 0 replays on stepBack!
    h.project.replayStep({ roundOnly: true });
    const stepsAfterOneFwd = h.stepCalls();
    assert.equal(h.project.stepBack({ roundOnly: true }), true);
    assert.equal(h.stepCalls(), stepsAfterOneFwd, 'ping-pong scroll hits O(1) rewind cache');
  } finally {
    h.close();
  }
});

test('scrollMapStrip never spins forever on integer scrollLeft and yields immediately on manual drag', async () => {
  const { TasUI } = await import('../src/tas-ui.js');
  const ui = Object.create(TasUI.prototype);
  ui.active = true;
  ui.dialogOpen = false;
  let intScrollLeft = 0;
  const strip = {
    scrollWidth: 3000,
    clientWidth: 400,
    get scrollLeft() { return intScrollLeft; },
    set scrollLeft(v) { intScrollLeft = Math.max(0, Math.min(2600, Math.trunc(v))); },
  };
  ui.$ = (id) => (id === 'tas-map-picker' ? strip : null);

  const origRaf = globalThis.requestAnimationFrame;
  const origCancel = globalThis.cancelAnimationFrame;
  let rafId = 0;
  const rafQueue = new Map();
  globalThis.requestAnimationFrame = (cb) => { const id = ++rafId; rafQueue.set(id, cb); return id; };
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id); };

  try {
    // 1. Wheel right -> integer-truncated scrollLeft must converge and stop cleanly (not loop forever!).
    let prevented = false;
    ui.scrollMapStrip({ ctrlKey: false, deltaX: 0, deltaY: 100, deltaMode: 0, preventDefault() { prevented = true; } }, true);
    assert.equal(prevented, true);
    let ticks = 0;
    while (rafQueue.size && ticks < 200) {
      const [id, cb] = rafQueue.entries().next().value;
      rafQueue.delete(id);
      cb();
      ticks++;
    }
    assert.ok(ticks < 100, `Expected convergence < 100 frames, got ${ticks}`);
    assert.equal(rafQueue.size, 0, 'rAF loop must stop cleanly instead of spinning forever');
    assert.equal(strip.scrollLeft, 115, 'converged to exact target scrollLeft');

    // 2. Start another wheel scroll, then simulate user dragging scrollbar thumb to 1200 -> must NOT rebound!
    ui.scrollMapStrip({ ctrlKey: false, deltaX: 0, deltaY: 120, deltaMode: 0, preventDefault() {} }, true);
    assert.equal(rafQueue.size, 1);
    // Run 1 frame then user drags thumb far right to 1200:
    {
      const [id, cb] = rafQueue.entries().next().value;
      rafQueue.delete(id);
      cb();
    }
    strip.scrollLeft = 1200;
    if (rafQueue.size) {
      const [id, cb] = rafQueue.entries().next().value;
      rafQueue.delete(id);
      cb();
    }
    assert.equal(strip.scrollLeft, 1200, 'manual scrollbar drag must never rebound to old wheel target');
    assert.equal(rafQueue.size, 0, 'wheel rAF cancelled immediately after detecting manual drag');
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
  }
});
