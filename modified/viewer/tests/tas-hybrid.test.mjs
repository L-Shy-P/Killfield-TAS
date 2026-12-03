import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { HybridPolicy } from '../src/hybrid.js';
import { TasSession } from '../src/tas.js';

const [engineBytes, manifestBytes, weightBytes] = await Promise.all([
  readFile(new URL('../kf_engine.wasm', import.meta.url)),
  readFile(new URL('../assets/hybrid.json', import.meta.url)),
  readFile(new URL('../assets/hybrid.bin', import.meta.url)),
]);
const manifest = JSON.parse(manifestBytes);
const weights = new Float32Array(weightBytes.buffer.slice(
  weightBytes.byteOffset, weightBytes.byteOffset + weightBytes.byteLength,
));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const identity = {
  engine: sha256(engineBytes),
  hybrid: `${sha256(manifestBytes)}/${sha256(weightBytes)}`,
};
const OBS_DIM = 1028;
const DODGE_OFFSET = 1018;
const DODGE_DIM = 9;
const BULLET_SLOTS = 10;

async function fixture(seed, expected = null) {
  const { instance } = await WebAssembly.instantiate(engineBytes);
  const e = instance.exports;
  let handle = null;
  let policy;
  let metadata;
  let policyConstructions = 0;
  let inferenceCalls = 0;
  const resetSeeds = [];
  const allocated = new Set();
  const trace = [];
  const states = expected ?? new Map();

  // These are IEEE words, compared individually, not a digest of the state.
  const words = (pointer, length) => Array.from(new Uint32Array(e.memory.buffer, pointer, length));
  const render = () => new Float32Array(e.memory.buffer, e.kf_render_ptr(handle), e.kf_render_len(handle));
  const observe = () => {
    const rendered = words(e.kf_render_ptr(handle), e.kf_render_len(handle));
    const hybrid = [0, 1].map(seat => words(e.kf_hybrid_observation(handle, seat), e.kf_hybrid_observation_len()));
    const scratch = e.kf_scratch_ptr();
    e.kf_reward_info(handle, scratch);
    return { render: rendered, hybrid, reward: words(scratch, 32), js: structuredClone(metadata) };
  };

  const adapter = {
    reset(config) {
      assert.deepEqual(config.controllers, ['hybrid', 'manual']);
      if (handle !== null) e.kf_free(handle);
      handle = e.kf_new(config.seed, 0);
      // Recreate the real policy from disk-loaded tensors on every import,
      // rather than retaining a previous instance or recording AI actions.
      policy = new HybridPolicy(structuredClone(manifest), weights.slice());
      policyConstructions++;
      resetSeeds.push(config.seed);
      const buf = render();
      metadata = { frame: 0, round: buf[9], roundFrames: 0, score: [buf[10], buf[11]], lastFlags: 0, lastAction: null };
    },
    capture() {
      const snapshot = { engine: e.kf_snapshot(handle), js: structuredClone(metadata) };
      assert.notEqual(snapshot.engine, 0);
      allocated.add(snapshot);
      return snapshot;
    },
    restore(snapshot) {
      assert.ok(allocated.has(snapshot), 'restore a live owned snapshot');
      assert.equal(e.kf_restore(handle, snapshot.engine), 1);
      metadata = structuredClone(snapshot.js);
    },
    release(snapshot) {
      assert.ok(allocated.delete(snapshot), 'release every snapshot exactly once');
      e.kf_snapshot_free(snapshot.engine);
    },
    step(inputs, { silent }) {
      assert.equal(typeof silent, 'boolean');
      const mask = inputs[1];
      e.kf_set_input(handle, 1, mask & 1 ? 1 : 0, mask & 2 ? 1 : 0,
        mask & 4 ? 1 : 0, mask & 8 ? 1 : 0, mask & 16 ? 1 : 0, 0);
      const pointer = e.kf_hybrid_observation(handle, 0);
      const observation = new Float32Array(e.memory.buffer, pointer, e.kf_hybrid_observation_len());
      const before = words(pointer, observation.length);
      const bulletMask = Array.from({ length: BULLET_SLOTS }, (_, index) => observation[OBS_DIM + index] > 0.5);
      const action = policy.act(observation, bulletMask, observation.subarray(DODGE_OFFSET, DODGE_OFFSET + DODGE_DIM));
      inferenceCalls++;
      assert.ok(Number.isInteger(action) && action >= 0 && action < 18);
      e.kf_set_hybrid_action(handle, 0, action);
      const flags = e.kf_step(handle);
      const buf = render();
      metadata.frame++;
      metadata.round = buf[9];
      metadata.roundFrames = flags & 1 ? 0 : metadata.roundFrames + 1;
      metadata.score = [buf[10], buf[11]];
      metadata.lastFlags = flags;
      metadata.lastAction = action;
      const record = { frame: metadata.frame, before, action, flags, state: observe() };
      if (expected) assert.deepEqual(record, expected.get(metadata.frame), `actual policy replay at frame ${metadata.frame}`);
      else if (states.has(metadata.frame)) assert.deepEqual(record, states.get(metadata.frame), `seek/slot replay at frame ${metadata.frame}`);
      else states.set(metadata.frame, record);
      trace.push(record);
      return flags;
    },
  };
  const session = new TasSession(adapter, { seed, controllers: ['hybrid', 'manual'] }, identity,
    { checkpointInterval: 23, maxCheckpoints: 4 });
  return {
    session, observe, states, trace, resetSeeds,
    policyConstructions: () => policyConstructions,
    inferenceCalls: () => inferenceCalls,
    close() {
      session.dispose();
      assert.equal(allocated.size, 0);
      e.kf_free(handle);
      handle = null;
    },
  };
}

