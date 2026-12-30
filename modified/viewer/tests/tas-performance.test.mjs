import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { BUILTIN_LAZY_FINGERPRINTS, policyFingerprints } from '../src/controllers.js';
import { HybridPolicy } from '../src/hybrid.js';
import { HybridPolicy as PrismHybridPolicy } from '../src/prism-hybrid.js';
import { HybridPolicy as OriginalHybridPolicy } from '../src/vendor/fable-hybrid.js';
import { R21Controller, R21Instance, r21ActionToMask, r21MaskToAction } from '../src/r21.js';
import { StatefulControllers } from '../src/stateful-controllers.js';
import {
  TasProject, ACTION_CACHE_VERSION, mapSeed,
  countNonEmptyActionCacheMaps, isUsableActionCache, shouldBackfillActionCache,
} from '../src/tas-project.js';
import { TAS_OVERRIDE_BIT } from '../src/tas.js';
import { DraftRepository } from '../src/tas-drafts.js';
import { ProjectLibrary } from '../src/tas-project-library.js';
import { encodeIntentTrack, decodeIntentTrack } from '../src/tas-intent-cache.js';
import { TasUI } from '../src/tas-ui.js';

const [t05WasmBytes, t05WeightsBuf, engineBytes] = await Promise.all([
  readFile(new URL('../assets/t05/kfbot.wasm', import.meta.url)),
  readFile(new URL('../assets/t05/kfnet.bin', import.meta.url)),
  readFile(new URL('../kf_engine.wasm', import.meta.url)),
]);
const t05Module = await WebAssembly.compile(t05WasmBytes);
const t05Weights = new Uint8Array(t05WeightsBuf.buffer, t05WeightsBuf.byteOffset, t05WeightsBuf.byteLength);
const engineModule = await WebAssembly.compile(engineBytes);
const T05_SEARCH = { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 };

async function makeT05Harness(config, identity, extraOptions = {}) {
  const engine = (await WebAssembly.instantiate(engineModule, {})).exports;
  let game = null;
  let cfg = config;
  let currentRound = 1;
  let liveDecides = 0;
  let observeReplays = 0;
  const owned = new Set();
  const readBuf = () => new Float32Array(engine.memory.buffer, engine.kf_render_ptr(game), engine.kf_render_len(game));
  const createT05 = (rb, ctx) => new R21Controller(t05Module, t05Weights, rb, {
    seat: ctx.seat ?? 0, seed: ctx.seed ?? 0, argmax: true, label: 'T0.5', heads: false, search: T05_SEARCH, deterministicClock: true,
  });
  const stateful = new StatefulControllers(() => ({ create: createT05 }), readBuf, () => ({ seed: mapSeed(cfg, 0) }));
  const adapter = {
    roundEnded: () => readBuf()[14] > 0.5,
    roundTail: () => engine.kf_tas_round_tail(game),
    readRender: () => readBuf(),
    frameActions: () => engine.kf_tas_actions(game),
    frameSyncMask: () => stateful.lastSyncMask(),
    reset(nextCfg) {
      if (game !== null) engine.kf_free(game);
      cfg = nextCfg;
      game = engine.kf_new(mapSeed(cfg, 0), 0);
      stateful.reset(cfg.controllers);
      currentRound = readBuf()[9];
    },
    capture() {
      const snap = { engine: engine.kf_snapshot(game), bots: stateful.capture(), round: currentRound, cfg };
      owned.add(snap);
      return snap;
    },
    restore(snap) {
      assert.ok(owned.has(snap));
      assert.equal(engine.kf_restore(game, snap.engine), 1);
      stateful.restore(snap.bots);
      currentRound = snap.round;
      cfg = snap.cfg;
    },
    release(snap) {
      assert.ok(owned.delete(snap));
      engine.kf_snapshot_free(snap.engine);
      stateful.release(snap.bots);
    },
    step(inputs, options) {
      const m0 = inputs[0] & 31;
      engine.kf_set_input(game, 0, m0 & 1 ? 1 : 0, m0 & 2 ? 1 : 0, m0 & 4 ? 1 : 0, m0 & 8 ? 1 : 0, m0 & 16 ? 1 : 0, 0);
      const overridden1 = !!(inputs[1] & TAS_OVERRIDE_BIT);
      const rec = options?.recordedActions;
      const mask1 = overridden1 ? (inputs[1] & 31) : (rec != null ? ((rec >>> 8) & 255) : 255);
      const syncTransition = (!overridden1 && rec != null)
        ? ((rec & (1 << 17)) ? 1 : ((rec & (1 << 19)) ? 2 : 0))
        : 0;
      if (mask1 !== 255 && stateful.observeOnly(1, 't05', syncTransition)) {
        const a1 = r21MaskToAction(mask1);
        engine.kf_set_hybrid_action(game, 1, a1);
        stateful.applied(1, a1);
        observeReplays++;
      } else {
        const alive = readBuf()[14] <= 0.5;
        const a1 = stateful.act(1, 't05', null, null, null);
        engine.kf_set_hybrid_action(game, 1, a1);
        stateful.applied(1, a1);
        if (alive) liveDecides++;
      }
      const nextSeed = cfg.mapSeeds ? mapSeed(cfg, currentRound) : null;
      const flags = overridden1
        ? engine.kf_tas_override_step(game, nextSeed ?? 0, Number(nextSeed !== null), 0, inputs[1])
        : (nextSeed === null ? engine.kf_step(game) : engine.kf_tas_step(game, nextSeed));
      const packed = engine.kf_tas_actions(game);
      if (((packed >> 8) & 255) !== 255) stateful.applied(1, r21MaskToAction((packed >> 8) & 255));
      currentRound = readBuf()[9];
      return flags;
    },
  };
  const project = new TasProject(adapter, config, identity, { checkpointInterval: 10, maxCheckpoints: 16, ...extraOptions });
  return {
    project,
    readBuf: () => Array.from(readBuf()),
    stats: () => ({ liveDecides, observeReplays, owned: owned.size }),
    resetStats: () => { liveDecides = 0; observeReplays = 0; },
    desyncs: () => stateful.slots[1]?.instance?.instance?.wasm?.kf_desyncs?.() ?? 0,
    close() {
      project.dispose();
      assert.equal(owned.size, 0, 'all engine snapshots must be released cleanly');
      stateful.reset();
      if (game !== null) engine.kf_free(game);
    },
  };
}

