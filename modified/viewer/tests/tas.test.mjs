import test from "node:test";
import assert from "node:assert/strict";
import { TasSession } from "../src/tas.js";

const identity = { engine: "test-engine", hybrid: "test-policy" };
const config = { seed: 1234, controllers: ["manual", "laika"] };

function fixture(options) {
  let state;
  let calls = 0;
  const allocated = new Set();
  const adapter = {
    reset(c) { state = { rng: c.seed, frame: 0, x: 0, queue: [], score: [0, 0] }; },
    capture() {
      const snap = structuredClone(state);
      allocated.add(snap);
      return snap;
    },
    restore(snap) { assert.ok(allocated.has(snap)); state = structuredClone(snap); },
    release(snap) { assert.ok(allocated.delete(snap), "release each owned snapshot exactly once"); },
    step(input, { silent }) {
      calls++;
      state.rng = (Math.imul(state.rng, 1664525) + 1013904223) >>> 0;
      state.queue.push(input[0] + input[1]);
      const delayed = state.queue.length > 3 ? state.queue.shift() : 0;
      state.x += (delayed - 11.1) / 7 + state.rng / 0x100000000;
      state.frame++;
      if (state.frame % 7 === 0) state.score[state.rng % 2]++;
      assert.equal(typeof silent, "boolean");
      return state.rng % 128;
    },
  };
  return {
    session: new TasSession(adapter, config, identity, options), adapter, allocated,
    state: () => structuredClone(state), calls: () => calls,
  };
}

function fill(session, n = 81) {
  for (let i = 0; i < n; i++) session.step([i % 32, 0], { silent: true });
}

test("rewind, replay and repeated restore reproduce f64/RNG/queue/score", () => {
  const f = fixture({ checkpointInterval: 5, maxCheckpoints: 4 });
  fill(f.session);
  const expected = f.state();
  assert.ok(f.allocated.size <= 4);
  for (const target of [0, 17, 80, 2, 40, 81, 0]) {
    f.session.seek(target);
    assert.equal(f.state().frame, target);
    f.session.seek(81);
    assert.deepEqual(f.state(), expected);
  }
  f.session.dispose();
  assert.equal(f.allocated.size, 0);
});

test("edit invalidates cached future, preserves later inputs and slots preserve the original branch", () => {
  const f = fixture({ checkpointInterval: 4 });
  fill(f.session, 40);
  const original = f.state();
  f.session.saveSlot();
  const tail = f.session.inputs.slice(11).map((a) => [...a]);
  f.session.edit(10, [31, 0]);
  assert.equal(f.session.frame, 10);
  assert.deepEqual(f.session.inputs.slice(11), tail);
  f.session.seek(40);
  assert.notDeepEqual(f.state(), original);
  const branch = f.state();
  f.session.seek(0);
  f.session.seek(40);
  assert.deepEqual(f.state(), branch);
  f.session.loadSlot();
  assert.deepEqual(f.state(), original);
  assert.deepEqual(f.session.inputs[10], [10, 0]);
  f.session.loadSlot();
  assert.deepEqual(f.state(), original);
  f.session.dispose();
  assert.equal(f.allocated.size, 0);
});

test("project export/import reproduces cursor and future, rejects corrupt versions without mutation", async () => {
  const f = fixture();
  fill(f.session);
  const final = f.state();
  f.session.seek(33);
  const at33 = f.state();
  const project = JSON.parse(JSON.stringify(f.session.exportProject()));
  for (const mutate of [
    (p) => { p.version++; }, (p) => { p.fps = 50; },
    (p) => { p.identity.engine = "another build"; },
    (p) => { p.config.seed = -1; }, (p) => { p.config.controllers[1] = "bogus"; },
    (p) => { p.inputs[0] = [32, 0]; }, (p) => { p.frame = 99999; },
    (p) => { p.inputs[1] = null; },
  ]) {
    const bad = structuredClone(project);
    mutate(bad);
    assert.throws(() => f.session.importProject(bad));
    assert.deepEqual(f.state(), at33);
    assert.equal(f.session.frame, 33);
  }
  f.session.step([31, 31]);
  await f.session.importProjectAsync(project);
  assert.deepEqual(f.state(), at33);
  assert.equal(f.session.frame, 33);
  await f.session.seekAsync(81);
  assert.deepEqual(f.state(), final);
  f.session.dispose();
  assert.equal(f.allocated.size, 0);
});

test("failed replay import rolls back the world, inputs, slots and checkpoint ownership", () => {
  const f = fixture();
  fill(f.session, 30);
  f.session.saveSlot("keep");
  const expected = f.state();
  const project = f.session.exportProject();
  project.config.seed++;
  const step = f.adapter.step;
  let fail = true;
  f.adapter.step = (...args) => { if (fail) { fail = false; throw new Error("injected replay fault"); } return step(...args); };
  assert.throws(() => f.session.importProject(project), /injected replay fault/);
  assert.deepEqual(f.state(), expected);
  assert.equal(f.session.config.seed, config.seed);
  assert.ok(f.session.hasSlot("keep"));
  f.session.seek(0);
  f.session.seek(30);
  assert.deepEqual(f.state(), expected);
  f.session.dispose();
  assert.equal(f.allocated.size, 0);
});

test("explicit zero input edits a recorded frame; replay does not append beyond requested target", () => {
  const f = fixture();
  fill(f.session, 6);
  f.session.seek(3);
  f.session.step([0, 0]);
  assert.deepEqual(f.session.inputs[3], [0, 0]);
  assert.equal(f.session.length, 6);
  assert.equal(f.session.frame, 4);
  f.session.seek(6);
  const n = f.calls();
  f.session.seek(6);
  assert.equal(f.calls(), n);
  f.session.dispose();
});
