import assert from 'node:assert/strict';
import test from 'node:test';
import { TasProject } from '../src/tas-project.js';
import { TasUI } from '../src/tas-ui.js';

// Real project and UI, with a deterministic four-frame round adapter.
// Rust/WASM physics is verified separately; this checks their UI contract.
function fixture({ settlement = false, roundLength = 4 } = {}) {
  let world;
  const live = new Set();
  const adapter = {
    reset(config) { world = { frame: 0, seed: config.seed, sum: 0 }; },
    capture() { const snapshot = structuredClone(world); live.add(snapshot); return snapshot; },
    release(snapshot) { assert.ok(live.delete(snapshot)); },
    restore(snapshot) { assert.ok(live.has(snapshot)); world = structuredClone(snapshot); },
    roundEnded() { return settlement && world.frame % roundLength >= 2; },
    roundTail() { return roundLength - world.frame % roundLength; },
    step(input) {
      world.sum += input[0] + input[1];
      world.frame++;
      if (world.frame % roundLength === 0) return 1;
      return settlement && world.frame % roundLength === 2 ? 64 : 0;
    },
  };
  const project = new TasProject(adapter, { seed: 7, controllers: ['manual', 'manual'] }, { engine: 'ui-series', hybrid: 'ui-policy' });
  const nodes = new Map();
  let paused = true;
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    language: 'zh', session: project, active: true, busy: false, recording: false, recordingTransaction: false,
    recordMode: 'append', held: [0, 0], keys: [0, 0], taps: [0, 0], keyBindings: new Map(), unsaved: false,
    hooks: {
      pause(value) { paused = value; }, paused: () => paused, resetClock() {}, changed() {},
      async persistDraft() {},
      async create(config) { await project.newProject(config); return project; },
    },
    $(id) { if (!nodes.has(id)) nodes.set(id, { value: '' }); return nodes.get(id); },
    refresh() {}, status() {}, async review() { return true; },
  });
  ui.$('tas-seed').value = '7';
  ui.$('tas-controller-0').value = ui.$('tas-controller-1').value = 'manual';
  return { ui, project, close() { project.dispose(); assert.equal(live.size, 0); } };
}

test('live round completion, game step, map selection and undo/redo preserve independent tapes', async () => {
  const { ui, project, close } = fixture();
  try {
    await ui.startRecording();
    ui.keys = [1, 0];
    for (let i = 0; i < 4; i++) ui.tick();
    assert.equal(ui.recording, false, 'a map transition disarms recording');
    assert.equal(project.maps.length, 2);
    assert.equal(project.activeMapIndex, 1);
    const first = structuredClone(project.maps[0].inputs);
    ui.keys = [5, 0];
    ui.stepFrame(1,'game'); ui.stepFrame(1,'game');
    assert.deepEqual(project.maps[1].inputs, [[5, 0], [5, 0]]);
    await ui.history('undo');
    assert.deepEqual(project.maps[1].inputs, [[5,0]]);
    assert.deepEqual(project.maps[0].inputs, first);
    await ui.history('redo');
    assert.deepEqual(project.maps[1].inputs, [[5, 0], [5, 0]]);
    await ui.selectMap(0); await ui.seek(1); ui.advance();
    assert.deepEqual(project.maps[0].inputs, first);
    assert.deepEqual(project.maps[1].inputs, [[5, 0], [5, 0]]);
  } finally { close(); }
});

test('editing the recorded tail stays on it, and editing the pending row advances once', async () => {
  const {ui, project, close} = fixture();
  try {
    project.step([1,0]); project.step([0,0]);
    await project.seekAsync(1);
    ui.toggleFrameBit(0,1);
    assert.equal(project.frame,1);
    assert.equal(project.length,2);
    assert.deepEqual(project.inputs,[[1,0],[1,0]]);
    assert.deepEqual(ui.frameInput(),[1,0]);
    await ui.history('undo');
    assert.equal(project.frame,1);
    assert.deepEqual(project.inputs,[[1,0],[0,0]]);
    ui.toggleFrameBit(0,16);
    assert.equal(project.frame,1);
    ui.stepFrame(1);
    assert.equal(project.frame,2);
    assert.deepEqual(project.inputs,[[1,0],[16,0]]);
    ui.toggleFrameBit(0,1);
    assert.equal(project.frame,3);
    assert.deepEqual(project.inputs,[[1,0],[16,0],[1,0]]);
    assert.deepEqual(ui.frameInput(),[0,0]);
  } finally {close();}
});

