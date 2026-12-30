import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { TasProject, mapSeed } from '../src/tas-project.js';
import { toEngineCellBytes, pickCustomSpawnPair } from '../src/map-library.js';
import {
  COMPAT_CAUSES,
  CURRENT_APP_VERSION,
  CURRENT_PROJECT_SCHEMA_VERSION,
  analyzeAndSalvageProject,
  describeExportLegacyWarnings,
} from '../src/tas-compat.js';
import { MatchRecorder } from '../src/tas-match-recorder.js';
import {
  RankedOpponent,
  applyRankedHuman,
  isUnmodifiedRankedProject,
  readRankedReplay,
  toTasReplayInput,
} from '../src/tas-ranked-replay.js';
import { TasUI } from '../src/tas-ui.js';

const bytes = await readFile(new URL('../kf_engine.wasm', import.meta.url));
const identity = { engine: createHash('sha256').update(bytes).digest('hex'), hybrid: 'unused-test-policy' };
const config = { seed: 20261111, controllers: ['manual', 'laika'] };

function makeSimpleCustomMap({ name = 'Arena A', width = 5, height = 4, wallAt = null, floorColor = '#eef4f5' } = {}) {
  const cells = [];
  for (let gx = 0; gx < width; gx++) {
    for (let gy = 0; gy < height; gy++) {
      const bottom = (wallAt && wallAt.x === gx && wallAt.y === gy && wallAt.side === 'b') ? 1 : 0;
      const left = (wallAt && wallAt.x === gx && wallAt.y === gy && wallAt.side === 'l') ? 1 : 0;
      cells.push([1, bottom, left]);
    }
  }
  return {
    name,
    width,
    height,
    cells,
    tankSpawns: [
      { x: 0, y: 0, role: 'red', baseAngle: 0, angleSpread: 0 },
      { x: width - 1, y: height - 1, role: 'black', baseAngle: 180, angleSpread: 0 },
    ],
    colours: {
      defaultFloor: floorColor,
      defaultWall: '#35484c',
      floorCells: {},
      wallSegments: {},
    },
  };
}

async function createFixture() {
  const e = (await WebAssembly.instantiate(bytes)).instance.exports;
  let handle = null;
  let metadata;
  const allocated = new Set();
  const render = () => new Float32Array(e.memory.buffer, e.kf_render_ptr(handle), e.kf_render_len(handle));

  const pushMap = (customMap, { applyNow, seed }) => {
    const cellBytes = toEngineCellBytes(customMap);
    const ptr = e.kf_tas_maze_scratch_ptr();
    new Uint8Array(e.memory.buffer, ptr, cellBytes.length).set(cellBytes);
    const [s0, s1] = pickCustomSpawnPair(customMap, ['red', 'black'], () => 0.25);
    e.kf_tas_set_custom_spawn_angles(
      handle,
      s0?.baseAngle ?? 0, s0?.angleSpread ?? 360,
      s1?.baseAngle ?? 0, s1?.angleSpread ?? 360,
    );
    const ok = e.kf_tas_set_custom_maze(
      handle,
      customMap.width, customMap.height,
      ptr, cellBytes.length,
      s0 ? s0.x : -1, s0 ? s0.y : -1,
      s1 ? s1.x : -1, s1 ? s1.y : -1,
      applyNow ? 1 : 0,
    );
    assert.equal(ok, 1, 'kf_tas_set_custom_maze should accept valid map');
  };

  let preparedCustom = undefined;
  let preparedSeed = undefined;

  const adapter = {
    reset(c, opts = {}) {
      if (handle) e.kf_free(handle);
      handle = e.kf_new(mapSeed(c, 0), c.controllers.reduce((n, ai, seat) => n | (ai === 'laika' ? 1 << seat : 0), 0));
      preparedCustom = undefined;
      preparedSeed = undefined;
      if (opts?.customMap) pushMap(opts.customMap, { applyNow: true, seed: mapSeed(c, 0) });
      else e.kf_tas_clear_custom_maze(handle);
      metadata = { config: structuredClone(c), frame: 0, round: 1 };
    },
    prepareNextCustomMap(nextCustomMap, nextSeed) {
      const m = nextCustomMap ?? null;
      const s = nextSeed ?? null;
      if (preparedCustom === m && preparedSeed === s) return;
      preparedCustom = m;
      preparedSeed = s;
      if (m) pushMap(m, { applyNow: false, seed: s ?? 1 });
      else e.kf_tas_clear_custom_maze(handle);
    },
    capture() { const s = { engine: e.kf_snapshot(handle), js: structuredClone(metadata) }; allocated.add(s); return s; },
    restore(s) {
      assert.ok(allocated.has(s));
      assert.equal(e.kf_restore(handle, s.engine), 1);
      metadata = structuredClone(s.js);
      preparedCustom = undefined;
      preparedSeed = undefined;
    },
    release(s) { assert.ok(allocated.delete(s)); e.kf_snapshot_free(s.engine); },
    step(inputs) {
      metadata.config.controllers.forEach((ai, seat) => {
        if (ai !== 'manual') return;
        const m = inputs[seat];
        e.kf_set_input(handle, seat, m & 1 ? 1 : 0, m & 2 ? 1 : 0, m & 4 ? 1 : 0, m & 8 ? 1 : 0, m & 16 ? 1 : 0, 0);
      });
      const flags = metadata.config.mapSeeds ? e.kf_tas_step(handle, mapSeed(metadata.config, metadata.round)) : e.kf_step(handle);
      if (flags & 1) { preparedCustom = undefined; preparedSeed = undefined; }
      const r = render();
      metadata.frame++;
      metadata.round = r[9];
      return flags;
    },
    roundEnded: () => render()[14] > 0.5,
    roundTail: () => e.kf_tas_round_tail(handle),
    deadSeats: () => {
      const r = render(), base = 138 + r[5] * 4;
      return [0, 1].filter(seat => r[base + seat * 6 + 3] < 0.5);
    },
    ammo: () => [e.kf_tas_ammo(handle, 0), e.kf_tas_ammo(handle, 1)],
    mazeSize: () => [Math.round(render()[0]), Math.round(render()[1])],
    frameActions: () => e.kf_tas_actions(handle),
  };
  const session = new TasProject(adapter, config, identity, { checkpointInterval: 17, maxCheckpoints: 6 });
  return {
    session,
    adapter,
    close() { session.dispose(); assert.equal(allocated.size, 0); e.kf_free(handle); handle = null; },
  };
}

