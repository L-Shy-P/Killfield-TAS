/** User-editable page palette.
 *
 *  Every entry belongs to a named category and maps either to a CSS custom
 *  property (interface) or to the canvas palette (arena and tanks). Only the
 *  entries a user actually changes are applied as inline overrides, so an
 *  untouched palette keeps the stylesheet's own values — including its alpha
 *  borders, which a colour picker cannot express.
 */

export const PALETTE_GROUPS = Object.freeze([
  { id: 'base', zh: '界面基础', en: 'Interface base', hint: '背景、卡片、文字与分隔线', hintEn: 'Background, cards, text & dividers' },
  { id: 'accent', zh: '强调与阵营', en: 'Accent & sides', hint: '强调色与红方用色', hintEn: 'Accent & red side tones' },
  { id: 'control', zh: '控件', en: 'Controls', hint: '按钮与输入框底色', hintEn: 'Buttons & input surfaces' },
  { id: 'arena', zh: '竞技场', en: 'Arena', hint: '地图背景、地面、墙体与子弹', hintEn: 'Surround, ground, walls & bullets' },
  { id: 'tank', zh: '战车', en: 'Tanks', hint: '双方车体与炮塔颜色', hintEn: 'Red & black hull / turret colours' },
]);

/**
 * `css`   — CSS custom property name on :root
 * `theme` — key written into the canvas THEME palette
 * `tank`  — { role, part } on the canvas tank palette
 */
export const PALETTE_ITEMS = Object.freeze([
  { id: 'paper', group: 'base', zh: '页面背景', en: 'Page background', css: '--paper' },
  { id: 'surface', group: 'base', zh: '卡片表面', en: 'Card surface', css: '--surface' },
  { id: 'ink', group: 'base', zh: '主文字', en: 'Primary text', css: '--ink' },
  { id: 'muted', group: 'base', zh: '次要文字', en: 'Secondary text', css: '--muted' },
  { id: 'line', group: 'base', zh: '分隔线', en: 'Divider', css: '--line' },
  { id: 'lineStrong', group: 'base', zh: '强分隔线', en: 'Strong divider', css: '--line-strong' },

  { id: 'accent', group: 'accent', zh: '强调色', en: 'Accent', css: '--accent' },
  { id: 'red', group: 'accent', zh: '红方色', en: 'Red side', css: '--red' },
  { id: 'redSoft', group: 'accent', zh: '红方浅底', en: 'Red side wash', css: '--red-soft' },

  { id: 'controlBg', group: 'control', zh: '控件底色', en: 'Control fill', css: '--tas-control-background' },
  { id: 'controlHover', group: 'control', zh: '控件悬停', en: 'Control hover', css: '--tas-control-hover' },

  { id: 'arenaPage', group: 'arena', zh: '场外背景', en: 'Arena surround', theme: 'page' },
  { id: 'arenaGround', group: 'arena', zh: '地面', en: 'Ground', theme: 'ground' },
  { id: 'arenaWall', group: 'arena', zh: '墙体', en: 'Walls', theme: 'wall' },
  { id: 'bullet', group: 'arena', zh: '子弹', en: 'Bullets', theme: 'bullet' },
  { id: 'outline', group: 'arena', zh: '轮廓线', en: 'Outline', theme: 'outline' },

  { id: 'tankRedBody', group: 'tank', zh: '红方车体', en: 'Red body', tank: { role: 'red', part: 'base' } },
  { id: 'tankRedTurret', group: 'tank', zh: '红方炮塔', en: 'Red turret', tank: { role: 'red', part: 'turret' } },
  { id: 'tankBlackBody', group: 'tank', zh: '黑方车体', en: 'Black body', tank: { role: 'black', part: 'base' } },
  { id: 'tankBlackTurret', group: 'tank', zh: '黑方炮塔', en: 'Black turret', tank: { role: 'black', part: 'turret' } },
]);

export const PALETTE_MODES = ['light', 'page-dark', 'full-dark'];