test('optimized HybridPolicy and PrismHybridPolicy are bit-exact with unoptimized baseline and return isolated logits', async () => {
  const [manifestText, weightsBuf, fixtureText] = await Promise.all([
    readFile(new URL('../assets/hybrid.json', import.meta.url), 'utf8'),
    readFile(new URL('../assets/hybrid.bin', import.meta.url)),
    readFile(new URL('../assets/hybrid-parity.json', import.meta.url), 'utf8'),
  ]);
  const manifest = JSON.parse(manifestText);
  const weights = new Float32Array(weightsBuf.buffer, weightsBuf.byteOffset, weightsBuf.byteLength / 4);
  const fixture = JSON.parse(fixtureText);
  const obs = Float32Array.from(fixture.obs);
  const dodge = Float32Array.from(fixture.dodge);

  const baseline = new OriginalHybridPolicy(manifest, weights);
  const fast = new HybridPolicy(manifest, weights);
  const prismFast = new PrismHybridPolicy(manifest, weights);

  const expected = baseline.logits(obs, fixture.mask, dodge);
  const actual = fast.logits(obs, fixture.mask, dodge);
  const actualPrism = prismFast.logits(obs, fixture.mask, dodge);
  for (let i = 0; i < 18; i++) {
    assert.equal(actual[i], expected[i], `HybridPolicy logit[${i}] must be bit-exact`);
    assert.equal(actualPrism[i], expected[i], `PrismHybridPolicy logit[${i}] must be bit-exact`);
  }

  // Subsequent logits() call with mutated observation must NOT overwrite previously returned Float32Array!
  const snapshotBefore = Float32Array.from(actual);
  const obs2 = Float32Array.from(obs);
  obs2[863] = 0.0;
  obs2[890] = 1.0;
  const second = fast.logits(obs2, fixture.mask, dodge);
  assert.deepEqual(Array.from(actual), Array.from(snapshotBefore), 'returned logits buffer is isolated from scratch reuse');
  assert.notDeepEqual(Array.from(second), Array.from(snapshotBefore));
});

