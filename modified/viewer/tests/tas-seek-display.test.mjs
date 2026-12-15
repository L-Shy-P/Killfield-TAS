import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { Rng } from '../src/rng.js';
import * as C from '../src/constants.js';
import { TasUI } from '../src/tas-ui.js';

// Execute the real viewer rAF function, rather than a duplicate of its logic.
const source = await readFile(new URL('../viewer.js', import.meta.url), 'utf8');
const start = source.indexOf('function frame(now) {');
const end = source.indexOf('\nfunction togglePause()', start);
assert.ok(start >= 0 && end > start);
const frameSource = source.slice(start, end);

function viewer() {
  const draws = [];
  const scores = [];
  const interpolation = [];
  let bufferReads = 0;
  let callbacks = 0;
  const state = {
    mode: 'tas', paused: true, accumulator: 0, last: 0,
    MAX_CATCHUP_MS: 250, STEP_MS: 40, TAS_STEP_SLICE_MS: 10,
    tasPaintDirty: true, renderer: { sizeDirty: false }, previousRenderState: null,
    performance: { now: () => 0 },
    tasUI: { busy: false, speed: 1, flushPlaybackUI() {} },
    world: { frame: 100, round: 3, shake: 5 },
    activeTankColors: () => ['red', 'black'],
    renderBuffer() { bufferReads++; return { ...state.world }; },
    captureRenderState(buffer) { return buffer; },
    draw(buffer, colors, prior, alpha) { draws.push(buffer); interpolation.push({ prior, alpha }); },
    updateScoreboard() { scores.push(state.world.round); },
    syncPauseButton() {},
    scheduleTasWarmCache() {},
    scheduleTasIntents() {},
    requestAnimationFrame() { callbacks++; },
  };
  vm.createContext(state);
  vm.runInContext(`${frameSource}\nthis.paint = frame;`, state);
  return { state, draws, scores, interpolation, reads: () => bufferReads, callbacks: () => callbacks };
}

test('async seek never paints restored checkpoints or replay intermediates', () => {
  const v = viewer();
  v.state.paint(0); // Last committed image is frame 100, round 3.
  v.state.tasUI.busy = true;
  for (const frame of [25, 31, 38, 46]) {
    v.state.world = { frame, round: 1, shake: 5 };
    v.state.paint(frame * 16);
  }
  assert.deepEqual(v.draws.map(s => s.frame), [100]);
  assert.deepEqual(v.scores, [3]);
  assert.equal(v.reads(), 1, 'intermediate WASM render buffers stay unpublished');
  assert.equal(v.state.accumulator, 0, 'seek time must not become playback debt');
  assert.equal(v.callbacks(), 5, 'keep the display loop scheduled while seeking');

  v.state.world = { frame: 49, round: 2, shake: 4 };
  v.state.tasUI.busy = false;
  v.state.tasPaintDirty = true;
  v.state.paint(1000);
  assert.deepEqual(v.draws.map(s => s.frame), [100, 49]);
  assert.deepEqual(v.scores, [3, 2]);
});

test('12-12 wheel scroll-seek (tasUI.session.busy) never flashes an earlier map during rewind slices', () => {
  const v = viewer();
  v.state.paint(0); // Committed on round 3, frame 100.
  v.state.tasUI.busy = false; // Wheel scroll-seek leaves UI interactive.
  v.state.tasUI.session = { busy: true }; // Engine is mid-rewind through round 2!
  v.state.tasPaintDirty = true;
  v.state.world = { frame: 12, round: 2, shake: 0 };
  v.state.paint(16);
  v.state.paint(32);
  assert.deepEqual(v.draws.map(s => s.round), [3], 'earlier map must never be painted while session.busy is true');
  assert.deepEqual(v.scores, [3]);

  v.state.tasUI.session.busy = false;
  v.state.world = { frame: 99, round: 3, shake: 0 };
  v.state.paint(48);
  assert.deepEqual(v.draws.map(s => s.round), [3, 3]);
  assert.deepEqual(v.draws.map(s => s.frame), [100, 99]);
});

test('a failed import rollback is shown only after the operation finishes', () => {
  const v = viewer();
  v.state.paint(0);
  v.state.tasUI.busy = true;
  v.state.world = { frame: 0, round: 1, shake: 0 };
  v.state.paint(100);
  v.state.world = { frame: 100, round: 3, shake: 5 }; // Rollback restores the prior world.
  v.state.tasUI.busy = false;
  v.state.tasPaintDirty = true;
  v.state.paint(200);
  assert.deepEqual(v.draws.map(s => s.frame), [100, 100]);
  assert.deepEqual(v.scores, [3, 3]);
});

