import assert from 'node:assert/strict';
import test from 'node:test';
import { TasProject } from '../src/tas-project.js';
import { TasUI } from '../src/tas-ui.js';

// Exercise production editing, history and event ordering together. The adapter
// only supplies deterministic snapshots; WASM physics has separate coverage.
function fixture(controllers = ['manual', 'manual']) {
  let world;
  let saved = 0;
  let paused = true;
  const snapshots = new Set();
  const adapter = {
    reset({ seed }) { world = { seed, frame: 0, sum: 0 }; },
    capture() { const value = structuredClone(world); snapshots.add(value); return value; },
    restore(value) { assert.ok(snapshots.has(value)); world = structuredClone(value); },
    release(value) { assert.ok(snapshots.delete(value)); },
    step([red, black]) { world.sum += red + black; world.frame++; return 0; },
  };
  const project = new TasProject(adapter, { seed: 7, controllers },
    { engine: 'chord-history-adapter', hybrid: 'chord-history-policy' });
  const fields = new Map();
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    session: project, language: 'zh', active: true, busy: false, dialogOpen: false,
    recording: false, recordingTransaction: false, recordMode: 'append',
    editSeat: 0, lastZone: 'timeline', keys: [0, 0], taps: [0, 0], keyBindings: new Map(),
    hooks: {
      pause(value) { paused = value; }, paused: () => paused, resetClock() {},
      changed() { saved++; }, async persistDraft() {},
    },
    $(id) { if (!fields.has(id)) fields.set(id, { value: '' }); return fields.get(id); },
    refresh() {}, status() {}, focusEditor() {},
  });
  const target = { matches() { return false; }, closest(selector) {
    return selector === '[data-tas-zone]' ? { dataset: { tasZone: 'timeline' } } : null;
  } };
  const keyboard = (key, extra = {}) => ({ key, code: {
    ' ': 'Space', w: 'KeyW', ',': 'Comma', '.': 'Period',
  }[key] ?? key, target, preventDefault() {}, stopImmediatePropagation() {}, ...extra });
  return {
    ui, project, saved: () => saved,
    down: (key, extra) => ui.onKey(keyboard(key, extra)),
    up: (key, extra) => ui.onKeyUp(keyboard(key, extra)),
    close() { project.dispose(); assert.equal(snapshots.size, 0); },
  };
}

test('a staggered three-key chord previews one real project frame and commits only at the final release', async () => {
  const { ui, project, down, up, saved, close } = fixture();
  try {
    await down('ArrowUp');
    assert.equal(project.frame, 0); assert.equal(project.length, 0);
    assert.deepEqual(ui.frameInput(), [1, 0]);
    await down('ArrowRight'); await down(' ');
    assert.deepEqual(ui.frameInput(), [25, 0]);
    assert.equal(saved(), 0, 'drafts do not contain partial chord previews');
    await up('ArrowUp'); await up(' ');
    assert.equal(project.frame, 0); assert.equal(project.length, 0);
    await up('ArrowRight');
    assert.equal(project.frame, 1); assert.deepEqual(project.inputs, [[25, 0]]);
    assert.deepEqual(ui.frameInput(), [0, 0]); assert.equal(saved(), 1);
    await ui.history('undo');
    assert.equal(project.frame, 0); assert.equal(project.length, 0);
    assert.equal(project.canUndo, false, 'the whole chord is one undo entry');
  } finally { close(); }
});

test('editing the last recorded frame waits for both releases and stays in place', async () => {
  const { ui, project, down, up, close } = fixture();
  try {
    project.step([1, 4]); project.step([8, 2]);
    await project.seekAsync(1);
    const before = project.exportProject();
    await down('ArrowUp'); await down(' ');
    assert.deepEqual(project.exportProject(), before, 'pending input is not recorded yet');
    await up(' ');
    assert.equal(project.frame, 1); assert.deepEqual(project.inputs[1], [8, 2]);
    await up('ArrowUp');
    assert.equal(project.frame, 2, 'auto-step advances across recorded frames when enabled');
    assert.deepEqual(project.inputs, [[1, 4], [25, 2]]);
    await ui.history('undo');
    assert.deepEqual(project.exportProject(), before);
  } finally { close(); }
});

