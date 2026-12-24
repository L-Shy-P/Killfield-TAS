import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { TasSession } from '../src/tas.js';
import { TasProject, mapSeed } from '../src/tas-project.js';

const bytes = await readFile(new URL('../kf_engine.wasm', import.meta.url));
const identity = { engine: createHash('sha256').update(bytes).digest('hex'), hybrid: 'unused-test-policy' };
const config = { seed: 20261111, controllers: ['manual', 'laika'] };

async function fixture(Class = TasProject, options = {}) {
  const e = (await WebAssembly.instantiate(bytes)).instance.exports;
  let handle;
  let metadata;
  const allocated = new Set();
  const trace = [];
  let fail = false;
  const render = () => new Float32Array(e.memory.buffer, e.kf_render_ptr(handle), e.kf_render_len(handle));
  const adapter = {
    reset(c) {
      if (handle) e.kf_free(handle);
      handle = e.kf_new(mapSeed(c, 0), c.controllers.reduce((n, ai, seat) => n | (ai === 'laika' ? 1 << seat : 0), 0));
      c.controllers.forEach((ai, seat) => { if (ai === 'killfield') e.kf_attach_mpc(handle, seat, seat ? 11 : 7, 128, c.controllers[1 - seat] === 'laika' ? 0 : 1); });
      metadata = { config: structuredClone(c), frame: 0, round: 1, score: [0, 0] };
    },
    capture() { const s = { engine: e.kf_snapshot(handle), js: structuredClone(metadata) }; allocated.add(s); return s; },
    restore(s) { assert.ok(allocated.has(s)); assert.equal(e.kf_restore(handle, s.engine), 1); metadata = structuredClone(s.js); },
    release(s) { assert.ok(allocated.delete(s), 'snapshot released once'); e.kf_snapshot_free(s.engine); },
    step(inputs) {
      if (fail) { fail = false; throw new Error('injected engine fault'); }
      metadata.config.controllers.forEach((ai, seat) => {
        if (ai !== 'manual') return;
        const m = inputs[seat];
        e.kf_set_input(handle, seat, m & 1 ? 1 : 0, m & 2 ? 1 : 0, m & 4 ? 1 : 0, m & 8 ? 1 : 0, m & 16 ? 1 : 0, 0);
      });
      const flags = metadata.config.mapSeeds ? e.kf_tas_step(handle, mapSeed(metadata.config, metadata.round)) : e.kf_step(handle);
      const r = render();
      metadata.frame++;
      metadata.round = r[9]; metadata.score = [r[10], r[11]];
      trace.push({ frame: metadata.frame, inputs: structuredClone(inputs), flags });
      return flags;
    },
    roundEnded: () => render()[14] > 0.5,
    roundTail: () => e.kf_tas_round_tail(handle),
    deadSeats: () => {
      const r = render(), base = 138 + r[5] * 4;
      return [0, 1].filter(seat => r[base + seat * 6 + 3] < 0.5);
    },
    ammo: () => [e.kf_tas_ammo(handle, 0), e.kf_tas_ammo(handle, 1)],
  };
  const session = new Class(adapter, config, identity, { checkpointInterval: 17, maxCheckpoints: 6, ...options });
  return {
    session, adapter, trace, allocated,
    failNext() { fail = true; },
    observe() {
      const ptr = e.kf_render_ptr(handle), len = e.kf_render_len(handle);
      const buffer = Array.from(new Uint32Array(e.memory.buffer, ptr, len));
      return { buffer, js: structuredClone(metadata) };
    },
    close() { session.dispose(); assert.equal(allocated.size, 0); e.kf_free(handle); handle = null; },
  };
}

const action = frame => [((frame % 60 < 24) ? 1 : 0) | ((frame % 90 < 25) ? 4 : 0) | ((frame % 13 === 0) ? 16 : 0), 0];

