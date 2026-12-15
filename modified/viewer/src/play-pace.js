/**
 * Play-mode pace & no-undo frame-by-frame input controller.
 *
 * - Variable speed: runs authoritative 25 Hz physics at any selected wall-clock
 *   frame rate from 1 FPS (0.04×) up to 50 FPS (2×), formatted as "帧率（倍率）".
 * - Frame-by-frame mode (`step`): TAS-style chord input without timeline or
 *   undo. Keys accumulate monotonically via bitwise OR and advance exactly one
 *   frame when the final held key is released. There is deliberately no key
 *   cancellation path (no XOR toggle-off, no Escape cancel, and window blur
 *   commits whatever was already pressed). Enter advances one idle frame.
 */

import * as C from "./constants.js?v=t10-ux7-20261130";

export const PLAY_PACE_STORAGE_KEY = "killfield-play-pace-v1";
export const PLAY_FAST_SETTLE_STORAGE_KEY = "killfield-play-fast-settle-v1";
export const PLAY_FAST_AFTER_DEATH_STORAGE_KEY = "killfield-play-fast-after-death-v1";
export const OPENING_DELAY_FIXED_STORAGE_KEY = "killfield-opening-delay-fixed-v1";
export const DEFAULT_PLAY_PACE = "25";

export const PLAY_PACE_OPTIONS = Object.freeze([
  Object.freeze({ id: "step", mode: "step", fps: null, rate: null }),
  Object.freeze({ id: "1", mode: "timed", fps: 1, rate: 0.04 }),
  Object.freeze({ id: "2", mode: "timed", fps: 2, rate: 0.08 }),
  Object.freeze({ id: "5", mode: "timed", fps: 5, rate: 0.2 }),
  Object.freeze({ id: "10", mode: "timed", fps: 10, rate: 0.4 }),
  Object.freeze({ id: "12.5", mode: "timed", fps: 12.5, rate: 0.5 }),
  Object.freeze({ id: "15", mode: "timed", fps: 15, rate: 0.6 }),
  Object.freeze({ id: "20", mode: "timed", fps: 20, rate: 0.8 }),
  Object.freeze({ id: "25", mode: "timed", fps: 25, rate: 1 }),
  Object.freeze({ id: "30", mode: "timed", fps: 30, rate: 1.2 }),
  Object.freeze({ id: "37.5", mode: "timed", fps: 37.5, rate: 1.5 }),
  Object.freeze({ id: "50", mode: "timed", fps: 50, rate: 2 }),
]);

const PACE_BY_ID = new Map(PLAY_PACE_OPTIONS.map((opt) => [opt.id, opt]));

export function normalisePlayPace(raw) {
  if (typeof raw !== "string") return DEFAULT_PLAY_PACE;
  const trimmed = raw.trim();
  return PACE_BY_ID.has(trimmed) ? trimmed : DEFAULT_PLAY_PACE;
}

export function playPaceSpec(id) {
  return PACE_BY_ID.get(normalisePlayPace(id)) ?? PACE_BY_ID.get(DEFAULT_PLAY_PACE);
}

export function isStepPlayPace(id) {
  return playPaceSpec(id).mode === "step";
}

/** Display rate in "帧率（倍率）" / "FPS (multiplier)" format. */
export function formatPlayPaceLabel(id, lang = "zh") {
  const spec = playPaceSpec(id);
  const zh = lang === "zh";
  if (spec.mode === "step") return zh ? "逐帧操作" : "Frame-by-frame";
  const fpsText = Number.isInteger(spec.fps) ? String(spec.fps) : String(spec.fps);
  const rateText = `${spec.rate}×`;
  return zh ? `${fpsText} FPS（${rateText}）` : `${fpsText} FPS (${rateText})`;
}

/** Wall-clock milliseconds per physics frame for timed play modes, or null for step mode. */
export function playStepDurationMs(id) {
  const spec = playPaceSpec(id);
  if (spec.mode !== "timed" || !spec.fps) return null;
  return 1000 / spec.fps;
}

/** Catch-up ceiling large enough to always reach a single slow-motion tick (e.g. 1000 ms at 1 FPS)
 *  without allowing multi-frame bursts after returning from a background tab. */
export function playCatchupCapMs(stepMs, baseMaxCatchupMs = 250) {
  if (!Number.isFinite(stepMs) || stepMs <= 0) return baseMaxCatchupMs;
  return Math.max(baseMaxCatchupMs, stepMs * 1.5);
}

/** Base simulation FPS for reference. */
export const BASE_PLAY_FPS = C.FPS;

export function isSlowPlayPace(id) {
  const spec = playPaceSpec(id);
  return spec.mode === "timed" && typeof spec.fps === "number" && spec.fps < BASE_PLAY_FPS;
}

