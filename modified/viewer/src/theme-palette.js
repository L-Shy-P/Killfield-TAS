/** User-editable theme, independent map tone, and entity colours.
 *
 *  Architecture:
 *  - UI theme preference is `system` (default, follows OS prefers-color-scheme),
 *    `light`, or `dark`. It resolves to a UI mode (`light` | `dark`) that covers
 *    only the interface chrome and, at most, the arena viewport's outer surround.
 *  - Map colours (ground & walls) are independent of UI theme and stored per UI
 *    mode (`light` / `dark`): uncustomized modes automatically pick matching
 *    light or dark defaults, while manual edits are saved independently per mode.
 *  - Red tank, black tank, and bullet colours are always independent and never
 *    shift when switching between light and dark UI modes.
 */

export const THEME_PREFS = Object.freeze(['system', 'light', 'dark']);
export const UI_MODES = Object.freeze(['light', 'dark']);
/** Kept for compatibility with tests and importers. */
export const PALETTE_MODES = UI_MODES;

export const PALETTE_GROUPS = Object.freeze([
  { id: 'base', zh: '界面基础', en: 'Interface base', hint: '随浅色 / 深色 UI 独立保存', hintEn: 'Saved per Light / Dark UI' },
  { id: 'accent', zh: '强调与阵营', en: 'Accent & sides', hint: '界面强调色与红方文字色', hintEn: 'UI accent & red label tones' },
  { id: 'control', zh: '控件与视窗外框', en: 'Controls & viewport', hint: '按钮底色与播放视窗外圈背景', hintEn: 'Control fills & arena surround' },
  { id: 'map', zh: '地图色调', en: 'Map tone', hint: '随浅色 / 深色 UI 独立保存，未设置时自动匹配', hintEn: 'Saved per Light / Dark UI; auto-matches by default' },
  { id: 'tankRed', zh: '红方坦克', en: 'Red tank', hint: '独立配置，切换深浅色保持不变', hintEn: 'Independent; unchanged on theme switch' },
  { id: 'tankBlack', zh: '黑方坦克', en: 'Black tank', hint: '独立配置，切换深浅色保持不变', hintEn: 'Independent; unchanged on theme switch' },
  { id: 'bullet', zh: '子弹', en: 'Bullets', hint: '独立配置，切换深浅色保持不变', hintEn: 'Independent; unchanged on theme switch' },
]);

/**
 * `scope` — 'ui' (per light/dark UI mode) | 'map' (per light/dark UI mode) | 'entity' (global, unchanged on theme switch)
 */
export const PALETTE_ITEMS = Object.freeze([
  { id: 'paper', group: 'base', scope: 'ui', zh: '页面背景', en: 'Page background', css: '--paper' },
  { id: 'surface', group: 'base', scope: 'ui', zh: '卡片表面', en: 'Card surface', css: '--surface' },
  { id: 'ink', group: 'base', scope: 'ui', zh: '主文字', en: 'Primary text', css: '--ink' },
  { id: 'muted', group: 'base', scope: 'ui', zh: '次要文字', en: 'Secondary text', css: '--muted' },
  { id: 'line', group: 'base', scope: 'ui', zh: '分隔线', en: 'Divider', css: '--line' },
  { id: 'lineStrong', group: 'base', scope: 'ui', zh: '强分隔线', en: 'Strong divider', css: '--line-strong' },

  { id: 'accent', group: 'accent', scope: 'ui', zh: '强调色', en: 'Accent', css: '--accent' },
  { id: 'red', group: 'accent', scope: 'ui', zh: '红方色', en: 'Red side', css: '--red' },
  { id: 'redSoft', group: 'accent', scope: 'ui', zh: '红方浅底', en: 'Red side wash', css: '--red-soft' },

  { id: 'controlBg', group: 'control', scope: 'ui', zh: '控件底色', en: 'Control fill', css: '--tas-control-background' },
  { id: 'controlHover', group: 'control', scope: 'ui', zh: '控件悬停', en: 'Control hover', css: '--tas-control-hover' },
  { id: 'arenaPage', group: 'control', scope: 'ui', zh: '视窗外圈背景', en: 'Arena surround', theme: 'page' },

  { id: 'arenaGround', group: 'map', scope: 'map', zh: '地图地板', en: 'Map floor', theme: 'ground' },
  { id: 'arenaWall', group: 'map', scope: 'map', zh: '地图墙体', en: 'Map walls', theme: 'wall' },

  { id: 'tankRedBody', group: 'tankRed', scope: 'entity', zh: '红方车体', en: 'Red hull', tank: { role: 'red', part: 'base' } },
  { id: 'tankRedTurret', group: 'tankRed', scope: 'entity', zh: '红方炮塔', en: 'Red turret', tank: { role: 'red', part: 'turret' } },
  { id: 'tankRedOutline', group: 'tankRed', scope: 'entity', zh: '红方描边', en: 'Red outline', tank: { role: 'red', part: 'outline' } },

  { id: 'tankBlackBody', group: 'tankBlack', scope: 'entity', zh: '黑方车体', en: 'Black hull', tank: { role: 'black', part: 'base' } },
  { id: 'tankBlackTurret', group: 'tankBlack', scope: 'entity', zh: '黑方炮塔', en: 'Black turret', tank: { role: 'black', part: 'turret' } },
  { id: 'tankBlackOutline', group: 'tankBlack', scope: 'entity', zh: '黑方描边', en: 'Black outline', tank: { role: 'black', part: 'outline' } },

  { id: 'bullet', group: 'bullet', scope: 'entity', zh: '子弹颜色', en: 'Bullet fill', theme: 'bullet' },
  { id: 'outline', group: 'bullet', scope: 'entity', zh: '子弹描边', en: 'Bullet outline', theme: 'outline' },
]);

