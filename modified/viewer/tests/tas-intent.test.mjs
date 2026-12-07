import assert from 'node:assert/strict';
import test from 'node:test';
import { TasProject } from '../src/tas-project.js';
import { TasUI, TIMELINE_ROW_HEIGHT, timelineWindow } from '../src/tas-ui.js';
import { TAS_OVERRIDE_BIT } from '../src/tas.js';

function fakeAdapter() {
  let state = 0;
  let lastActions = 0;
  return {
    reset() { state = 0; lastActions = 0; },
    capture: () => ({ state }),
    restore(snap) { state = snap.state; },
    release() {},
    frameActions: () => lastActions,
    intentPose: (seat) => ({ x: 100 + seat * 20, y: 100, rotation: 90, size: 0.3 }),
    step(inputs, options) {
      state++;
      const m0 = (options.controllers[0] === 'hybrid' && !(inputs[0] & TAS_OVERRIDE_BIT)) ? 1 : (inputs[0] & 31);
      const m1 = (options.controllers[1] === 'laika' && !(inputs[1] & TAS_OVERRIDE_BIT)) ? 8 : (inputs[1] & 31);
      lastActions = m0 | (m1 << 8);
      return 0;
    },
  };
}

test('intent cache invalidates edited suffix even while paused and resumes gaps without wiping valid prefix', async () => {
  const identity = { engine: 'e', hybrid: 'h' };
  const project = new TasProject(fakeAdapter(), { seed: 7, controllers: ['manual', 'laika'] }, identity);
  try {
    project.setIntentEnabled(true);
    project.step([0, 0]);
    project.step([1, 0]);
    project.step([4, 0]);
    project.updateIntents({ budgetMs: 50 });
    assert.equal(project.intentAt(0, 0)?.mask, 1);
    assert.equal(project.intentAt(1, 0)?.mask, 1);
    assert.equal(project.intentAt(2, 0)?.mask, 1);
    assert.equal(project.intentStats().computed, project.intentStats().total);

    // Pausing keeps cached intents; editing frame 1 keeps frame 1's own pre-step intent (zero flash)
    // while invalidating downstream frames > 1 even while paused so stale future data never renders.
    project.setIntentEnabled(false);
    assert.equal(project.intentAt(0, 0)?.mask, 1);
    project.edit(1, [8, 0]);
    assert.equal(project.intentAt(0, 0)?.mask, 1, 'unaffected prefix stays cached');
    assert.equal(project.intentAt(1, 0)?.mask, 1, 'edited frame keeps its pre-step intent to prevent badge flicker');
    assert.equal(project.intentAt(2, 0), undefined, 'downstream frames are invalidated even while paused');

    // Re-enabling preserves valid prefix (frames 0..1) and computes only missing frames once replayed.
    project.setIntentEnabled(true);
    assert.equal(project.intentAt(0, 0)?.mask, 1, 're-enabling does not wipe valid cached prefix');
    await project.seekAsync(2);
    project.updateIntents({ budgetMs: 50 });
    assert.equal(project.intentAt(2, 0)?.mask, 1);

    // Changing intent source clears that seat immediately even if paused.
    project.setIntentEnabled(false);
    project.setIntentSource(0, 'off');
    assert.equal(project.intentAt(0, 0), undefined);
  } finally {
    project.dispose();
  }
});

test('visibleIntent classifies recorded idle-match as match while keeping actionable idle and pending idle visible', () => {
  const intents = new Map([
    ['0:0', { source: 'hybrid', mask: 0 }],
    ['1:0', { source: 'hybrid', mask: 0 }],
    ['2:0', { source: 'hybrid', mask: 1 }],
    ['3:0', { source: 'hybrid', mask: 0 }],
    ['3:1', { source: 'laika', mask: 8 }],
  ]);
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    language: 'zh',
    assist: { enabled: true, render: true, scope: 'all', surfaces: { pad: true, timeline: true, canvas: true }, sources: ['follow', 'follow'] },
    session: {
      length: 3, activeMapIndex: 0, maps: [{ id: 'm0' }], markers: { settlement: null }, roundEnded: false,
      intentAt: (frame, seat) => intents.get(`${frame}:${seat}`),
    },
  });
  assert.equal(ui.visibleIntent(0, 0, 0, false).kind, 'match', 'recorded empty frame matching idle AI is match');
  assert.equal(ui.visibleIntent(1, 0, 9, false).kind, 'idle', 'recorded non-empty frame vs idle AI is actionable idle');
  assert.equal(ui.visibleIntent(2, 0, 1, false).kind, 'match', 'matching non-zero keys is match');
  assert.equal(ui.visibleIntent(2, 0, 8, false).kind, 'hint', 'differing non-zero keys is hint');
  assert.equal(ui.visibleIntent(3, 0, 0, true).kind, 'idle', 'pending frame with idle AI explicitly shows idle');
  assert.equal(ui.visibleIntent(3, 1, 8, true).kind, 'match', 'pending AI preview matching AI intent is match');
});

