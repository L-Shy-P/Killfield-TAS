import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TasSession, TAS_FORMAT, TAS_FPS } from '../src/tas.js';
import { TasProject, RECORDED_PROJECT_VERSION, RANKED_REPLAY_PROJECT_VERSION, projectVersion } from '../src/tas-project.js';
import { StatefulControllers } from '../src/stateful-controllers.js';
import { DraftRepository } from '../src/tas-drafts.js';
import { TasUI } from '../src/tas-ui.js';
import { preserveFrozenBullets, FrozenBulletTracker } from '../src/tas-video.js';
import { registerAiController, unregisterAiController } from '../src/controllers.js?v=tas-release-20261224b';

const engineBytes = fs.readFileSync(new URL('../kf_engine.wasm', import.meta.url));

function makeObserverAdapter(wasm, { seed = 101, controllers = ['manual', 't05'] } = {}) {
  let handle = null;
  let seatCtrl = controllers.slice();
  let curSeed = seed;
  let lastActions = 0xffff;
  const stats = { primeCalls: 0, primeLoopFrames: 0 };

  const readRender = () => new Float32Array(wasm.memory.buffer, wasm.kf_render_ptr(handle), wasm.kf_render_len(handle));
  const createStubObserver = () => ({
    lastFrame: -1,
    lastRound: -1,
    history: [],
    act() {
      const buf = readRender();
      this.lastFrame = buf[8];
      this.lastRound = buf[9];
      this.history.push([buf[9], buf[8]]);
      return 8;
    },
    observeOnly() {
      const buf = readRender();
      this.lastFrame = buf[8];
      this.lastRound = buf[9];
      this.history.push([buf[9], buf[8]]);
      return true;
    },
    applied() {},
    capture() { return { lastFrame: this.lastFrame, lastRound: this.lastRound, history: this.history.slice() }; },
    restore(snap) { this.lastFrame = snap.lastFrame; this.lastRound = snap.lastRound; this.history = snap.history.slice(); },
    release() {},
    close() {},
  });
  const policy = { create: () => createStubObserver() };
  const stateful = new StatefulControllers(() => policy, readRender, () => ({ seed: curSeed }));
  const prime = new StatefulControllers(() => policy, readRender, () => ({ seed: curSeed }));

  const adapter = {
    reset(cfg) {
      if (handle !== null) wasm.kf_free(handle);
      seatCtrl = cfg.controllers.slice();
      curSeed = cfg.seed;
      handle = wasm.kf_new(curSeed, 0);
      wasm.kf_tas_set_generator(handle, 0, seatCtrl[0] === 'manual' ? 0 : 1);
      wasm.kf_tas_set_generator(handle, 1, seatCtrl[1] === 'manual' ? 0 : 1);
      stateful.reset(seatCtrl);
      prime.reset();
    },
    capture() { return { eng: wasm.kf_snapshot(handle), st: stateful.capture(), sc: seatCtrl.slice() }; },
    restore(s) { wasm.kf_restore(handle, s.eng); seatCtrl = s.sc.slice(); stateful.restore(s.st); },
    release(s) { wasm.kf_snapshot_free(s.eng); stateful.release(s.st); },
    roundEnded() { return readRender()[14] > 0.5; },
    roundTail() { return wasm.kf_tas_round_tail(handle); },
    frameActions() { return lastActions; },
    hasStatefulSeat(seat, ctrl, expectedLast) { return stateful.hasSeat(seat, ctrl, expectedLast); },
    resetPrimeSeat(seat) { prime.clearSeat(seat); },
    observePrimeSeat(seat, ctrl) { stats.primeLoopFrames++; prime.observeOnly(seat, ctrl, 0); },
    applyPrimeAction() {},
    capturePrimeSeat(seat) { return prime.captureSeat(seat); },
    installStatefulSeat(seat, snap) { stats.primeCalls++; stateful.restoreSeat(seat, snap); },
    releaseStatefulSeat(snap) { stateful.releaseSeat(snap); },
    step(inputs, opts = {}) {
      const ctrls = opts.controllers ?? seatCtrl;
      for (let s = 0; s < 2; s++) {
        if (ctrls[s] === 't05') {
          const act = opts.recordedActions != null && ((opts.recordedActions >>> (8 * s)) & 255) !== 255
            ? (stateful.observeOnly(s, 't05', 0), 8)
            : stateful.act(s, 't05', null, null, null);
          wasm.kf_set_hybrid_action(handle, s, act);
          stateful.applied(s, act);
        } else {
          wasm.kf_set_input(handle, s, inputs[s] & 31);
        }
      }
      const flags = wasm.kf_step(handle);
      lastActions = wasm.kf_tas_actions(handle);
      return flags;
    },
    close() { if (handle !== null) { wasm.kf_free(handle); handle = null; } },
  };
  return { adapter, stats };
}

