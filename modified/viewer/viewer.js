/**
 * Browser front end for the Rust/WASM engine.
 *
 * Ported from killfield/src/main.js + render.js. There is no game logic here:
 * the wasm module is the same crate the trainer links, so what you watch is
 * byte-for-byte what training sees. This file pushes input into wasm, reads
 * the flat f32 render buffer straight out of wasm memory, draws it, and wires
 * the surrounding page (mode switches, sound, fullscreen, i18n).
 *
 * The fixed-timestep loop, i18n strings, audio and input handling are ported
 * close to verbatim from killfield; only the points where killfield talked to
 * a JS `Game`/tank object now cross the wasm FFI instead (see the doc
 * comments on src/input.js and the tuning-push helper below).
 *
 * Modes:
 *   - Watch: either seat is Laika, Hybrid, or Killfield (the MPC planner),
 *     picked independently per seat. Laika and Killfield are driven inside
 *     `kf_step` with no per-frame JS involvement; a Hybrid seat is driven
 *     from here — see `driveHybridSeats()` — by running the exported policy
 *     (src/hybrid.js) against the observation `kf_hybrid_observation` builds,
 *     then handing the chosen action back with `kf_set_hybrid_action`.
 *   - Play: you against Killfield, fixed. The four controls here are the only
 *     tuning surface this page exposes; Killfield's own search parameters and
 *     ray count (512, always) are not user-facing.
 */

import * as C from "./src/constants.js?v=t10-ux7-20261130";
import { STRINGS, loadLang, saveLang } from "./src/i18n.js?v=tas-release-20261205h";
import { Keyboard, TouchControls } from "./src/input.js?v=t10-ux7-20261130";
import { SoundEffects, SOUND_EVENTS, SOUND_EVENT_MASK, VIDEO_AUDIO_RATE, loadVideoSoundEffects, mixVideoAudio } from "./src/audio.js?v=tas-av-20261124";
import { Rng } from "./src/rng.js";
import { interpolatePredictedPose, simulationBudget, runSimulationBudget } from "./src/low-latency.js?v=tas-release-20261205";
import { HybridPolicy } from "./src/hybrid.js?v=t05-perf-20261128";
import {
  AI_CONTROLLERS, CONTROLLER_NAMES, DEFAULT_AUTO_LOAD_MODELS, UPSTREAM_BUILTIN_IDS,
  controllerSpec, isPolicyController, isStatefulController, isObserverController,
  hasEvalHeadController, isV7Controller, loadCorePolicies, ensurePolicyLoaded,
  unloadPolicy, loadImportedPolicies, loadV7Runtime, unloadV7Runtime,
  observerAssetUrls, normalizeControllerId, registerAiController, unregisterAiController,
  policyFingerprints, policyForController, populateAiPicker,
} from "./src/controllers.js?v=tas-release-20261208a";
import { attachV7 } from "./src/v7.js?v=tas-release-20261208a";
import { r21ActionToMask, r21MaskToAction } from "./src/r21.js?v=tas-release-20261208a";
import { listImportedModels, saveImportedModel, deleteImportedModel, importModelFiles } from "./src/portable-ai.js?v=tas-perf-resume-20261202";
import { StatefulControllers } from "./src/stateful-controllers.js?v=tas-release-20261208a";
import { FableControllers } from "./src/fable.js?v=fable-20261118";
import { TasProject, RANKED_REPLAY_PROJECT_VERSION, mapSeed } from "./src/tas-project.js?v=tas-release-20261208a";
import { TAS_FORMAT, TAS_FPS, TAS_MAX_FRAMES, TAS_OVERRIDE_BIT, throwIfSeekCancelled } from "./src/tas.js?v=tas-release-20261208a";
import { DraftRepository } from "./src/tas-drafts.js?v=tas-release-20261205h";
import { ProjectLibrary } from "./src/tas-project-library.js?v=tas-release-20261205h";
import { IntentCache } from "./src/tas-intent-cache.js?v=tas-perf-resume-20261202";
import { TasUI } from "./src/tas-ui.js?v=tas-release-20261208a";
import { MatchRecorder } from "./src/tas-match-recorder.js?v=tas-release-20261208a";
import {
  RankedOpponent, appendRankedFrame, applyRankedHuman, makeRankedReplay, rankedAction,
  rankedExportAllowed, readRankedReplay, toTasReplayInput,
} from "./src/tas-ranked-replay.js?v=record-20261126";
import { createTasVideoEncoder } from "./src/tas-video.js?v=tas-av-20261124";
import { mountPickers, syncPickers, closePickers } from "./src/themed-picker.js?v=tas-release-20261205";
import {
  PALETTE_GROUPS, PALETTE_ITEMS, PALETTE_MODES, PALETTE_DEFAULTS,
  sanitizeColour, sanitizeAll, resolveColour, cssOverrides, canvasPalette, isCustomised,
} from "./src/theme-palette.js?v=tas-release-20261208a";

const STEP_MS = 1000 / C.FPS; // 40 ms
const MAX_CATCHUP_MS = 250;
const WATCH_OBSERVER_CATCHUP_SLICE_MS = 8;
const STREAK_STORAGE_KEY = "killfield-streak";
const INSTANT_TURN_STORAGE_KEY = "killfield-human-instant-turn-v2";
const OPENING_DELAY_STORAGE_KEY = "killfield-opening-delay-seconds";
const REACTION_DELAY_STORAGE_KEY = "killfield-reaction-delay-frames";
const WATCH_AI_STORAGE_KEY = "killfield-watch-ai-v1";
const PLAY_OPPONENT_STORAGE_KEY = "killfield-play-opponent-v1";
const WATCH_EVAL_ENABLED_KEY = "killfield-watch-eval-enabled-v1";
const WATCH_EVAL_MODEL_KEY = "killfield-watch-eval-model-v1";
const AUTO_LOAD_STORAGE_KEY = "killfield-autoload-models-v1";
const DEFAULT_OPENING_DELAY_SECONDS = 0.5;
const KILLFIELD_RAYS = 512;

// engine/src/duel_obs.rs: the Hybrid observation is schema 24, 1028 semantic
// floats then 10 bullet-mask floats. DODGE_OFFSET/DODGE_DIM are the 9-value
// per-movement survival block `dodge_scale` biases the actor with — see
// src/hybrid.js's `logits()`, which needs it as a separate argument because
// that bias bypasses the shared trunk entirely.
const HYBRID_OBS_DIM = 1028;
const HYBRID_BULLET_SLOTS = 10;
const HYBRID_DODGE_OFFSET = 1018;
const HYBRID_DODGE_DIM = 9;

// Render buffer layout, matching engine/src/wasm.rs's build_render() doc
// comment: 18 header slots, then 120 paint flags (unused here — killfield has
// no paint mechanic), then wall_count*4, tank_count*6, bullet_count*2.
const HEADER_SLOTS = 18;
const PAINT_SLOTS = 12 * 10;
const HEADER = HEADER_SLOTS + PAINT_SLOTS;

const THEME = {
  page: "#FFFFFF",
  ground: "#EFEDE8",
  wall: "#3F4550",
  bullet: "#101214",
  outline: "#08090B",
};
// Exactly two colours, by role rather than by tank index — a seat can be any
// controller in Watch mode, so "tank 0 is always killfield" no longer holds.
// Laika can only ever be selected on the "black" side (see index.html's
// controller-0, which has no Laika option), so this pairing is enforced by
// the option lists, not by a runtime rule that would need to override a
// seat's colour depending on who happens to be in it.
const ROLE_COLORS = {
  red: { base: "#9E101B", turret: "#D82432" },
  black: { base: "#17191C", turret: "#35383D" },
};

/** Which role (red/black) each tank plays this mode. Watch: seat 0 (Left) is
 *  always red, seat 1 (Right) always black. Play: the human is red (the
 *  original "player" colour), the selectable opponent is black — matching
 *  the original Killfield-is-black convention regardless of which of the
 *  three controllers is standing in for it. TAS: the pairing recorded with
 *  the project, so a match recorded in Play opens with the same colours it
 *  was played in. The engine keys spawn cells and random draws off the seat
 *  index, so only the presentation follows this mapping. */
function roleForSeat(seat) {
  if (mode === "tas") return tasSession?.roles?.[seat === 1 ? 1 : 0] ?? (seat === 0 ? "red" : "black");
  if (mode === "play") return seat === 1 ? "red" : "black";
  return seat === 0 ? "red" : "black";
}
const MODES = {
  watch: { humanTank: null },
  play: { humanTank: 1 },
  tas: { humanTank: null },
};

// ---------------------------------------------------------------- DOM refs
const canvas = document.getElementById("screen");
const roundline = document.getElementById("roundline");
const streakline = document.getElementById("streakline");
const nameLabels = [0, 1].map((i) => document.getElementById(`name-${i}`));
const scoreLabels = [0, 1].map((i) => document.getElementById(`score-${i}`));
const swatches = [0, 1].map((i) => document.getElementById(`swatch-${i}`));
const rerollButton = document.getElementById("reroll");
const resetScoreButton = document.getElementById("reset-score");
const instantTurnButton = document.getElementById("instant-turn");
const forwardAlignmentInput = document.getElementById("forward-alignment");
const forwardAlignmentLabel = document.getElementById("forward-alignment-label");
const forwardAlignmentValue = document.getElementById("forward-alignment-value");
const watchConfig = document.getElementById("watch-config");
const playConfig = document.getElementById("play-config");
const watchLeftLabel = document.getElementById("watch-left-label");
const watchRightLabel = document.getElementById("watch-right-label");
const controllerSelects = [0, 1].map((i) => document.getElementById(`controller-${i}`));
const playOpponentSelect = document.getElementById("play-opponent");
const playOpponentLabel = document.getElementById("play-opponent-label");
const reactionDelaySelect = document.getElementById("reaction-delay");
const reactionDelayLabel = document.getElementById("reaction-delay-label");
const reactionDelayField = document.getElementById("reaction-delay-field");
const openingDelayInput = document.getElementById("opening-delay");
const openingDelayLabel = document.getElementById("opening-delay-label");
const openingDelayValue = document.getElementById("opening-delay-value");
const openingDelayField = document.getElementById("opening-delay-field");
const watchButton = document.getElementById("mode-watch");
const playButton = document.getElementById("mode-play");
const tasButton = document.getElementById("mode-tas");
const stage = document.getElementById("stage");
const pauseButton = document.getElementById("pause");
const soundButton = document.getElementById("sound");
const fullscreenButton = document.getElementById("fullscreen");
const langToggle = document.getElementById("lang-toggle");
const recordButton = document.getElementById("match-record");
const autoRecordField = document.getElementById("auto-record-field");
const autoRecordInput = document.getElementById("auto-record");
const autoRecordLabel = document.getElementById("auto-record-label");
const recordLabel = document.getElementById("record-label");
const recordNotice = document.getElementById("record-notice");
const recordNoticeText = document.getElementById("record-notice-text");
const recordNoticeOpen = document.getElementById("record-notice-open");
const recordNoticeDelete = document.getElementById("record-notice-delete");
const touchControlsRoot = document.getElementById("touch-controls");
const touchVisibilityButton = document.getElementById("touch-visibility");
const orientationHint = document.getElementById("orientation-hint");
const orientationTitle = document.getElementById("orientation-title");
const orientationBody = document.getElementById("orientation-body");
const helpToggle = document.getElementById("help-toggle");const helpDialog = document.getElementById("help-dialog");
const modelLibraryButton = document.getElementById("model-library");
const modelLoadPill = document.getElementById("model-load-pill");
const modelLoadPillFill = document.getElementById("model-load-pill-fill");
const modelLoadPillText = document.getElementById("model-load-pill-text");
const helpRows = document.getElementById("help-rows");
/* ---------------------------------------------------------------------------
   Theme: 浅色 / 页面深色 / 全屏深色.

   "页面深色" keeps the arena on its light rendering on purpose — a dark maze
   changes how the arena reads while driving, which is exactly the one place it
   must not. "全屏深色" darkens everything, so the dark tank has to be lightened
   to stay legible on it; that is a colour change only, never a glow or an
   outline, so it still reads as the black side.
   --------------------------------------------------------------------------- */
const THEME_STORAGE_KEY = "killfield-theme-v1";
const PALETTE_STORAGE_KEY = "killfield-palette-v1";
const THEME_MODES = ["light", "page-dark", "full-dark"];

function loadThemeMode() {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (THEME_MODES.includes(stored)) return stored;
  } catch { /* private mode */ }
  return "light";
}

function loadPaletteCustom() {
  try {
    return sanitizeAll(JSON.parse(localStorage.getItem(PALETTE_STORAGE_KEY) ?? "{}"));
  } catch { return {}; }
}

let themeMode = loadThemeMode();
let paletteCustom = loadPaletteCustom();
/** Effective on-screen tank colours for the current mode. */
let tankPalette = { red: {}, black: {} };

/** Repaint the canvas with the effective palette of the current mode. */
function applyThemePalette() {
  const { theme, tanks } = canvasPalette(themeMode, paletteCustom);
  if (theme.page) THEME.page = theme.page;
  if (theme.ground) THEME.ground = theme.ground;
  if (theme.wall) THEME.wall = theme.wall;
  if (theme.bullet) THEME.bullet = theme.bullet;
  if (theme.outline) THEME.outline = theme.outline;
  tankPalette = tanks;
  // The arena is painted from these constants, so a theme change has to ask for
  // a repaint. The hook is installed by the paint loop to avoid touching a
  // `let` that does not exist yet during boot.
  themeRepaintHook?.();
}

/** Write the palette's interface colours as inline custom properties. Only the
 *  entries a user changed are written, so the stylesheet keeps its own alpha
 *  borders everywhere else. */
function applyPaletteVars() {
  const root = document.documentElement;
  if (!root?.style) return;
  // Clear every managed property first, including the previous mode's.
  for (const item of PALETTE_ITEMS) {
    if (item.css) root.style.removeProperty(item.css);
  }
  for (const [name, value] of Object.entries(cssOverrides(themeMode, paletteCustom))) {
    root.style.setProperty(name, value);
  }
}

/** Theme-aware tank colour for on-screen drawing. Video export keeps the
 *  canonical ROLE_COLORS so an exported replay looks the same for everyone. */
function themedRoleColor(role) {
  const colours = tankPalette?.[role];
  const fallback = ROLE_COLORS[role];
  if (!colours) return fallback;
  return {
    base: colours.base ?? fallback.base,
    turret: colours.turret ?? fallback.turret,
  };
}

function syncThemeButtons() {
  for (const button of document.querySelectorAll("[data-theme-mode]")) {
    button.setAttribute("aria-pressed", String(button.dataset.themeMode === themeMode));
  }
  const root = document.documentElement;
  if (root) root.dataset.theme = themeMode;
  syncPaletteDialog();
}

/** Switch theme with a whole-page cross-fade. */
function applyThemeMode(next, { animate = true } = {}) {
  const mode = THEME_MODES.includes(next) ? next : "light";
  const commit = () => {
    themeMode = mode;
    try { localStorage.setItem(THEME_STORAGE_KEY, mode); } catch { /* optional */ }
    syncThemeButtons();
    applyPaletteVars();
    applyThemePalette();
  };
  const root = document.documentElement;
  const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (!animate || reduced || typeof document.startViewTransition !== "function") {
    // Fall back to a plain colour transition rather than a hard cut.
    if (animate && !reduced && root) {
      root.dataset.themeFallback = "1";
      clearTimeout(themeFallbackTimer);
      themeFallbackTimer = setTimeout(() => { delete root.dataset.themeFallback; }, 400);
    }
    commit();
    return null;
  }
  const transition = document.startViewTransition(commit);
  transition.finished.catch(() => {});
  return transition;
}

/* ---------------------------------------------------------------------------
   Palette editor. Colours are grouped by what they actually affect so the list
   reads as "what am I changing", not as a dump of CSS variables.
   --------------------------------------------------------------------------- */
let paletteDialog = null;

function savePaletteCustom() {
  paletteCustom = sanitizeAll(paletteCustom);
  try {
    if (Object.keys(paletteCustom).length) localStorage.setItem(PALETTE_STORAGE_KEY, JSON.stringify(paletteCustom));
    else localStorage.removeItem(PALETTE_STORAGE_KEY);
  } catch { /* optional */ }
}

function setPaletteItem(itemId, colour) {
  const clean = sanitizeColour(colour);
  const mode = themeMode;
  const items = { ...(paletteCustom[mode] ?? {}) };
  if (!clean || clean === PALETTE_DEFAULTS[mode]?.[itemId]) delete items[itemId];
  else items[itemId] = clean;
  if (Object.keys(items).length) paletteCustom[mode] = items;
  else delete paletteCustom[mode];
  savePaletteCustom();
  applyPaletteVars();
  applyThemePalette();
  syncPaletteDialog();
}

function resetPaletteMode() {
  delete paletteCustom[themeMode];
  savePaletteCustom();
  applyPaletteVars();
  applyThemePalette();
  syncPaletteDialog();
}

function buildPaletteDialog() {
  if (paletteDialog) return paletteDialog;
  const dialog = document.createElement("dialog");
  dialog.className = "tas-dialog palette-dialog";
  dialog.innerHTML = `
    <div class="tas-help-heading">
      <h2 id="palette-title">配色</h2>
      <form method="dialog"><button type="submit" aria-label="关闭配色">×</button></form>
    </div>
    <p class="palette-note" id="palette-note"></p>
    <div class="palette-body" id="palette-body"></div>
    <div class="palette-footer">
      <button type="button" id="palette-reset-mode"></button>
      <button type="button" id="palette-done" class="tas-dialog-confirm"></button>
    </div>`;
  document.body.append(dialog);
  dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });
  dialog.querySelector("#palette-done").addEventListener("click", () => dialog.close());
  dialog.querySelector("#palette-reset-mode").addEventListener("click", () => resetPaletteMode());
  dialog.querySelector("#palette-body").addEventListener("input", (event) => {
    const input = event.target.closest?.("[data-palette-item]");
    if (!input) return;
    setPaletteItem(input.dataset.paletteItem, input.value);
  });
  dialog.querySelector("#palette-body").addEventListener("click", (event) => {
    const reset = event.target.closest?.("[data-palette-reset]");
    if (!reset) return;
    setPaletteItem(reset.dataset.paletteReset, PALETTE_DEFAULTS[themeMode]?.[reset.dataset.paletteReset]);
  });
  paletteDialog = dialog;
  return dialog;
}

/** Repaint the palette dialog from the current mode and overrides. */
function syncPaletteDialog() {
  if (!paletteDialog?.open) return;
  const dialog = paletteDialog;
  const zh = lang === "zh";
  const modeLabel = { light: zh ? "浅色" : "Light", "page-dark": zh ? "页面深色" : "Page dark", "full-dark": zh ? "全屏深色" : "Full dark" }[themeMode];
  dialog.querySelector("#palette-title").textContent = zh ? `配色 · ${modeLabel}` : `Palette · ${modeLabel}`;
  dialog.querySelector("#palette-note").textContent = zh
    ? "每个主题各存一套配色，这里编辑的是当前主题。界面色立即生效；竞技场与战车色会重绘画面。"
    : "Each theme keeps its own palette and you are editing the current one. Interface colours apply instantly; arena and tank colours repaint the game.";
  dialog.querySelector("#palette-reset-mode").textContent = zh ? `恢复${modeLabel}默认` : `Reset ${modeLabel}`;
  dialog.querySelector("#palette-done").textContent = zh ? "完成" : "Done";

  const body = dialog.querySelector("#palette-body");
  const rows = [];
  for (const group of PALETTE_GROUPS) {
    const items = PALETTE_ITEMS.filter(item => item.group === group.id);
    if (!items.length) continue;
    rows.push(`<section class="palette-group"><h3>${group.zh && zh ? group.zh : group.en}<em>${group.hint ?? ""}</em></h3><div class="palette-rows">`);
    for (const item of items) {
      const value = resolveColour(themeMode, item.id, paletteCustom) ?? "#000000";
      const custom = isCustomised(themeMode, item.id, paletteCustom);
      rows.push(`<label class="palette-row${custom ? " is-custom" : ""}">
        <input type="color" value="${value}" data-palette-item="${item.id}" aria-label="${item.zh && zh ? item.zh : item.en}">
        <span class="palette-name">${item.zh && zh ? item.zh : item.en}</span>
        <code class="palette-hex">${value.toUpperCase()}</code>
        <button type="button" class="palette-reset" data-palette-reset="${item.id}"${custom ? "" : " disabled"} aria-label="${zh ? "恢复默认" : "Reset"}">↺</button>
      </label>`);
    }
    rows.push("</div></section>");
  }
  body.innerHTML = rows.join("");
}

function openPaletteDialog() {
  const dialog = buildPaletteDialog();
  // Show it first: syncPaletteDialog only paints an open dialog, so filling it
  // before showModal() left the panel blank.
  if (!dialog.open) dialog.showModal();
  syncPaletteDialog();
}

let themeFallbackTimer = 0;
let themeRepaintHook = null;

const bootOverlay = document.getElementById("boot-overlay");
const bootText = document.getElementById("boot-text");
const bootFill = document.getElementById("boot-fill");
const stageLoader = document.getElementById("stage-loader");
const stageLoaderTitle = document.getElementById("stage-loader-title");
const stageLoaderDetail = document.getElementById("stage-loader-detail");
const stageLoaderBar = document.getElementById("stage-loader-bar");
const stageLoaderFill = document.getElementById("stage-loader-fill");
const stageLoaderHint = document.getElementById("stage-loader-hint");
const stageLoaderActions = document.getElementById("stage-loader-actions");
const stageLoaderProjects = document.getElementById("stage-loader-projects");
const stageLoaderCancel = document.getElementById("stage-loader-cancel");

let stageLoaderCancelHandler = null;
let stageLoaderProjectsHandler = null;
let stageLoaderShowRaf = 0;
let stageLoaderHideTimer = 0;
let tasLoadController = null;
let tasLoadOpenLibraryAfterAbort = false;

stageLoaderCancel?.addEventListener("click", () => { stageLoaderCancelHandler?.(); });
stageLoaderProjects?.addEventListener("click", () => { stageLoaderProjectsHandler?.(); });

function showStageLoader({ title = "", detail = "", hint = "", progress = null, cancelLabel = "", onCancel = null, projectsLabel = "", onProjects = null } = {}) {
  if (!stageLoader) return;
  if (stageLoaderHideTimer) {
    clearTimeout(stageLoaderHideTimer);
    stageLoaderHideTimer = 0;
  }
  const wasHidden = stageLoader.hidden;
  if (stageLoaderTitle) stageLoaderTitle.textContent = title;
  if (stageLoaderDetail) {
    stageLoaderDetail.textContent = detail;
    stageLoaderDetail.hidden = !detail;
  }
  if (stageLoaderHint) {
    stageLoaderHint.textContent = hint;
    stageLoaderHint.hidden = !hint;
  }
  if (stageLoaderBar && stageLoaderFill) {
    const determinate = typeof progress === "number" && Number.isFinite(progress);
    stageLoaderBar.classList.toggle("indeterminate", !determinate);
    stageLoaderFill.style.width = determinate ? `${Math.max(2, Math.min(100, Math.round(progress * 100)))}%` : "38%";
  }
  stageLoaderCancelHandler = onCancel;
  stageLoaderProjectsHandler = onProjects;
  if (stageLoaderCancel) {
    stageLoaderCancel.hidden = !onCancel;
    stageLoaderCancel.textContent = cancelLabel || (lang === "zh" ? "取消" : "Cancel");
  }
  if (stageLoaderProjects) {
    stageLoaderProjects.hidden = !onProjects;
    stageLoaderProjects.textContent = projectsLabel || (lang === "zh" ? "切换工程" : "Switch project");
  }
  if (stageLoaderActions) stageLoaderActions.hidden = !onCancel && !onProjects;
  if (wasHidden) {
    stageLoader.dataset.open = "0";
    stageLoader.hidden = false;
    if (stageLoaderShowRaf) cancelAnimationFrame(stageLoaderShowRaf);
    stageLoaderShowRaf = requestAnimationFrame(() => {
      stageLoaderShowRaf = 0;
      if (!stageLoader.hidden) stageLoader.dataset.open = "1";
    });
  } else if (!stageLoaderShowRaf) {
    stageLoader.dataset.open = "1";
  }
}

function hideStageLoader() {
  if (!stageLoader) return;
  stageLoaderCancelHandler = null;
  stageLoaderProjectsHandler = null;
  if (stageLoaderShowRaf) {
    // Hidden before the first frame ever painted: dismiss cleanly without flashing.
    cancelAnimationFrame(stageLoaderShowRaf);
    stageLoaderShowRaf = 0;
    stageLoader.dataset.open = "0";
    stageLoader.hidden = true;
    return;
  }
  if (stageLoader.hidden) return;
  stageLoader.dataset.open = "0";
  if (stageLoaderHideTimer) clearTimeout(stageLoaderHideTimer);
  stageLoaderHideTimer = setTimeout(() => {
    stageLoaderHideTimer = 0;
    if (stageLoader.dataset.open !== "1") stageLoader.hidden = true;
  }, 230);
}

function formatMb(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function formatModelProgress(info) {
  const zh = lang === "zh";
  const name = info?.name || info?.label || "AI";
  if (info?.stage === "compile") {
    return {
      detail: zh ? `正在初始化 ${name} 推理内核…` : `Initializing ${name} runtime…`,
      progress: 0.96,
    };
  }
  if (info?.total > 0) {
    const ratio = Math.min(0.94, info.loaded / info.total);
    const pct = Math.min(99, Math.round((info.loaded / info.total) * 100));
    return {
      detail: zh
        ? `正在下载 ${name} 权重 · ${formatMb(info.loaded)} / ${formatMb(info.total)} MB (${pct}%)`
        : `Downloading ${name} weights · ${formatMb(info.loaded)} / ${formatMb(info.total)} MB (${pct}%)`,
      progress: ratio,
    };
  }
  return {
    detail: zh ? `正在准备 ${name} 权重…` : `Loading ${name} weights…`,
    progress: null,
  };
}

const keyboard = new Keyboard();
const touchControls = new TouchControls(touchControlsRoot, touchVisibilityButton);
const sounds = new SoundEffects();
let keyboardFirePressed = false;
let touchFirePressed = false;
let immediateFirePressed = false;

let wasm = null;
/** TAS 专用引擎（带 kf_tas_* 导出）；原始 module 还要给 Fable 与视频导出复用。 */
let tasWasm = null;
let tasModule = null;
/** V7.1 需要独立运行时：动作由引擎内部搜索规划，不能塞进 TAS 引擎。按需懒加载。 */
let v7Runtime = null;
let v7RuntimePromise = null;
let v7RuntimeFailed = false;
/** 当前 handle 属于哪套引擎，释放时必须成对。 */
let handleEngine = null;
/** 本局里由 V7 引擎内部驱动的席位。 */
let v7Seats = [];
/** R2.1 等自带随机数的策略用本局种子做确定化。 */
let matchSeed = 0;
let policies = new Map();
/** 模型库里已保存的 Hybrid 家族权重。 */
let importedModels = [];
let scratchPtr = null;
let openingDelaySeconds = DEFAULT_OPENING_DELAY_SECONDS;
try {
  openingDelaySeconds = normaliseOpeningDelay(localStorage.getItem(OPENING_DELAY_STORAGE_KEY));
} catch {
  // Keep the default when browser storage is unavailable.
}
let reactionDelayFrames = 0;
try {
  reactionDelayFrames = normaliseReactionDelay(localStorage.getItem(REACTION_DELAY_STORAGE_KEY));
} catch {
  // Keep the default when browser storage is unavailable.
}

function normaliseOpeningDelay(raw) {
  if (raw === null || raw === "") return DEFAULT_OPENING_DELAY_SECONDS;
  const value = Number(raw);
  if (!Number.isFinite(value)) return DEFAULT_OPENING_DELAY_SECONDS;
  return Math.max(0, Math.min(3, Math.round(value * 10) / 10));
}

function normaliseReactionDelay(raw) {
  const value = Number(raw);
  if (!Number.isInteger(value)) return 0;
  return Math.max(0, Math.min(3, value));
}

function openingDelayFrameCount() {
  return Math.round(openingDelaySeconds * C.FPS);
}

// ------------------------------------------------------------- renderer
const MAX_DPR = 2;
const TAS_STEP_SLICE_MS = 10;

class Renderer {
  constructor(canvasEl, { fixedSize = false } = {}) {
    this.canvas = canvasEl;
    this.fixedSize = fixedSize;
    this.ctx = fixedSize ? canvasEl.getContext("2d", { alpha: false }) : canvasEl.getContext("2d");
    // Watch and Play draw in the original fixed logical space.
    this.width = C.MOVIEWIDTH + 20;
    this.height = C.MOVIEHEIGHT + 20;
    if (fixedSize) return;
    canvasEl.style.aspectRatio = `${this.width} / ${this.height}`;
    this.sizeDirty = true;
    if (typeof ResizeObserver !== "undefined") {
      this.observer = new ResizeObserver(() => { this.sizeDirty = true; });
      this.observer.observe(canvasEl);
    }
    this.sizeCheckTick = 0;
  }

  syncSize() {
    if (this.fixedSize) return;
    if (!this.sizeDirty && this.sizeCheckTick++ % 15 !== 0) return;
    this.sizeDirty = false;
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const deviceWidth = Math.max(1, Math.round(rect.width * dpr));
    const deviceHeight = Math.max(1, Math.round(rect.height * dpr));
    // Changing a bitmap dimension erases it. Only resize at the start of draw,
    // so a layout change during a seek can keep showing the previous image.
    if (this.canvas.width !== deviceWidth) this.canvas.width = deviceWidth;
    if (this.canvas.height !== deviceHeight) this.canvas.height = deviceHeight;
    this.ctx.setTransform(deviceWidth / this.width, 0, 0, deviceHeight / this.height, 0, 0);
  }

  fitMaze(worldWidth, worldHeight, margin, top = 0) {
    const { width, height } = this.canvas;
    const availableHeight = height - top;
    const zoom = Math.min(width / (worldWidth + 2 * margin), availableHeight / (worldHeight + 2 * margin));
    this.ctx.setTransform(zoom, 0, 0, zoom, 0, top);
    return [width / zoom, availableHeight / zoom];
  }

  mazeWalls(buf, count) {
    if (this.mazePath && this.mazePathRound === buf[9]) return this.mazePath;
    const path = new Path2D();
    for (let p = HEADER; p < HEADER + count * 4; p += 4) {
      path.moveTo(buf[p], buf[p + 1]);
      path.lineTo(buf[p + 2], buf[p + 3]);
    }
    this.mazePath = path;
    this.mazePathRound = buf[9];
    return path;
  }
}

function renderCanvas(width, height) {
  return typeof OffscreenCanvas === "function" ? new OffscreenCanvas(width, height)
    : Object.assign(document.createElement("canvas"), { width, height });
}

const renderer = new Renderer(canvas);
// Dedicated, fixed-seed RNG for the kill-shake jitter — decoupled from the
// engine's own RNG so drawing a frame never perturbs game determinism.
const shakeRng = new Rng(1);

// ---------------------------------------------------------------- wasm glue

/** The buffer view must be rebuilt each frame: wasm memory can grow. */
function renderBuffer(engine = wasm, game = handle) {
  const ptr = engine.kf_render_ptr(game);
  const len = engine.kf_render_len(game);
  return new Float32Array(engine.memory.buffer, ptr, len);
}

function captureRenderState(buf) {
  const nWalls = buf[5] | 0;
  const nTanks = buf[6] | 0;
  const nBullets = buf[7] | 0;
  const tankBase = HEADER + nWalls * 4;
  const bulletBase = tankBase + nTanks * 6;
  return {
    round: buf[9],
    tanks: Array.from({ length: nTanks }, (_, i) => {
      const o = tankBase + i * 6;
      return { x: buf[o], y: buf[o + 1], rotation: buf[o + 2] };
    }),
    bullets: Array.from({ length: nBullets }, (_, i) => ({
      x: buf[bulletBase + i * 2], y: buf[bulletBase + i * 2 + 1],
    })),
  };
}

/** Interpolate through the short side of the wraparound at +/-180 degrees. */
function interpolateAngle(from, to, alpha) {
  let delta = (to - from) % 360;
  if (delta > 180) delta -= 360;
  else if (delta <= -180) delta += 360;
  return from + delta * alpha;
}

// ------------------------------------------------------------------ render

function drawTank(ctx, x, y, rotation, s, colors) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(rotation) || !Number.isFinite(s) || s <= 0 || s > 20) return;
  const th = rotation * C.DEG;
  const c = Math.cos(th);
  const sn = Math.sin(th);
  const px = (lx, ly) => x + s * (lx * c - ly * sn);
  const py = (lx, ly) => y + s * (lx * sn + ly * c);
  const poly = (pts) => {
    ctx.beginPath();
    ctx.moveTo(px(pts[0][0], pts[0][1]), py(pts[0][0], pts[0][1]));
    for (let i = 1; i < pts.length; i++) ctx.lineTo(px(pts[i][0], pts[i][1]), py(pts[i][0], pts[i][1]));
    ctx.closePath();
  };
  const bw2 = C.TANK_BASE_WIDTH / 2;
  const bh2 = C.TANK_BASE_HEIGHT / 2;
  ctx.lineJoin = "round";

  // Hull
  poly([[-bw2, -bh2], [bw2, -bh2], [bw2, bh2], [-bw2, bh2]]);
  ctx.fillStyle = colors.base;
  ctx.fill();
  ctx.strokeStyle = THEME.outline;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Tracks
  ctx.fillStyle = THEME.outline;
  for (const side of [-1, 1]) {
    poly([
      [side * bw2, -bh2], [side * bw2 * 0.62, -bh2],
      [side * bw2 * 0.62, bh2], [side * bw2, bh2],
    ]);
    ctx.fill();
  }

  // Barrel
  const hw = C.TANK_SHAPE_BARREL_HALF_WIDTH;
  const tip = C.TANK_SHAPE_BARREL_TIP_Y;
  poly([[-hw, 0], [hw, 0], [hw, tip], [-hw, tip]]);
  ctx.fillStyle = colors.turret;
  ctx.fill();
  ctx.strokeStyle = THEME.outline;
  ctx.lineWidth = 1;
  ctx.stroke();

  // Turret dome
  ctx.beginPath();
  ctx.arc(px(0, 0), py(0, 0), s * 23.5, 0, Math.PI * 2);
  ctx.fillStyle = colors.turret;
  ctx.fill();
  ctx.strokeStyle = THEME.outline;
  ctx.lineWidth = 1.5;
  ctx.stroke();
}

