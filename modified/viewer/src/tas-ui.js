/** Frame editor only. Physics, AI and snapshots stay in the original engine. */
import { pickerMarkup, mountPickers, syncPickers, closePickers } from './themed-picker.js?v=tas-release-20261230a';
import { AI_CONTROLLERS, CONTROLLER_NAMES, DEFAULT_AUTO_LOAD_MODELS, hasEvalHeadController, normalizeControllerId, insertAlgorithmicSeparator } from './controllers.js?v=tas-release-20261229f';
import { ACTION_CACHE_VERSION, mapSeed, projectVersion } from './tas-project.js?v=tas-release-20261229g';
import {
  describeExportLegacyWarnings,
  formatCompatibilityCauseLabel,
  countEmbeddedCustomMaps,
  analyzeAndSalvageProject,
} from './tas-compat.js?v=tas-release-20261229f';
import { TAS_ACTION_MASK, TAS_OVERRIDE_BIT, TAS_RANKED_EDIT_BIT } from './tas.js?v=tas-release-20261229f';
import { isRankedReplay, rankedExportAllowed } from './tas-ranked-replay.js?v=tas-release-20261227a';
import {
  scoreAction, evaluateMovementAndFire, summarizeScores, adjacentIssueFrame,
  gradeMeta, winProbability, MOVE_COMBOS, MOVE_GRID_ORDER,
} from './tas-scoring.js?v=tas-release-20261229b';
import { r21ActionToMask, r21MaskToAction } from './r21.js?v=tas-release-20261229b';
import {
  TasKeymap, keyAction, actionName, codeLabel, isBindableCode, isPhysicalCode, isReservedNumpadCode,
} from './tas-keymap.js?v=tas-release-20261215a';

const SCORABLE_SOURCES = new Set([
  't10', 't08r2', 't05', 'r21', 'fable', 'prism2',
  'anchor3', 'hybridnight2', 'hybrid_src', 'hybrid', 'hybridnight', 'anchor', 'anchor2',
]);
const isScorableSource = (id) => SCORABLE_SOURCES.has(id) ||
  AI_CONTROLLERS.some(c => c.id === id && (c.stateful === 'local-bridge' ? !!c.hasLogits : (c.imported && (c.stateful !== 'observer' || c.hasLogits !== false))));
const DEFAULT_ASSIST_SOURCE = 'follow';
const ASSIST_STORAGE_KEY = 'killfield-tas-assist-v1';
const AUTO_SETTLE_STORAGE_KEY = 'killfield-tas-auto-settle-v1';
const EXPORT_PREFS_STORAGE_KEY = 'killfield-tas-export-prefs-v1';
const VIEWPORT_STORAGE_PREFIX = "killfield-tas-viewport-v1:";
const CENTER_FOLLOW_STORAGE_KEY = 'killfield-tas-center-follow-v1';
const HOVER_TIP_DELAY_MS = 260;

const escHtml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Whether a deck control is being replaced by a different element in the same
 *  flex row. Such a swap must never animate its own width or translate: flex has
 *  already placed both neighbours at their final boxes, so per-element geometry
 *  animations fight each other and read as the buttons shoving one another.
 *  Exported so the rule can be tested without a real layout engine. */
export function isDeckGeometrySwap(previous, next, opts) {
  return !!opts?.morphSwap && !!previous && previous.el !== next;
}

/** Keyframes a cross-mode swap may animate: colour only, never opacity.
 *  Fading the middle group and the right-hand action together is what made the
 *  two of them blink at the same time. Returns null when nothing really changed,
 *  so a swap that only moves elements stays a clean cut. */
export function deckSwapKeyframes(from, next, swapStyle = false) {
  if (!swapStyle || !from?.color || !next?.color) return null;
  const kf0 = {};
  const kf1 = {};
  let changed = false;
  if (from.color !== next.color) { kf0.color = from.color; kf1.color = next.color; changed = true; }
  if (from.bg && next.bg && from.bg !== next.bg) { kf0.backgroundColor = from.bg; kf1.backgroundColor = next.bg; changed = true; }
  if (from.border && next.border && from.border !== next.border) { kf0.borderColor = from.border; kf1.borderColor = next.border; changed = true; }
  return changed ? [kf0, kf1] : null;
}
function renderKeyComboHtml(spec) {
  return String(spec)
    .split(/\s+\/\s+/)
    .map(chord => chord.split(/(?<=.)\+(?=.)/).map(k => `<kbd class="kbd-key">${escHtml(k.trim())}</kbd>`).join('<span class="kbd-plus" aria-hidden="true">+</span>'))
    .join('<span class="kbd-sep" aria-hidden="true">/</span>');
}
function renderTipBodyHtml(text) {
  const raw = String(text ?? '');
  if (!raw.includes('[[')) return null;
  return escHtml(raw).replace(/\[\[([^\]]+)\]\]/g, (_, spec) =>
    `<span class="tas-tip-keys-inline">${renderKeyComboHtml(spec.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'))}</span>`);
}
const STEP_HOLD_DELAY_MS = 240;

/** Zero-reflow one-shot CSS animation trigger for timeline AI suggestions & adopt pulses. */
function triggerOneShotAnim(el, cls, durationMs = 340) {
  if (!el?.classList) return;
  if (el._animTimers?.[cls]) clearTimeout(el._animTimers[cls]);
  el._animTimers ??= Object.create(null);
  const arm = () => {
    el.classList.add(cls);
    el._animTimers[cls] = setTimeout(() => {
      el.classList.remove(cls);
      delete el._animTimers[cls];
    }, durationMs);
  };
  if (el.classList.contains(cls)) {
    el.classList.remove(cls);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(arm);
    else arm();
  } else {
    arm();
  }
}

function loadCenterFollow() {
  try {
    const raw = localStorage.getItem(CENTER_FOLLOW_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

function loadAutoSettle() {
  try {
    return localStorage.getItem(AUTO_SETTLE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function saveAutoSettle(value) {
  try { localStorage.setItem(AUTO_SETTLE_STORAGE_KEY, value ? '1' : '0'); } catch {}
}

function loadExportPrefs() {
  const defaults = { resolution: '1080p', fps: '25', audio: true, includeSlots: true };
  try {
    const raw = JSON.parse(localStorage.getItem(EXPORT_PREFS_STORAGE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return defaults;
    return {
      resolution: raw.resolution === '720p' || raw.resolution === '1080p' ? raw.resolution : defaults.resolution,
      fps: ['25', '30', '60'].includes(String(raw.fps)) ? String(raw.fps) : defaults.fps,
      audio: typeof raw.audio === 'boolean' ? raw.audio : defaults.audio,
      includeSlots: typeof raw.includeSlots === 'boolean' ? raw.includeSlots : defaults.includeSlots,
    };
  } catch {
    return defaults;
  }
}

function saveExportPrefs(prefs) {
  try {
    localStorage.setItem(EXPORT_PREFS_STORAGE_KEY, JSON.stringify({
      resolution: prefs.resolution,
      fps: String(prefs.fps),
      audio: !!prefs.audio,
      includeSlots: prefs.includeSlots !== false,
    }));
  } catch {}
}

export function sanitizeExportStem(raw, fallback = 'Killfield TAS') {
  const clean = String(raw ?? '').replace(/\.(json|webm)$/i, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 100);
  return clean || fallback;
}

function saveCenterFollow(on) {
  try {
    localStorage.setItem(CENTER_FOLLOW_STORAGE_KEY, on ? '1' : '0');
  } catch {
    // Non-fatal in private/sandboxed contexts.
  }
}

function assistSourceId(value) {
  const id = normalizeControllerId(value);
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id) && id !== 'manual' ? id : null;
}

function loadSavedAssist() {
  const defaults = {
    enabled: true,
    render: true,
    scope: 'all',
    mode: 'frame',
    rolloutAnchor: 'first_diff',
    surfaces: { pad: true, timeline: true, canvas: false, score: true },
    sources: [DEFAULT_ASSIST_SOURCE, DEFAULT_ASSIST_SOURCE],
  };
  try {
    const raw = localStorage.getItem(ASSIST_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return defaults;
    const scope = ['all', 'empty', 'new'].includes(parsed.scope) ? parsed.scope : defaults.scope;
    const mode = ['frame', 'rollout'].includes(parsed.mode) ? parsed.mode : defaults.mode;
    const rolloutAnchor = ['first_diff', 'cursor'].includes(parsed.rolloutAnchor) ? parsed.rolloutAnchor : defaults.rolloutAnchor;
    const surfaces = {
      pad: parsed.surfaces?.pad !== false,
      timeline: parsed.surfaces?.timeline !== false,
      canvas: !!parsed.surfaces?.canvas,
      score: parsed.surfaces?.score !== false,
    };
    const sources = defaults.sources.map((fallback, seat) => {
      const rawSaved = parsed.sources?.[seat];
      const saved = assistSourceId(rawSaved);
      // Older builds stored “follow” for both seats even before a model was chosen.
      if (typeof saved !== 'string' || !saved || (saved === 'follow' && !parsed.sourceVersion)) return fallback;
      return saved;
    });
    return {
      enabled: parsed.enabled !== false,
      render: parsed.render !== false,
      scope,
      mode,
      rolloutAnchor,
      surfaces,
      sources,
    };
  } catch {
    return defaults;
  }
}

function saveAssistPrefs(assist) {
  try {
    localStorage.setItem(ASSIST_STORAGE_KEY, JSON.stringify({
      enabled: !!assist.enabled,
      render: !!assist.render,
      scope: assist.scope,
      mode: assist.mode === 'rollout' ? 'rollout' : 'frame',
      rolloutAnchor: assist.rolloutAnchor === 'cursor' ? 'cursor' : 'first_diff',
      surfaces: assist.surfaces,
      sourceVersion: 1,
      sources: assist.sources,
    }));
  } catch {
    // Non-fatal in private/sandboxed contexts.
  }
}

const randomSeed = () => crypto.getRandomValues(new Uint32Array(1))[0];
const CLOSE_X_SVG = `<svg class="ui-close-x" viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7"/></svg>`;
export const TIMELINE_ROW_HEIGHT = 27;

// Rendering budget only. Scrolling is independent of the simulation cursor.
export function timelineWindow(length, scrollTop, height, rowHeight = TIMELINE_ROW_HEIGHT, overscan = 10) {
  const total = length + 1;
  const visible = Math.max(rowHeight, height);
  const top = Math.min(Math.max(0, total * rowHeight - visible), Math.max(0, scrollTop));
  const first = Math.floor(top / rowHeight);
  const last = Math.ceil((top + visible) / rowHeight); // Include both partial edge rows.
  return { start: Math.max(0, first - overscan), end: Math.min(total, last + overscan), total };
}

export function timelineScrubPosition(top, height, total, playable, frame, H = TIMELINE_ROW_HEIGHT) {
  const visible = Math.max(H, height);
  const maxScroll = Math.max(0, total * H - visible);
  const center = Math.max(0, Math.floor((visible - H) / 2));
  if (!maxScroll) return { frame, y: Math.max(0, Math.min(visible - H, frame * H)) };
  const tail = Math.max(1, visible - H - center);
  const y = top < center ? top : center + tail * Math.max(0, Math.min(1, (top - (maxScroll - tail)) / tail));
  const visual = top <= 1 ? 0 : top >= maxScroll - 1 ? playable : Math.min(playable, (top + y) / H);
  return { frame: visual, y };
}
const ACTIONS = [
  { bit: 1, glyph: '↑', zh: '前进', en: 'Forward' },
  { bit: 2, glyph: '↓', zh: '后退', en: 'Reverse' },
  { bit: 4, glyph: '←', zh: '左转', en: 'Turn left' },
  { bit: 8, glyph: '→', zh: '右转', en: 'Turn right' },
  { bit: 16, glyph: '●', zh: '开火', en: 'Fire' },
];
const sessionRecordedHybrid = (config, seat, mask) => seat === 0
  && config.ranked?.opponent === 'hybrid' && (mask & TAS_OVERRIDE_BIT) && !(mask & TAS_RANKED_EDIT_BIT);
const NUMPAD_MOVE_MASK = {
  Numpad1: 6, Numpad2: 2, Numpad3: 10,
  Numpad4: 4, Numpad5: 0, Numpad6: 8,
  Numpad7: 5, Numpad8: 1, Numpad9: 9,
};
const NUMPAD_SHIFTED_NAV_KEYS = new Set([
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown', 'Clear', 'Unidentified',
]);
const NUMPAD_ALL_CODES = new Set([
  'Numpad0',
  ...Object.keys(NUMPAD_MOVE_MASK),
  'NumpadAdd', 'NumpadSubtract', 'NumpadMultiply', 'NumpadDivide', 'NumpadDecimal', 'NumpadEnter',
]);
const CODE_SHORTCUT = {
  KeyZ: 'z', KeyY: 'y', KeyG: 'g', KeyF: 'f', KeyQ: 'q', KeyE: 'e', KeyJ: 'j', KeyX: 'x', KeyI: 'i',
  Tab: 'tab', Slash: '/', Space: ' ', Comma: ',', Period: '.',
};
const VIDEO_RESOLUTIONS = { '720p': [1280, 720], '1080p': [1920, 1080] };
const VIDEO_FRAME_RATES = [25, 30, 60];

export function downloadFile(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

const COPY = {
  zh: {
    manual: '玩家', red: '红方', black: '黑方', seed: '地图种子', fresh: '新建工程', rebuild: '重建工程', pending: '+',
    override: '接管本帧', resumeAi: '交还 AI', aiInput: '由 AI 决定', overriddenInput: '本帧已接管', idleInput: '接管停留',
    first: '回到首帧', back: '后退一帧', next: '前进一帧', end: '跳到录制末尾',
    play: '播放本局', pauseRound: '暂停本局', pause: '暂停', frame: '帧', of: '/', recorded: '已录', speed: '速度',
    recording: '开始实时录制', hold: '手工保持设置', clear: '清空',
    write: '写入当前帧', repeat: '写入并推进', frames: '帧',
    save: '存档', load: '读档', slot: '槽位', export: '下载', import: '导入工程',
    videoExport: '渲染', videoResolution: '分辨率', videoFrameRate: '帧率', videoAudio: '游戏音效',
    videoInfo: 'WebM · 场地及比分', videoAudioUnavailable: '浏览器不支持音频编码，可渲染无声 WebM。',
    videoUnavailable: '请使用支持 WebCodecs 视频编码的 Chrome 或 Edge。', videoEmpty: '录入至少一帧后即可渲染视频。',
    videoPreparing: '正在准备渲染…', videoRendering: '正在渲染', videoSaving: '正在生成文件…',
    videoCancel: '取消渲染', videoCancelling: '正在取消渲染…', videoCancelled: '视频渲染已取消。',
    videoDone: '视频渲染完成。', videoError: '视频渲染失败。',
    timeline: '输入时间轴', timelineHint: '点击帧号定位；点击格子修改该帧输入。',
    hint: 'J 录制 · G 回放本局 · Q / E 切图 · < / > 逐帧 · Ctrl Z / Y 撤销 / 重做',
    position: '帧号表示该帧动作执行前的状态。回退后可直接改写，后续输入会保留。',
    ready: '', saved: '已保存槽位', loaded: '已恢复槽位',
    imported: '工程已导入', exported: '已开始下载', working: '正在重放',
    invalidSeed: '种子必须是 0 到 4294967295 的整数。', invalidCount: '帧数必须是 1 到 10000 的整数。',
    fileLarge: '文件超过 32 MiB，请拆成较短工程。', busy: '重放中，请稍候。',
    slotNote: '槽位随工程下载；自动草稿保存在本机，仍建议下载备份。', ai: 'AI 控制',
    live: '正在录制 · 空格开火，J 停止。',
    controllerApplied: '从当前帧切换操作生成器。',
    stopRecord: '停止录制', recordMode: '录制方式', appendOnly: '仅追加', overwrite: '覆盖录制',
    readOnly: '回放只读，保持设置不会改变已有输入。', recordedInput: '当前帧已录输入',
    undo: '撤销', redo: '重做', map: '地图', applySeed: '应用种子', drafts: '恢复草稿',
    cancel: '取消', confirm: '确认继续', archived: '旧稿已归档', mapSeed: '修改当前地图种子',
    seedEffect: '按新种子重新生成当前地图，并保留各张地图的输入。',
    legacySeedEffect: '这份录像沿用旧版地图序列。首次换种子会将工程转换为每图独立种子，整串地图可能改变，已录输入会保留。',
    importEffect: '导入将作为独立工程打开，当前工程仍可从工程列表打开。',
    restoreEffect: '将恢复所选草稿并替换当前工程；当前旧稿已另行归档。',
    noDrafts: '暂无草稿', backupFailed: '草稿存储不可用，已阻止修改。', stopped: '录制已停止；播放仅回放，不会再次录制。',
    holdNote: '保持设置只用于明确写入；定位和只读回放不会改变它。',
  },
  en: {
    manual: 'Player', red: 'Red', black: 'Black', seed: 'Map seed', fresh: 'New project', rebuild: 'Rebuild project', pending: '+',
    override: 'Take over frame', resumeAi: 'Return to AI', aiInput: 'AI controlled', overriddenInput: 'Frame overridden', idleInput: 'Forced idle',
    first: 'First frame', back: 'Back one frame', next: 'Advance one frame', end: 'Recorded end',
    play: 'Play map', pauseRound: 'Pause map', pause: 'Pause', frame: 'Frame', of: '/', recorded: 'recorded', speed: 'Speed',
    recording: 'Start live recording', hold: 'Manual held settings', clear: 'Clear',
    write: 'Write this frame', repeat: 'Write & advance', frames: 'frames',
    save: 'Save state', load: 'Load state', slot: 'Slot', export: 'Download', import: 'Import project',
    videoExport: 'Render', videoResolution: 'Resolution', videoFrameRate: 'Frame rate', videoAudio: 'Game audio',
    videoInfo: 'WebM · Arena & score', videoAudioUnavailable: 'Audio encoding is unavailable. You can render a silent WebM.',
    videoUnavailable: 'Use Chrome or Edge with WebCodecs video encoding support.', videoEmpty: 'Record at least one frame to render a video.',
    videoPreparing: 'Preparing render…', videoRendering: 'Rendering', videoSaving: 'Finalizing video…',
    videoCancel: 'Cancel render', videoCancelling: 'Cancelling render…', videoCancelled: 'Render cancelled.',
    videoDone: 'Video rendered.', videoError: 'Video render failed.',
    timeline: 'Input timeline', timelineHint: 'Click a frame to seek; click a cell to edit that input.',
    hint: 'J record · G play round · Q / E switch map · < / > step · Ctrl Z / Y undo / redo',
    position: 'Frame numbers identify the state before that frame’s action. Editing keeps later inputs.',
    ready: '', saved: 'Saved slot', loaded: 'Restored slot',
    imported: 'Project imported', exported: 'Download started', working: 'Replaying',
    invalidSeed: 'Seed must be an integer between 0 and 4294967295.', invalidCount: 'Frame count must be an integer from 1 to 10000.',
    fileLarge: 'The file exceeds 32 MiB. Use a shorter project.', busy: 'Replay in progress.',
    slotNote: 'Slots are included in project exports. Autosaved drafts stay on this computer; export a backup too.', ai: 'AI controlled',
    live: 'Recording · Space fires, J stops.',
    controllerApplied: 'Input generator changed from this frame.',
    stopRecord: 'Stop recording', recordMode: 'Recording', appendOnly: 'Append only', overwrite: 'Overwrite',
    readOnly: 'Playback is read-only. Held settings never change existing input.', recordedInput: 'Recorded input at this frame',
    undo: 'Undo', redo: 'Redo', map: 'Map', applySeed: 'Apply seed', drafts: 'Restore draft',
    cancel: 'Cancel', confirm: 'Continue', archived: 'Previous project archived', mapSeed: 'Change current map seed',
    seedEffect: 'Regenerate this map with the new seed and preserve each map’s recorded input.',
    legacySeedEffect: 'This recording uses the old map sequence. Switching to per-map seeds can change the sequence. Recorded inputs are kept.',
    importEffect: 'The imported file opens as a separate project. Find the current project in the project list.',
    restoreEffect: 'Replace this project with the selected draft. The current project has been archived separately.',
    noDrafts: 'No drafts yet', backupFailed: 'Draft storage is unavailable. The change was blocked.', stopped: 'Recording stopped. Playback remains read-only and will not restart recording.',
    holdNote: 'Held settings are used only for explicit writes. Seeking and playback never change them.',
  },
};

export class TasUI {
  constructor(configRoot, panelRoot, hooks) {
    this.configRoot = configRoot;
    this.panelRoot = panelRoot;
    this.toolsRoot = this.$('tas-project-tools');
    this.utilityRoot = this.$('viewer-utilities');
    this.hooks = hooks;
    this.session = null;
    this.active = false;
    this.busy = false;
    this.speed = 1;
    this.recording = false;
    this.recordMode = 'append';
    this.captureMode = 'frame';
    this.recordingTransaction = false;
    this.recordingRequest = 0;
    this.dialogOpen = false;
    this.editSeat = 0;
    this.lastZone = 'timeline';
    this.playScope = 'map';
    this.recordingPending = false;
    this.keys = [0, 0];
    this.taps = [0, 0];
    // Operation assist (操作辅助): the ghost overlay of what an AI *wants* to
    // press, independent of what the recorded tape actually does.
    // enabled=false freezes the last computed intent; render=false only hides.
    this.assist = loadSavedAssist();
    const diskSources = hooks.assistSources;
    if (Array.isArray(diskSources)) {
      for (const seat of [0, 1]) {
        const saved = assistSourceId(diskSources[seat]);
        if (saved) this.assist.sources[seat] = saved;
        else if (this.assist.sources[seat] !== DEFAULT_ASSIST_SOURCE) {
          // Migrate an existing browser choice on the first launcher run.
          hooks.persistAssistSource?.(seat, this.assist.sources[seat]);
        }
      }
      saveAssistPrefs(this.assist);
    }
    this.keyBindings = new Map();
    // User-rebindable keys. Defaults reproduce the shipped layout exactly, so
    // an untouched keymap behaves identically to the hard-coded version.
    this.keymap = hooks.keymap ?? new TasKeymap();
    this._keymapRebinding = null;
    this._keymapEditMode = false;
    this._keymapNotice = null;
    this.frameChord = null;
    this.mousePad = null;
    this.autoAdvance = true;
    this.autoSettle = loadAutoSettle();
    this.exportPrefs = loadExportPrefs();
    this.exportSelectedMaps = null;
    this.videoSelectedMaps = null;
    this.frameOverwrite = false;
    this.resetFrameOverwriteEdit();
    this.frameInputGeneration = 0;
    this.timelineFollow = true;
    this.centerFollow = loadCenterFollow();
    this.deckOpen = true;
    this.transportOpen = false;
    this.autoLoadExpanded = false;
    this.showingDrafts = false;
    this._tipTimer = 0;
    this._tipBoundRoots = new WeakSet();
    this._lastScrollMapId = null;
    this.collapsedSeats = [false, false];
    this.queuedTimelineFolds = new Set();
    this.playbackDirty = false;
    this.message = '';
    this.error = false;
    this.language = hooks.language();
    const rmq = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    this._reducedMotion = Boolean(rmq?.matches);
    rmq?.addEventListener?.('change', (e) => { this._reducedMotion = Boolean(e?.matches); });
    this.build();
    this.$('tas-help').addEventListener('click', () => this.run(() => {
      this.stopRecording();
      this.hideEvalPopover?.(true);
      // Rebuild the list so it reflects the current bindings, then wire its
      // editable chips (the list carries the editor inline).
      this.refreshShortcutList();
      this.$('tas-help-dialog').showModal();
      this.dialogOpen = true;
    }));
    window.addEventListener('keydown', (event) => this.onKey(event), true);
    window.addEventListener('keyup', (event) => this.onKeyUp(event), true);
    window.addEventListener('pointerdown', event => this.onPointerDown(event), true);
    window.addEventListener('focusin', event => this.onFocusIn(event));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { this.finishStepHold(); this.finishMiddleTimelineScroll(false); }
    });
    window.addEventListener('blur', () => {
      this.finishStepHold();
      this.finishMiddleTimelineScroll(false);
      if (this.active && (this.recording || this.recordingPending)) this.stopRecording();
      else {
        const previewing = this.frameChord || this.keyBindings.size > 0;
        this.clearKeyboard();
        if (this.active && previewing) this.refresh();
      }
    });
    window.addEventListener('beforeunload', (event) => {
      if (this.unsaved && (this.session?.length || this.session?.maps?.some(map => map.length))) { event.preventDefault(); event.returnValue = ''; }
    });
  }

  get words() { return COPY[this.language] ?? COPY.zh; }

  build() {
    this.collapsedSeats ??= [false, false];
    if (this.timelineFold) {
      this.timelineFold.dispose();
      this.collapsedSeats[this.timelineFold.seat] = this.timelineFold.collapsed;
      this.timelineFold = null;
      for (const seat of this.queuedTimelineFolds) this.collapsedSeats[seat] = !this.collapsedSeats[seat];
      this.queuedTimelineFolds.clear();
    }
    for (const id of ['tas-export-dialog', 'tas-video-dialog']) {
      const stale = this.$?.(id);
      if (stale && stale.parentNode === document.body) stale.remove();
    }
    const rebuildRoots = [this.panelRoot, this.toolsRoot, this.configRoot].filter(r => r?.classList);
    for (const r of rebuildRoots) r.classList.add('tas-rebuilding');
    const focused = document.activeElement;
    const previousZone = this.active ? this.focusZone(focused) : null;
    const previousScroll = this.panelRoot.querySelector('.tas-table-wrap')?.scrollTop ?? 0;
    const wasFollowing = this.timelineFollow;
    const videoResolution = this.$('tas-video-resolution')?.value ?? this.exportPrefs?.resolution ?? '1080p';
    const videoFrameRate = this.$('tas-video-fps')?.value ?? this.exportPrefs?.fps ?? '25';
    const videoAudio = this.$('tas-video-audio')?.checked ?? (this.exportPrefs?.audio !== false);
    const exportIncludeSlots = this.$('tas-export-slots')?.checked ?? (this.exportPrefs?.includeSlots !== false);
    const w = this.words;
    const controllers = this.session?.controllersAt?.() ?? this.session?.config.controllers ?? ['manual', 'hybrid'];
    const options = [{ value: 'manual', label: w.manual },
      ...insertAlgorithmicSeparator(AI_CONTROLLERS.map(({ id, name, tas }) => ({
        value: id,
        label: tas === false ? `${name}${this.language === 'zh' ? ' · TAS 不可用' : ' · unavailable in TAS'}` : name,
        disabled: tas === false,
      })))];
    this.configRoot.innerHTML = `
      ${pickerMarkup({ id: 'tas-controller-0', label: this.seatRoleName(0), options, value: controllers[0], theme: this.seatRole(0) })}
      <span class="versus">vs</span>
      ${pickerMarkup({ id: 'tas-controller-1', label: this.seatRoleName(1), options, value: controllers[1], theme: this.seatRole(1) })}`;
    const zh = this.language === 'zh';
    this.configRoot.querySelectorAll('select').forEach((select, seat) => {
      select.value = controllers[seat];
      const picker = select.closest('[data-theme-picker]');
      if (picker) {
        picker.removeAttribute?.('title');
        picker.dataset.tipHead = zh ? `切换${this.seatRoleName(seat)}操作方` : `Switch ${this.seatRoleName(seat)} controller`;
        picker.dataset.tipBody = zh ? '从当前帧切换此阵营的输入来源（玩家或 AI）' : 'Switch this seat controller starting from the current frame';
      }
    });
    const speedOptions = ['¼×', '½×', '1×', '2×', '4×'].map((label, index) => ({ value: [0.25, 0.5, 1, 2, 4][index], label }));
    const tip = (button, label, keys = '') =>
      `<span class="tas-hint">${button}<span class="tas-tooltip" aria-hidden="true"><span>${escHtml(label)}</span>${keys ? `<span class="tas-tip-keys">${renderKeyComboHtml(keys)}</span>` : ''}</span></span>`;
    const assistSources = [
      { value: 'follow', label: zh ? '跟随当前 AI（玩家用 Hybrid）' : 'Follow seat AI (Hybrid for player)' },
      { value: 'off', label: zh ? '关闭' : 'Off' },
      ...insertAlgorithmicSeparator(AI_CONTROLLERS.filter(model => model.tas !== false).map(({ id, name }) => ({ value: id, label: name }))),
    ];
    const assistScopes = [
      { value: 'all', label: zh ? '所有帧' : 'All frames' },
      { value: 'empty', label: zh ? '仅空帧' : 'Empty only' },
      { value: 'new', label: zh ? '仅待录' : 'New only' },
    ];
    const prevMap = zh ? '上一张地图' : 'Previous map';
    const nextMap = zh ? '下一张地图' : 'Next map';
    const projectPlayback = zh ? '播放 / 暂停工程' : 'Play / pause project';
    const roundPlayback = zh ? '播放 / 暂停本局' : 'Play / pause this round';
    const editSide = zh ? '切换编辑方' : 'Switch editing side';
    const autoStep = zh ? '自动步进' : 'Auto-step';
    const space = zh ? '空格' : 'Space';
    this.$('tas-help').textContent = zh ? '快捷键' : 'Shortcuts';
    this.$('tas-global').innerHTML = `
      <div class="tas-global-heading"><label id="tas-global-label" for="tas-global-range">${zh ? '全局进度' : 'Project timeline'}</label><output id="tas-global-position">0 / 0</output></div>
      <div class="tas-global-controls">
        <div class="tas-button-group tas-project-playback" role="group" aria-label="${projectPlayback}">
          ${tip(`<button id="tas-map-prev" type="button" aria-label="${prevMap}" aria-keyshortcuts="Q">‹</button>`, prevMap, 'Q')}
          ${tip(`<button id="tas-global-play" class="tas-play-button" type="button" aria-label="${projectPlayback}" aria-keyshortcuts="G Space NumpadSubtract">▶</button>`, projectPlayback, zh ? 'G / 小键盘 -' : 'G / Num -')}
          ${tip(`<button id="tas-map-next" type="button" aria-label="${nextMap}" aria-keyshortcuts="E">›</button>`, nextMap, 'E')}
        </div>
        <div id="tas-global-track" class="tas-global-track tas-scrub-track"><div class="tas-global-rail" aria-hidden="true"><span id="tas-global-loaded" class="tas-global-loaded"></span><span class="tas-global-fill"></span></div><div class="tas-scrub-thumb-layer" aria-hidden="true"><span class="tas-scrub-thumb-pos"><span class="tas-scrub-thumb"></span></span></div><input id="tas-global-range" data-tas-zone="global" type="range" min="0" max="0" value="0" step="1"><div class="tas-global-ticks" id="tas-global-ticks" aria-hidden="true"></div></div>
        <div id="tas-game-controls" class="tas-game-controls"></div></div>`;
    const shortcuts = [
      [zh ? '逐帧编辑' : 'Frame editing', [
        [[['Del'], ['Backspace']], zh ? '清空本帧当前方输入' : 'Clear current side on this frame'],
        [[['Ctrl', 'Del'], ['Ctrl', 'Backspace']], zh ? '删除从此帧起后续帧（保留残影）' : 'Trim frames from here (keep ghost trail)'],
        [[['Tab'], ['Enter'], ['I']], zh ? '采纳当前帧 AI 建议' : 'Apply current AI suggestion', 'intent', null, [['Tab'], ['Enter']]],
        [[['Shift', 'Enter']], zh ? '采纳灰色残影原操作' : 'Adopt grey ghost action'],
        [[[zh ? '滚轮' : 'Wheel']], zh ? '锁定模式切帧 / 控制条微调' : 'Wheel steps frames in Lock mode'],
      ]],
      [zh ? '编辑与切换' : 'Editing & navigation', [
        [[['X']], zh ? '切换编辑方' : 'Switch editing side', 'seat'],
        [[['/']], zh ? '切换自动步进（Shift 留在当前帧）' : 'Toggle auto-step (hold Shift to stay)', 'auto-advance'],
        [[['<']], zh ? '上一帧（支持长按连续回退）' : 'Previous frame (hold to step back)', 'step-back'],
        [[['>']], zh ? '下一帧（末尾写空帧，局末进下局）' : 'Next frame (idle at tail / next round)', 'step-forward'],
        [[['Shift', 'I']], zh ? '显示 / 隐藏操作辅助' : 'Show / hide operation assist', 'assist-render', 'Shift'],
        [[['Ctrl', 'Z'], ['Ctrl', 'Y']], zh ? '撤销 / 重做（支持连按与长按）' : 'Undo / redo (tap rapidly or hold)'],
      ]],
      [zh ? '驾驶按键' : 'Driving keys', [
        [[['W'], ['↑']], zh ? '前进' : 'Forward', 'forward'],
        [[['S'], ['↓']], zh ? '后退' : 'Reverse', 'reverse'],
        [[['A'], ['←']], zh ? '左转' : 'Turn left', 'left'],
        [[['D'], ['→']], zh ? '右转' : 'Turn right', 'right'],
        [[[space]], zh ? '开火（录制与对战共用）' : 'Fire (shared with Play mode)', 'fire'],
      ]],
      [zh ? '录制与视图' : 'Capture & view', [
        [[['J']], zh ? '开始 / 停止实时录制' : 'Start / stop live recording', 'record'],
        [[['G']], zh ? '播放 / 暂停整个工程' : 'Play / pause entire project', 'playback'],
        [[['F']], zh ? '全屏 / 退出全屏' : 'Toggle fullscreen', 'fullscreen'],
        [[['Q']], zh ? '上一张地图' : 'Previous map', 'prev-map'],
        [[['E']], zh ? '下一张地图' : 'Next map', 'next-map'],
      ]],
      [zh ? '小键盘一体化（全功能单手操控）' : 'Numpad all-in-one controls', [
        [[[zh ? '小键盘 1–9' : 'Num 1–9']], zh ? '9 宫格直选方向（5 为无操作，如 9=↑→）' : '9-way grid move (5 = idle, e.g. 9 = ↑→)'],
        [[[zh ? '小键盘 +' : 'Num +']], zh ? '切换 / 组合射击（可与方向同时按下）' : 'Toggle / chord fire (hold with direction)'],
        [[[zh ? '小键盘 /' : 'Num /'], [zh ? '小键盘 *' : 'Num *']], zh ? '上一帧 / 下一帧（支持长按）' : 'Prev / next frame (hold to step)'],
        [[[zh ? '小键盘 .' : 'Num .']], zh ? '空操作跳过本帧 / 前进一帧' : 'Skip with idle frame / step next'],
        [[[zh ? '小键盘 -' : 'Num -']], zh ? '播放 / 暂停整个工程' : 'Play / pause entire project'],
        [[[zh ? '小键盘 回车' : 'Num Enter']], zh ? '采纳当前帧 AI 建议' : 'Apply current AI suggestion'],
      ], 'full'],
    ];
    this._shortcutGroups = shortcuts;
    const undoIcon = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M5.2 4.2 2.2 7.2l3 3M2.8 7.2h6.8a3.4 3.4 0 1 1 0 6.8H7.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const redoIcon = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M10.8 4.2 13.8 7.2l-3 3M13.2 7.2H6.4a3.4 3.4 0 1 0 0 6.8h2.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const assistIcon = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/><circle cx="5.5" cy="4.5" r="1.6" fill="var(--surface)" stroke="currentColor" stroke-width="1.35"/><circle cx="10.8" cy="8" r="1.6" fill="var(--surface)" stroke="currentColor" stroke-width="1.35"/><circle cx="6.8" cy="11.5" r="1.6" fill="var(--surface)" stroke="currentColor" stroke-width="1.35"/></svg>';
    const centerIcon = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M2.5 8h11M8 2.5v2.2M8 11.3v2.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="8" r="2.1" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
    const folderIcon = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.4h5.3A1.2 1.2 0 0 1 14 5.6v6.2a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8Z" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>';
    this.toolsRoot.innerHTML = `<button id="tas-library-toggle" class="tas-project-bar" type="button" aria-haspopup="dialog" aria-controls="tas-library" data-tip-head="${zh ? '管理与切换 TAS 工程' : 'Manage & switch TAS projects'}" data-tip-body="${zh ? '点击展开工程列表、导入导出与草稿恢复' : 'Click to switch projects, import/export, or restore drafts'}"><span id="tas-project-bar-tag" class="tas-project-bar-tag">${zh ? 'TAS工程' : 'TAS Project'}</span><span id="tas-project-pill-name" class="tas-project-bar-name"></span></button>`;
    const timelineColumns = this.timelineColgroupHtml();
    const liveMode = this.captureMode === 'live';
    const recordingControls = `
      <div class="tas-record-controls" role="group" aria-label="${zh ? '录制方式与设置' : 'Recording modes and options'}">
        <div class="tas-choice tas-segmented" role="group" aria-label="${w.recordMode}">
          <button type="button" data-capture-mode="frame" data-tip-head="${zh ? '逐帧录制' : 'Frame editing'}" data-tip-body="${zh ? '暂停状态下按方向键逐帧精调输入' : 'Edit inputs frame-by-frame while paused'}">${zh ? '逐帧' : 'Frame'}</button>
          <button type="button" data-capture-mode="live" data-tip-head="${zh ? '实时录制' : 'Live recording'}" data-tip-keys="J" data-tip-body="${zh ? '按实际流速边操作边写入时间轴' : 'Record live gameplay to the timeline'}">${zh ? '实时' : 'Live'}</button>
        </div>
        <div class="tas-record-mode-slots" id="tas-record-mode-slots" data-capture-mode="${liveMode ? 'live' : 'frame'}">
          <div class="tas-record-options" id="tas-frame-options" data-active="${liveMode ? '0' : '1'}" aria-hidden="${liveMode}"${liveMode ? ' inert' : ''}>
            <div class="tas-choice tas-segmented" role="group" aria-label="${zh ? '逐帧输入方式' : 'Frame input mode'}">
              <button type="button" data-frame-write="toggle" data-tip-head="${zh ? '切换按键' : 'Toggle inputs'}" data-tip-body="${zh ? '在已有按键上开关单个键，不覆盖其他键；按住 [[Shift]] 操作结束后留在当前帧' : 'Toggle individual keys on top of existing inputs; hold [[Shift]] to stay on the current frame'}">${zh ? '切换按键' : 'Toggle'}</button>
              <button type="button" data-frame-write="overwrite" data-tip-head="${zh ? '覆盖本帧' : 'Replace frame'}" data-tip-body="${zh ? '键盘组合整帧替换当前方输入，[[Del / Backspace]] 清空；按住 [[Shift]] 操作结束后留在当前帧' : 'Keyboard chords replace the whole frame; [[Del / Backspace]] clears; hold [[Shift]] to stay on frame'}">${zh ? '覆盖本帧' : 'Replace'}</button>
            </div>
            <button id="tas-auto-advance" type="button" aria-keyshortcuts="/" aria-pressed="${this.autoAdvance !== false}" data-tip-head="${autoStep}" data-tip-keys="/" data-tip-body="${zh ? '开启后，键盘写入新帧与已录帧均自动前进到下一帧；按住 [[Shift]] 操作结束后不步进' : 'Auto-step forward after keyboard input on both new and recorded frames; hold [[Shift]] to stay in place'}">${autoStep} <span id="tas-auto-state"></span></button>
            <button id="tas-auto-settle" type="button" aria-pressed="${!!this.autoSettle}" data-tip-head="${zh ? '自动生成结算帧' : 'Auto-fill settlement'}" data-tip-body="${zh ? '开启后，本局进入无操作结算期（对手阵亡且场上无子弹、双方阵亡或已结算）时自动生成结算帧至本局结束，不改变任何游戏逻辑，支持 [[Ctrl+Z]] 撤销' : 'Automatically fill neutral settlement frames once a round enters safe settlement; game logic is unchanged and undoable with [[Ctrl+Z]]'}">${zh ? '自动结算' : 'Auto-settle'} <span id="tas-auto-settle-state"></span></button>
          </div>
          <div class="tas-record-options" id="tas-live-options" data-active="${liveMode ? '1' : '0'}" aria-hidden="${!liveMode}"${liveMode ? '' : ' inert'}>
            <div class="tas-choice tas-segmented" role="group" aria-label="${zh ? '实时写入方式' : 'Live recording write mode'}">
              <button type="button" data-live-write="append" data-tip-head="${w.appendOnly}" data-tip-body="${zh ? '跳到末尾继续追加新帧，不覆盖旧内容' : 'Jump to the end and append new frames'}">${w.appendOnly}</button>
              <button type="button" data-live-write="overwrite" data-tip-head="${w.overwrite}" data-tip-body="${zh ? '从当前帧开始直接覆盖写入后续输入' : 'Overwrite inputs starting from the current frame'}">${w.overwrite}</button>
            </div>
            <button id="tas-record" class="tas-record-button" type="button" aria-keyshortcuts="J" aria-pressed="false" data-tip-head="${zh ? '开始 / 停止实时录制' : 'Start / stop live recording'}" data-tip-keys="J" data-tip-body="${zh ? '[[↑ ↓ ← → / W A S D]] 移动，[[空格]] 开火，再按 [[J]] 停止' : '[[↑ ↓ ← → / W A S D]] move, [[Space]] fire, [[J]] stop'}">${zh ? '录制' : 'Record'}</button>
          </div>
        </div>
      </div>`;
    const moveMatrixCells = MOVE_GRID_ORDER.map((moveIndex) => {
      const def = MOVE_COMBOS[moveIndex];
      const aria = zh ? def.zh : def.en;
      return `<button type="button" class="tas-move-cell" data-move-combo="${moveIndex}" aria-label="${aria}" aria-pressed="false">` +
        `<span class="tas-move-lead"><span class="tas-move-glyph">${def.arrow}</span><i class="tas-move-fire-req" aria-hidden="true"></i></span>` +
        `<span class="tas-move-meta"><em class="tas-move-tier-word"></em><b class="tas-move-score"></b></span>` +
        `</button>`;
    }).join('');
    const evalQuickSources = [
      { value: 'follow', label: zh ? '跟随AI' : 'Follow AI' },
      ...insertAlgorithmicSeparator(AI_CONTROLLERS.filter(model => model.tas !== false).map(({ id, name }) => ({ value: id, label: name }))),
      { value: 'off', label: zh ? '关闭辅助' : 'Assist off' },
    ];
    this.panelRoot.innerHTML = `
      <dialog id="tas-library" class="tas-dialog tas-anchored-dialog tas-project-dialog" aria-labelledby="tas-project-title">
        <input id="tas-file" type="file" accept=".json,application/json" hidden>
        <div class="tas-drop-overlay" id="tas-project-drop-overlay" aria-hidden="true">
          <strong>${zh ? '松开即可导入 TAS 工程 / 原版录像 (.json)' : 'Drop TAS project or replay (.json) to import'}</strong>
        </div>
        <div class="tas-help-heading tas-project-topbar">
          <div class="tas-project-title-wrap">
            <h2 id="tas-project-title">${zh ? '工程管理' : 'Project manager'}</h2>
            <span id="tas-project-storage-badge" class="tas-project-storage-badge"></span>
          </div>
          <div class="tas-project-heading-actions">
            <button id="tas-import" type="button" class="tas-project-head-btn" data-tip-head="${zh ? '导入工程文件' : 'Import project file'}" data-tip-body="${zh ? '导入 TAS 工程或原版录像 JSON，也支持直接拖入窗口' : 'Import TAS project or replay JSON (or drag & drop)'}">${zh ? '导入' : 'Import'}</button>
            <button id="tas-paste-import" type="button" class="tas-project-head-btn" data-tip-head="${zh ? '粘贴导入工程' : 'Paste & import'}" data-tip-body="${zh ? '直接读取剪贴板中的工程文件或 JSON 内容（窗口内支持 Ctrl+V）' : 'Import a copied project file or JSON from clipboard (or Ctrl+V)'}">${zh ? '粘贴' : 'Paste'}</button>
            <button id="tas-new" type="button" class="tas-project-new-btn" aria-label="${w.fresh}">+ ${zh ? '新建工程' : 'New'}</button>
            <form method="dialog"><button type="submit" aria-label="${zh ? '关闭工程管理' : 'Close project manager'}" autofocus>${CLOSE_X_SVG}</button></form>
          </div>
        </div>
        <section id="tas-project-meta" class="tas-project-current-card" aria-label="${zh ? '当前工程' : 'Current project'}">
          <div class="tas-project-current-head">
            <span class="tas-project-current-tag">${zh ? '当前打开' : 'Active'}</span>
            <input id="tas-project-name" type="text" maxlength="120" autocomplete="off" aria-label="${zh ? '工程名称' : 'Project name'}">
            <button id="tas-project-save" type="button" class="tas-project-save-btn">${zh ? '保存名称' : 'Rename'}</button>
          </div>
          <div class="tas-project-path-row">
            <p id="tas-project-path"></p>
            <button id="tas-project-reveal" type="button" class="tas-project-reveal" hidden data-tip-head="${zh ? '在文件夹内打开' : 'Reveal in folder'}" data-tip-body="${zh ? '在系统资源管理器中定位当前工程文件' : 'Reveal current project file in folder'}">${folderIcon}<span>${zh ? '打开文件夹' : 'Open folder'}</span></button>
          </div>
          <nav class="tas-project-current-actions" aria-label="${zh ? '当前工程操作' : 'Active project actions'}">
            <button id="tas-copy-project" type="button" data-tip-head="${zh ? '复制工程文件' : 'Copy project file'}" data-tip-body="${zh ? '将当前工程作为 .json 文件复制到系统剪贴板，可直接 Ctrl+V 发送或粘贴到文件夹' : 'Copy the current project as a .json file to clipboard'}">${zh ? '复制文件' : 'Copy file'}</button>
            <button id="tas-export" type="button" aria-haspopup="dialog" aria-controls="tas-export-dialog" data-tip-head="${zh ? '下载工程文件（支持勾选地图）' : 'Download project (.json, choose maps)'}" data-tip-body="${zh ? '可选择全部或部分地图下载为独立 .json 文件' : 'Download all or selected maps as a standalone .json file'}">${w.export}</button>
            <button id="tas-video-open" type="button" class="tas-project-render-btn" aria-haspopup="dialog" aria-controls="tas-video-dialog" data-tip-head="${zh ? '渲染视频（支持勾选地图）' : 'Render video (.webm, choose maps)'}" data-tip-body="${zh ? '可选择全部或部分地图渲染为高清 WebM 视频' : 'Render all or selected maps to WebM video'}">${w.videoExport}</button>
            <button id="tas-export-ranked" type="button" hidden>${zh ? '原版录像' : 'Original replay'}</button>
          </nav>
          <p id="tas-project-browser-note" class="tas-project-browser-note" hidden></p>
        </section>
        <div class="tas-project-filter-bar">
          <div id="tas-project-filters" class="tas-project-filters tas-segmented" role="tablist" aria-label="${zh ? '工程筛选' : 'Project filter'}">
            <button type="button" role="tab" data-project-filter="all" aria-selected="true">${zh ? '全部' : 'All'}</button>
            <button type="button" role="tab" data-project-filter="match" aria-selected="false">${zh ? '对战历史' : 'History'}</button>
            <button type="button" role="tab" data-project-filter="favorites" aria-selected="false">${zh ? '收藏' : 'Starred'}</button>
            <button type="button" role="tab" data-project-filter="archived" aria-selected="false">${zh ? '已归档' : 'Archived'}</button>
          </div>
          <input id="tas-project-search" type="search" class="tas-project-search" placeholder="${zh ? '搜索工程…' : 'Search…'}" autocomplete="off">
        </div>
        <button id="tas-project-list-toggle" type="button" class="tas-project-list-toggle" hidden></button>
        <div id="tas-project-list" class="tas-project-list" aria-label="${zh ? '本地工程' : 'Local projects'}"></div>
        <p id="tas-project-status" class="tas-note" role="status"></p>
        <div class="tas-file-row">
          <button id="tas-drafts" type="button">${w.drafts}</button>
          <span class="tas-project-drop-hint">${zh ? '右键管理 · 拖入或 Ctrl+V 导入' : 'Right-click to manage · Drop or Ctrl+V'}</span>
          <p id="tas-draft-status" class="tas-note" role="status"></p>
        </div>
        <div id="tas-draft-bar" class="tas-draft-bar" hidden>
          <div class="tas-draft-filters tas-segmented" role="tablist" aria-label="${zh ? '草稿筛选' : 'Draft filter'}">
            <button type="button" role="tab" data-draft-filter="current" aria-selected="true">${zh ? '当前工程' : 'Current'}</button>
            <button type="button" role="tab" data-draft-filter="all" aria-selected="false">${zh ? '全部草稿' : 'All drafts'}</button>
          </div>
          <button id="tas-draft-clear" type="button" class="tas-draft-clear">${zh ? '清理全部' : 'Clear all'}</button>
        </div>
        <div id="tas-draft-list" class="tas-draft-list" hidden></div>
      </dialog>
      <dialog id="tas-export-dialog" class="tas-dialog tas-export-dialog" aria-labelledby="tas-export-title">
        <div class="tas-help-heading">
          <div class="tas-export-head-title">
            <h2 id="tas-export-title">${zh ? '下载工程文件' : 'Download project'}</h2>
            <span id="tas-export-target-pill" class="tas-export-target-pill" hidden></span>
          </div>
          <button id="tas-export-back" type="button">${zh ? '返回' : 'Back'}</button>
        </div>
        <section class="tas-export-body" aria-label="${w.export}">
          <label class="tas-export-name-field">
            <span>${zh ? '下载文件名' : 'File name'}</span>
            <div class="tas-export-name-input-wrap">
              <input id="tas-export-name" type="text" maxlength="100" autocomplete="off" spellcheck="false">
              <span class="tas-export-ext">.json</span>
            </div>
          </label>
          <div class="tas-export-maps-section">
            <div class="tas-export-maps-head">
              <div class="tas-export-maps-meta">
                <span class="tas-export-maps-title">${zh ? '选择要包含的地图' : 'Select maps to include'} <b id="tas-export-maps-count"></b></span>
                <span class="tas-export-maps-tip">${zh ? '支持 Shift 连选范围' : 'Shift+click for range'}</span>
              </div>
              <div class="tas-export-maps-quick">
                <button type="button" data-export-maps-action="all" data-export-kind="project">${zh ? '全选' : 'All'}</button>
                <button type="button" data-export-maps-action="current" data-export-kind="project">${zh ? '仅当前图' : 'Current'}</button>
                <button type="button" data-export-maps-action="invert" data-export-kind="project">${zh ? '反选' : 'Invert'}</button>
              </div>
            </div>
            <div class="tas-export-select-bar" aria-hidden="true"><i id="tas-export-maps-fill"></i></div>
            <div id="tas-export-maps-grid" class="tas-export-maps-grid" role="group" aria-label="${zh ? '下载地图选择' : 'Maps to download'}"></div>
          </div>
          <div id="tas-export-scope-banner" class="tas-export-scope-banner" data-scope="all">
            <span class="tas-export-scope-dot" aria-hidden="true"></span>
            <span id="tas-export-note" class="tas-export-scope-text"></span>
          </div>
          <div id="tas-export-compat-warn" class="tas-export-compat-warn" hidden role="note">
            <span class="tas-export-compat-badge">${zh ? '版本兼容提醒' : 'Compatibility'}</span>
            <span id="tas-export-compat-text" class="tas-export-compat-text"></span>
          </div>
          <div class="tas-export-footer-row">
            <label class="tas-video-audio" id="tas-export-slots-wrap"><input id="tas-export-slots" type="checkbox"${exportIncludeSlots ? ' checked' : ''}> ${zh ? '附带快存槽位（仅全部地图时生效）' : 'Include save slots (all maps only)'}</label>
            <button id="tas-export-start" type="button" class="tas-dialog-confirm">${zh ? '下载工程' : 'Download .json'}</button>
          </div>
          <p id="tas-export-status" class="tas-note" role="status"></p>
        </section>
      </dialog>
      <dialog id="tas-video-dialog" class="tas-dialog tas-export-dialog" aria-labelledby="tas-video-title">
        <div class="tas-help-heading">
          <div class="tas-export-head-title">
            <h2 id="tas-video-title">${zh ? '渲染视频' : 'Render video'}</h2>
            <span id="tas-video-target-pill" class="tas-export-target-pill" hidden></span>
          </div>
          <button id="tas-video-back" type="button" autofocus>${zh ? '返回' : 'Back'}</button>
        </div>
        <section class="tas-video-export tas-export-body" aria-label="${w.videoExport}">
          <label class="tas-export-name-field">
            <span>${zh ? '视频文件名' : 'Video file name'}</span>
            <div class="tas-export-name-input-wrap">
              <input id="tas-video-name" type="text" maxlength="100" autocomplete="off" spellcheck="false">
              <span class="tas-export-ext">.webm</span>
            </div>
          </label>
          <div class="tas-export-maps-section">
            <div class="tas-export-maps-head">
              <div class="tas-export-maps-meta">
                <span class="tas-export-maps-title">${zh ? '选择要渲染的地图' : 'Select maps to render'} <b id="tas-video-maps-count"></b></span>
                <span class="tas-export-maps-tip">${zh ? '支持 Shift 连选范围' : 'Shift+click for range'}</span>
              </div>
              <div class="tas-export-maps-quick">
                <button type="button" data-export-maps-action="all" data-export-kind="video">${zh ? '全选' : 'All'}</button>
                <button type="button" data-export-maps-action="current" data-export-kind="video">${zh ? '仅当前图' : 'Current'}</button>
                <button type="button" data-export-maps-action="invert" data-export-kind="video">${zh ? '反选' : 'Invert'}</button>
              </div>
            </div>
            <div class="tas-export-select-bar" aria-hidden="true"><i id="tas-video-maps-fill"></i></div>
            <div id="tas-video-maps-grid" class="tas-export-maps-grid" role="group" aria-label="${zh ? '渲染地图选择' : 'Maps to render'}"></div>
          </div>
          <div id="tas-video-scope-banner" class="tas-export-scope-banner" data-scope="all">
            <span class="tas-export-scope-dot" aria-hidden="true"></span>
            <span id="tas-video-note" class="tas-export-scope-text">${w.videoInfo}</span>
          </div>
          <div class="tas-video-row">
            ${pickerMarkup({ id: 'tas-video-resolution', label: w.videoResolution, compact: true, value: videoResolution,
              options: Object.keys(VIDEO_RESOLUTIONS).map(value => ({ value, label: value })) })}
            ${pickerMarkup({ id: 'tas-video-fps', label: w.videoFrameRate, compact: true, value: videoFrameRate,
              options: VIDEO_FRAME_RATES.map(value => ({ value, label: `${value} fps` })) })}
            <label class="tas-video-audio"><input id="tas-video-audio" type="checkbox" aria-describedby="tas-video-note"${videoAudio ? ' checked' : ''}> ${w.videoAudio}</label>
            <button id="tas-video-start" type="button" class="tas-dialog-confirm" aria-describedby="tas-video-note">${zh ? '开始渲染' : 'Start render'}</button>
          </div>
          <div id="tas-video-job" class="tas-video-row" hidden>
            <progress id="tas-video-progress" aria-label="${w.videoExport}"></progress>
            <button id="tas-video-cancel" type="button">${w.videoCancel}</button>
          </div>
          <p id="tas-video-status" class="tas-note" role="status"></p>
          <div id="tas-video-saved" class="tas-video-saved" hidden>
            <code id="tas-video-saved-path" class="tas-video-saved-path"></code>
            <div class="tas-video-saved-actions">
              <button id="tas-video-reveal" type="button">${zh ? '打开文件夹' : 'Open folder'}</button>
              <button id="tas-video-save-copy" type="button">${zh ? '另存一份' : 'Save copy'}</button>
            </div>
          </div>
        </section>
      </dialog>
      <dialog id="tas-assist-dialog" class="tas-dialog tas-anchored-dialog tas-assist-dialog" aria-labelledby="tas-assist-title">
        <div class="tas-help-heading">
          <div class="tas-assist-heading-title">
            <h2 id="tas-assist-title">${zh ? '操作辅助' : 'Operation Assist'}</h2>
            <label class="tas-switch tas-switch-master" data-tip-head="${zh ? '操作辅助总开关' : 'Toggle operation assist'}" data-tip-keys="Shift+I" data-tip-body="${zh ? '关闭后隐藏操作面板、时间轴与地图上的辅助提示，保留已算缓存' : 'Hide all assist readouts while keeping computed cache'}"><input id="tas-assist-render" type="checkbox" aria-label="${zh ? '操作辅助总开关' : 'Toggle operation assist'}"${this.assist.render ? ' checked' : ''}><span class="tas-switch-track" aria-hidden="true"></span></label>
            <span id="tas-assist-progress" class="tas-assist-progress"></span>
          </div>
          <form method="dialog"><button type="submit" aria-label="${zh ? '关闭操作辅助' : 'Close operation assist'}" autofocus>${CLOSE_X_SVG}</button></form>
        </div>
        <section class="tas-assist-form">
          <div class="tas-assist-switches">
            <label class="tas-switch"><input id="tas-assist-enabled" type="checkbox"${this.assist.enabled ? ' checked' : ''}><span class="tas-switch-track" aria-hidden="true"></span><span>${zh ? '实时计算' : 'Live compute'}</span></label>
            <label class="tas-switch" data-tip-head="${zh ? '权重评分' : 'Weight scoring'}" data-tip-body="${zh ? '开启后显示 9 档走位分级、独立射击评分与复盘统计\n关闭后仅展示推荐按键' : 'Show 9-tier move grades, separate fire scores & review stats\nTurn off to show recommended keys only'}"><input id="tas-assist-score" type="checkbox"${this.assist.surfaces?.score !== false ? ' checked' : ''}><span class="tas-switch-track" aria-hidden="true"></span><span>${zh ? '权重评分' : 'Scores'}</span></label>
            <button id="tas-assist-recalc" type="button" class="tas-assist-recalc">${zh ? '重新计算' : 'Recalculate'}</button>
          </div>
          <div class="tas-assist-row">
            <span class="tas-assist-field-label">${zh ? '显示位置' : 'Surfaces'}</span>
            <div class="tas-assist-surfaces" role="group" aria-label="${zh ? '显示位置' : 'Assist surfaces'}">
              ${[['pad', zh ? '操作面板' : 'Control deck'], ['timeline', zh ? '时间轴' : 'Timeline'], ['canvas', zh ? '地图标识' : 'Map overlay']].map(([key, label]) =>
                `<label class="tas-assist-chip"><input type="checkbox" data-assist-surface="${key}"${this.assist.surfaces?.[key] ? ' checked' : ''}><span>${label}</span></label>`).join('')}
            </div>
          </div>
          <div class="tas-assist-row">
            <span class="tas-assist-field-label">${zh ? '建议模式' : 'Advice'}</span>
            <div class="tas-assist-scope" role="group" aria-label="${zh ? '建议模式' : 'Advice mode'}">
              <button type="button" data-assist-mode="frame" aria-pressed="${String((this.assist.mode ?? 'frame') === 'frame')}" data-tip-head="${zh ? '逐帧评价' : 'Per-frame'}" data-tip-body="${zh ? '每一帧独立基于已录制的真实状态给出建议与评分' : 'Evaluate every frame independently against the recorded state'}">${zh ? '逐帧评价' : 'Per-frame'}</button>
              <button type="button" data-assist-mode="rollout" aria-pressed="${String(this.assist.mode === 'rollout')}" data-tip-head="${zh ? '连续建议' : 'Continuous rollout'}" data-tip-body="${zh ? '按 AI 推荐动作向下连续推演\n逐帧按 [[Tab]] 采纳不会清空后续预测' : 'Roll AI recommendations continuously forward\nPressing [[Tab]] preserves precomputed future frames'}">${zh ? '连续建议' : 'Continuous'}</button>
            </div>
          </div>
          <div class="tas-collapse-box tas-rollout-collapse" id="tas-rollout-row" data-collapsed="${this.assist.mode === 'rollout' ? '0' : '1'}">
            <div class="tas-collapse-inner">
              <div class="tas-assist-row tas-rollout-row">
                <span class="tas-assist-field-label">${zh ? '连续起点' : 'Anchor'}</span>
                <div class="tas-rollout-controls">
                  <div class="tas-assist-scope" role="group" aria-label="${zh ? '连续建议起点' : 'Rollout anchor'}">
                    <button type="button" data-rollout-anchor="first_diff" aria-pressed="${String((this.assist.rolloutAnchor ?? 'first_diff') === 'first_diff')}" data-tip-head="${zh ? '自动首个分歧帧' : 'First divergence'}" data-tip-body="${zh ? '自动从首个与 AI 建议不一致的帧开始向下连续预测' : 'Automatically start rollout from the first frame diverging from AI intent'}">${zh ? '首个分歧帧' : 'First diff'}</button>
                    <button type="button" data-rollout-anchor="cursor" aria-pressed="${String(this.assist.rolloutAnchor === 'cursor')}" data-tip-head="${zh ? '从当前帧开始' : 'From current frame'}" data-tip-body="${zh ? '固定从选定帧向下连续推演，采纳后起点随之顺延' : 'Start continuous rollout from the chosen frame and advance as you accept'}">${zh ? '当前帧' : 'Current'}</button>
                  </div>
                  <button id="tas-rollout-reanchor" type="button" class="tas-rollout-reanchor" data-tip-head="${zh ? '从当前帧重新开始推演' : 'Re-anchor rollout here'}" data-tip-body="">${zh ? '设为起点' : 'Set here'}</button>
                </div>
              </div>
            </div>
          </div>
          <div class="tas-assist-row">
            <span class="tas-assist-field-label">${zh ? '显示范围' : 'Scope'}</span>
            <div class="tas-assist-scope" role="group" aria-label="${zh ? '显示范围' : 'Render scope'}">
              ${assistScopes.map(({ value, label }) =>
                `<button type="button" data-assist-scope="${value}" aria-pressed="${String(this.assist.scope === value)}">${label}</button>`).join('')}
            </div>
          </div>
          <div class="tas-assist-sources" data-roles-swapped="${this.isRedSeat(1) ? '1' : '0'}">
            ${this.displaySeatOrder().map(seat => `
              <div class="tas-assist-source-card">
                <div class="tas-assist-source-head">
                  <span class="tas-assist-seat-tag${this.isRedSeat(seat) ? ' tas-red' : ''}" data-seat-role-tag="${seat}">${this.seatRoleName(seat)}</span>
                  <span id="tas-assist-effective-${seat}" class="tas-assist-effective"></span>
                </div>
                ${pickerMarkup({ id: `tas-assist-source-${seat}`, label: '', compact: true, value: this.assist.sources[seat], options: assistSources, theme: this.seatRole(seat) })}
              </div>
            `).join('')}
          </div>
          <div class="tas-autoload-section" id="tas-autoload-section">
            <div class="tas-autoload-head">
              <button id="tas-autoload-toggle" type="button" class="tas-disclosure tas-autoload-disclosure" aria-expanded="${!!this.autoLoadExpanded}" aria-controls="tas-autoload-collapse">${zh ? '启动默认加载模型' : 'Startup auto-load models'}</button>
              <span id="tas-autoload-summary" class="tas-autoload-summary"></span>
              <div class="tas-autoload-head-actions">
                <button id="tas-autoload-reset" type="button" class="tas-autoload-mini">${zh ? '恢复默认' : 'Defaults'}</button>
                <button id="tas-autoload-library" type="button" class="tas-autoload-mini">${zh ? '模型库' : 'Library'}</button>
              </div>
            </div>
            <div id="tas-autoload-collapse" class="tas-collapse-box" data-collapsed="${this.autoLoadExpanded ? '0' : '1'}">
              <div class="tas-collapse-inner">
                <div id="tas-autoload-chips" class="tas-autoload-chips" role="group" aria-label="${zh ? '启动默认加载模型' : 'Startup auto-load models'}"></div>
              </div>
            </div>
          </div>
          <p class="tas-note">${zh ? `按 ${renderKeyComboHtml('Tab')} 一键采纳建议（开启自动步进可连按顺延），${renderKeyComboHtml('Shift+I')} 快速显隐，设置自动保存。` : `Press ${renderKeyComboHtml('Tab')} to adopt advice (tap continuously with Auto-step on), ${renderKeyComboHtml('Shift+I')} to toggle visibility.`}</p>
        </section>
      </dialog>
      <dialog id="tas-new-dialog" class="tas-dialog tas-new-dialog" aria-labelledby="tas-new-title">
        <div class="tas-help-heading">
          <h2 id="tas-new-title">${w.fresh}</h2>
          <form method="dialog"><button type="submit" aria-label="${w.cancel}">${CLOSE_X_SVG}</button></form>
        </div>
        <p id="tas-new-note"></p>
        <form id="tas-new-form" class="tas-new-form">
          <label class="tas-project-name">${zh ? '工程名称' : 'Project name'}
            <input id="tas-new-name" type="text" maxlength="120" placeholder="${zh ? '未命名工程' : 'Untitled project'}" autocomplete="off" autofocus>
          </label>
          <div class="tas-new-pickers">
            ${pickerMarkup({ id: 'tas-new-red', label: w.red, options, value: controllers[0], theme: 'red' })}
            ${pickerMarkup({ id: 'tas-new-black', label: w.black, options, value: controllers[1], theme: 'black' })}
          </div>
          <p id="tas-new-status" class="tas-note error" role="status"></p>
          <div class="tas-dialog-actions">
            <button id="tas-new-cancel" type="button">${w.cancel}</button>
            <button type="submit" class="tas-dialog-confirm">${zh ? '创建工程' : 'Create project'}</button>
          </div>
        </form>
      </dialog>
      <div class="tas-heading">
        <h2 class="tas-timeline-title">${w.timeline}</h2>
        <div class="tas-map-controls">
          <nav id="tas-map-picker" class="tas-map-strip" aria-label="${w.map}"></nav>
          <form id="tas-seed-controls" class="tas-map-seed">
            <label class="tas-seed" id="tas-seed-wrap"><span>${w.seed}</span><input id="tas-seed" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" spellcheck="false" placeholder="${zh ? '旧版序列' : 'Legacy sequence'}"></label>
            <button id="tas-copy-seed" type="button" class="tas-seed-copy" aria-label="${zh ? '复制地图种子' : 'Copy map seed'}" data-tip-head="${zh ? '一键复制地图种子' : 'Copy map seed'}" data-tip-body="${zh ? '点击复制当前地图种子到剪贴板' : 'Copy the active map seed to clipboard'}"><svg class="tas-seed-copy-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5"/><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2"/></svg><svg class="tas-seed-check-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4l3.1 3.1 6.5-6.8"/></svg></button>
            <button id="tas-random-seed" type="button" class="tas-seed-dice" aria-label="${zh ? '随机地图（自动应用）' : 'Random map (auto-apply)'}" data-tip-head="${zh ? '随机地图（自动应用）' : 'Random map (auto-apply)'}" data-tip-body="${zh ? '点击掷骰立即生成并应用新地图（遵循当前地图生成逻辑与地图色设置）' : 'Roll and immediately apply a new map using the active generation mode & map colour settings'}"><svg viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true"><polygon points="9,1.8 15.2,5.3 9,8.8 2.8,5.3" fill="currentColor" fill-opacity="0.16" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><polygon points="2.8,5.3 9,8.8 9,16.1 2.8,12.6" fill="currentColor" fill-opacity="0.34" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><polygon points="15.2,5.3 9,8.8 9,16.1 15.2,12.6" fill="currentColor" fill-opacity="0.06" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><circle cx="9" cy="5.3" r="1.05" fill="currentColor"/><circle cx="5.2" cy="9.3" r="0.82" fill="currentColor"/><circle cx="6.8" cy="12.2" r="0.82" fill="currentColor"/><circle cx="11.2" cy="10.0" r="0.78" fill="currentColor"/><circle cx="12.2" cy="11.3" r="0.78" fill="currentColor"/><circle cx="13.2" cy="12.6" r="0.78" fill="currentColor"/></svg></button>
            <button id="tas-edit-map" type="button" data-tip-head="${zh ? '编辑当前地图' : 'Edit current map'}" data-tip-body="${zh ? '打开轻量地图编辑器，直接修改当前地图墙体、地板、出生点与配色' : 'Open the compact editor to modify this map’s walls, tiles, spawns & colours'}">${zh ? '编辑' : 'Edit'}</button>
            <button id="tas-apply-seed" type="submit" hidden data-tip-head="${w.applySeed}" data-tip-body="${zh ? '按输入的种子重新生成本张地图，保留已录输入' : 'Regenerate this map with the entered seed while keeping inputs'}">${w.applySeed}</button>
            <div id="tas-map-gen-wrap" class="tas-map-gen-wrap" data-tip-head="${zh ? '地图池 / 分组' : 'Map pool / group'}" data-tip-body="${zh ? '默认使用随机种子，也可直接选择「地图」页的分组按顺序或随机抽图，或一键应用单张自制地图' : 'Use random seeds, draw sequentially or randomly from a saved map group, or apply a single custom map'}">${pickerMarkup({ id: 'tas-map-gen-mode', label: zh ? '地图池' : 'Map pool', compact: true, value: this.hooks.getMapGenSource?.() ?? 'seed', options: [{ value: 'seed', label: zh ? '随机种子' : 'Random seed' }, { value: '__manage__', label: zh ? '管理地图与分组…' : 'Manage maps & groups…' }] })}</div>
            <button id="tas-map-gen-order" type="button" class="tas-map-gen-order" aria-pressed="false" hidden></button>
          </form>
        </div>
      </div>
      <p id="tas-map-info" class="tas-note"></p>
      <div id="tas-readonly-banner" class="tas-readonly-banner" role="status" hidden>
        <span class="tas-readonly-badge">${zh ? '只读录像' : 'Read-only replay'}</span>
        <span class="tas-readonly-text">${zh ? '未含 TAS 标识：仅可浏览时间线、查看 AI 评价与渲染无 TAS 标识视频；如需修改将转为 TAS 工程。' : 'No TAS flag: browse timeline, view AI eval, and render video without the TAS badge; editing converts to a TAS project.'}</span>
        <button id="tas-convert-to-tas" type="button" class="tas-convert-btn">${zh ? '转为 TAS 工程' : 'Convert to TAS'}</button>
      </div>
      <section class="tas-deck-card" data-tas-zone="timeline">
        <div class="tas-deck-header">
          <div class="tas-deck-header-left">
            <button id="tas-deck-toggle" type="button" class="tas-disclosure" aria-expanded="${this.deckOpen !== false}" aria-controls="tas-tactical-deck" data-tip-head="${zh ? '展开 / 收起当前帧评价' : 'Show / hide current-frame evaluation'}" data-tip-body="${zh ? '查看当前帧的走位、射击评分与建议操作' : 'See movement & fire ratings and suggested input'}">${zh ? '评价' : 'Eval'}</button>
            <div class="tas-deck-eval-picker" data-tip-head="${zh ? '一键切换评价 AI' : 'Switch evaluating AI'}" data-tip-body="${zh ? '为当前编辑方切换走位、射击评分与建议来源' : 'Pick the AI that scores & guides the active side'}">
              ${pickerMarkup({ id: 'tas-deck-eval-source', label: zh ? '评价' : 'Eval', compact: true, value: this.assist.sources[this.editSeat === 1 ? 1 : 0] ?? DEFAULT_ASSIST_SOURCE, options: evalQuickSources })}
            </div>
            <button id="tas-assist-open" class="tas-assist-btn tas-icon-text-btn" type="button" aria-haspopup="dialog" aria-controls="tas-assist-dialog" data-tip-head="${zh ? '操作辅助设置' : 'Operation assist settings'}" data-tip-keys="Shift+I" data-tip-body="${zh ? '配置建议模式、权重评分、显示位置与双方来源' : 'Configure advice mode, scoring, surfaces & seat sources'}">${assistIcon}<span>${zh ? '操作辅助' : 'Assist'}</span></button>
          </div>
          <div class="tas-deck-header-mid">
            ${recordingControls}
          </div>
          <div class="tas-deck-header-right">
            <button id="tas-override" type="button" class="tas-resume-ai" hidden data-tip-head="${w.resumeAi}" data-tip-body="${zh ? '取消当前帧人工接管，交还给原 AI 控制' : 'Release manual override and return this frame to AI'}"></button>
          </div>
        </div>
        <div id="tas-deck-collapse" class="tas-collapse-box tas-deck-collapse" data-collapsed="${this.deckOpen === false ? '1' : '0'}">
          <div class="tas-collapse-inner">
            <div class="tas-deck-surface">
              <div id="tas-tactical-deck" class="tas-tactical-deck tas-keypad" aria-label="${zh ? '当前帧走位与射击操作面板' : 'Current frame movement & fire panel'}">
                <div class="tas-move-panel">
                  <div class="tas-tactical-subhead">
                    <span class="tas-tactical-caption">${zh ? '走位' : 'Move'}</span>
                    <span id="tas-move-summary" class="tas-tactical-pill"></span>
                  </div>
                  <div id="tas-move-matrix" class="tas-move-matrix" role="group" aria-label="${zh ? '9 种位移与旋转组合' : '9 movement and turn combinations'}">${moveMatrixCells}</div>
                </div>
                <div class="tas-fire-column">
                  <div class="tas-fire-block">
                    <div class="tas-tactical-subhead">
                      <span class="tas-tactical-caption">${zh ? '射击' : 'Fire'}</span>
                      <span id="tas-fire-badge" class="tas-tactical-pill"></span>
                    </div>
                    <div id="tas-fire-pair" class="tas-fire-pair" role="group" aria-label="${zh ? '射击状态选择' : 'Fire state'}">
                      <button id="tas-fire-off" type="button" class="tas-fire-choice" data-fire-choice="0" aria-pressed="true">
                        <span class="tas-fire-choice-name">${zh ? '停火' : 'Hold'}</span>
                        <span class="tas-fire-choice-meta"><em id="tas-fire-off-word"></em><b id="tas-fire-off-score"></b></span>
                      </button>
                      <button id="tas-fire-on" type="button" class="tas-fire-choice" data-fire-choice="1" aria-keyshortcuts="Space" aria-pressed="false">
                        <span class="tas-fire-choice-name">${zh ? '开火' : 'Fire'}</span>
                        <span class="tas-fire-choice-meta"><em id="tas-fire-on-word"></em><b id="tas-fire-on-score"></b></span>
                      </button>
                    </div>
                    <div id="tas-fire-meter" class="tas-fire-meter" data-empty="1">
                      <span id="tas-fire-prob-label"></span>
                      <div class="tas-fire-bar"><i id="tas-fire-bar-fill"></i></div>
                    </div>
                  </div>
                  <div class="tas-verdict-block">
                    <div class="tas-verdict-strip">
                      <div id="tas-tactical-detail" class="tas-tactical-detail"></div>
                      <button id="tas-pad-intent" type="button" class="tas-assist-badge tas-verdict-apply" hidden></button>
                    </div>
                    <div id="tas-review-win" class="tas-review-win" data-empty="1">
                      <span id="tas-review-win-label">${zh ? '胜率' : 'Win'}</span>
                      <span class="tas-win-meter" aria-hidden="true"><i id="tas-review-win-fill"></i></span>
                      <b id="tas-review-win-delta" class="tas-win-delta" data-sign="zero">—</b>
                      <b id="tas-review-win-pct" class="tas-percent-number">--%</b>
                    </div>
                  </div>
                </div>
              </div>
              <div id="tas-review-collapse" class="tas-collapse-box tas-review-collapse" data-collapsed="1">
                <div class="tas-collapse-inner">
                  <div id="tas-review-bar" class="tas-review-bar" hidden>
                    <span id="tas-review-summary" class="tas-review-summary"></span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
      ${this.$?.('tas-eval-popover') ? '' : `<div id="tas-eval-popover" class="tas-eval-popover" popover="manual" role="tooltip" aria-hidden="true">
        <div class="tas-eval-pop-title">
          <strong id="tas-eval-pop-head"></strong>
          <span id="tas-eval-pop-keys" class="tas-tip-keys" hidden></span>
        </div>
        <span id="tas-eval-pop-body"></span>
      </div>`}
      <div class="tas-round-info" data-tas-zone="timeline">
        <button id="tas-transport-toggle" class="tas-disclosure" type="button" aria-expanded="${!!this.transportOpen}" aria-controls="tas-transport-drawer" data-tip-head="${zh ? '展开 / 收起播放与跳帧工具' : 'Expand / collapse playback & jump tools'}" data-tip-keys="G / < / >" data-tip-body="${zh ? '展开本局播放、指定跳帧与倍速控件' : 'Toggle round playback, jump-to-frame & speed controls'}">${zh ? '播放' : 'Play'}</button>
        <div class="tas-round-scroll">
          <div id="tas-milestones" class="tas-milestones"></div>
        </div>
        <div class="tas-round-actions" id="tas-round-actions">
          <!-- One fixed slot holds both delete affordances. Swapping between
               them cross-fades inside the slot and animates the slot's own
               width, so neither the quick-advance button nor the delete button
               ever jumps sideways. -->
          <div id="tas-delete-slot" class="tas-delete-slot">
            <button id="tas-trim-after" class="tas-trim-btn" type="button" hidden aria-keyshortcuts="Control+Delete Control+Backspace" data-tip-head="${zh ? '删除此帧及之后' : 'Delete this frame and after'}" data-tip-keys="Ctrl+Del" data-tip-keys-alt="Backspace" data-tip-body="${zh ? '把当前帧及之后的已录帧一起转为灰色残影参考（可沿用自动步进重录），按 [[Shift+Enter]] 采纳原操作，[[Ctrl+Z]] 随时撤销' : 'Turn this frame and everything after it into grey ghost rows; press [[Shift+Enter]] to re-adopt or [[Ctrl+Z]] to undo'}">${zh ? '删除' : 'Delete'}</button>
            <div id="tas-ghost-controls" class="tas-ghost-controls" hidden>
              <button id="tas-ghost-restore" class="tas-ghost-btn" type="button" data-tip-head="${zh ? '恢复剩余灰色残影帧' : 'Restore remaining ghost frames'}" data-tip-body="${zh ? '将下方灰色残影重新恢复为正式已录帧（支持 [[Ctrl+Z]] 撤销）' : 'Restore the greyed ghost trail back into recorded frames'}">${zh ? '恢复残影' : 'Restore'}</button>
              <button id="tas-ghost-clear" class="tas-ghost-clear" type="button" aria-label="${zh ? '清除灰色残影' : 'Clear ghost frames'}" data-tip-head="${zh ? '清除灰色残影' : 'Clear ghost trail'}" data-tip-body="${zh ? '隐藏下方灰色参考行，不影响已录帧' : 'Dismiss the grey reference rows without affecting recorded frames'}">${CLOSE_X_SVG}</button>
            </div>
          </div>
          <button id="tas-quick-advance" class="tas-quick-advance" type="button" data-mode="idle" data-tip-head="${zh ? '空操作进入下一帧' : 'Idle next frame'}" data-tip-keys="> / 小键盘 *" data-tip-body="${zh ? '本帧不做任何操作写入空帧并前进；本局结束后点击进入下一局' : 'Advance one idle frame; click to enter next round once settled'}">${zh ? '空操作下一帧 →' : 'Idle next →'}</button>
        </div>
      </div>
      <div id="tas-transport-drawer" class="tas-collapse-box tas-transport-collapse" data-collapsed="${this.transportOpen ? '0' : '1'}" data-tas-zone="timeline">
        <div class="tas-collapse-inner">
          <div class="tas-transport">
            <div class="tas-playback-actions tas-button-group" role="group" aria-label="${roundPlayback}">
              <button id="tas-first" type="button" aria-label="${w.first}" data-tip-head="${w.first}" data-tip-body="">|←</button>
              <button id="tas-back" type="button" aria-label="${w.back}" aria-keyshortcuts=", NumpadDivide" data-tip-head="${w.back}" data-tip-keys="${zh ? '< / 小键盘 /' : '< / Num /'}" data-tip-body="">←</button>
              <button id="tas-play" class="tas-play-button" type="button" data-tip-head="${roundPlayback}" data-tip-body="">${w.play}</button>
              <button id="tas-next" type="button" aria-label="${w.next}" aria-keyshortcuts=". NumpadMultiply NumpadDecimal" data-tip-head="${w.next}" data-tip-keys="${zh ? '> / 小键盘 *' : '> / Num *'}" data-tip-body="">→</button>
              <button id="tas-end" type="button" aria-label="${w.end}" data-tip-head="${w.end}" data-tip-body="">→|</button>
            </div>
            <div class="tas-round-scrubber">
              <label class="tas-frame-field" aria-label="${w.frame}"><input id="tas-frame" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" spellcheck="false" role="spinbutton" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0" value="0"></label>
              <div id="tas-round-track" class="tas-round-track tas-scrub-track">
                <div class="tas-round-rail" aria-hidden="true"><span class="tas-round-fill"></span></div>
                <div class="tas-scrub-thumb-layer" aria-hidden="true"><span class="tas-scrub-thumb-pos"><span class="tas-scrub-thumb"></span></span></div>
                <input id="tas-round-range" data-tas-zone="timeline" type="range" min="0" max="0" value="0" step="1" aria-label="${zh ? '本局进度' : 'Round timeline'}">
              </div>
              <span id="tas-length" class="tas-round-max">0</span>
            </div>
            ${pickerMarkup({ id: 'tas-speed', label: w.speed, compact: true, value: this.speed, options: speedOptions })}
          </div>
          <div class="tas-transport-tools">
            <div class="tas-frame-edit-group tas-button-group" role="group" aria-label="${zh ? '单帧插入与删除' : 'Single-frame edit'}">
              <button id="tas-insert-frame" type="button" data-tip-head="${zh ? '插入空帧' : 'Insert blank frame'}" data-tip-keys="Insert" data-tip-body="${zh ? '在当前帧前插入 1 帧空操作，后续已录帧自动顺延（支持 Ctrl+Z 撤销）' : 'Insert one blank frame before cursor, shifting later frames forward (Ctrl+Z to undo)'}">${zh ? '+ 插空帧' : '+ Insert'}</button>
              <button id="tas-remove-frame" type="button" data-tip-head="${zh ? '删除单帧' : 'Delete single frame'}" data-tip-body="${zh ? '仅删除当前这一帧，后续已录帧自动前移 1 帧（区别于截断后续；支持 Ctrl+Z 撤销）' : 'Remove only the current frame and pull later frames back by 1 (Ctrl+Z to undo)'}">${zh ? '− 删单帧' : '− Del 1f'}</button>
            </div>
            <div id="tas-quick-slots" class="tas-quick-slots" role="group" aria-label="${zh ? '快存槽位' : 'Quick-save slots'}">
              <span class="tas-quick-slots-label">${zh ? '快存' : 'Slots'}</span>
              ${['s1', 's2', 's3', 's4'].map((slotId, i) =>
                `<button type="button" class="tas-slot-pill" data-quick-slot="${slotId}" data-filled="0" data-tip-head="${zh ? `快存槽 S${i + 1}` : `Quick slot S${i + 1}`}" data-tip-body="${zh ? '空槽点击立即存盘；已有存档时点击读档，Shift+点击或右键覆盖存盘' : 'Click to save when empty or load when filled; Shift+click or right-click to overwrite'}">S${i + 1}</button>`
              ).join('')}
            </div>
          </div>
        </div>
      </div>
      <div id="tas-timeline-shell" class="tas-timeline-shell" data-center-locked="${this.centerFollow ? '1' : '0'}" data-active-seat="${this.editSeat === 1 ? '1' : '0'}" data-active-role="${this.seatRole(this.editSeat === 1 ? 1 : 0)}" style="--tas-row-height:${TIMELINE_ROW_HEIGHT}px">
        <div id="tas-header-history" class="tas-header-history tas-history-actions tas-button-group" role="group" aria-label="${zh ? '编辑历史' : 'Edit history'}">
          <button id="tas-undo" class="tas-icon-text-btn" type="button" aria-keyshortcuts="Control+Z Meta+Z" data-tip-head="${w.undo}" data-tip-keys="Ctrl+Z" data-tip-body="${zh ? '撤回上一次时间轴或参数修改' : 'Undo the previous timeline edit'}">${undoIcon}<span>${w.undo}</span></button>
          <button id="tas-redo" class="tas-icon-text-btn" type="button" aria-keyshortcuts="Control+Y Control+Shift+Z Meta+Y Meta+Shift+Z" data-tip-head="${w.redo}" data-tip-keys="Ctrl+Y" data-tip-body="${zh ? '重做已撤销的操作' : 'Redo the undone edit'}">${redoIcon}<span>${w.redo}</span></button>
        </div>
        <div class="tas-playhead-viewport" aria-hidden="true">
          <div class="tas-center-playhead"><span class="tas-playhead-arrow">▸</span></div>
        </div>
        <div id="tas-timeline-header" class="tas-table-header" data-tas-zone="timeline">
          <table class="tas-table">
            ${timelineColumns}
            ${this.timelineTheadHtml()}
          </table>
        </div>
        <div id="tas-timeline" class="tas-table-wrap" tabindex="0" data-tas-zone="timeline" role="region" aria-label="${w.timeline}">
          <table class="tas-table">
            ${timelineColumns}
            <tbody id="tas-rows"></tbody>
          </table>
          <div id="tas-empty-quickstart" class="tas-empty-quickstart" hidden>
            <div class="tas-qs-head">${zh ? '3 步快速开始录制 TAS' : '3 steps to start recording TAS'}</div>
            <ol class="tas-qs-steps">
              <li><b>${zh ? '输入首帧' : 'Record frame'}</b><span>${zh ? '按方向键 / 小键盘 1–9 选走位、+ 开火，松开自动步进；或点右上方「空操作下一帧」。' : 'Press arrows / Numpad 1–9 to steer (+ to fire), release to advance, or click Idle next.'}</span></li>
              <li><b>${zh ? '开启辅助' : 'Use AI assist'}</b><span>${zh ? '打开上方「评价 / 操作辅助」查看评分，按 Tab 一键采纳推荐操作。' : 'Open Eval / Assist above to inspect ratings and press Tab to adopt AI advice.'}</span></li>
              <li><b>${zh ? '微调与导出' : 'Refine & export'}</b><span>${zh ? '滚轮切帧、Ctrl+Z 撤销、右键行可插删单帧；顶部「TAS 工程」保存或渲染 WebM 视频。' : 'Scroll to scrub, Ctrl+Z to undo, right-click any row to insert/delete frames, or export video.'}</span></li>
            </ol>
          </div>
        </div>
      </div>
      <div id="tas-model-error" class="tas-model-error" aria-hidden="true" inert>
        <div class="tas-model-error-clip"><div class="tas-model-error-content">
          <span id="tas-model-error-text" role="alert"></span>
          <button id="tas-model-error-close" type="button" aria-label="${zh ? '关闭模型加载提示' : 'Dismiss model loading error'}">${CLOSE_X_SVG}</button>
        </div></div>
      </div>
      <p id="tas-status" class="tas-status" role="status" aria-live="polite"></p>
      <dialog id="tas-help-dialog" class="tas-dialog tas-help-dialog" aria-labelledby="tas-help-title">
        <div class="tas-help-heading">
          <div class="tas-help-heading-left">
            <h2 id="tas-help-title">${zh ? '快捷键' : 'Keyboard shortcuts'}</h2>
            <span id="tas-keys-custom-pill" class="tas-keys-custom-pill" hidden></span>
          </div>
          <div class="tas-help-heading-actions">
            <button id="tas-keys-edit-toggle" type="button" class="tas-keys-mode-btn" aria-pressed="${this._keymapEditMode ? 'true' : 'false'}">${this._keymapEditMode ? (zh ? '完成编辑' : 'Done editing') : (zh ? '编辑按键' : 'Edit keys')}</button>
            <form method="dialog"><button type="submit" aria-label="${zh ? '关闭快捷键' : 'Close shortcuts'}" autofocus>${CLOSE_X_SVG}</button></form>
          </div>
        </div>
        <div id="tas-keys-banner" class="tas-keys-banner" role="status" aria-live="polite" hidden></div>
        <div id="tas-help-sections" class="tas-help-sections" data-edit-mode="${this._keymapEditMode ? '1' : '0'}">${this.shortcutListHtml()}</div>
        <p class="tas-help-footnote">${zh ? '组合键全部松开后写入本帧；点击 AI 动作格可接管编辑，「交还 AI」可恢复自动生成，双方标题均可折叠。驾驶与常用自定义键位在对战模式同步生效。' : 'Release all action keys to commit a chord. Click an AI cell to take over or return it to AI; collapse either side via its header. Custom driving & global bindings also apply in Play mode.'}</p>
      </dialog>`;
    this.$('tas-speed').value = String(this.speed);
    mountPickers(this.configRoot);
    mountPickers(this.toolsRoot);
    mountPickers(this.panelRoot);
    // Restore timeline scroll position synchronously before first paint so language switches never flash.
    this.timelineView = null;
    this.timelineFollow = false;
    this.bind();
    const swapped = this.isRedSeat(1) ? '1' : '0';
    if (this.configRoot?.dataset) this.configRoot.dataset.rolesSwapped = swapped;
    this.syncKeymapHints();
    this.installDeckControlMotion();
    this.refresh();
    const wrap = this.panelRoot.querySelector('.tas-table-wrap');
    if (wrap && previousScroll) {
      wrap.scrollTop = previousScroll;
      this.refreshRows(true);
    }
    this.hooks.mountGameControls?.();
    if (this.active && document.activeElement === document.body) this.focusEditor(previousZone || 'timeline');
    requestAnimationFrame(() => {
      this.timelineFollow = wasFollowing;
      for (const r of rebuildRoots) r.classList.remove('tas-rebuilding');
    });
  }

  /** Independent sliding capsules for every `.tas-segmented` group in the deck header.
   *  Layout stability and 逐帧/实时 slot cross-fades live purely in CSS; no cross-element
   *  WAAPI width/translate morphing is ever run across sibling controls. */
  installDeckControlMotion() {
    this._deckMotionObserver?.disconnect();
    this._deckMotionObserver = null;
    this._deckMotionResize?.disconnect();
    this._deckMotionResize = null;
    this._deckMotionMediaCleanup?.();
    this._deckMotionMediaCleanup = null;
    this._syncDeckIndicators = null;
    const deck = this.panelRoot.querySelector('.tas-deck-header');
    if (!deck) return;
    const media = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    const segments = [...deck.querySelectorAll('.tas-segmented')].map(group => {
      const indicator = deck.ownerDocument.createElement('span');
      indicator.className = 'tas-deck-indicator';
      indicator.setAttribute('aria-hidden', 'true');
      group.prepend(indicator);
      return { group, indicator, buttons: [...group.querySelectorAll(':scope > button')] };
    });
    let pending = 0, lastDeckWidth = 0;
    const placeIndicator = (seg, selected, snap) => {
      const { group, indicator } = seg;
      const tone = selected.dataset.seatRole === 'red' ? 'red-seat'
        : selected.dataset.seatRole === 'black' ? 'dark-seat'
        : selected.dataset.liveWrite === 'overwrite' ? 'warning'
        : 'normal';
      if (snap) indicator.style.transition = 'none';
      indicator.style.width = `${selected.offsetWidth}px`;
      indicator.style.height = `${selected.offsetHeight}px`;
      indicator.style.transform = `translate(${selected.offsetLeft}px, ${selected.offsetTop}px)`;
      indicator.dataset.tone = tone;
      group.dataset.deckIndicator = '1';
      if (snap) {
        requestAnimationFrame(() => indicator.style.removeProperty('transition'));
      }
    };
    const sync = (allowMotion = true) => {
      pending = 0;
      if (!deck.isConnected || !deck.clientWidth) return;
      const resized = deck.clientWidth !== lastDeckWidth;
      lastDeckWidth = deck.clientWidth;
      const canAnimate = allowMotion && !resized && this.active && !!this.session && !this.busy &&
        !this._startupViewportRestore && !this.panelRoot.classList.contains('tas-rebuilding') &&
        !deck.ownerDocument.documentElement.classList.contains('mode-switching') && !media?.matches;
      for (const seg of segments) {
        const selected = seg.buttons.find(b => b.getAttribute('aria-pressed') === 'true');
        if (!selected?.offsetWidth || !selected.offsetHeight) continue;
        placeIndicator(seg, selected, !canAnimate || seg.group.dataset.deckIndicator == null);
      }
    };
    const queue = () => { if (!pending) pending = requestAnimationFrame(() => sync(false)); };
    this._syncDeckIndicators = () => sync(true);
    media?.addEventListener?.('change', queue);
    this._deckMotionMediaCleanup = () => {
      media?.removeEventListener?.('change', queue);
      if (pending) cancelAnimationFrame(pending);
    };
    if (typeof ResizeObserver !== 'undefined') {
      this._deckMotionResize = new ResizeObserver(() => {
        if (deck.clientWidth !== lastDeckWidth) queue();
      });
      this._deckMotionResize.observe(deck);
    }
    queue();
  }

  syncDeckIndicators() {
    this._syncDeckIndicators?.();
  }

  bindFrameField(field) {
    this._frameInputCleanup?.();
    const win = field?.ownerDocument?.defaultView;
    if (!win) return;

    const limit = () => Math.max(0, this.session?.length ?? 0);
    const ready = () => this.active && !!this.session && !this.busy && !this.dialogOpen;
    const integer = value => Math.max(0, Math.trunc(Number(value) || 0));
    const bounded = value => Math.min(limit(), integer(value));
    let timer = 0, pointer = null, version = 0, selectOnMouseUp = false;

    const syncAria = (value) => field.setAttribute('aria-valuenow', String(bounded(value)));
    const show = (value) => {
      const next = String(value);
      if (field.value !== next) field.value = next;
      syncAria(value);
    };
    const clearTimer = () => { if (timer) win.clearTimeout(timer); timer = 0; };
    const restoreCurrent = () => {
      clearTimer();
      delete field.dataset.framePreview;
      show(this.session?.frame ?? 0);
    };
    const preview = (value) => {
      const clamped = bounded(value);
      field.dataset.framePreview = '1';
      show(clamped);
      const doc = field.ownerDocument;
      const roundRange = doc?.getElementById?.('tas-round-range');
      const roundTrack = doc?.getElementById?.('tas-round-track');
      if (roundRange && roundTrack && !this.roundPreview) {
        const max = limit();
        roundRange.value = String(clamped);
        this.setScrubProgress(roundTrack, max > 0 ? 100 * clamped / max : 0, 'drag');
      }
      return clamped;
    };
    const commit = async (rawValue, { returnFocus = false } = {}) => {
      clearTimer();
      const trimmed = String(rawValue ?? '').trim();
      const current = this.session?.frame ?? 0;
      if (trimmed === '') {
        restoreCurrent();
        if (returnFocus && this.active) this.focusEditor('timeline');
        return;
      }
      const target = bounded(trimmed);
      const stamp = ++version;
      preview(target);
      try {
        if (ready() && target !== current) {
          if (target === current - 1 && typeof this.session.stepBack === 'function' && this.session.stepBack({ roundOnly: true })) {
            this.afterSeek({ keepFrameQueue: true });
            this.autoSave();
          } else if (target === current + 1 && this.session.replayStep?.({ roundOnly: true }) !== false) {
            this.afterSeek({ keepFrameQueue: true });
            this.autoSave();
          } else {
            await this.run(() => this.seek(target));
          }
        }
      } finally {
        if (stamp === version && field.isConnected) {
          delete field.dataset.framePreview;
          show(this.session?.frame ?? 0);
          if (returnFocus && this.active) this.focusEditor('timeline');
        }
      }
    };

    field.addEventListener('focus', () => {
      if (pointer?.dragging) return;
      selectOnMouseUp = true;
      field.select();
    });
    field.addEventListener('mouseup', event => {
      if (selectOnMouseUp && !pointer?.dragging) {
        event.preventDefault();
        field.select();
      }
      selectOnMouseUp = false;
    });
    field.addEventListener('input', event => {
      if (event.isComposing) return;
      clearTimer();
      selectOnMouseUp = false;
      const digits = field.value.replace(/\D+/g, '');
      if (field.value !== digits) {
        const start = field.selectionStart;
        const removed = field.value.length - digits.length;
        field.value = digits;
        if (start !== null) {
          const pos = Math.max(0, Math.min(digits.length, start - removed));
          field.setSelectionRange(pos, pos);
        }
      }
      field.dataset.framePreview = '1';
      if (digits !== '') syncAria(digits);
    });
    field.addEventListener('blur', () => {
      selectOnMouseUp = false;
      if (pointer?.dragging) return;
      if (field.dataset.framePreview === '1') void commit(field.value);
      else restoreCurrent();
    });
    field.addEventListener('keydown', event => {
      if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        void commit(field.value, { returnFocus: true });
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        restoreCurrent();
        if (this.active) this.focusEditor('timeline');
        return;
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        const step = event.shiftKey ? 10 : 1;
        const base = field.value.trim() === '' ? (this.session?.frame ?? 0) : bounded(field.value);
        const next = preview(base + (event.key === 'ArrowUp' ? step : -step));
        clearTimer();
        timer = win.setTimeout(() => { void commit(next); }, 55);
      }
    });
    field.addEventListener('wheel', event => {
      if (!ready() || pointer || event.ctrlKey || event.metaKey || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      event.preventDefault();
      const step = event.shiftKey ? 10 : 1;
      const base = field.value.trim() === '' ? (this.session?.frame ?? 0) : bounded(field.value);
      const next = preview(base - Math.sign(event.deltaY) * step);
      clearTimer();
      timer = win.setTimeout(() => { void commit(next); }, 55);
    }, { passive: false });
    field.addEventListener('pointerdown', event => {
      if (!ready() || event.button !== 0 || event.isPrimary === false || pointer) return;
      const listeners = new AbortController();
      const opts = { signal: listeners.signal, capture: true };
      const startVal = field.value.trim() === '' ? (this.session?.frame ?? 0) : bounded(field.value);
      const p = pointer = {
        id: event.pointerId, x: event.clientX, y: event.clientY, start: startVal, dragging: false, listeners,
      };
      const finish = end => {
        if (end.pointerId !== undefined && end.pointerId !== p.id) return;
        listeners.abort();
        pointer = null;
        delete field.dataset.frameDragging;
        if (!p.dragging) return;
        selectOnMouseUp = false;
        if (end.type === 'pointerup') void commit(field.value);
        else restoreCurrent();
      };
      win.addEventListener('pointermove', move => {
        if (move.pointerId !== p.id) return;
        const dy = p.y - move.clientY;
        if (!p.dragging && (Math.abs(dy) < 5 || Math.abs(dy) <= Math.abs(p.x - move.clientX))) return;
        if (!p.dragging) {
          clearTimer();
          p.dragging = true;
          selectOnMouseUp = false;
          field.dataset.frameDragging = '1';
          field.blur();
        }
        move.preventDefault();
        preview(p.start + Math.trunc(dy / 4));
      }, { ...opts, passive: false });
      win.addEventListener('pointerup', finish, opts);
      win.addEventListener('pointercancel', finish, opts);
      win.addEventListener('blur', finish, opts);
    });
    this._frameInputCleanup = () => {
      version++;
      clearTimer();
      pointer?.listeners.abort();
      pointer = null;
    };
  }

  /** GPU-composited scrub bar fill (scaleX) & thumb (translate3d): instant 1:1 on drag, snappy 115ms glide on click. */
  setScrubProgress(track, targetPct, mode = 'instant') {
    if (!track?.style) return;
    const clamped = Math.min(100, Math.max(0, Number.isFinite(targetPct) ? targetPct : 0));
    const prev = track._visualPct;
    const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const shouldAnim = !reduced && prev !== undefined && mode === 'click' && Math.abs(clamped - prev) >= 0.08;
    if (track.dataset) {
      if (shouldAnim) {
        track.dataset.scrubAnim = 'click';
      } else if (mode !== 'click' || reduced || prev === undefined) {
        delete track.dataset.scrubAnim;
      }
    }
    track._visualPct = clamped;
    track._targetPct = clamped;
    track.style.setProperty('--tas-progress', `${clamped}%`);
    track.style.setProperty('--tas-visual-progress', `${clamped}%`);
    track.style.setProperty('--tas-visual-ratio', String(clamped / 100));
  }

  pinRoundSeek(frame) {
    this.roundSeekTarget = frame;
    const range = this.$?.('tas-round-range');
    const track = this.$?.('tas-round-track');
    const max = Math.max(0, Number(range?.max) || (this.session?.playableLength ?? this.session?.length ?? 0));
    const clamped = Math.min(max, Math.max(0, Math.trunc(Number(frame) || 0)));
    if (range) range.value = String(clamped);
    if (track) this.setScrubProgress(track, max > 0 ? (100 * clamped / max) : 0, 'click');
    const field = this.$?.('tas-frame');
    if (field && globalThis.document?.activeElement !== field) {
      field.value = String(clamped);
      field.setAttribute('aria-valuenow', String(clamped));
    }
  }

  commitRoundPosition(target) {
    this.roundPreview = false;
    const field = this.$?.('tas-frame');
    if (field) delete field.dataset.framePreview;
    if (!this.session) return;
    const max = this.session.playableLength ?? this.session.length ?? 0;
    const clamped = Math.max(0, Math.min(max, Math.trunc(Number(target) || 0)));
    const previousTarget = this.roundSeekTarget;
    if (previousTarget != null) {
      this.pinRoundSeek(clamped);
      if (clamped !== previousTarget) this.roundSeekController?.abort();
      return;
    }
    if (this.busy) return;
    const current = this.session.frame ?? 0;
    if (clamped === current) {
      this.refreshFrameView(false);
      return;
    }
    if (clamped === current - 1 && typeof this.session.stepBack === 'function' && this.session.stepBack({ roundOnly: true })) {
      this.afterSeek({ keepFrameQueue: true });
      this.autoSave();
      return;
    }
    if (clamped === current + 1 && this.session.replayStep?.({ roundOnly: true }) !== false) {
      this.afterSeek({ keepFrameQueue: true });
      this.autoSave();
      return;
    }
    void this.run(() => this.seekRound(clamped));
  }

  async seekRound(frame) {
    this.pinRoundSeek(frame);
    try {
      this.cancelScrollSeek?.();
      this.stopRecording({ keepFrameQueue: true });
      const missing = this.unloadedActiveMapControllers();
      if (missing) await this.hooks.ensureControllers?.(missing, { showLoader: false, onProgress: info => this.noteModelProgress(info) });
      if (this.willScrollInFreeMode?.(frame)) {
        this.clearPlayheadMorph?.();
        this.setFreeTimelineJumping?.(true);
      }
      await this.withSeek(async options => {
        for (;;) {
          const target = this.roundSeekTarget;
          const controller = this.roundSeekController = new AbortController();
          try {
            await this.session.seekAsync(target, { ...options, signal: controller.signal });
            break;
          } catch (error) {
            if (!controller.signal.aborted || error?.name !== 'AbortError') throw error;
            this.status('');
          }
        }
        this.afterSeek({ keepFrameQueue: true });
        this.status('');
        this.autoSave();
      });
    } finally {
      this.roundSeekController = null;
      this.roundSeekTarget = null;
      this.refreshFrameView(false);
    }
  }

  /** Map pointer clientX directly onto a range input's visual rail so dragging works
   *  reliably in WebView2 / Tauri even when native range shadow-DOM capture drops. */
  scrubValueFromPointer(track, range, clientX) {
    if (!Number.isFinite(clientX)) return null;
    const rail = track?.querySelector?.('.tas-global-rail, .tas-round-rail') || range;
    const rect = rail?.getBoundingClientRect?.();
    if (!rect || !(rect.width > 0)) return null;
    const min = Number(range.min) || 0;
    const max = Number(range.max) || 0;
    if (max <= min) return min;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return Math.round(min + ratio * (max - min));
  }

  bindRoundScrubber() {
    const range = this.$('tas-round-range');
    const track = this.$('tas-round-track');
    if (!range || !track) return;
    let dragMoved = false;
    let downX = 0;
    let activePointerId = null;
    const updatePreview = (target, mode) => {
      const max = Math.max(0, Number(range.max) || 0);
      const clamped = Math.min(max, Math.max(0, Math.trunc(Number(target) || 0)));
      const pct = max > 0 ? (100 * clamped / max) : 0;
      this.setScrubProgress(track, pct, mode);
      const field = this.$('tas-frame');
      if (field && document.activeElement !== field) {
        field.dataset.framePreview = '1';
        field.value = String(clamped);
        field.setAttribute('aria-valuenow', String(clamped));
      }
    };
    const endScrub = () => {
      delete track.dataset.scrubbing;
      dragMoved = false;
      activePointerId = null;
    };
    const finishPointerScrub = (commit) => {
      if (activePointerId === null) return;
      const pid = activePointerId;
      endScrub();
      try { if (range.hasPointerCapture?.(pid)) range.releasePointerCapture(pid); } catch {}
      if (commit) {
        this.commitRoundPosition(Number(range.value));
      } else {
        this.roundPreview = false;
        const field = this.$('tas-frame');
        if (field) delete field.dataset.framePreview;
        if (this.roundSeekTarget != null) this.pinRoundSeek(this.roundSeekTarget);
        else this.refreshFrameView(false);
      }
    };
    range.addEventListener('pointerdown', event => {
      if (event.button != null && event.button !== 0) return;
      if (event.isPrimary === false) return;
      if (!this.session || (this.busy && this.roundSeekTarget == null)) return;
      if (!this.hooks.paused()) this.hooks.pause(true);
      try { globalThis.getSelection?.()?.removeAllRanges?.(); } catch {}
      dragMoved = false;
      downX = event.clientX ?? 0;
      track.dataset.scrubbing = '1';
      this.roundPreview = true;
      const val = this.scrubValueFromPointer(track, range, event.clientX);
      if (val !== null && event.pointerId != null) {
        event.preventDefault();
        range.focus?.({ preventScroll: true });
        activePointerId = event.pointerId;
        try { range.setPointerCapture?.(event.pointerId); } catch {}
        range.value = String(val);
        updatePreview(val, 'click');
      }
    });
    range.addEventListener('pointermove', event => {
      if (track.dataset.scrubbing === '1' && Math.abs((event.clientX ?? 0) - downX) >= 2) {
        dragMoved = true;
      }
      if (activePointerId !== null && event.pointerId === activePointerId) {
        const val = this.scrubValueFromPointer(track, range, event.clientX);
        if (val !== null) {
          range.value = String(val);
          updatePreview(val, dragMoved ? 'drag' : 'click');
        }
      }
    });
    range.addEventListener('pointerup', event => {
      if (activePointerId !== null && event.pointerId === activePointerId) {
        const val = this.scrubValueFromPointer(track, range, event.clientX);
        if (val !== null) range.value = String(val);
        finishPointerScrub(true);
        return;
      }
      endScrub();
    });
    range.addEventListener('lostpointercapture', () => {
      if (activePointerId !== null) finishPointerScrub(true);
    });
    range.addEventListener('input', () => {
      if (activePointerId !== null) return;
      if (!this.session || (this.busy && this.roundSeekTarget == null)) return;
      if (!this.hooks.paused()) this.hooks.pause(true);
      this.roundPreview = true;
      updatePreview(range.value, dragMoved ? 'drag' : 'click');
    });
    range.addEventListener('pointercancel', () => {
      if (activePointerId !== null) {
        finishPointerScrub(false);
        return;
      }
      endScrub();
      this.roundPreview = false;
      const field = this.$('tas-frame');
      if (field) delete field.dataset.framePreview;
      if (this.roundSeekTarget != null) this.pinRoundSeek(this.roundSeekTarget);
      else this.refreshFrameView(false);
    });
    range.addEventListener('change', () => {
      if (activePointerId !== null) return;
      endScrub();
      this.commitRoundPosition(Number(range.value));
    });
  }

  $(id) { return typeof document !== 'undefined' ? document.getElementById(id) : null; }
  bind() {
    const click = (id, action) => this.$(id).addEventListener('click', () => this.run(action));
    click('tas-new', () => this.create());
    click('tas-auto-advance', () => { this.setAutoAdvance(this.autoAdvance === false); this.focusEditor('timeline'); });
    click('tas-auto-settle', () => { this.setAutoSettle(!this.autoSettle); this.focusEditor('timeline'); });
    this.$('tas-library-toggle').addEventListener('click', () => {
      if (this.seeking && this.cancelActiveSeek()) {
        this.onSeekSettled(() => this.run(() => this.openProjectDialog()));
        return;
      }
      if (this.busy && this.hooks?.switchProjectDuringLoad?.()) return;
      this.run(() => this.openProjectDialog());
    });
    const libraryDialog = this.$('tas-library');
    libraryDialog.addEventListener('click', event => {
      if (event.target === libraryDialog) libraryDialog.close();
    });
    libraryDialog.addEventListener('close', () => {
      this.closeContextMenu();
      this.resetDraftsView();
      this.$('tas-library-toggle')?.setAttribute?.('aria-expanded', 'false');
      if (this.active) this.focusEditor('timeline');
    });
    libraryDialog.addEventListener('paste', event => {
      if (!libraryDialog.open || this.busy) return;
      const target = event.target;
      if (target?.isContentEditable || target?.matches?.('input, textarea, select')) return;
      const files = [...(event.clipboardData?.files ?? [])];
      const jsonFile = files.find(f => f && (f.name?.toLowerCase().endsWith('.json') || f.type === 'application/json'));
      if (jsonFile) {
        event.preventDefault();
        this.run(() => this.importFile(jsonFile));
        return;
      }
      const text = event.clipboardData?.getData?.('text/plain') ?? '';
      if (!text.trim().startsWith('{')) return;
      event.preventDefault();
      this.run(() => this.importProjectText(text, this.language === 'zh' ? '粘贴的工程' : 'Pasted project'));
    });
    this.$('tas-project-filters')?.addEventListener?.('click', event => {
      const tab = event.target.closest('[data-project-filter]');
      if (!tab) return;
      this.projectFilter = tab.dataset.projectFilter || 'all';
      this.refreshProjectLibrary();
    });
    this.$('tas-draft-bar')?.addEventListener?.('click', event => {
      const tab = event.target.closest('[data-draft-filter]');
      if (tab) {
        this.draftFilter = tab.dataset.draftFilter || 'all';
        this.run(() => this.showDrafts({ keepFilter: true }));
        return;
      }
      if (event.target.closest('#tas-draft-clear')) {
        this.run(() => this.clearAllDrafts());
      }
    });
    click('tas-project-list-toggle', () => this.resetDraftsView());
    click('tas-project-reveal', async () => {
      const id = this.hooks.currentProject?.()?.id ?? null;
      await this.hooks.revealProject?.(id);
    });
    this.bindProjectDropZone(libraryDialog, this.$('tas-project-drop-overlay'));
    this.bindProjectDropZone(this.panelRoot, null, { onlyWhenActive: true });

    const assistDialog = this.$('tas-assist-dialog');
    click('tas-assist-open', () => {
      this.stopRecording();
      this.refreshAssistStatus();
      this.refreshAutoLoadSection();
      this.openAnchoredDialog(assistDialog, this.$('tas-assist-open'), 'start');
    });
    this.$('tas-autoload-toggle')?.addEventListener?.('click', () => {
      this.autoLoadExpanded = !this.autoLoadExpanded;
      const box = this.$('tas-autoload-collapse');
      if (box) {
        box.dataset.collapsed = this.autoLoadExpanded ? '0' : '1';
        box.inert = !this.autoLoadExpanded;
      }
      this.$('tas-autoload-toggle')?.setAttribute?.('aria-expanded', String(this.autoLoadExpanded));
      this.refreshAutoLoadSection();
    });
    const initialAutoLoad = this.$('tas-autoload-collapse');
    if (initialAutoLoad) initialAutoLoad.inert = !this.autoLoadExpanded;
    this.$('tas-autoload-reset')?.addEventListener?.('click', () => {
      this.hooks.resetAutoLoadModels?.();
      this.refreshAutoLoadSection();
    });
    this.$('tas-autoload-library')?.addEventListener?.('click', () => {
      assistDialog.close();
      this.hooks.openModelLibrary?.();
    });
    this.$('tas-autoload-chips')?.addEventListener?.('click', (event) => {
      const btn = event.target.closest('[data-tas-autoload-id]');
      if (!btn) return;
      const id = btn.dataset.tasAutoloadId;
      const current = this.hooks.getAutoLoadModels?.() ?? DEFAULT_AUTO_LOAD_MODELS;
      this.hooks.setAutoLoadModel?.(id, !current.includes(id));
      this.refreshAutoLoadSection();
    });
    assistDialog.addEventListener('click', event => {
      if (event.target === assistDialog) assistDialog.close();
    });
    assistDialog.addEventListener('close', () => {
      this.$('tas-assist-open')?.setAttribute('aria-expanded', 'false');
      if (this.active) this.focusEditor('timeline');
    });
    this.$('tas-assist-enabled').addEventListener('change', event => this.setAssistEnabled(event.target.checked));
    this.$('tas-assist-render').addEventListener('change', event => this.setAssistRender(event.target.checked));
    this.$('tas-assist-score')?.addEventListener('change', event => this.setAssistSurface('score', event.target.checked));
    click('tas-assist-recalc', () => {
      if (!this.session) return;
      this.session.resetIntents?.();
      if (!this.assist.enabled) {
        this.assist.enabled = true;
        saveAssistPrefs(this.assist);
        this.session.setIntentEnabled?.(true);
      }
      this.afterAssistChange();
    });
    for (const button of this.panelRoot.querySelectorAll('[data-assist-mode]')) {
      button.addEventListener('click', () => this.setAssistMode(button.dataset.assistMode));
    }
    for (const button of this.panelRoot.querySelectorAll('[data-rollout-anchor]')) {
      button.addEventListener('click', () => this.setRolloutAnchor(button.dataset.rolloutAnchor));
    }
    click('tas-rollout-reanchor', () => this.reanchorRollout());
    for (const button of this.panelRoot.querySelectorAll('[data-assist-scope]')) {
      button.addEventListener('click', () => this.setAssistScope(button.dataset.assistScope));
    }
    for (const input of this.panelRoot.querySelectorAll('[data-assist-surface]')) {
      input.addEventListener('change', () => this.setAssistSurface(input.dataset.assistSurface, input.checked));
    }
    for (const seat of [0, 1]) {
      const source = this.$(`tas-assist-source-${seat}`);
      source.addEventListener('change', () => this.run(() => this.setAssistSource(seat, source.value)));
    }
    this.$('tas-deck-eval-source')?.addEventListener('change', (event) => {
      const seat = this.inputSeat();
      if (seat < 0) return;
      this.run(async () => {
        await this.setAssistSource(seat, event.target.value);
        this.focusEditor('timeline');
      });
    });
    const restoreDialogHome = (dialog) => {
      if (dialog?._homeParent?.isConnected && dialog.parentNode !== dialog._homeParent) {
        dialog._homeParent.append(dialog);
        dialog._homeParent = null;
      }
    };
    const videoDialog = this.$('tas-video-dialog');
    videoDialog.addEventListener('close', () => {
      this.videoExportController?.abort();
      this._videoTarget = null;
      restoreDialogHome(videoDialog);
    });
    videoDialog.addEventListener('cancel', event => {
      if (!this.videoExportController) return;
      event.preventDefault();
      this.cancelVideoExport();
    });
    click('tas-video-open', () => this.openExportVideoDialog());
    click('tas-video-back', async () => {
      if (this.videoExportController) {
        const zh = this.language === 'zh';
        const accepted = await this.review(
          zh ? '渲染尚未完成' : 'Render still running',
          zh ? '关闭这个窗口会取消当前的视频渲染。' : 'Closing this panel cancels the running video render.',
        );
        if (!accepted) return;
        this.cancelVideoExport();
      }
      videoDialog.close();
    });
    const exportDialog = this.$('tas-export-dialog');
    exportDialog?.addEventListener('click', event => {
      if (event.target === exportDialog && !this.busy) exportDialog.close();
    });
    exportDialog?.addEventListener('close', () => {
      this._exportTarget = null;
      restoreDialogHome(exportDialog);
    });
    click('tas-export-back', () => exportDialog?.close());
    click('tas-export-start', () => this.exportFile());
    this.$('tas-export-name')?.addEventListener('input', () => { this._exportNameDirty = true; });
    this.$('tas-video-name')?.addEventListener('input', () => { this._videoNameDirty = true; });
    this.$('tas-export-name')?.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); this.exportFile(); }
    });
    this.$('tas-video-name')?.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); this.exportVideo(); }
    });
    this.$('tas-project-search')?.addEventListener('input', event => {
      this.projectSearchQuery = event.target.value || '';
      void this.refreshProjectLibrary({ useCache: true });
    });
    const persistExportPrefs = () => {
      this.exportPrefs = {
        resolution: this.$('tas-video-resolution')?.value ?? this.exportPrefs?.resolution ?? '1080p',
        fps: this.$('tas-video-fps')?.value ?? this.exportPrefs?.fps ?? '25',
        audio: this.$('tas-video-audio')?.checked ?? (this.exportPrefs?.audio !== false),
        includeSlots: this.$('tas-export-slots')?.checked ?? (this.exportPrefs?.includeSlots !== false),
      };
      saveExportPrefs(this.exportPrefs);
    };
    this.$('tas-video-resolution')?.addEventListener('change', () => { persistExportPrefs(); this.syncExportDialogSummary('video'); });
    this.$('tas-video-fps')?.addEventListener('change', () => { persistExportPrefs(); this.syncExportDialogSummary('video'); });
    this.$('tas-video-audio')?.addEventListener('change', () => { persistExportPrefs(); this.syncExportDialogSummary('video'); });
    this.$('tas-export-slots')?.addEventListener('change', () => { persistExportPrefs(); this.syncExportDialogSummary('project'); });
    for (const kind of ['project', 'video']) {
      const grid = this.$(kind === 'project' ? 'tas-export-maps-grid' : 'tas-video-maps-grid');
      grid?.addEventListener('click', event => {
        const chip = event.target.closest('[data-export-map-index]');
        if (!chip || this.busy) return;
        const idx = Number(chip.dataset.exportMapIndex);
        this.toggleExportMap(kind, idx, { shiftKey: !!event.shiftKey });
      });
    }
    for (const button of this.panelRoot.querySelectorAll('[data-export-maps-action]')) {
      button.addEventListener('click', () => {
        if (this.busy) return;
        this.applyExportMapsAction(button.dataset.exportKind, button.dataset.exportMapsAction);
      });
    }
    click('tas-new-cancel', () => this.$('tas-new-dialog').close());
    this.$('tas-new-dialog').addEventListener('cancel', event => {
      if (this.busy) event.preventDefault();
    });
    this.$('tas-new-form').addEventListener('submit', event => {
      event.preventDefault();
      this.run(() => this.createNamedProject());
    });
    click('tas-project-save', async () => {
      await this.hooks.saveProject?.(this.$('tas-project-name').value.trim());
      await this.refreshProjectLibrary();
      this.refreshProjectPill?.();
    });
    // Project clicks are handled by each project button's openProjectFromLibrary listener
    // (confirming cleanly before closing the modal and displaying live stage load progress).
    for (const button of this.panelRoot.querySelectorAll('[data-capture-mode]')) {
      button.addEventListener('click', () => this.run(() => {
        // Clicking the mode the capture is already running in keeps the
        // recording alive; clicking the other one stops it first.
        this.setCaptureMode(button.dataset.captureMode);
      }));
    }
    for (const button of this.panelRoot.querySelectorAll('[data-live-write]')) {
      button.addEventListener('click', () => this.run(() => {
        this.recordMode = button.dataset.liveWrite;
        this.focusEditor('timeline');
      }));
    }
    for (const button of this.panelRoot.querySelectorAll('[data-frame-write]')) {
      button.addEventListener('click', () => this.run(() => {
        this.setFrameOverwrite(button.dataset.frameWrite === 'overwrite');
        this.focusEditor('timeline');
      }));
    }
    const helpDialog = this.$('tas-help-dialog');
    helpDialog.addEventListener('cancel', (event) => {
      // Pressing Esc while capturing a key only exits capture — never closes the whole dialog!
      if (this._keymapRebinding) {
        event.preventDefault();
        this._keymapNotice = null;
        this.cancelKeyCapture();
        this.refreshShortcutList();
      }
    });
    helpDialog.addEventListener('click', (event) => {
      if (event.target === helpDialog) {
        if (this._keymapJustCancelledAt && (performance.now() - this._keymapJustCancelledAt) < 350) return;
        if (this._keymapRebinding) {
          this._keymapNotice = null;
          this.cancelKeyCapture();
          this.refreshShortcutList();
          return;
        }
        helpDialog.close();
      }
    });
    helpDialog.addEventListener('close', () => {
      this.dialogOpen = false;
      this._keymapEditMode = false;
      this._keymapNotice = null;
      this.hideEvalPopover?.(true);
      this.unmountKeySettings();
      this.focusEditor('timeline');
    });
    this.$('tas-keys-edit-toggle')?.addEventListener('click', () => {
      this._keymapEditMode = !this._keymapEditMode;
      this._keymapNotice = null;
      this.cancelKeyCapture();
      this.hideEvalPopover?.(true);
      this.refreshShortcutList();
    });
    click('tas-first', async () => { await this.seek(0); if (this.active) this.focusEditor('timeline'); });
    click('tas-end', async () => { await this.seek(this.session.playableLength); if (this.active) this.focusEditor('timeline'); });
    for (const [id, direction] of [['tas-back', -1], ['tas-next', 1]]) {
      const button = this.$(id);
      button.addEventListener('pointerdown', event => {
        if (!event.isPrimary || event.button !== 0 || button.disabled || this.busy) return;
        event.preventDefault();
        button.setPointerCapture?.(event.pointerId);
        this.focusEditor('timeline');
        this.startStepPress(direction, 'timeline', { pointerId: event.pointerId });
      });
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        button.addEventListener(type, event => {
          if (this._stepHold?.owner.pointerId === event.pointerId) this.finishStepHold();
        });
      }
      button.addEventListener('click', event => {
        // Physical pointers already stepped on pointerdown. Native keyboard
        // and assistive-device clicks are still single-step operations.
        if (event.detail > 0) return;
        this.run(async () => { await this.stepFrame(direction, 'timeline'); if (this.active) this.focusEditor('timeline'); });
      });
    }
    click('tas-play', () => this.togglePlayback('map'));
    click('tas-global-play', () => this.togglePlayback('global'));
    click('tas-map-prev', () => this.navigateMap(-1));
    click('tas-map-next', () => this.navigateMap(1));
    click('tas-copy-seed', () => this.copyCurrentSeed());
    click('tas-random-seed', () => {
      this.run(async () => {
        if (this.isReadOnlyRecording() && !await this.confirmConvertToTas(this.language === 'zh' ? '随机更换地图' : 'Random map')) return;
        const handled = await this.hooks.rollRandomMap?.();
        if (handled) {
          this.refreshMapStrip?.();
          return;
        }
        const nextSeed = randomSeed();
        this.$('tas-seed').value = String(nextSeed);
        await this.applySeed({ skipConfirm: true });
      });
    });
    click('tas-edit-map', () => {
      if (this.isReadOnlyRecording()) {
        this.run(async () => {
          if (await this.confirmConvertToTas(this.language === 'zh' ? '编辑地图' : 'Edit map')) {
            this.hooks.openMapEditor?.();
          }
        });
        return;
      }
      this.hooks.openMapEditor?.();
    });
    click('tas-convert-to-tas', () => {
      this.run(() => this.confirmConvertToTas());
    });
    this.$('tas-map-gen-wrap')?.addEventListener?.('pointerdown', () => {
      this.hideEvalPopover?.();
    });
    this.$('tas-map-gen-wrap')?.addEventListener?.('change', event => {
      if (event.target?.id !== 'tas-map-gen-mode') return;
      const val = String(event.target.value ?? '');
      if (val === '__manage__') {
        this.syncMapGenPicker?.();
        this.hooks.openMapsWorkspace?.();
        return;
      }
      if (val.startsWith('map:')) {
        const id = val.slice(4);
        this.syncMapGenPicker?.();
        this.hooks.applyCustomMapById?.(id);
        return;
      }
      if (this.hooks.setMapGenPlaylist) {
        this.hooks.setMapGenPlaylist({ source: val });
      } else {
        this.hooks.setMapGenMode?.(val);
      }
      this.syncMapGenPicker?.();
    });
    this.$('tas-map-gen-order')?.addEventListener?.('click', () => {
      const nextOrder = this.hooks.getMapGenOrder?.() === 'rand' ? 'seq' : 'rand';
      this.hooks.setMapGenPlaylist?.({ order: nextOrder });
      this.syncMapGenPicker?.();
    });
    this.$('tas-seed')?.addEventListener?.('input', () => this.syncSeedApplyVisibility?.());
    this.$('tas-seed-controls').addEventListener('submit', event => {
      event.preventDefault();
      this.run(() => this.applySeed());
    });
    this.$('tas-undo').addEventListener('click', () => {
      this.queueHistory('undo')?.then?.(() => { if (this.active) this.focusEditor('timeline'); });
    });
    this.$('tas-redo').addEventListener('click', () => {
      this.queueHistory('redo')?.then?.(() => { if (this.active) this.focusEditor('timeline'); });
    });
    this.$('tas-trim-after')?.addEventListener?.('click', () => {
      if (this.active) this.focusEditor('timeline');
      this.frameAction(() => this.truncateFromCurrentFrame());
    });
    this.$('tas-ghost-restore')?.addEventListener?.('click', () => {
      if (this.active) this.focusEditor('timeline');
      this.run(() => this.restoreGhostFrames());
    });
    this.$('tas-ghost-clear')?.addEventListener?.('click', () => {
      if (this.active) this.focusEditor('timeline');
      this.run(() => this.clearGhostFrames());
    });
    this.$('tas-insert-frame')?.addEventListener?.('click', () => {
      if (this.active) this.focusEditor('timeline');
      this.frameAction(() => this.insertBlankFrameAt());
    });
    this.$('tas-remove-frame')?.addEventListener?.('click', () => {
      if (this.active) this.focusEditor('timeline');
      this.frameAction(() => this.removeSingleFrameAt());
    });
    const quickSlotsEl = this.$('tas-quick-slots');
    if (quickSlotsEl) {
      quickSlotsEl.addEventListener('click', (event) => {
        const btn = event.target.closest?.('[data-quick-slot]');
        if (!btn || !this.session || this.busy) return;
        const slotId = btn.dataset.quickSlot;
        const filled = this.session.hasSlot(slotId);
        if (event.shiftKey || !filled) {
          this.run(() => this.saveQuickSlot(slotId));
        } else {
          this.run(() => this.loadQuickSlot(slotId));
        }
      });
      quickSlotsEl.addEventListener('contextmenu', (event) => {
        const btn = event.target.closest?.('[data-quick-slot]');
        if (!btn || !this.session || this.busy) return;
        event.preventDefault();
        this.run(() => this.saveQuickSlot(btn.dataset.quickSlot));
      });
    }
    this.$('tas-rows')?.addEventListener?.('contextmenu', (event) => {
      if (!this.session || this.busy) return;
      const tr = event.target.closest?.('tr[data-tas-row]');
      if (!tr) return;
      const frame = Number(tr.dataset.tasRow);
      if (!Number.isInteger(frame) || frame < 0) return;
      event.preventDefault();
      const zh = this.language === 'zh';
      if (this.isReadOnlyRecording()) {
        this.openContextMenu(event, [{
          label: zh ? '转为 TAS 工程以编辑此帧…' : 'Convert to TAS to edit this frame…',
          action: () => this.run(() => this.confirmConvertToTas(zh ? '编辑时间线' : 'Edit timeline')),
        }]);
        return;
      }
      const inTape = frame < (this.session.length ?? 0);
      const items = [
        {
          label: zh ? `在第 ${frame} 帧前插入空帧` : `Insert blank frame before F${frame}`,
          action: () => this.frameAction(() => this.insertBlankFrameAt(frame)),
        },
      ];
      if (inTape) {
        items.push({
          label: zh ? `仅删除第 ${frame} 帧（后帧前移）` : `Delete only F${frame} (shift back)`,
          action: () => this.frameAction(() => this.removeSingleFrameAt(frame)),
        });
        items.push({
          label: zh ? `删除第 ${frame} 帧及之后（转为残影）` : `Delete F${frame} and after (to ghost)`,
          danger: true,
          action: () => this.frameAction(async () => {
            if (this.session.frame !== frame) await this.session.seekAsync(frame);
            await this.truncateFromCurrentFrame();
          }),
        });
      }
      this.openContextMenu(event, items);
    });
    const quickAdvance = this.$('tas-quick-advance');
    if (quickAdvance) {
      quickAdvance.addEventListener('pointerdown', event => {
        if (!event.isPrimary || event.button !== 0 || quickAdvance.disabled || this.busy || !this.session) return;
        const mode = quickAdvance.dataset.mode;
        if (mode === 'next-map' || mode === 'next-round') return;
        event.preventDefault();
        quickAdvance.setPointerCapture?.(event.pointerId);
        if (this.active) this.focusEditor('timeline');
        this.startStepPress(1, 'timeline', { pointerId: event.pointerId, idleOnly: mode === 'idle' });
      });
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        quickAdvance.addEventListener(type, event => {
          if (this._stepHold?.owner.pointerId === event.pointerId) this.finishStepHold();
        });
      }
      quickAdvance.addEventListener('click', event => {
        if (quickAdvance.disabled || !this.session) return;
        const mode = quickAdvance.dataset.mode;
        if (mode !== 'next-map' && mode !== 'next-round' && event.detail > 0) return;
        if (this.active) this.focusEditor('timeline');
        if (mode === 'next-map') {
          this.run(() => this.navigateMap(1));
          return;
        }
        if (mode === 'next-round') {
          if (this.isReadOnlyRecording()) return;
          this.frameAction(async () => {
            if (!this.session) return;
            if (this.recording || !this.hooks.paused()) this.stopRecording();
            if (this.session.canStepIntoNextMap) {
              return this.withSeek(async options => {
                if (await this.session.stepIntoNextMap(options)) {
                  this.afterSeek();
                  this.changed();
                }
              });
            }
            if (this.session.roundEnded && typeof this.session.advanceToNextMap === 'function') {
              return this.withSeek(async () => {
                await this.session.advanceToNextMap();
                this.afterSeek();
                this.changed();
              });
            }
            return this.stepFrame(1, 'timeline');
          });
          return;
        }
        this.frameAction(() => {
          if (mode === 'idle') this.mousePad = null;
          return this.stepFrame(1, 'timeline');
        });
      });
    }
    click('tas-drafts', () => this.toggleDrafts());
    click('tas-copy-project', () => this.copyCurrentProject());
    click('tas-paste-import', () => this.pasteImportProject());
    click('tas-export', () => this.openExportProjectDialog());
    click('tas-export-ranked', () => this.exportRankedFile());
    click('tas-video-start', () => this.exportVideo());
    click('tas-video-reveal', () => {
      if (!this._lastSavedVideo) return;
      this.hooks.openExportFolder?.('videos', this._lastSavedVideo.path)?.catch?.(err => {
        this.videoExportStatus(err?.message ?? String(err), true);
      });
    });
    click('tas-video-save-copy', () => {
      if (this._lastSavedVideo?.blob) downloadFile(this._lastSavedVideo.blob, this._lastSavedVideo.filename);
    });
    this.$('tas-video-cancel').addEventListener('click', () => this.cancelVideoExport());
    click('tas-import', () => this.$('tas-file').click());
    this.$('tas-file').addEventListener('change', () => this.run(() => this.importFile(this.$('tas-file').files[0])));
    this.$('tas-timeline').addEventListener('focus', () => { this.lastZone = 'timeline'; });
    this.$('tas-speed').addEventListener('change', (event) => { this.speed = Number(event.target.value); this.focusEditor('timeline'); });
    this.$('tas-record').addEventListener('pointerdown', event => {
      if (this.recording || this.recordingPending) event.preventDefault(); // Keep the game focused until this click stops recording.
    });
    click('tas-record', () => this.recording || this.recordingPending ? this.stopRecording({ focusTimeline: true }) : this.startRecording());
    [0, 1].forEach(seat => this.$(`tas-controller-${seat}`).addEventListener('change', () => this.run(async () => { await this.applyControllers(); this.focusEditor('timeline'); })));
    this.bindFrameField(this.$('tas-frame'));
    this.bindRoundScrubber();
    const range = this.$('tas-global-range');
    const globalTrack = this.$('tas-global-track');
    let globalDragMoved = false;
    let globalDownX = 0;
    let globalPointerId = null;
    const endGlobalScrub = () => {
      if (globalTrack?.dataset) delete globalTrack.dataset.scrubbing;
      globalDragMoved = false;
      globalPointerId = null;
    };
    const finishGlobalPointerScrub = (commit) => {
      if (globalPointerId === null) return;
      const pid = globalPointerId;
      endGlobalScrub();
      try { if (range.hasPointerCapture?.(pid)) range.releasePointerCapture(pid); } catch {}
      if (commit) {
        this.commitGlobalPosition(Number(range.value));
      } else {
        this.globalPreview = false;
        if (this.globalSeekTarget != null) this.pinGlobalSeek(this.globalSeekTarget);
        else this.refresh();
      }
    };
    range.addEventListener('pointerdown', event => {
      if (event.button != null && event.button !== 0) return;
      if (event.isPrimary === false) return;
      if (range.disabled) return;
      // Dragging the project timeline means "go there". Pause first instead of
      // silently swallowing the drag and leaving the thumb snapped back.
      if (!this.hooks.paused() && !this.busy) this.hooks.pause(true);
      try { globalThis.getSelection?.()?.removeAllRanges?.(); } catch {}
      globalDragMoved = false;
      globalDownX = event.clientX ?? 0;
      if (globalTrack?.dataset) globalTrack.dataset.scrubbing = '1';
      const val = this.scrubValueFromPointer(globalTrack, range, event.clientX);
      if (val !== null && event.pointerId != null) {
        event.preventDefault();
        range.focus?.({ preventScroll: true });
        globalPointerId = event.pointerId;
        try { range.setPointerCapture?.(event.pointerId); } catch {}
        this.globalPreview = true;
        range.value = String(val);
        this.showGlobalPosition(val, range.max, '', { scrubMode: 'click' });
      }
    });
    range.addEventListener('pointermove', event => {
      if (globalTrack?.dataset?.scrubbing === '1' && Math.abs((event.clientX ?? 0) - globalDownX) >= 2) {
        globalDragMoved = true;
      }
      if (globalPointerId !== null && event.pointerId === globalPointerId) {
        if (!this.hooks.paused()) { this.refreshGlobal(); return; }
        const val = this.scrubValueFromPointer(globalTrack, range, event.clientX);
        if (val !== null) {
          this.globalPreview = true;
          range.value = String(val);
          this.showGlobalPosition(val, range.max, '', { scrubMode: globalDragMoved ? 'drag' : 'click' });
        }
      }
    });
    range.addEventListener('pointerup', event => {
      if (globalPointerId !== null && event.pointerId === globalPointerId) {
        const val = this.scrubValueFromPointer(globalTrack, range, event.clientX);
        if (val !== null) range.value = String(val);
        finishGlobalPointerScrub(true);
        return;
      }
      endGlobalScrub();
    });
    range.addEventListener('lostpointercapture', () => {
      if (globalPointerId !== null) finishGlobalPointerScrub(true);
    });
    range.addEventListener('input', () => {
      if (globalPointerId !== null) return;
      if (!this.hooks.paused()) { this.refreshGlobal(); return; }
      this.globalPreview = true;
      this.showGlobalPosition(range.value, range.max, '', { scrubMode: globalDragMoved ? 'drag' : 'click' });
    });
    range.addEventListener('pointercancel', () => {
      if (globalPointerId !== null) {
        finishGlobalPointerScrub(false);
        return;
      }
      endGlobalScrub();
      this.globalPreview = false;
      if (this.globalSeekTarget != null) this.pinGlobalSeek(this.globalSeekTarget);
      else this.refresh();
    });
    range.addEventListener('change', () => {
      if (globalPointerId !== null) return;
      endGlobalScrub();
      this.commitGlobalPosition(Number(range.value));
    });
    this.$('tas-map-picker').addEventListener('click', event => {
      const del = event.target.closest('[data-delete-map]');
      if (del) {
        event.stopPropagation();
        this.run(() => this.deleteMap(Number(del.dataset.deleteMap)));
        return;
      }
      const tab = event.target.closest('[data-map-index]');
      if (!tab) return;
      const targetIndex = Number(tab.dataset.mapIndex);
      if (this.seeking && this._activeSeekController) {
        // Clicking another map tab while switching supersedes the in-flight switch immediately!
        this._queuedMapSwitch = targetIndex;
        this.cancelActiveSeek();
        return;
      }
      this.run(() => this.selectMap(targetIndex));
    });
    this.$('tas-map-picker').addEventListener('contextmenu', event => {
      const tab = event.target.closest('[data-map-index], [data-map-tab]');
      if (!tab || !this.session) return;
      const index = Number(tab.dataset.mapIndex ?? tab.dataset.mapTab);
      if (!Number.isInteger(index) || index < 0 || index >= this.session.maps.length) return;
      event.preventDefault();
      this.openMapContextMenu(event, index);
    });
    const mapStrip = this.$('tas-map-picker');
    const onMapManualStart = () => {
      this._mapStripUserScrolling = true;
      this._mapStripManualAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      this.cancelMapStripScroll();
      if ((this._mapAutoScrollingUntil ?? 0) > this._mapStripManualAt) {
        this._mapAutoScrollingUntil = 0;
        mapStrip.scrollLeft = mapStrip.scrollLeft;
      }
    };
    const onMapManualEnd = () => {
      if (!this._mapStripUserScrolling) return;
      this._mapStripUserScrolling = false;
      this._mapStripManualAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      this.rememberViewPosition('maps', mapStrip);
    };
    mapStrip.addEventListener('pointerdown', onMapManualStart, { passive: true });
    mapStrip.addEventListener('mousedown', onMapManualStart, { passive: true });
    mapStrip.addEventListener('touchstart', onMapManualStart, { passive: true });
    window?.addEventListener?.('pointerup', onMapManualEnd, { passive: true });
    window?.addEventListener?.('pointercancel', onMapManualEnd, { passive: true });
    window?.addEventListener?.('mouseup', onMapManualEnd, { passive: true });
    window?.addEventListener?.('touchend', onMapManualEnd, { passive: true });
    mapStrip.addEventListener('wheel', event => this.scrollMapStrip(event, true), { passive: false });
    mapStrip.addEventListener('scroll', () => {
      if (!this._mapScrollRaf) {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if ((this._mapAutoScrollingUntil ?? 0) <= now) this._mapStripManualAt = now;
      }
      this.rememberViewPosition('maps', mapStrip);
    }, { passive: true });
    const timeline = this.panelRoot.querySelector('.tas-table-wrap');
    this._timelineWrap = timeline;
    this._cachedTimelineHeight = timeline.clientHeight || 0;
    const timelineHeader = this.$('tas-timeline-header');
    timelineHeader.addEventListener('pointerdown', event => {
      if (this.recording && event.target.closest?.('[data-seat-select]')) event.preventDefault();
    });
    timelineHeader.addEventListener('click', event => {
      const foldBtn = event.target.closest?.('[data-fold-seat]');
      if (foldBtn) {
        this.toggleTimelineSeat(Number(foldBtn.dataset.foldSeat));
        return;
      }
      const seatBtn = event.target.closest?.('[data-seat-select]') ?? event.target.closest?.('th[data-seat-heading]');
      if (seatBtn) {
        const seat = Number(seatBtn.dataset.seatSelect ?? seatBtn.dataset.seatHeading);
        if (Number.isInteger(seat) && (seat === 0 || seat === 1)) {
          this.switchInputSeat(seat);
          this.focusEditor(this.recording ? 'game' : 'timeline');
          this.refresh();
        }
      }
    });
    timeline.addEventListener('scroll', () => {
      if (!this.hooks?.paused?.() && !this._timelinePointerDown && !this._timelineTouchActive && !this._middleScroll) return;
      if (timelineHeader.scrollLeft !== timeline.scrollLeft) {
        timelineHeader.scrollLeft = timeline.scrollLeft;
        if (!this.timelineFold) this.syncHeaderHistoryPosition();
      }
      this.onTimelineScroll(timeline);
      if (!this._middleScroll && !this._timelineScrollRaf) {
        this.rememberViewPosition('timeline', timeline);
      }
      this.timelineFold?.syncScroll();
    });
    timelineHeader.addEventListener('wheel', event => {
      this.onTimelineWheel(event, timeline);
      if (event.defaultPrevented || event.ctrlKey) return;
      const unit = event.deltaMode === 1 ? TIMELINE_ROW_HEIGHT
        : event.deltaMode === 2 ? timeline.clientHeight : 1;
      event.preventDefault();
      timeline.scrollBy(event.deltaX * unit, event.deltaY * unit);
    }, { passive: false });
    timeline.addEventListener('wheel', event => {
      this.onTimelineWheel(event, timeline);
    }, { passive: false });
    timeline.addEventListener('pointerdown', event => {
      if (event.button === 1) { this.beginMiddleTimelineScroll(timeline, event); return; }
      if (event.button !== 0) return;
      this._timelinePointerDown = true;
      this.clearProgrammaticScrollGuard();
      if (this.centerFollow !== true) {
        this.timelineFollow = false;
        this.clearPlayheadMorph?.();
      }
      this.cancelSmoothTimelineScroll();
    }, { passive: true });
    if (!this._pointerUpBound && typeof window !== 'undefined') {
      this._pointerUpBound = true;
      window.addEventListener('pointercancel', event => {
        if (this._middleScroll?.pointerId === event.pointerId) this.finishMiddleTimelineScroll(false);
        this._timelinePointerDown = false;
      }, { passive: true });
      window.addEventListener('pointerup', event => {
        this.onMiddleTimelineRelease(event);
        if (!this._timelinePointerDown || event.button !== 0) return;
        this._timelinePointerDown = false;
        const wrap = this.panelRoot?.querySelector?.('.tas-table-wrap');
        if (wrap && this.centerFollow === true && this._thumbDragDirty && this.session && !this._scrollSeeking) {
          this._thumbDragDirty = false;
          this.glideToFrame(wrap, this.session.frame);
        }
      }, { passive: true });
    }
    timeline.addEventListener('touchstart', () => {
      this._timelineTouchActive = true;
      this.clearProgrammaticScrollGuard();
      if (this.centerFollow !== true) {
        this.timelineFollow = false;
        this.clearPlayheadMorph?.();
      }
      this.cancelSmoothTimelineScroll();
    }, { passive: true });
    const endTouch = () => {
      if (!this._timelineTouchActive) return;
      this._timelineTouchActive = false;
      const wrap = this.panelRoot?.querySelector?.('.tas-table-wrap');
      if (wrap && this.centerFollow === true && this._thumbDragDirty && this.session && !this._scrollSeeking) {
        this._thumbDragDirty = false;
        this.glideToFrame(wrap, this.session.frame);
      }
    };
    timeline.addEventListener('touchend', endTouch, { passive: true });
    timeline.addEventListener('touchcancel', endTouch, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      this.timelineObserver?.disconnect();
      let resizeRaf = 0;
      let lastWidth = -1;
      this.timelineObserver = new ResizeObserver(() => {
        if (!this.active || resizeRaf) return;
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = 0;
          if (!this.active || !timeline.isConnected || !this.session) return;
          const width = timeline.clientWidth;
          if (width !== lastWidth && !this.timelineFold) this.syncHeaderHistoryPosition();
          lastWidth = width;
          this.resizeTimelineViewport(timeline);
        });
      });
      this.timelineObserver.observe(timeline);
    }
    const stepOnWheel = event => {
      if (event.ctrlKey || event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      event.preventDefault();
      if (!this.session || this.busy || this.recording) return;
      if (event.deltaY > 0 && this.session.roundEnded) {
        this.run(() => this.stepFrame(1));
        return;
      }
      const max = this.session.playableLength;
      const target = Math.min(max, Math.max(0, this.session.frame + Math.sign(event.deltaY)));
      if (target !== this.session.frame) this.run(() => this.seek(target));
    };
    for (const selector of ['.tas-timeline-title', '.tas-deck-header']) {
      this.panelRoot.querySelector(selector)?.addEventListener?.('wheel', stepOnWheel, { passive: false });
    }
    this.$('tas-milestones').addEventListener('click', event => {
      const marker = event.target.closest('[data-mark-frame]');
      if (marker) this.run(() => this.seek(Number(marker.dataset.markFrame)));
    });
    this.$('tas-review-bar')?.addEventListener?.('click', event => {
      const button = event.target.closest('button');
      if (!button || !this.session) return;
      timeline.focus({ preventScroll: true });
      if (button.dataset.jumpFrame !== undefined) {
        this.run(() => this.seek(Number(button.dataset.jumpFrame)));
      } else if (button.dataset.jumpIssue !== undefined) {
        const dir = Number(button.dataset.jumpIssue);
        const target = adjacentIssueFrame(this.lastReviewSummary, this.session.frame, dir);
        if (target !== null) this.run(() => this.seek(target));
      } else if (button.dataset.reviewApply === '1') {
        const seat = Number(button.dataset.reviewSeat);
        if (seat === 0 || seat === 1) {
          this.switchInputSeat(seat);
          this.run(() => { this.applySeatIntent(seat, this.session.frame, { autoStep: false }); });
        }
      }
    });
    click('tas-override', () => {
      this.toggleAiOverride();
      timeline.focus({ preventScroll: true });
    });
    click('tas-pad-intent', () => {
      timeline.focus({ preventScroll: true });
      this.applyCurrentSeatIntent({ autoStep: false });
    });
    this.$('tas-model-error-close').addEventListener('click', () => {
      this.showAssistModelError('');
      if (this.active) this.focusEditor('timeline');
    });
    if (this.assistModelError) this.showAssistModelError(this.assistModelError);
    const centerToggle = this.$('tas-center-follow');
    centerToggle?.addEventListener?.('click', () => {
      const nextLocked = this.centerFollow === false;
      const now = typeof performance !== 'undefined' ? performance.now() : 0;
      // Preserve live scroll position & velocity BEFORE cancelling the previous motion
      // so rapid Free <-> Lock clicking stays C1-continuous with zero brick-wall stops or speed kicks.
      const activeMotion = this._scrollMotion;
      let carryVel = Number.isFinite(this._scrollVel) ? this._scrollVel : 0;
      const carryScroll = Number.isFinite(activeMotion?.scrollPos) ? activeMotion.scrollPos : timeline.scrollTop;
      if (!activeMotion && !this.centerFollow && (now - (this._freeScrollTs ?? 0)) < 80 && Number.isFinite(this._freeScrollVel)) {
        carryVel = Math.max(-2400, Math.min(2400, this._freeScrollVel));
      }
      this.centerFollow = nextLocked;
      saveCenterFollow(this.centerFollow);
      this.syncCenterToggleButton?.();
      const shell = this.$('tas-timeline-shell');
      const wasMorphing = shell?.dataset?.playheadMorph;
      this.clearPlayheadMorph?.();
      this.cancelSmoothTimelineScroll();
      this.cancelScrollSeek?.();
      this._wheelDeltaAccum = 0;
      if (this.centerFollow && this.session) {
        const target = this.session.frame;
        // Anchor playhead directly onto the selected row BEFORE flipping locked=1
        // and seed the pixel-identical Free look so it seamlessly turns teal while gliding.
        this._visualFrame = target;
        this._syncPlayheadInset?.(timeline);
        this._positionPlayhead(target * TIMELINE_ROW_HEIGHT - timeline.scrollTop);
        if (shell) {
          if (!wasMorphing) {
            shell.dataset.playheadMorph = 'from-free';
            shell.dataset.centerLocked = '1';
            const bar = shell.querySelector?.('.tas-center-playhead');
            if (bar) void bar.offsetWidth;
            delete shell.dataset.playheadMorph;
          } else {
            shell.dataset.centerLocked = '1';
          }
        }
        this.timelineFollow = true;
        this.animateCenterLockOn(timeline, target, { initialVelocity: carryVel, initialScroll: carryScroll });
      } else {
        const curFrame = this.session?.frame ?? 0;
        this._visualFrame = curFrame;
        this.timelineFollow = false;
        this.clearProgrammaticScrollGuard();
        // Complementary cross-fade: overlay fades opacity 1 -> 0 while tr.current fades 0 -> 1,
        // so both start (t=0) and cleanup (t=215ms) have 0px discontinuity.
        this._syncPlayheadInset?.(timeline);
        this._positionPlayhead(curFrame * TIMELINE_ROW_HEIGHT - timeline.scrollTop);
        if (shell) {
          shell.dataset.centerLocked = '0';
          shell.dataset.playheadMorph = 'to-free-start';
          const bar = shell.querySelector?.('.tas-center-playhead');
          if (bar) void bar.offsetWidth;
          shell.dataset.playheadMorph = 'to-free';
          this._playheadMorphTimer = setTimeout(() => {
            this._playheadMorphTimer = 0;
            if (shell.dataset.playheadMorph === 'to-free' && this._scrollMotion?.kind !== 'free-coast') {
              this.handoffPlayheadMorph(shell);
            }
          }, 215);
        }
        if (Math.abs(carryVel) > 30 && typeof requestAnimationFrame === 'function') {
          this.coastTimelineScroll(timeline, carryVel, carryScroll);
        } else {
          this.refreshRows(false, timeline.scrollTop, timeline.clientHeight);
        }
      }
      this.hideEvalPopover?.();
      timeline.focus({ preventScroll: true });
    });

    const transportToggle = this.$('tas-transport-toggle');
    transportToggle?.addEventListener?.('click', () => {
      this.noteTimelineDrawerMotion();
      this.transportOpen = !this.transportOpen;
      const box = this.$('tas-transport-drawer');
      if (box) {
        box.dataset.collapsed = this.transportOpen ? '0' : '1';
        box.inert = !this.transportOpen;
      }
      transportToggle.setAttribute('aria-expanded', String(this.transportOpen));
      this.hideEvalPopover?.();
      timeline.focus({ preventScroll: true });
    });
    const initialTransport = this.$('tas-transport-drawer');
    if (initialTransport) initialTransport.inert = !this.transportOpen;

    const deckToggle = this.$('tas-deck-toggle');
    deckToggle?.addEventListener?.('click', () => {
      this.noteTimelineDrawerMotion();
      this.deckOpen = this.deckOpen === false;
      const box = this.$('tas-deck-collapse');
      if (box) {
        box.dataset.collapsed = this.deckOpen ? '0' : '1';
        box.inert = !this.deckOpen;
      }
      deckToggle.setAttribute('aria-expanded', String(this.deckOpen));
      this.hideEvalPopover?.();
      timeline.focus({ preventScroll: true });
    });
    const initialDeck = this.$('tas-deck-collapse');
    if (initialDeck) initialDeck.inert = this.deckOpen === false;

    // Universal sleek custom hover popover across the entire page (Watch, Play, TAS, & all modal dialogs).
    this._tipBoundRoots ??= new WeakSet();
    this.bindTooltipRoot = (root) => {
      if (!root?.addEventListener || this._tipBoundRoots.has(root)) return;
      this._tipBoundRoots.add(root);
      root.addEventListener('pointerover', event => {
        const target = event.target?.closest?.('[data-tip-head]');
        if (target) this.scheduleEvalPopover(target);
      });
      root.addEventListener('pointerout', event => {
        const leaving = event.target?.closest?.('[data-tip-head]');
        const entering = event.relatedTarget?.closest?.('[data-tip-head]');
        if (leaving && leaving !== entering) {
          if (entering) this.scheduleEvalPopover(entering);
          else this.hideEvalPopover();
        }
      });
      root.addEventListener('focusin', event => {
        const target = event.target?.closest?.('[data-tip-head]');
        if (target && target.matches?.(':focus-visible')) this.showEvalPopover(target);
      });
      root.addEventListener('focusout', event => {
        if (!root.contains(event.relatedTarget)) this.hideEvalPopover();
      });
      root.addEventListener('pointerdown', () => this.hideEvalPopover());
      // Dismiss any active popover immediately when any scrollable region scrolls
      // so clipped items never leave a floating tooltip obscuring headers or buttons.
      root.addEventListener('scroll', () => {
        if (this._visibleTipAnchor || this._tipTimer) this.hideEvalPopover(true);
      }, { capture: true, passive: true });
      root.addEventListener('wheel', () => {
        if (this._visibleTipAnchor || this._tipTimer) this.hideEvalPopover(true);
      }, { capture: true, passive: true });
    };
    if (typeof document !== 'undefined' && document.body) {
      this.bindTooltipRoot(document.body);
    } else {
      this.bindTooltipRoot(this.panelRoot);
      this.bindTooltipRoot(this.toolsRoot);
      this.bindTooltipRoot(this.configRoot);
      this.bindTooltipRoot(this.utilityRoot);
      this.bindTooltipRoot(this.$('tas-global'));
      this.bindTooltipRoot(this.$('tas-ammo'));
    }
    this.panelRoot.querySelectorAll('[data-move-combo]').forEach(button => button.addEventListener('click', event => {
      timeline.focus({ preventScroll: true });
      const autoStep = !event.shiftKey && this.autoAdvance !== false;
      this.run(() => this.setFrameMoveCombo(this.inputSeat(), Number(button.dataset.moveCombo), {
        autoStep, replaceAdvance: true, keepOnPad: false,
      }));
    }));
    this.panelRoot.querySelectorAll('[data-fire-choice]').forEach(button => button.addEventListener('click', event => {
      timeline.focus({ preventScroll: true });
      const fireVal = Number(button.dataset.fireChoice);
      const autoStep = false;
      this.run(() => this.setFrameFire(this.inputSeat(), fireVal, { autoStep, keepOnPad: false }));
    }));
    this.panelRoot.querySelectorAll('[data-pad-bit]').forEach(button => button.addEventListener('click', () => {
      timeline.focus({ preventScroll: true });
      this.run(() => this.toggleFrameBit(this.inputSeat(), Number(button.dataset.padBit), { autoStep: false, keepOnPad: false }));
    }));
    this.$('tas-rows').addEventListener('click', event => {
      const cell = event.target.closest('button');
      if (!cell) return;
      timeline.focus({ preventScroll: true });
      if (cell.dataset.adoptGhost === '1') {
        const holdFrame = !!event.shiftKey;
        this.run(() => { this.applySeatGhost(this.inputSeat(), this.session?.frame, { fromShortcut: true, holdFrame }); });
        return;
      }
      const index = Number(cell.dataset.frame);
      const seat = Number(cell.dataset.seat);
      const bit = Number(cell.dataset.bit);
      const applyIntent = cell.dataset.applyIntent === '1';
      this.run(async () => {
        if (seat === 0 || seat === 1) this.switchInputSeat(seat);
        if (index !== this.session.frame) await this.seek(index);
        else if (!bit && !applyIntent) this.stopRecording();
        if (applyIntent && this.session.frame === index) {
          this.applySeatIntent(seat, index, { autoStep: false, keepOnPad: false });
        } else if (bit && this.session.frame === index) {
          await this.toggleFrameBit(seat, bit, { autoStep: false, keepOnPad: false });
        }
      });
    });
  }

  commitGlobalPosition(frame) {
    this.globalPreview = false;
    if (!this.hooks.paused()) { this.refreshGlobal(); return; }
    const previousTarget = this.globalSeekTarget;
    if (previousTarget == null) return this.run(() => this.seekGlobal(frame));
    this.pinGlobalSeek(frame);
    if (frame !== previousTarget) this.globalSeekController?.abort();
  }

  async seekGlobal(frame, { keepStepHold = false } = {}) {
    this.pinGlobalSeek(frame);
    try {
      this.stopRecording({ keepStepHold });
      const timeline = this.session?.globalTimeline?.();
      const seg = timeline?.segments?.findLast?.(item => item.start <= frame);
      const missing = seg ? this.unloadedControllersUpTo(seg.mapIndex) : this.unloadedActiveMapControllers();
      if (missing) {
        await this.hooks.ensureControllers?.(missing, { showLoader: true, onProgress: info => this.noteModelProgress(info) });
      }
      await this.withSeek(async options => {
        for (;;) {
          const target = this.globalSeekTarget;
          const controller = this.globalSeekController = new AbortController();
          try {
            await this.session.seekGlobalAsync(target, { ...options, signal: controller.signal });
            break;
          } catch (error) {
            if (!controller.signal.aborted || error.name !== 'AbortError') throw error;
            this.status('');
          }
        }
        this.afterSeek();
        this.hooks.onMapSelected?.();
        this.status('');
        this.autoSave();
      });
    } finally {
      this.globalSeekController = null;
      this.globalSeekTarget = null;
      this.refreshGlobal();
    }
  }

  pinGlobalSeek(frame) {
    this.globalSeekTarget = frame;
    const range = this.$('tas-global-range');
    range.value = frame;
    this.showGlobalPosition(frame, range.max, this.globalSeekLabel(), { scrubMode: 'click' });
    range.setAttribute('aria-valuetext', `${this.words.frame} ${frame} · ${this.globalSeekLabel()}`);
  }

  globalSeekLabel() {
    return this.language === 'zh' ? '正在定位' : 'Seeking';
  }

  showGlobalPosition(frame, length, note = '', { scrubMode = 'instant' } = {}) {
    const progress = Number(length) > 0 ? Math.min(100, Math.max(0, 100 * Number(frame) / Number(length))) : 0;
    this.setScrubProgress(this.$('tas-global-track'), progress, scrubMode);
    this.$('tas-global-position').textContent = `${frame} / ${length} ${this.words.frames}`;
    const label = this.$('tas-global-label');
    const caption = note || (this.language === 'zh' ? '全局进度' : 'Project timeline');
    if (label.textContent !== caption) label.textContent = caption;
  }

  readSeed() {
    const seed = Number(this.$('tas-seed').value);
    if (!/^\d+$/.test(this.$('tas-seed').value) || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error(this.words.invalidSeed);
    return seed;
  }

  async create() {
    this.stopRecording();
    if (!this.session) {
      const controllers = [0, 1].map(seat => this.$(`tas-controller-${seat}`).value);
      this.setSession(await this.hooks.create({ seed: randomSeed(), controllers, mapSeeds: [] }));
      this.discoverDrafts();
      this.status(this.words.ready);
      return;
    }
    const dialog = this.$('tas-new-dialog');
    if (dialog.open) return;
    const current = this.hooks.currentProject?.();
    this.$('tas-new-note').textContent = current && (current.id || this.session.totalFrames)
      ? (this.language === 'zh' ? `「${current.title}」将保留在工程列表中。` : `“${current.title}” stays in the project list.`)
      : '';
    this.$('tas-new-status').textContent = '';
    this.$('tas-new-name').value = '';
    const controllers = this.currentControllers();
    [this.$('tas-new-red').value, this.$('tas-new-black').value] = controllers;
    this.$('tas-new-name').placeholder = this.defaultProjectName(controllers);
    syncPickers(dialog);
    this.hideEvalPopover?.(true);
    dialog.showModal();
  }

  defaultProjectName(controllers) {
    const label = value => value === 'manual'
      ? (this.words?.manual ?? 'Manual') : (CONTROLLER_NAMES[value] ?? value);
    const now = new Date();
    const pad = value => String(value).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
      + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    return `${label(controllers[0])} vs ${label(controllers[1])} · ${stamp}`;
  }

  async createNamedProject() {
    const controllers = ['red', 'black'].map(side => this.$(`tas-new-${side}`).value);
    const title = this.$('tas-new-name').value.trim() || this.defaultProjectName(controllers);
    this.busy = true;
    this.refresh();
    try {
      this.setSession(await this.hooks.createNamedProject({ seed: randomSeed(), controllers, mapSeeds: [] }, title));
      this.$('tas-new-dialog').close();
      this.$('tas-library').close();
      this.status(this.words.ready);
      if (this.active) this.focusEditor('timeline');
    } catch (error) {
      this.$('tas-new-status').textContent = error.message ?? String(error);
      this.afterSeek();
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  async applyControllers() {
    const controllers = [0, 1].map(seat => this.$(`tas-controller-${seat}`).value);
    if (controllers.every((controller, seat) => controller === this.currentControllers()[seat])) return;
    if (this.isReadOnlyRecording() && !await this.confirmConvertToTas(this.language === 'zh' ? '切换控制器' : 'Change controllers')) {
      this.syncGeneratorPickers();
      return;
    }
    const missing = this.hooks.hasUnloadedControllers?.(controllers);
    if (missing) {
      // Never block the timeline editor on a 200 MB+ model download: kick off
      // background loading, keep the current active controllers editable, and
      // auto-apply once the weights arrive (unless the user switched away).
      const reqId = (this._pendingControllerReq = (this._pendingControllerReq ?? 0) + 1);
      const targetSession = this.session;
      const zh = this.language === 'zh';
      const missingNames = controllers
        .filter((id) => id !== 'manual' && this.hooks.hasUnloadedControllers?.([id]))
        .map((id) => CONTROLLER_NAMES[id] ?? id);
      const label = [...new Set(missingNames)].join(' / ') || 'AI';
      this.syncGeneratorPickers();
      this.status(zh
        ? `正在后台下载 ${label}（可在右上模型库查看进度），期间可继续编辑或选用其他模型`
        : `Downloading ${label} in the background (check Model Library for progress) — you can keep editing or use other models`);
      const loader = this.hooks.preloadControllers
        ? this.hooks.preloadControllers(controllers, { onProgress: info => this.noteModelProgress(info) })
        : this.hooks.ensureControllers?.(controllers, { showLoader: false, onProgress: info => this.noteModelProgress(info) });
      Promise.resolve(loader).then(async () => {
        if (this._pendingControllerReq !== reqId || this.session !== targetSession) return;
        if (this.hooks.hasUnloadedControllers?.(controllers)) return;
        if (this.recording || this.busy || this.seeking) {
          this.status(zh
            ? `${label} 已在后台加载完成，随时可切换选用`
            : `${label} finished loading in the background and is ready to select`);
          return;
        }
        try {
          await this.mutate(this.words.controllerApplied, async () => {
            this.session.setControllersAtCursor(controllers);
            this.afterSeek();
            this.status(zh ? `${label} 加载完成，已从当前帧切换` : `${label} ready — switched from this frame`);
          });
        } catch (error) {
          this.afterSeek();
          this.status(error?.message ?? String(error), true);
        }
      }, (error) => {
        if (this._pendingControllerReq !== reqId || this.session !== targetSession) return;
        this.status(error?.message ?? String(error), true);
      });
      return;
    }
    this._pendingControllerReq = (this._pendingControllerReq ?? 0) + 1;
    try {
      await this.mutate(this.words.controllerApplied, async () => {
        await this.hooks.ensureControllers?.(controllers, { showLoader: false, onProgress: info => this.noteModelProgress(info) });
        this.session.setControllersAtCursor(controllers);
        this.afterSeek();
        this.status(this.words.controllerApplied);
      });
    } catch (error) {
      this.afterSeek(); // reconfigure has rolled back; show the actual controls.
      throw error;
    }
  }

  async finishProjectSwitch() {
    this.session.resetIntents?.();
    if (this.hooks.adoptProject) {
      this.session.resetHistory();
      this.busy = true;
      this.refresh();
      try { await this.hooks.saveProject(); }
      finally { this.busy = false; this.refresh(); }
    }
    this.$('tas-library')?.close?.();
  }

  setSession(session) {
    this.finishMiddleTimelineScroll(false);
    this.stopRecording();
    this.clearKeyboard();
    this._pendingControllerReq = (this._pendingControllerReq ?? 0) + 1;
    this.session = session;
    const initControllers = session?.controllersAt?.() ?? session?.config?.controllers ?? [];
    // When opening a Play-mode recording (seat 0 = Black AI, seat 1 = Red Player),
    // default the editor focus to the human seat instead of the AI opponent.
    this.editSeat = (initControllers[0] !== 'manual' && initControllers[1] === 'manual') ? 1 : 0;
    this.unsaved = false;
    session.resetIntents?.();
    session.setIntentEnabled?.(this.assist.enabled);
    session.setIntentMode?.(this.assist.mode ?? 'frame', this.assist.rolloutAnchor ?? 'first_diff');
    this.assistSourceRequests = [];
    this.assist.sources.forEach((source, seat) => {
      const controller = AI_CONTROLLERS.find(model => model.id === source && model.tas !== false);
      const offloaded = controller && !!this.hooks.canOffloadAssistController?.(source);
      const needsLoad = controller && !offloaded && (this.hooks.hasUnloadedControllers
        ? this.hooks.hasUnloadedControllers([source]) : controller.kind === 'policy' && !session.identity?.[source]);
      const ready = source === 'follow' || source === 'off' || (controller && !needsLoad);
      session.setIntentSource?.(seat, ready ? source : DEFAULT_ASSIST_SOURCE);
      if (controller && !ready && !this._startupViewportRestore) void this.setAssistSource(seat, source, { restoring: true });
      this.syncAssistSourceSelect(this.$('tas-assist-source-' + seat), source);
    });
    this.syncGeneratorPickers();
    this.afterSeek({ restoreViewport: true });
    if (this.active) this.focusEditor('timeline');
  }

  setActive(active) {
    if (!active) this.finishMiddleTimelineScroll(false);
    const wasActive = this.active;
    if (wasActive && !active) this.flushViewPositions(true);
    this.stopRecording();
    this.active = active;
    this.configRoot.hidden = !active;
    this.toolsRoot.hidden = !active;
    this.$('tas-help').hidden = !active;
    this.panelRoot.hidden = !active;
    this.$('tas-ammo').hidden = !active;
    if (!active) {
      this._lastWrapHeight = 0;
      this.clearPlayheadMorph?.();
      this.cancelSmoothTimelineScroll?.();
      this.cancelScrollSeek?.();
      this.videoExportController?.abort();
      this.$('tas-video-dialog')?.close();
      this.$('tas-export-dialog')?.close();
      this.$('tas-new-dialog')?.close();
      this.$('tas-assist-dialog')?.close();
      this.unmountKeySettings();
      if (this.$('tas-library')?.open) this.$('tas-library').close();
    } else if (!wasActive) {
      this._snapTimelineNext = true;
    }
    this.$('screen').tabIndex = active ? 0 : -1;
    if (active) {
      this.afterSeek({ restoreViewport: !wasActive });
      this.status(this.words.ready);
      this.focusEditor('timeline');
    }
  }

  setLanguage(language) {
    if (this.language === language) return;
    this.finishStepHold();
    this.finishMiddleTimelineScroll(false);
    if (this.active) this.flushViewPositions(true);
    this.language = language;
    this.build();
    if (this.active && this.session && !this._startupViewportRestore) this.restoreViewPositions();
  }

  async run(action) {
    if (this.busy || this.dialogOpen) return;
    this._skipTrailingRefresh = false;
    const formatErr = (error) => {
      const raw = String(error?.message ?? error ?? '');
      const zh = this.language === 'zh';
      if (raw.includes('unreachable') && raw.length < 48) {
        return zh
          ? '模型或引擎发生内部异常（unreachable）：当前自定义地图若含空洞/异形边界或超出 12×10，神经网络 AI（T1.0 / T0.5 / T0.8r2 / R2.1）可能无法解析；可补全空洞或改用 Hybrid / Killfield / Laika。'
          : 'Internal WASM trap (unreachable): neural models (T1.0 / T0.5 / T0.8r2 / R2.1) may fail on non-rectangular maps with holes or maps over 12×10. Try filling holes or switching to Hybrid / Killfield / Laika.';
      }
      return raw;
    };
    try { await action(); if (!this._skipTrailingRefresh) this.refresh(); }
    catch (error) { console.error('TAS operation failed', error); const msg = formatErr(error); try { this.stopRecording(); } catch {} this.status(msg, true); try { this.refresh(); } catch {} }
    finally { this._skipTrailingRefresh = false; }
  }

  /** The keymap, created on first use. A partially constructed instance (or a
   *  test double that only borrows the prototype) still gets working defaults
   *  instead of crashing on an undefined keymap. */
  hotkeys() {
    return this.keymap ??= new TasKeymap();
  }

  /** Stop listening for a rebind keystroke. The editor itself needs no Teardown:
   *  it lives inside the shared shortcuts list (see shortcutListHtml). */
  unmountKeySettings() {
    this.cancelKeyCapture();
  }

  /** Localized key label, so the shortcuts dialog never shows "Num Add". */
  keyLabel(code) {
    return codeLabel(code, this.language);
  }

  /** The shortcuts list. Raised keycaps are editable (click to replace, remove
   *  even the last key to unbind, or add alternates); flat muted chips are fixed
   *  system combos so editable vs fixed keys are unmistakable at a glance. */
  shortcutListHtml() {
    const groups = this._shortcutGroups ?? [];
    const zh = this.language === 'zh';
    const keymap = this.hotkeys();
    const rebind = this._keymapRebinding;
    const fixedTipHead = escHtml(zh ? '系统固定快捷键' : 'Fixed system shortcut');
    const fixedTipBody = escHtml(zh ? '该内置组合键暂不支持自定义修改' : 'Built-in shortcut (cannot be rebound)');
    const renderStatic = (spec) => spec
      .map(chord => chord.map(k => `<kbd data-tip-head="${fixedTipHead}" data-tip-body="${fixedTipBody}" class="kbd-fixed kbd-key">${escHtml(k)}</kbd>`).join('<span class="kbd-plus" aria-hidden="true">+</span>'))
      .join('<span class="kbd-sep" aria-hidden="true">/</span>');
    const renderEditable = (actionId, rowMods = null, fixedAliases = null) => {
      const action = keyAction(actionId);
      const codes = keymap.codesFor(actionId);
      const custom = keymap.isCustom(actionId);
      const adding = rebind?.actionId === actionId && rebind?.mode === 'add';
      const mod = rowMods ?? (action?.requiresShift ? 'Shift' : null);
      const prefixHtml = fixedAliases?.length
        ? `${renderStatic(fixedAliases)}<span class="kbd-sep" aria-hidden="true">/</span>`
        : '';
      const chips = codes.length
        ? codes.map((code, idx) => {
          const replacing = rebind?.actionId === actionId && rebind?.mode === 'replace' && rebind?.code === code;
          const conflicting = keymap.isCodeConflicting?.(actionId, code);
          const capLabel = replacing
            ? (zh ? '请按键…' : 'Press…')
            : this.keyLabel(code);
          const modHtml = mod
            ? `<em class="kbd-mod">${escHtml(mod)}</em><span class="kbd-plus" aria-hidden="true">+</span>`
            : '';
          const sep = idx > 0 ? '<span class="kbd-sep" aria-hidden="true">/</span>' : '';
          const tipHead = replacing
            ? (zh ? '等待输入新按键' : 'Waiting for new key')
            : (zh ? `替换按键 ${this.keyLabel(code)}` : `Replace ${this.keyLabel(code)}`);
          const tipBody = replacing
            ? (zh ? '直接按下目标键即可绑定；按 Esc、点取消或点空白处退出' : 'Press any key to bind; Esc, Cancel, or click blank space to exit')
            : (zh ? '点击此键帽直接替换；悬停或开启「编辑按键」后可点右上 × 删除' : 'Click to replace; hover or enable Edit keys to remove via ×');
          const remHead = zh ? `移除 ${this.keyLabel(code)}` : `Remove ${this.keyLabel(code)}`;
          const remBody = codes.length <= 1
            ? (zh ? '删除最后一个按键，将该功能设为未绑定（随时可点「未绑定」或 ↺ 恢复）' : 'Remove the last key to leave this action unbound (rebind or reset anytime)')
            : (zh ? '移除该备用按键' : 'Remove this alternate key');
          return `${sep}<span class="tas-key-chip${custom ? ' is-custom' : ''}${conflicting ? ' is-conflict' : ''}${replacing ? ' is-capturing' : ''}">` +
            `<button type="button" class="tas-key-cap" data-key-replace="${escHtml(actionId)}" data-key-code="${escHtml(code)}" data-tip-head="${escHtml(tipHead)}" data-tip-body="${escHtml(tipBody)}">${modHtml}<span>${escHtml(capLabel)}</span></button>` +
            `<button type="button" class="tas-key-remove" data-key-remove="${escHtml(actionId)}" data-key-code="${escHtml(code)}" aria-label="${escHtml(remHead)}" data-tip-head="${escHtml(remHead)}" data-tip-body="${escHtml(remBody)}">×</button></span>`;
        }).join('')
        : `<button type="button" class="tas-key-empty${adding ? ' is-capturing' : ''}" data-key-add="${escHtml(actionId)}" data-tip-head="${escHtml(adding ? (zh ? '等待输入新按键' : 'Waiting for key') : (zh ? '未绑定按键' : 'Unbound'))}" data-tip-body="${escHtml(adding ? (zh ? '按下任意键绑定；按 Esc 或点空白处取消' : 'Press any key to bind; Esc or click blank space to cancel') : (zh ? '当前无绑定按键，点击立即添加' : 'No key bound; click to assign one'))}">${adding ? escHtml(zh ? '请按键…' : 'Press…') : escHtml(zh ? '未绑定' : 'Unbound')}</button>`;
      const addBtnHtml = codes.length
        ? `<button type="button" class="tas-key-add${adding ? ' is-capturing' : ''}" data-key-add="${escHtml(actionId)}" aria-label="${escHtml(zh ? '添加备用按键' : 'Add alternate key')}" data-tip-head="${escHtml(adding ? (zh ? '取消添加' : 'Cancel adding') : (zh ? '添加备用按键' : 'Add alternate key'))}" data-tip-body="${escHtml(adding ? (zh ? '再次点击、按 Esc 或点空白处取消' : 'Click again, press Esc, or click blank space to cancel') : (zh ? '为此操作额外增加一个可触发按键' : 'Add another key that triggers this action'))}">${adding ? escHtml(zh ? '请按键…' : 'Press…') : '+'}</button>`
        : '';
      const revBtnHtml = custom
        ? `<button type="button" class="tas-key-revert" data-key-revert="${escHtml(actionId)}" aria-label="${escHtml(zh ? '恢复默认按键' : 'Restore default key')}" data-tip-head="${escHtml(zh ? '恢复该项默认按键' : 'Reset action to default')}" data-tip-body="${escHtml(zh ? '撤回此操作的自定义修改' : 'Restore shipped default keys for this action')}">↺</button>`
        : '';
      return `<span class="tas-key-chips">${prefixHtml}${chips}` +
        `<span class="tas-key-tools">${addBtnHtml}${revBtnHtml}</span></span>`;
    };
    const sections = groups.map(([title, rows, span]) => {
      const body = rows.map(([keys, description, actionId, rowMods, fixedAliases]) => {
        const cell = actionId ? renderEditable(actionId, rowMods, fixedAliases) : renderStatic(keys);
        return `<div class="${actionId ? 'tas-help-row-editable tas-help-editable' : 'tas-help-row-fixed'}"><dt>${cell}</dt><dd>${description}</dd></div>`;
      }).join('');
      return `<section${span === 'full' ? ' class="tas-help-section-full"' : ''}><h3>${title}</h3><dl>${body}</dl></section>`;
    });
    const conflicts = keymap.conflicts();
    const note = conflicts.length
      ? `<p class="tas-keys-conflicts">${zh ? '按键冲突（按下时优先触发排在前面的操作）：' : 'Key conflicts (first action wins): '}${
        conflicts.map(([code, ids]) => `<strong>${escHtml(this.keyLabel(code))}</strong> → ${ids.map(id => escHtml(actionName(keyAction(id), this.language))).join(' / ')}`).join('；')}</p>`
      : '';
    const anyCustom = keymap.custom?.size > 0;
    return `${note}${sections.join('')}
      <div class="tas-keys-footer">
        <span class="tas-keys-footer-hint">${zh ? '立体键帽可点击修改或点 × 移除（支持清空为未绑定）；扁平浅色键为系统固定组合' : 'Raised keycaps are editable (click to replace or × to remove/unbind); flat muted badges are fixed system shortcuts'}</span>
        <button id="tas-keys-reset" type="button"${anyCustom ? '' : ' disabled'}>${zh ? '恢复全部默认按键' : 'Reset all keys'}</button>
      </div>`;
  }

  /** Sync header toggle, custom counter, and live capture/status banner in #tas-help-dialog. */
  syncShortcutDialogChrome() {
    const zh = this.language === 'zh';
    const keymap = this.hotkeys();
    const customCount = keymap.custom?.size ?? 0;
    const host = this.$?.('tas-help-sections');
    if (host?.dataset) {
      host.dataset.editMode = this._keymapEditMode ? '1' : '0';
      host.dataset.capturing = this._keymapRebinding ? '1' : '0';
    }
    const editBtn = this.$?.('tas-keys-edit-toggle');
    if (editBtn) {
      editBtn.setAttribute('aria-pressed', String(!!this._keymapEditMode));
      editBtn.textContent = this._keymapEditMode
        ? (zh ? '完成编辑' : 'Done editing')
        : (zh ? '编辑按键' : 'Edit keys');
    }
    const pill = this.$?.('tas-keys-custom-pill');
    if (pill) {
      pill.hidden = customCount === 0;
      pill.textContent = zh ? `已自定义 ${customCount} 项` : `${customCount} custom`;
    }
    const banner = this.$?.('tas-keys-banner');
    if (banner) {
      const rebind = this._keymapRebinding;
      const notice = this._keymapNotice;
      const cancelBtnHtml = rebind
        ? `<button type="button" id="tas-keys-cancel-capture" class="tas-keys-cancel-btn">${zh ? '取消 (Esc)' : 'Cancel (Esc)'}</button>`
        : '';
      if (notice?.error) {
        banner.hidden = false;
        banner.dataset.state = 'error';
        banner.innerHTML = `<span class="tas-keys-banner-msg">${escHtml(notice.text)}</span>${cancelBtnHtml}`;
      } else if (rebind) {
        banner.hidden = false;
        const act = actionName(keyAction(rebind.actionId), this.language);
        banner.dataset.state = 'capturing';
        const msg = rebind.mode === 'replace'
          ? (zh ? `正在替换「${act}」的 ${this.keyLabel(rebind.code)} — 请直接按下新按键，或点击空白处 / 取消退出`
            : `Replacing ${this.keyLabel(rebind.code)} on “${act}” — press a new key, click blank space, or Cancel`)
          : (zh ? `正在为「${act}」绑定按键 — 请直接按下新按键，或点击空白处 / 取消退出`
            : `Binding key for “${act}” — press a new key, click blank space, or Cancel`);
        banner.innerHTML = `<span class="tas-keys-banner-msg">${escHtml(msg)}</span>${cancelBtnHtml}`;
      } else {
        banner.hidden = true;
        banner.dataset.state = 'idle';
        banner.innerHTML = '';
      }
      banner.querySelector?.('#tas-keys-cancel-capture')?.addEventListener?.('click', () => {
        this._keymapNotice = null;
        this.cancelKeyCapture();
        this.refreshShortcutList();
      });
    }
  }

  /** Keep UI tooltips & aria-keyshortcuts in sync with user-rebound keys. */
  syncKeymapHints() {
    if (!this.panelRoot?.querySelector) return;
    const km = this.hotkeys();
    const zh = this.language === 'zh';
    const rec = km.formatActionKeys('record', this.language);
    const auto = km.formatActionKeys('auto-advance', this.language);
    const seatKey = km.formatActionKeys('seat', this.language);
    const assistKey = km.formatActionKeys('assist-render', this.language);
    const backKey = km.formatActionKeys('step-back', this.language);
    const fwdKey = km.formatActionKeys('step-forward', this.language);
    const playKey = km.formatActionKeys('playback', this.language);
    const joinKeys = (...parts) => parts.filter(Boolean).join(' / ');
    const setTip = (el, keys) => {
      if (!el?.dataset) return;
      if (keys) el.dataset.tipKeys = keys;
      else delete el.dataset.tipKeys;
    };
    setTip(this.$?.('tas-record'), rec);
    setTip(this.panelRoot.querySelector('[data-capture-mode="live"]'), rec);
    setTip(this.$?.('tas-auto-advance'), auto);
    setTip(this.$?.('tas-assist-open'), assistKey);
    setTip(this.$?.('tas-back'), joinKeys(backKey, zh ? '小键盘 /' : 'Num /'));
    setTip(this.$?.('tas-next'), joinKeys(fwdKey, zh ? '小键盘 *' : 'Num *'));
    setTip(this.$?.('tas-transport-toggle'), joinKeys(playKey, backKey, fwdKey));
    this.panelRoot.querySelectorAll('[data-seat-select]')?.forEach?.(btn => setTip(btn, seatKey));
  }

  /** Rebuild the shortcuts list in place after a binding changes. */
  refreshShortcutList() {
    const host = this.$?.('tas-help-sections');
    if (!host) return;
    host.innerHTML = this.shortcutListHtml();
    this.bindShortcutListEditing(host);
    this.syncShortcutDialogChrome();
  }

  /** Wire the editable chips inside the shortcuts list. */
  bindShortcutListEditing(host = this.$?.('tas-help-sections')) {
    if (!host) return;
    host.querySelectorAll('[data-key-replace]').forEach(button => {
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        this.beginKeyCapture(button.dataset.keyReplace, button.dataset.keyCode);
      });
    });
    host.querySelectorAll('[data-key-add]').forEach(button => {
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        this.beginKeyCapture(button.dataset.keyAdd, null);
      });
    });
    host.querySelectorAll('[data-key-remove]').forEach(button => {
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        this._keymapNotice = null;
        this.cancelKeyCapture();
        this.hideEvalPopover?.(true);
        this.hotkeys().removeCode(button.dataset.keyRemove, button.dataset.keyCode);
        this.afterKeymapChange();
      });
    });
    host.querySelectorAll('[data-key-revert]').forEach(button => {
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        this._keymapNotice = null;
        this.cancelKeyCapture();
        this.hideEvalPopover?.(true);
        this.hotkeys().resetAction(button.dataset.keyRevert);
        this.afterKeymapChange();
      });
    });
    host.querySelector('#tas-keys-reset')?.addEventListener('click', (event) => {
      event.stopPropagation();
      this._keymapNotice = null;
      this.cancelKeyCapture();
      this.hideEvalPopover?.(true);
      this.hotkeys().resetAll();
      this.afterKeymapChange();
      this.refresh();
    });
  }

  afterKeymapChange() {
    this.syncKeymapHints();
    this.refreshShortcutList();
    this.refresh();
  }

  /** Listen for exactly one keystroke and either replace `replaceCode` in place
   *  or add an alternate key to `actionId`. Clicking the same active control
   *  toggles capture off; Esc, Cancel button, or clicking blank space exits. */
  beginKeyCapture(actionId, replaceCode = null) {
    const prev = this._keymapRebinding;
    const sameTarget = !!prev
      && prev.actionId === actionId
      && ((replaceCode && prev.mode === 'replace' && prev.code === replaceCode)
        || (!replaceCode && prev.mode === 'add'));
    this.hideEvalPopover?.(true);
    this._keymapNotice = null;
    this.cancelKeyCapture();
    if (sameTarget) {
      this.refreshShortcutList();
      return;
    }
    const keymap = this.hotkeys();
    const zh = this.language === 'zh';
    this._keymapRebinding = replaceCode
      ? { actionId, mode: 'replace', code: replaceCode }
      : { actionId, mode: 'add', code: null };
    this.refreshShortcutList();
    let swallowKeyUp = null;
    const onKeyUp = (event) => {
      if (swallowKeyUp && event.code === swallowKeyUp) {
        event.preventDefault();
        event.stopImmediatePropagation();
        swallowKeyUp = null;
        globalThis.removeEventListener?.('keyup', onKeyUp, true);
        if (this._keymapKeyUpHandler === onKeyUp) this._keymapKeyUpHandler = null;
      }
    };
    const onKeyDown = (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (event.code === 'Escape' || event.key === 'Escape') {
        this._keymapNotice = null;
        this.cancelKeyCapture();
        this.refreshShortcutList();
        return;
      }
      if (!isBindableCode(event.code)) {
        const msg = isReservedNumpadCode(event.code)
          ? (zh
            ? `「${codeLabel(event.code, 'zh')}」为小键盘一体化固定按键，不能用于改键（请改用主键盘或方向键）`
            : `${codeLabel(event.code, 'en')} is reserved for the all-in-one numpad controls`)
          : (zh
            ? '该键不能用作快捷键（修饰键、Tab 与 Esc 为保留键）'
            : 'That key cannot be bound (modifiers, Tab & Esc are reserved)');
        this._keymapNotice = { error: true, text: msg };
        this.status(msg, true);
        this.syncShortcutDialogChrome();
        return;
      }
      const result = replaceCode
        ? keymap.replaceCode(actionId, replaceCode, event.code)
        : keymap.addCode(actionId, event.code);
      if (!result.ok && result.reason === 'duplicate') {
        const msg = zh ? '该键已绑定在此操作上，请换一个按键' : 'That key is already bound to this action';
        this._keymapNotice = { error: true, text: msg };
        this.status(msg, true);
        this.syncShortcutDialogChrome();
        return;
      }
      if (!result.ok) {
        const msg = zh ? '无法绑定该键' : 'Could not bind that key';
        this._keymapNotice = { error: true, text: msg };
        this.status(msg, true);
        this.syncShortcutDialogChrome();
        return;
      }
      swallowKeyUp = event.code;
      this._keymapKeyUpHandler = onKeyUp;
      globalThis.addEventListener?.('keyup', onKeyUp, true);
      this._keymapNotice = null;
      this.status('');
      this.cancelKeyCapture({ keepKeyUpSwallow: true });
      this.syncKeymapHints();
      this.refreshShortcutList();
      this.refresh();
    };
    const onPointerDown = (event) => {
      const target = event.target;
      // Clicking another key control, Cancel, or the dialog close button lets that control handle it.
      if (target?.closest?.('[data-key-replace], [data-key-add], [data-key-remove], [data-key-revert], #tas-keys-cancel-capture, #tas-keys-reset, #tas-keys-edit-toggle, .tas-help-heading form button')) {
        return;
      }
      // Clicking blank space or dialog backdrop cleanly exits key capture without closing the dialog.
      event.preventDefault();
      event.stopPropagation();
      this._keymapJustCancelledAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      this._keymapNotice = null;
      this.cancelKeyCapture();
      this.refreshShortcutList();
    };
    this._keymapCaptureHandler = onKeyDown;
    this._keymapCapturePointer = onPointerDown;
    globalThis.addEventListener?.('keydown', onKeyDown, true);
    globalThis.addEventListener?.('pointerdown', onPointerDown, true);
  }

  cancelKeyCapture({ keepKeyUpSwallow = false } = {}) {
    if (this._keymapCaptureHandler) {
      globalThis.removeEventListener?.('keydown', this._keymapCaptureHandler, true);
      this._keymapCaptureHandler = null;
    }
    if (this._keymapCapturePointer) {
      globalThis.removeEventListener?.('pointerdown', this._keymapCapturePointer, true);
      this._keymapCapturePointer = null;
    }
    if (!keepKeyUpSwallow && this._keymapKeyUpHandler) {
      globalThis.removeEventListener?.('keyup', this._keymapKeyUpHandler, true);
      this._keymapKeyUpHandler = null;
    }
    this._keymapRebinding = null;
  }

  status(message, error = false) {
    this.message = message;
    this.error = error;
    const node = this.$?.('tas-status');
    if (node) {
      node.textContent = message;
      node.classList?.toggle?.('error', error);
    }
    const projectStatus = error ? this.$?.('tas-project-status') : null;
    if (projectStatus && this.$?.('tas-library')?.open) {
      projectStatus.textContent = message;
      projectStatus.classList?.add?.('error');
    }
  }

  changed() { this.unsaved = true; this.autoSave(); this.refresh(); this.hooks.intentWake?.(); }
  afterSeek({ keepKeys = false, keepFrameQueue = false, followTimeline = true, restoreViewport = false, skipRefresh = false, skipIntentWake = false } = {}) {
    this.resetFrameOverwriteEdit();
    this.mousePad = null;
    if (!keepKeys) this.clearKeyboard({ keepFrameQueue });
    if (this.centerFollow !== true) this.clearPlayheadMorph?.();
    this.timelineFollow = followTimeline;
    this.syncGeneratorPickers();
    this.syncSeatRoleMarkup();
    this.hooks.resetClock();
    if (!skipRefresh) {
      if (restoreViewport && !this._startupViewportRestore) this.restoreViewPositions();
      else this.refresh();
    }
    if (!skipIntentWake) this.hooks.intentWake?.();
  }

  beginStartupViewportRestore() {
    this._startupViewportRestore = true;
    this.panelRoot.dataset.viewportRestoring = '1';
    if (this._startupEnterTimer) {
      clearTimeout(this._startupEnterTimer);
      this._startupEnterTimer = 0;
    }
    delete this.panelRoot.dataset.startupEnter;
  }

  finishStartupViewportRestore({ animateEnter = false } = {}) {
    this._startupViewportRestore = false;
    delete this.panelRoot.dataset.viewportRestoring;
    const smooth = !!animateEnter && !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    this._startupAnimateEnter = smooth;
    if (smooth) {
      this.panelRoot.dataset.startupEnter = '1';
      if (this._startupEnterTimer) clearTimeout(this._startupEnterTimer);
      this._startupEnterTimer = setTimeout(() => {
        this._startupEnterTimer = 0;
        delete this.panelRoot.dataset.startupEnter;
      }, 320);
    }
    try {
      this.restoreViewPositions();
    } finally {
      this._startupAnimateEnter = false;
    }
  }

  viewLayout() {
    const session = this.session;
    if (!session) return null;
    const projectId = this.hooks?.currentProject?.()?.id;
    const fallback = session.config?.seed;
    if (!projectId && !Number.isInteger(fallback)) return null;
    const key = VIEWPORT_STORAGE_PREFIX + (projectId ? 'project:' + projectId : 'seed:' + fallback);
    if (this._viewLayout?.key === key) return this._viewLayout;
    let data;
    try { data = JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { /* optional */ }
    return this._viewLayout = { key, maps: data?.maps, timelines: { ...data?.timelines } };
  }

  viewTimelineKey() {
    const s = this.session;
    const index = s?.activeMapIndex ?? 0;
    return String(index) + ':' + (s?.maps?.[index]?.id ?? 'current');
  }

  restoreViewPositions() {
    this.cancelSmoothTimelineScroll?.();
    this._restoreMapStrip = true;
    this._snapTimelineNext = true;
    // In center-locked mode, the viewport is always anchored cleanly to session.frame;
    // restoring a stale localStorage scrollTop would desync the playhead and trigger a rebound!
    if (this.centerFollow === true) {
      this._restoreTimelineTop = null;
      this.timelineFollow = true;
    } else {
      const top = this.viewLayout()?.timelines[this.viewTimelineKey()];
      this._restoreTimelineTop = Number.isFinite(top) && top >= 0 ? top : null;
      if (this._restoreTimelineTop != null) this.timelineFollow = false;
    }
    this.refresh();
  }

  rememberViewPosition(axis, element) {
    if (!this.active || !this.session || !element?.isConnected || this._startupViewportRestore ||
        this.busy || this.seeking || this._restoreTimelineTop != null || this._restoreMapStrip) return;
    if (axis === 'maps' ? !element.clientWidth || element.scrollWidth <= element.clientWidth
      : !element.clientHeight || element.scrollHeight <= element.clientHeight) return;
    const layout = this.viewLayout();
    if (!layout) return;
    if (axis === 'maps') {
      if (layout.maps === element.scrollLeft) return;
      layout.maps = element.scrollLeft;
    } else {
      const key = this.viewTimelineKey();
      if (layout.timelines[key] === element.scrollTop) return;
      layout.timelines[key] = element.scrollTop;
    }
    (this._viewWrites ??= new Map()).set(layout.key, layout);
    if (!this._viewWriteTimer) this._viewWriteTimer = setTimeout(() => this.flushViewPositions(), 200);
  }

  flushViewPositions(capture = false) {
    if (capture) {
      this.rememberViewPosition('maps', this.$('tas-map-picker'));
      this.rememberViewPosition('timeline', this.panelRoot?.querySelector?.('.tas-table-wrap'));
    }
    clearTimeout(this._viewWriteTimer);
    this._viewWriteTimer = null;
    for (const [key, layout] of this._viewWrites ?? []) {
      try { localStorage.setItem(key, JSON.stringify({ maps: layout.maps, timelines: layout.timelines })); } catch { /* optional */ }
    }
    this._viewWrites?.clear();
  }

  unloadedActiveMapControllers() {
    if (!this.session || !this.hooks?.hasUnloadedControllers) return null;
    const ids = new Set(this.session.controllersAt?.() ?? this.session.config?.controllers ?? []);
    const activeMap = this.session.maps?.[this.session.activeMapIndex];
    for (const track of activeMap?.generators ?? []) {
      for (const entry of track ?? []) if (Array.isArray(entry) && entry[1]) ids.add(entry[1]);
    }
    const list = [...ids];
    return this.hooks.hasUnloadedControllers(list) ? list : null;
  }

  unloadedControllersUpTo(mapIndex) {
    if (!this.session || !this.hooks?.hasUnloadedControllers) return null;
    const maps = this.session.maps ?? [];
    const limit = Math.max(0, Math.min(maps.length - 1, mapIndex ?? 0));
    const ids = new Set();
    for (let i = 0; i <= limit; i++) {
      const m = maps[i];
      const hasInitialOverride = [0, 1].map((seat) => {
        const track = m?.generators?.[seat];
        return Array.isArray(track) && track.some((e) => Array.isArray(e) && e[0] === 0 && e[1]);
      });
      for (let seat = 0; seat < 2; seat++) {
        if (!hasInitialOverride[seat] && this.session.config?.controllers?.[seat]) {
          ids.add(this.session.config.controllers[seat]);
        }
        for (const entry of m?.generators?.[seat] ?? []) {
          if (Array.isArray(entry) && entry[1]) ids.add(entry[1]);
        }
      }
    }
    const list = [...ids];
    return this.hooks.hasUnloadedControllers(list) ? list : null;
  }

  async ensureActiveMapControllers() {
    const missing = this.unloadedActiveMapControllers();
    if (!missing) return true;
    // A model load never blocks the editor: no stage overlay, and the progress
    // goes to the status line so the timeline stays visible and editable.
    await this.hooks.ensureControllers?.(missing, { showLoader: false, onProgress: info => this.noteModelProgress(info) });
    this.status('');
    return true;
  }

  /** Report model-loading progress without covering the canvas. */
  noteModelProgress(info) {
    const zh = this.language === 'zh';
    const name = info?.name || info?.label || 'AI';
    if (info?.stage === 'compile') {
      this.status(zh ? `正在初始化 ${name} 推理内核…（时间线可继续编辑）` : `Initializing ${name} runtime… (the timeline stays editable)`);
      return;
    }
    if (info?.total > 0) {
      const pct = Math.min(99, Math.round((info.loaded / info.total) * 100));
      this.status(zh
        ? `后台载入 ${name} 权重 · ${pct}%（时间线可继续编辑）`
        : `Loading ${name} weights in the background · ${pct}% (the timeline stays editable)`);
      return;
    }
    this.status(zh ? `后台载入 ${name} 权重…（时间线可继续编辑）` : `Loading ${name} weights in the background… (the timeline stays editable)`);
  }

  async seek(frame, { keepKeys = false, keepFrameQueue = false, keepStepHold = false } = {}) {
    this.cancelScrollSeek?.();
    this.stopRecording({ keepKeys, keepFrameQueue, keepStepHold });
    const missing = this.unloadedActiveMapControllers();
    if (missing) await this.hooks.ensureControllers?.(missing, { showLoader: false, onProgress: info => this.noteModelProgress(info) });
    if (this.willScrollInFreeMode?.(frame)) {
      this.clearPlayheadMorph?.();
      this.setFreeTimelineJumping?.(true);
    }
    await this.withSeek(async options => {
      await this.session.seekAsync(frame, options);
      this.afterSeek({ keepKeys, keepFrameQueue: true });
      this.status('');
      this.autoSave();
    });
  }

  cancelActiveSeek() {
    if (!this._activeSeekController) return false;
    try {
      this._activeSeekController.abort(Object.assign(new Error('Seek cancelled'), { name: 'AbortError' }));
    } catch {}
    return true;
  }

  onSeekSettled(fn) {
    if (typeof fn !== 'function') return;
    if (!this.seeking && !this.busy) { fn(); return; }
    (this._seekSettledQueue ??= []).push(fn);
  }

  async withSeek(action) {
    this.busy = true;
    this.seeking = true;
    this.refresh();
    try {
      let nextProgress = performance.now() + 180;
      await action({ onProgress: (at, target) => {
        const now = performance.now();
        if (at !== target && now >= nextProgress) {
          this.status(`${this.words.working} ${at} / ${target}`);
          nextProgress = now + 100;
        }
      } });
    } finally {
      this.seeking = false;
      this.busy = false;
      this.refresh();
      this.hooks?.paintNow?.();
      if (this._scrollMotion?.kind !== 'free-ease') {
        this.setFreeTimelineJumping?.(false);
      }
      if (this._seekSettledQueue?.length) {
        const callbacks = this._seekSettledQueue.splice(0);
        queueMicrotask(() => {
          for (const cb of callbacks) {
            try { cb(); } catch (err) { console.error(err); }
          }
        });
      }
    }
  }

  isReadOnlyRecording() {
    return Boolean(this.session && this.session.isTas === false);
  }

  guardReadOnlySync(actionLabel = '') {
    if (!this.isReadOnlyRecording()) return false;
    void this.confirmConvertToTas(actionLabel);
    return true;
  }

  async confirmConvertToTas(actionLabel = '') {
    if (!this.isReadOnlyRecording()) return true;
    if (this._convertingPrompt) return this._convertingPrompt;
    this.finishStepHold?.();
    this.clearKeyboard?.();
    this.frameChord = null;
    const zh = this.language === 'zh';
    const title = zh ? '转为 TAS 工程' : 'Convert to TAS Project';
    const actionPrefix = actionLabel
      ? (zh ? `「${actionLabel}」需要修改时间线或地图配置。\n` : `“${actionLabel}” requires modifying the timeline or map.\n`)
      : '';
    const detail = zh
      ? `${actionPrefix}当前文件未含 TAS 标识，正以「只读录像」模式打开（可自由播放、查看 AI 评价，并渲染无 TAS 标识的视频）。\n\n确认后将写入 TAS 标识（tas: true）并解锁全部编辑功能，此后导出的视频将带有右上角 TAS 标识。若来自对战历史或原版录像，将另存为 TAS 副本，原录像保持不变。`
      : `${actionPrefix}This file has no TAS flag and is open in read-only recording mode (you can play, inspect AI eval, and render video without the TAS badge).\n\nConverting writes the TAS flag (tas: true), unlocks editing, and enables the TAS badge on rendered videos. Match history and imported replays are saved as a separate TAS copy so the original recording stays untouched.`;
    const promise = this.review(title, detail, {
      confirmLabel: zh ? '转为 TAS 工程' : 'Convert to TAS',
      cancelLabel: zh ? '保持只读' : 'Keep read-only',
    }).then(accepted => {
      if (!accepted) {
        this.refresh();
        return false;
      }
      this.session?.convertToTas?.();
      this.hooks.onConvertToTas?.();
      this.refresh();
      this.status(zh
        ? '已转为 TAS 工程，现可自由编辑时间线（文件将包含 TAS 标识）'
        : 'Converted to TAS project — editing unlocked (file now carries TAS flag)');
      return true;
    }).finally(() => {
      this._convertingPrompt = null;
    });
    this._convertingPrompt = promise;
    return promise;
  }

  autoSave(reason = '自动保存') {
    if (!this.hooks) return;
    if (this.isReadOnlyRecording()) return;
    if (this.hooks.changed) { this.hooks.changed(); return; }
    if (!this.session || !this.hooks.persistDraft) return;
    Promise.resolve(this.hooks.persistDraft(reason, { archive: false })).catch(error => {
      console.error('TAS draft save failed', error);
      this.status(`${this.words.backupFailed} ${error.message ?? error}`, true);
    });
  }

  async backup(reason) {
    const store = this.hooks.archiveDraft ?? this.hooks.persistDraft;
    if (!store) throw new Error(this.words.backupFailed);
    return await store(reason, { archive: true });
  }

  summary() {
    const maps = this.session?.maps ?? [{ length: this.session?.length ?? 0 }];
    return `${this.words.map}: ${maps.length} · ${maps.reduce((sum, map) => sum + (map.length ?? map.inputs?.length ?? 0), 0)} ${this.words.frames}`;
  }

  review(title, detail, { confirmLabel, cancelLabel } = {}) {
    this.dialogOpen = true;
    const dialog = document.createElement('dialog');
    dialog.className = 'tas-dialog';
    const heading = document.createElement('h2'); heading.textContent = title;
    const body = document.createElement('p'); body.textContent = detail;
    const actions = document.createElement('div'); actions.className = 'tas-dialog-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = cancelLabel || this.words.cancel;
    const confirm = document.createElement('button'); confirm.type = 'button'; confirm.textContent = confirmLabel || this.words.confirm;
    confirm.className = 'tas-dialog-confirm';
    actions.append(cancel, confirm); dialog.append(heading, body, actions); document.body.append(dialog);
    return new Promise(resolve => {
      let accepted = false;
      cancel.addEventListener('click', () => dialog.close());
      confirm.addEventListener('click', () => { accepted = true; dialog.close(); });
      dialog.addEventListener('close', () => {
        dialog.inert = true;
        const exits = dialog.getAnimations?.() ?? [];
        if (exits.length) Promise.allSettled(exits.map(effect => effect.finished)).then(() => dialog.remove());
        else dialog.remove();
        this.dialogOpen = false;
        this.refresh();
        resolve(accepted);
      }, { once: true });
      dialog.showModal(); cancel.focus();
    });
  }

  async protect(label, effect, { stop = true } = {}) {
    if (stop) this.stopRecording();
    this.busy = true; this.refresh();
    try { await this.backup(label); }
    finally { this.busy = false; this.refresh(); }
    return await this.review(label, `${this.words.archived}\n${this.summary()}\n\n${effect}`);
  }

  async mutate(label, action, { archived = false } = {}) {
    this.stopRecording();
    const prevSeeking = this.seeking;
    this.busy = true;
    this.seeking = true;
    this.refresh();
    let started = false;
    try {
      if (!archived) await this.backup(label);
      this.session.beginTransaction(label); started = true;
      const result = await action();
      this.session.endTransaction(); started = false;
      this.changed();
      return result;
    } catch (error) {
      if (started) await this.session.cancelTransaction();
      this.afterSeek();
      throw error;
    } finally {
      this.seeking = prevSeeking;
      this.busy = false;
      this.refresh();
      this.hooks?.paintNow?.();
    }
  }

  async history(direction, { skipBackup = false, deferRefresh = false } = {}) {
    if (this.recording || this.recordingPending) this.stopRecording();
    if (!this.session?.[direction === 'undo' ? 'canUndo' : 'canRedo']) return false;
    // Freeze controls via native inert (same as withSeek) instead of toggling
    // every button's :disabled opacity, preventing full-screen grey flicker.
    const prevSeeking = this.seeking;
    // Undo and redo move whole stretches of the tape around. Capture the shape
    // first so the rows can show what happened instead of silently repainting.
    const wasShape = this.tapeShape();
    this.busy = true;
    this.seeking = true;
    if (!deferRefresh) this.refresh();
    try {
      if (!skipBackup) await this.backup(direction);
      await this.session[direction]();
      this.afterSeek({ skipRefresh: deferRefresh, skipIntentWake: deferRefresh });
      this.animateTapeChange(wasShape, direction);
      this.pulseHistoryButton(direction);
      this.unsaved = true;
      if (!deferRefresh) this.autoSave();
      return true;
    } finally {
      this.seeking = prevSeeking;
      this.busy = false;
      this._suppressDeckAnimOnce = true;
      // A held Ctrl+Z queues many steps. Skipping per-step table repaints,
      // autoSave exports, and intent-worker restarts lets _drainHistoryQueue()
      // throttle painting cleanly (~40 ms) and flush once when the burst ends.
      if (!deferRefresh) {
        this.refresh();
        this.hooks?.paintNow?.();
        this.hooks.intentWake?.();
      }
    }
  }

  /** Brief tactile feedback on the header Undo/Redo button when triggered. */
  pulseHistoryButton(direction) {
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const btn = this.$?.(direction === 'redo' ? 'tas-redo' : 'tas-undo');
    if (!btn || typeof btn.animate !== 'function') return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (this._lastHistoryBtnPulse && now - this._lastHistoryBtnPulse < 90) return;
    this._lastHistoryBtnPulse = now;
    btn.animate(
      [{ transform: 'scale(.93)' }, { transform: 'scale(1)' }],
      { duration: 150, easing: 'cubic-bezier(.22, 1, .36, 1)' },
    );
  }

  /** Frame count, ghost count and cursor — enough to tell an undo that deleted
   *  frames from one that restored them or merely rewrote an input. */
  tapeShape() {
    const session = this.session;
    if (!session) return null;
    return {
      length: session.length ?? 0,
      ghosts: session.ghostCount ?? 0,
      frame: session.frame ?? 0,
    };
  }

  /** Turn a before/after tape comparison into the same row animations that the
   *  trim and restore buttons already use, so undo/redo never lands as a silent
   *  repaint. A change that keeps the frame count pulses the row it touched. */
  animateTapeChange(before, direction = 'undo') {
    const after = this.tapeShape();
    if (!before || !after) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (after.length < before.length) {
      this._ghostFadeAnim = { from: after.length, at: now, kind: 'trim' };
      this._rowFlashAnim = null;
    } else if (after.length > before.length) {
      this._ghostFadeAnim = { from: before.length, at: now, kind: 'restore' };
      this._rowFlashAnim = null;
    } else {
      // Same frame count: the change happened in place, so pulse that row.
      this._ghostFadeAnim = null;
      this._rowFlashAnim = { frame: after.frame, at: now, kind: direction };
    }
  }

  queueHistory(direction) {
    if (this.isReadOnlyRecording()) return;
    if (!this.session || this.dialogOpen ||
        (this.seeking && !this._historyRunning) ||
        (this.busy && !this._historyRunning)) return;
    this._historyQueue ??= [];
    // Cap backlog during fast key-hold so releasing Ctrl+Z / Ctrl+Y stops promptly.
    if (this._historyRunning && this._historyQueue.length >= 6) return this._historyPromise;
    this._historyQueue.push(direction);
    if (this._historyRunning) return this._historyPromise;
    this._historyPromise = this.run(() => this._drainHistoryQueue());
    return this._historyPromise;
  }

  async _drainHistoryQueue() {
    if (this._historyRunning) return;
    this._historyRunning = true;
    let backedUp = false;
    let anyRan = false;
    // Repaint at most this often while a burst runs. Each repaint is a full
    // table pass, so doing it per step is what held a long Ctrl+Z to a crawl;
    // ~40 ms still shows continuous movement at ~25 Hz.
    const PAINT_INTERVAL = 40;
    let lastPaint = 0;
    try {
      while (this._historyQueue?.length) {
        const direction = this._historyQueue.shift();
        try {
          const ran = await this.history(direction, { skipBackup: backedUp, deferRefresh: true });
          if (ran !== false) {
            backedUp = true;
            anyRan = true;
          }
        } catch (error) {
          this._historyQueue = [];
          throw error;
        }
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        // Only paint mid-burst when more steps are queued; single taps paint
        // exactly once in `finally` with zero redundant double-repaint.
        if (this._historyQueue?.length && this.session && !this.seeking && now - lastPaint >= PAINT_INTERVAL) {
          lastPaint = now;
          this._suppressDeckAnimOnce = true;
          this.refresh();
        }
        // Wait for the next paint between steps so the playhead actually moves
        // and each step lands in its own frame instead of merging into one task.
        if (this._historyQueue?.length) await this.yieldToPaint();
      }
    } finally {
      this._historyRunning = false;
      this._historyPromise = null;
      // Always finish on a complete, up-to-date picture + one autoSave & intent wake.
      if (this.session && !this.seeking) {
        this._suppressDeckAnimOnce = true;
        if (anyRan) this.autoSave?.();
        this.refresh();
        this.hooks?.paintNow?.();
        if (anyRan) this.hooks?.intentWake?.();
      }
    }
  }

  /** Resolve on the next paint, so a burst of steps never merges into one
   *  long task. Falls back to a macrotask on hosts without rAF. */
  yieldToPaint() {
    const raf = globalThis.requestAnimationFrame;
    if (typeof raf === 'function') return new Promise(resolve => raf(() => resolve()));
    return new Promise(resolve => setTimeout(resolve, 0));
  }

  async copyCurrentSeed() {
    if (!this.session) return false;
    const zh = this.language === 'zh';
    const field = this.$('tas-seed');
    const raw = field?.value?.trim?.() || '';
    const mapIdx = this.session.activeMapIndex ?? 0;
    const isCustom = Boolean(this.hooks.isCustomMapActive?.(mapIdx));
    const fallback = mapSeed(this.session.config ?? {}, mapIdx);
    const masterSeed = !isCustom && this.session.config?.seed != null ? String(this.session.config.seed) : '';
    const usingMaster = !raw && fallback == null && Boolean(masterSeed);
    const seed = raw || (fallback != null ? String(fallback) : '') || masterSeed;
    if (!seed) {
      this.status(zh ? '当前地图无独立种子可复制' : 'No map seed available to copy', true);
      return false;
    }
    const ok = await this.copyTextToClipboard(seed);
    if (!ok) {
      this.status(zh ? '复制失败，请手动选中复制' : 'Copy failed; select and copy manually', true);
      return false;
    }
    const btn = this.$('tas-copy-seed');
    if (btn?.dataset) {
      btn.dataset.copied = '1';
      clearTimeout(this._seedCopyTimer);
      this._seedCopyTimer = setTimeout(() => {
        if (btn?.dataset) delete btn.dataset.copied;
      }, 1400);
    }
    this.status(usingMaster
      ? (zh ? `已复制第 1 局主种子：${seed}（本图为连续演算，无独立子种子）` : `Copied master seed (Map 1): ${seed} (chained RNG)`)
      : (zh ? `已复制地图种子：${seed}` : `Copied map seed: ${seed}`));
    return true;
  }

  async applySeed({ skipConfirm = false } = {}) {
    const seed = this.readSeed();
    const previous = mapSeed(this.session.config, this.session.activeMapIndex);
    const legacy = !this.session.config.mapSeeds;
    const hadCustom = Boolean(this.hooks.isCustomMapActive?.(this.session.activeMapIndex));
    if (!legacy && !hadCustom && seed === previous) {
      this.$('tas-seed').value = previous;
      this.focusEditor('timeline');
      return;
    }
    if (this.isReadOnlyRecording() && !await this.confirmConvertToTas(this.language === 'zh' ? '修改地图种子' : 'Change map seed')) {
      this.$('tas-seed').value = hadCustom ? '' : (previous ?? '');
      this.syncSeedApplyVisibility?.();
      return;
    }
    if (!skipConfirm && !await this.protect(this.words.mapSeed, legacy ? this.words.legacySeedEffect : this.words.seedEffect)) {
      this.$('tas-seed').value = hadCustom ? '' : (previous ?? '');
      this.syncSeedApplyVisibility?.();
      return;
    }
    await this.mutate(this.words.mapSeed, async () => {
      await this.yieldToPaint?.();
      this.hooks.clearCustomMapForActive?.();
      await this.session.setMapSeed(seed, {
        seekToStart: true,
        onProgress: (at, target) => this.status(`${this.words.working} ${at} / ${target}`),
      });
      this.afterSeek();
      this.focusEditor('timeline');
    }, { archived: true });
  }

  async _switchMapWithProgress(index, runSwitch) {
    const zh = this.language === 'zh';
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const signal = controller?.signal;
    const prevActiveController = this._activeSeekController;
    this._activeSeekController = controller;
    let openProjectsAfterAbort = false;
    const isChainedForward = !this.session?.canAnchorIndependently && index > (this.session?.activeMapIndex ?? 0);
    const missing = this.unloadedControllersUpTo(index);
    if (missing) {
      await this.hooks.ensureControllers?.(missing, {
        showLoader: true,
        signal,
        onProgress: info => this.noteModelProgress(info),
      });
    }
    const showLoader = this.hooks?.showStageLoader;
    const hideLoader = this.hooks?.hideStageLoader;
    const title = zh ? `正在切换至地图 ${index + 1}` : `Switching to Map ${index + 1}`;
    const hint = '';
    let loaderShown = false;
    let loaderTimer = null;
    const onCancel = () => {
      this._queuedMapSwitch = null;
      try { controller?.abort(Object.assign(new Error('Map switch cancelled'), { name: 'AbortError' })); } catch {}
    };
    const onProjects = () => {
      this._queuedMapSwitch = null;
      openProjectsAfterAbort = true;
      try { controller?.abort(Object.assign(new Error('Map switch cancelled'), { name: 'AbortError' })); } catch {}
    };
    const showMapLoader = (detail, progress) => {
      if (!showLoader || signal?.aborted) return;
      loaderShown = true;
      showLoader({
        title,
        detail,
        hint,
        progress,
        projectsLabel: zh ? '切换工程' : 'Switch project',
        onProjects,
        cancelLabel: zh ? '取消切换' : 'Cancel',
        onCancel,
      });
    };
    if (showLoader) {
      loaderTimer = setTimeout(() => {
        loaderTimer = null;
        showMapLoader(
          isChainedForward
            ? (zh ? `正在串联推演前置地图至地图 ${index + 1}…` : `Advancing chained maps to Map ${index + 1}…`)
            : (zh ? `正在加载地图 ${index + 1}…` : `Loading Map ${index + 1}…`),
          null,
        );
      }, 240);
    }
    try {
      await this.withSeek(async baseOptions => {
        const hydrate = this.hooks?.hydrateMapIntents?.(index);
        const startAt = performance.now();
        let nextOverlay = startAt + 240;
        const seekOptions = {
          signal,
          onProgress: (at, goal) => {
            baseOptions.onProgress?.(at, goal);
            if (!showLoader || signal?.aborted) return;
            const now = performance.now();
            if (!loaderShown && now < nextOverlay) return;
            if (loaderTimer) { clearTimeout(loaderTimer); loaderTimer = null; }
            const denom = Math.max(1, goal || at || 1);
            const ratio = Math.min(1, at / denom);
            const pct = Math.min(100, Math.round(ratio * 100));
            const label = isChainedForward
              ? (zh ? `正在串联推演前置地图 · 第 ${at} / ${denom} 帧 (${pct}%)` : `Advancing chained maps · frame ${at} / ${denom} (${pct}%)`)
              : (zh ? `正在加载地图 ${index + 1} · 第 ${at} / ${denom} 帧 (${pct}%)` : `Loading Map ${index + 1} · frame ${at} / ${denom} (${pct}%)`);
            showMapLoader(label, ratio);
            nextOverlay = now + 90;
          },
        };
        await runSwitch(seekOptions);
        if (hydrate) await hydrate;
        this.afterSeek();
        this.hooks.onMapSelected?.();
        if (loaderShown) this.status('');
        this.autoSave();
      });
    } catch (error) {
      if (error?.name === 'AbortError') {
        if (!openProjectsAfterAbort && this._queuedMapSwitch == null) {
          this.status(zh ? '已取消切换地图，保留当前位置。' : 'Map switch cancelled.');
        }
        return;
      }
      throw error;
    } finally {
      if (this._activeSeekController === controller) this._activeSeekController = prevActiveController;
      if (loaderTimer) clearTimeout(loaderTimer);
      if (loaderShown) hideLoader?.();
      const queued = this._queuedMapSwitch;
      if (queued != null && !openProjectsAfterAbort) {
        this._queuedMapSwitch = null;
        if (queued !== this.session?.activeMapIndex) {
          queueMicrotask(() => this.run(() => this.selectMap(queued)));
        }
      } else if (openProjectsAfterAbort) {
        queueMicrotask(() => this.run(() => this.openProjectDialog()));
      }
    }
  }

  async selectMap(index) {
    this.stopRecording();
    this.cancelSmoothTimelineScroll?.();
    await this._switchMapWithProgress(index, options => this.session.selectMap(index, options));
  }

  async navigateMap(direction) {
    if (this.busy || !this.session) return;
    const index = this.session.activeMapIndex + (direction < 0 && this.session.frame > 0 ? 0 : direction);
    if (index < 0 || index >= this.session.maps.length) return;
    this.stopRecording();
    this.cancelSmoothTimelineScroll?.();
    await this._switchMapWithProgress(index, options => this.session.seekMapStart(index, options));
  }

  async copyTextToClipboard(text) {
    const value = String(text ?? '');
    if (!value) return false;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch {}
    if (typeof document === 'undefined' || !document.body) return false;
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    area.style.pointerEvents = 'none';
    document.body.append(area);
    area.select();
    let ok = false;
    try { ok = !!document.execCommand?.('copy'); } catch { ok = false; }
    area.remove();
    return ok;
  }

  closeContextMenu() {
    const menu = this._contextMenu;
    if (!menu) return;
    this._contextMenu = null;
    if (this._contextMenuCleanup) {
      try { this._contextMenuCleanup(); } catch {}
      this._contextMenuCleanup = null;
    }
    menu.remove?.();
  }

  openContextMenu(event, items, { host = null } = {}) {
    this.closeContextMenu();
    if (typeof document === 'undefined' || !document.body || !items?.length) return;
    const menu = document.createElement('div');
    menu.className = 'tas-context-menu';
    menu.setAttribute('role', 'menu');
    for (const item of items) {
      if (item.divider) {
        const sep = document.createElement('div');
        sep.className = 'tas-context-sep';
        sep.setAttribute('role', 'separator');
        menu.append(sep);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `tas-context-item${item.danger ? ' is-danger' : ''}`;
      btn.setAttribute('role', 'menuitem');
      if (item.disabled) btn.disabled = true;
      btn.textContent = item.label;
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        this.closeContextMenu();
        if (!item.disabled) item.action?.();
      });
      menu.append(btn);
    }
    const container = (host && host.isConnected) ? host : document.body;
    container.append(menu);
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const rect = menu.getBoundingClientRect?.() ?? { width: 180, height: 140 };
    const x = Math.max(8, Math.min((event.clientX ?? 8), vw - rect.width - 8));
    const y = Math.max(8, Math.min((event.clientY ?? 8), vh - rect.height - 8));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    this._contextMenu = menu;
    const onPointerDown = ev => { if (!menu.contains(ev.target)) this.closeContextMenu(); };
    const onKeyDown = ev => { if (ev.key === 'Escape') { ev.stopPropagation(); this.closeContextMenu(); } };
    const onScroll = () => this.closeContextMenu();
    const onBlur = () => this.closeContextMenu();
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window?.addEventListener?.('scroll', onScroll, true);
    window?.addEventListener?.('blur', onBlur);
    this._contextMenuCleanup = () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window?.removeEventListener?.('scroll', onScroll, true);
      window?.removeEventListener?.('blur', onBlur);
    };
  }

  openMapContextMenu(event, index) {
    if (!this.session || this.busy) return;
    const maps = this.session.maps ?? [];
    const zh = this.language === 'zh';
    const seed = mapSeed(this.session.config ?? {}, index);
    const items = [];
    if (seed != null) {
      items.push({
        label: zh ? `复制地图 ${index + 1} 种子 (${seed})` : `Copy Map ${index + 1} seed (${seed})`,
        action: () => {
          this.copyTextToClipboard(String(seed)).then(ok => {
            if (ok) this.status(zh ? `已复制地图 ${index + 1} 种子：${seed}` : `Copied Map ${index + 1} seed: ${seed}`);
          });
        },
      });
    }
    items.push({
      label: zh ? `仅下载地图 ${index + 1} (.json)` : `Download Map ${index + 1} only (.json)`,
      action: () => this.openExportProjectDialog([index]),
    });
    if (this.videoExportAvailable()) {
      items.push({
        label: zh ? `仅渲染地图 ${index + 1} 视频` : `Render Map ${index + 1} video`,
        action: () => this.openExportVideoDialog([index]),
      });
    }
    if (maps.length > 1) {
      if (items.length) items.push({ divider: true });
      if (this.isReadOnlyRecording()) {
        items.push({
          label: zh ? '转为 TAS 工程以编辑或删除地图…' : 'Convert to TAS to edit/delete maps…',
          action: () => this.run(() => this.confirmConvertToTas(zh ? '编辑地图' : 'Edit maps')),
        });
      } else {
        items.push({
          label: zh ? `删除地图 ${index + 1}` : `Delete Map ${index + 1}`,
          danger: true,
          action: () => this.run(() => this.deleteMap(index, { truncateFollowing: false })),
        });
        if (index > 0 && index < maps.length - 1) {
          items.push({
            label: zh ? `删除地图 ${index + 1} 及之后全部 (${maps.length - index} 张)` : `Delete Map ${index + 1} & following (${maps.length - index})`,
            danger: true,
            action: () => this.run(() => this.deleteMap(index, { truncateFollowing: true })),
          });
        }
      }
    }
    if (items.length) this.openContextMenu(event, items);
  }

  async deleteMap(index = this.session?.activeMapIndex, { truncateFollowing = false } = {}) {
    if (!this.session || this.busy || typeof this.session.deleteMap !== 'function') return false;
    const maps = this.session.maps ?? [];
    if (maps.length <= 1 || !Number.isInteger(index) || index < 0 || index >= maps.length) return false;
    if (truncateFollowing && index <= 0) return false;
    if (this.isReadOnlyRecording() && !await this.confirmConvertToTas(this.language === 'zh' ? '删除地图' : 'Delete map')) return false;
    const zh = this.language === 'zh';
    const removeCount = truncateFollowing ? (maps.length - index) : 1;
    const removedMaps = maps.slice(index, index + removeCount);
    const removedFrames = removedMaps.reduce((sum, item) => sum + (item.length ?? item.inputs?.length ?? 0), 0);
    if (removedFrames > 0) {
      const title = truncateFollowing
        ? (zh ? `删除地图 ${index + 1} 及之后 ${removeCount} 张地图` : `Delete ${removeCount} maps from Map ${index + 1}`)
        : (zh ? `删除地图 ${index + 1}` : `Delete Map ${index + 1}`);
      const detail = truncateFollowing
        ? (zh
          ? `将移除地图 ${index + 1} 至地图 ${maps.length}（共 ${removedFrames} 帧输入）。删除后下载工程不再包含这些地图，可随时按 Ctrl+Z 撤销。`
          : `Remove Map ${index + 1} through Map ${maps.length} (${removedFrames} recorded frames). You can undo anytime with Ctrl+Z.`)
        : (zh
          ? `将移除地图 ${index + 1}（共 ${removedFrames} 帧输入）。删除后下载工程不再包含此地图，可随时按 Ctrl+Z 撤销。`
          : `Remove Map ${index + 1} (${removedFrames} recorded frames). You can undo anytime with Ctrl+Z.`);
      if (!await this.review(title, detail)) return false;
    }
    this.stopRecording();
    this.cancelSmoothTimelineScroll?.();
    await this.mutate(zh ? '删除地图' : 'Delete map', async () => {
      await this.session.deleteMap(index, { truncateFollowing });
      this.afterSeek();
    }, { archived: removedFrames === 0 });
    this.focusEditor('timeline');
    this.status(truncateFollowing
      ? (zh ? `已删除地图 ${index + 1} 起共 ${removeCount} 张地图（Ctrl+Z 可撤销）` : `Deleted ${removeCount} maps from Map ${index + 1} (Ctrl+Z to undo)`)
      : (zh ? `已删除地图 ${index + 1}（Ctrl+Z 可撤销）` : `Deleted Map ${index + 1} (Ctrl+Z to undo)`));
    return true;
  }

  cancelMapStripScroll() {
    if (this._mapScrollRaf) {
      cancelAnimationFrame(this._mapScrollRaf);
      this._mapScrollRaf = 0;
    }
    this._mapScrollTarget = null;
    this._mapScrollPos = null;
    this._mapScrollLastWritten = null;
  }

  scrollMapStrip(event, overStrip = false) {
    if (!this.active || this.dialogOpen || event.ctrlKey) return;
    const strip = this.$('tas-map-picker');
    const delta = event.deltaX || ((overStrip || event.shiftKey) ? event.deltaY : 0);
    if (!delta || strip.scrollWidth <= strip.clientWidth) return;
    const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
    const unit = event.deltaMode === 1 ? 20 : event.deltaMode === 2 ? strip.clientWidth : 1;
    const base = this._mapScrollRaf && Number.isFinite(this._mapScrollTarget) ? this._mapScrollTarget : strip.scrollLeft;
    const nextTarget = Math.max(0, Math.min(maxScroll, base + delta * unit * 1.15));
    if (Math.abs(nextTarget - strip.scrollLeft) < 0.5 && !this._mapScrollRaf) return;
    event.preventDefault();
    this._mapStripManualAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this._mapAutoScrollingUntil = 0;
    this._mapScrollTarget = nextTarget;
    if (!this._mapScrollRaf) {
      this._mapScrollPos = strip.scrollLeft;
      this._mapScrollLastWritten = strip.scrollLeft;
    }
    if (this._mapScrollRaf) return;
    const step = () => {
      const el = this.$?.('tas-map-picker');
      if (!el || this._mapStripUserScrolling || this._mapScrollTarget == null) {
        this.cancelMapStripScroll();
        return;
      }
      // If user dragged the scrollbar thumb or native scroll moved el.scrollLeft elsewhere, yield immediately!
      if (this._mapScrollLastWritten != null && Math.abs(el.scrollLeft - this._mapScrollLastWritten) > 2.5) {
        this.cancelMapStripScroll();
        return;
      }
      const pos = Number.isFinite(this._mapScrollPos) ? this._mapScrollPos : el.scrollLeft;
      const diff = this._mapScrollTarget - pos;
      if (Math.abs(diff) <= 1) {
        el.scrollLeft = this._mapScrollTarget;
        this.cancelMapStripScroll();
        return;
      }
      const rawMove = diff * 0.28;
      const move = Math.abs(rawMove) < 1 ? Math.sign(diff) : rawMove;
      const nextPos = Math.abs(move) >= Math.abs(diff) ? this._mapScrollTarget : (pos + move);
      const before = el.scrollLeft;
      this._mapScrollPos = nextPos;
      el.scrollLeft = nextPos;
      this._mapScrollLastWritten = el.scrollLeft;
      if (Math.abs(nextPos - this._mapScrollTarget) <= 0.5) {
        el.scrollLeft = Math.round(this._mapScrollTarget);
        this.cancelMapStripScroll();
        return;
      }
      if (Math.abs(nextPos - before) >= 1 && el.scrollLeft === before) {
        this.cancelMapStripScroll();
        return;
      }
      this._mapScrollRaf = requestAnimationFrame(step);
    };
    this._mapScrollRaf = requestAnimationFrame(step);
  }

  openAnchoredDialog(dialog, triggerEl, align = 'center') {
    if (!dialog) return;
    this.hideEvalPopover?.(true);
    if (!dialog.open) dialog.showModal();
    triggerEl?.setAttribute?.('aria-expanded', 'true');
    const position = () => {
      if (!dialog.open || !triggerEl?.getBoundingClientRect) return;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const margin = 12;
      const tr = triggerEl.getBoundingClientRect();
      const dr = dialog.getBoundingClientRect();
      const w = dr.width || Math.min(540, vw - 2 * margin);
      const h = dr.height || 360;
      let left;
      if (align === 'end') left = tr.right - w;
      else if (align === 'start') left = tr.left;
      else left = tr.left + tr.width / 2 - w / 2;
      left = Math.max(margin, Math.min(vw - w - margin, left));
      let top = tr.bottom + 8;
      if (top + h > vh - margin) {
        const above = tr.top - h - 8;
        if (above >= margin) top = above;
        else top = Math.max(margin, vh - h - margin);
      }
      dialog.style.left = `${Math.round(left)}px`;
      dialog.style.top = `${Math.round(top)}px`;
      dialog.style.maxHeight = `${Math.max(220, Math.round(vh - top - margin))}px`;
    };
    position();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(position);
  }

  bindProjectDropZone(target, overlay = null, { onlyWhenActive = false } = {}) {
    if (!target?.addEventListener) return;
    let depth = 0;
    const isJsonDrag = (event) => {
      const types = event.dataTransfer?.types;
      return !!types && Array.from(types).includes('Files');
    };
    const setDragging = (active) => {
      target.classList?.toggle('tas-dragging-file', active);
      if (overlay) overlay.classList?.toggle('visible', active);
    };
    target.addEventListener('dragenter', (event) => {
      if (onlyWhenActive && !this.active) return;
      if (!isJsonDrag(event)) return;
      event.preventDefault();
      depth++;
      setDragging(true);
    });
    target.addEventListener('dragover', (event) => {
      if (onlyWhenActive && !this.active) return;
      if (!isJsonDrag(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    target.addEventListener('dragleave', () => {
      if (depth > 0) depth--;
      if (depth === 0) setDragging(false);
    });
    target.addEventListener('drop', (event) => {
      depth = 0;
      setDragging(false);
      if (onlyWhenActive && !this.active) return;
      const files = Array.from(event.dataTransfer?.files ?? []);
      const jsonFile = files.find(f => /\.json$/i.test(f.name) || f.type === 'application/json');
      if (!jsonFile) return;
      event.preventDefault();
      event.stopPropagation();
      this.run(() => this.importFile(jsonFile));
    });
  }

  scheduleEvalPopover(anchor) {
    if (this._tipTimer) {
      clearTimeout(this._tipTimer);
      this._tipTimer = 0;
    }
    if (!anchor?.dataset?.tipHead) {
      this.hideEvalPopover();
      return;
    }
    this._hoverTipAnchor = anchor;
    const pop = this.$?.('tas-eval-popover');
    // Moving between adjacent tooltip anchors keeps the same open card.
    if (pop?.dataset?.open === '1') {
      this.showEvalPopover(anchor);
      return;
    }
    this._tipTimer = setTimeout(() => {
      this._tipTimer = 0;
      if (anchor.isConnected && anchor.matches(':hover')) this.showEvalPopover(anchor);
    }, HOVER_TIP_DELAY_MS);
  }

  showEvalPopover(anchor) {
    const pop = this.$?.('tas-eval-popover');
    if (!pop || !anchor?.dataset?.tipHead || !anchor.getBoundingClientRect) return;
    if (anchor.querySelector?.('.controller-picker.open') || anchor.closest?.('.controller-picker.open')
        || globalThis.document?.querySelector?.('.picker-popup-surface[data-closed="0"]')) {
      this.hideEvalPopover();
      return;
    }
    if (this._tipHideTimer) {
      clearTimeout(this._tipHideTimer);
      this._tipHideTimer = 0;
    }
    this._visibleTipAnchor = anchor;
    this.updateEvalPopoverText(anchor);
    // Promote popover into the browser Top Layer *after* any open modal <dialog>
    // so tooltips inside 工程管理 / 导出视频 / 操作辅助 are never occluded by the dialog!
    if (typeof pop.showPopover === 'function') {
      const topDialog = anchor.closest?.('dialog[open]') ?? globalThis.document?.querySelector?.('dialog[open]') ?? null;
      const alreadyOpen = !!pop.matches?.(':popover-open');
      if (!alreadyOpen || this._popoverPromotedDialog !== topDialog) {
        if (alreadyOpen) {
          try { pop.hidePopover(); } catch {}
        }
        try { pop.showPopover(); } catch {}
        this._popoverPromotedDialog = topDialog;
      }
    }
    const rect = anchor.getBoundingClientRect();
    const popWidth = pop.offsetWidth;
    const popHeight = pop.offsetHeight;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const margin = 10;
    let left = rect.left + rect.width / 2 - popWidth / 2;
    left = Math.max(margin, Math.min(vw - popWidth - margin, left));
    let top = rect.top - popHeight - 8;
    if (top < margin) top = Math.min(vh - popHeight - margin, rect.bottom + 8);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(Math.max(margin, top))}px`;
    pop.dataset.open = '1';
    pop.setAttribute('aria-hidden', 'false');
  }

  updateEvalPopoverText(anchor) {
    const head = this.$('tas-eval-pop-head');
    const keysEl = this.$('tas-eval-pop-keys');
    const body = this.$('tas-eval-pop-body');
    const text = anchor.dataset.tipBody || '';
    const keys = anchor.dataset.tipKeys || '';
    if (head && head.textContent !== anchor.dataset.tipHead) head.textContent = anchor.dataset.tipHead;
    if (keysEl) {
      if (keysEl.dataset.keys !== keys) {
        keysEl.dataset.keys = keys;
        if (keys) keysEl.innerHTML = renderKeyComboHtml(keys);
        else keysEl.textContent = '';
      }
      if (keysEl.hidden !== !keys) keysEl.hidden = !keys;
    }
    if (body) {
      if (body.dataset.tipRendered !== text) {
        body.dataset.tipRendered = text;
        const html = renderTipBodyHtml(text);
        if (html !== null) body.innerHTML = html;
        else body.textContent = text;
      }
      if (body.hidden !== !text) body.hidden = !text;
    }
  }

  hideEvalPopover(immediate = false) {
    this._visibleTipAnchor = null;
    this._hoverTipAnchor = null;
    if (this._tipTimer) {
      clearTimeout(this._tipTimer);
      this._tipTimer = 0;
    }
    if (this._tipHideTimer) {
      clearTimeout(this._tipHideTimer);
      this._tipHideTimer = 0;
    }
    const pop = this.$?.('tas-eval-popover');
    if (pop?.dataset?.open === '1') {
      delete pop.dataset.open;
      pop.setAttribute('aria-hidden', 'true');
    }
    if (typeof pop?.hidePopover === 'function' && pop.matches?.(':popover-open')) {
      if (immediate) {
        try { pop.hidePopover(); } catch {}
        this._popoverPromotedDialog = null;
      } else {
        this._tipHideTimer = setTimeout(() => {
          this._tipHideTimer = 0;
          if (pop.dataset?.open !== '1' && pop.matches?.(':popover-open')) {
            try { pop.hidePopover(); } catch {}
            this._popoverPromotedDialog = null;
          }
        }, 230);
      }
    }
  }

  resetDraftsView() {
    this.showingDrafts = false;
    const dialog = this.$?.('tas-library');
    dialog?.classList?.remove('tas-showing-drafts');
    const draftBar = this.$?.('tas-draft-bar');
    if (draftBar && draftBar !== this.$?.('tas-draft-list')) draftBar.hidden = true;
    const draftList = this.$?.('tas-draft-list');
    if (draftList) draftList.hidden = true;
    const filters = this.$?.('tas-project-filters');
    if (filters && filters !== draftList) filters.hidden = false;
    const projectList = this.$?.('tas-project-list');
    if (projectList) projectList.hidden = false;
    const toggle = this.$?.('tas-project-list-toggle');
    if (toggle) toggle.hidden = true;
  }

  async toggleDrafts() {
    if (this.showingDrafts) {
      this.resetDraftsView();
      return;
    }
    await this.showDrafts();
  }

  formatDraftTime(iso) {
    if (!iso) return '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return String(iso);
    const d = new Date(ms);
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    const zh = this.language === 'zh';
    if (sameDay) return zh ? `今天 ${hm}` : `Today ${hm}`;
    const yest = new Date(now);
    yest.setDate(now.getDate() - 1);
    if (d.getFullYear() === yest.getFullYear() && d.getMonth() === yest.getMonth() && d.getDate() === yest.getDate()) {
      return zh ? `昨天 ${hm}` : `Yesterday ${hm}`;
    }
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
  }

  formatDraftReason(reason) {
    const raw = String(reason ?? '').trim();
    if (!raw) return '';
    const zh = this.language === 'zh';
    const map = {
      undo: zh ? '撤销前备份' : 'Before undo',
      redo: zh ? '重做前备份' : 'Before redo',
      autosave: zh ? '自动保存' : 'Autosave',
    };
    if (map[raw]) return map[raw];
    if (raw.includes('关闭页面前')) return zh ? '关闭前保存' : 'Before close';
    if (raw.includes('自动保存')) return zh ? '自动保存' : 'Autosave';
    return raw;
  }

  async clearAllDrafts() {
    if (!this.hooks.clearDrafts) return;
    const zh = this.language === 'zh';
    const ok = await this.review(
      zh ? '清理全部草稿' : 'Clear all drafts',
      zh ? '将删除所有临时恢复草稿（不会影响工程列表里已保存的工程）。' : 'Delete all temporary recovery drafts (saved projects in your library are untouched).',
    );
    if (!ok) return;
    await this.hooks.clearDrafts();
    this.status(zh ? '已清理全部临时草稿' : 'Cleared all temporary drafts');
    await this.showDrafts({ keepFilter: true });
  }

  async showDrafts({ keepFilter = false } = {}) {
    this.stopRecording();
    if (!this.hooks.listDrafts) throw new Error(this.words.backupFailed);
    const allDrafts = await this.hooks.listDrafts();
    const list = this.$('tas-draft-list'); list.replaceChildren(); list.hidden = false;
    this.showingDrafts = true;
    const dialog = this.$('tas-library');
    dialog?.classList?.add('tas-showing-drafts');
    const draftBar = this.$?.('tas-draft-bar');
    const filters = this.$?.('tas-project-filters');
    const projectList = this.$('tas-project-list');
    const toggle = this.$('tas-project-list-toggle');
    const richDom = !!(draftBar && draftBar !== list);
    const zh = this.language === 'zh';
    if (filters && filters !== list) filters.hidden = true;
    if (projectList && toggle && projectList !== list && toggle !== list) {
      const count = projectList.children?.length ?? 0;
      toggle.textContent = zh ? `▸ 现有工程（${count}）· 点击返回工程列表` : `▸ Local projects (${count}) · Click to expand`;
      toggle.hidden = false;
      projectList.hidden = true;
    }
    const current = this.hooks.currentProject?.();
    const matchesCurrent = draft => {
      if (!current) return false;
      if (current.id && draft.projectId) return draft.projectId === current.id;
      if (current.title && draft.label && draft.label !== 'TAS project') return draft.label === current.title;
      return false;
    };
    const currentDrafts = allDrafts.filter(matchesCurrent);
    if (!keepFilter) {
      this.draftFilter = currentDrafts.length > 0 ? 'current' : 'all';
    }
    const filter = richDom ? (this.draftFilter || 'all') : 'all';
    const drafts = filter === 'current' ? currentDrafts : allDrafts;
    if (richDom) {
      draftBar.hidden = false;
      const curTab = draftBar.querySelector?.('[data-draft-filter="current"]');
      const allTab = draftBar.querySelector?.('[data-draft-filter="all"]');
      const clearBtn = draftBar.querySelector?.('#tas-draft-clear');
      if (curTab) {
        curTab.textContent = zh ? `当前工程 (${currentDrafts.length})` : `Current (${currentDrafts.length})`;
        curTab.setAttribute('aria-selected', String(filter === 'current'));
      }
      if (allTab) {
        allTab.textContent = zh ? `全部草稿 (${allDrafts.length})` : `All (${allDrafts.length})`;
        allTab.setAttribute('aria-selected', String(filter === 'all'));
      }
      if (clearBtn) {
        clearBtn.hidden = !this.hooks.clearDrafts;
        clearBtn.disabled = !allDrafts.length;
      }
    }
    if (!drafts.length) {
      list.textContent = filter === 'current' && allDrafts.length
        ? (zh ? '当前工程暂无草稿，可切换到「全部草稿」查看历史记录。' : 'No drafts for the current project yet. Switch to All drafts to view older backups.')
        : this.words.noDrafts;
      return;
    }
    for (const draft of drafts) {
      const button = document.createElement('button');
      button.type = 'button';
      const rawTitle = [...new Set([draft.label, draft.reason].filter(Boolean))].join(' · ') || draft.id;
      const plainSummary = `${rawTitle} · ${draft.updatedAt ?? draft.createdAt ?? ''} · ${draft.mapCount ?? '?'} ${this.words.map} · ${draft.frameCount ?? draft.frames ?? '?'} ${this.words.frames}`;
      if (richDom && typeof button.append === 'function') {
        button.className = 'tas-draft-item';
        const displayLabel = (!draft.label || draft.label === 'TAS project')
          ? (zh ? '未标注工程的旧草稿' : 'Unlabeled legacy draft')
          : draft.label;
        const reasonTag = this.formatDraftReason(draft.reason);
        const when = this.formatDraftTime(draft.updatedAt ?? draft.createdAt ?? '');
        const matchup = Array.isArray(draft.controllers) && draft.controllers.length === 2
          ? draft.controllers.map(c => c === 'manual' ? (zh ? '玩家' : 'Player') : (CONTROLLER_NAMES[c] ?? c)).join(' vs ')
          : '';
        const body = document.createElement('span');
        body.className = 'tas-draft-body';
        const head = document.createElement('span');
        head.className = 'tas-draft-head';
        const strong = document.createElement('strong');
        strong.textContent = displayLabel;
        head.append(strong);
        if (reasonTag && reasonTag !== displayLabel) {
          const badge = document.createElement('em');
          badge.className = 'tas-draft-reason';
          badge.textContent = reasonTag;
          head.append(badge);
        }
        const meta = document.createElement('span');
        meta.className = 'tas-draft-meta';
        meta.textContent = [
          when,
          `${draft.mapCount ?? '?'} ${this.words.map}`,
          `${draft.frameCount ?? draft.frames ?? '?'} ${this.words.frames}`,
          matchup,
        ].filter(Boolean).join(' · ');
        body.append(head, meta);
        button.append(body);
        if (this.hooks.deleteDraft) {
          const del = document.createElement('span');
          del.className = 'tas-draft-del';
          del.setAttribute('role', 'button');
          del.setAttribute('tabindex', '0');
          del.setAttribute('aria-label', zh ? '删除此草稿' : 'Delete draft');
          del.textContent = '×';
          const removeOne = ev => {
            ev.stopPropagation();
            ev.preventDefault();
            this.run(async () => {
              await this.hooks.deleteDraft(draft.id);
              await this.showDrafts({ keepFilter: true });
            });
          };
          del.addEventListener('click', removeOne);
          del.addEventListener('keydown', ev => {
            if (ev.key === 'Enter' || ev.key === ' ') removeOne(ev);
          });
          button.append(del);
        }
        const detailSummary = `${displayLabel}${reasonTag ? ` · ${reasonTag}` : ''}${when ? ` · ${when}` : ''} · ${draft.mapCount ?? '?'} ${this.words.map} · ${draft.frameCount ?? draft.frames ?? '?'} ${this.words.frames}`;
        button.addEventListener('click', () => this.run(async () => {
          if (!await this.protect(this.words.drafts, `${this.words.restoreEffect}\n${detailSummary}`)) return;
          await this.mutate(this.words.drafts, async () => {
            await this.hooks.saveBeforeProjectSwitch?.();
            const restored = await this.hooks.restoreDraft(draft.id); this.setSession(restored); this.status(this.words.loaded);
            this.hooks.adoptProject?.(draft.label && draft.label !== 'TAS project' ? draft.label : (zh ? '恢复的工程' : 'Recovered project'));
          }, { archived: true });
          await this.finishProjectSwitch();
        }));
      } else {
        button.textContent = plainSummary;
        button.addEventListener('click', () => this.run(async () => {
          if (!await this.protect(this.words.drafts, `${this.words.restoreEffect}\n${button.textContent}`)) return;
          await this.mutate(this.words.drafts, async () => {
            await this.hooks.saveBeforeProjectSwitch?.();
            const restored = await this.hooks.restoreDraft(draft.id); this.setSession(restored); this.status(this.words.loaded);
            this.hooks.adoptProject?.(zh ? '恢复的工程' : 'Recovered project');
          }, { archived: true });
          await this.finishProjectSwitch();
        }));
      }
      list.append(button);
    }
  }

  /** The single entry point for changing the capture mode.
   *  `captureMode` (which options are shown) and `recording` (a live capture is
   *  running) used to be two independent booleans, which let the segmented
   *  button and the J key disagree. Every writer now goes through here so the
   *  invariant "recording implies live" always holds.
   *  Any explicit mode choice ends a running capture: the user asked for a
   *  different editing mode, so the live tape must be committed first. */
  setCaptureMode(mode, { focusTimeline = true } = {}) {
    if (mode !== 'frame' && mode !== 'live') return;
    if (this.recording || this.recordingPending) this.stopRecording({ focusTimeline });
    if (this.captureMode !== mode) {
      this.captureMode = mode;
      this.refresh();
    }
    if (focusTimeline && !this.recording) this.focusEditor('timeline');
  }

  stopRecording({ keepKeys = false, focusTimeline = false, keepFrameQueue = false, keepStepHold = false } = {}) {
    if (!keepStepHold) this.finishStepHold();
    // Invalidate preparation that may still be awaiting disk I/O or replay.
    this.recordingRequest = (this.recordingRequest ?? 0) + 1;
    const wasRecording = this.recording;
    this.recording = false;
    this.recordingPending = false;
    if (!keepKeys) this.clearKeyboard({ keepFrameQueue });
    this.hooks.pause(true);
    if (this.recordingTransaction) {
      this.session.endTransaction();
      this.recordingTransaction = false;
      this.unsaved = true;
      this.autoSave();
    }
    if (wasRecording) this.status(this.words.stopped);
    this.refresh();
    if (focusTimeline) this.focusEditor('timeline');
  }

  togglePlayback(scope = 'map', { pauseAny = false } = {}) {
    const wasRecording = this.recording;
    const wasPlaying = !this.hooks.paused();
    const wasBusy = this.busy;
    const sameScope = this.playScope === scope;
    this.mousePad = null;
    this.cancelScrollSeek?.();
    this.finishStepHold?.();
    this.stopRecording();
    this.playScope = scope;
    if (!wasRecording && !wasBusy && !(scope === 'map' && this.session.roundEnded)) {
      const willPause = wasPlaying && (sameScope || pauseAny);
      if (!willPause && this.hooks.hasUnloadedControllers?.(this.currentControllers())) {
        this.run(async () => {
          await this.ensureActiveMapControllers();
          this.timelineFollow = true;
          this.hooks.pause(false);
        });
        return;
      }
      if (!willPause) this.timelineFollow = true;
      this.hooks.pause(willPause);
    }
    this.refresh();
  }

  async startRecording() {
    if (this.isReadOnlyRecording() && !await this.confirmConvertToTas(this.language === 'zh' ? '录制输入' : 'Record inputs')) return;
    const mode = this.recordMode;
    // Live capture always runs in live mode; the invariant is kept here so a
    // recording can never be started while the frame options are on screen.
    this.captureMode = 'live';
    this.stopRecording({ keepKeys: true });
    if (this.session.roundEnded) {
      this.status(this.language === 'zh' ? '本局已结算。请逐帧前进到下一张地图。' : 'This round is complete. Step forward to reach the next map.');
      return;
    }
    this.taps = [0, 0];
    const request = this.recordingRequest;
    const cancelled = () => request !== this.recordingRequest;
    this.recordingPending = true;
    let started = false;
    try {
      this.focusEditor('game');
      this.busy = true; this.refresh();
      const missing = this.unloadedActiveMapControllers();
      if (missing) {
        await this.hooks.ensureControllers?.(missing, { showLoader: false, onProgress: info => this.noteModelProgress(info) });
        if (cancelled()) return;
      }
      await this.backup(mode === 'overwrite' ? this.words.overwrite : this.words.recording);
      if (cancelled()) return;
      if (mode !== 'overwrite') {
        await this.session.seekAsync(this.session.playableLength ?? this.session.length);
        if (cancelled()) return;
        if (this.session.roundEnded) {
          this.afterSeek({ keepKeys: true });
          this.status(this.language === 'zh' ? '本局已结算。请逐帧前进到下一张地图。' : 'This round is complete. Step forward to reach the next map.');
          return;
        }
      }
      this.session.beginTransaction(mode === 'overwrite' ? this.words.overwrite : this.words.recording);
      started = true;
      this.afterSeek({ keepKeys: true });
      this.focusEditor('game');
      this.recordingTransaction = true;
      this.recordMode = mode;
      this.recording = true;
      started = false; // stopRecording now owns this transaction.
      this.hooks.pause(false);
      this.status(this.words.live);
    } finally {
      try { if (started) await this.session.cancelTransaction(); }
      finally { this.recordingPending = false; this.busy = false; this.refresh(); }
    }
  }

  recordFrame() {
    if (!this.recording || this.busy || this._liveAdvancing) return;
    // A live capture exists to write what the player does, now. It must never
    // stop on its own for a bookkeeping reason, so both "the round is over" and
    // "the cursor slipped behind the tape" re-arm and keep going instead of
    // silently ending the take.
    if (this.session.roundEnded) { this.continueLiveRecording(); return; }
    if (this.recordMode !== 'overwrite' && this.session.frame < this.session.length) {
      this.rearmLiveRecording();
      return;
    }
    const map = this.session.activeMapIndex;
    // Live keys are separate from the persistent manual edit settings.
    const masks = this.liveInput();
    let flags;
    try { flags = this.session.step(masks); }
    catch (error) { this.cancelRecording(error); return; }
    this.taps = [0, 0]; this.unsaved = true;
    this.autoSave();
    if ((flags & 64) || this.session.roundEnded || map !== this.session.activeMapIndex) {
      // The round boundary is not the end of the take: open the next round and
      // keep recording, which is what "实时操作" means to the person playing.
      this.continueLiveRecording();
    } else this.playbackDirty = true;
  }

  /** Carry a running live capture across a round boundary. Falls back to a
   *  clean stop (keeping everything already recorded) when the round cannot be
   *  advanced — never a silent freeze. */
  continueLiveRecording() {
    if (this._liveAdvancing) return this._liveAdvance;
    this._liveAdvancing = true;
    const zh = this.language === 'zh';
    this._liveAdvance = (async () => {
      try {
        if (!this.recording) return;
        if (!this.session.roundEnded || typeof this.session.advanceToNextMap !== 'function') {
          this.stopRecording({ focusTimeline: true });
          this.status(zh
            ? '实时录制停在本局结束处；前进到下一局后按 J 可继续。'
            : 'Live capture stopped at the round boundary; press J again after moving on.');
          return;
        }
        this.status(zh ? '本局结束，正在进入下一局继续实时录制…' : 'Round complete — opening the next round and keeping the capture running…');
        await this.withSeek(async () => { await this.session.advanceToNextMap(); });
        if (!this.recording) return;
        this.afterSeek({ keepKeys: true, keepFrameQueue: true });
        this.taps = [0, 0];
        this.status(this.words.live);
      } catch (error) {
        // Never roll back a good take because the next round refused to open.
        this.stopRecording({ focusTimeline: true });
        this.status(error?.message ?? String(error), true);
      } finally {
        this._liveAdvancing = false;
        this._liveAdvance = null;
      }
    })();
    return this._liveAdvance;
  }

  /** Put the cursor back on the append point instead of ending the take when it
   *  drifted behind the tape (a settled round can leave `playableLength` short
   *  of the tape length, which used to stop live recording instantly). */
  rearmLiveRecording() {
    if (this._liveAdvancing) return this._liveAdvance;
    this._liveAdvancing = true;
    const zh = this.language === 'zh';
    this._liveAdvance = (async () => {
      try {
        if (!this.recording) return;
        const target = Math.max(this.session.length ?? 0, this.session.playableLength ?? 0);
        if (this.session.frame >= target) return;
        await this.withSeek(async () => { await this.session.seekAsync(target); });
        if (!this.recording) return;
        this.afterSeek({ keepKeys: true, keepFrameQueue: true });
        this.status(zh ? '已对齐到末尾继续实时录制' : 'Re-armed at the tape end — live capture continues');
      } catch (error) {
        this.stopRecording({ focusTimeline: true });
        this.status(error?.message ?? String(error), true);
      } finally {
        this._liveAdvancing = false;
        this._liveAdvance = null;
      }
    })();
    return this._liveAdvance;
  }

  cancelRecording(error) {
    const transaction = this.recordingTransaction;
    this.recording = false;
    this.recordingTransaction = false; // stop/pause must never commit this failed transaction.
    this.recordingRequest = (this.recordingRequest ?? 0) + 1;
    this.recordMode = 'append';
    this.clearKeyboard();
    this.busy = true;
    this.hooks.pause(true);
    this.refresh();
    console.error('TAS live recording failed; cancelling transaction', error);
    this.recordingRollback = (async () => {
      let rolledBack = false;
      try {
        if (transaction) await this.session.cancelTransaction();
        this.afterSeek();
        this.changed();
        rolledBack = true;
      } catch (rollbackError) {
        console.error('TAS live recording rollback failed', rollbackError);
        error = new Error(`${error.message ?? error}; ${rollbackError.message ?? rollbackError}`);
      } finally {
        const message = this.language === 'zh'
          ? (rolledBack ? '录制失败，本次录制已整项回滚。' : '录制失败且回滚失败，请从草稿恢复。')
          : (rolledBack ? 'Recording failed; the entire recording was rolled back.' : 'Recording and rollback failed. Restore a draft.');
        this.status(`${message} ${error.message ?? error}`, true);
        this.busy = false;
        this.refresh();
      }
    })();
    return this.recordingRollback;
  }

  tick() { if (this.recording) this.recordFrame(); else this.advance(); }

  flushPlaybackUI() {
    if (!this.playbackDirty || !this.active || this.busy || this.seeking) return;
    this.playbackDirty = false;
    // The editor is outside the fullscreen stage. Keep the global transport
    // current but do not rebuild invisible rows or scroll the hidden timeline.
    if (this.hooks?.fullscreen?.()) {
      this.fullscreenEditorDirty = true;
      this.refreshGlobal(true);
      return;
    }
    if (this.session.maps[this.session.activeMapIndex] !== this.renderedMap) this.refresh();
    else this.refreshFrameView(true);
  }

  restoreFullscreenEditor() {
    if (!this.fullscreenEditorDirty || !this.active || !this.session || this.hooks?.fullscreen?.()) return;
    this.fullscreenEditorDirty = false;
    this.refresh();
  }

  focusZone(target) {
    return target?.closest?.('[data-tas-zone]')?.dataset?.tasZone;
  }

  async openProjectDialog() {
    this.stopRecording();
    this.resetDraftsView();
    const current = this.hooks.currentProject?.();
    const nameInput = this.$('tas-project-name');
    if (current && nameInput) nameInput.value = current.title;
    const dialog = this.$('tas-library');
    this.openAnchoredDialog(dialog, this.$('tas-library-toggle'), 'center');
    await this.refreshProjectLibrary();
  }

  refreshProjectPill() {
    const pillName = this.$?.('tas-project-pill-name');
    if (!pillName) return;
    const zh = this.language === 'zh';
    const title = this.hooks.currentProject?.()?.title?.trim() || (zh ? '未命名工程' : 'Untitled project');
    if (pillName.textContent !== title) pillName.textContent = title;
    pillName.hidden = false;
    const ro = this.isReadOnlyRecording();
    const toggle = this.$?.('tas-library-toggle');
    if (toggle?.dataset) toggle.dataset.mode = ro ? 'recording' : 'tas';
    const tag = this.$?.('tas-project-bar-tag');
    if (tag) {
      const label = ro ? (zh ? '只读录像' : 'Replay · RO') : (zh ? 'TAS工程' : 'TAS Project');
      if (tag.textContent !== label) tag.textContent = label;
    }
  }

  async openProjectFromLibrary(project) {
    const zh = this.language === 'zh';
    if (this.busy || project.id === this.hooks.currentProject?.()?.id) return;
    // Current project is silently auto-saved by openProject(); switch directly
    // without a disruptive confirmation modal.
    this.$('tas-library')?.close?.();
    this.busy = true;
    this.refresh();
    let reopenLibrary = false;
    try {
      await this.hooks.openProject(project.id, { title: project.title });
      this.setSession(this.session);
      this.afterSeek();
      this.status(this.isReadOnlyRecording()
        ? (zh ? `已以只读录像模式打开：${project.title}（无 TAS 标识，修改时可转为 TAS 工程）` : `Opened as read-only replay: ${project.title}`)
        : (zh ? `已打开：${project.title}` : `Opened: ${project.title}`));
    } catch (error) {
      if (error?.name === 'AbortError') {
        reopenLibrary = !!this.hooks.shouldOpenLibraryAfterAbort?.();
        this.status(error.movedToBackground
          ? (zh ? `已转入后台加载「${project.title}」，可在工程管理中查看进度。` : `Moved “${project.title}” to background loading.`)
          : (zh ? '已取消切换工程，保留原工程内容。' : 'Project switch cancelled; previous project kept.'));
      } else {
        console.error('Failed to open TAS project', error);
        this.status(error?.message ?? String(error), true);
      }
    } finally {
      this.busy = false;
      this.refresh();
    }
    if (reopenLibrary) this.openProjectDialog();
  }

  async refreshProjectLibrary({ useCache = false } = {}) {
    const info = (useCache && this._lastProjectInfo) ? this._lastProjectInfo : await this.hooks.listProjects?.();
    if (!info || !this.$('tas-library').open) return;
    this._lastProjectInfo = info;
    const current = this.hooks.currentProject();
    const zh = this.language === 'zh';
    this.$('tas-project-path').textContent = current.path || info.location || (zh ? '当前浏览器' : 'This browser');
    const storageBadge = this.$('tas-project-storage-badge');
    if (storageBadge) {
      storageBadge.textContent = info.mode === 'disk'
        ? (zh ? '本机磁盘' : 'Local disk')
        : (zh ? '浏览器本地' : 'Browser');
      storageBadge.dataset.mode = info.mode || 'browser';
    }
    const revealBtn = this.$('tas-project-reveal');
    if (revealBtn) revealBtn.hidden = !(info.mode === 'disk' && this.hooks.revealProject);
    const browserNote = this.$('tas-project-browser-note');
    if (browserNote) {
      const isBrowser = info.mode === 'browser';
      browserNote.hidden = !isBrowser;
      browserNote.textContent = isBrowser
        ? (zh
          ? '网页版提示：工程与草稿仅保存在当前浏览器本地，不会保存在服务器；清除浏览器数据或换设备会丢失，重要进度请及时「下载」备份。'
          : 'Web notice: Projects and drafts stay only in this browser (never uploaded). Clearing browser data deletes them; use Download to back up.')
        : '';
    }
    const allProjects = info.projects ?? [];
    const activeProjects = allProjects.filter(p => !p.archived);
    const matchProjects = activeProjects.filter(p => p.source === 'match' || (p.folder && p.folder.startsWith('match-history')));
    const starredProjects = activeProjects.filter(p => !!p.favorite);
    const archivedProjects = allProjects.filter(p => !!p.archived);
    const filter = this.projectFilter || 'all';
    const filterBar = this.$?.('tas-project-filters');
    if (filterBar && typeof filterBar.querySelector === 'function') {
      const counts = {
        all: activeProjects.length,
        match: matchProjects.length,
        favorites: starredProjects.length,
        archived: archivedProjects.length,
      };
      const labels = {
        all: zh ? `全部 (${counts.all})` : `All (${counts.all})`,
        match: zh ? `对战历史 (${counts.match})` : `History (${counts.match})`,
        favorites: zh ? `收藏 ★ (${counts.favorites})` : `Starred ★ (${counts.favorites})`,
        archived: zh ? `已归档 (${counts.archived})` : `Archived (${counts.archived})`,
      };
      for (const key of ['all', 'match', 'favorites', 'archived']) {
        const tab = filterBar.querySelector(`[data-project-filter="${key}"]`);
        if (tab) {
          tab.textContent = labels[key];
          tab.setAttribute('aria-selected', String(filter === key));
        }
      }
    }
    const search = (this.projectSearchQuery || '').trim().toLowerCase();
    const base = filter === 'match' ? matchProjects
      : filter === 'favorites' ? starredProjects
      : filter === 'archived' ? archivedProjects
      : activeProjects;
    const visible = (search ? base.filter(p => (p.title || '').toLowerCase().includes(search)) : base)
      .slice()
      .sort((a, b) => {
        if (filter === 'all' && !!a.favorite !== !!b.favorite) return a.favorite ? -1 : 1;
        return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
      });
    const list = this.$('tas-project-list');
    const canManage = typeof this.hooks.updateProjectMeta === 'function' || typeof this.hooks.deleteProject === 'function';
    const isDiskMode = info.mode === 'disk' && typeof this.hooks.revealProject === 'function';
    const rows = visible.map(project => {
      const row = document.createElement('div');
      row.className = 'tas-project-row';
      row.dataset.projectId = project.id;
      row.dataset.favorite = project.favorite ? '1' : '0';
      row.dataset.archived = project.archived ? '1' : '0';
      row.dataset.source = project.source === 'match' ? 'match' : 'tas';
      if (project.id === current.id) row.dataset.current = '1';

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'tas-project-main';
      button.dataset.projectId = project.id;
      if (project.id === current.id) button.setAttribute('aria-current', 'true');
      const titleLine = document.createElement('span');
      titleLine.className = 'tas-project-title-line';
      const title = document.createElement('strong');
      title.textContent = project.title;
      titleLine.append(title);
      if (project.source === 'match') {
        const srcTag = document.createElement('em');
        const mm = project.matchMeta?.mode;
        const imported = !!project.matchMeta?.imported;
        srcTag.className = `tas-project-badge is-match${mm === 'play' && !imported ? ' is-play' : ''}`;
        srcTag.textContent = imported || !mm
          ? (zh ? '录像' : 'Replay')
          : (mm === 'play' ? (zh ? '对战' : 'Play') : (zh ? '观战' : 'Watch'));
        titleLine.append(srcTag);
      }
      if (project.id === current.id) {
        const curTag = document.createElement('em');
        curTag.className = 'tas-project-badge is-current';
        curTag.textContent = zh ? '当前' : 'Open';
        titleLine.append(curTag);
      }
      if (project.archived) {
        const tag = document.createElement('em');
        tag.className = 'tas-project-badge';
        tag.textContent = zh ? '已归档' : 'Archived';
        titleLine.append(tag);
      }
      const summary = document.createElement('span');
      summary.className = 'tas-project-summary';
      const when = this.formatDraftTime(project.updatedAt);
      summary.textContent = [
        zh ? `${project.mapCount} 张地图 · ${project.frameCount} 帧` : `${project.mapCount} maps · ${project.frameCount} frames`,
        when || project.folder || '',
      ].filter(Boolean).join(' · ');
      button.append(titleLine, summary);
      if (typeof document.createElement === 'function') {
        const bgWrap = document.createElement('span');
        bgWrap.className = 'tas-project-bg-progress';
        bgWrap.hidden = true;
        const bgTrack = document.createElement('span');
        bgTrack.className = 'tas-project-bg-track';
        const bgFill = document.createElement('i');
        bgFill.className = 'tas-project-bg-fill';
        bgTrack.append(bgFill);
        const bgText = document.createElement('span');
        bgText.className = 'tas-project-bg-text';
        bgWrap.append(bgTrack, bgText);
        button.append(bgWrap);
      }
      button.addEventListener('click', () => this.openProjectFromLibrary(project));
      row.append(button);

      if (canManage && typeof document.createElement === 'function') {
        const actions = document.createElement('div');
        actions.className = 'tas-project-row-actions';
        if (this.hooks.cancelBackgroundLoad) {
          const cancelBg = document.createElement('button');
          cancelBg.type = 'button';
          cancelBg.className = 'tas-project-bg-cancel';
          cancelBg.hidden = true;
          cancelBg.setAttribute('aria-label', zh ? '取消后台加载' : 'Cancel background load');
          cancelBg.title = zh ? '取消后台加载' : 'Cancel background load';
          cancelBg.textContent = '×';
          cancelBg.addEventListener('click', ev => {
            ev.stopPropagation();
            this.hooks.cancelBackgroundLoad?.(project.id);
          });
          actions.append(cancelBg);
        }
        if (this.hooks.readProject || this.session) {
          const exportBtn = document.createElement('button');
          exportBtn.type = 'button';
          exportBtn.className = 'tas-project-export';
          exportBtn.setAttribute('aria-label', zh ? '下载工程' : 'Download project');
          exportBtn.title = zh ? '下载工程（可选地图）…' : 'Download project (select maps)…';
          exportBtn.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5v7.5"/><path d="M4.8 7l3.2 3.2L11.2 7"/><path d="M3 13h10"/></svg>';
          exportBtn.addEventListener('click', ev => {
            ev.stopPropagation();
            this.run(() => this.openProjectRecordDownload(project));
          });
          actions.append(exportBtn);
        }
        if (this.hooks.updateProjectMeta) {
          const star = document.createElement('button');
          star.type = 'button';
          star.className = 'tas-project-star';
          star.setAttribute('aria-pressed', String(!!project.favorite));
          star.setAttribute('aria-label', project.favorite ? (zh ? '取消收藏' : 'Unstar') : (zh ? '收藏工程' : 'Star project'));
          star.title = project.favorite ? (zh ? '取消收藏' : 'Unstar') : (zh ? '收藏工程' : 'Star project');
          star.textContent = project.favorite ? '★' : '☆';
          star.addEventListener('click', ev => {
            ev.stopPropagation();
            this.run(() => this.toggleProjectFavorite(project));
          });
          actions.append(star);
        }
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'tas-project-more';
        more.setAttribute('aria-label', zh ? '更多工程操作' : 'More project actions');
        more.title = zh ? '右键或点击管理（重命名/收藏/复制/下载/渲染/打开文件夹/归档/删除）' : 'Manage project';
        more.textContent = '⋯';
        more.addEventListener('click', ev => {
          ev.stopPropagation();
          const rect = more.getBoundingClientRect?.();
          this.openProjectContextMenu({
            clientX: rect ? rect.left : ev.clientX,
            clientY: rect ? rect.bottom + 4 : ev.clientY,
          }, project, row, { isDiskMode });
        });
        actions.append(more);
        row.append(actions);
        row.addEventListener('contextmenu', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          this.openProjectContextMenu(ev, project, row, { isDiskMode });
        });
      }
      const bgJob = this.hooks.getBackgroundLoad?.(project.id) ?? null;
      if (bgJob) this.applyProjectBgState(row, bgJob);
      return row;
    });
    list.replaceChildren(...rows);
    const status = this.$('tas-project-status');
    status.classList.remove('error');
    if (rows.length) {
      status.textContent = '';
    } else if (search) {
      status.textContent = zh ? '没有匹配的工程' : 'No matching projects';
    } else if (filter === 'match') {
      status.textContent = zh ? '暂无对战历史记录' : 'No match history records yet';
    } else if (filter === 'favorites') {
      status.textContent = zh ? '暂无收藏工程，点击星标 ★ 或右键工程即可收藏' : 'No starred projects yet. Click ★ or right-click a project to star it.';
    } else if (filter === 'archived') {
      status.textContent = zh ? '暂无已归档工程' : 'No archived projects';
    } else {
      status.textContent = zh ? '暂无已保存的工程' : 'No saved projects yet';
    }
  }

  applyProjectBgState(row, job) {
    if (!row || typeof row.querySelector !== 'function') return;
    const wrap = row.querySelector('.tas-project-bg-progress');
    const fill = row.querySelector('.tas-project-bg-fill');
    const text = row.querySelector('.tas-project-bg-text');
    const cancelBtn = row.querySelector('.tas-project-bg-cancel');
    if (!job) {
      delete row.dataset.bgState;
      if (wrap) wrap.hidden = true;
      if (cancelBtn) cancelBtn.hidden = true;
      return;
    }
    const zh = this.language === 'zh';
    const pct = Math.max(0, Math.min(100, Math.round((job.ratio ?? 0) * 100)));
    row.dataset.bgState = job.status;
    if (wrap) wrap.hidden = false;
    if (fill) {
      const scale = job.status === 'done' ? 1 : Math.max(0.03, Math.min(1, job.ratio ?? 0));
      fill.style.transform = `scaleX(${scale.toFixed(4)})`;
    }
    if (text) {
      if (job.status === 'done') {
        text.textContent = zh ? '已就绪' : 'Ready';
      } else if (job.status === 'error') {
        text.textContent = zh ? '后台加载失败' : 'Background load failed';
      } else if (job.phase === 'models') {
        text.textContent = zh ? `载入模型 ${pct}%` : `Models ${pct}%`;
      } else if (job.phase === 'saving') {
        text.textContent = zh ? '写入缓存…' : 'Saving…';
      } else if (job.totalFrames > 0) {
        text.textContent = zh ? `后台加载 ${pct}% (${job.compiledMaps}/${job.totalMaps}图)` : `Loading ${pct}% (${job.compiledMaps}/${job.totalMaps})`;
      } else {
        text.textContent = zh ? `后台加载 ${pct}%` : `Loading ${pct}%`;
      }
    }
    if (cancelBtn) cancelBtn.hidden = job.status !== 'loading';
  }

  syncBackgroundLoadRow(job, removedId = null) {
    const library = this.$?.('tas-library');
    if (!library?.open) return;
    const list = this.$?.('tas-project-list');
    if (!list || typeof list.querySelector !== 'function') return;
    const targetId = job?.id || removedId;
    if (!targetId) return;
    const rows = list.querySelectorAll?.('.tas-project-row') ?? [];
    for (const row of rows) {
      if (row.dataset?.projectId === targetId) {
        this.applyProjectBgState(row, job);
        break;
      }
    }
  }

  openProjectContextMenu(event, project, row, { isDiskMode = false } = {}) {
    const zh = this.language === 'zh';
    const items = [];
    const bgJob = this.hooks.getBackgroundLoad?.(project.id) ?? null;
    if (bgJob?.status === 'loading' && this.hooks.cancelBackgroundLoad) {
      items.push({
        label: zh ? '取消后台加载' : 'Cancel background load',
        action: () => this.hooks.cancelBackgroundLoad(project.id),
      });
      items.push({ divider: true });
    } else if (this.hooks.startBackgroundLoad) {
      items.push({
        label: zh ? '后台加载' : 'Load in background',
        action: () => {
          this.hooks.startBackgroundLoad(project.id, { title: project.title });
          this.status(zh ? `已开始后台加载「${project.title}」` : `Started background load for “${project.title}”`);
        },
      });
      items.push({ divider: true });
    }
    if (this.hooks.updateProjectMeta) {
      items.push({
        label: zh ? '重命名' : 'Rename',
        action: () => this.startInlineProjectRename(project, row),
      });
      items.push({
        label: project.favorite ? (zh ? '取消收藏' : 'Remove from starred') : (zh ? '收藏工程' : 'Add to starred'),
        action: () => this.run(() => this.toggleProjectFavorite(project)),
      });
    }
    items.push({ divider: true });
    items.push({
      label: zh ? '复制工程文件' : 'Copy project file',
      action: () => this.run(() => this.copyProjectById(project)),
    });
    items.push({
      label: zh ? '下载（可选地图）…' : 'Download (select maps)…',
      action: () => this.run(() => this.openProjectRecordDownload(project)),
    });
    if (this.videoExportAvailable()) {
      items.push({
        label: zh ? '渲染视频（可选地图）…' : 'Render video (select maps)…',
        action: () => this.run(() => this.openProjectRecordRender(project)),
      });
    }
    if (isDiskMode && this.hooks.revealProject) {
      items.push({
        label: zh ? '在文件夹内打开' : 'Reveal in folder',
        action: () => this.run(() => this.hooks.revealProject(project.id)),
      });
    }
    if (this.hooks.updateProjectMeta) {
      items.push({ divider: true });
      items.push({
        label: project.archived ? (zh ? '取消归档' : 'Unarchive') : (zh ? '归档工程' : 'Archive'),
        action: () => this.run(() => this.toggleProjectArchive(project)),
      });
    }
    if (this.hooks.deleteProject) {
      items.push({ divider: true });
      items.push({
        label: zh ? '删除工程' : 'Delete project',
        danger: true,
        action: () => this.run(() => this.deleteProjectFromLibrary(project)),
      });
    }
    if (items.length) this.openContextMenu(event, items, { host: this.$('tas-library') });
  }

  async openProjectRecordDownload(project) {
    const current = this.hooks.currentProject?.();
    if (current?.id && project.id === current.id && this.session) {
      this.openExportProjectDialog();
      return;
    }
    if (!this.hooks.readProject) return;
    const record = await this.hooks.readProject(project.id);
    if (!record?.project) return;
    this.openExportProjectDialog(null, { target: { id: record.id, title: record.title, project: record.project } });
  }

  async openProjectRecordRender(project) {
    const current = this.hooks.currentProject?.();
    if (current?.id && project.id === current.id && this.session) {
      this.openExportVideoDialog();
      return;
    }
    if (!this.hooks.readProject) return;
    const record = await this.hooks.readProject(project.id);
    if (!record?.project) return;
    this.openExportVideoDialog(null, { target: { id: record.id, title: record.title, project: record.project } });
  }

  startInlineProjectRename(project, row) {
    const zh = this.language === 'zh';
    const titleEl = row?.querySelector?.('.tas-project-title-line strong');
    if (!titleEl || !row?.isConnected) {
      const next = globalThis.prompt?.(zh ? '输入新的工程名称' : 'Enter new project name', project.title)?.trim();
      if (next && next !== project.title) {
        this.run(async () => {
          await this.hooks.updateProjectMeta?.(project.id, { title: next });
          if (project.id === this.hooks.currentProject?.()?.id) {
            const nameInput = this.$('tas-project-name');
            if (nameInput) nameInput.value = next;
          }
          await this.refreshProjectLibrary();
        });
      }
      return;
    }
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'tas-project-inline-rename';
    input.maxLength = 120;
    input.value = project.title;
    titleEl.replaceWith(input);
    input.focus();
    input.select();
    let settled = false;
    const finish = async save => {
      if (settled) return;
      settled = true;
      const next = input.value.trim();
      if (save && next && next !== project.title) {
        try {
          await this.hooks.updateProjectMeta?.(project.id, { title: next });
          if (project.id === this.hooks.currentProject?.()?.id) {
            const nameInput = this.$('tas-project-name');
            if (nameInput) nameInput.value = next;
          }
          this.status(zh ? `已重命名为「${next}」` : `Renamed to “${next}”`);
        } catch (error) {
          this.status(error?.message ?? String(error), true);
        }
      }
      await this.refreshProjectLibrary();
    };
    input.addEventListener('click', ev => ev.stopPropagation());
    input.addEventListener('keydown', ev => {
      ev.stopPropagation();
      if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
      else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
  }

  async toggleProjectFavorite(project) {
    if (!this.hooks.updateProjectMeta) return;
    const next = !project.favorite;
    await this.hooks.updateProjectMeta(project.id, { favorite: next });
    const zh = this.language === 'zh';
    this.status(next
      ? (zh ? `已收藏「${project.title}」` : `Starred “${project.title}”`)
      : (zh ? `已取消收藏「${project.title}」` : `Unstarred “${project.title}”`));
    await this.refreshProjectLibrary();
  }

  async toggleProjectArchive(project) {
    if (!this.hooks.updateProjectMeta) return;
    const next = !project.archived;
    await this.hooks.updateProjectMeta(project.id, { archived: next });
    const zh = this.language === 'zh';
    this.status(next
      ? (zh ? `已归档「${project.title}」，可在「已归档」分类中找回` : `Archived “${project.title}”`)
      : (zh ? `已取消归档「${project.title}」` : `Restored “${project.title}” from archive`));
    await this.refreshProjectLibrary();
  }

  async copyCurrentProject() {
    if (!this.session) return false;
    this.stopRecording();
    const zh = this.language === 'zh';
    const data = this.session.exportProject();
    const compatSuffix = countEmbeddedCustomMaps(data).total > 0
      ? (zh ? ' · 含自制地图（旧版 ≤v0.2.2 不兼容）' : ' · includes custom maps (requires v0.2.3+)')
      : '';
    const current = this.hooks.currentProject?.();
    const title = current?.title || `killfield-tas-${this.session.config.seed}`;
    const status = this.$('tas-project-status');
    if (this.hooks.copyProjectFile) {
      try {
        const res = await this.hooks.copyProjectFile({ id: current?.id ?? null, title, project: data });
        if (res?.ok) {
          const msg = (zh
            ? `已复制工程文件「${res.filename}」到剪贴板，可直接 Ctrl+V 粘贴到文件夹或聊天窗口`
            : `Copied project file “${res.filename}” to clipboard (paste directly into folder or chat)`) + compatSuffix;
          if (status) { status.classList.remove('error'); status.textContent = msg; }
          this.status(msg);
          return true;
        }
      } catch {}
    }
    const json = JSON.stringify(data);
    const ok = await this.copyTextToClipboard(json);
    if (!ok) {
      const msg = zh ? '复制到剪贴板失败，请改用「下载」' : 'Clipboard copy failed; use Download instead.';
      if (status) { status.classList.add('error'); status.textContent = msg; }
      this.status(msg, true);
      return false;
    }
    const frames = this.session.totalFrames ?? 0;
    const msg = (zh ? `已复制当前工程 JSON 到剪贴板（${this.session.maps?.length ?? 1} 张地图 · ${frames} 帧）`
      : `Copied project JSON to clipboard (${this.session.maps?.length ?? 1} maps · ${frames} frames)`) + compatSuffix;
    if (status) { status.classList.remove('error'); status.textContent = msg; }
    this.status(msg);
    return true;
  }

  async copyProjectById(project) {
    const zh = this.language === 'zh';
    const current = this.hooks.currentProject?.();
    const isCurrent = !!(current?.id && project.id === current.id && this.session);
    const status = this.$('tas-project-status');
    let payload;
    if (isCurrent) {
      payload = this.session.exportProject();
    } else if (this.hooks.readProject) {
      const record = await this.hooks.readProject(project.id);
      payload = record?.project;
    }
    if (this.hooks.copyProjectFile) {
      try {
        const res = await this.hooks.copyProjectFile({
          id: project.id,
          title: project.title,
          ...(payload ? { project: payload } : {}),
        });
        if (res?.ok) {
          const msg = zh
            ? `已复制工程文件「${res.filename}」到剪贴板`
            : `Copied project file “${res.filename}” to clipboard`;
          if (status) { status.classList.remove('error'); status.textContent = msg; }
          this.status(msg);
          return true;
        }
      } catch {}
    }
    if (!payload) throw new Error(zh ? '无法读取该工程内容' : 'Could not read project contents');
    const ok = await this.copyTextToClipboard(JSON.stringify(payload));
    if (!ok) {
      const msg = zh ? '复制到剪贴板失败' : 'Clipboard copy failed';
      if (status) { status.classList.add('error'); status.textContent = msg; }
      this.status(msg, true);
      return false;
    }
    const msg = zh ? `已复制「${project.title}」的工程 JSON 到剪贴板` : `Copied “${project.title}” JSON to clipboard`;
    if (status) { status.classList.remove('error'); status.textContent = msg; }
    this.status(msg);
    return true;
  }

  async deleteProjectFromLibrary(project) {
    if (!this.hooks.deleteProject) return false;
    const zh = this.language === 'zh';
    const isCurrent = project.id === this.hooks.currentProject?.()?.id;
    const ok = await this.review(
      zh ? `删除工程「${project.title}」` : `Delete “${project.title}”`,
      isCurrent
        ? (zh ? '这是当前正在打开的工程。删除后不可直接从工程列表恢复，并将切回新的空白工程。确定删除吗？' : 'This is the currently open project. Deleting it removes it from disk/browser storage and resets to a blank project.')
        : (zh ? `确定永久删除「${project.title}」（${project.mapCount} 张地图 · ${project.frameCount} 帧）吗？` : `Permanently delete “${project.title}” (${project.mapCount} maps · ${project.frameCount} frames)?`),
    );
    if (!ok) return false;
    await this.hooks.deleteProject(project.id);
    if (isCurrent) {
      const nameInput = this.$('tas-project-name');
      if (nameInput) nameInput.value = this.hooks.currentProject?.()?.title ?? '';
      this.refreshProjectPill?.();
      this.refresh();
    }
    await this.refreshProjectLibrary();
    this.status(zh ? `已删除工程「${project.title}」` : `Deleted “${project.title}”`);
    return true;
  }

  async pasteImportProject() {
    this.stopRecording();
    const zh = this.language === 'zh';
    if (this.hooks.pasteProjectFile) {
      try {
        const res = await this.hooks.pasteProjectFile();
        if (res?.ok && typeof res.text === 'string' && res.text.trim()) {
          return await this.importProjectText(res.text, res.title || res.filename?.replace(/\.json$/i, '') || (zh ? '粘贴的工程' : 'Pasted project'));
        }
      } catch {}
    }
    let text = '';
    try {
      if (navigator?.clipboard?.readText) text = (await navigator.clipboard.readText()) ?? '';
    } catch {}
    if (text.trim().startsWith('{')) {
      try {
        JSON.parse(text);
        return await this.importProjectText(text, zh ? '粘贴的工程' : 'Pasted project');
      } catch {}
    }
    const pasted = await this.openPasteImportDialog(text);
    if (!pasted) return false;
    return await this.importProjectText(pasted, zh ? '粘贴的工程' : 'Pasted project');
  }

  openPasteImportDialog(initialText = '') {
    const zh = this.language === 'zh';
    this.dialogOpen = true;
    const dialog = document.createElement('dialog');
    dialog.className = 'tas-dialog tas-paste-dialog';
    const heading = document.createElement('h2');
    heading.textContent = zh ? '粘贴导入工程 JSON' : 'Paste project JSON';
    const note = document.createElement('p');
    note.className = 'tas-note';
    note.textContent = zh
      ? '在下方粘贴完整的 TAS 工程 JSON 或原版录像 JSON，点击导入即可载入。'
      : 'Paste a Killfield TAS project or original replay JSON below and click Import.';
    const area = document.createElement('textarea');
    area.className = 'tas-paste-area';
    area.rows = 8;
    area.spellcheck = false;
    area.placeholder = '{"format":"killfield-tas",...}';
    area.value = initialText;
    const err = document.createElement('p');
    err.className = 'tas-note error';
    const actions = document.createElement('div');
    actions.className = 'tas-dialog-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = this.words.cancel;
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = 'tas-dialog-confirm';
    confirm.textContent = zh ? '导入工程' : 'Import';
    actions.append(cancel, confirm);
    dialog.append(heading, note, area, err, actions);
    document.body.append(dialog);
    return new Promise(resolve => {
      let result = null;
      cancel.addEventListener('click', () => dialog.close());
      confirm.addEventListener('click', () => {
        const raw = area.value.trim();
        if (!raw) { err.textContent = zh ? '请先粘贴工程 JSON 内容' : 'Please paste JSON first'; return; }
        try { JSON.parse(raw); }
        catch { err.textContent = zh ? 'JSON 格式无效，请确认粘贴内容完整' : 'Invalid JSON syntax'; return; }
        result = raw;
        dialog.close();
      });
      dialog.addEventListener('close', () => {
        dialog.remove();
        this.dialogOpen = false;
        resolve(result);
      }, { once: true });
      dialog.showModal();
      area.focus();
    });
  }

  onPointerDown(event) {
    const middle = this._middleScroll;
    if (middle && !(event.button === 1 && middle.wrap.contains(event.target))) this.finishMiddleTimelineScroll(true);
    if (!this.active || this.seeking || this.dialogOpen || this.$('tas-library')?.open || this.$('tas-new-dialog')?.open ||
        this.$('tas-video-dialog')?.open || this.$('tas-export-dialog')?.open || this.$('tas-assist-dialog')?.open ||
        event.target?.closest?.('dialog[open]') || (event.button !== undefined && event.button !== 0)) return;
    const target = event.target;
    const zone = this.focusZone(target)
      ?? (target?.closest?.('#tas-panel') ? 'timeline' : undefined)
      ?? (target?.closest?.('#stage') ? 'game' : undefined);
    if (target?.isContentEditable || target?.closest?.('button, input, select, textarea, label, summary, a[href], [role="listbox"], [role="option"], [contenteditable="true"]')) return;
    // Outside either work area, a blank click chooses playback. Within a work
    // area, it chooses that surface's game or frame-editing controls.
    event.preventDefault();
    this.lastZone = zone ?? 'global';
    this.focusEditor(this.lastZone);
  }

  onFocusIn(event) {
    if (!this.active) return;
    // Returning focus after the temporary seek lock must preserve keys already
    // queued for the destination frame.
    if (this.seeking || event.target === this.seekFocus) return;
    const zone = this.focusZone(event.target);
    if (zone) this.lastZone = zone;
    if (zone === 'game' && !this.frameChord) return;
    // Transport buttons finish their own action on click. Stopping here would
    // turn a click on "Stop recording" into a second recording request, and it
    // would pre-empt the capture-mode buttons so their own click handler could
    // no longer tell which mode was asked for.
    const target = event.target;
    const transport = ['tas-record', 'tas-play', 'tas-global-play', 'pause'].includes(target?.id) ||
      !!target?.closest?.('[data-capture-mode], [data-live-write]');
    if (!transport && (this.recording ||
        (this.recordingPending && !this.dialogOpen && this.focusZone(event.relatedTarget) === 'game'))) {
      this.stopRecording();
    } else {
      const previewing = this.frameChord || this.keyBindings.size > 0;
      this.clearKeyboard();
      if (previewing) this.refresh();
    }
  }

  focusEditor(zone) {
    const id = { game: 'screen', global: 'tas-global-range', timeline: 'tas-timeline' }[zone];
    if (!id) return;
    this.lastZone = zone;
    if (zone === 'global') this.hooks.showGameControls?.();
    this.$(id)?.focus?.({ preventScroll: true });
  }

  inputSeat() {
    return this.session ? (this.editSeat === 1 ? 1 : 0) : -1;
  }

  switchInputSeat(seat) {
    if (this.editSeat === seat) return;
    this.clearKeyboard();
    this.editSeat = seat;
  }

  currentControllers(frame = this.session.frame) {
    return this.session.controllersAt?.(frame) ?? this.session.config.controllers;
  }

  /** Display role ('red' | 'black') of a seat, following the pairing recorded
   *  with the project. Presentation only: the engine keeps spawning and
   *  drawing its random numbers by seat index, so the tape is never swapped. */
  seatRole(seat) {
    const roles = this.session?.roles;
    return roles ? roles[seat === 1 ? 1 : 0] : (seat === 0 ? 'red' : 'black');
  }

  isRedSeat(seat) { return this.seatRole(seat) === 'red'; }

  /** Localized role name of a seat (红方 / 黑方). */
  seatRoleName(seat) { return this.isRedSeat(seat) ? this.words.red : this.words.black; }

  syncGeneratorPickers() {
    if (!this.session) return;
    let changed = false;
    this.currentControllers().forEach((controller, seat) => {
      const field = this.$(`tas-controller-${seat}`);
      if (field.value === controller) return;
      field.value = controller;
      changed = true;
    });
    if (changed && this.configRoot?.querySelectorAll) syncPickers(this.configRoot);
  }

  /** Visual left-to-right column order: ALWAYS Red on the left, Black on the right. */
  displaySeatOrder() {
    return this.isRedSeat(1) ? [1, 0] : [0, 1];
  }

  timelineColgroupHtml() {
    return `<colgroup><col class="tas-frame-column">${this.displaySeatOrder().map(seat =>
      `<col class="tas-source-column${this.collapsedSeats[seat] ? ' tas-collapsed' : ''}" data-source-col="${seat}">${ACTIONS.map(() => `<col data-actions-for="${seat}"${this.collapsedSeats[seat] ? ' hidden' : ''}>`).join('')}`).join('')}<col class="tas-event-column"></colgroup>`;
  }

  timelineTheadHtml() {
    const zh = this.language === 'zh';
    const w = this.words;
    const activeSeat = this.editSeat === 1 ? 1 : 0;
    const centerOn = this.centerFollow !== false;
    return `<thead><tr><th class="tas-lock-th"><button id="tas-center-follow" class="tas-center-toggle tas-lock-pill" type="button" aria-pressed="${centerOn}" data-tip-head="${centerOn ? (zh ? '居中锁定（已开启）' : 'Center lock (On)') : (zh ? '自由滚动（已关闭居中锁定）' : 'Free scroll (Center lock off)')}" data-tip-body="${zh ? '锁定：滚轮平滑切帧，当前行保持居中\n自由：自由浏览列表，点击帧号跳转' : 'Lock: wheel steps frames centered in view\nFree: scroll freely and click a frame to jump'}"><span id="tas-center-state" class="tas-lock-accessible">${centerOn ? (zh ? '锁定' : 'Lock') : (zh ? '自由' : 'Free')}</span><span class="tas-lock-free" aria-hidden="true">${zh ? '自由' : 'Free'}</span><span class="tas-lock-fixed" aria-hidden="true">${zh ? '锁定' : 'Lock'}</span></button></th>${this.displaySeatOrder().map((seat, colIndex) => {
      const role = this.seatRole(seat);
      const name = this.seatRoleName(seat);
      const isRed = role === 'red';
      const active = seat === activeSeat;
      const collapsed = !!this.collapsedSeats[seat];
      const side = colIndex === 0 ? 'left' : 'right';
      return `<th data-seat-heading="${seat}" data-seat-role="${role}" data-seat-side="${side}" data-active-seat="${active ? '1' : '0'}" data-collapsed="${collapsed ? '1' : '0'}" colspan="${collapsed ? 1 : 6}" class="${isRed ? 'tas-red' : ''}">
        <button type="button" class="tas-seat-select-btn" data-seat-select="${seat}" data-seat-role="${role}" aria-keyshortcuts="X" aria-pressed="${active ? 'true' : 'false'}" data-tip-head="${zh ? `切换编辑方 · ${name}` : `Control ${name}`}" data-tip-keys="X" data-tip-body="${zh ? `点击切换操作面板与键盘控制目标为${name}` : `Click to edit and inspect ${name} in the deck and timeline`}">
          <span class="tas-seat-name-anchor">
            <span class="tas-seat-name">${name}</span>
            <span class="tas-seat-active-tag" aria-hidden="true">${zh ? '操控中' : 'Active'}</span>
          </span>
        </button>
        <button type="button" class="tas-seat-fold-btn" data-fold-seat="${seat}" aria-expanded="${!collapsed}" aria-label="${zh ? `折叠 / 展开${name}列` : `Fold / expand ${name}`}" data-tip-head="${zh ? `折叠 / 展开${name}列` : `Fold / expand ${name}`}" data-tip-body="${zh ? '仅折叠或展开该列，不影响当前操控方' : 'Fold or expand this column without changing the active side'}">
          <span class="tas-fold-arrow" aria-hidden="true"></span>
        </button>
      </th>`;
    }).join('')}<th rowspan="2">${zh ? '事件' : 'Event'}</th></tr>
    <tr><th class="tas-frame-subhead">${w.frame}</th>${this.displaySeatOrder().map(seat => `<th data-source-subhead="${seat}"><span class="tas-fold-labels"><span data-fold-label="expanded"${this.collapsedSeats[seat] ? ' hidden' : ''}>${zh ? '动作来源' : 'Source'}</span><span data-fold-label="compact"${this.collapsedSeats[seat] ? '' : ' hidden'}>${zh ? '输入' : 'Keys'}</span></span></th>` + ACTIONS.map(action =>
      `<th data-actions-for="${seat}" data-tip-head="${action[this.language] ?? action.zh}" data-tip-body=""${this.collapsedSeats[seat] ? ' hidden' : ''}><span>${action.glyph}</span></th>`).join('')).join('')}</tr></thead>`;
  }

  syncTimelineColumnOrder() {
    const header = this.$?.('tas-timeline-header');
    const body = this.$?.('tas-timeline');
    const headerTable = header?.querySelector?.('table');
    const bodyTable = body?.querySelector?.('table');
    if (!headerTable || !bodyTable) return;
    const colHtml = this.timelineColgroupHtml();
    const oldHeadCol = headerTable.querySelector?.('colgroup');
    if (oldHeadCol) oldHeadCol.outerHTML = colHtml;
    const oldBodyCol = bodyTable.querySelector?.('colgroup');
    if (oldBodyCol) oldBodyCol.outerHTML = colHtml;
    const oldThead = headerTable.querySelector?.('thead');
    if (oldThead) oldThead.outerHTML = this.timelineTheadHtml();
    const centerToggle = this.$?.('tas-center-follow');
    if (centerToggle && typeof centerToggle.addEventListener === 'function' && !centerToggle._kfLockBound) {
      centerToggle._kfLockBound = true;
      centerToggle.addEventListener('click', () => this.toggleCenterLock?.());
    }
    this._seatSelectButtons = null;
    this.timelineView = null;
    this.syncKeymapHints?.();
    this.syncHeaderHistoryPosition?.();
  }

  /** Re-label the role-dependent static markup after the session changes.
   *  build() only runs on construction and language switches, so the recorded
   *  red/black pairing has to be applied to the already-rendered nodes. */
  syncSeatRoleMarkup() {
    if (!this.session) return;
    const zh = this.language === 'zh';
    const roleKey = `${this.seatRole(0)}/${this.seatRole(1)}`;
    const roleChanged = this._roleKey !== undefined && this._roleKey !== roleKey;
    // Pooled timeline rows keep their old role class and aria-labels, so drop
    // the whole row cache whenever the pairing actually changes.
    if (roleChanged) {
      this.timelineView = null;
      this.displayedPadMask = null;
    }
    this._roleKey = roleKey;
    const swapped = this.isRedSeat(1) ? '1' : '0';
    if (this.configRoot?.dataset) this.configRoot.dataset.rolesSwapped = swapped;
    const assistSources = this.panelRoot?.querySelector?.('.tas-assist-sources');
    if (assistSources?.dataset) assistSources.dataset.rolesSwapped = swapped;
    if (roleChanged) this.syncTimelineColumnOrder();
    const activeSeat = this.editSeat === 1 ? 1 : 0;
    const shell = this.$?.('tas-timeline-shell');
    if (shell?.dataset) {
      shell.dataset.activeSeat = String(activeSeat);
      shell.dataset.activeRole = this.seatRole(activeSeat);
    }
    // Some hosts (headless test doubles) expose partial nodes; every write is optional.
    const setRoleClass = (element, role, prefix = 'role-') => {
      const list = element?.classList;
      if (!list?.remove || !list?.add) return;
      list.remove(`${prefix}red`, `${prefix}black`);
      list.add(`${prefix}${role}`);
    };
    for (const seat of [0, 1]) {
      const role = this.seatRole(seat);
      const name = this.seatRoleName(seat);
      const configPicker = this.$(`tas-controller-${seat}`)?.closest?.('[data-theme-picker]');
      if (configPicker) {
        setRoleClass(configPicker, role);
        const label = configPicker.querySelector?.(`#tas-controller-${seat}-label`);
        if (label && label.textContent !== name) label.textContent = name;
        if (configPicker.dataset) configPicker.dataset.tipHead = zh ? `切换${name}操作方` : `Switch ${name} controller`;
        if (this.configRoot?.querySelectorAll) syncPickers(this.configRoot);
      }
      const assistPicker = this.$(`tas-assist-source-${seat}`)?.closest?.('[data-theme-picker]');
      if (assistPicker) setRoleClass(assistPicker, role);
      const tag = this.panelRoot?.querySelector?.(`[data-seat-role-tag="${seat}"]`);
      if (tag) {
        tag.classList?.toggle?.('tas-red', role === 'red');
        if (tag.textContent !== name) tag.textContent = name;
      }
      const selectButton = this.panelRoot?.querySelector?.(`[data-seat-select="${seat}"]`);
      if (selectButton) {
        if (selectButton.dataset) {
          selectButton.dataset.seatRole = role;
          selectButton.dataset.tipHead = zh ? `切换编辑方 · ${name}` : `Control ${name}`;
          selectButton.dataset.tipBody = zh ? `点击切换操作面板与键盘控制目标为${name}` : `Click to edit and inspect ${name} in the deck and timeline`;
        }
        const nameEl = selectButton.querySelector?.('.tas-seat-name');
        if (nameEl) { if (nameEl.textContent !== name) nameEl.textContent = name; }
        else if (selectButton.textContent !== name) selectButton.textContent = name;
        selectButton.setAttribute?.('aria-pressed', String(seat === activeSeat));
      }
      const heading = this.panelRoot?.querySelector?.(`[data-seat-heading="${seat}"]`);
      if (heading) {
        heading.classList?.toggle?.('tas-red', role === 'red');
        if (heading.dataset) {
          heading.dataset.seatRole = role;
          heading.dataset.activeSeat = seat === activeSeat ? '1' : '0';
          heading.dataset.collapsed = this.collapsedSeats?.[seat] ? '1' : '0';
        }
        const fold = heading.querySelector?.('[data-fold-seat]') ?? heading.firstElementChild;
        if (fold) {
          fold.setAttribute?.('aria-label', zh ? `折叠 / 展开${name}列` : `Fold / expand ${name}`);
          if (fold.dataset) fold.dataset.tipHead = zh ? `折叠 / 展开${name}列` : `Fold / expand ${name}`;
        }
      }
    }
  }

  isAiSeat(seat, frame) {
    return this.currentControllers(frame)[seat] !== 'manual';
  }

  actionMask(input, seat) {
    return this.isAiSeat(seat) && !(input & TAS_OVERRIDE_BIT) ? 0 : input & TAS_ACTION_MASK;
  }

  editMask(seat, actions) {
    if (!this.isAiSeat(seat)) return actions;
    const rankedEdit = seat === 0 && this.session.config.ranked?.opponent === 'hybrid';
    return actions | TAS_OVERRIDE_BIT | (rankedEdit ? TAS_RANKED_EDIT_BIT : 0);
  }

  resolvedMask(input, seat, frame, preview) {
    if (!this.isAiSeat(seat, frame) || (input & TAS_OVERRIDE_BIT)) return input & TAS_ACTION_MASK;
    const packed = this.session.frameActions?.(frame, { preview });
    if (packed === undefined) return null;
    const action = (packed >> (8 * seat)) & 255;
    return action === 255 ? null : action;
  }

  liveInput({ includeTaps = true } = {}) {
    const selected = this.inputSeat();
    return this.session.currentInput().map((mask, seat) => {
      if (seat !== selected) return mask;
      const actions = this.keys[seat] | (includeTaps ? this.taps[seat] : 0);
      // Empty hands leave an AI in control. Preserve the stored player mask,
      // which becomes active if this seat is switched back to Player.
      if (this.isAiSeat(seat) && !actions) return mask & TAS_ACTION_MASK;
      return this.editMask(seat, actions);
    });
  }

  hasPendingMousePad() {
    if (!this.mousePad || !this.session) return false;
    const map = this.session.maps?.[this.session.activeMapIndex];
    if (this.mousePad.map !== map) return false;
    if ((this.session.frame ?? 0) !== (this.session.length ?? 0)) return false;
    const input = this.mousePad.input;
    return !!(input && (this.actionMask(input[0] ?? 0, 0) || this.actionMask(input[1] ?? 0, 1)));
  }

  frameInput(index = this.session.frame) {
    if (this.validFrameChord() && this.frameChord.index === index) return [...this.frameChord.input];
    if (this.mousePad && index === this.session.frame && index === this.session.length &&
        this.mousePad.map === this.session.maps[this.session.activeMapIndex]) return [...this.mousePad.input];
    return (this.session.inputs[index] ?? [0, 0]).slice(0, 2);
  }

  padInput(zone = this.lastZone) {
    if (this.recording) return this.liveInput();
    if (zone === 'game' && this.keys[this.inputSeat()]) return this.liveInput({ includeTaps: false });
    return this.frameInput();
  }

  validFrameChord() {
    const chord = this.frameChord;
    return !!chord && chord.session === this.session && chord.map === this.session.maps?.[this.session.activeMapIndex]
      && chord.index === this.session.frame;
  }

  setAutoAdvance(value) {
    this.autoAdvance = value;
    this.refresh();
  }

  setAutoSettle(value) {
    this.autoSettle = !!value;
    saveAutoSettle(this.autoSettle);
    if (this.autoSettle && this.maybeAutoSettle() > 0) {
      this.changed();
      return;
    }
    this.refresh();
  }

  maybeAutoSettle() {
    if (!this.autoSettle || !this.session || this.busy || this.recording) return 0;
    if (typeof this.session.autoCompleteSettlement !== 'function') return 0;
    try {
      return this.session.autoCompleteSettlement() || 0;
    } catch {
      return 0;
    }
  }

  setFrameOverwrite(value) {
    if (this.frameOverwrite === value) return;
    this.frameOverwrite = value;
    this.frameChord = null;
    this.frameInputGeneration = (this.frameInputGeneration ?? 0) + 1;
    this.resetFrameOverwriteEdit();
    this.refresh();
  }

  resetFrameOverwriteEdit() {
    this.overwriteEdits = [null, null];
  }

  actionsForEdit(input, seat, { chord = false } = {}) {
    // In Replace Frame mode, every keyboard chord cleanly replaces the seat's
    // whole input from 0. Individual mouse cell/keypad clicks always toggle
    // the clicked bit directly without wiping the other keys on the row.
    if (chord && this.frameOverwrite) return 0;
    return this.resolvedMask(input[seat], seat, this.session.frame, true) ?? 0;
  }

  _isHoldFrameShift(event) {
    return !!(event?.shiftKey ||
      event?.getModifierState?.('Shift') ||
      (Object.prototype.hasOwnProperty.call(NUMPAD_MOVE_MASK, event?.code) &&
       event?.getModifierState?.('NumLock') === true &&
       NUMPAD_SHIFTED_NAV_KEYS.has(String(event?.key ?? ''))));
  }

  pressFrameKey(code, seat, bit, { holdFrame = false } = {}) {
    if (this.session.roundEnded) return;
    if (this.guardReadOnlySync(this.language === 'zh' ? '编辑帧输入' : 'Edit frame input')) return;
    this.mousePad = null;
    if (!this.validFrameChord()) {
      const index = this.session.frame;
      const input = this.session.currentInput();
      input[seat] = this.editMask(seat, this.actionsForEdit(input, seat, { chord: true }));
      this.frameChord = {
        session: this.session, map: this.session.maps?.[this.session.activeMapIndex], index,
        input, seat, held: new Map(), holdFrame: false,
      };
    }
    const chord = this.frameChord;
    if (holdFrame) chord.holdFrame = true;
    // Treat ↑ and W as the same action while either is held. Once both are
    // released, pressing either again toggles the action on this same frame.
    if (![...chord.held.values()].includes(bit)) chord.input[seat] ^= bit;
    chord.held.set(code, bit);
    this.timelineFollow = true;
  }

  pressFrameMoveCombo(code, seat, moveMask, { holdFrame = false } = {}) {
    if (this.session.roundEnded) return;
    if (this.guardReadOnlySync(this.language === 'zh' ? '编辑帧输入' : 'Edit frame input')) return;
    this.mousePad = null;
    if (!this.validFrameChord()) {
      const index = this.session.frame;
      const input = this.session.currentInput();
      input[seat] = this.editMask(seat, this.actionsForEdit(input, seat, { chord: true }));
      this.frameChord = {
        session: this.session, map: this.session.maps?.[this.session.activeMapIndex], index,
        input, seat, held: new Map(), holdFrame: false,
      };
    }
    const chord = this.frameChord;
    if (holdFrame) chord.holdFrame = true;
    // Set the 4 movement bits (0..15) directly from the 9-grid while preserving the fire bit (16).
    const curMask = this.actionMask(chord.input[seat], seat);
    chord.input[seat] = this.editMask(seat, (curMask & 16) | (moveMask & 15));
    chord.held.set(code, `move:${moveMask}`);
    this.timelineFollow = true;
  }

  releaseFrameKey(code, { holdFrame = false } = {}) {
    const chord = this.frameChord;
    if (chord && holdFrame) chord.holdFrame = true;
    if (!chord?.held.delete(code) || chord.held.size) return;
    const valid = this.validFrameChord();
    this.frameChord = null;
    if (!valid) return;
    // Commit one combination and one undo entry after the last physical keyup.
    // Holding Shift or tweaking an already-recorded AI takeover frame commits in place;
    // appending at the tail (or editing a manual seat) follows autoAdvance.
    const autoStep = (chord.holdFrame || (this.isAiSeat(chord.seat) && chord.index < (this.session?.length ?? 0)))
      ? false : this.autoAdvance !== false;
    this.commitFrameInput(chord.index, chord.input, chord.seat, { autoStep, replaceAdvance: true });
  }

  clearCurrentFrameSeat(seat = this.inputSeat(), { holdFrame = false } = {}) {
    if (!this.session || this.busy || this.session.roundEnded || seat < 0) return;
    if (this.guardReadOnlySync(this.language === 'zh' ? '清空当前帧输入' : 'Clear frame input')) return;
    if (!this.hooks.paused() || this.recording) this.stopRecording();
    this.clearKeyboard();
    const index = this.session.frame;
    const input = this.frameInput(index);
    input[seat] = this.editMask(seat, 0);
    const autoStep = (holdFrame || this.isAiSeat(seat)) ? false : this.autoAdvance !== false;
    this.commitFrameInput(index, input, seat, { autoStep, replaceAdvance: true });
    // Clearing a frame is a delete: pulse the row so it never disappears silently.
    this._rowFlashAnim = { frame: index, at: typeof performance !== 'undefined' ? performance.now() : Date.now(), kind: 'clear' };
  }

  frameKeyAction(action) {
    const generation = this.frameInputGeneration ?? 0;
    return this.frameAction(() => {
      if (generation === (this.frameInputGeneration ?? 0)) return action();
    });
  }

  toggleFrameBit(seat, bit, options) {
    if (this.busy || this.session.roundEnded) return;
    if (this.guardReadOnlySync(this.language === 'zh' ? '编辑帧输入' : 'Edit frame input')) return;
    if (!this.hooks.paused() || this.recording) this.stopRecording();
    this.clearKeyboard();
    const index = this.session.frame;
    const input = this.frameInput(index);
    input[seat] = this.editMask(seat, this.actionsForEdit(input, seat) ^ bit);
    // Editing an AI seat is already a takeover; do not also append a frame at
    // the tail, which read as unrelated rows appearing underneath.
    const commit = this.isAiSeat(seat) ? { ...(options ?? {}), autoStep: false } : options;
    this.commitFrameInput(index, input, seat, commit);
  }

  /** 一键设置当前帧位移+旋转组合（0..8），保留当前射击位不变。 */
  setFrameMoveCombo(seat, moveIndex, options) {
    if (this.busy || this.session.roundEnded) return;
    if (!Number.isInteger(moveIndex) || moveIndex < 0 || moveIndex > 8) return;
    if (this.guardReadOnlySync(this.language === 'zh' ? '编辑走位输入' : 'Edit move input')) return;
    if (!this.hooks.paused() || this.recording) this.stopRecording();
    this.clearKeyboard();
    const index = this.session.frame;
    const input = this.frameInput(index);
    const current = this.actionsForEdit(input, seat);
    const moveMask = r21ActionToMask(moveIndex * 2) & 15;
    input[seat] = this.editMask(seat, (current & 16) | moveMask);
    const commit = this.isAiSeat(seat) ? { ...(options ?? {}), autoStep: false } : options;
    this.commitFrameInput(index, input, seat, commit);
  }

  /** 一键设置当前帧射击状态（0 停火 / 1 开火），保留位移+旋转位不变。 */
  setFrameFire(seat, fireState, options) {
    if (this.busy || this.session.roundEnded) return;
    if (this.guardReadOnlySync(this.language === 'zh' ? '编辑射击输入' : 'Edit fire input')) return;
    if (!this.hooks.paused() || this.recording) this.stopRecording();
    this.clearKeyboard();
    const index = this.session.frame;
    const input = this.frameInput(index);
    const current = this.actionsForEdit(input, seat);
    const nextMask = fireState ? (current | 16) : (current & 15);
    input[seat] = this.editMask(seat, nextMask);
    const commit = this.isAiSeat(seat) ? { ...(options ?? {}), autoStep: false } : options;
    this.commitFrameInput(index, input, seat, commit);
  }

  toggleAiOverride() {
    const seat = this.inputSeat();
    if (seat < 0 || !this.isAiSeat(seat) || this.session.roundEnded) return;
    if (this.guardReadOnlySync(this.language === 'zh' ? '接管 AI 输入' : 'Override AI input')) return;
    if (!this.hooks.paused() || this.recording) this.stopRecording();
    this.clearKeyboard();
    const input = this.frameInput();
    const imported = sessionRecordedHybrid(this.session.config, seat, input[seat]);
    input[seat] = input[seat] & TAS_OVERRIDE_BIT && !imported ? input[seat] & TAS_ACTION_MASK
      : this.editMask(seat, this.resolvedMask(input[seat], seat, this.session.frame, true) ?? 0);
    this.commitFrameInput(this.session.frame, input, seat, { autoStep: false, keepOnPad: true, keepOverride: true });
  }

  applySeatIntent(seat, frame = this.session?.frame, options = {}) {
    if (!this.session || this.busy || this.recording || this.session.roundEnded) return false;
    if ((seat !== 0 && seat !== 1) || frame !== this.session.frame) return false;
    if (this.guardReadOnlySync(this.language === 'zh' ? '采纳 AI 建议' : 'Adopt AI suggestion')) return false;
    const entry = this.session.intentAt?.(frame, seat);
    if (!entry) return false;
    if (!this.hooks.paused()) this.stopRecording();
    this.clearKeyboard();
    const input = this.frameInput(frame);
    if (options.fromShortcut) this.mousePad = null;
    input[seat] = this.editMask(seat, entry.mask & TAS_ACTION_MASK);
    const autoStep = options.holdFrame ? false : (options.autoStep ?? (!this.isAiSeat(seat) && this.autoAdvance !== false));
    this._adoptedFlash = { frame, seat, at: typeof performance !== 'undefined' ? performance.now() : Date.now() };
    this.commitFrameInput(frame, input, seat, {
      autoStep,
      keepOnPad: options.keepOnPad ?? !options.fromShortcut,
      replaceAdvance: true,
      forceAdvance: !!options.fromShortcut && autoStep,
    });
    if (typeof document !== 'undefined') {
      triggerOneShotAnim(this.$?.('tas-pad-intent'), 'tas-anim-adopt', 320);
    }
    return true;
  }

  applyCurrentSeatIntent(options = {}) {
    return this.applySeatIntent(this.inputSeat(), this.session?.frame, options);
  }

  timelineDisplayLength(session = this.session) {
    if (!session) return 0;
    const live = Math.max(session.length ?? 0, session.playableLength ?? session.length ?? 0);
    const ghostEnd = session.ghostEnd ?? 0;
    return ghostEnd > live ? ghostEnd - 1 : live;
  }

  hasCurrentSeatGhost(frame = this.session?.frame) {
    if (!this.session || this.session.roundEnded) return false;
    if (frame !== this.session.length) return false;
    return !!this.session.ghostInputAt?.(frame);
  }

  truncateFromCurrentFrame() {
    if (!this.session || this.busy || this.recording || this.session.roundEnded) return 0;
    const frame = this.session.frame;
    if (frame >= this.session.length) return 0;
    if (this.guardReadOnlySync(this.language === 'zh' ? '删除后续帧' : 'Delete following frames')) return 0;
    if (!this.hooks.paused()) this.stopRecording();
    this.clearKeyboard();
    this.mousePad = null;
    this._clearGhostGen = (this._clearGhostGen ?? 0) + 1;
    const removed = this.session.truncateFrom?.(frame) ?? 0;
    if (!removed) return 0;
    this._ghostFadeAnim = { from: frame, at: typeof performance !== 'undefined' ? performance.now() : Date.now(), kind: 'trim' };
    this.timelineFollow = true;
    this.changed();
    this.status(this.language === 'zh'
      ? `已将第 ${frame} 帧起 ${removed} 帧转为灰色残影（Shift+Enter 采纳原操作，Ctrl+Z 撤销）`
      : `Moved ${removed} frames from F${frame} to grey ghost trail (Shift+Enter to adopt, Ctrl+Z to undo)`);
    return removed;
  }

  restoreGhostFrames() {
    if (!this.session || this.busy || this.recording || this.session.roundEnded) return 0;
    if (this.guardReadOnlySync(this.language === 'zh' ? '恢复残影帧' : 'Restore ghost frames')) return 0;
    if (!this.hooks.paused()) this.stopRecording();
    this.clearKeyboard();
    this._clearGhostGen = (this._clearGhostGen ?? 0) + 1;
    const prevLength = this.session.length ?? 0;
    const restored = this.session.restoreGhosts?.() ?? 0;
    if (!restored) return 0;
    this._ghostFadeAnim = { from: prevLength, at: typeof performance !== 'undefined' ? performance.now() : Date.now(), kind: 'restore' };
    this.timelineFollow = true;
    this.changed();
    this.status(this.language === 'zh' ? `已恢复 ${restored} 帧旧记录` : `Restored ${restored} ghost frames`);
    return restored;
  }

  clearGhostFrames() {
    if (!this.session || this.busy || this.recording) return false;
    if (!(this.session.ghostCount > 0)) return false;
    if (this.guardReadOnlySync(this.language === 'zh' ? '清除残影帧' : 'Clear ghost frames')) return false;
    this._clearGhostGen = (this._clearGhostGen ?? 0) + 1;
    const gen = this._clearGhostGen;
    const reduced = !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const ghostNodes = (!reduced && this.timelineView?.rows)
      ? [...this.timelineView.rows.values()]
        .filter(r => r.ghostRow && typeof r.node?.animate === 'function')
        .map(r => r.node)
      : [];
    if (ghostNodes.length && typeof Promise !== 'undefined') {
      const anims = ghostNodes.map(node => node.animate(
        [{ opacity: 0.62, transform: 'translateY(0px)' }, { opacity: 0, transform: 'translateY(-3px)' }],
        { duration: 140, easing: 'ease-out' },
      ));
      Promise.allSettled(anims.map(a => a.finished)).then(() => {
        for (const a of anims) { try { a.cancel(); } catch {} }
        if (this._clearGhostGen !== gen) return;
        if (this.session?.clearGhosts?.()) this.refresh();
      });
      return true;
    }
    if (!this.session.clearGhosts?.()) return false;
    this.refresh();
    return true;
  }

  async insertBlankFrameAt(frame = this.session?.frame) {
    if (!this.session || this.busy || this.session.roundEnded) return;
    if (this.isReadOnlyRecording() && !await this.confirmConvertToTas(this.language === 'zh' ? '插入空帧' : 'Insert blank frame')) return;
    this.stopRecording();
    const target = Number.isInteger(frame) ? frame : (this.session.frame ?? 0);
    this.session.insertFrameAt(target, [0, 0]);
    this.hooks.changed?.();
    this.afterSeek();
    this.status(this.language === 'zh' ? `已在第 ${target} 帧插入 1 帧空操作` : `Inserted blank frame at F${target}`);
  }

  async removeSingleFrameAt(frame = this.session?.frame) {
    if (!this.session || this.busy || this.session.roundEnded) return;
    if (this.isReadOnlyRecording() && !await this.confirmConvertToTas(this.language === 'zh' ? '删除单帧' : 'Delete frame')) return;
    this.stopRecording();
    const target = Number.isInteger(frame) ? frame : (this.session.frame ?? 0);
    if (!this.session.removeFrameAt(target)) return;
    this.hooks.changed?.();
    this.afterSeek();
    this.status(this.language === 'zh' ? `已删除第 ${target} 帧，后续帧已前移` : `Removed F${target}; later frames shifted back`);
  }

  async saveQuickSlot(slotId) {
    if (!this.session || this.busy) return;
    if (this.isReadOnlyRecording() && !await this.confirmConvertToTas(this.language === 'zh' ? '保存快存槽' : 'Save quick slot')) return;
    this.stopRecording();
    this.session.saveSlot(slotId);
    this.hooks.changed?.();
    this.refresh();
    const label = slotId.toUpperCase();
    this.status(this.language === 'zh' ? `已保存到快存槽 ${label}（第 ${this.session.frame} 帧）` : `Saved to slot ${label} (F${this.session.frame})`);
  }

  async loadQuickSlot(slotId) {
    if (!this.session || this.busy || !this.session.hasSlot(slotId)) return;
    if (this.isReadOnlyRecording() && !await this.confirmConvertToTas(this.language === 'zh' ? '读取快存槽' : 'Load quick slot')) return;
    this.stopRecording();
    await this.mutate(`load ${slotId}`, async () => {
      await this.session.loadSlot(slotId);
      this.afterSeek();
      this.focusEditor('timeline');
    });
    const label = slotId.toUpperCase();
    this.status(this.language === 'zh' ? `已读取快存槽 ${label}（按 Ctrl+Z 可撤回）` : `Loaded slot ${label} (Ctrl+Z to undo)`);
  }

  applySeatGhost(seat, frame = this.session?.frame, options = {}) {
    if (!this.session || this.busy || this.recording || this.session.roundEnded) return false;
    if ((seat !== 0 && seat !== 1) || frame !== this.session.frame || frame !== this.session.length) return false;
    if (this.guardReadOnlySync(this.language === 'zh' ? '采纳残影帧' : 'Adopt ghost frame')) return false;
    const ghostPair = this.session.ghostInputAt?.(frame);
    if (!ghostPair) return false;
    if (!this.hooks.paused()) this.stopRecording();
    this.clearKeyboard();
    const input = this.frameInput(frame);
    if (options.fromShortcut) this.mousePad = null;
    const raw = ghostPair[seat] ?? 0;
    input[seat] = this.isAiSeat(seat)
      ? raw
      : this.editMask(seat, raw & TAS_ACTION_MASK);
    const autoStep = options.holdFrame ? false : (options.autoStep ?? (!this.isAiSeat(seat) && this.autoAdvance !== false));
    this._adoptedFlash = { frame, seat, at: typeof performance !== 'undefined' ? performance.now() : Date.now() };
    this.commitFrameInput(frame, input, seat, {
      autoStep,
      keepOnPad: options.keepOnPad ?? false,
      replaceAdvance: true,
      forceAdvance: !!options.fromShortcut && autoStep,
      keepOverride: this.isAiSeat(seat) && !!(raw & TAS_OVERRIDE_BIT),
    });
    return true;
  }

  commitFrameInput(index, input, seat, options = {}) {
    const { autoStep = this.autoAdvance !== false, keepOnPad = false, replaceAdvance = false, forceAdvance = false, keepOverride = false } = options;
    if (this.session.markers?.settlement != null && index >= this.session.markers.settlement) return;
    const canStepCurrent = index === this.session.frame && !this.session.roundEnded;
    const atEnd = canStepCurrent && index === this.session.length;
    const stepExisting = canStepCurrent && (replaceAdvance || forceAdvance);
    const needsStep = autoStep && (atEnd || stepExisting);
    // Only simulating a new frame needs the AI controllers. Rewriting an already
    // recorded input is pure tape editing, so it must never wait for a model
    // that is still loading — the timeline stays editable while models arrive.
    if (needsStep && this.hooks?.hasUnloadedControllers?.(this.currentControllers(index))) {
      this.run(async () => {
        await this.ensureActiveMapControllers();
        this.commitFrameInput(index, input, seat, options);
      });
      return;
    }
    const map = this.session.maps?.[this.session.activeMapIndex];
    const prevRaw = (this.session.inputs[index] ?? [0, 0])[seat] ?? 0;
    const controller = this.currentControllers(index)[seat];
    const imported = sessionRecordedHybrid(this.session.config, seat, prevRaw);
    if (controller !== 'manual' && !imported && !keepOverride && (input[seat] & TAS_OVERRIDE_BIT)) {
      const natural = this.session.naturalFrameAction?.(index, seat, input);
      if (natural === (input[seat] & TAS_ACTION_MASK)) input[seat] = natural;
    }
    if (needsStep) {
      this.session.step(input);
      this.mousePad = null;
      this.maybeAutoSettle();
    } else {
      this.session.edit(index, input);
      // edit() already persists `input` onto `session.inputs[index]`, so never
      // keep a stale mousePad around to bleed phantom keys onto the next frame.
      if (keepOnPad && index === this.session.length) {
        const selection = this.mousePad?.map === map ? [...this.mousePad.input] : [0, 0];
        selection[seat] = this.actionMask(input[seat], seat) ? input[seat] : 0;
        this.mousePad = { map, input: selection };
      } else {
        this.mousePad = null;
      }
    }
    this._clearGhostGen = (this._clearGhostGen ?? 0) + 1;
    this.timelineFollow = true;
    this.changed();
  }

  clearKeyboard({ keepFrameQueue = false } = {}) {
    this.frameChord = null;
    if (!keepFrameQueue) this.frameInputGeneration = (this.frameInputGeneration ?? 0) + 1;
    this.keys = [0, 0];
    this.taps = [0, 0];
    this.keyBindings?.clear();
  }

  advance() {
    if (!this.session || this.busy) return;
    if (this.recording) this.stopRecording();
    const local = this.playScope !== 'global';
    if (this.session.replayStep({ roundOnly: local }) === false || (local && this.session.roundEnded)) {
      this.hooks.pause(true);
      this.refresh();
    } else this.playbackDirty = true;
  }

  get stepHoldPressed() { return !!this._stepHold; }
  get stepHoldMoving() { return !!this._stepHold?.running && !this._stepHold?.pending; }

  startStepPress(direction, zone, owner) {
    this.finishStepHold();
    if (direction < 0) {
      // A deliberate backward press invalidates the old editing chord before
      // any queued replay; keys entered during the seek belong to its target.
      this.frameChord = null;
      this.frameInputGeneration = (this.frameInputGeneration ?? 0) + 1;
    }
    const after = performance.now() + STEP_HOLD_DELAY_MS;
    const step = () => {
      if (owner?.idleOnly && direction > 0) this.mousePad = null;
      return this.stepFrame(direction, zone, { keepFrameQueue: direction < 0 });
    };
    let pending;
    try {
      if (this.frameQueue || this.busy || (direction < 0 && zone === 'global')) pending = this.frameAction(step);
      else {
        const result = step();
        if (result?.then) {
          pending = result.catch(error => this.reportStepError(error));
          this.frameQueue = pending;
          const clear = () => { if (this.frameQueue === pending) this.frameQueue = null; };
          pending.then(clear, clear);
        }
      }
    } catch (error) {
      this.reportStepError(error);
      return;
    }
    this._stepHold = { direction, zone, owner, after, session: this.session, running: false, pending: false, clocked: false };
    return pending;
  }

  reportStepError(error) {
    this.finishStepHold();
    console.error('TAS step failed', error);
    this.status(error.message ?? String(error), true);
  }

  stepHoldForFrame(now) {
    const hold = this._stepHold;
    if (!hold) return null;
    if (!this.active || this.session !== hold.session || this.dialogOpen || !this.hooks.paused()) {
      this.finishStepHold();
      return null;
    }
    if (now < hold.after || this.busy || this.frameQueue || this.frameChord || hold.pending) {
      hold.clocked = false; // An asynchronous seek or edit is not catch-up debt.
      return null;
    }
    if (!hold.running) {
      hold.running = true;
      this.hooks.beginStepHold?.();
    }
    return hold;
  }

  advanceStepHold(hold) {
    if (this._stepHold !== hold) return false;
    const { frame, activeMapIndex } = this.session;
    const advanced = () => this.session.frame !== frame || this.session.activeMapIndex !== activeMapIndex;
    const result = (hold.owner?.idleOnly && hold.direction > 0 ? (this.mousePad = null) : null,
      this.stepFrame(hold.direction, hold.zone, { keepFrameQueue: hold.direction < 0, hold }));
    if (result?.then) {
      hold.pending = true;
      hold.clocked = false;
      result.then(() => {
        if (this._stepHold !== hold) return;
        hold.pending = false;
        if (!advanced()) this.finishStepHold();
      }, error => {
        if (this._stepHold === hold) this.reportStepError(error);
        else console.error('TAS step failed', error);
      });
      return false;
    }
    if (advanced()) return true;
    this.finishStepHold();
    return false;
  }

  finishStepHold() {
    const hold = this._stepHold;
    if (!hold) return;
    this._stepHold = null;
    if (!hold.running) return;
    this.hooks.endStepHold?.();
    if (!this.active || this.session !== hold.session || this.busy) return;
    this.playbackDirty = false;
    this.autoSave();
    this.refresh();
    this.hooks.intentWake?.();
  }

  repeatStepFrameView() {
    this.hooks.renderDirty?.();
    this.playbackDirty = true;
  }
  stepFrame(direction, zone = 'timeline', { keepFrameQueue = false, hold = null } = {}) {
    if (!this.session || this.busy) return;
    this.cancelScrollSeek?.();
    if (direction > 0 && this.hooks?.hasUnloadedControllers?.(this.currentControllers())) {
      return this.ensureActiveMapControllers().then(() => {
        if (!hold || this._stepHold === hold) return this.stepFrame(direction, zone, { keepFrameQueue, hold });
      });
    }
    if (direction < 0) {
      if (zone === 'global' && (!hold || this.session.frame <= 0)) {
        const frame = this.session.globalTimeline().frame;
        if (frame <= 0) return;
        return this.seekGlobal(frame - 1, { keepStepHold: !!hold });
      }
      if (this.session.frame <= 0) return;
      if (this.recording || !this.hooks.paused()) this.stopRecording({ keepKeys: zone === 'game', keepFrameQueue });
      // Keep the presentation clock alive when restoring during a hold.
      if (typeof this.session.stepBack === 'function' && this.session.stepBack({ roundOnly: true, preservePresentation: !!hold })) {
        this.resetFrameOverwriteEdit?.();
        this.mousePad = null;
        if (zone !== 'game') this.clearKeyboard({ keepFrameQueue: true });
        if (this.centerFollow !== true) this.clearPlayheadMorph?.();
        this.timelineFollow = true;
        if (hold) {
          this.hooks.syncRewindColors?.();
          this.repeatStepFrameView();
          this._skipTrailingRefresh = true;
        } else {
          this.hooks.resetClock?.();
          this.autoSave();
          this.refresh();
          this.hooks.intentWake?.();
          this._skipTrailingRefresh = true;
        }
        return;
      }
      return this.seek(Math.max(0, this.session.frame - 1), { keepKeys: zone === 'game', keepFrameQueue, keepStepHold: !!hold });
    }
    if (this.frameChord) return; // A held editing chord advances only on its final release.
    if (this.recording || !this.hooks.paused()) this.stopRecording({ keepKeys: true });
    const physical = zone === 'game' && !!this.keys[this.inputSeat()];
    if (this.session.roundEnded && this.session.stepFrozenFrame()) {
      this.resetFrameOverwriteEdit?.();
      this.timelineFollow = true;
      if (hold) {
        this.repeatStepFrameView();
      } else {
        this.autoSave();
        this.refresh();
      }
      return;
    }
    if (this.session.canStepIntoNextMap) {
      if (this.isReadOnlyRecording()) {
        if ((this.session.activeMapIndex ?? 0) + 1 >= (this.session.maps?.length ?? 1)) {
          this.finishStepHold?.();
          this.status(this.language === 'zh'
            ? '已到达录像末尾（只读模式，不会新增地图）'
            : 'Reached end of recording (read-only)');
          this.refresh();
          return;
        }
        this.stopRecording({ keepStepHold: !!hold });
        return this.withSeek(async options => {
          if (await this.session.stepIntoNextMap(options)) {
            this.afterSeek();
          }
        });
      }
      this.stopRecording({ keepStepHold: !!hold });
      return this.withSeek(async options => {
        if (await this.session.stepIntoNextMap(options)) {
          this.afterSeek();
          this.changed();
        }
      });
    }
    // An explicit game chord can overwrite a recorded frame. Ordinary stepping
    // through the tape executes the saved masks instead of changing them.
    if (!physical && this.session.replayStep({ roundOnly: true }) !== false) {
      this.resetFrameOverwriteEdit?.();
      this.mousePad = null;
      this.timelineFollow = true;
      if (hold) {
        this.repeatStepFrameView();
        this._skipTrailingRefresh = true;
      } else {
        this.autoSave();
        this.refresh();
        this.hooks.intentWake?.();
        this._skipTrailingRefresh = true;
      }
      return;
    }
    if (zone === 'global' || this.session.roundEnded) return;
    if (this.isReadOnlyRecording()) {
      this.finishStepHold?.();
      this.status(this.language === 'zh'
        ? '已到达录像末尾（只读模式，不会新增空白帧）'
        : 'Reached end of recording (read-only)');
      this.refresh();
      return;
    }
    this.session.step(this.padInput(zone));
    this.mousePad = null;
    this.resetFrameOverwriteEdit?.();
    this.taps = [0, 0];
    const autoSettled = this.maybeAutoSettle();
    if (autoSettled > 0 && hold) this.finishStepHold();
    this.timelineFollow = true;
    if (hold && autoSettled === 0) {
      this.unsaved = true;
      this.repeatStepFrameView();
      this._skipTrailingRefresh = true;
    } else {
      this.changed();
      this._skipTrailingRefresh = true;
    }
  }

  frameAction(action) {
    // A back-step may replay asynchronously. Preserve rapid key order across that seek.
    const pending = this.frameQueue ? this.frameQueue.then(() => this.run(action)) : this.run(action);
    this.frameQueue = pending;
    const complete = () => { if (this.frameQueue === pending) this.frameQueue = null; };
    pending.then(complete, complete);
    return pending;
  }

  _exportContext(kind) {
    const external = kind === 'video' ? this._videoTarget : this._exportTarget;
    if (external?.project) {
      const maps = external.project.maps ?? [];
      return {
        external,
        maps,
        config: external.project.config ?? {},
        title: external.title || `killfield-tas-${external.project.config?.seed ?? 0}`,
        activeMapIndex: Math.min(Math.max(0, external.project.activeMapIndex ?? 0), Math.max(0, maps.length - 1)),
        totalFrames: maps.reduce((sum, m) => sum + (m.inputs?.length ?? 0), 0),
      };
    }
    const maps = this.session?.maps ?? [];
    return {
      external: null,
      maps,
      config: this.session?.config ?? {},
      title: this.hooks.currentProject?.()?.title || `killfield-tas-${this.session?.config?.seed ?? 0}`,
      activeMapIndex: this.session?.activeMapIndex ?? 0,
      totalFrames: this.session?.totalFrames ?? 0,
    };
  }

  _portalDialogIfHidden(dialog) {
    if (!dialog || typeof document === 'undefined' || !document.body) return;
    if (this.panelRoot?.hidden && dialog.parentNode !== document.body) {
      dialog._homeParent = dialog.parentNode;
      document.body.append(dialog);
      dialog.querySelectorAll('button, input, select').forEach(el => { el.disabled = false; });
    }
  }

  defaultExportBaseName(selectedIndices = null, kind = 'project') {
    const zh = this.language === 'zh';
    const ctx = this._exportContext(kind);
    const title = ctx.title;
    const maps = ctx.maps;
    if (Array.isArray(selectedIndices) && selectedIndices.length === 1 && maps.length > 1) {
      const idx = selectedIndices[0] + 1;
      return sanitizeExportStem(`${title} - ${zh ? `地图 ${idx}` : `Map ${idx}`}`);
    }
    if (Array.isArray(selectedIndices) && selectedIndices.length > 1 && selectedIndices.length < maps.length) {
      return sanitizeExportStem(`${title} (${zh ? `${selectedIndices.length}图` : `${selectedIndices.length}maps`})`);
    }
    return sanitizeExportStem(title);
  }

  selectedExportIndices(kind) {
    const { maps } = this._exportContext(kind);
    const set = kind === 'video' ? this.videoSelectedMaps : this.exportSelectedMaps;
    if (!set) return maps.map((_, i) => i);
    return [...set].filter(i => Number.isInteger(i) && i >= 0 && i < maps.length).sort((a, b) => a - b);
  }

  openExportProjectDialog(presetIndices = null, { target = null } = {}) {
    if ((!target && !this.session) || this.busy) return;
    this.hideEvalPopover?.(true);
    this._exportTarget = target;
    this._exportNameDirty = false;
    this._exportLastClicked = null;
    const ctx = this._exportContext('project');
    const maps = ctx.maps;
    const initial = Array.isArray(presetIndices) && presetIndices.length
      ? presetIndices.filter(i => i >= 0 && i < maps.length)
      : maps.map((_, i) => i);
    this.exportSelectedMaps = new Set(initial);
    const nameInput = this.$('tas-export-name');
    if (nameInput) nameInput.value = this.defaultExportBaseName(initial, 'project');
    const targetPill = this.$('tas-export-target-pill');
    if (targetPill) {
      targetPill.hidden = !target;
      targetPill.textContent = target ? ctx.title : '';
    }
    const slotsInput = this.$('tas-export-slots');
    if (slotsInput) slotsInput.checked = this.exportPrefs?.includeSlots !== false;
    const status = this.$('tas-export-status');
    if (status) { status.textContent = ''; status.classList.remove('error'); }
    const dialog = this.$('tas-export-dialog');
    this._portalDialogIfHidden(dialog);
    this.renderExportMapSelection('project', { rebuild: true });
    dialog?.showModal();
  }

  openExportVideoDialog(presetIndices = null, { target = null } = {}) {
    if (!target && !this.session) return;
    this.hideEvalPopover?.(true);
    this._videoTarget = target;
    this._videoNameDirty = false;
    this._videoLastClicked = null;
    const ctx = this._exportContext('video');
    const maps = ctx.maps;
    const initial = Array.isArray(presetIndices) && presetIndices.length
      ? presetIndices.filter(i => i >= 0 && i < maps.length)
      : maps.map((_, i) => i);
    this.videoSelectedMaps = new Set(initial);
    const nameInput = this.$('tas-video-name');
    if (nameInput) nameInput.value = this.defaultExportBaseName(initial, 'video');
    const targetPill = this.$('tas-video-target-pill');
    if (targetPill) {
      targetPill.hidden = !target;
      targetPill.textContent = target ? ctx.title : '';
    }
    const resEl = this.$('tas-video-resolution');
    const fpsEl = this.$('tas-video-fps');
    const audioEl = this.$('tas-video-audio');
    if (resEl && this.exportPrefs?.resolution) resEl.value = this.exportPrefs.resolution;
    if (fpsEl && this.exportPrefs?.fps) fpsEl.value = String(this.exportPrefs.fps);
    if (audioEl && this.videoAudioAvailable()) audioEl.checked = this.exportPrefs?.audio !== false;
    this.videoExportStatus('');
    const dialog = this.$('tas-video-dialog');
    this._portalDialogIfHidden(dialog);
    this.renderExportMapSelection('video', { rebuild: true });
    syncPickers(dialog);
    dialog?.showModal();
  }

  toggleExportMap(kind, index, { shiftKey = false } = {}) {
    const { maps } = this._exportContext(kind);
    if (!Number.isInteger(index) || index < 0 || index >= maps.length) return;
    const key = kind === 'video' ? 'videoSelectedMaps' : 'exportSelectedMaps';
    const lastKey = kind === 'video' ? '_videoLastClicked' : '_exportLastClicked';
    if (!this[key]) this[key] = new Set(maps.map((_, i) => i));
    const willSelect = !this[key].has(index);
    if (shiftKey && Number.isInteger(this[lastKey]) && this[lastKey] !== index) {
      const lo = Math.min(this[lastKey], index);
      const hi = Math.max(this[lastKey], index);
      for (let i = lo; i <= hi; i++) {
        if (willSelect) this[key].add(i);
        else this[key].delete(i);
      }
    } else if (willSelect) {
      this[key].add(index);
    } else {
      this[key].delete(index);
    }
    this[lastKey] = index;
    this.renderExportMapSelection(kind, { rebuild: false });
  }

  applyExportMapsAction(kind, action) {
    const { maps, activeMapIndex } = this._exportContext(kind);
    const key = kind === 'video' ? 'videoSelectedMaps' : 'exportSelectedMaps';
    if (action === 'all') {
      this[key] = new Set(maps.map((_, i) => i));
    } else if (action === 'current') {
      this[key] = new Set([activeMapIndex ?? 0]);
    } else if (action === 'invert') {
      const prev = this[key] ?? new Set(maps.map((_, i) => i));
      const next = new Set();
      maps.forEach((_, i) => { if (!prev.has(i)) next.add(i); });
      this[key] = next;
    }
    this.renderExportMapSelection(kind, { rebuild: false });
  }

  renderExportMapSelection(kind, { rebuild = false } = {}) {
    const ctx = this._exportContext(kind);
    const maps = ctx.maps;
    const zh = this.language === 'zh';
    const grid = this.$(kind === 'video' ? 'tas-video-maps-grid' : 'tas-export-maps-grid');
    if (!grid) return;
    const key = kind === 'video' ? 'videoSelectedMaps' : 'exportSelectedMaps';
    if (!this[key]) this[key] = new Set(maps.map((_, i) => i));
    const selected = this[key];
    const timeline = (kind === 'video' && !ctx.external) ? this.session?.globalTimeline?.() : null;
    const existing = grid.querySelectorAll?.('[data-export-map-index]') ?? [];
    if (rebuild || existing.length !== maps.length) {
      const checkSvg = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.2 6.3 4.8 8.8 9.8 3.2"/></svg>';
      grid.innerHTML = maps.map((item, i) => {
        const checked = selected.has(i);
        const frames = timeline?.segments?.[i]?.length ?? item.inputs?.length ?? 0;
        const seed = mapSeed(ctx.config, i);
        const isActive = !ctx.external && i === ctx.activeMapIndex;
        const isCustom = !!(item?.customMap);
        const seedText = isCustom
          ? (zh ? '自制地图' : 'Custom')
          : (seed != null ? `#${seed}` : '');
        return `<button type="button" class="tas-export-map-chip tas-map-card-enter${checked ? ' selected' : ''}${isActive ? ' current' : ''}${isCustom ? ' is-custom' : ''}" style="--card-i:${Math.min(i, 16)}" data-export-map-index="${i}" aria-pressed="${checked}">` +
          `<span class="tas-export-map-top">` +
            `<span class="tas-export-map-check" aria-hidden="true">${checkSvg}</span>` +
            `<strong>${zh ? `地图 ${i + 1}` : `Map ${i + 1}`}</strong>` +
            (isActive ? `<em class="tas-export-map-cur">${zh ? '当前' : 'Now'}</em>` : '') +
          `</span>` +
          `<span class="tas-export-map-sub">` +
            (seedText ? `<code class="tas-export-map-seed">${seedText}</code>` : '<span></span>') +
            `<small>${frames}${zh ? ' 帧' : 'f'}</small>` +
          `</span>` +
          `</button>`;
      }).join('');
    } else {
      // Update in-place so CSS transitions, press springs, and checkmark pops run smoothly!
      for (const chip of existing) {
        const idx = Number(chip.dataset.exportMapIndex);
        const checked = selected.has(idx);
        chip.classList.toggle('selected', checked);
        chip.setAttribute('aria-pressed', String(checked));
      }
    }
    this.syncExportDialogSummary(kind);
  }

  syncExportDialogSummary(kind) {
    const ctx = this._exportContext(kind);
    const maps = ctx.maps;
    const zh = this.language === 'zh';
    const indices = this.selectedExportIndices(kind);
    const countEl = this.$(kind === 'video' ? 'tas-video-maps-count' : 'tas-export-maps-count');
    if (countEl) countEl.textContent = `${indices.length} / ${maps.length}`;
    const fillEl = this.$(kind === 'video' ? 'tas-video-maps-fill' : 'tas-export-maps-fill');
    if (fillEl) {
      const pct = maps.length > 0 ? Math.round((indices.length / maps.length) * 100) : 0;
      fillEl.style.width = `${pct}%`;
    }
    const allSelected = maps.length > 0 && indices.length === maps.length;
    const scope = indices.length === 0 ? 'none' : allSelected ? 'all' : 'partial';
    const dirtyFlag = kind === 'video' ? '_videoNameDirty' : '_exportNameDirty';
    if (!this[dirtyFlag]) {
      const nameInput = this.$(kind === 'video' ? 'tas-video-name' : 'tas-export-name');
      if (nameInput && indices.length > 0) nameInput.value = this.defaultExportBaseName(indices, kind);
    }
    const banner = this.$(kind === 'video' ? 'tas-video-scope-banner' : 'tas-export-scope-banner');
    if (banner?.dataset) banner.dataset.scope = scope;

    if (kind === 'project') {
      const totalFrames = indices.reduce((sum, i) => sum + (maps[i]?.inputs?.length ?? 0), 0);
      const slotsWrap = this.$('tas-export-slots-wrap');
      const slotsInput = this.$('tas-export-slots');
      const hasSlotsOption = !ctx.external;
      if (slotsWrap) slotsWrap.hidden = !hasSlotsOption;
      if (slotsInput) slotsInput.disabled = this.busy || !allSelected || !hasSlotsOption;
      if (slotsWrap) slotsWrap.classList.toggle('is-muted', !allSelected);
      const startBtn = this.$('tas-export-start');
      if (startBtn) {
        startBtn.disabled = this.busy || (!ctx.external && !this.session) || indices.length === 0;
        startBtn.textContent = indices.length === 0
          ? (zh ? '请选择地图' : 'Select maps')
          : allSelected
            ? (zh ? `下载全部 (${maps.length} 张地图)` : `Download all (${maps.length})`)
            : (zh ? `仅下载所选 ${indices.length} 张地图` : `Download ${indices.length} map(s)`);
      }
      const note = this.$('tas-export-note');
      if (note) {
        if (indices.length === 0) {
          note.textContent = zh ? '未选择地图 · 请至少勾选一张地图进行下载' : 'No maps selected · Pick at least one map';
        } else if (allSelected) {
          note.textContent = zh
            ? `下载范围：整个工程 · 全部 ${maps.length} 张地图（共 ${totalFrames} 帧）`
            : `Scope: Full project · All ${maps.length} map(s) (${totalFrames} frames)`;
        } else {
          const picked = indices.length <= 5 ? `（地图 ${indices.map(i => i + 1).join('、')}）` : '';
          note.textContent = zh
            ? `下载范围：仅所选 ${indices.length} / ${maps.length} 张地图${picked} · 共 ${totalFrames} 帧（不含未选地图）`
            : `Scope: Partial · Only ${indices.length} of ${maps.length} map(s) (${totalFrames} frames)`;
        }
      }
      const compatWarn = this.$('tas-export-compat-warn');
      const compatText = this.$('tas-export-compat-text');
      if (compatWarn && compatText) {
        const includeSlots = hasSlotsOption && allSelected && Boolean(slotsInput?.checked);
        const previewSlots = (includeSlots && !ctx.external && this.session?._slots?.size)
          ? [...this.session._slots.entries()].map(([name, project]) => ({ name, project }))
          : [];
        const warnings = describeExportLegacyWarnings(
          { maps: indices.map(i => maps[i]), slots: previewSlots },
          this.language,
        );
        compatWarn.hidden = warnings.length === 0;
        compatText.textContent = warnings.join(' ');
      }
      return;
    }
    const timeline = !ctx.external ? this.session?.globalTimeline?.() : null;
    const totalFrames = indices.reduce((sum, i) => sum + (timeline?.segments?.[i]?.length ?? maps[i]?.inputs?.length ?? 0), 0);
    const videoStart = this.$('tas-video-start');
    const videoAvailable = this.videoExportAvailable();
    const audioAvailable = this.videoAudioAvailable();
    if (videoStart) {
      videoStart.disabled = this.busy || !videoAvailable || indices.length === 0 || totalFrames <= 0;
      videoStart.textContent = indices.length === 0
        ? (zh ? '请选择地图' : 'Select maps')
        : allSelected
          ? (zh ? `渲染全部 (${maps.length} 张地图)` : `Render all (${maps.length})`)
          : (zh ? `仅渲染所选 ${indices.length} 张地图` : `Render ${indices.length} map(s)`);
    }
    const note = this.$('tas-video-note');
    if (note) {
      if (!videoAvailable) note.textContent = this.words.videoUnavailable;
      else if (!indices.length) note.textContent = zh ? '未选择地图 · 请至少勾选一张地图进行渲染' : 'No maps selected · Pick at least one map';
      else if (totalFrames <= 0) note.textContent = this.words.videoEmpty;
      else {
        const secs = (totalFrames / 25).toFixed(1);
        const audioHint = !audioAvailable ? ` · ${this.words.videoAudioUnavailable}` : '';
        note.textContent = allSelected
          ? (zh
            ? `渲染范围：整个工程 · 全部 ${maps.length} 张地图（${totalFrames} 帧 · 约 ${secs} 秒）· WebM${audioHint}`
            : `Scope: Full project · All ${maps.length} map(s) (${totalFrames}f · ~${secs}s) · WebM${audioHint}`)
          : (zh
            ? `渲染范围：仅所选 ${indices.length} / ${maps.length} 张地图（${totalFrames} 帧 · 约 ${secs} 秒，不含其余地图）· WebM${audioHint}`
            : `Scope: Partial · ${indices.length} of ${maps.length} map(s) (${totalFrames}f · ~${secs}s) · WebM${audioHint}`);
      }
    }
  }

  _subsetExternalProject(project, indices) {
    const maps = project.maps ?? [];
    if (indices.length === maps.length) {
      return structuredClone(project);
    }
    const resolvedSeeds = indices.map(idx => mapSeed(project.config ?? {}, idx));
    const subMaps = indices.map((origIdx, newIdx) => ({
      ...structuredClone(maps[origIdx]),
      id: `map-${newIdx + 1}`,
      frame: 0,
    }));
    const config = structuredClone(project.config ?? {});
    if (resolvedSeeds.every(s => Number.isInteger(s))) {
      config.seed = resolvedSeeds[0];
      config.mapSeeds = resolvedSeeds;
    }
    delete config.ranked;
    const next = {
      ...structuredClone(project),
      config,
      activeMapIndex: 0,
      maps: subMaps,
      slots: [],
    };
    // Recompute version after removing ranked / adding mapSeeds so re-import validates cleanly.
    next.version = projectVersion(next);
    return next;
  }

  async exportFile() {
    const ctx = this._exportContext('project');
    if ((!ctx.external && !this.session) || this.busy) return;
    if (!ctx.external) this.stopRecording();
    const zh = this.language === 'zh';
    const dialog = this.$('tas-export-dialog');
    const fromDialog = !!dialog?.open;
    const indices = fromDialog ? this.selectedExportIndices('project') : ctx.maps.map((_, i) => i);
    if (!indices.length) {
      const status = this.$('tas-export-status');
      if (status) { status.classList.add('error'); status.textContent = zh ? '请至少选择一张地图' : 'Select at least one map'; }
      return;
    }
    const includeSlots = !ctx.external && (this.$('tas-export-slots')?.checked ?? (this.exportPrefs?.includeSlots !== false));
    if (fromDialog && !ctx.external) {
      this.exportPrefs = { ...this.exportPrefs, includeSlots };
      saveExportPrefs(this.exportPrefs);
    }
    const data = ctx.external
      ? this._subsetExternalProject(ctx.external.project, indices)
      : (indices.length === this.session.maps.length
        ? this.session.exportProject({ withSlots: includeSlots })
        : this.session.exportProjectSubset(indices, { withSlots: false }));
    const rawName = fromDialog ? this.$('tas-export-name')?.value : '';
    const filename = rawName?.trim()
      ? `${sanitizeExportStem(rawName)}.json`
      : `killfield-tas-${ctx.config?.seed ?? 0}-f${this.session?.frame ?? 0}.json`;
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    let savedPath = '';
    if (this.hooks.saveExportFile) {
      try {
        const saved = await this.hooks.saveExportFile('projects', blob, filename);
        if (saved?.ok && saved.path) savedPath = saved.path;
      } catch { /* fallback to browser download */ }
    }
    if (!savedPath) downloadFile(blob, filename);
    if (!ctx.external) this.unsaved = false;
    const msg = savedPath
      ? (zh ? `已保存到「${savedPath}」（${indices.length} / ${ctx.maps.length} 张地图）` : `Saved to “${savedPath}” (${indices.length} / ${ctx.maps.length} map(s))`)
      : (zh ? `已开始下载「${filename}」（${indices.length} / ${ctx.maps.length} 张地图）` : `Downloaded “${filename}” (${indices.length} / ${ctx.maps.length} map(s))`);
    const status = this.$('tas-export-status');
    if (status) { status.classList.remove('error'); status.textContent = msg; }
    this.status(msg);
  }

  async exportRankedFile() {
    if (this.busy || !this.hooks.exportRanked || !rankedExportAllowed(this.session.config) || this.session.hasGeneratorChanges) return;
    this.stopRecording();
    this.busy = true;
    this.refresh();
    const status = this.$('tas-project-status');
    try {
      status.classList.remove('error');
      status.textContent = this.words.working;
      const record = await this.hooks.exportRanked({ onProgress: (at, total) => {
        status.textContent = `${this.words.working} ${at} / ${total}`;
      } });
      const rFilename = `killfield-replay-${record.opponent}-${record.seed}.json`;
      const rBlob = new Blob([JSON.stringify(record)], { type: 'application/json' });
      let savedPath = '';
      if (this.hooks.saveExportFile) {
        try {
          const saved = await this.hooks.saveExportFile('projects', rBlob, rFilename);
          if (saved?.ok && saved.path) savedPath = saved.path;
        } catch { /* fallback */ }
      }
      if (!savedPath) downloadFile(rBlob, rFilename);
      status.textContent = savedPath ? `${this.words.exported}: ${savedPath}` : this.words.exported;
    } catch (error) {
      this.status(error.message ?? String(error), true);
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  videoExportAvailable() {
    return typeof this.hooks.exportVideo === 'function' && (this.hooks.canExportVideo?.() ?? true);
  }

  videoAudioAvailable() {
    return this.hooks.canExportVideoAudio?.() ?? (typeof AudioEncoder === 'function' && typeof AudioData === 'function');
  }

  videoExportStatus(message, error = false) {
    const status = this.$('tas-video-status');
    status.textContent = message;
    status.classList.toggle('error', error);
  }

  cancelVideoExport() {
    const controller = this.videoExportController;
    if (!controller || controller.signal.aborted) return;
    controller.abort();
    this.$('tas-video-cancel').disabled = true;
    this.videoExportStatus(this.words.videoCancelling);
  }

  async exportVideo() {
    const ctx = this._exportContext('video');
    if (this.busy || !this.videoExportAvailable() || (!ctx.external && !this.session?.totalFrames) || (ctx.external && ctx.totalFrames <= 0)) return;
    const resolutionKey = this.$('tas-video-resolution').value;
    const [width, height] = VIDEO_RESOLUTIONS[resolutionKey];
    const fps = Number(this.$('tas-video-fps').value);
    const audio = this.videoAudioAvailable() && this.$('tas-video-audio').checked;
    const mapIndices = this.selectedExportIndices('video');
    if (!mapIndices.length) {
      this.videoExportStatus(this.language === 'zh' ? '请至少选择一张地图。' : 'Select at least one map.', true);
      return;
    }
    this.exportPrefs = { ...this.exportPrefs, resolution: resolutionKey, fps: String(fps), audio };
    saveExportPrefs(this.exportPrefs);
    const customName = this.$('tas-video-name')?.value?.trim() || '';
    const fallbackName = `killfield-tas-${ctx.config?.seed ?? 0}-${height}p-${fps}fps.webm`;
    const filename = customName ? `${sanitizeExportStem(customName)}.webm` : fallbackName;
    const controller = new AbortController();
    if (!ctx.external) this.stopRecording();
    this.videoExportController = controller;
    this.busy = true;
    this.$('tas-video-progress').removeAttribute('value');
    this.videoExportStatus(this.words.videoPreparing);
    if (this.session) this.refresh();
    else {
      this.$('tas-video-job').hidden = false;
      this.$('tas-video-cancel').disabled = false;
      this.$('tas-video-start').disabled = true;
    }
    this.$('tas-video-cancel').focus({ preventScroll: true });
    let nextUpdate = 0;
    try {
      const { blob, filename: suggestedName } = await this.hooks.exportVideo({
        width, height, fps, audio, mapIndices, filename: customName || undefined,
        ...(ctx.external ? {
          project: ctx.external.project,
          ...(ctx.external.actionCache ? { actionCache: ctx.external.actionCache } : {}),
          title: ctx.title,
        } : {}),
        signal: controller.signal,
        onProgress: ({ completed, total }) => {
          const now = performance.now();
          if (controller.signal.aborted || (completed < total && now < nextUpdate)) return;
          nextUpdate = now + 200;
          const progress = this.$('tas-video-progress');
          progress.max = total;
          progress.value = completed;
          this.videoExportStatus(completed < total
            ? `${this.words.videoRendering} ${completed} / ${total} ${this.words.frames}`
            : this.words.videoSaving);
        },
      });
      if (controller.signal.aborted) {
        this.videoExportStatus(this.words.videoCancelled);
        return;
      }
      const outName = suggestedName || filename;
      this._lastSavedVideo = null;
      const savedBar = this.$('tas-video-saved');
      if (savedBar) savedBar.hidden = true;
      if (this.hooks.saveExportFile) {
        const saved = await this.hooks.saveExportFile('videos', blob, outName);
        if (saved?.ok && saved.path) {
          this._lastSavedVideo = { path: saved.path, filename: saved.filename || outName, blob };
          const pathEl = this.$('tas-video-saved-path');
          if (pathEl) {
            pathEl.textContent = saved.path;
            pathEl.title = saved.path;
          }
          if (savedBar) savedBar.hidden = false;
          this.videoExportStatus(this.language === 'zh'
            ? '视频已渲染并保存到本地目录'
            : 'Video rendered and saved locally');
          return;
        }
      }
      downloadFile(blob, outName);
      this.videoExportStatus(this.words.videoDone);
    } catch (error) {
      if (controller.signal.aborted) this.videoExportStatus(this.words.videoCancelled);
      else this.videoExportStatus(`${this.words.videoError} ${error.message ?? String(error)}`, true);
    } finally {
      this.videoExportController = null;
      this.busy = false;
      if (this.session) this.refresh();
      else {
        this.$('tas-video-job').hidden = true;
        this.$('tas-video-cancel').disabled = true;
        this.syncExportDialogSummary('video');
      }
      if (this.$('tas-video-dialog').open) this.$('tas-video-start').focus({ preventScroll: true });
    }
  }

  async importProjectText(rawText, suggestedName = '') {
    if (typeof rawText !== 'string' || !rawText.trim()) return false;
    if (rawText.length > 32 * 1024 * 1024) throw new Error(this.words.fileLarge);
    this.stopRecording();
    const zh = this.language === 'zh';
    let parsed;
    try { parsed = JSON.parse(rawText); }
    catch { throw new Error(zh ? '无效的 JSON 内容，无法导入工程' : 'Invalid JSON; could not import project'); }
    // Accept portable TAS project files, ProjectStore/DraftStore wrappers, and IndexedDB wraps.
    let unwrapped = parsed;
    let unwrappedTitle = '';
    let wrappedCache = null;
    while (unwrapped && !unwrapped.format && unwrapped.project && typeof unwrapped.project === 'object') {
      if (!unwrappedTitle && typeof unwrapped.title === 'string' && unwrapped.title.trim()) {
        unwrappedTitle = unwrapped.title.trim();
      } else if (!unwrappedTitle && typeof unwrapped.label === 'string' && unwrapped.label.trim() && unwrapped.label !== 'TAS project') {
        unwrappedTitle = unwrapped.label.trim();
      }
      if (!wrappedCache && unwrapped.actionCache?.version === ACTION_CACHE_VERSION) wrappedCache = unwrapped.actionCache;
      unwrapped = unwrapped.project;
    }
    const data = unwrapped;
    const ranked = isRankedReplay(data) && this.hooks.importRanked;
    const label = (suggestedName && suggestedName !== '粘贴的工程' && suggestedName !== 'Pasted project')
      ? suggestedName
      : (unwrappedTitle || suggestedName || (zh ? '粘贴的工程' : 'Pasted project'));
    if (!await this.protect(this.words.import, `${this.words.importEffect}\n${label}`)) return false;
    // Close Project Manager before heavy import so the frosted stage progress overlay is visible & cancellable.
    this.$('tas-library')?.close?.();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const signal = controller?.signal;
    const showLoader = this.hooks?.showStageLoader;
    const hideLoader = this.hooks?.hideStageLoader;
    const heading = zh ? `正在导入「${label}」` : `Importing “${label}”`;
    const onCancel = () => {
      try { controller?.abort(Object.assign(new Error('Import cancelled'), { name: 'AbortError' })); } catch {}
    };
    const updateLoader = (detail, progress, hint) => {
      if (!showLoader || signal?.aborted) return;
      showLoader({
        title: heading,
        detail,
        hint: hint ?? (zh ? '首次导入未缓存工程需逐帧演算，完成后自动写入缓存；可随时取消。' : 'Building frame cache once so future opens are instant. You can cancel anytime.'),
        progress,
        cancelLabel: zh ? '取消导入' : 'Cancel',
        onCancel,
      });
    };
    let importedOk = false;
    try {
      await this.mutate(this.words.import, async () => {
        await this.hooks.saveBeforeProjectSwitch?.();
        updateLoader(zh ? '正在解析工程与所需模型…' : 'Preparing project & models…', null);
        const rawTotalFrames = Array.isArray(data?.maps)
          ? data.maps.reduce((sum, m) => sum + (m?.inputs?.length ?? 0), 0)
          : (Array.isArray(data?.inputs) ? data.inputs.length : 0);
        const hasCache = !!(wrappedCache?.maps?.some?.(m => m && m.frames > 0));
        const options = {
          signal,
          ...(wrappedCache ? { actionCache: wrappedCache } : {}),
          onProgress: (at, target) => {
            this.status(`${this.words.working} ${at} / ${target}`);
            const denom = Math.max(1, target || rawTotalFrames || at || 1);
            const ratio = Math.min(1, at / denom);
            const pct = Math.min(100, Math.round(ratio * 100));
            updateLoader(
              hasCache
                ? (zh ? `正在快速载入缓存帧 · ${at} / ${denom} 帧 (${pct}%)` : `Loading cached frames · ${at} / ${denom} (${pct}%)`)
                : (zh ? `正在演算时间轴 · 第 ${at} / ${denom} 帧 (${pct}%)` : `Compiling timeline · frame ${at} / ${denom} (${pct}%)`),
              ratio,
            );
          },
        };
        const project = ranked ? await this.hooks.importRanked(data, options) : data;
        // Pre-analyze compatibility before preloading controllers so unknown future AI IDs
        // degrade cleanly to manual instead of stalling/aborting model loading.
        let controllerProbeTarget = project;
        if (!ranked) {
          const precheck = analyzeAndSalvageProject(project, {
            knownIdentity: this.session.identity,
            lang: this.language,
          });
          if (!precheck.ok) {
            const err = new Error(precheck.report.issues[0]?.title || (zh ? '工程文件无法解析' : 'Project could not be parsed'));
            err.compatibilityReport = precheck.report;
            throw err;
          }
          controllerProbeTarget = precheck.project;
        }
        await this.hooks.ensureProjectControllers?.(controllerProbeTarget, {
          activeOnly: true,
          showLoader: false,
          signal,
          onProgress: (info) => {
            this.noteModelProgress?.(info);
            const formatted = this.hooks?.formatModelProgress?.(info);
            if (formatted) {
              updateLoader(
                formatted.detail,
                formatted.progress,
                zh ? '重型模型仅首次载入时下载，完成后将自动继续导入。' : 'Heavy models download once on demand, then import resumes automatically.',
              );
            }
          },
        });
        updateLoader(
          rawTotalFrames
            ? (zh ? `正在演算时间轴（共 ${rawTotalFrames} 帧）…` : `Compiling timeline (${rawTotalFrames} frames)…`)
            : (zh ? '正在载入工程…' : 'Loading project…'),
          0.04,
        );
        await this.session.importProjectAsync(project, { ...options, allowSalvage: !ranked, lang: this.language });
        if (this.session.config.ranked) this.switchInputSeat(1);
        this.hooks.adoptProject?.(label);
        this.afterSeek();
        this.focusEditor('timeline');
        this.status(this.session.lastCompatibilityReport?.hasIssues
          ? (zh ? '已按兼容模式载入（详见兼容性报告）' : 'Imported in compatibility mode (see report)')
          : this.isReadOnlyRecording()
            ? (zh ? '已以只读录像模式导入（未含 TAS 标识，可自由播放与渲染无标识视频）' : 'Imported as read-only replay (no TAS flag)')
            : this.words.imported);
        importedOk = true;
      }, { archived: true });
    } catch (error) {
      if (error?.name === 'AbortError') {
        this.status(zh ? '已取消导入，保留原工程内容。' : 'Import cancelled; previous project kept.');
        return false;
      }
      if (error?.compatibilityReport?.hasIssues) {
        this.showCompatibilityReport(error.compatibilityReport, { title: label, fatal: true });
      }
      throw error;
    } finally {
      hideLoader?.();
    }
    if (importedOk) {
      await this.finishProjectSwitch();
      if (this.session?.lastCompatibilityReport?.hasIssues) {
        this.showCompatibilityReport(this.session.lastCompatibilityReport, { title: label });
      }
    }
    return importedOk;
  }

  /** Display structured forward/backward compatibility diagnostics whenever a project
   *  contains newer-version structures, unsupported features, missing AI models, or
   *  partially corrupt sections. */
  showCompatibilityReport(report, { title = '', fatal = false } = {}) {
    if (!report?.issues?.length || typeof document === 'undefined') return;
    const zh = this.language === 'zh';
    let dialog = document.getElementById('tas-compat-dialog');
    if (dialog) {
      try { if (dialog.open) dialog.close(); } catch {}
      dialog.remove();
    }
    dialog = document.createElement('dialog');
    dialog.id = 'tas-compat-dialog';
    dialog.className = 'tas-dialog tas-compat-dialog';

    const head = document.createElement('div');
    head.className = 'tas-help-heading';
    const headTitle = document.createElement('div');
    headTitle.className = 'tas-export-head-title';
    const h2 = document.createElement('h2');
    h2.textContent = fatal
      ? (zh ? '无法导入 · 兼容性诊断' : 'Import failed · Compatibility')
      : (zh ? '兼容性提示 · 已最大程度保留' : 'Compatibility report · Partial preservation');
    headTitle.appendChild(h2);
    if (title) {
      const pill = document.createElement('span');
      pill.className = 'tas-export-target-pill';
      pill.textContent = title;
      headTitle.appendChild(pill);
    }
    const closeForm = document.createElement('form');
    closeForm.method = 'dialog';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'submit';
    closeBtn.setAttribute('aria-label', zh ? '关闭' : 'Close');
    closeBtn.innerHTML = '<svg class="ui-close-x" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5"/></svg>';
    closeForm.appendChild(closeBtn);
    head.append(headTitle, closeForm);

    const summary = document.createElement('div');
    summary.className = 'tas-compat-summary';
    const parts = [];
    if (!fatal) {
      parts.push(zh
        ? `已保留 ${report.preservedMaps} / ${report.totalMaps} 张地图 · ${report.preservedFrames} 帧输入`
        : `Preserved ${report.preservedMaps} / ${report.totalMaps} map(s) · ${report.preservedFrames} frame(s)`);
    }
    if (report.fileAppVersion) parts.push(zh ? `文件来源版本 v${report.fileAppVersion}` : `File version v${report.fileAppVersion}`);
    if (report.fileMinAppVersion) parts.push(zh ? `声明最低版本 v${report.fileMinAppVersion}` : `Min version v${report.fileMinAppVersion}`);
    parts.push(zh ? `发现 ${report.issues.length} 项兼容问题` : `${report.issues.length} issue(s) found`);
    summary.textContent = parts.join(' · ');

    const list = document.createElement('div');
    list.className = 'tas-compat-list';
    for (const issue of report.issues) {
      const item = document.createElement('div');
      item.className = 'tas-compat-item';
      item.dataset.severity = issue.severity || 'warn';

      const meta = document.createElement('div');
      meta.className = 'tas-compat-meta';
      const causeTag = document.createElement('span');
      causeTag.className = 'tas-compat-tag';
      causeTag.dataset.cause = issue.cause || 'corrupt_data';
      causeTag.textContent = formatCompatibilityCauseLabel(issue.cause, this.language);
      const sourceEl = document.createElement('code');
      sourceEl.className = 'tas-compat-source';
      sourceEl.textContent = issue.source || (zh ? '未知位置' : 'Unknown');
      meta.append(causeTag, sourceEl);

      const titleEl = document.createElement('div');
      titleEl.className = 'tas-compat-item-title';
      titleEl.textContent = issue.title || '';

      const detailEl = document.createElement('div');
      detailEl.className = 'tas-compat-item-detail';
      detailEl.textContent = issue.detail || '';

      const fbEl = document.createElement('div');
      fbEl.className = 'tas-compat-item-fallback';
      fbEl.textContent = (zh ? '处理方式：' : 'Fallback: ') + (issue.fallback || '');

      item.append(meta, titleEl, detailEl, fbEl);
      list.appendChild(item);
    }

    const actions = document.createElement('div');
    actions.className = 'tas-dialog-actions';
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'tas-dialog-confirm';
    okBtn.textContent = zh ? '我知道了' : 'Got it';
    okBtn.addEventListener('click', () => dialog.close());
    actions.appendChild(okBtn);

    dialog.append(head, summary, list, actions);
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => {
      this.dialogOpen = false;
      dialog.remove();
    }, { once: true });
    document.body.appendChild(dialog);
    this.dialogOpen = true;
    dialog.showModal();
  }

  async importFile(file) {
    if (!file) return;
    if (file.size > 32 * 1024 * 1024) throw new Error(this.words.fileLarge);
    this.stopRecording();
    try {
      const text = await file.text();
      await this.importProjectText(text, file.name?.replace(/\.json$/i, '') ?? '');
    } finally { this.$('tas-file').value = ''; this.refresh(); }
  }

  onKey(event) {
    if (event.key === 'Escape' && !event.repeat && this.active && this.seeking && this.cancelActiveSeek()) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (this._middleScroll && !event.repeat) this.finishMiddleTimelineScroll(event.key === 'Escape');
    if (!this.active || !this.session || this.dialogOpen || this.$('tas-library')?.open ||
        this.$('tas-new-dialog')?.open || this.$('tas-video-dialog')?.open || this.$('tas-export-dialog')?.open ||
        this.$('tas-assist-dialog')?.open ||
        globalThis.document?.querySelector?.('dialog[open]')) return;
    const target = event.target;
    let zone = this.focusZone(target) ?? this.lastZone ?? 'timeline';
    const globalSlider = target?.id === 'tas-global-range';
    const isInputTag = String(target?.tagName || '').toUpperCase() === 'INPUT' || !!target?.matches?.('input');
    const inputType = String(target?.type || '').toLowerCase();
    const isRangeSlider = globalSlider || target?.id === 'tas-round-range' || (isInputTag && inputType === 'range');
    const isDigitsOnlyField = target?.id === 'tas-frame' || target?.id === 'tas-seed';
    const isNonTextInput = isInputTag &&
      ['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'file'].includes(inputType);
    const isFreeTextInput = !!target?.isContentEditable ||
      !!target?.matches?.('textarea') ||
      (isInputTag && !isNonTextInput && !isDigitsOnlyField);
    const key = CODE_SHORTCUT[event.code] ?? event.key.toLowerCase();
    const consume = () => { event.preventDefault(); event.stopImmediatePropagation(); };
    if (key === 'escape' && target?.id === 'tas-seed') {
      consume();
      const isCustom = Boolean(this.hooks.isCustomMapActive?.(this.session.activeMapIndex ?? 0));
      target.value = isCustom ? '' : (mapSeed(this.session.config, this.session.activeMapIndex) ?? '');
      this.syncSeedApplyVisibility?.();
      this.focusEditor('timeline');
      return;
    }
    if (event.code === 'Insert' && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !isFreeTextInput && !isDigitsOnlyField) {
      consume();
      this.frameAction(() => this.insertBlankFrameAt());
      return;
    }
    if (event.isComposing && !this.hotkeys().ownsCode(event.code) && !NUMPAD_ALL_CODES.has(event.code)) return;
    // Every bindable shortcut goes through the keymap so a custom key behaves
    // exactly like the shipped one. Numpad spellings stay available as extra
    // aliases because they are a layout convenience, not a preference.
    const isNumpadCode = NUMPAD_ALL_CODES.has(event.code);
    const km = this.hotkeys();
    const action = km.resolve(event.code, key);
    // Unambiguous global playback (G / Numpad -) and frame stepping (< / > / Numpad / * .) work everywhere
    // outside free-text inputs — including over sliders, numeric fields, selects & dropdowns.
    const isGlobalPlayKey = action === 'playback' || (!action && event.code === 'NumpadSubtract');
    const isStepBack = action === 'step-back' || (!action && event.code === 'NumpadDivide') ||
      (!isNumpadCode && key === '，' && km.codesFor('step-back').includes('Comma'));
    const isNumpadSkip = !action && event.code === 'NumpadDecimal';
    const isStepFwd = action === 'step-forward' || (!action && event.code === 'NumpadMultiply') || isNumpadSkip ||
      (!isNumpadCode && key === '。' && km.codesFor('step-forward').includes('Period'));
    const isDigitTyping = isDigitsOnlyField && /^(Digit[0-9]|Numpad[0-9])$/.test(event.code || '');
    if (!event.ctrlKey && !event.metaKey && !event.altKey && !isFreeTextInput && !isDigitTyping && (isGlobalPlayKey || isStepBack || isStepFwd)) {
      consume();
      if (isDigitsOnlyField) {
        if (target?.id === 'tas-seed') target.value = mapSeed(this.session.config, this.session.activeMapIndex) ?? '';
        else if (target?.id === 'tas-frame') { delete target.dataset?.framePreview; target.value = String(this.session.frame ?? 0); }
        target.blur?.();
      }
      const openMenu = target?.closest?.('[role="listbox"]');
      const openTrigger = target?.closest?.('.controller-trigger');
      if ((openMenu && openMenu.getAttribute?.('aria-hidden') !== 'true') || openTrigger?.getAttribute?.('aria-expanded') === 'true') {
        try { closePickers?.(); } catch {}
      }
      if (isGlobalPlayKey) {
        if (!event.repeat) this.togglePlayback('global', { pauseAny: true });
        return;
      }
      if (this.busy && !this.frameQueue) return;
      // Both directions ignore OS repeat: one exact step on initial press,
      // then a shared clock until the same physical button/key is released.
      if (!event.repeat) {
        return this.startStepPress(isStepBack ? -1 : 1, zone, {
          key: event.code || (isStepBack ? 'back' : 'forward'),
          idleOnly: isNumpadSkip,
        });
      }
      return;
    }
    if (target?.isContentEditable || (!isRangeSlider && target?.matches?.('textarea, select, input'))) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && ['z', 'y'].includes(key)) {
      consume();
      const dir = key === 'y' || event.shiftKey ? 'redo' : 'undo';
      if (!this.busy || this._historyRunning) {
        if (event.repeat && (this._historyQueue?.length ?? 0) >= 1) return;
        return this.queueHistory(dir);
      }
      return;
    }
    const isMainDeleteOrBackspace = !isNumpadCode &&
      (event.code === 'Delete' || event.code === 'Backspace' ||
        (!isPhysicalCode(event.code) && (key === 'delete' || key === 'backspace')));
    if ((event.ctrlKey || event.metaKey) && !event.altKey && isMainDeleteOrBackspace && !this.seeking) {
      consume();
      if (!event.repeat && (!this.busy || this.frameQueue)) {
        if (zone !== 'timeline') this.focusEditor('timeline');
        return this.frameKeyAction(() => this.truncateFromCurrentFrame());
      }
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (key === ' ' && !isNumpadCode && this.hooks.fullscreen?.() && !this.recording && !this.recordingPending) {
      consume();
      if (!event.repeat && !this.busy) this.togglePlayback('global');
      return;
    }
    if (isRangeSlider && !isNumpadCode && !this.hooks.paused() && ['arrowleft', 'arrowright', 'arrowup', 'arrowdown',
      'home', 'end', 'pageup', 'pagedown'].includes(key)) {
      consume();
      return;
    }
    const menu = target?.closest?.('[role="listbox"]');
    const trigger = target?.closest?.('.controller-trigger');
    if ((menu && menu.getAttribute?.('aria-hidden') !== 'true') || trigger?.getAttribute?.('aria-expanded') === 'true') return;
    if (action === 'auto-advance' || (!isNumpadCode && key === '／' && km.codesFor('auto-advance').includes('Slash'))) {
      consume();
      if (!event.repeat) this.setAutoAdvance(this.autoAdvance === false);
      return;
    }
    if (key === ' ' && target?.closest?.('button, summary, a[href]')) return;
    if (action === 'fullscreen') {
      consume();
      if (!event.repeat) this.hooks.toggleFullscreen?.();
      return;
    }
    if (action === 'prev-map' || action === 'next-map') {
      consume();
      if (!event.repeat && !this.busy) return this.run(() => this.navigateMap(action === 'prev-map' ? -1 : 1));
      return;
    }
    if (action === 'record') {
      consume();
      if (event.repeat) return;
      if (this.recording || this.recordingPending) return this.stopRecording({ focusTimeline: true });
      // Live capture always runs in live mode; switching there first keeps the
      // segmented button and this shortcut from ever disagreeing.
      this.setCaptureMode('live', { focusTimeline: false });
      return this.run(() => this.startRecording());
    }
    if (action === 'seat' && !this.seeking) {
      consume();
      if (!event.repeat && !this.busy) {
        this.switchInputSeat(1 - this.inputSeat());
        this.refresh();
      }
      return;
    }
    const isNumpadEnter = event.code === 'NumpadEnter';
    const enterCustomBound = !isNumpadEnter && (Boolean(action) || Boolean(km.moveBitFor(event.code, key)));
    const isSafeMainEnter = !enterCustomBound && (event.code === 'Enter' || key === 'enter') && !isNumpadEnter &&
      !target?.closest?.('button, a[href], summary, input, select, textarea, [role="button"], [role="option"]');
    if ((key === 'tab' && !event.shiftKey) || isNumpadEnter || isSafeMainEnter) {
      consume();
      if (this.seeking || this.busy) return;
      if (event.shiftKey && (isNumpadEnter || isSafeMainEnter)) {
        if (!event.repeat) {
          if (this.hasCurrentSeatGhost()) {
            this._ghostHoldActive = true;
            return this.run(() => { this.applySeatGhost(this.inputSeat(), this.session.frame, { fromShortcut: true }); });
          }
          this._ghostHoldActive = false;
        } else if (this._ghostHoldActive) {
          // Holding Shift+Enter through a ghost trail stops cleanly when ghosts run out
          // instead of silently falling through to AI advice!
          const seat = this.inputSeat();
          if (this.isAiSeat(seat) || this.autoAdvance === false || !this.hasCurrentSeatGhost()) return;
          return this.run(() => { this.applySeatGhost(seat, this.session.frame, { fromShortcut: true }); });
        }
      } else {
        this._ghostHoldActive = false;
      }
      const holdFrame = !!event.shiftKey;
      if (event.repeat) {
        const seat = this.inputSeat();
        if (holdFrame || this.isAiSeat(seat) || this.autoAdvance === false || !this.session.intentAt?.(this.session.frame, seat)) return;
      }
      return this.run(() => { this.applyCurrentSeatIntent({ fromShortcut: true, holdFrame }); });
    }
    if (event.shiftKey && !this.seeking && this.hotkeys().matchesAction('assist-render', event.code, key)) {
      consume();
      if (event.repeat || this.busy) return;
      this.setAssistRender(!this.assist.render);
      return;
    }
    if (action === 'intent' && !this.seeking) {
      consume();
      if (event.repeat || this.busy) return;
      return this.run(() => { this.applyCurrentSeatIntent({ fromShortcut: true }); });
    }
    if (key === ' ' && zone === 'global') {
      consume();
      if (!event.repeat) this.togglePlayback('global');
      return;
    }
    if (isMainDeleteOrBackspace && !this.seeking) {
      consume();
      if (event.repeat || (this.busy && !this.frameQueue)) return;
      if (zone !== 'timeline') this.focusEditor('timeline');
      const holdFrame = this._isHoldFrameShift(event);
      return this.frameKeyAction(() => this.clearCurrentFrameSeat(this.inputSeat(), { holdFrame }));
    }
    if (Object.prototype.hasOwnProperty.call(NUMPAD_MOVE_MASK, event.code)) {
      consume();
      const seat = this.inputSeat();
      if (seat < 0 || event.repeat) return;
      const moveMask = NUMPAD_MOVE_MASK[event.code];
      const holdFrame = this._isHoldFrameShift(event);
      if (zone !== 'game' || target?.closest?.('button, summary, a[href]')) {
        zone = 'timeline';
        this.focusEditor('timeline');
      }
      if (zone === 'timeline') {
        if (this.busy && !this.frameQueue) return;
        if (!this.hooks.paused() || this.recording) this.stopRecording();
        return this.frameKeyAction(() => this.pressFrameMoveCombo(event.code, seat, moveMask, { holdFrame }));
      }
      const code = event.code;
      if (this.keyBindings.has(code)) return;
      if (this.isReadOnlyRecording()) {
        if (!event.repeat) void this.confirmConvertToTas(this.language === 'zh' ? '实时输入' : 'Live input');
        return;
      }
      this.mousePad = null;
      this.keyBindings.set(code, { seat, bit: moveMask });
      this.keys[seat] |= moveMask;
      this.taps[seat] |= moveMask;
      if (this.recording) this.playbackDirty = true;
      else this.refresh();
      return;
    }
    const bit = this.hotkeys().moveBitFor(event.code, key);
    if (!bit) return;
    consume();
    const seat = this.inputSeat();
    if (seat < 0 || event.repeat) return;
    const holdFrame = this._isHoldFrameShift(event);
    if ((bit !== 16 || event.code === 'NumpadAdd') && (zone !== 'game' || target?.closest?.('button, summary, a[href]'))) {
      zone = 'timeline';
      this.focusEditor('timeline');
    }
    if (zone === 'timeline') {
      if (this.busy && !this.frameQueue) return;
      if (!this.hooks.paused() || this.recording) this.stopRecording();
      return this.frameKeyAction(() => this.pressFrameKey(event.code || key, seat, bit, { holdFrame }));
    }
    const code = event.code || key;
    if (this.keyBindings.has(code)) return;
    if (this.isReadOnlyRecording()) {
      if (!event.repeat) void this.confirmConvertToTas(this.language === 'zh' ? '实时输入' : 'Live input');
      return;
    }
    this.mousePad = null;
    this.keyBindings.set(code, { seat, bit });
    this.keys[seat] |= bit;
    this.taps[seat] |= bit;
    if (this.recording) this.playbackDirty = true;
    else this.refresh();
  }

  onKeyUp(event) {
    const hold = this._stepHold;
    const stepKey = hold?.owner.key;
    if (stepKey && ((event.code && stepKey === event.code) || (!event.code &&
        (hold.direction < 0 ? [',', '<', '，'] : ['.', '>', '。']).includes(event.key)))) this.finishStepHold();
    const code = event.code || event.key.toLowerCase();
    const binding = this.keyBindings.get(code);
    if (!binding) {
      const isActionRelease = !!this.hotkeys().moveBitFor(event.code, event.key.toLowerCase()) ||
        Object.prototype.hasOwnProperty.call(NUMPAD_MOVE_MASK, event.code);
      if (isActionRelease && (this.frameChord || this.frameQueue)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const holdFrame = this._isHoldFrameShift(event);
        // Queue releases too: a seek may still be resolving before keydown runs.
        return this.frameKeyAction(() => this.releaseFrameKey(code, { holdFrame }));
      }
      return;
    }
    // Release even if focus moved into an input or the mode just paused.
    this.keyBindings.delete(code);
    this.keys = [0, 0];
    for (const { seat, bit } of this.keyBindings.values()) this.keys[seat] |= bit;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (this.recording) this.playbackDirty = true;
    else this.refresh();
  }

  refresh() {
    const session = this.session;
    if (!this.$('tas-play')) return;
    // Keep the committed controls and timeline on screen during replay. Native
    // inert blocks editing without flashing every button to its disabled style.
    const finishingSeek = !!this._seekInertActive && !this.seeking;
    if (this.seeking || finishingSeek) {
      const controls = this.$('tas-global')?.querySelector?.('.tas-global-controls') ?? null;
      const enteringSeek = this.seeking && !this._seekInertActive;
      if (enteringSeek) {
        let panelSurfaces = [this.panelRoot];
        if (this.panelRoot?.children) {
          const heading = this.panelRoot.querySelector?.('.tas-heading');
          const mapControls = heading?.querySelector?.('.tas-map-controls');
          const mapPicker = this.$('tas-map-picker');
          const keepMapStripLive = !!(this._activeSeekController && heading && mapControls && mapPicker);
          const drawer = this.roundSeekTarget != null ? this.$('tas-transport-drawer') : null;
          const transport = drawer?.querySelector?.('.tas-transport');
          const scrubber = transport?.querySelector?.('.tas-round-scrubber');
          const keepScrubberLive = !!(drawer && transport && scrubber);
          if (keepMapStripLive || keepScrubberLive) {
            panelSurfaces = [];
            for (const child of this.panelRoot.children) {
              if (keepMapStripLive && child === heading) {
                for (const hChild of heading.children) {
                  if (hChild === mapControls) {
                    for (const mcChild of mapControls.children) {
                      if (mcChild !== mapPicker) panelSurfaces.push(mcChild);
                    }
                  } else {
                    panelSurfaces.push(hChild);
                  }
                }
              } else if (keepScrubberLive && child === drawer) {
                for (const tChild of transport.children) {
                  if (tChild !== scrubber) panelSurfaces.push(tChild);
                }
                for (const sChild of scrubber.children) {
                  if (sChild.id !== 'tas-round-track') panelSurfaces.push(sChild);
                }
              } else {
                panelSurfaces.push(child);
              }
            }
          }
        }
        if (this.globalSeekTarget != null && controls) {
          this.seekControls = [...controls.children].filter(child => child.id !== 'tas-global-track');
        }
        // Keep top utility bar (version, Model Library, shortcuts, language, theme)
        // and project-manager pill clickable during seeks so the user is never trapped!
        const keepToolsLive = !!this._activeSeekController;
        this.seekSurfaces = [
          this.configRoot,
          ...(keepToolsLive ? [] : [this.toolsRoot]),
          ...panelSurfaces,
          ...(this.seekControls ?? (controls ? [controls] : [])),
        ].filter(Boolean);
      }
      const surfaces = this.seekSurfaces ?? [this.configRoot, this.panelRoot,
        ...(this.seekControls ?? (controls ? [controls] : []))].filter(Boolean);
      if (enteringSeek) {
        const focused = document.activeElement;
        this.seekFocus = surfaces.some(surface => surface.contains(focused)) ? focused : null;
      }
      // Arming a live capture also briefly blocks input. Freeze the surfaces the
      // same way a seek does instead of repainting every control as disabled:
      // that repaint greyed the whole editor for a frame, which read as a flash.
      const freezing = !!(this.seeking || (this.recordingPending && this.busy));
      for (const surface of surfaces) surface.inert = freezing;
      this._seekInertActive = freezing;
      if (freezing) return;
      if (this.seekFocus?.isConnected && document.activeElement === document.body)
        this.seekFocus.focus({ preventScroll: true });
      this.seekFocus = null;
      this.seekControls = null;
      this.seekSurfaces = null;
    }
    const w = this.words;
    const readOnly = this.isReadOnlyRecording();
    if (this.panelRoot?.dataset) this.panelRoot.dataset.readonly = readOnly ? '1' : '0';
    if (this.configRoot?.dataset) this.configRoot.dataset.readonly = readOnly ? '1' : '0';
    const roBanner = this.$('tas-readonly-banner');
    if (roBanner) roBanner.hidden = !readOnly;
    const convertBtn = this.$('tas-convert-to-tas');
    if (convertBtn) convertBtn.disabled = this.busy || !session;
    this.playbackDirty = false;
    this.renderedMap = session?.maps?.[session.activeMapIndex];
    this.refreshProjectPill?.();
    this.refreshMaps();
    this.$('tas-play').textContent = this.hooks.paused() || this.playScope === 'global' || this.recording ? w.play : w.pauseRound;
    for (const root of [this.panelRoot, this.configRoot, this.toolsRoot]) {
      root.querySelectorAll('button:not([data-frame]):not(.tas-assist-badge), input, select').forEach(element => {
        if (element.id === 'tas-library-toggle' && (this._activeSeekController || this.hooks?.canSwitchProjectDuringLoad?.())) {
          element.disabled = false;
          return;
        }
        element.disabled = this.busy || !session;
      });
    }
    if (session && this.hooks.isCustomMapActive?.(session.activeMapIndex ?? 0)) {
      const cb = this.$('tas-copy-seed');
      if (cb) cb.disabled = true;
      this.syncSeedApplyVisibility?.();
    }
    this.$('tas-new').disabled = this.busy;
    const replayExport = this.$('tas-export-ranked');
    replayExport.hidden = !session?.config?.ranked || !this.hooks.exportRanked;
    replayExport.disabled = this.busy || !session?.totalFrames || !rankedExportAllowed(session.config) || !!session.hasGeneratorChanges;
    const replayBlocked = session?.config?.ranked && (!rankedExportAllowed(session.config) || session.hasGeneratorChanges);
    replayExport.removeAttribute?.('title');
    if (replayBlocked) {
      replayExport.dataset.tipHead = this.language === 'zh' ? '当前不可导出原版录像' : 'Original replay unavailable';
      replayExport.dataset.tipBody = this.language === 'zh' ? '原版录像需要保持原来的对手、玩家位置和地图序列' : 'Original replay requires the original opponent, player seat and map sequence';
    } else {
      delete replayExport.dataset.tipHead;
      delete replayExport.dataset.tipBody;
    }
    const videoStart = this.$('tas-video-start');
    const videoAvailable = this.videoExportAvailable();
    const hasVideoFrames = !!session?.totalFrames;
    videoStart.disabled = this.busy || !videoAvailable || !hasVideoFrames;
    this.$('tas-video-resolution').disabled = videoStart.disabled;
    this.$('tas-video-fps').disabled = videoStart.disabled;
    const videoAudio = this.$('tas-video-audio');
    const audioAvailable = this.videoAudioAvailable();
    videoAudio.disabled = videoStart.disabled || !audioAvailable;
    if (!audioAvailable) videoAudio.checked = false;
    if (this.$('tas-video-dialog')?.open) {
      this.syncExportDialogSummary('video');
    } else {
      this.$('tas-video-note').textContent = videoAvailable
        ? (hasVideoFrames ? (audioAvailable ? w.videoInfo : w.videoAudioUnavailable) : w.videoEmpty)
        : w.videoUnavailable;
    }
    if (this.$('tas-export-dialog')?.open) this.syncExportDialogSummary('project');
    this.$('tas-video-job').hidden = !this.videoExportController;
    this.$('tas-video-cancel').disabled = !this.videoExportController || this.videoExportController.signal.aborted;
    this.$('tas-help').disabled = this.busy || !session;
    this.refreshAssistStatus();
    this.$('tas-undo').disabled = readOnly || (this.busy && !this._historyRunning) || !session?.canUndo || this.recording;
    this.$('tas-redo').disabled = readOnly || (this.busy && !this._historyRunning) || !session?.canRedo || this.recording;
    const recordButton = this.$('tas-record');
    recordButton.disabled = this.busy || !session;
    const zh = this.language === 'zh';
    // A pending capture is already "on" for the user: the preparation only
    // awaits disk I/O or a replay, so the button must not look idle meanwhile.
    const recordActive = this.recording || this.recordingPending;
    const recordText = this.recording ? (zh ? '停止' : 'Stop') : (zh ? '录制' : 'Record');
    if (recordButton.textContent !== recordText) recordButton.textContent = recordText;
    recordButton.setAttribute('aria-label', recordActive ? w.stopRecord : w.recording);
    recordButton.setAttribute('aria-pressed', String(recordActive));
    recordButton.setAttribute('aria-busy', String(!!this.recordingPending && !this.recording));
    const liveMode = this.captureMode === 'live';
    const modeSlots = this.$('tas-record-mode-slots');
    if (modeSlots) modeSlots.dataset.captureMode = liveMode ? 'live' : 'frame';
    const frameOpts = this.$('tas-frame-options');
    const liveOpts = this.$('tas-live-options');
    if (frameOpts) {
      frameOpts.dataset.active = liveMode ? '0' : '1';
      frameOpts.setAttribute('aria-hidden', String(liveMode));
      frameOpts.inert = liveMode;
    }
    if (liveOpts) {
      liveOpts.dataset.active = liveMode ? '1' : '0';
      liveOpts.setAttribute('aria-hidden', String(!liveMode));
      liveOpts.inert = !liveMode;
    }
    for (const button of this.panelRoot.querySelectorAll('[data-capture-mode]')) {
      button.setAttribute('aria-pressed', String(button.dataset.captureMode === this.captureMode));
    }
    for (const button of this.panelRoot.querySelectorAll('[data-live-write]')) {
      button.disabled ||= this.recording || this.recordingPending;
      button.setAttribute('aria-pressed', String(button.dataset.liveWrite === this.recordMode));
    }
    for (const button of this.panelRoot.querySelectorAll('[data-frame-write]')) {
      button.setAttribute('aria-pressed', String((button.dataset.frameWrite === 'overwrite') === !!this.frameOverwrite));
    }
    const autoAdvance = this.autoAdvance !== false;
    this.$('tas-auto-advance').setAttribute('aria-pressed', String(autoAdvance));
    const autoState = this.$('tas-auto-state');
    const autoText = zh ? (autoAdvance ? '开' : '关') : (autoAdvance ? 'On' : 'Off');
    if (autoState.textContent !== autoText) autoState.textContent = autoText;
    const autoSettleBtn = this.$('tas-auto-settle');
    if (autoSettleBtn) {
      const autoSettle = !!this.autoSettle;
      autoSettleBtn.setAttribute('aria-pressed', String(autoSettle));
      const settleState = this.$('tas-auto-settle-state');
      const settleText = zh ? (autoSettle ? '开' : '关') : (autoSettle ? 'On' : 'Off');
      if (settleState && settleState.textContent !== settleText) settleState.textContent = settleText;
    }
    this.syncCenterToggleButton();
    if (!this.timelineFold) this.syncHeaderHistoryPosition();

    this.refreshFrameView(false, finishingSeek);
    syncPickers(this.configRoot);
    syncPickers(this.toolsRoot);
    syncPickers(this.panelRoot);
    this.syncDeckIndicators();
    this.status(this.message, this.error);
    this.refreshDraftStatus();
  }

  effectiveIntentSourceId(seat) {
    const configured = this.session?.intentSources?.[seat] ?? this.assist?.sources?.[seat] ?? DEFAULT_ASSIST_SOURCE;
    if (configured === 'off') return 'off';
    const actor = this.session ? this.currentControllers()[seat] : (seat === 0 ? 'manual' : 'hybrid');
    return configured === 'follow' ? (actor === 'manual' ? 'hybrid' : actor) : configured;
  }

  effectiveIntentSourceName(seat) {
    const resolved = this.effectiveIntentSourceId(seat);
    if (resolved === 'off') return this.language === 'zh' ? '已关闭' : 'Off';
    return CONTROLLER_NAMES[resolved] ?? resolved;
  }

  refreshAssistStatus() {
    const assistOpen = this.$('tas-assist-open');
    if (!assistOpen) return;
    const zh = this.language === 'zh';
    const working = !!(this.assist.enabled && this.session?.hasIntentWork?.(false));
    const state = !this.assist.render ? 'hidden'
      : this.assist.enabled ? (working ? 'working' : 'active')
      : 'frozen';
    if (assistOpen.dataset) {
      assistOpen.dataset.live = String(this.assist.enabled);
      assistOpen.dataset.state = state;
    }
    const enabledBox = this.$('tas-assist-enabled');
    if (enabledBox) enabledBox.checked = this.assist.enabled;
    const renderBox = this.$('tas-assist-render');
    if (renderBox) renderBox.checked = this.assist.render;
    const scoreBox = this.$('tas-assist-score');
    if (scoreBox) scoreBox.checked = this.assist.surfaces?.score !== false;
    const recalc = this.$('tas-assist-recalc');
    if (recalc) recalc.disabled = this.busy || !this.session;
    const mode = this.assist.mode === 'rollout' ? 'rollout' : 'frame';
    for (const button of this.panelRoot?.querySelectorAll?.('[data-assist-mode]') ?? []) {
      button.setAttribute('aria-pressed', String(button.dataset.assistMode === mode));
    }
    const rolloutRow = this.$('tas-rollout-row');
    if (rolloutRow) {
      rolloutRow.dataset.collapsed = mode === 'rollout' ? '0' : '1';
      rolloutRow.inert = mode !== 'rollout';
    }
    const anchor = this.assist.rolloutAnchor === 'cursor' ? 'cursor' : 'first_diff';
    for (const button of this.panelRoot?.querySelectorAll?.('[data-rollout-anchor]') ?? []) {
      button.setAttribute('aria-pressed', String(button.dataset.rolloutAnchor === anchor));
    }
    const reanchorBtn = this.$('tas-rollout-reanchor');
    if (reanchorBtn) {
      reanchorBtn.disabled = this.busy || !this.session;
      reanchorBtn.hidden = anchor !== 'cursor';
    }
    for (const button of this.panelRoot?.querySelectorAll?.('[data-assist-scope]') ?? []) {
      button.setAttribute('aria-pressed', String(button.dataset.assistScope === this.assist.scope));
    }
    for (const input of this.panelRoot?.querySelectorAll?.('[data-assist-surface]') ?? []) {
      input.checked = !!this.assist.surfaces?.[input.dataset.assistSurface];
    }
    const progress = this.$('tas-assist-progress');
    if (progress) {
      const stats = this.session?.intentStats?.();
      if (!stats || !stats.activeSeats) {
        progress.textContent = zh ? '已关闭' : 'Off';
        progress.dataset.working = 'false';
      } else if (!this.assist.enabled) {
        progress.textContent = zh ? `已暂停 · ${stats.computed}/${stats.total} 帧` : `Paused · ${stats.computed}/${stats.total}`;
        progress.dataset.working = 'false';
      } else if (mode === 'rollout' && stats.rolloutCount > 0) {
        progress.textContent = zh
          ? `连续推演 · 帧${stats.rolloutAnchor ?? 0}起 (${stats.rolloutCount}帧)`
          : `Rollout · F${stats.rolloutAnchor ?? 0}+ (${stats.rolloutCount})`;
        progress.dataset.working = String(!!working);
      } else {
        const label = zh ? `${stats.computed} / ${stats.total} 帧` : `${stats.computed} / ${stats.total} frames`;
        const pending = stats.computed < stats.total;
        if (progress.textContent !== label) progress.textContent = label;
        progress.dataset.working = String(pending);
        progress.title = pending ? (zh ? '计算中' : 'Computing') : (zh ? '就绪' : 'Ready');
      }
    }
    for (const seat of [0, 1]) {
      const el = this.$(`tas-assist-effective-${seat}`);
      if (!el) continue;
      const configured = this.assistSourceChoice(seat);
      const select = this.$(`tas-assist-source-${seat}`);
      if (this.syncAssistSourceSelect(select, configured)) {
        const picker = select.closest?.('[data-theme-picker]')?.parentElement;
        if (picker) syncPickers(picker);
      }
      const resolved = this.effectiveIntentSourceId(seat);
      const name = this.effectiveIntentSourceName(seat);
      const cap = resolved === 'off' ? ''
        : hasEvalHeadController(resolved) ? (zh ? ' · 权重评分+胜率' : ' · Weights + Win%')
        : isScorableSource(resolved) ? (zh ? ' · 权重评分' : ' · Weight scoring')
        : (zh ? ' · 仅推荐按键' : ' · Keys only');
      const active = this.session?.intentSources?.[seat] ?? configured;
      const pending = !!this.assistSourceRequests?.[seat];
      if (active !== configured) {
        const desiredName = CONTROLLER_NAMES[configured] ?? configured;
        el.textContent = zh
          ? '已记住 ' + desiredName + '（' + (pending ? '加载中' : '不可用') + '），当前：' + name + cap
          : 'Saved ' + desiredName + ' (' + (pending ? 'loading' : 'unavailable') + '); using ' + name + cap;
      } else {
        el.textContent = configured === 'follow'
          ? (zh ? `当前跟随：${name}${cap}` : `Active: ${name}${cap}`)
          : configured === 'off'
            ? (zh ? '本方不显示' : 'Disabled')
            : (zh ? `固定来源：${name}${cap}` : `Fixed: ${name}${cap}`);
      }
    }
    const deckEvalSelect = this.$('tas-deck-eval-source');
    if (deckEvalSelect) {
      const activeSeat = this.inputSeat() === 1 ? 1 : 0;
      const desired = this.assistSourceChoice(activeSeat);
      this.syncAssistSourceSelect(deckEvalSelect, desired);
      const followOpt = deckEvalSelect.querySelector?.('option[value="follow"]');
      const resolvedFollow = this.session
        ? ((this.currentControllers()[activeSeat] === 'manual' ? 'hybrid' : this.currentControllers()[activeSeat]))
        : 'hybrid';
      const followName = CONTROLLER_NAMES[resolvedFollow] ?? resolvedFollow;
      const followLabel = zh ? `跟随 (${followName})` : `Follow (${followName})`;
      if (followOpt && followOpt.textContent !== followLabel) {
        followOpt.textContent = followLabel;
        const menuOpt = deckEvalSelect.closest?.('[data-theme-picker]')?.querySelector?.('[data-value="follow"]');
        if (menuOpt) menuOpt.textContent = followLabel;
      }
      if (this.panelRoot?.querySelectorAll) syncPickers(deckEvalSelect.closest?.('[data-theme-picker]')?.parentElement ?? this.panelRoot);
      const trigger = deckEvalSelect.closest?.('[data-theme-picker]')?.querySelector?.('.controller-trigger');
      const selectedLabel = deckEvalSelect.selectedOptions?.[0]?.textContent;
      if (trigger && selectedLabel) trigger.title = selectedLabel;
    }
    this.refreshAutoLoadSection();
  }

  refreshAutoLoadSection() {
    const chipsHost = this.$?.('tas-autoload-chips');
    const summaryEl = this.$?.('tas-autoload-summary');
    const resetBtn = this.$?.('tas-autoload-reset');
    if (!chipsHost && !summaryEl) return;
    const zh = this.language === 'zh';
    const selected = this.hooks.getAutoLoadModels?.() ?? [...DEFAULT_AUTO_LOAD_MODELS];
    const selectedSet = new Set(selected);
    const loadable = AI_CONTROLLERS.filter((spec) => spec.kind !== 'engine');
    const count = loadable.filter((spec) => selectedSet.has(spec.id)).length;
    const isDefault = this.hooks.isDefaultAutoLoadSet?.() ?? (
      count === DEFAULT_AUTO_LOAD_MODELS.length && DEFAULT_AUTO_LOAD_MODELS.every((id) => selectedSet.has(id))
    );
    if (summaryEl) {
      summaryEl.textContent = zh
        ? `已选 ${count} 个${isDefault ? '（源仓库默认）' : ''}`
        : `${count} selected${isDefault ? ' (Upstream default)' : ''}`;
    }
    if (resetBtn) resetBtn.disabled = isDefault;
    if (!chipsHost || !chipsHost.ownerDocument) return;
    const sig = `${zh ? 'zh' : 'en'}|${loadable.map((spec) => `${spec.id}:${selectedSet.has(spec.id) ? 1 : 0}:${this.hooks.isModelLoaded?.(spec) ? 1 : 0}`).join(',')}`;
    if (chipsHost.dataset.autoloadSig === sig) return;
    chipsHost.dataset.autoloadSig = sig;
    const doc = chipsHost.ownerDocument;
    chipsHost.replaceChildren(...loadable.map((spec) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      const active = selectedSet.has(spec.id);
      const loaded = !!this.hooks.isModelLoaded?.(spec);
      btn.className = `tas-autoload-chip${loaded ? ' is-loaded' : ''}`;
      btn.dataset.tasAutoloadId = spec.id;
      btn.setAttribute('aria-pressed', String(active));
      const dot = doc.createElement('i');
      dot.className = 'tas-autoload-dot';
      dot.setAttribute('aria-hidden', 'true');
      const label = doc.createElement('span');
      label.textContent = spec.name;
      btn.append(dot, label);
      return btn;
    }));
  }

  assistSourceChoice(seat) {
    return this.assist.sources[seat] ?? DEFAULT_ASSIST_SOURCE;
  }

  syncAssistSourceSelect(select, desired) {
    if (!select) return false;
    const missing = select.querySelector?.('[data-assist-unavailable]');
    if (missing && missing.value !== desired) missing.remove();
    if (select.value === desired) return false;
    if (select.ownerDocument && !Array.from(select.options ?? []).some(option => option.value === desired)) {
      const option = select.ownerDocument.createElement('option');
      option.dataset.assistUnavailable = '1';
      option.value = desired;
      option.disabled = true;
      option.textContent = desired + (this.language === 'zh' ? '（不可用）' : ' (unavailable)');
      select.append(option);
    }
    select.value = desired;
    return true;
  }

  showAssistModelError(message) {
    this.assistModelError = message;
    const sequence = this._modelNoticeSequence = (this._modelNoticeSequence ?? 0) + 1;
    const notice = this.$('tas-model-error');
    if (!notice) return;
    if (!message) {
      if (notice.dataset.open !== '1') return;
      delete notice.dataset.open;
      notice.inert = true;
      notice.setAttribute('aria-hidden', 'true');
      // Flush the closing transition before a cached model failure can reopen the notice.
      const closing = Promise.allSettled(notice.getAnimations().map(animation => animation.finished));
      this._modelNoticeClosing = closing;
      closing.then(() => {
        if (this._modelNoticeClosing === closing) this._modelNoticeClosing = null;
      });
      return;
    }
    const reveal = () => {
      if (this._modelNoticeSequence !== sequence || !notice.isConnected) return;
      this.$('tas-model-error-text').textContent = message;
      notice.dataset.open = '1';
      notice.inert = false;
      notice.setAttribute('aria-hidden', 'false');
    };
    if (this._modelNoticeClosing) this._modelNoticeClosing.then(reveal);
    else reveal();
  }

  async setAssistSource(seat, value, { restoring = false } = {}) {
    value = assistSourceId(value);
    if ((seat !== 0 && seat !== 1) || !value) return false;
    if (!restoring) {
      // Record the explicit choice before loading weights; source preference
      // and whichever model can actually run are different state.
      this.assist.sources[seat] = value;
      saveAssistPrefs(this.assist);
      this.hooks.persistAssistSource?.(seat, value);
    }
    this.assistSourceRequests ??= [];
    const request = { session: this.session };
    this.assistSourceRequests[seat] = request;
    const current = () => this.assistSourceRequests[seat] === request && this.session === request.session;
    const selection = this._modelSelection = (this._modelSelection ?? 0) + 1;
    if (!restoring) this.showAssistModelError('');
    try {
      if (value !== 'follow' && value !== 'off' && !this.hooks.canOffloadAssistController?.(value)) {
        // Assist sources load in the background: the overlay would cover the
        // timeline the user is still editing.
        await this.hooks.ensureControllers?.([value], { showLoader: false, onProgress: info => { if (!restoring) this.noteModelProgress(info); } });
      }
      if (!current()) return false;
      this.session?.setIntentSource?.(seat, value);
      if (!restoring && this._modelSelection === selection) {
        this.status('');
        this.showAssistModelError('');
      }
      return true;
    } catch (error) {
      if (current()) this.session?.setIntentSource?.(seat, DEFAULT_ASSIST_SOURCE);
      if (!restoring && current() && this._modelSelection === selection) {
        const name = CONTROLLER_NAMES[value] ?? value;
        const detail = error?.message ?? String(error);
        this.showAssistModelError(this.language === 'zh'
          ? `无法加载 ${name} · ${detail}`
          : `Could not load ${name} · ${detail}`);
      }
      return false;
    } finally {
      if (current()) {
        delete this.assistSourceRequests[seat];
        this.afterAssistChange();
      }
    }
  }

  setAssistEnabled(value) {
    this.assist.enabled = value;
    saveAssistPrefs(this.assist);
    this.session?.setIntentEnabled(value);
    this.afterAssistChange();
  }

  setAssistRender(value) {
    this.assist.render = value;
    saveAssistPrefs(this.assist);
    this.afterAssistChange();
  }

  setAssistScope(value) {
    this.assist.scope = value;
    saveAssistPrefs(this.assist);
    this.afterAssistChange();
  }

  setAssistSurface(key, value) {
    this.assist.surfaces[key] = value;
    saveAssistPrefs(this.assist);
    this.afterAssistChange();
  }

  setAssistMode(mode) {
    const normalized = mode === 'rollout' ? 'rollout' : 'frame';
    if (this.assist.mode === normalized) return;
    this.assist.mode = normalized;
    saveAssistPrefs(this.assist);
    this.session?.setIntentMode?.(normalized, this.assist.rolloutAnchor ?? 'first_diff');
    if (normalized === 'rollout' && this.assist.rolloutAnchor === 'cursor') {
      this.session?.setRolloutAnchorFrame?.(this.session.frame);
    }
    this.afterAssistChange();
  }

  setRolloutAnchor(anchor) {
    const normalized = anchor === 'cursor' ? 'cursor' : 'first_diff';
    if (this.assist.rolloutAnchor === normalized) return;
    this.assist.rolloutAnchor = normalized;
    saveAssistPrefs(this.assist);
    this.session?.setIntentMode?.(this.assist.mode ?? 'frame', normalized);
    if (normalized === 'cursor' && this.session) {
      this.session.setRolloutAnchorFrame?.(this.session.frame);
    }
    this.afterAssistChange();
  }

  reanchorRollout() {
    if (!this.session) return;
    this.assist.mode = 'rollout';
    this.assist.rolloutAnchor = 'cursor';
    saveAssistPrefs(this.assist);
    this.session.setIntentMode?.('rollout', 'cursor');
    this.session.setRolloutAnchorFrame?.(this.session.frame);
    this.afterAssistChange();
  }

  afterAssistChange() {
    const wasRendered = this._assistRendered;
    const surface = this.panelRoot?.querySelector?.('.tas-deck-surface') ?? null;
    const beforeHeight = surface?.getBoundingClientRect?.().height ?? null;
    this._assistRendered = !!this.assist?.render;
    this.refresh();
    // Switching the readout off clears a dozen nodes and shrinks the card in the
    // same frame, which used to snap the whole timeline upward. Animate the
    // card's own height across that change and fade the readout with it, so the
    // edges move and the text dissolves instead of cutting.
    const flipping = wasRendered !== undefined && wasRendered !== this._assistRendered;
    if (flipping) this.animateAssistReadout(beforeHeight, surface);
    this.hooks.renderDirty?.();
    this.hooks.intentWake?.();
  }

  /** Cross-fade the evaluation readout and glide the deck's height. */
  animateAssistReadout(beforeHeight = null, surface = null) {
    const deck = this.$?.('tas-tactical-deck');
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    if (!this.active) return;
    const ease = 'cubic-bezier(.22, 1, .36, 1)';
    if (deck?.animate) deck.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 200, easing: 'ease-out' });
    const host = surface ?? this.panelRoot?.querySelector?.('.tas-deck-surface') ?? null;
    if (!host?.animate || beforeHeight == null) return;
    const afterHeight = host.getBoundingClientRect?.().height ?? null;
    if (afterHeight == null || Math.abs(beforeHeight - afterHeight) < 1) return;
    const anim = host.animate(
      [{ height: `${beforeHeight}px`, overflow: 'hidden' }, { height: `${afterHeight}px`, overflow: 'hidden' }],
      { duration: 220, easing: ease },
    );
    const clear = () => { host.style?.removeProperty?.('overflow'); };
    anim?.finished?.then(clear, clear);
  }

  /** Reveal the summary bar with a smooth CSS grid-row + opacity glide instead of snapping into place. */
  showReviewBar(bar) {
    if (!bar) return;
    let collapse = null;
    try { collapse = this.$?.('tas-review-collapse') ?? null; } catch {}
    const wasHiding = !!this._reviewBarHiding;
    const wasHidden = !!bar.hidden;
    const wasCollapsed = collapse?.dataset?.collapsed === '1';
    this._reviewBarHiding = false;
    this._reviewBarAnimGen = (this._reviewBarAnimGen ?? 0) + 1;
    if (this._reviewBarTimer) { clearTimeout(this._reviewBarTimer); this._reviewBarTimer = 0; }
    if (this._reviewBarAnim) { try { this._reviewBarAnim.cancel(); } catch {} this._reviewBarAnim = null; }
    if (this._reviewSummaryAnim) { try { this._reviewSummaryAnim.cancel(); } catch {} this._reviewSummaryAnim = null; }
    bar.hidden = false;
    bar.style?.removeProperty?.('opacity');
    if (!wasHidden && !wasHiding && !wasCollapsed) return;
    const reduce = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (collapse?.dataset) {
      if (reduce || this._startupViewportRestore || !this.active) {
        collapse.dataset.collapsed = '0';
        return;
      }
      if (wasHidden) {
        collapse.dataset.collapsed = '1';
        void collapse.offsetHeight;
      }
      collapse.dataset.collapsed = '0';
      return;
    }
    if (reduce || typeof bar.animate !== 'function') return;
    const anim = bar.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
    this._reviewBarAnim = anim;
  }

  /** Smoothly dissolve the review text and glide the collapse track to zero before
   *  dropping the bar from layout, so neither text nor the card bottom edge ever snaps. */
  hideReviewBar(bar) {
    let collapse = null;
    try { collapse = this.$?.('tas-review-collapse') ?? null; } catch {}
    if (!bar || bar.hidden) {
      if (collapse?.dataset) collapse.dataset.collapsed = '1';
      return;
    }
    const reduce = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduce || typeof bar.animate !== 'function') {
      if (collapse?.dataset) collapse.dataset.collapsed = '1';
      bar.hidden = true;
      return;
    }
    if (this._reviewBarHiding) return;
    this._reviewBarHiding = true;
    this._reviewBarAnimGen = (this._reviewBarAnimGen ?? 0) + 1;
    const gen = this._reviewBarAnimGen;
    if (this._reviewBarTimer) { clearTimeout(this._reviewBarTimer); this._reviewBarTimer = 0; }
    if (this._reviewBarAnim) { try { this._reviewBarAnim.cancel(); } catch {} this._reviewBarAnim = null; }
    if (this._reviewSummaryAnim) { try { this._reviewSummaryAnim.cancel(); } catch {} this._reviewSummaryAnim = null; }
    if (collapse?.dataset) collapse.dataset.collapsed = '1';
    const anim = bar.animate(
      [{ opacity: 1 }, { opacity: 0 }],
      { duration: 240, easing: 'ease-out', fill: 'forwards' },
    );
    this._reviewBarAnim = anim;
    const finish = () => {
      if (this._reviewBarAnimGen !== gen) return;
      if (this._reviewBarTimer) { clearTimeout(this._reviewBarTimer); this._reviewBarTimer = 0; }
      this._reviewBarHiding = false;
      const keepVisible = !!(this.assist?.render && this.assist?.surfaces?.score !== false);
      if (!keepVisible) {
        bar.hidden = true;
        if (collapse?.dataset) collapse.dataset.collapsed = '1';
      }
      if (this._reviewBarAnim === anim) {
        try { anim.cancel(); } catch {}
        this._reviewBarAnim = null;
      }
      bar.style?.removeProperty?.('opacity');
    };
    anim?.finished?.then(finish, finish);
    if (collapse && collapse.nodeType === 1) {
      this._reviewBarTimer = setTimeout(finish, 280);
    }
  }

  refreshAssist(playback = !this.hooks?.paused?.()) {
    this.refreshAssistStatus();
    if (!this.assist.render) {
      this.refreshReviewBar?.(playback);
      return;
    }
    if (this.assist.surfaces.pad) this.refreshKeypad(playback);
    if (this.assist.surfaces.timeline && !playback) this.refreshRows();
    if (this.assist.surfaces.score !== false) this.refreshReviewBar?.(playback);
    if (this.assist.surfaces.canvas) this.hooks.renderDirty?.();
  }

  frameScore(frame, seat, actual, pending = false) {
    if (!this.assist?.render || this.assist.surfaces?.score === false || pending || actual === null || !this.session) return null;
    const entry = this.session.intentAt?.(frame, seat);
    if (!entry?.logits) return null;
    const nextEntry = this.session.intentAt?.(frame + 1, seat) ?? null;
    this._fullFrameScoreCache ??= new WeakMap();
    const cached = this._fullFrameScoreCache.get(entry);
    if (cached && cached.actual === actual && cached.next === nextEntry) return cached.score;
    const score = scoreAction(entry, actual, nextEntry);
    this._fullFrameScoreCache.set(entry, { actual, next: nextEntry, score });
    return score;
  }

  scoreSummaryEntry(entry, actual, nextEntry) {
    this._frameScoreCache ??= new WeakMap();
    const cached = this._frameScoreCache.get(entry);
    if (cached?.actual === actual && cached.next === nextEntry) return cached.score;
    const result = scoreAction(entry, actual, nextEntry);
    // Aggregates use only the two component totals. Do not retain full action matrices for a long tape.
    const score = result && { ...result,
      move: result.move ? { score: result.move.score } : null,
      fire: result.fire ? { score: result.fire.score } : null,
    };
    this._frameScoreCache.set(entry, { actual, next: nextEntry, score });
    return score;
  }

  scoreSummaryForSeat(seat) {
    const session = this.session;
    if (!session || !this.assist?.render || this.assist.surfaces?.score === false) return null;
    const map = session.maps?.[session.activeMapIndex];
    if (!map) return null;
    const limit = Math.min(map.actions?.length ?? 0, map.markers?.settlement ?? Infinity);
    const version = session.intentVersion;
    if (version !== undefined) {
      this._scoreSummaryCacheBySeat ??= [null, null];
      const cacheKey = `${map.id}/${seat}/${version}/${limit}`;
      const hit = this._scoreSummaryCacheBySeat[seat];
      if (hit?.key === cacheKey && hit.map === map) {
        return hit.summary;
      }
    }
    const items = [];
    for (let f = 0; f < limit; f++) {
      const entry = session.intentAt?.(f, seat);
      if (!entry?.logits) continue;
      const raw = (session.inputs[f] ?? [0, 0])[seat];
      const actual = this.resolvedMask(raw, seat, f, false);
      if (actual === null) continue;
      const nextEntry = f + 1 < limit ? (session.intentAt?.(f + 1, seat) ?? null) : null;
      const result = this.scoreSummaryEntry(entry, actual, nextEntry);
      if (result) items.push({ frame: f, result });
    }
    const summary = items.length ? summarizeScores(items) : null;
    if (version !== undefined) {
      this._scoreSummaryCacheBySeat ??= [null, null];
      this._scoreSummaryCacheBySeat[seat] = { key: `${map.id}/${seat}/${version}/${limit}`, map, summary };
    }
    return summary;
  }

  refreshReviewBar(playback = false) {
    const bar = this.$?.('tas-review-bar');
    const summaryHost = this.$?.('tas-review-summary');
    const win = this.$?.('tas-review-win');
    if (!bar || !summaryHost || !win) return;
    const session = this.session;
    const preferred = this.inputSeat() === 1 ? 1 : 0;
    if (!session || !this.assist?.render || this.assist.surfaces?.score === false) {
      this.hideReviewBar(bar);
      this.refreshReviewWin(win, preferred, null, null, null);
      this.lastReviewSummary = null;
      return;
    }
    const curFrame = session.frame;
    const curInput = this.frameInput(curFrame);
    const curPending = curFrame === session.length && session.activeMapIndex === session.maps.length - 1 &&
      session.markers?.settlement == null && !session.roundEnded;
    const readWinForSeat = (targetSeat, allowPreview) => {
      const entry = session.intentAt?.(curFrame, targetSeat);
      const prob = winProbability(entry?.eval);
      const nextEntry = curPending ? null : (session.intentAt?.(curFrame + 1, targetSeat) ?? null);
      const nextProb = winProbability(nextEntry?.eval);
      const actual = this.resolvedMask(curInput[targetSeat], targetSeat, curFrame, allowPreview);
      const hasLogits = entry?.logits?.length >= 18 && Array.prototype.slice.call(entry.logits, 0, 18).every(Number.isFinite);
      const delta = prob !== null && nextProb !== null && hasLogits && actual !== null ? nextProb - prob : null;
      return { entry, prob, delta, actual, nextEntry };
    };
    if (playback) {
      // Never run full-round scoreSummaryForSeat during playback (even on Map 2+ when lastReviewSummary is null).
      const w = readWinForSeat(preferred, false);
      this.refreshReviewWin(win, preferred, w.entry, w.prob, w.delta);
      return;
    }
    let seat = preferred;
    let summary = this.scoreSummaryForSeat(seat);
    if (!summary) {
      const other = 1 - preferred;
      const alt = this.scoreSummaryForSeat(other);
      if (alt) { seat = other; summary = alt; }
    }
    const deckWin = readWinForSeat(preferred, !playback && !session.roundEnded && !this.busy);
    const curScore = deckWin.entry?.logits && deckWin.actual !== null
      ? scoreAction(deckWin.entry, deckWin.actual, deckWin.nextEntry)
      : null;

    this.refreshReviewWin(win, preferred, deckWin.entry, deckWin.prob, curScore?.winDelta ?? deckWin.delta);

    this.lastReviewSummary = summary;
    this.lastReviewSeat = seat;
    const zh = this.language === 'zh';
    const seatLabel = this.seatRoleName(seat);
    const parts = [];
    const digits = Math.max(3, String(session.length).length);
    bar.style?.setProperty?.('--tas-round-number-width', `${digits}ch`);
    const barDs = bar.dataset ?? (bar.dataset = {});
    const gradeOrder = [
      ['best', 'high', '最佳', 'Best'],
      ['great', 'high', '优秀', 'Great'],
      ['good', 'good', '良好', 'Good'],
      ['inaccuracy', 'mid', '偏弱', 'Weak'],
      ['mistake', 'mid', '失误', 'Mistake'],
      ['blunder', 'low', '极差', 'Blunder'],
    ];

    if (summary) {
      barDs.empty = '0';
      const avg = summary.average;
      const splitTip = summary.moveAverage != null && summary.fireAverage != null
        ? (zh ? `走位均分 ${summary.moveAverage.toFixed(1)} · 射击均分 ${summary.fireAverage.toFixed(1)}`
          : `Move avg ${summary.moveAverage.toFixed(1)} · Fire avg ${summary.fireAverage.toFixed(1)}`)
        : '';
      parts.push(`<span class="tas-review-avg" data-tip-head="${zh ? `${seatLabel}已评分 ${summary.count} 帧均分 ${avg.toFixed(1)}` : `${seatLabel} mean ${avg.toFixed(1)} (${summary.count} frames)`}" data-tip-body="${splitTip}"><span>${seatLabel}${zh ? '评分' : ' Score'}</span><b>${avg.toFixed(1)}</b></span>`);
      const counts = summary.counts;
      const stats = gradeOrder.map(([grade, level, labelZh, labelEn]) =>
        `<span class="tas-review-stat" data-level="${level}"><span>${zh ? labelZh : labelEn}</span><b>${counts[grade] ?? 0}</b></span>`);
      parts.push(`<span class="tas-review-counts">${stats.join('<i class="tas-review-dot" aria-hidden="true">·</i>')}</span>`);

      const hasIssues = summary.badFrames.length > 0;
      if (hasIssues) {
        const w = summary.worst;
        const wMeta = gradeMeta(w.grade);
        const wLabel = zh ? wMeta.zh : wMeta.en;
        const dropTip = w.winDelta !== null && w.winDelta <= -0.05
          ? (zh ? ` · 胜率 ${Math.round(w.winDelta * 100)}%` : ` · Win ${Math.round(w.winDelta * 100)}%`)
          : '';
        parts.push(
          `<span class="tas-review-nav">` +
            `<button type="button" class="tas-review-step" data-jump-issue="-1" data-tip-head="${zh ? '上一处失误' : 'Previous mistake'}" data-tip-body="">‹</button>` +
            `<button type="button" class="tas-review-worst" data-grade="${w.grade}" data-jump-frame="${w.frame}" data-tip-head="${zh ? `跳转最差帧：第 ${w.frame} 帧（${w.score}分 · ${wLabel}${dropTip}）` : `Jump to worst frame: F${w.frame} (${w.score} · ${wLabel}${dropTip})`}" data-tip-body="${zh ? '点击立即定位到该失误帧进行复盘改招' : 'Click to seek directly to this frame'}">${zh ? '最大失误' : 'Worst'} <span class="tas-issue-prefix">${zh ? '帧' : 'F'}</span><span class="tas-issue-frame">${w.frame}</span> <b><span class="tas-score-number">${w.score}</span>${zh ? '分' : ''} ${wLabel}</b></button>` +
            `<button type="button" class="tas-review-step" data-jump-issue="1" data-tip-head="${zh ? '下一处失误' : 'Next mistake'}" data-tip-body="">›</button>` +
          `</span>`
        );
      }
    } else {
      barDs.empty = '1';
      parts.push(`<span class="tas-review-avg" data-tip-head="${zh ? `${seatLabel}本局总评待生成` : `${seatLabel} round summary pending`}" data-tip-body="${zh ? '暂无已录评分帧；写入第 1 帧或待评分完成后将自动汇总均分与各评级次数' : 'No scored recorded frames yet; populates once frames are recorded and scored'}"><span>${seatLabel}${zh ? '评分' : ' Score'}</span><b>-</b></span>`);
      const stats = gradeOrder.map(([, level, labelZh, labelEn]) =>
        `<span class="tas-review-stat" data-level="${level}"><span>${zh ? labelZh : labelEn}</span><b>-</b></span>`);
      parts.push(`<span class="tas-review-counts">${stats.join('<i class="tas-review-dot" aria-hidden="true">·</i>')}</span>`);
    }

    const html = parts.join('');
    const summaryDs = summaryHost.dataset ?? (summaryHost.dataset = {});
    if (summaryDs.reviewHtml !== html) {
      summaryDs.reviewHtml = html;
      summaryHost.innerHTML = html;
    }
    this.showReviewBar(bar);
    for (const button of summaryHost.querySelectorAll?.('button') ?? []) button.disabled = this.busy;
  }

  refreshReviewWin(win, seat, entry, probability, delta = null) {
    // Keep the win-rate bar permanently anchored under Overall even before evaluation arrives.
    if (win.hidden !== false) win.hidden = false;
    const winDs = win.dataset ?? null;
    if (winDs) {
      if (winDs.seat !== String(seat)) winDs.seat = String(seat);
      const role = this.seatRole(seat);
      if (winDs.seatRole !== role) winDs.seatRole = role;
    }
    const zh = this.language === 'zh';
    const fill = this.$('tas-review-win-fill');
    const readout = this.$('tas-review-win-pct');
    const swing = this.$('tas-review-win-delta');
    if (probability === null) {
      if (winDs && winDs.empty !== '1') winDs.empty = '1';
      const srcId = this.effectiveIntentSourceId?.(seat) ?? 'off';
      const srcName = this.effectiveIntentSourceName?.(seat) ?? 'AI';
      const head = !this.assist?.render || this.assist.surfaces?.score === false
        ? (zh ? '胜率评估已关闭' : 'Win-rate eval off')
        : srcId === 'off'
          ? (zh ? '本方辅助已关闭' : 'Seat assist off')
          : !hasEvalHeadController(srcId)
            ? (zh ? `${srcName} 不含胜率评估头` : `${srcName} has no win-rate head`)
            : (zh ? `${srcName} 胜率待计算` : `${srcName} win rate pending`);
      const body = !this.assist?.render || this.assist.surfaces?.score === false || srcId === 'off'
        ? ''
        : !hasEvalHeadController(srcId)
          ? (zh ? '切换至 T0.5 / T0.8r2 / T1.0 等含胜率头的模型即可显示实时胜率' : 'Switch to T0.5 / T0.8r2 / T1.0 for live win-rate eval')
          : (zh ? '后台计算完成后将自动更新实时胜率与单帧变化' : 'Will populate automatically once evaluation finishes');
      if (winDs && (winDs.tipHead !== head || winDs.tipBody !== body)) {
        winDs.tipHead = head;
        winDs.tipBody = body;
        if (this._visibleTipAnchor === win) this.updateEvalPopoverText(win);
      }
      if (fill?.style && fill.style.width !== '0%') fill.style.width = '0%';
      if (readout && readout.textContent !== '--%') readout.textContent = '--%';
      if (swing) {
        if (swing.getAttribute?.('aria-hidden') !== 'false') swing.setAttribute?.('aria-hidden', 'false');
        if (swing.textContent !== '—') swing.textContent = '—';
        if (swing.dataset && swing.dataset.sign !== 'zero') swing.dataset.sign = 'zero';
      }
      return;
    }
    if (winDs && winDs.empty !== '0') winDs.empty = '0';
    const pct = Math.round(probability * 100);
    const dPct = delta === null ? 0 : Math.round(delta * 100);
    const evalName = CONTROLLER_NAMES[entry?.source] ?? entry?.source ?? 'AI';
    const outcomes = entry?.eval ?? {};
    const displayOutcome = value => Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '–';
    const directWin = displayOutcome(outcomes.win);
    const draw = displayOutcome((outcomes.draw ?? 0) + (outcomes.timeout ?? 0));
    const loss = displayOutcome(outcomes.loss);
    const head = zh ? `${evalName} 实时局势评估` : `${evalName} live position eval`;
    const body = zh
      ? `折算胜率 ${pct}%（直接胜率 + 一半平局，最后取整）\n直接胜率 ${directWin} · 平 ${draw} · 负 ${loss}`
      : `Win rate ${pct}% (outright win + half of draws, then rounded)\nOutright win ${directWin} · Draw ${draw} · Loss ${loss}`;
    if (winDs && (winDs.tipHead !== head || winDs.tipBody !== body)) {
      winDs.tipHead = head;
      winDs.tipBody = body;
      if (this._visibleTipAnchor === win) this.updateEvalPopoverText(win);
    }
    const value = `${pct}%`;
    if (fill?.style && fill.style.width !== value) fill.style.width = value;
    if (readout && readout.textContent !== value) readout.textContent = value;
    if (swing) {
      const difference = dPct < 0 ? `${dPct}%` : `+${dPct}%`;
      const sign = dPct < 0 ? 'neg' : dPct > 0 ? 'pos' : 'zero';
      if (swing.getAttribute?.('aria-hidden') !== 'false') swing.setAttribute?.('aria-hidden', 'false');
      if (swing.textContent !== difference) swing.textContent = difference;
      if (swing.dataset && swing.dataset.sign !== sign) swing.dataset.sign = sign;
    }
  }

  visibleIntent(frame, seat, actual, pending) {
    const session = this.session;
    if (!session) return null;
    pending ??= frame === session.length && session.activeMapIndex === session.maps.length - 1 &&
      session.markers?.settlement == null && !session.roundEnded;
    if (!this.assist?.render || this.assist.scope === 'new' && !pending ||
        this.assist.scope === 'empty' && !pending && actual !== 0) return null;
    const entry = session.intentAt?.(frame, seat);
    if (!entry) return null;
    const kind = entry.mask === 0
      ? (!pending && actual === 0 ? 'match' : 'idle')
      : (actual !== null && entry.mask === actual ? 'match' : 'hint');
    return { ...entry, kind };
  }

  assistKey(intent, extra = '') {
    return intent ? [intent.source, intent.mask, intent.kind, extra].join('/') : extra;
  }

  assistGhosts() {
    const session = this.session;
    if (!session || !this.assist.render || !this.assist.surfaces.canvas || this.hooks.fullscreen?.()) return null;
    const ghosts = [];
    const frame = session.frame, input = this.frameInput(frame);
    const idleLabel = this.language === 'zh' ? '无操作' : 'Idle';
    const allowPreview = this.hooks.paused() && !this.busy && !this.stepHoldMoving;
    for (let seat = 0; seat < 2; seat++) {
      const intent = this.visibleIntent(frame, seat, this.resolvedMask(input[seat], seat, frame, allowPreview));
      if (!intent) continue;
      ghosts.push({
        seat,
        red: this.isRedSeat(seat),
        size: intent.pose?.size,
        idle: intent.mask === 0,
        firing: !!(intent.mask & 16),
        intent: intent.mask,
        matched: intent.kind === 'match',
        idleLabel,
      });
    }
    return ghosts;
  }

  updateIntentBadge(badge, intent, { surface = 'timeline', showKeys = false, actionable = false, score = null } = {}) {
    if (!badge) return;
    const showScore = !!score && intent?.kind !== 'match' && this.assist?.surfaces?.score !== false;
    badge.hidden = !intent || (intent.kind === 'hint' && !showKeys && !showScore);
    if (badge.hidden) {
      if (badge.dataset) {
        badge.dataset.applyIntent = '';
        badge.dataset.grade = '';
      }
      return;
    }
    const zh = this.language === 'zh';
    const isMatch = intent.kind === 'match';
    const canApply = actionable && !isMatch;
    const keys = ACTIONS.filter(({ bit }) => intent.mask & bit).map(({ glyph }) => glyph).join('');
    let label;
    let suggestedKeys = '';
    if (showScore && surface === 'timeline') {
      const meta = gradeMeta(score.grade);
      const word = zh ? meta.zh : meta.en;
      const tag = score.grade === 'blunder' || score.grade === 'mistake' || score.grade === 'inaccuracy'
        ? `${score.score} ${word}`
        : String(score.score);
      label = tag;
      suggestedKeys = intent.kind === 'idle' ? '∅' : keys;
    } else if (isMatch) {
      const capped = !!score?.bestCapped;
      label = surface === 'pad'
        ? (capped ? (zh ? `相对最优 ${score.score}分` : `Top choice ${score.score}`) : (zh ? '已是最佳' : 'Best move'))
        : (capped ? (zh ? `最优 ${score.score}` : `Top ${score.score}`) : (zh ? '最佳' : 'Best'));
    } else if (surface === 'pad') {
      const moveIdx = Math.floor(r21MaskToAction(intent.mask & 31) / 2);
      const moveGlyph = MOVE_COMBOS[moveIdx]?.arrow ?? '∅';
      const fireWord = (intent.mask & 16) ? (zh ? '开火' : 'Fire') : (zh ? '停火' : 'Hold');
      const target = intent.kind === 'idle' ? (zh ? '静止停火' : 'Hold idle') : `${moveGlyph} ${fireWord}`;
      label = canApply
        ? (zh ? `采纳 ${target}` : `Apply ${target}`)
        : target;
    } else if (intent.kind === 'idle') {
      label = zh ? '静止' : 'Idle';
    } else {
      label = keys;
    }
    badge.dataset.intent = intent.kind;
    badge.dataset.grade = showScore ? score.grade : '';
    badge.dataset.fireGrade = showScore && score?.fire ? score.fire.grade : '';
    if (suggestedKeys) badge.dataset.suggestedKeys = suggestedKeys;
    else delete badge.dataset.suggestedKeys;
    if (showKeys && suggestedKeys) badge.setAttribute?.('aria-label', `${label} ${suggestedKeys}`);
    else badge.removeAttribute?.('aria-label');
    badge.dataset.applyIntent = canApply ? '1' : '';
    if ('disabled' in badge) badge.disabled = !canApply;
    const tip = this.assistTooltipParts(intent, score);
    badge.dataset.tipHead = tip.head;
    if (surface === 'pad' && canApply) badge.dataset.tipKeys = 'Tab / Enter';
    else delete badge.dataset.tipKeys;
    badge.dataset.tipBody = canApply
      ? [tip.body, zh ? '点击或按 [[Tab]] 应用建议操作' : 'Click or press [[Tab]] to apply'].filter(Boolean).join('\n')
      : tip.body;
    badge.removeAttribute?.('title');
    if (surface === 'pad' && canApply && 'innerHTML' in badge) {
      const sig = `${label}|Tab`;
      if (badge.dataset.btnSig !== sig) {
        badge.dataset.btnSig = sig;
        badge.innerHTML = `<span>${escHtml(label)}</span>${renderKeyComboHtml('Tab')}`;
      }
    } else {
      if (badge.dataset?.btnSig) delete badge.dataset.btnSig;
      if (badge.textContent !== label) badge.textContent = label;
    }
  }

  assistTooltipParts(intent, score = null) {
    const zh = this.language === 'zh';
    const name = CONTROLLER_NAMES[intent.source] ?? intent.source;
    const moveIdx = Math.floor(r21MaskToAction(intent.mask & 31) / 2);
    const recMove = MOVE_COMBOS[moveIdx];
    const recText = intent.mask === 0
      ? (zh ? '原地静止 · 停火' : 'Hold idle')
      : (zh ? `${recMove.zh} · ${(intent.mask & 16) ? '开火' : '停火'}` : `${recMove.en} · ${(intent.mask & 16) ? 'Fire' : 'Hold'}`);
    if (score) {
      const meta = gradeMeta(score.grade);
      const gradeLabel = score.bestCapped ? (zh ? '相对最优' : 'Top choice') : (zh ? meta.zh : meta.en);
      const rolloutTag = intent.rollout ? (zh ? ' · 连续建议' : ' · Rollout') : '';
      const head = zh
        ? `${name}${rolloutTag} · 综合 ${score.score}分（${gradeLabel}）`
        : `${name}${rolloutTag} · Overall ${score.score} (${gradeLabel})`;
      const lines = [zh ? `建议：${recText}` : `Best: ${recText}`];
      if (intent.rollout && Number.isInteger(intent.rolloutAnchor)) {
        lines.push(zh
          ? `连续推演链：自第 ${intent.rolloutAnchor} 帧起，按 Tab 顺延采纳无需重算`
          : `Continuous rollout from F${intent.rolloutAnchor}; tap Tab without recomputing`);
      }
      if (score.move) {
        lines.push(zh
          ? `走位：${score.move.moveZh} · ${score.move.zh} ${score.move.score}分（第 ${score.move.rank}/9 位）`
          : `Move: ${score.move.moveEn} · ${score.move.en} ${score.move.score} (rank ${score.move.rank}/9)`);
      }
      if (score.fire) {
        lines.push(zh
          ? `射击：${score.fire.reasonZh} ${score.fire.score}分（开火倾向 ${Math.round(score.fire.prob * 100)}%）`
          : `Fire: ${score.fire.reasonEn} ${score.fire.score} (fire prob ${Math.round(score.fire.prob * 100)}%)`);
      }
      if (score.winProb !== null) {
        lines.push(score.winDelta !== null
          ? (zh
            ? `胜率：${Math.round(score.winProb * 100)}% → ${Math.round(score.nextWinProb * 100)}%（${score.winDelta >= 0 ? '+' : ''}${Math.round(score.winDelta * 100)}%）`
            : `Win: ${Math.round(score.winProb * 100)}% → ${Math.round(score.nextWinProb * 100)}% (${score.winDelta >= 0 ? '+' : ''}${Math.round(score.winDelta * 100)}%)`)
          : (zh ? `胜率：${Math.round(score.winProb * 100)}%` : `Win: ${Math.round(score.winProb * 100)}%`));
      }
      if (score.bestCapped) {
        lines.push(zh ? '当前局势陷入被动，此招仅是可选中最优解，并非满分好招' : 'Desperate position: best available choice, not a 100-pt ideal move');
      }
      return { head, body: lines.join('\n') };
    }
    if (intent.mask === 0) {
      return {
        head: intent.kind === 'match'
          ? (zh ? `${name} · 静止停火（一致）` : `${name} · Idle (match)`)
          : (zh ? `${name} 建议静止停火` : `${name} suggests idle`),
        body: '',
      };
    }
    return {
      head: zh ? `${name} 建议：${recText}` : `${name} suggests: ${recText}`,
      body: intent.kind === 'match' ? (zh ? '与当前实际输入一致' : 'Matches actual input') : '',
    };
  }

  assistDescription(intent, score = null) {
    const parts = this.assistTooltipParts(intent, score);
    return parts.body ? `${parts.head}\n${parts.body}` : parts.head;
  }

  _playheadLayout(wrap, total, height) {
    const H = TIMELINE_ROW_HEIGHT;
    const visible = Math.max(H, (height ?? wrap?.clientHeight) || 360);
    const maxScroll = Math.max(0, total * H - visible);
    const centerOffset = Math.max(0, Math.floor((visible - H) / 2));
    return { visible, maxScroll, centerOffset, H };
  }

  _positionPlayhead(playheadY) {
    const y = Number.isFinite(playheadY) ? playheadY : 0;
    if (this._playheadSwitchAnim && Math.abs(y - (this._lastPlayheadY ?? y)) >= 0.5) {
      try { this._playheadSwitchAnim.cancel(); } catch {}
      this._playheadSwitchAnim = null;
    }
    this._lastPlayheadY = y;
    let bar = this._playheadBar;
    if (!bar?.isConnected) {
      const shell = this.$?.('tas-timeline-shell');
      bar = this._playheadBar = shell?.querySelector?.('.tas-center-playhead') ?? null;
    }
    if (bar?.style) {
      bar.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0)`;
    }
  }

  _animatePlayheadTransition(fromY, toY) {
    if (!Number.isFinite(fromY) || !Number.isFinite(toY) || Math.abs(toY - fromY) < 1) return;
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    let bar = this._playheadBar;
    if (!bar?.isConnected) {
      const shell = this.$?.('tas-timeline-shell');
      bar = this._playheadBar = shell?.querySelector?.('.tas-center-playhead') ?? null;
    }
    if (typeof bar?.animate !== 'function') return;
    if (this._playheadSwitchAnim) {
      try { this._playheadSwitchAnim.cancel(); } catch {}
      this._playheadSwitchAnim = null;
    }
    const anim = bar.animate(
      [
        { transform: `translate3d(0, ${fromY.toFixed(2)}px, 0)` },
        { transform: `translate3d(0, ${toY.toFixed(2)}px, 0)` },
      ],
      { duration: 220, easing: 'cubic-bezier(.22, 1, .36, 1)' },
    );
    this._playheadSwitchAnim = anim;
    const clear = () => { if (this._playheadSwitchAnim === anim) this._playheadSwitchAnim = null; };
    anim.onfinish = clear;
    anim.oncancel = clear;
  }

  _syncPlayheadInset(wrap) {
    if (!wrap || typeof document === 'undefined') return;
    const shell = this.$?.('tas-timeline-shell');
    if (!shell?.style) return;
    const offsetWidth = wrap.offsetWidth ?? 0;
    const clientWidth = wrap.clientWidth ?? 0;
    if (!offsetWidth || !clientWidth) return;
    const inset = Math.max(0, Math.round(offsetWidth - clientWidth));
    if (this._playheadInsetRight !== inset) {
      this._playheadInsetRight = inset;
      shell.style.setProperty('--tas-playhead-inset-right', `${inset}px`);
    }
  }

  setFreeTimelineJumping(active) {
    const shell = typeof document !== 'undefined' ? this.$?.('tas-timeline-shell') : null;
    if (!shell?.dataset) return;
    if (active) {
      if (shell.dataset.freeJumping !== '1') shell.dataset.freeJumping = '1';
    } else if (shell.dataset.freeJumping !== undefined) {
      delete shell.dataset.freeJumping;
    }
  }

  willScrollInFreeMode(targetFrame) {
    if (this.centerFollow === true || !this.session) return false;
    const wrap = this.panelRoot?.querySelector?.('.tas-table-wrap');
    const height = wrap?.clientHeight || 0;
    if (!wrap || !height) return false;
    const scrollTop = wrap.scrollTop;
    const rowTop = Math.max(0, targetFrame) * TIMELINE_ROW_HEIGHT;
    return rowTop < scrollTop || rowTop + TIMELINE_ROW_HEIGHT > scrollTop + height;
  }

  setTimelineFastScroll(active, { autoClearMs = 0 } = {}) {
    const shell = typeof document !== 'undefined' ? this.$?.('tas-timeline-shell') : null;
    if (this._fastScrollTimer) {
      clearTimeout(this._fastScrollTimer);
      this._fastScrollTimer = 0;
    }
    if (active) {
      if (shell?.dataset && shell.dataset.fastScroll !== '1') shell.dataset.fastScroll = '1';
      if (autoClearMs > 0) {
        this._fastScrollTimer = setTimeout(() => {
          this._fastScrollTimer = 0;
          if (!this._middleScroll && !this._timelineScrollRaf) {
            const s = typeof document !== 'undefined' ? this.$?.('tas-timeline-shell') : null;
            if (s?.dataset?.fastScroll !== undefined) delete s.dataset.fastScroll;
          }
        }, autoClearMs);
      }
    } else if (!this._middleScroll && !this._timelineScrollRaf) {
      if (shell?.dataset?.fastScroll !== undefined) delete shell.dataset.fastScroll;
    }
  }

  setTimelineScrollTop(wrap, value, { maxScroll = null } = {}) {
    if (!wrap) return;
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    if (maxScroll != null) {
      // Avoid synchronous scrollTop layout readback inside 60/144fps rAF loops.
      const clamped = Math.max(0, Math.min(maxScroll, value));
      wrap.scrollTop = clamped;
      this._expectedScrollTop = clamped;
      this._expectedScrollAt = now;
      this._programmaticScrollUntil = now + 260;
      return clamped;
    }
    wrap.scrollTop = value;
    this._expectedScrollTop = wrap.scrollTop;
    this._expectedScrollAt = now;
    this._programmaticScrollUntil = now + 260;
    return this._expectedScrollTop;
  }

  _noteProgrammaticScroll(wrap) {
    if (!wrap) return;
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    this._expectedScrollTop = wrap.scrollTop;
    this._expectedScrollAt = now;
    this._programmaticScrollUntil = now + 260;
  }

  clearProgrammaticScrollGuard() {
    this._expectedScrollTop = null;
    this._expectedScrollAt = 0;
    this._programmaticScrollUntil = 0;
  }

  handoffPlayheadMorph(shell = this.$?.('tas-timeline-shell')) {
    if (!shell?.dataset || shell.dataset.playheadMorph === undefined) return;
    // Disable tr.current & th box-shadow transitions for 1 paint frame so the handoff from
    // .tas-center-playhead -> tr.current is 100% pixel-identical with ZERO white blink/flash!
    shell.dataset.playheadHandoff = '1';
    delete shell.dataset.playheadMorph;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (shell.dataset?.playheadHandoff === '1') delete shell.dataset.playheadHandoff;
        });
      });
    } else {
      delete shell.dataset.playheadHandoff;
    }
  }

  clearPlayheadMorph() {
    if (this._playheadMorphTimer) {
      clearTimeout(this._playheadMorphTimer);
      this._playheadMorphTimer = 0;
    }
    const shell = this.$?.('tas-timeline-shell');
    if (shell?.dataset?.playheadMorph !== undefined) {
      this.handoffPlayheadMorph(shell);
    }
  }

  cancelScrollSeek() {
    this._scrollSeekTarget = null;
    this._thumbDragDirty = false;
    if (this._scrollIntentWakeTimer) {
      clearTimeout(this._scrollIntentWakeTimer);
      this._scrollIntentWakeTimer = 0;
    }
    if (this._scrollSeekController) {
      try { this._scrollSeekController.abort(); } catch {}
    }
  }

  centeredTimelineScroll(frame, { H, centerOffset, maxScroll }) {
    return Math.max(0, Math.min(maxScroll, frame * H - centerOffset));
  }

  applyCenterVisualPosition(wrap, visualFrame, total, height, glideScroll, { clampPlayhead = true, fast = false } = {}) {
    if (!wrap) return;
    this._visualFrame = visualFrame;
    const layout = this._playheadLayout(wrap, total, height);
    const { visible, maxScroll, H } = layout;
    const rowTop = Math.max(0, visualFrame) * H;
    const targetScroll = glideScroll === undefined
      ? this.centeredTimelineScroll(visualFrame, layout)
      : Math.max(0, Math.min(maxScroll, glideScroll));
    // Use the committed scrollTop at rest; skip synchronous readback during hot rAF glides.
    const actualScroll = this.setTimelineScrollTop(wrap, targetScroll, fast ? { maxScroll } : undefined) ?? targetScroll;
    const rawY = rowTop - actualScroll;
    const playheadY = clampPlayhead ? Math.max(0, Math.min(visible - H, rawY)) : rawY;
    if (!fast) this._syncPlayheadInset?.(wrap);
    this._positionPlayhead(playheadY);
    return actualScroll;
  }

  animateCenterLockOn(wrap, targetFrame, { initialVelocity = 0, initialScroll } = {}) {
    if (!wrap || !this.session) return;
    this.cancelSmoothTimelineScroll();
    const playable = this.session.playableLength ?? this.session.length ?? 0;
    const total = Math.max(this.session.length ?? 0, playable) + 1;
    const layout = this._playheadLayout(wrap, total, wrap.clientHeight);
    const { H, maxScroll } = layout;
    const startScroll = Number.isFinite(initialScroll) ? Math.max(0, Math.min(maxScroll, initialScroll)) : wrap.scrollTop;
    // Cancel any in-flight Chromium native wheel smooth-scroll inertia immediately
    // so clicking Free -> Lock right after wheel scrolling never fights compositor momentum.
    if (typeof wrap.scrollTo === 'function') {
      try { wrap.scrollTo({ top: startScroll, behavior: 'instant' }); } catch {}
    }
    const rowTop = Math.max(0, targetFrame) * H;
    const endScroll = this.centeredTimelineScroll(targetFrame, layout);
    // ALWAYS keep the playhead welded to targetFrame (unclamped — .tas-playhead-viewport
    // clips off-screen frames cleanly so the bar scrolls into view WITH its row!).
    this._visualFrame = targetFrame;
    this._positionPlayhead(rowTop - wrap.scrollTop);
    const vel0 = Number.isFinite(initialVelocity) ? initialVelocity : 0;
    if (typeof requestAnimationFrame !== 'function' || (Math.abs(endScroll - startScroll) < 0.75 && Math.abs(vel0) < 25)) {
      this._scrollVel = 0;
      this.setTimelineScrollTop(wrap, endScroll);
      this._positionPlayhead(rowTop - wrap.scrollTop);
      this.refreshRows(true, wrap.scrollTop, wrap.clientHeight);
      this._noteProgrammaticScroll(wrap);
      return;
    }
    // Exact analytical critically-damped harmonic spring (zeta = 1, zero overshoot):
    // C1-continuous in both position & velocity across rapid Free <-> Lock toggles.
    const omega = 24;
    const now0 = performance.now();
    const motion = {
      kind: 'lock',
      targetFrame,
      scrollPos: startScroll,
      endScroll,
      vel: vel0,
      omega,
      startTs: now0,
      lastTs: now0,
    };
    this._scrollMotion = motion;
    this._scrollVel = vel0;
    this._glideTargetFrame = targetFrame;
    this.refreshRows(true, wrap.scrollTop, wrap.clientHeight);
    const step = () => {
      if (this._scrollMotion !== motion) return;
      const el = this.panelRoot?.querySelector?.('.tas-table-wrap');
      if (!el || !this.session || this.centerFollow !== true) {
        this.cancelSmoothTimelineScroll();
        return;
      }
      const now = performance.now();
      const dt = Math.max(0.001, (now - motion.lastTs) / 1000);
      motion.lastTs = now;
      const len = this.session.playableLength ?? this.session.length ?? 0;
      const tot = Math.max(this.session.length ?? 0, len) + 1;
      const lay = this._playheadLayout(el, tot, el.clientHeight);
      motion.endScroll = this.centeredTimelineScroll(targetFrame, lay);
      const x0 = motion.scrollPos - motion.endScroll;
      const v0 = motion.vel;
      const e = Math.exp(-motion.omega * dt);
      const c = v0 + motion.omega * x0;
      let x1 = (x0 + c * dt) * e;
      let v1 = (v0 - motion.omega * c * dt) * e;
      let nextPos = motion.endScroll + x1;
      if (nextPos < 0) { nextPos = 0; v1 = 0; x1 = -motion.endScroll; }
      else if (nextPos > lay.maxScroll) { nextPos = lay.maxScroll; v1 = 0; x1 = lay.maxScroll - motion.endScroll; }
      motion.scrollPos = nextPos;
      motion.vel = v1;
      this._scrollVel = v1;
      const settled = (Math.abs(x1) <= 0.5 && Math.abs(v1) <= 18) || (now - motion.startTs) >= 950;
      if (settled) {
        this.cancelSmoothTimelineScroll();
        this.applyCenterVisualPosition(el, targetFrame, tot, el.clientHeight);
        this.refreshRows(true, el.scrollTop, el.clientHeight);
        this._noteProgrammaticScroll(el);
        return;
      }
      this.setTimelineScrollTop(el, nextPos);
      const actualScroll = el.scrollTop;
      this._positionPlayhead(rowTop - actualScroll);
      this.refreshRows(true, actualScroll, el.clientHeight);
      this._noteProgrammaticScroll(el);
      this._timelineScrollRaf = requestAnimationFrame(step);
    };
    this._timelineScrollRaf = requestAnimationFrame(step);
  }

  coastTimelineScroll(wrap, initialVelocity, initialScroll) {
    if (!wrap || !this.session) return;
    this.cancelSmoothTimelineScroll();
    const playable = this.session.playableLength ?? this.session.length ?? 0;
    const total = Math.max(this.session.length ?? 0, playable) + 1;
    const layout = this._playheadLayout(wrap, total, wrap.clientHeight);
    const { H, maxScroll } = layout;
    const startScroll = Number.isFinite(initialScroll) ? Math.max(0, Math.min(maxScroll, initialScroll)) : wrap.scrollTop;
    const vel0 = Number.isFinite(initialVelocity) ? initialVelocity : 0;
    if (typeof requestAnimationFrame !== 'function' || Math.abs(vel0) <= 30) {
      this._scrollVel = 0;
      this.refreshRows(false, wrap.scrollTop, wrap.clientHeight);
      return;
    }
    // Smooth viscous deceleration (k = 22 > omega = 18 guarantees zero overshoot across rapid toggles).
    const friction = 22;
    const now0 = performance.now();
    const motion = {
      kind: 'free-coast',
      scrollPos: startScroll,
      vel: vel0,
      friction,
      lastTs: now0,
    };
    this._scrollMotion = motion;
    this._scrollVel = vel0;
    const step = () => {
      if (this._scrollMotion !== motion) return;
      const el = this.panelRoot?.querySelector?.('.tas-table-wrap');
      if (!el || !this.session || this.centerFollow === true) {
        this.cancelSmoothTimelineScroll();
        return;
      }
      const now = performance.now();
      const dt = Math.max(0.001, (now - motion.lastTs) / 1000);
      motion.lastTs = now;
      const len = this.session.playableLength ?? this.session.length ?? 0;
      const tot = Math.max(this.session.length ?? 0, len) + 1;
      const height = el.clientHeight;
      const lay = this._playheadLayout(el, tot, height);
      const decay = Math.exp(-motion.friction * dt);
      let nextPos = motion.scrollPos + motion.vel * (1 - decay) / motion.friction;
      let nextVel = motion.vel * decay;
      let hitEdge = false;
      if (nextPos <= 0) { nextPos = 0; nextVel = 0; hitEdge = true; }
      else if (nextPos >= lay.maxScroll) { nextPos = lay.maxScroll; nextVel = 0; hitEdge = true; }
      motion.scrollPos = nextPos;
      motion.vel = nextVel;
      this._scrollVel = nextVel;
      const actualScroll = this.setTimelineScrollTop(el, nextPos) ?? nextPos;
      const curFrame = this.session.frame ?? 0;
      this._positionPlayhead(curFrame * H - actualScroll);
      this.visibleTimelineRows(el, actualScroll, height);
      if (hitEdge || Math.abs(nextVel) <= 18) {
        this.cancelSmoothTimelineScroll();
        this.clearProgrammaticScrollGuard();
        const shell = this.$?.('tas-timeline-shell');
        if (shell?.dataset?.playheadMorph === 'to-free' && !this._playheadMorphTimer) {
          this.handoffPlayheadMorph(shell);
        }
        return;
      }
      this._timelineScrollRaf = requestAnimationFrame(step);
    };
    this._timelineScrollRaf = requestAnimationFrame(step);
  }

  glideToFrame(wrap, targetFrame, { instant = false, animatePlayhead = false, playback = false, wheel = false } = {}) {
    if (!wrap || !this.session) return;
    const length = this.session.playableLength ?? this.session.length ?? 0;
    const total = Math.max(this.session.length ?? 0, length) + 1;
    if (instant || typeof requestAnimationFrame !== 'function') {
      const prevPlayheadY = this._lastPlayheadY;
      this.cancelSmoothTimelineScroll();
      const height = this._cachedTimelineHeight || (this._cachedTimelineHeight = wrap.clientHeight);
      const layout = this._playheadLayout(wrap, total, height);
      const targetScroll = this.centeredTimelineScroll(targetFrame, layout);
      this._visualFrame = targetFrame;
      // Establish exact spacers & rows for the target map BEFORE writing wrap.scrollTop so a short->long
      // map switch never clamps scrollTop to the previous map's height and triggers a meaningless auto-scroll!
      this.refreshRows(false, targetScroll, height);
      this.applyCenterVisualPosition(wrap, targetFrame, total, height, targetScroll);
      if (animatePlayhead && Number.isFinite(prevPlayheadY)) {
        this._animatePlayheadTransition(prevPlayheadY, this._lastPlayheadY);
      }
      this._noteProgrammaticScroll(wrap);
      return;
    }
    if (!Number.isFinite(this._visualFrame)) {
      this._visualFrame = this.session.frame ?? 0;
    }
    const carryScroll = Number.isFinite(this._scrollMotion?.scrollPos) ? this._scrollMotion.scrollPos : wrap.scrollTop;
    const cachedHeight = this._cachedTimelineHeight || (this._cachedTimelineHeight = wrap.clientHeight);
    const layout0 = this._playheadLayout(wrap, total, cachedHeight);
    const targetScroll0 = this.centeredTimelineScroll(targetFrame, layout0);
    const frameDist0 = Math.abs(targetFrame - this._visualFrame);
    const pixelDist0 = Math.abs(targetScroll0 - carryScroll);
    if (this._scrollMotion?.kind === 'glide' && this._timelineScrollRaf && !this._scrollMotion.timed) {
      this._scrollMotion.targetFrame = targetFrame;
      this._glideTargetFrame = targetFrame;
      return;
    }
    if (this._scrollMotion) {
      // Cleanly replace any non-glide or timed motion from exact current visual position.
      this.cancelSmoothTimelineScroll();
    }
    if (frameDist0 < 0.01 && pixelDist0 < 0.75) {
      this.applyCenterVisualPosition(wrap, targetFrame, total, cachedHeight);
      this.refreshRows(playback, wrap.scrollTop, cachedHeight);
      this._noteProgrammaticScroll(wrap);
      return;
    }
    // Large jumps (> 6 frames) scale smoothly with sqrt(distance) while keeping the playhead
    // physically locked to center across the middle of the tape and peeling off only at edges.
    // Wheel bursts always use smooth retargetable exponential tracking so fast scrolling never churns.
    const startIdealScroll0 = this.centeredTimelineScroll(this._visualFrame, layout0);
    const startScrollResidual = carryScroll - startIdealScroll0;
    const timed = !wheel && frameDist0 > 6;
    const durationMs = timed
      ? Math.min(460, Math.max(170, 120 + Math.sqrt(Math.max(pixelDist0, frameDist0 * TIMELINE_ROW_HEIGHT)) * 3.8))
      : 0;
    const now0 = performance.now();
    const motion = {
      kind: 'glide',
      timed,
      targetFrame,
      startFrame: this._visualFrame,
      startScroll: carryScroll,
      startScrollResidual,
      scrollPos: carryScroll,
      startTs: now0,
      firstTick: true,
      durationMs,
      lastTs: now0,
      height: cachedHeight,
    };
    this._scrollMotion = motion;
    this._glideTargetFrame = targetFrame;
    this._glideScrollTop = carryScroll;
    this._timelineScrollLastTs = now0;
    this._syncPlayheadInset?.(wrap);
    if (timed) this.setTimelineFastScroll(true);
    const step = (rafTs) => {
      if (this._scrollMotion !== motion) return;
      const el = this.panelRoot?.querySelector?.('.tas-table-wrap');
      if (!el || !this.session || this.centerFollow !== true || motion.targetFrame == null) {
        this.cancelSmoothTimelineScroll();
        return;
      }
      const now = Number.isFinite(rafTs) ? rafTs : performance.now();
      if (motion.firstTick) {
        motion.firstTick = false;
        // If click-frame paint/refresh stalled > 24ms before first rAF, rebase smoothly to 16ms so the glide doesn't jump.
        if (Number.isFinite(rafTs) && (now - motion.startTs) > 24) {
          motion.startTs = now - 16;
          motion.lastTs = now - 16;
        }
      }
      const dt = Math.min(0.08, Math.max(0.004, (now - motion.lastTs) / 1000));
      motion.lastTs = now;
      this._timelineScrollLastTs = now;
      const len = this.session.playableLength ?? this.session.length ?? 0;
      const tot = Math.max(this.session.length ?? 0, len) + 1;
      const height = motion.height || el.clientHeight;
      const layout = this._playheadLayout(el, tot, height);
      const targetScroll = this.centeredTimelineScroll(motion.targetFrame, layout);
      const prevScroll = motion.scrollPos;
      if (motion.timed) {
        const u = Math.min(1, Math.max(0, (now - motion.startTs) / motion.durationMs));
        if (u >= 1) {
          const finalFrame = motion.targetFrame;
          this.cancelSmoothTimelineScroll();
          const committed = this.applyCenterVisualPosition(el, finalFrame, tot, height);
          this.visibleTimelineRows(el, committed ?? targetScroll, height);
          this.rememberViewPosition('timeline', el);
          return;
        }
        // Smooth front-responsive S-curve: immediate launch without violent frame-1 teleport, crisp landing.
        const easeOut = 1 - Math.pow(1 - u, 3);
        const smoothstep = u * u * (3 - 2 * u);
        const eased = 0.35 * easeOut + 0.65 * smoothstep;
        const frame = motion.startFrame + (motion.targetFrame - motion.startFrame) * eased;
        const idealScroll = this.centeredTimelineScroll(frame, layout);
        motion.scrollPos = Math.max(0, Math.min(layout.maxScroll, idealScroll + motion.startScrollResidual * (1 - eased)));
        this._scrollVel = (motion.scrollPos - prevScroll) / dt;
        this._glideScrollTop = motion.scrollPos;
        const committed = this.applyCenterVisualPosition(el, frame, tot, height, motion.scrollPos, { clampPlayhead: false, fast: true });
        this.visibleTimelineRows(el, committed ?? motion.scrollPos, height);
        this._timelineScrollRaf = requestAnimationFrame(step);
        return;
      }
      const scrollDiff = targetScroll - motion.scrollPos;
      const diff = motion.targetFrame - this._visualFrame;
      if (Math.abs(diff) <= 0.015 && Math.abs(scrollDiff) <= 0.4) {
        const finalFrame = motion.targetFrame;
        this.cancelSmoothTimelineScroll();
        const committed = this.applyCenterVisualPosition(el, finalFrame, tot, height);
        this.visibleTimelineRows(el, committed ?? targetScroll, height);
        this.rememberViewPosition('timeline', el);
        return;
      }
      const decay = Math.exp(-dt * 30);
      const alpha = 1 - decay;
      const frame = this._visualFrame + diff * alpha;
      motion.startScrollResidual *= decay;
      const idealScroll = this.centeredTimelineScroll(frame, layout);
      motion.scrollPos = Math.max(0, Math.min(layout.maxScroll, idealScroll + motion.startScrollResidual));
      this._scrollVel = (motion.scrollPos - prevScroll) / dt;
      this._glideScrollTop = motion.scrollPos;
      // Leave playhead unclamped while mid-glide so interrupting an off-screen lock never pins it to an edge.
      const committed = this.applyCenterVisualPosition(el, frame, tot, height, motion.scrollPos, { clampPlayhead: false, fast: true });
      this.visibleTimelineRows(el, committed ?? motion.scrollPos, height);
      this._timelineScrollRaf = requestAnimationFrame(step);
    };
    this._timelineScrollRaf = requestAnimationFrame(step);
  }

  visibleTimelineRows(wrap, top = wrap.scrollTop, height = wrap.clientHeight) {
    const session = this.session;
    if (!session) return;
    const length = this.timelineDisplayLength(session);
    const view = this.timelineView;
    const visible = timelineWindow(length, top, height, TIMELINE_ROW_HEIGHT, 0);
    const frame = session.frame;
    let needsRefill = !view || view.map !== session.maps?.[session.activeMapIndex] || view.total !== visible.total ||
      view.frame !== frame || view.start > visible.start || view.end < visible.end;
    if (!needsRefill && (this._middleScroll || this._timelineScrollRaf || (view.scrollSpeedRows ?? 0) >= 2)) {
      // Proactive lead-edge refill keeps pre-rendered rows ahead of Chromium's async compositor thread,
      // while capping overscan so DOM size stays lean during rapid scrolling.
      const dir = top > (view.scrollTop ?? top) ? 1 : top < (view.scrollTop ?? top) ? -1 : (view.scrollDir ?? 0);
      const speedRows = Math.max(Math.abs(top - (view.scrollTop ?? top)) / TIMELINE_ROW_HEIGHT, view.scrollSpeedRows ?? 0);
      const leadMargin = Math.min(22, Math.max(6, Math.ceil(speedRows * 1.3 + 4)));
      const needTop = dir <= 0 ? Math.max(0, visible.start - leadMargin) : visible.start;
      const needBot = dir >= 0 ? Math.min(visible.total, visible.end + leadMargin) : visible.end;
      if (view.start > needTop || view.end < needBot) needsRefill = true;
    }
    if (needsRefill) {
      this.refreshRows(true, top, height);
    } else if (this.centerFollow === true && Number.isFinite(this._visualFrame)) {
      const visual = Math.max(0, Math.min(length, Math.round(this._visualFrame)));
      if (view.visualFrame !== visual) {
        view.rows.get(view.visualFrame)?.node.classList.toggle('tas-playhead-row', false);
        view.rows.get(visual)?.node.classList.toggle('tas-playhead-row', true);
        view.visualFrame = visual;
      }
    } else if (this.centerFollow !== true) {
      this._positionPlayhead(frame * TIMELINE_ROW_HEIGHT - top);
    }
  }

  resizeTimelineViewport(wrap) {
    if (this._middleScroll || !this.hooks.paused() || this.stepHoldMoving) return;
    this._syncPlayheadInset?.(wrap);
    const height = wrap.clientHeight;
    this._cachedTimelineHeight = height;
    let top = wrap.scrollTop;
    if (this.centerFollow === true && this.timelineFollow && !this.busy && !this.seeking &&
        !this._timelineScrollRaf && !this._scrollSeeking && !this._timelinePointerDown && !this._timelineTouchActive) {
      const total = this.timelineDisplayLength(this.session) + 1;
      top = this.applyCenterVisualPosition(wrap, this.session.frame, total, height) ?? top;
    }
    this.visibleTimelineRows(wrap, top, height);
  }

  syncPlaybackScroll(alpha = 0, direction = 0) {
    if (!this.active || !this.session || this.centerFollow !== true || this.busy || this.seeking || !this.timelineFollow || this._middleScroll) return;
    const wrap = this._timelineWrap?.isConnected ? this._timelineWrap : (this._timelineWrap = this.panelRoot?.querySelector?.('.tas-table-wrap'));
    if (!wrap) return;
    if (this._timelineScrollRaf) this.cancelSmoothTimelineScroll();
    const clamped = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 0));
    const total = this.timelineDisplayLength(this.session) + 1;
    const height = this._cachedTimelineHeight || (this._cachedTimelineHeight = wrap.clientHeight);
    const visualFrame = this.session.frame + (direction ? -direction * (1 - clamped) : clamped);
    const top = this.applyCenterVisualPosition(wrap, visualFrame, total, height, undefined, { fast: true });
    this._lastPlaybackScrollTop = top;
    this.visibleTimelineRows(wrap, top, height);
  }

  noteTimelineDrawerMotion() {
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    // The drawers are layout transitions (220ms). Keep idle replay/evaluation
    // and notification repaint out of the animation window until
    // the final size has committed. The game and transport are not paused.
    this.timelineDrawerQuietUntil = performance.now() + 260;
  }

  get timelineDrawerAnimating() { return performance.now() < (this.timelineDrawerQuietUntil ?? 0); }
  get timelineScrolling() { return !!this._timelineScrollRaf; }
  get middleTimelineScrolling() { return !!(this._middleScroll?.down || this._middleScroll?.pending); }

  beginMiddleTimelineScroll(wrap, event) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !this.active ||
        !this.session || this.busy || this.seeking || this.recording || this.recordingPending || this.dialogOpen) return;
    // Only observe: mouse default, pointer ownership, scroll speed and the
    // autoscroll glyph belong to the browser.
    if (this._middleScroll) {
      this.finishMiddleTimelineScroll(true);
      if (this.busy) return;
    }
    this.finishStepHold();
    this.cancelSmoothTimelineScroll();
    this.cancelScrollSeek();
    this.clearProgrammaticScrollGuard();
    this._thumbDragDirty = false;
    this.hideEvalPopover?.();
    this._middleScroll = { wrap, session: this.session, map: this.session.activeMapIndex,
      locked: this.centerFollow === true, pointerId: event.pointerId, down: true,
      lastTop: wrap.scrollTop, height: wrap.clientHeight, target: this.session.frame,
      pending: false, timer: 0, fade: 0, raf: 0 };
    this.setTimelineFastScroll(true);
    if (typeof requestAnimationFrame === 'function') {
      const state = this._middleScroll;
      const poll = () => {
        if (this._middleScroll !== state) return;
        this.observeMiddleTimelineScroll(state);
        if (this._middleScroll === state) state.raf = requestAnimationFrame(poll);
      };
      state.raf = requestAnimationFrame(poll);
    }
  }

  observeMiddleTimelineScroll(state) {
    if (!this.active || !state.wrap.isConnected || this.session !== state.session || this.session.activeMapIndex !== state.map) {
      this.finishMiddleTimelineScroll(false);
      return;
    }
    const wrap = state.wrap;
    const top = wrap.scrollTop;
    const height = state.height || wrap.clientHeight;
    if (Math.abs(top - state.lastTop) > .5) {
      state.lastTop = top;
      state.pending = true;
      this.timelineFollow = false;
      if (state.locked) {
        if (!this.hooks.paused()) this.hooks.pause(true);
        const playable = this.session.playableLength ?? this.session.length;
        const total = Math.max(this.session.length, playable) + 1;
        const preview = timelineScrubPosition(top, height, total, playable, this.session.frame);
        this._visualFrame = preview.frame;
        state.target = Math.round(preview.frame);
        this._positionPlayhead(preview.y);
      }
      this.deferNativeTimelineCommit(state);
      this.visibleTimelineRows(wrap, top, height);
    }
  }

  deferNativeTimelineCommit(state) {
    clearTimeout(state.timer);
    clearTimeout(state.fade);
    // Chromium emits scrollend for individual autoscroll ticks and may consume
    // Escape itself. A quiet window coalesces the native stream into one seek.
    state.timer = setTimeout(() => {
      if (this._middleScroll !== state || state.down) return;
      if (state.releaseEnds) this.finishMiddleTimelineScroll(true);
      else this.commitMiddleTimelineTarget(state);
    }, 180);
    state.fade = setTimeout(() => {
      if (this._middleScroll === state && !state.down) this.finishMiddleTimelineScroll(true);
    }, 4600);
  }

  onMiddleTimelineRelease(event) {
    const state = this._middleScroll;
    if (!state || event.button !== 1 || event.pointerId !== state.pointerId || !state.down) return;
    state.down = false;
    state.releaseEnds = state.pending;
    this.deferNativeTimelineCommit(state);
  }

  commitMiddleTimelineTarget(state) {
    if (!state.pending) return;
    state.pending = false;
    if (!state.locked || !this.active || this.busy || this.session !== state.session ||
        this.session.activeMapIndex !== state.map || state.target === this.session.frame) return;
    const target = state.target;
    // Keep the native viewport where the user left it while replay resolves.
    void this.run(() => this.withSeek(async options => {
      await this.session.seekAsync(target, options);
      this.afterSeek({ followTimeline: false });
      this.autoSave();
    }));
  }

  finishMiddleTimelineScroll(commit) {
    const state = this._middleScroll;
    if (!state) return;
    this._middleScroll = null;
    if (state.raf) cancelAnimationFrame(state.raf);
    clearTimeout(state.timer);
    clearTimeout(state.fade);
    this.setTimelineFastScroll(false);
    if (state.wrap?.isConnected) this.rememberViewPosition('timeline', state.wrap);
    if (commit) this.commitMiddleTimelineTarget(state);
  }

  onTimelineWheel(event, timeline) {
    if (this._middleScroll) this.finishMiddleTimelineScroll(true);
    if (this.centerFollow !== true) {
      this.timelineFollow = false;
      this.clearPlayheadMorph?.();
      this.cancelSmoothTimelineScroll();
      this.clearProgrammaticScrollGuard();
      return;
    }
    if (event.ctrlKey || event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    event.preventDefault();
    if (!this.session || this.recording || this.globalPreview || this.dialogOpen) return;
    if (this.busy && !this._scrollSeeking) return;
    if (!this.hooks.paused()) this.hooks.pause(true);
    this.hooks?.noteTimelineInteraction?.();
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    let stepFrames = 0;
    if (event.deltaMode === 1) {
      // Line-based wheel
      this._wheelDeltaAccum = 0;
      stepFrames = Math.sign(event.deltaY) * Math.max(1, Math.round(Math.abs(event.deltaY) / 3));
    } else if (event.deltaMode === 2) {
      // Page-based wheel
      this._wheelDeltaAccum = 0;
      const viewH = this._cachedTimelineHeight || (this._cachedTimelineHeight = timeline.clientHeight) || 300;
      stepFrames = Math.sign(event.deltaY) * Math.max(1, Math.floor(viewH / TIMELINE_ROW_HEIGHT));
    } else if (Math.abs(event.deltaY) >= 40) {
      // Standard notched mouse wheel (~100-120px per notch -> crisp 1 frame per notch)
      this._wheelDeltaAccum = 0;
      stepFrames = Math.sign(event.deltaY) * Math.max(1, Math.round(Math.abs(event.deltaY) / 100));
    } else {
      // High-precision smooth trackpad: accumulate fractional pixels cleanly per row height
      const prevAccum = this._wheelDeltaAccum ?? 0;
      const stale = now - (this._wheelLastTs ?? 0) > 180;
      const reversed = prevAccum !== 0 && Math.sign(prevAccum) !== Math.sign(event.deltaY);
      let accum = (stale || reversed ? 0 : prevAccum) + event.deltaY;
      stepFrames = Math.trunc(accum / TIMELINE_ROW_HEIGHT);
      this._wheelDeltaAccum = accum - stepFrames * TIMELINE_ROW_HEIGHT;
    }
    this._wheelLastTs = now;
    if (!stepFrames) return;
    const length = this.session.playableLength ?? this.session.length ?? 0;
    const base = this._glideTargetFrame ?? this._scrollSeekTarget ?? this.session.frame;
    const nextTarget = Math.min(length, Math.max(0, base + stepFrames));
    this.timelineFollow = true;
    this.glideToFrame(timeline, nextTarget, { wheel: true });
    if (nextTarget !== this.session.frame) this.queueScrollSeek(nextTarget);
  }

  onTimelineScroll(timeline) {
    if (!this.active || this._startupViewportRestore) return;
    if (this._middleScroll?.wrap === timeline) { this.observeMiddleTimelineScroll(this._middleScroll); return; }
    const anchor = this._hoverTipAnchor;
    this.hideEvalPopover?.();
    // A programmatic scroll can leave the same frame badge under the pointer with no new pointerover.
    if (anchor && timeline.contains(anchor)) this.scheduleEvalPopover(anchor);
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    const userDragging = !!(this._timelinePointerDown || this._timelineTouchActive);
    const programmatic = !userDragging && (
      !!this._timelineScrollRaf ||
      !this.hooks?.paused?.() ||
      now < (this._programmaticScrollUntil ?? 0) ||
      (this._expectedScrollTop != null &&
       Math.abs(timeline.scrollTop - this._expectedScrollTop) <= 2 &&
       (now - (this._expectedScrollAt ?? 0)) < 350)
    );
    if (!programmatic) this.hooks?.noteTimelineInteraction?.();
    if (programmatic) {
      if (!this.hooks?.paused?.() || this._timelineScrollRaf) return;
      this.visibleTimelineRows(timeline);
      return;
    }
    if (this.centerFollow !== true) {
      if (this._freeScrollTop != null && now > (this._freeScrollTs ?? 0)) {
        const dt = (now - this._freeScrollTs) / 1000;
        if (dt > 0.001 && dt < 0.12) {
          this._freeScrollVel = (timeline.scrollTop - this._freeScrollTop) / dt;
        } else {
          this._freeScrollVel = 0;
        }
      }
      this._freeScrollTop = timeline.scrollTop;
      this._freeScrollTs = now;
      this.timelineFollow = false;
      this.clearPlayheadMorph?.();
      this.refreshRows(true);
      this.hooks.intentWake?.();
      return;
    }
    if (!this.session || this.recording || this.globalPreview || this.dialogOpen || (this.busy && !this._scrollSeeking)) {
      this.refreshRows(true);
      return;
    }
    if (!this.hooks.paused()) this.hooks.pause(true);
    this.cancelSmoothTimelineScroll();
    const playable = this.session.playableLength ?? this.session.length ?? 0;
    const total = Math.max(this.session.length ?? 0, playable) + 1;
    const scrub = timelineScrubPosition(timeline.scrollTop, timeline.clientHeight, total, playable, this.session.frame);
    const target = Math.round(scrub.frame);
    this._visualFrame = target;
    this._thumbDragDirty = true;
    this._positionPlayhead(scrub.y);
    this.refreshRows(true, timeline.scrollTop, timeline.clientHeight);
    if (target !== this.session.frame && target !== this._scrollSeekTarget) {
      this.queueScrollSeek(target);
    }
  }

  queueScrollSeek(target) {
    this.hooks?.noteTimelineInteraction?.();
    if (this._scrollIntentWakeTimer) {
      clearTimeout(this._scrollIntentWakeTimer);
      this._scrollIntentWakeTimer = 0;
    }
    this._scrollSeekTarget = target;
    if (this._scrollSeekLoop) {
      const active = this._scrollSeekActive;
      const start = this._scrollSeekStart;
      // Let same-direction further seeks finish forward (building checkpoints) instead of
      // abort-rolling back on every wheel notch and causing a live-lock!
      const sameDirFurther = active != null && start != null && (
        (active > start && target > active) ||
        (active < start && target < active)
      );
      if (active !== target && !sameDirFurther) this._scrollSeekController?.abort();
      return;
    }
    this._scrollSeeking = true;
    let settled = false;
    let lastPaintAt = 0;
    const loop = (async () => {
      try {
        while (this._scrollSeekTarget != null && this.session && !this.session.disposed && !this.recording) {
          this.hooks?.noteTimelineInteraction?.();
          const goal = this._scrollSeekTarget;
          this._scrollSeekTarget = null;
          if (goal === this.session.frame) continue;
          const start = this.session.frame;
          this._scrollSeekStart = start;
          this._scrollSeekActive = goal;
          const controller = this._scrollSeekController = new AbortController();
          try {
            if (goal === start + 1 && typeof this.session.replayStep === 'function') {
              this.session.replayStep({ roundOnly: true });
            } else if (goal === start - 1 && typeof this.session.stepBack === 'function') {
              this.session.stepBack({ roundOnly: true });
            } else {
              await this.session.seekAsync(goal, { signal: controller.signal });
            }
            if (controller.signal.aborted) continue;
            this.resetFrameOverwriteEdit?.();
            this.mousePad = null;
            this.clearKeyboard({ keepFrameQueue: true });
            const now = typeof performance !== 'undefined' ? performance.now() : 0;
            // Coalesce intermediate DOM/canvas paints when another wheel target is already queued within one display frame.
            if (this._scrollSeekTarget != null && now - lastPaintAt < 16) continue;
            lastPaintAt = now;
            this.syncGeneratorPickers();
            this.refreshFrameView(true);
            this.hooks?.paintNow?.();
          } catch (error) {
            if (!controller.signal.aborted || error?.name !== 'AbortError') {
              console.error('Timeline scroll seek failed', error);
              break;
            }
          }
        }
      } finally {
        settled = true;
        this._scrollSeeking = false;
        this._scrollSeekActive = null;
        this._scrollSeekStart = null;
        this._scrollSeekController = null;
        this._scrollSeekLoop = null;
        const nowTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        this._suppressPreviewUntil = nowTs + 190;
        if (this.session && !this.session.disposed) {
          this.syncGeneratorPickers();
          this.refreshFrameView(false);
          this.hooks?.paintNow?.();
        }
        if (this._scrollIntentWakeTimer) clearTimeout(this._scrollIntentWakeTimer);
        this._scrollIntentWakeTimer = setTimeout(() => {
          this._scrollIntentWakeTimer = 0;
          this._suppressPreviewUntil = 0;
          if (this.active && this.session && !this.session.disposed && !this._scrollSeeking && !this._timelineScrollRaf) {
            const cur = this.session.frame;
            const compiled = typeof this.session.mapCompiledFrames === 'function'
              ? this.session.mapCompiledFrames(this.session.activeMapIndex) : Infinity;
            if (cur >= compiled) this.refreshFrameView(false);
            this.hooks?.intentWake?.();
          }
        }, 180);
        const wrap = this._timelineWrap?.isConnected ? this._timelineWrap : this.panelRoot?.querySelector?.('.tas-table-wrap');
        if (wrap && this._thumbDragDirty && !this._timelinePointerDown && !this._timelineTouchActive && this.centerFollow === true && this.session) {
          this._thumbDragDirty = false;
          this.glideToFrame(wrap, this.session.frame);
        }
      }
    })();
    if (!settled) this._scrollSeekLoop = loop;
  }

  cancelSmoothTimelineScroll({ preserveFreeJump = false } = {}) {
    if (this._timelineScrollRaf) {
      cancelAnimationFrame(this._timelineScrollRaf);
      this._timelineScrollRaf = 0;
    }
    this._scrollMotion = null;
    this._scrollVel = 0;
    this._timelineScrollTarget = null;
    this._glideTargetFrame = null;
    this._glideScrollTop = null;
    this._timelineScrollLastTs = 0;
    this._timelineScrollAnim = null;
    this.setTimelineFastScroll(false);
    if (!preserveFreeJump) this.setFreeTimelineJumping?.(false);
  }

  smoothScrollTimeline(wrap, target, { instant = false, playback = false } = {}) {
    if (!wrap) return;
    if (instant || typeof requestAnimationFrame !== 'function' || Math.abs(target - wrap.scrollTop) < 0.75) {
      this.cancelSmoothTimelineScroll();
      this.setTimelineScrollTop(wrap, target);
      return;
    }
    if (playback) {
      if (this._scrollMotion?.kind === 'free-playback' && this._timelineScrollRaf) {
        this._scrollMotion.targetScroll = target;
        this._timelineScrollTarget = target;
        return;
      }
      this.cancelSmoothTimelineScroll();
      const motion = {
        kind: 'free-playback',
        targetScroll: target,
        scrollPos: wrap.scrollTop,
        lastTs: performance.now(),
      };
      this._scrollMotion = motion;
      this._timelineScrollTarget = target;
      this._timelineScrollMode = 'playback';
      this._timelineScrollLastTs = motion.lastTs;
      const step = () => {
        if (this._scrollMotion !== motion) return;
        const el = this.panelRoot?.querySelector?.('.tas-table-wrap');
        if (!el || motion.targetScroll == null) {
          this.cancelSmoothTimelineScroll();
          return;
        }
        const now = performance.now();
        const dt = Math.min(0.08, Math.max(0.004, (now - (motion.lastTs || now)) / 1000));
        motion.lastTs = now;
        const diff = motion.targetScroll - motion.scrollPos;
        if (Math.abs(diff) <= 0.75) {
          const finalTop = motion.targetScroll;
          this.cancelSmoothTimelineScroll();
          const committed = this.setTimelineScrollTop(el, finalTop) ?? finalTop;
          this.visibleTimelineRows(el, committed, el.clientHeight);
          return;
        }
        const alpha = 1 - Math.exp(-dt * 20);
        motion.scrollPos += diff * alpha;
        const committed = this.setTimelineScrollTop(el, motion.scrollPos) ?? motion.scrollPos;
        this.visibleTimelineRows(el, committed, el.clientHeight);
        this._timelineScrollRaf = requestAnimationFrame(step);
      };
      this._timelineScrollRaf = requestAnimationFrame(step);
      return;
    }
    if (this._scrollMotion?.kind === 'free-ease' && this._timelineScrollRaf &&
        Math.abs(this._scrollMotion.endScroll - target) < 1) {
      return; // Keep existing ease-out untouched across background UI refreshes!
    }
    const carryVel = Number.isFinite(this._scrollVel) ? this._scrollVel : 0;
    const startScroll = Number.isFinite(this._scrollMotion?.scrollPos) ? this._scrollMotion.scrollPos : wrap.scrollTop;
    const dist = Math.abs(target - startScroll);
    const hidePlayhead = this.centerFollow !== true && dist >= TIMELINE_ROW_HEIGHT;
    this.cancelSmoothTimelineScroll({ preserveFreeJump: hidePlayhead });
    if (hidePlayhead) this.setFreeTimelineJumping?.(true);
    const now0 = performance.now();
    const omega = Math.max(12, Math.min(28, 28 / (1 + Math.sqrt(dist) / 68)));
    const maxDuration = Math.min(520, Math.max(240, 190 + Math.sqrt(dist) * 4.2));
    const cachedHeight = wrap.clientHeight;
    const motion = {
      kind: 'free-ease',
      scrollPos: startScroll,
      endScroll: target,
      vel: carryVel,
      omega,
      maxDuration,
      startTs: now0,
      firstTick: true,
      lastTs: now0,
      height: cachedHeight,
      hidePlayhead,
    };
    this._scrollMotion = motion;
    this._scrollVel = carryVel;
    this._timelineScrollTarget = target;
    this._timelineScrollMode = 'ease';
    this._timelineScrollAnim = { startTop: startScroll, target, startTs: now0 };
    this.setTimelineFastScroll(true);
    const step = (rafTs) => {
      if (this._scrollMotion !== motion) return;
      const el = this.panelRoot?.querySelector?.('.tas-table-wrap');
      if (!el) {
        this.cancelSmoothTimelineScroll();
        return;
      }
      const now = Number.isFinite(rafTs) ? rafTs : performance.now();
      if (motion.firstTick) {
        motion.firstTick = false;
        if (Number.isFinite(rafTs) && (now - motion.startTs) > 24) {
          motion.startTs = now - 16;
          motion.lastTs = now - 16;
        }
      }
      const dt = Math.min(0.08, Math.max(0.001, (now - motion.lastTs) / 1000));
      motion.lastTs = now;
      const x0 = motion.scrollPos - motion.endScroll;
      const v0 = motion.vel;
      const e = Math.exp(-motion.omega * dt);
      const c = v0 + motion.omega * x0;
      const x1 = (x0 + c * dt) * e;
      const v1 = (v0 - motion.omega * c * dt) * e;
      motion.scrollPos = motion.endScroll + x1;
      motion.vel = v1;
      this._scrollVel = v1;
      const height = motion.height || el.clientHeight;
      if ((Math.abs(x1) <= 0.5 && Math.abs(v1) <= 18) || (now - motion.startTs) >= motion.maxDuration) {
        const finalTop = motion.endScroll;
        const revealOnLand = !!motion.hidePlayhead;
        this.cancelSmoothTimelineScroll({ preserveFreeJump: revealOnLand });
        const committed = this.setTimelineScrollTop(el, finalTop) ?? finalTop;
        this.visibleTimelineRows(el, committed, height);
        if (revealOnLand) {
          const shell = typeof document !== 'undefined' ? this.$?.('tas-timeline-shell') : null;
          if (shell?.dataset?.freeJumping === '1') {
            void shell.offsetWidth;
            delete shell.dataset.freeJumping;
          }
        }
        this.rememberViewPosition('timeline', el);
        return;
      }
      const maxScroll = Math.max(0, (this.timelineView?.total ?? 1) * TIMELINE_ROW_HEIGHT - height);
      const committed = this.setTimelineScrollTop(el, motion.scrollPos, { maxScroll }) ?? motion.scrollPos;
      this.visibleTimelineRows(el, committed, height);
      this._timelineScrollRaf = requestAnimationFrame(step);
    };
    this._timelineScrollRaf = requestAnimationFrame(step);
  }

  refreshFrameView(playback, finishingSeek = false) {
    const session = this.session;
    const frame = session?.frame ?? 0;
    const length = session?.playableLength ?? session?.length ?? 0;
    const wrap = this._timelineWrap?.isConnected ? this._timelineWrap : (this._timelineWrap = this.panelRoot.querySelector('.tas-table-wrap'));
    const playingFast = !!(playback && !this.hooks?.paused?.() && this.centerFollow === true && this._cachedTimelineHeight > 0);
    const height = playingFast ? this._cachedTimelineHeight : (this._cachedTimelineHeight = wrap.clientHeight);
    let scrollTop = playingFast ? (this._lastPlaybackScrollTop ?? wrap.scrollTop) : wrap.scrollTop;
    const total = this.timelineDisplayLength(session) + 1;
    if (session && height && this._restoreTimelineTop != null) {
      if (this.centerFollow === true) {
        this._restoreTimelineTop = null;
      } else {
        const restored = Math.min(this._restoreTimelineTop, Math.max(0, total * TIMELINE_ROW_HEIGHT - height));
        this._visualFrame = frame;
        this.refreshRows(false, restored, height); // Establish spacers & fresh visible rows before writing scrollTop.
        scrollTop = this.setTimelineScrollTop(wrap, restored) ?? restored;
        this._positionPlayhead(frame * TIMELINE_ROW_HEIGHT - scrollTop);
        this._restoreTimelineTop = null;
      }
    }
    const mapId = session?.maps?.[session.activeMapIndex]?.id ?? null;
    const mapSwitched = this._lastScrollMapId !== null && mapId !== this._lastScrollMapId;
    this._lastScrollMapId = mapId;
    const wasHidden = !this._lastWrapHeight && height > 0;
    if (height > 0) this._lastWrapHeight = height;
    const snapNow = mapSwitched || wasHidden || !!this._snapTimelineNext;
    if (height > 0 && this._snapTimelineNext) this._snapTimelineNext = false;
    const centerLocked = this.centerFollow === true;
    this.syncGeneratorPickers();
    this.refreshGlobal(playback);
    const frameField = this.$('tas-frame');
    if (frameField.dataset?.framePreview !== '1' && (document.activeElement !== frameField || this.busy || finishingSeek)) {
      if (frameField.value !== String(frame)) frameField.value = frame;
      if (frameField.getAttribute?.('aria-valuenow') !== String(frame)) frameField.setAttribute?.('aria-valuenow', frame);
    }
    if (frameField.getAttribute?.('aria-valuemax') !== String(length)) {
      frameField.setAttribute?.('aria-valuemax', length);
      frameField.style?.setProperty?.('--frame-digits', Math.max(2, String(length).length));
    }
    const lengthField = this.$('tas-length');
    const lengthText = String(length);
    if (lengthField.textContent !== lengthText) lengthField.textContent = lengthText;
    const roundRange = this.$?.('tas-round-range');
    const roundTrack = this.$?.('tas-round-track');
    if (roundRange && roundTrack) {
      const roundPending = this.roundSeekTarget != null;
      const disabled = (this.busy && !roundPending) || !session || length <= 0;
      if (roundRange.disabled !== disabled) roundRange.disabled = disabled;
      if (roundRange.max !== String(length)) roundRange.max = length;
      if (!this.roundPreview) {
        const shownFrame = roundPending ? Math.min(length, Math.max(0, this.roundSeekTarget)) : frame;
        if (roundRange.value !== String(shownFrame)) roundRange.value = shownFrame;
        const pct = length > 0 ? Math.min(100, Math.max(0, 100 * shownFrame / length)) : 0;
        const mode = (playback || snapNow || this.stepHoldMoving) ? 'playback' : 'click';
        this.setScrubProgress(roundTrack, pct, mode);
      }
    }
    for (const [id, disabled] of [['tas-first', frame === 0], ['tas-back', frame === 0], ['tas-end', frame === length]]) {
      const button = this.$(id), value = this.busy || disabled;
      if (button.disabled !== value) button.disabled = value;
    }
    if (mapSwitched) this._suppressDeckAnimOnce = true;
    this.refreshKeypad(playback);
    this.refreshRoundInfo(playback);
    this.refreshQuickAdvance(playback);
    if (centerLocked) {
      const activeScrollSeek = this._scrollSeeking && !this._scrollSeekController?.signal?.aborted;
      const activeLockSameFrame = this._scrollMotion?.kind === 'lock' && this._scrollMotion.targetFrame === frame;
      if (this._middleScroll || activeScrollSeek || activeLockSameFrame || (playback && (!this.hooks?.paused?.() || this.stepHoldMoving))) {
        // Active wheel/thumb seek, in-flight lock-acquire transition, or 60fps playback already owns scroll & playhead.
        this.refreshRows(playback, scrollTop, height);
      } else if (this.timelineFollow) {
        const instant = snapNow || typeof requestAnimationFrame !== 'function';
        const animatePlayhead = mapSwitched && !wasHidden && !this._startupViewportRestore && !playback;
        this.glideToFrame(wrap, frame, { instant, animatePlayhead, playback });
      } else {
        this.refreshRows(playback, scrollTop, height);
      }
      return;
    }
    let target = scrollTop;
    if (this.timelineFollow) {
      const visible = Math.max(TIMELINE_ROW_HEIGHT, height);
      const maxScroll = Math.max(0, total * TIMELINE_ROW_HEIGHT - visible);
      const rowTop = frame * TIMELINE_ROW_HEIGHT;
      const centered = Math.min(maxScroll, Math.max(0, rowTop - (visible - TIMELINE_ROW_HEIGHT) / 2));
      if (rowTop < scrollTop || rowTop + TIMELINE_ROW_HEIGHT > scrollTop + visible) {
        target = centered;
      }
    }
    if (target !== scrollTop) {
      const instant = snapNow || typeof requestAnimationFrame !== 'function';
      if (instant) {
        this.setFreeTimelineJumping?.(false);
        this.refreshRows(playback, target, height);
        this.smoothScrollTimeline(wrap, target, { instant: true });
      } else {
        const isFreeJump = !(playback || this.recording) && Math.abs(target - scrollTop) >= TIMELINE_ROW_HEIGHT;
        if (isFreeJump) this.setFreeTimelineJumping?.(true);
        this.refreshRows(playback, scrollTop, height);
        this.smoothScrollTimeline(wrap, target, { instant: false, playback: !!(playback || this.recording) });
      }
    } else {
      if (this._scrollMotion?.kind !== 'free-ease') this.setFreeTimelineJumping?.(false);
      this.refreshRows(playback, scrollTop, height);
    }
  }

  refreshKeypad(playback) {
    if (playback && this.deckOpen === false) return;
    const setHtml = (el, html) => {
      if (!el) return;
      if (el.dataset) {
        if (el.dataset.htmlSig === html) return;
        el.dataset.htmlSig = html;
      }
      el.innerHTML = html;
    };
    const setText = (el, text) => {
      if (!el) return;
      if (el.dataset) delete el.dataset.htmlSig;
      if (el.textContent !== text) el.textContent = text;
    };
    const session = this.session, w = this.words;
    const zh = this.language === 'zh';
    const seat = this.inputSeat();
    const rawMask = session ? this.padInput()[seat] : 0;
    const ended = !!session?.roundEnded;
    const controller = session ? this.currentControllers()[seat] : '';
    const previewBlocked = this._scrollSeeking || ((this._suppressPreviewUntil ?? 0) > (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    const mask = session ? (this.resolvedMask(rawMask, seat, session.frame, !playback && !previewBlocked && !ended && !this.busy) ?? 0) : 0;
    const showPadAssist = !!(this.assist?.render && this.assist.surfaces?.pad);
    const intent = showPadAssist && this.visibleIntent(session?.frame, seat, mask);
    const pending = !!session && session.frame === session.length && session.activeMapIndex === session.maps.length - 1 &&
      session.markers?.settlement == null && !session.roundEnded;
    const score = intent ? this.frameScore(session.frame, seat, mask, pending) : null;
    const evalEntry = (showPadAssist && this.assist.surfaces?.score !== false && session)
      ? session.intentAt?.(session.frame, seat) : null;
    const nextEvalEntry = (!pending && session) ? (session.intentAt?.(session.frame + 1, seat) ?? null) : null;
    const split = score?.move && score?.fire
      ? { move: score.move, fire: score.fire, winProb: score.winProb, nextWinProb: score.nextWinProb, winDelta: score.winDelta }
      : (evalEntry?.logits ? evaluateMovementAndFire(evalEntry, mask, nextEvalEntry) : null);
    const actionable = !!session && !this.busy && !this.recording && !ended;
    const actualMove = Math.floor(r21MaskToAction(mask & 31) / 2);
    const actualFire = (mask & 16) ? 1 : 0;
    const splitKey = split ? `${split.move.index}:${split.move.score}:${split.move.tier}:${split.fire.score}:${split.fire.grade}:${Math.round(split.fire.prob * 100)}` : '';
    const seatRed = this.isRedSeat(seat);
    const padKey = `${seat}/${seatRed ? 'r' : 'b'}/${rawMask}/${mask}/${controller}/${showPadAssist ? '1' : '0'}/${this.assist?.surfaces?.score !== false ? '1' : '0'}/${this.assist?.mode ?? 'frame'}/${this.assistKey(intent, `${actionable ? '1' : '0'}/${score?.score ?? ''}/${score?.grade ?? ''}/${splitKey}/${intent?.rollout ? 'r' : ''}`)}`;
    if (playback && this.displayedPadMask === padKey && this.displayedPadEnded === ended) return;
    this.displayedPadMask = padKey;
    this.displayedPadEnded = ended;
    const keypad = this.panelRoot.querySelector('.tas-keypad');
    if (keypad) {
      keypad.classList.toggle('tas-red', seatRed);
      // A temporarily unavailable eval should not move the controls.
      keypad.dataset.assistCentered = showPadAssist && this.effectiveIntentSourceId(seat) !== 'off' ? '0' : '1';
      keypad.setAttribute('aria-label', `${this.seatRoleName(seat)} · ${zh ? '当前帧走位 9 档与独立射击评价' : 'Current frame 9-tier move & fire evaluation'}`);
    }
    this.updateIntentBadge(this.$('tas-pad-intent'), intent, { surface: 'pad', showKeys: true, actionable, score });
    const isAi = !!session && this.isAiSeat(seat);
    const takeover = (rawMask & TAS_OVERRIDE_BIT) !== 0 && !sessionRecordedHybrid(session.config, seat, rawMask);
    const override = this.$('tas-override');
    if (override) {
      override.hidden = this.isReadOnlyRecording() || !(isAi && takeover);
      override.disabled = !isAi || this.busy || this.recording || ended;
      override.textContent = takeover ? w.resumeAi : '';
      override.dataset.takeover = String(takeover);
    }

    // 1) Update 3×3 Movement Evaluation Matrix (monochrome green opacity + natural language tiers).
    const moveDisabled = !session || this.busy || this.recording || ended;
    const intentMove = intent?.kind === 'hint' ? Math.floor(r21MaskToAction(intent.mask & 31) / 2) : -1;
    const matrix = this.$('tas-move-matrix');
    if (matrix) {
      matrix.dataset.scored = split ? '1' : '0';
      if (this._moveMatrixEl !== matrix) {
        this._moveMatrixEl = matrix;
        this._moveMatrixButtons = [...matrix.querySelectorAll('[data-move-combo]')].map(button => ({
          button,
          idx: Number(button.dataset.moveCombo),
          wordEl: button.querySelector('.tas-move-tier-word'),
          scoreEl: button.querySelector('.tas-move-score'),
          fireReqEl: button.querySelector('.tas-move-fire-req'),
        }));
        this._padBitButtons = [...this.panelRoot.querySelectorAll('[data-pad-bit]')].map(button => ({
          button,
          bit: Number(button.dataset.padBit),
        }));
        this._seatSelectButtons = [...this.panelRoot.querySelectorAll('[data-seat-select]')].map(button => ({
          button,
          target: Number(button.dataset.seatSelect),
        }));
      }
      for (const { button, idx, wordEl, scoreEl, fireReqEl } of this._moveMatrixButtons) {
        const combo = split?.move?.combos?.[idx] ?? null;
        const def = MOVE_COMBOS[idx];
        const pressed = idx === actualMove;
        button.disabled = moveDisabled;
        button.setAttribute('aria-pressed', String(pressed));
        if (combo) {
          button.dataset.moveTier = String(combo.tier);
          button.dataset.bestMove = combo.isBest ? '1' : '0';
          delete button.dataset.fireReq;
          button.classList.toggle('tas-assist-ghost', combo.isBest && !pressed);
          if (fireReqEl) fireReqEl.textContent = '';
          if (wordEl) wordEl.textContent = zh ? combo.zh : combo.en;
          if (scoreEl) scoreEl.textContent = String(combo.score);
          if (!playback) {
            button.dataset.tipHead = zh
              ? `${def.zh} · 走位${combo.zh} ${combo.score}分`
              : `${def.en} · Move ${combo.en} ${combo.score}`;
            button.dataset.tipKeys = zh ? `小键盘 ${idx + 1}` : `Num ${idx + 1}`;
            const capNote = combo.bestCapped
              ? (zh ? `\n当前局面极度被动（胜率仅 ${Math.round((split.winProb ?? 0) * 100)}%），此招为相对最优解`
                : `\nDesperate position (${Math.round((split.winProb ?? 0) * 100)}% win); best available option`)
              : '';
            button.dataset.tipBody = (zh
              ? `走位第 ${combo.rank} / 9 位 · 开火倾向 ${Math.round(combo.fireProb * 100)}%`
              : `Move rank ${combo.rank} / 9 · Fire prob ${Math.round(combo.fireProb * 100)}%`) + capNote;
          }
        } else {
          delete button.dataset.moveTier;
          button.dataset.bestMove = '0';
          delete button.dataset.fireReq;
          button.classList.toggle('tas-assist-ghost', idx === intentMove && !pressed);
          if (fireReqEl) fireReqEl.textContent = '';
          if (wordEl) wordEl.textContent = '';
          if (scoreEl) scoreEl.textContent = '';
          if (!playback) {
            button.dataset.tipHead = zh ? def.zh : def.en;
            button.dataset.tipKeys = zh ? `小键盘 ${idx + 1}` : `Num ${idx + 1}`;
            button.dataset.tipBody = '';
          }
        }
      }
    }
    const moveSummary = this.$('tas-move-summary');
    if (moveSummary) {
      if (split?.move) {
        const mv = split.move;
        moveSummary.hidden = false;
        moveSummary.dataset.moveTier = String(mv.tier);
        delete moveSummary.dataset.fireMismatch;
        const label = zh ? `走位 ${mv.arrow} · ${mv.zh}` : `Move ${mv.arrow} · ${mv.en}`;
        setHtml(moveSummary, `<span>${label}</span> <b class="tas-score-number">${mv.score}</b>${zh ? '分' : ''}`);
      } else {
        const def = MOVE_COMBOS[actualMove];
        moveSummary.hidden = false;
        delete moveSummary.dataset.moveTier;
        delete moveSummary.dataset.fireMismatch;
        setText(moveSummary, zh ? `当前 ${def.zh}` : `Now ${def.en}`);
      }
    }

    // 2) Update Separate 2-State Fire Evaluation Pair (Hold vs Fire in monochrome green opacity).
    const fireBadge = this.$('tas-fire-badge');
    const fireMeter = this.$('tas-fire-meter');
    const fireOffBtn = this.$('tas-fire-off');
    const fireOnBtn = this.$('tas-fire-on');
    const fireOffWord = this.$('tas-fire-off-word');
    const fireOffScore = this.$('tas-fire-off-score');
    const fireOnWord = this.$('tas-fire-on-word');
    const fireOnScore = this.$('tas-fire-on-score');
    const firePair = this.$('tas-fire-pair');
    const fireTierFromScore = (val) => (val >= 98 ? 1 : val >= 85 ? 2 : val >= 68 ? 4 : val >= 48 ? 6 : val >= 25 ? 8 : 9);

    if (firePair) firePair.dataset.scored = split?.fire ? '1' : '0';
    if (fireOffBtn && fireOnBtn) {
      fireOffBtn.disabled = moveDisabled;
      fireOnBtn.disabled = moveDisabled;
      fireOffBtn.setAttribute('aria-pressed', String(!actualFire));
      fireOnBtn.setAttribute('aria-pressed', String(!!actualFire));
      if (split?.fire) {
        const f = split.fire;
        const offC = f.choices.off;
        const onC = f.choices.on;
        const firePct = Math.round(f.prob * 100);
        const holdPct = 100 - firePct;
        fireOffBtn.dataset.moveTier = String(fireTierFromScore(offC.score));
        fireOnBtn.dataset.moveTier = String(fireTierFromScore(onC.score));
        const strongPref = Math.abs(f.delta) >= 0.6 || (f.choices.off.score < 85 || f.choices.on.score < 85);
        fireOffBtn.dataset.bestMove = strongPref && f.preferred === 0 ? '1' : '0';
        fireOnBtn.dataset.bestMove = strongPref && f.preferred === 1 ? '1' : '0';
        if (fireOffWord) fireOffWord.textContent = zh ? offC.zh : offC.en;
        if (fireOffScore) fireOffScore.textContent = String(offC.score);
        if (fireOnWord) fireOnWord.textContent = zh ? onC.zh : onC.en;
        if (fireOnScore) fireOnScore.textContent = String(onC.score);
        if (!playback) {
          fireOffBtn.dataset.tipHead = zh ? `停火 · ${offC.reasonZh} ${offC.score}分` : `Hold · ${offC.reasonEn} ${offC.score}`;
          fireOffBtn.dataset.tipBody = zh ? `当前走位下停火倾向 ${holdPct}%` : `Hold probability ${holdPct}% for current move`;
          fireOnBtn.dataset.tipHead = zh ? `开火 · ${onC.reasonZh} ${onC.score}分` : `Fire · ${onC.reasonEn} ${onC.score}`;
          fireOnBtn.dataset.tipKeys = zh ? '空格 / 小键盘 +' : 'Space / Num +';
          fireOnBtn.dataset.tipBody = zh ? `当前走位下开火倾向 ${firePct}%` : `Fire probability ${firePct}% for current move`;
        }
      } else {
        delete fireOffBtn.dataset.moveTier;
        delete fireOnBtn.dataset.moveTier;
        const wantFire = intent ? !!(intent.mask & 16) : null;
        fireOffBtn.dataset.bestMove = wantFire === false && actualFire ? '1' : '0';
        fireOnBtn.dataset.bestMove = wantFire === true && !actualFire ? '1' : '0';
        if (fireOffWord) fireOffWord.textContent = '';
        if (fireOffScore) fireOffScore.textContent = '';
        if (fireOnWord) fireOnWord.textContent = '';
        if (fireOnScore) fireOnScore.textContent = '';
        if (!playback) {
          fireOffBtn.dataset.tipHead = zh ? '停火' : 'Hold fire';
          fireOffBtn.dataset.tipBody = '';
          fireOnBtn.dataset.tipHead = zh ? '开火' : 'Fire';
          fireOnBtn.dataset.tipKeys = zh ? '空格 / 小键盘 +' : 'Space / Num +';
          fireOnBtn.dataset.tipBody = '';
        }
      }
    }
    if (fireBadge) {
      if (split?.fire) {
        const f = split.fire;
        fireBadge.hidden = false;
        fireBadge.dataset.moveTier = String(fireTierFromScore(f.score));
        fireBadge.dataset.fireGrade = f.grade;
        setHtml(fireBadge, `<span>${zh ? f.reasonZh : f.reasonEn}</span> <b class="tas-score-number">${f.score}</b>${zh ? '分' : ''}`);
      } else if (intent) {
        const wantFire = !!(intent.mask & 16);
        fireBadge.hidden = false;
        fireBadge.dataset.moveTier = wantFire === !!actualFire ? '1' : '6';
        delete fireBadge.dataset.fireGrade;
        setText(fireBadge, wantFire === !!actualFire
          ? (zh ? '与建议一致' : 'Matches AI')
          : (wantFire ? (zh ? '建议开火' : 'Suggest fire') : (zh ? '建议停火' : 'Suggest hold')));
      } else {
        fireBadge.hidden = true;
        setText(fireBadge, '');
        delete fireBadge.dataset.moveTier;
        delete fireBadge.dataset.fireGrade;
      }
    }
    if (fireMeter) {
      const probLabel = this.$('tas-fire-prob-label');
      const fill = this.$('tas-fire-bar-fill');
      fireMeter.hidden = false;
      if (split?.fire) {
        const f = split.fire;
        const pct = Math.round(f.prob * 100);
        const preferredPct = Math.max(pct, 100 - pct);
        fireMeter.dataset.empty = '0';
        if (probLabel) {
          const caption = pct >= 50
            ? (zh ? '当前走位开火倾向' : 'Fire prob')
            : (zh ? '当前走位停火倾向' : 'Hold prob');
          setHtml(probLabel, `${caption} <b class="tas-percent-number">${preferredPct}%</b>`);
        }
        if (fill) fill.style.width = `${preferredPct}%`;
      } else {
        fireMeter.dataset.empty = '1';
        if (probLabel) {
          setText(probLabel, this.assist?.render && this.assist.surfaces?.score !== false
            ? (zh ? '射击倾向待计算' : 'Fire prob pending')
            : (zh ? '权重评分已关闭' : 'Weight score off'));
        }
        if (fill) fill.style.width = '0%';
      }
    }

    // 3) Update bottom Verdict & Apply strip inside right column (fixed single-row height).
    const detail = this.$('tas-tactical-detail');
    if (detail) {
      const srcName = this.effectiveIntentSourceName(seat);
      const rolloutPill = intent?.rollout
        ? `<span class="tas-rollout-pill">${zh ? '连续' : 'Chain'}</span>`
        : '';
      if (!this.assist?.render) {
        setHtml(detail, `<span class="tas-tactical-muted">${zh ? '操作辅助已隐藏（Shift+I 开启）' : 'Assist hidden (Shift+I)'}</span>`);
      } else if (!this.assist.surfaces?.pad) {
        setHtml(detail, `<span class="tas-tactical-muted">${zh ? '操作面板辅助已关闭' : 'Deck assist off'}</span>`);
      } else if (split) {
        if (score) {
          const gMeta = gradeMeta(score.grade);
          const gLabel = score.grade === 'best' && score.bestCapped
            ? (zh ? '最优' : 'Top')
            : (zh ? gMeta.zh : gMeta.en);
          const overall = `<span class="tas-verdict-grade" data-grade="${score.grade}"><span>${zh ? '总评' : 'Overall'}</span><strong>${gLabel}</strong><b class="tas-score-number">${score.score}</b></span>`;
          setHtml(detail, `<span class="tas-verdict-context"><span class="tas-tactical-source">${srcName}</span>${rolloutPill}${overall}</span>`);
        } else {
          const movePart = `<span class="tas-tactical-summary">${zh ? `走位 <b>${split.move.rank}/9</b>` : `Move <b>${split.move.rank}/9</b>`}</span>`;
          setHtml(detail, `<span class="tas-verdict-context"><span class="tas-tactical-source">${srcName}</span>${rolloutPill}${movePart}</span>`);
        }
      } else if (intent) {
        setHtml(detail, `<span class="tas-tactical-source">${srcName}</span>${rolloutPill}<span class="tas-tactical-muted">${zh ? '仅推荐按键' : 'Keys only'}</span>`);
      } else if (this.effectiveIntentSourceId(seat) === 'off') {
        setHtml(detail, `<span class="tas-tactical-muted">${zh ? '本方辅助已关闭' : 'Seat assist off'}</span>`);
      } else if (this.assist.mode === 'rollout') {
        setHtml(detail, `<span class="tas-tactical-source">${srcName}</span><span class="tas-rollout-pill">${zh ? '连续' : 'Chain'}</span><span class="tas-tactical-muted">${zh ? '等待连续推演…' : 'Rolling out…'}</span>`);
      } else {
        setHtml(detail, `<span class="tas-tactical-source">${srcName}</span><span class="tas-tactical-muted">${zh ? '等待计算权重…' : 'Pending…'}</span>`);
      }
    }

    // 4) Sync any [data-pad-bit] buttons (unit tests / accessibility).
    const fireSuggestFlip = !!(split?.fire && split.fire.preferred !== actualFire && split.fire.score < 85);
    const padBits = this._padBitButtons ?? [...this.panelRoot.querySelectorAll('[data-pad-bit]')].map(button => ({
      button, bit: Number(button.dataset.padBit),
    }));
    for (const { button, bit } of padBits) {
      button.disabled = moveDisabled;
      button.setAttribute('aria-pressed', String(!!(mask & bit)));
      const suggested = bit === 16 && split?.fire
        ? fireSuggestFlip
        : (intent?.kind === 'hint' && !!(intent.mask & bit));
      button.classList.toggle('tas-assist-ghost', suggested);
    }
    const staleSeatBtns = this._seatSelectButtons && this._seatSelectButtons.some(({ button }) => button?.isConnected === false);
    if (!this._seatSelectButtons || staleSeatBtns) {
      this._seatSelectButtons = [...(this.panelRoot?.querySelectorAll?.('[data-seat-select]') ?? [])].map(button => ({
        button, target: Number(button.dataset.seatSelect),
      }));
    }
    const seatBtns = this._seatSelectButtons;
    for (const { button, target } of seatBtns) {
      button.disabled = this.busy || !session;
      button.setAttribute('aria-pressed', String(target === seat));
      const th = button.closest?.('th[data-seat-heading]');
      if (th?.dataset) th.dataset.activeSeat = target === seat ? '1' : '0';
    }
    const tlShell = this.$?.('tas-timeline-shell');
    if (tlShell?.dataset) {
      tlShell.dataset.activeSeat = String(seat);
      tlShell.dataset.activeRole = this.seatRole(seat);
    }
    if (!playback) this.syncDeckIndicators();
  }

  discoverDrafts() {
    if (!this.hooks.listDrafts) return;
    Promise.resolve(this.hooks.listDrafts()).then(drafts => {
      if (drafts.length) this.$('tas-drafts').textContent = `${this.words.drafts} (${drafts.length})`;
    }).catch(error => { console.error('TAS draft listing failed', error); this.status(`${this.words.backupFailed} ${error.message ?? error}`, true); });
  }

  refreshDraftStatus() {
    const state = this.hooks.draftStatus?.();
    const target = this.$('tas-draft-status');
    if (!state || !target) return;
    const zh = this.language === 'zh';
    const modes = zh ? { disk: '草稿已保存到本机磁盘', browser: '草稿保存在当前浏览器', error: '草稿保存失败', idle: '草稿尚未保存' }
      : { disk: 'Draft saved to local disk', browser: 'Draft saved in this browser', error: 'Draft save failed', idle: 'Draft not saved yet' };
    const when = state.updatedAt ? this.formatDraftTime(state.updatedAt) : '';
    target.textContent = `${modes[state.mode] ?? state.mode}${when ? ` · ${when}` : ''}${state.error ? ` · ${state.error}` : ''}`;
    target.classList.toggle('error', state.mode === 'error');
  }

  syncMapGenPicker() {
    const wrap = this.$('tas-map-gen-wrap');
    if (!wrap) return;
    const zh = this.language === 'zh';
    const order = this.hooks.getMapGenOrder?.() === 'rand' ? 'rand' : 'seq';
    let source = this.hooks.getMapGenSource?.();
    if (!source) {
      const legacy = this.hooks.getMapGenMode?.() ?? 'seed';
      source = legacy === 'seed' ? 'seed' : 'group:__all__';
    }
    const provided = this.hooks.getMapGenOptions?.(zh);
    const options = Array.isArray(provided) && provided.length
      ? provided
      : [
          { value: 'seed', label: zh ? '随机种子' : 'Random seed' },
          { value: 'group:__all__', label: zh ? '全部自制地图' : 'All custom maps' },
          { value: '__manage__', label: zh ? '管理地图与分组…' : 'Manage maps & groups…' },
        ];
    const valid = options.some(o => !o.separator && !o.disabled && o.value === source);
    if (!valid) source = 'seed';
    const sig = `${zh ? 'zh' : 'en'}|${options.map(o => (o.separator ? '---' : `${o.value}=${o.label}:${o.disabled ? 1 : 0}`)).join('|')}`;
    if (wrap.dataset?.sig !== sig) {
      const currentPicker = wrap.querySelector?.('[data-theme-picker]');
      if (currentPicker?.classList?.contains('open')) closePickers();
      wrap.innerHTML = pickerMarkup({
        id: 'tas-map-gen-mode',
        label: zh ? '地图池' : 'Map pool',
        compact: true,
        value: source,
        options,
      });
      if (wrap.dataset) wrap.dataset.sig = sig;
      if (typeof document !== 'undefined') mountPickers(wrap);
    } else {
      const sel = this.$('tas-map-gen-mode');
      if (sel && sel.value !== source) sel.value = source;
      if (typeof document !== 'undefined') syncPickers(wrap);
    }
    const orderBtn = this.$('tas-map-gen-order');
    if (orderBtn) {
      const showOrder = source.startsWith('group:');
      orderBtn.hidden = !showOrder;
      if (showOrder) {
        const isRand = order === 'rand';
        orderBtn.textContent = isRand ? (zh ? '随机' : 'Rand') : (zh ? '顺序' : 'Seq');
        orderBtn.setAttribute('aria-pressed', String(isRand));
        orderBtn.dataset.tipHead = isRand ? (zh ? '当前：按权重随机' : 'Order: Weighted random') : (zh ? '当前：顺序轮换' : 'Order: Sequential');
        orderBtn.dataset.tipBody = isRand
          ? (zh ? '掷骰时从当前分组按权重随机抽取地图；点击切换为顺序轮换' : 'Rolls weighted random maps from the active group; click for sequential')
          : (zh ? '掷骰时按当前分组顺序依次切换地图；点击切换为按权重随机' : 'Rolls sequentially through the active group; click for weighted random');
      }
    }
  }

  syncSeedApplyVisibility() {
    const applyBtn = this.$('tas-apply-seed');
    const seedField = this.$('tas-seed');
    if (!applyBtn || !seedField || !this.session) return;
    const current = this.session.activeMapIndex ?? 0;
    const isCustom = Boolean(this.hooks.isCustomMapActive?.(current));
    const activeSeed = mapSeed(this.session.config ?? {}, current);
    const typed = String(seedField.value ?? '').trim();
    const dirty = isCustom ? (typed !== '') : (typed !== '' && typed !== String(activeSeed ?? ''));
    applyBtn.hidden = !dirty;
    applyBtn.disabled = !dirty || this.busy || this.recording;
  }

  refreshMaps() {
    const host = this.$('tas-map-picker');
    if (!this.session) return;
    const maps = this.session.maps ?? [{ id: 'current', length: this.session.length }];
    const seeds = maps.map((_, index) => mapSeed(this.session.config ?? {}, index));
    const zh = this.language === 'zh';
    const readOnly = this.isReadOnlyRecording();
    const canDelete = !readOnly && maps.length > 1;
    const signature = `${this.language}/${seeds.join(',')}${canDelete ? '/del' : ''}${readOnly ? '/ro' : ''}`;
    const firstLayout = this._restoreMapStrip || host.dataset.maps == null || this._startupViewportRestore;
    const masterSeed = this.session.config?.seed;
    const prevActive = host.dataset.active;
    const prevScrollLeft = host.scrollLeft;
    let rebuiltTabs = false;
    if (host.dataset.maps !== signature) {
      host.innerHTML = maps.map((m, index) => {
        const delBtn = canDelete
          ? `<button type="button" class="tas-map-del" data-delete-map="${index}" aria-label="${zh ? `删除地图 ${index + 1}` : `Delete Map ${index + 1}`}" data-tip-head="${zh ? `删除地图 ${index + 1}` : `Delete Map ${index + 1}`}" data-tip-body="${zh ? '移除该地图（空白地图直接删除，支持 Ctrl+Z 撤销）；右键地图可批量删除后续地图' : 'Remove this map (empty maps delete right away; undoable with Ctrl+Z); right-click for more'}">×</button>`
          : '';
        const count = m?.inputs?.length ?? 0;
        const seedLine = seeds[index] == null
          ? (index > 0
            ? (zh ? `沿用主种子序列${masterSeed != null ? ` (${masterSeed})` : ''}` : `Chained from master seed${masterSeed != null ? ` (${masterSeed})` : ''}`)
            : '')
          : (zh ? `种子 ${seeds[index]}` : `Seed ${seeds[index]}`);
        const tipHead = `${this.words.map} ${index + 1} · ${count} ${this.words.frames}`;
        const tipBody = seedLine;
        const tipAttrs = ` data-tip-head="${tipHead}" data-tip-body="${tipBody}"`;
        return `<span class="tas-map-tab" data-map-tab="${index}"><button type="button" class="tas-map-btn" data-map-index="${index}"${tipAttrs}>${this.words.map} ${index + 1}${seeds[index] == null ? '' : ` <small>${seeds[index]}</small>`}</button>${delBtn}</span>`;
      }).join('');
      host.dataset.maps = signature;
      rebuiltTabs = true;
      if (!firstLayout && Number.isFinite(prevScrollLeft) && prevScrollLeft > 0) {
        host.scrollLeft = prevScrollLeft;
      }
    }
    const current = this.session.activeMapIndex ?? 0;
    const hydratingIdx = this.hooks.hydratingMapIndex?.() ?? null;
    if (typeof host.querySelectorAll === 'function') {
      const canCheckCompiled = typeof this.session.isMapCompiled === 'function';
      for (const tabWrap of host.querySelectorAll('.tas-map-tab')) {
        const idx = Number(tabWrap.dataset?.mapTab);
        if (!Number.isInteger(idx)) continue;
        const loaded = !canCheckCompiled || this.session.isMapCompiled(idx);
        const isHydrating = hydratingIdx === idx && !loaded;
        tabWrap.classList?.toggle('is-unloaded', !loaded && idx !== current);
        tabWrap.classList?.toggle('is-hydrating', isHydrating);
      }
    }
    const activeChanged = prevActive !== String(current);
    if (firstLayout || rebuiltTabs || activeChanged) {
      const previous = host.querySelector('[aria-current]');
      previous?.removeAttribute('aria-current');
      previous?.closest?.('.tas-map-tab')?.classList?.remove('is-active');
      const tab = host.querySelector(`[data-map-index="${current}"]`);
      if (tab) {
        tab.setAttribute('aria-current', 'true');
        const tabWrap = tab.closest?.('.tas-map-tab') ?? tab;
        tabWrap.classList?.add('is-active');
        const nowTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const userRecentlyScrolled = !!this._mapStripUserScrolling || (nowTs - (this._mapStripManualAt ?? 0)) < 600;
        const shouldAutoScroll = (firstLayout && !userRecentlyScrolled) || (activeChanged && prevActive != null);
        if (shouldAutoScroll && !this._mapStripUserScrolling) {
          const start = tabWrap.offsetLeft;
          const pad = 12;
          let scrollTarget = null;
          if (start < host.scrollLeft + pad) scrollTarget = Math.max(0, start - pad);
          else if (start + tabWrap.offsetWidth > host.scrollLeft + host.clientWidth - pad) {
            scrollTarget = Math.max(0, start + tabWrap.offsetWidth - host.clientWidth + pad);
          }
          const savedLeft = firstLayout ? this.viewLayout()?.maps : null;
          const allowSmooth = (!firstLayout || this._startupAnimateEnter) &&
            !this._reducedMotion &&
            typeof host.scrollTo === 'function';
          if (Number.isFinite(savedLeft) && savedLeft >= 0) {
            this.cancelMapStripScroll();
            if (allowSmooth && Math.abs(host.scrollLeft - savedLeft) >= 1) {
              this._mapAutoScrollingUntil = nowTs + 420;
              host.scrollTo({ left: savedLeft, behavior: 'smooth' });
            } else {
              host.scrollLeft = savedLeft;
            }
          } else if (scrollTarget !== null) {
            this.cancelMapStripScroll();
            if (allowSmooth) {
              this._mapAutoScrollingUntil = nowTs + 420;
              host.scrollTo({ left: scrollTarget, behavior: 'smooth' });
            } else {
              host.scrollLeft = scrollTarget;
            }
          }
        }
      }
      host.dataset.active = String(current);
      this._restoreMapStrip = false;
    }
    const active = maps[this.session.activeMapIndex ?? 0];
    const seedField = this.$('tas-seed');
    const seedWrap = this.$('tas-seed-wrap');
    const copyBtn = this.$('tas-copy-seed');
    const applyBtn = this.$('tas-apply-seed');
    this.syncMapGenPicker?.();
    const isCustom = Boolean(this.hooks.isCustomMapActive?.(current));
    seedWrap?.classList?.toggle?.('is-custom', isCustom);
    seedField.disabled = this.busy || !this.session;
    if (isCustom) {
      seedField.placeholder = zh ? '自定义地图' : 'Custom map';
      if (seedField.dataset) {
        if (seedField.dataset.mapSeed !== `${current}/custom`) {
          seedField.dataset.mapSeed = `${current}/custom`;
          if (globalThis.document?.activeElement !== seedField) seedField.value = '';
        }
        seedField.dataset.custom = '1';
        delete seedField.dataset.chained;
      }
      if (seedWrap?.dataset) {
        delete seedWrap.dataset.tipHead;
        delete seedWrap.dataset.tipBody;
      }
      if (copyBtn) {
        copyBtn.disabled = true;
        if (copyBtn.dataset) {
          copyBtn.dataset.tipHead = zh ? '一键复制地图种子' : 'Copy map seed';
          copyBtn.dataset.tipBody = zh ? '点击复制当前地图种子到剪贴板' : 'Copy the active map seed to clipboard';
        }
      }
      this.syncSeedApplyVisibility?.();
    } else if (seeds[current] == null) {
      seedField.placeholder = masterSeed != null
        ? (zh ? `主种子延续 (${masterSeed})` : `Chained (${masterSeed})`)
        : (zh ? '主种子连续演算' : 'Chained RNG');
      if (seedField.dataset) {
        delete seedField.dataset.custom;
        seedField.dataset.chained = '1';
      }
      if (seedWrap?.dataset) {
        seedWrap.dataset.tipHead = zh ? '连续演算地图（无独立子种子）' : 'Chained RNG map (no sub-seed)';
        seedWrap.dataset.tipBody = zh
          ? `原版/连续对局仅在第 1 局初始化主随机数种子${masterSeed != null ? ` (${masterSeed})` : ''}，后续地图沿同一随机流顺延生成，并非种子丢失。`
          : `Original / continuous replays seed the RNG once on Map 1${masterSeed != null ? ` (${masterSeed})` : ''}; subsequent maps draw sequentially from the same stream.`;
      }
      if (copyBtn) {
        copyBtn.disabled = this.busy || !this.session || masterSeed == null;
        if (copyBtn.dataset) {
          copyBtn.dataset.tipHead = zh ? '复制第 1 局主种子' : 'Copy master seed (Map 1)';
          copyBtn.dataset.tipBody = zh ? '本图为连续演算无独立子种子，点击将复制地图 1 的主种子' : 'Chained RNG map; click to copy Map 1 master seed';
        }
      }
      const fieldKey = `${current}/chained`;
      if (seedField.dataset && seedField.dataset.mapSeed !== fieldKey) {
        seedField.dataset.mapSeed = fieldKey;
        seedField.value = '';
      }
      this.syncSeedApplyVisibility?.();
    } else {
      seedField.placeholder = '';
      if (seedField.dataset) {
        delete seedField.dataset.custom;
        delete seedField.dataset.chained;
      }
      if (seedWrap?.dataset) {
        delete seedWrap.dataset.tipHead;
        delete seedWrap.dataset.tipBody;
      }
      if (copyBtn) {
        copyBtn.disabled = this.busy || !this.session;
        if (copyBtn.dataset) {
          copyBtn.dataset.tipHead = zh ? '一键复制地图种子' : 'Copy map seed';
          copyBtn.dataset.tipBody = zh ? '点击复制当前地图种子到剪贴板' : 'Copy the active map seed to clipboard';
        }
      }
      const fieldKey = `${current}/${seeds[current] ?? ''}`;
      if (seedField.dataset && seedField.dataset.mapSeed !== fieldKey) {
        seedField.dataset.mapSeed = fieldKey;
        seedField.value = seeds[current] ?? '';
      }
      this.syncSeedApplyVisibility?.();
    }
    const clamped = this.session.cursorClamped;
    const clampNotice = clamped ? (zh
      ? ` · 地图${clamped.mapIndex + 1}定位 ${clamped.requested} → ${clamped.actual}（输入保留）`
      : ` · Map ${clamped.mapIndex + 1} cursor ${clamped.requested} → ${clamped.actual} (inputs kept)`) : '';
    const trimmed = this.session.historyTrimmed;
    const trimNotice = trimmed ? (zh
      ? ` · 已清理 ${trimmed} 条较早的撤销记录，草稿仍可恢复`
      : ` · ${trimmed} old undo entries trimmed (drafts kept)`) : '';
    const end = active.markers?.settlement ?? active.endFrame;
    const unused = end == null ? 0 : Math.max(0, (active.length ?? 0) - end);
    const oversizedAi = Boolean(this.hooks.isActiveMapOversizedAi?.(current));
    const aiWarn = oversizedAi
      ? (zh ? '超出 AI 范围（最大 12×10）· 无法运行 AI' : 'Exceeds AI limit (12×10) · AI disabled')
      : '';
    const unusedNotice = unused ? (zh ? ` · ${unused} 帧结算后输入已保留` : ` · ${unused} post-settlement inputs kept`) : '';
    const mapInfoEl = this.$('tas-map-info');
    if (mapInfoEl) {
      mapInfoEl.textContent = `${aiWarn ? `⚠ ${aiWarn}` : ''}${clampNotice}${trimNotice}${unusedNotice}`.replace(/^ · /, '');
      if (mapInfoEl.dataset) {
        mapInfoEl.dataset.warn = oversizedAi ? '1' : '0';
        if (unused > 0) {
          mapInfoEl.dataset.tipHead = zh ? '结算后输入已保留' : 'Post-settlement inputs kept';
          mapInfoEl.dataset.tipBody = zh
            ? '本局在较早帧已进入结算，其后的已录按键暂时不会被执行，但仍为你完整保留。若你在前面改招导致回合延长，这些输入会自动重新生效；也可点击「删除」转为灰色残影。'
            : 'This round settled earlier, so inputs after settlement are inactive for now but preserved in case earlier edits extend the round.';
        } else {
          delete mapInfoEl.dataset.tipHead;
          delete mapInfoEl.dataset.tipBody;
        }
      }
    }
  }

  roundMarkers() {
    const marks = this.session?.markers;
    if (!marks) return [];
    const zh = this.language === 'zh';
    const items = [];
    if (marks.deaths[0] != null && marks.deaths[0] === marks.deaths[1]) {
      items.push({ frame: marks.deaths[0], label: zh ? '双方阵亡' : 'Double KO', kind: 'double' });
    } else {
      // Label and colour each KO by the role its seat actually wears.
      for (const seat of [0, 1]) {
        if (marks.deaths[seat] == null) continue;
        const red = this.isRedSeat(seat);
        items.push({ frame: marks.deaths[seat], label: red ? (zh ? '红方阵亡' : 'Red KO') : (zh ? '黑方阵亡' : 'Black KO'), kind: red ? 'red' : 'black' });
      }
    }
    if (marks.settlement != null) items.push({ frame: marks.settlement, label: zh ? '结算' : 'Settled', kind: 'settlement' });
    if (marks.end != null) items.push({ frame: marks.end, label: zh ? '本局结束' : 'Round end', kind: 'end' });
    return items.sort((a, b) => a.frame - b.frame);
  }

  refreshRoundInfo(playback = false) {
    const ammo = this.$('tas-ammo');
    if (!ammo) return;
    const counts = this.session?.ammo ?? [];
    const rolesKey = this.session?.roles ? this.session.roles.join('/') : '';
    const ammoKey = `${this.language}/${rolesKey}/${counts[0]}/${counts[1]}`;
    if (ammo.dataset.counts !== ammoKey) {
      ammo.dataset.counts = ammoKey;
      const label = this.language === 'zh' ? '弹药' : 'Ammo';
      const renderSide = (count, isRed) => {
        const clamped = Math.max(0, Math.min(5, count));
        let pips = '';
        for (let i = 0; i < 5; i++) pips += `<i class="${i < clamped ? 'on' : ''}"></i>`;
        const sideName = isRed ? this.words.red : this.words.black;
        return `<span class="tas-ammo-side${isRed ? ' tas-red' : ''}" data-tip-head="${sideName} ${this.language === 'zh' ? `剩余 ${count}/5 发子弹` : `${count}/5 bullets left`}" data-tip-body="">` +
          `<span class="tas-ammo-pips" aria-hidden="true">${pips}</span><b>${count}</b></span>`;
      };
      // Show the red side first, whichever seat happens to wear it.
      const redSeat = this.isRedSeat(1) ? 1 : 0;
      const blackSeat = 1 - redSeat;
      ammo.innerHTML = counts[0] == null ? '' : `<span class="tas-ammo-label">${label}</span>${renderSide(counts[redSeat], true)}<span class="tas-ammo-sep" aria-hidden="true"></span>${renderSide(counts[blackSeat], false)}`;
    }
    const host = this.$('tas-milestones');
    const rawMarks = this.session?.markers;
    const key = rawMarks
      ? `${this.language}/${rolesKey}/${rawMarks.deaths?.[0] ?? ''}/${rawMarks.deaths?.[1] ?? ''}/${rawMarks.settlement ?? ''}/${rawMarks.end ?? ''}`
      : `${this.language}/none`;
    if (host.dataset.marks !== key) {
      const marks = this.roundMarkers();
      host.dataset.marks = key;
      host.innerHTML = marks.map(({ frame, label, kind }) => `<button type="button" class="tas-mark-${kind}" data-mark-frame="${frame}" data-tip-head="${label} · ${this.words.frame} ${frame}" data-tip-body="${this.language === 'zh' ? '点击立即定位到该事件帧' : 'Click to jump to this event frame'}"><span>${label}</span><b>${frame}</b></button>`).join('');
    }
    if (!playback) for (const button of host.children) button.disabled = this.busy;
    this.refreshReviewBar(playback);
  }

  cancelDeleteSlotAnim(slot = this.$?.('tas-delete-slot')) {
    if (this._deleteSlotAnim) {
      try { this._deleteSlotAnim.cancel(); } catch {}
      this._deleteSlotAnim = null;
    }
    if (slot?.dataset) delete slot.dataset.selfAnimating;
  }

  refreshQuickAdvance(playback = false) {
    const button = this.$('tas-quick-advance');
    if (!button) return;
    // The trim pill and the ghost bar swap places, and the row is right-aligned,
    // so a hard `hidden` toggle snaps every neighbour sideways. Record where the
    // controls sit first, then glide them into their new positions afterwards.
    const motion = !playback && this.roundActionsMotionAllowed();
    const before = motion ? this.snapshotRoundActions() : null;
    const ds = button.dataset ?? (button.dataset = {});
    const session = this.session;
    const zh = this.language === 'zh';
    const readOnly = this.isReadOnlyRecording();
    const ended = !!session?.roundEnded;
    const hasNextMap = !!session && (session.activeMapIndex ?? 0) < ((session.maps?.length ?? 1) - 1);
    const atTail = !!session && (session.frame ?? 0) >= (session.length ?? 0);
    const hasStaged = !readOnly && atTail && this.hasPendingMousePad();
    const mode = readOnly
      ? (ended ? (hasNextMap ? 'next-map' : 'end') : (atTail ? 'end' : 'step'))
      : (ended ? (hasNextMap ? 'next-map' : 'next-round') : (atTail ? (hasStaged ? 'commit' : 'idle') : 'step'));
    const disabled = !session || this.busy || this.recording || mode === 'end';
    if (button.disabled !== disabled) button.disabled = disabled;
    const sig = `${this.language}/${mode}/${readOnly ? 'ro' : 'rw'}`;
    if (playback && ds.sig === sig) return;
    const prevMode = ds.mode;
    const modeChanged = !!prevMode && prevMode !== mode;
    ds.sig = sig;
    ds.mode = mode;
    if (mode === 'end') {
      const label = zh ? '录像末尾' : 'End of replay';
      if (button.textContent !== label) button.textContent = label;
      ds.tipHead = zh ? '已到达录像末尾' : 'End of recording';
      delete ds.tipKeys;
      ds.tipBody = zh
        ? '只读录像模式不会在末尾新增空白帧或新地图；如需继续编辑，请先点击上方「转为 TAS 工程」。'
        : 'Read-only recording mode does not append blank frames or maps at the tail. Convert to TAS to continue editing.';
    } else if (mode === 'next-round' || mode === 'next-map') {
      const label = zh ? '进入下一局 →' : 'Next round →';
      if (button.textContent !== label) button.textContent = label;
      ds.tipHead = zh ? '进入下一局' : 'Enter next round';
      ds.tipKeys = mode === 'next-map'
        ? (zh ? 'E / > / 小键盘 *' : 'E / > / Num *')
        : (zh ? '> / 小键盘 *' : '> / Num *');
      ds.tipBody = mode === 'next-map'
        ? (zh ? '本局已结算，点击直接切换到下一张地图' : 'Round settled — click to open the next map')
        : (zh ? '本局已结算，点击跳过结算过渡直接开始下一局' : 'Round settled — click to skip the post-round pause and start the next map');
    } else if (mode === 'commit') {
      const label = zh ? '写入并下一帧 →' : 'Commit & next →';
      if (button.textContent !== label) button.textContent = label;
      ds.tipHead = zh ? '写入当前操作并前进' : 'Commit staged input and advance';
      ds.tipKeys = zh ? '> / 小键盘 *' : '> / Num *';
      ds.tipBody = zh
        ? '把本帧已选中的操作正式写入并前进；按小键盘 . 可清空并写入空帧'
        : 'Write the staged input on this frame and advance; press Num . for an idle frame';
    } else if (mode === 'idle') {
      const label = zh ? '空操作下一帧 →' : 'Idle next →';
      if (button.textContent !== label) button.textContent = label;
      ds.tipHead = zh ? '空操作进入下一帧' : 'Idle next frame';
      ds.tipKeys = zh ? '小键盘 . / >' : 'Num . / >';
      ds.tipBody = zh
        ? '本帧不做任何操作，写入 1 帧空帧并前进；本局结束后可直接点击进入下一局'
        : 'Write 1 idle frame with no keys pressed and advance; once settled, click to enter the next round';
    } else {
      const label = zh ? '下一帧 →' : 'Next frame →';
      if (button.textContent !== label) button.textContent = label;
      ds.tipHead = zh ? '前进一帧' : 'Step forward';
      ds.tipKeys = zh ? '> / 小键盘 *' : '> / Num *';
      ds.tipBody = zh
        ? '前进到下一条已录帧；到达末尾时可写入空操作帧，本局结束后可一键进入下一局'
        : 'Step to the next recorded frame; writes an idle frame at tail or enters next round once settled';
    }
    if (motion && modeChanged && typeof button.animate === 'function') {
      button.animate(
        [
          { opacity: 0.45, transform: 'translateY(1.5px) scale(.97)' },
          { opacity: 1, transform: 'translateY(0) scale(1)' },
        ],
        { duration: 180, easing: 'cubic-bezier(.22, 1, .36, 1)' },
      );
    }
    const slot = this.$?.('tas-delete-slot');
    const trimBtn = this.$?.('tas-trim-after');
    const ghostControls = this.$?.('tas-ghost-controls');
    const ghostRestore = this.$?.('tas-ghost-restore');
    const ghostClear = this.$?.('tas-ghost-clear');
    const ghostCount = session?.ghostCount ?? 0;
    const canTrim = !readOnly && !!session && !ended && (session.frame ?? 0) < (session.length ?? 0);
    const showGhostBar = !readOnly && !!session && !ended && !canTrim && ghostCount > 0;
    const nextKind = canTrim ? 'delete' : showGhostBar ? 'ghost' : 'none';
    const prevKind = this._deleteSlotKind;
    const collapsingToNone = motion && nextKind === 'none'
      && (prevKind === 'delete' || prevKind === 'ghost')
      && ((trimBtn && !trimBtn.hidden) || (ghostControls && !ghostControls.hidden));
    this._deleteSlotAnimGen = (this._deleteSlotAnimGen ?? 0) + 1;
    const animGen = this._deleteSlotAnimGen;
    // Cancel any in-flight slot width/opacity animation before touching hidden
    // attributes or measuring offsetWidth, so interrupting a collapse (e.g.
    // deleting at frame 0 then clearing/restoring/re-recording) never leaves
    // the slot trapped at width 0 or selfAnimating='1'.
    if (!collapsingToNone || nextKind !== 'none') {
      this.cancelDeleteSlotAnim(slot);
    }
    if (trimBtn) {
      if (!collapsingToNone) trimBtn.hidden = !canTrim;
      trimBtn.disabled = disabled || !canTrim;
      if (canTrim) {
        const count = (session.length ?? 0) - (session.frame ?? 0);
        const trimDs = trimBtn.dataset ?? (trimBtn.dataset = {});
        trimDs.tipHead = zh ? `删除第 ${session.frame} 帧起的 ${count} 帧` : `Delete ${count} frames from F${session.frame}`;
      }
    }
    if (ghostControls) {
      if (!collapsingToNone) ghostControls.hidden = !showGhostBar;
      if (ghostRestore) {
        ghostRestore.disabled = disabled || !showGhostBar;
        const label = zh ? `恢复 ${ghostCount} 帧` : `Restore ${ghostCount}`;
        if (ghostRestore.textContent !== label) ghostRestore.textContent = label;
      }
      if (ghostClear) ghostClear.disabled = disabled || !showGhostBar;
    }
    const insBtn = this.$?.('tas-insert-frame');
    if (insBtn) insBtn.disabled = readOnly || disabled || !session || ended;
    const remBtn = this.$?.('tas-remove-frame');
    if (remBtn) remBtn.disabled = readOnly || disabled || !session || ended || (session.frame ?? 0) >= (session.length ?? 0);
    const slotsWrap = this.$?.('tas-quick-slots');
    if (!playback && slotsWrap && typeof slotsWrap.querySelectorAll === 'function') {
      for (const pill of slotsWrap.querySelectorAll('[data-quick-slot]')) {
        const id = pill.dataset.quickSlot;
        const filled = Boolean(session?.hasSlot?.(id));
        pill.dataset.filled = filled ? '1' : '0';
        pill.disabled = disabled || !session;
      }
    }
    const qs = this.$?.('tas-empty-quickstart');
    if (qs) {
      const showQs = Boolean(session) && (session.maps?.length ?? 0) <= 1 && (session.length ?? 0) === 0 && (session.ghostCount ?? 0) === 0;
      qs.hidden = !showQs;
    }
    if (collapsingToNone) {
      this.cancelDeleteSlotAnim(slot);
      const startWidth = slot?.offsetWidth || this._deleteSlotWidth || 0;
      this._deleteSlotKind = 'none';
      this._deleteSlotWidth = 0;
      const finalizeHide = () => {
        if (this._deleteSlotAnimGen !== animGen) return;
        this._deleteSlotAnim = null;
        if (trimBtn) trimBtn.hidden = true;
        if (ghostControls) ghostControls.hidden = true;
        if (slot?.dataset) delete slot.dataset.selfAnimating;
      };
      if (slot && startWidth > 0 && typeof slot.animate === 'function') {
        if (slot.dataset) slot.dataset.selfAnimating = '1';
        const anim = slot.animate(
          [{ width: `${startWidth}px`, opacity: 1 }, { width: '0px', opacity: 0 }],
          { duration: 180, easing: 'cubic-bezier(.22, 1, .36, 1)' },
        );
        this._deleteSlotAnim = anim;
        anim?.finished?.then(finalizeHide, finalizeHide);
      } else {
        finalizeHide();
      }
      return;
    }
    if (!playback) {
      this.animateDeleteSlot(motion, nextKind, animGen);
      this.animateRoundActionsHandoff(before);
    } else {
      this._deleteSlotKind = nextKind;
      this._deleteSlotWidth = null;
    }
  }

  /** Animate the delete slot between "nothing", "删除" and "恢复残影".
   *  The slot owns its own width, so a swap glides smoothly next to the
   *  fixed-width quick-advance button without clipping or horizontal jank. */
  animateDeleteSlot(animate = true, forcedKind = null, animGen = this._deleteSlotAnimGen) {
    const slot = this.$?.('tas-delete-slot');
    if (!slot) return;
    const width = slot.offsetWidth;
    const previous = this._deleteSlotWidth;
    const kind = forcedKind ?? (slot.children?.[0] && !slot.children[0].hidden ? 'delete'
      : slot.children?.[1] && !slot.children[1].hidden ? 'ghost' : 'none');
    const previousKind = this._deleteSlotKind;
    // Always keep kind & width synced when called outside playback.
    this._deleteSlotWidth = width;
    this._deleteSlotKind = kind;
    if (!animate || typeof slot.animate !== 'function') return;
    if (previousKind === undefined || previousKind === kind) return;
    if (previous == null || Math.abs(previous - width) < 1) return;
    // Own the width here and let the row handoff skip this node, otherwise the
    // same box would be interpolated twice and the button would lurch.
    if (slot.dataset) slot.dataset.selfAnimating = '1';
    const frames = previous === 0 && width > 0
      ? [{ width: '0px', opacity: 0 }, { width: `${width}px`, opacity: 1 }]
      : previous > 0 && width === 0
        ? [{ width: `${previous}px`, opacity: 1 }, { width: '0px', opacity: 0 }]
        : [{ width: `${previous}px` }, { width: `${width}px` }];
    const anim = slot.animate(
      frames,
      { duration: 190, easing: 'cubic-bezier(.22, 1, .36, 1)' },
    );
    this._deleteSlotAnim = anim;
    const done = () => {
      if (this._deleteSlotAnimGen === animGen) this._deleteSlotAnim = null;
      if (slot.dataset) delete slot.dataset.selfAnimating;
    };
    anim?.finished?.then(done, done);
  }

  /** Whether the round-actions row may animate at all right now. */
  roundActionsMotionAllowed() {
    if (!this.active || !this.session || this.busy || this.recording) return false;
    if (this.panelRoot?.classList?.contains?.('tas-rebuilding')) return false;
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return false;
    return true;
  }

  /** Left edges of the round-actions children that are on screen right now. */
  snapshotRoundActions() {
    const row = this.$?.('tas-round-actions');
    if (!row?.children?.length) return null;
    const boxes = new Map();
    for (const child of row.children) {
      if (child.hidden) continue;
      const rect = child.getBoundingClientRect?.();
      if (rect && rect.width > 0) boxes.set(child, { left: rect.left, width: rect.width });
    }
    return boxes.size ? boxes : null;
  }

  /** Glide the round-actions row between two layouts.
   *  Children that exist in both layouts slide from their old left edge, and a
   *  control that was just revealed fades in where it landed. Nothing animates
   *  its own width, so the row never pushes itself off the edge of the table. */
  animateRoundActionsHandoff(before) {
    if (!before) return;
    const row = this.$?.('tas-round-actions');
    if (!row?.children?.length) return;
    const ease = 'cubic-bezier(.22, 1, .36, 1)';
    for (const child of row.children) {
      if (child.hidden || typeof child.animate !== 'function') continue;
      // The delete slot animates its own width, and the quick-advance button is
      // pinned to the right edge of the flex row (translating it by left-edge
      // delta would shove it past the right edge and into the delete slot).
      if (child.dataset?.selfAnimating === '1' || child.id === 'tas-quick-advance') continue;
      const rect = child.getBoundingClientRect?.();
      if (!rect || !(rect.width > 0)) continue;
      const previous = before.get(child);
      if (previous) {
        const dx = previous.left - rect.left;
        if (Math.abs(dx) >= 0.5) {
          child.animate(
            [{ transform: `translateX(${dx}px)` }, { transform: 'translateX(0px)' }],
            { duration: 190, easing: ease },
          );
        }
      } else {
        // A newly revealed control opens in place instead of appearing already
        // finished while its neighbours were still moving.
        child.animate(
          [{ opacity: 0, transform: 'scale(.96)' }, { opacity: 1, transform: 'scale(1)' }],
          { duration: 190, easing: ease },
        );
      }
    }
  }

  refreshGlobal(playback = false) {
    const range = this.$('tas-global-range');
    const project = this.session;
    const previous = this.$('tas-map-prev');
    const atStart = this.busy || !project || (project.activeMapIndex === 0 && (project.frame ?? 0) === 0);
    if (previous.disabled !== atStart) previous.disabled = atStart;
    if (!playback) {
      range.disabled = !project;
      const locked = !!project && !this.hooks.paused();
      range.setAttribute('aria-disabled', String(locked));
      range.removeAttribute?.('title');
      if (locked) {
        range.dataset.tipHead = this.language === 'zh' ? '暂停后可拖动全局进度' : 'Pause to scrub timeline';
        range.dataset.tipBody = '';
      } else {
        delete range.dataset.tipHead;
        delete range.dataset.tipBody;
      }
      const button = this.$('tas-global-play');
      button.disabled = this.busy || !project;
      this.$('tas-map-next').disabled = this.busy || !project || project.activeMapIndex >= project.maps.length - 1;
      const playing = !this.hooks.paused() && this.playScope === 'global' && !this.recording;
      const content = playing ? 'Ⅱ' : '▶';
      if (button.textContent !== content) button.textContent = content;
      button.setAttribute('aria-label', playing ? this.words.pause : (this.language === 'zh' ? '播放整个工程' : 'Play project'));
    }
    if (!project || this.busy || project.busy) return;
    const localLength = project.playableLength ?? project.length ?? 0;
    const lastMap = project.activeMapIndex === project.maps.length - 1;
    const map = project.maps[project.activeMapIndex];
    let layout = this.globalLayout;
    // During forward replay the preceding maps are unchanged. Appending to
    // the last tape changes its length without moving any map boundaries.
    if (!playback || !layout || layout.map !== map || layout.count !== project.maps.length ||
        (!lastMap && (this.recording || localLength !== layout.localLength))) {
      // A partial host (test double) may not expose a whole-project timeline.
      if (typeof project.globalTimeline !== 'function') return;
      const timeline = project.globalTimeline();
      const boundaries = timeline.segments.slice(1).map(segment => segment.start);
      layout = this.globalLayout = {
        map, count: project.maps.length, localLength, prefixLength: timeline.length - localLength,
        frameOffset: timeline.frame - project.frame, provisional: timeline.provisional,
        boundaries, stamp: boundaries.join(','),
        segments: timeline.segments,
      };
    }
    const length = layout.prefixLength + localLength, frame = layout.frameOffset + project.frame;
    if (range.max !== String(length)) range.max = length;
    const pending = this.globalSeekTarget != null;
    if (!this.globalPreview) range.value = pending ? this.globalSeekTarget : frame;
    const note = pending ? this.globalSeekLabel() : layout.provisional ? (this.language === 'zh' ? '待重算' : 'estimated') : '';
    const scrubMode = (playback || this.globalPreview || this.stepHoldMoving || this._startupViewportRestore) ? 'playback' : 'click';
    this.showGlobalPosition(range.value, length, note, { scrubMode });
    range.setAttribute('aria-valuetext', pending
      ? `${this.words.frame} ${range.value} · ${note}`
      : `${this.words.map} ${project.activeMapIndex + 1} · ${this.words.frame} ${project.frame}`);
    const ticks = this.$('tas-global-ticks');
    const stamp = `${this.language}/${length > 0}/${layout.stamp}`;
    if (ticks.dataset.boundaries !== stamp) {
      ticks.innerHTML = length ? layout.boundaries.map((start, index) => `<i style="left:calc(${start} * var(--tas-frame-width))" data-tip-head="${this.words.map} ${index + 2} · ${start}" data-tip-body=""></i>`).join('') : '';
      ticks.dataset.boundaries = stamp;
    }
    if (layout.boundaries.length && ticks.dataset.duration !== String(length)) {
      ticks.style.setProperty('--tas-frame-width', length ? `${100 / length}%` : '0%');
      ticks.dataset.duration = String(length);
    }
    this.refreshGlobalCache({ segments: layout.segments });
  }

  refreshGlobalCache({ segments = null } = {}) {
    const range = this.$('tas-global-range');
    const track = this.$('tas-global-track');
    const loadedHost = this.$?.('tas-global-loaded');
    const length = Number(range.max);
    const session = this.session;
    const segList = segments ?? (typeof session?.globalTimeline === 'function' ? session.globalTimeline().segments : null);
    if (loadedHost && length > 0 && Array.isArray(segList) && segList.some(s => s.compiledFrames !== undefined)) {
      const spans = [];
      let totalCompiled = 0;
      let loadedMaps = 0;
      for (const seg of segList) {
        if (seg.loaded) loadedMaps++;
        const c = Math.max(0, Math.min(seg.length, seg.compiledFrames ?? 0));
        totalCompiled += c;
        if (c <= 0) continue;
        const left = seg.start;
        const right = seg.start + c;
        const prev = spans[spans.length - 1];
        if (prev && left <= prev.right + 1) {
          prev.right = Math.max(prev.right, right);
        } else {
          spans.push({ left, right });
        }
      }
      const percent = Math.floor(100 * Math.min(length, totalCompiled) / length);
      const sig = `${length}/${loadedMaps}/${segList.length}/${spans.map(s => `${s.left}:${s.right}`).join(',')}`;
      if (track.dataset.cached === sig) return;
      track.dataset.cached = sig;
      track.dataset.segmented = '1';
      track.style.setProperty('--tas-cache-progress', `${percent}%`);
      loadedHost.innerHTML = spans.map(({ left, right }) => {
        const lPct = (100 * left / length).toFixed(3);
        const wPct = Math.max(0.4, 100 * (right - left) / length).toFixed(3);
        return `<i style="left:${lPct}%;width:${wPct}%"></i>`;
      }).join('');
      track.removeAttribute?.('title');
      track.dataset.tipHead = this.language === 'zh'
        ? (loadedMaps === segList.length ? `已全部加载 (${percent}%)` : `已加载 ${loadedMaps} / ${segList.length} 张地图 (${percent}%)`)
        : (loadedMaps === segList.length ? `Fully loaded (${percent}%)` : `Loaded ${loadedMaps} / ${segList.length} maps (${percent}%)`);
      track.dataset.tipBody = '';
      return;
    }
    if (track?.dataset) delete track.dataset.segmented;
    if (loadedHost) loadedHost.innerHTML = '';
    const cached = Math.min(length, session?.cachedFrame ?? 0);
    const percent = length ? Math.floor(100 * cached / length) : 0;
    if (track.dataset.cached === String(percent)) return;
    track.dataset.cached = String(percent);
    track.style.setProperty('--tas-cache-progress', `${percent}%`);
    track.removeAttribute?.('title');
    track.dataset.tipHead = this.language === 'zh' ? `预计算进度 ${percent}%` : `Precomputed ${percent}%`;
    track.dataset.tipBody = '';
  }

  syncCenterToggleButton() {
    const zh = this.language === 'zh';
    const on = this.centerFollow !== false;
    const centerBtn = this.$?.('tas-center-follow');
    if (centerBtn) {
      centerBtn.setAttribute('aria-pressed', String(on));
      if (centerBtn.dataset) {
        centerBtn.dataset.tipHead = on
          ? (zh ? '居中锁定（已开启）' : 'Center lock (On)')
          : (zh ? '自由滚动（已关闭居中锁定）' : 'Free scroll (Center lock off)');
      }
    }
    const centerState = this.$?.('tas-center-state');
    if (centerState) centerState.textContent = on ? (zh ? '锁定' : 'Lock') : (zh ? '自由' : 'Free');
  }

  syncHeaderHistoryPosition() {
    const shell = this.$('tas-timeline-shell');
    const bar = this.$('tas-header-history');
    const [leftSeat, rightSeat] = this.displaySeatOrder();
    const leftHead = shell?.querySelector(`[data-seat-heading="${leftSeat}"]`);
    const leftGroup = leftHead?.querySelector('.tas-seat-name-anchor') ?? leftHead?.querySelector('[data-seat-select]') ?? leftHead?.querySelector('[data-fold-seat]');
    const rightGroup = shell?.querySelector(`[data-seat-heading="${rightSeat}"] .tas-seat-name-anchor`) ?? shell?.querySelector(`[data-seat-heading="${rightSeat}"] [data-seat-select]`) ?? shell?.querySelector(`[data-seat-heading="${rightSeat}"] [data-fold-seat]`);
    const leftRect = leftGroup?.getBoundingClientRect();
    const rightRect = rightGroup?.getBoundingClientRect();
    const seamRect = leftHead?.getBoundingClientRect();
    if (!bar || !leftRect?.width || !rightRect?.width) return;
    if (!this.timelineFold) bar.style.removeProperty('--tas-fold-history-pan');
    const bounds = shell.getBoundingClientRect();
    const zoom = shell.currentCSSZoom || 1;
    const half = bar.offsetWidth / 2;
    const seam = seamRect?.width ? (seamRect.right - bounds.left) / zoom : (((leftRect.right + rightRect.left) / 2 - bounds.left) / zoom);
    const minFromLeft = (leftRect.right - bounds.left) / zoom + half + 6;
    const maxFromRight = (rightRect.left - bounds.left) / zoom - half - 6;
    let target = seam;
    if (minFromLeft <= maxFromRight) {
      target = Math.max(minFromLeft, Math.min(maxFromRight, seam));
    } else {
      target = ((leftRect.right + rightRect.left) / 2 - bounds.left) / zoom;
    }
    const left = Math.max(half + 44, Math.min(bounds.width / zoom - half - 44, target));
    bar.style.left = `${left.toFixed(2)}px`;
    bar.style.opacity = '1';
  }

  timelineActionsVisible(seat) {
    return !this.collapsedSeats[seat] || this.timelineFold?.seat === seat;
  }

  applyTimelineSeatLayout(seat, collapsed) {
    this.collapsedSeats[seat] = collapsed;
    const visible = this.timelineActionsVisible(seat);
    const heading = this.panelRoot.querySelector(`[data-seat-heading="${seat}"]`);
    heading.colSpan = visible ? ACTIONS.length + 1 : 1;
    if (heading.dataset) heading.dataset.collapsed = collapsed ? '1' : '0';
    (heading.querySelector?.('[data-fold-seat]') ?? heading.firstElementChild)?.setAttribute('aria-expanded', String(!collapsed));
    for (const label of this.panelRoot.querySelectorAll(`[data-source-subhead="${seat}"] [data-fold-label]`)) {
      const inactive = (label.dataset.foldLabel === 'compact') !== collapsed;
      label.hidden = inactive;
      label.setAttribute('aria-hidden', String(inactive));
    }
    for (const column of this.panelRoot.querySelectorAll(`[data-source-col="${seat}"]`)) {
      column.classList.toggle('tas-collapsed', collapsed);
    }
    for (const cell of this.panelRoot.querySelectorAll(`[data-actions-for="${seat}"]`)) cell.hidden = !visible;
    if (this.timelineView) {
      const span = 4 + ACTIONS.length * this.collapsedSeats.filter((_, index) => this.timelineActionsVisible(index)).length;
      this.timelineView.top.cells[0].colSpan = span;
      this.timelineView.bottom.cells[0].colSpan = span;
      if (this.timelineView.pool) this.timelineView.pool.length = 0;
    }
  }

  createTimelineActions(doc, row, frame, seat, before = null) {
    const name = this.seatRoleName(seat);
    const red = this.isRedSeat(seat);
    return ACTIONS.map(action => {
      const cell = doc.createElement('td');
      cell.className = red ? 'tas-red' : '';
      cell.dataset.actionsFor = String(seat);
      const button = doc.createElement('button');
      button.type = 'button';
      button.tabIndex = -1;
      button.dataset.frame = String(frame);
      button.dataset.seat = String(seat);
      button.dataset.bit = String(action.bit);
      button.setAttribute('aria-label', `${this.words.frame} ${frame} ${name} ${action[this.language] ?? action.zh}`);
      cell.append(button);
      row.insertBefore(cell, before);
      return button;
    });
  }

  createTimelineFoldStrip(viewport, seat, widths) {
    const source = viewport.querySelector('table');
    const headerRow = source.tHead?.rows[1];
    const doc = source.ownerDocument;
    const zoom = viewport.currentCSSZoom || 1;
    const overlay = doc.createElement('div');
    overlay.className = 'tas-fold-wipe';
    overlay.inert = true;
    overlay.setAttribute('aria-hidden', 'true');
    overlay.style.width = `${source.getBoundingClientRect().width / zoom}px`;
    const track = doc.createElement('table');
    track.className = 'tas-table tas-fold-strip';
    track.style.width = `${widths.reduce((sum, width) => sum + width, 0)}px`;
    const columns = doc.createElement('colgroup');
    for (const width of widths) {
      const column = doc.createElement('col');
      column.style.width = `${width}px`;
      columns.append(column);
    }
    const container = doc.createElement(headerRow ? 'thead' : 'tbody');
    track.append(columns, container);
    overlay.append(track);
    viewport.append(overlay);

    let copies = new Map();
    let firstFrame = Infinity;
    let lastFrame = -1;
    const copyRow = row => {
      const copy = doc.createElement('tr');
      if (!headerRow) {
        copy.dataset.foldRow = row.dataset.tasRow;
        if (row.classList.contains('tas-unsimulated')) copy.classList.add('tas-unsimulated');
      }
      for (const cell of row.cells) if (cell.dataset.actionsFor === String(seat)) {
        const item = cell.cloneNode(true);
        delete item.dataset.actionsFor;
        copy.append(item);
      }
      return copy;
    };
    const showRows = rows => {
      if (!rows.length) return;
      const bounds = viewport.getBoundingClientRect();
      const first = rows[0].getBoundingClientRect();
      const last = rows.at(-1).getBoundingClientRect();
      overlay.style.top = `${viewport.scrollTop + (first.top - bounds.top) / zoom}px`;
      overlay.style.height = `${(last.bottom - first.top) / zoom}px`;
      const next = new Map(rows.map(row => [row.dataset.tasRow, copies.get(row.dataset.tasRow) ?? copyRow(row)]));
      container.replaceChildren(...next.values());
      copies = next;
      firstFrame = Number(rows[0].dataset.tasRow);
      lastFrame = Number(rows.at(-1).dataset.tasRow);
    };
    const sync = () => {
      if (headerRow) return;
      const view = this.timelineView;
      if (!view?.total) return;
      const top = viewport.scrollTop;
      const start = Math.floor(top / TIMELINE_ROW_HEIGHT);
      const end = Math.min(view.total - 1, Math.ceil((top + viewport.clientHeight) / TIMELINE_ROW_HEIGHT) - 1);
      if (start >= firstFrame && end <= lastFrame) return;
      const rows = [];
      for (let frame = Math.max(0, start - 3); frame <= Math.min(view.total - 1, end + 3); frame++) {
        const row = view.rows.get(frame)?.node;
        if (row) rows.push(row);
      }
      showRows(rows);
    };
    if (headerRow) showRows([headerRow]);
    else sync();
    return { overlay, track, sync };
  }

  toggleTimelineSeat(seat) {
    if (this.timelineFold) {
      if (!this.queuedTimelineFolds.delete(seat)) this.queuedTimelineFolds.add(seat);
      return;
    }
    const collapsed = !this.collapsedSeats[seat];
    const header = this.$('tas-timeline-header');
    const body = this.$('tas-timeline');
    const bar = this.$('tas-header-history');
    const table = header.querySelector('table');
    const shell = this.$('tas-timeline-shell');
    this.hideEvalPopover();
    const rebuildRows = () => {
      this.timelineView = null;
      this.refreshRows();
    };
    if (!table.offsetWidth || !Element.prototype.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.applyTimelineSeatLayout(seat, collapsed);
      rebuildRows();
      this.syncHeaderHistoryPosition();
      return;
    }

    const zoom = table.currentCSSZoom || 1;
    const groups = [table, body.querySelector('table')].map(t => [...t.querySelectorAll('col')]);
    const widths = () => groups[0].map(column => column.getBoundingClientRect().width / zoom);
    const first = groups[0].findIndex(column => column.dataset.actionsFor === String(seat));
    const last = first + ACTIONS.length;
    const startWidths = widths();
    this.syncHeaderHistoryPosition();
    const startHistory = parseFloat(bar.style.left);

    // An expanded strip is rendered at its native size. Its outside edge stays anchored while the divider crosses it.
    const makeStrips = (expanded) => [header, body].map(viewport =>
      this.createTimelineFoldStrip(viewport, seat, expanded.slice(first, last)));
    let strips = collapsed ? makeStrips(startWidths) : null;
    this.applyTimelineSeatLayout(seat, collapsed);
    const endWidths = widths();
    this.syncHeaderHistoryPosition();
    const endHistory = parseFloat(bar.style.left);
    if (!collapsed) {
      for (const [frame, row] of this.timelineView?.rows ?? []) {
        const field = row.seats[seat];
        if (!field.buttons.length) {
          field.buttons = this.createTimelineActions(row.node.ownerDocument, row.node, frame, seat, field.cell.nextSibling);
          field.assistKey = null;
        }
      }
    }
    this.refreshRows();
    if (!collapsed) strips = makeStrips(endWidths);

    const scrollLeft = header.scrollLeft;
    const fold = this.timelineFold = { seat, collapsed };
    shell.dataset.foldingSeat = String(seat);
    const duration = 300;
    const easing = 'cubic-bezier(.4, 0, .25, 1)';
    const animations = [];
    const animate = (element, frames, options = {}) => {
      const animation = element.animate(frames, {duration, easing, fill:'both', ...options});
      animations.push(animation);
      return animation;
    };
    for (const columns of groups) columns.forEach((column, i) => {
      column.style.width = `${endWidths[i]}px`;
      if (Math.abs(endWidths[i] - startWidths[i]) >= .01) animate(column, [{width:`${startWidths[i]}px`}, {width:`${endWidths[i]}px`}]);
    });
    this.applyTimelineSeatLayout(seat, !collapsed);
    header.querySelector(`[data-fold-seat="${seat}"]`).setAttribute('aria-expanded', String(!collapsed));
    this.refreshRows();
    animate(bar, [{translate:`${startHistory - endHistory}px`}, {translate:'0px'}]);
    const full = (collapsed ? startWidths : endWidths).slice(first, last).reduce((sum, width) => sum + width, 0);
    const side = this.displaySeatOrder().indexOf(seat);
    const region = columns => {
      const at = columns.slice(0, first).reduce((sum, width) => sum + width, 0);
      const size = columns.slice(first, last).reduce((sum, width) => sum + width, 0);
      const hide = Math.max(0, full - size);
      return {
        transform: `translateX(${side === 0 ? at : at - hide}px)`,
        clipPath: side === 0 ? `inset(0 ${hide}px 0 0)` : `inset(0 0 0 ${hide}px)`,
      };
    };
    const startRegion = region(startWidths);
    const endRegion = region(endWidths);
    for (const {track} of strips) {
      // Keep the terminal mask underneath the animation so a closing strip cannot paint unmasked.
      Object.assign(track.style, endRegion);
      animate(track, [startRegion, endRegion]);
    }
    animate(shell, [
      {'--tas-fold-label-opacity': 1},
      {'--tas-fold-label-opacity': 1, offset: .26},
      {'--tas-fold-label-opacity': .24, offset: .47},
      {'--tas-fold-label-opacity': .24, offset: .53},
      {'--tas-fold-label-opacity': 1, offset: .76},
      {'--tas-fold-label-opacity': 1},
    ], {easing: 'linear'});
    const suggestionFrom = collapsed ? 0 : 1;
    const suggestionTo = 1 - suggestionFrom;
    animate(shell, [
      {'--tas-fold-suggestion': suggestionFrom},
      {'--tas-fold-suggestion': suggestionFrom, offset: collapsed ? .52 : .05, easing:'ease-in-out'},
      {'--tas-fold-suggestion': suggestionTo, offset: collapsed ? .89 : .40},
      {'--tas-fold-suggestion': suggestionTo},
    ], {easing: 'linear'});
    const handoff = animate(shell, [], {duration: duration / 2});
    handoff.finished.then(() => {
      if (this.timelineFold !== fold) return;
      this.applyTimelineSeatLayout(seat, collapsed);
      this.refreshRows();
    }, () => {});
    fold.syncScroll = () => {
      for (const {sync} of strips) sync();
      bar.style.setProperty('--tas-fold-history-pan', `${scrollLeft - header.scrollLeft}px`);
    };
    const width = header.clientWidth;
    const resize = new ResizeObserver(() => {
      if (header.clientWidth !== width) fold.finish();
      else fold.syncScroll();
    });
    resize.observe(header);
    resize.observe(body);
    fold.dispose = () => {
      resize.disconnect();
      bar.style.removeProperty('--tas-fold-history-pan');
      for (const {overlay} of strips) overlay.remove();
      for (const animation of animations) animation.cancel();
    };
    fold.finish = () => {
      if (this.timelineFold !== fold) return;
      this.timelineFold = null;
      this.applyTimelineSeatLayout(seat, collapsed);
      fold.dispose();
      for (const columns of groups) for (const column of columns) column.style.width = '';
      delete shell.dataset.foldingSeat;
      const view = this.timelineView;
      if (collapsed && view) {
        // Keep visible row objects, the other side's buttons and the cursor intact through the final paint.
        for (const row of view.rows.values()) {
          for (const button of row.seats[seat].buttons) button.parentElement.remove();
          row.seats[seat].buttons.length = 0;
        }
      }
      this.refreshRows();
      this.syncHeaderHistoryPosition();
      const next = this.queuedTimelineFolds.values().next().value;
      if (next !== undefined) {
        this.queuedTimelineFolds.delete(next);
        this.toggleTimelineSeat(next);
      }
    };
    // A canceled effect has already fallen back to its terminal styles.
    Promise.allSettled(animations.map(animation => animation.finished)).then(fold.finish);
  }

  createTimelineRow(doc, frame) {
    const node = doc.createElement('tr');
    node.dataset.tasRow = String(frame);
    const cell = doc.createElement('th');
    const label = doc.createElement('button');
    label.type = 'button';
    label.tabIndex = -1;
    label.className = 'tas-frame-number';
    label.dataset.frame = String(frame);
    label.dataset.tipHead = this.language === 'zh' ? `第 ${frame} 帧` : `Frame ${frame}`;
    label.dataset.tipBody = this.language === 'zh' ? '点击跳转，[[< / >]] 逐帧切换' : 'Click to jump, [[< / >]] to step';
    cell.append(label);
    node.append(cell);
    const seats = [null, null];
    for (const seat of this.displaySeatOrder()) {
      const collapsed = !!this.collapsedSeats[seat];
      const cell = doc.createElement('td');
      cell.dataset.sourceCell = String(seat);
      cell.className = `tas-input-source${this.isRedSeat(seat) ? ' tas-red' : ''}${collapsed ? ' tas-seat-collapsed' : ''}`;
      const source = doc.createElement('span');
      source.className = 'tas-source-label';
      const keys = doc.createElement('span');
      keys.className = 'tas-collapsed-keys';
      keys.hidden = true;
      const badge = doc.createElement('button');
      badge.type = 'button';
      badge.tabIndex = -1;
      badge.className = 'tas-assist-badge';
      badge.dataset.frame = String(frame);
      badge.dataset.seat = String(seat);
      badge.hidden = true;
      const eventTag = doc.createElement('span');
      eventTag.className = 'tas-inline-event';
      eventTag.hidden = true;
      const labels = doc.createElement('span');
      labels.className = 'tas-fold-labels';
      source.dataset.foldLabel = 'expanded';
      keys.dataset.foldLabel = 'compact';
      labels.append(source, keys);
      const sourceContent = doc.createElement('span');
      sourceContent.className = 'tas-source-content';
      sourceContent.append(labels, badge, eventTag);
      cell.append(sourceContent);
      node.append(cell);
      const buttons = this.timelineActionsVisible(seat) ? this.createTimelineActions(doc, node, frame, seat) : [];
      seats[seat] = { cell, source, keys, badge, eventTag, buttons };
    }
    const events = doc.createElement('td');
    events.className = 'tas-row-events';
    node.append(events);
    return { node, label, seats, events, frame };
  }

  reuseTimelineRow(row, frame) {
    const fStr = String(frame);
    row.node.dataset.tasRow = fStr;
    row.label.dataset.frame = fStr;
    row.label.dataset.tipHead = this.language === 'zh' ? `第 ${frame} 帧` : `Frame ${frame}`;
    for (let s = 0; s < row.seats.length; s++) {
      const seat = row.seats[s];
      seat.badge.dataset.frame = fStr;
      const seatName = this.seatRoleName(s);
      const buttons = seat.buttons;
      for (let i = 0; i < buttons.length; i++) {
        const button = buttons[i];
        button.dataset.frame = fStr;
        button.setAttribute('aria-label', `${this.words.frame} ${frame} ${seatName} ${ACTIONS[i][this.language] ?? ACTIONS[i].zh}`);
      }
    }
    row.node.classList.toggle('tas-playhead-row', false);
    return row;
  }

  updateTimelineRow(row, frame, pending, markers, playable, { animate = false, allowPreview = true } = {}) {
    const current = frame === this.session.frame;
    const liveLimit = Math.max(this.session.length ?? 0, playable);
    const isGhostRow = frame > liveLimit;
    const isFirstGhostRow = isGhostRow && frame === liveLimit + 1;
    const ghostPair = (!this.session.roundEnded && frame >= (this.session.length ?? 0))
      ? (this.session.ghostInputAt?.(frame) ?? null) : null;
    const pendingGhost = !isGhostRow && pending && !!ghostPair;
    const locked = isGhostRow || frame >= (this.session.markers?.settlement ?? Infinity) || frame > playable;
    const zh = this.language === 'zh';
    if (row.current !== current || row.pending !== pending || row.locked !== locked ||
        row.ghostRow !== isGhostRow || row.firstGhost !== isFirstGhostRow || row.pendingGhost !== pendingGhost) {
      row.node.className = [
        current ? 'current' : '',
        pending ? 'tas-pending-row' : '',
        locked ? 'tas-closed-row' : '',
        isGhostRow ? 'tas-ghost-row' : '',
        isFirstGhostRow ? 'tas-ghost-row-first' : '',
        pendingGhost ? 'tas-has-ghost' : '',
      ].filter(Boolean).join(' ');
      row.current = current;
      row.pending = pending;
      row.locked = locked;
      row.ghostRow = isGhostRow;
      row.firstGhost = isFirstGhostRow;
      row.pendingGhost = pendingGhost;
      row.frame = -1; // Force label text sync below.
    }
    const ghostAnim = this._ghostFadeAnim &&
      (((typeof performance !== 'undefined' ? performance.now() : Date.now()) - this._ghostFadeAnim.at) < 420)
      ? this._ghostFadeAnim : null;
    const reducedMotion = !!this._reducedMotion;
    // Animate only background wash & subtle inset edge on cut/restored cells
    // (never `transform` on `<td>`, which smears collapsed borders in Chromium).
    if (ghostAnim && animate && !reducedMotion && frame >= ghostAnim.from && (frame - ghostAnim.from) < 12) {
      const idx = frame - ghostAnim.from;
      const delay = Math.min(idx * 22, 160);
      const cells = row.node.children ? [...row.node.children] : [];
      if (ghostAnim.kind === 'trim' && (isGhostRow || pendingGhost)) {
        if (cells.length && typeof cells[0].animate === 'function') {
          for (const cell of cells) {
            cell.animate(
              [
                { backgroundColor: 'color-mix(in srgb, var(--red) 20%, transparent)', filter: 'saturate(1)' },
                { backgroundColor: 'color-mix(in srgb, var(--red) 6%, transparent)', filter: 'saturate(0.35)' },
                { backgroundColor: 'transparent', filter: 'saturate(0)' },
              ],
              { duration: 340, delay, fill: 'backwards', easing: 'cubic-bezier(.22, 1, .36, 1)' },
            );
          }
          if (idx === 0) {
            row.node.animate?.(
              [
                { boxShadow: 'inset 0 2px 0 color-mix(in srgb, var(--red) 55%, transparent)' },
                { boxShadow: 'inset 0 0 0 transparent' },
              ],
              { duration: 360, easing: 'cubic-bezier(.22, 1, .36, 1)' },
            );
          }
        } else {
          triggerOneShotAnim(row.node, 'tas-anim-to-ghost', 280);
        }
      } else if (ghostAnim.kind === 'restore' && !isGhostRow) {
        if (cells.length && typeof cells[0].animate === 'function') {
          for (const cell of cells) {
            cell.animate(
              [
                { backgroundColor: 'color-mix(in srgb, var(--accent) 24%, transparent)', filter: 'saturate(0.2)' },
                { backgroundColor: 'transparent', filter: 'saturate(1)' },
              ],
              { duration: 320, delay, fill: 'backwards', easing: 'cubic-bezier(.22, 1, .36, 1)' },
            );
          }
        } else {
          triggerOneShotAnim(row.node, 'tas-anim-from-ghost', 280);
        }
      }
    }
    // A single-frame change (undo/redo of an input rewrite, clearing a frame)
    // pulses the landed row with a crisp teal highlight sweep across its cells.
    if (animate && !reducedMotion && frame === this.session?.frame) {
      const flash = this._rowFlashAnim;
      if (flash && (((typeof performance !== 'undefined' ? performance.now() : Date.now()) - flash.at) < 300)) {
        const cells = row.node.children ? [...row.node.children] : [];
        if (cells.length && typeof cells[0].animate === 'function') {
          for (const cell of cells) {
            cell.animate(
              [
                { backgroundColor: 'color-mix(in srgb, var(--accent) 26%, transparent)' },
                { backgroundColor: 'transparent' },
              ],
              { duration: 320, easing: 'cubic-bezier(.22, 1, .36, 1)' },
            );
          }
        } else {
          triggerOneShotAnim(row.node, 'tas-anim-row-flash', 240);
        }
        this._rowFlashAnim = null;
      }
    }
    if (row.frame !== frame) {
      row.label.textContent = `${frame}${pending ? ` ${this.words.pending}` : ''}`;
      if (row.label.dataset) {
        if (isGhostRow) {
          row.label.dataset.tipHead = zh ? `第 ${frame} 帧（已删残影）` : `Frame ${frame} (deleted ghost)`;
          row.label.dataset.tipBody = zh ? '推进到此帧后按 [[Shift+Enter]] 可采纳原操作，或点上方「恢复」/ [[Ctrl+Z]] 撤销' : 'Step here and press [[Shift+Enter]] to re-adopt, or click Restore / [[Ctrl+Z]]';
        } else {
          row.label.dataset.tipHead = zh ? `第 ${frame} 帧` : `Frame ${frame}`;
          row.label.dataset.tipBody = zh ? '点击跳转，[[< / >]] 逐帧切换' : 'Click to jump, [[< / >]] to step';
        }
      }
      row.frame = frame;
    }
    const labelDisabled = this.busy || isGhostRow || frame > playable;
    if (row.label.disabled !== labelDisabled) row.label.disabled = labelDisabled;
    const markList = isGhostRow ? [] : (Array.isArray(markers) ? markers : []);
    const activeSeat = this.inputSeat();
    const pendingGhostMask = pendingGhost ? ((ghostPair?.[activeSeat] ?? 0) & TAS_ACTION_MASK) : -1;
    const annotation = markList.map(m => (typeof m === 'string' ? m : m.label)).join(' · ');
    const eventKey = isGhostRow
      ? (isFirstGhostRow ? `ghost:first:${this.language}` : 'ghost:row')
      : pendingGhost
        ? `ghost:adopt:${this.language}:${activeSeat}:${pendingGhostMask}:${this.busy || this.recording ? 1 : 0}`
        : markList.map(m => (typeof m === 'string' ? m : `${m.kind}:${m.label}`)).join('|');
    const hasRedDeath = markList.some(m => typeof m === 'object' && m.kind === 'red');
    const hasBlackDeath = markList.some(m => typeof m === 'object' && m.kind === 'black');
    const hasDoubleDeath = markList.some(m => typeof m === 'object' && m.kind === 'double');
    const hasDeath = hasRedDeath || hasBlackDeath || hasDoubleDeath;
    const hasSettlement = markList.some(m => typeof m === 'object' && m.kind === 'settlement');
    const hasEnd = markList.some(m => typeof m === 'object' && m.kind === 'end');
    if (row.eventKey !== eventKey) {
      row.eventKey = eventKey;
      row.events.removeAttribute?.('title');
      if (isGhostRow) {
        delete row.events.dataset?.tipHead;
        delete row.events.dataset?.tipBody;
        if (isFirstGhostRow && typeof row.events.replaceChildren === 'function' && row.events.ownerDocument) {
          const pill = row.events.ownerDocument.createElement('span');
          pill.className = 'tas-event-pill tas-ghost-pill';
          pill.textContent = zh ? '残影' : 'Ghost';
          pill.dataset.tipHead = zh ? '已删除帧的灰色残影参考' : 'Grey ghost trail of trimmed frames';
          pill.dataset.tipBody = zh ? '可在上方点「恢复」或按 [[Ctrl+Z]] 撤销删除' : 'Click Restore above or press [[Ctrl+Z]] to undo';
          row.events.replaceChildren(pill);
        } else {
          row.events.textContent = '';
        }
        for (let s = 0; s < 2; s++) {
          const tag = row.seats[s]?.eventTag;
          if (tag) tag.hidden = true;
        }
      } else if (pendingGhost && typeof row.events.replaceChildren === 'function' && row.events.ownerDocument) {
        delete row.events.dataset?.tipHead;
        delete row.events.dataset?.tipBody;
        const adoptBtn = row.events.ownerDocument.createElement('button');
        adoptBtn.type = 'button';
        adoptBtn.tabIndex = -1;
        adoptBtn.className = 'tas-ghost-adopt-btn';
        adoptBtn.dataset.adoptGhost = '1';
        adoptBtn.disabled = this.busy || this.recording;
        adoptBtn.textContent = zh ? '原操作' : 'Prev';
        const gGlyphs = pendingGhostMask
          ? ACTIONS.filter(({ bit }) => pendingGhostMask & bit).map(({ glyph }) => glyph).join('')
          : (zh ? '无操作' : 'Idle');
        adoptBtn.dataset.tipHead = zh ? `采纳原操作（${gGlyphs}）` : `Adopt previous (${gGlyphs})`;
        adoptBtn.dataset.tipKeys = 'Shift+Enter';
        adoptBtn.dataset.tipBody = zh
          ? '将本帧删除前的旧操作重新写入当前编辑方并前进；按住 Shift 点击可留在当前帧'
          : 'Re-apply your previous action from before trimming; Shift-click to stay on this frame';
        row.events.replaceChildren(adoptBtn);
        for (let s = 0; s < 2; s++) {
          const tag = row.seats[s]?.eventTag;
          if (tag) tag.hidden = true;
        }
      } else {
        if (annotation) {
          row.events.dataset.tipHead = `${this.words.frame} ${frame} · ${annotation}`;
          row.events.dataset.tipBody = '';
        } else {
          delete row.events.dataset.tipHead;
          delete row.events.dataset.tipBody;
        }
        // Show concise settlement/end pills in the Event column; death events are shown inline right on the affected seat!
        const nonDeathMarks = markList.filter(m => typeof m === 'string' || (m.kind !== 'red' && m.kind !== 'black' && m.kind !== 'double'));
        if (nonDeathMarks.length && typeof row.events.replaceChildren === 'function' && row.events.ownerDocument) {
          const pills = nonDeathMarks.map(m => {
            const item = typeof m === 'string' ? { label: m, kind: 'end' } : m;
            const pill = row.events.ownerDocument.createElement('span');
            pill.className = `tas-event-pill tas-event-${item.kind}`;
            pill.textContent = item.label;
            return pill;
          });
          row.events.replaceChildren(...pills);
        } else {
          row.events.textContent = nonDeathMarks.map(m => (typeof m === 'string' ? m : m.label)).join(' · ');
        }
        // Inline seat-matched KO markers right where the eyes already look!
        for (let s = 0; s < 2; s++) {
          const tag = row.seats[s]?.eventTag;
          if (!tag) continue;
          const seatRed = this.isRedSeat(s);
          const hit = hasDoubleDeath || (seatRed && hasRedDeath) || (!seatRed && hasBlackDeath);
          tag.hidden = !hit;
          if (hit) {
            tag.className = `tas-inline-event tas-inline-event-${hasDoubleDeath ? 'double' : (seatRed ? 'red' : 'black')}`;
            tag.textContent = hasDoubleDeath ? (zh ? '同归' : '2×KO') : (zh ? '阵亡' : 'KO');
            tag.dataset.tipHead = hasDoubleDeath
              ? (zh ? '双方同时阵亡（同归于尽）' : 'Both destroyed simultaneously')
              : (seatRed ? (zh ? '红方本帧阵亡' : 'Red destroyed on this frame') : (zh ? '黑方本帧阵亡' : 'Black destroyed on this frame'));
            tag.dataset.tipBody = '';
          }
        }
      }
    }
    row.node.classList.toggle('tas-event-row-death', hasDeath);
    row.node.classList.toggle('tas-event-row-death-red', hasRedDeath);
    row.node.classList.toggle('tas-event-row-death-black', hasBlackDeath);
    row.node.classList.toggle('tas-event-row-death-double', hasDoubleDeath);
    row.node.classList.toggle('tas-event-row-settlement', !hasDeath && hasSettlement);
    row.node.classList.toggle('tas-event-row-end', !hasDeath && !hasSettlement && hasEnd);
    const controllers = this.currentControllers(isGhostRow ? liveLimit : frame);
    if (isGhostRow) {
      row.seats.forEach((seat, index) => {
        const controller = controllers[index];
        const raw = ghostPair?.[index] ?? 0;
        const gMask = raw & TAS_ACTION_MASK;
        const collapsed = !!this.collapsedSeats[index];
        const isManualGhost = controller === 'manual' || !!(raw & TAS_OVERRIDE_BIT);
        const label = isManualGhost ? (zh ? '旧操作' : 'Prev') : (CONTROLLER_NAMES[controller] ?? '—');
        // Include the raw pair so a row always repaints when the ghost payload
        // itself changes, not only when its mask or label does.
        const ghostKey = `ghost/${collapsed ? 'c' : 'e'}/${raw}/${gMask}/${label}`;
        seat.scoreGrade = '';
        if (seat.mask === -1 && seat.disabled === true && seat.sourceKind === 'ghost' && seat.assistKey === ghostKey) return;
        seat.cell?.classList?.toggle('tas-seat-collapsed', collapsed);
        seat.badge.hidden = true;
        const glyphs = collapsed
          ? (gMask ? ACTIONS.filter(({ bit }) => gMask & bit).map(({ glyph }) => glyph).join('') : '·')
          : '';
        seat.source.hidden = collapsed;
        seat.source.setAttribute('aria-hidden', String(collapsed));
        seat.source.textContent = label;
        seat.source.dataset.kind = 'ghost';
        seat.source.removeAttribute?.('title');
        seat.source.dataset.tipHead = zh ? `${label}（已删残影）` : `${label} (trimmed ghost)`;
        seat.source.dataset.tipBody = '';
        if (seat.keys) {
          seat.keys.hidden = !collapsed;
          seat.keys.setAttribute('aria-hidden', String(!collapsed));
          seat.keys.textContent = glyphs;
          seat.keys.removeAttribute?.('title');
          if (collapsed) {
            seat.keys.dataset.tipHead = `${label} · ${glyphs === '·' ? (zh ? '无操作' : 'Idle') : glyphs}`;
            seat.keys.dataset.tipBody = '';
          }
        }
        seat.buttons.forEach((button, i) => {
          const { bit, glyph } = ACTIONS[i];
          const hasBit = !!(gMask & bit);
          button.removeAttribute?.('title');
          delete button.dataset?.tipHead;
          delete button.dataset?.tipKeys;
          delete button.dataset?.tipBody;
          button.setAttribute('aria-pressed', 'false');
          button.classList.toggle('tas-assist-ghost', false);
          button.classList.toggle('tas-ghost-key', hasBit);
          if (button.dataset) button.dataset.rollout = '';
          button.textContent = hasBit ? glyph : '·';
          button.disabled = true;
        });
        seat.mask = -1;
        seat.disabled = true;
        seat.sourceKind = 'ghost';
        seat.description = label;
        seat.assistKey = ghostKey;
      });
      row.node.classList.toggle('tas-unsimulated', false);
      row.node.classList.toggle('tas-row-blunder', false);
      row.node.classList.toggle('tas-row-mistake', false);
      return;
    }
    const input = this.frameInput(frame);
    const preview = allowPreview && !this._scrollSeeking && current && this.hooks.paused() && !this.busy && !this.stepHoldMoving;
    row.seats.forEach((seat, index) => {
      const controller = controllers[index];
      const raw = input[index];
      const imported = sessionRecordedHybrid(this.session.config, index, raw);
      const takeover = controller !== 'manual' && !!(raw & TAS_OVERRIDE_BIT) && !imported;
      const mask = this.resolvedMask(raw, index, frame, preview);
      const source = imported ? CONTROLLER_NAMES.hybrid : takeover || controller === 'manual' ? this.words.manual : CONTROLLER_NAMES[controller];
      const sourceKind = takeover ? 'takeover' : controller === 'manual' && !imported ? 'manual' : 'ai';
      const pendingAction = sourceKind === 'ai' && mask === null && !locked &&
        this.session.frameActions?.(frame) === undefined;
      const label = mask === null && !pendingAction ? '—' : source;
      const description = pendingAction ? `${source} · ${zh ? '待计算' : 'Awaiting simulation'}`
        : takeover ? `${label} · ${this.words.overriddenInput}` : label;
      const disabled = this.busy || locked;
      const collapsed = !!this.collapsedSeats[index];
      const intent = !locked && this.assist?.surfaces.timeline && this.visibleIntent(frame, index, mask, pending);
      const score = !locked && intent ? this.frameScore(frame, index, mask, pending) : null;
      const actionable = !disabled && !this.recording;
      const prevGhostMask = pendingGhost ? ((ghostPair?.[index] ?? 0) & TAS_ACTION_MASK) : 0;
      const scoreTag = score ? `${score.score}/${score.grade}/${score.bestCapped ? 'c' : ''}/${score.winDelta != null ? Math.round(score.winDelta * 100) : ''}` : '';
      const assistKey = this.assistKey(intent, `${collapsed ? 'c' : 'e'}/${actionable ? '1' : '0'}/${scoreTag}/g${pendingGhost ? prevGhostMask : -1}`);
      seat.scoreGrade = score?.grade ?? '';
      if (seat.mask === mask && seat.disabled === disabled && seat.sourceKind === sourceKind &&
          seat.description === description && seat.assistKey === assistKey) return;
      const badgeWasHidden = seat.badge.hidden;
      const prevBadgeText = seat.badge.textContent;
      const prevBadgeGrade = seat.badge.dataset?.grade ?? '';
      const adoptFlash = !!(this._adoptedFlash && this._adoptedFlash.frame === frame &&
        this._adoptedFlash.seat === index &&
        ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - this._adoptedFlash.at) < 420);
      seat.cell?.classList?.toggle('tas-seat-collapsed', collapsed);
      this.updateIntentBadge(seat.badge, intent, { surface: 'timeline', showKeys: collapsed, actionable, score });
      if (seat.badge.dataset) seat.badge.dataset.rollout = intent?.rollout ? '1' : '';
      if (animate && !seat.badge.hidden && (badgeWasHidden || prevBadgeText !== seat.badge.textContent || prevBadgeGrade !== (seat.badge.dataset?.grade ?? ''))) {
        triggerOneShotAnim(seat.badge, adoptFlash ? 'tas-anim-adopt' : 'tas-anim-badge-in', 320);
      } else if (adoptFlash && !seat.badge.hidden) {
        triggerOneShotAnim(seat.badge, 'tas-anim-adopt', 320);
      }
      const glyphs = collapsed
        ? (mask ? ACTIONS.filter(({ bit }) => mask & bit).map(({ glyph }) => glyph).join('') : (mask === 0 ? '·' : '—'))
        : '';
      seat.source.hidden = collapsed;
      seat.source.setAttribute('aria-hidden', String(collapsed));
      seat.source.textContent = label;
      seat.source.dataset.kind = sourceKind;
      seat.source.removeAttribute?.('title');
      seat.source.dataset.tipHead = description;
      seat.source.dataset.tipBody = '';
      if (seat.keys) {
        seat.keys.hidden = !collapsed;
        seat.keys.setAttribute('aria-hidden', String(!collapsed));
        seat.keys.textContent = glyphs;
        seat.keys.removeAttribute?.('title');
        if (collapsed) {
          seat.keys.dataset.tipHead = `${description} · ${glyphs === '·' ? (zh ? '无操作' : 'Idle') : glyphs}`;
          seat.keys.dataset.tipBody = '';
        }
      }
      const intentTip = intent ? this.assistTooltipParts(intent, score) : null;
      seat.buttons.forEach((button, i) => {
        const { bit, glyph } = ACTIONS[i];
        const pressed = !!(mask & bit);
        const ghost = intent?.kind === 'hint' && !!(intent.mask & bit);
        const hasGhostKey = pendingGhost && !pressed && !!(prevGhostMask & bit);
        const wasGhost = button.classList?.contains?.('tas-assist-ghost');
        button.removeAttribute?.('title');
        if (ghost && intentTip) {
          button.dataset.tipHead = intentTip.head;
          delete button.dataset.tipKeys;
          button.dataset.tipBody = intentTip.body;
        } else if (hasGhostKey) {
          button.dataset.tipHead = zh ? '原操作（灰色残影）' : 'Previous action (ghost)';
          button.dataset.tipKeys = 'Shift+Enter';
          button.dataset.tipBody = zh ? '按 Shift+Enter 采纳本帧删除前的旧操作' : 'Press Shift+Enter to re-adopt your previous action';
        } else {
          delete button.dataset.tipHead;
          delete button.dataset.tipKeys;
          delete button.dataset.tipBody;
        }
        button.setAttribute('aria-pressed', String(pressed));
        button.classList.toggle('tas-assist-ghost', ghost);
        button.classList.toggle('tas-ghost-key', hasGhostKey);
        if (button.dataset) button.dataset.rollout = ghost && intent?.rollout ? '1' : '';
        button.textContent = pressed || ghost || hasGhostKey ? glyph : '·';
        if (seat.disabled !== disabled) button.disabled = disabled;
        if (adoptFlash && pressed) {
          triggerOneShotAnim(button, 'tas-anim-adopt', 320);
        } else if (animate && ghost && !wasGhost) {
          triggerOneShotAnim(button, 'tas-anim-suggest-in', 280);
        }
      });
      seat.mask = mask;
      seat.disabled = disabled;
      seat.sourceKind = sourceKind;
      seat.description = description;
      seat.assistKey = assistKey;
    });
    // Rows the engine has not simulated yet: only mark AI seats on frames strictly
    // beyond the map's compiled frontier (never dead tanks on already-simulated
    // frames and never manual player seats).
    const activeSession = this.session;
    const compiledFrames = typeof activeSession?.mapCompiledFrames === 'function'
      ? activeSession.mapCompiledFrames(activeSession.activeMapIndex)
      : (activeSession?.maps?.[activeSession.activeMapIndex]?.actions?.length ?? 0);
    const frameCompiled = frame < compiledFrames;
    let anySeatUnknown = false;
    row.seats.forEach((seat, i) => {
      const seatUnknown = !locked && !frameCompiled && seat.mask === null && controllers[i] !== 'manual';
      if (seatUnknown) anySeatUnknown = true;
      seat.cell?.classList?.toggle('tas-seat-unsimulated', seatUnknown);
      for (const button of seat.buttons) button.classList?.toggle('tas-btn-unsimulated', seatUnknown);
    });
    const unknown = !locked && !frameCompiled && frame < playable && (anySeatUnknown || controllers.some(c => c !== 'manual'));
    row.node.classList.toggle('tas-unsimulated', unknown);
    const hasBlunder = !locked && row.seats.some(seat => seat.scoreGrade === 'blunder');
    const hasMistake = !locked && !hasBlunder && row.seats.some(seat => seat.scoreGrade === 'mistake');
    row.node.classList.toggle('tas-row-blunder', hasBlunder);
    row.node.classList.toggle('tas-row-mistake', hasMistake);
  }

  refreshRows(playback = false, scrollTop, height) {
    const session = this.session;
    const body = this.$('tas-rows');
    if (!session) { body.replaceChildren(); this.timelineView = null; return; }
    const wrap = this.panelRoot.querySelector('.tas-table-wrap');
    const playable = session.playableLength ?? session.length;
    const top = scrollTop ?? wrap.scrollTop;
    const viewport = (height ?? wrap.clientHeight) || 360;
    const map = session.maps[session.activeMapIndex];
    let view = this.timelineView;
    const screen = timelineWindow(this.timelineDisplayLength(session), top, viewport, TIMELINE_ROW_HEIGHT, 0);
    if (this.seeking && (view?.map !== map || (view.start <= screen.start && view.end >= screen.end))) return;
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    const prevTop = view?.scrollTop ?? top;
    const deltaPx = top - prevTop;
    const absDeltaRows = Math.abs(deltaPx) / TIMELINE_ROW_HEIGHT;
    const prevPaceTs = view?.scrollPaceTs ?? 0;
    const prevSpeed = (now - prevPaceTs) < 160 ? (view?.scrollSpeedRows ?? 0) : 0;
    const scrollSpeedRows = absDeltaRows > prevSpeed ? absDeltaRows : (prevSpeed * 0.65 + absDeltaRows * 0.35);
    const scrollDir = deltaPx > 0.5 ? 1 : deltaPx < -0.5 ? -1 : ((now - prevPaceTs) < 160 ? (view?.scrollDir ?? 0) : 0);
    const fastScroll = !!(this._middleScroll || this._timelineScrollRaf || scrollSpeedRows >= 3);
    if (fastScroll && !this._middleScroll && !this._timelineScrollRaf) {
      this.setTimelineFastScroll(true, { autoClearMs: 140 });
    }
    const leadOverscan = fastScroll
      ? Math.min(20, Math.max(10, Math.ceil(scrollSpeedRows * 1.4 + 8)))
      : Math.min(12, 6 + Math.ceil(absDeltaRows));
    const trailOverscan = fastScroll ? 8 : 6;
    const total = screen.total;
    const start = Math.max(0, screen.start - (scrollDir < 0 ? leadOverscan : scrollDir > 0 ? trailOverscan : trailOverscan));
    const end = Math.min(total, screen.end + (scrollDir > 0 ? leadOverscan : scrollDir < 0 ? trailOverscan : trailOverscan));
    if (view?.body !== body || view.language !== this.language) {
      const spacer = () => {
        const node = body.ownerDocument.createElement('tr');
        node.className = 'tas-spacer';
        node.setAttribute('aria-hidden', 'true');
        const cell = body.ownerDocument.createElement('td');
        cell.colSpan = 4 + 5 * this.collapsedSeats.filter((_, seat) => this.timelineActionsVisible(seat)).length;
        node.append(cell);
        return node;
      };
      view = { body, language: this.language, rows: new Map(), pool: [], top: spacer(), bottom: spacer() };
      body.replaceChildren(view.top, view.bottom);
      this.timelineView = view;
    }
    view.pool ??= [];
    const topHeight = start * TIMELINE_ROW_HEIGHT;
    const bottomHeight = (total - end) * TIMELINE_ROW_HEIGHT;
    if (view.topHeight !== topHeight) {
      view.top.children[0].style.height = `${topHeight}px`;
      view.topHeight = topHeight;
    }
    if (view.bottomHeight !== bottomHeight) {
      view.bottom.children[0].style.height = `${bottomHeight}px`;
      view.bottomHeight = bottomHeight;
    }
    if (view.start !== start || view.end !== end) {
      for (const [frame, row] of view.rows) {
        if (frame >= start && frame < end) continue;
        row.node.remove();
        view.rows.delete(frame);
        if (view.pool.length < 220) view.pool.push(row);
      }
    }
    view.start = start;
    view.end = end;
    view.total = total;
    view.scrollTop = top;
    view.scrollSpeedRows = scrollSpeedRows;
    view.scrollDir = scrollDir;
    view.scrollPaceTs = now;
    const compiledLen = typeof session.mapCompiledFrames === 'function'
      ? session.mapCompiledFrames(session.activeMapIndex)
      : (map.actions?.length ?? 0);
    const actionEnd = Math.min(end, compiledLen);
    const canAppend = !map.completed && session.markers?.settlement == null && session.activeMapIndex === session.maps.length - 1;
    const labels = new Map();
    const marks = this.roundMarkers();
    for (const mark of marks) {
      if (!labels.has(mark.frame)) labels.set(mark.frame, []);
      labels.get(mark.frame).push(mark);
    }
    const markKey = marks.map(mark => `${mark.kind}:${mark.frame}`).join(',');
    const ghostKey = `${session.length}/${session.ghostEnd ?? 0}/${this.inputSeat()}`;
    const previewBlocked = this._scrollSeeking || ((this._suppressPreviewUntil ?? 0) > now);
    const allowPreview = !playback && !fastScroll && !previewBlocked;
    const assistSig = `${this.assist?.render ? 1 : 0}/${this.assist?.surfaces?.timeline ? 1 : 0}/${this.assist?.surfaces?.score !== false ? 1 : 0}/${this.assist?.scope ?? ''}/${this.assist?.mode ?? ''}/${session.intentVersion ?? 0}`;
    const rowStateKey = `${markKey}|${canAppend ? 1 : 0}|${playable}|${ghostKey}|${session._mapCacheRevision ?? 0}|${this.busy ? 1 : 0}|${this.recording ? 1 : 0}|${this.isReadOnlyRecording() ? 1 : 0}|${this.collapsedSeats[0] ? 1 : 0}${this.collapsedSeats[1] ? 1 : 0}|${assistSig}`;
    const oldFrame = view.frame;
    const cursor = session.frame;
    const unchangedMap = view.map === map && (
      (playback && view.markKey === markKey && view.canAppend === canAppend && view.ghostKey === ghostKey) ||
      (!playback && !this._ghostFadeAnim && oldFrame !== cursor && view.rowStateKey === rowStateKey && view.allowPreview === allowPreview)
    );
    const visualCursor = this.centerFollow === true && Number.isFinite(this._visualFrame)
      ? Math.max(0, Math.min(total - 1, Math.round(this._visualFrame)))
      : cursor;
    if (this.centerFollow !== true) this._positionPlayhead(cursor * TIMELINE_ROW_HEIGHT - (scrollTop ?? wrap.scrollTop));
    const oldVisual = view.visualFrame;
    const canBatch = typeof body.ownerDocument?.createDocumentFragment === 'function';
    let next = view.bottom;
    let pendingRun = null;
    let pendingAnchor = null;
    const flushRun = () => {
      if (!pendingRun?.length) return;
      const anchor = pendingAnchor?.parentNode === body ? pendingAnchor
        : (view.bottom?.parentNode === body ? view.bottom : null);
      if (canBatch && pendingRun.length > 1) {
        const frag = body.ownerDocument.createDocumentFragment();
        for (let i = pendingRun.length - 1; i >= 0; i--) frag.append(pendingRun[i]);
        body.insertBefore(frag, anchor);
      } else {
        for (let i = pendingRun.length - 1; i >= 0; i--) body.insertBefore(pendingRun[i], anchor);
      }
      pendingRun.length = 0;
    };
    const allowRowAnim = !playback && !fastScroll && !!this.hooks.paused?.();
    for (let frame = end - 1; frame >= start; frame--) {
      let row = view.rows.get(frame);
      const newRow = !row;
      if (!row) {
        const pooled = view.pool.pop();
        row = pooled ? this.reuseTimelineRow(pooled, frame) : this.createTimelineRow(body.ownerDocument, frame);
        view.rows.set(frame, row);
        if (!pendingRun || !pendingRun.length) {
          pendingRun = [row.node];
          pendingAnchor = next;
        } else {
          pendingRun.push(row.node);
        }
      } else {
        if (pendingRun?.length) flushRun();
        next = row.node;
      }
      // A catch-up slice can generate actions for several frames before paint.
      if (newRow || !unchangedMap || frame === oldFrame || frame === cursor ||
          (this.recording && frame > oldFrame && frame < cursor) ||
          (frame >= view.actionEnd && frame < actionEnd))
        this.updateTimelineRow(row, frame, canAppend && frame === session.length, labels.get(frame), playable, {
          animate: allowRowAnim && (!newRow || !!this._ghostFadeAnim),
          allowPreview,
        });
      if (newRow || frame === oldVisual || frame === visualCursor || frame === oldFrame || frame === cursor) {
        row.node.classList.toggle('tas-playhead-row', this.centerFollow === true && frame === visualCursor);
      }
    }
    if (pendingRun?.length) flushRun();
    if (allowRowAnim && this._ghostFadeAnim) this._ghostFadeAnim = null;
    view.map = map;
    view.markKey = markKey;
    view.ghostKey = ghostKey;
    view.canAppend = canAppend;
    view.rowStateKey = rowStateKey;
    view.allowPreview = allowPreview;
    view.frame = cursor;
    view.visualFrame = visualCursor;
    view.actionEnd = actionEnd;
  }

  refreshGeneratedRows() {
    const view = this.timelineView;
    const session = this.session;
    const length = typeof session?.mapCompiledFrames === 'function'
      ? session.mapCompiledFrames(session.activeMapIndex)
      : (session?.maps[session.activeMapIndex]?.actions?.length ?? 0);
    if (view && length > view.start && Math.min(view.end, length) !== view.actionEnd) this.refreshRows();
  }
}