test('refreshAssist preserves paused keypad preview and onPointerDown ignores assist dialog & labels', () => {
  const calls = [];
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    active: true, seeking: false, dialogOpen: false, language: 'zh',
    assist: { enabled: true, render: true, scope: 'all', surfaces: { pad: true, timeline: false, canvas: false }, sources: ['follow', 'follow'] },
    hooks: { paused: () => true, renderDirty() {} },
    refreshAssistStatus() {},
    refreshKeypad(playback) { calls.push(playback); },
    focusEditor() { calls.push('stole-focus'); },
    $: (id) => id === 'tas-assist-dialog' ? { open: true } : { open: false },
  });
  ui.refreshAssist();
  assert.deepEqual(calls, [false], 'refreshAssist must pass playback=false while paused so pending preview stays in sync');

  let prevented = false;
  ui.onPointerDown({
    button: 0,
    target: { closest: () => null },
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, false, 'clicks inside open assist dialog must not preventDefault or steal focus');
  assert.deepEqual(calls, [false]);
});

test('applySeatIntent writes suggested mask on manual seat and clears override on matching AI seat', () => {
  const commits = [];
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    language: 'zh', busy: false, recording: false, autoAdvance: true,
    session: {
      frame: 5, roundEnded: false, config: { controllers: ['manual', 'hybrid'] },
      length: 6,
      maps: [{}], activeMapIndex: 0,
      inputs: { 5: [4, TAS_OVERRIDE_BIT | 2] },
      naturalFrameAction: () => 8,
      edit(index, input) { this.inputs[index] = input.slice(); },
      step(input) { this.inputs[this.frame++] = input.slice(); },
      intentAt: (frame, seat) => seat === 0
        ? { source: 'hybrid', mask: 17 }
        : { source: 'hybrid', mask: 8 },
    },
    hooks: { paused: () => true },
    clearKeyboard() {},
    changed() {},
    commitFrameInput(index, input, seat, opts) {
      TasUI.prototype.commitFrameInput.call(this, index, input, seat, opts);
      commits.push({ index, input, seat, opts });
    },
  });
  assert.equal(ui.applySeatIntent(0, 5), true);
  assert.equal(commits[0].input[0], 17, 'manual seat receives exact AI intent mask');
  assert.equal(commits[0].opts.autoStep, true);
  assert.equal(ui.session.frame, 6, 'auto-step advances recorded frame when applying intent');

  ui.session.frame = 5;
  assert.equal(ui.applySeatIntent(1, 5), true);
  assert.equal(commits[1].input[1] & TAS_OVERRIDE_BIT, 0, 'returning AI seat to its own AI clears takeover bit');
  assert.equal(commits[1].opts.autoStep, false);
});

test('collapsed timeline row preserves actual pressed keys separately from source label and intent badge', () => {
  class Node {
    constructor() {
      this.children = []; this.dataset = {}; this.style = {}; this.attributes = {};
      this.ownerDocument = { createElement: () => new Node() };
      this.classList = { toggle() {} };
    }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    append(...nodes) { nodes.forEach(n => this.insertBefore(n, null)); }
    insertBefore(n, next) {
      this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, n);
      n.parentNode = this;
    }
    remove() {}
    setAttribute(k, v) { this.attributes[k] = v; }
  }
  const body = new Node();
  const wrap = { scrollTop: 0, clientHeight: 200 };
  const session = {
    activeMapIndex: 0, maps: [{ id: 'm0', completed: false, actions: [1] }], frame: 0, length: 1,
    inputs: [[9, 0]], config: { controllers: ['manual', 'laika'] },
    intentAt: (frame, seat) => frame === 0 && seat === 0 ? { source: 'hybrid', mask: 17 } : null,
  };
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    language: 'zh', session, busy: false, recording: false, collapsedSeats: [true, false],
    assist: { enabled: true, render: true, scope: 'all', surfaces: { pad: true, timeline: true, canvas: false }, sources: ['follow', 'follow'] },
    hooks: { paused: () => true },
    panelRoot: { querySelector: () => wrap }, $: () => body,
  });
  ui.refreshRows();
  const row0 = body.children.find(n => Number(n.dataset.tasRow) === 0);
  const redCell = row0.children[1];
  const [labels, badge] = redCell.children[0].children;
  const [source, keys] = labels.children;
  assert.equal(source.textContent, '玩家', 'source label stays clean without truncated glyphs');
  assert.equal(keys.hidden, false);
  assert.equal(keys.textContent, '↑→', 'actual pressed keys stay intact in dedicated chip');
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '↑●', 'AI intent badge shows suggested keys');
  assert.equal(badge.dataset.applyIntent, '1', 'actionable badge is clickable to apply');
});