function tasShakeSample(frame, alpha) {
  // Shake is a presentation effect. At 60 fps it can move between 25 Hz simulation ticks.
  return 1 + Math.floor((frame + alpha) * 60 / C.FPS + 1e-8);
}

const ASSIST_BITS = [[1, '↑'], [2, '↓'], [4, '←'], [8, '→'], [16, '●']];

function clampValue(value, min, max) {
  return min > max ? (min + max) / 2 : Math.max(min, Math.min(max, value));
}

function assistPalette(seat) {
  return seat === 0
    ? { stroke: '#c8232e', halo: 'rgba(255,255,255,.88)', dot: '#b82e36', border: 'rgba(184,46,54,.72)', text: '#a31c25' }
    : { stroke: '#25696d', halo: 'rgba(255,255,255,.88)', dot: '#17191c', border: 'rgba(23,24,22,.52)', text: '#171816' };
}

function drawHaloStroke(ctx, haloColor, strokeColor, lineWidth, drawPath) {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = haloColor;
  ctx.lineWidth = lineWidth + 2.2;
  ctx.beginPath();
  drawPath();
  ctx.stroke();
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  drawPath();
  ctx.stroke();
  ctx.restore();
}

function drawArrowHead(ctx, tipX, tipY, angle, size, haloColor, fillColor) {
  const spread = 0.55;
  const x1 = tipX - Math.cos(angle - spread) * size;
  const y1 = tipY - Math.sin(angle - spread) * size;
  const x2 = tipX - Math.cos(angle + spread) * size;
  const y2 = tipY - Math.sin(angle + spread) * size;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.closePath();
  ctx.strokeStyle = haloColor;
  ctx.lineWidth = 2.2;
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.fillStyle = fillColor;
  ctx.fill();
  ctx.restore();
}

function drawGhostHull(ctx, x, y, rotation, s, strokeColor, haloColor) {
  const th = rotation * C.DEG;
  const c = Math.cos(th);
  const sn = Math.sin(th);
  const px = (lx, ly) => x + s * (lx * c - ly * sn);
  const py = (lx, ly) => y + s * (lx * sn + ly * c);
  const bw2 = C.TANK_BASE_WIDTH / 2;
  const bh2 = C.TANK_BASE_HEIGHT / 2;
  const hw = C.TANK_SHAPE_BARREL_HALF_WIDTH;
  const tip = C.TANK_SHAPE_BARREL_TIP_Y;

  // Single merged 8-vertex outer boundary contour (hull union protruding barrel):
  // zero interior barrel lines and zero fill so the expected pose stays razor-clean.
  const pts = [
    [-bw2, bh2],
    [-bw2, -bh2],
    [-hw, -bh2],
    [-hw, tip],
    [hw, tip],
    [hw, -bh2],
    [bw2, -bh2],
    [bw2, bh2],
  ];
  const trace = () => {
    ctx.moveTo(px(pts[0][0], pts[0][1]), py(pts[0][0], pts[0][1]));
    for (let i = 1; i < pts.length; i++) ctx.lineTo(px(pts[i][0], pts[i][1]), py(pts[i][0], pts[i][1]));
    ctx.closePath();
  };

  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  if (haloColor) {
    ctx.beginPath();
    trace();
    ctx.strokeStyle = haloColor;
    ctx.lineWidth = 3.0;
    ctx.stroke();
  }
  ctx.beginPath();
  trace();
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 1.65;
  ctx.stroke();
  ctx.restore();
}

function predictAssistTankPose(seat, lx, ly, lRot, mask, scale) {
  const forward = (mask & 1) ? 1 : 0;
  const backup = (mask & 2) ? 1 : 0;
  const turnLeft = (mask & 4) ? 1 : 0;
  const turnRight = (mask & 8) ? 1 : 0;
  if (!forward && !backup && !turnLeft && !turnRight) {
    return { x: lx, y: ly, rotation: lRot };
  }
  if (wasm?.kf_predict_human_pose && handle !== null && scratchPtr) {
    wasm.kf_predict_human_pose(handle, seat, forward, backup, turnLeft, turnRight, scratchPtr);
    const out = new Float32Array(wasm.memory.buffer, scratchPtr, 3);
    if (Number.isFinite(out[0]) && Number.isFinite(out[1]) && Number.isFinite(out[2])) {
      return { x: out[0], y: out[1], rotation: out[2] };
    }
  }
  const scaleFactor = (scale || 50) / 50.0;
  const moveStep = (forward * C.TANK_FORWARD_SPEED_BASE - backup * C.TANK_BACKUP_SPEED_BASE) * scaleFactor / C.TANK_MOVE_STEPS;
  const turnStep = ((turnRight - turnLeft) * C.TANK_TURN_SPEED) / C.TANK_MOVE_STEPS;
  let x = lx;
  let y = ly;
  let rot = lRot;
  for (let i = 0; i < C.TANK_MOVE_STEPS; i++) {
    rot += turnStep;
    const rad = (rot - 90) * C.DEG;
    x += Math.cos(rad) * moveStep;
    y += Math.sin(rad) * moveStep;
  }
  return { x, y, rotation: rot };
}

function drawChevron(ctx, cx, cy, angle, size, haloColor, strokeColor) {
  const spread = 0.65;
  const x1 = cx - Math.cos(angle - spread) * size;
  const y1 = cy - Math.sin(angle - spread) * size;
  const x2 = cx - Math.cos(angle + spread) * size;
  const y2 = cy - Math.sin(angle + spread) * size;
  drawHaloStroke(ctx, haloColor, strokeColor, 1.9, () => {
    ctx.moveTo(x1, y1);
    ctx.lineTo(cx, cy);
    ctx.lineTo(x2, y2);
  });
}

function drawTurnArc(ctx, cx, cy, baseRad, radius, turnDir, haloColor, strokeColor) {
  // Subtle curved turn indicator beside the nose in the tank's own seat color.
  const span = 0.72;
  const startAngle = baseRad + turnDir * 0.25;
  const endAngle = startAngle + turnDir * span;
  const anticlockwise = turnDir < 0;
  drawHaloStroke(ctx, haloColor, strokeColor, 1.7, () => {
    ctx.arc(cx, cy, radius, startAngle, endAngle, anticlockwise);
  });
  const tipX = cx + Math.cos(endAngle) * radius;
  const tipY = cy + Math.sin(endAngle) * radius;
  const tangent = endAngle + turnDir * (Math.PI / 2);
  drawArrowHead(ctx, tipX, tipY, tangent, 4.8, haloColor, strokeColor);
}

/** Map overlay (地图标识) for AI assist:
 *  - Expected tank pose rendered strictly as a crisp green outer-boundary outline (no fill, no inner barrel lines),
 *    computed from the exact Rust wall-aware 1-frame pose predictor.
 *  - Action indicators (move chevron, turn arc, fire reticle) rendered in the tank's own seat color (Red / Black). */
function drawAssistGhosts(ctx, buf, ox, oy, _worldW, _worldH, ghosts) {
  if (!buf || buf.byteLength === 0) return;
  const scale = buf[2];
  const nWalls = buf[5] | 0;
  const nTanks = buf[6] | 0;
  const tankBase = HEADER + nWalls * 4;
  // Snapshot all live tank poses out of WASM linear memory BEFORE calling
  // predictAssistTankPose (which invokes wasm.kf_predict_human_pose and can
  // trigger wasm.memory.grow(), detaching `buf` mid-loop).
  const liveBySeat = new Map();
  for (let i = 0; i < nTanks; i++) {
    const candidate = tankBase + i * 6;
    if (buf[candidate + 3] < 0.5) continue;
    const seat = buf[candidate + 4] | 0;
    liveBySeat.set(seat, {
      rawX: buf[candidate],
      rawY: buf[candidate + 1],
      lRot: buf[candidate + 2],
      spriteScale: buf[candidate + 5],
    });
  }
  const tankOutlineGreen = "#1f8a58";
  const haloColor = "rgba(255, 255, 255, 0.78)";
  ctx.save();
  try {
    for (const ghost of ghosts) {
      const live = liveBySeat.get(ghost.seat);
      if (!live) continue;
      const { rawX, rawY, lRot } = live;
      const spriteScale = live.spriteScale || ghost.size || 0.3;
      if (!Number.isFinite(rawX) || !Number.isFinite(rawY) || !Number.isFinite(lRot) || !Number.isFinite(spriteScale) || spriteScale <= 0) continue;
      const hullR = Math.max(10, spriteScale * C.TANK_BASE_HEIGHT * 0.5);
      const barrelLen = Math.max(11, spriteScale * -C.TANK_SHAPE_BARREL_TIP_Y);
      const mask = ghost.intent ?? 0;
      const actionColor = ghost.red === undefined
        ? (ghost.seat === 0 ? "#c8232e" : "#17191c")
        : (ghost.red ? "#c8232e" : "#17191c");

      // Always compute the exact 1-step predicted pose directly from the live tank on screen
      // via Rust's wall-aware predictor so diverged continuous-rollout poses never teleport far away.
      const predicted = predictAssistTankPose(ghost.seat, rawX, rawY, lRot, mask, scale);
      const gx = ox + predicted.x;
      const gy = oy + predicted.y;
      const previewRot = predicted.rotation;
      if (!Number.isFinite(gx) || !Number.isFinite(gy) || !Number.isFinite(previewRot)) continue;
      const previewRad = (previewRot - 90) * C.DEG;

      // 1. Expected tank outer boundary in crisp green (always outer contour only, zero fill).
      drawGhostHull(ctx, gx, gy, previewRot, spriteScale, tankOutlineGreen, haloColor);

      const turnDir = ((mask & 8) ? 1 : 0) - ((mask & 4) ? 1 : 0);
      const thrustDir = ((mask & 1) ? 1 : 0) - ((mask & 2) ? 1 : 0);

      // 2. Movement chevron in the tank's own seat color.
      if (thrustDir !== 0) {
        const moveRad = thrustDir > 0 ? previewRad : previewRad + Math.PI;
        const tipDist = (thrustDir > 0 ? barrelLen : hullR) + 6.5;
        drawChevron(
          ctx,
          gx + Math.cos(moveRad) * tipDist,
          gy + Math.sin(moveRad) * tipDist,
          moveRad,
          5.4,
          haloColor,
          actionColor,
        );
      }

      // 3. Turn arc indicator in the tank's own seat color when rotating.
      if (turnDir !== 0) {
        drawTurnArc(ctx, gx, gy, previewRad, hullR + 6.5, turnDir, haloColor, actionColor);
      }

      // 4. Fire muzzle reticle in the tank's own seat color when firing is advised.
      if (mask & 16) {
        const fx = Math.cos(previewRad);
        const fy = Math.sin(previewRad);
        const mx = gx + fx * (barrelLen + 3.0);
        const my = gy + fy * (barrelLen + 3.0);
        drawHaloStroke(ctx, haloColor, actionColor, 1.6, () => {
          ctx.arc(mx, my, 4.1, 0, Math.PI * 2);
        });
        ctx.fillStyle = actionColor;
        ctx.beginPath();
        ctx.arc(mx, my, 1.8, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } finally {
    ctx.restore();
  }
}

function draw(buf, colors, previous, alpha, localPlayer = null, output = renderer, video = null, assist = null) {
  if (!buf || buf.byteLength === 0) return;
  output.syncSize();
  const ctx = output.ctx;
  const w = buf[0];
  const h = buf[1];
  const scale = buf[2];
  if (!Number.isFinite(w) || !Number.isFinite(h) || !Number.isFinite(scale) || w <= 0 || h <= 0 || scale <= 0) return;
  const halfT = buf[3];
  const shake = video?.shake ?? buf[4];
  const nWalls = buf[5] | 0;
  const nTanks = buf[6] | 0;
  const nBullets = buf[7] | 0;
  const worldW = w * scale;
  const worldH = h * scale;
  const exporting = video !== null;
  const fitMaze = exporting || mode === "tas";
  if (fitMaze) ctx.save();
  try {
    const [width, height] = fitMaze ? output.fitMaze(worldW, worldH, 10, video?.scoreboardHeight ?? 0) : [output.width, output.height];

    if (!exporting) ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = THEME.page;
    ctx.fillRect(0, 0, width, height);

    let ox = Math.max(10, (width - worldW) / 2);
    let oy = fitMaze ? (height - worldH) / 2 : 10;
    if (shake > 1 && (exporting || !(mode === "tas" && paused))) {
      const s = Math.max(1, Math.floor(shake));
      // Replays keep their deterministic shake. The editor uses a fixed camera
      // so stepping through a kill never displaces all the maze walls at once.
      const jitterRng = fitMaze ? new Rng(video?.shakeSample ?? tasShakeSample(tasSession?.frame ?? 0, alpha)) : shakeRng;
      ox += jitterRng.randrange(s) - shake / 2;
      oy += jitterRng.randrange(s) - shake / 2;
    }

    ctx.fillStyle = THEME.ground;
    ctx.fillRect(ox, oy, Math.floor(worldW), Math.floor(worldH));

    // Square caps preserve the collision rectangle at wall endpoints.
    ctx.strokeStyle = THEME.wall;
    ctx.lineWidth = halfT * 2;
    ctx.lineCap = "square";
    if (fitMaze) {
      ctx.save();
      ctx.translate(ox, oy);
      ctx.stroke(output.mazeWalls(buf, nWalls));
      ctx.restore();
    } else {
      ctx.beginPath();
      for (let p = HEADER; p < HEADER + nWalls * 4; p += 4) {
        ctx.moveTo(ox + buf[p], oy + buf[p + 1]);
        ctx.lineTo(ox + buf[p + 2], oy + buf[p + 3]);
      }
      ctx.stroke();
    }

    const tankBase = HEADER + nWalls * 4;
    const bulletBase = tankBase + nTanks * 6;
    const sameRound = previous && previous.round === buf[9];

    ctx.fillStyle = THEME.bullet;
    const br = Math.max(2.0, 2.5 * (scale / 50.0));
    // Bullets have no stable identity across the FFI boundary — the render
    // buffer only exposes them by slot index, and the engine's Vec can reorder
    // slots when a bullet is removed (e.g. a kill). Matching by index alone
    // would then interpolate two unrelated bullets' positions and produce a
    // visible teleport-jump exactly at kill moments. A real bullet can't move
    // farther than one frame's ballistic step, so treat any bigger jump as "a
    // different bullet now occupies this slot" and skip interpolation for it.
    const maxStep = C.BULLETSPEED * (scale / 50.0) * 1.5;
    const maxStepSq = maxStep * maxStep;
    for (let i = 0; i < nBullets; i++) {
      let old = sameRound ? previous.bullets[i] : null;
      if (old) {
        const dx = buf[bulletBase + i * 2] - old.x;
        const dy = buf[bulletBase + i * 2 + 1] - old.y;
        if (dx * dx + dy * dy > maxStepSq) old = null;
      }
      const bx = old ? old.x + (buf[bulletBase + i * 2] - old.x) * alpha : buf[bulletBase + i * 2];
      const by = old ? old.y + (buf[bulletBase + i * 2 + 1] - old.y) * alpha : buf[bulletBase + i * 2 + 1];
      ctx.beginPath();
      ctx.arc(ox + bx, oy + by, br, 0, Math.PI * 2);
      ctx.fill();
    }

    for (let i = 0; i < nTanks; i++) {
      const o = tankBase + i * 6;
      if (buf[o + 3] < 0.5) continue;
      const predicted = localPlayer?.tank === i ? localPlayer.pose : null;
      const old = !predicted && sameRound ? previous.tanks[i] : null;
      const x = predicted?.x ?? (old ? old.x + (buf[o] - old.x) * alpha : buf[o]);
      const y = predicted?.y ?? (old ? old.y + (buf[o + 1] - old.y) * alpha : buf[o + 1]);
      const rotation = predicted?.rotation
        ?? (old ? interpolateAngle(old.rotation, buf[o + 2], alpha) : buf[o + 2]);
      const number = buf[o + 4] | 0;
      drawTank(ctx, ox + x, oy + y, rotation, buf[o + 5], colors[number % colors.length]);
    }
    if (assist?.length) drawAssistGhosts(ctx, buf, ox, oy, worldW, worldH, assist);
  } finally {
    if (fitMaze) ctx.restore();
  }
}

// ------------------------------------------------------------------ sound

function playSoundsForFlags(flags) {
  for (const [flag, kind] of SOUND_EVENTS) if (flags & flag) sounds.playEvent([kind]);
}

// ----------------------------------------------------------------- state

let lang = loadLang();
function t() { return STRINGS[lang]; }

function loadStreak() {
  try {
    const raw = localStorage.getItem(STREAK_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Number.isFinite(parsed.current) && Number.isFinite(parsed.longest)) {
        return { current: parsed.current, longest: parsed.longest };
      }
    }
  } catch {
    // localStorage can throw, or hold something we no longer trust; start fresh.
  }
  return { current: 0, longest: 0 };
}

function saveStreak() {
  try {
    localStorage.setItem(STREAK_STORAGE_KEY, JSON.stringify(streak));
  } catch {
    // Non-fatal: the streak just won't survive a reload.
  }
}

function syncForwardAlignmentControl(fromSlider = false) {
  const forward = touchControls.forwardAlignmentDegrees;
  const reverse = 360 - forward;
  const text = t().forwardAlignmentValue(forward, reverse);
  if (!fromSlider) forwardAlignmentInput.value = String(forward);
  forwardAlignmentLabel.textContent = t().forwardAlignmentLabel;
  forwardAlignmentValue.textContent = text;
  forwardAlignmentInput.setAttribute(
    "aria-label", t().forwardAlignmentLabel + ": " + text,
  );
}

function syncReactionDelayControl() {
  const s = t();
  reactionDelayLabel.textContent = s.reactionDelayLabel;
  reactionDelaySelect.querySelectorAll("option").forEach((option, i) => {
    option.textContent = s.reactionDelayOptions[i];
  });
  reactionDelaySelect.value = String(reactionDelayFrames);
  reactionDelaySelect.setAttribute("aria-label", s.reactionDelayLabel);
}

function syncOpeningDelayControl() {
  const s = t();
  openingDelayLabel.textContent = s.openingDelayLabel;
  openingDelayValue.textContent = s.openingDelayValue(openingDelaySeconds);
  openingDelayInput.value = String(openingDelaySeconds);
  openingDelayInput.setAttribute(
    "aria-label", `${s.openingDelayLabel}: ${s.openingDelayValue(openingDelaySeconds)}`,
  );
}

function renderHelpKeySpec(term, spec) {
  if (typeof spec === "string") {
    const kbd = document.createElement("kbd");
    kbd.className = "kbd-key";
    kbd.textContent = spec;
    term.append(kbd);
    return;
  }
  spec.forEach((chord, altIdx) => {
    if (altIdx > 0) {
      const sep = document.createElement("span");
      sep.className = "kbd-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "/";
      term.append(sep);
    }
    chord.forEach((keyLabel, keyIdx) => {
      if (keyIdx > 0) {
        const plus = document.createElement("span");
        plus.className = "kbd-plus";
        plus.setAttribute("aria-hidden", "true");
        plus.textContent = "+";
        term.append(plus);
      }
      const kbd = document.createElement("kbd");
      kbd.className = "kbd-key";
      kbd.textContent = keyLabel;
      term.append(kbd);
    });
  });
}

function renderHelpDialog(s) {
  if (!helpRows || !helpDialog) return;
  const title = document.getElementById("help-title");
  if (title) title.textContent = s.helpTitle;
  const close = document.getElementById("help-close");
  if (close) close.setAttribute("aria-label", s.helpClose);
  helpRows.replaceChildren();
  for (const [groupTitle, rows] of s.helpGroups ?? []) {
    const section = document.createElement("section");
    const heading = document.createElement("h3");
    heading.textContent = groupTitle;
    const list = document.createElement("dl");
    for (const [keys, description] of rows) {
      const row = document.createElement("div");
      const term = document.createElement("dt");
      renderHelpKeySpec(term, keys);
      const detail = document.createElement("dd");
      detail.textContent = description;
      row.append(term, detail);
      list.append(row);
    }
    section.append(heading, list);
    helpRows.append(section);
  }
}

const sha256Bytes = async (bytes) => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  (value) => value.toString(16).padStart(2, "0")).join("");

/** 导入/删除或懒加载模型后保持 TAS 指纹同步。 */
async function refreshTasIdentity() {
  if (!tasIdentity || !tasWasm) return;
  tasIdentity = {
    engine: tasIdentity.engine,
    ...(await policyFingerprints(policies, sha256Bytes, { includeLazyBuiltins: true })),
  };
  if (tasSession) Object.assign(tasSession.identity, tasIdentity);
}

function collectProjectControllers(project) {
  const ids = new Set();
  for (const c of project?.config?.controllers ?? []) ids.add(c);
  for (const m of project?.maps ?? []) {
    for (const track of m?.generators ?? []) {
      for (const entry of track ?? []) {
        if (Array.isArray(entry) && entry[1]) ids.add(entry[1]);
      }
    }
  }
  for (const slot of project?.slots ?? []) {
    for (const c of collectProjectControllers(slot?.project)) ids.add(c);
  }
  return [...ids];
}

async function ensureControllersReady(ids, { signal, onProgress, showLoader = false } = {}) {
  const missing = [...new Set(ids ?? [])].filter(id => id && isPolicyController(id) && !policies.has(id));
  if (!missing.length) return;
  const zh = lang === "zh";
  const labelList = missing.map(id => CONTROLLER_NAMES[id] ?? id).join(" / ");
  const handleProgress = (info) => {
    // Publish to the model library and the toolbar pill regardless of how this
    // particular caller chose to present the load.
    if (info?.id) setModelProgress(info.id, info);
    onProgress?.(info);
    if (showLoader) {
      const formatted = formatModelProgress(info);
      showStageLoader({
        title: zh ? `正在载入 ${labelList}` : `Loading ${labelList}`,
        detail: formatted.detail,
        hint: zh ? "大型模型仅首次使用时按需加载，之后直接驻留内存。" : "Large models load on demand once and stay ready in memory.",
        progress: formatted.progress,
      });
    }
  };
  if (showLoader) {
    showStageLoader({
      title: zh ? `正在载入 ${labelList}` : `Loading ${labelList}`,
      detail: zh ? "正在连接本地资源…" : "Fetching model assets…",
      hint: zh ? "大型模型仅首次使用时按需加载，之后直接驻留内存。" : "Large models load on demand once and stay ready in memory.",
      progress: null,
    });
  }
  for (const id of missing) {
    modelLoadingCounts.set(id, (modelLoadingCounts.get(id) ?? 0) + 1);
    modelLoadingIds.add(id);
  }
  refreshOpenModelDialog();
  try {
    await Promise.all(missing.map(id => ensurePolicyLoaded(policies, id, { onProgress: handleProgress, signal })));
    if (!signal?.aborted) await refreshTasIdentity();
  } finally {
    for (const id of missing) {
      const next = (modelLoadingCounts.get(id) ?? 1) - 1;
      if (next <= 0) {
        modelLoadingCounts.delete(id);
        modelLoadingIds.delete(id);
        setModelProgress(id, null);
      } else {
        modelLoadingCounts.set(id, next);
      }
    }
    if (showLoader) hideStageLoader();
    refreshOpenModelDialog();
    syncModelLoadPill();
  }
}

/** Start loading models without blocking whoever asked. The caller keeps
 *  working with whatever is already in memory; the UI is refreshed when the
 *  weights land. Repeated requests for the same model share one download. */
function preloadControllersInBackground(ids) {
  const pending = [...new Set(ids ?? [])].filter(id => id && isPolicyController(id) && !policies.has(id));
  if (!pending.length) return Promise.resolve();
  syncModelLoadPill();
  return ensureControllersReady(pending, { showLoader: false }).then(() => {
    // Adopt the freshly loaded models without disturbing the running match or
    // the timeline: only the pickers and the assist worker need to know.
    refreshWatchPickers();
    tasUI?.refreshAutoLoadSection?.();
    wakeTasIntents?.();
  }).catch((error) => {
    console.warn("后台模型加载失败 / Background model load failed", error);
  });
}

async function ensureProjectControllersReady(project, options = {}) {
  await ensureControllersReady(collectProjectControllers(project), options);
}

function refreshWatchPickers() {
  syncWatchEvalModelPicker();
  if (mode === "tas") return;
  for (const id of ["controller-0", "controller-1", "play-opponent"]) {
    const select = document.getElementById(id);
    if (select) populateAiPicker(select.closest("[data-theme-picker]"), select.value);
  }
  syncPickers();
}

let modelDialog = null;
let modelConfirmDialog = null;
let modelDialogTab = "all"; // 'all' | 'builtin' | 'imported'
let matchNeedsModelReload = false;
const modelLoadingIds = new Set();
const modelLoadingCounts = new Map();
/** Per-model progress of the load currently in flight, and its subscribers.
 *  The dialog renders whole cards, so progress must update the existing nodes
 *  in place instead of rebuilding the list on every byte. */
const modelProgress = new Map();
const modelProgressListeners = new Set();

function setModelProgress(id, info) {
  if (!id) return;
  if (!info) modelProgress.delete(id);
  else modelProgress.set(id, { id, at: Date.now(), ...info });
  for (const listener of modelProgressListeners) {
    try { listener(id, modelProgress.get(id) ?? null); } catch (error) { console.error(error); }
  }
  // Repaint the open library's bars in place, then the toolbar pill. Neither
  // rebuilds the dialog, so a download never restarts the card animations.
  refreshModelProgressBars();
  syncModelLoadPill();
}

function getModelProgress(id) { return modelProgress.get(id) ?? null; }

function onModelProgress(listener) {
  modelProgressListeners.add(listener);
  return () => modelProgressListeners.delete(listener);
}

/** Normalized 0..1 ratio of a model's download, or null when indeterminate. */
function modelProgressRatio(id) {
  const info = getModelProgress(id);
  if (!info) return null;
  if (info.stage === 'compile') return 0.96;
  if (info.total > 0) return Math.min(0.94, info.loaded / info.total);
  return null;
}

function refreshOpenModelDialog() {
  if (modelDialog?.open) renderModelDialog();
}

/** Write one loading card's progress bar in place. Rebuilding the whole list on
 *  every download chunk would restart each card's entry animation. */
function updateCardProgress(row, id) {
  const track = row?.querySelector?.('.model-card-progress');
  if (!track) return;
  const fill = track.querySelector('.model-card-progress-fill');
  const info = getModelProgress(id);
  const ratio = modelProgressRatio(id);
  const zh = lang === "zh";
  if (ratio === null) {
    track.dataset.indeterminate = "1";
    track.removeAttribute('aria-valuenow');
    if (fill) fill.style.width = '38%';
    track.setAttribute('aria-label', zh ? '加载进度未知' : 'Loading progress unknown');
  } else {
    track.dataset.indeterminate = "0";
    const pct = Math.max(2, Math.min(100, Math.round(ratio * 100)));
    track.setAttribute('aria-valuenow', String(pct));
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    if (fill) fill.style.width = `${pct}%`;
    track.setAttribute('aria-label', zh ? `加载进度 ${pct}%` : `Loading progress ${pct}%`);
  }
  const label = row.querySelector('.model-card-meta');
  if (label && info?.total > 0) {
    const mb = (loaded, total) => `${(loaded / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`;
    const suffix = ` · ${mb(info.loaded, info.total)}`;
    // Keep the metadata text intact; only the progress suffix is volatile.
    const base = row.dataset.cardMeta ?? label.textContent.replace(/\s·\s[\d.]+ \/ [\d.]+ MB$/, '');
    row.dataset.cardMeta = base;
    label.textContent = base + suffix;
  } else if (label && row.dataset.cardMeta) {
    label.textContent = row.dataset.cardMeta;
  }
}

/** Repaint progress for the cards currently in the open dialog. */
function refreshModelProgressBars() {
  const list = modelDialog?.querySelector?.('#model-list');
  if (!list) return;
  for (const row of list.querySelectorAll?.('[data-model-progress]') ?? []) {
    updateCardProgress(row, row.dataset.modelCard);
  }
}
function syncModelLoadPill() {
  if (!modelLoadPill) return;
  const loading = AI_CONTROLLERS.filter((spec) => isModelLoading(spec));
  if (!loading.length) {
    if (!modelLoadPill.hidden) modelLoadPill.hidden = true;
    return;
  }
  const zh = lang === "zh";
  // Show the model that is furthest behind so the bar never jumps backwards.
  const ratios = loading.map((spec) => modelProgressRatio(spec.id));
  const known = ratios.filter((value) => value !== null);
  const ratio = known.length ? Math.min(...known) : null;
  if (modelLoadPill.hidden) modelLoadPill.hidden = false;
  modelLoadPill.dataset.indeterminate = ratio === null ? "1" : "0";
  if (modelLoadPillFill) modelLoadPillFill.style.width = ratio === null ? "38%" : `${Math.max(4, Math.round(ratio * 100))}%`;
  const text = zh
    ? (loading.length === 1 ? `后台加载 ${loading[0].name}` : `后台加载 ${loading.length} 个模型`)
    : (loading.length === 1 ? `Loading ${loading[0].name}` : `Loading ${loading.length} models`);
  if (modelLoadPillText && modelLoadPillText.textContent !== text) modelLoadPillText.textContent = text;
  modelLoadPill.title = zh ? "模型在后台加载，可继续编辑时间线" : "Models load in the background; keep editing the timeline";
}

function loadAutoLoadModels() {
  try {
    const raw = localStorage.getItem(AUTO_LOAD_STORAGE_KEY);
    if (!raw) return [...DEFAULT_AUTO_LOAD_MODELS];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return [...new Set(parsed.filter((id) => typeof id === "string" && id).map((id) => normalizeControllerId(id)))];
    }
  } catch { /* non-fatal */ }
  return [...DEFAULT_AUTO_LOAD_MODELS];
}