test('aliases share an action but each physical key must be released; repeats never toggle twice', async () => {
  const { ui, project, down, up, close } = fixture();
  try {
    await down('ArrowUp'); await down('w');
    await down('ArrowUp', { repeat: true }); await down('w', { repeat: true });
    assert.deepEqual(ui.frameInput(), [1, 0]);
    await up('ArrowUp');
    assert.equal(project.length, 0); assert.deepEqual(ui.frameInput(), [1, 0]);
    await up('w');
    assert.equal(project.frame, 1); assert.deepEqual(project.inputs, [[1, 0]]);
    await down('ArrowUp'); await up('ArrowUp');
    assert.deepEqual(project.inputs, [[1, 0], [1, 0]]);
  } finally { close(); }
});

test('an overlapping sequence remains the same chord until every action key is released', async () => {
  const { project, down, up, close } = fixture();
  try {
    await down('ArrowUp'); await down('ArrowRight'); await up('ArrowUp');
    await down(' '); await up('ArrowRight');
    assert.equal(project.length, 0);
    await up(' ');
    assert.equal(project.frame, 1); assert.deepEqual(project.inputs, [[25, 0]]);
  } finally { close(); }
});

test('while another key holds the frame, a fresh press can turn one action off and back on', async () => {
  const { ui, project, down, up, close } = fixture();
  try {
    await down(' '); await down('ArrowUp'); await down('w');
    await up('ArrowUp'); await down('ArrowUp');
    assert.deepEqual(ui.frameInput(), [17, 0], 'W still holds the same action');
    await up('w'); await up('ArrowUp'); await down('w');
    assert.deepEqual(ui.frameInput(), [16, 0], 'all forward aliases had been released');
    await up('w'); await down('ArrowUp');
    assert.deepEqual(ui.frameInput(), [17, 0]);
    await down('ArrowRight'); await up('ArrowRight'); await down('ArrowRight');
    await up('ArrowRight'); await up('ArrowUp');
    assert.equal(project.length, 0, 'holding fire prevents early advance');
    await up(' ');
    assert.deepEqual(project.inputs, [[17, 0]]);
    assert.equal(project.frame, 1);
  } finally { close(); }
});

test('frame overwrite cleanly replaces recorded frames with chords, auto-steps when enabled, and keeps mouse clicks WYSIWYG', async () => {
  const { ui, project, down, up, close } = fixture(['manual', 'hybrid']);
  try {
    project.step([17, 40]); project.step([3, 4]);
    await ui.seek(0);
    const original = project.exportProject();
    ui.setFrameOverwrite(true);
    await down('ArrowRight'); await down(' ');
    assert.deepEqual(ui.frameInput(), [24, 40], 'old ↑ is removed, old fire can be explicitly pressed');
    ui.stopRecording(); await up('ArrowRight'); await up(' ');
    assert.deepEqual(project.exportProject(), original, 'a cancelled chord never clears recorded keys');
    // With auto-step ON, keyboard overwrite replaces frame 0 and steps to frame 1 cleanly.
    await down('ArrowRight'); await up('ArrowRight');
    assert.deepEqual(project.inputs[0], [8, 40]);
    assert.equal(project.frame, 1, 'overwrite with auto-step on advances across recorded frames');
    // Re-overwrite frame 1 with Delete/Backspace to empty idle and advance to frame 2.
    await down('Delete');
    assert.deepEqual(project.inputs[1], [0, 4], 'Delete clears the selected seat to idle');
    assert.equal(project.frame, 2);
    await ui.history('undo');
    await ui.history('undo');
    assert.deepEqual(project.exportProject(), original);
    // With auto-step OFF, repeated chords cleanly replace in place instead of mutating into XOR toggle.
    ui.setAutoAdvance(false);
    await down('ArrowRight'); await up('ArrowRight');
    assert.deepEqual(project.inputs[0], [8, 40]);
    assert.equal(project.frame, 0);
    await down('ArrowDown'); await down('ArrowLeft'); await up('ArrowDown'); await up('ArrowLeft');
    assert.deepEqual(project.inputs[0], [6, 40], 'second chord cleanly replaces frame instead of XOR-toggling');
    // Mouse clicks on keypad/cells always toggle only the clicked bit without wiping other keys.
    const pad = { autoStep: false, keepOnPad: true };
    ui.toggleFrameBit(0, 16, pad);
    assert.deepEqual(project.inputs[0], [22, 40], 'keypad click adds fire without wiping ↓←');
    ui.toggleFrameBit(0, 2); // A table-cell edit on the same row.
    assert.deepEqual(project.inputs[0], [20, 40], 'table-cell click toggles ↓ off while keeping ←●');
    ui.switchInputSeat(1);
    ui.toggleFrameBit(1, 1, pad);
    assert.deepEqual(project.inputs[0], [20, 41], 'toggling black AI seat preserves its existing override bits');
    await down('ArrowLeft'); await up('ArrowLeft');
    assert.deepEqual(project.inputs[0], [20, 36], 'keyboard chord on black seat cleanly replaces its override');
    ui.setFrameOverwrite(false);
    ui.switchInputSeat(0);
    await down('ArrowUp'); await up('ArrowUp');
    assert.deepEqual(project.inputs[0], [21, 36], 'ordinary toggle semantics resume');
  } finally { close(); }
});

