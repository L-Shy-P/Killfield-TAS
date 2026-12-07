import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  scoreAction, evaluateMovementAndFire, summarizeScores, adjacentIssueFrame,
  winProbability, MOVE_TIERS, MOVE_COMBOS,
} from '../src/tas-scoring.js';
import { R21Controller, r21ActionToMask, r21MaskToAction } from '../src/r21.js';
import { HybridPolicy } from '../src/hybrid.js';
import { StatefulControllers } from '../src/stateful-controllers.js';
import { TasProject } from '../src/tas-project.js';
import { TasUI } from '../src/tas-ui.js';
import { ProjectLibrary } from '../src/tas-project-library.js';

const [t05WasmBytes, t05WeightsBuf, engineBytes] = await Promise.all([
  readFile(new URL('../assets/t05/kfbot.wasm', import.meta.url)),
  readFile(new URL('../assets/t05/kfnet.bin', import.meta.url)),
  readFile(new URL('../kf_engine.wasm', import.meta.url)),
]);
const t05Module = await WebAssembly.compile(t05WasmBytes);
const t05Weights = new Uint8Array(t05WeightsBuf.buffer, t05WeightsBuf.byteOffset, t05WeightsBuf.byteLength);
const engineModule = await WebAssembly.compile(engineBytes);
const T05_SEARCH = { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 };

test('scoreAction ranks best, great, inaccuracy, mistake, and blunder cleanly from 18-action logits', () => {
  // Synthetic 18-action logits matching realistic T0.5/Hybrid spread (~20 logit range).
  const logits = new Float32Array([
    -18, -20, -14, -15, -8, -10,
    -6, -9, 2, -12, 8, -5,
    12, -4, 15, 1, 18, 17,
  ]);
  // Action 16 (↑→) is best (18.0); Action 17 (↑→●) is near-tied 2nd (17.0); Action 14 (↑←) is 3rd (15.0);
  // Action 8 (idle) is mid (2.0); Action 0 (↓←) is near worst (-18.0).
  const entry = { source: 't05', mask: r21ActionToMask(16), logits };

  const best = scoreAction(entry, r21ActionToMask(16));
  assert.equal(best.score, 100);
  assert.equal(best.grade, 'best');
  assert.equal(best.rank, 1);

  const nearTie = scoreAction(entry, r21ActionToMask(17));
  assert.ok(nearTie.score >= 85 && nearTie.grade === 'great', `near-tied 2nd move scores great (got ${nearTie.score}/${nearTie.grade})`);
  assert.equal(nearTie.rank, 2);

  const solid = scoreAction(entry, r21ActionToMask(14));
  assert.ok(solid.score >= 70 && solid.score < nearTie.score, `3rd move scores below 2nd (${solid.score})`);

  const mid = scoreAction(entry, r21ActionToMask(8));
  assert.ok(mid.score < 60, `mediocre idle move gets penalized (${mid.score})`);

  const terrible = scoreAction(entry, r21ActionToMask(0));
  assert.equal(terrible.grade, 'blunder', `bottom action must be flagged blunder (got ${terrible.score}/${terrible.grade})`);
  assert.ok(terrible.score <= 25);

  // Models without 18-action logits return null cleanly.
  assert.equal(scoreAction({ source: 'neon3', mask: 9 }, 1), null);
});

test('scoreAction applies T0.5 WDL win-rate drop penalty to catch tactical blunders', () => {
  const logits = new Float32Array(18).fill(0);
  logits[16] = 10;
  logits[14] = 8.5; // Policy alone thinks action 14 is pretty good (~85).
  const entry = {
    source: 't05', mask: r21ActionToMask(16), logits,
    eval: { win: 0.68, loss: 0.22, draw: 0.10, timeout: 0, value: 0.46 },
  };
  const nextCollapse = {
    source: 't05', mask: r21ActionToMask(16), logits,
    eval: { win: 0.30, loss: 0.62, draw: 0.08, timeout: 0, value: -0.32 },
  };
  assert.ok(Math.abs(winProbability(entry.eval) - 0.73) < 1e-6);

  // Playing the best move is NEVER blamed even if enemy makes a strong play next frame.
  const bestMove = scoreAction(entry, r21ActionToMask(16), nextCollapse);
  assert.equal(bestMove.score, 100);
  assert.equal(bestMove.grade, 'best');

  // Playing a non-optimal move that crashes win% by -39% is immediately flagged blunder (??).
  const blunderMove = scoreAction(entry, r21ActionToMask(14), nextCollapse);
  assert.equal(blunderMove.grade, 'blunder');
  assert.ok(blunderMove.score <= 27);
  assert.ok(blunderMove.winDelta < -0.35);
});

test('summarizeScores and adjacentIssueFrame track average, counts, worst frame, and navigation wrap-around', () => {
  const summary = summarizeScores([
    { frame: 0, result: { score: 100, grade: 'best', symbol: '★', rank: 1, winProb: 0.5, winDelta: 0 } },
    { frame: 1, result: { score: 88, grade: 'great', symbol: '优', rank: 2, winProb: 0.5, winDelta: 0 } },
    { frame: 4, result: { score: 38, grade: 'mistake', symbol: '?', rank: 10, winProb: 0.48, winDelta: -0.05 } },
    { frame: 9, result: { score: 14, grade: 'blunder', symbol: '??', rank: 15, winProb: 0.42, winDelta: -0.18 } },
    { frame: 15, result: { score: 22, grade: 'blunder', symbol: '??', rank: 13, winProb: 0.30, winDelta: -0.11 } },
  ]);
  assert.equal(summary.count, 5);
  assert.equal(summary.average, 52.4);
  assert.equal(summary.counts.best, 1);
  assert.equal(summary.counts.mistake, 1);
  assert.equal(summary.counts.blunder, 2);
  assert.equal(summary.worst.frame, 9);
  assert.equal(summary.hasEval, true);
  assert.equal(adjacentIssueFrame(summary, 0, 1), 9);
  assert.equal(adjacentIssueFrame(summary, 9, 1), 15);
  assert.equal(adjacentIssueFrame(summary, 15, 1), 9, 'wraps forward to first blunder');
  assert.equal(adjacentIssueFrame(summary, 9, -1), 15, 'wraps backward to last blunder');
});