let autoLoadModels = loadAutoLoadModels();

function saveAutoLoadModels(ids) {
  autoLoadModels = [...new Set((ids ?? []).filter((id) => typeof id === "string" && id))];
  try {
    localStorage.setItem(AUTO_LOAD_STORAGE_KEY, JSON.stringify(autoLoadModels));
  } catch { /* optional */ }
}

function isAutoLoadModel(id) {
  return autoLoadModels.includes(id);
}

function isDefaultAutoLoadSet() {
  const valid = autoLoadModels.filter((id) => {
    const spec = controllerSpec(id);
    return spec && spec.kind !== "engine";
  });
  return valid.length === DEFAULT_AUTO_LOAD_MODELS.length &&
    DEFAULT_AUTO_LOAD_MODELS.every((id) => valid.includes(id));
}

function setAutoLoadModel(id, enabled) {
  const spec = controllerSpec(id);
  if (!spec || spec.kind === "engine") return;
  const next = enabled
    ? [...autoLoadModels, id]
    : autoLoadModels.filter((item) => item !== id);
  saveAutoLoadModels(next);
  tasUI?.refreshAutoLoadSection?.();
  if (modelDialog?.open) renderModelDialog();
}

function resetAutoLoadModels() {
  saveAutoLoadModels([...DEFAULT_AUTO_LOAD_MODELS]);
  tasUI?.refreshAutoLoadSection?.();
  if (modelDialog?.open) renderModelDialog();
}

function isModelLoading(specOrId) {
  const spec = typeof specOrId === "string" ? controllerSpec(specOrId) : specOrId;
  if (!spec || spec.kind === "engine") return false;
  // A resolved V7 promise stays cached, so "loading" must mean the runtime is
  // not there yet — otherwise V7.1 would report loading forever.
  if (spec.kind === "v7") return (!v7Runtime && !!v7RuntimePromise && !v7RuntimeFailed) || modelLoadingIds.has(spec.id);
  return modelLoadingIds.has(spec.id) || tasWorkerPendingModels.has(spec.id);
}

function isModelLoaded(specOrId) {
  const spec = typeof specOrId === "string" ? controllerSpec(specOrId) : specOrId;
  if (!spec || spec.kind === "engine") return false;
  if (isModelLoading(spec)) return false;
  if (spec.kind === "v7") return !!v7Runtime;
  return policies.has(spec.id) || tasWorkerInitedModels.has(spec.id);
}

function confirmModelAction({ title, body, confirmText, cancelText, danger = false }) {
  const zh = lang === "zh";
  if (!modelConfirmDialog) {
    modelConfirmDialog = document.createElement("dialog");
    modelConfirmDialog.id = "model-confirm-dialog";
    modelConfirmDialog.className = "tas-dialog model-confirm-dialog";
    modelConfirmDialog.innerHTML = `
      <div class="tas-help-heading">
        <h2 id="model-confirm-title"></h2>
        <form method="dialog"><button type="submit" aria-label="${zh ? "关闭" : "Close"}">×</button></form>
      </div>
      <p id="model-confirm-body" class="model-confirm-body"></p>
      <div class="tas-dialog-actions">
        <button id="model-confirm-cancel" type="button"></button>
        <button id="model-confirm-ok" type="button"></button>
      </div>`;
    document.body.append(modelConfirmDialog);
    modelConfirmDialog.addEventListener("click", (event) => {
      if (event.target === modelConfirmDialog) modelConfirmDialog.close("cancel");
    });
  }
  const dialog = modelConfirmDialog;
  dialog.querySelector("#model-confirm-title").textContent = title;
  dialog.querySelector("#model-confirm-body").textContent = body;
  const cancelBtn = dialog.querySelector("#model-confirm-cancel");
  const okBtn = dialog.querySelector("#model-confirm-ok");
  cancelBtn.textContent = cancelText || (zh ? "取消" : "Cancel");
  okBtn.textContent = confirmText || (zh ? "确认" : "Confirm");
  okBtn.className = danger ? "tas-dialog-danger" : "tas-dialog-confirm";
  return new Promise((resolve) => {
    let settled = false;
    const finish = (accepted) => {
      if (settled) return;
      settled = true;
      cancelBtn.removeEventListener("click", onCancel);
      okBtn.removeEventListener("click", onOk);
      dialog.removeEventListener("close", onClose);
      resolve(accepted);
    };
    const onCancel = () => dialog.close("cancel");
    const onOk = () => dialog.close("ok");
    const onClose = () => finish(dialog.returnValue === "ok");
    cancelBtn.addEventListener("click", onCancel);
    okBtn.addEventListener("click", onOk);
    dialog.addEventListener("close", onClose);
    if (!dialog.open) dialog.showModal();
    cancelBtn.focus();
  });
}

function activeModelUsageLabels(ids) {
  const set = new Set(ids);
  const zh = lang === "zh";
  const usages = [];
  if (mode === "watch") {
    if (set.has(seatController[0])) usages.push(zh ? "观看红方" : "Watch Red");
    if (set.has(seatController[1])) usages.push(zh ? "观看黑方" : "Watch Black");
  }
  if (watchEvalEnabled && set.has(watchEvalModel)) {
    usages.push(zh ? "观看胜率评估" : "Watch live eval");
  }
  if (mode === "play" && set.has(playOpponentSelect?.value)) {
    usages.push(zh ? "对战对手" : "Play opponent");
  }
  if (tasSession) {
    const cur = tasSession.controllersAt?.() ?? [];
    if (set.has(cur[0])) usages.push(zh ? "TAS 红方" : "TAS Red");
    if (set.has(cur[1])) usages.push(zh ? "TAS 黑方" : "TAS Black");
    if (tasUI?.assist?.enabled) {
      for (let seat = 0; seat < 2; seat++) {
        const src = tasSession.resolvedIntentSource?.(seat, tasSession.frame, tasSession.activeMapIndex);
        if (src && set.has(src)) {
          usages.push(zh ? (seat === 0 ? "TAS 红方操作辅助" : "TAS 黑方操作辅助") : (seat === 0 ? "TAS Red assist" : "TAS Black assist"));
        }
      }
    }
  }
  return usages;
}

async function unloadModelRuntime(spec) {
  if (!spec || spec.kind === "engine") return [];
  if (spec.kind === "v7") {
    if (v7Runtime && handleEngine === v7Runtime.engine) {
      paused = true;
      if (handle !== null) {
        try { v7Runtime.engine.kf_free(handle); } catch {}
        handle = null;
      }
      wasm = tasWasm;
      handleEngine = tasWasm;
      v7Seats = [];
      hybridSeats = [];
      if (mode !== "tas" && tasWasm) {
        handle = tasWasm.kf_new(currentSeed, 0);
        previousRenderState = captureRenderState(renderBuffer());
      }
      matchNeedsModelReload = true;
    }
    unloadV7Runtime();
    v7Runtime = null;
    v7RuntimePromise = null;
    v7RuntimeFailed = false;
    syncPauseButton();
    updateScoreboard();
    return [spec.id];
  }

  const removed = unloadPolicy(policies, spec.id);
  const removedSet = new Set(removed.length ? removed : [spec.id]);
  let matchAffected = false;

  if (mode !== "tas" && hybridSeats.some((s) => removedSet.has(s.controller))) {
    paused = true;
    hybridSeats = [];
    matchAffected = true;
  }
  for (let seat = 0; seat < 2; seat++) {
    if (statefulRuntime.slots[seat] && removedSet.has(statefulRuntime.slots[seat].controller)) {
      statefulRuntime.clearSeat(seat);
    }
    if (intentStatefulRuntime.slots[seat] && removedSet.has(intentStatefulRuntime.slots[seat].controller)) {
      intentStatefulRuntime.clearSeat(seat);
    }
  }
  if (removedSet.has("fable")) {
    fableRuntime?.reset();
    intentFableRuntime?.reset();
  }
  if (watchEvalEnabled && removedSet.has(watchEvalModel)) {
    watchEvalEnabled = false;
    try { localStorage.setItem(WATCH_EVAL_ENABLED_KEY, "0"); } catch {}
    stopWatchEvalWorker();
    updateWatchEvalCard(true);
  }
  if (tasAdvisoryActiveJob && removedSet.has(tasAdvisoryActiveJob.source)) {
    cancelTasAdvisoryWorker();
  }
  const workerRemoved = [...removedSet].filter((id) => {
    const a = tasWorkerInitedModels.delete(id);
    const b = tasWorkerPendingModels.delete(id);
    return a || b;
  });
  if (tasAdvisoryWorker) {
    if (workerRemoved.length) {
      try { tasAdvisoryWorker.postMessage({ type: "unload", sources: workerRemoved }); } catch {}
    }
    if (tasWorkerInitedModels.size === 0 && tasWorkerPendingModels.size === 0 && !watchEvalEnabled && !tasAdvisoryActiveJob) {
      tasAdvisoryWorker.terminate();
      tasAdvisoryWorker = null;
    }
  }
  if (tasSession) {
    const cur = tasSession.controllersAt?.() ?? [];
    if (mode === "tas" && !paused && (removedSet.has(cur[0]) || removedSet.has(cur[1]))) {
      tasUI?.stopRecording?.();
      paused = true;
      syncPauseButton();
    }
    if (tasUI?.assist?.enabled) {
      const assistUsesRemoved = [0, 1].some((seat) => {
        const src = tasSession.resolvedIntentSource?.(seat, tasSession.frame, tasSession.activeMapIndex);
        return src && removedSet.has(src);
      });
      if (assistUsesRemoved) tasUI.setAssistEnabled(false);
    }
  }
  if (matchAffected) {
    matchNeedsModelReload = true;
    syncPauseButton();
    updateScoreboard();
  }
  await refreshTasIdentity();
  return [...removedSet];
}

function describeBuiltinModel(spec) {
  const zh = lang === "zh";
  if (spec.kind === "v7") return zh ? "独立搜索引擎 · 暂不支持 TAS" : "Standalone engine · No TAS";
  if (spec.stateful === "t10") return zh ? "观测网络 KFR2 v3 bf16 · 搜索 + 局势评估" : "Observer KFR2 v3 bf16 · Search + WDL";
  if (spec.stateful === "t08r2") return zh ? "观测网络 KFR2 v4 · 搜索 + 局势评估" : "Observer KFR2 v4 · Search + WDL";
  if (spec.stateful === "t05") return zh ? "观测网络 · 搜索 + 局势评估" : "Observer net · Search + WDL";
  if (spec.stateful === "r21") return zh ? "观测网络 · 策略权重" : "Observer net · Policy";
  if (spec.stateful === "prism2") return zh ? "多模型混合 · 状态推理" : "Ensemble · Stateful";
  if (spec.stateful === "neon") return zh ? "状态策略网络" : "Stateful policy";
  if (spec.id === "fable") return zh ? "策略网络 · 安全搜索" : "Policy + safety search";
  if (spec.id === "hybrid_src") return zh ? "源仓库纯策略网络 (v17b)" : "Upstream pure policy (v17b)";
  if (spec.upstream) return zh ? "源仓库策略网络" : "Upstream policy";
  if (spec.kind === "engine") return zh ? "内置引擎算法" : "Built-in engine";
  return zh ? "轻量策略网络" : "Lightweight policy";
}

function describeModelParameters(model) {
  const zh = lang === "zh";
  if (model.kind === "engine") return zh ? "无网络参数" : "No network weights";
  const weightBytes = model.assetSizes?.["kfnet.bin"] ?? model.bytes;
  let estimate = model.parameterEstimate;
  if (!estimate && model.kfrVersion >= 1 && weightBytes > 40) {
    const width = model.kfrVersion < 3 ? 4 : model.kfrDtype === 1 ? 1 : [2, 3].includes(model.kfrDtype) ? 2 : 0;
    if (width) estimate = Math.floor(weightBytes / width);
  }
  const count = model.parameterCount ?? estimate;
  if (!Number.isSafeInteger(count) || count < 1) return zh ? "参数量未提供" : "Parameter count unavailable";
  const isApprox = Boolean(estimate && !model.parameterCount);
  const formatter = new Intl.NumberFormat(zh ? "zh-CN" : "en", {
    notation: isApprox ? "compact" : "standard",
    maximumFractionDigits: isApprox ? 2 : 0,
  });
  return `${isApprox ? "≈" : ""}${formatter.format(count)} ${zh ? "参数" : "parameters"}`;
}

function modelAutoLoadChip(spec) {
  if (spec.kind === "engine") return null;
  const zh = lang === "zh";
  const checked = isAutoLoadModel(spec.id);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "model-autoload-toggle";
  btn.dataset.autoloadId = spec.id;
  btn.setAttribute("aria-pressed", String(checked));
  btn.title = zh
    ? (checked ? "已设为启动自动加载，点击取消" : "设为启动时自动加载")
    : (checked ? "Auto-loaded on startup (click to disable)" : "Auto-load on startup");
  btn.textContent = zh ? "默认" : "Auto";
  btn.addEventListener("click", () => {
    setAutoLoadModel(spec.id, !isAutoLoadModel(spec.id));
  });
  return btn;
}

function modelLoadButton(spec, dialog) {
  if (spec.kind === "engine") return null;
  const zh = lang === "zh";
  const loading = isModelLoading(spec);
  const loaded = !loading && isModelLoaded(spec);
  const button = document.createElement("button");
  button.type = "button";
  button.className = `model-toggle-btn${loaded ? " is-loaded" : ""}${loading ? " is-loading" : ""}`;
  button.dataset.modelAction = loaded ? "unload" : "load";
  button.dataset.modelId = spec.id;
  button.disabled = loading;
  button.textContent = loading
    ? (zh ? "加载中…" : "Loading…")
    : loaded
      ? (zh ? "关闭" : "Unload")
      : (zh ? "加载" : "Load");
  button.addEventListener("click", async () => {
    const status = dialog.querySelector("#model-status");
    if (isModelLoaded(spec)) {
      const affectedIds = spec.stateful === "neon"
        ? AI_CONTROLLERS.filter((c) => c.stateful === "neon").map((c) => c.id)
        : [spec.id];
      const usages = activeModelUsageLabels(affectedIds);
      const lines = [
        zh
          ? `确定关闭「${spec.name}」并释放其内存吗？模型仍保留在模型库中，随时可以重新加载。`
          : `Unload “${spec.name}” to free memory? It stays in the library and can be reloaded anytime.`,
      ];
      if (spec.stateful === "neon") {
        lines.push(zh
          ? "提示：Neon 系列共享同一份 16.7 MB 权重包，确认后将一并释放全部 Neon 模型。"
          : "Note: All Neon models share one 16.7 MB bundle and will be unloaded together.");
      }
      if (usages.length) {
        lines.push(zh
          ? `当前正在使用：${usages.join("、")}。关闭后将暂停相关对局或实时辅助，再次使用时会自动重新加载。`
          : `Currently in use by: ${usages.join(", ")}. Active match or live assist will pause and reload on demand.`);
      }
      const accepted = await confirmModelAction({
        title: zh ? `关闭模型 · ${spec.name}` : `Unload ${spec.name}`,
        body: lines.join("\n\n"),
        confirmText: zh ? "确认关闭" : "Unload",
        cancelText: zh ? "取消" : "Cancel",
        danger: true,
      });
      if (!accepted) return;
      const released = await unloadModelRuntime(spec);
      status.textContent = zh
        ? `已关闭 ${spec.name}，释放内存（${released.length} 项）`
        : `Unloaded ${spec.name} (${released.length} item${released.length > 1 ? "s" : ""})`;
      refreshWatchPickers();
      tasUI?.refreshAutoLoadSection?.();
      renderModelDialog();
      return;
    }

    modelLoadingIds.add(spec.id);
    button.disabled = true;
    button.classList.add("is-loading");
    button.textContent = zh ? "加载中…" : "Loading…";
    status.textContent = zh ? `正在加载 ${spec.name}…` : `Loading ${spec.name}…`;
    try {
      if (spec.kind === "v7") {
        v7RuntimeFailed = false;
        if (!await ensureV7Runtime()) throw new Error(zh ? "模型无法加载" : "Model unavailable");
      } else {
        await ensureControllersReady([spec.id], { onProgress: (info) => {
          status.textContent = formatModelProgress(info).detail;
        } });
      }
      status.textContent = zh ? `${CONTROLLER_NAMES[spec.id] ?? spec.name} 已加载` : `${CONTROLLER_NAMES[spec.id] ?? spec.name} loaded`;
      refreshWatchPickers();
      tasUI?.refreshAutoLoadSection?.();
    } catch (error) {
      status.textContent = error?.message ?? String(error);
    } finally {
      modelLoadingIds.delete(spec.id);
      renderModelDialog();
    }
  });
  return button;
}

function buildModelDialog() {
  if (modelDialog) return modelDialog;
  modelDialog = document.createElement("dialog");
  modelDialog.id = "model-dialog";
  modelDialog.className = "tas-dialog model-dialog";
  modelDialog.innerHTML = `
    <div class="model-dialog-heading">
      <div class="model-heading-left">
        <h2 id="model-title"></h2>
        <div class="model-tabs tas-segmented" id="model-tabs" role="tablist">
          <button type="button" role="tab" data-model-tab="all" aria-selected="true"></button>
          <button type="button" role="tab" data-model-tab="builtin" aria-selected="false"></button>
          <button type="button" role="tab" data-model-tab="imported" aria-selected="false"></button>
        </div>
      </div>
      <form method="dialog"><button type="submit" aria-label="关闭">×</button></form>
    </div>
    <div class="model-toolbar-bar" id="model-toolbar-bar">
      <span class="model-summary-pill" id="model-summary-pill"></span>
      <button type="button" class="model-reset-autoload" id="model-reset-autoload"></button>
    </div>
    <div class="model-catalog-scroll" id="model-catalog-scroll">
      <section class="model-section" id="model-imported-section">
        <h3 id="model-imported-title"></h3>
        <ul class="model-list model-grid" id="model-list"></ul>
      </section>
      <section class="model-section" id="model-builtin-section">
        <h3 id="model-builtin-title"></h3>
        <ul class="model-list model-grid model-builtin-list" id="model-builtin-list"></ul>
      </section>
    </div>
    <div class="model-import-footer">
      <div class="model-dropzone" id="model-dropzone">
        <strong id="model-drop-prompt"></strong>
        <p class="model-hint" id="model-hint"></p>
        <div class="model-import-row">
          <label class="model-file-pick">
            <span id="model-pick-label"></span>
            <input id="model-files" type="file" multiple accept=".html,.htm,.json,.bin,.f32,.dat,.pt,.pth,.ckpt">
          </label>
          <label class="model-name-field">
            <input id="model-name" type="text" maxlength="60" autocomplete="off">
          </label>
          <button id="model-import" type="button"></button>
        </div>
      </div>
      <p class="model-status" id="model-status" role="status"></p>
    </div>`;
  document.body.append(modelDialog);
  modelDialog.querySelector("#model-import").addEventListener("click", () => importModelFromDialog());
  modelDialog.querySelector("#model-reset-autoload").addEventListener("click", () => {
    resetAutoLoadModels();
    const status = modelDialog.querySelector("#model-status");
    if (status) {
      status.textContent = lang === "zh"
        ? "已恢复默认自动加载列表（源仓库模型 + Hybrid）"
        : "Reset startup auto-load to upstream repo defaults";
    }
  });
  modelDialog.querySelector("#model-tabs").addEventListener("click", (event) => {
    const tab = event.target.closest("[data-model-tab]")?.dataset.modelTab;
    if (!tab || tab === modelDialogTab) return;
    modelDialogTab = tab;
    renderModelDialog();
  });
  modelDialog.querySelector("#model-files").addEventListener("change", (event) => {
    const count = event.target.files?.length ?? 0;
    const label = modelDialog.querySelector("#model-pick-label");
    if (label) {
      label.textContent = count
        ? (lang === "zh" ? `已选 ${count} 个文件` : `${count} file(s) selected`)
        : t().modelPick;
    }
  });
  let dragDepth = 0;
  const setDrag = (on) => {
    modelDialog.classList.toggle("model-dragging", on);
    modelDialog.querySelector("#model-dropzone")?.classList.toggle("dragging", on);
  };
  modelDialog.addEventListener("dragenter", (event) => {
    if (!Array.from(event.dataTransfer?.types ?? []).includes("Files")) return;
    event.preventDefault();
    dragDepth++;
    setDrag(true);
  });
  modelDialog.addEventListener("dragover", (event) => {
    if (!Array.from(event.dataTransfer?.types ?? []).includes("Files")) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  });
  modelDialog.addEventListener("dragleave", () => {
    if (dragDepth > 0) dragDepth--;
    if (dragDepth === 0) setDrag(false);
  });
  modelDialog.addEventListener("drop", (event) => {
    dragDepth = 0;
    setDrag(false);
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (!dropped.length) return;
    event.preventDefault();
    event.stopPropagation();
    importModelFromDialog(dropped);
  });
  modelDialog.addEventListener("click", (event) => {
    if (event.target === modelDialog) modelDialog.close();
  });
  return modelDialog;
}