test('an idle TAS editor only repaints when the world or canvas changes', () => {
  const v = viewer();
  for (let i = 1; i <= 120; i++) v.state.paint(i * 16);
  assert.equal(v.callbacks(), 120);
  assert.equal(v.reads(), 1);
  assert.equal(v.draws.length, 1);
  assert.equal(v.scores.length, 1);
  v.state.renderer.sizeDirty = true;
  v.state.paint(1936);
  assert.equal(v.draws.length, 2);
  assert.equal(v.scores.length, 1);
});

test('TAS playback interpolates display frames without changing the simulated frame count', () => {
  const v = viewer();
  v.state.paused = false;
  v.state.tasUI.tick = () => { v.state.world.frame++; v.state.tasPaintDirty = true; };
  v.state.paint(50);
  assert.equal(v.draws[0].frame, 101);
  assert.equal(v.interpolation[0].prior.frame, 100);
  assert.equal(v.interpolation[0].alpha, .25);
  v.state.paint(70);
  assert.equal(v.draws[1].frame, 101);
  assert.equal(v.interpolation[1].alpha, .75);
  assert.equal(v.scores.length, 1, 'interpolated paint does not touch the scoreboard');
});

test('held next runs real steps at playback cadence and uses the same interpolation without entering playback', () => {
  const v = viewer();
  const hold = { clocked: false };
  let held = true;
  v.state.tasUI.stepHoldForFrame = now => held && now >= 240 ? hold : null;
  Object.defineProperty(v.state.tasUI, 'stepHoldMoving', { get: () => held });
  v.state.tasUI.advanceStepHold = () => { v.state.world.frame++; return true; };
  for (let at = 0; at < 240; at += 10) v.state.paint(at);
  assert.equal(v.state.world.frame, 100);
  v.state.paint(240);
  assert.equal(v.state.world.frame, 101);
  assert.equal(v.interpolation.at(-1).alpha, 0);
  v.state.paint(260);
  assert.equal(v.state.world.frame, 101);
  assert.equal(v.interpolation.at(-1).alpha, .5);
  assert.equal(v.interpolation.at(-1).prior.frame, 100);
  v.state.paint(280);
  assert.equal(v.state.world.frame, 102);
  assert.equal(v.state.paused, true);
  held = false;
  v.state.tasPaintDirty = true;
  v.state.paint(290);
  assert.equal(v.state.world.frame, 102);
  assert.equal(v.interpolation.at(-1).alpha, 1, 'release freezes the exact endpoint');
  v.state.paint(550);
  assert.equal(v.state.world.frame, 102, 'waiting after release does not advance');
});

test('TAS warms replay in small idle slices and gives interaction priority', () => {
  const callbacks = [];
  const budgets = [];
  let now = 1000;
  let updates = 0;
  const state = {
    mode: 'tas', paused: true, tasWarmScheduled: false, tasWarmDone: false, tasWarmAfter: 0,
    tasLastInteraction: 950, tasUI: { busy: false, refreshGlobalCache() { updates++; } },
    window: { requestIdleCallback(callback) { callbacks.push(callback); } },
    document: { hidden: false, getElementById: () => null },
    performance: { now: () => now },
    tasSession: { busy: false, warmCacheSlice(options) { budgets.push(options.budgetMs); return { worked: true }; } },
  };
  vm.createContext(state);
  vm.runInContext(source.slice(source.indexOf('function canWarmTasCache()'), source.indexOf('function resetTasClock()')), state);
  state.scheduleTasWarmCache();
  assert.equal(callbacks.length, 0, 'recent edits take precedence over warming');
  now += 200;
  state.scheduleTasWarmCache();
  state.scheduleTasWarmCache();
  assert.equal(callbacks.length, 1);
  state.tasUI.globalPreview = true;
  callbacks.shift()({ timeRemaining: () => 20 });
  assert.deepEqual(budgets, [], 'a queued slice does not run during a drag');
  state.tasUI.globalPreview = false;
  state.scheduleTasWarmCache();
  callbacks.shift()({ timeRemaining: () => 20 });
  assert.deepEqual(budgets, [4]);
  assert.equal(updates, 1);
  state.scheduleTasWarmCache();
  assert.equal(callbacks.length, 0, 'the editor is given main-thread time between slices');
});

test('a resize delivered between paints keeps the last submitted bitmap until the next draw', () => {
  let onResize;
  let rect = { width: 500, height: 350 };
  const canvas = {
    width: 0, height: 0, style: {},
    getContext: () => ({ setTransform() {} }),
    getBoundingClientRect: () => rect,
  };
  const state = {
    C, window: { devicePixelRatio: 1 }, canvas,
    ResizeObserver: class { constructor(callback) { onResize = callback; } observe() {} },
  };
  vm.createContext(state);
  vm.runInContext(source.slice(source.indexOf('const MAX_DPR'), source.indexOf('const renderer =')), state);
  const renderer = vm.runInContext('new Renderer(canvas)', state);
  renderer.syncSize();
  assert.equal(canvas.width, 500);
  rect = { width: 510, height: 360 };
  onResize();
  // Setting either bitmap dimension here clears all pixels even if rAF skips draw during a seek.
  assert.deepEqual([canvas.width, canvas.height], [500, 350]);
  renderer.syncSize();
  assert.deepEqual([canvas.width, canvas.height], [510, 360]);
});