test('12-12 mouse 9-way clicks respect auto-step + Shift hold, fire toggles cleanly, and Next never leaks or erases phantom keys', async () => {
  const { ui, project, close } = fixture({ roundLength: 8 });
  try {
    const nodes = new Map();
    ui.$ = id => {
      if (!nodes.has(id)) nodes.set(id, new EventTarget());
      return nodes.get(id);
    };
    const moveUp = Object.assign(new EventTarget(), { dataset: { moveCombo: '1' } }); // moveIndex 1 => mask 2 (↓)
    const moveRight = Object.assign(new EventTarget(), { dataset: { moveCombo: '2' } }); // moveIndex 2 => mask 4 (←)
    const fireOn = Object.assign(new EventTarget(), { dataset: { fireChoice: '1' } });
    const fireOff = Object.assign(new EventTarget(), { dataset: { fireChoice: '0' } });
    const timeline = Object.assign(new EventTarget(), { focus() {} });
    ui.panelRoot = {
      querySelector: () => timeline,
      querySelectorAll: selector => {
        if (selector === '[data-move-combo]') return [moveUp, moveRight];
        if (selector === '[data-fire-choice]') return [fireOn, fireOff];
        return [];
      },
    };
    ui.toolsRoot = { querySelectorAll: () => [] };
    ui.bind();
    const click = (button, shiftKey = false) => {
      const ev = new Event('click');
      ev.shiftKey = shiftKey;
      button.dispatchEvent(ev);
    };

    // 1) Auto-step ON: Fire stays in place so user can combine Fire + Move, then 9-way Move writes combined mask and auto-steps to clean empty Frame 1!
    ui.autoAdvance = true;
    click(fireOn);
    assert.equal(project.frame, 0, 'clicking Fire stays on frame 0 so direction can be added');
    assert.deepEqual(project.inputs[0], [16, 0]);
    click(moveUp);
    const upMask = project.inputs[0][0] & 15;
    assert.ok(upMask > 0, '9-way Move wrote a non-zero movement mask');
    assert.equal(project.frame, 1, 'clicking 9-way Move auto-steps to frame 1 when auto-step is ON');
    assert.deepEqual(project.inputs[0], [16 | upMask, 0], 'combined Fire + Move cleanly on frame 0');
    assert.deepEqual(ui.frameInput(), [0, 0], 'frame 1 starts completely clean with no phantom key leak from frame 0');

    // 2) Shift-click on 9-way Move edits in place without advancing; clicking Next advances cleanly to empty Frame 2 without phantom carry-over.
    click(moveRight, true);
    const rightMask = project.inputs[1][0] & 15;
    assert.ok(rightMask > 0);
    assert.equal(project.frame, 1, 'Shift+click on 9-way Move edits in place');
    assert.deepEqual(project.inputs[1], [rightMask, 0]);
    click(ui.$('tas-next'));
    assert.equal(project.frame, 2);
    assert.deepEqual(project.inputs[1], [rightMask, 0], 'Next preserves frame 1');
    assert.deepEqual(ui.frameInput(), [0, 0], 'frame 2 never shows phantom keys from frame 1');

    // 3) Clicking Next again on empty pending frame 2 writes idle [0, 0] (what you see is what you get).
    click(ui.$('tas-next'));
    assert.equal(project.frame, 3);
    assert.deepEqual(project.inputs[2], [0, 0]);

    // 4) Auto-step OFF: 9-way Move edits in place cleanly without leaking to future frames.
    ui.autoAdvance = false;
    click(moveUp);
    assert.equal(project.frame, 3);
    assert.deepEqual(project.inputs[3], [upMask, 0]);
    click(ui.$('tas-next'));
    assert.equal(project.frame, 4);
    assert.deepEqual(ui.frameInput(), [0, 0]);

    // 5) Seeking back and editing an earlier frame preserves later inputs.
    await ui.seek(0);
    click(fireOff);
    assert.equal(project.frame, 0);
    assert.deepEqual(project.inputs, [[upMask, 0], [rightMask, 0], [0, 0], [upMask, 0]], 'editing an earlier frame preserves later inputs');
    click(ui.$('tas-next'));
    assert.deepEqual(ui.frameInput(), [rightMask, 0], 'existing rows show their recorded inputs');
    await ui.seek(project.length);
    assert.deepEqual(ui.frameInput(), [0, 0], 'seeking never resurrects old mouse selections');
  } finally { close(); }
});