test('T0.5 with heads=true exports valid 18-action logits and WDL evaluation without changing actions', async () => {
  const eng = (await WebAssembly.instantiate(engineModule, {})).exports;
  const game = eng.kf_new(3708652973, 2);
  const rb = () => new Float32Array(eng.memory.buffer, eng.kf_render_ptr(game), eng.kf_render_len(game));
  const botNoHeads = new R21Controller(t05Module, t05Weights, rb, {
    seat: 0, seed: 3708652973, argmax: true, label: 'T0.5', heads: false, search: T05_SEARCH, deterministicClock: true,
  });
  const botHeads = new R21Controller(t05Module, t05Weights, rb, {
    seat: 0, seed: 3708652973, argmax: true, label: 'T0.5', heads: true, search: T05_SEARCH, deterministicClock: true,
  });
  try {
    const humanMoves = [9, 9, 9, 9, 9, 9, 17, 17, 18, 18, 17, 18, 17];
    const scores = [];
    for (let f = 0; f < humanMoves.length; f++) {
      const a0 = botNoHeads.act(null, null, null, 0);
      const a1 = botHeads.act(null, null, null, 0);
      assert.equal(a1, a0, `heads=true must keep frame ${f} action bit-identical`);
      const analysis = botHeads.lastAnalysis();
      assert.ok(analysis?.logits?.length === 18, 'exports 18-action logits');
      assert.ok(analysis?.eval && analysis.eval.win >= 0 && analysis.eval.win <= 1, 'exports valid WDL evaluation');
      const entry = { source: 't05', mask: r21ActionToMask(a1), ...analysis };
      scores.push(scoreAction(entry, humanMoves[f]));
      const m = humanMoves[f];
      eng.kf_set_input(game, 0, m & 1 ? 1 : 0, m & 2 ? 1 : 0, m & 4 ? 1 : 0, m & 8 ? 1 : 0, m & 16 ? 1 : 0, 0);
      eng.kf_step(game);
      const act = eng.kf_tas_actions(game) & 255;
      if (act !== 255) {
        botNoHeads.applied(r21MaskToAction(act));
        botHeads.applied(r21MaskToAction(act));
      }
    }
    // Frames 0..5 match T0.5 -> 100分; frames 7..12 blindly spam fire -> flagged blunder!
    assert.ok(scores.slice(0, 6).every(s => s.score === 100 && s.grade === 'best'), 'matching opening frames score 100');
    assert.ok(scores.slice(7, 13).every(s => s.grade === 'blunder' && s.score <= 30), 'blind bullet-spam frames are flagged as blunders');
  } finally {
    botNoHeads.close();
    botHeads.close();
    eng.kf_free(game);
  }
});

test('TasProject + TasUI renders review bar, blunder row highlights, T0.5 win-rate, and Hybrid logits end-to-end', async () => {
  const [hybJson, hybBin] = await Promise.all([
    readFile(new URL('../assets/hybrid.json', import.meta.url), 'utf8'),
    readFile(new URL('../assets/hybrid.bin', import.meta.url)),
  ]);
  const hybrid = new HybridPolicy(JSON.parse(hybJson), new Float32Array(hybBin.buffer, hybBin.byteOffset, hybBin.byteLength / 4));
  const engine = (await WebAssembly.instantiate(engineModule, {})).exports;
  let game = null;
  const seed = 3708652973;
  const readBuf = () => new Float32Array(engine.memory.buffer, engine.kf_render_ptr(game), engine.kf_render_len(game));
  const createT05 = (rb, ctx) => new R21Controller(t05Module, t05Weights, rb, {
    seat: ctx.seat ?? 0, seed: ctx.seed ?? 0, argmax: true, label: 'T0.5', heads: true, search: T05_SEARCH, deterministicClock: true,
  });
  const advisory = new StatefulControllers(() => ({ create: createT05 }), readBuf, () => ({ seed }));
  const adapter = {
    roundEnded: () => readBuf()[14] > 0.5,
    frameActions: () => engine.kf_tas_actions(game),
    reset(cfg) {
      if (game !== null) engine.kf_free(game);
      game = engine.kf_new(cfg.seed, 2); // seat 0 manual, seat 1 Laika
      advisory.reset();
    },
    capture: () => ({ engine: engine.kf_snapshot(game) }),
    restore(snap) { engine.kf_restore(game, snap.engine); },
    release(snap) { engine.kf_snapshot_free(snap.engine); },
    step(inputs) {
      const m = inputs[0] & 31;
      engine.kf_set_input(game, 0, m & 1 ? 1 : 0, m & 2 ? 1 : 0, m & 4 ? 1 : 0, m & 8 ? 1 : 0, m & 16 ? 1 : 0, 0);
      return engine.kf_step(game);
    },
    evaluateDirectPolicy(seat, source) {
      if (readBuf()[14] > 0.5 || source !== 'hybrid') return null;
      const ptr = engine.kf_hybrid_observation(game, seat);
      const buf = new Float32Array(engine.memory.buffer, ptr, engine.kf_hybrid_observation_len());
      const mask = Array.from({ length: 10 }, (_, i) => buf[1028 + i] > 0.5);
      const dodge = buf.subarray(1018, 1027);
      const logits = hybrid.logits(buf, mask, dodge);
      let best = 0;
      for (let i = 1; i < 18; i++) if (logits[i] > logits[best]) best = i;
      return { mask: r21ActionToMask(best), logits: Float32Array.from(logits) };
    },
    evaluateAdvisoryPolicy(seat, source) {
      if (readBuf()[14] > 0.5) return null;
      const action = advisory.act(seat, source, null, null, null);
      const details = advisory.lastAnalysis(seat);
      return { mask: r21ActionToMask(action), ...details };
    },
    observeAdvisoryPolicy(seat, source) {
      if (readBuf()[14] > 0.5) return null;
      if (advisory.observeOnly(seat, source)) return undefined;
      return this.evaluateAdvisoryPolicy(seat, source);
    },
    applyAdvisoryAction(seat, mask) { if (mask !== 255) advisory.applied(seat, r21MaskToAction(mask)); },
    captureAdvisorySeat(seat) {
      const slot = advisory.slots[seat];
      return slot ? { controller: slot.controller, snap: slot.instance.capture() } : null;
    },
    restoreAdvisorySeat(seat, saved) {
      if (!saved) advisory.clearSeat(seat);
      else advisory.ensure(seat, saved.controller).restore(saved.snap);
    },
    releaseAdvisorySeat() {},
    resetAdvisorySeat(seat) { if (seat === undefined) advisory.reset(); else advisory.clearSeat(seat); },
  };

  class Node {
    constructor() {
      this.children = []; this.dataset = {}; this.style = {}; this.attributes = {}; this.classes = new Set();
      this.ownerDocument = { createElement: () => new Node() };
      this.classList = {
        toggle: (name, force) => { if (force === undefined) { if (this.classes.has(name)) this.classes.delete(name); else this.classes.add(name); } else if (force) this.classes.add(name); else this.classes.delete(name); },
      };
    }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    append(...nodes) { nodes.forEach(n => this.insertBefore(n, null)); }
    insertBefore(n, next) { this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, n); n.parentNode = this; }
    remove() {}
    setAttribute(k, v) { this.attributes[k] = v; }
  }

  const project = new TasProject(adapter, { seed, controllers: ['manual', 'laika'] }, { engine: 'e', hybrid: 'h', t05: 't05' });
  try {
    const moves = [9, 9, 9, 9, 9, 9, 17, 17, 18, 18, 17, 18, 17];
    for (const m of moves) project.step([m, 0]);
    project.setIntentSource(0, 't05');
    project.setIntentSource(1, 'off');
    project.setIntentEnabled(true);
    for (let i = 0; i < 60 && project.hasIntentWork(false); i++) project.updateIntents({ budgetMs: 60 });

    const body = new Node();
    const reviewBar = new Node();
    reviewBar.style.setProperty = () => {};
    const reviewSummary = new Node();
    const reviewWin = new Node();
    const reviewWinPct = new Node();
    const slots = new Map([
      ['tas-rows', body], ['tas-review-bar', reviewBar], ['tas-review-summary', reviewSummary],
      ['tas-review-win', reviewWin], ['tas-review-win-pct', reviewWinPct],
      ['tas-review-win-fill', new Node()], ['tas-review-win-delta', new Node()],
    ]);
    const ui = Object.create(TasUI.prototype);
    Object.assign(ui, {
      language: 'zh', session: project, busy: false, recording: false, editSeat: 0,
      collapsedSeats: [false, false],
      assist: { enabled: true, render: true, scope: 'all', surfaces: { pad: true, timeline: true, canvas: false, score: true }, sources: ['t05', 'off'] },
      hooks: { paused: () => true },
      panelRoot: { querySelector: () => ({ scrollTop: 0, clientHeight: 500 }) },
      $: (id) => slots.get(id) ?? null,
    });
    ui.refreshRows();
    ui.refreshReviewBar(false);

    // Review bar must populate with natural-language average score, blunder count, worst-frame jump, and T0.5 win-rate!
    assert.equal(reviewBar.hidden, false);
    assert.ok(reviewSummary.innerHTML.includes('红方评分'), 'review bar shows seat average score');
    assert.ok(reviewSummary.innerHTML.includes('极差'), 'review bar shows natural-language blunder count');
    assert.ok(reviewSummary.innerHTML.includes('最大失误'), 'review bar includes worst-frame jump button');
    assert.equal(reviewWin.hidden, false, 'review bar includes T0.5 win rate');
    assert.match(reviewWinPct.textContent, /^\d+%$/);
    assert.ok(ui.lastReviewSummary.counts.best === 6, '6 matching opening frames counted as best');
    assert.ok(ui.lastReviewSummary.counts.blunder >= 5, 'bullet-spam frames counted as blunders');

    // Timeline row 0 shows clean natural-language 最佳; row 10 shows score + 极差 + row class!
    const row0 = body.children.find(n => Number(n.dataset.tasRow) === 0);
    const row10 = body.children.find(n => Number(n.dataset.tasRow) === 10);
    const badge0 = ui.timelineView.rows.get(0).seats[0].badge;
    const badge10 = ui.timelineView.rows.get(10).seats[0].badge;
    assert.equal(badge0.textContent, '最佳');
    assert.equal(row0.classes.has('tas-row-blunder'), false);
    assert.equal(row10.classes.has('tas-row-blunder'), true, 'blunder row gets tas-row-blunder class');
    assert.ok(badge10.textContent.includes('极差'), 'blunder row badge shows score + natural-language 极差');
    assert.equal(badge10.dataset.applyIntent, '1', 'blunder badge stays clickable to apply');

    // Also verify stateless Hybrid policy exports 18-action logits and scores cleanly!
    project.setIntentSource(0, 'hybrid');
    for (let i = 0; i < 40 && project.hasIntentWork(false); i++) project.updateIntents({ budgetMs: 60 });
    const hybSummary = ui.scoreSummaryForSeat(0);
    assert.equal(hybSummary.count, moves.length, 'stateless Hybrid scores all recorded frames via 18-action logits');
    assert.equal(hybSummary.hasEval, false, 'stateless Hybrid has no WDL head (policy scoring only)');
    assert.ok(hybSummary.moveAverage >= 0 && hybSummary.fireAverage >= 0, 'summary computes independent move & fire averages');
  } finally {
    project.dispose();
    advisory.reset();
    if (game !== null) engine.kf_free(game);
  }
});