function renderModelDialog() {
  const s = t();
  const zh = lang === "zh";
  const dialog = buildModelDialog();
  const builtinsData = AI_CONTROLLERS.filter((spec) => !spec.imported);
  const totalCount = builtinsData.length + importedModels.length;
  const loadableSpecs = AI_CONTROLLERS.filter((spec) => spec.kind !== "engine");
  const loadedCount = loadableSpecs.filter((spec) => isModelLoaded(spec)).length;
  const loadingCount = loadableSpecs.filter((spec) => isModelLoading(spec)).length;
  const autoCount = loadableSpecs.filter((spec) => isAutoLoadModel(spec.id)).length;

  dialog.querySelector("#model-title").textContent = s.modelTitle;
  dialog.querySelector("#model-drop-prompt").textContent = s.modelDropPrompt;
  dialog.querySelector("#model-hint").textContent = s.modelHint;
  const filesInput = dialog.querySelector("#model-files");
  dialog.querySelector("#model-pick-label").textContent = filesInput?.files?.length
    ? (zh ? `已选 ${filesInput.files.length} 个文件` : `${filesInput.files.length} file(s) selected`)
    : s.modelPick;
  dialog.querySelector("#model-name").placeholder = s.modelNamePlaceholder;
  dialog.querySelector("#model-import").textContent = s.modelImport;

  const summaryPill = dialog.querySelector("#model-summary-pill");
  if (summaryPill) {
    const loadingPart = loadingCount
      ? (zh ? ` · 加载中 ${loadingCount}` : ` · Loading ${loadingCount}`)
      : "";
    summaryPill.textContent = zh
      ? `已加载 ${loadedCount} / ${loadableSpecs.length}${loadingPart} · 启动默认加载 ${autoCount} 个${isDefaultAutoLoadSet() ? "（源仓库默认）" : ""}`
      : `Loaded ${loadedCount}/${loadableSpecs.length}${loadingPart} · Startup auto-load ${autoCount}${isDefaultAutoLoadSet() ? " (Upstream default)" : ""}`;
  }
  const resetAutoBtn = dialog.querySelector("#model-reset-autoload");
  if (resetAutoBtn) {
    resetAutoBtn.textContent = zh ? "恢复源仓库默认" : "Reset defaults";
    resetAutoBtn.disabled = isDefaultAutoLoadSet();
  }

  const tabLabels = {
    all: zh ? `全部 (${totalCount})` : `All (${totalCount})`,
    builtin: zh ? `内置 (${builtinsData.length})` : `Built-in (${builtinsData.length})`,
    imported: zh ? `已导入 (${importedModels.length})` : `Imported (${importedModels.length})`,
  };
  for (const btn of dialog.querySelectorAll("[data-model-tab]")) {
    const key = btn.dataset.modelTab;
    btn.textContent = tabLabels[key];
    btn.setAttribute("aria-selected", String(key === modelDialogTab));
    btn.setAttribute("aria-pressed", String(key === modelDialogTab));
  }

  const importedSection = dialog.querySelector("#model-imported-section");
  const builtinSection = dialog.querySelector("#model-builtin-section");
  const showImported = modelDialogTab === "imported" || (modelDialogTab === "all" && importedModels.length > 0);
  const showBuiltin = modelDialogTab === "all" || modelDialogTab === "builtin";
  importedSection.hidden = !showImported;
  builtinSection.hidden = !showBuiltin;

  dialog.querySelector("#model-imported-title").textContent = `${s.modelImportedTitle} (${importedModels.length})`;
  dialog.querySelector("#model-builtin-title").textContent = `${s.modelBuiltinTitle} (${builtinsData.length})`;

  const makeCard = (spec, metaText, extraAction = null) => {
    const loading = isModelLoading(spec);
    const loaded = !loading && isModelLoaded(spec);
    const row = document.createElement("li");
    row.className = `model-card${loaded ? " is-loaded" : ""}${loading ? " is-loading" : ""}${spec.kind === "engine" ? " is-engine" : ""}`;
    row.dataset.modelCard = spec.id;
    const info = document.createElement("div");
    info.className = "model-card-info";
    const titleRow = document.createElement("div");
    titleRow.className = "model-card-title";
    const name = document.createElement("strong");
    name.textContent = spec.name;
    titleRow.append(name);
    if (spec.upstream) {
      const tag = document.createElement("em");
      tag.className = "model-tag model-tag-upstream";
      tag.textContent = zh ? "源仓库" : "Upstream";
      titleRow.append(tag);
    }
    if (spec.kind !== "engine") {
      const stateDot = document.createElement("em");
      stateDot.className = `model-tag model-state-tag${loading ? " is-loading" : loaded ? " is-loaded" : ""}`;
      stateDot.textContent = loading ? (zh ? "加载中…" : "Loading…") : loaded ? (zh ? "已加载" : "Loaded") : (zh ? "未加载" : "Unloaded");
      titleRow.append(stateDot);
    }
    const meta = document.createElement("span");
    meta.className = "model-card-meta";
    meta.textContent = metaText;
    info.append(titleRow, meta);
    row.append(info);
    const actions = document.createElement("div");
    actions.className = "model-card-actions";
    const autoChip = modelAutoLoadChip(spec);
    if (autoChip) actions.append(autoChip);
    const loadBtn = modelLoadButton(spec, dialog);
    if (loadBtn) actions.append(loadBtn);
    if (extraAction) actions.append(extraAction);
    if (actions.childElementCount) row.append(actions);
    // A loading card carries its own progress bar along the bottom edge, so the
    // library answers "how far along is it?" without a separate overlay.
    if (loading && spec.kind !== "engine") {
      const track = document.createElement("span");
      track.className = "model-card-progress";
      track.setAttribute("role", "progressbar");
      const fill = document.createElement("i");
      fill.className = "model-card-progress-fill";
      track.append(fill);
      row.append(track);
      row.dataset.modelProgress = "1";
      updateCardProgress(row, spec.id);
    }
    return row;
  };

  const list = dialog.querySelector("#model-list");
  list.replaceChildren();
  if (!importedModels.length && modelDialogTab === "imported") {
    const empty = document.createElement("li");
    empty.className = "model-empty";
    empty.textContent = s.modelEmpty;
    list.append(empty);
  }
  for (const entry of importedModels) {
    const size = Number.isFinite(entry.bytes) ? ` · ${s.modelSize(entry.bytes / (1024 * 1024))}` : "";
    const metaText = `${entry.arch}${size} · ${describeModelParameters(entry)}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "model-delete-btn";
    remove.textContent = s.modelDelete;
    remove.addEventListener("click", async () => {
      const accepted = await confirmModelAction({
        title: zh ? `删除导入模型 · ${entry.name}` : `Delete ${entry.name}`,
        body: s.modelDeleteConfirm(entry.name),
        confirmText: s.modelDelete,
        cancelText: zh ? "取消" : "Cancel",
        danger: true,
      });
      if (!accepted) return;
      await unloadModelRuntime(controllerSpec(entry.id) ?? { id: entry.id, name: entry.name, kind: "policy" });
      await deleteImportedModel(entry.id, entry.storage);
      importedModels = importedModels.filter((item) => item.id !== entry.id);
      if (isAutoLoadModel(entry.id)) saveAutoLoadModels(autoLoadModels.filter((x) => x !== entry.id));
      unregisterAiController(entry.id);
      await refreshTasIdentity();
      refreshWatchPickers();
      tasUI?.build();
      renderModelDialog();
      dialog.querySelector("#model-status").textContent = "";
    });
    const spec = controllerSpec(entry.id) ?? { ...entry, kind: "policy" };
    list.append(makeCard(spec, metaText, remove));
  }
  const builtins = dialog.querySelector("#model-builtin-list");
  builtins.replaceChildren(...builtinsData.map((spec) =>
    makeCard(spec, `${describeBuiltinModel(spec)} · ${describeModelParameters(spec)}`)));
}

async function importModelFromDialog(overrideFiles = null) {
  const s = t();
  const zh = lang === "zh";
  const dialog = buildModelDialog();
  const status = dialog.querySelector("#model-status");
  const filesInput = dialog.querySelector("#model-files");
  const nameInput = dialog.querySelector("#model-name");
  const importBtn = dialog.querySelector("#model-import");
  const targetFiles = overrideFiles ?? filesInput.files;
  status.textContent = s.modelImporting;
  if (importBtn) importBtn.disabled = true;
  try {
    const { entries, persisted } = await importModelFiles(targetFiles, nameInput.value.trim(), {
      onProgress: (p) => {
        const pct = Math.min(100, Math.round((p.ratio ?? 0) * 100));
        if (p.stage === "upload") {
          status.textContent = zh ? `正在流式写入本地服务… ${pct}%` : `Streaming to local server… ${pct}%`;
        } else if (p.stage === "server_extract") {
          status.textContent = zh ? "本地服务正在解压校验模型权重…" : "Extracting & verifying weights on disk…";
        } else if (p.stage === "scan") {
          status.textContent = zh ? `正在扫描 HTML 内嵌模型… ${pct}%` : `Scanning HTML bundle… ${pct}%`;
        } else if (p.stage === "decode") {
          status.textContent = zh ? `正在解码 ${p.label ?? "模型"}… ${pct}%` : `Decoding ${p.label ?? "model"}… ${pct}%`;
        } else if (p.stage === "verify") {
          status.textContent = zh ? `正在编译校验 ${p.label ?? "模型"}…` : `Verifying ${p.label ?? "model"}…`;
        }
      },
    });
    const addedNames = [];
    for (const entry of entries) {
      if (!persisted) status.textContent = zh ? `正在写入模型库：${entry.name}…` : `Saving ${entry.name}…`;
      const metadata = persisted ? entry : await saveImportedModel(entry);
      await loadImportedPolicies(policies, HybridPolicy, [metadata]);
      importedModels = importedModels.filter((item) => item.id !== metadata.id).concat(metadata);
      addedNames.push(metadata.name);
    }
    await refreshTasIdentity();
    refreshWatchPickers();
    tasUI?.build();
    renderModelDialog();
    dialog.querySelector("#model-status").textContent = s.modelImported(addedNames.join("、"));
    filesInput.value = "";
    nameInput.value = "";
  } catch (error) {
    status.textContent = s.modelImportFailed(error?.message ?? String(error));
  } finally {
    if (importBtn) importBtn.disabled = false;
  }
}

function openModelLibrary() {
  renderModelDialog();
  const dialog = buildModelDialog();
  if (!dialog.open) dialog.showModal();
}

/** Keep the address bar in sync with the active mode so a reload (or a
 *  shared link) lands on the same surface instead of always Watch. */
function syncModeUrl(next) {  try {
    const url = new URL(location.href);
    url.searchParams.delete("tas");
    url.searchParams.delete("play");
    if (next === "tas") url.searchParams.set("tas", "1");
    else if (next === "play") url.searchParams.set("play", "1");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
  } catch {
    // file:// or a sandboxed frame may reject history updates; the mode still works.
  }
}

function applyLanguage() {
  const s = t();
  document.documentElement.lang = s.htmlLang;
  langToggle.textContent = s.langToggleLabel;
  langToggle.setAttribute("aria-label", s.langToggleAria);
  helpToggle.textContent = s.helpButton;
  helpToggle.setAttribute("aria-label", s.helpTitle);
  helpToggle.hidden = mode === "tas";
  if (modelLibraryButton) {
    modelLibraryButton.textContent = s.modelLibrary;
    modelLibraryButton.setAttribute("aria-label", s.modelLibraryAria);
  }
  renderHelpDialog(s);
  watchButton.textContent = s.modeWatch;
  playButton.textContent = s.modePlay;
  watchLeftLabel.textContent = s.watchLeftLabel;
  watchRightLabel.textContent = s.watchRightLabel;
  playOpponentLabel.textContent = s.opponentLabel;
  rerollButton.textContent = s.reroll;
  resetScoreButton.textContent = s.resetScore;
  syncInstantTurnButton();
  syncForwardAlignmentControl();
  syncReactionDelayControl();
  syncOpeningDelayControl();
  syncPickers();
  touchControls.setLabels(s.touchControls);
  orientationTitle.textContent = s.orientationTitle;
  orientationBody.textContent = s.orientationBody;
  syncRecordControls();
  syncFullscreenButton();
  syncPauseButton();
  syncSoundButton();
  updateScoreboard();
  updateWatchEvalCard(true);
  tasUI?.setLanguage(lang);
}

let mode = "watch";
let instantTurn = true;
try {
  const savedInstantTurn = localStorage.getItem(INSTANT_TURN_STORAGE_KEY);
  instantTurn = savedInstantTurn === null ? true : savedInstantTurn === "1";
} catch { /* Default stays on when browser storage is unavailable. */ }
let handle = null;
let paused = false;
let currentRound = 1;
let frozen = false;
let roundFrames = 0;
let killfieldDelayFrames = 0;
let previousRenderState = null;
let tasSession = null;
let tasUI = null;
let tasParked = null;
let tasIdentity = null;
let tasDrafts = null;
let tasDraftTimer = null;
let tasAutosaveInFlight = false;
let tasProjects = null;
let tasProject = {};
let tasProjectWrite = Promise.resolve();
let tasSaveGeneration = 0;
let tasSavedGeneration = 0;
const tasProjectKey = 'killfield-tas-active-project-v1';
const autoRecordKey = 'killfield-watch-play-auto-record-v1';

let currentSeed = 0;
let matchRecorder = null;
let recordStartManual = false;
let recordClockSecond = -1;
let recordNoticeState = null;
let pendingTasProjectId = null;
let tasStartupLoading = false;
let autoRecord = false;
try { autoRecord = localStorage.getItem(autoRecordKey) === '1'; } catch { /* Default off. */ }

function rememberTasProject(id) {
  try { localStorage.setItem(tasProjectKey, id ?? ''); } catch { /* Local project listing is still available. */ }
}

function currentTasProject() {
  return {
    ...tasProject,
    title: tasProject.title || (tasStartupLoading
      ? (lang === 'zh' ? '正在加载工程…' : 'Loading project…')
      : (lang === 'zh' ? '未命名工程' : 'Untitled project')),
  };
}

function saveTasProject(title) {
  const current = tasProject;
  const project = tasSession.exportProject();
  const actionCache = tasSession.exportActionCache();
  const generation = tasSaveGeneration;
  const pending = tasProjectWrite.catch(() => {}).then(async () => {
    const name = title?.trim() || current.title || (lang === 'zh' ? '未命名工程' : 'Untitled project');
    const saved = await tasProjects.save({ id: current.id, title: name, project, actionCache });
    if (saved?.id && actionCache) {
      tasIntentCache?.saveActionCache?.(saved.id, actionCache).catch(() => {});
    }
    Object.assign(current, saved);
    if (current === tasProject) {
      rememberTasProject(saved.id);
      tasSavedGeneration = generation;
      if (generation === tasSaveGeneration) tasUI.unsaved = false;
    }
    return saved;
  });
  tasProjectWrite = pending;
  return pending;
}

async function saveTasBeforeSwitch() {
  if (tasUI.unsaved || tasSaveGeneration !== tasSavedGeneration ||
      (!tasProject.id && tasSession.maps.some(map => map.length))) await saveTasProject();
}

async function createNamedTasProject(config, title) {
  await saveTasBeforeSwitch();
  await ensureControllersReady(config?.controllers);
  tasSession.beginTransaction('new project');
  let saved;
  try {
    await tasSession.newProject(config, { clearSlots: true });
    // Omit the old ID. Keep its document and slots available in Projects.
    saved = await tasProjects.save({
      title, project: tasSession.exportProject(), actionCache: tasSession.exportActionCache(),
    });
  } catch (error) {
    await tasSession.cancelTransaction();
    throw error;
  }
  tasSession.endTransaction();
  tasSession.resetHistory();
  tasProject = saved;
  tasSavedGeneration = tasSaveGeneration;
  clearTimeout(tasDraftTimer);
  tasDraftTimer = null;
  rememberTasProject(saved.id);
  return tasSession;
}

function abortTasLoad(openLibrary = false) {
  tasLoadOpenLibraryAfterAbort = openLibrary;
  if (tasLoadController) {
    try { tasLoadController.abort(Object.assign(new Error("Load cancelled"), { name: "AbortError" })); } catch {}
  }
}

async function loadTasProject(id, options = {}) {
  const zh = lang === "zh";
  const controller = new AbortController();
  const prevController = tasLoadController;
  tasLoadController = controller;
  tasLoadOpenLibraryAfterAbort = false;
  const externalSignal = options.signal;
  const forwardAbort = () => controller.abort(externalSignal?.reason);
  externalSignal?.addEventListener?.("abort", forwardAbort, { once: true });
  const signal = controller.signal;
  const allowSwitch = options.allowSwitch !== false;
  const onCancel = () => abortTasLoad(false);
  const onProjects = allowSwitch ? () => abortTasLoad(true) : null;
  const titleHint = options.title || "";
  const heading = (name) => name
    ? (zh ? `正在加载工程「${name}」` : `Loading “${name}”`)
    : (zh ? "正在加载工程…" : "Loading project…");

  showStageLoader({
    title: heading(titleHint),
    detail: zh ? "正在读取工程文件…" : "Reading project file…",
    hint: zh ? "可随时取消，或直接切换到其他工程 / 模式。" : "You can cancel anytime or switch projects / modes.",
    progress: null,
    cancelLabel: zh ? "取消加载" : "Cancel",
    onCancel,
    projectsLabel: zh ? "切换工程" : "Switch project",
    onProjects,
  });

  let loadedOk = false;
  try {
    const { project, actionCache: diskActionCache, ...metadata } = await tasProjects.open(id);
    throwIfSeekCancelled(signal);
    let actionCache = diskActionCache;
    if (!actionCache?.maps?.length && tasIntentCache) {
      // IndexedDB is an optional acceleration path. A blocked browser cache
      // must not keep the editor busy or delay a usable disk cache.
      let cacheTimer;
      try {
        actionCache = await Promise.race([
          tasIntentCache.loadActionCache(id).catch(() => null),
          new Promise(resolve => { cacheTimer = setTimeout(() => resolve(null), 250); }),
        ]);
      } finally {
        clearTimeout(cacheTimer);
      }
      throwIfSeekCancelled(signal);
    }
    const projectTitle = metadata.title || titleHint;
    const totalFrames = (project?.maps ?? []).reduce((sum, m) => sum + (m?.inputs?.length ?? 0), 0);
    const hasCache = !!(actionCache?.maps?.some?.(m => m && m.frames > 0));

    await ensureProjectControllersReady(project, {
      signal,
      onProgress: (info) => {
        if (signal.aborted) return;
        const formatted = formatModelProgress(info);
        showStageLoader({
          title: heading(projectTitle),
          detail: formatted.detail,
          hint: zh
            ? "重型模型仅首次载入时读取，载入完成后可随时无缝切换。"
            : "Heavy models load once on demand and remain ready afterward.",
          progress: formatted.progress,
          cancelLabel: zh ? "取消加载" : "Cancel",
          onCancel,
          projectsLabel: zh ? "切换工程" : "Switch project",
          onProjects,
        });
      },
    });
    throwIfSeekCancelled(signal);

    showStageLoader({
      title: heading(projectTitle),
      detail: totalFrames
        ? (zh ? `正在准备演算 ${totalFrames} 帧…` : `Preparing ${totalFrames} frames…`)
        : (zh ? "正在初始化工程…" : "Initializing project…"),
      hint: hasCache
        ? (zh ? "命中帧动作缓存，正在极速重建时间轴。" : "Action cache found — rebuilding timeline rapidly.")
        : (zh ? "首次加载未缓存工程需逐帧演算，完成后将自动写入缓存、下次秒开。" : "First load builds frame cache automatically so future loads are instant."),
      progress: 0.04,
      cancelLabel: zh ? "取消加载" : "Cancel",
      onCancel,
      projectsLabel: zh ? "切换工程" : "Switch project",
      onProjects,
    });

    cancelTasAdvisoryWorker();
    await tasSession.importProjectAsync(project, {
      ...options,
      signal,
      actionCache,
      onProgress: (at, goal) => {
        options.onProgress?.(at, goal);
        if (signal.aborted) return;
        const denom = Math.max(1, goal || totalFrames || at || 1);
        const ratio = Math.min(1, at / denom);
        const pct = Math.min(100, Math.round(ratio * 100));
        showStageLoader({
          title: heading(projectTitle),
          detail: hasCache
            ? (zh ? `正在快速载入缓存帧 · ${at} / ${denom} 帧 (${pct}%)` : `Loading cached frames · ${at} / ${denom} (${pct}%)`)
            : (zh ? `正在演算时间轴 · 第 ${at} / ${denom} 帧 (${pct}%)` : `Compiling timeline · frame ${at} / ${denom} (${pct}%)`),
          hint: hasCache
            ? (zh ? "命中帧动作缓存，即将就绪。" : "Action cache hit — almost ready.")
            : (zh ? "首次加载完成后自动写入缓存，下次打开秒开；也可点下方取消或切换工程。" : "Cache saves automatically once done so future opens are instant."),
          progress: ratio,
          cancelLabel: zh ? "取消加载" : "Cancel",
          onCancel,
          projectsLabel: zh ? "切换工程" : "Switch project",
          onProjects,
        });
      },
    });
    tasSession.resetHistory();
    tasProject = metadata;
    clearTimeout(tasDraftTimer);
    tasDraftTimer = null;
    tasSavedGeneration = tasSaveGeneration;
    rememberTasProject(id);
    // Persist the optional browser cache without holding the loading overlay open.
    const builtCache = tasSession.exportActionCache();
    if (builtCache?.maps?.length) {
      tasIntentCache?.saveActionCache?.(id, builtCache).catch(() => {});
    }
    // 若磁盘工程 JSON 尚缺 actionCache，也在加载完成后稳健回填一次（等待 busy 解除再写，不丢弃）。
    if (!diskActionCache && builtCache?.maps?.length) {
      const loadedProject = tasProject;
      const loadedGeneration = tasSaveGeneration;
      const tryBackfill = (attemptsLeft = 8) => {
        if (tasProject !== loadedProject || tasSaveGeneration !== loadedGeneration) return;
        if (!tasSession || tasSession.busy || tasUI?.busy) {
          if (attemptsLeft > 0) setTimeout(() => tryBackfill(attemptsLeft - 1), 120);
          return;
        }
        saveTasProject().catch((error) => console.warn('Background actionCache backfill failed', error));
      };
      setTimeout(() => tryBackfill(), 100);
    }
    loadedOk = true;
  } finally {
    externalSignal?.removeEventListener?.("abort", forwardAbort);
    if (tasLoadController === controller) tasLoadController = prevController;
    if (!options.keepLoaderOnSuccess || !loadedOk) hideStageLoader();
  }
}

async function initializeTasProject() {
  tasStartupLoading = true;
  tasUI.beginStartupViewportRestore();
  tasUI.busy = true;
  let loadedSavedProject = false;
  let keepRecoveryLoader = false;
  const zh = lang === 'zh';
  try {
    await tasUI.create();
    // Paint the initial blank arena without resetting advisory state a second time.
    draw(renderBuffer(), activeTankColors(), previousRenderState, 1, null, renderer, null, null);
    updateScoreboard();
    tasPaintDirty = false;
    tasUI.refresh();

    const requested = pendingTasProjectId;
    pendingTasProjectId = null;
    let lastId = '';
    try { lastId = localStorage.getItem(tasProjectKey) || ''; } catch { /* Use the latest project. */ }
    const preferredId = requested || lastId;

    let listing = await tasProjects.list();
    if (preferredId && listing.mode !== 'disk' && !listing.projects.some(project => !project.error && project.id === preferredId)) {
      // Transient disk hiccup during rapid reload: retry listing once before falling back.
      await new Promise(resolve => setTimeout(resolve, 200));
      try { listing = await tasProjects.list(); } catch { /* keep earlier listing */ }
    }
    const available = listing.projects.filter(project => !project.error);
    let last = (requested && available.find(project => project.id === requested))
      ?? available.find(project => project.id === lastId) ?? available[0] ?? null;
    if (!last && preferredId && listing.mode !== 'disk') {
      last = { id: preferredId, title: '' };
    }
    if (last) {
      let lastLoadError = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 220));
          await loadTasProject(last.id, { title: last.title, keepLoaderOnSuccess: true });
          loadedSavedProject = true;
          lastLoadError = null;
          break;
        } catch (err) {
          lastLoadError = err;
          if (err?.name === 'AbortError' || attempt === 1) break;
        }
      }
      if (lastLoadError) {
        if (lastLoadError?.name === 'AbortError') throw lastLoadError;
        console.error('Could not open the saved TAS project after retry', lastLoadError);
        const label = last.title ? (zh ? `「${last.title}」` : `“${last.title}”`) : (zh ? '上次工程' : 'saved project');
        tasUI.status(lastLoadError.message ?? String(lastLoadError), true);
        keepRecoveryLoader = true;
        showStageLoader({
          title: zh ? `未能载入${label}` : `Could not load ${label}`,
          detail: lastLoadError.message ?? String(lastLoadError),
          hint: zh ? '可能是连续刷新导致的临时连接中断，可重试加载或切换其他工程。' : 'A rapid reload may have interrupted loading. Retry or choose another project.',
          progress: 0,
          projectsLabel: zh ? '重试加载' : 'Retry',
          onProjects: () => {
            if (tasUI.busy) return;
            hideStageLoader();
            tasUI.busy = true;
            tasStartupLoading = true;
            loadTasProject(last.id, { title: last.title, keepLoaderOnSuccess: true })
              .then(() => {
                tasUI.setSession(tasSession);
                draw(renderBuffer(), activeTankColors(), null, 1, null, renderer, null, null);
                updateScoreboard();
                tasPaintDirty = false;
                tasStartupLoading = false;
                tasUI.busy = false;
                tasUI.finishStartupViewportRestore({ animateEnter: true });
                hideStageLoader();
                if (mode === 'tas') tasUI.focusEditor('timeline');
              })
              .catch((retryError) => {
                tasStartupLoading = false;
                tasUI.busy = false;
                tasUI.status(retryError?.message ?? String(retryError), true);
                tasUI.refresh();
              });
          },
          cancelLabel: zh ? '进入空白工程' : 'Blank project',
          onCancel: () => {
            hideStageLoader();
            tasUI.focusEditor('timeline');
          },
        });
      }
    } else {
      const old = (await tasDrafts.list()).find(review => !review.error &&
        (!review.archive || review.reason?.startsWith('关闭页面前')));
      if (old) {
        const record = await tasDrafts.read(old.id);
        await ensureProjectControllersReady(record.project, { showLoader: true });
        await tasSession.importProjectAsync(record.project, { actionCache: record.actionCache });
        tasSession.resetHistory();
        tasProject = { title: zh ? '恢复的工程' : 'Recovered project' };
        loadedSavedProject = true;
        scheduleTasSave();
      }
    }
    tasUI.setSession(tasSession);
    if (loadedSavedProject) {
      // Paint the real loaded arena BEFORE dismissing the frosted stage loader so
      // the loaded maze emerges smoothly as the loader fades out.
      draw(renderBuffer(), activeTankColors(), null, 1, null, renderer, null, null);
      updateScoreboard();
      tasPaintDirty = false;
    }
  } catch (error) {
    if (error?.name === 'AbortError') {
      tasUI.status(zh ? '已取消工程加载，当前为空白工程，可随时打开工程列表。' : 'Project load cancelled. Ready on a blank project.');
    } else {
      console.error('Could not open the saved TAS project', error);
      tasUI.status(error.message, true);
    }
  } finally {
    const openLibrary = tasLoadOpenLibraryAfterAbort;
    tasLoadOpenLibraryAfterAbort = false;
    tasStartupLoading = false;
    tasUI.busy = false;
    if (!loadedSavedProject) tasPaintDirty = true;
    tasUI.finishStartupViewportRestore({ animateEnter: loadedSavedProject });
    if (!keepRecoveryLoader) hideStageLoader();
    if (mode === 'tas') {
      if (openLibrary) tasUI.openProjectDialog?.();
      else if (!keepRecoveryLoader) tasUI.focusEditor('timeline');
    }
  }
}

function persistTasDraft(reason, options = {}) {
  if (!tasSession) return Promise.resolve(null);
  // exportProject happens now, before an asynchronous write or later edit.
  return tasDrafts.save(tasSession.exportProject(), reason, {
    ...options, actionCache: tasSession.exportActionCache(),
  });
}

// ------------------------------------------------ Watch / Play match recording
// A recording always starts on frame zero of a fresh engine session; a TAS
// project stores inputs only, so joining an already-running match would not be
// reproducible. Every AI seat is written as an action override and the human
// seat keeps its time-weighted strengths, trigger edges and instant-turn snap.

function recordingTitle(meta) {
  const left = CONTROLLER_NAMES[meta.controllers[0]] ?? meta.controllers[0];
  const right = meta.controllers[1] === 'manual'
    ? t().nameYou : (CONTROLLER_NAMES[meta.controllers[1]] ?? meta.controllers[1]);
  const now = new Date();
  const pad = value => String(value).padStart(2, '0');
  // The date folder already separates days; the project name keeps both
  // opponents and the exact local creation time.
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  return `${left} vs ${right} · ${stamp}`;
}

function startMatchRecording(manual = false) {
  if (mode === 'tas' || handle === null || !tasIdentity) return;
  // V7 对局由另一套运行时驱动，没有 kf_tas_* 可导出逐帧动作，暂不支持录制。
  if (wasm !== tasWasm) return;
  hideRecordNotice();
  const play = mode === 'play';
  const controllers = play ? [playOpponentSelect.value, 'manual'] : seatController.slice();
  matchRecorder = new MatchRecorder({
    identity: tasIdentity,
    config: {
      seed: currentSeed, controllers,
      // Play draws the human red and the opponent black; Watch keeps seat 0 red.
      // Persist the on-screen pairing so TAS opens with the same colours.
      roles: [0, 1].map(seat => roleForSeat(seat)),
    },
    meta: play
      ? {
        mode: 'play', controllers, opponent: controllers[0],
        openingDelaySeconds: openingDelayApplies() ? openingDelaySeconds : 0,
        delayFrames: reactionDelayFrames,
      }
      : { mode: 'watch', controllers },
  });
  matchRecorder.manual = manual;
  if (paused) matchRecorder.pause();
  recordClockSecond = -1;
  syncRecordControls();
}

function finalizeMatchRecording({ reason = 'switch' } = {}) {
  const recorder = matchRecorder;
  if (!recorder) return null;
  matchRecorder = null;
  const project = recorder.finish();
  syncRecordControls();
  if (!project) return null;
  const record = {
    project, meta: recorder.meta, winners: recorder.winners.slice(),
    title: recordingTitle(recorder.meta),
  };
  // Every outcome is saved automatically; the notice next to the button is the
  // only place to act on it, and the next recording removes it.
  if (reason !== 'pagehide') {
    recordNoticeState = { record, saved: false, error: null };
    renderRecordNotice();
  }
  saveRecording(record).then(
    () => {
      if (recordNoticeState?.record !== record) return;
      recordNoticeState.saved = true;
      renderRecordNotice();
    },
    (error) => {
      console.error('Match recording save failed', error);
      if (recordNoticeState?.record !== record) return;
      recordNoticeState.error = t().recordSaveFailed(error.message ?? String(error));
      renderRecordNotice();
    },
  );
  return record;
}

async function saveRecording(record) {
  const name = (record.title || 'Killfield').slice(0, 120);
  const saved = record.id
    ? await tasProjects.save({ id: record.id, title: name, project: record.project })
    : await tasProjects.save({ title: name, project: record.project });
  record.id = saved.id;
  record.title = name;
  return saved;
}

function hideRecordNotice() {
  recordNoticeState = null;
  renderRecordNotice();
}

function renderRecordNotice() {
  const s = t();
  const state = recordNoticeState;
  recordNotice.hidden = !state || mode === 'tas';
  if (!state) return;
  if (state.error) {
    recordNoticeText.textContent = state.error;
    recordNoticeText.classList.add('error');
  } else if (state.saved) {
    const frames = state.record.project.maps.reduce((total, map) => total + map.inputs.length, 0);
    recordNoticeText.textContent = `${s.recordSavedAuto} · ${frames} ${s.framesUnit}`;
    recordNoticeText.classList.remove('error');
  } else {
    recordNoticeText.textContent = s.recordSaving;
    recordNoticeText.classList.remove('error');
  }
  recordNoticeOpen.textContent = s.recordOpen;
  recordNoticeDelete.textContent = s.recordDelete;
  recordNoticeOpen.disabled = !state.saved || !state.record.id;
  recordNoticeDelete.disabled = !state.saved || !state.record.id;
}

async function deleteRecordNotice() {
  const state = recordNoticeState;
  if (!state?.record?.id) { hideRecordNotice(); return; }
  recordNoticeDelete.disabled = true;
  try {
    await tasProjects.delete(state.record.id);
    hideRecordNotice();
  } catch (error) {
    state.error = t().recordDeleteFailed(error.message ?? String(error));
    renderRecordNotice();
  }
}

function openRecordInTas(id) {
  if (!id) return;
  hideRecordNotice();
  pendingTasProjectId = id;
  setMode('tas');
}

function syncRecordControls() {
  const s = t();
  const inTas = mode === 'tas';
  const v7Match = !inTas && v7Seats.length > 0;
  recordButton.hidden = inTas || v7Match;
  autoRecordField.hidden = inTas || v7Match;
  autoRecordInput.checked = autoRecord;
  autoRecordLabel.textContent = s.autoRecord;
  autoRecordField.title = s.autoRecordHint;
  const recording = !!matchRecorder;
  recordButton.classList.toggle('recording', recording);
  recordButton.classList.toggle('paused', recording && paused);
  if (recording) {
    const total = Math.max(0, Math.floor(matchRecorder.elapsed() / 1000));
    const clock = `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
    recordLabel.textContent = `${paused ? s.recordPaused : s.recording} ${clock}`;
    recordButton.title = paused ? s.recordPausedHint : s.recordingHint;
    recordButton.setAttribute('aria-label', recordButton.title);
  } else {
    recordLabel.textContent = s.record;
    recordButton.title = s.recordHint;
    recordButton.setAttribute('aria-label', s.recordHint);
  }
  renderRecordNotice();
}

function syncRecordClock() {
  if (!matchRecorder) return;
  const second = Math.floor(matchRecorder.elapsed() / 1000);
  if (second === recordClockSecond) return;
  recordClockSecond = second;
  syncRecordControls();
}

function toggleMatchRecording() {
  if (mode === 'tas') return;
  if (matchRecorder) {
    finalizeMatchRecording({ reason: 'stop' });
    return;
  }
  // Auto-pause on recording start so AI never acts before the user is ready.
  // In Play mode, pressing any move/fire key immediately unpauses and executes;
  // in Watch mode, press G or Play when ready.
  recordStartManual = true;
  paused = true;
  syncPauseButton();
  updateScoreboard();
  newGame();
}

function scheduleTasSave() {
  tasSaveGeneration++;
  tasWarmDone = false;
  queueTasAutosave();
}

function queueTasAutosave() {
  if (tasDraftTimer !== null || tasAutosaveInFlight) return;
  tasDraftTimer = setTimeout(async () => {
    tasDraftTimer = null;
    if (!tasSession) return;
    if (tasUI.busy || tasSession.busy || tasUI.timelineScrolling || tasUI.middleTimelineScrolling) { queueTasAutosave(); return; }
    if (tasSavedGeneration === tasSaveGeneration && !tasUI.unsaved) return;
    const current = tasProject;
    const generation = tasSaveGeneration;
    tasAutosaveInFlight = true;
    try {
      await saveTasProject();
    } catch (error) {
      console.error('TAS project autosave failed', error);
      tasUI?.status(error.message, true);
      if (current === tasProject && !tasUI.busy && !tasSession.busy) {
        try { await persistTasDraft('自动保存 / Autosave', { archive: false }); }
        catch (draftError) {
          console.error('TAS draft recovery save failed', draftError);
          tasUI?.status(draftError.message, true);
        }
      }
    } finally {
      tasAutosaveInFlight = false;
      if (generation !== tasSaveGeneration) queueTasAutosave();
    }
  }, tasUI?.recording ? 1500 : 500);
}
/** Watch-mode controller assignment per seat, refreshed by newGame(). */
let seatController = ["hybrid", "laika"];
/** Seats a Hybrid policy must drive this tick — see driveHybridSeats(). */
let hybridSeats = [];
/** One pending-action queue per Hybrid seat, for the Play-mode opponent
 *  delay — mirrors kf_set_mpc_delay's semantics for Killfield exactly, since
 *  the engine has no equivalent hook for a JS-driven seat. */
let hybridQueues = {};
let fableRuntime = null;
const statefulRuntime = new StatefulControllers(
  controller => policyForController(policies, controller),
  () => renderBuffer(),
  // Watch mode live WDL evaluation runs 100% off-thread in the advisory Web Worker so
  // playing AIs never pay main-thread head/eval overhead and EVERY matchup is supported.
  () => ({ seed: matchSeed, heads: false }),
);
// 操作辅助独立的影子控制器运行时：持续观察整局真实帧与实际动作，按需开启 heads: true 获取 T0.5 / T0.8r2 WDL 胜率评估。
let intentFableRuntime = null;
const intentStatefulRuntime = new StatefulControllers(controller => policyForController(policies, controller), () => renderBuffer(), () => ({ seed: matchSeed, heads: true }));

const watchEvalTitle = document.getElementById("watch-eval-title");
const watchEvalSource = document.getElementById("watch-eval-source");
const watchEvalModelSelect = document.getElementById("watch-eval-model");
const watchEvalModelPicker = watchEvalModelSelect?.closest("[data-theme-picker]");
const watchEvalModelLabel = document.getElementById("watch-eval-model-label");
const watchEvalModelMenu = document.getElementById("watch-eval-model-menu");
const watchEvalToggleBtn = document.getElementById("watch-eval-toggle");
const watchEvalRed = document.getElementById("watch-eval-red");
const watchEvalDraw = document.getElementById("watch-eval-draw");
const watchEvalBlack = document.getElementById("watch-eval-black");
const watchEvalLeft = document.getElementById("watch-eval-left");
const watchEvalMid = document.getElementById("watch-eval-mid");
const watchEvalRight = document.getElementById("watch-eval-right");
let lastWatchEvalStamp = "";
let watchEvalEnabled = false;
let watchEvalModel = "t05";
try {
  const savedModel = normalizeControllerId(localStorage.getItem(WATCH_EVAL_MODEL_KEY));
  if (savedModel) watchEvalModel = savedModel;
  const savedOn = localStorage.getItem(WATCH_EVAL_ENABLED_KEY);
  if (savedOn === "1" || savedOn === "true") {
    watchEvalEnabled = isAutoLoadModel(watchEvalModel);
  }
} catch { /* non-fatal */ }
let watchEvalSessionId = 0;
let watchEvalBusy = false;
let watchEvalLastPost = 0;
let watchEvalPendingFrames = [];
let watchEvalResult = null; // { source, round, eval }
let watchEvalError = "";

function evalCapableModels() {
  return AI_CONTROLLERS.filter((spec) => hasEvalHeadController(spec.id) && observerAssetUrls(spec.id));
}

function syncWatchEvalModelPicker() {
  if (!watchEvalModelSelect) return;
  const models = evalCapableModels();
  if (!models.some((m) => m.id === watchEvalModel)) {
    watchEvalModel = models.find((m) => m.id === "t05")?.id ?? models[0]?.id ?? "t05";
  }
  const sig = models.map((m) => `${m.id}:${m.name}`).join("|");
  const disabled = !watchEvalEnabled || !models.length;
  const label = lang === "zh" ? "评估 AI" : "Evaluation model";
  const choicesChanged = watchEvalModelSelect.dataset.sig !== sig;
  const needsSync = choicesChanged || watchEvalModelSelect.value !== watchEvalModel
    || watchEvalModelSelect.disabled !== disabled || watchEvalModelLabel.textContent !== label;
  if (!needsSync) return;
  if (choicesChanged) {
    watchEvalModelSelect.dataset.sig = sig;
    watchEvalModelSelect.replaceChildren(...models.map((m) => {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.name;
      return opt;
    }));
    watchEvalModelMenu.replaceChildren(...models.map((m) => {
      const option = document.createElement("button");
      option.type = "button";
      option.setAttribute("role", "option");
      option.dataset.value = m.id;
      option.textContent = m.name;
      return option;
    }));
  }
  if (watchEvalModelSelect.value !== watchEvalModel) watchEvalModelSelect.value = watchEvalModel;
  watchEvalModelSelect.disabled = disabled;
  watchEvalModelLabel.textContent = label;
  syncPickers(watchEvalModelPicker);
}

function extractWatchFrame(buf, frameIdx, executedAction = -1) {
  const nWalls = buf[5] | 0;
  const nTanks = buf[6] | 0;
  const nBullets = buf[7] | 0;
  const tankBase = HEADER + nWalls * 4;
  const bulletBase = tankBase + nTanks * 6;
  const tanks = [0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < nTanks; i++) {
    const o = tankBase + i * 6;
    const seat = buf[o + 4] | 0;
    if (seat === 0 || seat === 1) {
      const dst = seat * 4;
      tanks[dst] = buf[o];
      tanks[dst + 1] = buf[o + 1];
      tanks[dst + 2] = buf[o + 2];
      tanks[dst + 3] = buf[o + 3];
    }
  }
  const bullets = [];
  for (let i = 0; i < nBullets; i++) {
    bullets.push(buf[bulletBase + i * 2], buf[bulletBase + i * 2 + 1]);
  }
  return { frame: frameIdx, frozen: buf[14] > 0.5, tanks, bullets, executedAction };
}

function stopWatchEvalWorker() {
  watchEvalSessionId++;
  watchEvalBusy = false;
  watchEvalPendingFrames = [];
  watchEvalResult = null;
  watchEvalError = "";
  if (tasAdvisoryWorker) {
    try { tasAdvisoryWorker.postMessage({ type: "watch_stop" }); } catch {}
  }
}

function flushWatchEvalFrames() {
  if (!watchEvalEnabled || mode !== "watch" || watchEvalBusy || !watchEvalPendingFrames.length) return;
  const worker = ensureAdvisoryWorker();
  if (!worker) return;
  const frames = watchEvalPendingFrames;
  watchEvalPendingFrames = [];
  watchEvalBusy = true;
  watchEvalLastPost = performance.now();
  worker.postMessage({ type: "watch_frames", sessionId: watchEvalSessionId, frames });
}

