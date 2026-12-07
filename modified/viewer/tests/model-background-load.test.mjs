/** Background model loading: progress publishing, dedup and non-blocking adoption. */
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../viewer.js', import.meta.url), 'utf8');

/** Extract just the progress/pill helpers plus their dependencies. */
function slice(from, to) {
  const begin = source.indexOf(from);
  const end = source.indexOf(to, begin);
  assert.ok(begin >= 0 && end > begin, `slice ${from}..${to} not found`);
  return source.slice(begin, end);
}

function harness() {
  const state = {
    lang: 'zh',
    AI_CONTROLLERS: [
      { id: 't05', name: 'T0.5', kind: 'policy' },
      { id: 't10', name: 'T1.0', kind: 'policy' },
      { id: 'v71', name: 'V7.1', kind: 'v7' },
      { id: 'laika', name: 'Laika', kind: 'engine' },
    ],
    controllerSpec: (id) => state.AI_CONTROLLERS.find((spec) => spec.id === id) ?? null,
    modelLoadingIds: new Set(),
    tasWorkerPendingModels: new Set(),
    tasWorkerInitedModels: new Set(),
    v7Runtime: null, v7RuntimePromise: null, v7RuntimeFailed: false,
    policies: new Map(),
    console,
    localStorage: { getItem: () => null, setItem() {} },
    DEFAULT_AUTO_LOAD_MODELS: ['hybrid'],
    normalizeControllerId: (id) => id,
    modelLoadPill: {
      hidden: true, dataset: {}, title: '',
      querySelector: () => null,
    },
    modelLoadPillFill: { style: {} },
    modelLoadPillText: { textContent: '' },
    // Declared before the sliced region in viewer.js, so the context needs it.
    modelDialog: null,
  };
  vm.createContext(state);
  vm.runInContext([
    slice('const modelLoadingIds = new Set();', 'function confirmModelAction('),
  ].join('\n'), state);
  // Top-level const/let in a vm script live in the context's global lexical
  // scope, which shadows same-named properties on the context object. Expose
  // them so the test can drive the real sets instead of look-alike copies.
  vm.runInContext('globalThis.__internal = { modelLoadingIds, modelProgress, modelProgressListeners };', state);
  state.modelLoadingIds = state.__internal.modelLoadingIds;
  state.modelProgress = state.__internal.modelProgress;
  return state;
}

test('progress publishing notifies subscribers and drives the toolbar pill', () => {
  const state = harness();
  const seen = [];
  const off = state.onModelProgress((id, info) => seen.push([id, info?.loaded ?? null]));

  state.setModelProgress('t05', { id: 't05', name: 'T0.5', loaded: 50, total: 100 });
  assert.deepEqual(seen, [['t05', 50]]);
  assert.equal(state.getModelProgress('t05').loaded, 50);
  assert.equal(state.modelProgressRatio('t05'), 0.5);

  // An unknown total is indeterminate rather than a fake zero.
  state.setModelProgress('t05', { id: 't05', name: 'T0.5' });
  assert.equal(state.modelProgressRatio('t05'), null);
  // The compile stage is near the end of the work, not the start.
  state.setModelProgress('t05', { id: 't05', name: 'T0.5', stage: 'compile' });
  assert.equal(state.modelProgressRatio('t05'), 0.96);

  // Clearing removes the entry and reports it once.
  state.setModelProgress('t05', null);
  assert.equal(state.getModelProgress('t05'), null);
  assert.equal(seen.at(-1)[1], null);

  off();
  state.setModelProgress('t05', { id: 't05', loaded: 1, total: 2 });
  assert.equal(seen.length, 4, 'unsubscribed listeners stop receiving updates');
});

test('the pill shows the model furthest behind and hides when nothing loads', () => {
  const state = harness();
  state.modelLoadingIds.add('t05');
  state.modelLoadingIds.add('t10');
  state.setModelProgress('t05', { id: 't05', name: 'T0.5', loaded: 80, total: 100 });
  state.setModelProgress('t10', { id: 't10', name: 'T1.0', loaded: 10, total: 100 });
  state.syncModelLoadPill();
  assert.equal(state.modelLoadPill.hidden, false);
  assert.equal(state.modelLoadPill.dataset.indeterminate, '0');
  // The slowest model decides the bar, so it never runs ahead of reality.
  assert.equal(state.modelLoadPillFill.style.width, '10%');
  assert.match(state.modelLoadPillText.textContent, /2 个模型/);

  state.modelLoadingIds.clear();
  state.syncModelLoadPill();
  assert.equal(state.modelLoadPill.hidden, true);
});