test('plain seeded projects omit forward-only compat envelope; custom-map projects embed & round-trip cleanly', async () => {
  const f = await createFixture();
  try {
    // 1. Plain seeded export stays byte-compatible with legacy builds (no features/minAppVersion).
    f.session.step([1, 0]);
    const plain = f.session.exportProject();
    assert.equal(plain.schemaVersion, undefined);
    assert.equal(plain.minAppVersion, undefined);
    assert.equal(plain.features, undefined);
    assert.deepEqual(describeExportLegacyWarnings(plain, 'zh'), []);
    const seededSize = f.adapter.mazeSize();

    // 2. Apply custom map via undoable transaction.
    const arena = makeSimpleCustomMap({ name: 'Test 6x4', width: 6, height: 4, wallAt: { x: 2, y: 1, side: 'b' } });
    await f.session.setMapCustomMap(arena, { clearInputs: true });
    assert.deepEqual(f.adapter.mazeSize(), [6, 4]);
    assert.equal(f.session.maps[0].customMap.name, 'Test 6x4');
    f.session.step([1, 0]);
    f.session.step([1 | 16, 0]);

    const exported = f.session.exportProject();
    assert.equal(exported.schemaVersion, CURRENT_PROJECT_SCHEMA_VERSION);
    assert.equal(exported.appVersion, CURRENT_APP_VERSION);
    assert.equal(exported.minAppVersion, '0.2.3');
    assert.ok(exported.features.some((x) => x.id === 'custom-maps'));
    assert.equal(exported.maps[0].customMap.width, 6);
    assert.equal(exported.maps[0].customMap.height, 4);
    assert.equal(describeExportLegacyWarnings(exported, 'zh').length, 1);

    // 3. ActionCache key changes when custom map changes.
    const keyWithArena = f.session.mapCacheKey(0);
    const arena2 = makeSimpleCustomMap({ name: 'Test 7x5', width: 7, height: 5 });
    await f.session.setMapCustomMap(arena2, { clearInputs: true });
    assert.deepEqual(f.adapter.mazeSize(), [7, 5]);
    assert.notEqual(f.session.mapCacheKey(0), keyWithArena);

    // 4. Undo restores previous 6x4 custom map + its 2 frames, and second undo restores seeded map!
    assert.equal(await f.session.undo(), true);
    assert.deepEqual(f.adapter.mazeSize(), [6, 4]);
    assert.equal(f.session.length, 2);
    assert.equal(await f.session.undo(), true);
    assert.equal(await f.session.undo(), true);
    assert.equal(await f.session.undo(), true);
    assert.deepEqual(f.adapter.mazeSize(), seededSize);
    assert.equal(f.session.maps[0].customMap, undefined);

    // 5. Re-importing exported custom-map project restores 6x4 arena & frames bit-exactly
    //    even when the first map ID is not 'map-1' (e.g., after deleting Map 1 or exporting a subset).
    const f2 = await createFixture();
    try {
      await f2.session.importProjectAsync(exported);
      assert.deepEqual(f2.adapter.mazeSize(), [6, 4]);
      assert.equal(f2.session.maps[0].customMap.name, 'Test 6x4');
      assert.equal(f2.session.length, 2);
    } finally {
      f2.close();
    }
    const f3 = await createFixture();
    try {
      const renamedFirst = structuredClone(exported);
      renamedFirst.maps[0].id = 'map-2';
      await f3.session.importProjectAsync(renamedFirst, { allowSalvage: true, lang: 'zh' });
      assert.deepEqual(f3.adapter.mazeSize(), [6, 4]);
      assert.equal(f3.session.maps[0].customMap.name, 'Test 6x4');
    } finally {
      f3.close();
    }

    // 6. setMapSeed clears active customMap cleanly (and is undoable).
    await f.session.setMapCustomMap(arena, { clearInputs: true });
    assert.deepEqual(f.adapter.mazeSize(), [6, 4]);
    await f.session.setMapSeed(998877, { seekToStart: true });
    assert.equal(f.session.maps[0].customMap, undefined);
    assert.equal(await f.session.undo(), true);
    assert.deepEqual(f.adapter.mazeSize(), [6, 4]);
  } finally {
    f.close();
  }
});