test('real WASM v1 splits at natural map boundaries with exact world and continuous scores; v2 roundtrips', async () => {
  const legacy = await fixture(TasSession);
  const imported = await fixture();
  let rounds = 0;
  let tail = 0;
  const starts = [0];
  for (let frame = 0; frame < 3000; frame++) {
    const flags = legacy.session.step(action(frame), { silent: true });
    if (flags & 1) { starts.push(frame + 1); rounds++; }
    if (rounds >= 2 && ++tail === 25) break;
  }
  assert.ok(rounds >= 2, 'must actually finish two real WASM maps');
  assert.ok(legacy.observe().js.score.reduce((a, b) => a + b, 0) >= 1, 'actual engine must have scored a winner');
  const v1 = legacy.session.exportProject();
  const expected = legacy.observe();
  await imported.session.importProjectAsync(v1);
  assert.deepEqual(imported.observe(), expected, 'v1 migration preserves every render IEEE word, seed/RNG path, scores and cursor');
  assert.equal(imported.session.maps.length, starts.length);
  for (let i = 0; i < starts.length; i++) assert.deepEqual(imported.session.maps[i].inputs, v1.inputs.slice(starts[i], starts[i + 1]));
  assert.equal(imported.session.totalFrames, v1.inputs.length);
  const localTail = v1.inputs.length - starts.at(-1);
  assert.equal(imported.session.frame, localTail);
  assert.equal(imported.session.replayStep(), false, 'replay tail cannot append or overwrite');
  const exported = imported.session.exportProject();
  assert.equal(exported.version, 2);
  const second = await fixture();
  await second.session.importProjectAsync(exported);
  assert.deepEqual(second.observe(), expected);
  console.log(JSON.stringify({ tasProjectNatural: { starts, totalFrames: v1.inputs.length, localFrame: localTail, scores: expected.js.score } }));
  second.close(); imported.close(); legacy.close();
});

test('real WASM grouped recording, edit, import and New project support full undo/redo and retained slots', async () => {
  const f = await fixture();
  f.session.beginTransaction('one recording');
  f.session.beginTransaction('nested UI wrapper');
  for (let i = 0; i < 90; i++) f.session.step(action(i), { silent: true });
  f.session.endTransaction(); f.session.endTransaction();
  assert.equal(f.session.canUndo, true);
  const recorded = f.observe();
  const tape = f.session.exportProject();
  await f.session.undo();
  assert.equal(f.session.totalFrames, 0);
  assert.equal(f.session.canUndo, false, 'entire recording is one undo');
  await f.session.redo();
  assert.deepEqual(f.observe(), recorded);
  assert.deepEqual(f.session.exportProject(), tape);
  f.session.saveSlot('1');
  const beforeNew = f.session.exportProject();
  await f.session.newProject({ ...config, seed: 19 });
  assert.equal(f.session.totalFrames, 0);
  assert.equal(f.session.hasSlot('1'), true);
  await f.session.undo();
  assert.deepEqual(f.session.exportProject(), beforeNew);
  assert.deepEqual(f.observe(), recorded);
  await f.session.redo();
  assert.equal(f.session.config.seed, 19);
  await f.session.loadSlot('1');
  assert.deepEqual(f.observe(), recorded);
  const beforeEdit = f.session.exportProject();
  await f.session.seekAsync(20);
  f.session.edit(20, [31, 0]);
  await f.session.undo();
  assert.deepEqual(f.session.inputs, beforeEdit.maps[0].inputs);
  assert.equal(f.session.frame, 20, 'undo restores cursor at the edit trigger');
  f.close();
});

test('real WASM earlier-map edits never consume a later map tape; failed neutral padding is atomic', async () => {
  const f = await fixture();
  f.session.beginTransaction('record across maps');
  for (let frame = 0; frame < 2000; frame++) {
    f.session.step(action(frame), { silent: true });
    if (f.session.maps.length >= 2 && f.session.frame >= 30) break;
  }
  f.session.endTransaction();
  assert.ok(f.session.maps.length >= 2);
  const later = structuredClone(f.session.maps[1].inputs);
  await f.session.selectMap(0);
  await f.session.seekAsync(0);
  f.session.beginTransaction('change earlier map');
  for (let i = 0; i < f.session.length; i++) f.session.edit(i, [0, 0]);
  f.session.endTransaction();
  f.trace.length = 0;
  await f.session.selectMap(1);
  assert.deepEqual(f.session.maps[1].inputs, later);
  const boundary = f.trace.findIndex(t => t.flags & 1);
  assert.ok(boundary >= 0, 'rebuild crosses an actual NewRound');
  assert.ok(boundary + 1 < f.trace.length, 'fixture must really execute a later-map input');
  assert.deepEqual(f.trace[boundary + 1].inputs, later[0], 'later map begins with its own first input');
  const before = f.session.exportProject(), world = f.observe(), count = f.allocated.size;
  const bad = structuredClone(before);
  bad.config.controllers = ['manual', 'manual'];
  bad.maps = [{ id: 'map-1', inputs: [[0, 0]], frame: 0 }, { id: 'map-2', inputs: [], frame: 0 }];
  bad.activeMapIndex = 1;
  f.session.maxPaddingFrames = 4;
  await assert.rejects(f.session.importProjectAsync(bad), /中性补帧/);
  assert.deepEqual(f.session.exportProject(), before);
  assert.deepEqual(f.observe(), world);
  assert.equal(f.allocated.size, count);
  f.close();
});