export const ENTITY_DEFAULTS = Object.freeze({
  tankRedBody: '#9e101b',
  tankRedTurret: '#d82432',
  tankRedOutline: '#08090b',
  tankBlackBody: '#17191c',
  tankBlackTurret: '#35383d',
  tankBlackOutline: '#08090b',
  bullet: '#101214',
  outline: '#08090b',
});

export const MAP_DEFAULTS = Object.freeze({
  light: Object.freeze({ arenaGround: '#efede8', arenaWall: '#3f4550' }),
  // Mid-dark charcoal slate keeps dark mode cohesive while keeping unchanged
  // black tanks and dark bullets naturally crisp with ZERO artificial white rim.
  dark: Object.freeze({ arenaGround: '#4a5462', arenaWall: '#a6b0c0' }),
});

/** Curated map color presets + classic TankTrouble tones. */
export const MAP_COLOR_PRESETS = Object.freeze([
  { id: 'paper', zh: '浅纸经典', en: 'Paper', ground: '#efede8', wall: '#3f4550', tone: 'light' },
  { id: 'dark-default', zh: '暗岩默认', en: 'Dark Default', ground: '#4a5462', wall: '#a6b0c0', tone: 'dark' },
  { id: 'slate-dark', zh: '深岩夜战', en: 'Dark Slate', ground: '#3d4552', wall: '#9aa4b5', tone: 'dark' },
  { id: 'nordic', zh: '清冷石青', en: 'Nordic', ground: '#e9eff4', wall: '#36485a', tone: 'light' },
  { id: 'sepia', zh: '暖羊皮纸', en: 'Sepia', ground: '#efe6d5', wall: '#4f4539', tone: 'light' },
  { id: 'matcha', zh: '青茶雾绿', en: 'Matcha', ground: '#e7efe8', wall: '#355046', tone: 'light' },
  { id: 'steel', zh: '工业钢灰', en: 'Steel', ground: '#dde1e6', wall: '#2c323b', tone: 'light' },
  { id: 'blueprint', zh: '工程蓝图', en: 'Blueprint', ground: '#1f3652', wall: '#a8cbe8', tone: 'dark' },
  { id: 'obsidian', zh: '黑曜炭墨', en: 'Obsidian', ground: '#2a2f38', wall: '#8f99aa', tone: 'dark' },
  { id: 'forest-night', zh: '松烟暗绿', en: 'Pine Night', ground: '#2a3b37', wall: '#8eb3a7', tone: 'dark' },
  { id: 'clay', zh: '陶土暖沙', en: 'Clay Sand', ground: '#f2e4d8', wall: '#5c3b2e', tone: 'light' },
  { id: 'lavender', zh: '雾紫素描', en: 'Mist Iris', ground: '#ece8f3', wall: '#483e5d', tone: 'light' },
  { id: 'void-plum', zh: '暮色靛紫', en: 'Dusk Indigo', ground: '#332f45', wall: '#a89fc7', tone: 'dark' },
]);

