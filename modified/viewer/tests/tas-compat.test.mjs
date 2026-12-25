import assert from 'node:assert/strict';
import test from 'node:test';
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

    // 5. Re-importing exported custom-map project restores 6x4 arena & frames bit-exactly.
    const f2 = await createFixture();
    try {
      await f2.session.importProjectAsync(exported);
      assert.deepEqual(f2.adapter.mazeSize(), [6, 4]);
      assert.equal(f2.session.maps[0].customMap.name, 'Test 6x4');
      assert.equal(f2.session.length, 2);
    } finally {
      f2.close();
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