test('timelineWindow and refreshFrameView clamp scrollTop to prevent blank white top-spacer gap at tape end', () => {
  // Reproduces Image 2: length=127, height=750, overshot scrollTop=3100 must NEVER drop visible top rows.
  const height = 750;
  const headerH = 44;
  const total = 128;
  const maxScroll = total * TIMELINE_ROW_HEIGHT + headerH - height;
  const win = timelineWindow(127, 3100, height);
  assert.ok(win.start * TIMELINE_ROW_HEIGHT <= maxScroll - headerH, 'top spacer must end above visible viewport');
  assert.equal(win.end, 128);
  assert.ok(win.end - win.start >= Math.ceil(height / TIMELINE_ROW_HEIGHT), 'rendered rows cover full viewport');

  // Also verify refreshFrameView itself clamps target scrollTop <= maxScroll.
  const calls = [];
  const wrap = {
    clientHeight: height, scrollTop: 2600,
    querySelector: () => ({ getBoundingClientRect: () => ({ height: headerH }) }),
  };
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    language: 'zh', busy: false, timelineFollow: true,
    session: { frame: 127, length: 127, playableLength: 127 },
    panelRoot: { querySelector: () => wrap },
    $: () => ({ value: '', max: '', textContent: '', disabled: false }),
    syncGeneratorPickers() {}, refreshGlobal() {}, refreshKeypad() {}, refreshRoundInfo() {},
    refreshRows(_pb, target) { calls.push(target); },
  });
  const prevDoc = globalThis.document;
  globalThis.document = { activeElement: null };
  try {
    ui.refreshFrameView(false);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
  assert.ok(calls[0] <= maxScroll, `refreshFrameView target (${calls[0]}) must not exceed maxScroll (${maxScroll})`);
});

test('continuous rollout mode preserves downstream predictions on matching Tab accept and invalidates on mismatch', async () => {
  // Deterministic stateful-like adapter where AI advice depends on world state (frame counter).
  let state = 0;
  let lastActions = 0;
  let evalCalls = 0;
  const adapter = {
    reset() { state = 0; lastActions = 0; },
    capture: () => ({ state }),
    restore(snap) { state = snap.state; },
    release() {},
    frameActions: () => lastActions,
    intentPose: (seat) => ({ x: 100 + state * 4 + seat * 10, y: 100, rotation: 90, size: 0.3 }),
    step(inputs, options) {
      const m0 = (options.controllers[0] === 'hybrid' && !(inputs[0] & TAS_OVERRIDE_BIT))
        ? ((state % 2 === 0) ? 1 : 9)
        : (inputs[0] & 31);
      const m1 = (options.controllers[1] === 'laika' && !(inputs[1] & TAS_OVERRIDE_BIT)) ? 8 : (inputs[1] & 31);
      if (options.intentSeat === 0) evalCalls++;
      state += (m0 === 9 ? 2 : 1);
      lastActions = m0 | (m1 << 8);
      return 0;
    },
  };
  const identity = { engine: 'e', hybrid: 'h' };
  const project = new TasProject(adapter, { seed: 11, controllers: ['manual', 'laika'] }, identity);
  try {
    project.setIntentEnabled(true);
    // Frame 0 matches AI (1), frame 1 diverges (4 != 9), frames 2..4 arbitrary.
    project.step([1, 0]);
    project.step([4, 0]);
    project.step([0, 0]);
    project.step([0, 0]);
    await project.seekAsync(1);

    project.setIntentMode('rollout', 'first_diff');
    // First pass finds frame 1 as first divergence and starts rolling out forward.
    project.updateIntents({ budgetMs: 80 });
    project.updateIntents({ budgetMs: 80 });
    assert.equal(project.rolloutAnchorFor(0, 0), 1, 'first_diff anchors at frame 1 (first divergence)');
    const r1 = project.intentAt(1, 0);
    const r2 = project.intentAt(2, 0);
    const r3 = project.intentAt(3, 0);
    assert.equal(r1?.rollout, true);
    assert.equal(r2?.rollout, true);
    assert.equal(r3?.rollout, true);

    // Accepting r1.mask at frame 1 via step() (Tab with Auto-step) must PRESERVE r2 and r3 with ZERO recomputation!
    const callsBeforeAccept = evalCalls;
    project.step([r1.mask, 0]);
    assert.equal(project.frame, 2);
    assert.equal(project.rolloutAnchorFor(0, 0), 2, 'anchor shifts cleanly to frame 2');
    assert.equal(project.intentAt(1, 0)?.mask, r1.mask, 'accepted frame promoted into intentTracks');
    assert.equal(project.intentAt(1, 0)?.rollout, undefined);
    assert.strictEqual(project.intentAt(2, 0), r2, 'frame 2 rollout object preserved without recompute');
    assert.strictEqual(project.intentAt(3, 0), r3, 'frame 3 rollout object preserved without recompute');
    assert.equal(evalCalls, callsBeforeAccept, 'zero extra AI calls triggered on matching accept');

    // Editing a DIFFERENT mask at frame 2 must invalidate the remaining rollout cleanly.
    const wrongMask = r2.mask === 2 ? 4 : 2;
    project.edit(2, [wrongMask, 0]);
    assert.equal(project.intentAt(3, 0), undefined, 'diverging manual edit invalidates future rollout');

    // Cursor-anchored rollout at a later frame (e.g. frame 3) followed by seeking back to frame 1 and editing
    // must clamp/reset the anchor cleanly without throwing Frame out of range!
    await project.seekAsync(3);
    project.setIntentMode('rollout', 'cursor');
    project.setRolloutAnchorFrame(3);
    project.updateIntents({ budgetMs: 80 });
    await project.seekAsync(1);
    project.step([1, 0]); // truncates core.length to 2, strictly before old manual anchor 3
    assert.doesNotThrow(() => project.updateIntents({ budgetMs: 80 }));
    assert.equal(project.rolloutAnchorFor(0, 0), 2, 'manual rollout anchor resets cleanly inside seekable range');
  } finally {
    project.dispose();
  }
});