test('stepping through a real TAS kill keeps the maze fixed while playback retains kill shake', async () => {
  const binary = await readFile(new URL('../kf_engine.wasm', import.meta.url));
  const { instance } = await WebAssembly.instantiate(binary);
  const e = instance.exports;
  const handle = e.kf_new(20261111, 3);
  const frames = [];
  try {
    for (let i = 1; i < 4000 && frames.length < 3; i++) {
      e.kf_step(handle);
      const buf = new Float32Array(e.memory.buffer, e.kf_render_ptr(handle), e.kf_render_len(handle));
      if (buf[4] > 1) frames.push({ number: i, buf: buf.slice() });
    }
  } finally { e.kf_free(handle); }
  assert.equal(frames.length, 3, 'fixture reached a kill');
  assert.equal(frames[2].number - frames[0].number, 2);
  const ground = [];
  const theme = { ground: 'floor' };
  const ctx = new Proxy({
    fillRect(x, y) { if (this.fillStyle === theme.ground) ground.push([x, y]); },
  }, { get(target, key) { return target[key] ?? (() => {}); } });
  const state = {
    C, Rng, mode: 'tas', paused: true, tasSession: {}, shakeRng: new Rng(1),
    THEME: theme, HEADER: 138, drawTank() {},
    renderer: { ctx, syncSize() {}, fitMaze() { return [C.MOVIEWIDTH + 20, C.MOVIEHEIGHT + 20]; }, mazeWalls() {} },
  };
  vm.createContext(state);
  vm.runInContext(source.slice(source.indexOf('function tasShakeSample('), source.indexOf('// ------------------------------------------------------------------ sound')), state);
  for (const paused of [true, false]) {
    state.paused = paused;
    ground.length = 0;
    for (const { number, buf } of frames) {
      state.tasSession.frame = number;
      state.draw(buf, ['red', 'black'], null, 1);
    }
    assert.equal(ground.length, 3);
    const positions = new Set(ground.map(point => point.join(',')));
    assert.equal(positions.size === 1, paused, 'only playback should move the maze');
  }
  ground.length = 0;
  const { number, buf } = frames[0];
  state.tasSession.frame = number;
  for (const alpha of [0, 25 / 60, 50 / 60]) state.draw(buf, ['red', 'black'], null, alpha);
  assert.ok(new Set(ground.map(point => point.join(','))).size > 1, 'one physics state can produce multiple 60 Hz shake samples');
});

test('frame navigation never presents the temporary disabled editor while replay is yielding', async () => {
  const ui = Object.create(TasUI.prototype);
  ui.hooks = {};
  let finish;
  let disabledPaints = 0;
  let committedPaints = 0;
  const root = () => ({ inert: false, contains: () => false });
  ui.panelRoot = root();
  ui.configRoot = root();
  ui.toolsRoot = root();
  ui.utilityRoot = root();
  const controls = root();
  ui.$ = () => ({ querySelector: () => controls });
  ui.stopRecording = ui.afterSeek = ui.status = () => {};
  ui.session = { seekAsync: () => new Promise(resolve => { finish = resolve; }) };
  ui.refreshMaps = () => {
    if (ui.busy) disabledPaints++; else committedPaints++;
    throw new Error('sampled refresh');
  };
  const refresh = ui.refresh.bind(ui);
  ui.refresh = () => {
    try { refresh(); } catch (error) { if (error.message !== 'sampled refresh') throw error; }
  };
  const doc = globalThis.document;
  globalThis.document = { activeElement: {}, body: {} };
  try {
    const pending = ui.seek(12);
    assert.equal(ui.busy, true);
    assert.equal(disabledPaints, 0);
    assert.equal(ui.panelRoot.inert, true, 'buttons cannot edit the replay in progress');
    assert.equal(ui.configRoot.inert, true);
    assert.equal(ui.toolsRoot.inert, true);
    assert.equal(ui.utilityRoot.inert, true);
    assert.equal(controls.inert, true);
    finish();
    await pending;
    assert.equal(ui.panelRoot.inert, false);
    assert.equal(ui.configRoot.inert, false);
    assert.equal(ui.toolsRoot.inert, false);
    assert.equal(ui.utilityRoot.inert, false);
    assert.equal(controls.inert, false);
    assert.equal(committedPaints, 1);
  } finally { globalThis.document = doc; }
});