test('compatibility salvage preserves valid content across future versions, unknown features, missing AIs, and partial corruption', async () => {
  const f = await createFixture();
  try {
    const validArena = makeSimpleCustomMap({ name: 'Good Map', width: 5, height: 4 });
    const futureProject = {
      format: 'killfield-tas',
      version: 9,
      schemaVersion: 3,
      appVersion: '0.9.0',
      minAppVersion: '0.9.0',
      features: [
        { id: 'custom-maps', label: '自制地图', minAppVersion: '0.2.3' },
        { id: 'lasers-v2', label: '激光武器 v2', minAppVersion: '0.9.0' },
      ],
      extensions: { replayAnnotations: { pins: [10, 20] } },
      futureTopField: { enabled: true },
      fps: 25,
      identity,
      config: {
        seed: 424242,
        controllers: ['manual', 'future-super-ai-v99'],
        mapSeeds: [424242, 777777],
      },
      activeMapIndex: 99, // out of range -> should clamp to 0
      maps: [
        {
          id: 'map-1',
          frame: 2,
          inputs: [[1, 0], [4, 0], [999999, -5]], // 3rd frame corrupt -> clamped
          customMap: validArena,
          futurePerMapThing: true,
          completed: false,
          endFrame: null,
          paddingFrames: 0,
        },
        {
          id: 'map-2',
          frame: 50, // exceeds length -> clamped
          inputs: [[2, 0]],
          customMap: { width: 1, height: 1, cells: [] }, // corrupt customMap -> falls back to seed
          completed: false,
          endFrame: null,
          paddingFrames: 0,
        },
      ],
      slots: [
        { name: 'bad-slot', project: { format: 'wrong' } }, // corrupt slot -> dropped cleanly
      ],
    };

    // Strict mode MUST still reject tampered/future files.
    await assert.rejects(() => f.session.importProjectAsync(futureProject));

    // Salvage mode preserves every compatible part & reports every cause + exact source.
    const report = await f.session.importProjectAsync(futureProject, { allowSalvage: true, lang: 'zh' });
    assert.equal(report.hasIssues, true);
    assert.equal(report.preservedMaps, 2);
    assert.equal(report.totalMaps, 2);
    assert.equal(report.preservedFrames, 4);
    assert.equal(report.repairedFrames, 1);
    assert.equal(report.fileAppVersion, '0.9.0');

    const causes = new Set(report.issues.map((i) => i.cause));
    assert.ok(causes.has(COMPAT_CAUSES.VERSION_TOO_NEW), 'flags version_too_new');
    assert.ok(causes.has(COMPAT_CAUSES.UNSUPPORTED_FEATURE), 'flags unsupported_feature');
    assert.ok(causes.has(COMPAT_CAUSES.MISSING_CONTROLLER), 'flags missing_controller');
    assert.ok(causes.has(COMPAT_CAUSES.CORRUPT_DATA), 'flags corrupt_data');
    assert.ok(report.issues.every((i) => typeof i.source === 'string' && i.source.length > 0), 'every issue specifies source');

    // Verify salvaged state actually runs in WASM!
    assert.deepEqual(f.adapter.mazeSize(), [5, 4]); // Map 1 valid customMap preserved!
    assert.equal(f.session.maps[1].customMap, undefined); // Map 2 corrupt customMap cleanly fell back to seed!
    assert.deepEqual(f.session.config.controllers, ['manual', 'manual']); // Unknown AI degraded to manual!
    assert.equal(f.session.activeMapIndex, 0);
    assert.equal(f.session.frame, 2);
    assert.equal(f.session.maps[0].inputs.length, 3);
    assert.deepEqual(f.session.maps[0].inputs[0], [1, 0]);
    assert.deepEqual(f.session.maps[0].inputs[1], [4, 0]);
  } finally {
    f.close();
  }
});