test('assistGhosts stays visible on matched frames and never leaks diverged rollout x/y coordinates', () => {
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    language: 'zh',
    assist: { render: true, scope: 'all', surfaces: { canvas: true } },
    hooks: { paused: () => true, fullscreen: () => false },
    session: {
      frame: 12,
      length: 50,
      activeMapIndex: 0,
      maps: [{ id: 1 }],
      markers: {},
      roundEnded: false,
      intentAt(_frame, seat) {
        if (seat === 0) return { mask: 5, source: 't08r2', rollout: true, pose: { x: 999, y: 888, rotation: 45, size: 0.3 } };
        return { mask: 1, source: 't05', pose: { x: 10, y: 20, rotation: 90, size: 0.3 } };
      },
    },
    frameInput: () => [5, 2],
    resolvedMask: (v) => v,
  });
  const ghosts = ui.assistGhosts();
  assert.equal(ghosts.length, 2, 'both matched seat 0 and mismatched seat 1 stay visible (no flicker)');
  assert.equal(ghosts[0].seat, 0);
  assert.equal(ghosts[0].matched, true);
  assert.equal(ghosts[0].intent, 5);
  assert.equal('x' in ghosts[0], false, 'diverged rollout x must not be copied onto ghost');
  assert.equal('y' in ghosts[0], false, 'diverged rollout y must not be copied onto ghost');
  assert.equal(ghosts[1].matched, false);
});

test('clamped fixed-playhead eliminates top/bottom whitespace and positions playhead smoothly at edges and middle', () => {
  const playheadBar = { style: { transform: '' } };
  const shell = { querySelector: () => playheadBar };
  const wrap = {
    clientHeight: 400,
    scrollTop: 0,
  };
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    centerFollow: true,
    $: (id) => (id === 'tas-timeline-shell' ? shell : null),
  });
  const total = 100;
  // Frame 0: scrollTop must stay 0 (zero blank whitespace above frame 0) and playhead rests at y=0.
  ui.applyCenterVisualPosition(wrap, 0, total, wrap.clientHeight);
  assert.equal(wrap.scrollTop, 0);
  assert.equal(playheadBar.style.transform, 'translate3d(0, 0.00px, 0)');

  // Middle frame (frame 50): playhead locks at centerOffset while table scrolls.
  const { visible, maxScroll, centerOffset, H } = ui._playheadLayout(wrap, total, wrap.clientHeight);
  assert.equal(visible, 400, 'The scroll viewport already excludes the header');
  ui.applyCenterVisualPosition(wrap, 50, total, wrap.clientHeight);
  assert.equal(wrap.scrollTop, 50 * H - centerOffset);
  assert.equal(playheadBar.style.transform, `translate3d(0, ${centerOffset.toFixed(2)}px, 0)`);

  // Last frame (frame 99): scrollTop clamps to maxScroll (zero blank bottom whitespace) and playhead glides to bottom row.
  ui.applyCenterVisualPosition(wrap, 99, total, wrap.clientHeight);
  assert.equal(wrap.scrollTop, maxScroll);
  assert.equal(playheadBar.style.transform, `translate3d(0, ${(visible - H).toFixed(2)}px, 0)`);
});