function resetWatchEvalSession() {
  watchEvalSessionId++;
  watchEvalBusy = false;
  watchEvalPendingFrames = [];
  watchEvalResult = null;
  watchEvalError = "";
  syncWatchEvalModelPicker();
  if (mode !== "watch" || !watchEvalEnabled || handle === null) {
    if (tasAdvisoryWorker) {
      try { tasAdvisoryWorker.postMessage({ type: "watch_stop" }); } catch {}
    }
    updateWatchEvalCard(true);
    return;
  }
  const worker = ensureAdvisoryWorker();
  if (!worker || !ensureWorkerModelInit(worker, watchEvalModel)) {
    updateWatchEvalCard(true);
    return;
  }
  const buf = renderBuffer();
  const nWalls = buf[5] | 0;
  const walls = [];
  for (let i = 0; i < nWalls; i++) {
    const o = HEADER + i * 4;
    walls.push([buf[o], buf[o + 1], buf[o + 2], buf[o + 3]]);
  }
  watchEvalBusy = true;
  watchEvalLastPost = performance.now();
  worker.postMessage({
    type: "watch_reset",
    sessionId: watchEvalSessionId,
    source: watchEvalModel,
    seed: currentSeed,
    round: buf[9] | 0,
    mazeW: buf[0] | 0,
    mazeH: buf[1] | 0,
    walls,
    frame: extractWatchFrame(buf, roundFrames, -1),
  });
  updateWatchEvalCard(true);
}

function feedWatchEvalFrame(buf, flags) {
  if (mode !== "watch" || !watchEvalEnabled || handle === null) return;
  if (flags & 1) {
    resetWatchEvalSession();
    return;
  }
  let act0 = -1;
  if (typeof wasm?.kf_tas_actions === "function") {
    const m0 = wasm.kf_tas_actions(handle) & 255;
    if (m0 !== 255) act0 = r21MaskToAction(m0);
  }
  watchEvalPendingFrames.push(extractWatchFrame(buf, roundFrames, act0));
  if (!watchEvalBusy && (watchEvalPendingFrames.length >= 4 || performance.now() - watchEvalLastPost >= 160 || roundFrames <= 1)) {
    flushWatchEvalFrames();
  }
}

watchEvalToggleBtn?.addEventListener("click", () => {
  watchEvalEnabled = !watchEvalEnabled;
  try { localStorage.setItem(WATCH_EVAL_ENABLED_KEY, watchEvalEnabled ? "1" : "0"); } catch {}
  resetWatchEvalSession();
});

watchEvalModelSelect?.addEventListener("change", () => {
  watchEvalModel = watchEvalModelSelect.value;
  try { localStorage.setItem(WATCH_EVAL_MODEL_KEY, watchEvalModel); } catch {}
  if (watchEvalEnabled) resetWatchEvalSession();
  else updateWatchEvalCard(true);
});

function saveMatchAiSelections() {
  try {
    localStorage.setItem(WATCH_AI_STORAGE_KEY, JSON.stringify(controllerSelects.map((s) => s.value)));
    localStorage.setItem(PLAY_OPPONENT_STORAGE_KEY, playOpponentSelect.value);
  } catch { /* non-fatal */ }
}

function restoreMatchAiSelections() {
  try {
    const rawWatch = localStorage.getItem(WATCH_AI_STORAGE_KEY);
    if (rawWatch) {
      const pair = JSON.parse(rawWatch);
      if (Array.isArray(pair) && pair.length === 2) {
        pair.forEach((rawId, i) => {
          const id = normalizeControllerId(rawId);
          if (id && Object.hasOwn(CONTROLLER_NAMES, id)) controllerSelects[i].value = id;
        });
      }
    }
    const rawPlay = normalizeControllerId(localStorage.getItem(PLAY_OPPONENT_STORAGE_KEY));
    if (rawPlay && Object.hasOwn(CONTROLLER_NAMES, rawPlay)) {
      playOpponentSelect.value = rawPlay;
    }
  } catch { /* ignore invalid saved values */ }
}

function updateWatchEvalCard(force = false) {
  if (mode !== "watch" || !watchEvalTitle) return;
  const zh = lang === "zh";
  syncWatchEvalModelPicker();
  if (watchEvalToggleBtn) {
    watchEvalToggleBtn.setAttribute("aria-pressed", String(watchEvalEnabled));
    watchEvalToggleBtn.textContent = watchEvalEnabled
      ? (zh ? "评估 开" : "Eval On")
      : (zh ? "评估 关" : "Eval Off");
  }
  const evalObj = watchEvalEnabled ? watchEvalResult?.eval : null;
  const refName = CONTROLLER_NAMES[watchEvalResult?.source ?? watchEvalModel] ?? watchEvalModel;

  let title;
  let srcText;
  let rPct;
  let dPct;
  let bPct;
  let leftText;
  let midText;
  let rightText;

  if (watchEvalEnabled && evalObj && Number.isFinite(evalObj.win) && Number.isFinite(evalObj.loss)) {
    const redWin = Math.max(0, Math.min(1, evalObj.win));
    const blackWin = Math.max(0, Math.min(1, evalObj.loss));
    const drawProb = Math.max(0, Math.min(1, (evalObj.draw ?? 0) + (evalObj.timeout ?? 0)));
    const total = redWin + drawProb + blackWin || 1;
    rPct = Math.round((redWin / total) * 100);
    dPct = Math.round((drawProb / total) * 100);
    bPct = Math.max(0, 100 - rPct - dPct);
    title = zh ? "实时胜率评估" : "Live Win-Rate";
    srcText = zh ? `独立后台 · ${refName}` : `Off-thread · ${refName}`;
    leftText = zh ? `红方 ${rPct}%` : `Red ${rPct}%`;
    midText = dPct >= 2 ? (zh ? `平 ${dPct}%` : `Draw ${dPct}%`) : "";
    rightText = zh ? `黑方 ${bPct}%` : `Black ${bPct}%`;
  } else if (watchEvalEnabled) {
    rPct = 50;
    dPct = 0;
    bPct = 50;
    title = zh ? "实时胜率评估" : "Live Win-Rate";
    srcText = watchEvalError
      ? (zh ? `评估暂不可用` : `Eval unavailable`)
      : (zh ? `正在载入 ${refName}…` : `Loading ${refName}…`);
    leftText = zh ? `红方 —` : `Red —`;
    midText = zh ? `第 ${roundFrames} 帧` : `F${roundFrames}`;
    rightText = zh ? `黑方 —` : `Black —`;
  } else {
    const totalRounds = matchScore[0] + matchScore[1];
    rPct = totalRounds > 0 ? Math.round((matchScore[0] / totalRounds) * 100) : 50;
    dPct = 0;
    bPct = 100 - rPct;
    title = zh ? "对局战况统计" : "Match Win Rate";
    srcText = zh ? "实时评估已关闭" : "Live eval off";
    leftText = totalRounds > 0
      ? (zh ? `红胜 ${rPct}% (${matchScore[0]})` : `Red ${rPct}% (${matchScore[0]})`)
      : (zh ? `红方 ${matchScore[0]}` : `Red ${matchScore[0]}`);
    midText = zh ? `第 ${roundFrames} 帧` : `F${roundFrames}`;
    rightText = totalRounds > 0
      ? (zh ? `黑胜 ${bPct}% (${matchScore[1]})` : `Black ${bPct}% (${matchScore[1]})`)
      : (zh ? `黑方 ${matchScore[1]}` : `Black ${matchScore[1]}`);
  }

  const stamp = `${watchEvalEnabled}|${watchEvalModel}|${title}|${srcText}|${rPct}|${dPct}|${bPct}|${leftText}|${midText}|${rightText}`;
  if (!force && stamp === lastWatchEvalStamp) return;
  lastWatchEvalStamp = stamp;
  watchEvalTitle.textContent = title;
  watchEvalSource.textContent = srcText;
  watchEvalRed.style.width = `${rPct}%`;
  watchEvalDraw.style.width = `${dPct}%`;
  watchEvalBlack.style.width = `${bPct}%`;
  watchEvalLeft.textContent = leftText;
  watchEvalMid.textContent = midText;
  watchEvalRight.textContent = rightText;
}

function resumePlayIfPaused() {
  if (mode !== "play" || !paused || frozen || handle === null) return;
  if (matchNeedsModelReload) {
    matchNeedsModelReload = false;
    newGame();
    return;
  }
  previousRenderState = captureRenderState(renderBuffer());
  paused = false;
  last = performance.now();
  accumulator = 0;
  if (matchRecorder) matchRecorder.resume();
  syncPauseButton();
  updateScoreboard();
  syncRecordControls();
}
let tasRankedOpponent = null;
const HYBRID_NEUTRAL_ACTION = 8; // stationary, no fire — CANDIDATES[1*6 + 1*2 + 0]

// Match score and win streak are tallied here, outside the engine: rebuilding
// the handle via kf_new (reroll or mode/controller change) resets the
// engine's own internal scores to 0. Only an explicit mode switch or the
// reset button clears our own tally on purpose.
let matchScore = [0, 0];
let streak = loadStreak();

function controllerForSeat(seat) {
  if (mode === "tas") return tasSession?.controllersAt()[seat] ?? seatController[seat];
  return mode === "play" ? (seat === 1 ? "human" : playOpponentSelect.value) : seatController[seat];
}

function activeTankColors() {
  return [0, 1].map((seat) => themedRoleColor(roleForSeat(seat)));
}

function seatDisplayName(seat) {
  const c = controllerForSeat(seat);
  if (c === "manual") return lang === "zh" ? "玩家" : "Player";
  return c === "human" ? t().nameYou : CONTROLLER_NAMES[c];
}

function syncTeamColors() {
  const colors = activeTankColors();
  swatches.forEach((swatch, i) => {
    swatch.style.background = colors[i].turret;
    swatch.style.borderColor = colors[i].base;
  });
}

function resetScore() {
  matchScore = [0, 0];
  streak.current = 0;
  saveStreak();
  updateScoreboard();
}

function applyRoundEnd(winner) {
  // -1: no winner yet; 2: double kill. Neither changes score or streak.
  if (winner !== 0 && winner !== 1) return;
  matchScore[winner] += 1;
  if (winner === 0) {
    streak.current += 1;
    if (streak.current > streak.longest) streak.longest = streak.current;
  } else {
    streak.current = 0;
  }
  if (mode !== "tas") saveStreak();
}

/** Neither delay control has any effect on Laika, which kf_step drives
 *  unconditionally — hide both rather than let them sit there inert. */
function syncPlayOpponentControls() {
  const hideDelays = mode === "play" && playOpponentSelect.value === "laika";
  reactionDelayField.hidden = hideDelays;
  openingDelayField.hidden = hideDelays;
}

function openingDelayApplies() {
  return mode === "play" && playOpponentSelect.value !== "laika";
}

function ensureV7Runtime() {
  if (v7Runtime) return Promise.resolve(v7Runtime);
  if (v7RuntimeFailed) return Promise.resolve(null);
  v7RuntimePromise ??= loadV7Runtime((info) => setModelProgress('v71', { id: 'v71', name: 'V7.1 (9.25B)', ...info })).then(
    (loaded) => {
      v7Runtime = loaded;
      setModelProgress('v71', null);
      syncModelLoadPill();
      return loaded;
    },
    (error) => {
      // 缺少 V7 运行时也不能拖垮整个页面：撤掉该选项即可。
      console.warn("V7.1 运行时加载失败", error);
      v7RuntimeFailed = true;
      setModelProgress('v71', null);
      unregisterAiController("v71");
      refreshWatchPickers();
      syncModelLoadPill();
      return null;
    },
  );
  syncModelLoadPill();
  return v7RuntimePromise;
}

function newGame() {
  if (mode === "tas") { tasUI.create(); return; }
  matchNeedsModelReload = false;
  const seed = (Math.random() * 0xffffffff) >>> 0;
  const controllers = mode === "play"
    ? [playOpponentSelect.value, null]
    : controllerSelects.map((select) => select.value);
  const missingPolicies = controllers.filter((c) => c && isPolicyController(c) && !policies.has(c));
  if (missingPolicies.length) {
    const waitingMode = mode;
    const waitingControllers = controllers.slice();
    // Keep the current match playable while the new opponent's weights arrive:
    // no stage overlay, so the user can keep watching/playing with whatever is
    // already in memory and the new game starts by itself once the load lands.
    // The very first game still needs *some* world to draw, so build an empty
    // arena when there is no handle to keep.
    if (handle === null && tasWasm) {
      wasm = tasWasm;
      handleEngine = tasWasm;
      v7Seats = [];
      handle = wasm.kf_new(seed, 0);
      seatController = controllers;
      hybridSeats = [];
      roundFrames = 0;
      previousRenderState = captureRenderState(renderBuffer());
      currentRound = renderBuffer()[9];
      frozen = false;
      syncTeamColors();
      updateScoreboard();
    }
    preloadControllersInBackground(missingPolicies).then(() => {
      if (mode !== waitingMode) return;
      const current = mode === "play"
        ? [playOpponentSelect.value, null]
        : controllerSelects.map((select) => select.value);
      if (current[0] === waitingControllers[0] && current[1] === waitingControllers[1]) newGame();
    });
    return;
  }
  finalizeMatchRecording();
  currentSeed = seed;
  matchSeed = seed;
  if (handle !== null) (handleEngine ?? wasm).kf_free(handle);

  syncPlayOpponentControls();
  hybridQueues = {};
  fableRuntime.reset();
  const needsV7 = controllers.some((controller) => controller && isV7Controller(controller));
  if (needsV7 && !v7Runtime && !v7RuntimeFailed) {
    const waitingMode = mode;
    const waitingControllers = controllers.slice();
    // V7.1 runs on its own runtime and cannot be swapped into a live match, so
    // this one still has to replace the arena — but it announces itself in the
    // toolbar pill too, and can be cancelled by switching opponent or mode.
    ensureV7Runtime().then((loaded) => {
      if (mode !== waitingMode) return;
      const current = mode === "play"
        ? [playOpponentSelect.value, null]
        : controllerSelects.map((select) => select.value);
      if (current[0] === waitingControllers[0] && current[1] === waitingControllers[1] &&
          (loaded || !current.some((c) => c && isV7Controller(c)))) {
        newGame();
      }
    });
  }
  // V7 网络只能挂在自带搜索运行时的引擎上；TAS 仍固定使用带 kf_tas_* 的引擎。
  const engine = needsV7 && v7Runtime ? v7Runtime.engine : tasWasm;
  wasm = engine;
  handleEngine = engine;
  v7Seats = [];

  if (mode === "play") {
    // Tank 1 is always the human; tank 0 is whichever opponent is selected.
    // The planner's opponent model must be honest here — a human is not
    // Laika's script — so opp_l1 is always on when Killfield is playing.
    const opponent = playOpponentSelect.value;
    handle = wasm.kf_new(seed, opponent === "laika" ? 1 : 0);
    hybridSeats = isPolicyController(opponent) ? [{ seat: 0, controller: opponent }] : [];
    if (opponent === "killfield") wasm.kf_attach_mpc(handle, 0, 7, KILLFIELD_RAYS, 1);
    else if (isV7Controller(opponent) && v7Runtime) {
      attachV7(wasm, handle, 0, v7Runtime.weights, seed);
      v7Seats = [0];
    }
  } else {
    seatController = controllers;
    let laikaMask = 0;
    seatController.forEach((c, i) => { if (c === "laika") laikaMask |= (1 << i); });
    handle = wasm.kf_new(seed, laikaMask);
    hybridSeats = [];
    seatController.forEach((c, i) => {
      if (c === "killfield") {
        // Only Laika's script is worth simulating exactly; a Hybrid or
        // another Killfield opponent gets the honest "assume it holds its
        // current buttons" model instead.
        const otherIsLaika = seatController[1 - i] === "laika";
        wasm.kf_attach_mpc(handle, i, i === 0 ? 7 : 11, KILLFIELD_RAYS, otherIsLaika ? 0 : 1);
      } else if (isV7Controller(c) && v7Runtime) {
        attachV7(wasm, handle, i, v7Runtime.weights, seed);
        v7Seats.push(i);
      } else if (isPolicyController(c)) {
        hybridSeats.push({ seat: i, controller: c });
      }
    });
  }
  statefulRuntime.reset(seatControllerForRuntime());
  syncTeamColors();

  // In human play the world and human controls start immediately. Only the
  // opponent's tank waits, giving the player genuine reaction/movement time;
  // the same seat also carries the configurable reaction delay. Laika has
  // neither hook — the engine drives it unconditionally inside kf_step — so
  // both controls are hidden for that choice (see syncPlayOpponentControls).
  const playsAsEngineAgent = mode === "play"
    && (playOpponentSelect.value === "killfield" || isV7Controller(playOpponentSelect.value));
  killfieldDelayFrames = openingDelayApplies() ? openingDelayFrameCount() : 0;
  if (playsAsEngineAgent) {
    wasm.kf_set_mpc_enabled(handle, 0, killfieldDelayFrames === 0 ? 1 : 0);
    wasm.kf_set_mpc_delay(handle, 0, reactionDelayFrames);
  }
  roundFrames = 0;
  previousRenderState = captureRenderState(renderBuffer());
  const buf = renderBuffer();
  currentRound = buf[9];
  frozen = buf[14] > 0.5;
  // In Play mode, always begin paused so AI never fires or moves before the player is ready.
  if (mode === "play") paused = true;
  if (recordStartManual || autoRecord) startMatchRecording(recordStartManual);
  recordStartManual = false;
  syncPauseButton();
  updateScoreboard();
  resetWatchEvalSession();
}

function seatControllerForRuntime() {
  return mode === "play" ? [playOpponentSelect.value, null] : seatController;
}

function setMode(next) {
  if (tasUI?.busy) {
    // Never trap the user during a long project/model load: cancel and switch cleanly.
    if (tasLoadController && next !== "tas") {
      abortTasLoad(false);
    } else {
      return;
    }
  }
  if (next === mode && handle !== null) return;
  // Swap mode containers and active state atomically, independently of
  // pointer hover/press feedback on the three mode buttons.
  document.documentElement.classList.add("mode-switching");
  requestAnimationFrame(() => document.documentElement.classList.remove("mode-switching"));

  hideStageLoader();
  if (next !== mode) finalizeMatchRecording();
  if (mode === "tas" && next !== "tas") {
    tasUI?.stopRecording();
    cancelTasAdvisoryWorker();
  }
  if (mode === "watch" && next !== "watch") {
    stopWatchEvalWorker();
  }
  const leavingTas = mode === "tas" && next !== "tas";
  if (mode === "tas" && next !== "tas" && tasSession && !tasSession.busy) tasParked = tasAdapter.capture();
  mode = next;
  syncModeUrl(next);
  watchButton.classList.toggle("active", next === "watch");
  playButton.classList.toggle("active", next === "play");
  tasButton.classList.toggle("active", next === "tas");
  document.body.classList.toggle("tas-mode", next === "tas");
  document.body.classList.toggle("play-page", next === "play");
  document.body.classList.toggle("watch-page", next === "watch");
  closePickers();
  keyboard.clear();
  keyboard.enabled = next !== "tas";
  touchControls.clear();
  stage.classList.toggle("play-mode", next === "play");
  watchConfig.hidden = next !== "watch";
  playConfig.hidden = next !== "play";
  helpToggle.hidden = next === "tas";
  touchControls.setAvailable(next === "play");
  syncInstantTurnButton();
  document.querySelector(".actions").hidden = next === "tas";
  tasUI?.setActive(next === "tas");
  mountTasGameControls();
  if (typeof setMatchChromeVisible === "function") setMatchChromeVisible(true, { keepOpen: !matchIsFullscreen() });
  syncRecordControls();
  if (next === "tas") {
    // 从 V7 对局回到 TAS 时，旧 handle 属于 V7 运行时，不能拿它承载 TAS 快照。
    if (wasm !== tasWasm) {
      if (handle !== null) { (handleEngine ?? wasm).kf_free(handle); handle = null; }
      wasm = tasWasm;
      handleEngine = tasWasm;
      handle = tasWasm.kf_new(0, 0);
      v7Seats = [];
    }
    paused = true;
    if (tasSession === null) initializeTasProject();
    else if (pendingTasProjectId) {
      const id = pendingTasProjectId;
      pendingTasProjectId = null;
      tasUI.busy = true;
      saveTasBeforeSwitch()
        .then(() => loadTasProject(id))
        .then(() => { tasUI.setSession(tasSession); tasUI.afterSeek(); })
        .catch((error) => {
          if (error?.name === 'AbortError') tasUI.status(lang === 'zh' ? '已取消工程加载。' : 'Project load cancelled.');
          else tasUI.status(error.message, true);
        })
        .finally(() => {
          const openLibrary = tasLoadOpenLibraryAfterAbort;
          tasLoadOpenLibraryAfterAbort = false;
          tasUI.busy = false;
          tasUI.refresh();
          if (openLibrary && mode === 'tas') tasUI.openProjectDialog?.();
        });
    } else if (tasParked !== null) {
      tasAdapter.restore(tasParked);
      tasAdapter.release(tasParked);
      tasParked = null;
      tasUI.refresh();
    }
    if (tasSaveGeneration !== tasSavedGeneration) queueTasAutosave();
    syncPauseButton();
    if (handle !== null) {
      renderer.sizeDirty = true;
      // Evaluate assistGhosts BEFORE renderBuffer(): assistGhosts() calls resolvedMask() ->
      // previewActions() -> capture/step/restore which can reallocate Rust's h.render Vec in WASM memory.
      const assist = tasUI.assistGhosts?.() ?? null;
      draw(renderBuffer(), activeTankColors(), previousRenderState, 1, null, renderer, null, assist);
      updateScoreboard();
      tasPaintDirty = false;
    }
    return;
  }
  // A mode switch changes who tank 1 even is, so treat it as a fresh match.
  // Play mode always starts paused until the player presses a move/fire key (or G).
  paused = next === "play";
  if (leavingTas && next === "watch") paused = false;
  matchScore = [0, 0];
  streak = loadStreak();
  streak.current = 0;
  saveStreak();
  newGame();
  syncPauseButton();
  if (handle !== null) {
    renderer.sizeDirty = true;
    draw(renderBuffer(), activeTankColors(), previousRenderState, 1, null);
    updateScoreboard();
  }
}

function syncInstantTurnButton() {
  const s = t();
  instantTurnButton.classList.toggle("active", instantTurn);
  instantTurnButton.textContent = instantTurn ? s.instantTurnOn : s.instantTurnOff;
  instantTurnButton.setAttribute("aria-label", s.instantTurnAria);
  instantTurnButton.setAttribute("aria-pressed", String(instantTurn));
}

function toggleInstantTurn() {
  instantTurn = !instantTurn;
  try { localStorage.setItem(INSTANT_TURN_STORAGE_KEY, instantTurn ? "1" : "0"); } catch { /* optional */ }
  syncInstantTurnButton();
}

function updateScoreboard() {
  if (handle === null) return;
  const s = t();
  for (let i = 0; i < 2; i++) {
    const label = seatDisplayName(i);
    if (nameLabels[i].textContent !== label) nameLabels[i].textContent = label;
    const score = String(matchScore[i]);
    if (scoreLabels[i].textContent !== score) scoreLabels[i].textContent = score;
  }
  let text = frozen ? s.roundOver(currentRound) : s.round(currentRound);
  if (mode === "play" && killfieldDelayFrames > 0 && !frozen && !paused) {
    text += ` · ${s.openingDelayCountdown(killfieldDelayFrames / C.FPS)}`;
  }
  if (paused) {
    text += ` · ${s.paused}`;
    if (mode === "play" && !frozen) text += ` · ${s.playReadyHint}`;
  }
  if (roundline.textContent !== text) roundline.textContent = text;
  const streakText = s.streakLine(streak.current, streak.longest);
  if (streakline.textContent !== streakText) streakline.textContent = streakText;
  if (mode === "watch") updateWatchEvalCard();
}

/** Run the Hybrid policy for every seat assigned to it and hand its action
 *  back to the engine, before kf_step consumes this frame's controls. */
function driveHybridSeats(inputs, ranked, recordedActions = null) {
  // Mirrors kf_step's own agent_queue/agent_delay handling for a Killfield
  // seat (see engine/src/wasm.rs) so the Play-mode opponent delay behaves
  // identically whether the opponent is Killfield or Hybrid: while the
  // opening pause holds, nothing is planned or queued and the seat sits
  // neutral; once it lifts, actions are pushed to a FIFO and only the
  // oldest one is actuated once the queue is deep enough.
  const opponentPaused = mode === "play" && killfieldDelayFrames > 0;
  const actions = [null, null];
  for (const { seat, controller } of hybridSeats) {
    if (opponentPaused) {
      wasm.kf_set_hybrid_action(handle, seat, HYBRID_NEUTRAL_ACTION);
      if (isStatefulController(controller)) statefulRuntime.applied(seat, HYBRID_NEUTRAL_ACTION);
      actions[seat] = HYBRID_NEUTRAL_ACTION;
      continue;
    }
    // Replaying an already-simulated TAS frame (or an explicitly overridden
    // observer seat such as a recorded match vs T0.5/R2.1) can skip heavy
    // neural-net/search inference while feeding the exact executed action into
    // Rust hybrid_history and the observer's round tracker.
    if (mode === "tas" && typeof r21MaskToAction === "function") {
      const overridden = !!(inputs?.[seat] & TAS_OVERRIDE_BIT);
      if (typeof isObserverController === "function" && isObserverController(controller)) {
        const mask = overridden
          ? (inputs[seat] & 31)
          : (recordedActions != null ? ((recordedActions >>> (8 * seat)) & 255) : 255);
        const syncTransition = (!overridden && recordedActions != null)
          ? ((recordedActions & (1 << (16 + seat))) ? 1 : ((recordedActions & (1 << (18 + seat))) ? 2 : 0))
          : 0;
        if (mask !== 255 && statefulRuntime?.observeOnly(seat, controller, syncTransition)) {
          const action = r21MaskToAction(mask);
          wasm.kf_set_hybrid_action(handle, seat, action);
          statefulRuntime.applied(seat, action);
          actions[seat] = action;
          continue;
        }
      } else if (!overridden && recordedActions != null && !isStatefulController(controller) &&
          controller !== "fable" && !(seat === 0 && controller === "hybrid" && ranked)) {
        const recMask = (recordedActions >>> (8 * seat)) & 255;
        if (recMask !== 255) {
          const action = r21MaskToAction(recMask);
          wasm.kf_set_hybrid_action(handle, seat, action);
          actions[seat] = action;
          continue;
        }
      }
    }
    const usesFable = controller === "fable";
    const opponent = usesFable ? (inputs ? seatController[1 - seat] : controllerForSeat(1 - seat)) : null;
    const rawAction = resolvePolicyAction(wasm, handle, seat, controller, opponent, fableRuntime,
      statefulRuntime, ranked, inputs?.[seat]);
    let action = rawAction;
    if (mode === "play") {
      const queue = hybridQueues[seat] || (hybridQueues[seat] = []);
      queue.push(rawAction);
      action = queue.length > reactionDelayFrames ? queue.shift() : HYBRID_NEUTRAL_ACTION;
    }
    wasm.kf_set_hybrid_action(handle, seat, action);
    // R2.1 靠下一步观测学习“上一帧实际执行了什么”，队列/暂停后的动作必须回告。
    if (isStatefulController(controller)) statefulRuntime.applied(seat, action);
    actions[seat] = action;
  }
  return actions;
}

function policyAction(engine, game, seat, controller, opponent, runtime, stateful, policyId = controller) {
  const ptr = engine.kf_hybrid_observation(game, seat);
  const len = engine.kf_hybrid_observation_len();
  const buf = new Float32Array(engine.memory.buffer, ptr, len);
  const mask = new Array(HYBRID_BULLET_SLOTS);
  for (let i = 0; i < HYBRID_BULLET_SLOTS; i++) mask[i] = buf[HYBRID_OBS_DIM + i] > 0.5;
  const dodge = buf.subarray(HYBRID_DODGE_OFFSET, HYBRID_DODGE_OFFSET + HYBRID_DODGE_DIM);
  if (isStatefulController(controller)) return stateful.act(seat, controller, buf, mask, dodge);
  const policy = policyForController(policies, policyId);
  return controller === "fable"
    ? runtime.choose(engine, game, seat, policy.logits(buf, mask, dodge), opponent)
    : policy.act(buf, mask, dodge);
}

function resolvePolicyAction(engine, game, seat, controller, opponent, runtime, stateful, ranked, mask) {
  if (seat === 0 && controller === "hybrid" && ranked) {
    // The Fable distribution already carries upstream Hybrid's weights and inference.
    return ranked.decide(mask, () => policyAction(engine, game, seat, controller, opponent, runtime, stateful, "fable"));
  }
  return policyAction(engine, game, seat, controller, opponent, runtime, stateful);
}

function tick({ tasInputs = null, silent = false, nextRoundSeed = null, recordedActions = null } = {}) {
  // kf_step drives any attached Laika/MPC agent internally, so unlike
  // killfield's JS loop this only needs to push human input and any Hybrid
  // seat's chosen action before stepping.
  const human = MODES[mode].humanTank;
  const input = tasInputs ? applyTasInput(wasm, handle, tasMapConfig, tasInputs, tasRankedOpponent, seatController) : null;
  // V7 席位的动作由引擎内部搜索产生，必须在读取本帧输入前先规划一次。
  if (v7Seats.length) wasm.kf_plan_vectors?.(handle);
  const planned = [null, null];
  for (const seat of v7Seats) planned[seat] = wasm.kf_planned_action?.(handle, seat) ?? null;
  let humanFrame = null;
  if (human !== null) {
    // Movement is the share of this 40 ms frame each key was really held, so a
    // tap that falls between two ticks still registers instead of being lost.
    // Fire is passed straight through by sampleWindowStrengths and its edges
    // are applied authoritatively by syncImmediateHumanFire(), so a released
    // trigger is never resurrected by the window.
    const strengths = keyboard.sampleWindowStrengths(STEP_MS);
    const rotation = previousRenderState?.tanks[human]?.rotation ?? 0;
    const applied = touchControls.applyTo(
      wasm, handle, human, strengths, rotation, instantTurn,
    );
    if (applied.snappedRotation !== null && previousRenderState?.tanks[human]) {
      // Physics and presentation both snap in the same frame.
      previousRenderState.tanks[human].rotation = applied.snappedRotation;
    }
    humanFrame = {
      movement: applied.movement,
      fire: applied.fire > 0,
      snap: applied.snappedRotation,
    };
  }
  driveHybridSeats(tasInputs, input && tasRankedOpponent, recordedActions);
  const observerSeats = hybridSeats.filter(({ controller }) => isObserverController(controller)).map(({ seat }) => seat);
  roundFrames += 1;
  const flags = advanceGame(wasm, handle, input?.overrides, nextRoundSeed) | (input?.sound ?? 0);
  if (input) tasRankedOpponent?.afterStep(wasm, handle, flags);
  if (!silent) playSoundsForFlags(flags);
  const buf = renderBuffer();
  // TAS 的显式覆盖会让引擎执行与 AI 想按不同的动作；把实际动作回告给 R2.1 / T0.5。
  if (observerSeats.length && typeof wasm.kf_tas_actions === "function") {
    const packed = wasm.kf_tas_actions(handle);
    for (const seat of observerSeats) {
      const mask = (packed >> (8 * seat)) & 255;
      if (mask !== 255) statefulRuntime?.applied(seat, r21MaskToAction(mask));
    }
  }
  if (typeof matchRecorder !== 'undefined' && matchRecorder?.active && !tasInputs
      && typeof wasm.kf_tas_actions === "function") {
    const packed = wasm.kf_tas_actions(handle);
    matchRecorder.append({
      aiMasks: [packed & 255, (packed >> 8) & 255],
      human: humanFrame,
      flags,
      winner: (flags & 64) ? buf[15] : null,
    });
  }
  currentRound = buf[9];
  frozen = buf[14] > 0.5;
  const playsAsEngineAgent = mode === "play"
    && (playOpponentSelect.value === "killfield" || isV7Controller(playOpponentSelect.value));
  if (flags & 1) { // new_round
    roundFrames = 0;
    hybridQueues = {};
    killfieldDelayFrames = openingDelayApplies() ? openingDelayFrameCount() : 0;
    if (playsAsEngineAgent) wasm.kf_set_mpc_enabled(handle, 0, killfieldDelayFrames === 0 ? 1 : 0);
  }
  if (mode === "play" && killfieldDelayFrames > 0 && !(flags & 1)) {
    killfieldDelayFrames -= 1;
    if (killfieldDelayFrames === 0 && playsAsEngineAgent) wasm.kf_set_mpc_enabled(handle, 0, 1);
  }
  if (flags & 64) { // round_end
    applyRoundEnd(buf[15]);
  }
  if (mode === "watch" && !tasInputs && typeof feedWatchEvalFrame === "function") feedWatchEvalFrame(buf, flags);
  return flags;
}