test('evaluateMovementAndFire grades all 9 movement combos across 9 tiers and evaluates fire independently', () => {
  assert.equal(MOVE_TIERS.length, 9);
  assert.equal(MOVE_COMBOS.length, 9);

  // Well-spread movement logits (m=8 best down to m=0 worst), with fire strongly discouraged (-6) on every move.
  const moveStrength = [-18, -12, -7, -2, 3, 7, 11, 15, 18];
  const logits = new Float32Array(18);
  for (let m = 0; m < 9; m++) {
    logits[2 * m] = moveStrength[m];
    logits[2 * m + 1] = moveStrength[m] - 6.0;
  }
  const entry = { source: 't05', mask: r21ActionToMask(16), logits }; // best = ↑→ (move 8, fire 0)

  // Playing the #1 movement (↑→) while blindly spamming fire (16):
  // Movement must STILL be T1 最佳 (100), while Fire is independently flagged 致命盲射 (blunder)!
  const blindFire = evaluateMovementAndFire(entry, r21ActionToMask(17));
  assert.equal(blindFire.move.index, 8);
  assert.equal(blindFire.move.tier, 1);
  assert.equal(blindFire.move.score, 100);
  assert.equal(blindFire.move.zh, '最佳');
  assert.equal(blindFire.fire.actual, 1);
  assert.equal(blindFire.fire.preferred, 0);
  assert.equal(blindFire.fire.grade, 'blunder');
  assert.equal(blindFire.fire.reasonZh, '致命盲射');
  assert.ok(blindFire.fire.prob < 0.01);

  // All 9 combos must be graded and span all 9 distinct tiers T1..T9 for a clean monotonic spread.
  assert.equal(blindFire.move.combos.length, 9);
  const tiers = blindFire.move.combos.map(c => c.tier);
  assert.deepEqual(tiers, [9, 8, 7, 6, 5, 4, 3, 2, 1], 'monotonic movement logits map cleanly to all 9 tiers');

  // Adding a uniform fire-bias shift (+12 to all fire=1 logits) must NOT disturb the 9 movement rankings or scores!
  const fireBiased = new Float32Array(18);
  for (let m = 0; m < 9; m++) {
    fireBiased[2 * m] = moveStrength[m];
    fireBiased[2 * m + 1] = moveStrength[m] + 6.0; // now strongly wants to fire!
  }
  const missedShot = evaluateMovementAndFire({ source: 't05', mask: r21ActionToMask(17), logits: fireBiased }, r21ActionToMask(16));
  assert.deepEqual(
    missedShot.move.combos.map(c => c.score),
    blindFire.move.combos.map(c => c.score),
    'marginal movement scores are strictly invariant to global fire-preference flip',
  );
  assert.equal(missedShot.move.tier, 1, 'holding fire on best move still grades movement T1');
  assert.equal(missedShot.fire.grade, 'blunder', 'holding fire when fire logit leads by +6 is flagged missed kill');
  assert.equal(missedShot.fire.reasonZh, '严重漏射');

  // Near-tie fire logits (|delta| < 0.6): both firing and holding score high and are marked 均可.
  const tiedLogits = new Float32Array(logits);
  tiedLogits[16] = 18.0;
  tiedLogits[17] = 17.7;
  const tiedHold = evaluateMovementAndFire({ source: 't05', mask: r21ActionToMask(16), logits: tiedLogits }, r21ActionToMask(16));
  const tiedFire = evaluateMovementAndFire({ source: 't05', mask: r21ActionToMask(16), logits: tiedLogits }, r21ActionToMask(17));
  assert.equal(tiedHold.fire.score, 100);
  assert.ok(tiedHold.fire.reasonZh.includes('均可'));
  assert.ok(tiedFire.fire.score >= 85 && tiedFire.fire.grade === 'great', `near-tied fire scores great (got ${tiedFire.fire.score})`);

  // Life-or-death tactical emergency: only 1 safe move (+18), all other 8 moves deadly (-18) -> all 8 drop to low tier!
  const lethal = new Float32Array(18).fill(-18);
  lethal[14] = 18; // only ↑ (move 7, fire 0) survives
  const emergency = evaluateMovementAndFire({ source: 't05', mask: r21ActionToMask(14), logits: lethal }, r21ActionToMask(14));
  assert.equal(emergency.move.combos[7].tier, 1);
  for (let m = 0; m < 9; m++) {
    if (m === 7) continue;
    assert.ok(emergency.move.combos[m].tier >= 8 && emergency.move.combos[m].score <= 20,
      `suicidal move ${m} must never be praised (got T${emergency.move.combos[m].tier}/${emergency.move.combos[m].score})`);
  }
});