test('programmatic glide never rebounds and holding > steps on the playback clock', () => {
  const scrollSeekCalls = [];
  const wrap = { clientHeight: 445, scrollTop: 500 };
  const ui = Object.create(TasUI.prototype);
  let frame = 50;
  let fullRefreshes = 0;
  let fastRefreshes = 0;
  let autoSaves = 0;
  let intentWakes = 0;
  Object.assign(ui, {
    active: true,
    busy: false,
    dialogOpen: false,
    recording: false,
    globalPreview: false,
    centerFollow: true,
    timelineFollow: true,
    frameQueue: null,
    frameChord: null,
    keyBindings: new Map(),
    keys: [0, 0],
    taps: [0, 0],
    panelRoot: {
      contains: () => true,
      querySelector: () => wrap,
    },
    hooks: {
      paused: () => true,
      pause() {},
      renderDirty() {},
      intentWake() { intentWakes++; },
    },
    session: {
      get frame() { return frame; },
      length: 200,
      playableLength: 200,
      roundEnded: false,
      canStepIntoNextMap: false,
      replayStep() { frame++; return 0; },
    },
    $: () => ({ contains: () => false }),
    focusZone: () => 'timeline',
    refreshRows() {},
    refreshFrameView() { fastRefreshes++; },
    refresh() { fullRefreshes++; },
    autoSave() { autoSaves++; },
    queueScrollSeek(target) { scrollSeekCalls.push(target); },
  });

  // 1) Even if Chromium scroll anchoring shifts scrollTop far behind during an active glide,
  //    onTimelineScroll must NEVER cancel the glide or seek backwards!
  ui._timelineScrollRaf = 42;
  ui._expectedScrollTop = 900;
  wrap.scrollTop = 500;
  ui.onTimelineScroll(wrap);
  assert.deepEqual(scrollSeekCalls, [], 'active glide must never trigger backward queueScrollSeek');

  // Same during the 260ms programmatic settle window right after setTimelineScrollTop:
  ui._timelineScrollRaf = 0;
  ui.setTimelineScrollTop(wrap, 900);
  wrap.scrollTop = 850; // simulated drift right after programmatic scroll
  ui.onTimelineScroll(wrap);
  assert.deepEqual(scrollSeekCalls, [], 'programmatic scroll window must ignore layout scroll drift');

  // 2) Holding > is clocked by the viewer, not by the operating system.
  const mkEvt = (repeat) => ({
    key: '.', code: 'Period', repeat,
    ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
    target: wrap,
    preventDefault() {}, stopImmediatePropagation() {},
  });
  ui.onKey(mkEvt(false));
  assert.equal(frame, 51, 'first press takes one exact step immediately');
  const hold = ui._stepHold;
  assert.equal(ui.stepHoldForFrame(hold.after - 1), null, 'taps do not auto-repeat');
  for (let i = 0; i < 20; i++) ui.onKey(mkEvt(true));
  assert.equal(frame, 51, 'OS repeats cannot advance the world, even in a burst');
  assert.equal(ui.stepHoldForFrame(hold.after), hold);
  for (let i = 0; i < 20; i++) assert.equal(ui.advanceStepHold(hold), true);
  assert.equal(frame, 71, 'each playback-clock tick performs one real manual step');
  assert.equal(fullRefreshes, 1, 'hold ticks skip heavy full refresh()');
  assert.equal(fastRefreshes, 0, 'hold ticks share a pending refresh with the viewer');
  assert.equal(ui.playbackDirty, true);
  ui.onKeyUp({ key: '.', code: 'Period' });
  assert.equal(ui.advanceStepHold(hold), false, 'release cannot enqueue any more steps');
  assert.equal(fullRefreshes, 2, 'keyup performs one clean full refresh');
  assert.equal(autoSaves, 2, 'autoSave runs on initial press and final keyup only');
  assert.equal(intentWakes, 2, 'intentWake runs on initial press and final keyup only');
});

test('releasing held next during controller loading cannot perform a delayed extra step', async () => {
  let allowController, frame = 21;
  const controllers = new Promise(resolve => { allowController = resolve; });
  const session = {
    get frame() { return frame; },
    length: 30,
    roundEnded: false,
    replayStep() { frame++; return 0; },
  };
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    active: true, session, busy: false,
    hooks: { paused: () => true, hasUnloadedControllers: () => true },
    currentControllers: () => ['manual', 'hybrid'],
    ensureActiveMapControllers: () => controllers,
    autoSave() {}, refresh() {},
  });
  const hold = { direction: 1, owner: { key: 'Period' }, session, zone: 'timeline', running: true, clocked: true };
  ui._stepHold = hold;
  assert.equal(ui.advanceStepHold(hold), false, 'loading allots no simulation tick');
  assert.equal(hold.pending, true);
  ui.finishStepHold();
  allowController();
  await controllers;
  await Promise.resolve();
  assert.equal(frame, 21, 'late controller completion must not advance after release');
  assert.equal(ui.stepHoldPressed, false);
});