test('StatefulControllers.hasSeat tracks cumulative engine frame across Map 2+ with zero redundant priming', async () => {
  const { instance } = await WebAssembly.instantiate(engineBytes, {});
  const wasm = instance.exports;
  const identity = { engine: 'eng', hybrid: 'hyb', t05: 't05-fp' };
  const h1 = makeObserverAdapter(wasm, { seed: 3385055429 });
  const proj = new TasProject(h1.adapter, {
    seed: 3385055429,
    mapSeeds: [3385055429, 12345, 67890],
    controllers: ['manual', 't05'],
  }, identity);
  try {
    // Advance through Map 1 and well into Map 2.
    for (let i = 0; i < 900; i++) {
      proj.step([i % 12 === 0 ? 16 : 0, 0]);
      if (proj.activeMapIndex >= 1 && proj.frame >= 60) break;
    }
    assert.ok(proj.activeMapIndex >= 1 && proj.frame >= 20, 'must reach Map 2+');
    assert.equal(h1.stats.primeCalls, 0, 'continuous stateful seat must never trigger redundant priming on Map 2+');
    assert.equal(h1.stats.primeLoopFrames, 0);

    // Mid-round switch on Map 2 (manual -> t05) should prime ONCE at the switch frame, then stay synced!
    const switchFrame = proj.frame;
    proj.setControllersAtCursor(['t05', 't05']);
    for (let k = 0; k < 10; k++) proj.step([0, 0]);
    assert.equal(h1.stats.primeCalls, 1, 'mid-round switch on Map 2 primes exactly once');
    assert.equal(h1.stats.primeLoopFrames, switchFrame, 'prime replays only the prefix of Map 2 once');

    // Fresh import + map switch across Map 0 <-> Map 1 should also stay fast with zero redundant priming.
    const exported = proj.exportProject();
    const h2 = makeObserverAdapter(wasm, { seed: 99 });
    const fresh = new TasProject(h2.adapter, { seed: 99, controllers: ['manual', 'hybrid'] }, identity);
    try {
      await fresh.importProjectAsync(exported);
      assert.equal(h2.stats.primeCalls, 1, 're-importing mid-round switch primes once at switch frame');
      h2.stats.primeCalls = 0;
      await fresh.selectMap(0);
      await fresh.selectMap(1);
      assert.equal(h2.stats.primeCalls, 0, 'switching back to Map 2 with cached actions triggers zero re-priming');
    } finally {
      fresh.dispose();
      h2.adapter.close();
    }
  } finally {
    proj.dispose();
    h1.adapter.close();
  }
});

test('recorded Play match with analog strengths + mid-round generator switch (version 6) round-trips cleanly', async () => {
  const { instance } = await WebAssembly.instantiate(engineBytes, {});
  const wasm = instance.exports;
  const identity = { engine: 'eng', hybrid: 'hyb', laika: 'unused', t05: 't05-fp' };
  const h = makeObserverAdapter(wasm, { seed: 42, controllers: ['laika', 'manual'] });
  const proj = new TasProject(h.adapter, { seed: 42, controllers: ['laika', 'manual'] }, identity);
  try {
    const recorded = {
      format: TAS_FORMAT,
      version: RECORDED_PROJECT_VERSION,
      fps: TAS_FPS,
      identity,
      config: { seed: 42, controllers: ['laika', 'manual'], roles: ['black', 'red'] },
      activeMapIndex: 0,
      maps: [{
        id: 'map-1',
        frame: 4,
        completed: false,
        endFrame: null,
        paddingFrames: 0,
        inputs: [
          [0, 1, [0.5, 0, 0, 0]],
          [0, 5, [1, 0, 0.25, 0], 1.25],
          [0, 17, [1, 0, 0, 0, 1]],
          [0, 0, [0, 0, 0, 0]],
        ],
      }],
      slots: [],
    };
    await proj.importProjectAsync(recorded);
    // Switch controller mid-round (forces version 6 while keeping analog inputs[2]/snap inputs[3]!).
    proj.setControllersAtCursor(['t05', 'manual']);
    const exported = proj.exportProject();
    assert.equal(exported.version, 6);
    assert.equal(exported.maps[0].inputs[1].length, 4);

    // Reloading the exported version-6 project with strengths must succeed cleanly!
    const h2 = makeObserverAdapter(wasm, { seed: 1, controllers: ['manual', 'laika'] });
    const reloaded = new TasProject(h2.adapter, { seed: 1, controllers: ['manual', 'laika'] }, identity);
    try {
      await reloaded.importProjectAsync(exported);
      assert.deepEqual(reloaded.maps[0].inputs[1], [0, 5, [1, 0, 0.25, 0], 1.25]);
      assert.deepEqual(reloaded.controllersAt(4, 0), ['t05', 'manual']);
    } finally {
      reloaded.dispose();
      h2.adapter.close();
    }
  } finally {
    proj.dispose();
    h.adapter.close();
  }
});

