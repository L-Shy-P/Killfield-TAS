import assert from "node:assert/strict";
import test from "node:test";
import {
  PLAY_PACE_OPTIONS, DEFAULT_PLAY_PACE,
  normalisePlayPace, playPaceSpec, isStepPlayPace, isSlowPlayPace, supportsPlaySettleOption,
  formatPlayPaceLabel, playStepDurationMs, playCatchupCapMs,
  isSafeSettlementState, effectivePlayStepMs,
  openingDelayFramesForPace, openingDelayWallSeconds,
  formatPlayMaskGlyphs, PlayStepInput,
} from "../src/play-pace.js";
import { simulationBudget } from "../src/low-latency.js";
import { TasKeymap } from "../src/tas-keymap.js";
import { MatchRecorder } from "../src/tas-match-recorder.js";
import { TasProject, mapSeed } from "../src/tas-project.js";

test("play pace options cover 1 FPS slowest to 50 FPS + step mode with exact FPS (multiplier) formatting", () => {
  const timed = PLAY_PACE_OPTIONS.filter((o) => o.mode === "timed");
  assert.equal(Math.min(...timed.map((o) => o.fps)), 1, "slowest timed speed is 1 FPS");
  assert.equal(playStepDurationMs("1"), 1000);
  assert.equal(playStepDurationMs("25"), 40);
  assert.equal(playStepDurationMs("50"), 20);
  assert.equal(playStepDurationMs("step"), null);
  assert.equal(isStepPlayPace("step"), true);
  assert.equal(isStepPlayPace("25"), false);
  assert.equal(normalisePlayPace("invalid"), DEFAULT_PLAY_PACE);

  // Exact "帧率（倍率）" format in zh and "FPS (multiplier)" in en
  assert.equal(formatPlayPaceLabel("1", "zh"), "1 FPS（0.04×）");
  assert.equal(formatPlayPaceLabel("12.5", "zh"), "12.5 FPS（0.5×）");
  assert.equal(formatPlayPaceLabel("25", "zh"), "25 FPS（1×）");
  assert.equal(formatPlayPaceLabel("50", "zh"), "50 FPS（2×）");
  assert.equal(formatPlayPaceLabel("step", "zh"), "逐帧操作");

  assert.equal(formatPlayPaceLabel("1", "en"), "1 FPS (0.04×)");
  assert.equal(formatPlayPaceLabel("25", "en"), "25 FPS (1×)");
  assert.equal(formatPlayPaceLabel("step", "en"), "Frame-by-frame");

  // Every timed rate matches fps / 25 exactly
  for (const opt of timed) {
    assert.ok(Math.abs(opt.rate - opt.fps / 25) < 1e-9, `${opt.id} multiplier matches fps/25`);
  }
});

test("1 FPS play speed accumulates across 60 Hz animation frames and executes exactly 1 step per 1000 ms", () => {
  const stepMs = playStepDurationMs("1");
  const catchupMs = playCatchupCapMs(stepMs, 250);
  assert.ok(catchupMs >= stepMs, "catchup cap must allow accumulator to reach 1000 ms at 1 FPS");
  let acc = 0;
  let totalSteps = 0;
  for (let i = 0; i < 60; i++) {
    const budget = simulationBudget(acc, 16.6667, stepMs, catchupMs, true);
    totalSteps += budget.steps;
    acc = budget.remainder;
  }
  assert.equal(totalSteps, 1, "60 animation frames (~1000 ms) produce exactly 1 tick at 1 FPS");
});

