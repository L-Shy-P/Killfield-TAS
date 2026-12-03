import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { TasProject, mapSeed } from '../src/tas-project.js';
import { HybridPolicy } from '../src/hybrid.js';

const root = process.env.KF_TAS_OVERRIDE_VIEWER ?? new URL('../', import.meta.url);
const file = path => readFile(typeof root === 'string' ? `${root}/${path}` : new URL(path, root));
const bytes = await file('kf_engine.wasm');
const source = (await file('viewer.js')).toString('utf8');
const tickSource = source.slice(source.indexOf('function driveHybridSeats('), source.indexOf('\nlet last = performance.now()'));
const override = 32; // Persisted frame-mask bit, including an intentional zero.
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const identity = { engine: sha256(bytes), hybrid: 'test-hybrid-policy' };
const config = { seed: 20261111, mapSeeds: [], controllers: ['laika', 'laika'] };
const legacySeededEngine = 'f4effbe54927859b19354b2d28d687e540f045144889716372184b4026065e8d';

class DiskPolicy extends HybridPolicy {
  static async load(manifest, weights) {
    const [description, data] = await Promise.all([file(manifest), file(weights)]);
    return new HybridPolicy(JSON.parse(description), new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
  }
}
const policy = await DiskPolicy.load('assets/hybrid.json', 'assets/hybrid.bin');

async function fixture(initialConfig = config) {
  const { instance: { exports: e } } = await WebAssembly.instantiate(bytes);
  const context = {
    wasm: e, TAS_OVERRIDE_BIT: override, mode: 'tas', MODES: { tas: { humanTank: null } },
    handle: null, seatController: [], hybridSeats: [], hybridQueues: {}, currentRound: 1,
    tasRankedOpponent: null, statefulRuntime: null, fableRuntime: null, isStatefulController: () => false,
    isObserverController: () => false, isV7Controller: () => false, v7Seats: [],
    killfieldDelayFrames: 0, roundFrames: 0, HYBRID_OBS_DIM: 1028, HYBRID_BULLET_SLOTS: 10,
    HYBRID_DODGE_OFFSET: 1018, HYBRID_DODGE_DIM: 9,
    policies: new Map([['hybrid', policy]]), policyForController: (policies, controller) => policies.get(controller),
    openingDelayApplies: () => false, applyRoundEnd() {},
    renderBuffer() { return new Float32Array(e.memory.buffer, e.kf_render_ptr(context.handle), e.kf_render_len(context.handle)); },
  };
  vm.createContext(context);
  vm.runInContext(tickSource, context);
  let activeConfig;
  const observe = () => [...context.renderBuffer()];
  const adapter = {
    reset(next) {
      if (context.handle !== null) e.kf_free(context.handle);
      context.seatController = [...next.controllers];
      const laika = next.controllers.reduce((bits, ai, seat) => bits | (ai === 'laika' ? 1 << seat : 0), 0);
      context.handle = e.kf_new(mapSeed(next, 0), laika);
      context.hybridSeats = [];
      next.controllers.forEach((controller, seat) => {
        if (controller === 'killfield') e.kf_attach_mpc(context.handle, seat, seat === 0 ? 7 : 11, 512, 0);
        if (controller === 'hybrid') context.hybridSeats.push({ seat, controller });
      });
      activeConfig = next;
      context.tasMapConfig = next;
      context.currentRound = 1;
      context.roundFrames = 0;
    },
    step(tasInputs) {
      return context.tick({ tasInputs, silent: true, nextRoundSeed: mapSeed(activeConfig, context.currentRound) });
    },
    capture() {
      return { engine: e.kf_snapshot(context.handle), config: activeConfig, round: context.currentRound,
        frame: context.roundFrames, hybridSeats: context.hybridSeats };
    },
    restore(saved) {
      assert.equal(e.kf_restore(context.handle, saved.engine), 1);
      activeConfig = saved.config;
      context.tasMapConfig = activeConfig;
      context.currentRound = saved.round;
      context.roundFrames = saved.frame;
      context.seatController = [...activeConfig.controllers];
      context.hybridSeats = saved.hybridSeats;
    },
    release(saved) { e.kf_snapshot_free(saved.engine); },
  };
  const project = new TasProject(adapter, initialConfig, identity, { checkpointInterval: 7, legacySeededEngine });
  return {
    project, observe,
    ammo: () => [e.kf_tas_ammo(context.handle, 0), e.kf_tas_ammo(context.handle, 1)],
    tankPose(seat) {
      const render = observe();
      const offset = 138 + render[5] * 4 + seat * 6;
      return render.slice(offset, offset + 3);
    },
    close() { project.dispose(); e.kf_free(context.handle); },
  };
}

for (const controllers of [['laika', 'killfield'], ['hybrid', 'laika']]) {
  test(`${controllers.join(' vs ')} execute explicit red neutral and black fire, then release both seats`, async () => {
    const ai = await fixture({ ...config, controllers });
    const manual = await fixture({ ...config, controllers: ['manual', 'manual'] });
    try {
      const initialRed = ai.tankPose(0);
      const ammo = ai.ammo();
      ai.project.step([override, override | 16]);
      manual.project.step([0, 16]);
      assert.deepEqual(ai.tankPose(0), initialRed);
      assert.deepEqual(ai.ammo(), [ammo[0], ammo[1] - 1]);
      assert.deepEqual(ai.observe(), manual.observe(), 'same visible physics as Player input on both seats');
      for (const fire of [16, 0, 16]) {
        ai.project.step([override, override | fire]);
        manual.project.step([0, fire]);
        assert.deepEqual(ai.observe(), manual.observe(), 'fire only repeats after a scripted trigger release');
      }
      assert.deepEqual(ai.ammo(), [ammo[0], ammo[1] - 2]);
      const scriptedFrame = ai.observe();
      for (let i = 0; i < 64; i++) {
        ai.project.step([0, 0]);
        manual.project.step([0, 0]);
      }
      assert.notDeepEqual(ai.observe(), manual.observe(), 'normal AI physics resume after the override');
      const resumed = ai.observe();
      await ai.project.seekAsync(4);
      assert.deepEqual(ai.observe(), scriptedFrame);
      await ai.project.seekAsync(68);
      assert.deepEqual(ai.observe(), resumed);
    } finally { ai.close(); manual.close(); }
  });
}

test('old Player inputs remain in the tape but cease to drive a switched AI seat', async () => {
  const f = await fixture({ ...config, controllers: ['manual', 'laika'] });
  const plain = await fixture();
  try {
    const oldAmmo = f.ammo()[0];
    f.project.step([16, 0]);
    assert.equal(f.ammo()[0], oldAmmo - 1, 'the Player input creates a shot before switching');
    const legacy = f.project.exportProject();
    assert.equal(legacy.version, 3);
    legacy.identity.engine = legacySeededEngine;
    await f.project.importProjectAsync(legacy);
    assert.equal(f.ammo()[0], oldAmmo - 1, 'previous engine fingerprint loads the same shot');
    await f.project.reconfigure(config);
    plain.project.step([0, 0]);
    assert.deepEqual(f.project.inputs[0], [16, 0], 'Player input is still available on the tape');
    assert.deepEqual(f.observe(), plain.observe(), 'a historic Player mask is ignored by default AI');
    await f.project.seekAsync(0);
    f.project.edit(0, [override | 16, 0]);
    await f.project.seekAsync(1);
    const scripted = f.project.exportProject();
    assert.equal(scripted.version, 4);
    assert.equal(f.ammo()[0], oldAmmo - 1, 'explicit AI takeover makes the shot authoritative');
    await plain.project.importProjectAsync(scripted);
    assert.deepEqual(f.observe(), plain.observe());
    const disguised = { ...scripted, version: 3 };
    await assert.rejects(plain.project.importProjectAsync(disguised), /Invalid frame input/);
    await plain.project.seekAsync(0);
    plain.project.edit(0, [16, 0]);
    assert.equal(plain.project.exportProject().version, 3, 'clearing the final override restores the previous format');
  } finally { f.close(); plain.close(); }
});