test('_subsetExternalProject recomputes version when removing ranked or adding mapSeeds', () => {
  const identity = { engine: 'eng', hybrid: 'hyb' };
  const dummyAdapter = { reset() {}, capture: () => ({}), restore() {}, release() {}, step() {} };
  const proj = new TasProject(dummyAdapter, { seed: 7, controllers: ['manual', 'laika'] }, identity);
  try {
    const rankedExternal = {
      format: TAS_FORMAT,
      version: RANKED_REPLAY_PROJECT_VERSION,
      fps: TAS_FPS,
      identity,
      config: { seed: 7, controllers: ['laika', 'manual'], ranked: { opponent: 'laika', delay: 2, openingDelay: 0 } },
      activeMapIndex: 0,
      maps: [
        { id: 'map-1', frame: 0, completed: true, endFrame: 2, paddingFrames: 0, inputs: [[0, 1, [1, 0, 0, 0]], [0, 0, [0, 0, 0, 0]]] },
        { id: 'map-2', frame: 0, completed: false, endFrame: null, paddingFrames: 0, inputs: [[0, 1, [1, 0, 0, 0]]] },
      ],
      slots: [],
    };
    const subRanked = TasUI.prototype._subsetExternalProject.call({}, rankedExternal, [1]);
    assert.equal(subRanked.config.ranked, undefined);
    assert.equal(subRanked.version, RECORDED_PROJECT_VERSION, 'subset of ranked replay with strengths updates version from 5 to 7');
    assert.doesNotThrow(() => proj._validate(subRanked));

    const legacyExternal = {
      format: TAS_FORMAT,
      version: 2,
      fps: TAS_FPS,
      identity,
      config: { seed: 100, controllers: ['manual', 'laika'] },
      activeMapIndex: 0,
      maps: [
        { id: 'map-1', frame: 0, completed: true, endFrame: 1, paddingFrames: 0, inputs: [[1, 0]] },
        { id: 'map-2', frame: 0, completed: false, endFrame: null, paddingFrames: 0, inputs: [[2, 0]] },
      ],
      slots: [],
    };
    const subLegacy = TasUI.prototype._subsetExternalProject.call({}, legacyExternal, [0]);
    assert.equal(subLegacy.version, projectVersion(subLegacy));
    assert.doesNotThrow(() => proj._validate(subLegacy));
  } finally {
    proj.dispose();
  }
});

