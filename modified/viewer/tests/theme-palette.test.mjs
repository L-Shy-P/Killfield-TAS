/** Palette: categories, validation, system auto-follow, independent map/tank/bullet overrides. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PALETTE_GROUPS, PALETTE_ITEMS, PALETTE_MODES, PALETTE_DEFAULTS, PALETTE_PRESETS,
  ENTITY_DEFAULTS, MAP_COLOR_PRESETS, TANKTROUBLE_MAZE_COLOURS,
  sanitizeColour, sanitizePalette, sanitizeAll, sanitizePaletteState,
  resolveColour, resolveThemeMode, normalizeThemePref,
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
    assert.ok(item.css || item.theme || item.tank, `${item.id} has a target`);
  }
  for (const group of PALETTE_GROUPS) {
    assert.ok(PALETTE_ITEMS.some((item) => item.group === group.id), `${group.id} is not empty`);
  }
});

test('dark mode switches UI & map by default while keeping tanks and bullets unchanged', () => {
  for (const mode of PALETTE_MODES) {
    for (const item of PALETTE_ITEMS) {
      const value = PALETTE_DEFAULTS[mode][item.id];
      assert.equal(sanitizeColour(value), value, `${mode}/${item.id} is a plain hex colour`);
    }
  }
  // UI and map follow light ↔ dark by default.
  assert.notEqual(PALETTE_DEFAULTS.dark.paper, PALETTE_DEFAULTS.light.paper);
  assert.notEqual(PALETTE_DEFAULTS.dark.surface, PALETTE_DEFAULTS.light.surface);
  assert.notEqual(PALETTE_DEFAULTS.dark.arenaPage, PALETTE_DEFAULTS.light.arenaPage);
  assert.notEqual(PALETTE_DEFAULTS.dark.arenaGround, PALETTE_DEFAULTS.light.arenaGround);
  assert.notEqual(PALETTE_DEFAULTS.dark.arenaWall, PALETTE_DEFAULTS.light.arenaWall);
  // Tanks & bullets MUST stay unchanged on light ↔ dark switch.
  for (const id of Object.keys(ENTITY_DEFAULTS)) {
    assert.equal(PALETTE_DEFAULTS.dark[id], PALETTE_DEFAULTS.light[id], `${id} stays identical in dark mode`);
  }
  assert.equal(normalizeThemePref(undefined), 'system');
  assert.equal(resolveThemeMode('system', true), 'dark');
  assert.equal(resolveThemeMode('system', false), 'light');
  assert.equal(normalizeThemePref('page-dark'), 'dark');
  assert.equal(normalizeThemePref('full-dark'), 'dark');
});

test('v2 state keeps per-mode map colours independent and entities unchanged across UI modes', () => {
  const st = sanitizePaletteState({
    ui: { dark: { paper: '#101216' } },
    map: { light: { arenaGround: '#eae5d8' }, dark: { arenaGround: '#223344', arenaWall: '#ddeeff' } },
    entities: { tankRedBody: '#cc2233', bullet: '#ffaa00' },
  });
  // Map colours are remembered independently per UI mode (no follow toggle needed).
  assert.equal(resolveColour('light', 'arenaGround', st), '#eae5d8');
  assert.equal(resolveColour('dark', 'arenaGround', st), '#223344');
  assert.equal(resolveColour('light', 'arenaWall', st), PALETTE_DEFAULTS.light.arenaWall);
  assert.equal(resolveColour('dark', 'arenaWall', st), '#ddeeff');
  // Legacy `mapFollowsTheme: false` fixed colours migrate cleanly into empty mode slots.
  const migrated = sanitizePaletteState({
    mapFollowsTheme: false,
    map: { fixed: { arenaGround: '#2a3440', arenaWall: '#b0bac8' }, light: {}, dark: {} },
  });
  assert.equal(resolveColour('light', 'arenaGround', migrated), '#2a3440');
  assert.equal(resolveColour('dark', 'arenaGround', migrated), '#2a3440');
  assert.equal('mapFollowsTheme' in migrated, false);
  // Entities are always identical across light/dark.
  assert.equal(resolveColour('light', 'tankRedBody', st), '#cc2233');
  assert.equal(resolveColour('dark', 'tankRedBody', st), '#cc2233');
  assert.equal(resolveColour('light', 'bullet', st), '#ffaa00');
  assert.equal(resolveColour('dark', 'bullet', st), '#ffaa00');
  // UI stays scoped per mode.
  assert.equal(resolveColour('dark', 'paper', st), '#101216');
  assert.equal(resolveColour('light', 'paper', st), PALETTE_DEFAULTS.light.paper);
  assert.ok(MAP_COLOR_PRESETS.length >= 10);
  assert.equal(TANKTROUBLE_MAZE_COLOURS.length, 20);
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
  const all = sanitizeAll({ light: { ink: '#000000' }, dark: { paper: '#111111' } });
  assert.deepEqual(Object.keys(all).sort(), ['dark', 'light']);
});

test('only changed entries become inline overrides', () => {
  const custom = { light: { ink: '#000000' } };
  const vars = cssOverrides('light', custom);
  assert.deepEqual(vars, { '--ink': '#000000' });
  assert.equal('--line' in vars, false);
  assert.deepEqual(cssOverrides('dark', custom), {});
  const canvas = canvasPalette('light', custom);
  assert.equal(canvas.theme.ground, PALETTE_DEFAULTS.light.arenaGround);
  assert.equal(canvas.tanks.black.base, PALETTE_DEFAULTS.light.tankBlackBody);
});

test('canvas overrides reach the arena and both tanks', () => {
  const custom = { dark: { arenaGround: '#000001', tankBlackBody: '#abcdef', tankRedTurret: '#123456' } };
  const { theme, tanks } = canvasPalette('dark', custom);
  assert.equal(theme.ground, '#000001');
  assert.equal(theme.wall, PALETTE_DEFAULTS.dark.arenaWall);
  assert.equal(tanks.black.base, '#abcdef');
  assert.equal(tanks.red.turret, '#123456');
  assert.equal(tanks.red.base, PALETTE_DEFAULTS.dark.tankRedBody);
});

test('resolve and isCustomised agree per mode', () => {
  const custom = { dark: { accent: '#ff0000' } };
  assert.equal(resolveColour('dark', 'accent', custom), '#ff0000');
  assert.equal(isCustomised('dark', 'accent', custom), true);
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

test('legacy v1 full-dark migration and early v2 heal never turn bullets white or black tanks grey', () => {
  const fromV1 = sanitizePaletteState({
    'full-dark': {
      paper: '#131519',
      arenaGround: '#1b1e25',
      bullet: '#f2f1ed',
      outline: '#c8cdd6',
      tankBlackBody: '#5f6672',
      tankBlackTurret: '#9aa2ae',
    },
  });
  assert.equal(resolveColour('light', 'bullet', fromV1), ENTITY_DEFAULTS.bullet);
  assert.equal(resolveColour('dark', 'bullet', fromV1), ENTITY_DEFAULTS.bullet);
  assert.equal(resolveColour('light', 'tankBlackBody', fromV1), ENTITY_DEFAULTS.tankBlackBody);
  assert.equal(resolveColour('light', 'tankBlackTurret', fromV1), ENTITY_DEFAULTS.tankBlackTurret);
  assert.equal(resolveColour('light', 'outline', fromV1), ENTITY_DEFAULTS.outline);

  const healedV2 = sanitizePaletteState({
    mapFollowsTheme: true,
    ui: {},
    map: { light: {}, dark: {}, fixed: {} },
    entities: { bullet: '#f2f1ed', tankBlackTurret: '#9aa2ae', tankRedBody: '#22aa55' },
  });
  assert.equal(resolveColour('light', 'bullet', healedV2), ENTITY_DEFAULTS.bullet);
  assert.equal(resolveColour('light', 'tankBlackTurret', healedV2), ENTITY_DEFAULTS.tankBlackTurret);
  assert.equal(resolveColour('light', 'tankRedBody', healedV2), '#22aa55');
});