test('real WASM single-write failure restores original tape, state, history and ownership', async () => {
  const f = await fixture();
  for (let i = 0; i < 8; i++) f.session.step(action(i), { silent: true });
  const project = f.session.exportProject(), world = f.observe();
  f.failNext();
  assert.throws(() => f.session.step([31, 0]), /injected engine fault/);
  assert.deepEqual(f.session.exportProject(), project);
  assert.deepEqual(f.observe(), world);
  assert.equal(f.session.canUndo, true);
  f.close();
});

test('changing only the first seed preserves the second maze, inputs, and real round markers', async () => {
  const f = await fixture();
  const { session } = f;
  try {
    await session.newProject({ seed: 20261111, controllers: ['laika', 'laika'], mapSeeds: [null, 12345] });
    const data = session.exportProject();
    data.maps[0].inputs = Array.from({ length: 800 }, () => [0, 0]);
    data.maps.push({ id: 'map-2', frame: 0, inputs: [[16, 0], [8, 0]] });
    data.activeMapIndex = 1;
    await session.importProjectAsync(data);
    const geometry = () => {
      const b = f.observe().buffer;
      return b.slice(138, 138 + new Float32Array(Uint32Array.from(b.slice(5, 6)).buffer)[0] * 4);
    };
    const mapTwo = geometry();
    assert.ok(mapTwo.length > 0);
    assert.equal(mapSeed(session.config, 1), 12345);
    const first = session.maps[0];
    assert.ok(first.endFrame < first.length);
    assert.ok(first.markers.deaths.some(frame => frame < first.markers.settlement));
    assert.equal(first.markers.end, first.endFrame - 1);
    assert.ok(first.markers.settlement < first.markers.end);
    assert.equal(session.ammo[0], session.ammo[1]);
    const nextStart = f.trace.findIndex(step => step.flags & 1);
    assert.equal(f.trace[nextStart].frame, first.endFrame);
    assert.equal(nextStart, f.trace.length - 1);
    assert.deepEqual(session.inputs, [[16, 0], [8, 0]]);

    await session.selectMap(0);
    await session.seekAsync(0);
    const oldFirst = geometry();
    await session.setMapSeed(20261110);
    assert.notDeepEqual(geometry(), oldFirst);
    assert.equal(mapSeed(session.config, 1), 12345);
    await session.selectMap(1);
    assert.deepEqual(geometry(), mapTwo);
    assert.deepEqual(session.inputs, [[16, 0], [8, 0]]);
    assert.equal(session.maps[0].inputs.length, 800);
    assert.equal(session.frame, 0);
    const snapshot = session.exportProject();
    assert.equal(snapshot.version, 3);
    const state = f.observe();
    await session.importProjectAsync(snapshot);
    assert.deepEqual(f.observe(), state);
    console.log(JSON.stringify({seededMap: {unused: 800 - session.maps[0].markers.settlement, ...session.maps[0].markers}}));
  } finally { f.close(); }
});