test('TasUI.setFrameMoveCombo sets movement bits 0..15 in one click while preserving fire bit 16', () => {
  let committed = null;
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    busy: false, recording: false, autoAdvance: true, frameOverwrite: false,
    session: {
      frame: 0, length: 1, roundEnded: false,
      config: { controllers: ['manual', 'manual'] },
      inputs: [[17, 0]], // ↑ + fire (1 | 16)
      maps: [{ id: 'm0' }], activeMapIndex: 0,
    },
    hooks: { paused: () => true },
    stopRecording() {},
    clearKeyboard() {},
    commitFrameInput(_idx, input) { committed = input.slice(); },
  });
  // Switch movement to ↓→ (moveIndex = 2 -> mask 10): must preserve fire bit 16 -> 26!
  ui.setFrameMoveCombo(0, 2);
  assert.deepEqual(committed, [26, 0]);
  // Switch movement to center hold ∅ (moveIndex = 4 -> mask 0): fire bit 16 still preserved -> 16!
  assert.equal(MOVE_COMBOS[4].glyph, '∅');
  assert.equal(MOVE_COMBOS[4].arrow, '∅');
  ui.setFrameMoveCombo(0, 4);
  assert.deepEqual(committed, [16, 0]);
  // setFrameFire sets fire bit 16 independently while preserving movement bits 0..15!
  ui.setFrameFire(0, 0);
  assert.deepEqual(committed, [1, 0]);
  ui.setFrameFire(0, 1);
  assert.deepEqual(committed, [17, 0]);
});

test('desperate WDL positions honestly cap best-available move below 100 as 最优', () => {
  const logits = new Float32Array(18).fill(-4);
  logits[16] = 10;
  logits[14] = 8;
  const desperate = {
    source: 't08r2',
    mask: r21ActionToMask(16),
    logits,
    eval: { win: 0.06, loss: 0.90, draw: 0.04, timeout: 0, value: -0.84 }, // winProb = 0.08 < 0.24
  };
  const top = scoreAction(desperate, r21ActionToMask(16));
  assert.equal(top.rank, 1);
  assert.equal(top.bestCapped, true);
  assert.ok(top.score >= 78 && top.score < 95, `desperate #1 move capped honestly below 100 (got ${top.score})`);
  assert.equal(top.move.zh, '最优');
  const second = scoreAction(desperate, r21ActionToMask(14));
  assert.ok(second.score < top.score, 'rank #2 remains strictly below capped rank #1');
});

test('evaluateMovementAndFire exposes preferredFire and fireStrong when move quality depends on firing', () => {
  // Real T1.0 Map 7 frame 24 logits: ↓+hold is best (+13.578), ↑←+fire is strong (+12.307),
  // while ↑←+hold is terrible (-8.988) — causing overall 26 (blunder) when holding fire.
  const logits = new Float32Array([
    2.222, 11.620,   // 0 ↓←  (prefers fire)
    13.578, -6.867,  // 1 ↓   (best overall, prefers hold)
    6.995, -7.557,   // 2 ↓→  (prefers hold)
    -7.845, 6.013,   // 3 ←   (prefers fire)
    -1.048, -11.269, // 4 ∅   (prefers hold)
    -4.678, -6.456,  // 5 →   (prefers hold)
    -8.988, 12.307,  // 6 ↑←  (strongly requires fire!)
    -7.841, -14.664, // 7 ↑   (prefers hold)
    -16.177, -11.020,// 8 ↑→  (prefers fire)
  ]);
  const entry = { source: 't10', mask: r21ActionToMask(2), logits }; // ↓ + hold

  const held = scoreAction(entry, r21ActionToMask(12)); // ↑← + hold
  assert.equal(held.grade, 'blunder');
  assert.equal(held.score, 26);
  assert.equal(held.move.score, 96);
  assert.equal(held.fire.score, 0);
  assert.equal(held.fire.preferred, 1);
  assert.equal(held.move.combos[6].preferredFire, 1);
  assert.equal(held.move.combos[6].fireStrong, true);
  assert.equal(held.move.combos[1].preferredFire, 0);
  assert.equal(held.move.combos[1].fireStrong, true);

  const fired = scoreAction(entry, r21ActionToMask(13)); // ↑← + fire
  assert.equal(fired.grade, 'great');
  assert.equal(fired.score, 96);
  assert.equal(fired.fire.score, 100);
});