test('unrecoverable payload returns structured fatal compatibility report with exact source', () => {
  const badFormat = analyzeAndSalvageProject({ format: 'other-game', version: 1 }, { knownIdentity: identity, lang: 'en' });
  assert.equal(badFormat.ok, false);
  assert.equal(badFormat.report.issues[0].cause, COMPAT_CAUSES.CORRUPT_DATA);
  assert.match(badFormat.report.issues[0].source, /format/i);

  const emptyMaps = analyzeAndSalvageProject({ format: 'killfield-tas', version: 4, fps: 25, identity, config, maps: [] }, { knownIdentity: identity, lang: 'zh' });
  assert.equal(emptyMaps.ok, false);
  assert.ok(emptyMaps.report.issues.some((i) => i.cause === COMPAT_CAUSES.CORRUPT_DATA && i.source.includes('maps')));
});

test('insertFrameAt and removeFrameAt shift inputs & generators cleanly and undo/redo atomically', async () => {
  const f = await createFixture();
  try {
    f.session.step([1, 0]); // F0
    f.session.step([4, 0]); // F1
    f.session.step([16, 0]); // F2
    await f.session.seekAsync(1);
    f.session.setControllersAtCursor(['manual', 'manual']); // generator switch at F1

    // Insert blank frame before F1 -> old F1 moves to F2, switch moves to F2
    f.session.insertFrameAt(1, [0, 0]);
    assert.equal(f.session.length, 4);
    assert.deepEqual(f.session.inputs.map((v) => v.slice(0, 2)), [[1, 0], [0, 0], [4, 0], [16, 0]]);
    assert.deepEqual(f.session.controllersAt(1), ['manual', 'laika']);
    assert.deepEqual(f.session.controllersAt(2), ['manual', 'manual']);

    // Delete single frame F1 -> back to 3 frames, switch moves back to F1
    assert.equal(f.session.removeFrameAt(1), true);
    assert.equal(f.session.length, 3);
    assert.deepEqual(f.session.inputs.map((v) => v.slice(0, 2)), [[1, 0], [4, 0], [16, 0]]);
    assert.deepEqual(f.session.controllersAt(1), ['manual', 'manual']);

    // Undo restores the inserted blank frame!
    assert.equal(await f.session.undo(), true);
    assert.equal(f.session.length, 4);
    assert.deepEqual(f.session.inputs[1].slice(0, 2), [0, 0]);
  } finally {
    f.close();
  }
});

test('explicit tas flag distinguishes TAS projects from read-only recordings and survives compat salvage', async () => {
  const f = await createFixture();
  try {
    // 1. Newly created TAS projects always emit tas: true.
    assert.equal(f.session.isTas, true);
    f.session.step([1, 0]);
    assert.equal(f.session.exportProject().tas, true);
    assert.equal(f.session.exportProjectSubset([0]).tas, true);

    await f.session.newProject({ seed: 987654, controllers: ['manual', 'laika'] }, { clearSlots: true });
    assert.equal(f.session.isTas, true);
    assert.equal(f.session.exportProject().tas, true);

    // 2. MatchRecorder recordings omit `tas` and load as read-only (isTas === false).
    const rec = new MatchRecorder({ identity, config: { seed: 555, controllers: ['laika', 'manual'] }, meta: { mode: 'play', opponent: 'laika' } });
    rec.append({ aiMasks: [255, 255], human: { movement: { forward: 1, backup: 0, turnLeft: 0, turnRight: 0 }, fire: 0, discrete: true } });
    rec.append({ aiMasks: [255, 255], human: { movement: { forward: 0, backup: 1, turnLeft: 0, turnRight: 0 }, fire: 0, discrete: true } });
    const recSnap = rec.snapshot();
    assert.equal(recSnap.tas, undefined);

    const compatClean = analyzeAndSalvageProject(recSnap, { knownIdentity: identity, lang: 'zh' });
    assert.equal(compatClean.ok, true);
    assert.equal(compatClean.report.hasIssues, false);
    assert.equal(compatClean.project.tas, undefined);

    const compatTas = analyzeAndSalvageProject({ ...recSnap, tas: true }, { knownIdentity: identity, lang: 'zh' });
    assert.equal(compatTas.ok, true);
    assert.equal(compatTas.report.hasIssues, false);
    assert.equal(compatTas.project.tas, true);

    const compatBad = analyzeAndSalvageProject({ ...recSnap, tas: 'yes' }, { knownIdentity: identity, lang: 'zh' });
    assert.equal(compatBad.ok, true);
    assert.equal(compatBad.report.hasIssues, true);
    assert.ok(compatBad.report.issues.some((i) => i.cause === COMPAT_CAUSES.CORRUPT_DATA && i.source.includes('tas')));
    assert.equal(compatBad.project.tas, undefined);

    await f.session.importProjectAsync(recSnap, { allowSalvage: true, lang: 'zh' });
    assert.equal(f.session.isTas, false);
    assert.equal(f.session.exportProject().tas, undefined);
    assert.equal(f.session.exportProjectSubset([0]).tas, undefined);

    // Reading/navigation keeps isTas === false.
    assert.equal(f.session.replayStep({ roundOnly: true }), true);
    await f.session.seekAsync(0);
    assert.equal(f.session.isTas, false);
    assert.equal(f.session.exportProject().tas, undefined);

    // convertToTas flips flag explicitly.
    assert.equal(f.session.convertToTas(), true);
    assert.equal(f.session.convertToTas(), false);
    assert.equal(f.session.isTas, true);
    assert.equal(f.session.exportProject().tas, true);

    // 3. Programmatic mutations auto-promote read-only projects to tas: true.
    for (const mutateFn of [
      (s) => s.edit(0, [0, 4]),
      (s) => s.setControllersAtCursor(['manual', 'manual']),
      (s) => s.insertFrameAt(0, [0, 0]),
      (s) => s.truncateFrom(0),
      (s) => s.setMapSeed(44444, { seekToStart: true }),
    ]) {
      await f.session.importProjectAsync(recSnap, { allowSalvage: true, lang: 'zh' });
      assert.equal(f.session.isTas, false);
      await mutateFn(f.session);
      assert.equal(f.session.isTas, true);
      assert.equal(f.session.exportProject().tas, true);
    }

    // 4. Ranked replay helper respects explicit tas: true flag.
    const rankedProj = {
      format: 'killfield-tas',
      version: 5,
      fps: 25,
      identity,
      config: { seed: 123, controllers: ['hybrid', 'manual'], ranked: { opponent: 'hybrid', delayFrames: 0, openingDelaySeconds: 0.5, name: 'Player' } },
      activeMapIndex: 0,
      maps: [{ id: 'map-1', frame: 0, inputs: [[32 | 8, 0]], completed: false, endFrame: null, paddingFrames: 0 }],
    };
    assert.equal(isUnmodifiedRankedProject(rankedProj), true);
    assert.equal(isUnmodifiedRankedProject({ ...rankedProj, tas: true }), false);
  } finally {
    f.close();
  }
});

