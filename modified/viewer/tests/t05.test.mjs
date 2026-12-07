import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { R21Controller, r21ActionToMask, r21MaskToAction } from '../src/r21.js';
import { StatefulControllers } from '../src/stateful-controllers.js';
import { TasProject } from '../src/tas-project.js';

const [t05WasmBytes, t05WeightsBuf, engineBytes] = await Promise.all([
  readFile(new URL('../assets/t05/kfbot.wasm', import.meta.url)),
  readFile(new URL('../assets/t05/kfnet.bin', import.meta.url)),
  readFile(new URL('../kf_engine.wasm', import.meta.url)),
]);

const t05Module = await WebAssembly.compile(t05WasmBytes);
const t05Weights = new Uint8Array(t05WeightsBuf.buffer, t05WeightsBuf.byteOffset, t05WeightsBuf.byteLength);
const engineModule = await WebAssembly.compile(engineBytes);

const T05_SEARCH = { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 };

test('T0.5 runs deterministically with settlement + safety search and reproduces TAS capture/restore', async () => {
  const engine = (await WebAssembly.instantiate(engineModule, {})).exports;
  const game = engine.kf_new(42, 2); // seat 0 = T0.5, seat 1 = Laika
  const readBuf = () => new Float32Array(engine.memory.buffer, engine.kf_render_ptr(game), engine.kf_render_len(game));
  const bot = new R21Controller(t05Module, t05Weights, readBuf, {
    seat: 0, seed: 42, argmax: true, label: 'T0.5', search: T05_SEARCH, deterministicClock: true,
  });
  let snapEngine = 0;
  try {
    const forward = [];
    let snapBot = null;
    for (let frame = 0; frame < 85; frame++) {
      if (frame === 35) {
        snapEngine = engine.kf_snapshot(game);
        snapBot = bot.capture();
      }
      const action = bot.act(null, null, null, 0);
      assert.ok(Number.isInteger(action) && action >= 0 && action < 18, `valid T0.5 action at frame ${frame}`);
      forward.push(action);
      engine.kf_set_hybrid_action(game, 0, action);
      engine.kf_step(game);
      const packed = engine.kf_tas_actions(game);
      const mask = packed & 255;
      if (mask !== 255) bot.applied(r21MaskToAction(mask));
    }
    const endState = Array.from(readBuf());
    assert.ok(new Set(forward).size > 2, 'T0.5 produces varied non-trivial actions');

    // Rewind to frame 35 and replay to frame 85 — must match bit-for-bit!
    assert.equal(engine.kf_restore(game, snapEngine), 1);
    bot.restore(snapBot);
    const replayed = [];
    for (let frame = 35; frame < 85; frame++) {
      const action = bot.act(null, null, null, 0);
      replayed.push(action);
      engine.kf_set_hybrid_action(game, 0, action);
      engine.kf_step(game);
      const packed = engine.kf_tas_actions(game);
      const mask = packed & 255;
      if (mask !== 255) bot.applied(r21MaskToAction(mask));
    }
    assert.deepEqual(replayed, forward.slice(35), 'T0.5 rewind replay matches forward actions exactly');
    assert.deepEqual(Array.from(readBuf()), endState, 'T0.5 rewind replay reproduces exact render buffer');

    // Releasing and recreating for a new seed reuses pooled WASM instance via reinit cleanly.
    bot.close();
    const bot2 = new R21Controller(t05Module, t05Weights, readBuf, {
      seat: 0, seed: 777, argmax: true, label: 'T0.5', search: T05_SEARCH, deterministicClock: true,
    });
    const nextAct = bot2.act(null, null, null, 0);
    assert.ok(Number.isInteger(nextAct) && nextAct >= 0 && nextAct < 18);
    assert.equal(r21MaskToAction(r21ActionToMask(nextAct)), nextAct);
    bot2.close();
  } finally {
    if (snapEngine) engine.kf_snapshot_free(snapEngine);
    engine.kf_free(game);
  }
});