test('actionCache accelerates T0.5 reload with bit-exact state, invalidates on mutation, and handles corrupt cache safely', async () => {
  const config = { seed: 3708652973, mapSeeds: [], controllers: ['manual', 't05'] };
  const identity = { engine: 'eng-v1', hybrid: 'hyb-v1', t05: 't05-v1' };
  const src = await makeT05Harness(config, identity);
  const dst = await makeT05Harness(config, identity);
  const dstTampered = await makeT05Harness(config, identity);
  try {
    // Record 45 frames on Map 1 (deterministic T0.5 duel).
    src.project.beginTransaction('record');
    for (let f = 0; f < 45; f++) {
      const m = (f % 4 < 2 ? 1 : 2) | (f % 6 < 3 ? 4 : 8) | (f === 10 ? 16 : 0);
      src.project.step([m, 0]);
    }
    src.project.endTransaction();
    const saved = src.project.exportProject();
    const cache = src.project.exportActionCache();
    assert.ok(cache && cache.version === ACTION_CACHE_VERSION && cache.maps[0].frames === 45);
    assert.ok(Array.isArray(cache.maps[0].sync) && cache.maps[0].sync.length > 0, 'records T0.5 settle-plan origin frame in sync metadata');
    const refBuf = src.readBuf();

    // 1. Reload with valid actionCache -> only settle-origin frame(s) decide, 40+ observeOnly replays, 0 desyncs, bit-exact!
    dst.resetStats();
    await dst.project.importProjectAsync(saved, { actionCache: cache });
    assert.ok(dst.stats().liveDecides <= 2, `valid actionCache only re-decides settle transition frames (got ${dst.stats().liveDecides})`);
    assert.ok(dst.stats().observeReplays >= 43, `most frames replay via observeOnly (got ${dst.stats().observeReplays})`);
    assert.equal(dst.desyncs(), 0);
    assert.deepEqual(dst.readBuf(), refBuf);

    // 2. Stepping 12 MORE live frames after cached reload (even mid-settle-plan!) matches uncached T0.5 bit-for-bit!
    for (let f = 0; f < 12; f++) {
      const m = f % 3 === 0 ? 9 : 5;
      src.project.step([m, 0]);
      dst.project.step([m, 0]);
    }
    assert.deepEqual(dst.readBuf(), src.readBuf(), 'live frames after cached reload are 100% bit-identical');

    // 3. Mutating an input in saved project invalidates actionCache key -> cleanly recomputes via T0.5!
    const modified = structuredClone(saved);
    modified.maps[0].inputs[5] = [17, 0];
    dstTampered.resetStats();
    await dstTampered.project.importProjectAsync(modified, { actionCache: cache });
    assert.equal(dstTampered.stats().liveDecides, 45, 'input mutation invalidates cached actions and runs full replay');

    // 4. Corrupt actionCache never throws and falls back cleanly.
    const corrupt = { version: ACTION_CACHE_VERSION, maps: [{ key: cache.maps[0].key, frames: 45, data: '!!!not-base64!!!' }] };
    dstTampered.resetStats();
    await dstTampered.project.importProjectAsync(saved, { actionCache: corrupt });
    assert.deepEqual(dstTampered.readBuf(), refBuf, 'corrupt actionCache falls back cleanly to exact replay');

    // 5. Legacy version-2 actionCache (which could carry custom-map actions under a plain seed key) is rejected on cold load.
    const dstLegacy = await makeT05Harness(config, identity);
    try {
      const legacyV2 = { ...cache, version: 2 };
      await dstLegacy.project.importProjectAsync(saved, { actionCache: legacyV2 });
      assert.equal(dstLegacy.project.actionCacheHitCount, 0);
      assert.equal(dstLegacy.stats().liveDecides, 45, 'legacy v2 actionCache is ignored and cleanly recomputed');
    } finally {
      dstLegacy.close();
    }
  } finally {
    src.close();
    dst.close();
    dstTampered.close();
  }
});

test('customMapSaltAt isolates actionCache and mapCacheKey from plain seeded maps', async () => {
  const config = { seed: 3708652973, mapSeeds: [], controllers: ['manual', 't05'] };
  const identity = { engine: 'eng-v1', hybrid: 'hyb-v1', t05: 't05-v1' };
  let activeSalt = 'custom-maze-hash-deadbeef';
  const custom = await makeT05Harness(config, identity, { customMapSaltAt: (idx) => (idx === 0 ? activeSalt : null) });
  const seeded = await makeT05Harness(config, identity);
  try {
    for (let f = 0; f < 10; f++) custom.project.step([1, 0]);
    const saved = custom.project.exportProject();
    const customCache = custom.project.exportActionCache();
    const customMapKey = custom.project.mapCacheKey(0);
    assert.equal(customCache.version, ACTION_CACHE_VERSION);

    // Changing/clearing the custom map salt immediately changes mapCacheKey (no stale intent reuse).
    activeSalt = null;
    assert.notEqual(custom.project.mapCacheKey(0), customMapKey, 'clearing custom map changes mapCacheKey');

    // Reloading on a plain seeded map without the custom map must NOT hit the custom-map actionCache.
    seeded.resetStats();
    await seeded.project.importProjectAsync(saved, { actionCache: customCache });
    assert.equal(seeded.project.actionCacheHitCount, 0, 'custom-map cache must not match plain seeded map');
    assert.equal(seeded.stats().liveDecides, 10, 'plain seeded reload runs real AI instead of stale custom actions');
  } finally {
    custom.close();
    seeded.close();
  }
});