/** TankTrouble official 20 spray-can base hues (from Constants.CUSTOM_MAZE.COLOURS). */
export const TANKTROUBLE_MAZE_COLOURS = Object.freeze([
  '#cdcdcd', '#808080', '#3d3d3d', '#101010', '#820a3a',
  '#e6142a', '#ff7000', '#ffe61a', '#74da0a', '#0fa014',
  '#00b39e', '#18d4ff', '#0f7cfa', '#0a1c8a', '#6d1fc8',
  '#cc40e8', '#ff80c4', '#934c19', '#d2ae58', '#566e06',
]);

const LIGHT = Object.freeze({
  paper: '#f3f1eb', surface: '#fbfaf7', ink: '#171816', muted: '#77766f',
  line: '#ded9d1', lineStrong: '#c9c2b7',
  accent: '#315f62', red: '#b82e36', redSoft: '#f5e7e7',
  controlBg: '#fdfcf9', controlHover: '#eef2ee',
  arenaPage: '#ffffff',
  ...MAP_DEFAULTS.light,
  ...ENTITY_DEFAULTS,
});

const DARK = Object.freeze({
  paper: '#131519', surface: '#1a1d22', ink: '#e7e5e0', muted: '#98978f',
  line: '#2b2f36', lineStrong: '#3a3f47',
  accent: '#83b6b9', red: '#e25860', redSoft: '#3b2226',
  controlBg: '#21252b', controlHover: '#2a2f36',
  arenaPage: '#12141a',
  ...MAP_DEFAULTS.dark,
  // Tanks & bullets MUST stay unchanged when switching between light and dark!
  ...ENTITY_DEFAULTS,
});

export const PALETTE_DEFAULTS = Object.freeze({
  light: LIGHT,
  dark: DARK,
});

export const PALETTE_PRESETS = Object.freeze({
  light: Object.freeze([
    { id: 'default', zh: '默认纸张', en: 'Paper', values: {} },
    {
      id: 'nordic', zh: '清冷石青', en: 'Nordic Slate',
      values: {
        paper: '#eef1f5', surface: '#f8fafc', ink: '#161c24', muted: '#64707e',
        accent: '#2c5d78', controlBg: '#ffffff', controlHover: '#eaf0f6',
        arenaGround: '#e9eff4', arenaWall: '#36485a',
      },
    },
    {
      id: 'parchment', zh: '暖羊皮纸', en: 'Warm Sepia',
      values: {
        paper: '#f4ede0', surface: '#fcf8ef', ink: '#262018', muted: '#7a6f5f',
        accent: '#3a6255', red: '#b83834', redSoft: '#f6e4e0',
        controlBg: '#fefbf4', controlHover: '#efe9dc',
        arenaGround: '#efe6d5', arenaWall: '#4f4539',
      },
    },
  ]),
  dark: Object.freeze([
    { id: 'default', zh: '默认石墨', en: 'Graphite', values: {} },
    {
      id: 'midnight', zh: '深海午夜', en: 'Midnight',
      values: {
        paper: '#0e131b', surface: '#151c27', ink: '#e6edf6', muted: '#8e9db2',
        accent: '#72b5d8', red: '#e85d68', redSoft: '#3a2029',
        controlBg: '#1b2432', controlHover: '#243043',
        arenaPage: '#0b1017', arenaGround: '#324052', arenaWall: '#9cb2cd',
      },
    },
    {
      id: 'charcoal', zh: '暖炭墨', en: 'Warm Charcoal',
      values: {
        paper: '#171514', surface: '#201d1b', ink: '#ece7df', muted: '#9f968b',
        accent: '#8cbba8', red: '#e06058', redSoft: '#3b2421',
        controlBg: '#282421', controlHover: '#332e2a',
        arenaPage: '#131110', arenaGround: '#3f3a36', arenaWall: '#a99e93',
      },
    },
  ]),
});

