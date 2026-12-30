import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createBlankMap, sanitizeMapEntry, canonicalMapHash, analyseCustomMap,
  fromEngineRenderBuffer, resizeCustomMap, groupIdenticalMaps,
  computePoolProbabilities, pickNextMapFromPool, pickCustomSpawnPair,
  hasMapHoles, completeMapToRectangle, MapLibrary,
} from '../src/map-library.js';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test('blank map analysis validates connectivity and catches enclosed spawns', () => {
  const m = createBlankMap({ width: 4, height: 3, name: 'Demo' });
  assert.equal(analyseCustomMap(m).ok, true);
  assert.equal(analyseCustomMap(m).reachableCount, 12);

  // Enclose cell (0,0) with bottom and right walls; WITH NO SPAWNS placed, no disconnected_tiles warning!
  m.cells[0 * 3 + 0][1] = 1; // bottom of (0,0)
  m.cells[1 * 3 + 0][2] = 1; // left of (1,0)
  const noSpawnsRes = analyseCustomMap(m);
  assert.equal(noSpawnsRes.ok, true);
  assert.equal(noSpawnsRes.warnings.includes('disconnected_tiles'), false);

  m.tankSpawns = [{ x: 0, y: 0, role: 'red' }, { x: 2, y: 2, role: 'black' }];
  const res = analyseCustomMap(m);
  assert.equal(res.ok, false);
  assert.ok(res.warnings.includes('enclosed_spawn'));
});

test('oversized 16x10 maps stay intact and surface persistent oversized_ai warning', () => {
  const cells = Array.from({ length: 16 * 10 }, (_, idx) => [1, 0, idx === 20 ? 1 : 0]);
  const sanitized = sanitizeMapEntry({
    width: 16, height: 10, name: 'WideArena', cells,
    tankSpawns: [{ x: 1, y: 1, role: 'red' }, { x: 14, y: 2, role: 'black' }],
    colours: { defaultFloor: '#ffffff', defaultWall: '#333333', floorCells: { '1,1': '#00ccaa', '15,5': '#ff0000' } },
  });
  assert.equal(sanitized.width, 16);
  assert.equal(sanitized.height, 10);
  assert.equal(sanitized.cells.length, 160);
  assert.equal(sanitized.cells[20][2], 1);
  assert.equal(sanitized.tankSpawns.length, 2);
  assert.equal(sanitized.colours.floorCells['1,1'], '#00ccaa');
  assert.equal(sanitized.colours.floorCells['15,5'], '#ff0000');
  const analysis = analyseCustomMap(sanitized);
  assert.equal(analysis.ok, true);
  assert.equal(analysis.oversizedAi, true);
  assert.ok(analysis.warnings.includes('oversized_ai'));
});

test('identical maps merge into xN badge with combined probability', () => {
  const lib = new MapLibrary(memoryStorage());
  const a = lib.saveMap(createBlankMap({ width: 5, height: 4, name: 'Arena A' }));
  const b = lib.cloneMap(a.id);
  assert.equal(canonicalMapHash(a), canonicalMapHash(b));
  const c = createBlankMap({ width: 5, height: 4, name: 'Arena B' });
  c.cells[0][1] = 1;
  lib.saveMap(c);

  const grouped = groupIdenticalMaps(lib.maps);
  assert.equal(grouped.length, 2);
  const dup = grouped.find((g) => g.hash === canonicalMapHash(a));
  assert.equal(dup.count, 2);
  assert.equal(dup.totalWeight, 2);

  const probs = computePoolProbabilities(lib.maps, { includeInPool: true, weight: 1 });
  assert.equal(Math.round(probs.get(dup.hash)), 50);
  assert.equal(Math.round(probs.get(canonicalMapHash(c))), 25);
  assert.equal(Math.round(probs.get('__random__')), 25);
});

test('resize, import/export, archive, and pool selection work end-to-end', () => {
  const lib = new MapLibrary(memoryStorage());
  const m = createBlankMap({ width: 4, height: 3, name: 'Main', group: 'Ranked' });
  m.colours.floorCells['1,1'] = '#ddeeff';
  m.cells[0][1] = 1;
  const saved = lib.saveMap(m);
  const grown = resizeCustomMap(saved, 6, 5);
  assert.equal(grown.width, 6);
  assert.equal(grown.height, 5);
  assert.equal(grown.colours.floorCells['1,1'], '#ddeeff');
  assert.equal(grown.cells[0][1], 1);

  const json = lib.exportJson();
  const lib2 = new MapLibrary(memoryStorage());
  const imported = lib2.importJson(json);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].name, 'Main');

  lib.setArchived(saved.id, true);
  assert.equal(lib.list({ includeArchived: false }).length, 0);
  assert.equal(lib.list({ includeArchived: true }).length, 1);

  lib.setArchived(saved.id, false);
  const seq = pickNextMapFromPool({ mode: 'list-seq', index: 0, maps: lib.maps, randomConfig: { includeInPool: false } });
  assert.equal(seq.kind, 'custom');
  assert.equal(seq.map.id, saved.id);
});

