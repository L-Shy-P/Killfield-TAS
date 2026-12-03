import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const source = process.env.KF_TAS_SEEK_SRC
  ? pathToFileURL(resolve(process.env.KF_TAS_SEEK_SRC) + '/')
  : new URL('../src/', import.meta.url);
const { TasProject } = await import(new URL('tas-project.js', source));
const config = { seed: 123, controllers: ['manual', 'manual'] };
const identity = { engine: 'test', hybrid: 'unused' };

async function fixture(initial = 7900) {
  const held = new Set();
  let state, steps = 0, expensiveFrame = null;
  const adapter = {
    reset() { state = { frame: 0, score: 0 }; },
    capture() { const saved = { ...state }; held.add(saved); return saved; },
    release(saved) { assert.ok(held.delete(saved)); },
    restore(saved) { assert.ok(held.has(saved)); state = { ...saved }; },
    step() {
      steps++;
      state.frame++;
      if (state.frame === expensiveFrame) {
        const until = performance.now() + 18;
        while (performance.now() < until) { /* Force a real yield for the cancellation probe. */ }
      }
      if (state.frame % 4000 === 0) { state.score++; return 1; }
      if (state.frame % 4000 === 3960) return 64;
      return 0;
    },
    roundTail: () => 40,
  };
  const session = new TasProject(adapter, config, identity);
  await session.importProjectAsync({
    format: 'killfield-tas', version: 2, fps: 25, config, identity,
    activeMapIndex: Math.floor(initial / 4000),
    maps: [4000, 4000, 200].map((length, i) => ({
      id: `map-${i + 1}`, frame: Math.max(0, Math.min(initial - i * 4000, length)),
      inputs: Array.from({ length }, () => [0, 0]),
    })),
  });
  return {
    session, state: () => ({ ...state }), calls: () => steps,
    stall(frame) { expensiveFrame = frame; },
    close() { session.dispose(); assert.equal(held.size, 0); },
  };
}

test('global seek aborted during a real yield after entering a temporary map restores all committed state', async () => {
  const f = await fixture(25);
  try {
    const before = f.session.exportProject();
    const state = f.state();
    const markers = f.session.maps.map(item => structuredClone(item.markers));
    f.stall(4005);
    const controller = new AbortController();
    await assert.rejects(f.session.seekGlobalAsync(8017, {
      signal: controller.signal,
      onProgress(at) {
        if (at >= 4005) setTimeout(() => controller.abort(), 0);
      },
    }), { name: 'AbortError' });
    assert.deepEqual(f.state(), state);
    assert.deepEqual(f.session.exportProject(), before);
    assert.deepEqual(f.session.maps.map(item => item.markers), markers);
    assert.equal(await f.session.seekGlobalAsync(4010), 4010);
    assert.deepEqual(f.state(), { frame: 4010, score: 1 });
  } finally { f.close(); }
});

test('warm global seeks accept pre-aborted signals and preserve world on final callback cancellation', async () => {
  const f = await fixture();
  try {
    const before = f.session.exportProject();
    const state = f.state();
    const early = new AbortController();
    early.abort();
    await assert.rejects(f.session.seekGlobalAsync(7900, { signal: early.signal }), { name: 'AbortError' });
    const working = new AbortController();
    await assert.rejects(f.session.seekGlobalAsync(6999, {
      signal: working.signal, onProgress() { working.abort(); },
    }), { name: 'AbortError' });
    assert.deepEqual(f.state(), state);
    assert.deepEqual(f.session.exportProject(), before);
  } finally { f.close(); }
});

test('global extension reports absolute progress and finishes at the actual absolute cursor', async () => {
  const f = await fixture();
  try {
    const progress = [];
    f.stall(7970);
    const target = await f.session.seekGlobalAsync(8017, { onProgress(...sample) { progress.push(sample); } });
    assert.equal(target, 8017);
    assert.ok(progress.length >= 2);
    assert.ok(progress.every(([frame, goal]) => frame >= 7900 && frame <= goal));
    assert.deepEqual(progress.at(-1), [8017, 8017]);
  } finally { f.close(); }
});

test('nearby global targets bookmark actual expensive rewind work for repeated seeks', async () => {
  const f = await fixture();
  try {
    await f.session.seekGlobalAsync(7000);
    const pending = f.calls();
    await f.session.seekGlobalAsync(6999);
    const first = f.calls() - pending;
    await f.session.seekGlobalAsync(7000);
    const next = f.calls();
    await f.session.seekGlobalAsync(6999);
    const second = f.calls() - next;
    console.log(JSON.stringify({ nearbyWarmGlobalSeek: { first, second } }));
    assert.ok(first > 25, `fixture must actually restore a far sparse checkpoint: ${first}`);
    assert.equal(second, 0);
  } finally { f.close(); }
});