export function supportsPlaySettleOption(id) {
  return isStepPlayPace(id) || isSlowPlayPace(id);
}

/**
 * Determine whether the arena is in a no-agency settlement phase where speeding
 * up playback or auto-generating neutral settlement frames saves waiting time
 * without altering game logic or taking away any meaningful dodge/decision:
 * - `frozen`: score awarded, tanks & bullets completely halted until next map.
 * - `deadCount >= 2`: mutual kill; nobody alive, only waiting for settlement.
 * - `deadCount === 1 && bulletCount <= 0`: one tank dead and zero bullets remain.
 * - `allowHumanDeadWithBullets && deadCount === 1 && humanDead`: in step-play,
 *   the player is already dead and cannot act even if bullets remain in flight.
 */
export function isSafeSettlementState({
  frozen = false,
  deadCount = 0,
  bulletCount = 0,
  humanDead = false,
  allowHumanDeadWithBullets = false,
} = {}) {
  if (frozen) return true;
  if (deadCount >= 2) return true;
  if (deadCount === 1) {
    if (bulletCount <= 0) return true;
    if (allowHumanDeadWithBullets && humanDead) return true;
  }
  return false;
}

/**
 * Effective wall-clock ms per physics step in timed Play mode.
 * Accelerates slow-motion (`< 25 FPS`) back to normal 25 FPS (1×) when:
 * - `fastSettle` is enabled and the match enters a safe settlement pause, OR
 * - `fastAfterDeath` is enabled and the human player's tank is dead.
 */
export function effectivePlayStepMs(
  paceId,
  {
    fastSettle = false,
    inSettlement = false,
    fastAfterDeath = false,
    humanDead = false,
    baseStepMs = 1000 / BASE_PLAY_FPS,
  } = {},
) {
  const stepMs = playStepDurationMs(paceId);
  if (stepMs === null) return null;
  if (stepMs > baseStepMs && ((fastSettle && inSettlement) || (fastAfterDeath && humanDead))) {
    return baseStepMs;
  }
  return stepMs;
}

/**
 * Compute opening pause frame count for a given configured delay (0..3s) and pace:
 * - `fixedDuration = false`: fixed simulation frame count (`Math.round(seconds * 25)`),
 *   so 0.5s is always 13 game frames regardless of playback speed.
 * - `fixedDuration = true`: fixed real-time wall-clock duration at any timed pace
 *   (`Math.max(1, Math.round(seconds * activeFps))` for positive delays), while
 *   frame-by-frame mode (no wall clock) falls back to `Math.round(seconds * 25)` frames.
 */
export function openingDelayFramesForPace(
  seconds,
  paceId,
  { fixedDuration = false, baseFps = BASE_PLAY_FPS } = {},
) {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  if (!fixedDuration) return Math.round(seconds * baseFps);
  const spec = playPaceSpec(paceId);
  if (spec.mode !== "timed" || !spec.fps) return Math.round(seconds * baseFps);
  return Math.max(1, Math.round(seconds * spec.fps));
}

/** Real-time wall-clock seconds corresponding to `frames` at the active pace (or null in step mode). */
export function openingDelayWallSeconds(frames, paceId) {
  if (!Number.isFinite(frames) || frames <= 0) return 0;
  const spec = playPaceSpec(paceId);
  if (spec.mode !== "timed" || !spec.fps) return null;
  return frames / spec.fps;
}

// Identical to TAS numpad 9-grid movement mapping.
export const PLAY_NUMPAD_MOVE_MASK = Object.freeze({
  Numpad1: 6, Numpad2: 2, Numpad3: 10,
  Numpad4: 4, Numpad5: 0, Numpad6: 8,
  Numpad7: 5, Numpad8: 1, Numpad9: 9,
});

const DEFAULT_DRIVE_BIT = Object.freeze({
  KeyW: 1, ArrowUp: 1,
  KeyS: 2, ArrowDown: 2,
  KeyA: 4, ArrowLeft: 4,
  KeyD: 8, ArrowRight: 8,
  Space: 16, NumpadAdd: 16,
});

const DEFAULT_KEY_BIT = Object.freeze({
  w: 1, arrowup: 1,
  s: 2, arrowdown: 2,
  a: 4, arrowleft: 4,
  d: 8, arrowright: 8,
  " ": 16,
});

const DRIVE_ACTION_BITS = Object.freeze([
  ["forward", 1],
  ["reverse", 2],
  ["left", 4],
  ["right", 8],
  ["fire", 16],
]);

