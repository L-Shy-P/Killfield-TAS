/** TAS-native Animated Maze Editor UI (Compact Inline Modal + Full "Maps" Workspace).
 *
 *  Faithfully mirrors TankTrouble's MazeCreatorModel rules:
 *  - Sparse auto-sizing grid (expands seamlessly with a 1-tile empty border ring
 *    up to 16×10; trims empty outer rows/columns automatically — zero manual W/H inputs).
 *  - Walls ONLY exist on tile boundaries: interior walls can only be placed/toggled
 *    between two existing floor tiles; perimeter walls around holes appear automatically
 *    and cannot float in empty space.
 *  - Zero-flicker horizontal mirror mode with locked symmetry axis, dual-side ghost
 *    previews, and an optional "Hide right half" curtain that keeps mirroring live.
 *  - Authentic Killfield tank silhouettes (no letter badges!) with role (Any/Red/Black)
 *    and angle-range sectors (default 360° random) + drag-to-rotate handle.
 */
import * as C from './constants.js?v=t10-ux7-20261130';
import {
  MAP_COLOR_PRESETS, TANKTROUBLE_MAZE_COLOURS, sanitizeColour, colourLuminance,
} from './theme-palette.js?v=tas-release-20261225a';
import {
  MIN_CUSTOM_MAP_W, MIN_CUSTOM_MAP_H, MAX_CUSTOM_MAP_W, MAX_CUSTOM_MAP_H,
  isMapOversizedForAi, hasMapHoles,
  createBlankMap, cloneMapData, sanitizeMapEntry, canonicalMapHash,
  analyseCustomMap, filterMapsByGroup, groupIdenticalMaps, computePoolProbabilities,
} from './map-library.js?v=tas-release-20261230b';
import { pickerMarkup, mountPickers, syncPickers, closePickers } from './themed-picker.js?v=tas-release-20261230a';

const ROLE_FILLS = {
  red: { body: '#9e101b', turret: '#d82432', outline: '#08090b', accent: '#d82432', wedge: 'rgba(216,36,50,0.22)' },
  black: { body: '#17191c', turret: '#35383d', outline: '#08090b', accent: '#6d7786', wedge: 'rgba(23,25,28,0.22)' },
  auto: { body: '#315f62', turret: '#83b6b9', outline: '#1e3c3f', accent: '#4f9094', wedge: 'rgba(79,144,148,0.22)' },
};

const ICON_BUILD = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.2" width="11.6" height="11.6" rx="1.6"/><path d="M8 2.2v6M8 8.2h5.8"/></svg>`;
const ICON_SPAWN = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4.5" width="8" height="9" rx="1"/><path d="M8 1.5v5"/><circle cx="8" cy="9" r="2.6" fill="currentColor" fill-opacity="0.22"/></svg>`;
const ICON_PAINT = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><path d="M9.6 2.5l3.9 3.9-6.6 6.6H3V9.1z"/><path d="M2.5 13.8h11"/></svg>`;
const ICON_MIRROR = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2v12" stroke-dasharray="2 2"/><path d="M2.2 11.8L5.8 5v6.8z"/><path d="M13.8 11.8L10.2 5v6.8z"/></svg>`;
const ICON_EYE_OFF = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 8s2.2-4 6-4 6 4 6 4-2.2 4-6 4-6-4-6-4Z"/><path d="M2.5 2.5l11 11"/></svg>`;
const ICON_EYE = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 8s2.2-4 6-4 6 4 6 4-2.2 4-6 4-6-4-6-4Z"/><circle cx="8" cy="8" r="1.8"/></svg>`;
const ICON_UNDO = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 3.5L2.5 6.5l3 3"/><path d="M2.8 6.5h6.7a4 4 0 0 1 0 8H7"/></svg>`;
const ICON_REDO = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.5 3.5l3 3-3 3"/><path d="M13.2 6.5H6.5a4 4 0 0 0 0 8H9"/></svg>`;
const ICON_CLEAR = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3 4.5h10M6.5 2.5h3M5 4.5l.6 8.5h4.8l.6-8.5"/></svg>`;
const ICON_RECT = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M2.2 2.2h5.8v5.8h5.8v5.8H2.2z"/><path d="M8 2.2h5.8V8" stroke-dasharray="2.1 1.9"/></svg>`;
const ICON_RESET = `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.8 8a5.2 5.2 0 1 1 1.5 3.7"/><path d="M2.8 4.4V8h3.6"/></svg>`;

function copyFor(lang) {
  const zh = lang === 'zh';
  return {
    zh,
    build: zh ? '建造' : 'Build',
    spawn: zh ? '坦克' : 'Tanks',
    paint: zh ? '上色' : 'Paint',
    undo: zh ? '撤销' : 'Undo',
    redo: zh ? '重做' : 'Redo',
    mirror: zh ? '镜像' : 'Mirror',
    hideHalf: zh ? '隐藏右半' : 'Hide half',
    showHalf: zh ? '显示全图' : 'Show all',
    mirrorHiddenPill: zh ? '右半已隐藏 · 镜像实时同步' : 'Right half hidden · Live mirror',
    axisLabel: zh ? '对称轴' : 'Axis',
    autoSizeTip: zh ? '点击外圈空格自动扩展，删空外圈自动收缩（最大 16×10）' : 'Click border slots to auto-grow; remove outer tiles to shrink (max 16×10)',
    clearWalls: zh ? '清空内墙' : 'Clear walls',
    completeRect: zh ? '补全矩形' : 'Fill rect',
    completeRectTip: zh ? '补全为矩形地图：填充空缺格并完整保留原本所有外墙，以兼容观测系神经网络 AI' : 'Complete into a rectangular grid while preserving all original exterior walls for neural AI compatibility',
    resetSeed: zh ? '还原' : 'Reset',
    applyClean: zh ? '无更改' : 'No changes',
    applyDirty: zh ? '应用更改' : 'Apply changes',
    saveToLib: zh ? '保存到地图库' : 'Save to library',
    saveAsNew: zh ? '另存为新图' : 'Save copy',
    saveBtn: zh ? '保存更改' : 'Save',
    saveClean: zh ? '已保存' : 'Saved',
    applyToTas: zh ? '应用到 TAS' : 'Use in TAS',
    applyToPlay: zh ? '应用到对战' : 'Use in Play',
    applyShort: zh ? 'TAS' : 'TAS',
    applyPlayShort: zh ? '对战' : 'Play',
    close: zh ? '关闭' : 'Close',
    cancel: zh ? '取消' : 'Cancel',
    miniTitle: zh ? '编辑当前地图' : 'Edit current map',
    miniSub: zh ? '点击外圈自动扩展尺寸；墙壁仅存在于相邻格子之间；开启镜像可按对称轴同步编辑。' : 'Click border slots to auto-size; walls only sit between solid tiles; Mirror syncs across the axis.',
    fillFloor: zh ? '铺满地板' : 'Fill floor',
    fillWall: zh ? '铺满墙体' : 'Fill walls',
    customColor: zh ? '自定义' : 'Custom',
    presets: zh ? '配色预设' : 'Color presets',
    ttPalette: zh ? '喷漆色' : 'Paint',
    spawnAuto: zh ? '通用' : 'Any',
    spawnRed: zh ? '红方' : 'Red',
    spawnBlack: zh ? '黑方' : 'Black',
    placeBrush: zh ? '放置' : 'Place',
    editingSpawn: zh ? '选中属性' : 'Selected',
    pickTankPrompt: zh ? '左键点坦克选中' : 'Click tank to select',
    noTanksPrompt: zh ? '左键空地放置坦克' : 'Click tile to place',
    angleBase: zh ? '朝向' : 'Heading',
    angleSpread: zh ? '随机范围' : 'Spread',
    angleFull: zh ? '360° 全随机' : '360° Random',
    angleLocked: zh ? '固定' : 'Fixed',
    hintBuild: zh ? '点外圈加格，拖出快速扩张；悬浮元素虚化提示移除，建造沿用所选色；滚轮缩放，中键 / 空格+左键 / 空白处左键平移。' : 'Drag outward to grow; hovered elements blur before removal; wheel zoom, middle / Space+left / backdrop left-drag to pan.',
    hintSpawn: zh ? '左键空地放置，左键坦克选中或拖动移位，右键坦克移除；中键 / 空格+左键 / 空白处左键平移视角。' : 'Left-click tile to place, click/drag tank to select or move, right-click tank to remove; middle / Space+left / backdrop left-drag to pan.',
    hintSpawnSelected: zh ? '已选中坦克：左键空地传送，拖手柄或改下方数值调角度，右键空地 / Esc / 再点该坦克取消选中。' : 'Tank selected: left-click empty tile to teleport, drag handles or edit numbers below, right-click empty / Esc / click again to deselect.',
    hintPaint: zh ? '按住喷洒，首次触碰墙体或地板即锁定涂抹对象；滚轮缩放，中键 / 空格+左键 / 空白处左键平移，双击空白重置视野。' : 'Drag to spray; first wall or floor touched locks target; wheel zoom, middle / Space+left / backdrop left-drag to pan, double-click backdrop to reset.',
    removeSpawn: zh ? '移除坦克' : 'Remove',
    resetView: zh ? '重置' : 'Reset',
    okLabel: (n, s) => zh ? (s ? `可游玩 · ${n} 格 · ${s} 坦克` : `可游玩 · ${n} 格`) : (s ? `Playable · ${n} tiles · ${s} tanks` : `Playable · ${n} tiles`),
    warnSmall: zh ? '可用地板不足 2 格' : 'Need ≥2 floor tiles',
    warnEnclosed: zh ? '存在被封死的坦克' : 'Tank enclosed',
    warnDisconnected: zh ? '存在隔离区域' : 'Isolated tiles',
    warnSingleSpawn: zh ? '建议至少放置 2 辆坦克' : 'Place ≥2 tanks',
    warnSpawns: zh ? '所有坦克须互相连通' : 'Tanks must connect',
    warnOversizedAi: (w, h) => zh ? `超出 AI 范围（${w}×${h} > 12×10）· 无法运行 AI` : `Exceeds AI limit (${w}×${h} > 12×10) · No AI`,
    oversizedTag: zh ? '超 AI 范围 · 无法运行 AI' : 'Too large · No AI',
    warnHolesAi: zh ? '含空洞 · 无观测 AI' : 'Holed · No observer AI',
    warnHolesAiTip: zh ? '含空洞/异形边界：不支持观测系神经网络 AI（T1.0 / T0.8r2 / T0.5 / R2.1），可点击「补全矩形」保留外墙补齐' : 'Has holes/irregular border: observer neural AIs (T1.0 / T0.8r2 / T0.5 / R2.1) unsupported; click "Fill rect" to complete while preserving walls',
    holesTag: zh ? '含空洞 · 无观测 AI' : 'Holed · No observer AI',
    tabLibrary: zh ? '地图列表' : 'Library',
    tabRandom: zh ? '随机配置' : 'Random',
    newMap: zh ? '新建空白' : 'New map',
    importJson: zh ? '导入' : 'Import',
    exportJson: zh ? '导出' : 'Export',
    searchPlaceholder: zh ? '搜索地图名称或分组…' : 'Search name or group…',
    allGroups: zh ? '全部分组' : 'All groups',
    ungrouped: zh ? '未分组' : 'Ungrouped',
    newGroupBtn: zh ? '+ 分组' : '+ Group',
    newGroupOption: zh ? '+ 新建分组…' : '+ New group…',
    newGroupPlaceholder: zh ? '输入分组名称…' : 'Group name…',
    renameGroup: zh ? '重命名' : 'Rename',
    deleteGroup: zh ? '删组' : 'Delete',
    confirmDeleteGroup: zh ? '确认删组' : 'Confirm?',
    confirmBtn: zh ? '确定' : 'OK',
    assignGroupTip: zh ? '点击调整所属分组' : 'Click to assign group',
    addGroupTag: zh ? '+ 分组' : '+ Group',
    groupCreated: (name) => zh ? `已创建分组「${name}」` : `Created group "${name}"`,
    groupRenamed: (from, to) => zh ? `分组「${from}」已改名为「${to}」` : `Renamed "${from}" to "${to}"`,
    groupDeleted: (name) => zh ? `已删除分组「${name}」，组内地图已移至未分组` : `Removed "${name}"; maps moved to Ungrouped`,
    mapMovedGroup: (name, g) => zh
      ? (g ? `「${name}」已移入分组「${g}」` : `「${name}」已设为未分组`)
      : (g ? `Moved "${name}" to "${g}"` : `Moved "${name}" to Ungrouped`),
    emptyGroup: (name) => zh
      ? `分组「${name}」中暂无地图。切回「全部分组」后，点击地图卡片的分组标签或右侧顶部「分组」即可加入。`
      : `No maps in "${name}" yet. Switch to All groups and click a card's group badge or editor Group menu to add maps.`,
    showArchived: zh ? '归档' : 'Archived',
    untitled: zh ? '未命名地图' : 'Untitled map',
    nameLabel: zh ? '地图名称' : 'Name',
    groupLabel: zh ? '分组' : 'Group',
    groupPlaceholder: zh ? '可选分组' : 'Optional group',
    weightLabel: zh ? '权重' : 'Weight',
    clone: zh ? '克隆' : 'Clone',
    reduceCopy: zh ? '减一份' : '-1 copy',
    edit: zh ? '编辑' : 'Edit',
    archive: zh ? '归档' : 'Archive',
    unarchive: zh ? '恢复' : 'Restore',
    remove: zh ? '删除' : 'Delete',
    emptyLib: zh ? '暂无自制地图。在右侧编辑保存，或在 TAS 页点击“编辑”直接修改当前地图。' : 'No custom maps yet. Save one here or click Edit in TAS.',
    randomTitle: zh ? '随机地图预设与约束' : 'Random map presets & constraints',
    includeInPool: zh ? '允许混入地图列表池' : 'Include in custom list pool',
    randomWeight: zh ? '随机条目权重' : 'Random entry weight',
    useThemeColors: zh ? '默认跟随深浅色地图色调' : 'Follow active theme map colours',
    floorPool: zh ? '随机地板预设色' : 'Preset floor colours',
    wallPool: zh ? '随机墙体预设色' : 'Preset wall colours',
    addColor: zh ? '加入' : 'Add',
    minW: zh ? '最小列数' : 'Min width',
    maxW: zh ? '最大列数' : 'Max width',
    minH: zh ? '最小行数' : 'Min height',
    maxH: zh ? '最大行数' : 'Max height',
    wallDensity: zh ? '墙体密度' : 'Wall density',
    minSpawnDist: zh ? '最小出生距' : 'Min spawn dist',
    deadEndPrune: zh ? '减少死胡同' : 'Prune dead ends',
    symmetric: zh ? '左右对称生成' : 'Horizontal symmetry',
    genModeLabel: zh ? 'TAS 地图生成方式' : 'TAS map generation',
    modeSeed: zh ? '随机种子（默认）' : 'Random seed (default)',
    modeListSeq: zh ? '自制列表 · 顺序' : 'Custom list · Sequential',
    modeListRand: zh ? '自制列表 · 随机' : 'Custom list · Weighted',
    mapSaved: (name) => zh ? `已保存「${name}」` : `Saved "${name}"`,
    mapDeleted: zh ? '已删除地图' : 'Map deleted',
    importedCount: (n) => zh ? `已导入 ${n} 张地图` : `Imported ${n} map(s)`,
    importError: zh ? '导入失败：JSON 格式无效' : 'Import failed: invalid JSON',
    poolChance: (pct) => zh ? `概率 ${pct.toFixed(pct >= 10 || pct === 0 ? 0 : 1)}%` : `${pct.toFixed(pct >= 10 || pct === 0 ? 0 : 1)}%`,
    copyCount: (n) => `×${n}`,
  };
}

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function clampDeg(deg) {
  return (((Math.round(deg) % 360) + 360) % 360);
}

const tk = (x, y) => `${x},${y}`;
const pk = (key) => {
  const i = key.indexOf(',');
  return [Number(key.slice(0, i)), Number(key.slice(i + 1))];
};

/** Sparse auto-sizing maze model mirroring TankTrouble's `MazeCreatorModel`. */
class SparseMazeModel {
  constructor() {
    this.meta = { id: '', name: '', group: '', archived: false, weight: 1, createdAt: Date.now() };
    this.tiles = new Set();       // "x,y"
    this.hWalls = new Set();      // "x,y" => bottom wall of (x,y) / top of (x,y+1) between 2 solid tiles
    this.vWalls = new Set();      // "x,y" => left wall of (x,y) / right of (x-1,y) between 2 solid tiles
    this.spawns = new Map();      // "x,y" => { role, baseAngle, angleSpread }
    this.floorColors = new Map(); // "x,y" => hex
    this.wallColors = new Map();  // "h:x:y" | "v:x:y" => hex
    this.defaultFloor = '#efede8';
    this.defaultWall = '#3f4550';
    this.useThemeColors = false;
  }

  clone() {
    const m = new SparseMazeModel();
    m.meta = { ...this.meta };
    m.tiles = new Set(this.tiles);
    m.hWalls = new Set(this.hWalls);
    m.vWalls = new Set(this.vWalls);
    for (const [k, v] of this.spawns) m.spawns.set(k, { ...v });
    m.floorColors = new Map(this.floorColors);
    m.wallColors = new Map(this.wallColors);
    m.defaultFloor = this.defaultFloor;
    m.defaultWall = this.defaultWall;
    m.useThemeColors = this.useThemeColors;
    return m;
  }

  loadData(raw) {
    const clean = sanitizeMapEntry(cloneMapData(raw)) ?? createBlankMap();
    this.meta = {
      id: clean.id,
      name: clean.name,
      group: clean.group,
      archived: clean.archived,
      weight: clean.weight,
      createdAt: clean.createdAt,
    };
    this.tiles.clear();
    this.hWalls.clear();
    this.vWalls.clear();
    this.spawns.clear();
    this.floorColors.clear();
    this.wallColors.clear();
    this.defaultFloor = clean.colours?.defaultFloor ?? '#efede8';
    this.defaultWall = clean.colours?.defaultWall ?? '#3f4550';
    this.useThemeColors = Boolean(clean.useThemeColors);

    const { width: w, height: h, cells } = clean;
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) {
        if (cells[x * h + y]?.[0]) this.tiles.add(tk(x, y));
      }
    }
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) {
        const c = cells[x * h + y];
        if (this.hasTile(x, y) && this.hasTile(x, y + 1) && c?.[1]) this.hWalls.add(tk(x, y));
        if (this.hasTile(x, y) && this.hasTile(x - 1, y) && c?.[2]) this.vWalls.add(tk(x, y));
      }
    }
    for (const sp of clean.tankSpawns ?? []) {
      if (this.hasTile(sp.x, sp.y)) {
        this.spawns.set(tk(sp.x, sp.y), {
          role: sp.role ?? 'auto',
          baseAngle: clampDeg(sp.baseAngle ?? 0),
          angleSpread: Math.max(0, Math.min(360, Math.round(sp.angleSpread ?? 360))),
        });
      }
    }
    for (const [k, v] of Object.entries(clean.colours?.floorCells ?? {})) {
      if (this.tiles.has(k)) this.floorColors.set(k, v);
    }
    for (const [k, v] of Object.entries(clean.colours?.wallSegments ?? {})) {
      this.wallColors.set(k, v);
    }
    this.prune();
  }

  hasTile(x, y) { return this.tiles.has(tk(x, y)); }

  hasHWall(x, y) {
    const here = this.hasTile(x, y);
    const below = this.hasTile(x, y + 1);
    if (here !== below) return true;
    return here && below && this.hWalls.has(tk(x, y));
  }

  hasVWall(x, y) {
    const here = this.hasTile(x, y);
    const left = this.hasTile(x - 1, y);
    if (here !== left) return true;
    return here && left && this.vWalls.has(tk(x, y));
  }

  /** Strictly true ONLY between two solid floor tiles (never empty space or locked perimeter!). */
  canEditEdge(ori, x, y) {
    if (ori === 'h') return this.hasTile(x, y) && this.hasTile(x, y + 1);
    return this.hasTile(x, y) && this.hasTile(x - 1, y);
  }

  /** Paint tool may paint either interior walls OR automatic perimeter walls — never empty air. */
  canPaintEdge(ori, x, y) {
    return ori === 'h' ? this.hasHWall(x, y) : this.hasVWall(x, y);
  }

  isEdgeSet(ori, x, y) {
    return ori === 'h' ? this.hWalls.has(tk(x, y)) : this.vWalls.has(tk(x, y));
  }

  setEdge(ori, x, y, value) {
    if (!this.canEditEdge(ori, x, y)) return false;
    const set = ori === 'h' ? this.hWalls : this.vWalls;
    const key = tk(x, y);
    const had = set.has(key);
    if (Boolean(value) === had) return false;
    if (value) set.add(key);
    else {
      set.delete(key);
      this.wallColors.delete(`${ori}:${x}:${y}`);
    }
    return true;
  }

  getTileBounds() {
    if (!this.tiles.size) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const key of this.tiles) {
      const [x, y] = pk(key);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    return { minX, minY, maxX, maxY, w: maxX - minX + 1, h: maxY - minY + 1 };
  }

  /** TankTrouble-style auto-expanding border ring around the current maze (up to 16×10). */
  getShownBounds() {
    const b = this.getTileBounds();
    if (!b) return { minX: 0, minY: 0, maxX: 5, maxY: 3 };
    let { minX, minY, maxX, maxY } = b;
    if (b.w < MAX_CUSTOM_MAP_W) { minX -= 1; maxX += 1; }
    if (b.h < MAX_CUSTOM_MAP_H) { minY -= 1; maxY += 1; }
    return { minX, minY, maxX, maxY };
  }

  canAddTiles(coords) {
    const b = this.getTileBounds();
    let minX = b ? b.minX : Infinity;
    let minY = b ? b.minY : Infinity;
    let maxX = b ? b.maxX : -Infinity;
    let maxY = b ? b.maxY : -Infinity;
    for (const [x, y] of coords) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    return (maxX - minX + 1) <= MAX_CUSTOM_MAP_W && (maxY - minY + 1) <= MAX_CUSTOM_MAP_H;
  }

  /** Drop any orphaned interior wall, spawn, or paint entry whose supporting tile vanished. */
  prune() {
    for (const key of [...this.hWalls]) {
      const [x, y] = pk(key);
      if (!this.hasTile(x, y) || !this.hasTile(x, y + 1)) this.hWalls.delete(key);
    }
    for (const key of [...this.vWalls]) {
      const [x, y] = pk(key);
      if (!this.hasTile(x, y) || !this.hasTile(x - 1, y)) this.vWalls.delete(key);
    }
    for (const key of [...this.spawns.keys()]) {
      if (!this.tiles.has(key)) this.spawns.delete(key);
    }
    for (const key of [...this.floorColors.keys()]) {
      if (!this.tiles.has(key)) this.floorColors.delete(key);
    }
    for (const key of [...this.wallColors.keys()]) {
      const [ori, sx, sy] = key.split(':');
      if (!this.canPaintEdge(ori, Number(sx), Number(sy))) this.wallColors.delete(key);
    }
  }

  /** Compute reachable tile key set for live disconnected-tile hatching.
   *  Isolation is defined strictly relative to placed tank spawns: when no
   *  spawns are placed yet, return an empty set so zero hatch overlays render. */
  reachableSet() {
    const set = new Set();
    if (!this.tiles.size || !this.spawns.size) return set;
    const start = [...this.spawns.keys()][0];
    if (!start || !this.tiles.has(start)) return set;
    const stack = [start];
    set.add(start);
    while (stack.length) {
      const curKey = stack.pop();
      const [cx, cy] = pk(curKey);
      const tryPush = (nx, ny) => {
        const nk = tk(nx, ny);
        if (this.tiles.has(nk) && !set.has(nk)) { set.add(nk); stack.push(nk); }
      };
      if (this.hasTile(cx - 1, cy) && !this.vWalls.has(tk(cx, cy))) tryPush(cx - 1, cy);
      if (this.hasTile(cx + 1, cy) && !this.vWalls.has(tk(cx + 1, cy))) tryPush(cx + 1, cy);
      if (this.hasTile(cx, cy - 1) && !this.hWalls.has(tk(cx, cy - 1))) tryPush(cx, cy - 1);
      if (this.hasTile(cx, cy + 1) && !this.hWalls.has(tk(cx, cy))) tryPush(cx, cy + 1);
    }
    return set;
  }

  /** Fill every missing cell inside the current bounding box (min 2×2) to turn an
   *  irregular/holed map into a full solid rectangle while converting every former
   *  exterior wall along the hole boundaries into explicit interior walls so original
   *  outer walls, painted wall colors, and the playable arena stay 100% unchanged. */
  completeToRectangle() {
    const b = this.getTileBounds();
    if (!b) return { addedTiles: [] };
    const minX = b.minX;
    const minY = b.minY;
    const maxX = Math.min(minX + MAX_CUSTOM_MAP_W - 1, Math.max(b.maxX, minX + MIN_CUSTOM_MAP_W - 1));
    const maxY = Math.min(minY + MAX_CUSTOM_MAP_H - 1, Math.max(b.maxY, minY + MIN_CUSTOM_MAP_H - 1));
    const origTiles = new Set(this.tiles);
    const addedTiles = [];
    for (let x = minX; x <= maxX; x++) {
      for (let y = minY; y <= maxY; y++) {
        const key = tk(x, y);
        if (origTiles.has(key)) continue;
        this.tiles.add(key);
        addedTiles.push([x, y]);
        if (origTiles.has(tk(x, y - 1))) this.hWalls.add(tk(x, y - 1));
        if (origTiles.has(tk(x, y + 1))) this.hWalls.add(tk(x, y));
        if (origTiles.has(tk(x - 1, y))) this.vWalls.add(tk(x, y));
        if (origTiles.has(tk(x + 1, y))) this.vWalls.add(tk(x + 1, y));
      }
    }
    return { addedTiles };
  }

  /** Export auto-trimmed canonical Killfield map data. */
  toData() {
    this.prune();
    const b = this.getTileBounds();
    if (!b) return createBlankMap({ width: 2, height: 2 });
    const w = Math.max(2, b.w);
    const h = Math.max(2, b.h);
    const cells = Array.from({ length: w * h }, () => [0, 0, 0]);
    for (let gx = 0; gx < b.w; gx++) {
      for (let gy = 0; gy < b.h; gy++) {
        const sx = b.minX + gx;
        const sy = b.minY + gy;
        const here = this.hasTile(sx, sy);
        const hWall = here && this.hasTile(sx, sy + 1) && this.hWalls.has(tk(sx, sy));
        const vWall = here && this.hasTile(sx - 1, sy) && this.vWalls.has(tk(sx, sy));
        cells[gx * h + gy] = [here ? 1 : 0, hWall ? 1 : 0, vWall ? 1 : 0];
      }
    }
    const tankSpawns = [];
    for (const [key, sp] of [...this.spawns.entries()].sort(([a], [c]) => a.localeCompare(c))) {
      const [sx, sy] = pk(key);
      tankSpawns.push({
        x: sx - b.minX,
        y: sy - b.minY,
        role: sp.role,
        baseAngle: clampDeg(sp.baseAngle),
        angleSpread: Math.max(0, Math.min(360, Math.round(sp.angleSpread))),
      });
    }
    const floorCells = {};
    for (const [key, col] of this.floorColors) {
      const [sx, sy] = pk(key);
      floorCells[`${sx - b.minX},${sy - b.minY}`] = col;
    }
    const wallSegments = {};
    for (const [key, col] of this.wallColors) {
      const [ori, sx, sy] = key.split(':');
      const gx = Number(sx) - b.minX;
      const gy = Number(sy) - b.minY;
      // Preserve painted top perimeter walls (gy === -1) and right perimeter walls (gx === w).
      const inBounds = ori === 'h'
        ? (gx >= 0 && gx < w && gy >= -1 && gy < h)
        : (gx >= 0 && gx <= w && gy >= 0 && gy < h);
      if (inBounds) wallSegments[`${ori}:${gx}:${gy}`] = col;
    }
    return {
      ...this.meta,
      updatedAt: Date.now(),
      width: w,
      height: h,
      cells,
      tankSpawns,
      colours: {
        defaultFloor: this.defaultFloor,
        defaultWall: this.defaultWall,
        floorCells,
        wallSegments,
      },
      ...(this.useThemeColors ? { useThemeColors: true } : {}),
    };
  }
}