function applyTasInput(engine, game, config, inputs, ranked, controllers = config.controllers) {
  let overrides = null;
  let sound = 0;
  controllers.forEach((controller, seat) => {
    const mask = inputs[seat];
    if (controller === "manual") {
      // A recorded Play session stores the human's analog strengths and any
      // instant-turn snap, exactly as the live tick applied them. Details only
      // ever describe seat 1, matching the original board's human seat.
      if (inputs?.[3] !== undefined && seat === 1) engine.kf_set_rotation_if_clear(game, seat, inputs[3]);
      if (seat === 1 && inputs?.[2]) {
        if (config.ranked) sound = applyRankedHuman(engine, game, inputs);
        else sound |= applyRankedHuman(engine, game, inputs, 1);
      } else {
        engine.kf_set_input(game, seat, mask & 1 ? 1 : 0, mask & 2 ? 1 : 0,
          mask & 4 ? 1 : 0, mask & 8 ? 1 : 0, mask & 16 ? 1 : 0, 0);
      }
    } else if (mask & TAS_OVERRIDE_BIT) {
      if (seat === 0 && controller === "hybrid" && ranked && rankedAction(mask) !== null) return;
      overrides ??= [0, 0];
      overrides[seat] = mask;
    }
  });
  return { overrides, sound };
}

function advanceGame(engine, game, overrides, nextRoundSeed) {
  if (overrides) return engine.kf_tas_override_step(game, nextRoundSeed ?? 0,
    Number(nextRoundSeed !== null), overrides[0], overrides[1]);
  return nextRoundSeed === null ? engine.kf_step(game) : engine.kf_tas_step(game, nextRoundSeed);
}

let last = performance.now();
let accumulator = 0;
let tasMapConfig = null;
let tasPaintDirty = true;
// The theme switch needs the arena repainted; installing the hook here keeps the
// theme code from touching this binding before it is initialised.
themeRepaintHook = () => { tasPaintDirty = true; };
let tasWarmScheduled = false;
let tasWarmDone = false;
let tasLastInteraction = -Infinity;
let tasWarmAfter = 0;

function canWarmTasCache() {
  return mode === "tas" && paused && !document.hidden && tasSession && !tasSession.busy &&
    !tasUI.busy && !tasUI.recording && !tasUI.recordingPending && !tasUI.frameChord && !tasUI.stepHoldPressed && !tasUI.middleTimelineScrolling && !tasUI.timelineScrolling && !tasUI.timelineDrawerAnimating &&
    !tasUI.globalPreview && !tasUI.dialogOpen && !document.getElementById("tas-library")?.open;
}

function tasHasHeavyObserverController() {
  const ctrls = tasSession?.controllersAt?.() ?? tasSession?.config?.controllers ?? [];
  return ctrls.some(id => isObserverController(id));
}

function scheduleTasWarmCache() {
  if (tasWarmScheduled || tasWarmDone || !canWarmTasCache()) return;
  const now = performance.now();
  const quietMs = tasHasHeavyObserverController() ? 700 : 150;
  if (now < tasWarmAfter || now - tasLastInteraction < quietMs) return;
  tasWarmScheduled = true;
  const prepare = deadline => {
    tasWarmScheduled = false;
    const start = performance.now();
    if (!canWarmTasCache() || start - tasLastInteraction < quietMs || tasWarmDone) return;
    const budgetMs = Math.min(4, deadline ? deadline.timeRemaining() - 1 : 2);
    if (budgetMs < 1) return;
    try {
      const result = tasSession.warmCacheSlice({ budgetMs });
      tasWarmDone = result.done;
      if (result.timelineChanged) tasUI.refreshGlobal();
      else if (result.worked || result.done) tasUI.refreshGlobalCache();
      if (result.worked) {
        tasUI.refreshGeneratedRows();
        if (tasSession?.hasIntentWork(false)) scheduleTasIntents();
      }
    } catch (error) {
      tasWarmDone = true;
      console.warn("TAS background cache stopped", error);
    }
    const finished = performance.now();
    // Leave generous room for interaction when heavy observer inference runs over the slice.
    const elapsed = finished - start;
    tasWarmAfter = finished + (elapsed > 20 ? Math.max(40, elapsed * 3) : Math.max(8, elapsed * 2));
  };
  if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(prepare);
  else setTimeout(prepare, 0);
}

let tasIntentScheduled = false;
let tasIntentAfter = 0;

// ---- Off-thread advisory worker (T0.8r2 / T0.5 / R2.1 / imported observer bots) + IndexedDB cache ----
const DEFAULT_OBSERVER_SEARCH = { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 };
const tasIntentCache = typeof IntentCache === "function" ? new IntentCache() : null;
let tasAdvisoryWorker = null;
let tasAdvisoryWorkerBroken = false;
const tasWorkerInitedModels = new Set();
const tasWorkerPendingModels = new Set();
let tasAdvisoryJobId = 0;
let tasAdvisoryActiveJob = null; // { jobId, mapId, mapKey, seat, source, cursor }
let tasAdvisoryExtracted = null; // { session, mapId, mapKey, data }
let tasAdvisoryExtraction = null;
let tasAdvisoryScheduled = false;
let tasAdvisoryAfter = 0;
let tasAdvisoryRefreshAfter = 0;
const tasIntentHydrated = new Set(); // `${mapKey}:${seat}:${source}`
const tasIntentHydrating = new Set();
let tasAdvisoryRefreshRaf = 0;

function isWorkerAdvisorySource(source) {
  return !!source && isObserverController(source);
}

function tasWorkerAvailable() {
  return !tasAdvisoryWorkerBroken && typeof Worker === "function";
}

function tasWorkerSkipSources() {
  if (!tasWorkerAvailable()) return null;
  // In Continuous Rollout mode, sandbox rollouts step the real WASM physics engine on main thread
  // (1 frame per idle slice for heavy observer bots), so only defer to the worker when in 'frame' mode
  // or while waiting for the first-divergence prefix scan in 'rollout' + 'first_diff' mode!
  if (tasSession?.intentMode === "rollout") {
    if (tasSession.rolloutAnchorMode === "cursor") return null;
    const mapIdx = tasSession.activeMapIndex;
    const anyWaitingPrefix = [0, 1].some((seat) => {
      const src = tasSession.resolvedIntentSource(seat, tasSession.frame, mapIdx);
      return isWorkerAdvisorySource(src) && tasSession.rolloutAnchorFor(mapIdx, seat) === null;
    });
    if (!anyWaitingPrefix) return null;
  }
  const set = new Set();
  for (const c of AI_CONTROLLERS) {
    if (isObserverController(c.id)) set.add(c.id);
  }
  return set;
}

function scheduleAdvisoryUiRefresh(immediate = false) {
  if (immediate && tasAdvisoryRefreshRaf) {
    clearTimeout(tasAdvisoryRefreshRaf);
    tasAdvisoryRefreshRaf = 0;
  }
  if (tasAdvisoryRefreshRaf) return;
  const now = performance.now();
  const quietAt = immediate
    ? (tasUI?.timelineDrawerQuietUntil ?? 0)
    : Math.max(tasLastInteraction + 140, tasUI?.timelineDrawerQuietUntil ?? 0);
  const delay = immediate
    ? Math.max(0, quietAt - now)
    : Math.max(0, Math.max(tasAdvisoryRefreshAfter, quietAt) - now);
  tasAdvisoryRefreshRaf = setTimeout(() => {
    tasAdvisoryRefreshRaf = 0;
    const t = performance.now();
    if ((!immediate && t - tasLastInteraction < 140) || tasUI?.timelineDrawerAnimating ||
        tasUI?.timelineScrolling || tasUI?.middleTimelineScrolling) {
      scheduleAdvisoryUiRefresh(false);
      return;
    }
    if (mode === "tas" && tasUI && !tasUI.busy) {
      tasAdvisoryRefreshAfter = t + (immediate ? 60 : 180);
      tasUI.refreshAssist();
    }
  }, delay);
}

function releaseIdleAdvisoryWorker() {
  if (!tasAdvisoryWorker) return;
  if (mode === "watch" && watchEvalEnabled) return;
  if (tasWorkerInitedModels.size > 0 || tasWorkerPendingModels.size > 0) return;
  cancelTasAdvisoryWorker();
  try { tasAdvisoryWorker.terminate(); } catch {}
  tasAdvisoryWorker = null;
  tasAdvisoryExtracted = null;
}

function cancelTasAdvisoryWorker() {
  tasAdvisoryExtraction?.slices.return();
  tasAdvisoryExtraction = null;
  tasAdvisoryJobId++;
  tasAdvisoryActiveJob = null;
  if (tasAdvisoryWorker) {
    try { tasAdvisoryWorker.postMessage({ type: "cancel", jobId: tasAdvisoryJobId }); } catch {}
  }
}

function ensureWorkerModelInit(worker, source) {
  if (!worker || !source) return false;
  if (tasWorkerInitedModels.delete(source)) {
    tasWorkerInitedModels.add(source);
    return true;
  }
  if (tasWorkerPendingModels.has(source)) return true;
  const urls = observerAssetUrls(source);
  if (urls && typeof location !== "undefined" && location.protocol !== "file:") {
    worker.postMessage({
      type: "initUrl",
      source,
      wasmUrl: new URL(urls.wasmUrl, location.href).href,
      weightsUrl: new URL(urls.weightsUrl, location.href).href,
      search: urls.search,
      matrix: !!urls.matrix,
      label: urls.label ?? CONTROLLER_NAMES[source] ?? source,
    });
    tasWorkerPendingModels.add(source);
    refreshOpenModelDialog();
    return true;
  }
  if (!policies.has(source)) return false;
  const policy = policies.get(source);
  const search = policy.search !== undefined
    ? policy.search
    : ((source === "t05" || source === "t08r2" || source === "t10") ? DEFAULT_OBSERVER_SEARCH : null);
  worker.postMessage({
    type: "init",
    source,
    module: policy.module,
    weights: policy.weights,
    search,
    matrix: !!policy.matrix,
    label: policy.label ?? CONTROLLER_NAMES[source] ?? source,
  });
  tasWorkerInitedModels.add(source);
  refreshOpenModelDialog();
  return true;
}

function ensureAdvisoryWorker() {
  if (!tasWorkerAvailable()) return null;
  if (tasAdvisoryWorker) return tasAdvisoryWorker;
  try {
    const worker = new Worker("./src/advisory-worker.js?v=tas-release-20261208a", { type: "module" });
    worker.onmessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === "model_ready" && msg.source) {
        tasWorkerPendingModels.delete(msg.source);
        tasWorkerInitedModels.add(msg.source);
        refreshOpenModelDialog();
        tasUI?.refreshAutoLoadSection?.();
        return;
      }
      if (msg.type === "model_error" && msg.source) {
        tasWorkerPendingModels.delete(msg.source);
        tasWorkerInitedModels.delete(msg.source);
        refreshOpenModelDialog();
        return;
      }
      if (msg.type === "watch_eval" || msg.type === "watch_ack") {
        if (msg.sessionId !== watchEvalSessionId) return;
        watchEvalBusy = false;
        watchEvalError = "";
        if (msg.type === "watch_eval" && msg.eval) {
          watchEvalResult = { source: msg.source, round: msg.round, eval: msg.eval };
          updateWatchEvalCard();
        }
        if (watchEvalPendingFrames.length >= 4 && mode === "watch" && watchEvalEnabled && !paused) {
          flushWatchEvalFrames();
        }
        return;
      }
      if (msg.type === "watch_error") {
        if (msg.sessionId !== watchEvalSessionId) return;
        console.warn("Watch eval worker error", msg.error);
        if (watchEvalModel) {
          tasWorkerInitedModels.delete(watchEvalModel);
          tasWorkerPendingModels.delete(watchEvalModel);
          refreshOpenModelDialog();
        }
        watchEvalBusy = false;
        watchEvalError = msg.error || "error";
        updateWatchEvalCard(true);
        return;
      }
      if (msg.jobId !== tasAdvisoryJobId) return;
      if (msg.type === "results") {
        if (!tasSession || tasSession.disposed) return;
        const activeMap = tasSession.maps[tasSession.activeMapIndex];
        if (!activeMap || activeMap.id !== msg.mapId || tasSession.mapCacheKey(tasSession.activeMapIndex) !== msg.mapKey) return;
        let applied = false;
        let hitCursor = false;
        const curFrame = tasSession.frame;
        for (const item of msg.items) {
          if (tasSession.setIntentResult(msg.mapId, msg.seat, item.frame, item.entry, msg.source)) {
            applied = true;
            if (item.frame === curFrame) hitCursor = true;
          }
        }
        if (applied) scheduleAdvisoryUiRefresh(hitCursor);
        return;
      }
      if (msg.type === "done") {
        const activeMap = tasSession?.maps[tasSession.activeMapIndex];
        if (activeMap && activeMap.id === msg.mapId && tasSession.mapCacheKey(tasSession.activeMapIndex) === msg.mapKey) {
          const track = tasSession.intentTracks.get(msg.mapId)?.[msg.seat];
          if (track?.length) tasIntentCache?.save(msg.mapKey, msg.seat, msg.source, track);
          scheduleAdvisoryUiRefresh();
        }
        tasAdvisoryActiveJob = null;
        // Check if the other seat or remaining frames need scanning.
        scheduleTasAdvisory();
        return;
      }
      if (msg.type === "error") {
        const failedSource = msg.source ?? tasAdvisoryActiveJob?.source ?? null;
        if (failedSource) {
          tasWorkerInitedModels.delete(failedSource);
          tasWorkerPendingModels.delete(failedSource);
          refreshOpenModelDialog();
        }
        tasAdvisoryActiveJob = null;
        const text = String(msg.error ?? "");
        if (text.includes("(404)") || text.includes("failed to fetch")) {
          console.warn("TAS advisory model fetch failed:", text);
          tasUI?.showAssistModelError?.(text);
          tasUI?.status?.(text, true);
          return;
        }
        console.warn("TAS advisory worker error; falling back to main thread", msg.error);
        tasAdvisoryWorkerBroken = true;
        worker.terminate();
        tasAdvisoryWorker = null;
        wakeTasIntents();
      }
    };
    worker.onerror = (error) => {
      console.warn("TAS advisory worker failed; falling back to main thread", error);
      tasAdvisoryWorkerBroken = true;
      tasAdvisoryActiveJob = null;
      worker.terminate();
      tasAdvisoryWorker = null;
      wakeTasIntents();
    };
    tasAdvisoryWorker = worker;
    return worker;
  } catch (error) {
    console.warn("Could not start TAS advisory worker", error);
    tasAdvisoryWorkerBroken = true;
    return null;
  }
}

function scheduleTasAdvisory() {
  if (tasAdvisoryScheduled || !canUpdateTasIntents()) return;
  if (!tasSession?.intentEnabled) {
    // Assist disabled: immediately free any 200-450MB observer WASM heaps sitting in the worker!
    if (tasAdvisoryWorker && (tasWorkerInitedModels.size || tasWorkerPendingModels.size)) {
      const all = [...new Set([...tasWorkerInitedModels, ...tasWorkerPendingModels])];
      tasWorkerInitedModels.clear();
      tasWorkerPendingModels.clear();
      try { tasAdvisoryWorker.postMessage({ type: "unload", sources: all }); } catch {}
      releaseIdleAdvisoryWorker();
      refreshOpenModelDialog();
    }
    return;
  }
  const quietMs = tasAdvisoryExtraction ? 40 : 50;
  if (performance.now() < tasAdvisoryAfter || performance.now() - tasLastInteraction < quietMs) return;
  tasAdvisoryScheduled = true;
  const run = deadline => {
    tasAdvisoryScheduled = false;
    if (deadline && !deadline.didTimeout && deadline.timeRemaining() < 2) return;
    try {
      syncTasAdvisoryWorker();
    } catch (error) {
      cancelTasAdvisoryWorker();
      console.warn("TAS advisory preparation failed", error);
      tasAdvisoryAfter = performance.now() + 1000;
      return;
    }
    tasAdvisoryAfter = performance.now() + (tasAdvisoryExtraction ? 0 : 40);
  };
  if (tasAdvisoryExtraction) setTimeout(() => run(null), 0);
  else if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(run, { timeout: 60 });
  else setTimeout(() => run(null), 0);
}

function syncTasAdvisoryWorker() {
  if (!tasSession || !tasSession.intentEnabled || !canUpdateTasIntents()) {
    if (tasAdvisoryActiveJob) cancelTasAdvisoryWorker();
    if (!tasSession?.intentEnabled && tasAdvisoryWorker && (tasWorkerInitedModels.size || tasWorkerPendingModels.size)) {
      const all = [...new Set([...tasWorkerInitedModels, ...tasWorkerPendingModels])];
      tasWorkerInitedModels.clear();
      tasWorkerPendingModels.clear();
      try { tasAdvisoryWorker.postMessage({ type: "unload", sources: all }); } catch {}
      releaseIdleAdvisoryWorker();
      refreshOpenModelDialog();
    }
    return;
  }
  // Never restart worker jobs or re-extract map frames while the user is actively holding >/< or scrolling.
  if (performance.now() - tasLastInteraction < 50) return;
  const mapIndex = tasSession.activeMapIndex;
  const item = tasSession.maps[mapIndex];
  if (!item) return;
  const mapKey = tasSession.mapCacheKey(mapIndex);
  if (!mapKey) return;
  const total = Math.max(item.actions.length, tasSession.frame + (tasSession.roundEnded ? 0 : 1));
  const settlement = item.markers.settlement ?? Infinity;
  const limit = Math.min(total, settlement);
  const sources = [0, 1].map(seat => tasSession.resolvedIntentSource(seat, tasSession.frame, mapIndex));
  // Immediately release any unused 100-450MB observer models instead of pinning a spare copy in RAM!
  const retired = [...new Set([...tasWorkerInitedModels, ...tasWorkerPendingModels])].filter(source => !sources.includes(source));
  if (retired.length && tasAdvisoryWorker) {
    for (const source of retired) {
      tasWorkerInitedModels.delete(source);
      tasWorkerPendingModels.delete(source);
    }
    tasAdvisoryWorker.postMessage({ type: "unload", sources: retired });
    releaseIdleAdvisoryWorker();
    refreshOpenModelDialog();
  }

  // First hydrate any cached intents from IndexedDB for both seats in parallel (works for ALL sources!).
  const hydrateJobs = [];
  for (let seat = 0; seat < 2; seat++) {
    const source = sources[seat];
    if (!source || source === "off") continue;
    const hKey = `${mapKey}:${seat}:${source}`;
    if (tasIntentCache && !tasIntentHydrated.has(hKey) && !tasIntentHydrating.has(hKey)) {
      tasIntentHydrating.add(hKey);
      hydrateJobs.push(tasIntentCache.load(mapKey, seat, source).then((entries) => {
        tasIntentHydrating.delete(hKey);
        tasIntentHydrated.add(hKey);
        if (!entries || !tasSession || tasSession.disposed) return 0;
        if (tasSession.activeMapIndex !== mapIndex || tasSession.mapCacheKey(mapIndex) !== mapKey) return 0;
        return tasSession.hydrateIntents(mapIndex, seat, source, entries);
      }).catch(() => {
        tasIntentHydrating.delete(hKey);
        return 0;
      }));
    }
  }
  if (hydrateJobs.length) {
    Promise.all(hydrateJobs).then((counts) => {
      if (counts.some(n => n > 0)) scheduleAdvisoryUiRefresh();
      scheduleTasAdvisory();
    });
    return; // Allow cached intent data to hydrate before starting a scan.
  }

  if (!tasWorkerAvailable()) return;

  // Find a seat using an observer source (T1.0 / T0.8r2 / T0.5 / R2.1 / imported HTML bot) — including when
  // the seat's own controller matches source, so full 18-action logits & WDL eval are still computed off-thread!
  let targetTask = null;
  for (let seat = 0; seat < 2; seat++) {
    const source = sources[seat];
    if (!isWorkerAdvisorySource(source)) continue;
    // In Continuous Rollout mode, once a seat's rollout anchor is locked (or cursor mode), main-thread rollout owns it!
    if (tasSession.intentMode === "rollout" &&
        (tasSession.rolloutAnchorMode === "cursor" || tasSession.rolloutAnchorFor(mapIndex, seat) !== null)) {
      continue;
    }
    const tracks = tasSession.intentTracks.get(item.id);
    const track = tracks?.[seat];
    if (tasAdvisoryActiveJob?.mapKey === mapKey && tasAdvisoryActiveJob.seat === seat &&
        tasAdvisoryActiveJob.source === source &&
        (tasAdvisoryActiveJob.cursor === tasSession.frame || track?.[tasSession.frame] !== undefined)) return;
    const need = [];
    for (let f = 0; f < limit; f++) {
      if (track?.[f] !== undefined) continue;
      if (tasSession.resolvedIntentSource(seat, f, mapIndex) !== source) continue;
      need.push(f);
    }
    if (!need.length) continue;
    targetTask = { seat, source, need };
    break;
  }

  if (!targetTask) {
    if (tasAdvisoryActiveJob) cancelTasAdvisoryWorker();
    return;
  }

  const { seat, source, need } = targetTask;
  const worker = ensureAdvisoryWorker();
  if (!worker) return;

  // Prefer direct URL fetch inside the worker so 100-230MB weights never duplicate across main thread & postMessage!
  if (!ensureWorkerModelInit(worker, source)) {
    ensureControllersReady([source]).then(scheduleTasAdvisory).catch((e) => console.error(e));
    return;
  }

  // Reuse extracted public frame snapshots if mapKey & length still match!
  const lastNeeded = Math.max(tasSession.frame, need[need.length - 1]);
  let extracted = tasAdvisoryExtracted;
  if (!extracted || extracted.session !== tasSession || extracted.mapId !== item.id ||
      extracted.mapKey !== mapKey || extracted.data.frames.length <= lastNeeded) {
    let task = tasAdvisoryExtraction;
    if (task?.session !== tasSession || task?.mapId !== item.id || task?.mapKey !== mapKey) {
      task?.slices.return();
      task = tasAdvisoryExtraction = { session: tasSession, mapId: item.id, mapKey,
        slices: tasSession.extractMapPublicFrameSlices(mapIndex, lastNeeded, 6) };
    }
    const progress = task.slices.next();
    if (!progress.done) return;
    tasAdvisoryExtraction = null;
    const data = progress.value;
    if (!data?.frames.length) return;
    extracted = tasAdvisoryExtracted = { session: tasSession, mapId: item.id, mapKey, data };
  }

  const workerFrames = extracted.data.frames.map((f) => {
    const mask = f.executedMasks[seat];
    return {
      frame: f.frame,
      frozen: f.frozen,
      tanks: f.tanks,
      bullets: f.bullets,
      executedAction: mask === 255 ? -1 : r21MaskToAction(mask),
    };
  });
  const validNeed = need.filter((f) => f < workerFrames.length);
  if (!validNeed.length) return;

  const jobId = ++tasAdvisoryJobId;
  const showHistory = tasUI.assist.render && tasUI.assist.surfaces.timeline && tasUI.assist.scope !== "new";
  const visible = showHistory && tasUI.timelineView?.map === item ? tasUI.timelineView : null;
  tasAdvisoryActiveJob = { jobId, mapId: item.id, mapKey, seat, source, cursor: tasSession.frame };
  worker.postMessage({
    type: "scan",
    jobId,
    mapId: item.id,
    mapKey,
    seat,
    source,
    seed: mapSeed(tasSession.config, mapIndex),
    round: extracted.data.round,
    mazeW: extracted.data.mazeW,
    mazeH: extracted.data.mazeH,
    walls: extracted.data.walls,
    cursor: tasSession.frame,
    visibleStart: visible?.start ?? 0,
    visibleEnd: visible?.end ?? 0,
    frames: workerFrames,
    need: validNeed,
  });
}

function canUpdateTasIntents() {
  return mode === "tas" && paused && !document.hidden && !tasUI.busy && !tasUI.seeking && !tasUI.globalPreview &&
    !tasUI.recording && !tasUI.recordingPending && !tasUI.stepHoldPressed && !tasUI.middleTimelineScrolling && !tasUI.timelineScrolling && !tasUI.timelineDrawerAnimating && !tasSession?.busy;
}

function tasCursorNeedsOnlyFastDirect(skipSources) {
  if (!tasSession?.intentEnabled) return false;
  let anyFast = false;
  const mapIdx = tasSession.activeMapIndex;
  for (let seat = 0; seat < 2; seat++) {
    if (tasSession.intentAt(tasSession.frame, seat) !== undefined) continue;
    const src = tasSession.resolvedIntentSource(seat, tasSession.frame, mapIdx);
    if (!src || src === "off" || skipSources?.has(src)) continue;
    if (isStatefulController(src) || src === "fable" || src === "killfield" || src === "laika") return false;
    anyFast = true;
  }
  return anyFast;
}

function wakeTasIntents() {
  tasIntentAfter = 0;
  scheduleTasIntents();
  scheduleTasAdvisory();
}

function scheduleTasIntents() {
  scheduleTasAdvisory();
  if (tasIntentScheduled || !canUpdateTasIntents()) return;
  const skipSources = tasWorkerSkipSources();
  const now = performance.now();
  if (now < tasIntentAfter) return;
  // Ensure any non-worker lazy intent model (e.g., prism2, neon*) is loaded before running main-thread intent work.
  if (tasSession?.intentEnabled) {
    const missingIntentModels = [0, 1]
      .map(seat => tasSession.resolvedIntentSource(seat, tasSession.frame, tasSession.activeMapIndex))
      .filter(src => src && src !== "off" && !skipSources?.has(src) && isPolicyController(src) && !policies.has(src));
    if (missingIntentModels.length) {
      ensureControllersReady(missingIntentModels).then(() => wakeTasIntents()).catch((e) => console.error(e));
      return;
    }
  }
  const needsCursor = tasSession?.hasIntentWork(true, { skipSources });
  const interacting = now - tasLastInteraction < 140;
  if (!needsCursor && (interacting || !tasSession?.hasIntentWork(false, { skipSources }))) return;
  const fastCursor = needsCursor && paused && tasCursorNeedsOnlyFastDirect(skipSources);
  // While the user is rapidly stepping frames (< 55ms since last input), defer
  // heavy search AIs briefly; fast pure-JS policies (Hybrid/Anchor) evaluate immediately!
  if (needsCursor && !fastCursor && paused && now - tasLastInteraction < 55) {
    tasIntentScheduled = true;
    setTimeout(() => {
      tasIntentScheduled = false;
      scheduleTasIntents();
    }, Math.max(16, Math.ceil(55 - (now - tasLastInteraction))));
    return;
  }
  tasIntentScheduled = true;
  const prepare = deadline => {
    tasIntentScheduled = false;
    if (!canUpdateTasIntents()) return;
    const activeSkip = tasWorkerSkipSources();
    if (tasSession?.intentEnabled) {
      const missing = [0, 1]
        .map(seat => tasSession.resolvedIntentSource(seat, tasSession.frame, tasSession.activeMapIndex))
        .filter(src => src && src !== "off" && !activeSkip?.has(src) && isPolicyController(src) && !policies.has(src));
      if (missing.length) {
        ensureControllersReady(missing).then(() => wakeTasIntents()).catch((e) => console.error(e));
        return;
      }
    }
    const start = performance.now();
    const cursorOnly = !paused || (start - tasLastInteraction < 140);
    if (!tasSession?.hasIntentWork(cursorOnly, { skipSources: activeSkip })) return;
    const maxSlice = paused ? 5 : 2;
    const remaining = deadline ? deadline.timeRemaining() : maxSlice;
    const budgetMs = Math.min(maxSlice, Math.max(paused ? 4 : 1, remaining));
    if (remaining < 1 && !deadline?.didTimeout) return;
    try {
      const showHistory = tasUI.assist.render && tasUI.assist.surfaces.timeline && tasUI.assist.scope !== 'new';
      const visible = showHistory ? tasUI.timelineView : null;
      if (tasSession.updateIntents({ budgetMs: Math.max(1, budgetMs), currentOnly: cursorOnly, visible, skipSources: activeSkip })) {
        tasUI.refreshAssist();
        // When a local (non-worker) full-map intent scan finishes, persist to IndexedDB cache too!
        if (!tasSession.hasIntentWork(false, { skipSources: activeSkip })) {
          const mapIdx = tasSession.activeMapIndex;
          const mKey = tasSession.mapCacheKey(mapIdx);
          const mId = tasSession.maps[mapIdx]?.id;
          for (let seat = 0; seat < 2; seat++) {
            const src = tasSession.resolvedIntentSource(seat, tasSession.frame, mapIdx);
            if (src && src !== "off" && !activeSkip?.has(src)) {
              const track = tasSession.intentTracks.get(mId)?.[seat];
              if (track?.length) tasIntentCache?.save(mKey, seat, src, track);
            }
          }
        }
      } else {
        tasUI.refreshAssistStatus?.();
      }
    } catch (error) {
      tasUI.setAssistEnabled(false);
      tasUI.status(error.message, true);
      console.error("TAS intent calculation stopped", error);
    }
    const finished = performance.now();
    const elapsed = finished - start;
    tasIntentAfter = finished + (paused ? Math.max(6, Math.min(40, elapsed)) : Math.max(8, elapsed * 2));
  };
  if (fastCursor) requestAnimationFrame(() => prepare(null));
  else if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(prepare, { timeout: 80 });
  else setTimeout(() => prepare(null), 0);
}

function resetTasClock() {
  keyboard.clear();
  touchControls.clear();
  keyboardFirePressed = touchFirePressed = immediateFirePressed = false;
  previousRenderState = handle === null ? null : captureRenderState(renderBuffer());
  tasPaintDirty = true;
  tasWarmDone = false;
  renderer.mazePath = null;
  accumulator = 0;
  last = performance.now();
}

function newTasGame(engine, config) {
  const controllers = config.controllers;
  const mask = controllers.reduce((bits, controller, seat) => bits | (controller === "laika" ? 1 << seat : 0), 0);
  const game = engine.kf_new(mapSeed(config, 0), mask);
  const policySeats = [];
  controllers.forEach((controller, seat) => {
    if (isPolicyController(controller)) policySeats.push({ seat, controller });
    if (controller === "killfield") engine.kf_attach_mpc(game, seat, seat === 0 ? 7 : 11,
      KILLFIELD_RAYS, controllers[1 - seat] === "laika" ? 0 : 1);
  });
  const ranked = config.ranked && controllers[0] === config.ranked.opponent
    ? new RankedOpponent(config.ranked, engine, game) : null;
  return { game, policySeats, ranked };
}

function updateTasGenerators(engine, game, previous, next, runtime, stateful, ranked) {
  if (!next || (next[0] === previous[0] && next[1] === previous[1])) return null;
  const keepRanked = ranked && next[0] === ranked.settings.opponent && next[1] === "manual";
  for (let seat = 0; seat < 2; seat++) {
    const changed = next[seat] !== previous[seat];
    const oppLaika = next[1 - seat] === "laika";
    const agentModelChanged = next[seat] === "killfield" && oppLaika !== (previous[1 - seat] === "laika");
    if (changed) {
      runtime.brains[seat] = null;
      stateful.clearSeat(seat);
    }
    if (changed || agentModelChanged || (seat === 0 && ranked?.settings.opponent === "killfield" && !keepRanked)) {
      const controller = next[seat];
      engine.kf_tas_set_generator(game, seat, controller === "laika" ? 1 : controller === "killfield" ? 2 : 0, Number(!oppLaika));
    }
  }
  const policySeats = next.flatMap((controller, seat) => isPolicyController(controller) ? [{ seat, controller }] : []);
  return { policySeats, ranked: keepRanked ? ranked : null };
}