test('an indeterminate load still shows a pill without a fake percentage', () => {
  const state = harness();
  state.modelLoadingIds.add('t05');
  state.syncModelLoadPill();
  assert.equal(state.modelLoadPill.hidden, false);
  assert.equal(state.modelLoadPill.dataset.indeterminate, '1');
  assert.match(state.modelLoadPillText.textContent, /T0\.5/);
});

test('a resolved V7 runtime is no longer reported as loading', () => {
  const state = harness();
  // The promise stays cached after it resolves, so a naive check would report
  // V7.1 as loading forever.
  state.v7RuntimePromise = Promise.resolve({});
  assert.equal(state.isModelLoading('v71'), true, 'pending: still loading');
  state.v7Runtime = { engine: {} };
  assert.equal(state.isModelLoading('v71'), false, 'resolved: loaded, not loading');
  assert.equal(state.isModelLoaded('v71'), true);
  // A failed load must not look like an endless spinner either.
  state.v7Runtime = null;
  state.v7RuntimePromise = Promise.resolve(null);
  state.v7RuntimeFailed = true;
  assert.equal(state.isModelLoading('v71'), false);
});

test('engine controllers never take part in loading state', () => {
  const state = harness();
  assert.equal(state.isModelLoading('laika'), false);
  assert.equal(state.isModelLoaded('laika'), false);
});

/** A tiny stand-in for the parts of the DOM a model card uses. */
function cardNode() {
  const attributes = new Map();
  const fill = { style: {} };
  const track = {
    dataset: {}, style: {},
    querySelector: () => fill,
    setAttribute: (key, value) => attributes.set(key, String(value)),
    getAttribute: (key) => attributes.get(key) ?? null,
    removeAttribute: (key) => attributes.delete(key),
    attributes,
  };
  const meta = { textContent: '' };
  const row = {
    dataset: { modelCard: 't05' },
    querySelector: (selector) => selector === '.model-card-progress' ? track : selector === '.model-card-meta' ? meta : null,
  };
  return { row, track, fill, meta };
}

test('a card progress bar reports determinate percentages', () => {
  const state = harness();
  const { row, track, fill, meta } = cardNode();
  state.setModelProgress('t05', { id: 't05', name: 'T0.5', loaded: 2621440, total: 10485760 });
  state.updateCardProgress(row, 't05');
  assert.equal(track.dataset.indeterminate, '0');
  assert.equal(track.getAttribute('aria-valuenow'), '25');
  assert.equal(track.getAttribute('aria-valuemin'), '0');
  assert.equal(track.getAttribute('aria-valuemax'), '100');
  assert.equal(fill.style.width, '25%');
  assert.match(track.getAttribute('aria-label'), /25%/);
  // Metadata keeps its base text and appends a human-readable byte count.
  assert.match(meta.textContent, /2\.5 \/ 10\.0 MB$/);
});

test('a card progress bar stays indeterminate when the total is unknown', () => {
  const state = harness();
  const { row, track, fill, meta } = cardNode();
  state.setModelProgress('t05', { id: 't05', name: 'T0.5' });
  state.updateCardProgress(row, 't05');
  assert.equal(track.dataset.indeterminate, '1');
  assert.equal(track.getAttribute('aria-valuenow'), null, 'no fake percentage without a total');
  assert.equal(fill.style.width, '38%');
  assert.equal(meta.textContent, '', 'no byte count without a total');

  // Once the total arrives the same node becomes determinate again.
  state.setModelProgress('t05', { id: 't05', name: 'T0.5', loaded: 1, total: 4 });
  state.updateCardProgress(row, 't05');
  assert.equal(track.dataset.indeterminate, '0');
  assert.equal(track.getAttribute('aria-valuenow'), '25');
});

test('progress never jumps past the bar while the compile stage lingers', () => {
  const state = harness();
  const { row, track, fill } = cardNode();
  state.setModelProgress('t05', { id: 't05', name: 'T0.5', loaded: 9, total: 10 });
  state.updateCardProgress(row, 't05');
  assert.equal(fill.style.width, '90%');
  // Compile is reported as 96% so a finished download still shows headroom.
  state.setModelProgress('t05', { id: 't05', name: 'T0.5', stage: 'compile' });
  state.updateCardProgress(row, 't05');
  assert.equal(track.getAttribute('aria-valuenow'), '96');
});