test("PlayStepInput uses TAS-style release-to-step chords with strict no-cancel semantics and Enter idle step", () => {
  const committed = [];
  const previews = [];
  const input = new PlayStepInput({
    onCommit: (mask, meta) => committed.push({ mask, meta }),
    onPreviewChange: (mask) => previews.push(mask),
  });

  // 1) Staggered multi-key chord commits ONLY on final release
  assert.equal(input.handleKeyDown({ code: "KeyW", key: "w" }), true);
  assert.equal(committed.length, 0);
  assert.equal(input.previewMask, 1);
  assert.equal(input.handleKeyDown({ code: "KeyD", key: "d" }), true);
  assert.equal(input.handleKeyDown({ code: "Space", key: " " }), true);
  assert.equal(input.previewMask, 25);
  assert.equal(formatPlayMaskGlyphs(25), "↑→ ●");

  // 2) NO KEY CANCEL: releasing D and re-pressing D while holding W does NOT toggle D off!
  assert.equal(input.handleKeyUp({ code: "KeyD", key: "d" }), true);
  assert.equal(committed.length, 0);
  assert.equal(input.handleKeyDown({ code: "KeyD", key: "d" }), true);
  assert.equal(input.previewMask, 25, "re-pressing a key in the same chord never toggles it off");

  // 3) NO KEY CANCEL: Escape, Delete, Backspace, Numpad5, and Enter cannot cancel an active chord!
  assert.equal(input.handleKeyDown({ code: "Escape", key: "Escape" }), false);
  assert.equal(input.handleKeyDown({ code: "Delete", key: "Delete" }), false);
  assert.equal(input.handleKeyDown({ code: "Backspace", key: "Backspace" }), false);
  assert.equal(input.handleKeyDown({ code: "Numpad5", key: "5" }), true);
  assert.equal(input.handleKeyUp({ code: "Numpad5", key: "5" }), true);
  assert.equal(input.handleKeyDown({ code: "Enter", key: "Enter" }), true);
  assert.equal(committed.length, 0, "Enter during held chord must not cancel or commit idle");
  assert.equal(input.previewMask, 25, "already-pressed bits remain locked in");

  // Release remaining keys -> commits mask 25 and clears preview
  input.handleKeyUp({ code: "KeyW", key: "w" });
  input.handleKeyUp({ code: "Space", key: " " });
  assert.equal(committed.length, 0);
  input.handleKeyUp({ code: "KeyD", key: "d" });
  assert.equal(committed.length, 1);
  assert.equal(committed[0].mask, 25);
  assert.equal(committed[0].meta.idleEnter, false);
  assert.equal(input.previewMask, null);

  // 4) Enter / NumpadEnter when no chord is held commits idle frame (0)
  assert.equal(input.handleKeyDown({ code: "Enter", key: "Enter" }), true);
  assert.equal(input.handleKeyDown({ code: "NumpadEnter", key: "Enter" }), true);
  assert.equal(committed.length, 3);
  assert.equal(committed[1].mask, 0);
  assert.equal(committed[1].meta.idleEnter, true);
  assert.equal(committed[2].mask, 0);

  // 5) Numpad 9-grid + Numpad+ fire chord
  input.handleKeyDown({ code: "Numpad9", key: "9" });
  input.handleKeyDown({ code: "NumpadAdd", key: "+" });
  input.handleKeyUp({ code: "Numpad9", key: "9" });
  input.handleKeyUp({ code: "NumpadAdd", key: "+" });
  assert.equal(committed.at(-1).mask, 9 | 16);

  // 6) Numpad5 alone commits idle frame 0 on release
  input.handleKeyDown({ code: "Numpad5", key: "5" });
  assert.equal(input.previewMask, 0);
  assert.equal(formatPlayMaskGlyphs(0), "⊘");
  input.handleKeyUp({ code: "Numpad5", key: "5" });
  assert.equal(committed.at(-1).mask, 0);

  // 7) Window blur cannot cancel a mispressed chord: commits immediately!
  input.handleKeyDown({ code: "KeyS", key: "s" });
  assert.equal(input.handleBlur(), true);
  assert.equal(committed.at(-1).mask, 2);
  assert.equal(committed.at(-1).meta.fromBlur, true);
  assert.equal(input.active, false);
});

test("PlayStepInput honors custom TasKeymap bindings and MatchRecorder writes clean discrete frames", () => {
  const keymap = new TasKeymap(null);
  keymap.setCodes("forward", ["KeyU"]);
  keymap.setCodes("fire", ["KeyK"]);
  const committed = [];
  const input = new PlayStepInput({ keymap, onCommit: (mask) => committed.push(mask) });
  // Old default W is no longer bound to forward
  assert.equal(input.handleKeyDown({ code: "KeyW", key: "w" }), false);
  // New custom bindings U + K commit 1 | 16 = 17
  assert.equal(input.handleKeyDown({ code: "KeyU", key: "u" }), true);
  assert.equal(input.handleKeyDown({ code: "KeyK", key: "k" }), true);
  input.handleKeyUp({ code: "KeyU", key: "u" });
  input.handleKeyUp({ code: "KeyK", key: "k" });
  assert.deepEqual(committed, [17]);

  // Discrete Play step recorded by MatchRecorder omits analog inputs[2] for exact TAS parity
  const rec = new MatchRecorder({
    identity: { engine: "e", hybrid: "h" },
    config: { seed: 42, controllers: ["hybrid", "manual"] },
  });
  rec.append({
    aiMasks: [1, 255],
    human: { movement: { forward: 1, backup: 0, turnLeft: 0, turnRight: 1 }, fire: true, snap: null, discrete: true },
    flags: 0,
  });
  const proj = rec.finish();
  assert.deepEqual(proj.maps[0].inputs[0], [33, 25]);
  assert.equal(proj.maps[0].inputs[0].length, 2, "discrete frame-by-frame recording omits analog strengths array");
});

