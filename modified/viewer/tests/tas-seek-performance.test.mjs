import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const source = process.env.KF_TAS_SEEK_SRC
  ? pathToFileURL(resolve(process.env.KF_TAS_SEEK_SRC) + '/')
  : new URL('../src/', import.meta.url);
const { TasSession } = await import(new URL('tas.js', source));
const { TasProject } = await import(new URL('tas-project.js', source));
const config = { seed: 418, controllers: ['manual', 'manual'] };
const identity = { engine: 'test-engine', hybrid: 'unused' };
const input = frame => [(frame * 7) % 32, (frame * 13) % 32];

function fixture() {
  let state, steps = 0, peak = 0, failAt = null;
  const live = new Set();
  const adapter = {
    reset({ seed }) { state = { frame: 0, local: 0, round: 0, rng: seed, score: [0, 0] }; },
    step([red, black]) {
      steps++;
      state.rng = Math.imul(state.rng ^ (red * 32 + black), 1664525) >>> 0;
      state.frame++;
      state.local++;
      if (state.frame === failAt) throw new Error('injected replay failure');
      if (state.local === 4000) {
        state.local = 0;
        state.score[(state.rng >>> 19) % 2]++;
        state.round++;
        return 1;
      }
      return state.local === 3950 ? 16 : state.local === 3960 ? 64 : 0;
    },
    capture() {
      const snapshot = structuredClone(state);
      live.add(snapshot);
      peak = Math.max(peak, live.size);
      return snapshot;
    },
    restore(snapshot) { assert.ok(live.has(snapshot)); state = structuredClone(snapshot); },
    release(snapshot) { assert.ok(live.delete(snapshot)); },
    deadSeats: () => [0],
    roundTail: () => 40,
  };
  return { adapter, live, steps: () => steps, peak: () => peak,
    state: () => structuredClone(state), failAt: value => { failAt = value; } };
}

test('8000 simulated frames retain a byte-exact middle seek path within the original snapshot budget', async () => {
  const f = fixture();
  const session = new TasSession(f.adapter, config, identity);
  const target = 3993;
  let expected;
  try {
    for (let frame = 0; frame < 8000; frame++) {
      if (frame === target) expected = f.state();
      session.step(input(frame));
    }
    const before = f.steps();
    await session.seekAsync(target);
    assert.deepEqual(f.state(), expected);
    const replayed = f.steps() - before;
    console.log(JSON.stringify({ longSeek: { target, replayed, peakSnapshots: f.peak() } }));
    assert.ok(replayed <= 200, `seek should replay at most 200 frames, replayed ${replayed}`);
    assert.ok(f.peak() <= 61, `checkpoint ownership exceeded old bound: ${f.peak()}`);
  } finally { session.dispose(); }
  assert.equal(f.live.size, 0);
});

function tape() {
  return {
    format: 'killfield-tas', version: 2, fps: 25, identity, config, activeMapIndex: 1,
    maps: [4000, 4000, 200].map((length, index) => ({
      id: `map-${index + 1}`, frame: index === 1 ? 3900 : 0,
      inputs: Array.from({ length }, (_, local) => input(index * 4000 + local)),
    })),
  };
}

test('seek beyond the compiled frontier reuses the prefix across maps, preserves cursors and scores', async () => {
  const f = fixture();
  const project = new TasProject(f.adapter, config, identity);
  const reference = fixture();
  const oracle = 8017;
  try {
    await project.importProjectAsync(tape());
    assert.equal(f.state().frame, 7900);
    await project.seekGlobalAsync(3000);
    const before = f.steps();
    assert.equal(await project.seekGlobalAsync(oracle), oracle);
    reference.adapter.reset(config);
    for (let frame = 0; frame < oracle; frame++) reference.adapter.step(input(frame));
    assert.deepEqual(f.state(), reference.state());
    assert.deepEqual(project.maps.map(m => m.frame), [3000, 3900, 17]);
    assert.deepEqual(project.maps[1].markers, { deaths: [3950, null], settlement: 3960, end: 3999 });
    const replayed = f.steps() - before;
    console.log(JSON.stringify({ extendSeek: { from: 7900, target: oracle, replayed, peakSnapshots: f.peak() } }));
    assert.ok(replayed <= 141, `only the uncompiled suffix plus at most one fine interval should replay, replayed ${replayed}`);
  } finally { project.dispose(); }
  assert.equal(f.live.size, 0);
});