test('unavailable assist model retains the saved choice independently of the active fallback and the other seat', async () => {
  const writes = [];
  const ui = Object.create(TasUI.prototype);
  const session = { intentSources: ['follow', 'off'], setIntentSource(seat, id) { this.intentSources[seat] = id; } };
  Object.assign(ui, {
    assist: { sources: ['follow', 'off'] }, session, language: 'en',
    showAssistModelError() {}, afterAssistChange() {},
    hooks: {
      persistAssistSource(seat, id) { writes.push([seat, id]); },
      async ensureControllers() { throw new Error('weights missing'); },
    },
  });
  assert.equal(await ui.setAssistSource(0, 't10'), false);
  assert.equal(ui.assistSourceChoice(0), 't10');
  assert.equal(session.intentSources[0], 'follow');
  assert.equal(ui.assistSourceChoice(1), 'off');
  assert.deepEqual(writes, [[0, 't10']]);
  ui.hooks.ensureControllers = async () => {};
  assert.equal(await ui.setAssistSource(0, 't10', { restoring: true }), true);
  assert.deepEqual(session.intentSources, ['t10', 'off']);
  assert.deepEqual(writes, [[0, 't10']], 'restoring does not write stale choices');
});

test('reverting an edited AI seat action back to the AI natural mask clears TAS_OVERRIDE_BIT', () => {
  const edits = [];
  const inputs = [[0, 0]];
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    autoAdvance: false,
    frameOverwrite: false,
    session: {
      frame: 0,
      length: 5,
      activeMapIndex: 0,
      config: { controllers: ['manual', 't05'] },
      markers: {},
      roundEnded: false,
      inputs,
      maps: [{ id: 1, inputs }],
      naturalFrameAction: () => 9,
      intentAt: () => ({ source: 't05', mask: 1 }), // Advisory output must not release the seat.
      edit(idx, next) { inputs[idx] = next.slice(); edits.push(next.slice()); },
    },
    currentControllers: () => ['manual', 't05'],
    changed() {},
  });

  // Step 1: Override Black seat from 9 -> 1 (toggled right off): TAS_OVERRIDE_BIT must be set.
  ui.commitFrameInput(0, [0, 1 | TAS_OVERRIDE_BIT], 1, { autoStep: false });
  assert.equal(inputs[0][1] & TAS_OVERRIDE_BIT, TAS_OVERRIDE_BIT, 'divergent edit takes over AI seat');

  // Step 2: Match the actual generator decision, independent of the advisor.
  ui.commitFrameInput(0, [0, 9 | TAS_OVERRIDE_BIT], 1, { autoStep: false });
  assert.equal(inputs[0][1] & TAS_OVERRIDE_BIT, 0, 'reverting back to AI natural action releases takeover');
});

test('intentStats reports full map target capped at settlement instead of chasing warmed actions length', () => {
  const project = Object.create(TasProject.prototype);
  Object.defineProperties(project, {
    frame: { value: 5 },
    roundEnded: { value: false },
  });
  Object.assign(project, {
    activeMapIndex: 0,
    intentMode: 'frame',
    intentSources: ['hybrid', 'off'],
    intentTracks: new Map([[1, [new Array(10).fill({ mask: 1, source: 'hybrid' }), []]]]),
    rolloutTracks: new Map(),
    maps: [{ id: 1, inputs: new Array(200).fill([0, 0]), actions: new Array(10).fill(0), markers: { settlement: 150 } }],
    intentAt(f, seat) { return this.intentTracks.get(1)[seat][f]; },
  });
  const stats = project.intentStats();
  assert.equal(stats.computed, 10);
  assert.equal(stats.total, 150, 'total uses full planned map capped at settlement (never 10/10)');
});

