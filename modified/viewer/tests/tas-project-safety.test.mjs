import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { TasProject } from '../src/tas-project.js';

// Real production WASM, including its RNG and native Laika. No fake map timer.
const bytes = await readFile(new URL('../kf_engine.wasm', import.meta.url));
const identity = { engine: createHash('sha256').update(bytes).digest('hex'), hybrid: 'unused-test-policy' };
const config = { seed: 20261111, controllers: ['manual', 'laika'] };
async function fixture() {
  const e = (await WebAssembly.instantiate(bytes)).instance.exports;
  let handle, metadata;
  const owned = new Set();
  const adapter = {
    reset(c) {
      if (handle) e.kf_free(handle);
      handle = e.kf_new(c.seed, 2);
      metadata = { frame: 0, score: [0, 0], round: 1 };
    },
    capture() { const value = { ptr: e.kf_snapshot(handle), js: structuredClone(metadata) }; owned.add(value); return value; },
    restore(value) { assert.ok(owned.has(value)); assert.equal(e.kf_restore(handle, value.ptr), 1); metadata = structuredClone(value.js); },
    release(value) { assert.ok(owned.delete(value)); e.kf_snapshot_free(value.ptr); },
    roundEnded() { return new Float32Array(e.memory.buffer, e.kf_render_ptr(handle), e.kf_render_len(handle))[14] > 0.5; },
    step(pair) {
      const m = pair[0];
      e.kf_set_input(handle, 0, m & 1 ? 1 : 0, m & 2 ? 1 : 0, m & 4 ? 1 : 0, m & 8 ? 1 : 0, m & 16 ? 1 : 0, 0);
      const flags = e.kf_step(handle);
      const render = new Float32Array(e.memory.buffer, e.kf_render_ptr(handle), e.kf_render_len(handle));
      metadata.frame++; metadata.round = render[9]; metadata.score = [render[10], render[11]];
      return flags;
    },
  };
  const session = new TasProject(adapter, config, identity, { checkpointInterval: 17, maxCheckpoints: 6 });
  return {
    session,
    state() { return { render: Array.from(new Uint32Array(e.memory.buffer, e.kf_render_ptr(handle), e.kf_render_len(handle))), metadata: structuredClone(metadata) }; },
    close() { session.dispose(); assert.equal(owned.size, 0); e.kf_free(handle); handle = null; },
  };
}
const action = frame => [((frame % 60 < 24) ? 1 : 0) | ((frame % 90 < 25) ? 4 : 0) | ((frame % 13 === 0) ? 16 : 0), 0];

test('global scrub locates natural map seams; local playback stops on settlement before NewRound', async () => {
  const f = await fixture();
  try {
    const refs = new Map();
    const starts = [0];
    const settlements = [];
    f.session.beginTransaction('whole match');
    for (let i = 0; i < 335; i++) {
      const flags = f.session.step(action(i));
      if (flags & 64) settlements.push(i + 1);
      if (flags & 1) starts.push(i + 1);
      if (flags & 65 || [0, 148, 149, 150, 310, 334].includes(i)) refs.set(i + 1, f.state());
    }
    f.session.endTransaction();
    assert.deepEqual(starts, [0, 150, 311]);
    assert.ok(settlements[0] < starts[1]);
    const log = f.session.maps.map(m => structuredClone(m.inputs));
    const { segments, length, provisional } = f.session.globalTimeline();
    assert.equal(length, 335);
    assert.equal(provisional, false);
    assert.deepEqual(segments.map(s => s.start), starts);
    for (const [i, expected] of refs) {
      assert.equal(await f.session.seekGlobalAsync(i), i);
      assert.deepEqual(f.state(), expected);
      assert.equal(f.session.frame, i - starts.filter(start => start <= i).at(-1));
    }
    await f.session.seekGlobalAsync(0);
    while (f.session.replayStep({ roundOnly: true })) {}
    assert.equal(f.session.activeMapIndex, 0);
    assert.equal(f.session.frame, settlements[0]);
    assert.deepEqual(f.state(), refs.get(settlements[0]));
    assert.deepEqual(f.session.maps.map(m => m.inputs), log);
    console.log(JSON.stringify({ globalStarts: starts, settlements, localStopped: f.session.frame }));
  } finally { f.close(); }
});

