/** Palette: categories, validation, per-mode overrides and canvas mapping. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PALETTE_GROUPS, PALETTE_ITEMS, PALETTE_MODES, PALETTE_DEFAULTS, PALETTE_PRESETS,
  sanitizeColour, sanitizePalette, sanitizeAll, resolveColour,
  cssOverrides, canvasPalette, isCustomised, palettePresetsFor, matchesPreset,
} from '../src/theme-palette.js';

test('every palette item is filed under a real category', () => {
  const groupIds = new Set(PALETTE_GROUPS.map((group) => group.id));
  assert.equal(groupIds.size, PALETTE_GROUPS.length, 'category ids are unique');
  const seen = new Set();
  for (const item of PALETTE_ITEMS) {
    assert.ok(groupIds.has(item.group), `${item.id} belongs to a known category`);
    assert.ok(!seen.has(item.id), `${item.id} is declared once`);
    seen.add(item.id);
    // Each entry must land somewhere: a CSS variable, the canvas theme, or a tank.
    assert.ok(item.css || item.theme || item.tank, `${item.id} has a target`);
  }
  // Every category actually holds something, so the dialog never shows an empty section.
  for (const group of PALETTE_GROUPS) {
    assert.ok(PALETTE_ITEMS.some((item) => item.group === group.id), `${group.id} is not empty`);
  }
});

test('every mode ships a valid colour for every item', () => {
  for (const mode of PALETTE_MODES) {
    for (const item of PALETTE_ITEMS) {
      const value = PALETTE_DEFAULTS[mode][item.id];
      assert.equal(sanitizeColour(value), value, `${mode}/${item.id} is a plain hex colour`);
    }
  }
  // The dark themes must actually differ from light, or the toggle does nothing.
  assert.notEqual(PALETTE_DEFAULTS['full-dark'].paper, PALETTE_DEFAULTS.light.paper);
  assert.notEqual(PALETTE_DEFAULTS['page-dark'].surface, PALETTE_DEFAULTS.light.surface);
  // "页面深色" keeps the arena light; that is the whole point of the mode.
  for (const id of ['arenaPage', 'arenaGround', 'arenaWall', 'bullet', 'outline', 'tankRedBody', 'tankBlackBody']) {
    assert.equal(PALETTE_DEFAULTS['page-dark'][id], PALETTE_DEFAULTS.light[id], `page-dark keeps ${id} light`);
  }
  // "全屏深色" lightens the black tank so it stays visible on a dark floor.
  assert.notEqual(PALETTE_DEFAULTS['full-dark'].tankBlackBody, PALETTE_DEFAULTS.light.tankBlackBody);
});

test('colours are validated and normalised', () => {
  assert.equal(sanitizeColour('#ABC'), '#aabbcc');
  assert.equal(sanitizeColour('  #112233 '), '#112233');
  assert.equal(sanitizeColour('#11223344'), null, 'alpha is not accepted');
  assert.equal(sanitizeColour('red'), null);
  assert.equal(sanitizeColour('rgb(1,2,3)'), null);
  assert.equal(sanitizeColour(42), null);
  assert.equal(sanitizeColour(''), null);
});

test('stored palettes drop unknown items and bad colours', () => {
  const clean = sanitizePalette({ ink: '#ABC', nope: '#123456', paper: 'nonsense' });
  assert.deepEqual(clean, { ink: '#aabbcc' });
  assert.deepEqual(sanitizeAll(null), {});
  assert.deepEqual(sanitizeAll({ 'not-a-mode': { ink: '#000000' } }), {});
  const all = sanitizeAll({ light: { ink: '#000000' }, 'full-dark': { paper: '#111111' } });
  assert.deepEqual(Object.keys(all).sort(), ['full-dark', 'light']);
});

test('only changed entries become inline overrides', () => {
  const custom = { light: { ink: '#000000' } };
  const vars = cssOverrides('light', custom);
  // The stylesheet keeps its own alpha borders because they are never overridden.
  assert.deepEqual(vars, { '--ink': '#000000' });
  assert.equal('--line' in vars, false);
  // Another mode contributes nothing.
  assert.deepEqual(cssOverrides('full-dark', custom), {});
  // The canvas palette is always complete, falling back to the shipped colours.
  const canvas = canvasPalette('light', custom);
  assert.equal(canvas.theme.ground, PALETTE_DEFAULTS.light.arenaGround);
  assert.equal(canvas.tanks.black.base, PALETTE_DEFAULTS.light.tankBlackBody);
});

test('canvas overrides reach the arena and both tanks', () => {
  const custom = { 'full-dark': { arenaGround: '#000001', tankBlackBody: '#abcdef', tankRedTurret: '#123456' } };
  const { theme, tanks } = canvasPalette('full-dark', custom);
  assert.equal(theme.ground, '#000001');
  assert.equal(theme.wall, PALETTE_DEFAULTS['full-dark'].arenaWall, 'untouched entries keep the default');
  assert.equal(tanks.black.base, '#abcdef');
  assert.equal(tanks.red.turret, '#123456');
  assert.equal(tanks.red.base, PALETTE_DEFAULTS['full-dark'].tankRedBody);
});

test('resolve and isCustomised agree per mode', () => {
  const custom = { 'page-dark': { accent: '#ff0000' } };
  assert.equal(resolveColour('page-dark', 'accent', custom), '#ff0000');
  assert.equal(isCustomised('page-dark', 'accent', custom), true);
  assert.equal(resolveColour('light', 'accent', custom), PALETTE_DEFAULTS.light.accent);
  assert.equal(isCustomised('light', 'accent', custom), false);
  assert.equal(resolveColour('light', 'unknown-item', custom), null);
});

test('every theme mode ships valid presets and matchesPreset identifies active ones', () => {
  const validItemIds = new Set(PALETTE_ITEMS.map((item) => item.id));
  for (const mode of PALETTE_MODES) {
    const presets = palettePresetsFor(mode);
    assert.ok(presets.length >= 2, `${mode} has curated presets`);
    assert.ok(PALETTE_PRESETS[mode] === presets);
    for (const preset of presets) {
      assert.ok(preset.id && preset.zh && preset.en, `${mode}/${preset.id} is bilingual`);
      for (const [key, value] of Object.entries(preset.values)) {
        assert.ok(validItemIds.has(key), `${mode}/${preset.id} uses known key ${key}`);
        assert.equal(sanitizeColour(value), value.toLowerCase(), `${mode}/${preset.id}/${key} is valid hex`);
      }
    }
    const [first, second] = presets;
    assert.equal(matchesPreset(mode, first, {}), true, 'default preset matches empty custom overrides');
    const custom = { [mode]: { ...second.values } };
    assert.equal(matchesPreset(mode, second, custom), true, 'applying a preset matches it');
    assert.equal(matchesPreset(mode, first, custom), false, 'and no longer matches default');
  }
});