test('incremental undo/redo, live actionPreview reuse, and rollback safety on T0.5 project', async () => {
  const config = { seed: 3708652973, mapSeeds: [], controllers: ['manual', 't05'] };
  const identity = { engine: 'eng-v1', hybrid: 'hyb-v1', t05: 't05-v1' };
  const h = await makeT05Harness(config, identity);
  const ref = await makeT05Harness(config, identity);
  try {
    h.project.beginTransaction('opening');
    ref.project.beginTransaction('opening');
    for (let f = 0; f < 30; f++) {
      const m = f % 5 < 3 ? 9 : 1;
      h.project.step([m, 0]);
      ref.project.step([m, 0]);
    }
    h.project.endTransaction();
    ref.project.endTransaction();

    // 1. Live frameActions(preview) + step() reuses preview without running T0.5 a second time!
    h.resetStats();
    const preview = h.project.frameActions(30, { preview: true });
    assert.notEqual(preview, undefined);
    assert.equal(h.stats().liveDecides, 1, 'preview invokes T0.5 once');
    h.project.step([17, 0]); // Manual player chooses different keys than preview's [0, 0]
    assert.equal(h.stats().liveDecides, 1, 'step() reuses actionPreview with zero extra T0.5 decides');
    assert.equal(h.stats().observeReplays, 1);

    // Compare against fresh step without preview -> bit-identical!
    ref.project.step([17, 0]);
    assert.deepEqual(h.readBuf(), ref.readBuf(), 'preview-reused step() matches fresh step() bit-for-bit');

    // 2. Undo and Redo reuse the compiled prefix with 0 T0.5 decides!
    const beforeUndoBuf = h.readBuf();
    h.resetStats();
    assert.equal(await h.project.undo(), true);
    assert.equal(h.project.frame, 30);
    assert.equal(h.stats().liveDecides, 0, 'incremental undo runs zero T0.5 decides');

    // Aborted redo rolls back cleanly with zero leaked snapshots!
    const abortController = new AbortController();
    abortController.abort();
    await assert.rejects(h.project.redo({ signal: abortController.signal }), { name: 'AbortError' });
    assert.equal(h.project.frame, 30);

    // Real redo runs zero T0.5 decides via cached actions and restores exact state!
    h.resetStats();
    assert.equal(await h.project.redo(), true);
    assert.equal(h.project.frame, 31);
    assert.equal(h.stats().liveDecides, 0, 'incremental redo runs zero T0.5 decides');
    assert.deepEqual(h.readBuf(), beforeUndoBuf);

    // 3. Overriding the T0.5 seat skips live T0.5 decide via observer override fast-path!
    h.resetStats();
    h.project.frameActions(31, { preview: true });
    const afterPrev = h.stats().liveDecides;
    h.project.step([1, TAS_OVERRIDE_BIT | 16]);
    assert.equal(h.stats().liveDecides, afterPrev, 'overridden T0.5 seat uses observeOnly without running kf_decide');
  } finally {
    h.close();
    ref.close();
  }
});

