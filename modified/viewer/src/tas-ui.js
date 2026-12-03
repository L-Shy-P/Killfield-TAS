/** Frame editor only. Physics, AI and snapshots stay in the original engine. */
import { pickerMarkup, mountPickers, syncPickers } from './themed-picker.js?v=t05-score-20261128';
import { AI_CONTROLLERS, CONTROLLER_NAMES, DEFAULT_AUTO_LOAD_MODELS, hasEvalHeadController, normalizeControllerId } from './controllers.js?v=ux9-perf-20261203';
import { mapSeed } from './tas-project.js?v=ux9-perf-20261203';
import { TAS_ACTION_MASK, TAS_OVERRIDE_BIT, TAS_RANKED_EDIT_BIT } from './tas.js?v=ux9-perf-20261203';
import { isRankedReplay, rankedExportAllowed } from './tas-ranked-replay.js?v=record-20261126';
import {
  scoreAction, evaluateMovementAndFire, summarizeScores, adjacentIssueFrame,
  gradeMeta, winProbability, MOVE_COMBOS, MOVE_GRID_ORDER,
} from './tas-scoring.js?v=ux9-perf-20261203';
import { r21ActionToMask, r21MaskToAction } from './r21.js?v=ux9-perf-20261203';

const SCORABLE_SOURCES = new Set([
  't10', 't08r2', 't05', 'r21', 'fable', 'prism2',
  'anchor3', 'hybridnight2', 'hybrid_src', 'hybrid', 'hybridnight', 'anchor', 'anchor2',
]);
const isScorableSource = (id) => SCORABLE_SOURCES.has(id) ||
  AI_CONTROLLERS.some(c => c.id === id && c.imported && (c.stateful !== 'observer' || c.hasLogits !== false));
const DEFAULT_ASSIST_SOURCE = 'follow';
const ASSIST_STORAGE_KEY = 'killfield-tas-assist-v1';
const CENTER_FOLLOW_STORAGE_KEY = 'killfield-tas-center-follow-v1';
const HOVER_TIP_DELAY_MS = 260;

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