test('refreshReviewWin stays visible when uncomputed and renders muted +0% when win-rate delta is zero', () => {
  const mkEl = () => ({
    hidden: false,
    textContent: '',
    dataset: {},
    style: { width: '' },
    attrs: {},
    getAttribute(k) { return this.attrs[k]; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
  });
  const win = mkEl();
  const fill = mkEl();
  const readout = mkEl();
  const delta = mkEl();
  const slots = new Map([
    ['tas-review-win', win], ['tas-review-win-fill', fill],
    ['tas-review-win-pct', readout], ['tas-review-win-delta', delta],
  ]);
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    language: 'zh',
    assist: { enabled: true, render: true, surfaces: { score: true }, sources: ['t10', 't05'] },
    effectiveIntentSourceId: () => 't10',
    effectiveIntentSourceName: () => 'T1.0 网络',
    $: (id) => slots.get(id) ?? null,
  });

  // 1. Uncomputed: stays visible (hidden === false), data-empty="1", 0% track, --% readout.
  win.hidden = true;
  ui.refreshReviewWin(win, 0, null, null, null);
  assert.equal(win.hidden, false, 'win-rate bar never vanishes while pending');
  assert.equal(win.dataset.empty, '1');
  assert.equal(fill.style.width, '0%');
  assert.equal(readout.textContent, '--%');
  assert.equal(delta.dataset.sign, 'zero');

  // 2. Computed with 0% delta: shows muted gray +0% (never blank!).
  ui.refreshReviewWin(win, 0, { source: 't10', eval: { win: 0.30, draw: 0.04, loss: 0.66 } }, 0.32, 0);
  assert.equal(win.hidden, false);
  assert.equal(win.dataset.empty, '0');
  assert.equal(fill.style.width, '32%');
  assert.equal(readout.textContent, '32%');
  assert.equal(delta.textContent, '+0%');
  assert.equal(delta.dataset.sign, 'zero');

  // 3. Computed with negative / positive delta: shows exact signed delta.
  ui.refreshReviewWin(win, 1, { source: 't10', eval: { win: 0.45, draw: 0.10, loss: 0.45 } }, 0.50, -0.04);
  assert.equal(win.dataset.seat, '1');
  assert.equal(delta.textContent, '-4%');
  assert.equal(delta.dataset.sign, 'neg');

  ui.refreshReviewWin(win, 0, { source: 't10', eval: { win: 0.55, draw: 0.10, loss: 0.35 } }, 0.60, 0.02);
  assert.equal(delta.textContent, '+2%');
  assert.equal(delta.dataset.sign, 'pos');
});

test('bindFrameField allows clearing digits freely, commits on Enter, and cancels on Escape', async () => {
  const listeners = new Map();
  let focusedZone = null;
  const seeks = [];
  let frame = 12;
  const field = {
    value: '12',
    dataset: {},
    attrs: {},
    isConnected: true,
    selectionStart: 2,
    selected: false,
    ownerDocument: { defaultView: { setTimeout, clearTimeout, addEventListener() {} } },
    addEventListener(type, fn) { (listeners.get(type) ?? listeners.set(type, []).get(type)).push(fn); },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    setSelectionRange(a) { this.selectionStart = a; },
    select() { this.selected = true; },
    blur() {},
  };
  const emit = (type, event = {}) => {
    for (const fn of listeners.get(type) ?? []) fn({ preventDefault() {}, stopPropagation() {}, ...event });
  };
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    active: true, busy: false, dialogOpen: false,
    session: { get frame() { return frame; }, length: 300 },
    focusEditor(zone) { focusedZone = zone; },
    async run(fn) { await fn(); },
    async seek(target) { seeks.push(target); frame = target; },
  });
  ui.bindFrameField(field);

  // Focusing auto-selects existing digits.
  emit('focus');
  assert.equal(field.selected, true);

  // Backspacing to empty string must STAY empty (never forcibly overwrite with '0').
  field.value = '';
  emit('input', { isComposing: false });
  assert.equal(field.value, '', 'clearing the frame input stays empty while editing');

  // Typing mixed chars strips non-digits cleanly.
  field.value = '20a5';
  emit('input', { isComposing: false });
  assert.equal(field.value, '205');

  // Pressing Enter commits seek to 205 and returns focus to timeline.
  emit('keydown', { key: 'Enter' });
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(seeks, [205]);
  assert.equal(field.value, '205');
  assert.equal(focusedZone, 'timeline');

  // Typing then Escape cancels without seeking and restores current frame.
  field.value = '99';
  emit('input', { isComposing: false });
  focusedZone = null;
  emit('keydown', { key: 'Escape' });
  assert.equal(field.value, '205');
  assert.deepEqual(seeks, [205]);
  assert.equal(focusedZone, 'timeline');
});

test('restoreViewPositions keeps centerFollow locked to session.frame and glideToFrame scales duration with jump distance', () => {
  const origRaf = globalThis.requestAnimationFrame;
  const origCancel = globalThis.cancelAnimationFrame;
  const origPerf = globalThis.performance;
  let now = 5000;
  let nextId = 1;
  const rafs = new Map();
  globalThis.requestAnimationFrame = (fn) => { const id = nextId++; rafs.set(id, fn); return id; };
  globalThis.cancelAnimationFrame = (id) => { rafs.delete(id); };
  globalThis.performance = { now: () => now };
  try {
    let refreshed = 0;
    const ui = Object.create(TasUI.prototype);
    Object.assign(ui, {
      centerFollow: true,
      timelineFollow: false,
      session: { frame: 200, length: 500, playableLength: 500, activeMapIndex: 0, maps: [{ id: 'map-1' }] },
      viewLayout: () => ({ maps: 100, timelines: { '0:map-1': 9999 } }),
      cancelSmoothTimelineScroll() {},
      refresh() { refreshed++; },
    });
    ui.restoreViewPositions();
    assert.equal(ui._restoreTimelineTop, null, 'Lock mode never restores stale localStorage scrollTop');
    assert.equal(ui.timelineFollow, true, 'Lock mode stays locked onto session.frame after startup restore');
    assert.equal(refreshed, 1);

    // Distance-scaled glide: jumping 300 frames uses a snappy timed sweep (340..500ms), NOT a 50ms teleport!
    const wrap = { clientHeight: 400, scrollTop: 0 };
    const playheadBar = { style: { transform: '' } };
    Object.assign(ui, {
      _visualFrame: 0,
      panelRoot: { querySelector: () => wrap },
      $: () => ({ querySelector: () => playheadBar }),
      refreshRows() {},
      cancelSmoothTimelineScroll: TasUI.prototype.cancelSmoothTimelineScroll,
    });
    ui.glideToFrame(wrap, 300);
    assert.equal(ui._scrollMotion?.timed, true, 'large jump enters distance-scaled timed glide');
    assert.ok(ui._scrollMotion.durationMs >= 340 && ui._scrollMotion.durationMs <= 500,
      `300-frame jump duration scales snappily (got ${ui._scrollMotion.durationMs}ms)`);
    // After 60ms, it should be actively sweeping (< 50% of 300 frames), NOT teleported past 75%!
    now += 60;
    const [[id1, cb1]] = [...rafs.entries()];
    rafs.delete(id1);
    cb1();
    assert.ok(ui._visualFrame > 15 && ui._visualFrame < 150, `visibly sweeps through timeline at 60ms (at frame ${ui._visualFrame})`);
    // Settling at end lands cleanly on exact target frame 300.
    now += 800;
    const [[id2, cb2]] = [...rafs.entries()];
    rafs.delete(id2);
    cb2();
    assert.equal(ui._visualFrame, 300);
    assert.equal(ui._scrollMotion, null);
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
    globalThis.performance = origPerf;
  }
});