test('real Hybrid inference survives TAS seek, repeated slots and a project rebuilt from seed', async () => {
  const original = await fixture(20261111);
  let imported;
  try {
    const { session, states } = original;
    const initial = original.observe();
    const frames = 180;
    for (let frame = 0; frame < frames; frame++) {
      // Only the manual opponent is recorded. Hybrid must infer every action
      // again from the restored/recreated engine observation.
      const movement = [1, 5, 9, 2, 6, 10, 0][Math.floor(frame / 13) % 7];
      session.step([0, movement | (frame % 17 === 0 ? 16 : 0)], { silent: true });
    }
    const final = original.observe();
    assert.equal(original.inferenceCalls(), frames);
    const actions = new Set([...states.values()].map(record => record.action));
    assert.ok(actions.size > 1, 'fixture must actually produce distinct model decisions');

    session.seek(91);
    assert.deepEqual(original.observe(), states.get(91).state);
    session.saveSlot('policy-midpoint');
    session.seek(137);
    const atCursor = original.observe();
    const project = JSON.parse(JSON.stringify(session.exportProject()));
    assert.equal(project.frame, 137);
    assert.equal(project.inputs.length, frames);
    assert.ok(project.inputs.every(input => input[0] === 0), 'AI decisions must not be serialized as manual masks');

    session.seek(0);
    assert.deepEqual(original.observe(), initial);
    session.seek(frames);
    assert.deepEqual(original.observe(), final);
    for (let repeat = 0; repeat < 2; repeat++) {
      session.loadSlot('policy-midpoint');
      assert.equal(session.frame, 91);
      assert.deepEqual(original.observe(), states.get(91).state);
      session.step();
      assert.deepEqual(original.observe(), states.get(92).state);
      session.seek(frames);
      assert.deepEqual(original.observe(), final);
    }

    // A separate WASM instance and different initial seed eliminate reuse of
    // the original engine, checkpoints, JS metadata or policy instance.
    imported = await fixture(19, states);
    await imported.session.importProjectAsync(project);
    assert.deepEqual(imported.resetSeeds, [19, 20261111]);
    assert.equal(imported.policyConstructions(), 2);
    assert.equal(imported.session.frame, 137);
    assert.deepEqual(imported.observe(), atCursor);
    await imported.session.seekAsync(frames);
    assert.deepEqual(imported.observe(), final);
    assert.equal(imported.inferenceCalls(), frames);
    assert.deepEqual(imported.trace.map(record => record.flags),
      [...states.values()].map(record => record.flags), 'entire regenerated event-flag sequence');
    assert.deepEqual(imported.trace.map(record => record.action),
      [...states.values()].map(record => record.action), 'entire regenerated real-policy action sequence');
    console.log(JSON.stringify({ tasHybrid: {
      recordedFrames: frames, importedInferenceFrames: imported.inferenceCalls(),
      distinctPolicyActions: actions.size, seekCursor: 137, repeatedSlotRestores: 2,
      originalTotalInferences: original.inferenceCalls(),
    } }));
  } finally {
    imported?.close();
    original.close();
  }
});