/** Compact glyph preview for locked-in chord keys (e.g. "↑→ ●", "⊘"). */
export function formatPlayMaskGlyphs(mask) {
  const parts = [];
  if (mask & 1) parts.push("↑");
  if (mask & 2) parts.push("↓");
  if (mask & 4) parts.push("←");
  if (mask & 8) parts.push("→");
  const move = parts.join("");
  const fire = (mask & 16) ? "●" : "";
  if (move && fire) return `${move} ${fire}`;
  return move || fire || "⊘";
}

/**
 * No-undo TAS-style chord accumulator for Play frame-by-frame mode.
 *
 * Rules:
 * - Driving keys (custom keymap / WASD / Arrows / Space / Numpad 1–9 & +) OR
 *   their bits monotonically into the active chord.
 * - Releasing the LAST held key commits the accumulated mask and steps 1 frame.
 * - No key cancellation exists: tapping a key twice does not toggle it off,
 *   Escape/Backspace/Delete do nothing, and window blur commits any active
 *   chord rather than discarding it.
 * - Enter / NumpadEnter (when no chord is held) commits an idle frame (0).
 */
export class PlayStepInput {
  constructor({ keymap = null, onCommit = () => {}, onPreviewChange = () => {} } = {}) {
    this.keymap = keymap;
    this.onCommit = onCommit;
    this.onPreviewChange = onPreviewChange;
    this.chord = null; // { mask: number, held: Set<string> } | null
  }

  get active() {
    return this.chord !== null;
  }

  get previewMask() {
    return this.chord ? this.chord.mask : null;
  }

  /** Resolve a physical key event to either `{ kind: 'drive', mask }` or `{ kind: 'enter' }` or `null`. */
  resolveKey(code, key) {
    const rawCode = typeof code === "string" ? code : "";
    const lowKey = typeof key === "string" ? key.toLowerCase() : "";

    if (rawCode === "Enter" || rawCode === "NumpadEnter" || (!rawCode && lowKey === "enter")) {
      return { kind: "enter" };
    }
    if (Object.prototype.hasOwnProperty.call(PLAY_NUMPAD_MOVE_MASK, rawCode)) {
      return { kind: "drive", mask: PLAY_NUMPAD_MOVE_MASK[rawCode] };
    }
    if (this.keymap) {
      let mask = 0;
      for (const [actionId, bit] of DRIVE_ACTION_BITS) {
        if (this.keymap.matchesAction(actionId, rawCode, lowKey)) mask |= bit;
      }
      if (mask) return { kind: "drive", mask };
      return null;
    }
    const bit = DEFAULT_DRIVE_BIT[rawCode] ?? DEFAULT_KEY_BIT[lowKey] ?? 0;
    return bit ? { kind: "drive", mask: bit } : null;
  }

  /** Process keydown. Returns true if the event was consumed by frame-step input. */
  handleKeyDown({ code = "", key = "", repeat = false } = {}) {
    const resolved = this.resolveKey(code, key);
    if (!resolved) return false;
    if (resolved.kind === "enter") {
      // Enter cannot cancel or override an already-started chord.
      if (this.chord && this.chord.held.size > 0) return true;
      this.onCommit(0, { idleEnter: true, repeat: !!repeat });
      return true;
    }
    if (repeat) return true;
    const token = code || String(key).toLowerCase();
    if (!this.chord) {
      this.chord = { mask: 0, held: new Set() };
    }
    // Monotonic OR only: once a bit is pressed in this chord, it cannot be undone.
    this.chord.mask |= resolved.mask;
    this.chord.held.add(token);
    this.onPreviewChange(this.chord.mask);
    return true;
  }

  /** Process keyup. Commits and steps when the final held key is released. */
  handleKeyUp({ code = "", key = "" } = {}) {
    if (!this.chord) return false;
    const token = code || String(key).toLowerCase();
    if (!this.chord.held.delete(token)) {
      // Fallback: if synthetic event only provided key or code, try matching either.
      const lowKey = String(key).toLowerCase();
      if (!lowKey || !this.chord.held.delete(lowKey)) return false;
    }
    if (this.chord.held.size === 0) {
      const committed = this.chord.mask;
      this.chord = null;
      this.onPreviewChange(null);
      this.onCommit(committed, { idleEnter: false });
    }
    return true;
  }

  /** Window blur cannot be used to cancel a mispressed chord: commit immediately. */
  handleBlur() {
    if (!this.chord || this.chord.held.size === 0) return false;
    const committed = this.chord.mask;
    this.chord = null;
    this.onPreviewChange(null);
    this.onCommit(committed, { fromBlur: true });
    return true;
  }

  /** Hard reset ONLY for mode switches / starting a brand-new maze. */
  reset() {
    if (!this.chord) return;
    this.chord = null;
    this.onPreviewChange(null);
  }
}