test('frame overwrite appends only on the pending row and protects a settled map from late keys', async () => {
  const { ui, project, down, up, close } = fixture();
  try {
    ui.setFrameOverwrite(true);
    await down('ArrowUp'); await up('ArrowUp');
    assert.deepEqual(project.inputs, [[1, 0]]);
    assert.equal(project.frame, 1);
    ui.setAutoAdvance(false);
    await down('ArrowLeft'); await up('ArrowLeft');
    assert.equal(project.frame, 1);
    assert.deepEqual(project.inputs, [[1, 0], [4, 0]]);
    await down(' '); await up(' ');
    assert.deepEqual(project.inputs, [[1, 0], [16, 0]], 'second chord in replace mode cleanly replaces instead of toggling');
    ui.toggleFrameBit(0, 4);
    assert.deepEqual(project.inputs, [[1, 0], [20, 0]], 'mouse toggle adds ← without wiping fire');
    project.adapter.roundEnded = () => true;
    project.markers.settlement = project.frame;
    project.markers.end = project.frame;
    await down('ArrowDown'); await up('ArrowDown'); ui.toggleFrameBit(0, 8);
    assert.equal(project.activeMapIndex, 0);
    assert.equal(project.maps.length, 1);
    assert.deepEqual(project.inputs[1], [20, 0]);
  } finally { close(); }
});

test('slash determines whether releasing a chord advances, including on the append row', async () => {
  const { ui, project, down, up, saved, close } = fixture();
  try {
    await down('ArrowUp'); await down('/', {code:'Slash'});
    await down('/', {code:'Slash',repeat:true});
    await up('ArrowUp');
    assert.equal(project.frame, 0);
    assert.deepEqual(project.inputs, [[1, 0]]);
    assert.equal(saved(), 1);
    await down('ArrowUp'); await up('ArrowUp');
    assert.deepEqual(project.inputs, [[0, 0]], 'second gesture turns the recorded action off');
    assert.equal(project.frame, 0);
    ui.toggleFrameBit(0, 16);
    assert.deepEqual(project.inputs, [[16, 0]], 'mouse edits also stay on the frame');
    assert.equal(project.frame, 0);
    await down('.'); assert.equal(project.frame, 1);
    ui.toggleFrameBit(0, 8);
    assert.deepEqual(project.inputs, [[16, 0], [8, 0]]);
    assert.equal(project.frame, 1, 'mouse appends without advancing');
    await down('ArrowUp'); await down('/', {code:'Slash'}); await up('ArrowUp');
    assert.deepEqual(project.inputs, [[16, 0], [9, 0]]);
    assert.equal(project.frame, 2, 're-enabling auto-step advances recorded frames too');
    await down('ArrowRight'); await up('ArrowRight');
    assert.equal(project.frame, 3, 'auto-step advances across both recorded and pending frames');
    await ui.history('undo');
    assert.equal(project.frame, 2);
    await ui.history('undo');
    assert.equal(project.frame, 1); assert.deepEqual(project.inputs[1], [8, 0]);
  } finally { close(); }
});

