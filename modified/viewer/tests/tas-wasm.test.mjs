import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const binary = await readFile(new URL('../kf_engine.wasm', import.meta.url));

async function engine() {
  const { instance } = await WebAssembly.instantiate(binary);
  return instance.exports;
}

function words(e, pointer, length) {
  // Copy each IEEE scalar; never retain views across allocations/restores.
  return Array.from(new Uint32Array(e.memory.buffer, pointer, length));
}

function observe(e, handle) {
  const render = words(e, e.kf_render_ptr(handle), e.kf_render_len(handle));
  const scratch = e.kf_scratch_ptr();
  e.kf_agent_info(handle, 0, scratch);
  const agent = words(e, scratch, 12);
  e.kf_reward_info(handle, scratch);
  const reward = words(e, scratch, 32);
  const semantic = words(e, e.kf_semantic_observation(handle, 0, 14), e.kf_semantic_observation_len());
  const hybrid = [0, 1].map(seat => words(e, e.kf_hybrid_observation(handle, seat), e.kf_hybrid_observation_len()));
  return { render, agent, reward, semantic, hybrid };
}

function step(e, handle, frame) {
  e.kf_set_hybrid_action(handle, 0, (frame * 7 + 3) % 18);
  e.kf_set_hybrid_action(handle, 1, (frame * 5 + 2) % 18);
  return { flags: e.kf_step(handle), ...observe(e, handle) };
}

function fixture(e, bothMpc = false, rays = 128) {
  const handle = e.kf_new(20261111, bothMpc ? 0 : 2);
  e.kf_attach_mpc(handle, 0, 418, rays, 0);
  e.kf_set_mpc_delay(handle, 0, 3);
  if (bothMpc) {
    e.kf_attach_mpc(handle, 1, 419, rays, 0);
    e.kf_set_mpc_delay(handle, 1, 2);
  }
  for (let frame = 0; frame < 100; frame++) step(e, handle, frame);
  return handle;
}

test('published WASM replays MPC, Laika, delay, reward and Hybrid history through a new round', async () => {
  const e = await engine();
  assert.equal(e.kf_tas_version(), 1);
  const handle = fixture(e);
  const saved = observe(e, handle);
  const snapshot = e.kf_snapshot(handle);
  assert.notEqual(snapshot, 0);
  const expected = [];
  let crossed = false;
  let tail = 0;
  for (let frame = 100; frame < 1200; frame++) {
    const state = step(e, handle, frame);
    expected.push(state);
    if (state.flags & 1) crossed = true;
    if (crossed && ++tail === 20) break;
  }
  assert.equal(crossed, true, 'fixture must actually generate NewRound');
  // Deliberately change settings and hidden action-history on another branch.
  e.kf_set_mpc_delay(handle, 0, 0);
  e.kf_reward_set_profile(handle, 2);
  step(e, handle, 5001);
  for (let replay = 0; replay < 2; replay++) {
    assert.equal(e.kf_restore(handle, snapshot), 1);
    assert.deepEqual(observe(e, handle), saved, `immediate restore ${replay}`);
    for (let index = 0; index < expected.length; index++) {
      assert.deepEqual(step(e, handle, index + 100), expected[index], `future replay ${replay}, frame ${index}`);
    }
  }
  const other = e.kf_new(7, 0);
  e.kf_free(handle);
  assert.equal(e.kf_restore(other, snapshot), 1, 'snapshot owns its state independently');
  assert.deepEqual(observe(e, other), saved);
  e.kf_snapshot_free(snapshot);
  e.kf_free(other);
  console.log(JSON.stringify({ tasWasmReplay: { futureFrames: expected.length, repeatedRestores: 2, crossedNewRound: crossed } }));
});

test('snapshot null arguments are safe', async () => {
  const e = await engine();
  assert.equal(e.kf_snapshot(0), 0);
  assert.equal(e.kf_restore(0, 0), 0);
  const handle = e.kf_new(1, 0);
  assert.equal(e.kf_restore(handle, 0), 0);
  const snapshot = e.kf_snapshot(handle);
  assert.equal(e.kf_restore(0, snapshot), 0);
  e.kf_snapshot_free(0);
  e.kf_snapshot_free(snapshot);
  e.kf_free(handle);
});

test('warm MPC snapshot memory has a bounded high-water mark and freed blocks are reused', async () => {
  const measurements = [];
  for (const bothMpc of [false, true]) {
    const e = await engine();
    const handle = fixture(e, bothMpc, 2048);
    const base = e.memory.buffer.byteLength;
    const snapshots = [];
    const checkpoints = {};
    for (let index = 1; index <= 30; index++) {
      snapshots.push(e.kf_snapshot(handle));
      if (index === 10 || index === 30) checkpoints[index] = e.memory.buffer.byteLength;
    }
    const firstPeak = e.memory.buffer.byteLength;
    for (const snapshot of snapshots) e.kf_snapshot_free(snapshot);
    snapshots.length = 0;
    for (let index = 0; index < 30; index++) snapshots.push(e.kf_snapshot(handle));
    const reusedPeak = e.memory.buffer.byteLength;
    assert.equal(reusedPeak, firstPeak, 'freeing snapshots must allow allocator reuse');
    for (const snapshot of snapshots) e.kf_snapshot_free(snapshot);
    measurements.push({ controllers: bothMpc ? 'MPC+MPC' : 'MPC+Laika', warmFrames: 100, rays: 2048, base, clones10: checkpoints[10], clones30: checkpoints[30], reusedPeak });
    e.kf_free(handle);
  }
  console.log(JSON.stringify({ tasSnapshotMemory: measurements }));
});

// Build --features tas-audit separately, then point this variable at that
// artifact. The published viewer binary must not contain the audit exports.
if (process.env.KF_TAS_AUDIT_WASM) {
  test('separate WASM audit executes the native full-Handle regression cases', async () => {
    const bytes = await readFile(process.env.KF_TAS_AUDIT_WASM);
    const { instance } = await WebAssembly.instantiate(bytes);
    for (let index = 0; index < 4; index++) {
      assert.equal(instance.exports.kf_tas_audit_run(index), 1, `full-state audit case ${index}`);
    }
    console.log(JSON.stringify({ tasFullStateAudit: { cases: 4, passed: 4 } }));
  });
}