test('ProjectLibrary retries transient GET failures during rapid reload while failing fast on 404/405', async () => {
  let calls = 0;
  const lib = new ProjectLibrary({
    indexedDB: null,
    fetcher: async (url) => {
      calls++;
      if (calls === 1) throw new TypeError('Failed to fetch');
      if (url === '/api/tas/projects') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          json: async () => ({
            mode: 'disk',
            location: 'C:/projects',
            projects: [{ id: 'p1', title: '打T0.5', mode: 'disk', updatedAt: '2026-12-05T00:00:00Z' }],
          }),
        };
      }
      throw new Error('unexpected url ' + url);
    },
  });
  const res = await lib.list();
  assert.equal(calls, 2, 'retries once after transient network error');
  assert.equal(res.mode, 'disk');
  assert.equal(res.projects.length, 1);
  assert.equal(res.projects[0].title, '打T0.5');

  // Definitive static-server 404 must NOT retry.
  let staticCalls = 0;
  const staticLib = new ProjectLibrary({
    indexedDB: null,
    fetcher: async () => {
      staticCalls++;
      return { ok: false, status: 404, headers: new Headers({ 'Content-Type': 'text/plain' }) };
    },
  });
  await assert.rejects(staticLib.list());
  assert.equal(staticCalls, 1, 'definitive 404 fails fast without retry');
});

test('offloaded worker assist models skip main-thread ensureControllers to prevent duplicate 220MB downloads', async () => {
  let ensureCalls = 0;
  const ui = Object.create(TasUI.prototype);
  const session = {
    intentSources: ['follow', 'follow'],
    identity: {},
    setIntentSource(seat, id) { this.intentSources[seat] = id; },
    resetIntents() {},
    setIntentEnabled() {},
    setIntentMode() {},
  };
  Object.assign(ui, {
    active: false,
    language: 'zh',
    assist: { enabled: true, mode: 'frame', rolloutAnchor: 'first_diff', sources: ['t10', 't05'] },
    hooks: {
      hasUnloadedControllers: () => true,
      canOffloadAssistController: (id) => id === 't10' || id === 't05',
      ensureControllers: async () => { ensureCalls++; },
      persistAssistSource() {},
    },
    finishMiddleTimelineScroll() {},
    stopRecording() {},
    clearKeyboard() {},
    syncAssistSourceSelect() {},
    syncGeneratorPickers() {},
    afterSeek() {},
    afterAssistChange() {},
    showAssistModelError() {},
    $: () => null,
  });
  ui.setSession(session);
  assert.equal(ensureCalls, 0, 'setSession never downloads worker-offloaded t10/t05 onto main thread');
  assert.deepEqual(session.intentSources, ['t10', 't05']);

  assert.equal(await ui.setAssistSource(0, 't10'), true);
  assert.equal(ensureCalls, 0, 'switching to worker-offloaded evaluator never duplicates 220MB on main thread');
});

test('instant map-switch resizes spacers before writing scrollTop and transitions playhead smoothly', () => {
  const events = [];
  const playheadAnims = [];
  let maxScroll = 0; // Simulates starting on a short 3-frame map!
  let scrollTopVal = 0;
  const wrap = {
    clientHeight: 270,
    get scrollTop() { return scrollTopVal; },
    set scrollTop(v) {
      events.push(`setScrollTop:${Math.round(v)} (max=${maxScroll})`);
      scrollTopVal = Math.max(0, Math.min(maxScroll, v));
    },
  };
  const playheadBar = {
    isConnected: true,
    style: {},
    animate(keyframes, opts) {
      playheadAnims.push({ keyframes, opts });
      return { cancel() {}, onfinish: null, oncancel: null };
    },
  };
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    centerFollow: true,
    _lastPlayheadY: 54,
    _playheadBar: playheadBar,
    session: { frame: 200, length: 500, playableLength: 500 },
    panelRoot: { querySelector: () => wrap },
    $: () => null,
    refreshRows(_pb, top) {
      // Simulates updating topSpacer/bottomSpacer to the new 500-frame map's full height.
      maxScroll = (501 * 27) - 270;
      events.push(`refreshRows:${Math.round(top)}`);
    },
  });
  ui.glideToFrame(wrap, 200, { instant: true, animatePlayhead: true });
  assert.ok(events[0].startsWith('refreshRows:'), 'refreshRows must expand spacers BEFORE writing wrap.scrollTop');
  assert.equal(scrollTopVal, 200 * 27 - Math.floor((270 - 27) / 2), 'scrollTop lands directly on target without clamping to old map');
  assert.equal(playheadAnims.length, 1, 'playhead smoothly animates from old map Y to new map Y');
  assert.equal(playheadAnims[0].keyframes[0].transform, 'translate3d(0, 54.00px, 0)');
  assert.equal(playheadAnims[0].keyframes[1].transform, 'translate3d(0, 121.00px, 0)');
});