test('TasUI blocks edits in read-only recording mode, allows replay stepping, and stops at tail', async () => {
  const ui = Object.create(TasUI.prototype);
  let converted = 0;
  let stepped = 0;
  let saved = 0;
  let promptCalls = 0;
  const statuses = [];
  let acceptPrompt = false;
  ui.language = 'zh';
  ui.busy = false;
  ui.recording = false;
  ui.frameChord = null;
  ui.hooks = {
    paused: () => true,
    changed: () => { saved++; },
    onConvertToTas: () => { converted++; },
  };
  ui.status = (msg) => { statuses.push(msg); };
  ui.refresh = () => {};
  ui.finishStepHold = () => {};
  ui.clearKeyboard = () => {};
  ui.stopRecording = () => {};
  ui.syncGeneratorPickers = () => {};
  ui.$ = (id) => (id === 'tas-controller-0' ? { value: 'manual' } : id === 'tas-controller-1' ? { value: 'laika' } : null);
  ui.review = async () => { promptCalls++; return acceptPrompt; };

  const session = {
    isTas: false,
    frame: 0,
    length: 1,
    activeMapIndex: 0,
    maps: [{ id: 'map-1', inputs: [[1, 0]] }],
    config: { seed: 1, controllers: ['manual', 'manual'] },
    roundEnded: false,
    canStepIntoNextMap: false,
    controllersAt: () => ['manual', 'manual'],
    replayStep() {
      if (this.frame < this.length) { this.frame++; return true; }
      return false;
    },
    step() { stepped++; },
    convertToTas() { this.isTas = true; return true; },
    deleteMap: async () => true,
  };
  ui.session = session;
  assert.equal(ui.isReadOnlyRecording(), true);

  // Sync edits are blocked and never touch autoSave/session.
  ui.pressFrameKey('ArrowUp', 0, 1);
  ui.toggleFrameBit(0, 1);
  ui.setFrameMoveCombo(0, 0);
  await ui.startRecording();
  await ui.applyControllers();
  assert.equal(await ui.deleteMap(0), false);
  ui.autoSave('browse');
  assert.equal(saved, 0);
  assert.equal(session.isTas, false);
  assert.equal(converted, 0);
  assert.ok(promptCalls >= 1);

  // Stepping replays recorded frame without saving, then stops cleanly at tail.
  ui.stepFrame(1, 'timeline');
  assert.equal(session.frame, 1);
  assert.equal(stepped, 0);
  assert.equal(saved, 0);
  ui.stepFrame(1, 'timeline');
  assert.equal(stepped, 0);
  assert.ok(statuses.some((s) => s.includes('只读')));

  // Accepting conversion unlocks editing and triggers onConvertToTas.
  acceptPrompt = true;
  assert.equal(await ui.confirmConvertToTas('编辑'), true);
  assert.equal(session.isTas, true);
  assert.equal(converted, 1);
  assert.equal(ui.isReadOnlyRecording(), false);
});