function saveCenterFollow(on) {
  try {
    localStorage.setItem(CENTER_FOLLOW_STORAGE_KEY, on ? '1' : '0');
  } catch {
    // Non-fatal in private/sandboxed contexts.
  }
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
      const saved = typeof rawSaved === 'string' ? normalizeControllerId(rawSaved) : rawSaved;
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
export const TIMELINE_ROW_HEIGHT = 27;

// Rendering budget only. Scrolling is independent of the simulation cursor.
export function timelineWindow(length, scrollTop, height, rowHeight = TIMELINE_ROW_HEIGHT, overscan = 10) {
  const total = length + 1;
  const visible = Math.max(1, Math.ceil(height / rowHeight));
  const maxFirst = Math.max(0, total - visible);
  const first = Math.min(maxFirst, Math.max(0, Math.floor(scrollTop / rowHeight)));
  return { start: Math.max(0, first - overscan), end: Math.min(total, first + visible + overscan), total };
}
const ACTIONS = [
  { bit: 1, glyph: '↑', zh: '前进', en: 'Forward' },
  { bit: 2, glyph: '↓', zh: '后退', en: 'Reverse' },
  { bit: 4, glyph: '←', zh: '左转', en: 'Turn left' },
  { bit: 8, glyph: '→', zh: '右转', en: 'Turn right' },
  { bit: 16, glyph: '●', zh: '开火', en: 'Fire' },
];
const KEY_BITS = { w: 1, s: 2, a: 4, d: 8, arrowup: 1, arrowdown: 2, arrowleft: 4, arrowright: 8, ' ': 16 };
const sessionRecordedHybrid = (config, seat, mask) => seat === 0
  && config.ranked?.opponent === 'hybrid' && (mask & TAS_OVERRIDE_BIT) && !(mask & TAS_RANKED_EDIT_BIT);
const CODE_BITS = { KeyW: 1, KeyS: 2, KeyA: 4, KeyD: 8, ArrowUp: 1, ArrowDown: 2, ArrowLeft: 4, ArrowRight: 8, Space: 16 };
const CODE_SHORTCUT = {
  KeyZ: 'z', KeyY: 'y', KeyG: 'g', KeyF: 'f', KeyQ: 'q', KeyE: 'e', KeyJ: 'j', KeyX: 'x', KeyI: 'i',
  Tab: 'tab', Slash: '/', Space: ' ', Comma: ',', Period: '.',
};
const VIDEO_RESOLUTIONS = { '720p': [1280, 720], '1080p': [1920, 1080] };
const VIDEO_FRAME_RATES = [25, 30, 60];

function downloadFile(blob, filename) {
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
    save: '存档', load: '读档', slot: '槽位', export: '导出工程', import: '导入工程',
    videoExport: '导出视频', videoResolution: '分辨率', videoFrameRate: '帧率', videoAudio: '游戏音效',
    videoInfo: '全工程 · WebM · 场地及比分', videoAudioUnavailable: '浏览器不支持音频编码，可导出无声 WebM。',
    videoUnavailable: '请使用支持 WebCodecs 视频编码的 Chrome 或 Edge。', videoEmpty: '录入至少一帧后即可导出视频。',
    videoPreparing: '正在准备视频…', videoRendering: '正在渲染', videoSaving: '正在生成文件…',
    videoCancel: '取消导出', videoCancelling: '正在取消导出…', videoCancelled: '视频导出已取消。',
    videoDone: '视频已导出。', videoError: '视频导出失败。',
    timeline: '输入时间轴', timelineHint: '点击帧号定位；点击格子修改该帧输入。',
    hint: 'J 录制 · G 回放本局 · Q / E 切图 · < / > 逐帧 · Ctrl Z / Y 撤销 / 重做',
    position: '帧号表示该帧动作执行前的状态。回退后可直接改写，后续输入会保留。',
    ready: '', saved: '已保存槽位', loaded: '已恢复槽位',
    imported: '工程已导入', exported: '工程已导出', working: '正在重放',
    invalidSeed: '种子必须是 0 到 4294967295 的整数。', invalidCount: '帧数必须是 1 到 10000 的整数。',
    fileLarge: '文件超过 32 MiB，请拆成较短工程。', busy: '重放中，请稍候。',
    slotNote: '槽位随工程导出；自动草稿保存在本机，仍建议导出备份。', ai: 'AI 控制',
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
    save: 'Save state', load: 'Load state', slot: 'Slot', export: 'Export project', import: 'Import project',
    videoExport: 'Export video', videoResolution: 'Resolution', videoFrameRate: 'Frame rate', videoAudio: 'Game audio',
    videoInfo: 'Full project · WebM · Arena and score', videoAudioUnavailable: 'Audio encoding is unavailable. You can export a silent WebM.',
    videoUnavailable: 'Use Chrome or Edge with WebCodecs video encoding support.', videoEmpty: 'Record at least one frame to export a video.',
    videoPreparing: 'Preparing video…', videoRendering: 'Rendering', videoSaving: 'Finalizing video…',
    videoCancel: 'Cancel export', videoCancelling: 'Cancelling export…', videoCancelled: 'Video export cancelled.',
    videoDone: 'Video exported.', videoError: 'Video export failed.',
    timeline: 'Input timeline', timelineHint: 'Click a frame to seek; click a cell to edit that input.',
    hint: 'J record · G play round · Q / E switch map · < / > step · Ctrl Z / Y undo / redo',
    position: 'Frame numbers identify the state before that frame’s action. Editing keeps later inputs.',
    ready: '', saved: 'Saved slot', loaded: 'Restored slot',
    imported: 'Project imported', exported: 'Project exported', working: 'Replaying',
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
    this.keyBindings = new Map();
    this.frameChord = null;
    this.mousePad = null;
    this.autoAdvance = true;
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
    this.build();
    this.$('tas-help').addEventListener('click', () => this.run(() => {
      this.stopRecording();
      this.$('tas-help-dialog').showModal();
      this.dialogOpen = true;
    }));
    window.addEventListener('keydown', (event) => this.onKey(event), true);
    window.addEventListener('keyup', (event) => this.onKeyUp(event), true);
    window.addEventListener('pointerdown', event => this.onPointerDown(event), true);
    window.addEventListener('focusin', event => this.onFocusIn(event));
    window.addEventListener('blur', () => {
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
    const rebuildRoots = [this.panelRoot, this.toolsRoot, this.configRoot].filter(r => r?.classList);
    for (const r of rebuildRoots) r.classList.add('tas-rebuilding');
    const focused = document.activeElement;
    const previousZone = this.active ? this.focusZone(focused) : null;
    const previousScroll = this.panelRoot.querySelector('.tas-table-wrap')?.scrollTop ?? 0;
    const wasFollowing = this.timelineFollow;
    const videoResolution = this.$('tas-video-resolution')?.value ?? '1080p';
    const videoFrameRate = this.$('tas-video-fps')?.value ?? '25';
    const videoAudio = this.$('tas-video-audio')?.checked ?? true;
    const w = this.words;
    const controllers = this.session?.controllersAt?.() ?? this.session?.config.controllers ?? ['manual', 'hybrid'];
    const options = [{ value: 'manual', label: w.manual },
      ...AI_CONTROLLERS.map(({ id, name, tas }) => ({
        value: id,
        label: tas === false ? `${name}${this.language === 'zh' ? ' · TAS 不可用' : ' · unavailable in TAS'}` : name,
        disabled: tas === false,
      }))];
    this.configRoot.innerHTML = `
      ${pickerMarkup({ id: 'tas-controller-0', label: w.red, options, value: controllers[0], theme: 'red' })}
      <span class="versus">vs</span>
      ${pickerMarkup({ id: 'tas-controller-1', label: w.black, options, value: controllers[1], theme: 'black' })}`;
    const zh = this.language === 'zh';
    this.configRoot.querySelectorAll('select').forEach((select, seat) => {
      select.value = controllers[seat];
      const picker = select.closest('[data-theme-picker]');
      if (picker) {
        picker.removeAttribute?.('title');
        picker.dataset.tipHead = zh ? `切换${seat === 0 ? w.red : w.black}操作方` : `Switch ${seat === 0 ? w.red : w.black} controller`;
        picker.dataset.tipBody = zh ? '从当前帧切换此阵营的输入来源（玩家或 AI）' : 'Switch this seat controller starting from the current frame';
      }
    });
    const speedOptions = ['¼×', '½×', '1×', '2×', '4×'].map((label, index) => ({ value: [0.25, 0.5, 1, 2, 4][index], label }));
    const tip = (button, label, keys = '') =>
      `<span class="tas-hint">${button}<span class="tas-tooltip" aria-hidden="true">${label}${keys ? `<kbd>${keys}</kbd>` : ''}</span></span>`;
    const assistSources = [
      { value: 'follow', label: zh ? '跟随当前 AI（玩家用 Hybrid）' : 'Follow seat AI (Hybrid for player)' },
      { value: 'off', label: zh ? '关闭' : 'Off' },
      ...AI_CONTROLLERS.filter(model => model.tas !== false).map(({ id, name }) => ({ value: id, label: name })),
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
          ${tip(`<button id="tas-global-play" class="tas-play-button" type="button" aria-label="${projectPlayback}" aria-keyshortcuts="Space">▶</button>`, projectPlayback, space)}
          ${tip(`<button id="tas-map-next" type="button" aria-label="${nextMap}" aria-keyshortcuts="E">›</button>`, nextMap, 'E')}
        </div>
        <div id="tas-global-track" class="tas-global-track"><div class="tas-global-rail" aria-hidden="true"><span class="tas-global-fill"></span></div><input id="tas-global-range" data-tas-zone="global" type="range" min="0" max="0" value="0" step="1"><div class="tas-global-ticks" id="tas-global-ticks" aria-hidden="true"></div></div>
        <div id="tas-game-controls" class="tas-game-controls"></div></div>`;
    const shortcuts = [
      [zh ? '逐帧编辑' : 'Frame editing', [
        [[['↑ ↓ ← →'], ['W A S D']], zh ? '切换本帧动作' : 'Toggle frame actions'],
        [[[space]], zh ? '切换本帧射击' : 'Toggle fire on this frame'],
        [[['Del'], ['Backspace']], zh ? '清空本帧当前方输入' : 'Clear current side on this frame'],
        [[['/']], zh ? '切换自动步进' : 'Toggle auto-step'],
        [[['<'], ['>']], zh ? '上一帧 / 下一帧' : 'Previous / next frame'],
        [[[zh ? '滚轮' : 'Wheel']], zh ? '居中模式下滚动时间轴直接切帧；在控制条上逐帧' : 'Scroll timeline to select frame (Center); step over controls'],
        [[['X']], zh ? '切换编辑方' : 'Switch editing side'],
        [[['Tab']], zh ? '采纳当前帧 AI 意图（兼容 I）' : 'Apply AI intent (I also works)'],
        [[['Shift', 'I']], zh ? '显示 / 隐藏 AI 意图' : 'Show / hide AI intent'],
      ]],
      [zh ? '录制与播放' : 'Recording and playback', [
        [[['J']], zh ? '开始 / 停止实时录制' : 'Start / stop live recording'],
        [[['G']], zh ? '播放 / 暂停本局' : 'Play / pause this round'],
        [[['F']], zh ? '全屏 / 退出全屏' : 'Toggle fullscreen'],
        [[[space]], zh ? '实时录制时射击，全屏或全局进度条上播放 / 暂停整场' : 'Fire while recording, play / pause the project in fullscreen or on the project timeline'],
        [[['Q'], ['E']], zh ? '上一张 / 下一张地图' : 'Previous / next map'],
        [[['Ctrl', 'Z'], ['Ctrl', 'Y']], zh ? '撤销 / 重做' : 'Undo / redo'],
      ]],
    ];
    const escHtml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const renderShortcutKeys = (spec) => spec
      .map(chord => chord.map(k => `<kbd class="kbd-key">${escHtml(k)}</kbd>`).join('<span class="kbd-plus" aria-hidden="true">+</span>'))
      .join('<span class="kbd-sep" aria-hidden="true">/</span>');
    const undoIcon = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M5.2 4.2 2.2 7.2l3 3M2.8 7.2h6.8a3.4 3.4 0 1 1 0 6.8H7.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const redoIcon = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M10.8 4.2 13.8 7.2l-3 3M13.2 7.2H6.4a3.4 3.4 0 1 0 0 6.8h2.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const assistIcon = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/><circle cx="5.5" cy="4.5" r="1.6" fill="var(--surface)" stroke="currentColor" stroke-width="1.35"/><circle cx="10.8" cy="8" r="1.6" fill="var(--surface)" stroke="currentColor" stroke-width="1.35"/><circle cx="6.8" cy="11.5" r="1.6" fill="var(--surface)" stroke="currentColor" stroke-width="1.35"/></svg>';
    const centerIcon = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M2.5 8h11M8 2.5v2.2M8 11.3v2.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="8" r="2.1" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
    const folderIcon = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.4h5.3A1.2 1.2 0 0 1 14 5.6v6.2a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8Z" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>';
    this.toolsRoot.innerHTML = `<button id="tas-library-toggle" class="tas-project-bar" type="button" aria-haspopup="dialog" aria-controls="tas-library" data-tip-head="${zh ? '管理与切换 TAS 工程' : 'Manage & switch TAS projects'}" data-tip-body="${zh ? '点击展开工程列表、导入导出与草稿恢复' : 'Click to switch projects, import/export, or restore drafts'}"><span class="tas-project-bar-tag">${zh ? 'TAS工程' : 'TAS Project'}</span><span id="tas-project-pill-name" class="tas-project-bar-name"></span></button>`;
    const timelineColumns = `<colgroup><col class="tas-frame-column">${[0, 1].map(seat =>
              `<col class="tas-source-column${this.collapsedSeats[seat] ? ' tas-collapsed' : ''}" data-source-col="${seat}">${ACTIONS.map(() => `<col data-actions-for="${seat}"${this.collapsedSeats[seat] ? ' hidden' : ''}>`).join('')}`).join('')}<col class="tas-event-column"></colgroup>`;
    const recordingControls = `
      <div class="tas-record-controls" role="group" aria-label="${zh ? '录制方式与设置' : 'Recording modes and options'}">
        <div class="tas-choice tas-segmented" role="group" aria-label="${w.recordMode}">
          <button type="button" data-capture-mode="frame" data-tip-head="${zh ? '逐帧录制' : 'Frame editing'}" data-tip-body="${zh ? '暂停状态下按方向键逐帧精调输入' : 'Edit inputs frame-by-frame while paused'}">${zh ? '逐帧' : 'Frame'}</button>
          <button type="button" data-capture-mode="live" data-tip-head="${zh ? '实时录制' : 'Live recording'}" data-tip-body="${zh ? '按实际流速边操作边写入时间轴（J 开始/停止）' : 'Record live gameplay to the timeline (J to toggle)'}">${zh ? '实时' : 'Live'}</button>
        </div>
        <div class="tas-record-options" id="tas-frame-options">
          <div class="tas-choice tas-segmented" role="group" aria-label="${zh ? '逐帧输入方式' : 'Frame input mode'}">
            <button type="button" data-frame-write="toggle" data-tip-head="${zh ? '切换按键' : 'Toggle inputs'}" data-tip-body="${zh ? '在已有按键上单独开关某个键，不覆盖其他键' : 'Toggle individual keys on top of existing frame inputs'}">${zh ? '切换按键' : 'Toggle'}</button>
            <button type="button" data-frame-write="overwrite" data-tip-head="${zh ? '覆盖本帧' : 'Replace frame'}" data-tip-body="${zh ? '键盘组合键整帧替换当前方输入；Del/Backspace 清空' : 'Keyboard chords replace the whole frame; Del/Backspace clears'}">${zh ? '覆盖本帧' : 'Replace'}</button>
          </div>
          <button id="tas-auto-advance" type="button" aria-keyshortcuts="/" aria-pressed="${this.autoAdvance !== false}" data-tip-head="${autoStep} (/)" data-tip-body="${zh ? '开启后每次写入输入自动前进到下一帧' : 'Automatically step forward after each frame input'}">${autoStep} <span id="tas-auto-state"></span></button>
        </div>
        <div class="tas-record-options" id="tas-live-options" hidden>
          <div class="tas-choice tas-segmented" role="group" aria-label="${zh ? '实时写入方式' : 'Live recording write mode'}">
            <button type="button" data-live-write="append" data-tip-head="${w.appendOnly}" data-tip-body="${zh ? '跳到末尾继续追加新帧，不覆盖旧内容' : 'Jump to the end and append new frames'}">${w.appendOnly}</button>
            <button type="button" data-live-write="overwrite" data-tip-head="${w.overwrite}" data-tip-body="${zh ? '从当前帧开始直接覆盖写入后续输入' : 'Overwrite inputs starting from the current frame'}">${w.overwrite}</button>
          </div>
          <button id="tas-record" class="tas-record-button" type="button" aria-keyshortcuts="J" aria-pressed="false" data-tip-head="${zh ? '开始 / 停止实时录制 (J)' : 'Start / stop live recording (J)'}" data-tip-body="${zh ? '实时录制时用方向键/WASD操作，空格开火，J 停止' : 'Use arrows/WASD to drive, Space to fire, J to stop'}">${zh ? '录制' : 'Record'}</button>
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
      ...AI_CONTROLLERS.filter(model => model.tas !== false).map(({ id, name }) => ({ value: id, label: name })),
      { value: 'off', label: zh ? '关闭辅助' : 'Assist off' },
    ];
    this.panelRoot.innerHTML = `
      <dialog id="tas-library" class="tas-dialog tas-anchored-dialog tas-project-dialog" aria-labelledby="tas-project-title">
        <input id="tas-file" type="file" accept=".json,application/json" hidden>
        <div class="tas-drop-overlay" id="tas-project-drop-overlay" aria-hidden="true">
          <strong>${zh ? '松开即可导入 TAS 工程 / 原版录像 (.json)' : 'Drop TAS project or replay (.json) to import'}</strong>
        </div>
        <div class="tas-help-heading">
          <h2 id="tas-project-title">${zh ? '工程管理' : 'Project manager'}</h2>
          <form method="dialog"><button type="submit" aria-label="${zh ? '关闭工程管理' : 'Close project manager'}" autofocus>×</button></form>
        </div>
        <div id="tas-project-meta">
          <label class="tas-project-name">${zh ? '工程名称' : 'Project name'} <input id="tas-project-name" type="text" maxlength="120" autocomplete="off"></label>
          <button id="tas-project-save" type="button">${zh ? '保存名称' : 'Save name'}</button>
          <div class="tas-project-path-row">
            <p id="tas-project-path"></p>
            <button id="tas-project-reveal" type="button" class="tas-project-reveal" hidden data-tip-head="${zh ? '打开项目所在文件夹' : 'Open project folder'}" data-tip-body="${zh ? '在系统资源管理器中定位当前工程文件' : 'Reveal project folder in file manager'}">${folderIcon}<span>${zh ? '打开位置' : 'Open folder'}</span></button>
          </div>
        </div>
        <button id="tas-project-list-toggle" type="button" class="tas-project-list-toggle" hidden></button>
        <div id="tas-project-list" class="tas-project-list" aria-label="${zh ? '本地工程' : 'Local projects'}"></div>
        <p id="tas-project-status" class="tas-note" role="status"></p>
        <nav class="tas-project-nav tas-button-group" aria-label="${zh ? '工程文件' : 'Project files'}">
        <button id="tas-new" type="button" aria-label="${w.fresh}">${zh ? '新建' : 'New'}</button>
        <button id="tas-import" type="button" data-tip-head="${zh ? '导入工程' : 'Import project'}" data-tip-body="${zh ? '导入 TAS 工程或原版录像 JSON，也支持直接拖入' : 'Import TAS project or original replay JSON (or drag & drop)'}">${zh ? '导入' : 'Import'}</button>
        <button id="tas-export" type="button">${w.export}</button>
        <button id="tas-export-ranked" type="button" hidden>${zh ? '导出原版录像' : 'Export original replay'}</button>
        <button id="tas-video-open" type="button" aria-haspopup="dialog" aria-controls="tas-video-dialog">${w.videoExport}</button>
        </nav>
        <div class="tas-file-row">
          <button id="tas-drafts" type="button">${w.drafts}</button>
          <span class="tas-project-drop-hint">${zh ? '支持拖入 .json 直接导入' : 'Drag & drop .json to import'}</span>
        </div>
        <div id="tas-draft-list" class="tas-draft-list" hidden></div><p id="tas-draft-status" class="tas-note" role="status"></p>
      </dialog>
      <dialog id="tas-video-dialog" class="tas-dialog tas-project-dialog" aria-labelledby="tas-video-title">
        <div class="tas-help-heading">
          <h2 id="tas-video-title">${w.videoExport}</h2>
          <button id="tas-video-back" type="button" autofocus>${zh ? '返回' : 'Back'}</button>
        </div>
        <section class="tas-video-export" aria-label="${w.videoExport}">
          <div class="tas-video-row">
            ${pickerMarkup({ id: 'tas-video-resolution', label: w.videoResolution, compact: true, value: videoResolution,
              options: Object.keys(VIDEO_RESOLUTIONS).map(value => ({ value, label: value })) })}
            ${pickerMarkup({ id: 'tas-video-fps', label: w.videoFrameRate, compact: true, value: videoFrameRate,
              options: VIDEO_FRAME_RATES.map(value => ({ value, label: `${value} fps` })) })}
            <label class="tas-video-audio"><input id="tas-video-audio" type="checkbox" aria-describedby="tas-video-note"${videoAudio ? ' checked' : ''}> ${w.videoAudio}</label>
            <button id="tas-video-start" type="button" aria-describedby="tas-video-note">${zh ? '开始导出' : 'Start export'}</button>
          </div>
          <p id="tas-video-note" class="tas-note">${w.videoInfo}</p>
          <div id="tas-video-job" class="tas-video-row" hidden>
            <progress id="tas-video-progress" aria-label="${w.videoExport}"></progress>
            <button id="tas-video-cancel" type="button">${w.videoCancel}</button>
          </div>
          <p id="tas-video-status" class="tas-note" role="status"></p>
        </section>
      </dialog>
      <dialog id="tas-assist-dialog" class="tas-dialog tas-anchored-dialog tas-assist-dialog" aria-labelledby="tas-assist-title">
        <div class="tas-help-heading">
          <div class="tas-assist-heading-title">
            <h2 id="tas-assist-title">${zh ? '操作辅助' : 'Operation Assist'}</h2>
            <span id="tas-assist-progress" class="tas-assist-progress"></span>
          </div>
          <form method="dialog"><button type="submit" aria-label="${zh ? '关闭操作辅助' : 'Close operation assist'}" autofocus>×</button></form>
        </div>
        <section class="tas-assist-form">
          <div class="tas-assist-switches">
            <label class="tas-switch"><input id="tas-assist-enabled" type="checkbox"${this.assist.enabled ? ' checked' : ''}><span class="tas-switch-track" aria-hidden="true"></span><span>${zh ? '实时计算' : 'Live compute'}</span></label>
            <label class="tas-switch"><input id="tas-assist-render" type="checkbox"${this.assist.render ? ' checked' : ''}><span class="tas-switch-track" aria-hidden="true"></span><span>${zh ? '显示辅助' : 'Show assist'}</span></label>
            <label class="tas-switch" data-tip-head="${zh ? '权重评分' : 'Weight scoring'}" data-tip-body="${zh ? '开启后显示 9 档走位分级、独立射击分数与局势复盘统计；关闭则仅展示推荐按键' : 'Show 9-tier move grades, separate fire scores & review stats; off shows recommended keys only'}"><input id="tas-assist-score" type="checkbox"${this.assist.surfaces?.score !== false ? ' checked' : ''}><span class="tas-switch-track" aria-hidden="true"></span><span>${zh ? '权重评分' : 'Scores'}</span></label>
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
              <button type="button" data-assist-mode="rollout" aria-pressed="${String(this.assist.mode === 'rollout')}" data-tip-head="${zh ? '连续建议' : 'Continuous rollout'}" data-tip-body="${zh ? '从起点起按 AI 自己的推荐动作向下连续推演；逐帧按 Tab 采纳不会清空后续预测' : 'Roll AI recommendations continuously forward; pressing Tab preserves precomputed future frames'}">${zh ? '连续建议' : 'Continuous'}</button>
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
          <div class="tas-assist-sources">
            ${[0, 1].map(seat => `
              <div class="tas-assist-source-card">
                <div class="tas-assist-source-head">
                  <span class="tas-assist-seat-tag ${seat === 0 ? 'tas-red' : ''}">${seat === 0 ? w.red : w.black}</span>
                  <span id="tas-assist-effective-${seat}" class="tas-assist-effective"></span>
                </div>
                ${pickerMarkup({ id: `tas-assist-source-${seat}`, label: '', compact: true, value: this.assist.sources[seat], options: assistSources, theme: seat === 0 ? 'red' : 'black' })}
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
          <p class="tas-note">${zh ? '按 Tab 一键采纳建议（开启自动步进后可连续按 Tab 顺延采纳），Shift+I 快速显隐。设置自动保存。' : 'Press Tab to adopt advice (with Auto-step on, tap Tab continuously), Shift+I to toggle visibility. Preferences save automatically.'}</p>
        </section>
      </dialog>
      <dialog id="tas-new-dialog" class="tas-dialog tas-project-dialog" aria-labelledby="tas-new-title">
        <h2 id="tas-new-title">${w.fresh}</h2>
        <p id="tas-new-note"></p>
        <form id="tas-new-form" class="tas-new-form">
          <label class="tas-project-name">${zh ? '工程名称' : 'Project name'}
            <input id="tas-new-name" type="text" maxlength="120" placeholder="${zh ? '未命名工程' : 'Untitled project'}" autocomplete="off" autofocus>
          </label>
          <div class="tas-video-row">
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
            <label class="tas-seed"><span>${w.seed}</span><input id="tas-seed" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" placeholder="${zh ? '旧版序列' : 'Legacy sequence'}"></label>
            <button id="tas-random-seed" type="button" data-tip-head="${zh ? '随机地图种子' : 'Random map seed'}" data-tip-body="${zh ? '生成一个随机种子，点击应用种子后生效' : 'Fill a random seed; click Apply to regenerate'}">${zh ? '随机' : 'Random'}</button>
            <button id="tas-apply-seed" type="submit" data-tip-head="${w.applySeed}" data-tip-body="${zh ? '按输入的种子重新生成本张地图，保留已录输入' : 'Regenerate this map with the entered seed while keeping inputs'}">${w.applySeed}</button>
          </form>
        </div>
      </div>
      <p id="tas-map-info" class="tas-note"></p>
      <section class="tas-deck-card" data-tas-zone="timeline">
        <div class="tas-deck-header">
          <div class="tas-deck-header-left">
            <button id="tas-deck-toggle" type="button" class="tas-disclosure" aria-expanded="${this.deckOpen !== false}" aria-controls="tas-tactical-deck" data-tip-head="${zh ? '展开 / 收起当前帧评价' : 'Show / hide current-frame evaluation'}" data-tip-body="${zh ? '查看当前帧的走位、射击评分与建议操作。' : 'See ratings for movement and fire, and the suggested input for this frame.'}">${zh ? '评价' : 'Eval'}</button>
            <div class="tas-deck-eval-picker" data-tip-head="${zh ? '一键切换评价 AI' : 'Switch evaluating AI'}" data-tip-body="${zh ? '直接为当前编辑方选择提供走位/射击评分与意图的 AI' : 'Pick the AI that scores & guides the active side in one click'}">
              ${pickerMarkup({ id: 'tas-deck-eval-source', label: zh ? '评价' : 'Eval', compact: true, value: this.assist.sources[this.editSeat === 1 ? 1 : 0] ?? DEFAULT_ASSIST_SOURCE, options: evalQuickSources })}
            </div>
            <button id="tas-assist-open" class="tas-assist-btn tas-icon-text-btn" type="button" aria-haspopup="dialog" aria-controls="tas-assist-dialog" data-tip-head="${zh ? '操作辅助设置 (Shift+I 显隐)' : 'Operation assist settings (Shift+I toggle)'}" data-tip-body="${zh ? '配置逐帧/连续建议、权重评分、显示位置与双方来源' : 'Configure per-frame/rollout advice, scoring, surfaces & seat sources'}">${assistIcon}<span>${zh ? '操作辅助' : 'Assist'}</span></button>
          </div>
          <div class="tas-deck-header-mid">
            ${recordingControls}
          </div>
          <div class="tas-deck-header-right">
            <button id="tas-override" type="button" class="tas-resume-ai" hidden data-tip-head="${w.resumeAi}" data-tip-body="${zh ? '取消当前帧人工接管，交还给原 AI 控制' : 'Release manual override and return this frame to AI'}"></button>
            <div class="tas-seat-select tas-segmented tas-button-group" role="group" aria-label="${zh ? '编辑方' : 'Editing seat'}">
              ${[w.red, w.black].map((name, seat) => `<button type="button" data-seat-select="${seat}" aria-keyshortcuts="X" aria-pressed="false" data-tip-head="${editSide} (X)" data-tip-body="${zh ? `切换下方操作面板与键盘编辑目标为${name}` : `Edit and inspect ${name} in the deck and timeline`}">${name}</button>`).join('')}
            </div>
          </div>
        </div>
        <div id="tas-deck-collapse" class="tas-collapse-box tas-deck-collapse" data-collapsed="${this.deckOpen === false ? '1' : '0'}">
          <div class="tas-collapse-inner">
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
                <div class="tas-verdict-strip">
                  <div id="tas-tactical-detail" class="tas-tactical-detail"></div>
                  <button id="tas-pad-intent" type="button" class="tas-assist-badge tas-verdict-apply" hidden></button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
      <div id="tas-eval-popover" class="tas-eval-popover" role="tooltip" aria-hidden="true">
        <strong id="tas-eval-pop-head"></strong>
        <span id="tas-eval-pop-body"></span>
      </div>
      <div class="tas-round-info" data-tas-zone="timeline">
        <button id="tas-transport-toggle" class="tas-disclosure" type="button" aria-expanded="${!!this.transportOpen}" aria-controls="tas-transport-drawer" data-tip-head="${zh ? '展开 / 收起播放与跳帧工具' : 'Expand / collapse playback & jump tools'}" data-tip-body="${zh ? '展开本局播放、指定跳帧与倍速控件（快捷键 G / < / >）' : 'Toggle round playback, jump-to-frame & speed controls (G / < / >)'}">${zh ? '播放' : 'Play'}</button>
        <div class="tas-round-scroll">
          <div id="tas-milestones" class="tas-milestones"></div>
          <div id="tas-review-bar" class="tas-review-bar" hidden>
            <span id="tas-review-summary" class="tas-review-summary"></span>
            <span id="tas-review-win" class="tas-review-win" hidden>
              <span class="tas-win-meter" aria-hidden="true"><i id="tas-review-win-fill"></i></span>
              <span>${zh ? '胜率' : 'Win'} <b id="tas-review-win-pct" class="tas-percent-number"></b> <b id="tas-review-win-delta" class="tas-win-delta"></b></span>
            </span>
          </div>
        </div>
      </div>
      <div id="tas-transport-drawer" class="tas-collapse-box tas-transport-collapse" data-collapsed="${this.transportOpen ? '0' : '1'}" data-tas-zone="timeline">
        <div class="tas-collapse-inner">
          <div class="tas-transport">
            <div class="tas-playback-actions tas-button-group" role="group" aria-label="${roundPlayback}">
              <button id="tas-first" type="button" aria-label="${w.first}" data-tip-head="${w.first}" data-tip-body="">|←</button>
              <button id="tas-back" type="button" aria-label="${w.back}" aria-keyshortcuts="," data-tip-head="${w.back} (<)" data-tip-body="">←</button>
              <button id="tas-play" class="tas-play-button" type="button" aria-keyshortcuts="G" data-tip-head="${roundPlayback} (G)" data-tip-body="">${w.play}</button>
              <button id="tas-next" type="button" aria-label="${w.next}" aria-keyshortcuts="." data-tip-head="${w.next} (>)" data-tip-body="">→</button>
              <button id="tas-end" type="button" aria-label="${w.end}" data-tip-head="${w.end}" data-tip-body="">→|</button>
            </div>
            <label class="tas-frame-field">${w.frame} <input id="tas-frame" type="number" min="0" step="1" value="0"> <span id="tas-length">/ 0</span></label>
            ${pickerMarkup({ id: 'tas-speed', label: w.speed, compact: true, value: this.speed, options: speedOptions })}
          </div>
        </div>
      </div>
      <div id="tas-timeline-shell" class="tas-timeline-shell" data-center-locked="${this.centerFollow ? '1' : '0'}" style="--tas-row-height:${TIMELINE_ROW_HEIGHT}px">
        <div id="tas-header-history" class="tas-header-history tas-history-actions tas-button-group" role="group" aria-label="${zh ? '编辑历史' : 'Edit history'}">
          <button id="tas-undo" class="tas-icon-text-btn" type="button" aria-keyshortcuts="Control+Z Meta+Z" data-tip-head="${w.undo} (Ctrl+Z)" data-tip-body="${zh ? '撤回上一次时间轴或参数修改' : 'Undo the previous timeline edit'}">${undoIcon}<span>${w.undo}</span></button>
          <button id="tas-redo" class="tas-icon-text-btn" type="button" aria-keyshortcuts="Control+Y Control+Shift+Z Meta+Y Meta+Shift+Z" data-tip-head="${w.redo} (Ctrl+Y)" data-tip-body="${zh ? '重做已撤销的操作' : 'Redo the undone edit'}">${redoIcon}<span>${w.redo}</span></button>
        </div>
        <div class="tas-playhead-viewport" aria-hidden="true">
          <div class="tas-center-playhead"><span class="tas-playhead-arrow">▸</span></div>
        </div>
        <div id="tas-timeline-header" class="tas-table-header" data-tas-zone="timeline">
          <table class="tas-table">
            ${timelineColumns}
            <thead><tr><th class="tas-lock-th"><button id="tas-center-follow" class="tas-center-toggle tas-lock-pill" type="button" aria-pressed="${this.centerFollow !== false}" data-tip-head="${this.centerFollow !== false ? (zh ? '居中锁定（已开启）' : 'Center lock (On)') : (zh ? '自由滚动（已关闭居中锁定）' : 'Free scroll (Center lock off)')}" data-tip-body="${zh ? '开启「锁定」：滚轮平滑切换选中帧，当前行保持居中；关闭「自由」：滚轮仅自由浏览列表，点击帧号跳转' : 'Lock: mouse wheel smoothly selects frames centered in view; Free: scroll freely and click a frame to jump'}"><span id="tas-center-state" class="tas-lock-accessible">${this.centerFollow !== false ? (zh ? '锁定' : 'Lock') : (zh ? '自由' : 'Free')}</span><span class="tas-lock-free" aria-hidden="true">${zh ? '自由' : 'Free'}</span><span class="tas-lock-fixed" aria-hidden="true">${zh ? '锁定' : 'Lock'}</span></button></th>${[w.red, w.black].map((name, seat) =>
              `<th data-seat-heading="${seat}" colspan="${this.collapsedSeats[seat] ? 1 : 6}" class="${seat === 0 ? 'tas-red' : ''}">
                <button type="button" data-fold-seat="${seat}" aria-expanded="${!this.collapsedSeats[seat]}" data-tip-head="${zh ? `折叠 / 展开${name}列` : `Fold / expand ${name}`}" data-tip-body="${zh ? '折叠后可给另一方留出更多时间轴空间' : 'Fold to give more space to the other seat'}">${name} <span class="tas-fold-arrow" aria-hidden="true">▾</span></button>
              </th>`).join('')}<th rowspan="2">${zh ? '事件' : 'Event'}</th></tr>
            <tr><th class="tas-frame-subhead">${w.frame}</th>${[0, 1].map(seat => `<th data-source-subhead="${seat}"><span class="tas-fold-labels"><span data-fold-label="expanded"${this.collapsedSeats[seat] ? ' hidden' : ''}>${zh ? '动作来源' : 'Source'}</span><span data-fold-label="compact"${this.collapsedSeats[seat] ? '' : ' hidden'}>${zh ? '输入' : 'Keys'}</span></span></th>` + ACTIONS.map(action =>
              `<th data-actions-for="${seat}" data-tip-head="${action[this.language] ?? action.zh}" data-tip-body=""${this.collapsedSeats[seat] ? ' hidden' : ''}><span>${action.glyph}</span></th>`).join('')).join('')}</tr></thead>
          </table>
        </div>
        <div id="tas-timeline" class="tas-table-wrap" tabindex="0" data-tas-zone="timeline" role="region" aria-label="${w.timeline}">
          <table class="tas-table">
            ${timelineColumns}
            <tbody id="tas-rows"></tbody>
          </table>
        </div>
      </div>
      <div id="tas-model-error" class="tas-model-error" aria-hidden="true" inert>
        <div class="tas-model-error-clip"><div class="tas-model-error-content">
          <span id="tas-model-error-text" role="alert"></span>
          <button id="tas-model-error-close" type="button" aria-label="${zh ? '关闭模型加载提示' : 'Dismiss model loading error'}">×</button>
        </div></div>
      </div>
      <p id="tas-status" class="tas-status" role="status" aria-live="polite"></p>
      <dialog id="tas-help-dialog" class="tas-dialog tas-help-dialog" aria-labelledby="tas-help-title">
        <div class="tas-help-heading"><h2 id="tas-help-title">${zh ? '快捷键' : 'Keyboard shortcuts'}</h2>
          <form method="dialog"><button type="submit" aria-label="${zh ? '关闭快捷键' : 'Close shortcuts'}" autofocus>×</button></form></div>
        <div class="tas-help-sections">${shortcuts.map(([title, rows]) => `<section><h3>${title}</h3>
          <dl>${rows.map(([keys, action]) => `<div><dt>${renderShortcutKeys(keys)}</dt><dd>${action}</dd></div>`).join('')}</dl></section>`).join('')}</div>
        <p>${zh ? '组合键全部松开后写入本帧。点击 AI 的动作格可接管编辑，「交还 AI」恢复自动生成。双方标题可分别折叠。' : 'Release all action keys to commit a chord. Edit an AI action to take over that frame, or return it to the generator. Collapse either side using its heading.'}</p>
      </dialog>`;
    this.$('tas-speed').value = String(this.speed);
    mountPickers(this.configRoot);
    mountPickers(this.toolsRoot);
    mountPickers(this.panelRoot);
    // Restore timeline scroll position synchronously before first paint so language switches never flash.
    this.timelineView = null;
    this.timelineFollow = false;
    this.bind();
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

  $(id) { return document.getElementById(id); }
  bind() {
    const click = (id, action) => this.$(id).addEventListener('click', () => this.run(action));
    click('tas-new', () => this.create());
    click('tas-auto-advance', () => { this.setAutoAdvance(this.autoAdvance === false); this.focusEditor('timeline'); });
    click('tas-library-toggle', () => this.openProjectDialog());
    const libraryDialog = this.$('tas-library');
    libraryDialog.addEventListener('click', event => {
      if (event.target === libraryDialog) libraryDialog.close();
    });
    libraryDialog.addEventListener('close', () => {
      this.resetDraftsView();
      this.$('tas-library-toggle')?.setAttribute?.('aria-expanded', 'false');
      if (this.active) this.focusEditor('timeline');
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
    this.$('tas-video-dialog').addEventListener('close', () => this.videoExportController?.abort());
    this.$('tas-video-dialog').addEventListener('cancel', event => {
      if (!this.videoExportController) return;
      event.preventDefault();
      this.cancelVideoExport();
    });
    click('tas-video-open', () => {
      this.videoExportStatus('');
      this.$('tas-video-dialog').showModal();
    });
    click('tas-video-back', async () => {
      if (this.videoExportController) {
        const zh = this.language === 'zh';
        const accepted = await this.review(
          zh ? '导出尚未完成' : 'Export still running',
          zh ? '关闭这个窗口会取消当前的视频导出。' : 'Closing this panel cancels the running video export.',
        );
        if (!accepted) return;
        this.cancelVideoExport();
      }
      this.$('tas-video-dialog').close();
    });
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
        if (this.recording || this.recordingPending) this.stopRecording();
        this.captureMode = button.dataset.captureMode;
        this.focusEditor('timeline');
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
    this.$('tas-help-dialog').addEventListener('close', () => { this.dialogOpen = false; this.focusEditor('timeline'); });
    click('tas-first', async () => { await this.seek(0); if (this.active) this.focusEditor('timeline'); });
    click('tas-back', async () => { await this.stepFrame(-1, 'timeline'); if (this.active) this.focusEditor('timeline'); });
    click('tas-end', async () => { await this.seek(this.session.playableLength); if (this.active) this.focusEditor('timeline'); });
    click('tas-next', async () => { await this.stepFrame(1, 'timeline'); if (this.active) this.focusEditor('timeline'); });
    click('tas-play', () => this.togglePlayback('map'));
    click('tas-global-play', () => this.togglePlayback('global'));
    click('tas-map-prev', () => this.navigateMap(-1));
    click('tas-map-next', () => this.navigateMap(1));
    click('tas-random-seed', () => { this.$('tas-seed').value = randomSeed(); });
    this.$('tas-seed-controls').addEventListener('submit', event => {
      event.preventDefault();
      this.run(() => this.applySeed());
    });
    click('tas-undo', async () => { await this.history('undo'); if (this.active) this.focusEditor('timeline'); });
    click('tas-redo', async () => { await this.history('redo'); if (this.active) this.focusEditor('timeline'); });
    click('tas-drafts', () => this.toggleDrafts());
    click('tas-export', () => this.exportFile());
    click('tas-export-ranked', () => this.exportRankedFile());
    click('tas-video-start', () => this.exportVideo());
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
    this.$('tas-frame').addEventListener('change', (event) => this.run(() => this.seek(Number(event.target.value))));
    const range = this.$('tas-global-range');
    range.addEventListener('pointerdown', () => {
      // Dragging the project timeline means "go there". Pause first instead of
      // silently swallowing the drag and leaving the thumb snapped back.
      if (!this.hooks.paused() && !this.busy) this.hooks.pause(true);
    });
    range.addEventListener('input', () => {
      if (!this.hooks.paused()) { this.refreshGlobal(); return; }
      this.globalPreview = true;
      this.showGlobalPosition(range.value, range.max);
    });
    range.addEventListener('pointercancel', () => {
      this.globalPreview = false;
      if (this.globalSeekTarget != null) this.pinGlobalSeek(this.globalSeekTarget);
      else this.refresh();
    });
    range.addEventListener('change', () => this.commitGlobalPosition(Number(range.value)));
    this.$('tas-map-picker').addEventListener('click', event => {
      const tab = event.target.closest('[data-map-index]');
      if (tab) this.run(() => this.selectMap(Number(tab.dataset.mapIndex)));
    });
    this.$('tas-map-picker').addEventListener('wheel', event => this.scrollMapStrip(event, true), { passive: false });
    const timeline = this.panelRoot.querySelector('.tas-table-wrap');
    for (const button of this.panelRoot.querySelectorAll('[data-fold-seat]')) {
      button.addEventListener('click', () => this.toggleTimelineSeat(Number(button.dataset.foldSeat)));
    }
    const timelineHeader = this.$('tas-timeline-header');
    timeline.addEventListener('scroll', () => {
      if (timelineHeader.scrollLeft !== timeline.scrollLeft) {
        timelineHeader.scrollLeft = timeline.scrollLeft;
        if (!this.timelineFold) this.syncHeaderHistoryPosition();
      }
      this.onTimelineScroll(timeline);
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
    timeline.addEventListener('pointerdown', () => {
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
      window.addEventListener('pointerup', () => {
        if (!this._timelinePointerDown) return;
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
      this.timelineObserver = new ResizeObserver(() => {
        if (!this.active || resizeRaf) return;
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = 0;
          if (this.active) this.refresh();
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
    this.panelRoot.querySelectorAll('[data-seat-select]').forEach(button => {
      button.addEventListener('pointerdown', event => {
        if (this.recording) event.preventDefault();
      });
      button.addEventListener('click', () => {
        this.switchInputSeat(Number(button.dataset.seatSelect));
        this.focusEditor(this.recording ? 'game' : 'timeline');
        this.refresh();
      });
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
        // Keep playhead aligned right over tr.current while smoothly morphing teal -> Free gray,
        // then hand off invisibly to tr.current (or immediately if the user scrolls).
        this._positionPlayhead(curFrame * TIMELINE_ROW_HEIGHT - timeline.scrollTop);
        if (shell) {
          shell.dataset.centerLocked = '0';
          shell.dataset.playheadMorph = 'to-free';
          this._playheadMorphTimer = setTimeout(() => {
            this._playheadMorphTimer = 0;
            if (shell.dataset.playheadMorph === 'to-free' && this._scrollMotion?.kind !== 'free-coast') {
              delete shell.dataset.playheadMorph;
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

    // Universal sleek custom hover popover with comfortable open delay across TAS panel, top bar, & global track.
    this._tipBoundRoots ??= new WeakSet();
    const bindPopovers = (root) => {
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
    };
    bindPopovers(this.panelRoot);
    bindPopovers(this.toolsRoot);
    bindPopovers(this.configRoot);
    bindPopovers(this.$('tas-global'));
    bindPopovers(this.$('tas-ammo'));
    this.panelRoot.querySelectorAll('[data-move-combo]').forEach(button => button.addEventListener('click', () => {
      timeline.focus({ preventScroll: true });
      this.run(() => this.setFrameMoveCombo(this.inputSeat(), Number(button.dataset.moveCombo), { autoStep: false, keepOnPad: true }));
    }));
    this.panelRoot.querySelectorAll('[data-fire-choice]').forEach(button => button.addEventListener('click', () => {
      timeline.focus({ preventScroll: true });
      this.run(() => this.setFrameFire(this.inputSeat(), Number(button.dataset.fireChoice), { autoStep: false, keepOnPad: true }));
    }));
    this.panelRoot.querySelectorAll('[data-pad-bit]').forEach(button => button.addEventListener('click', () => {
      timeline.focus({ preventScroll: true });
      this.run(() => this.toggleFrameBit(this.inputSeat(), Number(button.dataset.padBit), { autoStep: false, keepOnPad: true }));
    }));
    this.$('tas-rows').addEventListener('click', event => {
      const cell = event.target.closest('button');
      if (!cell) return;
      timeline.focus({ preventScroll: true });
      const index = Number(cell.dataset.frame);
      const seat = Number(cell.dataset.seat);
      const bit = Number(cell.dataset.bit);
      const applyIntent = cell.dataset.applyIntent === '1';
      this.run(async () => {
        if (seat === 0 || seat === 1) this.switchInputSeat(seat);
        if (index !== this.session.frame) await this.seek(index);
        else if (!bit && !applyIntent) this.stopRecording();
        if (applyIntent && this.session.frame === index) {
          this.applySeatIntent(seat, index, { autoStep: false });
        } else if (bit && this.session.frame === index) {
          await this.toggleFrameBit(seat, bit);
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

  async seekGlobal(frame) {
    this.pinGlobalSeek(frame);
    try {
      this.stopRecording();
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
    this.showGlobalPosition(frame, range.max, this.globalSeekLabel());
    range.setAttribute('aria-valuetext', `${this.words.frame} ${frame} · ${this.globalSeekLabel()}`);
  }

  globalSeekLabel() {
    return this.language === 'zh' ? '正在定位' : 'Seeking';
  }

  showGlobalPosition(frame, length, note = '') {
    const progress = Number(length) > 0 ? Math.min(100, Math.max(0, 100 * Number(frame) / Number(length))) : 0;
    this.$('tas-global-track').style.setProperty('--tas-progress', `${progress}%`);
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
    try {
      await this.mutate(this.words.controllerApplied, async () => {
        await this.hooks.ensureControllers?.(controllers);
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
    this.stopRecording();
    this.clearKeyboard();
    this.session = session;
    this.editSeat = 0;
    this.unsaved = false;
    session.resetIntents?.();
    session.setIntentEnabled?.(this.assist.enabled);
    session.setIntentMode?.(this.assist.mode ?? 'frame', this.assist.rolloutAnchor ?? 'first_diff');
    this.assistSourceRequests = [];
    this.assist.sources.forEach((source, seat) => {
      const controller = AI_CONTROLLERS.find(model => model.id === source && model.tas !== false);
      const ready = source === 'follow' || source === 'off' ||
        (controller && (controller.kind !== 'policy' || session.identity?.[source]));
      const fallback = session.identity?.[DEFAULT_ASSIST_SOURCE] ? DEFAULT_ASSIST_SOURCE : 'follow';
      session.setIntentSource?.(seat, ready ? source : fallback);
      if (controller && !ready) void this.setAssistSource(seat, source, { restoring: true });
      this.$(`tas-assist-source-${seat}`).value = this.assistSourceChoice(seat);
    });
    this.syncGeneratorPickers();
    this.afterSeek();
    if (this.active) this.focusEditor('timeline');
  }

  setActive(active) {
    const wasActive = this.active;
    if (wasActive && !active) {
      const wrap = this.panelRoot.querySelector('.tas-table-wrap');
      this.parkedTimeline = { scrollTop: wrap?.scrollTop ?? 0, follow: this.timelineFollow };
    }
    this.stopRecording();
    this.active = active;
    this.configRoot.hidden = !active;
    this.toolsRoot.hidden = !active;
    this.$('tas-help').hidden = !active;
    this.panelRoot.hidden = !active;
    this.$('tas-ammo').hidden = !active;
    if (!active) {
      this._lastWrapHeight = 0;
      if (this._repeatRefreshRaf) {
        cancelAnimationFrame(this._repeatRefreshRaf);
        this._repeatRefreshRaf = 0;
      }
      this.clearPlayheadMorph?.();
      this.cancelSmoothTimelineScroll?.();
      this.cancelScrollSeek?.();
      this.videoExportController?.abort();
      this.$('tas-video-dialog')?.close();
      this.$('tas-new-dialog')?.close();
      this.$('tas-assist-dialog')?.close();
      if (this.$('tas-library')?.open) this.$('tas-library').close();
    } else if (!wasActive) {
      this._snapTimelineNext = true;
    }
    this.$('screen').tabIndex = active ? 0 : -1;
    if (active) {
      const parked = this.parkedTimeline;
      this.parkedTimeline = null;
      if (parked && this.centerFollow !== true) {
        this.cancelSmoothTimelineScroll();
        this.setTimelineScrollTop(this.panelRoot.querySelector('.tas-table-wrap'), parked.scrollTop);
      }
      this.afterSeek({ followTimeline: parked ? this.centerFollow === true : true });
      if (parked && this.centerFollow !== true) this.timelineFollow = parked.follow;
      this.status(this.words.ready);
      this.focusEditor('timeline');
    }
  }

  setLanguage(language) {
    if (this.language === language) return;
    this.language = language;
    this.build();
  }

  async run(action) {
    if (this.busy || this.dialogOpen) return;
    try { await action(); this.refresh(); }
    catch (error) { console.error('TAS operation failed', error); this.stopRecording(); this.status(error.message ?? String(error), true); this.refresh(); }
  }

  status(message, error = false) {
    this.message = message;
    this.error = error;
    this.$('tas-status').textContent = message;
    this.$('tas-status').classList.toggle('error', error);
    if (error && this.$('tas-library')?.open) {
      const status = this.$('tas-project-status');
      status.textContent = message;
      status.classList.add('error');
    }
  }

  changed() { this.unsaved = true; this.autoSave(); this.refresh(); this.hooks.intentWake?.(); }
  afterSeek({ keepKeys = false, keepFrameQueue = false, followTimeline = true } = {}) {
    this.resetFrameOverwriteEdit();
    this.mousePad = null;
    if (!keepKeys) this.clearKeyboard({ keepFrameQueue });
    if (this.centerFollow !== true) this.clearPlayheadMorph?.();
    this.timelineFollow = followTimeline;
    this.syncGeneratorPickers();
    this.hooks.resetClock();
    this.refresh();
    this.hooks.intentWake?.();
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

  async ensureActiveMapControllers() {
    const missing = this.unloadedActiveMapControllers();
    if (!missing) return true;
    await this.hooks.ensureControllers?.(missing, { showLoader: true });
    return true;
  }

  async seek(frame, { keepKeys = false, keepFrameQueue = false } = {}) {
    this.cancelScrollSeek?.();
    this.stopRecording({ keepKeys, keepFrameQueue });
    const missing = this.unloadedActiveMapControllers();
    if (missing) await this.hooks.ensureControllers?.(missing, { showLoader: true });
    await this.withSeek(async options => {
      await this.session.seekAsync(frame, options);
      this.afterSeek({ keepKeys, keepFrameQueue: true });
      this.status('');
      this.autoSave();
    });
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
    }
  }

  autoSave(reason = '自动保存') {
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

  review(title, detail) {
    this.dialogOpen = true;
    const dialog = document.createElement('dialog');
    dialog.className = 'tas-dialog';
    const heading = document.createElement('h2'); heading.textContent = title;
    const body = document.createElement('p'); body.textContent = detail;
    const actions = document.createElement('div'); actions.className = 'tas-dialog-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = this.words.cancel;
    const confirm = document.createElement('button'); confirm.type = 'button'; confirm.textContent = this.words.confirm;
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
    this.busy = true; this.refresh();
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
    } finally { this.busy = false; this.refresh(); }
  }

  async history(direction) {
    this.stopRecording();
    if (!this.session[direction === 'undo' ? 'canUndo' : 'canRedo']) return;
    this.busy = true; this.refresh();
    try { await this.backup(direction); await this.session[direction](); this.afterSeek(); this.changed(); }
    finally { this.busy = false; this.refresh(); }
  }

  async applySeed() {
    const seed = this.readSeed();
    const previous = mapSeed(this.session.config, this.session.activeMapIndex);
    const legacy = !this.session.config.mapSeeds;
    if (!legacy && seed === previous) {
      this.$('tas-seed').value = previous;
      this.focusEditor('timeline');
      return;
    }
    if (!await this.protect(this.words.mapSeed, legacy ? this.words.legacySeedEffect : this.words.seedEffect)) {
      this.$('tas-seed').value = previous ?? '';
      return;
    }
    await this.mutate(this.words.mapSeed, async () => {
      await this.session.setMapSeed(seed, { onProgress: (at, target) => this.status(`${this.words.working} ${at} / ${target}`) });
      this.afterSeek();
      this.focusEditor('timeline');
    }, { archived: true });
  }

  async selectMap(index) {
    this.stopRecording();
    await this.withSeek(async () => {
      await this.session.selectMap(index);
      this.afterSeek();
      this.autoSave();
    });
  }

  async navigateMap(direction) {
    if (this.busy || !this.session) return;
    const index = this.session.activeMapIndex + (direction < 0 && this.session.frame > 0 ? 0 : direction);
    if (index < 0 || index >= this.session.maps.length) return;
    this.stopRecording();
    await this.withSeek(async options => {
      await this.session.seekMapStart(index, options);
      this.afterSeek();
      this.autoSave();
    });
  }

  scrollMapStrip(event, overStrip = false) {
    if (!this.active || this.dialogOpen || event.ctrlKey) return;
    const strip = this.$('tas-map-picker');
    const delta = event.deltaX || ((overStrip || event.shiftKey) ? event.deltaY : 0);
    if (!delta || strip.scrollWidth <= strip.clientWidth) return;
    const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
    const unit = event.deltaMode === 1 ? 20 : event.deltaMode === 2 ? strip.clientWidth : 1;
    const base = this._mapScrollRaf ? this._mapScrollTarget : strip.scrollLeft;
    const nextTarget = Math.max(0, Math.min(maxScroll, base + delta * unit * 1.15));
    if (Math.abs(nextTarget - strip.scrollLeft) < 0.5 && !this._mapScrollRaf) return;
    event.preventDefault();
    this._mapScrollTarget = nextTarget;
    if (this._mapScrollRaf) return;
    const step = () => {
      const el = this.$?.('tas-map-picker');
      if (!el) { this._mapScrollRaf = 0; return; }
      const diff = this._mapScrollTarget - el.scrollLeft;
      if (Math.abs(diff) <= 0.6) {
        el.scrollLeft = this._mapScrollTarget;
        this._mapScrollRaf = 0;
        return;
      }
      el.scrollLeft += diff * 0.24;
      this._mapScrollRaf = requestAnimationFrame(step);
    };
    this._mapScrollRaf = requestAnimationFrame(step);
  }

  openAnchoredDialog(dialog, triggerEl, align = 'center') {
    if (!dialog) return;
    this.hideEvalPopover?.();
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
    const head = this.$('tas-eval-pop-head');
    const body = this.$('tas-eval-pop-body');
    if (head) head.textContent = anchor.dataset.tipHead;
    if (body) {
      body.textContent = anchor.dataset.tipBody || '';
      body.hidden = !anchor.dataset.tipBody;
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

  hideEvalPopover() {
    this._hoverTipAnchor = null;
    if (this._tipTimer) {
      clearTimeout(this._tipTimer);
      this._tipTimer = 0;
    }
    const pop = this.$?.('tas-eval-popover');
    if (pop?.dataset?.open === '1') {
      delete pop.dataset.open;
      pop.setAttribute('aria-hidden', 'true');
    }
  }

  resetDraftsView() {
    this.showingDrafts = false;
    const dialog = this.$?.('tas-library');
    dialog?.classList?.remove('tas-showing-drafts');
    const draftList = this.$?.('tas-draft-list');
    if (draftList) draftList.hidden = true;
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

  async showDrafts() {
    this.stopRecording();
    if (!this.hooks.listDrafts) throw new Error(this.words.backupFailed);
    const drafts = await this.hooks.listDrafts();
    const list = this.$('tas-draft-list'); list.replaceChildren(); list.hidden = false;
    this.showingDrafts = true;
    const dialog = this.$('tas-library');
    dialog?.classList?.add('tas-showing-drafts');
    const projectList = this.$('tas-project-list');
    const toggle = this.$('tas-project-list-toggle');
    if (projectList && toggle && projectList !== list && toggle !== list) {
      const count = projectList.children?.length ?? 0;
      const zh = this.language === 'zh';
      toggle.textContent = zh ? `▸ 现有工程（${count}）· 点击返回工程列表` : `▸ Local projects (${count}) · Click to expand`;
      toggle.hidden = false;
      projectList.hidden = true;
    }
    if (!drafts.length) list.textContent = this.words.noDrafts;
    for (const draft of drafts) {
      const button = document.createElement('button'); button.type = 'button';
      const title = [...new Set([draft.label, draft.reason].filter(Boolean))].join(' · ') || draft.id;
      button.textContent = `${title} · ${draft.updatedAt ?? draft.createdAt ?? ''} · ${draft.mapCount ?? '?'} ${this.words.map} · ${draft.frameCount ?? draft.frames ?? '?'} ${this.words.frames}`;
      button.addEventListener('click', () => this.run(async () => {
        if (!await this.protect(this.words.drafts, `${this.words.restoreEffect}\n${button.textContent}`)) return;
        await this.mutate(this.words.drafts, async () => {
          await this.hooks.saveBeforeProjectSwitch?.();
          const restored = await this.hooks.restoreDraft(draft.id); this.setSession(restored); this.status(this.words.loaded);
          this.hooks.adoptProject?.(this.language === 'zh' ? '恢复的工程' : 'Recovered project');
        }, { archived: true });
        await this.finishProjectSwitch();
      }));
      list.append(button);
    }
  }

  stopRecording({ keepKeys = false, focusTimeline = false, keepFrameQueue = false } = {}) {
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

  togglePlayback(scope = 'map') {
    const wasRecording = this.recording;
    const wasPlaying = !this.hooks.paused();
    const wasBusy = this.busy;
    const sameScope = this.playScope === scope;
    this.mousePad = null;
    this.stopRecording();
    this.playScope = scope;
    if (!wasRecording && !wasBusy && !(scope === 'map' && this.session.roundEnded)) {
      const willPause = wasPlaying && sameScope;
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
    const mode = this.recordMode;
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
        await this.hooks.ensureControllers?.(missing, { showLoader: true });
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
    if (!this.recording || this.busy) return;
    if (this.session.roundEnded) { this.stopRecording({ focusTimeline: true }); return; }
    if (this.recordMode !== 'overwrite' && this.session.frame < this.session.length) { this.stopRecording(); return; }
    const map = this.session.activeMapIndex;
    // Live keys are separate from the persistent manual edit settings.
    const masks = this.liveInput();
    let flags;
    try { flags = this.session.step(masks); }
    catch (error) { this.cancelRecording(error); return; }
    this.taps = [0, 0]; this.unsaved = true;
    this.autoSave();
    if ((flags & 64) || this.session.roundEnded || map !== this.session.activeMapIndex) {
      this.stopRecording({ focusTimeline: true });
    } else this.playbackDirty = true;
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
    if (this.session.maps[this.session.activeMapIndex] !== this.renderedMap) this.refresh();
    else this.refreshFrameView(true);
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
  }

  async openProjectFromLibrary(project) {
    const zh = this.language === 'zh';
    if (this.busy || project.id === this.hooks.currentProject?.()?.id) return;
    const accepted = await this.protect(
      zh ? '切换工程' : 'Switch project',
      zh ? `载入「${project.title}」并替换当前编辑内容。当前工程已单独归档。` : `Load “${project.title}” and replace the current edit. The current project is archived separately.`,
    );
    if (!accepted) return;
    this.$('tas-library')?.close?.();
    this.busy = true;
    this.refresh();
    let reopenLibrary = false;
    try {
      await this.hooks.openProject(project.id, { title: project.title });
      this.setSession(this.session);
      this.afterSeek();
      this.status(zh ? `已打开：${project.title}` : `Opened: ${project.title}`);
    } catch (error) {
      if (error?.name === 'AbortError') {
        reopenLibrary = !!this.hooks.shouldOpenLibraryAfterAbort?.();
        this.status(zh ? '已取消切换工程，保留原工程内容。' : 'Project switch cancelled; previous project kept.');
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

  async refreshProjectLibrary() {
    const info = await this.hooks.listProjects?.();
    if (!info || !this.$('tas-library').open) return;
    const current = this.hooks.currentProject();
    const zh = this.language === 'zh';
    this.$('tas-project-path').textContent = current.path || info.location || (zh ? '当前浏览器' : 'This browser');
    const revealBtn = this.$('tas-project-reveal');
    if (revealBtn) revealBtn.hidden = !(info.mode === 'disk' && this.hooks.revealProject);
    const list = this.$('tas-project-list');
    const buttons = info.projects.map(project => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.projectId = project.id;
      if (project.id === current.id) button.setAttribute('aria-current', 'true');
      const title = document.createElement('strong');
      title.textContent = project.title;
      const summary = document.createElement('span');
      summary.textContent = (zh
        ? `${project.mapCount} 张地图 · ${project.frameCount} 帧`
        : `${project.mapCount} maps · ${project.frameCount} frames`) + (project.folder ? ` · ${project.folder}` : '');
      button.append(title, summary);
      button.addEventListener('click', () => this.openProjectFromLibrary(project));
      return button;
    });
    list.replaceChildren(...buttons);
    const status = this.$('tas-project-status');
    status.classList.remove('error');
    status.textContent = buttons.length ? '' : (zh ? '暂无已保存的工程' : 'No saved projects yet');
  }

  onPointerDown(event) {
    if (!this.active || this.seeking || this.dialogOpen || this.$('tas-library')?.open || this.$('tas-new-dialog')?.open ||
        this.$('tas-video-dialog')?.open || this.$('tas-assist-dialog')?.open ||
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
    // turn a click on "Stop recording" into a second recording request.
    const transport = ['tas-record', 'tas-play', 'tas-global-play', 'pause'].includes(event.target?.id);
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

  pressFrameKey(code, seat, bit) {
    if (this.session.roundEnded) return;
    this.mousePad = null;
    if (!this.validFrameChord()) {
      const index = this.session.frame;
      const input = this.session.currentInput();
      input[seat] = this.editMask(seat, this.actionsForEdit(input, seat, { chord: true }));
      this.frameChord = {
        session: this.session, map: this.session.maps?.[this.session.activeMapIndex], index,
        input, seat, held: new Map(),
      };
    }
    const chord = this.frameChord;
    // Treat ↑ and W as the same action while either is held. Once both are
    // released, pressing either again toggles the action on this same frame.
    if (![...chord.held.values()].includes(bit)) chord.input[seat] ^= bit;
    chord.held.set(code, bit);
    this.timelineFollow = true;
  }

  releaseFrameKey(code) {
    const chord = this.frameChord;
    if (!chord?.held.delete(code) || chord.held.size) return;
    const valid = this.validFrameChord();
    this.frameChord = null;
    if (!valid) return;
    // Commit one combination and one undo entry after the last physical keyup.
    this.commitFrameInput(chord.index, chord.input, chord.seat, { replaceAdvance: true });
  }

  clearCurrentFrameSeat(seat = this.inputSeat()) {
    if (!this.session || this.busy || this.session.roundEnded || seat < 0) return;
    if (!this.hooks.paused() || this.recording) this.stopRecording();
    this.clearKeyboard();
    const index = this.session.frame;
    const input = this.frameInput(index);
    input[seat] = this.editMask(seat, 0);
    const autoStep = this.isAiSeat(seat) ? false : this.autoAdvance !== false;
    this.commitFrameInput(index, input, seat, { autoStep, replaceAdvance: true });
  }

  frameKeyAction(action) {
    const generation = this.frameInputGeneration ?? 0;
    return this.frameAction(() => {
      if (generation === (this.frameInputGeneration ?? 0)) return action();
    });
  }

  toggleFrameBit(seat, bit, options) {
    if (this.busy || this.session.roundEnded) return;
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
    const entry = this.session.intentAt?.(frame, seat);
    if (!entry) return false;
    if (!this.hooks.paused()) this.stopRecording();
    this.clearKeyboard();
    const input = this.frameInput(frame);
    if (options.fromShortcut) this.mousePad = null;
    input[seat] = this.editMask(seat, entry.mask & TAS_ACTION_MASK);
    const autoStep = options.autoStep ?? (!this.isAiSeat(seat) && this.autoAdvance !== false);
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

  commitFrameInput(index, input, seat, options = {}) {
    const { autoStep = this.autoAdvance !== false, keepOnPad = false, replaceAdvance = false, forceAdvance = false, keepOverride = false } = options;
    if (this.session.markers?.settlement != null && index >= this.session.markers.settlement) return;
    if (this.hooks?.hasUnloadedControllers?.(this.currentControllers(index))) {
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
    const atEnd = index === this.session.frame && index === this.session.length && !this.session.roundEnded;
    const overwriteStep = replaceAdvance && this.frameOverwrite && index === this.session.frame && !this.session.roundEnded;
    const shortcutStep = forceAdvance && index === this.session.frame && !this.session.roundEnded;
    if (autoStep && (atEnd || overwriteStep || shortcutStep)) this.session.step(input);
    else this.session.edit(index, input);
    if (keepOnPad) {
      const selection = this.mousePad?.map === map ? [...this.mousePad.input] : [0, 0];
      selection[seat] = this.actionMask(input[seat], seat) ? input[seat] : 0;
      this.mousePad = { map, input: selection };
    }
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

  scheduleRepeatFrameView() {
    if (typeof requestAnimationFrame !== 'function') {
      this.refreshFrameView(true);
      return;
    }
    if (this._repeatRefreshRaf) return;
    this._repeatRefreshRaf = requestAnimationFrame(() => {
      this._repeatRefreshRaf = 0;
      if (this.active && this.session && !this.busy) {
        this.refreshFrameView(true);
      }
    });
  }

  stepFrame(direction, zone = 'timeline', { keepFrameQueue = false, repeat = false } = {}) {
    if (!this.session || this.busy) return;
    this.cancelScrollSeek?.();
    if (direction > 0 && this.hooks?.hasUnloadedControllers?.(this.currentControllers())) {
      return this.ensureActiveMapControllers().then(() => this.stepFrame(direction, zone, { keepFrameQueue, repeat: false }));
    }
    if (direction < 0) {
      if (zone === 'global') return this.seekGlobal(Math.max(0, this.session.globalTimeline().frame - 1));
      if (this.session.frame <= 0) return;
      if (this.recording || !this.hooks.paused()) this.stopRecording({ keepKeys: zone === 'game', keepFrameQueue });
      // Fast synchronous backward step (zero busy flicker, zero dropped canvas draws, O(1) via rolling rewind cache).
      if (typeof this.session.stepBack === 'function' && this.session.stepBack({ roundOnly: true })) {
        this.resetFrameOverwriteEdit?.();
        this.mousePad = null;
        if (zone !== 'game') this.clearKeyboard({ keepFrameQueue: true });
        if (this.centerFollow !== true) this.clearPlayheadMorph?.();
        this.timelineFollow = true;
        if (repeat) {
          this.hooks.renderDirty?.();
          this.scheduleRepeatFrameView();
        } else {
          this.hooks.resetClock?.();
          this.autoSave();
          this.refresh();
          this.hooks.intentWake?.();
        }
        return;
      }
      return this.seek(Math.max(0, this.session.frame - 1), { keepKeys: zone === 'game', keepFrameQueue });
    }
    if (this.frameChord) return; // A held editing chord advances only on its final release.
    if (this.recording || !this.hooks.paused()) this.stopRecording({ keepKeys: true });
    const physical = zone === 'game' && !!this.keys[this.inputSeat()];
    if (this.session.roundEnded && this.session.stepFrozenFrame()) {
      this.resetFrameOverwriteEdit?.();
      this.timelineFollow = true;
      if (repeat) {
        this.hooks.renderDirty?.();
        this.scheduleRepeatFrameView();
      } else {
        this.autoSave();
        this.refresh();
      }
      return;
    }
    if (this.session.canStepIntoNextMap) {
      this.stopRecording();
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
      if (this.session.frame < this.session.length) this.mousePad = null;
      this.timelineFollow = true;
      if (repeat) {
        // Fast repeat path for holding >: skip full-DOM refresh, autoSave, and worker restarts,
        // and coalesce DOM updates to 1x/rAF so sustained stepping stays locked at 60 FPS!
        this.hooks.renderDirty?.();
        this.scheduleRepeatFrameView();
      } else {
        this.autoSave();
        this.refresh();
        this.hooks.intentWake?.();
      }
      return;
    }
    if (zone === 'global' || this.session.roundEnded) return;
    this.session.step(this.padInput(zone));
    this.resetFrameOverwriteEdit?.();
    this.taps = [0, 0];
    this.timelineFollow = true;
    if (repeat) {
      this.unsaved = true;
      this.hooks.renderDirty?.();
      this.scheduleRepeatFrameView();
    } else {
      this.changed();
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

  exportFile() {
    this.stopRecording();
    const blob = new Blob([JSON.stringify(this.session.exportProject())], { type: 'application/json' });
    downloadFile(blob, `killfield-tas-${this.session.config.seed}-f${this.session.frame}.json`);
    this.unsaved = false;
    this.status(this.words.exported);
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
      downloadFile(new Blob([JSON.stringify(record)], { type: 'application/json' }),
        `killfield-replay-${record.opponent}-${record.seed}.json`);
      status.textContent = this.words.exported;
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
    if (this.busy || !this.videoExportAvailable() || !this.session?.totalFrames) return;
    const [width, height] = VIDEO_RESOLUTIONS[this.$('tas-video-resolution').value];
    const fps = Number(this.$('tas-video-fps').value);
    const audio = this.videoAudioAvailable() && this.$('tas-video-audio').checked;
    const filename = `killfield-tas-${this.session.config.seed}-${height}p-${fps}fps.webm`;
    const controller = new AbortController();
    this.stopRecording();
    this.videoExportController = controller;
    this.busy = true;
    this.$('tas-video-progress').removeAttribute('value');
    this.videoExportStatus(this.words.videoPreparing);
    this.refresh();
    this.$('tas-video-cancel').focus({ preventScroll: true });
    let nextUpdate = 0;
    try {
      const { blob, filename: suggestedName } = await this.hooks.exportVideo({
        width, height, fps, audio, signal: controller.signal,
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
      downloadFile(blob, suggestedName || filename);
      this.videoExportStatus(this.words.videoDone);
    } catch (error) {
      if (controller.signal.aborted) this.videoExportStatus(this.words.videoCancelled);
      else this.videoExportStatus(`${this.words.videoError} ${error.message ?? String(error)}`, true);
    } finally {
      this.videoExportController = null;
      this.busy = false;
      this.refresh();
      if (this.$('tas-video-dialog').open) this.$('tas-video-start').focus({ preventScroll: true });
    }
  }

  async importFile(file) {
    if (!file) return;
    if (file.size > 32 * 1024 * 1024) throw new Error(this.words.fileLarge);
    this.stopRecording();
    try {
      const data = JSON.parse(await file.text());
      const ranked = isRankedReplay(data) && this.hooks.importRanked;
      if (!await this.protect(this.words.import, `${this.words.importEffect}\n${file.name ?? ''}`)) return;
      await this.mutate(this.words.import, async () => {
        await this.hooks.saveBeforeProjectSwitch?.();
        const options = { onProgress: (at, target) => this.status(`${this.words.working} ${at} / ${target}`) };
        const project = ranked ? await this.hooks.importRanked(data, options) : data;
        await this.hooks.ensureProjectControllers?.(project);
        await this.session.importProjectAsync(project, options);
        if (this.session.config.ranked) this.switchInputSeat(1);
        this.hooks.adoptProject?.(file.name?.replace(/\.json$/i, ''));
        this.afterSeek();
        this.focusEditor('timeline');
        this.status(this.words.imported);
      }, { archived: true });
      await this.finishProjectSwitch();
    } finally { this.$('tas-file').value = ''; this.refresh(); }
  }

  onKey(event) {
    if (!this.active || !this.session || this.dialogOpen || this.$('tas-library')?.open ||
        this.$('tas-new-dialog')?.open || this.$('tas-video-dialog')?.open || this.$('tas-assist-dialog')?.open) return;
    const target = event.target;
    let zone = this.focusZone(target) ?? this.lastZone ?? 'timeline';
    const globalSlider = target?.id === 'tas-global-range';
    const key = CODE_SHORTCUT[event.code] ?? event.key.toLowerCase();
    const consume = () => { event.preventDefault(); event.stopImmediatePropagation(); };
    if (key === 'escape' && target?.id === 'tas-seed') {
      consume();
      target.value = mapSeed(this.session.config, this.session.activeMapIndex) ?? '';
      this.focusEditor('timeline');
      return;
    }
    if (target?.isContentEditable || (!globalSlider && target?.matches?.('textarea, select, input'))) return;
    if (event.isComposing && !CODE_SHORTCUT[event.code] && !CODE_BITS[event.code]) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && ['z', 'y'].includes(key)) {
      consume();
      if (!event.repeat && !this.busy) return this.run(() => this.history(key === 'y' || event.shiftKey ? 'redo' : 'undo'));
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (key === ' ' && this.hooks.fullscreen?.() && !this.recording && !this.recordingPending) {
      consume();
      if (!event.repeat && !this.busy) this.togglePlayback('global');
      return;
    }
    if (globalSlider && !this.hooks.paused() && ['arrowleft', 'arrowright', 'arrowup', 'arrowdown',
      'home', 'end', 'pageup', 'pagedown'].includes(key)) {
      consume();
      return;
    }
    const menu = target?.closest?.('[role="listbox"]');
    const trigger = target?.closest?.('.controller-trigger');
    if ((menu && menu.getAttribute?.('aria-hidden') !== 'true') || trigger?.getAttribute?.('aria-expanded') === 'true') return;
    if (key === '/' || key === '／') {
      consume();
      if (!event.repeat) this.setAutoAdvance(this.autoAdvance === false);
      return;
    }
    if (key === ' ' && target?.closest?.('button, summary, a[href]')) return;
    if (key === 'g') {
      consume();
      if (!event.repeat) this.togglePlayback('map');
      return;
    }
    if (key === 'f') {
      consume();
      if (!event.repeat) this.hooks.toggleFullscreen?.();
      return;
    }
    if (key === 'q' || key === 'e') {
      consume();
      if (!event.repeat && !this.busy) return this.run(() => this.navigateMap(key === 'q' ? -1 : 1));
      return;
    }
    if (key === 'j') {
      consume();
      if (event.repeat) return;
      if (this.recording || this.recordingPending) return this.stopRecording({ focusTimeline: true });
      return this.run(() => this.startRecording());
    }
    if (key === 'x' && !this.seeking) {
      consume();
      if (!event.repeat && !this.busy) {
        this.switchInputSeat(1 - this.inputSeat());
        this.refresh();
      }
      return;
    }
    if (key === 'tab' && !event.shiftKey) {
      consume();
      if (this.seeking || this.busy) return;
      if (event.repeat) {
        const seat = this.inputSeat();
        if (this.isAiSeat(seat) || this.autoAdvance === false || !this.session.intentAt?.(this.session.frame, seat)) return;
      }
      return this.run(() => { this.applyCurrentSeatIntent({ fromShortcut: true }); });
    }
    if (key === 'i' && !this.seeking) {
      consume();
      if (event.repeat || this.busy) return;
      if (event.shiftKey) {
        this.setAssistRender(!this.assist.render);
        return;
      }
      return this.run(() => { this.applyCurrentSeatIntent({ fromShortcut: true }); });
    }
    if (key === ' ' && zone === 'global') {
      consume();
      if (!event.repeat) this.togglePlayback('global');
      return;
    }
    if ((key === 'backspace' || key === 'delete') && zone === 'timeline' && !this.seeking) {
      consume();
      if (event.repeat || (this.busy && !this.frameQueue)) return;
      return this.frameKeyAction(() => this.clearCurrentFrameSeat());
    }
    const back = event.code === 'Comma' || key === ',' || key === '<' || key === '，';
    if (back || event.code === 'Period' || key === '.' || key === '>' || key === '。') {
      consume();
      if (this.busy && !this.frameQueue) return;
      this.cancelScrollSeek?.();
      if (event.repeat) this._stepKeyRepeating = true;
      if (back) {
        // Cancel now, not when a queued seek starts: keys entered after this
        // navigation belong to its destination, even across multiple back-steps.
        this.frameChord = null;
        this.frameInputGeneration = (this.frameInputGeneration ?? 0) + 1;
        if (!this.frameQueue && !this.busy && zone !== 'global') {
          try {
            const res = this.stepFrame(-1, zone, { keepFrameQueue: true, repeat: !!event.repeat });
            if (res && typeof res.then === 'function') {
              const pending = res.catch(error => {
                console.error('TAS back-step failed', error);
                this.status(error.message ?? String(error), true);
              });
              this.frameQueue = pending;
              const clear = () => { if (this.frameQueue === pending) this.frameQueue = null; };
              pending.then(clear, clear);
              return pending;
            }
          } catch (error) {
            console.error('TAS back-step failed', error);
            this.status(error.message ?? String(error), true);
          }
          return;
        }
        return this.frameAction(() => this.stepFrame(-1, zone, { keepFrameQueue: true, repeat: !!event.repeat }));
      }
      if (!this.frameQueue && !this.busy) {
        // Direct synchronous fast path for both initial press and sustained > hold:
        // avoids async frameQueue/run() microtask gaps and double refresh(), keeping stepping 1:1 with zero drops!
        try {
          const res = this.stepFrame(1, zone, { repeat: !!event.repeat });
          if (res && typeof res.then === 'function') {
            const pending = res.catch(error => {
              console.error('TAS step failed', error);
              this.status(error.message ?? String(error), true);
            });
            this.frameQueue = pending;
            const clear = () => { if (this.frameQueue === pending) this.frameQueue = null; };
            pending.then(clear, clear);
            return pending;
          }
        } catch (error) {
          console.error('TAS step failed', error);
          this.status(error.message ?? String(error), true);
        }
        return;
      }
      return this.frameAction(() => this.stepFrame(1, zone, { keepFrameQueue: false, repeat: !!event.repeat }));
    }
    const bit = CODE_BITS[event.code] ?? KEY_BITS[key];
    if (!bit) return;
    consume();
    const seat = this.inputSeat();
    if (seat < 0 || event.repeat) return;
    if (bit !== 16 && (zone !== 'game' || target?.closest?.('button, summary, a[href]'))) {
      zone = 'timeline';
      this.focusEditor('timeline');
    }
    if (zone === 'timeline') {
      if (this.busy && !this.frameQueue) return;
      if (!this.hooks.paused() || this.recording) this.stopRecording();
      return this.frameKeyAction(() => this.pressFrameKey(event.code || key, seat, bit));
    }
    const code = event.code || key;
    if (this.keyBindings.has(code)) return;
    this.mousePad = null;
    this.keyBindings.set(code, { seat, bit });
    this.keys[seat] |= bit;
    this.taps[seat] |= bit;
    if (this.recording) this.playbackDirty = true;
    else this.refresh();
  }

  onKeyUp(event) {
    if (this._stepKeyRepeating && (event.code === 'Period' || event.code === 'Comma' ||
        event.key === '.' || event.key === '>' || event.key === ',' || event.key === '<')) {
      this._stepKeyRepeating = false;
      if (this._repeatRefreshRaf) {
        cancelAnimationFrame(this._repeatRefreshRaf);
        this._repeatRefreshRaf = 0;
      }
      if (this.active && this.session && !this.busy) {
        this.hooks.resetClock?.();
        this.autoSave();
        this.refresh();
        this.hooks.intentWake?.();
      }
    }
    const code = event.code || event.key.toLowerCase();
    const binding = this.keyBindings.get(code);
    if (!binding) {
      if ((CODE_BITS[event.code] ?? KEY_BITS[event.key.toLowerCase()]) && (this.frameChord || this.frameQueue)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        // Queue releases too: a seek may still be resolving before keydown runs.
        return this.frameKeyAction(() => this.releaseFrameKey(code));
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
    const finishingSeek = this.panelRoot.inert && !this.seeking;
    if (this.seeking || finishingSeek) {
      const controls = this.$('tas-global').querySelector('.tas-global-controls');
      const enteringSeek = this.seeking && !this.panelRoot.inert;
      if (enteringSeek && this.globalSeekTarget != null) {
        this.seekControls = [...controls.children].filter(child => child.id !== 'tas-global-track');
      }
      const surfaces = [this.configRoot, this.toolsRoot, this.utilityRoot, this.panelRoot,
        ...(this.seekControls ?? [controls])];
      if (enteringSeek) {
        const focused = document.activeElement;
        this.seekFocus = surfaces.some(surface => surface.contains(focused)) ? focused : null;
      }
      for (const surface of surfaces) surface.inert = this.seeking;
      if (this.seeking) return;
      if (this.seekFocus?.isConnected && document.activeElement === document.body)
        this.seekFocus.focus({ preventScroll: true });
      this.seekFocus = null;
      this.seekControls = null;
    }
    const w = this.words;
    this.playbackDirty = false;
    this.renderedMap = session?.maps?.[session.activeMapIndex];
    this.refreshProjectPill?.();
    this.refreshMaps();
    this.$('tas-play').textContent = this.hooks.paused() || this.playScope === 'global' || this.recording ? w.play : w.pauseRound;
    for (const root of [this.panelRoot, this.configRoot, this.toolsRoot]) {
      root.querySelectorAll('button:not([data-frame]):not(.tas-assist-badge), input, select').forEach(element => {
        element.disabled = this.busy || !session;
      });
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
    this.$('tas-video-note').textContent = videoAvailable
      ? (hasVideoFrames ? (audioAvailable ? w.videoInfo : w.videoAudioUnavailable) : w.videoEmpty)
      : w.videoUnavailable;
    this.$('tas-video-job').hidden = !this.videoExportController;
    this.$('tas-video-cancel').disabled = !this.videoExportController || this.videoExportController.signal.aborted;
    this.$('tas-help').disabled = this.busy || !session;
    this.refreshAssistStatus();
    this.$('tas-undo').disabled = this.busy || !session?.canUndo || this.recording;
    this.$('tas-redo').disabled = this.busy || !session?.canRedo || this.recording;
    const recordButton = this.$('tas-record');
    recordButton.disabled = this.busy || !session;
    const zh = this.language === 'zh';
    recordButton.textContent = this.recording ? (zh ? '停止' : 'Stop') : (zh ? '录制' : 'Record');
    recordButton.setAttribute('aria-label', this.recording ? w.stopRecord : w.recording);
    recordButton.setAttribute('aria-pressed', String(this.recording));
    this.$('tas-frame-options').hidden = this.captureMode === 'live';
    this.$('tas-live-options').hidden = this.captureMode !== 'live';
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
    this.$('tas-auto-state').textContent = this.language === 'zh' ? (autoAdvance ? '开' : '关') : (autoAdvance ? 'On' : 'Off');
    this.syncCenterToggleButton();
    if (!this.timelineFold) this.syncHeaderHistoryPosition();

    this.refreshFrameView(false, finishingSeek);
    syncPickers(this.configRoot);
    syncPickers(this.toolsRoot);
    syncPickers(this.panelRoot);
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
      if (select && select.value !== configured) {
        select.value = configured;
        const picker = select.closest?.('[data-theme-picker]')?.parentElement;
        if (picker) syncPickers(picker);
      }
      const resolved = this.effectiveIntentSourceId(seat);
      const name = this.effectiveIntentSourceName(seat);
      const cap = resolved === 'off' ? ''
        : hasEvalHeadController(resolved) ? (zh ? ' · 权重评分+胜率' : ' · Weights + Win%')
        : isScorableSource(resolved) ? (zh ? ' · 权重评分' : ' · Weight scoring')
        : (zh ? ' · 仅推荐按键' : ' · Keys only');
      el.textContent = configured === 'follow'
        ? (zh ? `当前跟随：${name}${cap}` : `Active: ${name}${cap}`)
        : configured === 'off'
          ? (zh ? '本方不显示' : 'Disabled')
          : (zh ? `固定来源：${name}${cap}` : `Fixed: ${name}${cap}`);
    }
    const deckEvalSelect = this.$('tas-deck-eval-source');
    if (deckEvalSelect) {
      const activeSeat = this.inputSeat() === 1 ? 1 : 0;
      const desired = this.assistSourceChoice(activeSeat);
      if (deckEvalSelect.value !== desired) deckEvalSelect.value = desired;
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
    return this.assistSourceRequests?.[seat]?.value ??
      this.session?.intentSources?.[seat] ?? this.assist.sources[seat] ?? DEFAULT_ASSIST_SOURCE;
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
    if (seat !== 0 && seat !== 1) return false;
    this.assistSourceRequests ??= [];
    const request = { value, session: this.session };
    this.assistSourceRequests[seat] = request;
    const current = () => this.assistSourceRequests[seat] === request && this.session === request.session;
    const selection = this._modelSelection = (this._modelSelection ?? 0) + 1;
    if (!restoring) this.showAssistModelError('');
    try {
      if (value !== 'follow' && value !== 'off') {
        await this.hooks.ensureControllers?.([value], { showLoader: !restoring });
      }
      if (!current()) return false;
      this.session?.setIntentSource?.(seat, value);
      this.assist.sources[seat] = value;
      saveAssistPrefs(this.assist);
      if (!restoring && this._modelSelection === selection) this.showAssistModelError('');
      return true;
    } catch (error) {
      if (current() && this._modelSelection === selection) {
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
    this.refresh();
    this.hooks.renderDirty?.();
    this.hooks.intentWake?.();
  }

  refreshAssist() {
    this.refreshAssistStatus();
    if (!this.assist.render) {
      this.refreshReviewBar?.(false);
      return;
    }
    if (this.assist.surfaces.pad) this.refreshKeypad(!this.hooks.paused());
    if (this.assist.surfaces.timeline) this.refreshRows();
    if (this.assist.surfaces.score !== false) this.refreshReviewBar?.(false);
    if (this.assist.surfaces.canvas) this.hooks.renderDirty?.();
  }

  frameScore(frame, seat, actual, pending = false) {
    if (!this.assist?.render || this.assist.surfaces?.score === false || pending || actual === null || !this.session) return null;
    const entry = this.session.intentAt?.(frame, seat);
    if (!entry?.logits) return null;
    const nextEntry = this.session.intentAt?.(frame + 1, seat) ?? null;
    return scoreAction(entry, actual, nextEntry);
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
      const cacheKey = `${map.id}/${seat}/${version}/${limit}`;
      if (this._scoreSummaryCache?.key === cacheKey && this._scoreSummaryCache.map === map) {
        return this._scoreSummaryCache.summary;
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
      this._scoreSummaryCache = { key: `${map.id}/${seat}/${version}/${limit}`, map, summary };
    }
    return summary;
  }

  refreshReviewBar(playback = false) {
    const bar = this.$?.('tas-review-bar');
    const summaryHost = this.$?.('tas-review-summary');
    const win = this.$?.('tas-review-win');
    if (!bar || !summaryHost || !win) return;
    const session = this.session;
    if (!session || !this.assist?.render || this.assist.surfaces?.score === false) {
      bar.hidden = true;
      this.lastReviewSummary = null;
      return;
    }
    if (playback && this.lastReviewSummary) return;
    const preferred = this.inputSeat() === 1 ? 1 : 0;
    let seat = preferred;
    let summary = this.scoreSummaryForSeat(seat);
    if (!summary) {
      const other = 1 - preferred;
      const alt = this.scoreSummaryForSeat(other);
      if (alt) { seat = other; summary = alt; }
    }
    // Even if only the current pending/edited frame has logits or T0.5 eval, show live feedback.
    const curFrame = session.frame;
    const curInput = this.frameInput(curFrame);
    const curActual = this.resolvedMask(curInput[seat], seat, curFrame, !playback && !session.roundEnded && !this.busy);
    const curEntry = session.intentAt?.(curFrame, seat);
    const curPending = curFrame === session.length && session.activeMapIndex === session.maps.length - 1 &&
      session.markers?.settlement == null && !session.roundEnded;
    const curScore = curEntry?.logits && curActual !== null
      ? scoreAction(curEntry, curActual, curPending ? null : (session.intentAt?.(curFrame + 1, seat) ?? null))
      : null;
    const curWin = winProbability(curEntry?.eval);

    if (!summary && !curScore && curWin === null) {
      bar.hidden = true;
      this.lastReviewSummary = null;
      return;
    }
    this.lastReviewSummary = summary;
    const zh = this.language === 'zh';
    const seatLabel = seat === 0 ? this.words.red : this.words.black;
    const parts = [];
    const digits = Math.max(3, String(session.length).length);
    bar.style.setProperty('--tas-round-number-width', `${digits}ch`);

    if (summary) {
      const avg = summary.average;
      const splitTip = summary.moveAverage != null && summary.fireAverage != null
        ? (zh ? `走位均分 ${summary.moveAverage.toFixed(1)} · 射击均分 ${summary.fireAverage.toFixed(1)}`
          : `Move avg ${summary.moveAverage.toFixed(1)} · Fire avg ${summary.fireAverage.toFixed(1)}`)
        : '';
      parts.push(`<span class="tas-review-avg" data-tip-head="${zh ? `${seatLabel}已评分 ${summary.count} 帧均分 ${avg.toFixed(1)}` : `${seatLabel} mean ${avg.toFixed(1)} (${summary.count} frames)`}" data-tip-body="${splitTip}">${seatLabel}${zh ? '评分' : ' Score'} <b>${avg.toFixed(1)}</b></span>`);
      const counts = summary.counts;
      const stats = [
        ['blunder', 'low', '极差', 'Blunder'],
        ['mistake', 'mid', '失误', 'Mistake'],
        ['inaccuracy', 'mid', '偏弱', 'Weak'],
        ['best', 'high', '最佳', 'Best'],
      ].map(([grade, level, labelZh, labelEn]) =>
        `<span class="tas-review-stat" data-level="${level}">${zh ? labelZh : labelEn} <b>${counts[grade] ?? 0}</b></span>`);
      parts.push(`<span class="tas-review-counts">${stats.join('<i class="tas-review-dot" aria-hidden="true">·</i>')}</span>`);

      const hasIssues = summary.badFrames.length > 0;
      if (hasIssues) {
        const w = summary.worst;
        const wMeta = gradeMeta(w.grade);
        const wLabel = zh ? wMeta.zh : wMeta.en;
        const dropText = w.winDelta !== null && w.winDelta <= -0.05 ? `${Math.round(w.winDelta * 100)}%` : '';
        parts.push(
          `<span class="tas-review-nav">` +
            `<button type="button" class="tas-review-step" data-jump-issue="-1" data-tip-head="${zh ? '上一处失误' : 'Previous mistake'}" data-tip-body="">‹</button>` +
            `<button type="button" class="tas-review-worst" data-grade="${w.grade}" data-jump-frame="${w.frame}" data-tip-head="${zh ? `跳转最差帧：第 ${w.frame} 帧（${w.score}分 · ${wLabel}）` : `Jump to worst frame: F${w.frame} (${w.score} · ${wLabel})`}" data-tip-body="${zh ? '点击立即定位到该失误帧进行复盘改招' : 'Click to seek directly to this frame'}">${zh ? '最大失误' : 'Worst'} <span class="tas-issue-prefix">${zh ? '帧' : 'F'}</span><span class="tas-issue-frame">${w.frame}</span> <b><span class="tas-score-number">${w.score}</span>${zh ? '分' : ''} ${wLabel}</b><b class="tas-win-delta">${dropText}</b></button>` +
            `<button type="button" class="tas-review-step" data-jump-issue="1" data-tip-head="${zh ? '下一处失误' : 'Next mistake'}" data-tip-body="">›</button>` +
          `</span>`
        );
      }
    }

    win.hidden = curWin === null;
    if (curWin !== null) {
      const pct = Math.round(curWin * 100);
      const delta = curScore?.winDelta ?? null;
      const dPct = delta === null ? 0 : Math.round(delta * 100);
      const evalName = CONTROLLER_NAMES[curEntry?.source] ?? curEntry?.source ?? 'AI';
      win.dataset.tipHead = zh ? `${evalName} 实时局势评估` : `${evalName} live position eval`;
      win.dataset.tipBody = zh
        ? `胜 ${Math.round(curEntry.eval.win * 100)}% · 平 ${Math.round((curEntry.eval.draw + (curEntry.eval.timeout ?? 0)) * 100)}% · 负 ${Math.round(curEntry.eval.loss * 100)}%`
        : `Win ${Math.round(curEntry.eval.win * 100)}% · Draw ${Math.round((curEntry.eval.draw + (curEntry.eval.timeout ?? 0)) * 100)}% · Loss ${Math.round(curEntry.eval.loss * 100)}%`;
      this.$('tas-review-win-fill').style.width = `${pct}%`;
      this.$('tas-review-win-pct').textContent = `${pct}%`;
      const swing = this.$('tas-review-win-delta');
      swing.textContent = Math.abs(dPct) >= 3 ? `${dPct > 0 ? '+' : ''}${dPct}%` : '';
      swing.dataset.sign = dPct < 0 ? 'neg' : 'pos';
    }

    const html = parts.join('');
    bar.hidden = !html && win.hidden;
    if (summaryHost.dataset.reviewHtml !== html) {
      summaryHost.dataset.reviewHtml = html;
      summaryHost.innerHTML = html;
    }
    for (const button of summaryHost.querySelectorAll?.('button') ?? []) button.disabled = this.busy;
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
    const allowPreview = this.hooks.paused() && !this.busy && !this._stepKeyRepeating;
    for (let seat = 0; seat < 2; seat++) {
      const intent = this.visibleIntent(frame, seat, this.resolvedMask(input[seat], seat, frame, allowPreview));
      if (!intent) continue;
      ghosts.push({
        seat,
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
        ? (zh ? `采纳 ${target} (Tab)` : `Apply ${target} (Tab)`)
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
    badge.dataset.tipBody = canApply
      ? [tip.body, zh ? '点击应用建议操作' : 'Click to apply the suggested input'].filter(Boolean).join('\n')
      : tip.body;
    badge.removeAttribute?.('title');
    badge.textContent = label;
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
    this._lastPlayheadY = y;
    const shell = this.$?.('tas-timeline-shell');
    const bar = shell?.querySelector?.('.tas-center-playhead');
    if (bar?.style) {
      bar.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0)`;
    }
  }

  setTimelineScrollTop(wrap, value) {
    if (!wrap) return;
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    wrap.scrollTop = value;
    this._expectedScrollTop = wrap.scrollTop;
    this._expectedScrollAt = now;
    this._programmaticScrollUntil = now + 260;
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

  clearPlayheadMorph() {
    if (this._playheadMorphTimer) {
      clearTimeout(this._playheadMorphTimer);
      this._playheadMorphTimer = 0;
    }
    const shell = this.$?.('tas-timeline-shell');
    if (shell?.dataset?.playheadMorph !== undefined) {
      delete shell.dataset.playheadMorph;
    }
  }

  cancelScrollSeek() {
    this._scrollSeekTarget = null;
    this._thumbDragDirty = false;
    if (this._scrollSeekController) {
      try { this._scrollSeekController.abort(); } catch {}
    }
  }

  centeredTimelineScroll(frame, { H, centerOffset, maxScroll }) {
    return Math.max(0, Math.min(maxScroll, frame * H - centerOffset));
  }

  applyCenterVisualPosition(wrap, visualFrame, total, height, glideScroll, { clampPlayhead = true } = {}) {
    if (!wrap) return;
    this._visualFrame = visualFrame;
    const layout = this._playheadLayout(wrap, total, height);
    const { visible, maxScroll, H } = layout;
    const rowTop = Math.max(0, visualFrame) * H;
    const targetScroll = glideScroll === undefined
      ? this.centeredTimelineScroll(visualFrame, layout)
      : Math.max(0, Math.min(maxScroll, glideScroll));
    this.setTimelineScrollTop(wrap, targetScroll);
    // Read back the actual browser-committed scrollTop so the playhead never
    // jitters by ±0.5–1px from integer/DPR scrollTop rounding.
    const actualScroll = wrap.scrollTop;
    const rawY = rowTop - actualScroll;
    const playheadY = clampPlayhead ? Math.max(0, Math.min(visible - H, rawY)) : rawY;
    this._positionPlayhead(playheadY);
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
    const omega = 18;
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
      const lay = this._playheadLayout(el, tot, el.clientHeight);
      const decay = Math.exp(-motion.friction * dt);
      let nextPos = motion.scrollPos + motion.vel * (1 - decay) / motion.friction;
      let nextVel = motion.vel * decay;
      let hitEdge = false;
      if (nextPos <= 0) { nextPos = 0; nextVel = 0; hitEdge = true; }
      else if (nextPos >= lay.maxScroll) { nextPos = lay.maxScroll; nextVel = 0; hitEdge = true; }
      motion.scrollPos = nextPos;
      motion.vel = nextVel;
      this._scrollVel = nextVel;
      this.setTimelineScrollTop(el, nextPos);
      const actualScroll = el.scrollTop;
      const curFrame = this.session.frame ?? 0;
      this._positionPlayhead(curFrame * H - actualScroll);
      this.refreshRows(true, actualScroll, el.clientHeight);
      if (hitEdge || Math.abs(nextVel) <= 18) {
        this.cancelSmoothTimelineScroll();
        this.clearProgrammaticScrollGuard();
        const shell = this.$?.('tas-timeline-shell');
        if (shell?.dataset?.playheadMorph === 'to-free' && !this._playheadMorphTimer) {
          delete shell.dataset.playheadMorph;
        }
        return;
      }
      this._timelineScrollRaf = requestAnimationFrame(step);
    };
    this._timelineScrollRaf = requestAnimationFrame(step);
  }

  glideToFrame(wrap, targetFrame, { instant = false } = {}) {
    if (!wrap || !this.session) return;
    const length = this.session.playableLength ?? this.session.length ?? 0;
    const total = Math.max(this.session.length ?? 0, length) + 1;
    if (instant || typeof requestAnimationFrame !== 'function') {
      this.cancelSmoothTimelineScroll();
      this.applyCenterVisualPosition(wrap, targetFrame, total, wrap.clientHeight);
      this.refreshRows(true, wrap.scrollTop, wrap.clientHeight);
      this._noteProgrammaticScroll(wrap);
      return;
    }
    if (!Number.isFinite(this._visualFrame)) {
      this._visualFrame = this.session.frame ?? 0;
    }
    if (this._scrollMotion?.kind === 'glide' && this._timelineScrollRaf) {
      this._scrollMotion.targetFrame = targetFrame;
      this._glideTargetFrame = targetFrame;
      return;
    }
    const carryScroll = Number.isFinite(this._scrollMotion?.scrollPos) ? this._scrollMotion.scrollPos : wrap.scrollTop;
    if (this._scrollMotion) {
      // Cleanly replace any non-glide motion (e.g. mid-flight lock or free-scroll) from exact current state.
      this.cancelSmoothTimelineScroll();
    }
    if (Math.abs(targetFrame - this._visualFrame) < 0.01 &&
        Math.abs(carryScroll - this.centeredTimelineScroll(targetFrame, this._playheadLayout(wrap, total))) < 0.75) {
      this.applyCenterVisualPosition(wrap, targetFrame, total, wrap.clientHeight);
      this.refreshRows(true, wrap.scrollTop, wrap.clientHeight);
      this._noteProgrammaticScroll(wrap);
      return;
    }
    // Use floating-point scroll state so browser integer rounding never stalls easing.
    const motion = {
      kind: 'glide',
      targetFrame,
      scrollPos: carryScroll,
      lastTs: performance.now(),
    };
    this._scrollMotion = motion;
    this._glideTargetFrame = targetFrame;
    this._glideScrollTop = carryScroll;
    this._timelineScrollLastTs = motion.lastTs;
    const step = () => {
      if (this._scrollMotion !== motion) return;
      const el = this.panelRoot?.querySelector?.('.tas-table-wrap');
      if (!el || !this.session || this.centerFollow !== true || motion.targetFrame == null) {
        this.cancelSmoothTimelineScroll();
        return;
      }
      const now = performance.now();
      const dt = Math.min(0.15, Math.max(0.004, (now - (motion.lastTs || now)) / 1000));
      motion.lastTs = now;
      this._timelineScrollLastTs = now;
      const len = this.session.playableLength ?? this.session.length ?? 0;
      const tot = Math.max(this.session.length ?? 0, len) + 1;
      const height = el.clientHeight;
      const layout = this._playheadLayout(el, tot, height);
      const targetScroll = this.centeredTimelineScroll(motion.targetFrame, layout);
      const scrollDiff = targetScroll - motion.scrollPos;
      const diff = motion.targetFrame - this._visualFrame;
      if (Math.abs(diff) <= 0.015 && Math.abs(scrollDiff) <= 0.4) {
        const finalFrame = motion.targetFrame;
        this.cancelSmoothTimelineScroll();
        this.applyCenterVisualPosition(el, finalFrame, tot, height);
        this.refreshRows(true, el.scrollTop, el.clientHeight);
        this._noteProgrammaticScroll(el);
        return;
      }
      const alpha = 1 - Math.exp(-dt * 18);
      const prevScroll = motion.scrollPos;
      motion.scrollPos += scrollDiff * alpha;
      this._scrollVel = (motion.scrollPos - prevScroll) / dt;
      this._glideScrollTop = motion.scrollPos;
      const frame = this._visualFrame + diff * alpha;
      // Leave playhead unclamped while mid-glide so interrupting an off-screen lock never pins it to an edge.
      this.applyCenterVisualPosition(el, frame, tot, height, motion.scrollPos, { clampPlayhead: false });
      this.refreshRows(true, el.scrollTop, el.clientHeight);
      this._noteProgrammaticScroll(el);
      this._timelineScrollRaf = requestAnimationFrame(step);
    };
    this._timelineScrollRaf = requestAnimationFrame(step);
  }

  syncPlaybackScroll(alpha = 0) {
    if (!this.active || !this.session || this.centerFollow !== true || this.busy || this.seeking || !this.timelineFollow) return;
    const wrap = this.panelRoot?.querySelector?.('.tas-table-wrap');
    if (!wrap) return;
    this.cancelSmoothTimelineScroll();
    const clamped = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 0));
    const length = this.session.playableLength ?? this.session.length ?? 0;
    const total = Math.max(this.session.length ?? 0, length) + 1;
    this.applyCenterVisualPosition(wrap, this.session.frame + clamped, total, wrap.clientHeight);
    this.refreshRows(true, wrap.scrollTop, wrap.clientHeight);
    this._noteProgrammaticScroll(wrap);
  }

  onTimelineWheel(event, timeline) {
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
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    let stepFrames = 0;
    if (event.deltaMode === 1) {
      // Line-based wheel
      this._wheelDeltaAccum = 0;
      stepFrames = Math.sign(event.deltaY) * Math.max(1, Math.round(Math.abs(event.deltaY) / 3));
    } else if (event.deltaMode === 2) {
      // Page-based wheel
      this._wheelDeltaAccum = 0;
      stepFrames = Math.sign(event.deltaY) * Math.max(1, Math.floor((timeline.clientHeight || 300) / TIMELINE_ROW_HEIGHT));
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
    this.glideToFrame(timeline, nextTarget);
    if (nextTarget !== this.session.frame) this.queueScrollSeek(nextTarget);
  }

  onTimelineScroll(timeline) {
    if (!this.active) return;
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
    if (programmatic) { this.refreshRows(true); return; }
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
    const { visible, maxScroll, centerOffset, H } = this._playheadLayout(timeline, total, timeline.clientHeight);
    // Smooth continuous playhead tracking during native scrollbar thumb dragging:
    // sweeps smoothly 0 -> centerOffset at top, stays rock-solid centered in the middle,
    // and sweeps smoothly centerOffset -> bottom at the tail (zero ±13.5px sawtooth jump!).
    let contPlayheadY;
    if (maxScroll <= 0) {
      contPlayheadY = Math.max(0, Math.min(visible - H, (this.session.frame ?? 0) * H));
    } else if (timeline.scrollTop < centerOffset) {
      contPlayheadY = centerOffset * Math.max(0, timeline.scrollTop / Math.max(1, centerOffset));
    } else {
      const tailSpan = Math.max(1, visible - H - centerOffset);
      if (timeline.scrollTop > maxScroll - tailSpan) {
        const r = Math.min(1, Math.max(0, (timeline.scrollTop - (maxScroll - tailSpan)) / tailSpan));
        contPlayheadY = centerOffset + tailSpan * r;
      } else {
        contPlayheadY = centerOffset;
      }
    }
    let target;
    if (timeline.scrollTop <= 1) target = 0;
    else if (maxScroll > 0 && timeline.scrollTop >= maxScroll - 1) target = playable;
    else target = Math.min(playable, Math.max(0, Math.round((timeline.scrollTop + contPlayheadY) / H)));
    this._visualFrame = target;
    this._thumbDragDirty = true;
    this._positionPlayhead(contPlayheadY);
    this.refreshRows(true, timeline.scrollTop, timeline.clientHeight);
    if (target !== this.session.frame && target !== this._scrollSeekTarget) {
      this.queueScrollSeek(target);
    }
  }

  queueScrollSeek(target) {
    this._scrollSeekTarget = target;
    if (this._scrollSeekLoop) {
      if (this._scrollSeekActive !== target) this._scrollSeekController?.abort();
      return;
    }
    this._scrollSeeking = true;
    const loop = (async () => {
      try {
        while (this._scrollSeekTarget != null && this.session && !this.session.disposed && !this.recording) {
          const goal = this._scrollSeekTarget;
          this._scrollSeekTarget = null;
          if (goal === this.session.frame) continue;
          this._scrollSeekActive = goal;
          const controller = this._scrollSeekController = new AbortController();
          try {
            await this.session.seekAsync(goal, { signal: controller.signal });
            if (controller.signal.aborted) continue;
            this.resetFrameOverwriteEdit?.();
            this.mousePad = null;
            this.clearKeyboard({ keepFrameQueue: true });
            this.syncGeneratorPickers();
            this.hooks.resetClock?.();
            this.refreshFrameView(false);
          } catch (error) {
            if (!controller.signal.aborted || error?.name !== 'AbortError') {
              console.error('Timeline scroll seek failed', error);
              break;
            }
          }
        }
      } finally {
        this._scrollSeeking = false;
        this._scrollSeekActive = null;
        this._scrollSeekController = null;
        this._scrollSeekLoop = null;
        this.hooks.intentWake?.();
        const wrap = this.panelRoot?.querySelector?.('.tas-table-wrap');
        if (wrap && this._thumbDragDirty && !this._timelinePointerDown && !this._timelineTouchActive && this.centerFollow === true && this.session) {
          this._thumbDragDirty = false;
          this.glideToFrame(wrap, this.session.frame);
        }
      }
    })();
    this._scrollSeekLoop = loop;
  }

  cancelSmoothTimelineScroll() {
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
          this.setTimelineScrollTop(el, finalTop);
          this.refreshRows(true);
          return;
        }
        const alpha = 1 - Math.exp(-dt * 20);
        motion.scrollPos += diff * alpha;
        this.setTimelineScrollTop(el, motion.scrollPos);
        this.refreshRows(true);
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
    this.cancelSmoothTimelineScroll();
    const now0 = performance.now();
    const motion = {
      kind: 'free-ease',
      scrollPos: startScroll,
      endScroll: target,
      vel: carryVel,
      omega: 18,
      startTs: now0,
      lastTs: now0,
    };
    this._scrollMotion = motion;
    this._scrollVel = carryVel;
    this._timelineScrollTarget = target;
    this._timelineScrollMode = 'ease';
    this._timelineScrollAnim = { startTop: startScroll, target, startTs: now0 };
    const step = () => {
      if (this._scrollMotion !== motion) return;
      const el = this.panelRoot?.querySelector?.('.tas-table-wrap');
      if (!el) {
        this.cancelSmoothTimelineScroll();
        return;
      }
      const now = performance.now();
      const dt = Math.max(0.001, (now - motion.lastTs) / 1000);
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
      if ((Math.abs(x1) <= 0.5 && Math.abs(v1) <= 18) || (now - motion.startTs) >= 900) {
        const finalTop = motion.endScroll;
        this.cancelSmoothTimelineScroll();
        this.setTimelineScrollTop(el, finalTop);
        this.refreshRows(true);
        return;
      }
      this.setTimelineScrollTop(el, motion.scrollPos);
      this.refreshRows(true);
      this._timelineScrollRaf = requestAnimationFrame(step);
    };
    this._timelineScrollRaf = requestAnimationFrame(step);
  }

  refreshFrameView(playback, finishingSeek = false) {
    const session = this.session;
    const frame = session?.frame ?? 0;
    const length = session?.playableLength ?? session?.length ?? 0;
    const wrap = this.panelRoot.querySelector('.tas-table-wrap');
    const height = wrap.clientHeight;
    const scrollTop = wrap.scrollTop;
    const total = Math.max(session?.length ?? 0, length) + 1;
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
    if (document.activeElement !== frameField || this.busy || finishingSeek) frameField.value = frame;
    if (frameField.max !== String(length)) frameField.max = length;
    const lengthField = this.$('tas-length');
    const lengthText = `/ ${length}`;
    if (lengthField.textContent !== lengthText) lengthField.textContent = lengthText;
    for (const [id, disabled] of [['tas-first', frame === 0], ['tas-back', frame === 0], ['tas-end', frame === length]]) {
      const button = this.$(id), value = this.busy || disabled;
      if (button.disabled !== value) button.disabled = value;
    }
    this.refreshKeypad(playback);
    this.refreshRoundInfo(playback);
    if (centerLocked) {
      const activeScrollSeek = this._scrollSeeking && !this._scrollSeekController?.signal?.aborted;
      const activeLockSameFrame = this._scrollMotion?.kind === 'lock' && this._scrollMotion.targetFrame === frame;
      if (activeScrollSeek || activeLockSameFrame || (!this.hooks?.paused?.() && playback)) {
        // Active wheel/thumb seek, in-flight lock-acquire transition, or 60fps playback already owns scroll & playhead.
        this.refreshRows(playback, scrollTop, height);
      } else if (this.timelineFollow) {
        const instant = snapNow || typeof requestAnimationFrame !== 'function';
        this.glideToFrame(wrap, frame, { instant });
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
        this.refreshRows(playback, target, height);
        this.smoothScrollTimeline(wrap, target, { instant: true });
      } else {
        this.refreshRows(playback, scrollTop, height);
        this.smoothScrollTimeline(wrap, target, { instant: false, playback: !!(playback || this.recording) });
      }
    } else {
      this.refreshRows(playback, scrollTop, height);
    }
  }

  refreshKeypad(playback) {
    const session = this.session, w = this.words;
    const zh = this.language === 'zh';
    const seat = this.inputSeat();
    const rawMask = session ? this.padInput()[seat] : 0;
    const ended = !!session?.roundEnded;
    const controller = session ? this.currentControllers()[seat] : '';
    const mask = session ? (this.resolvedMask(rawMask, seat, session.frame, !playback && !ended && !this.busy) ?? 0) : 0;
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
    const splitKey = split ? `${split.move.index}:${split.move.score}:${split.move.tier}:${split.fire.score}:${split.fire.grade}` : '';
    const padKey = `${seat}/${rawMask}/${mask}/${controller}/${showPadAssist ? '1' : '0'}/${this.assist?.surfaces?.score !== false ? '1' : '0'}/${this.assist?.mode ?? 'frame'}/${this.assistKey(intent, `${actionable ? '1' : '0'}/${score?.score ?? ''}/${score?.grade ?? ''}/${splitKey}/${intent?.rollout ? 'r' : ''}`)}`;
    if (playback && this.displayedPadMask === padKey && this.displayedPadEnded === ended) return;
    this.displayedPadMask = padKey;
    this.displayedPadEnded = ended;
    const keypad = this.panelRoot.querySelector('.tas-keypad');
    if (keypad) {
      keypad.classList.toggle('tas-red', seat === 0);
      keypad.setAttribute('aria-label', `${seat === 1 ? w.black : w.red} · ${zh ? '当前帧走位 9 档与独立射击评价' : 'Current frame 9-tier move & fire evaluation'}`);
    }
    this.updateIntentBadge(this.$('tas-pad-intent'), intent, { surface: 'pad', showKeys: true, actionable, score });
    const isAi = !!session && this.isAiSeat(seat);
    const takeover = (rawMask & TAS_OVERRIDE_BIT) !== 0 && !sessionRecordedHybrid(session.config, seat, rawMask);
    const override = this.$('tas-override');
    if (override) {
      override.hidden = !(isAi && takeover);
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
          const fireMismatch = !!(combo.score >= 40 && combo.fireStrong && combo.preferredFire !== actualFire);
          button.dataset.moveTier = String(combo.tier);
          button.dataset.bestMove = combo.isBest ? '1' : '0';
          button.dataset.fireReq = fireMismatch ? (combo.preferredFire ? 'fire' : 'hold') : '';
          button.classList.toggle('tas-assist-ghost', combo.isBest && !pressed);
          if (fireReqEl) {
            fireReqEl.textContent = fireMismatch ? (combo.preferredFire ? '•' : (zh ? '停' : 'H')) : '';
          }
          if (wordEl) wordEl.textContent = zh ? combo.zh : combo.en;
          if (scoreEl) scoreEl.textContent = String(combo.score);
          const reqSuffixZh = fireMismatch ? (combo.preferredFire ? '（需开火）' : '（需停火）') : '';
          const reqSuffixEn = fireMismatch ? (combo.preferredFire ? ' (fire req)' : ' (hold req)') : '';
          button.dataset.tipHead = zh
            ? `${def.zh} · 走位${combo.zh} ${combo.score}分${reqSuffixZh}`
            : `${def.en} · Move ${combo.en} ${combo.score}${reqSuffixEn}`;
          const capNote = combo.bestCapped
            ? (zh ? `\n当前局面极度被动（胜率仅 ${Math.round((split.winProb ?? 0) * 100)}%），此招为相对最优解`
              : `\nDesperate position (${Math.round((split.winProb ?? 0) * 100)}% win); best available option`)
            : '';
          let fireNote = '';
          if (fireMismatch) {
            const actualSummaryZh = pressed && score
              ? `当前${actualFire ? '开火' : '停火'}综合仅 ${score.score} 分（${gradeMeta(score.grade).zh}）`
              : `若保持当前${actualFire ? '开火' : '停火'}会大幅降分`;
            const actualSummaryEn = pressed && score
              ? `overall is ${score.score} (${gradeMeta(score.grade).en}) with current ${actualFire ? 'fire' : 'hold'}`
              : `score drops sharply with current ${actualFire ? 'fire' : 'hold'}`;
            fireNote = zh
              ? `\n需配${combo.preferredFire ? '开火' : '停火'}才达 ${combo.score} 分，${actualSummaryZh}`
              : `\nRequires ${combo.preferredFire ? 'fire' : 'hold'} for ${combo.score}; ${actualSummaryEn}`;
          }
          button.dataset.tipBody = (zh
            ? `走位第 ${combo.rank} / 9 位 · 开火倾向 ${Math.round(combo.fireProb * 100)}%`
            : `Move rank ${combo.rank} / 9 · Fire prob ${Math.round(combo.fireProb * 100)}%`) + fireNote + capNote;
        } else {
          delete button.dataset.moveTier;
          button.dataset.bestMove = '0';
          delete button.dataset.fireReq;
          button.classList.toggle('tas-assist-ghost', idx === intentMove && !pressed);
          if (fireReqEl) fireReqEl.textContent = '';
          if (wordEl) wordEl.textContent = '';
          if (scoreEl) scoreEl.textContent = '';
          button.dataset.tipHead = zh ? def.zh : def.en;
          button.dataset.tipBody = '';
        }
      }
    }
    const moveSummary = this.$('tas-move-summary');
    if (moveSummary) {
      if (split?.move) {
        const mv = split.move;
        const firePullsDown = !!(split.fire && split.fire.preferred !== actualFire && split.fire.score < 60 &&
          (!score || (mv.score - score.score >= 20)));
        moveSummary.hidden = false;
        moveSummary.dataset.moveTier = String(mv.tier);
        if (firePullsDown) {
          moveSummary.dataset.fireMismatch = '1';
          const needText = split.fire.preferred ? (zh ? '需开火' : 'Fire req') : (zh ? '需停火' : 'Hold req');
          moveSummary.innerHTML = `<span>${zh ? `走位 ${mv.arrow}` : `Move ${mv.arrow}`}</span> <b class="tas-score-number">${mv.score}</b>${zh ? '分' : ''} · <em>${needText}</em>`;
        } else {
          delete moveSummary.dataset.fireMismatch;
          const label = zh ? `走位 ${mv.arrow} · ${mv.zh}` : `Move ${mv.arrow} · ${mv.en}`;
          moveSummary.innerHTML = `<span>${label}</span> <b class="tas-score-number">${mv.score}</b>${zh ? '分' : ''}`;
        }
      } else {
        const def = MOVE_COMBOS[actualMove];
        moveSummary.hidden = false;
        delete moveSummary.dataset.moveTier;
        delete moveSummary.dataset.fireMismatch;
        moveSummary.textContent = zh ? `当前 ${def.zh}` : `Now ${def.en}`;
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
        fireOffBtn.dataset.tipHead = zh ? `停火 · ${offC.reasonZh} ${offC.score}分` : `Hold · ${offC.reasonEn} ${offC.score}`;
        fireOffBtn.dataset.tipBody = zh ? `当前走位下停火倾向 ${holdPct}%` : `Hold probability ${holdPct}% for current move`;
        fireOnBtn.dataset.tipHead = zh ? `开火 · ${onC.reasonZh} ${onC.score}分` : `Fire · ${onC.reasonEn} ${onC.score}`;
        fireOnBtn.dataset.tipBody = zh ? `当前走位下开火倾向 ${firePct}%` : `Fire probability ${firePct}% for current move`;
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
        fireOffBtn.dataset.tipHead = zh ? '停火' : 'Hold fire';
        fireOffBtn.dataset.tipBody = '';
        fireOnBtn.dataset.tipHead = zh ? '开火（空格）' : 'Fire (Space)';
        fireOnBtn.dataset.tipBody = '';
      }
    }
    if (fireBadge) {
      if (split?.fire) {
        const f = split.fire;
        fireBadge.hidden = false;
        fireBadge.dataset.moveTier = String(fireTierFromScore(f.score));
        fireBadge.dataset.fireGrade = f.grade;
        fireBadge.innerHTML = `<span>${zh ? f.reasonZh : f.reasonEn}</span> <b class="tas-score-number">${f.score}</b>${zh ? '分' : ''}`;
      } else if (intent) {
        const wantFire = !!(intent.mask & 16);
        fireBadge.hidden = false;
        fireBadge.dataset.moveTier = wantFire === !!actualFire ? '1' : '6';
        delete fireBadge.dataset.fireGrade;
        fireBadge.textContent = wantFire === !!actualFire
          ? (zh ? '与建议一致' : 'Matches AI')
          : (wantFire ? (zh ? '建议开火' : 'Suggest fire') : (zh ? '建议停火' : 'Suggest hold'));
      } else {
        fireBadge.hidden = true;
        fireBadge.textContent = '';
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
        fireMeter.dataset.empty = '0';
        if (probLabel) {
          const caption = pct >= 50
            ? (zh ? '当前走位开火倾向' : 'Fire prob')
            : (zh ? '当前走位停火倾向' : 'Hold prob');
          probLabel.innerHTML = `${caption} <b class="tas-percent-number">${Math.max(pct, 100 - pct)}%</b>`;
        }
        if (fill) fill.style.width = `${pct}%`;
      } else {
        fireMeter.dataset.empty = '1';
        if (probLabel) {
          probLabel.textContent = this.assist?.render && this.assist.surfaces?.score !== false
            ? (zh ? '射击倾向待计算' : 'Fire prob pending')
            : (zh ? '权重评分已关闭' : 'Weight score off');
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
        detail.innerHTML = `<span class="tas-tactical-muted">${zh ? '操作辅助已隐藏（Shift+I 开启）' : 'Assist hidden (Shift+I)'}</span>`;
      } else if (!this.assist.surfaces?.pad) {
        detail.innerHTML = `<span class="tas-tactical-muted">${zh ? '操作面板辅助已关闭' : 'Deck assist off'}</span>`;
      } else if (split) {
        const winPct = split.winProb !== null ? Math.round(split.winProb * 100) : null;
        const winPart = winPct !== null ? `<span class="tas-verdict-win">${zh ? '胜' : 'W'} <b class="tas-percent-number">${winPct}%</b></span>` : '';
        if (score) {
          const gMeta = gradeMeta(score.grade);
          const gLabel = score.grade === 'best' && score.bestCapped
            ? (zh ? '最优' : 'Top')
            : (zh ? gMeta.zh : gMeta.en);
          const gradePill = `<span class="tas-verdict-grade" data-grade="${score.grade}">${zh ? '综合' : ''} <b class="tas-score-number">${score.score}</b> ${gLabel}</span>`;
          detail.innerHTML = `<span class="tas-tactical-source">${srcName}</span>${rolloutPill}${gradePill}${winPart}`;
        } else {
          const movePart = `<span class="tas-tactical-summary">${zh ? `走位 <b>${split.move.rank}/9</b>` : `Move <b>${split.move.rank}/9</b>`}</span>`;
          detail.innerHTML = `<span class="tas-tactical-source">${srcName}</span>${rolloutPill}${movePart}${winPart}`;
        }
      } else if (intent) {
        detail.innerHTML = `<span class="tas-tactical-source">${srcName}</span>${rolloutPill}<span class="tas-tactical-muted">${zh ? '仅推荐按键' : 'Keys only'}</span>`;
      } else if (this.effectiveIntentSourceId(seat) === 'off') {
        detail.innerHTML = `<span class="tas-tactical-muted">${zh ? '本方辅助已关闭' : 'Seat assist off'}</span>`;
      } else if (this.assist.mode === 'rollout') {
        detail.innerHTML = `<span class="tas-tactical-source">${srcName}</span><span class="tas-rollout-pill">${zh ? '连续' : 'Chain'}</span><span class="tas-tactical-muted">${zh ? '等待连续推演…' : 'Rolling out…'}</span>`;
      } else {
        detail.innerHTML = `<span class="tas-tactical-source">${srcName}</span><span class="tas-tactical-muted">${zh ? '等待计算权重…' : 'Pending…'}</span>`;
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
    const seatBtns = this._seatSelectButtons ?? [...this.panelRoot.querySelectorAll('[data-seat-select]')].map(button => ({
      button, target: Number(button.dataset.seatSelect),
    }));
    for (const { button, target } of seatBtns) {
      button.disabled = this.busy || !session;
      button.setAttribute('aria-pressed', String(target === seat));
    }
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
    target.textContent = `${modes[state.mode] ?? state.mode}${state.updatedAt ? ` · ${state.updatedAt}` : ''}${state.error ? ` · ${state.error}` : ''}`;
    target.classList.toggle('error', state.mode === 'error');
  }

  refreshMaps() {
    const host = this.$('tas-map-picker');
    if (!this.session) return;
    const maps = this.session.maps ?? [{ id: 'current', length: this.session.length }];
    const seeds = maps.map((_, index) => mapSeed(this.session.config ?? {}, index));
    const signature = `${this.language}/${seeds.join(',')}`;
    if (host.dataset.maps !== signature) {
      host.innerHTML = maps.map((_, index) => `<button type="button" data-map-index="${index}">${this.words.map} ${index + 1}${seeds[index] == null ? '' : ` <small>${seeds[index]}</small>`}</button>`).join('');
      host.dataset.maps = signature;
      delete host.dataset.active;
    }
    const current = this.session.activeMapIndex ?? 0;
    if (host.dataset.active !== String(current)) {
      const previous = host.querySelector('[aria-current]');
      previous?.removeAttribute('aria-current');
      const tab = host.querySelector(`[data-map-index="${current}"]`);
      if (tab) {
        tab.setAttribute('aria-current', 'true');
        const start = tab.offsetLeft;
        const pad = 12;
        let scrollTarget = null;
        if (start < host.scrollLeft + pad) scrollTarget = Math.max(0, start - pad);
        else if (start + tab.offsetWidth > host.scrollLeft + host.clientWidth - pad) {
          scrollTarget = Math.max(0, start + tab.offsetWidth - host.clientWidth + pad);
        }
        if (scrollTarget !== null) {
          if (this._mapScrollRaf) { cancelAnimationFrame(this._mapScrollRaf); this._mapScrollRaf = 0; }
          if (typeof host.scrollTo === 'function') host.scrollTo({ left: scrollTarget, behavior: 'smooth' });
          else host.scrollLeft = scrollTarget;
        }
      }
      host.dataset.active = String(current);
    }
    const active = maps[this.session.activeMapIndex ?? 0];
    const zh = this.language === 'zh';
    const seedField = this.$('tas-seed');
    const fieldKey = `${current}/${seeds[current] ?? ''}`;
    if (seedField.dataset && seedField.dataset.mapSeed !== fieldKey) {
      seedField.dataset.mapSeed = fieldKey;
      seedField.value = seeds[current] ?? '';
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
    const unusedNotice = unused ? (zh ? ` · ${unused} 帧结算后输入已保留` : ` · ${unused} unused inputs kept`) : '';
    this.$('tas-map-info').textContent = `${clampNotice}${trimNotice}${unusedNotice}`.replace(/^ · /, '');
  }

  roundMarkers() {
    const marks = this.session?.markers;
    if (!marks) return [];
    const zh = this.language === 'zh';
    const items = [];
    if (marks.deaths[0] != null && marks.deaths[0] === marks.deaths[1]) {
      items.push({ frame: marks.deaths[0], label: zh ? '双方阵亡' : 'Double KO', kind: 'double' });
    } else {
      if (marks.deaths[0] != null) items.push({ frame: marks.deaths[0], label: zh ? '红方阵亡' : 'Red KO', kind: 'red' });
      if (marks.deaths[1] != null) items.push({ frame: marks.deaths[1], label: zh ? '黑方阵亡' : 'Black KO', kind: 'black' });
    }
    if (marks.settlement != null) items.push({ frame: marks.settlement, label: zh ? '结算' : 'Settled', kind: 'settlement' });
    if (marks.end != null) items.push({ frame: marks.end, label: zh ? '本局结束' : 'Round end', kind: 'end' });
    return items.sort((a, b) => a.frame - b.frame);
  }

  refreshRoundInfo(playback = false) {
    const ammo = this.$('tas-ammo');
    if (!ammo) return;
    const [red, black] = this.session?.ammo ?? [];
    const ammoKey = `${this.language}/${red}/${black}`;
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
      ammo.innerHTML = red == null ? '' : `<span class="tas-ammo-label">${label}</span>${renderSide(red, true)}<span class="tas-ammo-sep" aria-hidden="true"></span>${renderSide(black, false)}`;
    }
    const host = this.$('tas-milestones');
    const rawMarks = this.session?.markers;
    const key = rawMarks
      ? `${this.language}/${rawMarks.deaths?.[0] ?? ''}/${rawMarks.deaths?.[1] ?? ''}/${rawMarks.settlement ?? ''}/${rawMarks.end ?? ''}`
      : `${this.language}/none`;
    if (host.dataset.marks !== key) {
      const marks = this.roundMarkers();
      host.dataset.marks = key;
      host.innerHTML = marks.map(({ frame, label, kind }) => `<button type="button" class="tas-mark-${kind}" data-mark-frame="${frame}" data-tip-head="${label} · ${this.words.frame} ${frame}" data-tip-body="${this.language === 'zh' ? '点击立即定位到该事件帧' : 'Click to jump to this event frame'}">${label} <b>${frame}</b></button>`).join('');
    }
    if (!playback) for (const button of host.children) button.disabled = this.busy;
    this.refreshReviewBar(playback);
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
      const timeline = project.globalTimeline();
      const boundaries = timeline.segments.slice(1).map(segment => segment.start);
      layout = this.globalLayout = {
        map, count: project.maps.length, localLength, prefixLength: timeline.length - localLength,
        frameOffset: timeline.frame - project.frame, provisional: timeline.provisional,
        boundaries, stamp: boundaries.join(','),
      };
    }
    const length = layout.prefixLength + localLength, frame = layout.frameOffset + project.frame;
    if (range.max !== String(length)) range.max = length;
    const pending = this.globalSeekTarget != null;
    if (!this.globalPreview) range.value = pending ? this.globalSeekTarget : frame;
    const note = pending ? this.globalSeekLabel() : layout.provisional ? (this.language === 'zh' ? '待重算' : 'estimated') : '';
    this.showGlobalPosition(range.value, length, note);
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
    this.refreshGlobalCache();
  }

  refreshGlobalCache() {
    const range = this.$('tas-global-range');
    const track = this.$('tas-global-track');
    const length = Number(range.max);
    const cached = Math.min(length, this.session?.cachedFrame ?? 0);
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
    const red = shell?.querySelector('[data-fold-seat="0"]')?.getBoundingClientRect();
    const black = shell?.querySelector('[data-fold-seat="1"]')?.getBoundingClientRect();
    if (!bar || !red?.width || !black?.width) return;
    const bounds = shell.getBoundingClientRect();
    const zoom = shell.currentCSSZoom || 1;
    const half = bar.offsetWidth / 2;
    const midpoint = ((red.left + red.right + black.left + black.right) / 4 - bounds.left) / zoom;
    const left = Math.max(half + 56, Math.min(bounds.width / zoom - half - 46, midpoint));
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
    heading.firstElementChild.setAttribute('aria-expanded', String(!collapsed));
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
    }
  }

  createTimelineActions(doc, row, frame, seat, before = null) {
    const name = seat === 0 ? this.words.red : this.words.black;
    return ACTIONS.map(action => {
      const cell = doc.createElement('td');
      cell.className = seat === 0 ? 'tas-red' : '';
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
    const region = columns => {
      const at = columns.slice(0, first).reduce((sum, width) => sum + width, 0);
      const size = columns.slice(first, last).reduce((sum, width) => sum + width, 0);
      const hide = Math.max(0, full - size);
      return {
        transform: `translateX(${seat === 0 ? at : at - hide}px)`,
        clipPath: seat === 0 ? `inset(0 ${hide}px 0 0)` : `inset(0 0 0 ${hide}px)`,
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
    label.dataset.tipBody = this.language === 'zh' ? '点击跳转 · < 上一帧 · > 下一帧' : 'Click to jump · < Previous frame · > Next frame';
    cell.append(label);
    node.append(cell);
    const seats = [0, 1].map(seat => {
      const collapsed = !!this.collapsedSeats[seat];
      const cell = doc.createElement('td');
      cell.dataset.sourceCell = String(seat);
      cell.className = `tas-input-source${seat === 0 ? ' tas-red' : ''}${collapsed ? ' tas-seat-collapsed' : ''}`;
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
      return { cell, source, keys, badge, eventTag, buttons };
    });
    const events = doc.createElement('td');
    events.className = 'tas-row-events';
    node.append(events);
    return { node, label, seats, events };
  }

  updateTimelineRow(row, frame, pending, markers, playable, { animate = false } = {}) {
    const current = frame === this.session.frame;
    const locked = frame >= (this.session.markers?.settlement ?? Infinity) || frame > playable;
    const zh = this.language === 'zh';
    if (row.current !== current || row.pending !== pending || row.locked !== locked) {
      row.node.className = [current ? 'current' : '', pending ? 'tas-pending-row' : '', locked ? 'tas-closed-row' : ''].join(' ').trim();
      row.label.textContent = `${frame}${pending ? ` ${this.words.pending}` : ''}`;
      row.current = current;
      row.pending = pending;
      row.locked = locked;
    }
    const labelDisabled = this.busy || frame > playable;
    if (row.label.disabled !== labelDisabled) row.label.disabled = labelDisabled;
    const markList = Array.isArray(markers) ? markers : [];
    const annotation = markList.map(m => (typeof m === 'string' ? m : m.label)).join(' · ');
    const eventKey = markList.map(m => (typeof m === 'string' ? m : `${m.kind}:${m.label}`)).join('|');
    const hasRedDeath = markList.some(m => typeof m === 'object' && m.kind === 'red');
    const hasBlackDeath = markList.some(m => typeof m === 'object' && m.kind === 'black');
    const hasDoubleDeath = markList.some(m => typeof m === 'object' && m.kind === 'double');
    const hasDeath = hasRedDeath || hasBlackDeath || hasDoubleDeath;
    const hasSettlement = markList.some(m => typeof m === 'object' && m.kind === 'settlement');
    const hasEnd = markList.some(m => typeof m === 'object' && m.kind === 'end');
    if (row.eventKey !== eventKey) {
      row.eventKey = eventKey;
      row.events.removeAttribute?.('title');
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
        const hit = hasDoubleDeath || (s === 0 && hasRedDeath) || (s === 1 && hasBlackDeath);
        tag.hidden = !hit;
        if (hit) {
          tag.className = `tas-inline-event tas-inline-event-${hasDoubleDeath ? 'double' : (s === 0 ? 'red' : 'black')}`;
          tag.textContent = hasDoubleDeath ? (zh ? '同归' : '2×KO') : (zh ? '阵亡' : 'KO');
          tag.dataset.tipHead = hasDoubleDeath
            ? (zh ? '双方同时阵亡（同归于尽）' : 'Both destroyed simultaneously')
            : (s === 0 ? (zh ? '红方本帧阵亡' : 'Red destroyed on this frame') : (zh ? '黑方本帧阵亡' : 'Black destroyed on this frame'));
          tag.dataset.tipBody = '';
        }
      }
    }
    row.node.classList.toggle('tas-event-row-death', hasDeath);
    row.node.classList.toggle('tas-event-row-death-red', hasRedDeath);
    row.node.classList.toggle('tas-event-row-death-black', hasBlackDeath);
    row.node.classList.toggle('tas-event-row-death-double', hasDoubleDeath);
    row.node.classList.toggle('tas-event-row-settlement', !hasDeath && hasSettlement);
    row.node.classList.toggle('tas-event-row-end', !hasDeath && !hasSettlement && hasEnd);
    const input = this.frameInput(frame);
    const controllers = this.currentControllers(frame);
    const preview = current && this.hooks.paused() && !this.busy && !this._stepKeyRepeating;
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
      const scoreTag = score ? `${score.score}/${score.grade}/${score.bestCapped ? 'c' : ''}/${score.winDelta != null ? Math.round(score.winDelta * 100) : ''}` : '';
      const assistKey = this.assistKey(intent, `${collapsed ? 'c' : 'e'}/${actionable ? '1' : '0'}/${scoreTag}`);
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
        const wasGhost = button.classList?.contains?.('tas-assist-ghost');
        button.removeAttribute?.('title');
        if (ghost && intentTip) {
          button.dataset.tipHead = intentTip.head;
          button.dataset.tipBody = intentTip.body;
        } else {
          delete button.dataset.tipHead;
          delete button.dataset.tipBody;
        }
        button.setAttribute('aria-pressed', String(pressed));
        button.classList.toggle('tas-assist-ghost', ghost);
        if (button.dataset) button.dataset.rollout = ghost && intent?.rollout ? '1' : '';
        button.textContent = pressed || ghost ? glyph : '·';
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
    // Rows the engine has not simulated yet: neither seat has a known action.
    // Marking them keeps "not computed" visually distinct from "computed, no
    // key pressed" (which renders as a dot).
    const unknown = !locked && row.seats.every((seat, i) => seat.mask === null && controllers[i] !== 'manual');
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
    const screen = timelineWindow(Math.max(session.length, playable), top, viewport, TIMELINE_ROW_HEIGHT, 0);
    if (this.seeking && (view?.map !== map || (view.start <= screen.start && view.end >= screen.end))) return;
    const overscan = Math.min(30, 10 + Math.ceil(Math.abs(top - (view?.scrollTop ?? top)) / TIMELINE_ROW_HEIGHT));
    const { start, end, total } = timelineWindow(Math.max(session.length, playable), top, viewport, TIMELINE_ROW_HEIGHT, overscan);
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
      view = { body, language: this.language, rows: new Map(), top: spacer(), bottom: spacer() };
      body.replaceChildren(view.top, view.bottom);
      this.timelineView = view;
    }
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
      }
    }
    view.start = start;
    view.end = end;
    view.total = total;
    view.scrollTop = top;
    const actionEnd = Math.min(end, map.actions?.length ?? 0);
    const canAppend = !map.completed && session.markers?.settlement == null && session.activeMapIndex === session.maps.length - 1;
    const labels = new Map();
    const marks = this.roundMarkers();
    for (const mark of marks) {
      if (!labels.has(mark.frame)) labels.set(mark.frame, []);
      labels.get(mark.frame).push(mark);
    }
    const markKey = marks.map(mark => `${mark.kind}:${mark.frame}`).join(',');
    const unchangedMap = playback && view.map === map && view.markKey === markKey && view.canAppend === canAppend;
    const oldFrame = view.frame;
    const cursor = session.frame;
    const visualCursor = this.centerFollow === true && Number.isFinite(this._visualFrame)
      ? Math.max(0, Math.min(total - 1, Math.round(this._visualFrame)))
      : cursor;
    if (this.centerFollow !== true) this._positionPlayhead(cursor * TIMELINE_ROW_HEIGHT - (scrollTop ?? wrap.scrollTop));
    const oldVisual = view.visualFrame;
    let next = view.bottom;
    for (let frame = end - 1; frame >= start; frame--) {
      let row = view.rows.get(frame);
      const newRow = !row;
      if (!row) {
        row = this.createTimelineRow(body.ownerDocument, frame);
        // The anchor can go stale when the timeline body was rebuilt between
        // two refreshes; fall back to the bottom spacer before giving up.
        const anchor = next?.parentNode === body ? next
          : (view.bottom?.parentNode === body ? view.bottom : null);
        body.insertBefore(row.node, anchor);
        view.rows.set(frame, row);
      }
      // A catch-up slice can generate actions for several frames before paint.
      if (newRow || !unchangedMap || frame === oldFrame || frame === cursor ||
          (this.recording && frame > oldFrame && frame < cursor) ||
          (frame >= view.actionEnd && frame < actionEnd))
        this.updateTimelineRow(row, frame, canAppend && frame === session.length, labels.get(frame), playable, {
          animate: !newRow && !playback && !!this.hooks.paused?.(),
        });
      if (newRow || frame === oldVisual || frame === visualCursor || frame === oldFrame || frame === cursor) {
        row.node.classList.toggle('tas-playhead-row', this.centerFollow === true && frame === visualCursor);
      }
      next = row.node;
    }
    view.map = map;
    view.markKey = markKey;
    view.canAppend = canAppend;
    view.frame = cursor;
    view.visualFrame = visualCursor;
    view.actionEnd = actionEnd;
  }

  refreshGeneratedRows() {
    const view = this.timelineView;
    const length = this.session?.maps[this.session.activeMapIndex]?.actions?.length ?? 0;
    if (view && length > view.start && Math.min(view.end, length) !== view.actionEnd) this.refreshRows();
  }
}