test('TasProject.syncIdentity updates inner validator and partial-identity projects upgrade without false version mismatch', async () => {
  const dummyAdapter = { reset() {}, capture: () => ({}), restore() {}, release() {}, step() {} };
  const baseIdentity = {
    engine: 'eng-1',
    hybrid: 'hyb-1',
    anchor3: 'a3-1',
    hybridnight2: 'hn2-1',
    hybrid_src: 'hs-1',
    fable: 'fab-1',
    t05: 't05-1',
  };
  const proj = new TasProject(dummyAdapter, { seed: 11, controllers: ['manual', 'laika'] }, baseIdentity);
  const importedId = 'imported-test-sync';
  registerAiController({ id: importedId, name: 'Test Sync', kind: 'policy', imported: true, fingerprint: 'imp-fp-1' });
  try {
    // 1. Project saved when only a subset of models were loaded (missing unused fable/anchor3/etc.) imports cleanly!
    const partialProject = {
      format: TAS_FORMAT,
      version: 3,
      fps: TAS_FPS,
      identity: { engine: 'eng-1', hybrid: 'hyb-1', t05: 't05-1' },
      config: { seed: 11, mapSeeds: [11], controllers: ['manual', 't05'] },
      activeMapIndex: 0,
      maps: [{ id: 'map-1', frame: 0, completed: false, endFrame: null, paddingFrames: 0, inputs: [] }],
      slots: [],
    };
    await proj.importProjectAsync(partialProject);
    assert.equal(proj.identity.fable, 'fab-1', 'upgrades cleanly to full current identity');

    // Tampered present fingerprint must still be rejected!
    const tampered = structuredClone(partialProject);
    tampered.identity.t05 = 'wrong';
    await assert.rejects(() => proj.importProjectAsync(tampered), /differs/);

    // 2. syncIdentity updates BOTH outer project identity AND inner _core.identity!
    const nextIdentity = { ...baseIdentity, [importedId]: 'imp-fp-1' };
    proj.syncIdentity(nextIdentity);
    assert.equal(proj._core.identity[importedId], 'imp-fp-1');
    const importedProj = {
      format: TAS_FORMAT,
      version: 3,
      fps: TAS_FPS,
      identity: nextIdentity,
      config: { seed: 12, mapSeeds: [12], controllers: ['manual', importedId] },
      activeMapIndex: 0,
      maps: [{ id: 'map-1', frame: 0, completed: false, endFrame: null, paddingFrames: 0, inputs: [] }],
      slots: [],
    };
    await proj.importProjectAsync(importedProj);
    assert.deepEqual(proj.config.controllers, ['manual', importedId]);
  } finally {
    unregisterAiController(importedId);
    proj.dispose();
  }
});

test('DraftRepository evicts stale live drafts under tight localStorage quota and returns saveBeforeUnload metadata', async () => {
  const limit = 1600;
  const store = new Map();
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      if (v.length > limit) throw new Error('QuotaExceededError');
      store.set(k, v);
    },
  };
  const repo = new DraftRepository({
    fetcher: async () => ({ status: 404, ok: false, headers: { get: () => 'text/html' } }),
    storage,
    id: 'live-1',
  });
  const bigProj = (n) => ({
    format: TAS_FORMAT,
    version: 3,
    fps: TAS_FPS,
    config: { seed: n, controllers: ['manual', 'laika'], mapSeeds: [n] },
    maps: [{ id: 'map-1', inputs: Array.from({ length: 45 }, () => [1, 0]) }],
  });
  await repo.save(bigProj(1), 'autosave', { archive: false, label: 'First' });
  // Second archive would exceed quota if live-1 is kept; eviction of live-1 must let it succeed!
  const saved = await repo.save(bigProj(2), 'import', { archive: true, label: 'Second' });
  assert.equal(saved.label, 'Second');

  const unloadMeta = repo.saveBeforeUnload(bigProj(3), null, { label: 'BeforeRefresh', projectId: '' });
  assert.ok(unloadMeta?.id && unloadMeta?.updatedAt, 'saveBeforeUnload returns id & updatedAt for reload recovery');
  const readBack = await repo.read(unloadMeta.id);
  assert.equal(readBack.project.config.seed, 3);
});