test("settlement acceleration restores 25 FPS only in safe settlement without disturbing active dodges or fast-forward", () => {
  assert.equal(isSlowPlayPace("1"), true);
  assert.equal(isSlowPlayPace("20"), true);
  assert.equal(isSlowPlayPace("25"), false);
  assert.equal(isSlowPlayPace("50"), false);
  assert.equal(supportsPlaySettleOption("step"), true);
  assert.equal(supportsPlaySettleOption("1"), true);
  assert.equal(supportsPlaySettleOption("25"), false);
  assert.equal(supportsPlaySettleOption("50"), false);

  // Active combat & active post-kill bullet dodging are NEVER treated as safe settlement
  assert.equal(isSafeSettlementState({ frozen: false, deadCount: 0, bulletCount: 0 }), false);
  assert.equal(isSafeSettlementState({ frozen: false, deadCount: 1, bulletCount: 2, humanDead: false }), false);
  assert.equal(isSafeSettlementState({ frozen: false, deadCount: 1, bulletCount: 2, humanDead: true, allowHumanDeadWithBullets: false }), false);

  // Frozen, mutual kill, zero-bullet post-kill, or dead-human in step mode ARE safe settlement
  assert.equal(isSafeSettlementState({ frozen: true, deadCount: 1, bulletCount: 5 }), true);
  assert.equal(isSafeSettlementState({ frozen: false, deadCount: 2, bulletCount: 3 }), true);
  assert.equal(isSafeSettlementState({ frozen: false, deadCount: 1, bulletCount: 0 }), true);
  assert.equal(isSafeSettlementState({ frozen: false, deadCount: 1, bulletCount: 2, humanDead: true, allowHumanDeadWithBullets: true }), true);

  // Slow-mo accelerates to 40 ms (25 FPS) only when fastSettle && inSettlement
  assert.equal(effectivePlayStepMs("1", { fastSettle: false, inSettlement: true }), 1000);
  assert.equal(effectivePlayStepMs("1", { fastSettle: true, inSettlement: false }), 1000);
  assert.equal(effectivePlayStepMs("1", { fastSettle: true, inSettlement: true }), 40);
  assert.equal(effectivePlayStepMs("12.5", { fastSettle: true, inSettlement: true }), 40);
  // Fast-forward (50 FPS = 20 ms) is never slowed down to 40 ms
  assert.equal(effectivePlayStepMs("50", { fastSettle: true, inSettlement: true }), 20);
  assert.equal(effectivePlayStepMs("step", { fastSettle: true, inSettlement: true }), null);
});

function createSettlementMockAdapter({ killAt = 3, settleAt = 6, endAt = 9, bulletsAfterKill = 0 } = {}) {
  let frame = 0;
  let round = 0;
  let frozen = false;
  let dead = [];
  let bullets = 0;
  return {
    reset() { frame = 0; round = 0; frozen = false; dead = []; bullets = 0; },
    step() {
      frame += 1;
      let flags = 0;
      if (frame === killAt) {
        dead = [1];
        bullets = bulletsAfterKill;
        flags |= 16;
      } else if (frame > killAt && frame < settleAt) {
        bullets = Math.max(0, bullets - 1);
      }
      if (frame === settleAt) {
        frozen = true;
        flags |= 64;
      }
      if (frame === endAt + 1) {
        round += 1;
        frame = 0;
        frozen = false;
        dead = [];
        bullets = 0;
        flags |= 1;
      }
      return flags;
    },
    capture() { return { frame, round, frozen, dead: [...dead], bullets }; },
    restore(s) { ({ frame, round, frozen, bullets } = s); dead = [...s.dead]; },
    release() {},
    roundEnded() { return frozen; },
    roundTail() { return frozen ? Math.max(1, endAt - frame + 1) : 0; },
    deadSeats() { return dead; },
    bulletCount() { return bullets; },
  };
}