test('animateCenterLockOn welds playhead to off-screen targetFrame with zero teleport and clean cancellation', () => {
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  const origPerf = globalThis.performance;
  let now = 1000;
  let nextId = 1;
  const rafQueue = new Map();
  globalThis.requestAnimationFrame = (fn) => { const id = nextId++; rafQueue.set(id, fn); return id; };
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id); };
  globalThis.performance = { now: () => now };
  try {
    let rawScroll = 5000;
    const wrap = {
      clientHeight: 400,
      get scrollTop() { return rawScroll; },
      // Simulate Chromium integer scrollTop rounding to prove 0px playhead slip.
      set scrollTop(v) { rawScroll = Math.round(v); },
    };
    const playheadBar = { style: { transform: '' } };
    const shell = { dataset: { centerLocked: '1' }, querySelector: () => playheadBar };
    const ui = Object.create(TasUI.prototype);
    Object.assign(ui, {
      centerFollow: true,
      timelineFollow: true,
      session: { frame: 40, length: 400, playableLength: 400 },
      panelRoot: { querySelector: () => wrap },
      $: (id) => (id === 'tas-timeline-shell' ? shell : null),
      refreshRows() {},
    });

    const H = 27;
    const targetFrame = 40; // rowTop = 1080, currently far off-screen above scrollTop=5000
    ui.animateCenterLockOn(wrap, targetFrame);
    assert.equal(ui._visualFrame, targetFrame, 'must NEVER teleport _visualFrame to viewport center');
    assert.equal(ui._lastPlayheadY, targetFrame * H - 5000, 'playhead starts welded to off-screen target row');
    assert.equal(ui._scrollMotion?.kind, 'lock');

    // Advance mid-flight (~120ms): playhead stays rigidly glued to targetFrame * H - actualScroll
    now += 120;
    const [[id1, cb1]] = [...rafQueue.entries()];
    rafQueue.delete(id1);
    cb1();
    assert.ok(wrap.scrollTop < 5000 && wrap.scrollTop > 800, 'scroll smoothly moves toward target row');
    assert.equal(ui._lastPlayheadY, targetFrame * H - wrap.scrollTop, '0px subpixel drift against browser-rounded scrollTop');

    // Simulate rapid toggle Lock -> Free mid-flight: cancels motion + clears programmatic scroll guard immediately!
    const staleEntry = [...rafQueue.entries()][0];
    ui.centerFollow = false;
    ui.cancelSmoothTimelineScroll();
    ui.clearProgrammaticScrollGuard();
    assert.equal(ui._scrollMotion, null);
    assert.equal(ui._programmaticScrollUntil, 0, 'unlock clears programmatic scroll guard so user can scroll immediately');
    const frozenScroll = wrap.scrollTop;
    if (staleEntry) {
      now += 50;
      staleEntry[1](); // even if an old rAF callback fires, token mismatch makes it a no-op
    }
    assert.equal(wrap.scrollTop, frozenScroll, 'stale rAF callback must never move scrollTop after cancellation');

    // Re-lock and run to completion: lands centered cleanly on targetFrame
    ui.centerFollow = true;
    ui.animateCenterLockOn(wrap, targetFrame);
    now += 600;
    const [[idEnd, cbEnd]] = [...rafQueue.entries()];
    rafQueue.delete(idEnd);
    cbEnd();
    const layout = ui._playheadLayout(wrap, 401, 400);
    assert.equal(wrap.scrollTop, targetFrame * H - layout.centerOffset);
    assert.equal(ui._lastPlayheadY, layout.centerOffset);
    assert.equal(ui._scrollMotion, null);
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
    globalThis.performance = origPerf;
  }
});

test('rapid Free <-> Lock toggles preserve C1 velocity via viscous coast and critically-damped spring with zero overshoot', () => {
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  const origPerf = globalThis.performance;
  let now = 2000;
  let nextId = 1;
  const rafQueue = new Map();
  globalThis.requestAnimationFrame = (fn) => { const id = nextId++; rafQueue.set(id, fn); return id; };
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id); };
  globalThis.performance = { now: () => now };
  try {
    let rawScroll = 6000;
    const wrap = {
      clientHeight: 400,
      get scrollTop() { return rawScroll; },
      set scrollTop(v) { rawScroll = Math.round(v); },
    };
    const playheadBar = { style: { transform: '' } };
    const shell = { dataset: { centerLocked: '1', playheadMorph: 'to-free' }, querySelector: () => playheadBar };
    const ui = Object.create(TasUI.prototype);
    Object.assign(ui, {
      centerFollow: true,
      timelineFollow: true,
      session: { frame: 40, length: 400, playableLength: 400 },
      panelRoot: { querySelector: () => wrap },
      $: (id) => (id === 'tas-timeline-shell' ? shell : null),
      refreshRows() {},
    });
    const layout = ui._playheadLayout(wrap, 401, 400);
    const targetScroll = 40 * 27 - layout.centerOffset;

    // 1) Start Free -> Lock from rest: spring builds smooth negative velocity (moving upward toward targetScroll).
    ui.animateCenterLockOn(wrap, 40);
    for (let i = 0; i < 4; i++) {
      now += 16;
      const [[id, cb]] = [...rafQueue.entries()];
      rafQueue.delete(id);
      cb();
    }
    const midVel = ui._scrollVel;
    const midPos = ui._scrollMotion.scrollPos;
    assert.ok(midVel < -500, 'critically-damped spring builds smooth velocity toward target');

    // 2) Rapid unlock mid-flight: coastTimelineScroll inherits EXACT live velocity (C1 continuous, no brick-wall stop!)
    ui.centerFollow = false;
    ui.coastTimelineScroll(wrap, midVel, midPos);
    assert.equal(ui._scrollMotion?.kind, 'free-coast');
    assert.equal(ui._scrollVel, midVel, 'unlock inherits exact live velocity with zero jump');
    now += 32;
    {
      const [[id, cb]] = [...rafQueue.entries()];
      rafQueue.delete(id);
      cb();
    }
    const coastVel = ui._scrollVel;
    const coastPos = ui._scrollMotion.scrollPos;
    assert.ok(coastPos < midPos, 'timeline smoothly coasts in same direction instead of hard-braking');
    assert.ok(coastVel < 0 && Math.abs(coastVel) < Math.abs(midVel), 'viscous friction smoothly decays velocity');

    // 3) Rapid re-lock mid-coast: spring inherits live coast velocity and converges cleanly with zero overshoot!
    ui.centerFollow = true;
    ui.animateCenterLockOn(wrap, 40, { initialVelocity: coastVel, initialScroll: coastPos });
    assert.equal(ui._scrollVel, coastVel, 're-lock inherits exact live coast velocity');
    let minPos = Infinity;
    for (let i = 0; i < 60 && rafQueue.size > 0; i++) {
      now += 16;
      const [[id, cb]] = [...rafQueue.entries()];
      rafQueue.delete(id);
      cb();
      minPos = Math.min(minPos, wrap.scrollTop);
    }
    assert.ok(minPos >= targetScroll - 1, 'critically-damped spring never overshoots target center');
    assert.equal(wrap.scrollTop, targetScroll, 'converges cleanly to centered target');
    assert.equal(ui._scrollMotion, null);
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
    globalThis.performance = origPerf;
  }
});