test('DraftRepository and ProjectLibrary persist actionCache while keeping list() metadata clean', async () => {
  const sampleProject = { format: 'killfield-tas', version: 4, maps: [{ inputs: [[1, 0]] }] };
  const sampleCache = { version: ACTION_CACHE_VERSION, maps: [{ key: 'abcd', frames: 1, data: 'AQE=' }] };

  // DraftRepository browser fallback
  const data = new Map();
  const storage = { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  const drafts = new DraftRepository({ id: 'live1', storage, fetcher: async () => ({ ok: false, status: 404 }) });
  const savedMeta = await drafts.save(sampleProject, 'autosave', { archive: false, actionCache: sampleCache });
  assert.equal('actionCache' in savedMeta, false, 'draft save metadata strips actionCache');
  const listed = await drafts.list();
  assert.equal('actionCache' in listed[0], false, 'draft list metadata strips actionCache');
  const readBack = await drafts.read('live1');
  assert.deepEqual(readBack.actionCache, sampleCache, 'draft read restores actionCache');

  // ProjectLibrary disk API roundtrip
  let storedPayload = null;
  const fetcher = async (url, options = {}) => {
    if (!options.method && url === '/api/tas/projects') {
      return { ok: true, status: 200, headers: new Headers({ 'Content-Type': 'application/json' }),
        json: async () => ({ mode: 'disk', location: '/tmp', projects: [] }) };
    }
    if (options.method === 'POST') {
      storedPayload = JSON.parse(options.body);
      return { ok: true, status: 200, headers: new Headers({ 'Content-Type': 'application/json' }),
        json: async () => ({
          id: storedPayload.id, title: storedPayload.title, revision: 'rev1',
          mode: 'disk', location: '/tmp', path: '/tmp/p.json', folder: '', updatedAt: '2026-11-28T00:00:00Z',
        }) };
    }
    return { ok: true, status: 200, headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({
        id: storedPayload.id, title: storedPayload.title, revision: 'rev1',
        mode: 'disk', location: '/tmp', path: '/tmp/p.json', folder: '',
        project: storedPayload.project, actionCache: storedPayload.actionCache,
      }) };
  };
  const lib = new ProjectLibrary({ fetcher });
  const savedProj = await lib.save({ title: 'Cached Project', project: sampleProject, actionCache: sampleCache });
  assert.deepEqual(storedPayload.actionCache, sampleCache, 'ProjectLibrary sends actionCache to disk server');
  const opened = await lib.open(savedProj.id);
  assert.deepEqual(opened.actionCache, sampleCache, 'ProjectLibrary.open returns actionCache');
});

test('BUILTIN_LAZY_FINGERPRINTS matches live SHA-256 of every lazy-loaded built-in model', async () => {
  const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const [
    t10Wasm, t10Bin, t08Wasm, t08Bin, r21Wasm, r21Bin, infWasm, infG1Bin, infG2TreeWasm, infG2Bin, p2Wasm, v4Wasm,
    hybJson, hybBin, hybNightJson, hybNightBin, fbJson, fbBin,
    ancJson, ancBin, anc2Json, anc2Bin, a3Json, a3Bin, u38Json, u38Bin, n2Json, n2Bin,
  ] = await Promise.all([
    readFile(new URL('../assets/t10/kfbot.wasm', import.meta.url)),
    readFile(new URL('../assets/t10/kfnet.bin', import.meta.url)),
    readFile(new URL('../assets/t08r2/kfbot.wasm', import.meta.url)),
    readFile(new URL('../assets/t08r2/kfnet.bin', import.meta.url)),
    readFile(new URL('../assets/r21/kfbot.wasm', import.meta.url)),
    readFile(new URL('../assets/r21/kfnet.bin', import.meta.url)),
    readFile(new URL('../assets/infinity/kf_infinity.wasm', import.meta.url)),
    readFile(new URL('../assets/infinity/infinity_guide_v1.bin', import.meta.url)),
    readFile(new URL('../assets/infinity/infinity_g2_tree.wasm', import.meta.url)),
    readFile(new URL('../assets/infinity/infinity_guide_v2.bin', import.meta.url)),
    readFile(new URL('../assets/prism2.wasm', import.meta.url)),
    readFile(new URL('../src/v4bot_core.wasm', import.meta.url)),
    readFile(new URL('../assets/hybrid.json', import.meta.url), 'utf8'),
    readFile(new URL('../assets/hybrid.bin', import.meta.url)),
    readFile(new URL('../assets/hybrid_night.json', import.meta.url), 'utf8'),
    readFile(new URL('../assets/hybrid_night.bin', import.meta.url)),
    readFile(new URL('../assets/fable_hybrid.json', import.meta.url), 'utf8'),
    readFile(new URL('../assets/fable_hybrid.bin', import.meta.url)),
    readFile(new URL('../assets/anchor.json', import.meta.url), 'utf8'),
    readFile(new URL('../assets/anchor.bin', import.meta.url)),
    readFile(new URL('../assets/anchor2.json', import.meta.url), 'utf8'),
    readFile(new URL('../assets/anchor2.bin', import.meta.url)),
    readFile(new URL('../assets/anchor_v3.json', import.meta.url), 'utf8'),
    readFile(new URL('../assets/anchor_v3.bin', import.meta.url)),
    readFile(new URL('../assets/challenge_u38.json', import.meta.url), 'utf8'),
    readFile(new URL('../assets/challenge_u38.bin', import.meta.url)),
    readFile(new URL('../assets/hybrid_night2.json', import.meta.url), 'utf8'),
    readFile(new URL('../assets/hybrid_night2.bin', import.meta.url)),
  ]);
  const toF32 = (b) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  const livePolicies = new Map([
    ['hybrid', { manifest: JSON.parse(hybJson), weights: toF32(hybBin) }],
    ['hybrid_src', { manifest: JSON.parse(fbJson), weights: toF32(fbBin) }],
    ['hybridnight', { manifest: JSON.parse(hybNightJson), weights: toF32(hybNightBin) }],
    ['hybridnight2', { manifest: JSON.parse(n2Json), weights: toF32(n2Bin) }],
    ['fable', { manifest: JSON.parse(fbJson), weights: toF32(fbBin) }],
    ['anchor', { manifest: JSON.parse(ancJson), weights: toF32(ancBin) }],
    ['anchor2', { manifest: JSON.parse(anc2Json), weights: toF32(anc2Bin) }],
    ['anchor3', { manifest: JSON.parse(a3Json), weights: toF32(a3Bin) }],
    ['challenge_u38', { manifest: JSON.parse(u38Json), weights: toF32(u38Bin) }],
    ['t10', { wasmBytes: t10Wasm, weights: new Uint8Array(t10Bin.buffer, t10Bin.byteOffset, t10Bin.byteLength) }],
    ['t08r2', { wasmBytes: t08Wasm, weights: new Uint8Array(t08Bin.buffer, t08Bin.byteOffset, t08Bin.byteLength) }],
    ['t05', { wasmBytes: t05WasmBytes, weights: t05Weights }],
    ['r21', { wasmBytes: r21Wasm, weights: new Uint8Array(r21Bin.buffer, r21Bin.byteOffset, r21Bin.byteLength) }],
    ['infinity', { wasmBytes: infWasm }],
    ['infinity_g1', { wasmBytes: infWasm, weights: infG1Bin }],
    ['infinity_g2', { wasmBytes: infWasm, treeWasmBytes: infG2TreeWasm, weights: infG2Bin }],
    ['prism2', { wasmBytes: p2Wasm, components: [{ weights: fbBin }, { weights: a3Bin }, { weights: n2Bin }] }],
    ['neon1', { wasmBytes: v4Wasm }],
    ['neon15', { wasmBytes: v4Wasm }],
    ['neon2', { wasmBytes: v4Wasm }],
    ['neon3', { wasmBytes: v4Wasm }],
    ['neon3agg', { wasmBytes: v4Wasm }],
  ]);
  const computed = await policyFingerprints(livePolicies, sha256);
  const lazyFilled = await policyFingerprints(new Map(), sha256, { includeLazyBuiltins: true });
  assert.deepEqual(lazyFilled, computed, 'lazy-boot fingerprints match real SHA-256 hashes exactly');
  assert.deepEqual(BUILTIN_LAZY_FINGERPRINTS, computed);
});

test('IntentCache binary codec, extractMapPublicFrames worker evaluation, hydrateIntents, and TasUI O(1) summary cache', async () => {
  const config = { seed: 3708652973, mapSeeds: [], controllers: ['manual', 't05'] };
  const identity = { engine: 'eng-v1', hybrid: 'hyb-v1', t05: 't05-v1' };
  const h = await makeT05Harness(config, identity);
  try {
    for (let f = 0; f < 16; f++) {
      h.project.step([f < 6 ? 9 : 17, 0]);
    }
    const extracted = h.project.extractMapPublicFrames(0, 15);
    assert.ok(extracted && extracted.frames.length === 16 && extracted.walls.length > 0);
    assert.equal(extracted.mapKey, h.project.mapCacheKey(0));

    // Simulate advisory-worker.js off-thread evaluation using extracted frames & R21Instance(heads: true).
    const inst = new R21Instance(t05Module, t05Weights, {
      seat: 0, rngSeed: ((config.seed >>> 0) ^ Math.imul(1, 2654435761)) >>> 0,
      argmax: true, label: 'T0.5', heads: true, search: T05_SEARCH, deterministicClock: true,
    });
    const workerTrack = [];
    for (let f = 0; f < extracted.frames.length; f++) {
      const fd = extracted.frames[f];
      const bullets = [];
      for (let i = 0; i < fd.bullets.length; i += 2) bullets.push({ x: fd.bullets[i], y: fd.bullets[i + 1] });
      const ctx = {
        round: extracted.round, frame: fd.frame, mazeW: extracted.mazeW, mazeH: extracted.mazeH,
        walls: extracted.walls, frozen: fd.frozen, seat: 0,
        tanks: [
          { x: fd.tanks[0], y: fd.tanks[1], rotation: fd.tanks[2], alive: fd.tanks[3] > 0.5 },
          { x: fd.tanks[4], y: fd.tanks[5], rotation: fd.tanks[6], alive: fd.tanks[7] > 0.5 },
        ],
        bullets,
      };
      if (f === 0) inst.newRound(ctx);
      else {
        const prevMask = extracted.frames[f - 1].executedMasks[0];
        inst.applied(prevMask === 255 ? 8 : r21MaskToAction(prevMask));
        inst.observe(ctx);
      }
      if (ctx.frozen || !ctx.tanks[0].alive) {
        workerTrack.push(null);
      } else {
        const action = inst.decide(ctx);
        const d = inst.lastDetails;
        workerTrack.push({ source: 't05', mask: r21ActionToMask(action), logits: d.logits, eval: d.eval, searchOverride: d.searchOverride });
      }
    }

    // Binary encode/decode roundtrip preserves logits, WDL eval, mask, searchOverride, null & undefined exactly!
    const withHoles = [workerTrack[0], undefined, null, ...workerTrack.slice(3)];
    const encoded = encodeIntentTrack(withHoles);
    assert.ok(encoded instanceof ArrayBuffer && encoded.byteLength < 2000);
    const decoded = decodeIntentTrack(encoded, 't05');
    assert.equal(decoded[1], undefined);
    assert.equal(decoded[2], null);
    assert.equal(decoded[0].mask, workerTrack[0].mask);
    assert.deepEqual(Array.from(decoded[0].logits), Array.from(workerTrack[0].logits));
    assert.deepEqual(decoded[0].eval, workerTrack[0].eval);

    // Hydrate into TasProject & verify TasUI O(1) scoreSummaryForSeat caching + invalidation!
    h.project.setIntentSource(0, 't05');
    h.project.setIntentSource(1, 'off');
    h.project.setIntentEnabled(true);
    const filled = h.project.hydrateIntents(0, 0, 't05', workerTrack);
    assert.equal(filled, 16);
    assert.equal(h.project.intentAt(0, 0).mask, workerTrack[0].mask);

    const ui = Object.create(TasUI.prototype);
    Object.assign(ui, {
      language: 'zh', session: h.project, busy: false, recording: false, editSeat: 0,
      assist: { enabled: true, render: true, scope: 'all', surfaces: { pad: true, timeline: true, canvas: false, score: true }, sources: ['t05', 'off'] },
      hooks: { paused: () => true },
    });
    const expectedCount = workerTrack.filter(Boolean).length;
    const sum1 = ui.scoreSummaryForSeat(0);
    const sum2 = ui.scoreSummaryForSeat(0);
    assert.ok(sum1 && sum1.count === expectedCount);
    assert.equal(sum2, sum1, 'repeated scoreSummaryForSeat hits O(1) cache when intentVersion is unchanged');

    // Mutating an intent bumps intentVersion and invalidates the O(1) summary cache immediately!
    const liveIdx = workerTrack.findIndex(Boolean);
    h.project.setIntentResult(h.project.maps[0].id, 0, liveIdx, { ...workerTrack[liveIdx], mask: 0 }, 't05');
    const sum3 = ui.scoreSummaryForSeat(0);
    assert.notEqual(sum3, sum1, 'scoreSummaryForSeat recomputes when intentVersion changes');
  } finally {
    h.close();
  }
});

test('stepBack and replayStep cross T0.5 settle-plan transitions with 0 live decides and bit-exact lazy resync on edit', async () => {
  const config = { seed: 3708652973, mapSeeds: [], controllers: ['manual', 't05'] };
  const identity = { engine: 'eng-v1', hybrid: 'hyb-v1', t05: 't05-v1' };
  const h = await makeT05Harness(config, identity);
  const ref = await makeT05Harness(config, identity);
  try {
    // 1. Record 60 deterministic frames (guaranteed to cross a T0.5 settle-plan origin frame).
    const tape = [];
    for (let f = 0; f < 60; f++) {
      const m = (f % 4 < 2 ? 1 : 2) | (f % 6 < 3 ? 4 : 8) | (f === 10 ? 16 : 0);
      tape.push([m, 0]);
      h.project.step([m, 0]);
    }
    const syncEntries = [...h.project.maps[0]._syncMasks.entries()];
    assert.ok(syncEntries.length > 0, 'recorded tape contains T0.5 settle-plan transition metadata');
    assert.ok(syncEntries.some(([, mask]) => (mask & 0b111100) !== 0), 'syncMask stores exact origin/exit transition bits');
    const endBuf = h.readBuf();

    // 2. Step backward 60 frames using synchronous stepBack() -> ZERO neural-net liveDecides!
    h.resetStats();
    for (let i = 0; i < 60; i++) {
      assert.equal(h.project.stepBack({ roundOnly: true }), true);
    }
    assert.equal(h.project.frame, 0);
    assert.equal(h.stats().liveDecides, 0, '60-frame cached stepBack runs 0 neural-net decides');

    // 3. Step forward 60 frames using replayStep() -> ZERO liveDecides and bit-exact state at frame 60!
    h.resetStats();
    for (let i = 0; i < 60; i++) {
      assert.notEqual(h.project.replayStep({ roundOnly: true }), false);
    }
    assert.equal(h.project.frame, 60);
    assert.equal(h.stats().liveDecides, 0, '60-frame cached replayStep runs 0 neural-net decides');
    assert.deepEqual(h.readBuf(), endBuf, 'cached stepBack + replayStep reproduces frame 60 bit-for-bit');

    // 4. Step back into the middle of the active settle plan (frame 40), mutate input, and step 15 live frames:
    //    lazy syncInstance() must reconstruct the exact settle-plan state and match a fresh uncached T0.5 run bit-for-bit!
    for (let i = 0; i < 20; i++) assert.equal(h.project.stepBack({ roundOnly: true }), true);
    assert.equal(h.project.frame, 40);
    h.project.edit(40, [17, 0]);
    for (let f = 40; f < 55; f++) {
      const m = f === 40 ? 17 : ((f % 3 === 0 ? 9 : 5));
      h.project.step([m, 0]);
    }

    // Reproduce identically on a fresh uncached harness.
    for (let f = 0; f < 40; f++) ref.project.step(tape[f]);
    for (let f = 40; f < 55; f++) {
      const m = f === 40 ? 17 : ((f % 3 === 0 ? 9 : 5));
      ref.project.step([m, 0]);
    }
    assert.deepEqual(h.readBuf(), ref.readBuf(), 'editing after fast stepBack triggers exact lazy syncInstance() and matches fresh T0.5 bit-for-bit');
    assert.equal(h.desyncs(), 0);
  } finally {
    h.close();
    ref.close();
  }
});

test('isUsableActionCache and shouldBackfillActionCache upgrade stale v2 and partial v3 disk caches without write loops', () => {
  const built = {
    version: ACTION_CACHE_VERSION,
    maps: [
      { key: 'a', frames: 120, data: 'AA==' },
      null,
      { key: 'b', frames: 80, data: 'AA==' },
      { key: 'c', frames: 0, data: '' },
    ],
  };
  assert.equal(countNonEmptyActionCacheMaps(built), 2);
  assert.equal(isUsableActionCache(built), true);

  const legacyV2 = { ...built, version: 2 };
  assert.equal(isUsableActionCache(legacyV2), false, 'stale v2 disk cache must not block IDB fallback');
  assert.equal(isUsableActionCache({ version: ACTION_CACHE_VERSION, maps: [null, { frames: 0 }] }), false);
  assert.equal(isUsableActionCache(null), false);

  // Backfill when disk cache is absent, stale v2, or missed at least one non-empty map (e.g. engine upgrade).
  assert.equal(shouldBackfillActionCache({ diskActionCache: null, builtCache: built, hitCount: 0 }), true);
  assert.equal(shouldBackfillActionCache({ diskActionCache: legacyV2, builtCache: built, hitCount: 2 }), true);
  assert.equal(shouldBackfillActionCache({ diskActionCache: built, builtCache: built, hitCount: 0 }), true);
  assert.equal(shouldBackfillActionCache({ diskActionCache: built, builtCache: built, hitCount: 1 }), true);

  // Skip backfill when disk cache is already current version and matched every non-empty map (prevents write loops).
  assert.equal(shouldBackfillActionCache({ diskActionCache: built, builtCache: built, hitCount: 2 }), false);

  // Skip backfill for empty projects with zero cached frames.
  assert.equal(shouldBackfillActionCache({ diskActionCache: legacyV2, builtCache: { version: ACTION_CACHE_VERSION, maps: [null] }, hitCount: 0 }), false);
});