test("TasProject.autoCompleteSettlement generates neutral frames to round end without spawning an extra map and undoes cleanly", async () => {
  const adapter = createSettlementMockAdapter({ killAt: 3, settleAt: 6, endAt: 9, bulletsAfterKill: 0 });
  const identity = { engine: "test", hybrid: "h1" };
  const project = new TasProject(adapter, { seed: 101, controllers: ["manual", "hybrid"], mapSeeds: [] }, identity);

  // Frames 0, 1: still alive -> cannot auto-settle
  project.step([1, 0]);
  project.step([1, 0]);
  assert.equal(project.canAutoCompleteSettlement(), false);
  assert.equal(project.autoCompleteSettlement(), 0);

  // Frame 2 -> triggers killAt=3 with 0 bullets remaining -> safe settlement!
  project.step([16, 0]);
  assert.equal(project.frame, 3);
  assert.equal(project.canAutoCompleteSettlement(), true);

  const added = project.autoCompleteSettlement();
  assert.equal(added, 6, "generates frames 3..5 (neutral inputs) + frames 6..8 (frozen padding to markers.end=9)");
  assert.equal(project.maps.length, 1, "does NOT spawn an unwanted blank next map");
  assert.equal(project.frame, 9);
  assert.equal(project.markers.settlement, 6);
  assert.equal(project.markers.end, 9);
  assert.equal(project.canStepIntoNextMap, true);
  assert.equal(project.length, 6, "neutral inputs written through settlement frame 6");

  // Single Ctrl+Z undoes the entire auto-generated settlement tail while keeping the winning shot at frame 2
  const undone = await project.undo();
  assert.equal(undone, true);
  assert.equal(project.frame, 3);
  assert.equal(project.length, 3);
  assert.equal(project.roundEnded, false);
});

test("TasProject.deleteMap and exportProjectSubset preserve exact per-map seeds and starting controllers", async () => {
  const adapter = createSettlementMockAdapter({ killAt: 1, settleAt: 2, endAt: 2, bulletsAfterKill: 0 });
  const identity = { engine: "test", hybrid: "h1", laika: "l1" };
  const baseConfig = { seed: 7777, controllers: ["manual", "hybrid"], mapSeeds: [] };
  const project = new TasProject(adapter, baseConfig, identity);

  // Advance through 3 maps (Map 1 -> Map 2 -> Map 3) with controller switch on Map 2
  project.step([1, 0]); project.step([0, 0]);
  await project.advanceToNextMap();
  project.setControllersAtCursor(["manual", "laika"]);
  project.step([2, 0]); project.step([0, 0]);
  await project.advanceToNextMap();
  project.step([4, 0]);

  const origSeed0 = mapSeed(project.config, 0);
  const origSeed1 = mapSeed(project.config, 1);
  const origSeed2 = mapSeed(project.config, 2);
  assert.notEqual(origSeed0, origSeed1);
  assert.notEqual(origSeed1, origSeed2);

  // Export subset [Map 2, Map 3] (indices 1, 2)
  const subset = project.exportProjectSubset([1, 2]);
  assert.equal(subset.maps.length, 2);
  assert.equal(subset.config.seed, origSeed1);
  assert.deepEqual(subset.config.mapSeeds, [origSeed1, origSeed2]);
  assert.deepEqual(subset.config.controllers, ["manual", "laika"]);
  assert.deepEqual(subset.maps[0].inputs[0], [2, 0]);
  assert.deepEqual(subset.maps[1].inputs[0], [4, 0]);

  // Delete Map 1 (index 0): Map 2 must retain its exact original seed origSeed1 and laika controller!
  await project.deleteMap(0);
  assert.equal(project.maps.length, 2);
  assert.equal(mapSeed(project.config, 0), origSeed1);
  assert.equal(mapSeed(project.config, 1), origSeed2);
  assert.deepEqual(project.controllersAt(0, 0), ["manual", "laika"]);
});

