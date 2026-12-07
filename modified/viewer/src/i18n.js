/**
 * UI copy, English and Chinese.
 *
 * Ported near-verbatim from killfield/src/i18n.js. Everything here is display
 * text for index.html; none of it touches the wasm engine. Names that are
 * proper nouns (killfield, Laika, Hybrid) are left as-is in both languages,
 * matching how the Chinese docs already write them.
 */

export const STRINGS = {
  en: {
    htmlLang: "en",
    nameYou: "You",
    round: (n) => `round ${n}`,
    roundOver: (n) => `round ${n} · round over`,
    modeWatch: "Watch",
    modePlay: "Play",
    reroll: "New maze (R)",
    resetScore: "Reset score (C)",
    instantTurnOn: "Instant turn: on",
    instantTurnOff: "Instant turn: off",
    instantTurnAria: "Toggle instant joystick heading for the human player",
    pauseEnter: "Pause (G)",
    pauseExit: "Resume (G)",
    soundMute: "Mute sound",
    soundUnmute: "Unmute sound",
    paused: "paused",
    playReadyHint: "press move/fire to start",
    streakLine: (cur, best) => `win streak ${cur} · best ${best}`,
    watchLeftLabel: "Red",
    watchRightLabel: "Black",
    opponentLabel: "Opponent",
    forwardAlignmentLabel: "Wheel forward region",
    forwardAlignmentValue: (forward, reverse) => {
      const f = Number((Math.round(forward * 10) / 10).toFixed(1));
      const r = Number((Math.round(reverse * 10) / 10).toFixed(1));
      return r === 0 ? `${f}° / 360° · no reverse` : `${f}° / 360° · reverse ${r}°`;
    },
    reactionDelayLabel: "Opponent delay",
    reactionDelayOptions: ["0 frames", "1 frame", "2 frames", "3 frames"],
    openingDelayLabel: "Opening pause",
    openingDelayValue: (seconds) => `${seconds.toFixed(1)} s`,
    openingDelayCountdown: (seconds) => `Opponent starts in ${seconds.toFixed(1)}s`,
    fullscreenEnter: "Fullscreen (F)",
    fullscreenExit: "Exit fullscreen (F)",
    orientationTitle: "Rotate your phone",
    orientationBody: "Turn off portrait lock, then rotate to landscape.",
    touchControls: {
      joystick: "Joystick",
      dpad: "Forward / turn",
      joystickAria: "128-direction movement joystick with configurable forward and reverse sectors",
      dpadAria: "Forward, reverse, turn left and turn right controls",
      fire: "FIRE",
      hide: "Hide touch controls",
      show: "Show touch controls",
      hideShort: "Hide",
      showShort: "Show",
    },
    langToggleLabel: "中文",
    langToggleAria: "Switch to Chinese",
    record: "Record",
    recordHint: "Start recording a fresh match from its first frame",
    recording: "Stop",
    recordingHint: "Stop and save this recording",
    recordPaused: "Paused",
    recordPausedHint: "Recording is paused with the game; click to stop and save",
    autoRecord: "Auto-record",
    autoRecordHint: "Record every new Watch/Play match automatically",
    recordSaving: "Saving…",
    recordSavedAuto: "Saved automatically",
    framesUnit: "frames",
    recordOpen: "Open in TAS",
    recordDelete: "Delete file",
    recordSaveFailed: (message) => `Save failed: ${message}`,
    recordDeleteFailed: (message) => `Delete failed: ${message}`,
    helpButton: "Shortcuts",
    helpTitle: "Keyboard shortcuts",
    helpClose: "Close shortcuts",
    modelLibrary: "Models",
    modelLibraryAria: "Open the AI model library",
    modelTitle: "AI model library",
    modelHint: "Drop a standalone KillfieldBot HTML (.html, 300MB+ models like T1.0 stream safely to local disk), KFR2 weights (.bin), or Hybrid manifest (.json) + weights (.bin). Raw PyTorch .pt checkpoints need KFR2/HTML packaging first.",
    modelNameLabel: "Display name (optional)",
    modelNamePlaceholder: "Leave empty to auto-detect name",
    modelPick: "Choose HTML / BIN / JSON+BIN",
    modelDropPrompt: "Drop .html bot, KFR2 .bin, or .json + .bin weights here",
    modelImport: "Import",
    modelImporting: "Importing…",
    modelImported: (name) => `Imported ${name}`,
    modelImportFailed: (message) => `Import failed: ${message}`,
    modelDelete: "Delete",
    modelDeleteConfirm: (name) => `Delete imported model “${name}”?`,
    modelEmpty: "No imported models yet.",
    modelImportedTitle: "Imported",
    modelBuiltinTitle: "Built in",
    modelSize: (mb) => `${mb.toFixed(1)} MB`,
    modelTasUnsupported: "V7.1 runs on its own engine and cannot be used in TAS yet.",
    helpGroups: [
      ["Match", [
        [[["W A S D"], ["↑ ↓ ← →"]], "Drive and turn (auto-starts when paused)"],
        [[["Space"]], "Fire"],
        [[["R"]], "New maze"],
        [[["C"]], "Reset score"],
        [[["G"]], "Pause / resume"],
        [[["J"]], "Start / stop recording"],
      ]],
      ["General", [
        [[["F"]], "Fullscreen / exit fullscreen"],
        [[["Click the arena"]], "Take keyboard control"],
      ]],
    ],
    bootEngine: "Loading engine…",
    bootModels: "Loading policies…",
    bootVerify: "Verifying assets…",
    bootFailTitle: "Could not start",
    bootRetry: "Reload",
  },

  zh: {
    htmlLang: "zh-Hans",
    nameYou: "你",
    round: (n) => `第 ${n} 回合`,
    roundOver: (n) => `第 ${n} 回合 · 已结束`,
    modeWatch: "观看",
    modePlay: "对战",
    reroll: "换一张迷宫 (R)",
    resetScore: "清零比分 (C)",
    instantTurnOn: "瞬间转向：开",
    instantTurnOff: "瞬间转向：关",
    instantTurnAria: "切换人类玩家轮盘瞬间转向",
    pauseEnter: "暂停 (G)",
    pauseExit: "继续 (G)",
    soundMute: "关闭音效",
    soundUnmute: "打开音效",
    paused: "已暂停",
    playReadyHint: "按操作键立即开战",
    streakLine: (cur, best) => `连胜 ${cur} · 最佳 ${best}`,
    watchLeftLabel: "红方",
    watchRightLabel: "黑方",
    opponentLabel: "对手",
    forwardAlignmentLabel: "轮盘区域规划",
    forwardAlignmentValue: (forward, reverse) => {
      const f = Number((Math.round(forward * 10) / 10).toFixed(1));
      const r = Number((Math.round(reverse * 10) / 10).toFixed(1));
      return r === 0 ? `${f}° / 360° · 不后退` : `${f}° / 360° · 后退区 ${r}°`;
    },
    reactionDelayLabel: "对手延迟",
    reactionDelayOptions: ["0 帧", "1 帧", "2 帧", "3 帧"],
    openingDelayLabel: "开局停顿",
    openingDelayValue: (seconds) => `${seconds.toFixed(1)} 秒`,
    openingDelayCountdown: (seconds) => `对手将在 ${seconds.toFixed(1)} 秒后行动`,
    fullscreenEnter: "全屏 (F)",
    fullscreenExit: "退出全屏 (F)",
    orientationTitle: "请将手机横过来",
    orientationBody: "先关闭系统竖屏锁定，再把手机旋转到横屏。",
    touchControls: {
      joystick: "手柄",
      dpad: "前后左右",
      joystickAria: "一百二十八方向移动轮盘：可调前向与后退对齐范围",
      dpadAria: "前进、后退、左转、右转控制",
      fire: "开火",
      hide: "隐藏触控控制器",
      show: "显示触控控制器",
      hideShort: "隐藏",
      showShort: "显示",
    },
    langToggleLabel: "EN",
    langToggleAria: "切换到英文",
    record: "录制",
    recordHint: "从第一帧开始录制一场新的对局",
    recording: "停止",
    recordingHint: "停止并保存本次录制",
    recordPaused: "已暂停",
    recordPausedHint: "录制已随游戏暂停；点此停止并保存",
    autoRecord: "自动录制",
    autoRecordHint: "每次观看或对战新开一局时自动录制",
    recordSaving: "正在保存…",
    recordSavedAuto: "已自动保存",
    framesUnit: "帧",
    recordOpen: "在 TAS 中打开",
    recordDelete: "删除该文件",
    recordSaveFailed: (message) => `保存失败：${message}`,
    recordDeleteFailed: (message) => `删除失败：${message}`,
    helpButton: "快捷键",
    helpTitle: "快捷键",
    helpClose: "关闭快捷键",
    modelLibrary: "模型库",
    modelLibraryAria: "打开 AI 模型库",
    modelTitle: "AI 模型库",
    modelHint: "支持拖入单文件 KillfieldBot AI（.html，300MB+ 大模型如 T1.0 自动流式写入本地磁盘不爆内存）、KFR2 权重（.bin）或 Hybrid 的 .json + .bin。原始 PyTorch .pt 训练检查点需先导出为 HTML 或 KFR2 格式。",
    modelNameLabel: "显示名称（可选）",
    modelNamePlaceholder: "留空则自动识别名称",
    modelPick: "选择 HTML / BIN / JSON+BIN",
    modelDropPrompt: "拖入单文件 AI (.html)、KFR2 (.bin) 或 manifest (.json) + 权重 (.bin)",
    modelImport: "导入",
    modelImporting: "正在导入…",
    modelImported: (name) => `已导入 ${name}`,
    modelImportFailed: (message) => `导入失败：${message}`,
    modelDelete: "删除",
    modelDeleteConfirm: (name) => `删除已导入的模型「${name}」？`,
    modelEmpty: "还没有导入的模型。",
    modelImportedTitle: "已导入",
    modelBuiltinTitle: "内置",
    modelSize: (mb) => `${mb.toFixed(1)} MB`,
    modelTasUnsupported: "V7.1 依赖独立引擎，暂不能在 TAS 中使用。",
    helpGroups: [
      ["对局", [
        [[["W A S D"], ["↑ ↓ ← →"]], "前进、后退与转向（暂停时按下自动开战）"],
        [[["空格"]], "开火"],
        [[["R"]], "换一张迷宫"],
        [[["C"]], "清零比分"],
        [[["G"]], "暂停 / 继续"],
        [[["J"]], "开始 / 停止录制"],
      ]],
      ["通用", [
        [[["F"]], "全屏 / 退出全屏"],
        [[["点击画面"]], "接管键盘控制"],
      ]],
    ],
    bootEngine: "正在加载引擎…",
    bootModels: "正在加载模型…",
    bootVerify: "正在校验资源…",
    bootFailTitle: "启动失败",
    bootRetry: "重新加载",
  },
};

const STORAGE_KEY = "killfield-lang";

export function loadLang() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "en" || saved === "zh") return saved;
  } catch {
    // localStorage can throw in locked-down contexts; default below.
  }
  // No saved preference: follow the browser instead of forcing English on
  // everyone who opens the viewer directly.
  const preferred = typeof navigator !== "undefined" ? navigator.language ?? "" : "";
  return preferred.toLowerCase().startsWith("zh") ? "zh" : "en";
}

export function saveLang(lang) {
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    // Non-fatal: language just won't persist across reloads.
  }
}