test('failed extension rolls back world, cursors, markers and the usable simulation prefix', async () => {
  const f = fixture();
  const project = new TasProject(f.adapter, config, identity);
  try {
    await project.importProjectAsync(tape());
    const state = f.state(), saved = project.exportProject();
    const markers = project.maps.map(m => structuredClone(m.markers));
    f.failAt(8005);
    await assert.rejects(project.seekGlobalAsync(8017), /injected replay failure/);
    assert.deepEqual(f.state(), state);
    assert.deepEqual(project.exportProject(), saved);
    assert.deepEqual(project.maps.map(m => m.markers), markers);
    f.failAt(null);
    const before = f.steps();
    await project.seekGlobalAsync(8017);
    assert.equal(f.state().frame, 8017);
    assert.equal(f.steps() - before, 117);
  } finally { project.dispose(); }
  assert.equal(f.live.size, 0);
});

test('idle slices compile a long unopened suffix without moving the cursor or changing input', async () => {
  const f = fixture();
  const project = new TasProject(f.adapter, config, identity);
  const reference = fixture();
  const data = tape();
  data.activeMapIndex = 0;
  const target = 8200;
  try {
    await project.importProjectAsync(data);
    const savedState = f.state();
    const inputs = project.maps.map(m => structuredClone(m.inputs));
    assert.equal(project.cachedFrame, 0);
    // A zero time budget must still make progress, by a single frame per slice.
    assert.deepEqual(project.warmCacheSlice({ budgetMs: 0 }), { worked: 1, done: false });
    assert.deepEqual(f.state(), savedState);
    for (let i = 0; i < target && project.cachedFrame < target; i++) project.warmCacheSlice();
    assert.equal(project.cachedFrame, target);
    assert.deepEqual(f.state(), savedState);
    assert.equal(project.activeMapIndex, 0);
    assert.deepEqual(project.maps.map(m => m.frame), [0, 3900, 0]);
    assert.deepEqual(project.maps.map(m => m.inputs), inputs);
    assert.ok(project._core.checkpoints.size <= 60);
    assert.deepEqual(project.warmCacheSlice(), { worked: 0, done: true });

    const before = f.steps();
    assert.equal(await project.seekGlobalAsync(target), target);
    assert.equal(f.steps() - before, 0);
    reference.adapter.reset(config);
    for (let frame = 0; frame < target; frame++) reference.adapter.step(input(frame));
    assert.deepEqual(f.state(), reference.state());
    console.log(JSON.stringify({ warmSeek: { target, replayed: f.steps() - before, peakSnapshots: f.peak() } }));
  } finally { project.dispose(); }
  assert.equal(f.live.size, 0);
});

test('idle warming neither creates a new map nor retains a stale suffix after an edit', async () => {
  const f = fixture();
  const reference = fixture();
  const project = new TasProject(f.adapter, config, identity);
  const data = tape();
  data.activeMapIndex = 0;
  data.maps = [{ ...data.maps[0], inputs: Array.from({ length: 8000 }, (_, frame) => input(frame)) }];
  try {
    await project.importProjectAsync(data);
    const initial = f.state();
    let result;
    for (let i = 0; i < 8000 && !result?.done; i++) result = project.warmCacheSlice();
    assert.ok(result.done);
    assert.equal(project.maps.length, 1);
    assert.equal(project.inputs.length, 8000);
    assert.deepEqual(f.state(), initial);
    assert.ok(project.cachedFrame < 4000);

    const edited = [5, 4];
    await project.seekGlobalAsync(13);
    project.step(edited);
    assert.equal(project.cachedFrame, 14);
    const editedCursor = f.state();
    for (let i = 0; i < 8000 && project.cachedFrame < 2000; i++) project.warmCacheSlice();
    assert.deepEqual(f.state(), editedCursor);
    assert.equal(project.frame, 14);
    await project.seekGlobalAsync(2000);
    reference.adapter.reset(config);
    for (let frame = 0; frame < 2000; frame++) reference.adapter.step(frame === 13 ? edited : input(frame));
    assert.deepEqual(f.state(), reference.state());
  } finally { project.dispose(); }
  assert.equal(f.live.size, 0);
});