test("post-death speedup accelerates slow-mo to 25 FPS immediately on player death without affecting live play or fast-forward", () => {
  // Alive: stays at slow speed
  assert.equal(effectivePlayStepMs("5", { fastSettle: false, inSettlement: false, fastAfterDeath: true, humanDead: false }), 200);
  // Dead + fastAfterDeath OFF: stays at slow speed
  assert.equal(effectivePlayStepMs("5", { fastSettle: false, inSettlement: false, fastAfterDeath: false, humanDead: true }), 200);
  // Dead + fastAfterDeath ON: immediately runs at normal 25 FPS (40 ms) even with bullets still flying
  assert.equal(effectivePlayStepMs("5", { fastSettle: false, inSettlement: false, fastAfterDeath: true, humanDead: true }), 40);
  assert.equal(effectivePlayStepMs("1", { fastSettle: false, inSettlement: false, fastAfterDeath: true, humanDead: true }), 40);
  // Fast-forward (50 FPS = 20 ms) is never slowed down to 40 ms
  assert.equal(effectivePlayStepMs("50", { fastSettle: false, inSettlement: false, fastAfterDeath: true, humanDead: true }), 20);
  // Step mode returns null (handled by isPlayStepAutoAdvancing)
  assert.equal(effectivePlayStepMs("step", { fastSettle: false, inSettlement: false, fastAfterDeath: true, humanDead: true }), null);
});

test("fixed opening pause duration adapts frame count to active pace when ON and preserves 25 FPS frame count when OFF", () => {
  // OFF -> fixed game frames (seconds * 25) regardless of pace
  assert.equal(openingDelayFramesForPace(0.5, "5", { fixedDuration: false }), 13);
  assert.equal(openingDelayFramesForPace(0.5, "25", { fixedDuration: false }), 13);
  assert.equal(openingDelayFramesForPace(0.5, "50", { fixedDuration: false }), 13);
  assert.equal(openingDelayFramesForPace(1.0, "1", { fixedDuration: false }), 25);

  // ON -> fixed wall-clock duration across timed paces (min 1 frame when seconds > 0)
  assert.equal(openingDelayFramesForPace(0.5, "25", { fixedDuration: true }), 13);
  assert.equal(openingDelayFramesForPace(0.5, "5", { fixedDuration: true }), 3);
  assert.equal(openingDelayFramesForPace(0.5, "50", { fixedDuration: true }), 25);
  assert.equal(openingDelayFramesForPace(0.5, "1", { fixedDuration: true }), 1);
  assert.equal(openingDelayFramesForPace(2.0, "1", { fixedDuration: true }), 2);
  assert.equal(openingDelayFramesForPace(0, "5", { fixedDuration: true }), 0);
  // Step mode falls back to 25 FPS base frames
  assert.equal(openingDelayFramesForPace(0.5, "step", { fixedDuration: true }), 13);

  // Wall seconds calculation
  assert.equal(openingDelayWallSeconds(13, "5"), 2.6);
  assert.equal(openingDelayWallSeconds(3, "5"), 0.6);
  assert.equal(openingDelayWallSeconds(25, "50"), 0.5);
  assert.equal(openingDelayWallSeconds(13, "step"), null);
});

test("MatchRecorder.snapshot produces a valid checkpoint project without stopping live recording", () => {
  const rec = new MatchRecorder({
    identity: { engine: "e1", hybrid: "h1" },
    config: { seed: 99, controllers: ["hybrid", "manual"] },
  });
  assert.equal(rec.snapshot(), null, "empty recorder returns null snapshot");
  rec.append({ aiMasks: [1, 255], human: { movement: { forward: 1, backup: 0, turnLeft: 0, turnRight: 0 }, fire: false, snap: null, discrete: true }, flags: 0 });
  const snap1 = rec.snapshot();
  assert.ok(snap1);
  assert.equal(snap1.maps.length, 1);
  assert.equal(snap1.maps[0].inputs.length, 1);
  assert.equal(rec.active, true, "snapshot must not stop active recording");

  // Appending after snapshot continues cleanly and mutates neither snap1 nor future snapshots
  rec.append({ aiMasks: [2, 255], human: { movement: { forward: 0, backup: 1, turnLeft: 0, turnRight: 0 }, fire: true, snap: null, discrete: true }, flags: 0 });
  assert.equal(snap1.maps[0].inputs.length, 1, "earlier snapshot stays immutable");
  const finalProj = rec.finish();
  assert.equal(finalProj.maps[0].inputs.length, 2);
  assert.equal(rec.active, false);
});