function deadTasSeats(buf) {
  const base = HEADER + buf[5] * 4;
  return [0, 1].filter(seat => buf[base + seat * 6 + 3] < 0.5);
}

// The checkpoint boundary is after tick() has updated both Rust and JS state.
const tasAdapter = {
  roundEnded() { return frozen; },
  roundTail() { return wasm.kf_tas_round_tail(handle); },
  ammo() { return [wasm.kf_tas_ammo(handle, 0), wasm.kf_tas_ammo(handle, 1)]; },
  deadSeats() { return deadTasSeats(renderBuffer()); },
  readRender() { return renderBuffer(); },
  frameActions() { return wasm.kf_tas_actions(handle); },
  frameSyncMask() { return statefulRuntime.lastSyncMask(); },
  intentPose(seat) {
    const buf = renderBuffer();
    const tankBase = HEADER + (buf[5] | 0) * 4;
    for (let i = 0; i < (buf[6] | 0); i++) {
      const o = tankBase + i * 6;
      if ((buf[o + 4] | 0) === seat && buf[o + 3] >= 0.5)
        return { x: buf[o], y: buf[o + 1], rotation: buf[o + 2], size: buf[o + 5] };
    }
    return null;
  },
  _seatCanAct(seat) {
    if (frozen) return false;
    const buf = renderBuffer();
    if (buf[14] > 0.5) return false;
    const tankBase = HEADER + (buf[5] | 0) * 4;
    for (let i = 0; i < (buf[6] | 0); i++) {
      const o = tankBase + i * 6;
      if ((buf[o + 4] | 0) === seat) return buf[o + 3] >= 0.5;
    }
    return false;
  },
  _readHybridObs(seat) {
    const ptr = wasm.kf_hybrid_observation(handle, seat);
    const len = wasm.kf_hybrid_observation_len();
    const buf = new Float32Array(wasm.memory.buffer, ptr, len);
    const mask = new Array(HYBRID_BULLET_SLOTS);
    for (let i = 0; i < HYBRID_BULLET_SLOTS; i++) mask[i] = buf[HYBRID_OBS_DIM + i] > 0.5;
    const dodge = buf.subarray(HYBRID_DODGE_OFFSET, HYBRID_DODGE_OFFSET + HYBRID_DODGE_DIM);
    return { buf, mask, dodge };
  },
  evaluateDirectPolicy(seat, source, opponent) {
    if (!this._seatCanAct(seat)) return null;
    if (isStatefulController(source) || source === "fable") return undefined;
    const { buf, mask, dodge } = this._readHybridObs(seat);
    const policy = policyForController(policies, source);
    if (typeof policy.logits === "function") {
      const logits = policy.logits(buf, mask, dodge);
      let best = 0;
      for (let i = 1; i < logits.length; i++) if (logits[i] > logits[best]) best = i;
      return { mask: r21ActionToMask(best), logits: Float32Array.from(logits) };
    }
    return r21ActionToMask(policy.act(buf, mask, dodge));
  },
  evaluateAdvisoryPolicy(seat, source, opponent) {
    if (!this._seatCanAct(seat)) return null;
    if (source === "fable") {
      intentFableRuntime ??= new FableControllers(tasModule);
      const { buf, mask, dodge } = this._readHybridObs(seat);
      const policy = policyForController(policies, "fable");
      const logits = policy.logits(buf, mask, dodge);
      let bestRaw = 0;
      for (let i = 1; i < logits.length; i++) if (logits[i] > logits[bestRaw]) bestRaw = i;
      const action = intentFableRuntime.choose(wasm, handle, seat, logits, opponent);
      return {
        mask: r21ActionToMask(action),
        logits: Float32Array.from(logits),
        searchOverride: action !== bestRaw,
      };
    }
    if (isStatefulController(source)) {
      const action = policyAction(wasm, handle, seat, source, opponent, intentFableRuntime, intentStatefulRuntime);
      const details = intentStatefulRuntime.lastAnalysis(seat);
      return details
        ? {
          mask: r21ActionToMask(action),
          logits: details.logits,
          eval: details.eval ?? null,
          searchOverride: !!details.searchOverride,
        }
        : r21ActionToMask(action);
    }
    return this.evaluateDirectPolicy(seat, source, opponent);
  },
  observeAdvisoryPolicy(seat, source, opponent) {
    if (!this._seatCanAct(seat)) return null;
    if (isStatefulController(source) && intentStatefulRuntime.observeOnly(seat, source)) {
      return undefined;
    }
    return this.evaluateAdvisoryPolicy(seat, source, opponent);
  },
  applyAdvisoryAction(seat, mask) {
    if (mask === 255 || mask == null) return;
    intentStatefulRuntime.applied(seat, r21MaskToAction(mask));
  },
  captureAdvisorySeat(seat) {
    const slot = intentStatefulRuntime.slots[seat];
    const stateful = slot ? {
      controller: slot.controller,
      snap: slot.instance.capture ? slot.instance.capture() : null,
      release: slot.instance.release ? (s) => slot.instance.release(s) : null,
    } : null;
    const brain = intentFableRuntime?.brains?.[seat] ?? null;
    const fable = brain ? {
      round: brain.round,
      plan: brain.plan === null ? null : [...brain.plan],
      winLine: brain.winLine === null ? null : [...brain.winLine],
      winHold: brain.winHold,
    } : null;
    return { stateful, fable };
  },
  restoreAdvisorySeat(seat, saved) {
    if (!saved?.stateful) {
      intentStatefulRuntime.clearSeat(seat);
    } else {
      const inst = intentStatefulRuntime.ensure(seat, saved.stateful.controller);
      inst.restore?.(saved.stateful.snap);
    }
    if (!saved?.fable) {
      if (intentFableRuntime) intentFableRuntime.brains[seat] = null;
    } else {
      intentFableRuntime ??= new FableControllers(tasModule);
      const brain = intentFableRuntime.brainFor(seat);
      brain.round = saved.fable.round;
      brain.plan = saved.fable.plan === null ? null : Uint8Array.from(saved.fable.plan);
      brain.winLine = saved.fable.winLine === null ? null : Uint8Array.from(saved.fable.winLine);
      brain.winHold = saved.fable.winHold;
    }
  },
  releaseAdvisorySeat(_seat, saved) {
    if (saved?.stateful?.release && saved.stateful.snap != null) {
      saved.stateful.release(saved.stateful.snap);
    }
  },
  resetAdvisorySeat(seat) {
    if (seat === undefined) {
      intentStatefulRuntime.reset();
      intentFableRuntime?.reset();
      return;
    }
    intentStatefulRuntime.clearSeat(seat);
    if (intentFableRuntime) intentFableRuntime.brains[seat] = null;
  },
  reset(config) {
    wasm = tasWasm;
    handleEngine = tasWasm;
    v7Seats = [];
    matchSeed = mapSeed(config, 0);
    if (handle !== null) wasm.kf_free(handle);
    seatController = config.controllers.slice();
    tasMapConfig = config;
    const { game, policySeats, ranked } = newTasGame(wasm, config);
    handle = game;
    hybridSeats = policySeats;
    tasRankedOpponent = ranked;
    hybridQueues = {};
    fableRuntime.reset();
    statefulRuntime.reset(seatController);
    this.resetAdvisorySeat();
    matchScore = [0, 0];
    streak = { current: 0, longest: 0 };
    roundFrames = 0;
    killfieldDelayFrames = 0;
    const buf = renderBuffer();
    currentRound = buf[9];
    frozen = buf[14] > 0.5;
    resetTasClock();
    syncTeamColors();
  },
  capture() {
    const engine = wasm.kf_snapshot(handle);
    if (!engine) throw new Error("TAS snapshot allocation failed");
    return { engine, js: {
      currentRound, frozen, roundFrames, killfieldDelayFrames, matchSeed,
      matchScore: matchScore.slice(), streak: { ...streak },
      seatController: seatController.slice(), hybridSeats: hybridSeats.map((entry) => ({ ...entry })),
      hybridQueues: structuredClone(hybridQueues),
      tasMapConfig,
      fable: fableRuntime.capture(),
      stateful: statefulRuntime.capture(),
      ranked: tasRankedOpponent?.capture(),
    } };
  },
  restore(snapshot, { background = false } = {}) {
    if (wasm.kf_restore(handle, snapshot.engine) !== 1) throw new Error("TAS restore failed");
    const state = snapshot.js;
    ({ currentRound, frozen, roundFrames, killfieldDelayFrames, matchSeed } = state);
    matchScore = state.matchScore.slice();
    streak = { ...state.streak };
    seatController = state.seatController.slice();
    hybridSeats = state.hybridSeats.map((entry) => ({ ...entry }));
    hybridQueues = structuredClone(state.hybridQueues);
    tasMapConfig = state.tasMapConfig;
    fableRuntime.restore(state.fable);
    statefulRuntime.restore(state.stateful);
    tasRankedOpponent = RankedOpponent.restore(state.ranked);
    if (!background) {
      resetTasClock();
      syncTeamColors();
    }
  },
  release(snapshot) {
    wasm.kf_snapshot_free(snapshot.engine);
    statefulRuntime.release(snapshot.js.stateful);
  },
  step(inputs, options) {
    const intentSeat = options.intentSeat;
    const primeLaika = intentSeat !== undefined && options.controllers[intentSeat] === "laika" &&
      seatController[intentSeat] !== "laika";
    const generators = updateTasGenerators(wasm, handle, seatController, options.controllers, fableRuntime, statefulRuntime, tasRankedOpponent);
    if (generators) {
      seatController = options.controllers;
      hybridSeats = generators.policySeats;
      tasRankedOpponent = generators.ranked;
    }
    if (primeLaika) wasm.kf_tas_plan_laika_now(handle, intentSeat);
    const nextRoundSeed = tasMapConfig.mapSeeds ? mapSeed(tasMapConfig, currentRound) : null;
    const flags = tick({ tasInputs: inputs, silent: options.silent, nextRoundSeed, recordedActions: options.recordedActions ?? null });
    if (!options.background) {
      if (flags & 1) renderer.mazePath = null;
      tasPaintDirty = true;
    }
    return flags;
  },
};

function createVideoReplay(engine, module) {
  const runtime = new FableControllers(module);
  let game = null, config, controllers, policySeats, ranked, round, lastFlags = 0, lastInput, lastAction;
  const read = () => renderBuffer(engine, game);
  const stateful = new StatefulControllers(controller => policyForController(policies, controller), read, () => ({ seed: config?.seed ?? 0 }));
  const dispose = () => {
    stateful.reset();
    if (game !== null) { engine.kf_free(game); game = null; }
  };
  return {
    read, dispose,
    get lastFlags() { return lastFlags; },
    get lastInput() { return lastInput; },
    get lastAction() { return lastAction; },
    reset(nextConfig) {
      dispose();
      config = nextConfig;
      controllers = config.controllers;
      ({ game, policySeats, ranked } = newTasGame(engine, config));
      runtime.reset();
      stateful.reset(config.controllers);
      round = read()[9];
      lastFlags = 0;
    },
    step(inputs, options = {}) {
      lastInput = inputs;
      lastAction = null;
      const generators = updateTasGenerators(engine, game, controllers, options.controllers, runtime, stateful, ranked);
      if (generators) {
        controllers = options.controllers;
        ({ policySeats, ranked } = generators);
      }
      const { overrides, sound } = applyTasInput(engine, game, config, inputs, ranked, controllers);
      const observerSeats = [];
      for (const { seat, controller } of policySeats) {
        const overridden = !!(inputs[seat] & TAS_OVERRIDE_BIT);
        const rec = options.recordedActions;
        if (isObserverController(controller)) {
          const mask = overridden ? (inputs[seat] & 31) : (rec != null ? ((rec >>> (8 * seat)) & 255) : 255);
          const syncTransition = (!overridden && rec != null)
            ? ((rec & (1 << (16 + seat))) ? 1 : ((rec & (1 << (18 + seat))) ? 2 : 0))
            : 0;
          if (mask !== 255 && stateful.observeOnly(seat, controller, syncTransition)) {
            const action = r21MaskToAction(mask);
            if (seat === 0) lastAction = action;
            engine.kf_set_hybrid_action(game, seat, action);
            stateful.applied(seat, action);
            observerSeats.push(seat);
            continue;
          }
        } else if (!overridden && rec != null && !isStatefulController(controller) &&
            controller !== "fable" && !(seat === 0 && controller === "hybrid" && ranked)) {
          const recMask = (rec >>> (8 * seat)) & 255;
          if (recMask !== 255) {
            const action = r21MaskToAction(recMask);
            if (seat === 0) lastAction = action;
            engine.kf_set_hybrid_action(game, seat, action);
            continue;
          }
        }
        const action = resolvePolicyAction(engine, game, seat, controller, controllers[1 - seat],
          runtime, stateful, ranked, inputs[seat]);
        if (seat === 0) lastAction = action;
        engine.kf_set_hybrid_action(game, seat, action);
        if (isObserverController(controller)) observerSeats.push(seat);
      }
      const nextSeed = config.mapSeeds ? mapSeed(config, round) : null;
      lastFlags = advanceGame(engine, game, overrides, nextSeed) | sound;
      if (observerSeats.length && typeof engine.kf_tas_actions === "function") {
        const packed = engine.kf_tas_actions(game);
        for (const seat of observerSeats) {
          const mask = (packed >> (8 * seat)) & 255;
          if (mask !== 255) stateful.applied(seat, r21MaskToAction(mask));
        }
      }
      ranked?.afterStep(engine, game, lastFlags);
      if (lastFlags & 1) round = read()[9];
      return lastFlags;
    },
    roundEnded: () => read()[14] > 0.5,
    roundTail: () => engine.kf_tas_round_tail(game),
    deadSeats: () => deadTasSeats(read()),
    frameSyncMask: () => stateful.lastSyncMask(),
    capture() {
      const snapshot = engine.kf_snapshot(game);
      if (!snapshot) throw new Error("TAS snapshot allocation failed");
      return { snapshot, controllers, policySeats, fable: runtime.capture(), stateful: stateful.capture(), ranked: ranked?.capture() };
    },
    restore(saved) {
      const { snapshot, fable } = saved;
      if (engine.kf_restore(game, snapshot) !== 1) throw new Error("TAS restore failed");
      round = read()[9];
      ({ controllers, policySeats } = saved);
      runtime.restore(fable);
      stateful.restore(saved.stateful);
      ranked = RankedOpponent.restore(saved.ranked);
    },
    release(saved) {
      engine.kf_snapshot_free(saved.snapshot);
      stateful.release(saved.stateful);
    },
  };
}

async function importRankedProject(module, record, { onProgress } = {}) {
  const { settings, frames, events } = await readRankedReplay(record);
  const config = { seed: record.seed, controllers: [settings.opponent, "manual"], ranked: settings };
  const engine = (await WebAssembly.instantiate(module, {})).exports;
  const adapter = createVideoReplay(engine, module);
  const maps = [];
  const createMap = () => ({ id: `map-${maps.length + 1}`, inputs: [], frame: 0, completed: false, endFrame: null });
  let current = createMap();
  maps.push(current);
  try {
    adapter.reset(config);
    let eventIndex = 0, yieldAt = performance.now() + 16;
    for (let index = 0; index < frames.length; index++) {
      const edges = [];
      while (events[eventIndex]?.frame === index) edges.push(events[eventIndex++].value);
      const input = toTasReplayInput(frames[index], edges);
      current.inputs.push(input);
      if (adapter.step(input) & 1) {
        current.completed = true;
        current.endFrame = current.inputs.length;
        current = createMap();
        maps.push(current);
      }
      if (performance.now() >= yieldAt) {
        onProgress?.(index + 1, frames.length);
        await new Promise(resolve => setTimeout(resolve, 0));
        yieldAt = performance.now() + 16;
      }
    }
    onProgress?.(frames.length, frames.length);
    return {
      format: TAS_FORMAT, version: RANKED_REPLAY_PROJECT_VERSION, fps: TAS_FPS,
      identity: tasIdentity, config, maps, activeMapIndex: 0,
    };
  } finally {
    adapter.dispose();
  }
}

async function exportRankedProject(module, { onProgress } = {}) {
  const project = tasSession.exportProject({ withSlots: false });
  await ensureProjectControllersReady(project);
  const { config } = project;
  if (!rankedExportAllowed(config) || tasSession.hasGeneratorChanges) throw new Error("当前设置无法保存为原版录像 / These settings cannot be represented in an original replay");
  const estimate = tasSession.globalTimeline().length;
  project.activeMapIndex = 0;
  for (const map of project.maps) map.frame = 0;
  const engine = (await WebAssembly.instantiate(module, {})).exports;
  const adapter = createVideoReplay(engine, module);
  let replay;
  try {
    replay = new TasProject(adapter, config, project.identity, { checkpointInterval: TAS_MAX_FRAMES + 1, maxCheckpoints: 2 });
    await replay.importProjectAsync(project, { actionCache: tasSession.exportActionCache() });
    const frames = [], events = [], winners = [];
    let yieldAt = performance.now() + 16;
    while (replay.replayStep()) {
      appendRankedFrame(frames, events, adapter.lastInput, config.ranked.opponent, adapter.lastAction);
      if (adapter.lastFlags & 64) winners.push(adapter.read()[15]);
      if (performance.now() >= yieldAt) {
        onProgress?.(frames.length, Math.max(frames.length, estimate));
        await new Promise(resolve => setTimeout(resolve, 0));
        yieldAt = performance.now() + 16;
      }
    }
    return await makeRankedReplay(config, frames, events, winners, currentTasProject().title);
  } finally {
    try { replay?.dispose(); }
    finally { adapter.dispose(); }
  }
}

