import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { TasUI } from '../src/tas-ui.js';

const viewer = await readFile(new URL('../viewer.js', import.meta.url), 'utf8');

test('TAS toolbar moves below the canvas; fullscreen chrome hides on idle and blank click', () => {
  const listeners = new Map();
  const classes = new Set();
  const canvas = { append(node) { node.parentElement = this; } };
  const slot = { append(node) { node.parentElement = this; } };
  const toolbar = { parentElement: canvas };
  const controls = { inert: false };
  let scheduled;
  const state = {
    mode: 'tas', pauseButton: {}, paused: true,
    document: { querySelector: () => toolbar, getElementById: id => id === 'tas-game-controls' ? slot : controls },
    stage: {
      classList: { contains: key => classes.has(key), toggle(key, on) { on ? classes.add(key) : classes.delete(key); } },
      querySelector: () => canvas,
      getBoundingClientRect: () => ({ bottom: 800 }),
      addEventListener(type, fn) { listeners.set(type, fn); },
    },
    fullscreenElement: () => null,
    clearTimeout() { scheduled = undefined; },
    setTimeout(fn, duration) { assert.equal(duration, 2000); scheduled = fn; return 1; },
  };
  vm.createContext(state);
  const begin = viewer.indexOf("const stageToolbar =");
  const end = viewer.indexOf('\nfunction setPseudoFullscreen', begin);
  assert.ok(begin >= 0 && end > begin);
  vm.runInContext(viewer.slice(begin, end), state);
  state.mountTasGameControls();
  assert.equal(toolbar.parentElement, slot);
  assert.equal(state.pauseButton.hidden, true);
  assert.equal(scheduled, undefined, 'windowed controls stay visible');
  state.bindTasChrome();
  classes.add('pseudo-fullscreen');
  state.setTasChromeVisible(true);
  assert.equal(scheduled, undefined, "paused controls remain visible");
  state.paused = false;
  state.setTasChromeVisible(true);
  assert.ok(scheduled);
  scheduled();
  assert.equal(classes.has('tas-chrome-hidden'), true);
  assert.equal(controls.inert, true);
  state.paused = true;
  listeners.get('pointermove')({ clientX: 20, clientY: 30 });
  assert.equal(classes.has('tas-chrome-hidden'), false);
  listeners.get('pointerdown')({ target: { closest: () => null } });
  assert.equal(classes.has('tas-chrome-hidden'), false, 'pause shows controls');
  state.paused = false;
  state.setTasChromeVisible(false);
  listeners.get('pointermove')({ clientX: 25, clientY: 34 });
  assert.equal(classes.has('tas-chrome-hidden'), true);
  listeners.get('pointermove')({ clientX: 25, clientY: 790 });
  assert.equal(classes.has('tas-chrome-hidden'), false);
  state.mode = 'watch';
  state.mountTasGameControls();
  assert.equal(toolbar.parentElement, canvas);
  assert.equal(state.pauseButton.hidden, false);
  assert.equal(controls.inert, false);
});

test('Q/E jump to the closest map starts and preserve inputs', async () => {
  const calls = [];
  const ui = Object.create(TasUI.prototype);
  ui.session = {
    activeMapIndex: 0, frame: 0, maps: [{ inputs: [[1, 0]] }, { inputs: [[16, 0]] }],
    async seekMapStart(index) { calls.push(index); this.activeMapIndex = index; this.frame = 0; },
  };
  ui.stopRecording = ui.refresh = ui.afterSeek = ui.autoSave = () => {};
  await ui.navigateMap(-1);
  assert.deepEqual(calls, []);
  await ui.navigateMap(1);
  assert.deepEqual(calls, [1]);
  assert.deepEqual(ui.session.maps[1].inputs, [[16, 0]]);
  assert.equal(ui.busy, false);
  await ui.navigateMap(1);
  assert.equal(calls.length, 1);
  ui.session.frame = 23;
  await ui.navigateMap(-1);
  assert.equal(ui.session.frame, 0);
  assert.deepEqual(calls, [1, 1]);
  await ui.navigateMap(-1);
  assert.deepEqual(calls, [1, 1, 0]);
});