test('the end marked at settlement matches the final old-map frame and ammo follows rewind', async () => {
  const f = await fixture();
  const { session } = f;
  try {
    const initialAmmo = session.ammo[0];
    session.step([16, 0], { silent: true });
    assert.equal(session.ammo[0], initialAmmo - 1);
    await session.seekAsync(0);
    assert.equal(session.ammo[0], initialAmmo);
    session.beginTransaction('play to settlement');
    for (let i = 0; i < 3000 && !session.roundEnded; i++) session.step(action(i), { silent: true });
    session.endTransaction();
    assert.equal(session.markers.settlement, session.frame);
    const end = session.markers.end;
    const length = session.length;
    assert.ok(end > length);
    await session.seekAsync(end);
    assert.equal(session.frame, end);
    assert.equal(session.length, length, 'the frozen tail adds no recorded input');
    assert.equal(session.replayStep(), false, 'the final map stops at the end marker');
    await session.advanceToNextMap();
    assert.equal(session.maps[0].endFrame - 1, end);
    assert.equal(session.frame, 0);
    assert.equal(session.length, 0);
  } finally { f.close(); }
});

test('explicit forward crosses only the final frame and begins the next map at frame zero', async () => {
  const f = await fixture();
  const { session } = f;
  try {
    await session.newProject({ ...config, mapSeeds: [config.seed, 123456] });
    assert.equal(session.canStepIntoNextMap, false);
    assert.equal(await session.stepIntoNextMap(), false);
    session.beginTransaction('record through settlement');
    for (let i = 0; i < 3000 && !session.roundEnded; i++) session.step(action(i), { silent: true });
    session.endTransaction();
    assert.equal(session.frame, session.markers.settlement);
    assert.ok(session.markers.end > session.frame);
    assert.equal(session.canStepIntoNextMap, false);
    assert.equal(await session.stepIntoNextMap(), false);

    const end = session.markers.end;
    await session.seekAsync(end - 1);
    assert.equal(await session.stepIntoNextMap(), false);
    assert.equal(session.replayStep(), true);
    assert.equal(session.frame, end);
    assert.equal(session.replayStep({ roundOnly: true }), false);
    assert.equal(session.activeMapIndex, 0);
    assert.equal(session.canStepIntoNextMap, true);
    const previous = session.exportProject();
    const lastFrame = f.observe();
    const markers = structuredClone(session.markers);

    f.failNext();
    await assert.rejects(session.stepIntoNextMap(), /injected engine fault/);
    assert.deepEqual(f.observe(), lastFrame);
    assert.deepEqual(session.exportProject(), previous);
    assert.deepEqual(session.markers, markers);
    assert.equal(session.canStepIntoNextMap, true);

    f.trace.length = 0;
    assert.equal(await session.stepIntoNextMap(), true);
    assert.equal(session.activeMapIndex, 1);
    assert.equal(session.frame, 0);
    assert.deepEqual(f.trace.map(({ inputs, flags }) => ({ inputs, newRound: flags & 1 })), [{ inputs: [0, 0], newRound: 1 }]);
    assert.deepEqual(session.maps[0].inputs, previous.maps[0].inputs);
    assert.deepEqual(session.inputs, []);
    assert.deepEqual(f.observe().js.score, lastFrame.js.score);
    assert.equal(f.observe().js.round, lastFrame.js.round + 1);
    const nextStart = f.observe();

    await session.undo();
    assert.deepEqual(session.exportProject(), previous);
    assert.deepEqual(f.observe(), lastFrame);
    await session.redo();
    assert.deepEqual(f.observe(), nextStart);

    session.step([1, 0], { silent: true });
    session.step([16, 0], { silent: true });
    const nextInputs = structuredClone(session.inputs);
    await session.selectMap(0);
    await session.seekAsync(end);
    assert.equal(session.maps[1].frame, 2);
    assert.equal(await session.stepIntoNextMap(), true);
    assert.equal(session.maps.length, 2);
    assert.equal(session.frame, 0);
    assert.deepEqual(session.inputs, nextInputs);
    assert.deepEqual(f.observe(), nextStart);
  } finally { f.close(); }
});