test('fromEngineRenderBuffer reconstructs exact interior walls', () => {
  const w = 3, h = 2, scale = 50;
  const header = 18 + 120;
  const buf = new Float32Array(header + 8);
  buf[0] = w; buf[1] = h; buf[2] = scale; buf[5] = 2;
  // Horizontal interior wall at y=1, x in [0,1] -> cell (0,0) bottom=1
  buf[header + 0] = 0; buf[header + 1] = 50; buf[header + 2] = 50; buf[header + 3] = 50;
  // Vertical interior wall at x=2, y in [1,2] -> cell (2,1) left=1
  buf[header + 4] = 100; buf[header + 5] = 50; buf[header + 6] = 100; buf[header + 7] = 100;
  const parsed = fromEngineRenderBuffer(buf);
  assert.equal(parsed.width, 3);
  assert.equal(parsed.height, 2);
  assert.equal(parsed.cells[0 * 2 + 0][1], 1);
  assert.equal(parsed.cells[2 * 2 + 1][2], 1);
  assert.equal(sanitizeMapEntry(parsed).width, 3);
});

test('unlimited spawns are preserved and enclosed/disconnected spawn analysis is exact', () => {
  const m = createBlankMap({ width: 5, height: 4, name: 'Multi' });
  m.tankSpawns = [
    { x: 0, y: 0, role: 'red', baseAngle: 90, angleSpread: 120 },
    { x: 1, y: 0, role: 'red', baseAngle: 90, angleSpread: 120 },
    { x: 3, y: 3, role: 'black', baseAngle: 270, angleSpread: 60 },
    { x: 4, y: 3, role: 'auto', baseAngle: 0, angleSpread: 360 },
  ];
  const clean = sanitizeMapEntry(m);
  assert.equal(clean.tankSpawns.length, 4, 'must NOT truncate spawns to 2');
  const res = analyseCustomMap(clean);
  assert.equal(res.ok, true);
  assert.equal(res.spawnCount, 4);

  // Seal cell (4,0) with NO spawn inside — only non-fatal disconnected_tiles, NOT enclosed_spawn!
  clean.cells[4 * 4 + 0][1] = 1; // bottom of (4,0)
  clean.cells[4 * 4 + 0][2] = 1; // left of (4,0)
  const unusedPocket = analyseCustomMap(clean);
  assert.equal(unusedPocket.ok, true);
  assert.equal(unusedPocket.warnings.includes('enclosed_spawn'), false);
  assert.equal(unusedPocket.warnings.includes('disconnected_tiles'), true);

  // Now put a 5th spawn inside the sealed cell (4,0) — MUST catch enclosed_spawn & spawns_disconnected!
  clean.tankSpawns.push({ x: 4, y: 0, role: 'auto', baseAngle: 0, angleSpread: 360 });
  const sealed = analyseCustomMap(clean);
  assert.equal(sealed.ok, false);
  assert.equal(sealed.warnings.includes('enclosed_spawn'), true);
  assert.equal(sealed.warnings.includes('spawns_disconnected'), true);

  // pickCustomSpawnPair picks distinct red/black candidates deterministically.
  clean.tankSpawns.pop();
  const [s0, s1] = pickCustomSpawnPair(clean, ['red', 'black'], () => 0.25);
  assert.ok(s0 && s1);
  assert.notEqual(`${s0.x},${s0.y}`, `${s1.x},${s1.y}`);
  assert.equal(s0.role, 'red');
  assert.equal(s1.role, 'black');
});