function sameStillVideoFrame(left, right) {
  if (!left || !right || left[4] > 1 || right[4] > 1) return false;
  if (left === right) return true;
  if (left[9] !== right[9] || left[10] !== right[10] || left[11] !== right[11] ||
      left.length !== right.length) return false;
  for (let i = 0; i < 8; i++) if (left[i] !== right[i]) return false;
  // The walls are constant within a round. Clock and ammo are not in the video.
  for (let i = HEADER + 4 * left[5]; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

function canInterpolateVideo(left, right, flags) {
  // Keep spawn, destruction and new maps on their exact physics boundaries.
  // The camera samples its own clock even when the world must hold still here.
  return right && !(flags & (1 | 64 | SOUND_EVENT_MASK)) && left[9] === right[9] &&
    left[6] === right[6] && left[7] === right[7] &&
    !sameStillVideoFrame(left, right);
}

function drawVideoScoreboard(ctx, names, colors, world, width, height) {
  const unit = height / 66;
  const center = height / 2;
  const half = width / 2;
  ctx.fillStyle = "#F9F8F5";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#E1DFD8";
  ctx.fillRect(0, height - 1, width, 1);
  ctx.textBaseline = "middle";
  ctx.font = `750 ${36 * unit}px system-ui, sans-serif`;
  ctx.fillStyle = "#171816";
  ctx.textAlign = "right";
  ctx.fillText(world[10], half - 25 * unit, center);
  ctx.textAlign = "left";
  ctx.fillText(world[11], half + 25 * unit, center);
  ctx.font = `500 ${17 * unit}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.fillStyle = "#6F6E66";
  ctx.fillText("vs", half, center);
  ctx.textAlign = "right";
  ctx.fillText(lang === "zh" ? `第 ${world[9]} 回合` : `Round ${world[9]}`, width - 22 * unit, center, width / 5);
  ctx.font = `650 ${23 * unit}px system-ui, sans-serif`;
  names.forEach((name, seat) => {
    const direction = seat === 0 ? -1 : 1;
    const x = half + direction * 111 * unit;
    ctx.textAlign = seat === 0 ? "right" : "left";
    ctx.fillStyle = colors[seat].base;
    ctx.fillText(name, x, center, width / 4);
  });
}

async function exportTasVideo(module, { width, height, fps = C.FPS, audio = true, signal, onProgress }) {
  throwIfSeekCancelled(signal);
  if (![25, 30, 60].includes(fps)) throw new RangeError("Unsupported export frame rate");
  const project = tasSession.exportProject({ withSlots: false });
  await ensureProjectControllersReady(project);
  const estimate = Math.ceil(tasSession.globalTimeline().length * fps / C.FPS);
  if (!estimate) throw new Error(lang === "zh" ? "工程还没有可导出的帧。" : "The project has no frames to export.");
  project.activeMapIndex = 0;
  for (const map of project.maps) map.frame = 0;
  const title = currentTasProject().title ?? "Killfield TAS";
  const filename = (title.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim().slice(0, 100) || "Killfield TAS") + ".webm";
  const effects = audio ? await loadVideoSoundEffects() : null;
  throwIfSeekCancelled(signal);
  const bitrate = Math.round((height <= 720 ? 6_000_000 : 12_000_000) * fps / C.FPS);
  const encoder = await createTasVideoEncoder({ width, height, fps, bitrate, audio, signal });
  let adapter, replay;
  try {
    throwIfSeekCancelled(signal);
    const canvas = renderCanvas(width, height);
    const output = new Renderer(canvas, { fixedSize: true });
    if (!output.ctx) throw new Error("2D canvas is unavailable");
    const engine = (await WebAssembly.instantiate(module, {})).exports;
    adapter = createVideoReplay(engine, module);
    replay = new TasProject(adapter, project.config, project.identity, {
      checkpointInterval: TAS_MAX_FRAMES + 1, maxCheckpoints: 2,
    });
    await replay.importProjectAsync(project, { signal, actionCache: tasSession.exportActionCache() });
    // Keep the recorded red/black pairing in the exported film and scoreboard.
    const colors = [0, 1].map((seat) => ROLE_COLORS[replay.roles[seat]]);
    const scoreboardHeight = Math.round(height * (66 / 1080));
    const events = [];
    let completed = 0, steps = 0, left, painted, paintedControllers;
    let yieldAt = performance.now() + 32, progressAt = 0;

    function paint(right, alpha) {
      if ((!right || alpha === 0) && sameStillVideoFrame(painted, left.world) &&
          left.controllers.every((controller, seat) => controller === paintedControllers?.[seat])) return true;
      const video = { scoreboardHeight, shake: left.world[4], shakeSample: tasShakeSample(left.frame, alpha) };
      if (right && alpha > 0) {
        left.poses ??= captureRenderState(left.world);
        draw(right, colors, left.poses, alpha, null, output, video);
        painted = null;
      } else {
        draw(left.world, colors, null, 1, null, output, video);
        painted = left.world;
      }
      const names = left.controllers.map(controller => controller === "manual"
        ? (lang === "zh" ? "玩家" : "Player") : CONTROLLER_NAMES[controller]);
      drawVideoScoreboard(output.ctx, names, colors, left.world, width, scoreboardHeight);
      paintedControllers = left.controllers;
      return false;
    }

    async function yieldIfDue(now) {
      if (now < yieldAt) return;
      await new Promise(resolve => setTimeout(resolve, 0));
      yieldAt = performance.now() + 32;
    }

    async function emitInterval(right) {
      if (!left) return;
      const interpolate = fps !== C.FPS && canInterpolateVideo(left.world, right, adapter.lastFlags);
      const end = steps * fps;
      const start = end - fps;
      // Compare integer time units. Each sample appears at completed/fps and
      // this physics interval spans (steps - 1)/25 through steps/25.
      while (completed * C.FPS < end) {
        throwIfSeekCancelled(signal);
        const alpha = (completed * C.FPS - start) / fps;
        const reuse = paint(interpolate ? right : null, alpha);
        await encoder.addFrame(canvas, { reuse });
        completed++;
        const now = performance.now();
        if (now >= progressAt) {
          onProgress?.({ completed, total: Math.max(estimate, completed + 1) });
          progressAt = now + 100;
        }
        if (now >= yieldAt) await yieldIfDue(now);
      }
    }

    onProgress?.({ completed, total: estimate });
    while (true) {
      throwIfSeekCancelled(signal);
      if (!replay.replayStep()) break;
      const world = adapter.read();
      await emitInterval(world);
      const flags = adapter.lastFlags & SOUND_EVENT_MASK;
      if (effects && flags) events.push([steps * VIDEO_AUDIO_RATE / C.FPS, flags]);
      left = { world: world.slice(), frame: replay.frame, controllers: replay.controllersAt() };
      steps++;
    }
    await emitInterval(null);
    onProgress?.({ completed, total: completed });
    if (effects) {
      for (const pcm of mixVideoAudio(events, effects, completed * (VIDEO_AUDIO_RATE / fps))) {
        throwIfSeekCancelled(signal);
        await encoder.addAudio(pcm);
        const now = performance.now();
        if (now >= yieldAt) await yieldIfDue(now);
      }
    }
    const blob = await encoder.finish();
    return { blob, filename };
  } finally {
    try { replay?.dispose(); }
    finally { adapter?.dispose(); encoder.close(); }
  }
}

function predictHumanForRender(buf, alpha) {
  const human = MODES[mode].humanTank;
  if (human === null || paused || frozen || buf[14] > 0.5) return null;
  const nWalls = buf[5] | 0;
  const o = HEADER + nWalls * 4 + human * 6;
  if (buf[o + 3] < 0.5) return null;
  const pose = { x: buf[o], y: buf[o + 1], rotation: buf[o + 2] };
  // Same fixed one-frame window the authoritative tick uses. Scaling it by
  // alpha instead would shrink the averaging interval as the frame drains and
  // make the predicted direction flicker on and off near the threshold.
  const strengths = keyboard.sampleWindowStrengths(STEP_MS);
  const input = touchControls.resolveMovement(strengths, pose.rotation);
  if (!(input.forward || input.backup || input.turnLeft || input.turnRight)) {
    return { tank: human, pose };
  }
  wasm.kf_predict_human_pose(
    handle, human, input.forward, input.backup, input.turnLeft, input.turnRight, scratchPtr,
  );
  const predicted = new Float32Array(wasm.memory.buffer, scratchPtr, 3);
  return {
    tank: human,
    pose: interpolatePredictedPose(pose, {
      x: predicted[0], y: predicted[1], rotation: predicted[2],
    }, alpha),
  };
}

function syncImmediateHumanFire() {
  const pressed = keyboardFirePressed || touchFirePressed;
  if (pressed === immediateFirePressed) return;
  immediateFirePressed = pressed;
  const human = MODES[mode].humanTank;
  if (wasm === null || handle === null || human === null) return;
  // A release is always safe and must not be lost while paused/frozen, or the
  // next press could inherit a latched trigger. Only creation is gated.
  if (pressed && (paused || frozen)) return;
  if (wasm.kf_set_fire_immediate(handle, human, pressed ? 1 : 0)) {
    sounds.playEvent(["fire"]);
    // The next recorded frame replays this edge before its physics step, which
    // is equivalent because a freshly spawned bullet moves on the next frame.
    if (typeof matchRecorder !== 'undefined' && matchRecorder?.active && human === 1) matchRecorder.recordFireEdge();
  }
}

function frame(now) {
  if (mode === "tas") {
    const elapsed = Math.max(0, Math.min(MAX_CATCHUP_MS, now - last));
    last = now;
    const hold = paused ? tasUI.stepHoldForFrame?.(now) : null;
    if ((paused && !hold) || tasUI.busy) accumulator = 0;
    else {
      // A hold has its own activation edge, then shares the playback tick
      // rate and interpolator. It never turns on playback/recording mode.
      accumulator = hold && !hold.clocked ? STEP_MS : Math.min(MAX_CATCHUP_MS, accumulator + elapsed * tasUI.speed);
      if (hold) hold.clocked = true;
      const deadline = performance.now() + TAS_STEP_SLICE_MS;
      while (accumulator >= STEP_MS && (!paused || (hold && tasUI.stepHoldMoving)) && !tasUI.busy) {
        accumulator -= STEP_MS;
        try {
          previousRenderState = captureRenderState(renderBuffer());
          if (hold) {
            if (!tasUI.advanceStepHold(hold)) { accumulator = 0; break; }
          } else tasUI.tick();
        }
        catch (error) { console.error("TAS playback failed", error); tasUI.stopRecording(); paused = true; tasUI.status(error.message, true); }
        if (performance.now() >= deadline) break;
      }
    }
    // A seek may yield after restoring a checkpoint or replaying a chunk.
    // Keep the committed canvas until that operation reaches its target;
    // even a frozen render buffer would jitter if drawn with the replay clock.
    if (!tasUI.busy) {
      // A UI hiccup must never take the render loop down with it: the frame
      // callback stops rescheduling itself once an exception escapes.
      try {
        tasUI.flushPlaybackUI();
        const smooth = !paused || (hold && tasUI.stepHoldMoving);
        if (tasPaintDirty || renderer.sizeDirty || smooth) {
          const alpha = smooth ? Math.min(1, accumulator / STEP_MS) : 1;
          if (smooth && !tasUI.hooks?.fullscreen?.()) tasUI.syncPlaybackScroll?.(alpha, hold?.direction);
          // Evaluate assistGhosts BEFORE renderBuffer(): assistGhosts() may trigger previewActions()
          // (capture/step/restore), which can reallocate/free h.render in WASM memory. Reading
          // renderBuffer() beforehand caused a use-after-free view -> red screen / missing tanks!
          const assist = tasUI.assistGhosts?.() ?? null;
          draw(renderBuffer(), activeTankColors(), previousRenderState, alpha, null, renderer, null, assist);
          if (tasPaintDirty) updateScoreboard();
          tasPaintDirty = false;
        }
      } catch (error) {
        console.error("TAS UI refresh failed", error);
        tasPaintDirty = false;
      }
    }
    requestAnimationFrame(frame);
    try {
      scheduleTasIntents();
      scheduleTasWarmCache();
    } catch (error) {
      console.warn("TAS background scheduling failed", error);
      tasIntentAfter = performance.now() + 1000;
    }
    return;
  }
  const budget = simulationBudget(
    accumulator, now - last, STEP_MS, MAX_CATCHUP_MS, mode === "play",
  );
  last = now;
  if (paused) {
    // Don't let the gap pile up while paused, or unpausing would fast-forward.
    accumulator = 0;
  } else {
    // Observer inference is synchronous. When several ticks are due, draw between
    // batches rather than multiplying one model stall by six catch-up ticks.
    // Deferred ticks still execute their full policy on the next animation turn.
    const slice = mode === "watch" && budget.steps > 1 &&
      hybridSeats.some(({ controller }) => isObserverController(controller));
    const deadline = slice ? performance.now() + WATCH_OBSERVER_CATCHUP_SLICE_MS : Infinity;
    accumulator = runSimulationBudget(budget, STEP_MS, () => {
      previousRenderState = captureRenderState(renderBuffer());
      tick();
    }, slice ? () => performance.now() >= deadline : null);
  }
  const renderAlpha = paused ? 1 : Math.min(1, accumulator / STEP_MS);
  const localPlayer = predictHumanForRender(renderBuffer(), renderAlpha);
  // Re-fetch renderBuffer() after predictHumanForRender() in case kf_predict_human_pose grew WASM memory.
  draw(renderBuffer(), activeTankColors(), previousRenderState, renderAlpha, localPlayer);
  updateScoreboard();
  if (matchRecorder?.limitReached) finalizeMatchRecording();
  syncRecordClock();
  requestAnimationFrame(frame);
}

function togglePause() {
  if (mode === "tas" && tasUI.busy) return;
  if (mode === "tas") { tasUI.togglePlayback(); return; }
  if (paused && matchNeedsModelReload) {
    matchNeedsModelReload = false;
    paused = false;
    newGame();
    return;
  }
  paused = !paused;
  if (!paused && handle !== null) {
    previousRenderState = captureRenderState(renderBuffer());
    accumulator = 0;
    last = performance.now();
  }
  if (matchRecorder) {
    if (paused) matchRecorder.pause();
    else matchRecorder.resume();
  }
  syncPauseButton();
  updateScoreboard();
  syncRecordControls();
  if (mode === "tas") tasUI.refresh();
}

// Drawn rather than typed so the glyph is identical (not an emoji-presentation
// variant) on iOS and desktop alike.
const PAUSE_ICON =
  '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">' +
  '<rect x="3" y="2.5" width="3.6" height="11" rx="0.7" fill="currentColor"/>' +
  '<rect x="9.4" y="2.5" width="3.6" height="11" rx="0.7" fill="currentColor"/>' +
  "</svg>";
const PLAY_ICON =
  '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">' +
  '<path d="M4 2.6 13.2 8 4 13.4Z" fill="currentColor"/>' +
  "</svg>";
const SOUND_ON_ICON =
  '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
  '<path d="M2 6h3l3-3v10l-3-3H2Z" fill="currentColor"/>' +
  '<path d="M10 5.2c1.6 1.4 1.6 4.2 0 5.6M12 3.5c3 2.5 3 6.5 0 9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>' +
  "</svg>";
const SOUND_OFF_ICON =
  '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
  '<path d="M2 6h3l3-3v10l-3-3H2Z" fill="currentColor"/>' +
  '<path d="m10 6 4 4m0-4-4 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
  "</svg>";

function syncPauseButton() {
  const s = t();
  stage.classList.toggle('tas-playing', mode === 'tas' && !paused);
  pauseButton.innerHTML = paused ? PLAY_ICON : PAUSE_ICON;
  pauseButton.setAttribute("aria-label", paused ? s.pauseExit : s.pauseEnter);
}

function syncSoundButton() {
  soundButton.innerHTML = sounds.enabled ? SOUND_ON_ICON : SOUND_OFF_ICON;
  soundButton.setAttribute("aria-label", sounds.enabled ? t().soundMute : t().soundUnmute);
}

function toggleSound() {
  sounds.setEnabled(!sounds.enabled);
  syncSoundButton();
}

// 支持 ?mute=1 静音启动，方便录屏或后台自动化。
try {
  if (new URLSearchParams(location.search).has("mute")) sounds.setEnabled(false);
} catch {
  // file:// or a sandboxed frame may reject location parsing; sound stays on.
}

function fullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}

const stageToolbar = document.querySelector('.stage-toolbar');
// The record button lives in the page header, which native fullscreen leaves
// behind. Move it into the stage while fullscreen so a recording can still be
// stopped without exiting first.
let recordHomeParent = null;

function mountRecordControls(active) {
  if (!recordButton) return;
  if (active) {
    if (recordButton.parentElement !== stageToolbar) {
      recordHomeParent = recordButton.parentElement;
      stageToolbar.append(recordButton);
      if (autoRecordField) stageToolbar.append(autoRecordField);
    }
    return;
  }
  if (!recordHomeParent) return;
  recordHomeParent.append(recordButton);
  if (autoRecordField) recordHomeParent.append(autoRecordField);
  recordHomeParent = null;
}
let tasChromeTimer = null;
let chromePointer = null;

function tasIsFullscreen() {
  return mode === 'tas' && (fullscreenElement() === stage || stage.classList.contains('pseudo-fullscreen'));
}

function setTasChromeVisible(visible) {
  clearTimeout(tasChromeTimer);
  const hidden = tasIsFullscreen() && !visible;
  stage.classList.toggle('tas-chrome-hidden', hidden);
  const controls = document.getElementById('tas-global');
  if (controls) controls.inert = hidden;
  if (tasIsFullscreen() && visible && !paused) {
    tasChromeTimer = setTimeout(() => setTasChromeVisible(false), 2000);
  }
}

function mountTasGameControls() {
  pauseButton.hidden = mode === 'tas';
  const hudRight = document.getElementById('stage-hud-right');
  const destination = mode === 'tas'
    ? document.getElementById('tas-game-controls')
    : (typeof hudRight?.append === 'function' ? hudRight : stage.querySelector('.canvas-wrap'));
  if (destination && stageToolbar.parentElement !== destination) destination.append(stageToolbar);
  setTasChromeVisible(true);
}

function bindTasChrome() {
  stage.addEventListener('pointermove', event => {
    if (!tasIsFullscreen()) return;
    if (chromePointer?.[0] === event.clientX && chromePointer?.[1] === event.clientY) return;
    chromePointer = [event.clientX, event.clientY];
    if (!paused && stage.getBoundingClientRect().bottom - event.clientY > 72) return;
    setTasChromeVisible(true);
  });
  stage.addEventListener('pointerdown', event => {
    if (!tasIsFullscreen()) return;
    const control = event.target.closest('button, input, select, summary, [role="option"]');
    setTasChromeVisible(paused || !!control);
  });
  stage.addEventListener('focusin', event => {
    if (tasIsFullscreen() && paused && event.target.closest('#tas-global')) setTasChromeVisible(true);
  });
}

function setPseudoFullscreen(active) {
  stage.classList.toggle("pseudo-fullscreen", active);
  document.body.style.overflow = active ? "hidden" : "";
  syncFullscreenButton();
}

function syncOrientationHint() {
  const fullscreen = fullscreenElement() === stage || stage.classList.contains("pseudo-fullscreen");
  const portrait = window.matchMedia?.("(orientation: portrait)").matches
    ?? window.innerHeight > window.innerWidth;
  orientationHint.hidden = !(fullscreen && portrait);
}

async function preferLandscape() {
  if (!screen.orientation?.lock) return;
  try {
    await screen.orientation.lock("landscape");
  } catch {
    // iOS and some embedded browsers only support physical device rotation.
  } finally {
    syncOrientationHint();
  }
}

function releaseOrientationLock() {
  try { screen.orientation?.unlock?.(); } catch { /* optional platform feature */ }
}

async function toggleFullscreen() {
  if (fullscreenElement()) {
    releaseOrientationLock();
    await (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    return;
  }
  if (stage.classList.contains("pseudo-fullscreen")) {
    releaseOrientationLock();
    setPseudoFullscreen(false);
    return;
  }
  const request = stage.requestFullscreen || stage.webkitRequestFullscreen;
  if (!request) {
    setPseudoFullscreen(true);
    await preferLandscape();
    return;
  }
  try {
    await request.call(stage);
    if (fullscreenElement() !== stage) setPseudoFullscreen(true);
    await preferLandscape();
  } catch {
    setPseudoFullscreen(true);
    await preferLandscape();
  }
}

let matchChromeTimer = null;
let matchChromeHover = false;

function matchIsFullscreen() {
  return mode !== "tas" && (fullscreenElement() === stage || stage.classList.contains("pseudo-fullscreen"));
}

function setMatchChromeVisible(visible, { keepOpen = false } = {}) {
  clearTimeout(matchChromeTimer);
  matchChromeTimer = null;
  const active = matchIsFullscreen();
  const hidden = active && !visible;
  stage.classList.toggle("match-chrome-hidden", hidden);
  const hudRight = document.getElementById("stage-hud-right");
  if (hudRight) hudRight.inert = hidden;
  if (active && visible && !keepOpen) {
    matchChromeTimer = setTimeout(() => {
      if (!matchChromeHover) setMatchChromeVisible(false);
    }, 2200);
  }
}

function bindMatchFullscreenChrome() {
  const inControlHotzone = (event) => {
    if (event.target?.closest?.("#stage-hud-right")) return true;
    const rect = document.getElementById("stage-hud-right")?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return false;
    return event.clientX >= rect.left - 8 && event.clientX <= rect.right + 8 &&
      event.clientY >= rect.top - 8 && event.clientY <= rect.bottom + 8;
  };
  stage.addEventListener("pointermove", (event) => {
    if (!matchIsFullscreen()) return;
    const overControls = inControlHotzone(event);
    matchChromeHover = overControls;
    if (overControls) {
      setMatchChromeVisible(true, { keepOpen: true });
    } else if (!stage.classList.contains("match-chrome-hidden")) {
      setMatchChromeVisible(true, { keepOpen: false });
    }
  }, { passive: true });
  stage.addEventListener("pointerdown", (event) => {
    if (!matchIsFullscreen()) return;
    const overControls = inControlHotzone(event);
    matchChromeHover = overControls;
    setMatchChromeVisible(true, { keepOpen: overControls });
  }, { passive: true });
  stage.addEventListener("pointerleave", () => {
    matchChromeHover = false;
    if (matchIsFullscreen() && !stage.classList.contains("match-chrome-hidden")) {
      setMatchChromeVisible(true, { keepOpen: false });
    }
  }, { passive: true });
  stage.addEventListener("focusin", (event) => {
    if (matchIsFullscreen() && event.target?.closest?.("#stage-hud-right")) {
      setMatchChromeVisible(true, { keepOpen: true });
    }
  });
}

function syncFullscreenButton() {
  const active = fullscreenElement() === stage || stage.classList.contains("pseudo-fullscreen");
  fullscreenButton.textContent = active ? "⤢" : "⛶";
  fullscreenButton.setAttribute("aria-label", active ? t().fullscreenExit : t().fullscreenEnter);
  mountRecordControls(active);
  renderer.sizeDirty = true;
  syncOrientationHint();
  setTasChromeVisible(!active || paused);
  tasUI?.restoreFullscreenEditor?.();
  matchChromeHover = false;
  setMatchChromeVisible(true, { keepOpen: !active });
}

function toggleLanguage() {
  lang = lang === "en" ? "zh" : "en";
  saveLang(lang);
  applyLanguage();
}

// -------------------------------------------------------------------- boot

function setBootStage(message, progress = null) {
  if (bootText) bootText.textContent = message;
  if (bootFill && typeof progress === "number") {
    bootFill.style.width = `${Math.max(5, Math.min(100, Math.round(progress * 100)))}%`;
  }
}

function failBoot(error) {
  console.error(error);
  if (!bootOverlay) return;
  bootOverlay.classList.add("boot-failed");
  const card = bootOverlay.querySelector(".boot-card");
  if (!card) return;
  const s = t();
  card.replaceChildren();
  const title = document.createElement("strong");
  title.textContent = s.bootFailTitle;
  const detail = document.createElement("span");
  detail.className = "boot-detail";
  detail.textContent = error?.message ?? String(error);
  const hint = document.createElement("span");
  hint.className = "boot-detail";
  hint.textContent = "Needs an HTTP server (not file://) with kf_engine.wasm and policies under src/ and assets/.";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = s.bootRetry;
  retry.addEventListener("click", () => location.reload());
  card.append(title, detail, hint, retry);
}

const TAS_ASSIST_SOURCES_API = '/api/tas/assist-sources';
const tasAssistSourceWrites = [Promise.resolve(), Promise.resolve()];
let tasAssistApiUnavailable = false;

async function readTasAssistSources() {
  if (tasAssistApiUnavailable) return null;
  try {
    const response = await fetch(TAS_ASSIST_SOURCES_API, { cache: 'no-store', signal: AbortSignal.timeout(1200) });
    const isJson = (response.headers?.get?.('Content-Type') || '').includes('application/json');
    if (response.ok && isJson) return (await response.json()).sources;
    if ([404, 405, 501].includes(response.status) || !isJson) tasAssistApiUnavailable = true;
  } catch { /* A static/browser-only viewer still uses localStorage. */ }
  return null;
}

function persistTasAssistSource(seat, source) {
  if (tasAssistApiUnavailable) return;
  tasAssistSourceWrites[seat] = tasAssistSourceWrites[seat].then(async () => {
    if (tasAssistApiUnavailable) return;
    try {
      const response = await fetch(TAS_ASSIST_SOURCES_API, { method: 'POST', keepalive: true,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seat, source }),
        signal: AbortSignal.timeout(1800) });
      if ([404, 405, 501].includes(response.status)) tasAssistApiUnavailable = true;
    } catch { /* The browser copy was already stored synchronously. */ }
  });
}

async function boot() {
  // Apply the saved theme before anything paints, and without animating.
  applyThemeMode(themeMode, { animate: false });
  const assistSources = readTasAssistSources();  setBootStage(t().bootEngine, 0.22);
  // Boot opens only the user's configured default auto-load models (defaults to upstream repo models + Hybrid).
  const initialBuiltinAutoIds = autoLoadModels.filter((id) => {
    const spec = controllerSpec(id);
    return spec && spec.kind === "policy" && !spec.imported;
  });
  const [engineBytes, loadedPolicies, imported] = await Promise.all([
    fetch("kf_engine.wasm?v=intents-20261126").then((res) => {
      if (!res.ok) throw new Error(`Engine: HTTP ${res.status}`);
      return res.arrayBuffer();
    }),
    loadCorePolicies(HybridPolicy, undefined, initialBuiltinAutoIds).catch((error) => {
      console.warn("部分默认模型启动加载失败，回退至按需加载", error);
      return loadCorePolicies(HybridPolicy, undefined, []);
    }),
    listImportedModels().catch((error) => {
      console.warn("模型库读取失败", error);
      return [];
    }),
  ]);
  const wasmResult = await WebAssembly.instantiate(engineBytes, {});
  tasWasm = wasmResult.instance.exports;
  tasModule = wasmResult.module;
  wasm = tasWasm;
  handleEngine = tasWasm;
  setBootStage(t().bootModels, 0.62);
  const exportVideo = options => exportTasVideo(tasModule, options);
  // Fable 的两份沙箱引擎改为用到时再实例化，避免冷启动阻塞。
  fableRuntime = new FableControllers(tasModule);
  setBootStage(t().bootVerify, 0.86);
  globalThis.__fableBrains = fableRuntime.brains;
  policies = loadedPolicies;
  importedModels = imported;
  // Register the model index before project restore. Auto-load any imported models explicitly enabled by the user.
  await loadImportedPolicies(policies, HybridPolicy, imported).catch((error) => {
    console.warn("导入模型加载失败", error);
  });
  const extraAutoIds = autoLoadModels.filter((id) => {
    const spec = controllerSpec(id);
    return spec && spec.kind === "policy" && spec.imported && !policies.has(id);
  });
  if (extraAutoIds.length) {
    await Promise.allSettled(extraAutoIds.map((id) => ensurePolicyLoaded(policies, id)));
  }
  if (autoLoadModels.includes("v71")) {
    ensureV7Runtime().catch(() => {});
  }
  if (wasm.kf_tas_version?.() !== 1 || typeof wasm.kf_tas_actions !== "function" ||
      typeof wasm.kf_tas_set_generator !== "function" || typeof wasm.kf_tas_plan_laika_now !== "function") {
    throw new Error("Engine needs TAS snapshots and frame overrides; rebuild kf_engine.wasm");
  }
  const [engineHash, modelHashes] = await Promise.all([
    sha256Bytes(engineBytes),
    policyFingerprints(policies, sha256Bytes, { includeLazyBuiltins: true }),
  ]);
  tasIdentity = { engine: engineHash, ...modelHashes };
  scratchPtr = wasm.kf_scratch_ptr();
  if (wasm.kf_hybrid_schema_version() !== 24 || wasm.kf_hybrid_observation_len() !== HYBRID_OBS_DIM + HYBRID_BULLET_SLOTS) {
    throw new Error("Hybrid observation layout mismatch between engine and viewer");
  }
  ["controller-0", "controller-1", "play-opponent"].forEach((id) => {
    const select = document.getElementById(id);
    populateAiPicker(select.closest("[data-theme-picker]"), select.value);
  });
  restoreMatchAiSelections();
  ["controller-0", "controller-1", "play-opponent"].forEach((id) => {
    const select = document.getElementById(id);
    populateAiPicker(select.closest("[data-theme-picker]"), select.value);
  });
  mountPickers();
  if (new URLSearchParams(location.search).has("tas")) lang = "zh";
  tasDrafts = new DraftRepository({ onStatus() { tasUI?.refreshDraftStatus(); } });
  tasProjects = new ProjectLibrary();
  window.addEventListener('pagehide', (event) => {
    tasUI?.flushViewPositions(true);
    if (matchRecorder) finalizeMatchRecording({ reason: 'pagehide' });
    if (tasSession && !tasUI.busy && !tasSession.busy) {
      const actionCache = tasSession.exportActionCache();
      if (tasProject?.id && actionCache?.maps?.length) {
        tasIntentCache?.saveActionCache?.(tasProject.id, actionCache).catch(() => {});
      }
      if (tasUI?.unsaved || tasSaveGeneration !== tasSavedGeneration) {
        const project = tasSession.exportProject();
        tasDrafts.saveBeforeUnload(project, undefined, { actionCache });
        tasProjects.saveBeforeUnload({ ...currentTasProject(), project, actionCache });
      }
    }
    // Synchronously release WebWorker, WASM heaps, and 100-220MB weight buffers on
    // reload/close so Chromium/Edge reclaims virtual address space in the renderer
    // process instead of hitting OOM after consecutive refreshes.
    if (!event?.persisted) {
      abortTasLoad(false);
      cancelTasAdvisoryWorker();
      if (tasAdvisoryWorker) {
        try { tasAdvisoryWorker.terminate(); } catch {}
        tasAdvisoryWorker = null;
      }
      tasWorkerInitedModels.clear();
      tasWorkerPendingModels.clear();
      tasAdvisoryExtracted = null;
      try { statefulRuntime?.reset?.([]); } catch {}
      try { intentStatefulRuntime?.reset?.([]); } catch {}
      if (tasParked !== null) {
        try { tasAdapter.release(tasParked); } catch {}
        tasParked = null;
      }
      if (tasSession && !tasSession.disposed) {
        try { tasSession.dispose(); } catch {}
      }
      if (handle !== null) {
        try { (handleEngine ?? wasm)?.kf_free?.(handle); } catch {}
        handle = null;
      }
      if (policies) {
        for (const id of [...policies.keys()]) {
          try { unloadPolicy(policies, id); } catch {}
        }
      }
    }
  });
  for (const type of ["pointerdown", "pointerup", "keydown", "wheel"]) {
    window.addEventListener(type, () => {
      if (mode === "tas") tasLastInteraction = performance.now();
    }, { capture: true, passive: true });
  }
  tasUI = new TasUI(document.getElementById("tas-config"), document.getElementById("tas-panel"), {
    assistSources: await assistSources,
    persistAssistSource: persistTasAssistSource,
    language: () => lang,
    paused: () => paused,
    fullscreen: tasIsFullscreen,
    pause(value) {
      const changed = paused !== value;
      paused = value;
      if (changed) {
        tasPaintDirty = true;
        if (!value) {
          if (handle !== null) previousRenderState = captureRenderState(renderBuffer());
          if (tasIsFullscreen()) setTasChromeVisible(false);
          cancelTasAdvisoryWorker();
        } else {
          if (tasIsFullscreen()) setTasChromeVisible(true);
          wakeTasIntents();
        }
      }
      accumulator = 0;
      last = performance.now();
      syncPauseButton();
      updateScoreboard();
    },
    resetClock() { resetTasClock(); updateScoreboard(); },
    noteTimelineInteraction() { tasLastInteraction = performance.now(); },
    renderDirty() { tasPaintDirty = true; },
    beginStepHold() { cancelTasAdvisoryWorker(); },
    syncRewindColors() { syncTeamColors(); },
    endStepHold() {
      // Settle on the last committed frame, without clearing actual key
      // state or invalidating the map/rewind caches on pointerup/keyup.
      previousRenderState = null;
      accumulator = 0;
      last = performance.now();
      tasPaintDirty = true;
    },
    intentWake() { wakeTasIntents(); },
    async hydrateMapIntents(mapIndex) {
      if (!tasSession || tasSession.disposed || !tasIntentCache || !tasUI?.assist?.render) return;
      const item = tasSession.maps[mapIndex];
      if (!item) return;
      const mapKey = tasSession.mapCacheKey(mapIndex);
      if (!mapKey) return;
      const targetFrame = Math.min(item.frame ?? 0, item.inputs?.length ?? 0);
      const sources = [0, 1].map(seat => tasSession.resolvedIntentSource(seat, targetFrame, mapIndex));
      const jobs = [];
      for (let seat = 0; seat < 2; seat++) {
        const source = sources[seat];
        if (!source || source === "off") continue;
        const hKey = `${mapKey}:${seat}:${source}`;
        if (tasIntentHydrated.has(hKey) || tasIntentHydrating.has(hKey)) continue;
        tasIntentHydrating.add(hKey);
        jobs.push(tasIntentCache.load(mapKey, seat, source).then((entries) => {
          tasIntentHydrating.delete(hKey);
          tasIntentHydrated.add(hKey);
          if (!entries || !tasSession || tasSession.disposed) return;
          if (tasSession.mapCacheKey(mapIndex) !== mapKey) return;
          tasSession.hydrateIntents(mapIndex, seat, source, entries);
        }).catch(() => {
          tasIntentHydrating.delete(hKey);
        }));
      }
      if (!jobs.length) return;
      await Promise.race([
        Promise.all(jobs),
        new Promise(resolve => setTimeout(resolve, 60)),
      ]);
    },
    ensureControllers: (ids, opts) => ensureControllersReady(ids, { showLoader: true, ...opts }),
    ensureProjectControllers: (project, opts) => ensureProjectControllersReady(project, { showLoader: true, ...opts }),
    hasUnloadedControllers: (ids) => (ids ?? []).some((id) => id && isPolicyController(id) && !policies.has(id)),
    canOffloadAssistController: (id) => tasWorkerAvailable() && isWorkerAdvisorySource(id) && !!observerAssetUrls(id) &&
      typeof location !== "undefined" && location.protocol !== "file:",
    getAutoLoadModels: () => autoLoadModels.slice(),
    setAutoLoadModel,
    resetAutoLoadModels,
    isDefaultAutoLoadSet,
    isModelLoaded,
    openModelLibrary,
    async create(config) {
      await ensureControllersReady(config?.controllers, { showLoader: true });
      if (tasSession) return tasSession.newProject(config, { clearSlots: true }).then(() => tasSession);
      tasSession = new TasProject(tasAdapter, config, tasIdentity, {
        // The previous release uses the same physics when map reseeding is off.
        legacyEngine: '07100515506a81df1bbd9986be18f5b7a44d5f08392df1032fd67fe6140076e3',
        legacySeededEngine: 'f4effbe54927859b19354b2d28d687e540f045144889716372184b4026065e8d',
        compatibleEngines: [
          'a47a62e504645cc1c4bb237b7bc1bf25fd15689a74161180e24bb162d199e870',
          '0eaae55adf3fb5f1ff9a6308e3a1fa49abe8877553ad23d26ed1575d723649cb',
        ],
      });
      return tasSession;
    },
    persistDraft: persistTasDraft,
    listProjects: () => tasProjects.list(),
    currentProject: currentTasProject,
    canExportVideo: () => typeof VideoEncoder === "function" && typeof VideoFrame === "function",
    canExportVideoAudio: () => typeof AudioEncoder === "function" && typeof AudioData === "function" &&
      typeof OfflineAudioContext === "function",
    exportVideo,
    importRanked: (record, options) => importRankedProject(wasmResult.module, record, options),
    exportRanked: options => exportRankedProject(wasmResult.module, options),
    saveProject: saveTasProject,
    createNamedProject: createNamedTasProject,
    saveBeforeProjectSwitch: saveTasBeforeSwitch,
    async openProject(id, options) {
      if (id === tasProject.id) return;
      await saveTasBeforeSwitch();
      await loadTasProject(id, options);
    },
    shouldOpenLibraryAfterAbort: () => {
      const open = tasLoadOpenLibraryAfterAbort;
      tasLoadOpenLibraryAfterAbort = false;
      return open;
    },
    adoptProject(title) {
      clearTimeout(tasDraftTimer);
      tasDraftTimer = null;
      tasProject = { title: title?.trim().slice(0, 120) };
      rememberTasProject('');
    },
    archiveDraft: persistTasDraft,
    listDrafts: () => tasDrafts.list(),
    async restoreDraft(id) {
      const record = await tasDrafts.read(id);
      await ensureProjectControllersReady(record.project, { showLoader: true });
      cancelTasAdvisoryWorker();
      await tasSession.importProjectAsync(record.project, { actionCache: record.actionCache });
      return tasSession;
    },
    draftStatus: () => tasDrafts.lastStatus,
    changed: scheduleTasSave,
    revealProject: (id) => tasProjects.reveal(id),
    toggleFullscreen,
    mountGameControls: mountTasGameControls,
    showGameControls() { setTasChromeVisible(true); },
  });

  bindTasChrome();
  bindMatchFullscreenChrome();
  stage.addEventListener('wheel', event => {
    if (event.target.closest('.canvas-wrap')) tasUI.scrollMapStrip(event);
  }, { passive: false });
  fullscreenButton.addEventListener("click", () => toggleFullscreen());
  document.addEventListener("fullscreenchange", syncFullscreenButton);
  document.addEventListener("webkitfullscreenchange", syncFullscreenButton);
  screen.orientation?.addEventListener?.("change", syncOrientationHint);

  keyboard.onReroll = newGame;
  keyboard.onResetScore = resetScore;
  keyboard.onPause = togglePause;
  keyboard.onFullscreen = toggleFullscreen;
  keyboard.onRecord = toggleMatchRecording;
  keyboard.onPlayAction = resumePlayIfPaused;
  keyboard.onFireChange = (pressed) => {
    keyboardFirePressed = pressed;
    syncImmediateHumanFire();
  };
  touchControls.onPlayAction = resumePlayIfPaused;
  touchControls.onFireChange = (pressed) => {
    touchFirePressed = pressed;
    syncImmediateHumanFire();
  };
  rerollButton.addEventListener("click", () => newGame());
  resetScoreButton.addEventListener("click", () => resetScore());
  instantTurnButton.addEventListener("click", toggleInstantTurn);
  pauseButton.addEventListener("click", () => togglePause());
  soundButton.addEventListener("click", () => toggleSound());
  [...controllerSelects, playOpponentSelect].forEach(select => select.addEventListener("change", () => {
    saveMatchAiSelections();
    newGame();
    document.activeElement?.blur?.();
  }));
  forwardAlignmentInput.addEventListener("input", () => {
    touchControls.setForwardAlignmentDegrees(forwardAlignmentInput.value);
    syncForwardAlignmentControl(true);
  });
  reactionDelaySelect.addEventListener("change", () => {
    reactionDelayFrames = normaliseReactionDelay(reactionDelaySelect.value);
    try {
      localStorage.setItem(REACTION_DELAY_STORAGE_KEY, String(reactionDelayFrames));
    } catch { /* optional */ }
    const queue = hybridQueues[0];
    if (queue?.length > reactionDelayFrames) queue.splice(0, queue.length - reactionDelayFrames);
    if (handle !== null && mode === "play" && playOpponentSelect.value === "killfield") {
      wasm.kf_set_mpc_delay(handle, 0, reactionDelayFrames);
    }
    document.activeElement?.blur?.();
  });
  openingDelayInput.addEventListener("input", () => {
    openingDelaySeconds = normaliseOpeningDelay(openingDelayInput.value);
    try {
      localStorage.setItem(OPENING_DELAY_STORAGE_KEY, String(openingDelaySeconds));
    } catch { /* optional */ }
    syncOpeningDelayControl();
  });
  // In real-time play, mouse-pressing a HUD action must not redirect game keys
  // even before the button is released. Cancel mouse focus, not activation.
  // Tab and keyboard activation, popups and editable controls retain focus.
  stage.addEventListener("mousedown", event => {
    if (mode !== "play" || event.button !== 0 || document.querySelector("dialog[open]")) return;
    const button = event.target?.closest?.(".stage-toolbar button, .stage-match-actions button");
    if (!button || button.disabled) return;
    event.preventDefault();
    canvas.focus({ preventScroll: true });
  }, true);
  // Pointer users expect gameplay keys immediately after choosing a mode or
  // completing a game action. Keyboard/AT activation (click.detail === 0)
  // stays on the control; open menus, dialogs and editable inputs keep focus.
  window.addEventListener("click", event => {
    if (!(event.detail > 0) || document.querySelector("dialog[open]")) return;
    const button = event.target?.closest?.("button");
    if (!button || button.disabled || button.closest("dialog")) return;
    if (button.matches(".mode-btn")) {
      if (mode === "tas") tasUI?.focusEditor("timeline");
      else canvas.focus({ preventScroll: true });
      return;
    }
    if (mode === "tas") return; // The editor has its own timeline/game focus zones.
    if (button.classList.contains("controller-trigger") && button.getAttribute("aria-expanded") === "true") return;
    if (button.matches('[role="option"]') || button.closest(".stage-toolbar, .stage-match-actions, #play-config, #watch-config, #viewer-utilities"))
      canvas.focus({ preventScroll: true });
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || document.querySelector('dialog[open], .controller-trigger[aria-expanded="true"]')) return;
    if (stage.classList.contains("pseudo-fullscreen") && !fullscreenElement()) {
      event.preventDefault();
      releaseOrientationLock();
      setPseudoFullscreen(false);
    }
  });
  watchButton.addEventListener("click", () => setMode("watch"));
  playButton.addEventListener("click", () => setMode("play"));
  tasButton.addEventListener("click", () => setMode("tas"));
  langToggle.addEventListener("click", toggleLanguage);
  for (const button of document.querySelectorAll("[data-theme-mode]")) {
    button.addEventListener("click", () => {
      const next = button.dataset.themeMode;
      if (next === themeMode) return;
      applyThemeMode(next);
    });
  }
  document.getElementById("palette-open")?.addEventListener("click", () => openPaletteDialog());
  helpToggle.addEventListener("click", () => {
    if (!helpDialog?.open) helpDialog?.showModal();
    helpToggle.blur();
  });
  modelLibraryButton?.addEventListener("click", () => { openModelLibrary(); modelLibraryButton.blur(); });
  recordButton.addEventListener("click", () => toggleMatchRecording());
  autoRecordInput.addEventListener("change", () => {
    autoRecord = autoRecordInput.checked;
    try { localStorage.setItem(autoRecordKey, autoRecord ? '1' : '0'); } catch { /* Session-only. */ }
    syncRecordControls();
    // Turning auto-record off finalizes the automatic tape it owns; a manually
    // started recording keeps running until its own stop button is pressed.
    if (!autoRecord && matchRecorder && !matchRecorder.manual) finalizeMatchRecording();
    // Enabling auto-record cannot join a match already in progress, so it
    // starts a fresh recorded one, exactly like the Record button.
    if (autoRecord && mode !== 'tas' && !matchRecorder) {
      recordStartManual = false;
      paused = false;
      syncPauseButton();
      newGame();
    }
  });
  recordNoticeOpen.addEventListener("click", () => {
    const state = recordNoticeState;
    if (!state?.saved || !state.record.id) return;
    openRecordInTas(state.record.id);
  });
  recordNoticeDelete.addEventListener("click", () => { deleteRecordNotice(); });
  window.addEventListener("resize", () => {
    renderer.sizeDirty = true;
    syncOrientationHint();
  });

  // Web Audio must be resumed from a user gesture. Capturing both pointer and
  // keyboard makes watch mode and keyboard-only play behave the same way.
  window.addEventListener("pointerdown", () => sounds.unlock(), { once: true, capture: true });
  window.addEventListener("keydown", () => sounds.unlock(), { once: true, capture: true });

  const startParams = new URLSearchParams(location.search);
  const startInTas = startParams.has("tas");
  if (startInTas) lang = "zh";
  setMode(startInTas ? "tas" : startParams.has("play") ? "play" : "watch");
  applyLanguage();
  // Small inspection surface for deterministic end-to-end tests and bug reports.
  window.killfieldTAS = {
    get session() { return tasSession; },
    get ui() { return tasUI; },
    get state() { return { mode, paused, currentRound, frozen, roundFrames, matchScore: matchScore.slice(), hybridQueues: structuredClone(hybridQueues) }; },
    readRender() { return Array.from(renderBuffer()); },
    exportVideo,
    setMode,
  };
  if (bootOverlay) {
    bootOverlay.classList.add("boot-leaving");
    setTimeout(() => { bootOverlay.remove(); }, 220);
  }
  requestAnimationFrame(frame);
}

boot().catch(failBoot);
