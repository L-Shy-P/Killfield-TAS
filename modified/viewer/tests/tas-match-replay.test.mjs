import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { MatchRecorder } from '../src/tas-match-recorder.js';
import { applyRankedHuman, rankedAction } from '../src/tas-ranked-replay.js';
import { TAS_OVERRIDE_BIT } from '../src/tas.js';

const root = new URL('../', import.meta.url);
const file = path => readFile(new URL(path, root));
const bytes = await file('kf_engine.wasm');
const source = (await file('viewer.js')).toString('utf8');
const tickSource = source.slice(source.indexOf('function driveHybridSeats('),
  source.indexOf('\nlet last = performance.now()'));

const seed = 20261126;
const config = { seed, controllers: ['laika', 'manual'] };

function strengthsFor(frame) {
  if (frame < 40) return { forward: 1, backup: 0, turnLeft: 0, turnRight: 0, fire: 0 };
  if (frame < 80) return { forward: 1, backup: 0, turnLeft: 0.5, turnRight: 0, fire: 0 };
  if (frame < 120) return { forward: 0, backup: 0, turnLeft: 0, turnRight: 1, fire: 1 };
  if (frame < 160) return { forward: 0, backup: 1, turnLeft: 1, turnRight: 0, fire: 0 };
  return { forward: 1, backup: 0, turnLeft: 0, turnRight: 0, fire: 1 };
}

function context(exports, handle, mode, cfg = config) {
  const ctx = {
    wasm: exports, TAS_OVERRIDE_BIT, TAS_GENERATOR_INPUT_MASK: 127,
    TAS_INPUT_MASK: 63, TAS_ACTION_MASK: 31, STEP_MS: 40,
    mode, MODES: { play: { humanTank: 1 }, watch: { humanTank: null }, tas: { humanTank: null } },
    handle, seatController: [...cfg.controllers], hybridSeats: [], hybridQueues: {},
    playOpponentSelect: { value: 'laika' },
    currentRound: 1, tasRankedOpponent: null, statefulRuntime: null, fableRuntime: null,
    isStatefulController: () => false, isV7Controller: () => false, v7Seats: [],
    killfieldDelayFrames: 0, roundFrames: 0,
    HYBRID_OBS_DIM: 1028, HYBRID_BULLET_SLOTS: 10,
    HYBRID_DODGE_OFFSET: 1018, HYBRID_DODGE_DIM: 9,
    policies: new Map(), policyForController: () => null,
    openingDelayApplies: () => false, applyRoundEnd() {},
    applyRankedHuman, rankedAction,
    renderBuffer: () => new Float32Array(exports.memory.buffer, exports.kf_render_ptr(ctx.handle),
      exports.kf_render_len(ctx.handle)),
    previousRenderState: { tanks: { 1: { rotation: 0 } } }, instantTurn: false,
    nextStrengths: strengthsFor(0),
    keyboard: { sampleWindowStrengths: () => ctx.nextStrengths },
    touchControls: {
      applyTo(wasm, h, tank, kb) {
        const movement = {
          forward: kb.forward, backup: kb.backup,
          turnLeft: kb.turnLeft, turnRight: kb.turnRight,
        };
        const fire = kb.fire > 0 ? 1 : 0;
        wasm.kf_set_input(h, tank, movement.forward, movement.backup,
          movement.turnLeft, movement.turnRight, fire, 1);
        return { snappedRotation: null, movement, fire };
      },
    },
    playSoundsForFlags() {},
  };
  ctx.tasMapConfig = cfg;
  vm.createContext(ctx);
  vm.runInContext(tickSource, ctx);
  return ctx;
}

test('recorded Play controls replay frame-for-frame with the live world', async () => {
  const { instance: { exports: liveExports } } = await WebAssembly.instantiate(bytes);
  const { instance: { exports: replayExports } } = await WebAssembly.instantiate(bytes);
  const live = context(liveExports, null, 'play');
  const replay = context(replayExports, null, 'tas');
  live.handle = liveExports.kf_new(seed, 1);
  replay.handle = replayExports.kf_new(seed, 1);

  const recorder = new MatchRecorder({
    identity: { engine: 'test' }, config,
    meta: { mode: 'play', controllers: config.controllers, opponent: 'laika', openingDelaySeconds: 0, delayFrames: 0 },
  });
  const liveWorlds = [];
  for (let frame = 0; frame < 240; frame++) {
    live.nextStrengths = strengthsFor(frame);
    const flags = live.tick({ silent: true, nextRoundSeed: null });
    assert.equal(typeof flags, 'number');
    const packed = liveExports.kf_tas_actions(live.handle);
    const current = live.nextStrengths;
    recorder.append({
      aiMasks: [packed & 255, (packed >> 8) & 255],
      human: {
        movement: {
          forward: current.forward, backup: current.backup,
          turnLeft: current.turnLeft, turnRight: current.turnRight,
        },
        fire: current.fire > 0, snap: null,
      },
      flags,
      winner: flags & 64 ? live.renderBuffer()[15] : null,
    });
    liveWorlds.push([...live.renderBuffer()]);
  }

  const project = recorder.finish();
  assert.equal(project.version, 7);
  for (let frame = 0; frame < project.maps[0].inputs.length; frame++) {
    replay.tick({ tasInputs: project.maps[0].inputs[frame], silent: true, nextRoundSeed: null });
    assert.deepEqual([...replay.renderBuffer()], liveWorlds[frame], `world diverged at frame ${frame}`);
  }
});

test('recorded Watch AI actions replay frame-for-frame', async () => {
  const watchConfig = { seed, controllers: ['laika', 'laika'] };
  const { instance: { exports: liveExports } } = await WebAssembly.instantiate(bytes);
  const { instance: { exports: replayExports } } = await WebAssembly.instantiate(bytes);
  const live = context(liveExports, null, 'watch', watchConfig);
  const replay = context(replayExports, null, 'tas', watchConfig);
  live.handle = liveExports.kf_new(seed, 3);
  replay.handle = replayExports.kf_new(seed, 3);

  const recorder = new MatchRecorder({
    identity: { engine: 'test' }, config: watchConfig,
    meta: { mode: 'watch', controllers: watchConfig.controllers },
  });
  const liveWorlds = [];
  for (let frame = 0; frame < 160; frame++) {
    const flags = live.tick({ silent: true, nextRoundSeed: null });
    const packed = liveExports.kf_tas_actions(live.handle);
    recorder.append({
      aiMasks: [packed & 255, (packed >> 8) & 255], human: null, flags,
      winner: flags & 64 ? live.renderBuffer()[15] : null,
    });
    liveWorlds.push([...live.renderBuffer()]);
  }

  const project = recorder.finish();
  assert.equal(project.version, 4);
  for (let frame = 0; frame < project.maps[0].inputs.length; frame++) {
    replay.tick({ tasInputs: project.maps[0].inputs[frame], silent: true, nextRoundSeed: null });
    assert.deepEqual([...replay.renderBuffer()], liveWorlds[frame], `world diverged at frame ${frame}`);
  }
});