test('completeMapToRectangle fills corner & interior holes while preserving all original exterior walls', () => {
  // 4x3 L-shape missing top-left 2x1 cutout (0,0) & (1,0), plus painted exterior wall h:0:0
  const m = createBlankMap({ width: 4, height: 3, name: 'LShape' });
  m.cells[0 * 3 + 0] = [0, 0, 0];
  m.cells[1 * 3 + 0] = [0, 0, 0];
  // Existing interior wall between (2,1) and (2,2)
  m.cells[2 * 3 + 1][1] = 1;
  m.colours.wallSegments['h:0:0'] = '#ff5500';
  assert.equal(hasMapHoles(m), true);

  const { map: rect, addedTiles } = completeMapToRectangle(m);
  assert.equal(addedTiles.length, 2);
  assert.equal(hasMapHoles(rect), false);
  // Original exterior walls separating cutout from playable area MUST become explicit interior walls:
  // bottom of (0,0) & (1,0) separating from (0,1) & (1,1)
  assert.equal(rect.cells[0 * 3 + 0][1], 1);
  assert.equal(rect.cells[1 * 3 + 0][1], 1);
  // left of (2,0) separating (1,0) from (2,0)
  assert.equal(rect.cells[2 * 3 + 0][2], 1);
  // Original interior wall and painted exterior wall color remain intact
  assert.equal(rect.cells[2 * 3 + 1][1], 1);
  assert.equal(rect.colours.wallSegments['h:0:0'], '#ff5500');
  // No spurious wall between the two filled void tiles (0,0) and (1,0)
  assert.equal(rect.cells[1 * 3 + 0][2], 0);

  // Even without explicit spawns, pickCustomSpawnPair must NOT leave spawns trapped in sealed (0,0)-(1,0)!
  const [p0, p1] = pickCustomSpawnPair(rect, ['red', 'black'], () => 0.1);
  assert.ok(p0 && p1);
  assert.notEqual(`${p0.x},${p0.y}`, '0,0');
  assert.notEqual(`${p0.x},${p0.y}`, '1,0');
  assert.notEqual(`${p1.x},${p1.y}`, '0,0');
  assert.notEqual(`${p1.x},${p1.y}`, '1,0');

  // Interior 1-tile hole at (1,1) in a 3x3 courtyard preserves all 4 enclosing walls
  const ring = createBlankMap({ width: 3, height: 3, name: 'Courtyard' });
  ring.cells[1 * 3 + 1] = [0, 0, 0];
  const { map: filledRing, addedTiles: ringAdded } = completeMapToRectangle(ring);
  assert.equal(ringAdded.length, 1);
  assert.equal(hasMapHoles(filledRing), false);
  assert.equal(filledRing.cells[1 * 3 + 0][1], 1); // top wall of (1,1)
  assert.equal(filledRing.cells[1 * 3 + 1][1], 1); // bottom wall of (1,1)
  assert.equal(filledRing.cells[1 * 3 + 1][2], 1); // left wall of (1,1)
  assert.equal(filledRing.cells[2 * 3 + 1][2], 1); // right wall of (1,1)

  // Already-rectangular map is a no-op
  const noop = completeMapToRectangle(filledRing);
  assert.equal(noop.addedTiles.length, 0);
});

test('group folder CRUD, group-scoped pool picking, and playlist selection work end-to-end', () => {
  const lib = new MapLibrary(memoryStorage());
  lib.createGroupFolder('单挑图池');
  lib.createGroupFolder('测试图');
  assert.deepEqual(lib.groups(), ['单挑图池', '测试图']);

  const m1 = lib.saveMap(createBlankMap({ width: 5, height: 4, name: 'A1', group: '单挑图池' }));
  const m2 = lib.saveMap(createBlankMap({ width: 6, height: 4, name: 'A2', group: '单挑图池' }));
  const m3 = lib.saveMap(createBlankMap({ width: 4, height: 4, name: 'B1', group: '' }));

  assert.equal(lib.list({ group: '单挑图池' }).length, 2);
  assert.equal(lib.list({ group: '__ungrouped__' }).length, 1);

  // Group-scoped pool picking only draws from the selected group
  const draw0 = pickNextMapFromPool({ mode: 'list-seq', index: 0, maps: lib.maps, group: '单挑图池' });
  const draw1 = pickNextMapFromPool({ mode: 'list-seq', index: 1, maps: lib.maps, group: '单挑图池' });
  assert.equal(draw0.kind, 'custom');
  assert.equal(draw1.kind, 'custom');
  assert.equal(draw0.map.group, '单挑图池');
  assert.equal(draw1.map.group, '单挑图池');
  assert.notEqual(draw0.map.id, draw1.map.id);

  // Rename group propagates to maps and genGroup
  lib.setGenPlaylist({ source: 'group:单挑图池', order: 'rand' });
  assert.equal(lib.getGenSource(), 'group:单挑图池');
  assert.equal(lib.genMode, 'list-rand');
  lib.renameGroupFolder('单挑图池', '竞技图池');
  assert.equal(lib.getById(m1.id).group, '竞技图池');
  assert.equal(lib.getById(m2.id).group, '竞技图池');
  assert.equal(lib.getGenSource(), 'group:竞技图池');

  // Remove group moves maps back to ungrouped WITHOUT deleting them
  lib.removeGroupFolder('竞技图池');
  assert.equal(lib.getById(m1.id).group, '');
  assert.equal(lib.getById(m2.id).group, '');
  assert.equal(lib.list({ group: '__ungrouped__' }).length, 3);
  assert.equal(lib.getById(m3.id).name, 'B1');
});