/** Exact Killfield top-down tank silhouette helper (zero letters!). */
const GREY_TANK_PAL = { body: '#6c7480', turret: '#98a1ae', outline: '#323740', accent: '#8e97a4' };

function drawEditorTank(ctx, x, y, deg, scale, role = 'auto', { alpha = 1, dashed = false, greyscale = false } = {}) {
  const pal = greyscale ? GREY_TANK_PAL : (ROLE_FILLS[role] ?? ROLE_FILLS.auto);
  const th = deg * C.DEG;
  const c = Math.cos(th);
  const sn = Math.sin(th);
  const px = (lx, ly) => x + scale * (lx * c - ly * sn);
  const py = (lx, ly) => y + scale * (lx * sn + ly * c);
  const poly = (pts) => {
    ctx.beginPath();
    ctx.moveTo(px(pts[0][0], pts[0][1]), py(pts[0][0], pts[0][1]));
    for (let i = 1; i < pts.length; i++) ctx.lineTo(px(pts[i][0], pts[i][1]), py(pts[i][0], pts[i][1]));
    ctx.closePath();
  };
  const bw2 = C.TANK_BASE_WIDTH / 2;
  const bh2 = C.TANK_BASE_HEIGHT / 2;
  const hw = C.TANK_SHAPE_BARREL_HALF_WIDTH;
  const tip = C.TANK_SHAPE_BARREL_TIP_Y;

  ctx.save();
  ctx.globalAlpha *= alpha;
  ctx.lineJoin = 'round';
  if (dashed) ctx.setLineDash([4, 3]);

  poly([[-bw2, -bh2], [bw2, -bh2], [bw2, bh2], [-bw2, bh2]]);
  ctx.fillStyle = pal.body;
  ctx.fill();
  ctx.strokeStyle = pal.outline;
  ctx.lineWidth = Math.max(1, scale * 4.5);
  ctx.stroke();

  ctx.setLineDash([]);
  ctx.fillStyle = pal.outline;
  for (const side of [-1, 1]) {
    poly([
      [side * bw2, -bh2], [side * bw2 * 0.62, -bh2],
      [side * bw2 * 0.62, bh2], [side * bw2, bh2],
    ]);
    ctx.fill();
  }

  poly([[-hw, 0], [hw, 0], [hw, tip], [-hw, tip]]);
  ctx.fillStyle = pal.turret;
  ctx.fill();
  ctx.strokeStyle = pal.outline;
  ctx.lineWidth = Math.max(0.8, scale * 3.0);
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(px(0, 0), py(0, 0), scale * 23.5, 0, Math.PI * 2);
  ctx.fillStyle = pal.turret;
  ctx.fill();
  ctx.strokeStyle = pal.outline;
  ctx.lineWidth = Math.max(1, scale * 4.5);
  ctx.stroke();
  ctx.restore();
}

/** Crisp "one-ring-larger" tank-colored outer frame used for hover ghosts,
 *  teleport/drag targets, selection highlights, and unified appear/disappear animations. */
function drawTankFrame(ctx, cx, cy, s, role, floorDark, {
  scale = 1,
  alpha = 1,
  dashed = true,
  dashOffset = 0,
  fillAlpha = 0.10,
  lineWidth = 2.1,
  cornerTicks = true,
  danger = false,
} = {}) {
  if (alpha <= 0.01) return;
  const side = s * 0.80 * scale;
  const half = side / 2;
  const rad = Math.max(4, side * 0.16);
  let stroke = floorDark ? '#6ed0d6' : '#2f7d82';
  let fill = `rgba(79,144,148,${fillAlpha.toFixed(3)})`;
  let outerHalo = null;
  if (danger) {
    stroke = floorDark ? '#ff5f6d' : '#d82432';
    fill = `rgba(216,36,50,${fillAlpha.toFixed(3)})`;
  } else if (role === 'red') {
    stroke = floorDark ? '#ff4f5e' : '#d82432';
    fill = `rgba(216,36,50,${fillAlpha.toFixed(3)})`;
  } else if (role === 'black') {
    stroke = '#15181d';
    if (floorDark) {
      outerHalo = 'rgba(222,230,242,0.58)';
      fill = `rgba(16,19,24,${(fillAlpha * 1.9).toFixed(3)})`;
    } else {
      fill = `rgba(23,25,28,${(fillAlpha * 1.25).toFixed(3)})`;
    }
  }

  ctx.save();
  ctx.globalAlpha *= Math.max(0, Math.min(1, alpha));
  ctx.beginPath();
  ctx.roundRect(cx - half, cy - half, side, side, rad);
  if (fillAlpha > 0) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  const dashLen = Math.max(5, side * 0.14);
  const gapLen = Math.max(3.5, side * 0.09);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (outerHalo) {
    ctx.strokeStyle = outerHalo;
    ctx.lineWidth = lineWidth + 2.6;
    if (dashed) {
      ctx.setLineDash([dashLen, gapLen]);
      ctx.lineDashOffset = -dashOffset;
    } else {
      ctx.setLineDash([]);
    }
    ctx.stroke();
  }
  ctx.strokeStyle = stroke;
  ctx.lineWidth = lineWidth;
  if (dashed) {
    ctx.setLineDash([dashLen, gapLen]);
    ctx.lineDashOffset = -dashOffset;
  } else {
    ctx.setLineDash([]);
  }
  ctx.stroke();
  ctx.setLineDash([]);

  if (cornerTicks) {
    const tick = Math.max(4, side * 0.17);
    const pad = half + 1.3;
    const drawTicksPath = () => {
      ctx.beginPath();
      ctx.moveTo(cx - pad, cy - pad + tick); ctx.lineTo(cx - pad, cy - pad); ctx.lineTo(cx - pad + tick, cy - pad);
      ctx.moveTo(cx + pad - tick, cy - pad); ctx.lineTo(cx + pad, cy - pad); ctx.lineTo(cx + pad, cy - pad + tick);
      ctx.moveTo(cx + pad, cy + pad - tick); ctx.lineTo(cx + pad, cy + pad); ctx.lineTo(cx + pad - tick, cy + pad);
      ctx.moveTo(cx - pad + tick, cy + pad); ctx.lineTo(cx - pad, cy + pad); ctx.lineTo(cx - pad, cy + pad - tick);
      ctx.stroke();
    };
    if (outerHalo) {
      ctx.strokeStyle = outerHalo;
      ctx.lineWidth = Math.max(1.8, lineWidth + 0.35) + 2.4;
      drawTicksPath();
    }
    ctx.strokeStyle = stroke;
    ctx.lineWidth = Math.max(1.8, lineWidth + 0.35);
    drawTicksPath();
  }
  ctx.restore();
}

/** Disappear / removal visual: full-tile flowing grey diagonal stripes over a
 *  desaturated semi-transparent grey tank (never red-on-red!). */
function drawTankDisappearCell(ctx, ox, oy, gx, gy, s, angle, tankScale, isDark, {
  progress = 0,
  holoTime = 0,
  preview = false,
  dashedTank = false,
} = {}) {
  const x0 = ox + gx * s;
  const y0 = oy + gy * s;
  const cx = x0 + s * 0.5;
  const cy = y0 + s * 0.5;
  const p = Math.max(0, Math.min(1, progress));
  const easeOut = 1 - Math.pow(1 - p, 2.6);
  const fade = preview ? 1 : (1 - easeOut);
  if (fade <= 0.01) return;

  // 1. Desaturated grey semi-transparent tank
  if (!preview) {
    drawEditorTank(ctx, cx, cy, angle, tankScale * (1 - 0.18 * easeOut), 'auto', {
      alpha: fade * 0.68,
      dashed: dashedTank,
      greyscale: true,
    });
  }

  // 2. Flowing grey 45° diagonal stripes covering the entire tile interior
  const inset = Math.max(1.5, s * 0.045);
  const iw = Math.max(2, s - inset * 2);
  ctx.save();
  ctx.globalAlpha *= fade;
  ctx.beginPath();
  ctx.rect(x0 + inset, y0 + inset, iw, iw);
  ctx.clip();

  ctx.fillStyle = isDark ? 'rgba(136,144,158,0.16)' : 'rgba(92,98,108,0.14)';
  ctx.fillRect(x0 + inset, y0 + inset, iw, iw);

  const spacing = Math.max(8, s * 0.17);
  const shift = (holoTime * 34) % spacing;
  ctx.strokeStyle = isDark ? 'rgba(196,204,216,0.44)' : 'rgba(86,92,102,0.38)';
  ctx.lineWidth = Math.max(2.0, s * 0.052);
  ctx.beginPath();
  for (let d = -iw - spacing; d <= iw * 2 + spacing; d += spacing) {
    const startX = x0 + inset + d + shift;
    ctx.moveTo(startX, y0 + inset + iw + 2);
    ctx.lineTo(startX - iw - 4, y0 + inset - 2);
  }
  ctx.stroke();

  ctx.strokeStyle = isDark ? 'rgba(196,204,216,0.34)' : 'rgba(86,92,102,0.30)';
  ctx.lineWidth = 1.2;
  ctx.strokeRect(x0 + inset + 0.5, y0 + inset + 0.5, iw - 1, iw - 1);
  ctx.restore();
}

/** Unified floor-deletion visual (same flowing-hatch dissolve family as tank deletion,
 *  clearly distinguished by reverse `\` wide architectural demolition bands + flowing
 *  dashed perimeter + soft floor-to-backdrop dissolve — zero red-on-red!). */
function drawTileDeleteCell(ctx, ox, oy, gx, gy, s, floorColor, isDark, {
  progress = 0,
  holoTime = 0,
  preview = false,
} = {}) {
  const x0 = ox + gx * s;
  const y0 = oy + gy * s;
  const cx = x0 + s * 0.5;
  const cy = y0 + s * 0.5;
  const p = Math.max(0, Math.min(1, progress));
  const easeOut = 1 - Math.pow(1 - p, 2.5);
  const fade = preview ? 1 : (1 - easeOut);
  if (fade <= 0.01) return;

  const sc = preview ? 1 : (1 - 0.16 * easeOut);
  const side = Math.max(4, (s - 2) * sc);
  const half = side / 2;
  const tileDark = colourLuminance(floorColor) < 115;

  ctx.save();
  ctx.globalAlpha *= fade;
  ctx.beginPath();
  ctx.rect(cx - half, cy - half, side, side);
  ctx.clip();

  if (preview) {
    // Softly ghost the existing floor toward canvas backdrop
    ctx.fillStyle = isDark ? 'rgba(21,24,31,0.44)' : 'rgba(235,232,224,0.48)';
    ctx.fillRect(cx - half, cy - half, side, side);
  } else {
    // Shrinking translucent tile echo dissolving into backdrop alongside crumble debris
    ctx.save();
    ctx.globalAlpha *= 0.48;
    ctx.fillStyle = floorColor;
    ctx.fillRect(cx - half, cy - half, side, side);
    ctx.restore();
  }

  // Reverse `\` (-45°) wide flowing architectural bands (distinct from tank `/` thin grey lines)
  const band = Math.max(11, s * 0.24);
  const shift = (holoTime * 26) % band;
  ctx.strokeStyle = tileDark ? 'rgba(214,220,230,0.24)' : 'rgba(44,50,60,0.18)';
  ctx.lineWidth = Math.max(3.6, s * 0.095);
  ctx.beginPath();
  for (let d = -side - band; d <= side * 2 + band; d += band) {
    const startX = cx - half + d - shift;
    ctx.moveTo(startX, cy - half - 2);
    ctx.lineTo(startX + side + 4, cy + half + 2);
  }
  ctx.stroke();

  // Flowing dashed perimeter frame (opposite dash flow, neutral high-contrast slate)
  const inset = 1.6;
  ctx.strokeStyle = tileDark ? 'rgba(224,230,238,0.72)' : 'rgba(52,58,68,0.62)';
  ctx.lineWidth = 1.7;
  ctx.setLineDash([Math.max(5, side * 0.14), Math.max(3.5, side * 0.09)]);
  ctx.lineDashOffset = holoTime * 22;
  ctx.strokeRect(cx - half + inset, cy - half + inset, side - inset * 2, side - inset * 2);
  ctx.setLineDash([]);
  ctx.restore();
}

function miniTankSvg(role) {
  const pal = ROLE_FILLS[role] ?? ROLE_FILLS.auto;
  const dash = role === 'auto' ? ' stroke-dasharray="14 8"' : '';
  return `<svg viewBox="-46 -64 92 114" width="14" height="17" aria-hidden="true">
    <rect x="-30.5" y="-40.5" width="61" height="81" fill="${pal.body}" stroke="${pal.outline}" stroke-width="6"${dash}/>
    <rect x="-30.5" y="-40.5" width="11.6" height="81" fill="${pal.outline}"/>
    <rect x="18.9" y="-40.5" width="11.6" height="81" fill="${pal.outline}"/>
    <rect x="-8.5" y="-55" width="17" height="55" fill="${pal.turret}" stroke="${pal.outline}" stroke-width="4.5"/>
    <circle cx="0" cy="0" r="23.5" fill="${pal.turret}" stroke="${pal.outline}" stroke-width="6"/>
  </svg>`;
}

/** Crisp library thumbnail renderer (real tank silhouettes, zero letters). */
export function renderMapThumbnail(canvas, map, fallbackFloor = '#efede8', fallbackWall = '#3f4550') {
  if (!canvas || !map) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const cw = canvas.width;
  const ch = canvas.height;
  ctx.clearRect(0, 0, cw, ch);
  const { width: w, height: h, cells } = map;
  const pad = 4;
  const s = Math.min((cw - pad * 2) / w, (ch - pad * 2) / h);
  const ox = (cw - w * s) / 2;
  const oy = (ch - h * s) / 2;
  const floorDef = map.useThemeColors ? fallbackFloor : (map.colours?.defaultFloor ?? fallbackFloor);
  const wallDef = map.useThemeColors ? fallbackWall : (map.colours?.defaultWall ?? fallbackWall);
  const floorCells = map.colours?.floorCells ?? {};
  const wallSegs = map.colours?.wallSegments ?? {};
  const hasGround = (gx, gy) => gx >= 0 && gx < w && gy >= 0 && gy < h && !!cells[gx * h + gy]?.[0];

  for (let gx = 0; gx < w; gx++) {
    for (let gy = 0; gy < h; gy++) {
      if (!hasGround(gx, gy)) continue;
      ctx.fillStyle = floorCells[`${gx},${gy}`] ?? floorDef;
      ctx.fillRect(ox + gx * s, oy + gy * s, s + 0.5, s + 0.5);
    }
  }
  ctx.lineWidth = Math.max(1.2, s * 0.13);
  ctx.lineCap = 'square';
  const strokeEdge = (x1, y1, x2, y2, color) => {
    ctx.strokeStyle = color;
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  };
  for (let gx = 0; gx < w; gx++) {
    for (let gy = 0; gy < h; gy++) {
      if (!hasGround(gx, gy)) continue;
      const cell = cells[gx * h + gy];
      const x0 = ox + gx * s, y0 = oy + gy * s;
      const x1 = ox + (gx + 1) * s, y1 = oy + (gy + 1) * s;
      if (!hasGround(gx, gy - 1)) strokeEdge(x0, y0, x1, y0, wallSegs[`h:${gx}:${gy - 1}`] ?? wallDef);
      if (!hasGround(gx, gy + 1) || cell[1]) strokeEdge(x0, y1, x1, y1, wallSegs[`h:${gx}:${gy}`] ?? wallDef);
      if (!hasGround(gx - 1, gy) || cell[2]) strokeEdge(x0, y0, x0, y1, wallSegs[`v:${gx}:${gy}`] ?? wallDef);
      if (!hasGround(gx + 1, gy)) strokeEdge(x1, y0, x1, y1, wallSegs[`v:${gx + 1}:${gy}`] ?? wallDef);
    }
  }
  for (const sp of map.tankSpawns ?? []) {
    if (!hasGround(sp.x, sp.y)) continue;
    drawEditorTank(ctx, ox + (sp.x + 0.5) * s, oy + (sp.y + 0.5) * s, sp.baseAngle ?? 0, s / 150, sp.role ?? 'auto', {
      dashed: sp.role === 'auto',
    });
  }
}

/** Smooth animated auto-sizing Canvas2D maze editor widget. */
const CLOSE_X_SVG = `<svg class="ui-close-x" viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7"/></svg>`;

/** Shared module-level Web Audio context so repeated mini-editor open/close never leaks AudioContexts. */
const _sharedEditorAudio = { ctx: null, noiseBuf: null };

/** Lightweight Web Audio synthesizer matching TankTrouble MazeCreator's 4 audio cues
 *  (mazeSmash0..3, tile/wall slam thud, spawnHologramAppear/Disappear, sprayCan hiss).
 *  Zero external audio assets required; respects the app's mute toggle. */
class EditorSounds {
  constructor(isEnabled = () => true) {
    this.isEnabled = isEnabled;
    this.lastSprayAt = 0;
  }
  _ensure() {
    if (!this.isEnabled?.()) return null;
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return null;
    if (!_sharedEditorAudio.ctx || _sharedEditorAudio.ctx.state === 'closed') {
      try {
        const ctx = new AC();
        const len = Math.floor(ctx.sampleRate * 0.45);
        const noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
        const d = noiseBuf.getChannelData(0);
        for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
        _sharedEditorAudio.ctx = ctx;
        _sharedEditorAudio.noiseBuf = noiseBuf;
      } catch {
        return null;
      }
    }
    const ctx = _sharedEditorAudio.ctx;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }
  get noiseBuf() { return _sharedEditorAudio.noiseBuf; }
  slamTile() {
    const ctx = this._ensure();
    if (!ctx) return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(118 + Math.random() * 14, t);
    osc.frequency.exponentialRampToValueAtTime(38, t + 0.13);
    g.gain.setValueAtTime(0.001, t);
    g.gain.linearRampToValueAtTime(0.28, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
    osc.connect(g).connect(ctx.destination);
    osc.start(t); osc.stop(t + 0.17);
    if (this.noiseBuf) {
      const n = ctx.createBufferSource();
      n.buffer = this.noiseBuf;
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.setValueAtTime(520, t);
      f.frequency.exponentialRampToValueAtTime(150, t + 0.12);
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.001, t);
      ng.gain.linearRampToValueAtTime(0.16, t + 0.005);
      ng.gain.exponentialRampToValueAtTime(0.001, t + 0.13);
      n.connect(f).connect(ng).connect(ctx.destination);
      n.start(t); n.stop(t + 0.14);
    }
  }
  slamWall() {
    const ctx = this._ensure();
    if (!ctx) return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(165 + Math.random() * 24, t);
    osc.frequency.exponentialRampToValueAtTime(56, t + 0.085);
    g.gain.setValueAtTime(0.001, t);
    g.gain.linearRampToValueAtTime(0.22, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.10);
    osc.connect(g).connect(ctx.destination);
    osc.start(t); osc.stop(t + 0.11);
    if (this.noiseBuf) {
      const n = ctx.createBufferSource();
      n.buffer = this.noiseBuf;
      const f = ctx.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.setValueAtTime(680, t);
      f.Q.value = 0.9;
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.001, t);
      ng.gain.linearRampToValueAtTime(0.12, t + 0.004);
      ng.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
      n.connect(f).connect(ng).connect(ctx.destination);
      n.start(t); n.stop(t + 0.10);
    }
  }
  smash(intensity = 1) {
    const ctx = this._ensure();
    if (!ctx || !this.noiseBuf) return;
    const t = ctx.currentTime;
    const variant = Math.floor(Math.random() * 4);
    const pitch = [0.92, 1.0, 1.08, 1.16][variant];
    const osc = ctx.createOscillator();
    const og = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(98 * pitch, t);
    osc.frequency.exponentialRampToValueAtTime(32, t + 0.14);
    og.gain.setValueAtTime(0.001, t);
    og.gain.linearRampToValueAtTime(0.18 * intensity, t + 0.005);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
    osc.connect(og).connect(ctx.destination);
    osc.start(t); osc.stop(t + 0.17);
    const n = ctx.createBufferSource();
    n.buffer = this.noiseBuf;
    const f = ctx.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.setValueAtTime(920 * pitch, t);
    f.frequency.exponentialRampToValueAtTime(280 * pitch, t + 0.22);
    f.Q.value = 0.65;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.001, t);
    ng.gain.linearRampToValueAtTime(0.20 * intensity, t + 0.005);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.24);
    n.connect(f).connect(ng).connect(ctx.destination);
    n.start(t, Math.random() * 0.1, 0.26);
  }
  spawnHologram(appear = true) {
    const ctx = this._ensure();
    if (!ctx) return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    const f0 = appear ? 420 : 620;
    const f1 = appear ? 790 : 300;
    osc.frequency.setValueAtTime(f0, t);
    osc.frequency.exponentialRampToValueAtTime(f1, t + 0.12);
    g.gain.setValueAtTime(0.001, t);
    g.gain.linearRampToValueAtTime(0.11, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
    osc.connect(g).connect(ctx.destination);
    osc.start(t); osc.stop(t + 0.15);
  }
  spray() {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - this.lastSprayAt < 72) return;
    this.lastSprayAt = now;
    const ctx = this._ensure();
    if (!ctx || !this.noiseBuf) return;
    const t = ctx.currentTime;
    const n = ctx.createBufferSource();
    n.buffer = this.noiseBuf;
    const f = ctx.createBiquadFilter();
    f.type = 'highpass';
    f.frequency.setValueAtTime(2400 + Math.random() * 600, t);
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.001, t);
    ng.gain.linearRampToValueAtTime(0.055, t + 0.012);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.085);
    n.connect(f).connect(ng).connect(ctx.destination);
    n.start(t, Math.random() * 0.18, 0.09);
  }
}

class MazeEditorSurface {
  constructor(root, {
    getLang = () => 'zh',
    getThemeColors = () => ({ ground: '#efede8', wall: '#3f4550', page: '#f3f1eb', dark: false }),
    isSoundEnabled = () => true,
    onChange = null,
    compact = false,
  } = {}) {
    this.root = root;
    this.getLang = getLang;
    this.getThemeColors = getThemeColors;
    this.sfx = new EditorSounds(isSoundEnabled);
    this.onChange = onChange;
    this.compact = compact;

    this.model = new SparseMazeModel();
    this.model.loadData(createBlankMap({ width: 6, height: 4 }));
    this.initialHash = canonicalMapHash(this.model.toData());
    this.initialSnapshot = this.model.clone();

    this.tool = 'build';
    this.spawnRole = 'auto';
    this.selectedSpawnKey = null;
    this.hoverRemoveBtn = false;
    this.paintColour = '#315f62';
    this.paintColourChosen = false;
    this.mirror = false;
    this.hideMirrorHalf = false;
    this.mirrorAnim = null;
    this.hideHalfAnim = null;
    this.mirrorAxisX = null;      // Locked during drags to stop center-shift flicker
    this.dragVisited = new Set(); // Zero-flicker per-stroke dedup
    this.undoStack = [];
    this.redoStack = [];
    this.hover = null;
    this.dragState = null;

    // Interactive camera zoom/pan (smooth eased wheel zoom around cursor + right/middle/space pan)
    this.userZoom = 1;
    this.targetZoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.targetPanX = 0;
    this.targetPanY = 0;
    this.spacePanning = false;
    this.dockPad = 0;
    this.targetDockPad = 0;

    this.view = { s: 48, ox: 0, oy: 0, ready: false };
    this.popAnims = new Map();
    this.paintReveals = new Map(); // Organic expanding blob wipe per tile / wall
    this.particles = [];
    this.dissolveParticles = [];
    this.sprayMist = [];
    this.spawnFx = [];
    this.tileDeleteFx = [];
    this.wallDeleteFx = [];
    this.shake = 0;
    this.spinAngle = 0;
    this.holoTime = 0;
    this.lastSprayEmit = 0;
    this._raf = 0;
    this._lastTs = 0;
    this._resizeRaf = 0;
    this.reachableSet = this.model.reachableSet();

    this.build();
    this.bind();
    this.scheduleFrame();
  }

  get dirty() {
    return canonicalMapHash(this.model.toData()) !== this.initialHash;
  }

  activeMirrorAxis() {
    if (this.mirrorAxisX !== null) return this.mirrorAxisX;
    const b = this.model.getTileBounds();
    if (!b) return 3;
    return (b.minX + b.maxX + 1) / 2;
  }

  loadMap(map, { resetDirty = true } = {}) {
    this.model.loadData(map);
    this.undoStack = [];
    this.redoStack = [];
    this.selectedSpawnKey = null;
    this.hoverRemoveBtn = false;
    this.popAnims.clear();
    this.paintReveals.clear();
    this.particles = [];
    this.dissolveParticles = [];
    this.sprayMist = [];
    this.spawnFx = [];
    this.tileDeleteFx = [];
    this.wallDeleteFx = [];
    this.mirrorAnim = null;
    this.hideHalfAnim = null;
    this.dragVisited.clear();
    this.mirrorAxisX = null;
    this.userZoom = 1;
    this.targetZoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.targetPanX = 0;
    this.targetPanY = 0;
    this.view.ready = false;
    if (resetDirty) {
      this.initialHash = canonicalMapHash(this.model.toData());
      this.initialSnapshot = this.model.clone();
    }
    this.reachableSet = this.model.reachableSet();
    this.syncControls();
    this.scheduleFrame();
    this.onChange?.(this.getMap(), { dirty: this.dirty });
  }

  markClean() {
    this.initialHash = canonicalMapHash(this.model.toData());
    this.initialSnapshot = this.model.clone();
    this.syncControls();
    this.onChange?.(this.getMap(), { dirty: false });
  }

  getMap() {
    return this.model.toData();
  }

  pushUndo() {
    this.undoStack.push(this.model.clone());
    if (this.undoStack.length > 80) this.undoStack.shift();
    this.redoStack = [];
  }

  commitMutation({ skipReachable = false } = {}) {
    this.model.prune();
    if (this.selectedSpawnKey && !this.model.spawns.has(this.selectedSpawnKey)) {
      this.selectedSpawnKey = null;
    }
    if (!skipReachable) this.reachableSet = this.model.reachableSet();
    const data = this.model.toData();
    const analysis = this.model.tiles.size < 2
      ? { ok: false, solidCount: this.model.tiles.size, reachableCount: this.model.tiles.size, warnings: ['too_small'] }
      : analyseCustomMap(data);
    const dirty = canonicalMapHash(data) !== this.initialHash;
    this.syncControls({ data, analysis });
    this.scheduleFrame();
    this.onChange?.(data, { dirty, analysis });
  }

  // ---- Animations (deduped so center-axis mirrored tiles NEVER double-pop/flash!) ----
  triggerPop(key, kind = 'tile') {
    const existing = this.popAnims.get(key);
    if (existing && existing.t < 0.04) return;
    this.popAnims.set(key, { t: 0, dur: kind === 'spawn' ? 0.28 : kind === 'tile' ? 0.24 : 0.22, kind });
    this.scheduleFrame();
  }

  cellToPx(gx, gy) {
    return [this.view.ox + gx * this.view.s, this.view.oy + gy * this.view.s];
  }

  edgeCoordsPx(ori, ex, ey) {
    const { s } = this.view;
    if (ori === 'h') {
      const [x1, y1] = this.cellToPx(ex, ey + 1);
      return [x1, y1, x1 + s, y1];
    }
    const [x1, y1] = this.cellToPx(ex, ey);
    return [x1, y1, x1, y1 + s];
  }

  _pushParticle(p) {
    if (this.particles.length >= 240) this.particles.shift();
    this.particles.push(p);
  }

  _edgeWorldCoords(ori, ex, ey) {
    return ori === 'h' ? [ex, ey + 1, ex + 1, ey + 1] : [ex, ey, ex, ey + 1];
  }

  pxToWorld(px, py) {
    const s = Math.max(1, this.view.s || 48);
    return [(px - this.view.ox) / s, (py - this.view.oy) / s];
  }