const LIGHT = {
  paper: '#f3f1eb', surface: '#fbfaf7', ink: '#171816', muted: '#77766f',
  line: '#ded9d1', lineStrong: '#c9c2b7',
  accent: '#315f62', red: '#b82e36', redSoft: '#f5e7e7',
  controlBg: '#fdfcf9', controlHover: '#eef2ee',
  arenaPage: '#ffffff', arenaGround: '#efede8', arenaWall: '#3f4550',
  bullet: '#101214', outline: '#08090b',
  tankRedBody: '#9e101b', tankRedTurret: '#d82432',
  tankBlackBody: '#17191c', tankBlackTurret: '#35383d',
};

const PAGE_DARK = {
  ...LIGHT,
  paper: '#131519', surface: '#1a1d22', ink: '#e7e5e0', muted: '#98978f',
  line: '#2b2f36', lineStrong: '#3a3f47',
  accent: '#83b6b9', red: '#e25860', redSoft: '#3b2226',
  controlBg: '#21252b', controlHover: '#2a2f36',
};

const FULL_DARK = {
  ...PAGE_DARK,
  arenaPage: '#12141a', arenaGround: '#1b1e25', arenaWall: '#8e96a3',
  bullet: '#f2f1ed', outline: '#c8cdd6',
  tankBlackBody: '#5f6672', tankBlackTurret: '#9aa2ae',
};

/** Shipped colours per mode. The picker starts from these. */
export const PALETTE_DEFAULTS = Object.freeze({
  light: LIGHT,
  'page-dark': PAGE_DARK,
  'full-dark': FULL_DARK,
});

/** Curated one-click presets per theme mode. Each preset only overrides the
 *  values that differ from its mode's shipped defaults. */
export const PALETTE_PRESETS = Object.freeze({
  light: Object.freeze([
    { id: 'default', zh: '默认纸张', en: 'Paper', values: {} },
    {
      id: 'nordic', zh: '清冷石青', en: 'Nordic Slate',
      values: {
        paper: '#eef1f5', surface: '#f8fafc', ink: '#161c24', muted: '#64707e',
        accent: '#2c5d78', controlBg: '#ffffff', controlHover: '#eaf0f6',
        arenaGround: '#eaedf2', arenaWall: '#384656',
      },
    },
    {
      id: 'parchment', zh: '暖羊皮纸', en: 'Warm Sepia',
      values: {
        paper: '#f4ede0', surface: '#fcf8ef', ink: '#262018', muted: '#7a6f5f',
        accent: '#3a6255', red: '#b83834', redSoft: '#f6e4e0',
        controlBg: '#fefbf4', controlHover: '#efe9dc',
        arenaGround: '#f0e9da', arenaWall: '#4a4339',
      },
    },
  ]),
  'page-dark': Object.freeze([
    { id: 'default', zh: '默认石墨', en: 'Graphite', values: {} },
    {
      id: 'midnight', zh: '深海午夜', en: 'Midnight',
      values: {
        paper: '#0e131b', surface: '#151c27', ink: '#e6edf6', muted: '#8e9db2',
        accent: '#72b5d8', red: '#e85d68', redSoft: '#3a2029',
        controlBg: '#1b2432', controlHover: '#243043',
      },
    },
    {
      id: 'charcoal', zh: '暖炭墨', en: 'Warm Charcoal',
      values: {
        paper: '#171514', surface: '#201d1b', ink: '#ece7df', muted: '#9f968b',
        accent: '#8cbba8', red: '#e06058', redSoft: '#3b2421',
        controlBg: '#282421', controlHover: '#332e2a',
      },
    },
  ]),
  'full-dark': Object.freeze([
    { id: 'default', zh: '默认暗夜', en: 'Obsidian', values: {} },
    {
      id: 'midnight', zh: '午夜蓝', en: 'Midnight',
      values: {
        paper: '#0c1118', surface: '#131a24', ink: '#e6edf6', muted: '#8d9cb2',
        accent: '#72b5d8', red: '#e85d68', redSoft: '#3a2029',
        controlBg: '#192230', controlHover: '#222e40',
        arenaPage: '#0b1017', arenaGround: '#141b26', arenaWall: '#7c92ad',
        bullet: '#f0f5fc', outline: '#b7c7dc',
        tankBlackBody: '#5b6c82', tankBlackTurret: '#96aac4',
      },
    },
    {
      id: 'contrast', zh: '高对比暗色', en: 'High Contrast',
      values: {
        paper: '#0a0b0e', surface: '#12151b', ink: '#f4f5f7', muted: '#9fa6b2',
        accent: '#7cd0d4', red: '#f2636b', redSoft: '#412026',
        controlBg: '#191d25', controlHover: '#242934',
        arenaPage: '#090b0f', arenaGround: '#141821', arenaWall: '#aeb8c6',
        bullet: '#ffffff', outline: '#dde3ec',
        tankRedBody: '#c41f2c', tankRedTurret: '#f24350',
        tankBlackBody: '#737d8e', tankBlackTurret: '#b2bccb',
      },
    },
  ]),
});