test('12-12 frame-0 delete, ghost clear/restore, and TasProject.deleteMap stay consistent and undoable', async () => {
  const { ui, project, close } = fixture({ roundLength: 4 });
  try {
    // Advance past map 0 (4 frames -> map 1) and map 1 (4 frames -> map 2)
    for (let i = 0; i < 8; i++) project.step([1, 0]);
    assert.equal(project.maps.length, 3);
    assert.equal(project.activeMapIndex, 2);
    assert.equal(project._core.pinnedMapStart, 8, 'entering map 2 pins its start checkpoint');

    // Delete empty trailing map 2 -> export drops map 2 cleanly
    await project.deleteMap(2);
    assert.equal(project.maps.length, 2);
    assert.equal(project.activeMapIndex, 1);
    assert.equal(project.exportProject().maps.length, 2);

    // Undo restores map 2
    await project.undo();
    assert.equal(project.maps.length, 3);
    assert.equal(project.activeMapIndex, 2);

    // Truncate map 1 and following maps -> only map 0 remains
    await project.deleteMap(1, { truncateFollowing: true });
    assert.equal(project.maps.length, 1);
    assert.equal(project.activeMapIndex, 0);
    assert.equal(project.exportProject().maps.length, 1);

    // Frame-0 delete + cancel-safe delete-slot state transitions
    await project.seekAsync(0);
    let animCancelled = 0;
    const finishers = [];
    const slot = {
      offsetWidth: 48,
      dataset: {},
      children: [],
      animate() {
        let resolve;
        const finished = new Promise(r => { resolve = r; });
        finishers.push(resolve);
        return {
          cancel() { animCancelled++; resolve(); },
          finished,
        };
      },
    };
    const trimBtn = { hidden: false, disabled: false, dataset: {} };
    const ghostRestore = { disabled: false, textContent: '' };
    const ghostClear = { disabled: false };
    const ghostControls = { hidden: true };
    const quickBtn = { disabled: false, dataset: {}, textContent: '' };
    slot.children = [trimBtn, ghostControls];
    const origGet = ui.$.bind(ui);
    ui.$ = id => ({
      'tas-quick-advance': quickBtn,
      'tas-delete-slot': slot,
      'tas-trim-after': trimBtn,
      'tas-ghost-controls': ghostControls,
      'tas-ghost-restore': ghostRestore,
      'tas-ghost-clear': ghostClear,
    })[id] ?? origGet(id);
    ui.active = true;

    ui.refreshQuickAdvance(false);
    assert.equal(trimBtn.hidden, false);
    assert.equal(trimBtn.disabled, false);

    // Delete at frame 0 -> swaps to ghost bar
    assert.equal(ui.truncateFromCurrentFrame(), 4);
    assert.equal(project.frame, 0);
    assert.equal(project.length, 0);
    assert.equal(project.ghostCount, 4);
    ui.refreshQuickAdvance(false);
    assert.equal(trimBtn.hidden, true);
    assert.equal(ghostControls.hidden, false);

    // Clear ghosts -> starts collapse animation; immediately re-recording + seeking to 0 cancels collapse cleanly!
    assert.equal(ui.clearGhostFrames(), true);
    slot.offsetWidth = 108;
    ui.refreshQuickAdvance(false); // starts collapsingToNone animation
    project.step([1, 0]);
    await project.seekAsync(0);
    slot.offsetWidth = 48;
    ui.refreshQuickAdvance(false);
    assert.ok(animCancelled >= 1, 'in-flight collapse animation is cancelled cleanly when Delete reappears');
    assert.equal(trimBtn.hidden, false, 'Delete button is visible again at frame 0');
    assert.equal(trimBtn.disabled, false, 'Delete button is enabled again at frame 0');
    finishers.forEach(fn => fn());
    await Promise.resolve();
    assert.equal(slot.dataset.selfAnimating, undefined, 'slot selfAnimating clears cleanly after transition');
    assert.equal(ui.truncateFromCurrentFrame(), 1, 'Delete button still truncates from frame 0 cleanly');
  } finally { close(); }
});