test('map-start seek ignores remembered per-map cursors and supports recomputing a provisional start', async () => {
  const f = await fixture();
  const { session } = f;
  try {
    const starts = [f.observe()];
    session.beginTransaction('record across maps');
    for (let i = 0; i < 2000; i++) {
      const flags = session.step(action(i), { silent: true });
      if (flags & 1) starts.push(f.observe());
      if (session.activeMapIndex === 1 && session.frame >= 3) break;
    }
    session.endTransaction();
    assert.equal(starts.length, 2);
    assert.equal(session.frame, 3);
    assert.equal(await session.seekMapStart(0), 0);
    assert.equal(session.activeMapIndex, 0);
    assert.deepEqual(f.observe(), starts[0]);
    assert.equal(session.maps[1].frame, 3);
    const nextTape = structuredClone(session.maps[1].inputs);

    await session.reconfigure(session.config); // Keep the same tapes and invalidate the compiled seam.
    assert.equal(session.globalTimeline().provisional, true);
    assert.equal(await session.seekMapStart(1), 0);
    assert.equal(session.activeMapIndex, 1);
    assert.deepEqual(f.observe(), starts[1]);
    assert.deepEqual(session.inputs, nextTape);
    await assert.rejects(session.seekMapStart(2), /Map out of range/);
    assert.deepEqual(f.observe(), starts[1]);
  } finally { f.close(); }
});

test('explicit frozen stepping preserves the tape and finds the final frame without a tail hint', async () => {
  let reference;
  for (const withHint of [true, false]) {
    const f = await fixture();
    const { session } = f;
    try {
      if (!withHint) delete f.adapter.roundTail;
      assert.equal(session.stepFrozenFrame(), false);
      session.beginTransaction('record through settlement');
      for (let i = 0; i < 3000 && !session.roundEnded; i++) session.step(action(i), { silent: true });
      session.endTransaction();
      assert.equal(session.frame, session.markers.settlement);
      assert.notEqual(session.markers.end === null, withHint);
      const initial = session.exportProject();
      let steps = 0;
      while (session.stepFrozenFrame()) {
        assert.equal(session.frame, initial.maps[0].frame + ++steps);
        assert.equal(session.maps.length, 1);
        assert.ok(steps < 120);
      }
      assert.ok(steps > 0);
      assert.equal(session.markers.end, session.frame);
      assert.equal(session.canStepIntoNextMap, true);
      assert.deepEqual(session.inputs, initial.maps[0].inputs);
      const end = f.observe();
      if (withHint) reference = end;
      else assert.deepEqual(end, reference);
      assert.equal(await session.stepIntoNextMap(), true);
      assert.equal(session.activeMapIndex, 1);
      assert.equal(session.frame, 0);
    } finally { f.close(); }
  }
});

test('a recorded red/black pairing is presentation only: identical world, tape and action cache', async () => {
  const plain = await fixture();
  const swapped = await fixture();
  try {
    for (let i = 0; i < 120; i++) plain.session.step(action(i), { silent: true });
    const tape = plain.session.exportProject();
    const expected = plain.observe();
    // Play records the human on seat 1 as red and the opponent on seat 0 as black.
    const recorded = { ...tape, config: { ...tape.config, roles: ['black', 'red'] } };
    await swapped.session.importProjectAsync(recorded, { actionCache: plain.session.exportActionCache() });

    // The engine keys spawn cells and random draws off the seat index, so the
    // pairing must never move a single bit of the simulation.
    assert.deepEqual(swapped.observe().buffer, expected.buffer, 'swapping the displayed roles changes no render word');
    assert.deepEqual(swapped.observe().js.score, expected.js.score);
    assert.deepEqual(swapped.observe().js.frame, expected.js.frame);
    assert.deepEqual(swapped.observe().js.round, expected.js.round);
    assert.deepEqual(swapped.session.inputs, plain.session.inputs);
    assert.deepEqual(swapped.session.exportActionCache(), plain.session.exportActionCache());
    assert.deepEqual(swapped.session.roles, ['black', 'red']);
    assert.equal(swapped.session.isRedSeat(1), true);
    assert.equal(swapped.session.isRedSeat(0), false);
    assert.equal(swapped.session.seatForRole('red'), 1);
    assert.equal(swapped.session.seatForRole('black'), 0);
    assert.deepEqual(plain.session.roles, ['red', 'black']);
    // A default pairing is not persisted, so legacy files keep their exact bytes.
    assert.equal(Object.hasOwn(plain.session.exportProject().config, 'roles'), false);
    // Round-tripping keeps the recorded pairing.
    assert.deepEqual(swapped.session.exportProject().config.roles, ['black', 'red']);
  } finally { plain.close(); swapped.close(); }
});