test('replayStep({ settleLastMap: true }) completes post-kill countdown and settlement freeze on the last map without abrupt cutoff', async () => {
  const { instance } = await WebAssembly.instantiate(engineBytes, {});
  const wasm = instance.exports;
  let handle = null;
  const read = () => new Float32Array(wasm.memory.buffer, wasm.kf_render_ptr(handle), wasm.kf_render_len(handle));
  const adapter = {
    reset(cfg) {
      if (handle !== null) wasm.kf_free(handle);
      handle = wasm.kf_new(cfg.seed, 0);
      wasm.kf_tas_set_generator(handle, 0, 0);
      wasm.kf_tas_set_generator(handle, 1, 2);
    },
    capture() { return wasm.kf_snapshot(handle); },
    restore(s) { wasm.kf_restore(handle, s); },
    release(s) { wasm.kf_snapshot_free(s); },
    roundEnded() { return read()[14] > 0.5; },
    roundTail() { return wasm.kf_tas_round_tail(handle); },
    deadSeats() {
      const b = read(), o = 138 + (b[5] | 0) * 4, out = [];
      for (let i = 0; i < (b[6] | 0); i++) if (b[o + i * 6 + 3] < 0.5) out.push(b[o + i * 6 + 4] | 0);
      return out;
    },
    step(inputs) {
      const m = inputs[0] & 31;
      wasm.kf_set_input(handle, 0, m & 1 ? 1 : 0, m & 2 ? 1 : 0, m & 4 ? 1 : 0, m & 8 ? 1 : 0, m & 16 ? 1 : 0, 0);
      return wasm.kf_step(handle);
    },
  };
  const identity = { engine: 'eng', hybrid: 'hyb' };
  const proj = new TasProject(adapter, { seed: 3385055429, mapSeeds: [3385055429], controllers: ['manual', 'laika'] }, identity);
  const replay = new TasProject(adapter, { seed: 3385055429, mapSeeds: [3385055429], controllers: ['manual', 'laika'] }, identity);
  try {
    let deathAt = null;
    for (let f = 0; f < 400; f++) {
      const fl = proj.step([f % 11 === 0 ? 17 : (f % 5 === 0 ? 5 : 1), 0]);
      if ((fl & 16) && deathAt === null) { deathAt = f + 1; break; }
    }
    assert.ok(deathAt !== null && deathAt > 0, 'found kill frame');
    // Step 4 frames after kill (still well before the 75-frame RoundEnd timer).
    for (let k = 0; k < 4; k++) proj.step([0, 0]);
    const shortEnd = proj.exportProject({ withSlots: false });
    shortEnd.maps[0].frame = 0;

    // 1. Default replayStep stops at inputs.length (preserving editor behavior).
    await replay.importProjectAsync(shortEnd);
    let defaultSteps = 0;
    while (replay.replayStep()) defaultSteps++;
    assert.equal(defaultSteps, deathAt + 4);
    assert.equal(replay.roundEnded, false);

    // 2. Video export replayStep({ settleLastMap: true }) finishes post-kill + RoundEnd + full 54-frame settlement!
    await replay.importProjectAsync(shortEnd);
    let videoSteps = 0;
    while (replay.replayStep({ settleLastMap: true })) videoSteps++;
    assert.equal(replay.maps.length, 1, 'must stop right before NewRound without creating an empty next map');
    assert.equal(replay.roundEnded, true, 'must reach RoundEnd');
    assert.equal(read()[10] + read()[11], 1, 'scoreboard must update before video ends');
    assert.ok(videoSteps >= deathAt + 120, `expected full post-kill + settlement tail, got ${videoSteps} frames`);

    // 3. Mid-fight clip (no tank dead yet) must stop at inputs.length without fabricating gameplay.
    const midFight = structuredClone(shortEnd);
    midFight.maps[0].inputs = midFight.maps[0].inputs.slice(0, Math.max(1, deathAt - 1));
    await replay.importProjectAsync(midFight);
    let midSteps = 0;
    while (replay.replayStep({ settleLastMap: true })) midSteps++;
    assert.equal(midSteps, midFight.maps[0].inputs.length, 'must not fabricate extra frames when nobody is dead');
  } finally {
    proj.dispose();
    replay.dispose();
    if (handle !== null) wasm.kf_free(handle);
  }
});

test('preserveFrozenBullets keeps frozen pre-NewRound bullets visible until map transition without bleeding into next round', async () => {
  const { instance } = await WebAssembly.instantiate(engineBytes, {});
  const wasm = instance.exports;
  const handle = wasm.kf_new(3385055429, 0);
  wasm.kf_tas_set_generator(handle, 0, 0);
  wasm.kf_tas_set_generator(handle, 1, 0);
  const read = () => new Float32Array(wasm.memory.buffer, wasm.kf_render_ptr(handle), wasm.kf_render_len(handle));
  try {
    let prev = null;
    let sawRawPreCutDrop = false;
    let preservedFrames = 0;
    let newRoundBullets = null;
    for (let f = 0; f < 220; f++) {
      const s0 = (f % 11 === 0) ? 17 : 1;
      const s1 = (f >= 65 && f % 3 === 0) ? 16 : 0;
      wasm.kf_set_input(handle, 0, s0 & 1 ? 1 : 0, 0, 0, 0, s0 & 16 ? 1 : 0, 0);
      wasm.kf_set_input(handle, 1, 0, 0, 0, 0, s1 & 16 ? 1 : 0, 0);
      const fl = wasm.kf_step(handle);
      const raw = read();
      if (raw[14] > 0.5 && prev && prev[14] > 0.5 && raw[9] === prev[9] && raw[7] === 0 && prev[7] > 0) {
        sawRawPreCutDrop = true;
      }
      const rendered = preserveFrozenBullets(raw, prev);
      if (raw[14] > 0.5 && prev && prev[14] > 0.5 && raw[9] === prev[9] && raw[7] === 0 && prev[7] > 0) {
        assert.equal(rendered[7], prev[7], 'frozen bullets must stay visible right up to map cut');
        preservedFrames++;
      }
      if (fl & 1) {
        newRoundBullets = rendered[7];
        assert.equal(rendered[9], 2);
        assert.equal(newRoundBullets, 0, 'must never bleed previous round bullets into the new map');
        break;
      }
      prev = rendered.slice();
    }
    assert.equal(sawRawPreCutDrop, true, 'raw engine clears bullets 4 frames before NewRound');
    assert.equal(preservedFrames, 4, 'all 4 pre-reset frozen frames keep bullets intact');
    assert.equal(newRoundBullets, 0);
  } finally {
    wasm.kf_free(handle);
  }
});