test('blur cancellation discards an uncommitted chord and late keyups cannot write it back', async () => {
  const { ui, project, down, up, close } = fixture();
  try {
    await down('ArrowUp'); await down('ArrowRight');
    ui.stopRecording(); // Same cancellation path called by the active window blur handler.
    await up('ArrowUp'); await up('ArrowRight');
    assert.deepEqual(ui.frameInput(), [0, 0]);
    assert.equal(project.length, 0); assert.equal(project.canUndo, false);
    await down(' '); await up(' ');
    assert.deepEqual(project.inputs, [[16, 0]], 'a new gesture works after cancellation');
  } finally { close(); }
});

function deferNextSeek(project) {
  const original = project.seekAsync.bind(project);
  const originalStepBack = project.stepBack?.bind(project);
  let release;
  // Force async seek fallback so the test exercises frameQueue choreography during an in-flight seek.
  project.stepBack = () => false;
  project.seekAsync = (...args) => new Promise(resolve => { release = resolve; }).then(() => {
    if (originalStepBack) project.stepBack = originalStepBack;
    return original(...args);
  });
  return () => { assert.ok(release, 'the queued seek has started'); release(); };
}

test('a full staggered chord arriving during asynchronous back-step edits only the requested earlier frame', async () => {
  const { ui, project, down, up, close } = fixture();
  try {
    project.step([0, 0]); project.step([0, 0]); project.step([0, 0]);
    await project.seekAsync(1);
    const releaseSeek = deferNextSeek(project);
    const operations = [down(','), down('ArrowUp'), down('ArrowRight'), up('ArrowUp'), up('ArrowRight')];
    assert.equal(project.frame, 1); assert.deepEqual(project.inputs, [[0, 0], [0, 0], [0, 0]]);
    releaseSeek(); await Promise.all(operations);
    assert.equal(project.frame, 1, 'chord edits frame 0 and auto-steps to frame 1');
    assert.deepEqual(project.inputs, [[9, 0], [0, 0], [0, 0]]);
  } finally { close(); }
});

test('blur during an asynchronous seek invalidates queued keydowns and releases before they can resurrect a chord', async () => {
  const { ui, project, down, up, close } = fixture();
  try {
    project.step([0, 0]); project.step([0, 0]);
    const releaseSeek = deferNextSeek(project);
    const operations = [down(','), down('ArrowUp'), down('ArrowRight')];
    ui.stopRecording();
    operations.push(up('ArrowUp'), up('ArrowRight'));
    releaseSeek(); await Promise.all(operations);
    assert.equal(project.frame, 1); assert.deepEqual(project.inputs, [[0, 0], [0, 0]]);
    assert.equal(ui.frameChord, null); assert.deepEqual(ui.frameInput(), [0, 0]);
    await down(' '); await up(' ');
    assert.deepEqual(project.inputs, [[0, 0], [16, 0]], 'fresh input remains usable at the last recorded frame');
    assert.equal(project.frame, 2, 'auto-step advances after committing the recorded frame');
  } finally { close(); }
});

test('two queued back-steps preserve the chord that was entered after both navigation commands', async () => {
  const { project, down, up, close } = fixture();
  try {
    project.step([0, 0]); project.step([0, 0]); project.step([0, 0]);
    const original = project.seekAsync.bind(project);
    const originalStepBack = project.stepBack.bind(project);
    let releaseSeek;
    project.stepBack = () => false;
    project.seekAsync = (...args) => {
      project.seekAsync = original;
      project.stepBack = originalStepBack;
      return new Promise(resolve => { releaseSeek = resolve; }).then(() => original(...args));
    };
    const operations = [down(','), down(','), down('ArrowUp'), down('ArrowRight'), up('ArrowUp'), up('ArrowRight')];
    assert.equal(project.frame, 3);
    releaseSeek(); await Promise.all(operations);
    assert.equal(project.frame, 2, 'chord edits frame 1 and auto-steps to frame 2');
    assert.deepEqual(project.inputs, [[0, 0], [9, 0], [0, 0]]);
  } finally { close(); }
});