test('a live capture keeps recording across a round boundary instead of stopping there', async () => {
  const {ui, project, close} = fixture({settlement:true});
  try {
    const j = { key:'j', code:'KeyJ', target:null, preventDefault() {}, stopImmediatePropagation() {} };
    await ui.onKey(j);
    assert.equal(ui.recording, true, 'J starts the take');
    ui.tick(); ui.tick();
    // The round settles here; the take must open the next round and keep going
    // rather than ending on its own.
    await ui._liveAdvance;
    assert.equal(ui.recording, true, 'a round boundary does not end the take');
    assert.equal(project.activeMapIndex, 1, 'and the next round is opened');
    const takenInFirstRound = project.maps[0].inputs.length;
    assert.ok(takenInFirstRound >= 2, 'the frames taken before the boundary are kept');

    // Continuing the take lands in the new round.
    ui.keys = [16, 0]; ui.tick();
    await ui._liveAdvance;
    assert.equal(project.maps[1].inputs.at(-1)?.[0], 16, 'live input now lands in the new round');
    ui.stopRecording();
    assert.equal(ui.recording, false, 'stopping is explicit, never automatic');
    assert.equal(project.maps[0].inputs.length, takenInFirstRound, 'the earlier round is untouched');
  } finally {close();}
});

test('J at a settled round hands the take to the next round before recording again', async () => {
  const {ui, project, close} = fixture({settlement:true});
  try {
    const j = { key:'j', code:'KeyJ', target:null, preventDefault() {}, stopImmediatePropagation() {} };
    await ui.onKey(j); ui.tick(); ui.tick();
    await ui._liveAdvance;
    assert.equal(project.activeMapIndex, 1, 'the settled round handed over');
    ui.stopRecording();
    const before = project.exportProject();
    await ui.onKey(j); assert.equal(ui.recording, true);
    ui.keys=[16,0]; ui.tick(); ui.stopRecording();
    assert.deepEqual(project.inputs.at(-1), [16, 0], 'the new take lands in the current round');
    await ui.history('undo');
    assert.deepEqual(project.exportProject(), before, 'and undo restores it exactly');
  } finally {close();}
});

test('new project delegates to independent creation and import still supports undo', async () => {
  const { ui, project, close } = fixture();
  try {
    ui.keys = [16, 0]; ui.stepFrame(1,'game');
    const original = project.exportProject();
    const newDialog = ui.$('tas-new-dialog');
    Object.assign(newDialog, {
      querySelectorAll: () => [], showModal() { this.open = true; }, close() { this.open = false; },
    });
    ui.$('tas-library').close = () => {};
    ui.$('tas-new-name').placeholder = 'New project';
    let saved;
    ui.hooks.createNamedProject = async (config, name) => {
      saved = project.exportProject();
      assert.equal(name, 'Independent');
      await project.newProject(config, { clearSlots: true });
      project.resetHistory();
      return project;
    };
    await ui.create();
    ui.$('tas-new-name').value = 'Independent';
    assert.deepEqual(project.exportProject(), original);
    await ui.createNamedProject();
    assert.equal(project.length, 0);
    assert.deepEqual(project.config.mapSeeds, []);
    assert.equal(project.exportProject().version, 3);
    assert.ok(Number.isInteger(project.config.seed));
    assert.equal(project.canUndo, false);
    await project.importProjectAsync(saved);
    assert.equal(project.config.seed, 7); assert.deepEqual(project.inputs, [[16, 0]]);
    const replacement = { ...original, config: { ...original.config, seed: 99 } };
    await ui.importFile({ name: 'replacement.json', size: 100, text: async () => JSON.stringify(replacement) });
    assert.equal(project.config.seed, 99);
    await ui.history('undo');
    assert.equal(project.config.seed, 7); assert.deepEqual(project.inputs, [[16, 0]]);
  } finally { close(); }
});

test('a live adapter failure cancels the real project transaction and freezes UI until rollback settles', async () => {
  const { ui, project, close } = fixture();
  const originalError = console.error;
  console.error = () => {};
  try {
    await ui.startRecording();
    const before = project.exportProject();
    ui.keys = [1, 0]; ui.tick();
    const originalStep = project.adapter.step;
    project.adapter.step = input => { originalStep(input); throw new Error('partial adapter step'); };
    const originalCancel = project.cancelTransaction.bind(project);
    let releaseRollback;
    project.cancelTransaction = async () => {
      await new Promise(resolve => { releaseRollback = resolve; });
      await originalCancel();
    };
    ui.tick();
    assert.equal(ui.busy, true);
    assert.equal(ui.recording, false);
    assert.equal(ui.recordingTransaction, false);
    ui.stopRecording(); // External pause/blur cannot commit the failed transaction.
    releaseRollback(); await ui.recordingRollback;
    assert.equal(ui.busy, false);
    assert.deepEqual(project.exportProject(), before);
    assert.equal(project.canUndo, false, 'failed recording must not create a committed history entry');
  } finally { console.error = originalError; close(); }
});