test('FrozenBulletTracker keeps frozen bullets visible across Watch/Play, backward TAS scrub, and never fabricates ghost bullets on 0-bullet rounds', async () => {
  const { instance } = await WebAssembly.instantiate(engineBytes, {});
  const wasm = instance.exports;
  const handle = wasm.kf_new(3385055429, 0);
  wasm.kf_tas_set_generator(handle, 0, 0);
  wasm.kf_tas_set_generator(handle, 1, 0);
  const read = () => new Float32Array(wasm.memory.buffer, wasm.kf_render_ptr(handle), wasm.kf_render_len(handle));
  const tracker = new FrozenBulletTracker();
  try {
    const clearedRawFrames = [];
    let expectedBullets = 0;
    let newRoundRaw = null;
    for (let f = 0; f < 220; f++) {
      const s0 = (f % 11 === 0) ? 17 : 1;
      const s1 = (f >= 65 && f % 3 === 0) ? 16 : 0;
      wasm.kf_set_input(handle, 0, s0 & 1 ? 1 : 0, 0, 0, 0, s0 & 16 ? 1 : 0, 0);
      wasm.kf_set_input(handle, 1, 0, 0, 0, 0, s1 & 16 ? 1 : 0, 0);
      const fl = wasm.kf_step(handle);
      const raw = read();
      // Mirrors tick() observing frozen frames during live play / TAS stepping
      if (raw[14] > 0.5 && raw[13] > 0.5) {
        tracker.observe(raw);
        if (raw[7] > 0) expectedBullets = raw[7];
      }
      // Mirrors draw() applying frozen bullet restoration
      const rendered = tracker.apply(raw);
      if (raw[14] > 0.5 && raw[13] <= 0.5) {
        assert.equal(raw[7], 0, 'raw engine cleared bullets pre-reset');
        assert.equal(rendered[7], expectedBullets, 'Watch/Play/TAS draw must keep bullets visible');
        clearedRawFrames.push(raw.slice());
      }
      if (fl & 1) {
        newRoundRaw = raw.slice();
        assert.equal(rendered[7], 0, 'NewRound must never inherit old bullets');
        break;
      }
    }
    assert.ok(expectedBullets > 0, 'test scenario should have frozen bullets');
    assert.equal(clearedRawFrames.length, 4, 'should cover all 4 pre-reset frozen frames');

    // Backward scrub from Map 2 (NewRound) directly onto any of the 4 cleared frames of Map 1
    assert.equal(tracker.apply(newRoundRaw)[7], 0);
    for (const rawCleared of clearedRawFrames) {
      const scrubbed = tracker.apply(rawCleared, { round: newRoundRaw[9], frozen: false, bullets: [] });
      assert.equal(scrubbed[7], expectedBullets, 'backward TAS scrub onto cleared frame must still draw frozen bullets');
    }

    // Genuine 0-bullet frozen round must never fabricate ghost bullets
    const zeroTracker = new FrozenBulletTracker();
    const synthZero = clearedRawFrames[0].slice();
    synthZero[13] = 50; // frozen with 0 bullets from the start
    zeroTracker.observe(synthZero);
    const synthCleared = clearedRawFrames[0].slice();
    assert.equal(zeroTracker.apply(synthCleared)[7], 0, 'genuine 0-bullet round must stay at 0 bullets');
  } finally {
    wasm.kf_free(handle);
  }
});