export function palettePresetsFor(mode) {
  return PALETTE_PRESETS[normalizeUiMode(mode)] ?? PALETTE_PRESETS.light;
}

export function normalizeUiMode(mode) {
  if (mode === 'dark' || mode === 'page-dark' || mode === 'full-dark') return 'dark';
  return 'light';
}

export function normalizeThemePref(raw) {
  if (raw === 'system' || raw === 'light' || raw === 'dark') return raw;
  if (raw === 'page-dark' || raw === 'full-dark') return 'dark';
  return 'system';
}

export function resolveThemeMode(pref, systemDark = false) {
  if (pref === 'light' || pref === 'dark') return pref;
  return systemDark ? 'dark' : 'light';
}

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

export function sanitizeColour(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!HEX.test(trimmed)) return null;
  const hex = trimmed.toLowerCase();
  if (hex.length === 4) {
    return `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  }
  return hex;
}

/** Perceived brightness 0..255 for automatic readability accents (e.g. subtle rim). */
export function colourLuminance(value) {
  const hex = sanitizeColour(value);
  if (!hex) return 200;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

const ITEM_BY_ID = new Map(PALETTE_ITEMS.map((item) => [item.id, item]));
const KNOWN_IDS = new Set(ITEM_BY_ID.keys());

export function sanitizePalette(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, value] of Object.entries(raw)) {
    if (!KNOWN_IDS.has(id)) continue;
    const colour = sanitizeColour(value);
    if (colour) out[id] = colour;
  }
  return out;
}

/** Default empty structured palette state (v2: independent UI & map per mode, global entities). */
export function emptyPaletteState() {
  return {
    ui: {},
    map: { light: {}, dark: {} },
    entities: {},
  };
}

/** Exact legacy v1 `full-dark` preset entity colours that polluted global
 *  `entities` during the first v1 → v2 migration. Cleansed automatically so
 *  black tanks stay dark and light-mode bullets never turn white. */
const LEGACY_V1_DARK_ENTITIES = Object.freeze({
  tankBlackBody: new Set(['#5f6672', '#5b6c82', '#737d8e']),
  tankBlackTurret: new Set(['#9aa2ae', '#96aac4', '#b2bccb']),
  bullet: new Set(['#f2f1ed', '#f0f5fc']),
  outline: new Set(['#c8cdd6', '#b7c7dc', '#dde3ec']),
});

function isLegacyV1DarkEntity(id, hex) {
  return !!LEGACY_V1_DARK_ENTITIES[id]?.has(hex);
}

/** Load/save shape for v2:
 *  { ui: { light?, dark? }, map: { light?, dark? }, entities: {} }
 *  Transparently migrates legacy v1 flat palettes and older v2 `mapFollowsTheme`/`fixed` states.
 */
export function sanitizePaletteState(raw) {
  const state = emptyPaletteState();
  if (!raw || typeof raw !== 'object') return state;
  const isV2 = 'ui' in raw || 'entities' in raw || 'mapFollowsTheme' in raw || (raw.map && typeof raw.map === 'object');
  if (isV2) {
    for (const mode of UI_MODES) {
      const uiMap = sanitizePalette(raw.ui?.[mode]);
      const filtered = {};
      for (const [k, v] of Object.entries(uiMap)) {
        if (ITEM_BY_ID.get(k)?.scope === 'ui') filtered[k] = v;
      }
      if (Object.keys(filtered).length) state.ui[mode] = filtered;
    }
    const legacyFixedRaw = raw.mapFollowsTheme === false ? sanitizePalette(raw.map?.fixed) : null;
    const legacyFixed = legacyFixedRaw
      ? { ...MAP_DEFAULTS.light, ...legacyFixedRaw }
      : {};
    for (const mode of UI_MODES) {
      const m = sanitizePalette(raw.map?.[mode]);
      const filtered = {};
      for (const [k, v] of Object.entries(m)) {
        if (ITEM_BY_ID.get(k)?.scope === 'map') filtered[k] = v;
      }
      // Preserve prior fixed map choice into any mode that had no explicit override.
      for (const [k, v] of Object.entries(legacyFixed)) {
        if (ITEM_BY_ID.get(k)?.scope === 'map' && !(k in filtered) && v !== MAP_DEFAULTS[mode][k]) {
          filtered[k] = v;
        }
      }
      state.map[mode] = filtered;
    }
    const ent = sanitizePalette(raw.entities);
    const healLegacy = !raw.entityMigrationClean;
    for (const [k, v] of Object.entries(ent)) {
      if (ITEM_BY_ID.get(k)?.scope !== 'entity') continue;
      if (v === ENTITY_DEFAULTS[k]) continue;
      if (healLegacy && isLegacyV1DarkEntity(k, v)) continue;
      state.entities[k] = v;
    }
    if (raw.entityMigrationClean) state.entityMigrationClean = true;
    return state;
  }
  // Legacy v1 migration — NEVER carry old `full-dark` entity compensations into global entities.
  state.entityMigrationClean = true;
  for (const [legacyMode, bucket] of Object.entries(raw)) {
    if (!bucket || typeof bucket !== 'object') continue;
    const mode = normalizeUiMode(legacyMode);
    for (const [id, rawVal] of Object.entries(bucket)) {
      const item = ITEM_BY_ID.get(id);
      const val = sanitizeColour(rawVal);
      if (!item || !val) continue;
      if (item.scope === 'ui') {
        state.ui[mode] = state.ui[mode] ?? {};
        state.ui[mode][id] = val;
      } else if (item.scope === 'map') {
        state.map[mode][id] = val;
      } else if (item.scope === 'entity') {
        if (val !== ENTITY_DEFAULTS[id] && !(legacyMode === 'full-dark' && isLegacyV1DarkEntity(id, val))) {
          state.entities[id] = val;
        }
      }
    }
  }
  return state;
}

/** Legacy v1 sanitize helper kept for test/API compatibility. */
export function sanitizeAll(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const mode of UI_MODES) {
    const palette = sanitizePalette(raw[mode]);
    if (Object.keys(palette).length) out[mode] = palette;
  }
  return out;
}

/** Resolve one item from either a v2 palette state OR a legacy flat `{ [mode]: { [id]: hex } }`. */
export function resolveColour(mode, itemId, custom = {}) {
  const uiMode = normalizeUiMode(mode);
  const item = ITEM_BY_ID.get(itemId);
  if (!item) return null;
  const isV2 = custom && ('ui' in custom || 'entities' in custom || 'map' in custom || 'mapFollowsTheme' in custom);
  if (isV2) {
    if (item.scope === 'entity') return custom.entities?.[itemId] ?? ENTITY_DEFAULTS[itemId] ?? null;
    if (item.scope === 'map') {
      return custom.map?.[uiMode]?.[itemId] ?? MAP_DEFAULTS[uiMode][itemId] ?? null;
    }
    return custom.ui?.[uiMode]?.[itemId] ?? PALETTE_DEFAULTS[uiMode][itemId] ?? null;
  }
  const override = custom?.[uiMode]?.[itemId];
  if (override) return override;
  return PALETTE_DEFAULTS[uiMode][itemId] ?? null;
}

export function cssOverrides(mode, custom = {}) {
  const uiMode = normalizeUiMode(mode);
  const out = {};
  const isV2 = custom && ('ui' in custom || 'entities' in custom || 'map' in custom || 'mapFollowsTheme' in custom);
  const mine = isV2 ? (custom.ui?.[uiMode] ?? {}) : (custom?.[uiMode] ?? {});
  for (const item of PALETTE_ITEMS) {
    if (!item.css) continue;
    const value = mine[item.id];
    if (value) out[item.css] = value;
  }
  return out;
}

export function canvasPalette(mode, custom = {}) {
  const uiMode = normalizeUiMode(mode);
  const theme = {};
  const tanks = { red: {}, black: {} };
  for (const item of PALETTE_ITEMS) {
    const value = resolveColour(uiMode, item.id, custom);
    if (!value) continue;
    if (item.theme) theme[item.theme] = value;
    if (item.tank) tanks[item.tank.role][item.tank.part] = value;
  }
  return { theme, tanks };
}

export function isCustomised(mode, itemId, custom = {}) {
  const uiMode = normalizeUiMode(mode);
  const item = ITEM_BY_ID.get(itemId);
  if (!item) return false;
  const isV2 = custom && ('ui' in custom || 'entities' in custom || 'map' in custom || 'mapFollowsTheme' in custom);
  if (isV2) {
    if (item.scope === 'entity') return !!custom.entities?.[itemId];
    if (item.scope === 'map') return !!custom.map?.[uiMode]?.[itemId];
    return !!custom.ui?.[uiMode]?.[itemId];
  }
  return !!custom?.[uiMode]?.[itemId];
}

export function countCustomEntries(mode, custom = {}) {
  const uiMode = normalizeUiMode(mode);
  const isV2 = custom && ('ui' in custom || 'entities' in custom || 'map' in custom || 'mapFollowsTheme' in custom);
  if (!isV2) return Object.keys(custom?.[uiMode] ?? {}).length;
  return Object.keys(custom.ui?.[uiMode] ?? {}).length
    + Object.keys(custom.map?.[uiMode] ?? {}).length
    + Object.keys(custom.entities ?? {}).length;
}

export function matchesPreset(mode, preset, custom = {}) {
  if (!preset) return false;
  const uiMode = normalizeUiMode(mode);
  const defaults = PALETTE_DEFAULTS[uiMode] ?? PALETTE_DEFAULTS.light;
  const isV2 = custom && ('ui' in custom || 'entities' in custom || 'map' in custom || 'mapFollowsTheme' in custom);
  if (isV2) {
    const presetUi = {};
    const presetMap = {};
    for (const [id, raw] of Object.entries(preset.values ?? {})) {
      const item = ITEM_BY_ID.get(id);
      const clean = sanitizeColour(raw);
      if (!item || !clean || clean === defaults[id]) continue;
      if (item.scope === 'ui') presetUi[id] = clean;
      if (item.scope === 'map') presetMap[id] = clean;
    }
    const curUi = custom.ui?.[uiMode] ?? {};
    const sameObj = (a, b) => {
      const ka = Object.keys(a), kb = Object.keys(b);
      return ka.length === kb.length && ka.every((k) => a[k] === b[k]);
    };
    return sameObj(presetUi, curUi);
  }
  const expected = {};
  for (const [id, raw] of Object.entries(preset.values ?? {})) {
    const clean = sanitizeColour(raw);
    if (clean && clean !== defaults[id]) expected[id] = clean;
  }
  const actual = custom?.[uiMode] ?? {};
  const expectedKeys = Object.keys(expected);
  const actualKeys = Object.keys(actual);
  if (expectedKeys.length !== actualKeys.length) return false;
  return expectedKeys.every((id) => actual[id] === expected[id]);
}

/** TankTrouble formula: mix painted floor hue toward white (or dark slate in dark mode). */
export function deriveFloorFromHue(hex, dark = false) {
  const clean = sanitizeColour(hex) ?? '#808080';
  const r = parseInt(clean.slice(1, 3), 16);
  const g = parseInt(clean.slice(3, 5), 16);
  const b = parseInt(clean.slice(5, 7), 16);
  const mix = (ch, target, amt) => Math.round(ch + (target - ch) * amt).toString(16).padStart(2, '0');
  if (dark) return `#${mix(r, 24, 0.58)}${mix(g, 28, 0.58)}${mix(b, 36, 0.58)}`;
  return `#${mix(r, 255, 0.62)}${mix(g, 255, 0.62)}${mix(b, 255, 0.62)}`;
}

export function deriveWallFromHue(hex, dark = false) {
  const clean = sanitizeColour(hex) ?? '#808080';
  const r = parseInt(clean.slice(1, 3), 16);
  const g = parseInt(clean.slice(3, 5), 16);
  const b = parseInt(clean.slice(5, 7), 16);
  const mix = (ch, target, amt) => Math.round(ch + (target - ch) * amt).toString(16).padStart(2, '0');
  if (dark) return `#${mix(r, 232, 0.35)}${mix(g, 236, 0.35)}${mix(b, 244, 0.35)}`;
  return `#${mix(r, 18, 0.38)}${mix(g, 20, 0.38)}${mix(b, 24, 0.38)}`;
}