test('deleting the entire tape keeps every removed action as ghost data for the rows', async () => {
  const { ui, project, close } = fixture({ roundLength: 20 });
  try {
    const masks = [1, 9, 25, 4, 16, 8, 2];
    for (const mask of masks) project.step([mask, 0]);
    assert.equal(project.length, 7);
    await project.seekAsync(0);
    assert.equal(ui.truncateFromCurrentFrame(), 7);
    assert.equal(project.length, 0, 'the tape is empty');
    assert.equal(project.playableLength, 0, 'and nothing is playable any more');
    assert.equal(project.ghostCount, 7);

    // Every deleted frame must still be readable — this is what the ghost rows
    // paint. Losing it made the timeline look like the old actions were gone.
    for (let frame = 0; frame < masks.length; frame++) {
      assert.deepEqual(project.ghostInputAt(frame), [masks[frame], 0], `frame ${frame} keeps its old action`);
    }
    assert.equal(project.ghostInputAt(masks.length), null, 'nothing past the ghost trail');

    // The rows are ghosts because the live tape is shorter than the display,
    // so the row state has to agree with the data.
    assert.equal(ui.timelineDisplayLength(project), 6, 'all seven frames stay visible');
    assert.equal(ui.hasCurrentSeatGhost(0), true, 'frame 0 can still adopt its old action');

    // Restoring puts the actions back verbatim.
    assert.equal(ui.restoreGhostFrames(), 7);
    assert.deepEqual(project.inputs.map(v => v[0]), masks);
  } finally { close(); }
});

test('12-06 Plan 2: truncateFrom preserves greyed ghost trail, Shift+Enter adopts old actions, restore/clear & undo/redo stay exact', async () => {
  const { ui, project, close } = fixture({ roundLength: 20 });
  try {
    // Author 5 distinct frames: 0..4
    for (const m of [1, 9, 25, 4, 16]) project.step([m, 0]);
    assert.equal(project.length, 5);
    assert.equal(project.frame, 5);

    // Seek to frame 2 and truncate frames 2..4 into greyed ghost trail
    await project.seekAsync(2);
    const removed = ui.truncateFromCurrentFrame();
    assert.equal(removed, 3);
    assert.equal(project.length, 2);
    assert.equal(project.frame, 2);
    assert.equal(project.ghostEnd, 5);
    assert.equal(project.ghostCount, 3);
    assert.deepEqual(project.ghostInputAt(2), [25, 0]);
    assert.deepEqual(project.ghostInputAt(3), [4, 0]);
    assert.deepEqual(project.ghostInputAt(4), [16, 0]);
    assert.equal(ui.timelineDisplayLength(project), 4, 'virtual display keeps all 5 rows (0..4) without scroll jump');

    // Write a new move on frame 2 (replaces 25 -> 8), ghost tail 3..4 stays visible!
    project.step([8, 0]);
    assert.equal(project.length, 3);
    assert.equal(project.frame, 3);
    assert.equal(project.ghostCount, 2);
    assert.deepEqual(project.ghostInputAt(3), [4, 0]);

    // Shift+Enter adopts greyed previous action on frame 3 ([4, 0]) and auto-steps to frame 4!
    assert.equal(ui.applySeatGhost(0, 3, { fromShortcut: true }), true);
    assert.deepEqual(project.inputs[3], [4, 0]);
    assert.equal(project.frame, 4);
    assert.equal(project.ghostCount, 1);

    // Restore remaining ghost frame 4 back into live tape
    assert.equal(ui.restoreGhostFrames(), 1);
    assert.equal(project.length, 5);
    assert.deepEqual(project.inputs[4], [16, 0]);
    assert.equal(project.ghostCount, 0, 'ghost trail clears once fully restored');

    // Undo restore -> frame 4 is ghost again; undo adopt -> frame 3; undo step -> frame 2; undo truncate -> original 5 frames restored!
    await project.undo();
    assert.equal(project.length, 4);
    assert.equal(project.ghostCount, 1);
    await project.undo();
    await project.undo();
    await project.undo();
    assert.equal(project.length, 5);
    assert.deepEqual(project.inputs.map(v => v[0]), [1, 9, 25, 4, 16]);
    assert.equal(project.ghostCount, 0);

    // Redo truncate restores ghost trail cleanly, and clearGhosts hides it without altering recorded prefix
    await project.redo();
    assert.equal(project.length, 2);
    assert.equal(project.ghostCount, 3);
    assert.equal(ui.clearGhostFrames(), true);
    assert.equal(project.ghostCount, 0);
    assert.equal(project.length, 2);
  } finally { close(); }
});