test('start next recording after settlement preserves both tapes and supports padding cursors across reload', async () => {
  const f = await fixture(), restored = await fixture();
  try {
    f.session.beginTransaction('record through settlement');
    for (let i = 0; i < 1000 && !f.session.roundEnded; i++) f.session.step(action(i));
    f.session.endTransaction();
    assert.ok(f.session.roundEnded);
    const settled = f.session.exportProject();
    const at = f.session.frame;
    assert.equal(await f.session.advanceToNextMap(), 1);
    assert.equal(f.session.frame, 0);
    const end = f.session.globalTimeline().frame;
    assert.equal(end, 150);
    assert.equal(f.session.maps[0].paddingFrames, end - at);
    assert.deepEqual(f.session.maps[0].inputs, settled.maps[0].inputs);
    await f.session.undo();
    assert.deepEqual(f.session.exportProject(), settled);
    await f.session.redo();
    const pad = at + 2;
    assert.ok(pad < end - 1);
    await f.session.seekGlobalAsync(pad);
    const snapshot = f.state();
    const saved = f.session.exportProject();
    assert.equal(saved.maps[0].frame, pad);
    assert.equal(saved.maps[0].inputs.length, at);
    await restored.session.importProjectAsync(saved);
    assert.deepEqual(restored.state(), snapshot);
    assert.equal(restored.session.globalTimeline().frame, pad);
    await restored.session.reconfigure({ ...config, seed: 42 });
    assert.equal(restored.session.config.seed, 42);
    assert.deepEqual(restored.session.maps.map(m => m.inputs), saved.maps.map(m => m.inputs));
    await restored.session.undo();
    assert.deepEqual(restored.state(), snapshot);
    while (restored.session.replayStep()) {}
    assert.equal(restored.session.activeMapIndex, 1);
    assert.equal(restored.session.globalTimeline().frame, end);
    assert.deepEqual(restored.session.maps[0].inputs, settled.maps[0].inputs);
    await f.session.seekGlobalAsync(pad);
    f.session.edit(pad, [16, 0]);
    assert.deepEqual(f.session.inputs.slice(at), [[0, 0], [0, 0], [16, 0]]);
    assert.equal(f.session.globalTimeline().provisional, true);
    const nextStart = f.session.globalTimeline().segments[1].start;
    await f.session.seekGlobalAsync(nextStart);
    assert.equal(f.session.activeMapIndex, 1);
    assert.equal(f.session.globalTimeline().frame, end);
    assert.equal(f.session.globalTimeline().provisional, false);
    const beforeFailure = f.state();
    const beforeCursor = f.session.globalTimeline().frame;
    await assert.rejects(f.session.seekGlobalAsync(4, { onProgress() { throw new Error('cancel seek'); } }), /cancel seek/);
    assert.deepEqual(f.state(), beforeFailure);
    assert.equal(f.session.globalTimeline().frame, beforeCursor);
  } finally { restored.close(); f.close(); }
});

test('real WASM successful neutral padding remains exportable and roundtrips exactly', async () => {
  const f = await fixture(), second = await fixture();
  try {
    const project = f.session.exportProject();
    // One input cannot end a real match. Later-map navigation must use neutral
    // padding and preserve that one-frame tape, not borrow map 2 inputs.
    project.maps = [
      { id: 'map-1', inputs: [[0, 0]], frame: 0 },
      { id: 'map-2', inputs: [[17, 0], [5, 0]], frame: 2 },
    ];
    project.activeMapIndex = 1;
    await f.session.importProjectAsync(project);
    assert.equal(f.session.activeMapIndex, 1);
    assert.equal(f.session.frame, 2);
    assert.ok(f.session.maps[0].paddingFrames > 0, 'must genuinely have used neutral padding');
    assert.deepEqual(f.session.maps.map(m => m.inputs), project.maps.map(m => m.inputs));
    assert.ok(f.session.maps.every(m => m.frame <= m.inputs.length));
    const exported = f.session.exportProject();
    await second.session.importProjectAsync(exported);
    assert.deepEqual(second.state(), f.state(), 'IEEE render, cumulative scores, frame and round survive padding roundtrip');
    assert.deepEqual(second.session.exportProject(), exported);
    console.log(JSON.stringify({ successfulPadding: { count: exported.maps[0].paddingFrames, endFrame: exported.maps[0].endFrame, score: f.state().metadata.score } }));
  } finally { second.close(); f.close(); }
});

test('real WASM project seed change preserves all map tapes including retained future input', async () => {
  const f = await fixture();
  try {
    f.session.beginTransaction('record');
    for (let i = 0; i < 335; i++) f.session.step(action(i), { silent: true });
    f.session.endTransaction();
    const before = f.session.exportProject();
    assert.equal(before.maps.length, 3);
    await f.session.reconfigure({ ...config, seed: 42 });
    assert.equal(f.session.config.seed, 42);
    assert.deepEqual(f.session.maps.map(m => m.inputs), before.maps.map(m => m.inputs));
    assert.equal(f.session.activeMapIndex, before.activeMapIndex);
    assert.ok(f.session.frame <= f.session.length);
    const changed = f.session.exportProject();
    await f.session.undo();
    assert.deepEqual(f.session.exportProject(), before);
    await f.session.redo();
    assert.deepEqual(f.session.exportProject(), changed);
  } finally { f.close(); }
});

test('real WASM early map end clamps the old cursor without discarding later tape entries', async () => {
  const f = await fixture(), second = await fixture();
  try {
    const project = f.session.exportProject();
    // Actual seeded Laika ends this battle before input frame 999. Retained
    // trailing inputs are intentional so a later edit can make them usable.
    project.maps[0].inputs = Array.from({ length: 1000 }, (_, i) => action(i));
    project.maps[0].frame = 999;
    await f.session.importProjectAsync(project);
    assert.ok(f.session.cursorClamped, 'fixture must cross a true natural map end');
    assert.equal(f.session.activeMapIndex, 0);
    assert.equal(f.session.frame, f.session.maps[0].endFrame - 1);
    assert.deepEqual(f.session.maps[0].inputs, project.maps[0].inputs);
    assert.ok(f.session.frame < 999);
    const clamped = f.session.exportProject();
    await second.session.importProjectAsync(clamped);
    assert.deepEqual(second.state(), f.state());
    assert.deepEqual(second.session.maps[0].inputs, project.maps[0].inputs);
    console.log(JSON.stringify({ earlyBoundary: { requested: 999, actual: f.session.frame, tape: f.session.length } }));
  } finally { second.close(); f.close(); }
});
