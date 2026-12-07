/** User-editable page palette.
 *
 *  Every entry belongs to a named category and maps either to a CSS custom
 *  property (interface) or to the canvas palette (arena and tanks). Only the
 *  entries a user actually changes are applied as inline overrides, so an
 *  untouched palette keeps the stylesheet's own values — including its alpha
 *  borders, which a colour picker cannot express.
 */

export const PALETTE_GROUPS = Object.freeze([
  { id: 'base', zh: '界面基础', en: 'Interface base', hint: '背景、卡片、文字与分隔线' },
  { id: 'accent', zh: '强调与阵营', en: 'Accent & sides', hint: '强调色与红方用色' },
  { id: 'control', zh: '控件', en: 'Controls', hint: '按钮与输入框底色' },
  { id: 'arena', zh: '竞技场', en: 'Arena', hint: '地图背景、地面、墙体与子弹' },
  { id: 'tank', zh: '战车', en: 'Tanks', hint: '双方车体与炮塔颜色' },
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