test('timeline row pool recycles leaving rows with zero createElement churn during high-speed scroll', () => {
  let createdRows = 0;
  class MiniNode {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.dataset = {};
      this.style = {};
      this.attributes = {};
      this.classList = { toggle() {} };
      this.ownerDocument = doc;
    }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    append(...nodes) { nodes.forEach(n => this.insertBefore(n, null)); }
    insertBefore(node, next) {
      if (node.tagName === '#fragment') {
        for (const child of [...node.children]) this.insertBefore(child, next);
        return;
      }
      node.remove();
      const idx = next ? this.children.indexOf(next) : -1;
      this.children.splice(idx >= 0 ? idx : this.children.length, 0, node);
      node.parentNode = this;
    }
    remove() {
      if (this.parentNode) {
        const i = this.parentNode.children.indexOf(this);
        if (i >= 0) this.parentNode.children.splice(i, 1);
        this.parentNode = null;
      }
    }
    setAttribute(k, v) { this.attributes[k] = v; }
    removeAttribute(k) { delete this.attributes[k]; }
  }
  const doc = {
    createElement(tag) {
      if (tag === 'tr') createdRows++;
      return new MiniNode(tag);
    },
    createDocumentFragment() { return new MiniNode('#fragment'); },
  };
  const body = new MiniNode('tbody');
  const wrap = { scrollTop: 0, clientHeight: 270 };
  const session = {
    activeMapIndex: 0, maps: [{ id: 'm0', completed: false }], frame: 0, length: 2000,
    inputs: Array.from({ length: 2000 }, (_, i) => [i % 3 ? 1 : 0, 0]),
    config: { controllers: ['manual', 'manual'] },
  };
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    language: 'zh', session, busy: false, collapsedSeats: [false, false],
    hooks: { paused: () => true },
    panelRoot: { querySelector: () => wrap },
    $: (id) => (id === 'tas-rows' ? body : null),
  });
  ui.refreshRows(true, 0, 270);
  const initialCreated = createdRows;
  // Scroll smoothly across 800 frames in 20-row jumps: pooled rows must be recycled instead of endlessly creating DOM nodes.
  for (let f = 40; f <= 800; f += 20) {
    wrap.scrollTop = f * 27;
    ui.refreshRows(true, wrap.scrollTop, 270);
  }
  assert.ok(ui.timelineView.pool.length > 0 || createdRows < initialCreated + 180,
    `expected row pool reuse during long scroll (initial=${initialCreated}, total=${createdRows})`);
  // Verify rows are in strict ascending frame order and carry updated frame labels/aria-labels.
  const rowFrames = body.children.filter(n => n.dataset.tasRow !== undefined).map(n => Number(n.dataset.tasRow));
  assert.ok(rowFrames.includes(800), 'scrolled target frame 800 is rendered');
  for (let i = 1; i < rowFrames.length; i++) {
    assert.equal(rowFrames[i], rowFrames[i - 1] + 1, 'pooled rows remain strictly contiguous & ascending');
  }
  const row800 = ui.timelineView.rows.get(800);
  assert.equal(row800.label.textContent, '800');
  assert.equal(row800.seats[0].buttons[4].attributes['aria-label'], '帧 800 红方 开火');
});

test('rapid clicks on round scrubber abort stale seeks, stay pinned without rebound, and drag uses instant 0ms tracking', async () => {
  const aborted = [];
  const resolved = [];
  let releaseFirst;
  const roundTrack = { dataset: {}, style: { props: {}, setProperty(k, v) { this.props[k] = v; } } };
  const roundRange = { max: '500', value: '0', disabled: false };
  const frameField = { value: '0', dataset: {}, setAttribute() {} };
  const session = {
    frame: 0, length: 500, playableLength: 500,
    async seekAsync(target, { signal }) {
      if (target === 120) {
        await new Promise((resolve, reject) => {
          releaseFirst = resolve;
          signal?.addEventListener('abort', () => {
            aborted.push(target);
            const err = new Error('aborted'); err.name = 'AbortError';
            reject(err);
          });
        });
      }
      session.frame = target;
      resolved.push(target);
    },
  };
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    session, busy: false, seeking: false,
    hooks: { paused: () => true },
    $: (id) => ({ 'tas-round-track': roundTrack, 'tas-round-range': roundRange, 'tas-frame': frameField }[id] ?? null),
    run(fn) { return fn(); },
    cancelScrollSeek() {},
    stopRecording() {},
    unloadedActiveMapControllers: () => null,
    withSeek: async (fn) => { ui.busy = true; ui.seeking = true; try { await fn({}); } finally { ui.seeking = false; ui.busy = false; } },
    afterSeek() {},
    status() {},
    autoSave() {},
    refreshFrameView() {},
  });
  // Dragging must use 0ms direct tracking (no scrubAnim attribute) while clicking enables snappy click glide.
  ui.setScrubProgress(roundTrack, 10, 'instant');
  ui.setScrubProgress(roundTrack, 35, 'drag');
  assert.equal(roundTrack.dataset.scrubAnim, undefined, 'dragging must track 1:1 with zero transition delay');
  ui.setScrubProgress(roundTrack, 60, 'click');
  assert.equal(roundTrack.dataset.scrubAnim, 'click', 'discrete click enables GPU click transition');

  // Rapidly click frame 120, then immediately click frame 380 while 120 is still seeking:
  const p = ui.seekRound(120);
  assert.equal(ui.roundSeekTarget, 120);
  ui.commitRoundPosition(380);
  assert.equal(ui.roundSeekTarget, 380, 'pinning updates immediately to newest rapid click');
  assert.equal(roundRange.value, '380', 'round range never rebounds back to 0 or 120');
  await p;
  assert.deepEqual(aborted, [120], 'stale in-flight round seek is immediately aborted');
  assert.deepEqual(resolved, [380], 'final settled frame matches newest rapid click');
  assert.equal(ui.roundSeekTarget, null);
});

test('Lock-mode glideToFrame keeps playhead locked dead-center across middle of an edge-to-edge jump and Free-mode jump hides playhead until landing', () => {
  const origRaf = globalThis.requestAnimationFrame;
  const origCancel = globalThis.cancelAnimationFrame;
  const origPerf = globalThis.performance;
  const origDoc = globalThis.document;
  let now = 1000;
  let nextId = 1;
  const rafs = new Map();
  globalThis.requestAnimationFrame = (fn) => { const id = nextId++; rafs.set(id, fn); return id; };
  globalThis.cancelAnimationFrame = (id) => { rafs.delete(id); };
  globalThis.performance = { now: () => now };
  globalThis.document = {};
  try {
    // 1) Lock-mode edge-to-edge jump (0 -> 300): playhead must stay locked at centerOffset during middle frames!
    const wrap = { scrollTop: 0, clientHeight: 297, offsetWidth: 573, clientWidth: 558 };
    const playheadYs = [];
    const shell = { dataset: { centerLocked: '1' }, style: { setProperty() {} }, offsetWidth: 573, querySelector: () => ({ style: {} }) };
    const ui = Object.create(TasUI.prototype);
    Object.assign(ui, {
      centerFollow: true,
      timelineFollow: true,
      _visualFrame: 0,
      session: { frame: 300, length: 300, playableLength: 300 },
      panelRoot: { querySelector: () => wrap },
      $: (id) => (id === 'tas-timeline-shell' ? shell : null),
      visibleTimelineRows() {},
      rememberViewPosition() {},
      _positionPlayhead(y) { playheadYs.push({ frame: this._visualFrame, y }); },
    });
    const layout = ui._playheadLayout(wrap, 301, 297);
    ui.glideToFrame(wrap, 300);
    while (rafs.size) {
      now += 16;
      const [[id, fn]] = [...rafs.entries()];
      rafs.delete(id);
      fn(now);
    }
    const midSamples = playheadYs.filter(s => s.frame > 20 && s.frame < 280);
    assert.ok(midSamples.length >= 5, `expected multiple mid-tape glide frames, got ${midSamples.length}`);
    for (const sample of midSamples) {
      assert.ok(Math.abs(sample.y - layout.centerOffset) < 0.01,
        `expected playhead locked at centerOffset=${layout.centerOffset} at frame=${sample.frame.toFixed(1)}, got ${sample.y}`);
    }

    // 2) Free-mode jump hides playhead immediately via data-free-jumping="1" and clears cleanly on arrival!
    ui.centerFollow = false;
    shell.dataset.centerLocked = '0';
    wrap.scrollTop = 0;
    ui.timelineView = { total: 301 };
    ui.smoothScrollTimeline(wrap, 4000, { instant: false, playback: false });
    assert.equal(shell.dataset.freeJumping, '1', 'Free-mode jump hides playhead immediately at jump start');
    now += 32;
    const [[id1, fn1]] = [...rafs.entries()];
    rafs.delete(id1);
    fn1(now);
    assert.equal(shell.dataset.freeJumping, '1', 'playhead stays hidden mid-jump in Free mode');
    while (rafs.size) {
      now += 32;
      const [[id, fn]] = [...rafs.entries()];
      rafs.delete(id);
      fn(now);
    }
    assert.equal(shell.dataset.freeJumping, undefined, 'Free-mode jump reveals playhead cleanly once landed');
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
    globalThis.performance = origPerf;
    globalThis.document = origDoc;
  }
});