test('undo and redo stay exact across a deep history with lazy serialization', async () => {
  const f = await fixture();
  const { session } = f;
  try {
    session.beginTransaction('record');
    for (let i = 0; i < 400; i++) session.step(action(i), { silent: true });
    session.endTransaction();

    const states = [f.observe()];
    const tapes = [session.exportProject()];
    // Recording crossed several rounds, so edit inside the map the cursor ended
    // on rather than at an absolute frame that may belong to an earlier one.
    const tail = session.length;
    for (let i = 0; i < 8; i++) {
      const frame = Math.max(0, tail - 2 - i);
      session.beginTransaction('edit ' + i);
      session.edit(frame, [31, 0]);
      session.endTransaction();
      states.push(f.observe());
      tapes.push(session.exportProject());
    }
    assert.equal(session._undo.length, 9, 'one recording plus eight edits');

    // Each undo removes the last edit, so the first undo lands on states[7] and
    // the eighth on states[0]. The recording itself stays undoable after that.
    for (let i = 7; i >= 0; i--) {
      await session.undo();
      assert.deepEqual(f.observe().buffer, states[i].buffer, `undo to step ${i} restores the exact world`);
      assert.deepEqual(session.exportProject(), tapes[i], `undo to step ${i} restores the exact tape`);
    }
    assert.equal(session.canUndo, true, 'the recording itself is still undoable');
    for (let i = 1; i <= 8; i++) {
      await session.redo();
      assert.deepEqual(f.observe().buffer, states[i].buffer, `redo to step ${i} restores the exact world`);
      assert.deepEqual(session.exportProject(), tapes[i], `redo to step ${i} restores the exact tape`);
    }
    assert.equal(session.canRedo, false);

    // A history entry keeps its parsed snapshot, so undo never re-parses.
    const entry = session._undo.at(-1);
    assert.ok(entry.data, 'entries carry the parsed snapshot');
    assert.equal(entry.text, null, 'and defer serialization until the budget needs it');
    assert.ok(session._entryBytes(entry) > 0);
    assert.equal(typeof entry.text, 'string');
  } finally { f.close(); }
});

test('an invalid role mapping is rejected before any simulation runs', async () => {
  for (const roles of [['red', 'red'], ['black', 'black'], ['red'], ['red', 'blue'], 'red']) {
    const f = await fixture();
    try {
      assert.throws(() => new TasSession(f.adapter, { ...config, roles }, identity, { checkpointInterval: 17, maxCheckpoints: 6 }),
        /阵营显示映射无效/);
    } finally { f.close(); }
  }
});

test('resetActiveMapFromCurrentState clears non-writable actions/markers and re-anchors checkpoint 0', async () => {
  const f = await fixture();
  const { session } = f;
  try {
    session.step([16, 0], { silent: true });
    session.step([8, 0], { silent: true });
    assert.equal(session.maps[0].inputs.length, 2);
    assert.equal(session.frame, 2);
    // Simulate engine state mutation (e.g. applying a custom maze live).
    const liveBefore = f.observe().buffer.slice();
    session.resetActiveMapFromCurrentState({ clearInputs: true });
    assert.equal(session.maps[0].inputs.length, 0);
    assert.equal(session.maps[0].actions.length, 0);
    assert.deepEqual(session.maps[0].markers, { deaths: [null, null], settlement: null, end: null });
    assert.equal(session.frame, 0);
    assert.equal(session.canUndo, false);
    assert.deepEqual(f.observe().buffer, liveBefore);
    session.step([4, 0], { silent: true });
    await session.seekAsync(0);
    assert.deepEqual(f.observe().buffer, liveBefore);
  } finally { f.close(); }
});

test('undoing frame 0 reuses the live TasSession instead of resetting WASM', async () => {
  const f = await fixture();
  const { session } = f;
  try {
    const coreBefore = session._core;
    session.step([16, 0], { silent: true });
    assert.equal(session.frame, 1);
    assert.equal(await session.undo(), true);
    assert.equal(session.frame, 0);
    assert.equal(session.length, 0);
    assert.equal(session._core, coreBefore, 'frame-0 undo must reuse core so custom mazes & AI runtimes survive');
    assert.equal(await session.redo(), true);
    assert.equal(session.frame, 1);
    assert.equal(session.length, 1);
    assert.equal(session._core, coreBefore);
  } finally { f.close(); }
});