test('ranked replay frames without inputs[2] keep continuous mode (bit-exact 15-8 replay when present)', async () => {
  // Synthetic check: toTasReplayInput omits inputs[2] for exact 0/1 axes and no edges,
  // yet ranked replays must still pass continuous = 1 to kf_set_input via applyRankedHuman.
  const input = toTasReplayInput({ forward: 0, backup: 0, turnLeft: 1, turnRight: 0, fire: 0, action: 8 }, []);
  assert.equal(input.length, 2, 'exact integer axes with no fire edges omit inputs[2]');
  const calls = [];
  applyRankedHuman(
    { kf_set_input: (...args) => calls.push(args), kf_set_fire_immediate: () => false },
    1,
    input,
  );
  assert.deepEqual(calls, [[1, 1, 0, 0, 1, 0, 0, 1]], 'continuous flag must be 1 even without inputs[2]');

  // Real 15-8.json verification (matches T:\...\killfield-Human,-WIN!.mp4: 26 rounds, 15 wins, 8 losses, 3 draws).
  const samplePath = 'T:\\My_Laptop\\影音素材\\视频\\Hybrid录像\\15-8.json';
  if (!existsSync(samplePath)) return;
  const record = JSON.parse(await readFile(samplePath, 'utf8'));
  const { settings, frames, events } = await readRankedReplay(record);
  const wasm = (await WebAssembly.instantiate(bytes, {})).instance.exports;
  const game = wasm.kf_new(record.seed, 0);
  try {
    const ranked = new RankedOpponent(settings, wasm, game);
    let eventIndex = 0;
    let rounds = 0;
    let firstEnd = null;
    for (let i = 0; i < frames.length; i++) {
      const edges = [];
      while (events[eventIndex]?.frame === i) edges.push(events[eventIndex++].value);
      const inp = toTasReplayInput(frames[i], edges);
      const aiAction = ranked.decide(inp[0], () => 8);
      wasm.kf_set_hybrid_action(game, 0, aiAction);
      applyRankedHuman(wasm, game, inp);
      const flags = wasm.kf_step(game);
      ranked.afterStep(wasm, game, flags);
      if (flags & 1) {
        rounds++;
        if (firstEnd === null) firstEnd = i + 1;
      }
    }
    const transitions = rounds;
    const ptr = wasm.kf_render_ptr(game);
    const len = wasm.kf_render_len(game);
    const world = new Float32Array(wasm.memory.buffer, ptr, len);
    const finalRound = world[9] | 0;
    const losses = world[10] | 0;
    const wins = world[11] | 0;
    assert.equal(transitions, 25, '25 round transitions across 26 rounds');
    assert.equal(finalRound, 26, 'exact 26 rounds matching reference video');
    assert.equal(wins, 15, 'human wins = 15');
    assert.equal(losses, 8, 'hybrid wins = 8');
    assert.equal(finalRound - wins - losses, 3, 'draws = 3');
    assert.equal(firstEnd, 579, 'Round 1 ends at frame 579');
  } finally {
    wasm.kf_free(game);
  }
});

test('TasProject ranked config defaults roles to black/red and TasUI sets rolesSwapped for Left-Red Right-Black', async () => {
  const f = await createFixture();
  try {
    const fakeRanked = Object.create(TasProject.prototype);
    fakeRanked._core = {
      config: {
        seed: 42,
        controllers: ['hybrid', 'manual'],
        ranked: { opponent: 'hybrid', delayFrames: 0, openingDelaySeconds: 0, name: 'Human' },
      },
    };
    assert.deepEqual(fakeRanked.roles, ['black', 'red']);
    assert.equal(fakeRanked.isRedSeat(0), false);
    assert.equal(fakeRanked.isRedSeat(1), true);

    const ui = Object.create(TasUI.prototype);
    ui.language = 'zh';
    ui.session = fakeRanked;
    ui.editSeat = 1;
    ui.collapsedSeats = [false, false];
    ui.centerFollow = true;
    ui.configRoot = { dataset: {}, querySelectorAll: () => [] };
    const assistSources = { dataset: {} };
    ui.panelRoot = {
      querySelector: (sel) => (sel === '.tas-assist-sources' ? assistSources : null),
      querySelectorAll: () => [],
    };
    ui.$ = () => null;
    assert.deepEqual(ui.displaySeatOrder(), [1, 0], 'ranked black/red displays Red seat 1 left, Black seat 0 right');
    const thead = ui.timelineTheadHtml();
    assert.ok(thead.indexOf('data-seat-heading="1"') < thead.indexOf('data-seat-heading="0"'), 'Red column renders before Black column');
    assert.ok(thead.includes('data-seat-select="1"') && thead.includes('data-fold-seat="1"'), 'merged header separates select & fold buttons');
    assert.ok(thead.includes('data-active-seat="1"'), 'active editing seat is marked');
    ui.syncSeatRoleMarkup();
    assert.equal(ui.configRoot.dataset.rolesSwapped, '1');
    assert.equal(assistSources.dataset.rolesSwapped, '1');

    // Standard red/black keeps [0, 1].
    fakeRanked._core.config = { seed: 42, controllers: ['manual', 'laika'], roles: ['red', 'black'] };
    assert.deepEqual(ui.displaySeatOrder(), [0, 1]);
  } finally {
    f.close();
  }
});

