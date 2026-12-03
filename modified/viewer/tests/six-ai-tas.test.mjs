import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { HybridPolicy } from '../src/hybrid.js';
import { HybridPolicy as FablePolicy } from '../src/vendor/fable-hybrid.js';
import { FableControllers } from '../src/fable.js';
import { TasSession } from '../src/tas.js';
import { AI_CONTROLLERS, isPolicyController, isStatefulController, policyForController, policyFingerprints } from '../src/controllers.js';

class DiskPolicy extends HybridPolicy {
  static async load(manifest, weights) {
    const [description, bytes] = await Promise.all([
      readFile(new URL(`../${manifest}`, import.meta.url)), readFile(new URL(`../${weights}`, import.meta.url)),
    ]);
    return new (manifest.includes('fable') ? FablePolicy : HybridPolicy)(JSON.parse(description), new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
  }
}
const policies = new Map(await Promise.all(AI_CONTROLLERS.filter(({ manifest }) => manifest)
  .map(async ({ id, manifest, weights }) => [id, await DiskPolicy.load(manifest, weights)])));
const engine = await readFile(new URL('../kf_engine.wasm', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const identity = { engine: sha256(engine), ...await policyFingerprints(policies, sha256) };
// Exercise the actual production routing function with actual policies/WASM.
const viewerSource = await readFile(new URL('../viewer.js', import.meta.url), 'utf8');
const driverSource = viewerSource.slice(viewerSource.indexOf('function driveHybridSeats('), viewerSource.indexOf('\nfunction tick('));
assert.ok(driverSource.startsWith('function driveHybridSeats('));

async function fixture(controller) {
  const wasmResult = await WebAssembly.instantiate(engine);
  const e = wasmResult.instance.exports;
  const fableRuntime = new FableControllers(wasmResult.module);
  let metadata;
  const allocated = new Set();
  const trace = [];
  const inferenceCounts = Object.fromEntries([...policies.keys()].map(id => [id, 0]));
  const context = {
    wasm: e, handle: null, mode: 'tas', hybridSeats: [], hybridQueues: {},
    killfieldDelayFrames: 0, reactionDelayFrames: 0, HYBRID_NEUTRAL_ACTION: 8,
    HYBRID_OBS_DIM: 1028, HYBRID_BULLET_SLOTS: 10, HYBRID_DODGE_OFFSET: 1018, HYBRID_DODGE_DIM: 9,
    policyForController, isStatefulController, fableRuntime, statefulRuntime: null, controllerForSeat: seat => seat === 0 ? controller : 'manual',
    policies: new Map([...policies].map(([id, policy]) => [id, { act(...args) {
      inferenceCounts[id]++;
      const action = policy.act(...args);
      assert.ok(Number.isInteger(action) && action >= 0 && action < 18);
      trace.push({ frame: metadata.frame, controller: id, action });
      return action;
    }, logits(...args) {
      inferenceCounts[id]++;
      return policy.logits(...args);
    } }])),
  };
  vm.createContext(context);
  vm.runInContext(`${driverSource}\nthis.drive = driveHybridSeats;`, context);
  const words = (pointer, length) => Array.from(new Uint32Array(e.memory.buffer, pointer, length));
  const observe = () => ({
    render: words(e.kf_render_ptr(context.handle), e.kf_render_len(context.handle)),
    observations: [0, 1].map(seat => words(e.kf_hybrid_observation(context.handle, seat), e.kf_hybrid_observation_len())),
    metadata: structuredClone(metadata),
  });
  const adapter = {
    reset(config) {
      if (context.handle !== null) e.kf_free(context.handle);
      context.handle = e.kf_new(config.seed, config.controllers[0] === 'laika' ? 1 : 0);
      if (config.controllers[0] === 'killfield') e.kf_attach_mpc(context.handle, 0, 7, 512, 1);
      context.hybridSeats = isPolicyController(config.controllers[0]) ? [{ seat: 0, controller: config.controllers[0] }] : [];
      context.hybridQueues = {};
      fableRuntime.reset();
      metadata = { frame: 0, flags: 0, controller: config.controllers[0] };
    },
    capture() {
      const snapshot = { engine: e.kf_snapshot(context.handle), js: structuredClone(metadata), seats: structuredClone(context.hybridSeats), fable: fableRuntime.capture() };
      allocated.add(snapshot);
      return snapshot;
    },
    restore(snapshot) {
      assert.ok(allocated.has(snapshot));
      assert.equal(e.kf_restore(context.handle, snapshot.engine), 1);
      metadata = structuredClone(snapshot.js);
      context.hybridSeats = structuredClone(snapshot.seats);
      fableRuntime.restore(snapshot.fable);
    },
    release(snapshot) { assert.ok(allocated.delete(snapshot)); e.kf_snapshot_free(snapshot.engine); },
    step(inputs) {
      const mask = inputs[1];
      e.kf_set_input(context.handle, 1, mask & 1 ? 1 : 0, mask & 2 ? 1 : 0, mask & 4 ? 1 : 0, mask & 8 ? 1 : 0, mask & 16 ? 1 : 0, 0);
      context.drive();
      metadata.flags = e.kf_step(context.handle);
      metadata.frame++;
      return metadata.flags;
    },
  };
  const session = new TasSession(adapter, { seed: 20261112, controllers: [controller, 'manual'] }, identity,
    { checkpointInterval: 19, maxCheckpoints: 3 });
  return {
    session, observe, inferenceCounts, trace, fableRuntime,
    close() { session.dispose(); assert.equal(allocated.size, 0); e.kf_free(context.handle); },
  };
}

for (const { id, name, kind } of AI_CONTROLLERS.filter(({ stateful, tas }) => !stateful && tas !== false)) {
  test(`${name} uses its real controller and reproduces TAS seek, slots and imported input`, async () => {
    const f = await fixture(id);
    try {
      const initial = f.observe();
      for (let n = 0; n < 120; n++) f.session.step([0, n % 27 < 8 ? 5 : n % 17 === 0 ? 16 : 0], { silent: true });
      const final = f.observe();
      assert.notDeepEqual(final.render, initial.render, `${name} actually simulates`);
      if (kind === 'policy') {
        assert.equal(f.inferenceCounts[id], 120);
        for (const [other, count] of Object.entries(f.inferenceCounts)) if (other !== id) assert.equal(count, 0, `do not silently substitute ${other}`);
      } else {
        assert.equal(Object.values(f.inferenceCounts).reduce((a, b) => a + b, 0), 0);
      }
      if (id === 'fable') assert.equal(f.fableRuntime.brains[0].stats.calls, 120, 'call the real search, not only its base network');
      await f.session.seekAsync(0);
      assert.deepEqual(f.observe(), initial);
      await f.session.seekAsync(73);
      const at73 = f.observe();
      f.session.saveSlot();
      const project = JSON.parse(JSON.stringify(f.session.exportProject()));
      await f.session.seekAsync(120);
      assert.deepEqual(f.observe(), final);
      f.session.loadSlot();
      assert.deepEqual(f.observe(), at73);
      await f.session.importProjectAsync(project);
      assert.deepEqual(f.observe(), at73);
      await f.session.seekAsync(120);
      assert.deepEqual(f.observe(), final);
      console.log(JSON.stringify({ sixAiTas: { controller: id, recordedFrames: 120, saveFrame: 73, inferences: f.inferenceCounts[id] ?? 0 } }));
    } finally { f.close(); }
  });
}