test('TasProject stateful AI intent feeds T0.5 continuous round history with zero desyncs on a manual seat', async () => {
  const engine = (await WebAssembly.instantiate(engineModule, {})).exports;
  let game = null;
  const readBuf = () => new Float32Array(engine.memory.buffer, engine.kf_render_ptr(game), engine.kf_render_len(game));
  const createT05 = (rb, ctx) => new R21Controller(t05Module, t05Weights, rb, {
    seat: ctx.seat ?? 0, seed: ctx.seed ?? 0, argmax: true, label: 'T0.5', search: T05_SEARCH, deterministicClock: true,
  });
  const seed = 3708652973;
  const advisory = new StatefulControllers(() => ({ create: createT05 }), readBuf, () => ({ seed }));
  let activeControllers = ['manual', 'laika'];
  const adapter = {
    roundEnded: () => readBuf()[14] > 0.5,
    frameActions: () => engine.kf_tas_actions(game),
    reset(cfg) {
      if (game !== null) engine.kf_free(game);
      activeControllers = cfg.controllers;
      const mask = cfg.controllers.reduce((b, c, s) => b | (c === 'laika' ? 1 << s : 0), 0);
      game = engine.kf_new(cfg.seed, mask);
      advisory.reset();
    },
    capture: () => ({ engine: engine.kf_snapshot(game) }),
    restore(snap) { assert.equal(engine.kf_restore(game, snap.engine), 1); },
    release(snap) { engine.kf_snapshot_free(snap.engine); },
    step(inputs, options) {
      const ctrls = options?.controllers ?? activeControllers;
      for (let s = 0; s < 2; s++) {
        if (ctrls[s] !== 'manual') continue;
        const m = inputs[s] & 31;
        engine.kf_set_input(game, s, m & 1 ? 1 : 0, m & 2 ? 1 : 0, m & 4 ? 1 : 0, m & 8 ? 1 : 0, m & 16 ? 1 : 0, 0);
      }
      return engine.kf_step(game);
    },
    evaluateAdvisoryPolicy(seat, source) {
      if (readBuf()[14] > 0.5) return null;
      return r21ActionToMask(advisory.act(seat, source, null, null, null));
    },
    observeAdvisoryPolicy(seat, source) {
      if (readBuf()[14] > 0.5) return null;
      if (advisory.observeOnly(seat, source)) return undefined;
      return r21ActionToMask(advisory.act(seat, source, null, null, null));
    },
    applyAdvisoryAction(seat, mask) {
      if (mask !== 255) advisory.applied(seat, r21MaskToAction(mask));
    },
    captureAdvisorySeat(seat) {
      const slot = advisory.slots[seat];
      return slot ? { controller: slot.controller, snap: slot.instance.capture() } : null;
    },
    restoreAdvisorySeat(seat, saved) {
      if (!saved) advisory.clearSeat(seat);
      else advisory.ensure(seat, saved.controller).restore(saved.snap);
    },
    releaseAdvisorySeat() {},
    resetAdvisorySeat(seat) {
      if (seat === undefined) advisory.reset();
      else advisory.clearSeat(seat);
    },
  };

  // Reference continuous T0.5 observer running alongside the exact same game
  const refEng = (await WebAssembly.instantiate(engineModule, {})).exports;
  const refGame = refEng.kf_new(seed, 2); // seat 0 manual, seat 1 Laika
  const refBuf = () => new Float32Array(refEng.memory.buffer, refEng.kf_render_ptr(refGame), refEng.kf_render_len(refGame));
  const refBot = createT05(refBuf, { seat: 0, seed });

  const project = new TasProject(adapter, { seed, controllers: ['manual', 'laika'] }, { engine: 'e', hybrid: 'h', t05: 't05' });
  try {
    const humanMoves = [9, 9, 9, 9, 9, 9, 17, 17, 18, 18, 17, 18, 17, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const expectedMasks = [];
    for (let f = 0; f < humanMoves.length; f++) {
      expectedMasks.push(r21ActionToMask(refBot.act(null, null, null, 0)));
      const m = humanMoves[f];
      refEng.kf_set_input(refGame, 0, m & 1 ? 1 : 0, m & 2 ? 1 : 0, m & 4 ? 1 : 0, m & 8 ? 1 : 0, m & 16 ? 1 : 0, 0);
      refEng.kf_step(refGame);
      const act = refEng.kf_tas_actions(refGame) & 255;
      if (act !== 255) refBot.applied(r21MaskToAction(act));
      project.step([m, 0]);
    }
    expectedMasks.push(r21ActionToMask(refBot.act(null, null, null, 0))); // frame 22 pending!

    project.setIntentSource(0, 't05');
    project.setIntentSource(1, 'off');
    project.setIntentEnabled(true);
    for (let i = 0; i < 60 && project.hasIntentWork(false); i++) {
      project.updateIntents({ budgetMs: 80 });
    }
    const gotMasks = Array.from({ length: expectedMasks.length }, (_, f) => project.intentAt(f, 0)?.mask);
    assert.deepEqual(gotMasks, expectedMasks, 'T0.5 intent on manual seat must match continuous observer frame-for-frame');
    assert.equal(advisory.slots[0].instance.instance.wasm.kf_desyncs(), 0, 'T0.5 advisory observer has zero desyncs');
    // Specifically verify frame 7..12 do NOT blindly spam fire like broken fresh-kf_new_round probes did!
    assert.ok(gotMasks.slice(7, 13).some(m => (m & 16) === 0), 'T0.5 stops blindly spamming fire once bullets are tracked');
  } finally {
    project.dispose();
    advisory.reset();
    refBot.close();
    if (game !== null) engine.kf_free(game);
    refEng.kf_free(refGame);
  }
});

test('editing mid-tape with T0.5 opponent never livelocks intentCheckpoint even under tiny 1ms budgets', async () => {
  const engine = (await WebAssembly.instantiate(engineModule, {})).exports;
  let game = null;
  const seed = 42;
  const readBuf = () => new Float32Array(engine.memory.buffer, engine.kf_render_ptr(game), engine.kf_render_len(game));
  const createT05 = (rb, ctx) => new R21Controller(t05Module, t05Weights, rb, {
    seat: ctx.seat ?? 0, seed: ctx.seed ?? 0, argmax: true, label: 'T0.5', search: T05_SEARCH, deterministicClock: true,
  });
  const liveBots = new StatefulControllers(() => ({ create: createT05 }), readBuf, () => ({ seed }));
  const advisory = new StatefulControllers(() => ({ create: createT05 }), readBuf, () => ({ seed }));
  let fastReplays = 0;
  let fullDecides = 0;
  const adapter = {
    roundEnded: () => readBuf()[14] > 0.5,
    frameActions: () => engine.kf_tas_actions(game),
    reset(cfg) {
      if (game !== null) engine.kf_free(game);
      game = engine.kf_new(cfg.seed, 0);
      liveBots.reset(cfg.controllers);
      advisory.reset();
    },
    capture: () => ({ engine: engine.kf_snapshot(game), bots: liveBots.capture() }),
    restore(snap) {
      assert.equal(engine.kf_restore(game, snap.engine), 1);
      liveBots.restore(snap.bots);
    },
    release(snap) {
      engine.kf_snapshot_free(snap.engine);
      liveBots.release(snap.bots);
    },
    step(inputs, options) {
      const m0 = inputs[0] & 31;
      engine.kf_set_input(game, 0, m0 & 1 ? 1 : 0, m0 & 2 ? 1 : 0, m0 & 4 ? 1 : 0, m0 & 8 ? 1 : 0, m0 & 16 ? 1 : 0, 0);
      const rec = options?.recordedActions;
      const rec1 = rec === undefined ? 255 : (rec >>> 8) & 255;
      const syncTransition = rec != null
        ? ((rec & (1 << 17)) ? 1 : ((rec & (1 << 19)) ? 2 : 0))
        : 0;
      if (rec1 !== 255 && liveBots.observeOnly(1, 't05', syncTransition)) {
        const a1 = r21MaskToAction(rec1);
        engine.kf_set_hybrid_action(game, 1, a1);
        liveBots.applied(1, a1);
        fastReplays++;
      } else {
        const a1 = liveBots.act(1, 't05', null, null, null);
        engine.kf_set_hybrid_action(game, 1, a1);
        liveBots.applied(1, a1);
        fullDecides++;
      }
      const flags = engine.kf_step(game);
      const packed = engine.kf_tas_actions(game);
      if (((packed >> 8) & 255) !== 255) liveBots.applied(1, r21MaskToAction((packed >> 8) & 255));
      return flags;
    },
    evaluateAdvisoryPolicy(seat, source) {
      if (readBuf()[14] > 0.5) return null;
      return r21ActionToMask(advisory.act(seat, source, null, null, null));
    },
    observeAdvisoryPolicy(seat, source) {
      if (readBuf()[14] > 0.5) return null;
      if (advisory.observeOnly(seat, source)) return undefined;
      return r21ActionToMask(advisory.act(seat, source, null, null, null));
    },
    applyAdvisoryAction(seat, mask) {
      if (mask !== 255) advisory.applied(seat, r21MaskToAction(mask));
    },
    captureAdvisorySeat(seat) {
      const slot = advisory.slots[seat];
      return slot ? { controller: slot.controller, snap: slot.instance.capture() } : null;
    },
    restoreAdvisorySeat(seat, saved) {
      if (!saved) advisory.clearSeat(seat);
      else advisory.ensure(seat, saved.controller).restore(saved.snap);
    },
    releaseAdvisorySeat() {},
    resetAdvisorySeat(seat) {
      if (seat === undefined) advisory.reset();
      else advisory.clearSeat(seat);
    },
  };

  const project = new TasProject(adapter, { seed, controllers: ['manual', 't05'] }, { engine: 'e', hybrid: 'h', t05: 't05' });
  try {
    for (let f = 0; f < 42; f++) project.step([0, 0]);
    project.setIntentSource(0, 't05');
    project.setIntentSource(1, 'off');
    project.setIntentEnabled(true);
    for (let i = 0; i < 80 && project.hasIntentWork(false); i++) project.updateIntents({ budgetMs: 30 });
    assert.ok(project.intentAt(33, 0), 'initial intents computed through frame 33');

    // Reproduce exact user scenario: edit frame 33, move to frame 38, then update with tiny 1ms budget!
    project.edit(33, [1, 0]);
    await project.seekAsync(38);
    const decidesBeforeSeekBack = fullDecides;
    // Rewind 1 frame (38 -> 37) and return (37 -> 38): must use fast recordedActions replay, NOT full T0.5 decides!
    await project.seekAsync(37);
    await project.seekAsync(38);
    assert.equal(fullDecides, decidesBeforeSeekBack, 'rewinding/seeking already-simulated T0.5 frames skips slow kf_decide');
    assert.ok(fastReplays > 0, 'fast observeOnly replay was used during seek');

    for (let i = 0; i < 120 && project.hasIntentWork(false); i++) {
      project.updateIntents({ budgetMs: 1 });
    }
    assert.equal(project.intentAt(38, 0)?.source, 't05', 'cursor frame 38 intent finishes instead of disappearing/livelocking');
    for (let f = 34; f <= 38; f++) {
      assert.equal(project.intentAt(f, 0)?.source, 't05', `post-edit frame ${f} intent is computed`);
    }
    assert.equal(advisory.slots[0].instance.instance.wasm.kf_desyncs(), 0, 'zero advisory desyncs after mid-tape edit');
  } finally {
    project.dispose();
    advisory.reset();
    liveBots.reset();
    if (game !== null) engine.kf_free(game);
  }
});

test('Watch evaluation releases a frozen reset without fabricating a score', async () => {
  const engine = (await WebAssembly.instantiate(engineModule, {})).exports;
  const handle = engine.kf_new(42, 0);
  const originalSelf = globalThis.self;
  try {
    const buf = new Float32Array(engine.memory.buffer, engine.kf_render_ptr(handle), engine.kf_render_len(handle));
    const count = buf[5] | 0;
    const base = 138 + count * 4;
    const walls = Array.from({ length: count }, (_, index) => Array.from(buf.subarray(138 + index * 4, 142 + index * 4)));
    const tanks = [...buf.subarray(base, base + 4), ...buf.subarray(base + 6, base + 10)];
    let resolve;
    const fakeWorker = { postMessage: message => resolve?.(message) };
    globalThis.self = fakeWorker;
    await import('../src/advisory-worker.js');
    const send = data => fakeWorker.onmessage({ data });
    send({ type: 'init', source: 't05', module: t05Module, weights: t05Weights });
    const reset = (sessionId, frozen) => new Promise((done, reject) => {
      const timer = setTimeout(() => reject(new Error('Watch eval reset did not reply')), 5000);
      resolve = message => { clearTimeout(timer); done(message); };
      send({ type: 'watch_reset', source: 't05', sessionId, seed: 42, round: buf[9],
        mazeW: buf[0], mazeH: buf[1], walls,
        frame: { frame: 0, frozen, tanks, bullets: [], executedAction: -1 } });
    });
    assert.deepEqual(await reset(42, true), { type: 'watch_ack', sessionId: 42 });
    const active = await reset(43, false);
    assert.equal(active.type, 'watch_eval');
    assert.equal(active.sessionId, 43);
    assert.ok(Number.isFinite(active.eval?.win), 'a live reset still scores normally');
    send({ type: 'watch_stop' });
    send({ type: 'unload', sources: ['t05'] });
  } finally {
    if (originalSelf === undefined) delete globalThis.self;
    else globalThis.self = originalSelf;
    engine.kf_free(handle);
  }
});