  /** Heavy stone-slab slam FX: ground-hugging radial dust plumes (drawn UNDER walls!)
   *  + tiny ejected grit + sharp impact shockwave + camera shake. */
  spawnBuildTileFX(gx, gy, color) {
    const cx = gx + 0.5, cy = gy + 0.5;
    // 4 edge-burst directional dust plumes + 4 corner plumes hugging the ground under walls.
    const dirs = [
      [0, -1], [1, 0], [0, 1], [-1, 0],
      [-0.78, -0.78], [0.78, -0.78], [0.78, 0.78], [-0.78, 0.78],
    ];
    for (let i = 0; i < dirs.length; i++) {
      const [dx, dy] = dirs[i];
      const count = i < 4 ? 2 : 1;
      for (let j = 0; j < count; j++) {
        const spread = (Math.random() - 0.5) * 0.42;
        const cos = Math.cos(spread), sin = Math.sin(spread);
        const rx = dx * cos - dy * sin;
        const ry = dx * sin + dy * cos;
        const spd = (i < 4 ? 1.45 : 1.15) + Math.random() * 0.95;
        this._pushParticle({
          layer: 'under',
          kind: 'slam-dust',
          wx: cx + dx * 0.44 + (Math.random() - 0.5) * 0.14,
          wy: cy + dy * 0.44 + (Math.random() - 0.5) * 0.14,
          wvx: rx * spd,
          wvy: ry * spd,
          wSize: 0.13 + Math.random() * 0.08,
          seed: Math.random() * 100,
          rot: Math.random() * Math.PI * 2,
          vr: (Math.random() - 0.5) * 2.2,
          t: -0.05, dur: 0.34 + Math.random() * 0.16, color,
        });
      }
    }
    // Small fast grit specks ejected outward from under the slammed slab.
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + (Math.random() - 0.5) * 0.4;
      const spd = 1.6 + Math.random() * 1.4;
      this._pushParticle({
        layer: 'under',
        kind: 'gravel',
        wx: cx + Math.cos(a) * 0.46,
        wy: cy + Math.sin(a) * 0.46,
        wvx: Math.cos(a) * spd,
        wvy: Math.sin(a) * spd,
        z: 0, vz: 0.9 + Math.random() * 0.6, gravityZ: 5.5,
        ww: 0.055 + Math.random() * 0.035, wh: 0.05 + Math.random() * 0.03,
        rot: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 14,
        t: -0.04, dur: 0.32 + Math.random() * 0.14, color,
      });
    }
    this._pushParticle({
      layer: 'under',
      kind: 'tile-burst',
      wx: cx, wy: cy, wvx: 0, wvy: 0, wSize: 1.0,
      rot: 0, vr: 0, t: -0.04, dur: 0.28, color,
    });
    this.shake = Math.max(this.shake, 3.3);
    this.scheduleFrame();
  }

  spawnWallDustWorld(ori, ex, ey, color, { shakeStrength = 1.6, layer = 'under', delay = 0 } = {}) {
    const [wx1, wy1, wx2, wy2] = this._edgeWorldCoords(ori, ex, ey);
    const horizontal = ori === 'h';
    const midX = (wx1 + wx2) / 2, midY = (wy1 + wy2) / 2;
    // Lateral ground-hugging puffs strictly along inner 76% of seam (never poking past perpendicular corners)
    for (let i = 0; i < 6; i++) {
      const along = ((i + 0.5) / 6 - 0.5) * 0.76 + (Math.random() - 0.5) * 0.08;
      const side = i % 2 === 0 ? 1 : -1;
      const spd = 0.72 + Math.random() * 0.58;
      this._pushParticle({
        layer,
        kind: 'wisp',
        wx: midX + (horizontal ? along : side * 0.04),
        wy: midY + (horizontal ? side * 0.04 : along),
        wvx: horizontal ? (Math.random() - 0.5) * 0.22 : side * spd,
        wvy: horizontal ? side * spd : (Math.random() - 0.5) * 0.22,
        wSize: 0.075 + Math.random() * 0.045,
        seed: Math.random() * 100,
        rot: Math.random() * Math.PI * 2,
        vr: (Math.random() - 0.5) * 1.8,
        t: -delay, dur: 0.30 + Math.random() * 0.14, color,
      });
    }
    if (shakeStrength > 0) this.shake = Math.max(this.shake, shakeStrength);
    this.scheduleFrame();
  }

  spawnWallShatterWorld(ori, ex, ey, color, { shakeStrength = 2.0 } = {}) {
    const [wx1, wy1, wx2, wy2] = this._edgeWorldCoords(ori, ex, ey);
    const horizontal = ori === 'h';
    const midX = (wx1 + wx2) / 2, midY = (wy1 + wy2) / 2;
    // Add clean 4-segment fracture dissolve along the seam itself
    this.wallDeleteFx.push({ ori, ex, ey, color, t: 0, dur: 0.26, seed: Math.random() * 100 });
    // Crisp wall-scale masonry chips strictly UNDER intact neighboring walls (zero overlap on surviving walls!)
    const pieces = 5;
    for (let i = 0; i < pieces; i++) {
      const fc = ((i + 0.5) / pieces - 0.5) * 0.80;
      const side = i % 2 === 0 ? 1 : -1;
      const slant = (Math.random() - 0.5) * 0.32;
      const latSpd = 0.78 + Math.random() * 0.68;
      this._pushParticle({
        layer: 'under',
        kind: 'wall-shard',
        wx: midX + (horizontal ? fc : side * 0.03),
        wy: midY + (horizontal ? side * 0.03 : fc),
        wvx: horizontal ? fc * 0.55 + (Math.random() - 0.5) * 0.25 : side * latSpd,
        wvy: horizontal ? side * latSpd : fc * 0.55 + (Math.random() - 0.5) * 0.25,
        z: 0, vz: 0.65 + Math.random() * 0.45, gravityZ: 5.4,
        ww: 0.11 + Math.random() * 0.04, wh: 0.052 + Math.random() * 0.022, slant,
        rot: horizontal ? 0 : Math.PI / 2, vr: (Math.random() - 0.5) * 7.5,
        t: 0, dur: 0.38 + Math.random() * 0.12, color,
      });
    }
    for (let i = 0; i < 5; i++) {
      const fc = (Math.random() - 0.5) * 0.78;
      const side = Math.random() < 0.5 ? 1 : -1;
      const latSpd = 0.95 + Math.random() * 0.85;
      this._pushParticle({
        layer: 'under',
        kind: 'gravel',
        wx: midX + (horizontal ? fc : 0),
        wy: midY + (horizontal ? 0 : fc),
        wvx: horizontal ? (Math.random() - 0.5) * 0.65 : side * latSpd,
        wvy: horizontal ? side * latSpd : (Math.random() - 0.5) * 0.65,
        z: 0, vz: 0.85 + Math.random() * 0.55, gravityZ: 6.0,
        ww: 0.042 + Math.random() * 0.028, wh: 0.038 + Math.random() * 0.026,
        rot: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 14,
        t: 0, dur: 0.34 + Math.random() * 0.14, color,
      });
    }
    this.spawnWallDustWorld(ori, ex, ey, color, { shakeStrength: 0, layer: 'under', delay: 0 });
    if (shakeStrength > 0) this.shake = Math.max(this.shake, shakeStrength);
    this.scheduleFrame();
  }

  spawnTileCrumble(gx, gy, color) {
    const cx = gx + 0.5, cy = gy + 0.5;
    const wedges = 6 + Math.floor(Math.random() * 2);
    for (let i = 0; i < wedges; i++) {
      const a0 = (i / wedges) * Math.PI * 2;
      const a1 = ((i + 1) / wedges) * Math.PI * 2;
      const am = (a0 + a1) / 2;
      const spd = 0.55 + Math.random() * 0.85;
      this._pushParticle({
        layer: 'under',
        kind: 'slab',
        wx: cx + Math.cos(am) * 0.16, wy: cy + Math.sin(am) * 0.16,
        wvx: Math.cos(am) * spd, wvy: Math.sin(am) * spd,
        z: 0, vz: 0.30 + Math.random() * 0.38, gravityZ: 5.0,
        wr0: 0.24 + Math.random() * 0.11, aSpan: a1 - a0,
        rot: am, vr: (Math.random() - 0.5) * 3.8,
        t: 0, dur: 0.48 + Math.random() * 0.14, color, darken: true,
      });
    }
    for (let i = 0; i < 8; i++) {
      const a = Math.random() * Math.PI * 2;
      const spd = 0.9 + Math.random() * 1.3;
      this._pushParticle({
        layer: 'under',
        kind: 'gravel',
        wx: cx + Math.cos(a) * 0.14, wy: cy + Math.sin(a) * 0.14,
        wvx: Math.cos(a) * spd, wvy: Math.sin(a) * spd,
        z: 0, vz: 0.85 + Math.random() * 0.8, gravityZ: 5.4,
        ww: 0.052 + Math.random() * 0.055, wh: 0.044 + Math.random() * 0.048,
        rot: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 14,
        t: 0, dur: 0.42 + Math.random() * 0.16, color, darken: true,
      });
    }
    // Dust stays strictly UNDER remaining walls so floor debris never smears across walls!
    for (let i = 0; i < 9; i++) {
      const a = (i / 9) * Math.PI * 2 + (Math.random() - 0.5) * 0.35;
      this._pushParticle({
        layer: 'under',
        kind: 'slam-dust',
        wx: cx + Math.cos(a) * 0.22, wy: cy + Math.sin(a) * 0.22,
        wvx: Math.cos(a) * (0.65 + Math.random() * 0.85),
        wvy: Math.sin(a) * (0.65 + Math.random() * 0.85),
        wSize: 0.12 + Math.random() * 0.085,
        seed: Math.random() * 100,
        rot: Math.random() * Math.PI * 2, vr: (Math.random() - 0.5) * 2.2,
        t: 0, dur: 0.48 + Math.random() * 0.22, color,
      });
    }
    this.shake = Math.max(this.shake, 4.4);
    this.scheduleFrame();
  }

  /** Spray-can mist cone in world coords so panning/zooming stays locked. */
  emitSprayBurstWorld(wx, wy, color, count = 10) {
    for (let i = 0; i < count; i++) {
      if (this.sprayMist.length >= 160) this.sprayMist.shift();
      const a = Math.random() * Math.PI * 2;
      const dist = Math.random() * 0.26;
      const spd = 0.36 + Math.random() * 1.35;
      const isMist = i % 3 === 0;
      this.sprayMist.push({
        kind: isMist ? 'mist' : 'drop',
        wx: wx + Math.cos(a) * dist * 0.45,
        wy: wy + Math.sin(a) * dist * 0.45,
        wvx: Math.cos(a) * spd,
        wvy: Math.sin(a) * spd + (isMist ? 0 : 0.24),
        wSize: isMist ? (0.14 + Math.random() * 0.18) : (0.03 + Math.random() * 0.055),
        t: 0,
        dur: isMist ? (0.34 + Math.random() * 0.20) : (0.48 + Math.random() * 0.30),
        color,
      });
    }
    this.scheduleFrame();
  }

  triggerPaintReveal(key, fromColor, toColor, originX, originY, { delay = 0, dur = 0.46 } = {}) {
    this.paintReveals.set(key, {
      fromColor, toColor, originX, originY,
      t: -delay, dur, seed: Math.random() * 100,
    });
    this.scheduleFrame();
  }

  spawnTankFx(gx, gy, role, kind = 'appear', { angle = 0 } = {}) {
    const dur = kind === 'disappear' ? 0.28 : kind === 'select' ? 0.22 : 0.30;
    this.spawnFx.push({ gx, gy, role, kind, angle, t: 0, dur });
    this.scheduleFrame();
  }

  /** Compute current visual angle of a spawn for smooth disappear/drag continuity. */
  spawnVisualAngle(key, sp) {
    if (!sp) return this.spinAngle;
    if ((sp.angleSpread ?? 360) < 360) return sp.baseAngle ?? 0;
    let idx = 0;
    for (const k of this.model.spawns.keys()) {
      if (k === key) break;
      idx++;
    }
    return (this.spinAngle + idx * 180) % 360;
  }

  /** Move / teleport a tank from `originKey` to `(destGx, destGy)` with unified
   *  disappear-at-origin + appear-at-destination animation (respecting mirror symmetry). */
  moveSpawnTo(originKey, destGx, destGy) {
    const srcSpawn = this.model.spawns.get(originKey);
    const destKey = tk(destGx, destGy);
    if (!srcSpawn || !this.model.hasTile(destGx, destGy) || destKey === originKey) return false;
    const [ox0, oy0] = pk(originKey);
    const srcAngle = this.spawnVisualAngle(originKey, srcSpawn);

    let mirrorPair = null;
    if (this.mirror) {
      const axis = this.activeMirrorAxis();
      const mOrigX = Math.round(2 * axis - 1 - ox0);
      const mDestX = Math.round(2 * axis - 1 - destGx);
      const mOrigKey = tk(mOrigX, oy0);
      const mDestKey = tk(mDestX, destGy);
      if (mOrigX !== ox0 && this.model.spawns.has(mOrigKey) && mDestX !== destGx && this.model.hasTile(mDestX, destGy)) {
        const destBlocked = this.model.spawns.has(destKey) && destKey !== mOrigKey;
        const mDestBlocked = this.model.spawns.has(mDestKey) && mDestKey !== originKey;
        if (!destBlocked && !mDestBlocked) {
          mirrorPair = {
            mOrigX, mOrigY: oy0, mOrigKey,
            mDestX, mDestY: destGy, mDestKey,
            mSpawn: { ...this.model.spawns.get(mOrigKey) },
            mAngle: this.spawnVisualAngle(mOrigKey, this.model.spawns.get(mOrigKey)),
          };
        }
      }
    }

    if (!mirrorPair && this.model.spawns.has(destKey)) return false;

    this.pushUndo();
    const copySrc = { ...srcSpawn };
    if (mirrorPair) {
      this.model.spawns.delete(originKey);
      this.model.spawns.delete(mirrorPair.mOrigKey);
      this.model.spawns.set(destKey, copySrc);
      this.model.spawns.set(mirrorPair.mDestKey, mirrorPair.mSpawn);
      this.spawnTankFx(ox0, oy0, copySrc.role, 'disappear', { angle: srcAngle });
      this.spawnTankFx(mirrorPair.mOrigX, mirrorPair.mOrigY, mirrorPair.mSpawn.role, 'disappear', { angle: mirrorPair.mAngle });
      this.spawnTankFx(destGx, destGy, copySrc.role, 'appear', { angle: srcAngle });
      this.spawnTankFx(mirrorPair.mDestX, mirrorPair.mDestY, mirrorPair.mSpawn.role, 'appear', { angle: mirrorPair.mAngle });
    } else {
      this.model.spawns.delete(originKey);
      this.model.spawns.set(destKey, copySrc);
      this.spawnTankFx(ox0, oy0, copySrc.role, 'disappear', { angle: srcAngle });
      this.spawnTankFx(destGx, destGy, copySrc.role, 'appear', { angle: srcAngle });
    }
    this.selectedSpawnKey = destKey;
    this.sfx.spawnHologram(true);
    this.commitMutation();
    return true;
  }

  emitHalfDissolveDust(sweepWorldX, sb) {
    const theme = this.getThemeColors();
    const floorDef = this.model.useThemeColors ? theme.ground : (this.model.defaultFloor ?? theme.ground);
    const gx = Math.floor(sweepWorldX);
    for (let gy = sb.minY; gy <= sb.maxY; gy++) {
      if (!this.model.hasTile(gx, gy)) continue;
      const col = this.model.floorColors.get(tk(gx, gy)) ?? floorDef;
      for (let i = 0; i < 6; i++) {
        if (this.dissolveParticles.length >= 140) this.dissolveParticles.shift();
        this.dissolveParticles.push({
          wx: sweepWorldX + (Math.random() - 0.5) * 0.12,
          wy: gy + Math.random(),
          wvx: 0.32 + Math.random() * 1.15,
          wvy: (Math.random() - 0.5) * 0.85,
          wSize: 0.045 + Math.random() * 0.075,
          t: 0,
          dur: 0.42 + Math.random() * 0.34,
          color: col,
        });
      }
    }
  }

  resetCamera() {
    this.targetZoom = 1;
    this.targetPanX = 0;
    this.targetPanY = 0;
    this.syncZoomPill();
    this.scheduleFrame();
  }

  syncZoomPill() {
    const pill = this.root.querySelector('[data-kme-zoom-pill]');
    if (!pill) return;
    const c = copyFor(this.getLang());
    const moved = Math.abs(this.targetZoom - 1) > 0.02 || Math.hypot(this.targetPanX, this.targetPanY) > 4;
    pill.classList.toggle('is-visible', moved);
    pill.textContent = `${Math.round(this.targetZoom * 100)}% · ${c.resetView}`;
  }

  clampTargetPan(cssW, cssH, zoom) {
    if (zoom <= 1.001) {
      this.targetPanX = 0;
      this.targetPanY = 0;
      return;
    }
    const maxX = Math.max(80, cssW * (zoom - 0.5) * 0.58);
    const maxY = Math.max(60, cssH * (zoom - 0.5) * 0.58);
    this.targetPanX = Math.max(-maxX, Math.min(maxX, this.targetPanX));
    this.targetPanY = Math.max(-maxY, Math.min(maxY, this.targetPanY));
  }

  measureDockHeight() {
    // Sub-bars live cleanly outside below the canvas shell — zero maze occlusion!
    return 0;
  }

  computeTargetView() {
    const parent = this.canvas?.parentElement;
    if (!parent) return null;
    const cssW = Math.max(240, parent.clientWidth || 560);
    const cssH = Math.max(220, parent.clientHeight || (this.compact ? 356 : 464));
    const sb = this.model.getShownBounds();
    const axisX = this.activeMirrorAxis();
    const focusingLeftHalf = this.mirror && this.hideMirrorHalf;
    const visMaxX = focusingLeftHalf ? axisX + 0.35 : sb.maxX + 1;
    const cols = Math.max(2, visMaxX - sb.minX);
    const rows = sb.maxY - sb.minY + 1;
    const availH = Math.max(140, cssH);
    const pad = 22;
    const fitS = Math.max(16, Math.min(76, (cssW - pad * 2) / cols, (availH - pad * 2) / rows));
    const s = fitS * this.userZoom;
    const cxWorld = (sb.minX + visMaxX) / 2;
    const cyWorld = (sb.minY + sb.maxY + 1) / 2;
    return {
      cssW, cssH, availH, fitS, s,
      cxWorld, cyWorld,
      ox: cssW / 2 - cxWorld * s + this.panX,
      oy: availH / 2 - cyWorld * s + this.panY,
      shownBounds: sb,
    };
  }

  isVisible() {
    if (!this.root?.isConnected) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    return !this.root.closest('[hidden]');
  }

  hasActiveAnimations() {
    if (!this.isVisible()) return false;
    if (this.popAnims.size || this.paintReveals.size || this.particles.length || this.dissolveParticles.length
        || this.sprayMist.length || this.spawnFx.length || this.tileDeleteFx.length || this.wallDeleteFx.length
        || this.mirrorAnim || this.hideHalfAnim || this.shake > 0.05
        || this.dragState?.kind === 'move-spawn' || this.dragState?.kind === 'right-pending'
        || this.hoverRemoveBtn || (this.tool === 'spawn' && Boolean(this.selectedSpawnKey))) {
      return true;
    }
    if (Math.abs(this.targetZoom - this.userZoom) > 0.002
        || Math.abs(this.targetPanX - this.panX) > 0.25
        || Math.abs(this.targetPanY - this.panY) > 0.25) {
      return true;
    }
    // Only keep idle rotation running if an active 360° spinning spawn exists while visible.
    for (const sp of this.model.spawns.values()) {
      if ((sp.angleSpread ?? 360) >= 360) return true;
    }
    if ((this.tool === 'spawn' || this.tool === 'build') && this.hover) return true;
    if (this.view.ready) {
      const target = this.computeTargetView();
      if (target && (Math.abs(target.s - this.view.s) > 0.12 || Math.abs(target.ox - this.view.ox) > 0.12 || Math.abs(target.oy - this.view.oy) > 0.12)) {
        return true;
      }
    }
    return false;
  }

  scheduleFrame() {
    if (this._raf || !this.isVisible()) return;
    this._raf = requestAnimationFrame((ts) => this.tick(ts));
  }

  tick(ts) {
    this._raf = 0;
    if (!this.isVisible()) { this._lastTs = 0; return; }
    const dt = this._lastTs ? Math.min(0.05, Math.max(0.001, (ts - this._lastTs) / 1000)) : 1 / 60;
    this._lastTs = ts;
    this.spinAngle = (this.spinAngle + dt * 28) % 360;
    this.holoTime += dt;
    const camEase = 1 - Math.pow(0.00018, dt);
    this.userZoom += (this.targetZoom - this.userZoom) * camEase;
    this.panX += (this.targetPanX - this.panX) * camEase;
    this.panY += (this.targetPanY - this.panY) * camEase;
    this.targetDockPad = this.measureDockHeight();
    this.dockPad += (this.targetDockPad - this.dockPad) * camEase;
    if (this.shake > 0) this.shake = Math.max(0, this.shake - dt * 22);
    for (const [k, a] of this.popAnims) { a.t += dt; if (a.t >= a.dur) this.popAnims.delete(k); }
    for (const [k, r] of this.paintReveals) { r.t += dt; if (r.t >= r.dur) this.paintReveals.delete(k); }
    const removeAt = (arr, idx) => { const last = arr.length - 1; if (idx !== last) arr[idx] = arr[last]; arr.pop(); };
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.t += dt;
      if (p.t < 0) continue;
      if (p.lands && p.landed) {
        p.rest += dt;
        if (p.rest >= p.maxRest) removeAt(this.particles, i);
        continue;
      }
      if (p.t >= p.dur && !p.lands) { removeAt(this.particles, i); continue; }
      if (p.gravityZ) {
        p.vz -= p.gravityZ * dt;
        p.z += p.vz * dt;
        if (p.lands && p.z <= 0 && p.vz < 0) {
          p.z = 0;
          if (Math.abs(p.vz) > 0.7) { p.vz *= -0.32; p.wvx *= 0.45; p.wvy *= 0.45; p.vr *= 0.45; }
          else { p.landed = true; p.wvx = 0; p.wvy = 0; p.vr = 0; }
        }
      }
      p.wx += p.wvx * dt; p.wy += p.wvy * dt;
      p.rot += p.vr * dt;
      const drag = p.kind === 'slam-dust' ? Math.pow(0.09, dt) : Math.pow(0.28, dt);
      p.wvx *= drag; p.wvy *= drag;
    }
    for (let i = this.sprayMist.length - 1; i >= 0; i--) {
      const m = this.sprayMist[i];
      m.t += dt;
      if (m.t >= m.dur) { removeAt(this.sprayMist, i); continue; }
      m.wx += m.wvx * dt; m.wy += m.wvy * dt;
      m.wvx *= Math.pow(0.08, dt);
      m.wvy *= Math.pow(0.10, dt);
    }
    for (let i = this.dissolveParticles.length - 1; i >= 0; i--) {
      const d = this.dissolveParticles[i];
      d.t += dt;
      if (d.t >= d.dur) { removeAt(this.dissolveParticles, i); continue; }
      d.wx += d.wvx * dt;
      d.wy += d.wvy * dt;
      d.wvx *= Math.pow(0.35, dt);
      d.wvy *= Math.pow(0.35, dt);
    }
    if (this.mirrorAnim) {
      this.mirrorAnim.t += dt;
      if (this.mirrorAnim.t >= this.mirrorAnim.dur) this.mirrorAnim = null;
    }
    if (this.hideHalfAnim) {
      this.hideHalfAnim.t += dt;
      if (this.hideHalfAnim.dir === 1) {
        const b = this.model.getTileBounds() ?? this.model.getShownBounds();
        const axisX = this.activeMirrorAxis();
        const rightEdge = b.maxX + 1;
        const p = Math.min(1, this.hideHalfAnim.t / this.hideHalfAnim.dur);
        const eased = 1 - Math.pow(1 - p, 2.2);
        const sweepX = rightEdge - (rightEdge - axisX) * eased;
        const colKey = Math.floor(sweepX);
        if (sweepX >= axisX && !this.hideHalfAnim.spawnedCols.has(colKey)) {
          this.hideHalfAnim.spawnedCols.add(colKey);
          this.emitHalfDissolveDust(sweepX, b);
        }
      }
      if (this.hideHalfAnim.t >= this.hideHalfAnim.dur) this.hideHalfAnim = null;
    }
    for (let i = this.spawnFx.length - 1; i >= 0; i--) {
      this.spawnFx[i].t += dt;
      if (this.spawnFx[i].t >= this.spawnFx[i].dur) this.spawnFx.splice(i, 1);
    }
    for (let i = this.tileDeleteFx.length - 1; i >= 0; i--) {
      this.tileDeleteFx[i].t += dt;
      if (this.tileDeleteFx[i].t >= this.tileDeleteFx[i].dur) this.tileDeleteFx.splice(i, 1);
    }
    for (let i = this.wallDeleteFx.length - 1; i >= 0; i--) {
      this.wallDeleteFx[i].t += dt;
      if (this.wallDeleteFx[i].t >= this.wallDeleteFx[i].dur) this.wallDeleteFx.splice(i, 1);
    }
    this.render(dt);
    if (this.hasActiveAnimations()) this.scheduleFrame();
  }

  build() {
    const c = copyFor(this.getLang());
    this.root.classList.add('kme-editor');
    if (this.compact) this.root.classList.add('is-compact');
    this.root.innerHTML = `
      <div class="kme-toolbar">
        <div class="kme-tool-group" role="group">
          <button type="button" data-kme-tool="build" aria-pressed="true">${ICON_BUILD}<span>${c.build}</span></button>
          <button type="button" data-kme-tool="spawn" aria-pressed="false">${ICON_SPAWN}<span>${c.spawn}</span></button>
          <button type="button" data-kme-tool="paint" aria-pressed="false">${ICON_PAINT}<span>${c.paint}</span></button>
        </div>
        <div class="kme-tool-group kme-mirror-group">
          <button type="button" data-kme-act="mirror" aria-pressed="false" title="${c.mirror}">${ICON_MIRROR}<span>${c.mirror}</span></button>
          <button type="button" data-kme-act="hide-half" aria-pressed="false" hidden>${ICON_EYE_OFF}<span>${c.hideHalf}</span></button>
        </div>
        <div class="kme-tool-group">
          <button type="button" data-kme-act="undo" disabled title="${c.undo}">${ICON_UNDO}</button>
          <button type="button" data-kme-act="redo" disabled title="${c.redo}">${ICON_REDO}</button>
          <button type="button" data-kme-act="complete-rect" disabled title="${c.completeRectTip}">${ICON_RECT}<span>${c.completeRect}</span></button>
          <button type="button" data-kme-act="clear" title="${c.clearWalls}">${ICON_CLEAR}<span>${c.clearWalls}</span></button>
          <button type="button" data-kme-act="reset" title="${c.resetSeed}">${ICON_RESET}</button>
        </div>
        <div class="kme-right-badges">
          <span class="kme-size-chip" data-kme-size-chip title="${c.autoSizeTip}">6 × 4</span>
          <span class="kme-status-pill" data-kme-status></span>
        </div>
      </div>
      <div class="kme-canvas-shell">
        <canvas class="kme-canvas" data-kme-canvas></canvas>
        <button type="button" class="kme-zoom-pill" data-kme-zoom-pill title="${c.resetView}"></button>
      </div>
      <div class="kme-dock-slot" data-kme-dock-slot>
        <div class="kme-subbar kme-spawn-bar" data-kme-spawn-bar hidden>
          <div class="kme-spawn-row">
            <div class="kme-spawn-brush">
              <span class="kme-swatches-label">${c.placeBrush}</span>
              <div class="kme-tool-group kme-role-group" role="group" aria-label="${c.placeBrush}">
                <button type="button" data-kme-role="auto" aria-pressed="true">${miniTankSvg('auto')}<span>${c.spawnAuto}</span></button>
                <button type="button" data-kme-role="red" aria-pressed="false">${miniTankSvg('red')}<span>${c.spawnRed}</span></button>
                <button type="button" data-kme-role="black" aria-pressed="false">${miniTankSvg('black')}<span>${c.spawnBlack}</span></button>
              </div>
            </div>
            <div class="kme-spawn-angles" data-kme-angle-panel>
              <span class="kme-swatches-label kme-edit-tag" data-kme-edit-tag>${c.editingSpawn}</span>
              <div class="kme-tool-group kme-role-group kme-edit-role-group" role="group" aria-label="${c.editingSpawn}">
                <button type="button" data-kme-edit-role="auto" aria-pressed="false">${miniTankSvg('auto')}<span>${c.spawnAuto}</span></button>
                <button type="button" data-kme-edit-role="red" aria-pressed="false">${miniTankSvg('red')}<span>${c.spawnRed}</span></button>
                <button type="button" data-kme-edit-role="black" aria-pressed="false">${miniTankSvg('black')}<span>${c.spawnBlack}</span></button>
              </div>
              <div class="kme-slider-mini">
                <div class="kme-slider-head"><span>${c.angleBase}</span><label class="kme-angle-num-wrap"><input type="number" class="kme-angle-num" min="0" max="359" step="1" data-kme-base-num value="0"><i>°</i></label></div>
                <input type="range" min="0" max="359" data-kme-base value="0">
              </div>
              <div class="kme-slider-mini">
                <div class="kme-slider-head"><span>${c.angleSpread}</span><label class="kme-angle-num-wrap"><input type="number" class="kme-angle-num" min="0" max="360" step="5" data-kme-spread-num value="360"><i>°</i></label></div>
                <input type="range" min="0" max="360" step="5" data-kme-spread value="360">
              </div>
              <div class="kme-angle-chips">
                <button type="button" data-kme-spread-preset="360">${c.angleFull}</button>
                <button type="button" data-kme-spread-preset="180">180°</button>
                <button type="button" data-kme-spread-preset="90">90°</button>
                <button type="button" data-kme-spread-preset="0">${c.angleLocked}</button>
              </div>
              <button type="button" class="kme-del-spawn" data-kme-act="remove-spawn">${c.removeSpawn}</button>
            </div>
          </div>
        </div>
        <div class="kme-subbar kme-paint-bar" data-kme-paint-bar hidden>
          <div class="kme-paint-compact-row">
            <span class="kme-swatches-label">${c.ttPalette}</span>
            <label class="kme-color-custom" title="${c.customColor}"><input type="color" data-kme-custom-color value="${this.paintColour}"></label>
            <div class="kme-swatches" data-kme-tt-swatches></div>
            <div class="kme-tool-group kme-paint-fill-group">
              <button type="button" data-kme-act="fill-floor">${c.fillFloor}</button>
              <button type="button" data-kme-act="fill-wall">${c.fillWall}</button>
            </div>
          </div>
          <div class="kme-swatches-row kme-presets-compact-row">
            <span class="kme-swatches-label">${c.presets}</span>
            <div class="kme-presets" data-kme-presets></div>
          </div>
        </div>
      </div>
      <p class="kme-hint" data-kme-hint>${c.hintBuild}</p>`;

    this.canvas = this.root.querySelector('[data-kme-canvas]');
    this.ctx = this.canvas.getContext('2d');
    this.populatePalettes();
    this.syncControls();
  }

  populatePalettes() {
    const c = copyFor(this.getLang());
    const ttHost = this.root.querySelector('[data-kme-tt-swatches]');
    if (ttHost) {
      ttHost.innerHTML = TANKTROUBLE_MAZE_COLOURS.map((hex) =>
        `<button type="button" class="kme-swatch" data-kme-swatch="${hex}" style="background:${hex}" aria-label="${hex}"></button>`
      ).join('');
    }
    const presetHost = this.root.querySelector('[data-kme-presets]');
    if (presetHost) {
      presetHost.innerHTML = MAP_COLOR_PRESETS.map((p) =>
        `<button type="button" class="kme-preset-chip" data-kme-preset="${p.id}">` +
        `<i style="background:${p.ground};border-color:${p.wall}"></i><span>${escapeHtml(c.zh ? p.zh : p.en)}</span></button>`
      ).join('');
    }
  }

  refreshLanguage() {
    const prevTool = this.tool;
    const prevMirror = this.mirror;
    const prevHide = this.hideMirrorHalf;
    const prevSel = this.selectedSpawnKey;
    this.destroy();
    this.build();
    this.bind();
    this.tool = prevTool;
    this.mirror = prevMirror;
    this.hideMirrorHalf = prevHide;
    this.selectedSpawnKey = prevSel;
    this.syncControls();
    this.scheduleFrame();
  }

  syncControls({ data: preData = null, analysis: preAnalysis = null } = {}) {
    const c = copyFor(this.getLang());
    for (const btn of this.root.querySelectorAll('[data-kme-tool]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.kmeTool === this.tool));
    }
    const selSpawn = this.selectedSpawnKey ? this.model.spawns.get(this.selectedSpawnKey) : null;
    for (const btn of this.root.querySelectorAll('[data-kme-role]')) {
      btn.setAttribute('aria-pressed', String(!selSpawn && btn.dataset.kmeRole === this.spawnRole));
    }
    for (const btn of this.root.querySelectorAll('[data-kme-edit-role]')) {
      btn.setAttribute('aria-pressed', String(Boolean(selSpawn) && btn.dataset.kmeEditRole === selSpawn.role));
      btn.disabled = !selSpawn;
    }
    const mirrorBtn = this.root.querySelector('[data-kme-act="mirror"]');
    if (mirrorBtn) mirrorBtn.setAttribute('aria-pressed', String(this.mirror));
    const hideHalfBtn = this.root.querySelector('[data-kme-act="hide-half"]');
    if (hideHalfBtn) {
      hideHalfBtn.hidden = !this.mirror;
      hideHalfBtn.setAttribute('aria-pressed', String(this.hideMirrorHalf));
      hideHalfBtn.innerHTML = `${this.hideMirrorHalf ? ICON_EYE : ICON_EYE_OFF}<span>${this.hideMirrorHalf ? c.showHalf : c.hideHalf}</span>`;
    }
    const undoBtn = this.root.querySelector('[data-kme-act="undo"]');
    const redoBtn = this.root.querySelector('[data-kme-act="redo"]');
    if (undoBtn) undoBtn.disabled = this.undoStack.length === 0;
    if (redoBtn) redoBtn.disabled = this.redoStack.length === 0;

    const bounds = this.model.getTileBounds();
    const sizeChip = this.root.querySelector('[data-kme-size-chip]');
    if (sizeChip) sizeChip.textContent = bounds ? `${bounds.w} × ${bounds.h}` : '0 × 0';

    const spawnBar = this.root.querySelector('[data-kme-spawn-bar]');
    const paintBar = this.root.querySelector('[data-kme-paint-bar]');
    const dockSlot = this.root.querySelector('[data-kme-dock-slot]');
    if (spawnBar) spawnBar.hidden = this.tool !== 'spawn';
    if (paintBar) paintBar.hidden = this.tool !== 'paint';
    if (dockSlot) dockSlot.dataset.mode = this.tool;
    const anglePanel = this.root.querySelector('[data-kme-angle-panel]');
    if (anglePanel) {
      anglePanel.hidden = false;
      anglePanel.dataset.empty = selSpawn ? '0' : '1';
      const editTag = this.root.querySelector('[data-kme-edit-tag]');
      if (editTag) {
        editTag.textContent = selSpawn
          ? c.editingSpawn
          : (this.model.spawns.size > 0 ? c.pickTankPrompt : c.noTanksPrompt);
      }
      const baseEl = this.root.querySelector('[data-kme-base]');
      const spreadEl = this.root.querySelector('[data-kme-spread]');
      const baseNumEl = this.root.querySelector('[data-kme-base-num]');
      const spreadNumEl = this.root.querySelector('[data-kme-spread-num]');
      const remBtn = this.root.querySelector('[data-kme-act="remove-spawn"]');
      if (baseEl) baseEl.disabled = !selSpawn;
      if (spreadEl) spreadEl.disabled = !selSpawn;
      if (baseNumEl) baseNumEl.disabled = !selSpawn;
      if (spreadNumEl) spreadNumEl.disabled = !selSpawn;
      if (remBtn) remBtn.disabled = !selSpawn;
      if (selSpawn) {
        const base = clampDeg(selSpawn.baseAngle ?? 0);
        const spread = selSpawn.angleSpread ?? 360;
        if (baseEl && document.activeElement !== baseEl) baseEl.value = String(base);
        if (spreadEl && document.activeElement !== spreadEl) spreadEl.value = String(spread);
        if (baseNumEl && document.activeElement !== baseNumEl) baseNumEl.value = String(base);
        if (spreadNumEl && document.activeElement !== spreadNumEl) spreadNumEl.value = String(spread);
        for (const ch of this.root.querySelectorAll('[data-kme-spread-preset]')) {
          ch.disabled = false;
          ch.setAttribute('aria-pressed', String(Number(ch.dataset.kmeSpreadPreset) === spread));
        }
      } else {
        if (baseNumEl && document.activeElement !== baseNumEl) baseNumEl.value = '';
        if (spreadNumEl && document.activeElement !== spreadNumEl) spreadNumEl.value = '';
        if (baseNumEl) baseNumEl.placeholder = '—';
        if (spreadNumEl) spreadNumEl.placeholder = '—';
        for (const ch of this.root.querySelectorAll('[data-kme-spread-preset]')) {
          ch.disabled = true;
          ch.setAttribute('aria-pressed', 'false');
        }
      }
    }

    const hint = this.root.querySelector('[data-kme-hint]');
    if (hint) {
      hint.textContent = this.tool === 'spawn'
        ? (selSpawn ? c.hintSpawnSelected : c.hintSpawn)
        : this.tool === 'paint' ? c.hintPaint : c.hintBuild;
    }

    const data = preData ?? this.model.toData();
    const analysis = preAnalysis ?? (this.model.tiles.size < 2
      ? { ok: false, solidCount: this.model.tiles.size, reachableCount: this.model.tiles.size, warnings: ['too_small'] }
      : analyseCustomMap(data));
    const rectBtn = this.root.querySelector('[data-kme-act="complete-rect"]');
    if (rectBtn) {
      const canFillRect = this.model.tiles.size >= 2 && Boolean(analysis.hasHoles);
      rectBtn.disabled = !canFillRect;
    }
    const pill = this.root.querySelector('[data-kme-status]');
    if (pill) {
      const oversized = Boolean(analysis.oversizedAi);
      const holed = Boolean(analysis.hasHoles);
      pill.dataset.ok = analysis.ok ? ((oversized || holed) ? 'warn' : '1') : '0';
      if (analysis.warnings.includes('too_small')) pill.textContent = c.warnSmall;
      else if (analysis.warnings.includes('enclosed_spawn')) pill.textContent = c.warnEnclosed;
      else if (analysis.warnings.includes('spawns_disconnected')) pill.textContent = c.warnSpawns;
      else if (oversized) pill.textContent = c.warnOversizedAi(data.width, data.height);
      else if (holed) { pill.textContent = c.warnHolesAi; pill.title = c.warnHolesAiTip; }
      else if (analysis.warnings.includes('single_spawn')) { pill.textContent = c.warnSingleSpawn; pill.title = ''; }
      else if (analysis.warnings.includes('disconnected_tiles')) { pill.textContent = `${c.warnDisconnected} · ${analysis.reachableCount}/${analysis.solidCount}`; pill.title = ''; }
      else { pill.textContent = c.okLabel(analysis.solidCount, analysis.spawnCount); pill.title = ''; }
    }
    this.syncZoomPill();

    for (const sw of this.root.querySelectorAll('[data-kme-swatch]')) {
      sw.classList.toggle('is-active', sw.dataset.kmeSwatch.toLowerCase() === this.paintColour.toLowerCase());
    }
    const colorInput = this.root.querySelector('[data-kme-custom-color]');
    if (colorInput && colorInput.value.toLowerCase() !== this.paintColour.toLowerCase()) {
      colorInput.value = this.paintColour;
    }
  }

  bind() {
    this._onClick = (event) => {
      const toolBtn = event.target.closest?.('[data-kme-tool]');
      if (toolBtn) {
        this.tool = toolBtn.dataset.kmeTool;
        if (this.tool !== 'spawn') {
          this.selectedSpawnKey = null;
          this.hoverRemoveBtn = false;
        }
        this.syncControls(); this.scheduleFrame(); return;
      }
      const roleBtn = event.target.closest?.('[data-kme-role]');
      if (roleBtn) {
        // Placement brush selector: NEVER mutates already-placed tanks; clears selection so you're ready to place.
        this.spawnRole = roleBtn.dataset.kmeRole;
        this.selectedSpawnKey = null;
        this.hoverRemoveBtn = false;
        this.syncControls(); this.scheduleFrame();
        return;
      }
      const editRoleBtn = event.target.closest?.('[data-kme-edit-role]');
      if (editRoleBtn) {
        const nextRole = editRoleBtn.dataset.kmeEditRole;
        const sel = this.selectedSpawnKey ? this.model.spawns.get(this.selectedSpawnKey) : null;
        if (sel && sel.role !== nextRole) {
          this.pushUndo();
          sel.role = nextRole;
          const [sx, sy] = pk(this.selectedSpawnKey);
          this.spawnTankFx(sx, sy, nextRole, 'select');
          if (this.mirror) {
            const mx = Math.round(2 * this.activeMirrorAxis() - 1 - sx);
            const mSp = mx !== sx ? this.model.spawns.get(tk(mx, sy)) : null;
            if (mSp) {
              mSp.role = nextRole === 'red' ? 'black' : nextRole === 'black' ? 'red' : 'auto';
              this.spawnTankFx(mx, sy, mSp.role, 'select');
            }
          }
          this.commitMutation();
        } else {
          this.syncControls(); this.scheduleFrame();
        }
        return;
      }
      const spPreset = event.target.closest?.('[data-kme-spread-preset]');
      if (spPreset) {
        const sel = this.selectedSpawnKey ? this.model.spawns.get(this.selectedSpawnKey) : null;
        if (sel) {
          this.pushUndo();
          sel.angleSpread = Number(spPreset.dataset.kmeSpreadPreset);
          this.commitMutation();
        }
        return;
      }
      const sw = event.target.closest?.('[data-kme-swatch]');
      if (sw) { this.paintColour = sw.dataset.kmeSwatch; this.paintColourChosen = true; this.syncControls(); return; }
      const presetBtn = event.target.closest?.('[data-kme-preset]');
      if (presetBtn) {
        const p = MAP_COLOR_PRESETS.find((x) => x.id === presetBtn.dataset.kmePreset);
        if (p) {
          this.pushUndo();
          const prevF = this.model.defaultFloor;
          this.model.useThemeColors = false;
          this.model.defaultFloor = p.ground;
          this.model.defaultWall = p.wall;
          this.paintColour = p.ground;
          this.paintColourChosen = true;
          this.model.floorColors.clear();
          this.model.wallColors.clear();
          this.triggerFloodPaintWave(prevF, p.ground, p.wall);
          this.commitMutation();
        }
        return;
      }
      if (event.target.closest?.('[data-kme-zoom-pill]')) {
        this.resetCamera();
        return;
      }
      const act = event.target.closest?.('[data-kme-act]')?.dataset.kmeAct;
      if (!act) return;
      if (act === 'mirror') {
        this.mirror = !this.mirror;
        if (this.mirror) {
          this.mirrorAnim = { t: 0, dur: 0.62, dir: 1 };
        } else {
          this.mirrorAnim = null;
          if (this.hideMirrorHalf) {
            this.hideMirrorHalf = false;
            this.hideHalfAnim = { t: 0, dur: 0.40, dir: -1, spawnedCols: new Set() };
          }
        }
        this.syncControls();
        this.scheduleFrame();
      } else if (act === 'hide-half') {
        this.hideMirrorHalf = !this.hideMirrorHalf;
        this.hideHalfAnim = { t: 0, dur: this.hideMirrorHalf ? 0.56 : 0.40, dir: this.hideMirrorHalf ? 1 : -1, spawnedCols: new Set() };
        this.hover = null;
        this.syncControls();
        this.scheduleFrame();
      } else if (act === 'remove-spawn' && this.selectedSpawnKey) {
        const [sx, sy] = pk(this.selectedSpawnKey);
        this.hoverRemoveBtn = false;
        this.removeSpawnAt(sx, sy);
      } else if (act === 'undo' && this.undoStack.length) {
        this.redoStack.push(this.model.clone());
        this.model = this.undoStack.pop();
        this.commitMutation();
      } else if (act === 'redo' && this.redoStack.length) {
        this.undoStack.push(this.model.clone());
        this.model = this.redoStack.pop();
        this.commitMutation();
      } else if (act === 'complete-rect') {
        if (this.model.tiles.size < 2) return;
        const snapshot = this.model.clone();
        const { addedTiles } = this.model.completeToRectangle();
        if (!addedTiles.length) return;
        this.undoStack.push(snapshot);
        if (this.undoStack.length > 60) this.undoStack.shift();
        this.redoStack.length = 0;
        const theme = this.getThemeColors();
        const floorDef = this.model.useThemeColors ? theme.ground : (this.model.defaultFloor ?? theme.ground);
        addedTiles.forEach(([tx, ty], i) => {
          this.triggerPop(`t:${tx},${ty}`, 'tile');
          if (i < 16) this.spawnBuildTileFX(tx, ty, floorDef);
        });
        this.sfx.slamTile();
        this.commitMutation();
      } else if (act === 'clear') {
        this.pushUndo();
        this.model.hWalls.clear();
        this.model.vWalls.clear();
        this.model.wallColors.clear();
        this.commitMutation();
      } else if (act === 'reset') {
        this.pushUndo();
        this.model = this.initialSnapshot.clone();
        this.selectedSpawnKey = null;
        this.view.ready = false;
        this.commitMutation();
      } else if (act === 'fill-floor') {
        this.pushUndo();
        const prevF = this.model.defaultFloor;
        this.model.useThemeColors = false;
        this.model.defaultFloor = this.paintColour;
        this.model.floorColors.clear();
        this.triggerFloodPaintWave(prevF, this.paintColour, null);
        this.commitMutation();
      } else if (act === 'fill-wall') {
        this.pushUndo();
        const prevW = this.model.defaultWall;
        this.model.useThemeColors = false;
        this.model.defaultWall = this.paintColour;
        this.model.wallColors.clear();
        const b = this.model.getTileBounds();
        if (b) {
          for (let gx = b.minX; gx <= b.maxX + 1; gx++) {
            for (let gy = b.minY - 1; gy <= b.maxY + 1; gy++) {
              if (this.model.hasHWall(gx, gy)) this.triggerPaintReveal(`h:${gx},${gy}`, prevW, this.paintColour, 0, 0, { delay: Math.min(0.2, (gx - b.minX) * 0.018), dur: 0.34 });
              if (this.model.hasVWall(gx, gy)) this.triggerPaintReveal(`v:${gx},${gy}`, prevW, this.paintColour, 0, 0, { delay: Math.min(0.2, (gx - b.minX) * 0.018), dur: 0.34 });
            }
          }
        }
        this.commitMutation();
      }
    };
    this.root.addEventListener('click', this._onClick);

    this.root.querySelector('[data-kme-custom-color]')?.addEventListener('input', (e) => {
      const clean = sanitizeColour(e.target.value);
      if (clean) { this.paintColour = clean; this.paintColourChosen = true; this.syncControls(); }
    });

    let sliderUndoArmed = false;
    const applyAngleField = (field, rawVal, { allowAutoSpread = true } = {}) => {
      const sel = this.selectedSpawnKey ? this.model.spawns.get(this.selectedSpawnKey) : null;
      if (!sel || !Number.isFinite(rawVal)) return;
      if (!sliderUndoArmed) {
        this.pushUndo();
        sliderUndoArmed = true;
      }
      if (field === 'base') {
        sel.baseAngle = clampDeg(rawVal);
        if (allowAutoSpread && (sel.angleSpread ?? 360) >= 360) sel.angleSpread = 90;
      } else {
        sel.angleSpread = Math.max(0, Math.min(360, Math.round(rawVal)));
      }
      if (this.mirror && this.selectedSpawnKey) {
        const [sx, sy] = pk(this.selectedSpawnKey);
        const mx = Math.round(2 * this.activeMirrorAxis() - 1 - sx);
        const mSp = mx !== sx ? this.model.spawns.get(tk(mx, sy)) : null;
        if (mSp) {
          mSp.baseAngle = clampDeg(360 - sel.baseAngle);
          mSp.angleSpread = sel.angleSpread;
        }
      }
      this.commitMutation({ skipReachable: true });
    };
    const onAngleSlider = (field) => (e) => applyAngleField(field, Number(e.target.value));
    const onAngleNumInput = (field) => (e) => {
      const str = String(e.target.value ?? '').trim();
      if (str === '' || str === '-') return;
      const num = Number(str);
      if (Number.isFinite(num)) applyAngleField(field, num);
    };
    const onAngleNumCommit = (field) => (e) => {
      sliderUndoArmed = false;
      const sel = this.selectedSpawnKey ? this.model.spawns.get(this.selectedSpawnKey) : null;
      if (!sel) return;
      const num = Number(e.target.value);
      if (Number.isFinite(num)) applyAngleField(field, num);
      sliderUndoArmed = false;
      this.syncControls();
    };
    const clearSliderUndo = () => { sliderUndoArmed = false; };
    const baseSlider = this.root.querySelector('[data-kme-base]');
    const spreadSlider = this.root.querySelector('[data-kme-spread]');
    const baseNum = this.root.querySelector('[data-kme-base-num]');
    const spreadNum = this.root.querySelector('[data-kme-spread-num]');
    const remSpawnBtn = this.root.querySelector('[data-kme-act="remove-spawn"]');
    baseSlider?.addEventListener('input', onAngleSlider('base'));
    spreadSlider?.addEventListener('input', onAngleSlider('spread'));
    baseSlider?.addEventListener('change', clearSliderUndo);
    spreadSlider?.addEventListener('change', clearSliderUndo);
    baseNum?.addEventListener('input', onAngleNumInput('base'));
    spreadNum?.addEventListener('input', onAngleNumInput('spread'));
    baseNum?.addEventListener('change', onAngleNumCommit('base'));
    spreadNum?.addEventListener('change', onAngleNumCommit('spread'));
    baseNum?.addEventListener('blur', onAngleNumCommit('base'));
    spreadNum?.addEventListener('blur', onAngleNumCommit('spread'));
    remSpawnBtn?.addEventListener('pointerenter', () => {
      if (this.selectedSpawnKey) { this.hoverRemoveBtn = true; this.scheduleFrame(); }
    });
    remSpawnBtn?.addEventListener('pointerleave', () => {
      if (this.hoverRemoveBtn) { this.hoverRemoveBtn = false; this.scheduleFrame(); }
    });

    this.canvas.addEventListener('pointermove', (e) => this.handlePointerMove(e));
    this.canvas.addEventListener('pointerdown', (e) => this.handlePointerDown(e));
    this.canvas.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    this.canvas.addEventListener('auxclick', (e) => { if (e.button === 1) e.preventDefault(); });
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    this.canvas.addEventListener('dblclick', (e) => {
      const hit = this.hitTest(e.clientX, e.clientY);
      if (!hit || !this.model.hasTile(hit.gx, hit.gy)) this.resetCamera();
    });
    this._onWheel = (e) => {
      e.preventDefault();
      const rect = this.canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const target = this.computeTargetView();
      if (!target) return;
      const factor = Math.exp(-e.deltaY * 0.0012);
      const nextZoom = Math.max(0.65, Math.min(2.6, this.targetZoom * factor));
      if (Math.abs(nextZoom - this.targetZoom) < 0.001) return;
      const { cxWorld, cyWorld } = target;
      const curS = target.fitS * this.targetZoom;
      const curOx = target.cssW / 2 - cxWorld * curS + this.targetPanX;
      const curOy = target.availH / 2 - cyWorld * curS + this.targetPanY;
      const wx = (px - curOx) / curS;
      const wy = (py - curOy) / curS;
      const nextS = target.fitS * nextZoom;
      this.targetZoom = nextZoom;
      if (nextZoom <= 1.001) {
        this.targetPanX = 0;
        this.targetPanY = 0;
      } else {
        this.targetPanX = (px - wx * nextS) - (target.cssW / 2 - cxWorld * nextS);
        this.targetPanY = (py - wy * nextS) - (target.availH / 2 - cyWorld * nextS);
        this.clampTargetPan(target.cssW, target.availH, nextZoom);
      }
      this.syncZoomPill();
      this.scheduleFrame();
    };
    this.canvas.addEventListener('wheel', this._onWheel, { passive: false });
    this._onKeyDown = (e) => {
      if (!this.isVisible()) return;
      const ae = document.activeElement;
      if (ae && (ae.matches?.('input, textarea, select') || ae.isContentEditable)) return;
      const openDlg = document.querySelector('dialog[open]');
      if (openDlg && !openDlg.contains(this.root)) return;
      if (e.code === 'Space' && this.canvas.matches(':hover')) {
        e.preventDefault();
        if (!e.repeat) {
          this.spacePanning = true;
          this.canvas.style.cursor = 'grab';
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === 'z' && !e.shiftKey && this.undoStack.length) {
          e.preventDefault();
          this.redoStack.push(this.model.clone());
          this.model = this.undoStack.pop();
          this.commitMutation();
          return;
        }
        if ((k === 'y' || (k === 'z' && e.shiftKey)) && this.redoStack.length) {
          e.preventDefault();
          this.undoStack.push(this.model.clone());
          this.model = this.redoStack.pop();
          this.commitMutation();
          return;
        }
      }
      if (e.key === 'Escape' && this.tool === 'spawn' && this.selectedSpawnKey) {
        e.preventDefault();
        e.stopPropagation();
        this.selectedSpawnKey = null;
        this.hoverRemoveBtn = false;
        this.syncControls();
        this.scheduleFrame();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const k = e.key.toLowerCase();
      if (k === '1' || k === '2' || k === '3') {
        this.tool = k === '1' ? 'build' : k === '2' ? 'spawn' : 'paint';
        if (this.tool !== 'spawn') {
          this.selectedSpawnKey = null;
          this.hoverRemoveBtn = false;
        }
        this.syncControls(); this.scheduleFrame(); return;
      }
      if (k === 'm') {
        this.root.querySelector('[data-kme-act="mirror"]')?.click();
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && this.tool === 'spawn' && this.selectedSpawnKey) {
        e.preventDefault();
        this.root.querySelector('[data-kme-act="remove-spawn"]')?.click();
      }
    };
    this._onKeyUp = (e) => {
      if (e.code === 'Space') {
        this.spacePanning = false;
        this.canvas.style.cursor = this.tool === 'paint' ? 'none' : 'pointer';
      }
    };
    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    const endDrag = (ev) => {
      if (this.dragState) {
        const prev = this.dragState;
        this.dragState = null;
        this.mirrorAxisX = null;
        this.dragVisited.clear();
        if (prev.kind === 'right-pending') {
          if (ev?.type !== 'pointercancel' && !prev.cancelled) {
            if (prev.hitTankKey && this.model.spawns.has(prev.hitTankKey)) {
              const [gx, gy] = pk(prev.hitTankKey);
              this.removeSpawnAt(gx, gy);
            } else if (this.selectedSpawnKey) {
              this.selectedSpawnKey = null;
              this.hoverRemoveBtn = false;
              this.syncControls();
            }
          }
          this.canvas.style.cursor = 'pointer';
          this.scheduleFrame();
          return;
        }
        if (prev.kind === 'backdrop-pan') {
          if (ev?.type !== 'pointercancel' && this.tool === 'spawn' && this.selectedSpawnKey) {
            this.selectedSpawnKey = null;
            this.hoverRemoveBtn = false;
            this.syncControls();
          }
          this.canvas.style.cursor = this.tool === 'paint' ? 'none' : 'grab';
          this.scheduleFrame();
          return;
        }
        if (prev.kind === 'move-spawn') {
          if (ev?.type !== 'pointercancel') {
            if (prev.moved) {
              if (prev.validDrop && this.model.spawns.has(prev.originKey)) {
                this.moveSpawnTo(prev.originKey, prev.targetGx, prev.targetGy);
              }
            } else if (this.model.spawns.has(prev.originKey)) {
              if (prev.wasSelected) {
                this.selectedSpawnKey = null;
                this.hoverRemoveBtn = false;
              } else {
                const sp = this.model.spawns.get(prev.originKey);
                this.selectedSpawnKey = prev.originKey;
                this.spawnTankFx(prev.gx, prev.gy, sp.role, 'select');
                this.sfx.spawnHologram(true);
              }
              this.syncControls();
            }
          }
          this.canvas.style.cursor = 'pointer';
          this.scheduleFrame();
          return;
        }
        if (prev.kind === 'rotate' || prev.kind === 'rotate-start' || prev.kind === 'rotate-end') {
          this.commitMutation();
        }
        this.canvas.style.cursor = this.tool === 'paint' ? 'none' : 'pointer';
        this.scheduleFrame();
      }
    };
    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);
    this.canvas.addEventListener('pointerleave', () => {
      this.hover = null;
      if (!this.dragState) this.scheduleFrame();
    });

    if (typeof ResizeObserver === 'function') {
      this._ro = new ResizeObserver(() => {
        if (!this._resizeRaf) {
          this._resizeRaf = requestAnimationFrame(() => {
            this._resizeRaf = 0;
            this.scheduleFrame();
          });
        }
      });
      this._ro.observe(this.canvas.parentElement);
    }
  }

  destroy() {
    if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
    if (this._resizeRaf) { cancelAnimationFrame(this._resizeRaf); this._resizeRaf = 0; }
    this._ro?.disconnect();
    if (this._onClick) this.root.removeEventListener('click', this._onClick);
    if (this._onWheel && this.canvas) this.canvas.removeEventListener('wheel', this._onWheel);
    if (this._onKeyDown) window.removeEventListener('keydown', this._onKeyDown);
    if (this._onKeyUp) window.removeEventListener('keyup', this._onKeyUp);
  }

  triggerFloodPaintWave(fromFloor, toFloor, toWall) {
    const b = this.model.getTileBounds();
    if (!b) return;
    const prevW = this.model.defaultWall;
    for (const key of this.model.tiles) {
      const [tx, ty] = pk(key);
      const dist = tx - b.minX + (ty - b.minY) * 0.45;
      const [px, py] = this.cellToPx(tx + 0.5, ty + 0.5);
      this.triggerPaintReveal(`f:${tx},${ty}`, fromFloor, toFloor, px, py, { delay: Math.min(0.24, dist * 0.025), dur: 0.36 });
    }
    if (toWall) {
      for (let gx = b.minX; gx <= b.maxX + 1; gx++) {
        for (let gy = b.minY - 1; gy <= b.maxY + 1; gy++) {
          const d = Math.min(0.22, (gx - b.minX) * 0.02);
          if (this.model.hasHWall(gx, gy)) this.triggerPaintReveal(`h:${gx},${gy}`, prevW, toWall, 0, 0, { delay: d, dur: 0.32 });
          if (this.model.hasVWall(gx, gy)) this.triggerPaintReveal(`v:${gx},${gy}`, prevW, toWall, 0, 0, { delay: d, dur: 0.32 });
        }
      }
    }
  }

  spawnHandlesPx(gx, gy, sp) {
    const { ox, oy, s } = this.view;
    const cx = ox + (gx + 0.5) * s;
    const cy = oy + (gy + 0.5) * s;
    // Keep handles strictly within the tile boundary so they never steal clicks on neighboring tiles.
    const r = Math.max(12, Math.min(26, s * 0.42));
    const base = clampDeg(sp.baseAngle ?? 0);
    const spread = Math.max(0, Math.min(360, sp.angleSpread ?? 360));
    const half = spread / 2;
    const toPt = (deg, radScale = 1) => {
      const rad = (deg - 90) * C.DEG;
      return { x: cx + Math.cos(rad) * r * radScale, y: cy + Math.sin(rad) * r * radScale };
    };
    const isFull = spread >= 360;
    const startDeg = isFull ? base - 8 : base - half;
    const endDeg = isFull ? base + 8 : base + half;
    return {
      cx, cy, r, base, spread,
      center: toPt(base, 1.0),
      start: toPt(startDeg, 1.0),
      end: toPt(endDeg, 1.0),
    };
  }

  /** Hit-test respecting dual arc handles, outward drag growth, & hidden mirror half. */
  hitTest(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const { ox, oy, s } = this.view;

    // Ignore clicks inside the hidden mirrored right half curtain
    if (this.mirror && this.hideMirrorHalf) {
      const axisPx = ox + this.activeMirrorAxis() * s;
      if (px > axisPx + 4) return null;
    }

    // Check dual angle-range handles + center heading diamond on selected spawn FIRST
    if (this.tool === 'spawn' && this.selectedSpawnKey && !this.dragState) {
      const sp = this.model.spawns.get(this.selectedSpawnKey);
      if (sp) {
        const [sx, sy] = pk(this.selectedSpawnKey);
        const h = this.spawnHandlesPx(sx, sy, sp);
        const hitR = Math.max(6, Math.min(10, s * 0.22));
        if (Math.hypot(px - h.start.x, py - h.start.y) <= hitR) {
          return { px, py, gx: sx, gy: sy, handle: 'start', edge: null };
        }
        if (Math.hypot(px - h.end.x, py - h.end.y) <= hitR) {
          return { px, py, gx: sx, gy: sy, handle: 'end', edge: null };
        }
        if (Math.hypot(px - h.center.x, py - h.center.y) <= hitR) {
          return { px, py, gx: sx, gy: sy, handle: 'center', edge: null };
        }
      }
    }

    const sb = this.model.getShownBounds();
    const gx = Math.floor((px - ox) / s);
    const gy = Math.floor((py - oy) / s);
    const dragGrow = this.dragState?.kind === 'tile' && this.dragState.value === 1;
    if (!dragGrow && (gx < sb.minX || gx > sb.maxX || gy < sb.minY || gy > sb.maxY)) return null;
    if (dragGrow && (gx < sb.minX - 2 || gx > sb.maxX + 2 || gy < sb.minY - 2 || gy > sb.maxY + 2)) return null;

    const fx = (px - ox) / s - gx;
    const fy = (py - oy) / s - gy;
    const threshold = this.tool === 'paint' ? 0.19 : 0.24;
    let edge = null;
    if (this.tool === 'build' || this.tool === 'paint') {
      const valid = this.tool === 'paint'
        ? (ori, ex, ey) => this.model.canPaintEdge(ori, ex, ey)
        : (ori, ex, ey) => this.model.canEditEdge(ori, ex, ey);
      const dists = [];
      if (fx < threshold && valid('v', gx, gy)) dists.push({ ori: 'v', ex: gx, ey: gy, d: fx });
      if (fx > 1 - threshold && valid('v', gx + 1, gy)) dists.push({ ori: 'v', ex: gx + 1, ey: gy, d: 1 - fx });
      if (fy < threshold && valid('h', gx, gy - 1)) dists.push({ ori: 'h', ex: gx, ey: gy - 1, d: fy });
      if (fy > 1 - threshold && valid('h', gx, gy)) dists.push({ ori: 'h', ex: gx, ey: gy, d: 1 - fy });
      dists.sort((a, b) => a.d - b.d);
      if (dists.length) edge = dists[0];
    }
    return { px, py, gx, gy, edge, handle: null };
  }

  /** Compute unique mirrored pairs for tiles, edges, and spawns (never duplicates center axis!). */
  mirrorTileCoords(gx, gy) {
    if (!this.mirror) return [[gx, gy]];
    const mx = Math.round(2 * this.activeMirrorAxis() - 1 - gx);
    return mx === gx ? [[gx, gy]] : [[gx, gy], [mx, gy]];
  }

  mirrorEdgeCoords(ori, ex, ey) {
    if (!this.mirror) return [[ori, ex, ey]];
    const axis = this.activeMirrorAxis();
    const mx = ori === 'h'
      ? Math.round(2 * axis - 1 - ex)
      : Math.round(2 * axis - ex);
    return mx === ex ? [[ori, ex, ey]] : [[ori, ex, ey], [ori, mx, ey]];
  }

  applyHit(hit, dragMode) {
    if (!hit) return false;
    const theme = this.getThemeColors();
    const wallDef = this.model.useThemeColors ? theme.wall : (this.model.defaultWall ?? theme.wall);
    const floorDef = this.model.useThemeColors ? theme.ground : (this.model.defaultFloor ?? theme.ground);

    if (this.tool === 'build') {
      if (dragMode.kind === 'wall' && hit.edge) {
        let changed = false;
        const targets = this.mirrorEdgeCoords(hit.edge.ori, hit.edge.ex, hit.edge.ey);
        for (const [ori, ex, ey] of targets) {
          const vKey = `w:${ori}:${ex}:${ey}`;
          if (this.dragVisited.has(vKey)) continue;
          if (!this.model.canEditEdge(ori, ex, ey)) continue;
          const prevColor = this.model.wallColors.get(`${ori}:${ex}:${ey}`) ?? wallDef;
          if (!this.model.setEdge(ori, ex, ey, dragMode.value)) continue;
          this.dragVisited.add(vKey);
          changed = true;
          const [x1, y1, x2, y2] = this.edgeCoordsPx(ori, ex, ey);
          if (dragMode.value) {
            if (this.paintColourChosen) {
              this.model.useThemeColors = false;
              this.model.wallColors.set(`${ori}:${ex}:${ey}`, this.paintColour);
            }
            this.triggerPop(`w:${ori}:${ex}:${ey}`, 'wall');
            this.spawnWallDustWorld(ori, ex, ey, this.paintColourChosen ? this.paintColour : wallDef, { delay: 0.075 });
            this.sfx.slamWall();
          } else {
            this.spawnWallShatterWorld(ori, ex, ey, prevColor);
            this.sfx.smash(0.78);
          }
        }
        return changed;
      }
      if (dragMode.kind === 'tile') {
        const targets = this.mirrorTileCoords(hit.gx, hit.gy);
        const primaryKey = `t:${hit.gx},${hit.gy}`;
        if (this.dragVisited.has(primaryKey)) return false;
        if (dragMode.value === 1) {
          const toAdd = targets.filter(([tx, ty]) => !this.model.hasTile(tx, ty) && !this.dragVisited.has(`t:${tx},${ty}`));
          if (!toAdd.length) return false;
          if (!this.model.canAddTiles(toAdd)) return false;
          for (const [tx, ty] of toAdd) {
            this.model.tiles.add(tk(tx, ty));
            if (this.paintColourChosen) {
              this.model.useThemeColors = false;
              this.model.floorColors.set(tk(tx, ty), this.paintColour);
            }
            this.dragVisited.add(`t:${tx},${ty}`);
            this.triggerPop(`t:${tx},${ty}`, 'tile');
            this.spawnBuildTileFX(tx, ty, this.paintColourChosen ? this.paintColour : floorDef);
          }
          this.sfx.slamTile();
          return true;
        }
        // Remove tile(s) cleanly (keep at least 1 tile) AND shatter any walls destroyed alongside them!
        const toDel = targets.filter(([tx, ty]) => this.model.hasTile(tx, ty) && !this.dragVisited.has(`t:${tx},${ty}`));
        if (!toDel.length || this.model.tiles.size - toDel.length < 1) return false;
        const delSet = new Set(toDel.map(([tx, ty]) => tk(tx, ty)));
        const candidateEdges = new Map();
        const addEdge = (ori, ex, ey) => {
          const ek = `${ori}:${ex}:${ey}`;
          if (candidateEdges.has(ek)) return;
          const had = ori === 'h' ? this.model.hasHWall(ex, ey) : this.model.hasVWall(ex, ey);
          if (had) candidateEdges.set(ek, [ori, ex, ey, this.model.wallColors.get(ek) ?? wallDef]);
        };
        for (const [tx, ty] of toDel) {
          // 4 perimeter/adjacent edges of this tile
          addEdge('h', tx, ty - 1);
          addEdge('h', tx, ty);
          addEdge('v', tx, ty);
          addEdge('v', tx + 1, ty);
          const prevCol = this.model.floorColors.get(tk(tx, ty)) ?? floorDef;
          this.model.tiles.delete(tk(tx, ty));
          this.dragVisited.add(`t:${tx},${ty}`);
          this.tileDeleteFx.push({ gx: tx, gy: ty, color: prevCol, t: 0, dur: 0.28 });
          this.spawnTileCrumble(tx, ty, prevCol);
        }
        for (const [, [ori, ex, ey, col]] of candidateEdges) {
          const stillHas = ori === 'h' ? this.model.hasHWall(ex, ey) : this.model.hasVWall(ex, ey);
          // Only shatter edges that truly disappeared (walls retained as a surviving neighbor's outer boundary stay intact).
          if (!stillHas) {
            this.spawnWallShatterWorld(ori, ex, ey, col, { shakeStrength: 0 });
          }
        }
        this.sfx.smash(1.0);
        this.model.prune();
        return true;
      }
      return false;
    }

    if (this.tool === 'paint') {
      const now = performance.now();
      if (now - this.lastSprayEmit > 26) {
        this.lastSprayEmit = now;
        const [wx, wy] = this.pxToWorld(hit.px, hit.py);
        this.emitSprayBurstWorld(wx, wy, this.paintColour, 7);
        this.sfx.spray();
      }
      // Stroke target is locked strictly on pointerdown (wall OR floor).
      if (dragMode.kind === 'paint-wall' && hit.edge) {
        let changed = false;
        for (const [ori, ex, ey] of this.mirrorEdgeCoords(hit.edge.ori, hit.edge.ex, hit.edge.ey)) {
          if (!this.model.canPaintEdge(ori, ex, ey)) continue;
          const k = `${ori}:${ex}:${ey}`;
          const prev = this.model.wallColors.get(k) ?? wallDef;
          if (prev.toLowerCase() === this.paintColour.toLowerCase()) continue;
          this.model.useThemeColors = false;
          this.model.wallColors.set(k, this.paintColour);
          const [wx1, wy1, wx2, wy2] = this._edgeWorldCoords(ori, ex, ey);
          const [px1, py1, px2, py2] = this.edgeCoordsPx(ori, ex, ey);
          this.triggerPaintReveal(`${ori}:${ex},${ey}`, prev, this.paintColour, (px1 + px2) / 2, (py1 + py2) / 2, { dur: 0.42 });
          this.emitSprayBurstWorld((wx1 + wx2) / 2, (wy1 + wy2) / 2, this.paintColour, 12);
          changed = true;
        }
        if (changed) this.sfx.spray();
        return changed;
      }
      if (dragMode.kind === 'paint-floor' && this.model.hasTile(hit.gx, hit.gy)) {
        let changed = false;
        for (const [tx, ty] of this.mirrorTileCoords(hit.gx, hit.gy)) {
          if (!this.model.hasTile(tx, ty)) continue;
          const k = tk(tx, ty);
          const prev = this.model.floorColors.get(k) ?? floorDef;
          if (prev.toLowerCase() === this.paintColour.toLowerCase()) continue;
          this.model.useThemeColors = false;
          this.model.floorColors.set(k, this.paintColour);
          const [cx, cy] = this.cellToPx(tx + 0.5, ty + 0.5);
          this.triggerPaintReveal(`f:${tx},${ty}`, prev, this.paintColour, cx, cy, { dur: 0.48 });
          this.emitSprayBurstWorld(tx + 0.5, ty + 0.5, this.paintColour, 14);
          changed = true;
        }
        if (changed) this.sfx.spray();
        return changed;
      }
    }
    return false;
  }

  /** Remove tank at `(gx, gy)` (and mirror partner if Mirror is active) with grey-hatch disappear animation. */
  removeSpawnAt(gx, gy) {
    const key = tk(gx, gy);
    if (!this.model.spawns.has(key)) return false;
    this.pushUndo();
    for (const [tx, ty] of this.mirrorTileCoords(gx, gy)) {
      const tKey = tk(tx, ty);
      const sp = this.model.spawns.get(tKey);
      if (!sp) continue;
      this.spawnTankFx(tx, ty, sp.role, 'disappear', { angle: this.spawnVisualAngle(tKey, sp) });
      this.model.spawns.delete(tKey);
      if (this.selectedSpawnKey === tKey) this.selectedSpawnKey = null;
    }
    this.sfx.spawnHologram(false);
    this.commitMutation({ skipReachable: true });
    return true;
  }

  handlePointerDown(e) {
    // Never bind right-button drag to panning (avoids conflict with Edge/Chrome mouse gestures).
    // In Tank tool: pure right-click (<6px) deletes a tank or deselects; dragging away cancels cleanly.
    if (e.button === 2) {
      if (this.tool !== 'spawn') return;
      e.preventDefault();
      this.canvas.setPointerCapture?.(e.pointerId);
      const hit = this.hitTest(e.clientX, e.clientY);
      this.hover = hit;
      const hitKey = hit && !hit.handle && this.model.hasTile(hit.gx, hit.gy) && this.model.spawns.has(tk(hit.gx, hit.gy))
        ? tk(hit.gx, hit.gy) : null;
      this.dragState = {
        kind: 'right-pending',
        startX: e.clientX,
        startY: e.clientY,
        hitTankKey: hitKey,
        cancelled: false,
      };
      this.scheduleFrame();
      return;
    }
    // Middle-button drag or Space+left drag pans the viewport from anywhere (browser-gesture safe!).
    if (e.button === 1 || (e.button === 0 && this.spacePanning)) {
      e.preventDefault();
      this.canvas.setPointerCapture?.(e.pointerId);
      this.dragState = { kind: 'pan', startX: e.clientX, startY: e.clientY, startPanX: this.panX, startPanY: this.panY };
      this.canvas.style.cursor = 'grabbing';
      return;
    }
    if (e.button !== 0) return;
    this.mirrorAxisX = this.activeMirrorAxis();
    this.dragVisited.clear();
    const hit = this.hitTest(e.clientX, e.clientY);
    const startBackdropPan = () => {
      this.canvas.setPointerCapture?.(e.pointerId);
      this.dragState = {
        kind: 'backdrop-pan',
        startX: e.clientX,
        startY: e.clientY,
        startPanX: this.panX,
        startPanY: this.panY,
      };
      this.mirrorAxisX = null;
    };
    if (!hit) {
      startBackdropPan();
      return;
    }
    this.canvas.setPointerCapture?.(e.pointerId);
    if (hit.handle && this.selectedSpawnKey) {
      const sp = this.model.spawns.get(this.selectedSpawnKey);
      const [sx, sy] = pk(this.selectedSpawnKey);
      const cx = this.view.ox + (sx + 0.5) * this.view.s;
      const cy = this.view.oy + (sy + 0.5) * this.view.s;
      const mouseDeg = clampDeg(Math.atan2(hit.py - cy, hit.px - cx) / C.DEG + 90);
      const curBase = clampDeg(sp?.baseAngle ?? 0);
      const curSpread = Math.max(0, Math.min(360, sp?.angleSpread ?? 360));
      this.pushUndo();
      this.dragState = {
        kind: hit.handle === 'start' ? 'rotate-start' : hit.handle === 'end' ? 'rotate-end' : 'rotate',
        fixedAngle: hit.handle === 'start'
          ? clampDeg(curBase + (curSpread >= 360 ? 0 : curSpread / 2))
          : clampDeg(curBase - (curSpread >= 360 ? 0 : curSpread / 2)),
        span: curSpread >= 360 ? 90 : curSpread,
        prevMouseDeg: mouseDeg,
      };
      this.canvas.style.cursor = 'grabbing';
      return;
    }
    if (this.tool === 'spawn') {
      if (!this.model.hasTile(hit.gx, hit.gy)) {
        startBackdropPan();
        return;
      }
      const key = tk(hit.gx, hit.gy);
      if (this.model.spawns.has(key)) {
        // Left-click selects/deselects tank; left-drag (>=6px) moves it smoothly to another floor tile!
        this.dragState = {
          kind: 'move-spawn',
          originKey: key,
          wasSelected: key === this.selectedSpawnKey,
          gx: hit.gx,
          gy: hit.gy,
          startClientX: e.clientX,
          startClientY: e.clientY,
          curPx: hit.px,
          curPy: hit.py,
          targetGx: hit.gx,
          targetGy: hit.gy,
          validDrop: false,
          moved: false,
        };
        return;
      }
      // Left-click empty floor tile: teleport if a tank is selected, otherwise place a new tank!
      if (this.selectedSpawnKey && this.model.spawns.has(this.selectedSpawnKey)) {
        this.moveSpawnTo(this.selectedSpawnKey, hit.gx, hit.gy);
        this.mirrorAxisX = null;
        return;
      }
      this.pushUndo();
      const targets = this.mirrorTileCoords(hit.gx, hit.gy).filter(([tx, ty]) => this.model.hasTile(tx, ty));
      targets.forEach(([tx, ty], i) => {
        const role = i === 0 ? this.spawnRole : (this.spawnRole === 'red' ? 'black' : this.spawnRole === 'black' ? 'red' : 'auto');
        this.model.spawns.set(tk(tx, ty), { role, baseAngle: 0, angleSpread: 360 });
        this.spawnTankFx(tx, ty, role, 'appear');
      });
      this.sfx.spawnHologram(true);
      this.commitMutation();
      this.mirrorAxisX = null;
      return;
    }
    let dragMode = { kind: 'tile', value: 1 };
    if (this.tool === 'build') {
      if (hit.edge) {
        dragMode = { kind: 'wall', value: this.model.isEdgeSet(hit.edge.ori, hit.edge.ex, hit.edge.ey) ? 0 : 1 };
      } else {
        dragMode = { kind: 'tile', value: this.model.hasTile(hit.gx, hit.gy) ? 0 : 1 };
      }
    } else if (this.tool === 'paint') {
      if (hit.edge) dragMode = { kind: 'paint-wall' };
      else if (this.model.hasTile(hit.gx, hit.gy)) dragMode = { kind: 'paint-floor' };
      else { startBackdropPan(); return; }
      const [wx, wy] = this.pxToWorld(hit.px, hit.py);
      this.emitSprayBurstWorld(wx, wy, this.paintColour, 12);
      this.sfx.spray();
    } else {
      dragMode = { kind: 'spawn', action: 'toggle' };
    }
    this.pushUndo();
    const changed = this.applyHit(hit, dragMode);
    if (changed) this.commitMutation();
    else this.undoStack.pop();
    this.dragState = this.tool === 'spawn' ? null : dragMode;
    if (!this.dragState) this.mirrorAxisX = null;
  }

  handlePointerMove(e) {
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    if (this.dragState?.kind === 'right-pending') {
      if (!this.dragState.cancelled && Math.hypot(e.clientX - this.dragState.startX, e.clientY - this.dragState.startY) >= 6) {
        this.dragState.cancelled = true;
        this.scheduleFrame();
      }
      return;
    }
    if (this.dragState?.kind === 'backdrop-pan') {
      if (Math.hypot(e.clientX - this.dragState.startX, e.clientY - this.dragState.startY) >= 5) {
        this.dragState = {
          kind: 'pan',
          startX: this.dragState.startX,
          startY: this.dragState.startY,
          startPanX: this.dragState.startPanX,
          startPanY: this.dragState.startPanY,
        };
        this.canvas.style.cursor = 'grabbing';
        this.targetPanX = this.dragState.startPanX + (e.clientX - this.dragState.startX);
        this.targetPanY = this.dragState.startPanY + (e.clientY - this.dragState.startY);
        this.clampTargetPan(this.canvas.clientWidth || 560, Math.max(140, (this.canvas.clientHeight || 368) - this.dockPad), Math.max(1.05, this.targetZoom));
        this.syncZoomPill();
        this.scheduleFrame();
      }
      return;
    }
    if (this.dragState?.kind === 'pan') {
      this.targetPanX = this.dragState.startPanX + (e.clientX - this.dragState.startX);
      this.targetPanY = this.dragState.startPanY + (e.clientY - this.dragState.startY);
      this.clampTargetPan(this.canvas.clientWidth || 560, Math.max(140, (this.canvas.clientHeight || 368) - this.dockPad), Math.max(1.05, this.targetZoom));
      this.syncZoomPill();
      this.scheduleFrame();
      return;
    }
    if ((this.dragState?.kind === 'rotate' || this.dragState?.kind === 'rotate-start' || this.dragState?.kind === 'rotate-end') && this.selectedSpawnKey) {
      const sp = this.model.spawns.get(this.selectedSpawnKey);
      if (sp) {
        const [sx, sy] = pk(this.selectedSpawnKey);
        const cx = this.view.ox + (sx + 0.5) * this.view.s;
        const cy = this.view.oy + (sy + 0.5) * this.view.s;
        const ang = clampDeg(Math.atan2(py - cy, px - cx) / C.DEG + 90);
        if (this.dragState.kind === 'rotate') {
          sp.baseAngle = ang;
          if ((sp.angleSpread ?? 360) >= 360) sp.angleSpread = 90;
        } else {
          // Signed shortest-arc delta prevents 1° ↔ 359° (180° flip) when handles overlap!
          const delta = ((ang - this.dragState.prevMouseDeg + 540) % 360) - 180;
          this.dragState.prevMouseDeg = ang;
          const signedDelta = this.dragState.kind === 'rotate-end' ? delta : -delta;
          const nextSpan = Math.max(0, Math.min(360, this.dragState.span + signedDelta));
          this.dragState.span = nextSpan;
          sp.angleSpread = Math.round(nextSpan);
          sp.baseAngle = this.dragState.kind === 'rotate-end'
            ? clampDeg(this.dragState.fixedAngle + nextSpan / 2)
            : clampDeg(this.dragState.fixedAngle - nextSpan / 2);
        }
        if (this.mirror) {
          const mx = Math.round(2 * this.activeMirrorAxis() - 1 - sx);
          const mSp = mx !== sx ? this.model.spawns.get(tk(mx, sy)) : null;
          if (mSp) { mSp.baseAngle = clampDeg(360 - sp.baseAngle); mSp.angleSpread = sp.angleSpread; }
        }
        this.syncControls(); this.scheduleFrame();
      }
      return;
    }
    if (this.dragState?.kind === 'move-spawn') {
      const drag = this.dragState;
      drag.curPx = px;
      drag.curPy = py;
      if (!drag.moved && Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY) >= 6) {
        drag.moved = true;
        this.selectedSpawnKey = drag.originKey;
        this.canvas.style.cursor = 'grabbing';
        this.syncControls();
      }
      const hit = this.hitTest(e.clientX, e.clientY);
      this.hover = hit;
      if (hit && this.model.hasTile(hit.gx, hit.gy)) {
        const destKey = tk(hit.gx, hit.gy);
        drag.targetGx = hit.gx;
        drag.targetGy = hit.gy;
        drag.validDrop = destKey !== drag.originKey && !this.model.spawns.has(destKey);
      } else {
        drag.validDrop = false;
      }
      this.scheduleFrame();
      return;
    }
    const hit = this.hitTest(e.clientX, e.clientY);
    this.hover = hit;
    const hoverExistingTank = this.tool === 'spawn' && hit && !hit.handle && this.model.spawns.has(tk(hit.gx, hit.gy));
    const isBackdrop = !hit
      || (this.tool === 'spawn' && !hit.handle && !this.model.hasTile(hit.gx, hit.gy))
      || (this.tool === 'paint' && !hit.edge && !this.model.hasTile(hit.gx, hit.gy));
    this.canvas.style.cursor = hit?.handle ? 'grab'
      : hoverExistingTank ? 'grab'
      : this.spacePanning ? 'grab'
      : isBackdrop ? 'grab'
      : this.tool === 'paint' ? 'none'
      : 'pointer';
    if (this.dragState && hit) {
      if (this.applyHit(hit, this.dragState)) {
        this.commitMutation();
        return;
      }
    }
    this.scheduleFrame();
  }

  render(dt = 1 / 60) {
    const target = this.computeTargetView();
    if (!target) return;
    const { cssW, cssH, shownBounds: sb } = target;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (this.canvas.width !== Math.round(cssW * dpr) || this.canvas.height !== Math.round(cssH * dpr)) {
      this.canvas.width = Math.round(cssW * dpr);
      this.canvas.height = Math.round(cssH * dpr);
      this.canvas.style.width = `${cssW}px`;
      this.canvas.style.height = `${cssH}px`;
    }
    if (!this.view.ready) {
      this.view = { s: target.s, ox: target.ox, oy: target.oy, ready: true };
    } else {
      const k = 1 - Math.pow(0.001, dt);
      this.view.s += (target.s - this.view.s) * k;
      this.view.ox += (target.ox - this.view.ox) * k;
      this.view.oy += (target.oy - this.view.oy) * k;
    }
    const s = this.view.s;
    const shakeX = this.shake > 0 ? (Math.random() - 0.5) * this.shake * 2 : 0;
    const shakeY = this.shake > 0 ? (Math.random() - 0.5) * this.shake * 2 : 0;
    const ox = this.view.ox + shakeX;
    const oy = this.view.oy + shakeY;

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const theme = this.getThemeColors();
    const isDark = !!theme.dark;
    const c = copyFor(this.getLang());

    ctx.fillStyle = isDark ? '#15181f' : '#ebe8e0';
    ctx.fillRect(0, 0, cssW, cssH);

    // Subtle drafting dot grid backdrop
    ctx.fillStyle = isDark ? 'rgba(231,229,224,0.06)' : 'rgba(23,24,22,0.06)';
    for (let x = 16; x < cssW; x += 24) {
      for (let y = 16; y < cssH; y += 24) ctx.fillRect(x, y, 1.5, 1.5);
    }

    const floorDef = this.model.useThemeColors ? theme.ground : (this.model.defaultFloor ?? theme.ground);
    const wallDef = this.model.useThemeColors ? theme.wall : (this.model.defaultWall ?? theme.wall);
    const springScale = (key) => {
      const a = this.popAnims.get(key);
      if (!a) return 1;
      const p = Math.min(1, a.t / a.dur);
      const c1 = 1.7, c3 = c1 + 1;
      return Math.max(0.05, 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2));
    };

    const axisX = this.activeMirrorAxis();
    const axisPx = ox + axisX * s;
    const hideClipActive = this.mirror && (this.hideMirrorHalf || this.hideHalfAnim);
    let hideClipX = cssW;
    if (hideClipActive) {
      const b = this.model.getTileBounds() ?? sb;
      const rightEdgePx = ox + (b.maxX + 1.2) * s;
      if (this.hideHalfAnim) {
        const p = Math.min(1, this.hideHalfAnim.t / this.hideHalfAnim.dur);
        const eased = 1 - Math.pow(1 - p, 2.2);
        hideClipX = this.hideHalfAnim.dir === 1
          ? rightEdgePx - (rightEdgePx - axisPx) * eased
          : axisPx + (cssW - axisPx) * eased;
      } else {
        hideClipX = axisPx;
      }
    }
    ctx.save();
    if (hideClipActive) {
      ctx.beginPath();
      ctx.rect(0, 0, Math.max(0, hideClipX), cssH);
      ctx.clip();
    }

    // 1. Floor tiles & auto-expanding empty ring slots
    for (let gx = sb.minX; gx <= sb.maxX; gx++) {
      for (let gy = sb.minY; gy <= sb.maxY; gy++) {
        const x0 = ox + gx * s;
        const y0 = oy + gy * s;
        if (this.model.hasTile(gx, gy)) {
          const tileAnim = this.popAnims.get(`t:${gx},${gy}`);
          let sc = 1;
          let liftY = 0;
          let slamShadow = 0;
          if (tileAnim && tileAnim.kind === 'tile') {
            const p = Math.min(1, tileAnim.t / tileAnim.dur);
            if (p < 0.38) {
              const q = p / 0.38;
              const drop = q * q * q;
              sc = 1.24 - 0.27 * drop;
              liftY = -s * 0.22 * (1 - drop);
              slamShadow = 0.28 * (1 - drop);
            } else {
              const r = (p - 0.38) / 0.62;
              sc = 0.97 + 0.03 * (1 - Math.pow(1 - r, 2.5));
            }
          } else {
            sc = springScale(`t:${gx},${gy}`);
          }
          const rev = this.paintReveals.get(`f:${gx},${gy}`);
          ctx.save();
          ctx.translate(x0 + s / 2, y0 + s / 2);
          if (slamShadow > 0.01) {
            ctx.fillStyle = `rgba(0,0,0,${slamShadow.toFixed(3)})`;
            ctx.fillRect(-s * 0.48, -s * 0.46 + s * 0.08, s * 0.96, s * 0.92);
          }
          ctx.translate(0, liftY);
          ctx.scale(sc, sc);
          const targetFill = this.model.floorColors.get(tk(gx, gy)) ?? floorDef;
          ctx.fillStyle = (rev && rev.t < rev.dur) ? rev.fromColor : targetFill;
          const ovR = this.model.hasTile(gx + 1, gy) ? 0.9 : 0;
          const ovB = this.model.hasTile(gx, gy + 1) ? 0.9 : 0;
          ctx.fillRect(-s / 2, -s / 2, s + ovR, s + ovB);
          if (rev && rev.t >= 0 && rev.t < rev.dur) {
            const p = 1 - Math.pow(1 - rev.t / rev.dur, 3);
            const rMax = s * 1.05 * p;
            ctx.save();
            ctx.beginPath();
            ctx.rect(-s / 2, -s / 2, s + 0.6, s + 0.6);
            ctx.clip();
            ctx.beginPath();
            const lobes = 14;
            for (let li = 0; li <= lobes; li++) {
              const ang = (li / lobes) * Math.PI * 2;
              const wobble = 1 + 0.16 * Math.sin(ang * 5 + rev.seed) + 0.08 * Math.cos(ang * 3 - rev.seed * 0.7);
              const rx = Math.cos(ang) * rMax * wobble;
              const ry = Math.sin(ang) * rMax * wobble;
              if (li === 0) ctx.moveTo(rx, ry); else ctx.lineTo(rx, ry);
            }
            ctx.closePath();
            ctx.fillStyle = rev.toColor;
            ctx.fill();
            ctx.restore();
          }
          ctx.strokeStyle = colourLuminance(targetFill) < 128 ? 'rgba(255,255,255,0.08)' : 'rgba(23,24,22,0.075)';
          ctx.lineWidth = 1;
          ctx.strokeRect(-s / 2 + 0.5, -s / 2 + 0.5, s - 1, s - 1);
          if (this.reachableSet.size && !this.reachableSet.has(tk(gx, gy))) {
            ctx.beginPath(); ctx.rect(-s / 2, -s / 2, s, s); ctx.clip();
            ctx.fillStyle = isDark ? 'rgba(0,0,0,0.30)' : 'rgba(184,46,54,0.09)';
            ctx.fillRect(-s / 2, -s / 2, s, s);
            ctx.strokeStyle = isDark ? 'rgba(255,146,152,0.28)' : 'rgba(184,46,54,0.22)';
            ctx.lineWidth = 1.4;
            for (let d = -s; d < s * 1.5; d += 9) {
              ctx.beginPath(); ctx.moveTo(-s / 2 + d, -s / 2); ctx.lineTo(-s / 2 + d - s, s / 2); ctx.stroke();
            }
          }
          ctx.restore();
        } else if (this.tool === 'build' && this.model.canAddTiles(this.mirrorTileCoords(gx, gy))) {
          // Subtle TankTrouble-like clickable add-slot indicator
          ctx.strokeStyle = isDark ? 'rgba(255,255,255,0.085)' : 'rgba(23,24,22,0.11)';
          ctx.setLineDash([3, 3]);
          ctx.lineWidth = 1;
          ctx.strokeRect(x0 + 3, y0 + 3, s - 6, s - 6);
          ctx.setLineDash([]);
        }
      }
    }

    // 2. Hover tile fill — clean translucent build preview & dynamic blurred-fade delete ghost (zero + / ×!)
    const pulse = 0.5 + 0.5 * Math.sin(this.holoTime * 7.2);
    if (this.hover && !this.hover.handle && (!this.hover.edge || this.tool === 'spawn')) {
      const targets = this.mirrorTileCoords(this.hover.gx, this.hover.gy);
      for (const [tx, ty] of targets) {
        const x0 = ox + tx * s, y0 = oy + ty * s;
        if (this.tool === 'build') {
          const exists = this.model.hasTile(tx, ty);
          // Match hover preview strictly to the active drag stroke action!
          if (this.dragState?.kind === 'wall') continue;
          if (this.dragState?.kind === 'tile') {
            if (this.dragState.value === 1 && exists) continue;
            if (this.dragState.value === 0 && !exists) continue;
          }
          if (!exists && !this.model.canAddTiles(targets)) continue;
          if (exists) {
            if (this.popAnims.has(`t:${tx},${ty}`)) continue;
            const fc = this.model.floorColors.get(tk(tx, ty)) ?? floorDef;
            drawTileDeleteCell(ctx, ox, oy, tx, ty, s, fc, isDark, {
              progress: 0,
              holoTime: this.holoTime,
              preview: true,
            });
          } else {
            if (this.tileDeleteFx.some((f) => f.gx === tx && f.gy === ty)) continue;
            ctx.save();
            ctx.globalAlpha = 0.34;
            ctx.fillStyle = this.paintColourChosen ? this.paintColour : (isDark ? '#83b6b9' : '#315f62');
            ctx.fillRect(x0 + 2, y0 + 2, s - 4, s - 4);
            ctx.globalAlpha = 0.86;
            ctx.strokeStyle = this.paintColourChosen ? this.paintColour : (isDark ? '#9bd2d5' : '#2f7d82');
            ctx.lineWidth = 1.7;
            ctx.setLineDash([Math.max(5, s * 0.13), Math.max(3.5, s * 0.08)]);
            ctx.lineDashOffset = -this.holoTime * 20;
            ctx.strokeRect(x0 + 2.5, y0 + 2.5, s - 5, s - 5);
            ctx.setLineDash([]);
            ctx.restore();
          }
        } else if (this.tool === 'paint' && !this.hover.edge && this.model.hasTile(tx, ty)) {
          ctx.save(); ctx.globalAlpha = 0.42; ctx.fillStyle = this.paintColour;
          ctx.fillRect(x0 + 1, y0 + 1, s - 2, s - 2); ctx.restore();
        }
      }
    }

    // 2b. Unified floor-deletion dissolve animations (seamlessly continuing hover reverse-`\` hatch!)
    for (const dfx of this.tileDeleteFx) {
      drawTileDeleteCell(ctx, ox, oy, dfx.gx, dfx.gy, s, dfx.color, isDark, {
        progress: dfx.t / dfx.dur,
        holoTime: this.holoTime,
        preview: false,
      });
    }

    const drawParticleItem = (p) => {
      if (p.t < 0) return;
      const prog = Math.min(1, p.t / p.dur);
      let alpha = Math.max(0, 1 - prog * prog);
      let zScale = 1;
      if (p.lands) {
        zScale = Math.max(0.7, 1 + (p.z ?? 0) * 0.42);
        alpha = p.landed ? Math.max(0, 1 - p.rest / p.maxRest) : 1;
      } else if (p.z !== undefined) {
        zScale = Math.max(0.08, 1 + p.z * 0.35);
      }
      const px = ox + p.wx * s;
      const py = oy + p.wy * s;
      ctx.save(); ctx.translate(px, py); ctx.rotate(p.rot); ctx.scale(zScale, zScale);
      ctx.globalAlpha = alpha;
      if (p.kind === 'tile-burst') {
        const r = p.wSize * s * (0.48 + prog * 0.24);
        ctx.strokeStyle = p.color;
        ctx.lineWidth = Math.max(1.2, (1 - prog) * 3.8);
        ctx.globalAlpha = (1 - prog) * 0.72;
        ctx.strokeRect(-r, -r, r * 2, r * 2);
      } else if (p.kind === 'slam-dust' || p.kind === 'wisp' || p.kind === 'dust') {
        // Layered soft puff cloud (replaces jagged 7-sided polygons!)
        const r = p.wSize * s * (p.kind === 'slam-dust' ? (0.72 + Math.pow(prog, 0.55) * 1.45) : (0.75 + prog * 1.05));
        const softA = Math.pow(1 - prog, 1.7) * (p.kind === 'slam-dust' ? 0.34 : 0.28);
        ctx.globalAlpha = softA;
        ctx.fillStyle = isDark ? '#d8dee8' : '#7b756d';
        const s1 = Math.sin(p.seed ?? 1) * r * 0.28;
        const c1 = Math.cos((p.seed ?? 1) * 1.7) * r * 0.24;
        ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(s1, c1, r * 0.72, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(-c1 * 0.9, s1 * 0.8, r * 0.58, 0, Math.PI * 2); ctx.fill();
      } else if (p.kind === 'wall-shard') {
        const pw = p.ww * s, ph = p.wh * s;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.moveTo(-pw / 2 - p.slant * ph, -ph / 2);
        ctx.lineTo(pw / 2 + p.slant * ph, -ph / 2);
        ctx.lineTo(pw / 2 - p.slant * ph, ph / 2);
        ctx.lineTo(-pw / 2 + p.slant * ph, ph / 2);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = 'rgba(0,0,0,0.28)';
        ctx.lineWidth = 0.8;
        ctx.stroke();
      } else if (p.kind === 'slab') {
        const r0 = p.wr0 * s;
        ctx.fillStyle = p.color;
        ctx.beginPath(); ctx.moveTo(0, 0);
        ctx.arc(0, 0, r0, -p.aSpan / 2, p.aSpan / 2);
        ctx.closePath(); ctx.fill();
        ctx.strokeStyle = 'rgba(0,0,0,0.30)'; ctx.lineWidth = 1.2; ctx.stroke();
      } else {
        const gw = p.ww * s, gh = p.wh * s;
        ctx.fillStyle = p.color; ctx.fillRect(-gw / 2, -gh / 2, gw, gh);
      }
      ctx.restore();
    };

    // 2.5. Under-wall FX layer (floor slam dust, wall landing dust, floor crumble dust — NEVER paints over walls!)
    for (const p of this.particles) {
      if (p.layer === 'under') drawParticleItem(p);
    }

    // 4. Walls (auto perimeter + overhead drop-slam interior walls without corner overshoot + organic paint wipe)
    const wallWidth = Math.max(3, Math.round(s / 12));
    ctx.lineWidth = wallWidth;
    ctx.lineCap = 'square';
    const drawSeg = (x1, y1, x2, y2, color, key = null, revKey = null) => {
      const pop = key ? this.popAnims.get(key) : null;
      const rev = revKey ? this.paintReveals.get(revKey) : null;
      const drawLine = (col, ax = x1, ay = y1, bx = x2, by = y2, lw = wallWidth) => {
        ctx.lineWidth = lw;
        ctx.strokeStyle = col;
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
      };
      if (pop && pop.kind === 'wall') {
        const p = Math.min(1, pop.t / pop.dur);
        const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
        if (p < 0.42) {
          // Overhead drop-slam strictly clamped to <= 1.0 length (never pokes past perpendicular walls!)
          const q = p / 0.42;
          const drop = q * q * q;
          const lenSc = 0.84 + 0.16 * drop;
          const liftY = -s * 0.15 * (1 - drop);
          const ax = mx + (x1 - mx) * lenSc, ay = my + (y1 - my) * lenSc;
          const bx = mx + (x2 - mx) * lenSc, by = my + (y2 - my) * lenSc;
          ctx.save();
          ctx.globalAlpha = 0.26 * (1 - drop);
          drawLine('#000', ax + 1.5, ay + 2.5, bx + 1.5, by + 2.5, wallWidth * 1.15);
          ctx.globalAlpha = 0.45 + 0.55 * drop;
          drawLine(color, ax, ay + liftY, bx, by + liftY, wallWidth * (1.24 - 0.24 * drop));
          ctx.restore();
        } else {
          // Impact settle + crisp subtle landing rim flash
          const r = (p - 0.42) / 0.58;
          const settle = 1 - Math.pow(1 - r, 2.5);
          drawLine(color, x1, y1, x2, y2, wallWidth * (0.94 + 0.06 * settle));
          if (r < 0.55) {
            ctx.save();
            ctx.globalAlpha = (1 - r / 0.55) * 0.28;
            drawLine('#fff', x1, y1, x2, y2, Math.max(1.2, wallWidth * 0.42));
            ctx.restore();
          }
        }
        ctx.lineWidth = wallWidth;
      } else if (rev && rev.t < rev.dur) {
        drawLine(rev.fromColor);
        if (rev.t > 0) {
          const p = 1 - Math.pow(1 - rev.t / rev.dur, 3);
          const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
          drawLine(rev.toColor, mx + (x1 - mx) * p, my + (y1 - my) * p, mx + (x2 - mx) * p, my + (y2 - my) * p);
        }
      } else {
        drawLine(color);
      }
    };
    for (let gx = sb.minX; gx <= sb.maxX + 1; gx++) {
      for (let gy = sb.minY - 1; gy <= sb.maxY + 1; gy++) {
        if (this.model.hasHWall(gx, gy)) {
          const isInterior = this.model.canEditEdge('h', gx, gy);
          const col = this.model.wallColors.get(`h:${gx}:${gy}`) ?? wallDef;
          drawSeg(ox + gx * s, oy + (gy + 1) * s, ox + (gx + 1) * s, oy + (gy + 1) * s, col, isInterior ? `w:h:${gx}:${gy}` : null, `h:${gx},${gy}`);
        }
        if (this.model.hasVWall(gx, gy)) {
          const isInterior = this.model.canEditEdge('v', gx, gy);
          const col = this.model.wallColors.get(`v:${gx}:${gy}`) ?? wallDef;
          drawSeg(ox + gx * s, oy + gy * s, ox + gx * s, oy + (gy + 1) * s, col, isInterior ? `w:v:${gx}:${gy}` : null, `v:${gx},${gy}`);
        }
      }
    }

    // 4b. Fracturing wall-deletion dissolve segments (splits cleanly along seam and fades out without covering neighbor walls!)
    for (const wfx of this.wallDeleteFx) {
      const p = Math.min(1, wfx.t / wfx.dur);
      const easeOut = 1 - Math.pow(1 - p, 2.4);
      const fade = 1 - easeOut;
      if (fade <= 0.01) continue;
      const horizontal = wfx.ori === 'h';
      const x1 = ox + wfx.ex * s;
      const y1 = oy + (horizontal ? (wfx.ey + 1) * s : wfx.ey * s);
      const segs = 4;
      const pad = wallWidth * 0.45;
      const usable = Math.max(4, s - pad * 2);
      const subLen = usable / segs;
      ctx.save();
      ctx.lineCap = 'butt';
      // 1. Brief flowing neutral cut-seam glow dissolving
      ctx.globalAlpha = fade * 0.55;
      ctx.strokeStyle = isDark ? 'rgba(218,224,234,0.85)' : 'rgba(54,60,70,0.75)';
      ctx.lineWidth = Math.max(1.4, wallWidth * 0.5);
      ctx.setLineDash([4, 4]);
      ctx.lineDashOffset = this.holoTime * 26;
      ctx.beginPath();
      if (horizontal) { ctx.moveTo(x1 + pad, y1); ctx.lineTo(x1 + s - pad, y1); }
      else { ctx.moveTo(x1, y1 + pad); ctx.lineTo(x1, y1 + s - pad); }
      ctx.stroke();
      ctx.setLineDash([]);

      // 2. Four fracturing sub-segments parting laterally and thinning out
      ctx.globalAlpha = fade * 0.90;
      ctx.strokeStyle = wfx.color;
      ctx.lineWidth = Math.max(1.5, wallWidth * (1 - 0.52 * easeOut));
      for (let i = 0; i < segs; i++) {
        const dir = i % 2 === 0 ? 1 : -1;
        const drift = dir * s * (0.045 + 0.025 * ((i + 1) % 2)) * easeOut;
        const rot = dir * (0.10 + 0.06 * Math.sin(wfx.seed + i * 2.1)) * easeOut;
        const alongCenter = pad + (i + 0.5) * subLen;
        const drawHalf = subLen * (0.44 - 0.14 * easeOut);
        const cx = horizontal ? x1 + alongCenter : x1 + drift;
        const cy = horizontal ? y1 + drift : y1 + alongCenter;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(rot);
        ctx.beginPath();
        if (horizontal) { ctx.moveTo(-drawHalf, 0); ctx.lineTo(drawHalf, 0); }
        else { ctx.moveTo(0, -drawHalf); ctx.lineTo(0, drawHalf); }
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();
    }

    // 5. Real Tank Spawn Silhouettes + Rotation Range Wedges + Handles
    const tankScale = s / 138;
    const tileIsDark = (tx, ty) => {
      const fc = this.model.floorColors.get(tk(tx, ty)) ?? floorDef;
      return colourLuminance(fc) < 115;
    };
    const activeDragSpawn = this.dragState?.kind === 'move-spawn' && this.dragState.moved ? this.dragState : null;
    // Build fast lookup for active appear animations on currently placed tanks
    const appearMap = new Map();
    for (const fx of this.spawnFx) {
      if (fx.kind === 'appear') appearMap.set(tk(fx.gx, fx.gy), fx);
    }

    // Collect tiles currently previewing deletion (right-press <6px on tank OR hovering Remove button)
    const removePreviewKeys = new Set();
    if (this.tool === 'spawn') {
      const rpKey = (this.dragState?.kind === 'right-pending' && !this.dragState.cancelled && this.dragState.hitTankKey)
        ? this.dragState.hitTankKey
        : (this.hoverRemoveBtn && this.selectedSpawnKey ? this.selectedSpawnKey : null);
      if (rpKey && this.model.spawns.has(rpKey)) {
        const [rx, ry] = pk(rpKey);
        for (const [tx, ty] of this.mirrorTileCoords(rx, ry)) {
          if (this.model.spawns.has(tk(tx, ty))) removePreviewKeys.add(tk(tx, ty));
        }
      }
    }

    let spIdx = 0;
    for (const [key, sp] of this.model.spawns) {
      const [gx, gy] = pk(key);
      const cx = ox + (gx + 0.5) * s;
      const cy = oy + (gy + 0.5) * s;
      const pal = ROLE_FILLS[sp.role] ?? ROLE_FILLS.auto;
      const spread = sp.angleSpread ?? 360;
      const base = sp.baseAngle ?? 0;
      const isSelected = this.tool === 'spawn' && key === this.selectedSpawnKey;
      const isBeingDragged = Boolean(activeDragSpawn && activeDragSpawn.originKey === key);
      const isRemovePreview = removePreviewKeys.has(key);
      const radius = s * 0.41;
      const fDark = tileIsDark(gx, gy);
      const circleStroke = sp.role === 'red'
        ? (fDark ? '#ff5260' : '#d82432')
        : sp.role === 'black'
          ? (fDark ? '#d0d8e4' : '#1b1f26')
          : (fDark ? '#6ed0d6' : '#2f7d82');

      // Appear animation easing: tank scales 0.58 -> 1.07 -> 1.0 & fades 0 -> 1 inside contracting outer frame
      const app = appearMap.get(key);
      let appearScale = 1;
      let appearAlpha = 1;
      if (app) {
        const p = Math.min(1, app.t / app.dur);
        const c1 = 1.75, c3 = c1 + 1;
        appearScale = 0.58 + 0.42 * (1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2));
        appearAlpha = Math.min(1, p * 2.4);
      }

      // Draw angle indicator + flowing dashed selection circle (circle ONLY — never square wrapping circle!)
      ctx.save();
      ctx.globalAlpha *= (isBeingDragged ? 0.25 : 1) * appearAlpha * (isRemovePreview ? 0.35 : 1);
      if (spread >= 360) {
        ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.strokeStyle = isSelected ? circleStroke : (isDark ? 'rgba(231,229,224,0.34)' : 'rgba(23,24,22,0.24)');
        ctx.setLineDash(isSelected ? [5, 4] : [4, 4]);
        if (isSelected) ctx.lineDashOffset = -this.holoTime * 22;
        ctx.lineWidth = isSelected ? 2.2 : 1.4;
        ctx.stroke();
        ctx.setLineDash([]);
      } else {
        if (isSelected) {
          // Flowing dashed selection circle around the tank even when spread < 360°
          ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2);
          ctx.strokeStyle = circleStroke;
          ctx.globalAlpha *= 0.62;
          ctx.setLineDash([5, 4]);
          ctx.lineDashOffset = -this.holoTime * 22;
          ctx.lineWidth = 1.9;
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.globalAlpha /= 0.62;
        }
        if (spread > 0) {
          ctx.beginPath(); ctx.moveTo(cx, cy);
          ctx.arc(cx, cy, radius, (base - spread / 2 - 90) * C.DEG, (base + spread / 2 - 90) * C.DEG);
          ctx.closePath(); ctx.fillStyle = pal.wedge; ctx.fill();
          ctx.strokeStyle = circleStroke; ctx.lineWidth = isSelected ? 1.8 : 1.2; ctx.stroke();
        } else {
          const aimRad = (base - 90) * C.DEG;
          ctx.beginPath(); ctx.moveTo(cx, cy);
          ctx.lineTo(cx + Math.cos(aimRad) * (radius + 4), cy + Math.sin(aimRad) * (radius + 4));
          ctx.strokeStyle = circleStroke; ctx.lineWidth = 2; ctx.stroke();
        }
      }
      ctx.restore();

      const curAngle = spread >= 360 ? (this.spinAngle + spIdx * 180) % 360 : base;
      const drawAlpha = (sp.role === 'auto' ? 0.90 : 1) * (isBeingDragged ? 0.26 : 1) * appearAlpha * (isRemovePreview ? 0.50 : 1);
      drawEditorTank(ctx, cx, cy, curAngle, tankScale * appearScale, sp.role, {
        alpha: drawAlpha,
        dashed: sp.role === 'auto',
        greyscale: isRemovePreview,
      });

      if (isRemovePreview) {
        drawTankDisappearCell(ctx, ox, oy, gx, gy, s, curAngle, tankScale, isDark, {
          progress: 0,
          holoTime: this.holoTime,
          preview: true,
        });
      }

      if (isSelected && !isBeingDragged && !isRemovePreview) {
        const hh = this.spawnHandlesPx(gx, gy, sp);
        const hoverHandle = this.hover?.handle ?? null;
        // Dual sector-edge handles (start & end) + center heading diamond sitting right on the flowing circle
        const drawCircleHandle = (pt, kind) => {
          const hot = hoverHandle === kind;
          ctx.beginPath(); ctx.arc(pt.x, pt.y, hot ? 6.5 : 5.0, 0, Math.PI * 2);
          ctx.fillStyle = '#fff'; ctx.fill();
          ctx.strokeStyle = circleStroke; ctx.lineWidth = hot ? 2.6 : 2.1; ctx.stroke();
        };
        drawCircleHandle(hh.start, 'start');
        drawCircleHandle(hh.end, 'end');
        const hotC = hoverHandle === 'center';
        const ds = hotC ? 6.8 : 5.3;
        ctx.beginPath();
        ctx.moveTo(hh.center.x, hh.center.y - ds);
        ctx.lineTo(hh.center.x + ds, hh.center.y);
        ctx.lineTo(hh.center.x, hh.center.y + ds);
        ctx.lineTo(hh.center.x - ds, hh.center.y);
        ctx.closePath();
        ctx.fillStyle = circleStroke; ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = hotC ? 1.8 : 1.4; ctx.stroke();

        // Live angle readout badge while dragging dual handles
        if (this.dragState?.kind === 'rotate' || this.dragState?.kind === 'rotate-start' || this.dragState?.kind === 'rotate-end') {
          const txt = spread >= 360 ? '360°' : spread === 0 ? `${clampDeg(base)}°` : `${clampDeg(base - spread / 2)}°–${clampDeg(base + spread / 2)}°`;
          ctx.font = '600 10.5px system-ui, sans-serif';
          const tw = ctx.measureText(txt).width + 12;
          const by = cy - radius - 22;
          ctx.fillStyle = isDark ? '#1a1e24' : '#fbfaf7';
          ctx.strokeStyle = circleStroke; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.roundRect(cx - tw / 2, by, tw, 18, 999); ctx.fill(); ctx.stroke();
          ctx.fillStyle = isDark ? '#e7e5e0' : '#171816';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText(txt, cx, by + 9.5);
        }
      }
      spIdx++;
    }

    // 6. Unified Tank Appear (contracting color frame), Disappear (grey diagonal hatch + grey tank fade), and Select (contracting circle) FX
    for (const fx of this.spawnFx) {
      const p = Math.min(1, fx.t / fx.dur);
      const easeOut = 1 - Math.pow(1 - p, 3);
      const cx = ox + (fx.gx + 0.5) * s;
      const cy = oy + (fx.gy + 0.5) * s;
      const fDark = tileIsDark(fx.gx, fx.gy);
      if (fx.kind === 'appear') {
        drawTankFrame(ctx, cx, cy, s, fx.role, fDark, {
          scale: 1.16 - 0.30 * easeOut,
          alpha: (1 - p) * 0.96,
          dashed: false,
          fillAlpha: (1 - p) * 0.16,
          lineWidth: 2.3 - 0.7 * p,
          cornerTicks: true,
        });
      } else if (fx.kind === 'disappear') {
        drawTankDisappearCell(ctx, ox, oy, fx.gx, fx.gy, s, fx.angle ?? this.spinAngle, tankScale, isDark, {
          progress: p,
          holoTime: this.holoTime,
          preview: false,
          dashedTank: fx.role === 'auto',
        });
      } else if (fx.kind === 'select') {
        const ringCol = fx.role === 'red'
          ? (fDark ? '#ff5260' : '#d82432')
          : fx.role === 'black'
            ? (fDark ? '#d0d8e4' : '#1b1f26')
            : (fDark ? '#6ed0d6' : '#2f7d82');
        ctx.save();
        ctx.globalAlpha = (1 - p) * 0.80;
        ctx.strokeStyle = ringCol;
        ctx.lineWidth = 2.0;
        ctx.setLineDash([5, 4]);
        ctx.lineDashOffset = -this.holoTime * 22;
        ctx.beginPath();
        ctx.arc(cx, cy, s * 0.41 * (1.26 - 0.26 * easeOut), 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }

    // 7. Interactive hover guide — modeless Tank interaction (empty tile = color-frame ghost; existing tank = circle hover)
    if (activeDragSpawn) {
      const dragSp = this.model.spawns.get(activeDragSpawn.originKey);
      if (dragSp) {
        if (activeDragSpawn.validDrop) {
          const dPairs = this.mirrorTileCoords(activeDragSpawn.targetGx, activeDragSpawn.targetGy)
            .filter(([tx, ty]) => this.model.hasTile(tx, ty));
          dPairs.forEach(([tx, ty], i) => {
            const r = i === 0 ? dragSp.role : (dragSp.role === 'red' ? 'black' : dragSp.role === 'black' ? 'red' : 'auto');
            drawTankFrame(ctx, ox + (tx + 0.5) * s, oy + (ty + 0.5) * s, s, r, tileIsDark(tx, ty), {
              scale: 1.0,
              alpha: 0.92,
              dashed: true,
              dashOffset: this.holoTime * 26,
              fillAlpha: 0.14,
              lineWidth: 2.2,
              cornerTicks: true,
            });
          });
        }
        const dragAng = this.spawnVisualAngle(activeDragSpawn.originKey, dragSp);
        drawEditorTank(ctx, activeDragSpawn.curPx, activeDragSpawn.curPy, dragAng, tankScale * 1.04, dragSp.role, {
          alpha: 0.84,
          dashed: dragSp.role === 'auto',
        });
      }
    } else if (this.hover && !this.hover.handle) {
      const { gx, gy, edge } = this.hover;
      if (edge && (this.tool === 'build' || this.tool === 'paint')) {
        const pairs = this.mirrorEdgeCoords(edge.ori, edge.ex, edge.ey);
        for (const [ori, ex, ey] of pairs) {
          const ok = this.tool === 'paint' ? this.model.canPaintEdge(ori, ex, ey) : this.model.canEditEdge(ori, ex, ey);
          if (!ok) continue;
          const isBreak = this.tool === 'build' && this.model.isEdgeSet(ori, ex, ey);
          if (this.tool === 'build' && this.dragState) {
            if (this.dragState.kind === 'tile') continue;
            if (this.dragState.kind === 'wall' && this.dragState.value === 1 && isBreak) continue;
            if (this.dragState.kind === 'wall' && this.dragState.value === 0 && !isBreak) continue;
          }
          // Never paint opposite hover guide on top of an actively playing wall placement/deletion animation!
          if (this.tool === 'build' && isBreak && this.popAnims.has(`w:${ori}:${ex}:${ey}`)) continue;
          if (this.tool === 'build' && !isBreak && this.wallDeleteFx.some((f) => f.ori === ori && f.ex === ex && f.ey === ey)) continue;
          const inset = this.tool === 'build' ? wallWidth * 0.45 : 0;
          const x1 = ox + ex * s + (ori === 'h' ? inset : 0);
          const y1 = oy + (ori === 'h' ? (ey + 1) * s : ey * s + inset);
          const x2 = ori === 'h' ? ox + (ex + 1) * s - inset : x1;
          const y2 = ori === 'h' ? y1 : oy + (ey + 1) * s - inset;
          ctx.save();
          if (this.tool === 'paint') {
            ctx.strokeStyle = this.paintColour;
            ctx.lineWidth = wallWidth + 4; ctx.lineCap = 'round'; ctx.globalAlpha = 0.85;
            ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
          } else if (isBreak) {
            // Ghost the wall toward the actual adjacent floor color + crisp flowing dashed slate cut line!
            const adjFloor = this.model.floorColors.get(tk(ex, ey)) ?? floorDef;
            const adjDark = colourLuminance(adjFloor) < 115;
            ctx.lineCap = 'butt';
            ctx.strokeStyle = adjFloor;
            ctx.lineWidth = wallWidth + 1.5;
            ctx.globalAlpha = 0.62;
            ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
            ctx.strokeStyle = adjDark ? 'rgba(222,228,238,0.86)' : 'rgba(48,54,64,0.82)';
            ctx.lineWidth = Math.max(2, wallWidth * 0.72);
            ctx.globalAlpha = 0.90;
            ctx.setLineDash([5, 4]);
            ctx.lineDashOffset = this.holoTime * 22;
            ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
          } else {
            ctx.lineCap = 'butt';
            ctx.strokeStyle = this.paintColourChosen ? this.paintColour : (isDark ? '#83b6b9' : '#315f62');
            ctx.lineWidth = wallWidth;
            ctx.globalAlpha = 0.82;
            ctx.setLineDash([5, 4]);
            ctx.lineDashOffset = -this.holoTime * 20;
            ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
          }
          ctx.restore();
        }
      } else if (this.tool === 'spawn' && this.model.hasTile(gx, gy)
          && !(this.dragState?.kind === 'right-pending' && this.dragState.hitTankKey && !this.dragState.cancelled)) {
        const hoverKey = tk(gx, gy);
        const hasHere = this.model.spawns.has(hoverKey);
        if (hasHere) {
          // Hovering an unselected existing tank: subtle flowing dashed circle (NEVER square-around-circle!)
          if (hoverKey !== this.selectedSpawnKey) {
            const sp = this.model.spawns.get(hoverKey);
            const fDark = tileIsDark(gx, gy);
            const col = sp.role === 'red'
              ? (fDark ? '#ff5260' : '#d82432')
              : sp.role === 'black'
                ? (fDark ? '#d0d8e4' : '#1b1f26')
                : (fDark ? '#6ed0d6' : '#2f7d82');
            ctx.save();
            ctx.globalAlpha = 0.68;
            ctx.strokeStyle = col;
            ctx.lineWidth = 1.9;
            ctx.setLineDash([5, 4]);
            ctx.lineDashOffset = -this.holoTime * 18;
            ctx.beginPath();
            ctx.arc(ox + (gx + 0.5) * s, oy + (gy + 0.5) * s, s * 0.43, 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
          }
        } else {
          // Hovering an empty floor tile: one-ring-larger tank-colored outer frame (uses selected tank's color when teleporting, or active brush color when placing!)
          const selSp = this.selectedSpawnKey ? this.model.spawns.get(this.selectedSpawnKey) : null;
          const activeRole = selSp ? selSp.role : this.spawnRole;
          const pairs = this.mirrorTileCoords(gx, gy).filter(([tx, ty]) => this.model.hasTile(tx, ty) && !this.model.spawns.has(tk(tx, ty)));
          pairs.forEach(([tx, ty], i) => {
            const r = i === 0 ? activeRole : (activeRole === 'red' ? 'black' : activeRole === 'black' ? 'red' : 'auto');
            drawTankFrame(ctx, ox + (tx + 0.5) * s, oy + (ty + 0.5) * s, s, r, tileIsDark(tx, ty), {
              scale: 1.0,
              alpha: 0.88,
              dashed: true,
              dashOffset: this.holoTime * 22,
              fillAlpha: 0.12,
              lineWidth: 2.1,
              cornerTicks: true,
            });
          });
        }
      }
    }

    // 8. Over-wall FX layer: crumble slabs, bouncing wall shards, gravel & spray-can mist/splatter
    for (const p of this.particles) {
      if (p.layer !== 'under') drawParticleItem(p);
    }
    for (const m of this.sprayMist) {
      const p = m.t / m.dur;
      const mx = ox + m.wx * s, my = oy + m.wy * s, ms = m.wSize * s;
      ctx.save();
      if (m.kind === 'mist') {
        ctx.globalAlpha = (1 - p) * 0.24;
        ctx.fillStyle = m.color;
        ctx.beginPath(); ctx.arc(mx, my, ms * (0.6 + p * 1.3), 0, Math.PI * 2); ctx.fill();
      } else {
        ctx.globalAlpha = (1 - p * p) * 0.85;
        ctx.fillStyle = m.color;
        ctx.beginPath(); ctx.arc(mx, my, ms, 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
    }
    // Live spray-nozzle ring cursor in Paint mode
    if (this.tool === 'paint' && this.hover) {
      ctx.save();
      ctx.strokeStyle = isDark ? 'rgba(255,255,255,0.75)' : 'rgba(23,24,22,0.6)';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(this.hover.px, this.hover.py, 10, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = this.paintColour;
      ctx.beginPath(); ctx.arc(this.hover.px, this.hover.py, 5.5, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    ctx.restore(); // End optional hide-right-half clip

    // 9. Right-to-left dissolve dust particles (world-locked!) + Animated Symmetry Axis & Right-Half Curtain
    for (const d of this.dissolveParticles) {
      const p = d.t / d.dur;
      const dx = ox + d.wx * s, dy = oy + d.wy * s, ds = d.wSize * s;
      ctx.save();
      ctx.globalAlpha = Math.max(0, (1 - p * p) * 0.85);
      ctx.fillStyle = d.color;
      ctx.fillRect(dx - ds * 0.5, dy - ds * 0.5, ds, ds);
      ctx.restore();
    }
    if (this.mirror) {
      const accent = isDark ? '#83b6b9' : '#315f62';
      const animP = this.mirrorAnim ? Math.min(1, this.mirrorAnim.t / this.mirrorAnim.dur) : 1;
      const lineP = Math.min(1, animP / 0.46);
      const lineEase = 1 - Math.pow(1 - lineP, 2.5);
      const tintP = Math.max(0, Math.min(1, (animP - 0.28) / 0.72));
      const tintEase = 1 - Math.pow(1 - tintP, 2.6);
      const axisTop = 10;
      const axisBottom = Math.max(46, cssH - 12);
      const axisMidY = (axisTop + axisBottom) / 2;

      if (hideClipActive) {
        const curtainLeft = Math.max(axisPx, hideClipX);
        if (curtainLeft < cssW) {
          ctx.save();
          ctx.fillStyle = isDark ? 'rgba(19, 22, 28, 0.86)' : 'rgba(235, 232, 224, 0.86)';
          ctx.fillRect(curtainLeft, 0, cssW - curtainLeft, cssH);
          ctx.strokeStyle = isDark ? 'rgba(131,182,185,0.14)' : 'rgba(49,95,98,0.11)';
          ctx.lineWidth = 1;
          for (let d = -cssH; d < cssW + cssH; d += 14) {
            ctx.beginPath(); ctx.moveTo(curtainLeft + d, 0); ctx.lineTo(curtainLeft + d - cssH, cssH); ctx.stroke();
          }
          const midX = curtainLeft + (cssW - curtainLeft) / 2;
          if (this.hideMirrorHalf && cssW - curtainLeft > 110) {
            const text = c.mirrorHiddenPill;
            ctx.font = '600 11.5px system-ui, sans-serif';
            const tw = ctx.measureText(text).width + 20;
            ctx.fillStyle = isDark ? '#21262e' : '#faf9f5';
            ctx.strokeStyle = accent;
            ctx.lineWidth = 1;
            ctx.beginPath(); ctx.roundRect(midX - tw / 2, cssH / 2 - 14, tw, 28, 999); ctx.fill(); ctx.stroke();
            ctx.fillStyle = accent;
            ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
            ctx.fillText(text, midX, cssH / 2 + 0.5);
          }
          ctx.restore();
        }
      } else {
        // Left-to-right gradient tint sweeping out across the mirrored right half!
        const rightW = Math.max(0, cssW - axisPx);
        const sweepW = rightW * tintEase;
        if (sweepW > 2) {
          const grad = ctx.createLinearGradient(axisPx, 0, axisPx + sweepW, 0);
          const colA = isDark ? 'rgba(131,182,185,0.11)' : 'rgba(49,95,98,0.09)';
          const colB = isDark ? 'rgba(131,182,185,0.02)' : 'rgba(49,95,98,0.015)';
          const colEnd = 'rgba(0,0,0,0)';
          grad.addColorStop(0, colA);
          grad.addColorStop(Math.min(0.85, tintEase), colB);
          grad.addColorStop(1, colEnd);
          ctx.fillStyle = grad;
          ctx.fillRect(axisPx, 0, sweepW, cssH);
        }
      }

      // Axis line grows simultaneously from TOP edge & BOTTOM edge inward to the center!
      const reach = (axisMidY - axisTop) * lineEase;
      ctx.save();
      ctx.strokeStyle = accent;
      ctx.lineWidth = 2;
      ctx.setLineDash([7, 5]);
      ctx.beginPath();
      ctx.moveTo(axisPx, axisTop);
      ctx.lineTo(axisPx, axisTop + reach);
      ctx.moveTo(axisPx, axisBottom);
      ctx.lineTo(axisPx, axisBottom - reach);
      ctx.stroke();
      ctx.setLineDash([]);
      const drawDiamond = (cx, cy) => {
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.moveTo(cx, cy - 5); ctx.lineTo(cx + 5, cy); ctx.lineTo(cx, cy + 5); ctx.lineTo(cx - 5, cy);
        ctx.closePath(); ctx.fill();
      };
      drawDiamond(axisPx, axisTop);
      drawDiamond(axisPx, axisBottom);

      if (lineP > 0.72) {
        ctx.globalAlpha = Math.min(1, (lineP - 0.72) / 0.28);
        ctx.font = '600 10.5px system-ui, sans-serif';
        const label = c.axisLabel;
        const lw = ctx.measureText(label).width + 14;
        ctx.fillStyle = isDark ? '#1a1e24' : '#fbfaf7';
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.roundRect(axisPx - lw / 2, 17, lw, 19, 999); ctx.fill(); ctx.stroke();
        ctx.fillStyle = accent;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(label, axisPx, 27);
      }
      ctx.restore();
    }
  }
}

/** Compact inline modal ("小窗") opened from the TAS seed bar's "编辑" button. */
export function openMiniMapEditor({
  map, library, getLang = () => 'zh', getThemeColors, isSoundEnabled = () => true, onApply,
} = {}) {
  const c = copyFor(getLang());
  const dialog = document.createElement('dialog');
  dialog.className = 'tas-dialog kme-mini-dialog';
  dialog.innerHTML = `
    <div class="tas-help-heading kme-mini-head">
      <div><h2>${c.miniTitle}</h2><p class="kme-mini-sub">${c.miniSub}</p></div>
      <form method="dialog"><button type="submit" aria-label="${c.close}">${CLOSE_X_SVG}</button></form>
    </div>
    <div class="kme-mini-body" data-mini-host></div>
    <div class="kme-mini-footer">
      <label class="kme-save-check"><input type="checkbox" data-mini-save checked><span>${c.saveToLib}</span></label>
      <div class="kme-mini-actions">
        <button type="button" data-mini-cancel>${c.cancel}</button>
        <button type="button" class="kme-apply-btn" data-mini-apply data-dirty="0">${c.applyClean}</button>
      </div>
    </div>`;
  document.body.append(dialog);

  const applyBtn = dialog.querySelector('[data-mini-apply]');
  const updateApplyState = (dirty, ok = true) => {
    applyBtn.dataset.dirty = dirty ? '1' : '0';
    applyBtn.disabled = !dirty || !ok;
    applyBtn.textContent = dirty ? c.applyDirty : c.applyClean;
  };
  const editor = new MazeEditorSurface(dialog.querySelector('[data-mini-host]'), {
    getLang, getThemeColors, isSoundEnabled, compact: true,
    onChange: (draft, { dirty, analysis }) => updateApplyState(dirty, (analysis ?? analyseCustomMap(draft)).ok),
  });
  editor.loadMap(map, { resetDirty: true });

  dialog.addEventListener('close', () => { editor.destroy(); dialog.remove(); }, { once: true });
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  dialog.querySelector('[data-mini-cancel]').addEventListener('click', () => dialog.close());
  applyBtn.addEventListener('click', async () => {
    const nextMap = editor.getMap();
    if (!analyseCustomMap(nextMap).ok) return;
    if (!nextMap.name) nextMap.name = `${c.untitled} ${nextMap.width}×${nextMap.height}`;
    const stored = (dialog.querySelector('[data-mini-save]')?.checked && library)
      ? library.saveMap(nextMap, { upsertById: false }) : nextMap;
    editor.markClean();
    await onApply?.(stored);
    dialog.close();
  });
  dialog.showModal();
  requestAnimationFrame(() => editor.scheduleFrame());
  return dialog;
}

/** Full standalone "地图" workspace tab mounted into `#maps-workspace`. */
export function mountMapsWorkspace(container, {
  library, getLang = () => 'zh',
  getThemeColors = () => ({ ground: '#efede8', wall: '#3f4550', page: '#f3f1eb', dark: false }),
  isSoundEnabled = () => true,
  saveExportFile = null,
  onApplyToTas = null,
  onApplyToPlay = null,
  onGroupRenamed = null,
  onGroupRemoved = null,
} = {}) {
  if (!container || !library) return null;
  let activeSubTab = 'library';
  let filterGroup = '';
  let search = '';
  let showArchived = false;
  let editingId = null;
  let currentGroup = '';
  let savedName = '';
  let savedGroup = '';
  let lastGeometryDirty = false;
  let lastMapOk = true;
  let armedDeleteKey = '';
  let armedDeleteTimer = null;
  let armedGroupDeleteName = '';
  let armedGroupDeleteTimer = null;
  let groupFormState = null; // null | { kind: 'new' | 'rename' | 'card-new', oldName?, ids?, mapName? }
  let editorGroupNewOpen = false;
  let activeCardGroupMenu = null; // { popup, trigger, ids, mapName }
  let statusText = '';
  let statusError = false;
  let editor = null;
  let eventsBound = false;
  let globalListenersBound = false;

  function closeCardGroupMenu() {
    if (!activeCardGroupMenu) return;
    activeCardGroupMenu.trigger?.setAttribute?.('aria-expanded', 'false');
    activeCardGroupMenu.popup?.remove?.();
    activeCardGroupMenu = null;
  }

  function syncActiveCardHighlight() {
    const listHost = container.querySelector('[data-mw-list]');
    if (!listHost) return;
    for (const card of listHost.querySelectorAll('[data-mw-card]')) {
      const ids = (card.dataset.mwIds ?? '').split(',').filter(Boolean);
      const active = Boolean(editingId && ids.includes(editingId));
      card.classList.toggle('is-active', active);
      if (active) card.setAttribute('aria-current', 'true');
      else card.removeAttribute('aria-current');
    }
  }

  function syncEditorGroupPicker() {
    const host = container.querySelector('[data-mw-editor-group-host]');
    if (!host) return;
    const c = copyFor(getLang());
    const groups = library.groups();
    if (currentGroup && !groups.includes(currentGroup)) groups.push(currentGroup);
    const opts = [
      { value: '', label: c.ungrouped },
      ...groups.map((g) => ({ value: g, label: g })),
      { separator: true },
      { value: '__new__', label: c.newGroupOption },
    ];
    const sig = `${getLang()}|${opts.map((o) => (o.separator ? '---' : `${o.value}=${o.label}`)).join('|')}`;
    if (host.dataset.sig !== sig) {
      if (host.querySelector('[data-theme-picker].open')) closePickers();
      host.dataset.sig = sig;
      host.innerHTML = pickerMarkup({
        id: 'mw-editor-group',
        label: c.groupLabel,
        compact: true,
        value: currentGroup,
        options: opts,
      });
      mountPickers(host);
    } else {
      const sel = host.querySelector('#mw-editor-group');
      if (sel && sel.value !== currentGroup) sel.value = currentGroup;
      syncPickers(host);
    }
    const inlineForm = container.querySelector('[data-mw-editor-group-form]');
    if (inlineForm) inlineForm.hidden = !editorGroupNewOpen;
    host.hidden = editorGroupNewOpen;
  }

  function openEditorGroupNewForm() {
    editorGroupNewOpen = true;
    syncEditorGroupPicker();
    const input = container.querySelector('[data-mw-editor-group-input]');
    if (input) {
      input.value = '';
      requestAnimationFrame(() => input.focus());
    }
  }

  function closeEditorGroupNewForm() {
    if (!editorGroupNewOpen) return;
    editorGroupNewOpen = false;
    syncEditorGroupPicker();
  }

  function openSidebarGroupForm(state, initialValue = '') {
    groupFormState = state;
    const form = container.querySelector('[data-mw-group-form]');
    const input = container.querySelector('[data-mw-group-form-input]');
    if (!form || !input) return;
    const c = copyFor(getLang());
    input.placeholder = c.newGroupPlaceholder;
    input.value = initialValue;
    form.hidden = false;
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  }

  function closeSidebarGroupForm() {
    groupFormState = null;
    const form = container.querySelector('[data-mw-group-form]');
    if (form) form.hidden = true;
  }

  function disarmGroupDeleteBtn() {
    clearTimeout(armedGroupDeleteTimer);
    armedGroupDeleteName = '';
    const delBtn = container.querySelector('[data-mw-group-act="delete"]');
    if (delBtn) {
      delBtn.classList.remove('dt-btn-confirm-arm');
      delBtn.textContent = copyFor(getLang()).deleteGroup;
    }
  }

  function openCardGroupMenu(trigger, ids, mapName, activeGroup) {
    if (activeCardGroupMenu?.trigger === trigger) {
      closeCardGroupMenu();
      return;
    }
    closePickers();
    closeCardGroupMenu();
    const c = copyFor(getLang());
    const groups = library.groups();
    const popup = document.createElement('div');
    popup.className = 'picker-popup-surface mw-card-group-popup';
    popup.dataset.closed = '0';
    const menu = document.createElement('div');
    menu.className = 'controller-menu picker-popup';
    menu.setAttribute('role', 'listbox');
    const items = [
      { value: '', label: c.ungrouped },
      ...groups.map((g) => ({ value: g, label: g })),
      { separator: true },
      { value: '__new__', label: c.newGroupOption },
    ];
    menu.innerHTML = items.map((opt) => (
      opt.separator
        ? '<div class="controller-menu-sep" role="separator" aria-hidden="true"></div>'
        : `<button type="button" role="option" data-group-choice="${escapeHtml(opt.value)}" aria-selected="${opt.value === activeGroup}">${escapeHtml(opt.label)}</button>`
    )).join('');
    popup.appendChild(menu);
    document.body.appendChild(popup);

    const rect = trigger.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const width = Math.max(146, Math.min(220, rect.width + 64));
    const left = Math.max(8, Math.min(rect.left, vw - width - 8));
    popup.style.width = `${width}px`;
    const estH = Math.min(menu.scrollHeight + 4, 248);
    const below = vh - rect.bottom - 10;
    const top = estH > below && rect.top - 10 > below
      ? Math.max(8, rect.top - estH - 5)
      : Math.min(vh - estH - 8, rect.bottom + 5);
    menu.style.maxHeight = '244px';
    popup.style.left = `${left}px`;
    popup.style.top = `${top}px`;

    trigger.setAttribute('aria-expanded', 'true');
    activeCardGroupMenu = { popup, trigger, ids, mapName };

    menu.addEventListener('click', (ev) => {
      const btn = ev.target.closest?.('[data-group-choice]');
      if (!btn) return;
      const choice = btn.dataset.groupChoice ?? '';
      closeCardGroupMenu();
      if (choice === '__new__') {
        openSidebarGroupForm({ kind: 'card-new', ids, mapName }, '');
        return;
      }
      library.setGroupForIds(ids, choice);
      if (editingId && ids.includes(editingId)) {
        currentGroup = choice;
        savedGroup = choice;
        syncEditorGroupPicker();
        syncWorkspaceSaveBtn();
      }
      setStatus(copyFor(getLang()).mapMovedGroup(mapName, choice));
    });
  }

  function syncWorkspaceSaveBtn() {
    const c = copyFor(getLang());
    const saveBtn = container.querySelector('[data-mw-act="save"]');
    const useTasBtn = container.querySelector('[data-mw-act="apply-tas"]');
    const usePlayBtn = container.querySelector('[data-mw-act="apply-play"]');
    const curName = container.querySelector('[data-mw-name]')?.value?.trim() ?? '';
    const metaDirty = curName !== savedName || currentGroup !== savedGroup;
    const anyDirty = lastGeometryDirty || metaDirty || !editingId;
    if (saveBtn) {
      saveBtn.dataset.dirty = anyDirty ? '1' : '0';
      saveBtn.disabled = !lastMapOk || !anyDirty;
      saveBtn.textContent = anyDirty ? c.saveBtn : c.saveClean;
    }
    if (useTasBtn) useTasBtn.disabled = !lastMapOk;
    if (usePlayBtn) usePlayBtn.disabled = !lastMapOk;
  }

  const setStatus = (msg, error = false) => {
    statusText = msg; statusError = error;
    const el = container.querySelector('[data-mw-status]');
    if (el) { el.textContent = msg; el.classList.toggle('error', error); }
  };

  function buildShell() {
    const c = copyFor(getLang());
    closeCardGroupMenu();
    editorGroupNewOpen = false;
    groupFormState = null;
    disarmGroupDeleteBtn();
    editor?.destroy();
    container.innerHTML = `
      <div class="mw-layout">
        <aside class="mw-sidebar">
          <div class="mw-subtabs" role="tablist">
            <button type="button" role="tab" data-mw-tab="library" aria-selected="${activeSubTab === 'library'}">${c.tabLibrary}</button>
            <button type="button" role="tab" data-mw-tab="random" aria-selected="${activeSubTab === 'random'}">${c.tabRandom}</button>
          </div>
          <div class="mw-pane" data-mw-pane="library" ${activeSubTab === 'library' ? '' : 'hidden'}>
            <div class="mw-lib-controls">
              <div class="mw-lib-actions">
                <button type="button" class="mw-primary-btn" data-mw-act="new">${c.newMap}</button>
                <button type="button" data-mw-act="import">${c.importJson}</button>
                <button type="button" data-mw-act="export">${c.exportJson}</button>
                <input type="file" accept="application/json,.json" data-mw-file hidden>
              </div>
              <div class="mw-lib-filters">
                <input type="search" data-mw-search value="${escapeHtml(search)}" placeholder="${c.searchPlaceholder}">
                <label class="mw-check"><input type="checkbox" data-mw-archived ${showArchived ? 'checked' : ''}><span>${c.showArchived}</span></label>
              </div>
              <div class="mw-group-bar">
                <div class="mw-group-picker-host" data-mw-group-host></div>
                <button type="button" class="mw-group-btn" data-mw-group-act="new" title="${escapeHtml(c.newGroupOption)}">${c.newGroupBtn}</button>
                <button type="button" class="mw-group-btn" data-mw-group-act="rename" hidden>${c.renameGroup}</button>
                <button type="button" class="mw-group-btn mw-del-btn" data-mw-group-act="delete" hidden>${c.deleteGroup}</button>
              </div>
              <form class="mw-group-inline-form" data-mw-group-form hidden>
                <input type="text" maxlength="40" data-mw-group-form-input placeholder="${escapeHtml(c.newGroupPlaceholder)}">
                <button type="submit" class="mw-group-form-ok">${c.confirmBtn}</button>
                <button type="button" class="mw-group-form-cancel" data-mw-group-form-cancel>${c.cancel}</button>
              </form>
            </div>
            <div class="mw-list" data-mw-list role="list"></div>
          </div>
          <div class="mw-pane mw-random-pane" data-mw-pane="random" ${activeSubTab === 'random' ? '' : 'hidden'}></div>
          <p class="tas-note mw-status" data-mw-status></p>
        </aside>
        <section class="mw-main">
          <div class="mw-editor-head">
            <div class="mw-meta-fields">
              <label class="mw-meta-field mw-meta-name">${c.nameLabel}<input type="text" data-mw-name maxlength="80" placeholder="${c.untitled}"></label>
              <div class="mw-meta-field mw-meta-group">
                <span class="mw-meta-label">${c.groupLabel}</span>
                <div class="mw-editor-group-host" data-mw-editor-group-host></div>
                <form class="mw-editor-group-form" data-mw-editor-group-form hidden>
                  <input type="text" maxlength="40" data-mw-editor-group-input placeholder="${escapeHtml(c.newGroupPlaceholder)}">
                  <button type="submit" class="mw-group-form-ok">${c.confirmBtn}</button>
                  <button type="button" class="mw-group-form-cancel" data-mw-editor-group-cancel>${c.cancel}</button>
                </form>
              </div>
            </div>
            <div class="mw-editor-actions">
              <button type="button" class="mw-sec-btn mw-use-play-btn" data-mw-act="apply-play">${c.applyToPlay}</button>
              <button type="button" class="mw-sec-btn mw-use-tas-btn" data-mw-act="apply-tas">${c.applyToTas}</button>
              <button type="button" class="mw-sec-btn" data-mw-act="save-copy">${c.saveAsNew}</button>
              <button type="button" class="kme-apply-btn mw-save-btn" data-mw-act="save" data-dirty="0">${c.saveClean}</button>
            </div>
          </div>
          <div data-mw-editor-host></div>
        </section>
      </div>`;

    editor = new MazeEditorSurface(container.querySelector('[data-mw-editor-host]'), {
      getLang, getThemeColors, isSoundEnabled,
      onChange: (draft, { dirty, analysis }) => {
        lastGeometryDirty = dirty;
        lastMapOk = (analysis ?? analyseCustomMap(draft)).ok;
        syncWorkspaceSaveBtn();
      },
    });
    const seed = library.maps[0] ?? createBlankMap({
      width: 6, height: 4, name: c.untitled,
      defaultFloor: getThemeColors().ground, defaultWall: getThemeColors().wall,
    });
    editingId = library.maps[0]?.id ?? null;
    loadIntoEditor(seed);
    renderLibraryList();
    renderRandomPane();
    if (!eventsBound) { eventsBound = true; bindWorkspaceEvents(); }
  }

  function loadIntoEditor(map, { resetDirty = true } = {}) {
    if (!editor || !map) return;
    editingId = library.getById(map.id)?.id ?? null;
    const nameIn = container.querySelector('[data-mw-name]');
    if (nameIn) nameIn.value = map.name ?? '';
    currentGroup = (map.group ?? '').trim();
    editorGroupNewOpen = false;
    if (resetDirty) {
      savedName = (map.name ?? '').trim();
      savedGroup = currentGroup;
    }
    syncEditorGroupPicker();
    editor.loadMap(map, { resetDirty });
    syncWorkspaceSaveBtn();
    syncActiveCardHighlight();
  }

  function renderLibraryList() {
    const c = copyFor(getLang());
    const groups = library.groups();
    if (filterGroup && filterGroup !== '__ungrouped__' && !groups.includes(filterGroup)) {
      filterGroup = '';
    }
    const groupHost = container.querySelector('[data-mw-group-host]');
    if (groupHost) {
      const allCount = filterMapsByGroup(library.maps, '', { includeArchived: showArchived }).length;
      const ungroupedCount = filterMapsByGroup(library.maps, '__ungrouped__', { includeArchived: showArchived }).length;
      const opts = [
        { value: '', label: `${c.allGroups} (${allCount})` },
        ...groups.map((g) => ({
          value: g,
          label: `${g} (${filterMapsByGroup(library.maps, g, { includeArchived: showArchived }).length})`,
        })),
        ...(groups.length > 0 || filterGroup === '__ungrouped__'
          ? [{ value: '__ungrouped__', label: `${c.ungrouped} (${ungroupedCount})` }]
          : []),
      ];
      const sig = `${getLang()}|${opts.map((o) => `${o.value}=${o.label}`).join('|')}`;
      if (groupHost.dataset.sig !== sig) {
        if (groupHost.querySelector('[data-theme-picker].open')) closePickers();
        groupHost.dataset.sig = sig;
        groupHost.innerHTML = pickerMarkup({
          id: 'mw-group-filter',
          label: c.groupLabel,
          compact: true,
          value: filterGroup,
          options: opts,
        });
        mountPickers(groupHost);
      } else {
        const sel = groupHost.querySelector('#mw-group-filter');
        if (sel && sel.value !== filterGroup) sel.value = filterGroup;
        syncPickers(groupHost);
      }
    }
    const isConcreteGroup = Boolean(filterGroup && filterGroup !== '__ungrouped__');
    const renameBtn = container.querySelector('[data-mw-group-act="rename"]');
    const delGrpBtn = container.querySelector('[data-mw-group-act="delete"]');
    if (renameBtn) renameBtn.hidden = !isConcreteGroup;
    if (delGrpBtn) delGrpBtn.hidden = !isConcreteGroup;
    if (!isConcreteGroup || armedGroupDeleteName !== filterGroup) disarmGroupDeleteBtn();

    syncEditorGroupPicker();

    const listHost = container.querySelector('[data-mw-list]');
    if (!listHost) return;
    const filtered = library.list({ includeArchived: showArchived, group: filterGroup, search });
    const grouped = groupIdenticalMaps(filtered, { includeArchived: showArchived, separateGroups: true });
    const probs = computePoolProbabilities(library.maps, library.randomConfig, { group: filterGroup });
    const theme = getThemeColors();
    if (!grouped.length) {
      const emptyMsg = isConcreteGroup && !search.trim() ? c.emptyGroup(filterGroup) : c.emptyLib;
      listHost.innerHTML = `<div class="mw-empty">${escapeHtml(emptyMsg)}</div>`;
      return;
    }

    listHost.innerHTML = grouped.map((g) => {
      const m = g.representative;
      const pct = m.archived ? 0 : (probs.get(g.hash) ?? 0);
      const isEditing = Boolean(editingId && g.ids.includes(editingId));
      const name = m.name || c.untitled;
      return `<article class="mw-card${isEditing ? ' is-active' : ''}${m.archived ? ' is-archived' : ''}" data-mw-card="${m.id}" data-mw-ids="${g.ids.join(',')}"${isEditing ? ' aria-current="true"' : ''}>
        <canvas class="mw-thumb" width="76" height="50" data-thumb-id="${m.id}"></canvas>
        <div class="mw-card-info">
          <div class="mw-card-title-row">
            <strong title="${escapeHtml(name)}">${escapeHtml(name)}</strong>
            ${g.count > 1 ? `<span class="mw-count-badge">${c.copyCount(g.count)}</span>` : ''}
            <button type="button" class="mw-group-tag-btn${m.group ? '' : ' is-empty'}" data-mw-card-group="${g.ids.join(',')}" data-map-name="${escapeHtml(name)}" data-current-group="${escapeHtml(m.group || '')}" aria-haspopup="listbox" aria-expanded="false" title="${escapeHtml(c.assignGroupTip)}"><span>${escapeHtml(m.group || c.addGroupTag)}</span><i aria-hidden="true"></i></button>
          </div>
          <div class="mw-card-meta">
            <span>${m.width}×${m.height}</span>
            <label class="mw-weight-field">${c.weightLabel}<input type="number" min="0.1" max="100" step="0.5" value="${m.weight}" data-mw-weight="${m.id}"></label>
            <span class="mw-prob">${m.archived ? c.showArchived : c.poolChance(pct)}</span>
            ${isMapOversizedForAi(m) ? `<span class="mw-ai-warn-tag" title="${escapeHtml(c.warnOversizedAi(m.width, m.height))}">${escapeHtml(c.oversizedTag)}</span>` : (hasMapHoles(m) ? `<span class="mw-ai-warn-tag" title="${escapeHtml(c.warnHolesAi)}">${escapeHtml(c.holesTag)}</span>` : '')}
          </div>
          <div class="mw-card-actions">
            <button type="button" class="mw-card-apply" data-mw-row="apply-tas" data-id="${m.id}">${c.applyShort}</button>
            <button type="button" class="mw-card-apply-play" data-mw-row="apply-play" data-id="${m.id}">${c.applyPlayShort}</button>
            <button type="button" data-mw-row="clone" data-id="${m.id}">${c.clone}</button>
            ${g.count > 1 ? `<button type="button" data-mw-row="minus" data-id="${g.ids[g.ids.length - 1]}">${c.reduceCopy}</button>` : ''}
            <button type="button" data-mw-row="archive" data-ids="${g.ids.join(',')}" data-archived="${m.archived ? '1' : '0'}">${m.archived ? c.unarchive : c.archive}</button>
            <button type="button" class="mw-del-btn" data-mw-row="delete" data-ids="${g.ids.join(',')}">${c.remove}</button>
          </div>
        </div>
      </article>`;
    }).join('');
    const byId = new Map(library.maps.map((m) => [m.id, m]));
    for (const canvas of listHost.querySelectorAll('canvas[data-thumb-id]')) {
      const m = byId.get(canvas.dataset.thumbId);
      if (m) renderMapThumbnail(canvas, m, theme.ground, theme.wall);
    }
  }

  function renderRandomPane() {
    const c = copyFor(getLang());
    const host = container.querySelector('[data-mw-pane="random"]');
    if (!host) return;
    const rc = library.randomConfig;
    const probs = computePoolProbabilities(library.maps, rc);
    const randPct = rc.includeInPool ? (probs.get('__random__') ?? 0) : 0;
    const chips = (arr, kind) => arr.map((hex, i) =>
      `<span class="mw-color-chip"><i style="background:${hex}"></i><code>${hex.toUpperCase()}</code><button type="button" data-rc-rm="${kind}:${i}" aria-label="Remove">×</button></span>`
    ).join('');
    host.innerHTML = `
      <div class="mw-rc-card">
        <h3>${c.randomTitle}</h3>
        <label class="mw-rc-switch"><span>${c.includeInPool}</span><input type="checkbox" data-rc-field="includeInPool" ${rc.includeInPool ? 'checked' : ''}></label>
        <div class="mw-rc-row">
          <label>${c.randomWeight}<input type="number" min="0.1" max="100" step="0.5" data-rc-field="weight" value="${rc.weight}"></label>
          <span class="mw-prob">${c.poolChance(randPct)}</span>
        </div>
        <label class="mw-rc-switch"><span>${c.useThemeColors}</span><input type="checkbox" data-rc-field="useThemeColors" ${rc.useThemeColors ? 'checked' : ''}></label>
        <div class="mw-rc-colors">
          <span class="mw-rc-label">${c.floorPool}</span>
          <div class="mw-chip-list">${chips(rc.floorColors, 'floor')}</div>
          <div class="mw-rc-add"><input type="color" data-rc-pick="floor" value="${rc.floorColors[0] ?? '#efede8'}"><button type="button" data-rc-add="floor">${c.addColor}</button></div>
        </div>
        <div class="mw-rc-colors">
          <span class="mw-rc-label">${c.wallPool}</span>
          <div class="mw-chip-list">${chips(rc.wallColors, 'wall')}</div>
          <div class="mw-rc-add"><input type="color" data-rc-pick="wall" value="${rc.wallColors[0] ?? '#3f4550'}"><button type="button" data-rc-add="wall">${c.addColor}</button></div>
        </div>
        <div class="mw-rc-presets">
          ${MAP_COLOR_PRESETS.slice(0, 8).map((p) =>
            `<button type="button" class="kme-preset-chip" data-rc-preset="${p.id}"><i style="background:${p.ground};border-color:${p.wall}"></i><span>${escapeHtml(c.zh ? p.zh : p.en)}</span></button>`
          ).join('')}
        </div>
        <div class="mw-rc-grid">
          <label>${c.minW}<input type="number" min="3" max="12" data-rc-con="minW" value="${Math.min(12, rc.constraints.minW)}"></label>
          <label>${c.maxW}<input type="number" min="3" max="12" data-rc-con="maxW" value="${Math.min(12, rc.constraints.maxW)}"></label>
          <label>${c.minH}<input type="number" min="3" max="10" data-rc-con="minH" value="${rc.constraints.minH}"></label>
          <label>${c.maxH}<input type="number" min="3" max="10" data-rc-con="maxH" value="${rc.constraints.maxH}"></label>
        </div>
        <label class="mw-rc-slider"><span>${c.wallDensity} <b>${rc.constraints.wallDensity}%</b></span><input type="range" min="10" max="90" data-rc-con="wallDensity" value="${rc.constraints.wallDensity}"></label>
        <label class="mw-rc-slider"><span>${c.minSpawnDist} <b>${rc.constraints.minSpawnDist}</b></span><input type="range" min="0" max="16" data-rc-con="minSpawnDist" value="${rc.constraints.minSpawnDist}"></label>
        <label class="mw-rc-slider"><span>${c.deadEndPrune} <b>${rc.constraints.removeDeadEnds}%</b></span><input type="range" min="0" max="100" data-rc-con="removeDeadEnds" value="${rc.constraints.removeDeadEnds}"></label>
        <label class="mw-rc-switch"><span>${c.symmetric}</span><input type="checkbox" data-rc-con="symmetric" ${rc.constraints.symmetric ? 'checked' : ''}></label>
      </div>`;
  }

  const onDocPointerDown = (event) => {
    if (!activeCardGroupMenu) return;
    if (activeCardGroupMenu.popup.contains(event.target) || activeCardGroupMenu.trigger.contains(event.target)) return;
    closeCardGroupMenu();
  };
  const onDocKeyDown = (event) => {
    if (event.key !== 'Escape') return;
    if (activeCardGroupMenu) { closeCardGroupMenu(); return; }
    if (groupFormState) closeSidebarGroupForm();
    if (editorGroupNewOpen) closeEditorGroupNewForm();
  };
  const onDocScroll = (event) => {
    if (activeCardGroupMenu && !activeCardGroupMenu.popup.contains(event.target)) closeCardGroupMenu();
  };

  function bindWorkspaceEvents() {
    if (!globalListenersBound) {
      globalListenersBound = true;
      document.addEventListener('pointerdown', onDocPointerDown);
      document.addEventListener('keydown', onDocKeyDown);
      document.addEventListener('scroll', onDocScroll, true);
    }

    container.addEventListener('submit', (event) => {
      const c = copyFor(getLang());
      if (event.target.matches('[data-mw-group-form]')) {
        event.preventDefault();
        const raw = container.querySelector('[data-mw-group-form-input]')?.value?.trim() ?? '';
        const st = groupFormState;
        closeSidebarGroupForm();
        if (!raw || !st) return;
        if (st.kind === 'new') {
          const created = library.createGroupFolder(raw);
          if (created) setStatus(c.groupCreated(created));
        } else if (st.kind === 'rename' && st.oldName) {
          if (library.renameGroupFolder(st.oldName, raw)) {
            if (filterGroup === st.oldName) filterGroup = raw;
            if (currentGroup === st.oldName) currentGroup = raw;
            if (savedGroup === st.oldName) savedGroup = raw;
            onGroupRenamed?.(st.oldName, raw);
            renderLibraryList();
            syncWorkspaceSaveBtn();
            setStatus(c.groupRenamed(st.oldName, raw));
          }
        } else if (st.kind === 'card-new' && Array.isArray(st.ids)) {
          const created = library.createGroupFolder(raw);
          if (created) {
            library.setGroupForIds(st.ids, created);
            if (editingId && st.ids.includes(editingId)) {
              currentGroup = created;
              savedGroup = created;
              syncEditorGroupPicker();
              syncWorkspaceSaveBtn();
            }
            setStatus(c.mapMovedGroup(st.mapName || c.untitled, created));
          }
        }
        return;
      }
      if (event.target.matches('[data-mw-editor-group-form]')) {
        event.preventDefault();
        const raw = container.querySelector('[data-mw-editor-group-input]')?.value?.trim() ?? '';
        editorGroupNewOpen = false;
        if (raw) {
          const created = library.createGroupFolder(raw);
          if (created) {
            currentGroup = created;
            setStatus(c.groupCreated(created));
          }
        }
        syncEditorGroupPicker();
        syncWorkspaceSaveBtn();
      }
    });

    container.addEventListener('click', (event) => {
      const c = copyFor(getLang());
      if (event.target.closest?.('[data-mw-group-form-cancel]')) {
        closeSidebarGroupForm();
        return;
      }
      if (event.target.closest?.('[data-mw-editor-group-cancel]')) {
        closeEditorGroupNewForm();
        return;
      }
      const grpAct = event.target.closest?.('[data-mw-group-act]')?.dataset.mwGroupAct;
      if (grpAct) {
        if (grpAct === 'new') {
          openSidebarGroupForm({ kind: 'new' }, '');
        } else if (grpAct === 'rename' && filterGroup && filterGroup !== '__ungrouped__') {
          openSidebarGroupForm({ kind: 'rename', oldName: filterGroup }, filterGroup);
        } else if (grpAct === 'delete' && filterGroup && filterGroup !== '__ungrouped__') {
          const btn = event.target.closest('[data-mw-group-act="delete"]');
          if (armedGroupDeleteName !== filterGroup) {
            armedGroupDeleteName = filterGroup;
            clearTimeout(armedGroupDeleteTimer);
            btn.classList.add('dt-btn-confirm-arm');
            btn.textContent = c.confirmDeleteGroup;
            armedGroupDeleteTimer = setTimeout(() => disarmGroupDeleteBtn(), 3500);
            return;
          }
          const target = filterGroup;
          disarmGroupDeleteBtn();
          if (library.removeGroupFolder(target)) {
            filterGroup = '';
            if (currentGroup === target) currentGroup = '';
            if (savedGroup === target) savedGroup = '';
            onGroupRemoved?.(target);
            renderLibraryList();
            syncWorkspaceSaveBtn();
            setStatus(c.groupDeleted(target));
          }
        }
        return;
      }
      const cardGrpBtn = event.target.closest?.('[data-mw-card-group]');
      if (cardGrpBtn) {
        event.stopPropagation();
        const ids = (cardGrpBtn.dataset.mwCardGroup ?? '').split(',').filter(Boolean);
        openCardGroupMenu(cardGrpBtn, ids, cardGrpBtn.dataset.mapName || c.untitled, cardGrpBtn.dataset.currentGroup || '');
        return;
      }
      const tab = event.target.closest?.('[data-mw-tab]')?.dataset.mwTab;
      if (tab) {
        activeSubTab = tab;
        for (const b of container.querySelectorAll('[data-mw-tab]')) b.setAttribute('aria-selected', String(b.dataset.mwTab === tab));
        for (const p of container.querySelectorAll('[data-mw-pane]')) p.hidden = p.dataset.mwPane !== tab;
        return;
      }
      const act = event.target.closest?.('[data-mw-act]')?.dataset.mwAct;
      if (act === 'new') {
        const theme = getThemeColors();
        const defaultGroup = filterGroup && filterGroup !== '__ungrouped__' ? filterGroup : '';
        loadIntoEditor(createBlankMap({
          width: 6, height: 4, name: c.untitled, group: defaultGroup,
          defaultFloor: theme.ground, defaultWall: theme.wall,
        }));
        return;
      }
      if (act === 'save' || act === 'save-copy' || act === 'apply-tas' || act === 'apply-play') {
        const draft = editor.getMap();
        if (!analyseCustomMap(draft).ok) return;
        draft.name = container.querySelector('[data-mw-name]').value.trim() || c.untitled;
        draft.group = currentGroup;
        const upsert = (act === 'save' || act === 'apply-tas' || act === 'apply-play') && !!editingId;
        if (upsert) draft.id = editingId;
        const saved = library.saveMap(draft, { upsertById: upsert });
        editingId = saved.id;
        currentGroup = (saved.group ?? '').trim();
        savedName = (saved.name ?? '').trim();
        savedGroup = currentGroup;
        editor.markClean();
        syncEditorGroupPicker();
        syncWorkspaceSaveBtn();
        syncActiveCardHighlight();
        setStatus(c.mapSaved(saved.name));
        if (act === 'apply-tas') onApplyToTas?.(saved);
        else if (act === 'apply-play') onApplyToPlay?.(saved);
        return;
      }
      if (act === 'export') {
        const blob = new Blob([library.exportJson()], { type: 'application/json' });
        const fallbackDl = () => {
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a'); a.href = url; a.download = 'killfield-maps.json'; a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        };
        if (typeof saveExportFile === 'function') {
          Promise.resolve(saveExportFile('maps', blob, 'killfield-maps.json'))
            .then((saved) => {
              if (saved?.ok && saved.path) {
                setStatus(c.zh ? `已导出至 ${saved.path}` : `Exported to ${saved.path}`);
              } else {
                fallbackDl();
              }
            })
            .catch(() => fallbackDl());
        } else {
          fallbackDl();
        }
        return;
      }
      if (act === 'import') { container.querySelector('[data-mw-file]')?.click(); return; }
      const rowAct = event.target.closest?.('[data-mw-row]');
      if (rowAct) {
        const kind = rowAct.dataset.mwRow;
        if (kind === 'apply-tas') { const m = library.getById(rowAct.dataset.id); if (m) onApplyToTas?.(m); }
        else if (kind === 'apply-play') { const m = library.getById(rowAct.dataset.id); if (m) onApplyToPlay?.(m); }
        else if (kind === 'edit') { const m = library.getById(rowAct.dataset.id); if (m) loadIntoEditor(m); }
        else if (kind === 'clone') { library.cloneMap(rowAct.dataset.id); }
        else if (kind === 'minus') { library.removeOneById(rowAct.dataset.id); }
        else if (kind === 'archive') {
          library.setArchivedGroup((rowAct.dataset.ids ?? '').split(',').filter(Boolean), rowAct.dataset.archived !== '1');
        } else if (kind === 'delete') {
          const ids = (rowAct.dataset.ids ?? '').split(',').filter(Boolean);
          const armKey = ids.join(',');
          if (armedDeleteKey !== armKey) {
            armedDeleteKey = armKey;
            clearTimeout(armedDeleteTimer);
            rowAct.classList.add('dt-btn-confirm-arm');
            rowAct.textContent = c.zh ? (ids.length > 1 ? `确认删 ${ids.length} 份` : '确认删除') : (ids.length > 1 ? `Delete ${ids.length}?` : 'Confirm?');
            armedDeleteTimer = setTimeout(() => {
              if (armedDeleteKey === armKey) {
                armedDeleteKey = '';
                rowAct.classList.remove('dt-btn-confirm-arm');
                rowAct.textContent = c.remove;
              }
            }, 3500);
            return;
          }
          clearTimeout(armedDeleteTimer);
          armedDeleteKey = '';
          if (ids.includes(editingId)) editingId = null;
          library.deleteGroup(ids);
          syncWorkspaceSaveBtn();
          syncActiveCardHighlight();
          setStatus(c.mapDeleted);
        }
        return;
      }
      const cardEl = event.target.closest?.('[data-mw-card]');
      if (cardEl && !event.target.closest('button, input, label, select, [data-theme-picker]')) {
        const m = library.getById(cardEl.dataset.mwCard);
        if (m) loadIntoEditor(m);
        return;
      }
      const rcAdd = event.target.closest?.('[data-rc-add]')?.dataset.rcAdd;
      if (rcAdd) {
        const val = sanitizeColour(container.querySelector(`[data-rc-pick="${rcAdd}"]`)?.value);
        if (val) {
          const key = rcAdd === 'floor' ? 'floorColors' : 'wallColors';
          library.setRandomConfig({ [key]: [...new Set([...library.randomConfig[key], val])], useThemeColors: false });
          renderRandomPane();
        }
        return;
      }
      const rcRm = event.target.closest?.('[data-rc-rm]')?.dataset.rcRm;
      if (rcRm) {
        const [kind, idxStr] = rcRm.split(':');
        const key = kind === 'floor' ? 'floorColors' : 'wallColors';
        const next = library.randomConfig[key].filter((_, i) => i !== Number(idxStr));
        if (next.length) { library.setRandomConfig({ [key]: next }); renderRandomPane(); }
        return;
      }
      const rcPreset = event.target.closest?.('[data-rc-preset]')?.dataset.rcPreset;
      if (rcPreset) {
        const p = MAP_COLOR_PRESETS.find((x) => x.id === rcPreset);
        if (p) { library.setRandomConfig({ floorColors: [p.ground], wallColors: [p.wall], useThemeColors: false }); renderRandomPane(); }
      }
    });

    container.addEventListener('change', (event) => {
      const c = copyFor(getLang());
      if (event.target.matches('[data-mw-file]')) {
        const file = event.target.files?.[0]; event.target.value = '';
        if (!file) return;
        file.text().then((txt) => {
          const added = library.importJson(txt);
          renderLibraryList(); renderRandomPane(); setStatus(c.importedCount(added.length));
        }).catch(() => setStatus(c.importError, true));
        return;
      }
      if (event.target.matches('[data-mw-group], #mw-group-filter')) {
        filterGroup = event.target.value;
        closeSidebarGroupForm();
        disarmGroupDeleteBtn();
        renderLibraryList();
        return;
      }
      if (event.target.matches('#mw-editor-group')) {
        const val = event.target.value;
        if (val === '__new__') {
          event.target.value = currentGroup;
          syncPickers(container.querySelector('[data-mw-editor-group-host]'));
          openEditorGroupNewForm();
          return;
        }
        currentGroup = val;
        syncWorkspaceSaveBtn();
        return;
      }
      if (event.target.matches('[data-mw-archived]')) { showArchived = event.target.checked; renderLibraryList(); return; }
      if (event.target.matches('[data-mw-weight]')) {
        library.setWeight(event.target.dataset.mwWeight, Number(event.target.value));
        renderLibraryList(); renderRandomPane(); return;
      }
      if (event.target.matches('[data-rc-field]')) {
        const f = event.target.dataset.rcField;
        library.setRandomConfig({ [f]: event.target.type === 'checkbox' ? event.target.checked : Number(event.target.value) });
        renderLibraryList(); renderRandomPane(); return;
      }
      if (event.target.matches('[data-rc-con]')) {
        const f = event.target.dataset.rcCon;
        library.setRandomConfig({ constraints: { [f]: event.target.type === 'checkbox' ? event.target.checked : Number(event.target.value) } });
        renderRandomPane();
      }
    });

    container.addEventListener('input', (event) => {
      if (event.target.matches('[data-mw-name]')) { syncWorkspaceSaveBtn(); return; }
      if (event.target.matches('[data-mw-search]')) { search = event.target.value; renderLibraryList(); return; }
      if (event.target.matches('[data-rc-con][type="range"]')) {
        const b = event.target.closest('label')?.querySelector('b');
        if (b) b.textContent = `${event.target.value}${event.target.dataset.rcCon === 'minSpawnDist' ? '' : '%'}`;
      }
    });
  }

  buildShell();
  const unsub = library.subscribe(() => {
    renderLibraryList();
    if (activeSubTab === 'random') renderRandomPane();
  });
  return {
    show() { renderLibraryList(); renderRandomPane(); requestAnimationFrame(() => editor?.scheduleFrame()); },
    refreshTheme() { renderLibraryList(); editor?.scheduleFrame(); },
    setLanguage() {
      // Preserve unsaved map draft & metadata inputs across live language switches!
      const preservedDraft = editor ? editor.getMap() : null;
      const preservedEditingId = editingId;
      const preservedName = container.querySelector('[data-mw-name]')?.value ?? '';
      const preservedGroup = currentGroup;
      const preservedInitialHash = editor?.initialHash ?? null;
      const preservedSavedName = savedName;
      const preservedSavedGroup = savedGroup;
      buildShell();
      if (preservedDraft) {
        editingId = preservedEditingId;
        savedName = preservedSavedName;
        savedGroup = preservedSavedGroup;
        currentGroup = preservedGroup;
        const nameIn = container.querySelector('[data-mw-name]');
        if (nameIn) nameIn.value = preservedName;
        syncEditorGroupPicker();
        editor.loadMap(preservedDraft, { resetDirty: false });
        if (preservedInitialHash) editor.initialHash = preservedInitialHash;
        lastGeometryDirty = editor.dirty;
        syncWorkspaceSaveBtn();
        syncActiveCardHighlight();
      }
      setStatus(statusText, statusError);
    },
    destroy() {
      closeCardGroupMenu();
      disarmGroupDeleteBtn();
      clearTimeout(armedDeleteTimer);
      if (globalListenersBound) {
        globalListenersBound = false;
        document.removeEventListener('pointerdown', onDocPointerDown);
        document.removeEventListener('keydown', onDocKeyDown);
        document.removeEventListener('scroll', onDocScroll, true);
      }
      unsub();
      editor?.destroy();
    },
  };
}