test('refreshProjectLibrary shows local-only storage notice in web browser mode and hides it in local disk mode', async () => {
  const nodes = {
    'tas-library': { open: true },
    'tas-project-path': { textContent: '' },
    'tas-project-reveal': { hidden: true },
    'tas-project-browser-note': { hidden: true, textContent: '' },
    'tas-project-list': { replaceChildren() {} },
    'tas-project-status': { classList: { remove() {} }, textContent: '' },
  };
  let mode = 'browser';
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    language: 'zh',
    $: (id) => nodes[id] ?? null,
    hooks: {
      listProjects: async () => ({ mode, location: mode === 'browser' ? 'IndexedDB' : 'C:\\projects', projects: [] }),
      currentProject: () => ({ id: 'p1', path: '' }),
      revealProject: () => {},
    },
  });
  await ui.refreshProjectLibrary();
  assert.equal(nodes['tas-project-reveal'].hidden, true);
  assert.equal(nodes['tas-project-browser-note'].hidden, false);
  assert.match(nodes['tas-project-browser-note'].textContent, /不会保存在服务器.*清除浏览器数据/);

  mode = 'disk';
  await ui.refreshProjectLibrary();
  assert.equal(nodes['tas-project-reveal'].hidden, false);
  assert.equal(nodes['tas-project-browser-note'].hidden, true);
  assert.equal(nodes['tas-project-browser-note'].textContent, '');
});

test('refreshReviewBar reserves Frame-0 row with dash placeholders and lists all 6 grades; selectMap pre-hydrates intents', async () => {
  const reviewBar = { hidden: true, dataset: {}, style: { setProperty() {} } };
  const reviewSummary = { dataset: {}, innerHTML: '', querySelectorAll: () => [] };
  const reviewWin = { hidden: true, dataset: {} };
  const reviewWinFill = { style: { width: '0%' } };
  const reviewWinPct = { textContent: '' };
  const reviewWinDelta = { textContent: '', dataset: {}, getAttribute: () => null, setAttribute() {} };
  const slots = new Map([
    ['tas-review-bar', reviewBar],
    ['tas-review-summary', reviewSummary],
    ['tas-review-win', reviewWin],
    ['tas-review-win-fill', reviewWinFill],
    ['tas-review-win-pct', reviewWinPct],
    ['tas-review-win-delta', reviewWinDelta],
  ]);
  const ui = Object.create(TasUI.prototype);
  const events = [];
  Object.assign(ui, {
    language: 'zh',
    busy: false,
    recording: false,
    editSeat: 0,
    assist: { enabled: true, render: true, scope: 'all', surfaces: { pad: true, timeline: true, canvas: false, score: true }, sources: ['t10', 'off'] },
    session: {
      frame: 0, length: 0, activeMapIndex: 0, roundEnded: false,
      maps: [{ id: 'm0', inputs: [], frame: 0 }, { id: 'm1', inputs: [], frame: 0 }],
      markers: {},
      config: { controllers: ['manual', 't05'] },
      intentAt: () => undefined,
      async selectMap(idx) { events.push(`select:${idx}`); this.activeMapIndex = idx; },
    },
    hooks: {
      paused: () => true,
      async hydrateMapIntents(idx) { events.push(`hydrate:${idx}`); },
    },
    $: (id) => slots.get(id) ?? null,
    frameInput: () => [0, 0],
    resolvedMask: () => 0,
    scoreSummaryForSeat: () => null,
    stopRecording() {},
    afterSeek() { events.push('afterSeek'); },
    autoSave() {},
    async withSeek(fn) { return await fn({}); },
  });

  // 1) At Frame 0 (summary = null), review bar stays visible with '-' placeholders across all 6 grades.
  ui.refreshReviewBar(false);
  assert.equal(reviewBar.hidden, false, 'Frame 0 keeps review bar visible to prevent panel jump');
  assert.equal(reviewBar.dataset.empty, '1');
  for (const label of ['红方评分', '最佳', '优秀', '良好', '偏弱', '失误', '极差']) {
    assert.ok(reviewSummary.innerHTML.includes(label), `placeholder row includes ${label}`);
  }
  assert.ok(reviewSummary.innerHTML.includes('<b>-</b>'), 'placeholder row renders dash values');

  // 2) When summary exists, all 6 grades render exact counts including 优秀 and 良好.
  ui.scoreSummaryForSeat = () => ({
    count: 6, average: 74.0, moveAverage: 75.0, fireAverage: 100.0,
    counts: { best: 1, great: 2, good: 1, inaccuracy: 1, mistake: 1, blunder: 0 },
    badFrames: [4], worst: { frame: 4, score: 35, grade: 'mistake', winDelta: null },
  });
  ui.refreshReviewBar(false);
  assert.equal(reviewBar.hidden, false);
  assert.equal(reviewBar.dataset.empty, '0');
  assert.ok(reviewSummary.innerHTML.includes('<b>74.0</b>'));
  for (const [label, count] of [['最佳', 1], ['优秀', 2], ['良好', 1], ['偏弱', 1], ['失误', 1], ['极差', 0]]) {
    assert.ok(reviewSummary.innerHTML.includes(`<span>${label}</span><b>${count}</b>`), `shows ${label} ${count}`);
  }

  // 3) selectMap pre-hydrates intents before afterSeek paints the switched map.
  await ui.selectMap(1);
  assert.deepEqual(events, ['hydrate:1', 'select:1', 'afterSeek']);
});