test('timeline scroll seek pauses background work, uses ±1 fast path, and avoids same-direction abort livelock', async () => {
  const ui = Object.create(TasUI.prototype);
  let interactions = 0;
  let replaySteps = 0;
  let backSteps = 0;
  let seekAsyncCalls = 0;
  let abortCount = 0;
  let intentWakes = 0;
  const refreshModes = [];
  let resolveFirstSeek = null;

  ui.active = true;
  ui.recording = false;
  ui.busy = false;
  ui.centerFollow = true;
  ui.globalPreview = false;
  ui.dialogOpen = false;
  ui._cachedTimelineHeight = 300;
  ui.hooks = {
    paused: () => true,
    pause: () => {},
    noteTimelineInteraction: () => { interactions++; },
    resetClock: () => {},
    paintNow: () => {},
    intentWake: () => { intentWakes++; },
  };
  ui.resetFrameOverwriteEdit = () => {};
  ui.clearKeyboard = () => {};
  ui.syncGeneratorPickers = () => {};
  ui.refreshFrameView = (pb) => { refreshModes.push(pb); };
  ui.glideToFrame = () => {};
  ui.panelRoot = { querySelector: () => null };
  ui.session = {
    frame: 10,
    length: 100,
    playableLength: 100,
    disposed: false,
    replayStep() { replaySteps++; this.frame++; return true; },
    stepBack() { backSteps++; this.frame--; return true; },
    async seekAsync(goal, { signal }) {
      seekAsyncCalls++;
      signal?.addEventListener('abort', () => { abortCount++; });
      await new Promise((resolve) => {
        if (!resolveFirstSeek) resolveFirstSeek = resolve;
        else resolve();
      });
      if (!signal?.aborted) this.frame = goal;
      return this.frame;
    },
  };

  // 1. Wheel event calls noteTimelineInteraction immediately.
  ui.onTimelineWheel({ ctrlKey: false, deltaY: 120, deltaX: 0, deltaMode: 0, preventDefault() {} }, { clientHeight: 300 });
  assert.ok(interactions >= 1, 'onTimelineWheel notifies interaction immediately');
  await ui._scrollSeekLoop;
  assert.equal(replaySteps, 1, '+1 frame wheel step uses synchronous replayStep');
  assert.equal(seekAsyncCalls, 0, '+1 frame never calls seekAsync');
  assert.deepEqual(refreshModes, [true, false], 'uses lightweight playback refresh while scrolling, full refresh on settle');
  assert.equal(intentWakes, 0, 'intentWake is debounced instead of firing between notches');

  // 2. -1 frame wheel step uses synchronous stepBack.
  refreshModes.length = 0;
  ui.queueScrollSeek(10);
  await ui._scrollSeekLoop;
  assert.equal(backSteps, 1, '-1 frame wheel step uses synchronous stepBack');
  assert.equal(seekAsyncCalls, 0, '-1 frame never calls seekAsync');

  // 3. Same-direction further seek does NOT abort an in-flight forward seek.
  ui.queueScrollSeek(25);
  ui.queueScrollSeek(40);
  assert.equal(abortCount, 0, 'scrolling further forward must not abort in-flight forward seek');
  resolveFirstSeek?.();
  await ui._scrollSeekLoop;
  assert.equal(ui.session.frame, 40);
  assert.equal(seekAsyncCalls, 2);
  ui.cancelScrollSeek();
});

test('chained Map 2+ seed shows master seed placeholder and copyCurrentSeed copies config.seed', async () => {
  const ui = Object.create(TasUI.prototype);
  ui.language = 'zh';
  ui.busy = false;
  ui.recording = false;
  const mapPicker = { dataset: {}, innerHTML: '', scrollLeft: 0, clientWidth: 400, querySelector: () => null };
  const seedField = { dataset: {}, value: '', placeholder: '', disabled: false };
  const seedWrap = { dataset: {}, classList: { toggle() {} } };
  const copyBtn = { dataset: {}, disabled: false };
  const applyBtn = { hidden: true, disabled: true };
  const mapInfo = { textContent: '', dataset: {} };
  const nodes = {
    'tas-map-picker': mapPicker,
    'tas-seed': seedField,
    'tas-seed-wrap': seedWrap,
    'tas-copy-seed': copyBtn,
    'tas-apply-seed': applyBtn,
    'tas-map-info': mapInfo,
  };
  ui.$ = (id) => nodes[id] ?? null;
  ui.session = {
    config: { seed: 2461469572, controllers: ['hybrid', 'manual'] },
    activeMapIndex: 1,
    maps: [{ id: 'map-1', length: 10 }, { id: 'map-2', length: 5 }],
  };
  ui.hooks = { isCustomMapActive: () => false };
  ui.isReadOnlyRecording = () => true;
  ui.syncMapGenPicker = () => {};
  ui.syncSeedApplyVisibility = () => {};
  ui.viewLayout = () => null;
  let copied = '';
  const statuses = [];
  ui.copyTextToClipboard = async (text) => { copied = text; return true; };
  ui.status = (msg) => statuses.push(msg);

  ui.refreshMaps();
  assert.equal(seedField.dataset.chained, '1');
  assert.match(seedField.placeholder, /2461469572/);
  assert.equal(copyBtn.disabled, false);
  assert.match(mapPicker.innerHTML, /沿用主种子序列/);

  assert.equal(await ui.copyCurrentSeed(), true);
  assert.equal(copied, '2461469572');
  assert.ok(statuses.some((s) => s.includes('2461469572') && s.includes('主种子')));
});