test('holding < shares the forward clock and keeps backward snapshots exact', () => {
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  let nextId = 1;
  const rafQueue = new Map();
  globalThis.requestAnimationFrame = (fn) => { const id = nextId++; rafQueue.set(id, fn); return id; };
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id); };
  try {
    let frame = 80;
    let fullRefreshes = 0;
    let fastRefreshes = 0;
    let autoSaves = 0;
    let intentWakes = 0;
    let renderDirtyCount = 0;
    const busyObserved = [];
    const wrap = { scrollTop: 1000, clientHeight: 400 };
    const ui = Object.create(TasUI.prototype);
    Object.assign(ui, {
      active: true,
      busy: false,
      recording: false,
      dialogOpen: false,
      centerFollow: true,
      timelineFollow: true,
      frameQueue: null,
      keyBindings: new Map(),
      keys: [0, 0],
      taps: [0, 0],
      panelRoot: { contains: () => true, querySelector: () => wrap },
      hooks: {
        paused: () => true,
        pause() {},
        resetClock() {},
        renderDirty() { renderDirtyCount++; },
        intentWake() { intentWakes++; },
      },
      session: {
        get frame() { return frame; },
        length: 200,
        playableLength: 200,
        roundEnded: false,
        stepBack() {
          busyObserved.push(ui.busy);
          if (frame <= 0) return false;
          frame--;
          return true;
        },
      },
      $: () => ({ contains: () => false }),
      focusZone: () => 'timeline',
      clearKeyboard() {},
      refreshFrameView() { fastRefreshes++; },
      refresh() { fullRefreshes++; },
      autoSave() { autoSaves++; },
    });

    const mkEvt = (repeat) => ({
      key: ',', code: 'Comma', repeat,
      ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
      target: wrap,
      preventDefault() {}, stopImmediatePropagation() {},
    });

    ui.onKey(mkEvt(false));
    assert.equal(frame, 79, 'initial < press steps back 1 frame synchronously');
    assert.equal(fullRefreshes, 1);

    const hold = ui._stepHold;
    for (let i = 0; i < 20; i++) ui.onKey(mkEvt(true));
    assert.equal(frame, 79, 'OS repeats never move the cursor');
    assert.equal(ui.stepHoldForFrame(hold.after - 1), null);
    assert.equal(ui.stepHoldForFrame(hold.after), hold);
    for (let i = 0; i < 20; i++) assert.equal(ui.advanceStepHold(hold), true);
    assert.equal(frame, 59, 'each clock tick restores exactly one frame');
    assert.ok(busyObserved.every(b => b === false));
    assert.equal(fullRefreshes, 1);
    assert.equal(renderDirtyCount, 20);
    assert.equal(rafQueue.size, 0, 'held UI refresh is owned by the shared clock');
    assert.equal(fastRefreshes, 0);
    assert.equal(ui.playbackDirty, true);
    ui.onKeyUp({ key: ',', code: 'Comma' });
    assert.equal(ui.advanceStepHold(hold), false);
    assert.equal(fullRefreshes, 2);
    assert.equal(autoSaves, 2);
    assert.equal(intentWakes, 2);
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  }
});