export function palettePresetsFor(mode) {
  return PALETTE_PRESETS[mode] ?? PALETTE_PRESETS.light;
}

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Accept only what a colour input can produce, as lowercase `#rrggbb`. */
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

/** Keep only known items with valid colours, for one mode. */
export function sanitizePalette(raw) {
  const known = new Set(PALETTE_ITEMS.map(item => item.id));
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, value] of Object.entries(raw)) {
    if (!known.has(id)) continue;
    const colour = sanitizeColour(value);
    if (colour) out[id] = colour;
  }
  return out;
}

/** Load/save shape: `{ [mode]: { [itemId]: '#rrggbb' } }`. */
export function sanitizeAll(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const mode of PALETTE_MODES) {
    const palette = sanitizePalette(raw[mode]);
    if (Object.keys(palette).length) out[mode] = palette;
  }
  return out;
}

/** Effective colour of one item in one mode: the override, else the shipped value. */
export function resolveColour(mode, itemId, custom = {}) {
  const override = custom?.[mode]?.[itemId];
  if (override) return override;
  const defaults = PALETTE_DEFAULTS[mode] ?? PALETTE_DEFAULTS.light;
  return defaults[itemId] ?? null;
}

/** CSS custom properties to write as inline overrides for one mode. Only the
 *  entries the user changed, so untouched alpha borders stay as authored. */
export function cssOverrides(mode, custom = {}) {
  const out = {};
  const mine = custom?.[mode] ?? {};
  for (const item of PALETTE_ITEMS) {
    if (!item.css) continue;
    const value = mine[item.id];
    if (value) out[item.css] = value;
  }
  return out;
}

/** Canvas palette for one mode: every arena/tank entry, override or shipped. */
export function canvasPalette(mode, custom = {}) {
  const theme = {};
  const tanks = { red: {}, black: {} };
  for (const item of PALETTE_ITEMS) {
    const value = resolveColour(mode, item.id, custom);
    if (!value) continue;
    if (item.theme) theme[item.theme] = value;
    if (item.tank) tanks[item.tank.role][item.tank.part] = value;
  }
  return { theme, tanks };
}

export function isCustomised(mode, itemId, custom = {}) {
  return !!custom?.[mode]?.[itemId];
}

/** True when a mode's active overrides match the given preset exactly. */
export function matchesPreset(mode, preset, custom = {}) {
  if (!preset) return false;
  const defaults = PALETTE_DEFAULTS[mode] ?? PALETTE_DEFAULTS.light;
  const expected = {};
  for (const [id, raw] of Object.entries(preset.values ?? {})) {
    const clean = sanitizeColour(raw);
    if (clean && clean !== defaults[id]) expected[id] = clean;
  }
  const actual = custom?.[mode] ?? {};
  const expectedKeys = Object.keys(expected);
  const actualKeys = Object.keys(actual);
  if (expectedKeys.length !== actualKeys.length) return false;
  return expectedKeys.every(id => actual[id] === expected[id]);
}