test('playback performance invariants: single-map intent scan, no playback scoreSummary, no offsetWidth read', async () => {
  // 1. refreshQuickAdvance(true) during playback must never read offsetWidth or query quick slots.
  const ui = Object.create(TasUI.prototype);
  let widthReads = 0;
  let slotQueries = 0;
  const slot = {
    children: [{ hidden: false }, { hidden: true }],
    animate() {},
    get offsetWidth() { widthReads++; return 48; },
  };
  const quickBtn = { dataset: {}, disabled: false, textContent: '' };
  const trimBtn = { hidden: false, disabled: false, dataset: {} };
  const slotsWrap = { querySelectorAll() { slotQueries++; return []; } };
  const qaNodes = {
    'tas-quick-advance': quickBtn,
    'tas-delete-slot': slot,
    'tas-trim-after': trimBtn,
    'tas-quick-slots': slotsWrap,
  };
  ui.language = 'zh';
  ui.busy = false;
  ui.recording = false;
  ui.session = { frame: 0, length: 5, activeMapIndex: 0, maps: [{}], roundEnded: false, ghostCount: 0 };
  ui.isReadOnlyRecording = () => false;
  ui.hasPendingMousePad = () => false;
  ui.roundActionsMotionAllowed = () => false;
  ui.cancelDeleteSlotAnim = () => {};
  ui.$ = (id) => qaNodes[id] ?? null;
  ui.refreshQuickAdvance(true);
  assert.equal(widthReads, 0, 'refreshQuickAdvance(true) must not force synchronous layout');
  assert.equal(slotQueries, 0, 'refreshQuickAdvance(true) must skip quick-slot DOM query');
  assert.equal(ui._deleteSlotKind, 'delete');

  // 2. refreshReviewBar(true) must never call scoreSummaryForSeat even when lastReviewSummary is null.
  let summaryCalls = 0;
  ui.assist = { render: true, surfaces: { score: true } };
  ui.lastReviewSummary = null;
  ui.session = { frame: 0, length: 5, activeMapIndex: 1, maps: [{}, {}], markers: {}, roundEnded: false, intentAt: () => null };
  ui.inputSeat = () => 0;
  ui.frameInput = () => [0, 0];
  ui.resolvedMask = () => 0;
  ui.scoreSummaryForSeat = () => { summaryCalls++; return null; };
  ui.refreshReviewWin = () => {};
  const nodes = {
    'tas-review-bar': { hidden: false, dataset: {}, style: {} },
    'tas-review-summary': {},
    'tas-review-win': { dataset: {} },
  };
  ui.$ = (id) => nodes[id] ?? null;
  ui.refreshReviewBar(true);
  assert.equal(summaryCalls, 0, 'refreshReviewBar(true) must never recompute round summary');

  // 3. refreshAssist() passes playback = true when playing and skips refreshRows.
  let keypadPlayback = null;
  let reviewPlayback = null;
  let rowsCalled = false;
  ui.hooks = { paused: () => false, renderDirty: () => {} };
  ui.assist = { render: true, surfaces: { pad: true, timeline: true, score: true, canvas: false } };
  ui.refreshAssistStatus = () => {};
  ui.refreshKeypad = (pb) => { keypadPlayback = pb; };
  ui.refreshReviewBar = (pb) => { reviewPlayback = pb; };
  ui.refreshRows = () => { rowsCalled = true; };
  ui.refreshAssist();
  assert.equal(keypadPlayback, true);
  assert.equal(reviewPlayback, true);
  assert.equal(rowsCalled, false);

  // 4. TasProject.updateIntents only scans active map (never Map 2+).
  const f = await createFixture();
  try {
    f.session.step([1, 0]);
    f.session.maps.push({ id: 'map-2', inputs: [[1, 0], [2, 0]], actions: [0, 0], generators: [[], []], frame: 0, completed: false, endFrame: null, markers: { deaths: [null, null], settlement: null, end: null } });
    f.session._starts.push(1);
    f.session.setIntentEnabled(true);
    f.session.setIntentSource(0, 'laika');
    f.session.setIntentSource(1, 'off');
    f.session.updateIntents({ budgetMs: 50, currentOnly: false });
    assert.equal(f.session.intentScan.ranges.every(([idx]) => idx === 0), true, 'intentScan must only queue active map');
  } finally {
    f.close();
  }
});
