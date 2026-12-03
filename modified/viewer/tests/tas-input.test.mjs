import assert from 'node:assert/strict';
import test from 'node:test';
import { TasUI } from '../src/tas-ui.js';

// Session protocol fixture only; real physics/transactions have separate tests.
class Element {
  constructor(tag = 'button') { this.tag = tag; this.value = ''; this.listeners = new Map(); this.isContentEditable = false; }
  matches(selector) { return selector.split(',').some(part => part.trim() === this.tag); }
  closest() { return null; }
  querySelectorAll() { return []; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  addEventListener(type, fn) { this.listeners.set(type, fn); }
}
function key(value, extra = {}) {
  const target = new Element('div');
  target.closest = selector => selector === '[data-tas-zone]' ? { dataset: { tasZone: extra.zone ?? 'timeline' } } : null;
  return { key: value, code: value, target, preventDefault() { this.prevented = true; },
    stopImmediatePropagation() {}, ...extra };
}
function editor(inputs = [[1, 0], [4, 0]]) {
  let paused = true, before = null;
  const events = [], undo = [], redo = [];
  const session = {
    config: { seed: 7, controllers: ['manual', 'manual'] }, activeMapIndex: 0,
    maps: [{ id: 'map0', inputs: structuredClone(inputs), frame: 0 }, { id: 'map1', inputs: [], frame: 0 }],
    get inputs() { return this.maps[this.activeMapIndex].inputs; },
    get frame() { return this.maps[this.activeMapIndex].frame; },
    set frame(n) { this.maps[this.activeMapIndex].frame = n; },
    get length() { return this.inputs.length; },
    get playableLength() { return this.length; },
    get canUndo() { return undo.length > 0; }, get canRedo() { return redo.length > 0; },
    currentInput() { return this.inputs[this.frame]?.slice() ?? [0, 0]; },
    step(input) { events.push('write'); this.inputs[this.frame++] = input.slice(); },
    replayStep() { events.push('replay'); if (this.frame >= this.length) return false; this.frame++; return true; },
    async seekAsync(n) { this.frame = n; },
    async selectMap(n) { this.activeMapIndex = n; },
    edit(n, input) { events.push('edit'); this.inputs[n] = input.slice(); },
    exportProject() { return structuredClone({ config: this.config, maps: this.maps, activeMapIndex: this.activeMapIndex }); },
    beginTransaction(label) { assert.equal(before, null); events.push('begin'); before = this.exportProject(); },
    endTransaction() { events.push('end'); if (before) { undo.push(before); redo.length = 0; before = null; } },
    async cancelTransaction() { events.push('cancel'); Object.assign(this, before); before = null; },
    async undo() { redo.push(this.exportProject()); Object.assign(this, undo.pop()); },
    async redo() { undo.push(this.exportProject()); Object.assign(this, redo.pop()); },
    async reconfigure(config) { this.config = structuredClone(config); },
    async importProjectAsync(project) { Object.assign(this, structuredClone(project)); },
  };
  const nodes = new Map();
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    language: 'zh', session, active: true, busy: false, recording: false, recordingTransaction: false,
    toolsRoot: { querySelectorAll: () => [] },
    panelRoot: { querySelectorAll: () => [], querySelector: () => new Element('div') },
    recordMode: 'append', editSeat: 0, keys: [0, 0], taps: [0, 0], keyBindings: new Map(),
    timelineFollow: true, unsaved: false, dirty: false, dialogOpen: false,
    hooks: {
      pause(value) { paused = value; }, paused: () => paused, resetClock() {},
      async persistDraft() { events.push('backup'); return { id: 'archived' }; },
      changed() { events.push('autosave'); },
      async create(config) { events.push('create'); session.config = config; session.maps = [{ id: 'new', inputs: [], frame: 0 }]; session.activeMapIndex = 0; return session; },
    },
    $(id) { if (!nodes.has(id)) nodes.set(id, new Element()); return nodes.get(id); },
    focusEditor(zone) { events.push('focus:' + zone); }, refresh() {}, status() {}, async review() { events.push('review'); return true; },
    async run(action) { return await action(); },
  });
  ui.$('tas-seed').value = '7';
  ui.$('tas-controller-0').value = ui.$('tas-controller-1').value = 'manual';
  return { ui, session, events, paused: () => paused };
}

test('11-18 staggered tail chord commits once only after every action key is released', async () => {
  const {ui,session,events} = editor([]); session.maps.length = 1;
  await ui.onKey(key('ArrowUp'));
  assert.equal(session.frame,0,'first key must not advance');
  assert.deepEqual(session.inputs,[],'held chord is a preview until release');
  assert.deepEqual(ui.frameInput(),[1,0]);
  await ui.onKey(key('ArrowRight'));
  await ui.onKey(key(' '));
  assert.deepEqual(ui.frameInput(),[25,0]);
  await ui.onKeyUp(key('ArrowUp'));
  await ui.onKeyUp(key(' '));
  assert.equal(session.frame,0,'a remaining held key prevents advancement');
  await ui.onKeyUp(key('ArrowRight'));
  assert.equal(session.frame,1);
  assert.deepEqual(session.inputs,[[25,0]]);
  assert.deepEqual(ui.frameInput(),[0,0]);
  assert.equal(events.filter(event=>event === 'write').length,1);
});

test('11-18 repeat and equivalent keys cannot toggle a chord twice or release it early', async () => {
  const {ui,session} = editor([]);
  await ui.onKey(key('ArrowUp'));
  await ui.onKey(key('ArrowUp',{repeat:true}));
  await ui.onKey(key('w'));
  await ui.onKeyUp(key('ArrowUp'));
  assert.equal(session.frame,0);
  assert.deepEqual(ui.frameInput(),[1,0]);
  await ui.onKeyUp(key('w'));
  assert.deepEqual(session.inputs,[[1,0]]);
  await ui.onKeyUp(key('w'));
  assert.equal(session.frame,1,'duplicate keyup does not create another frame');
});

test('11-18 queued chord releases follow an asynchronous seek without premature writes', async () => {
  const {ui,session} = editor([[0,0],[0,0],[0,0]]); session.frame = 1;
  let finishSeek;
  session.seekAsync = frame => new Promise(resolve=>{ finishSeek=()=>{session.frame=frame;resolve();}; });
  const back=ui.onKey(key(','));
  const up=ui.onKey(key('ArrowUp'));
  const fire=ui.onKey(key(' '));
  const releaseUp=ui.onKeyUp(key('ArrowUp'));
  const releaseFire=ui.onKeyUp(key(' '));
  finishSeek();
  await Promise.all([back,up,fire,releaseUp,releaseFire]);
  assert.deepEqual(session.inputs,[[17,0],[0,0],[0,0]]);
  assert.equal(session.frame,0,'older frame is edited without advancing');
});

test('11-18 focus loss cancels a held preview without writing or advancing', async () => {
  const {ui,session} = editor([]);
  await ui.onKey(key('ArrowUp')); await ui.onKey(key('ArrowRight'));
  ui.stopRecording(); // Same cleanup as window blur, seek and mode exit.
  await ui.onKeyUp(key('ArrowUp')); await ui.onKeyUp(key('ArrowRight'));
  assert.equal(session.frame,0); assert.deepEqual(session.inputs,[]);
  assert.deepEqual(ui.frameInput(),[0,0]);
});

test('timeline directions and space toggle the selected frame, and shifted and unshifted punctuation step without rewriting', async () => {
  const { ui, session, events } = editor();
  session.maps.length = 1;
  const a = ui.onKey(key('ArrowLeft')), b = ui.onKey(key(' ')); // A chord without waiting for disk.
  await Promise.all([a,b]);
  await ui.onKeyUp(key('ArrowLeft')); await ui.onKeyUp(key(' '));
  assert.deepEqual(session.inputs, [[21, 0], [4, 0]]);
  assert.ok(!events.includes('backup'));
  await ui.onKey(key('>', {code:'Period', shiftKey:true})); await ui.onKey(key('.'));
  assert.deepEqual(session.inputs, [[21,0],[4,0]]);
  await ui.onKey(key('>'));
  assert.deepEqual(session.inputs, [[21,0],[4,0],[0,0]]);
  assert.equal(session.frame, 3);
  await ui.onKey(key('<', {code:'Comma',shiftKey:true})); await ui.onKey(key(','));
  assert.equal(session.frame, 1);
  await ui.onKey(key('x')); await ui.onKey(key('ArrowDown')); await ui.onKeyUp(key('ArrowDown'));
  assert.deepEqual(session.inputs[1], [4,2]);
});

test('global space only plays; global > at the tail never appends', async () => {
  const {ui,session,paused,events} = editor();
  const rangeTarget = new Element('input');
  rangeTarget.id = 'tas-global-range';
  rangeTarget.closest = sel => sel === '[data-tas-zone]' ? {dataset:{tasZone:'global'}} : null;
  await ui.onKey(key(' ',{target:rangeTarget})); assert.equal(paused(), false);
  ui.tick(); ui.tick(); ui.tick(); assert.equal(paused(), true);
  await ui.onKey(key('>',{target:rangeTarget}));
  assert.deepEqual(session.inputs,[[1,0],[4,0]]);
  assert.equal(events.includes('write'),false);
  assert.equal(ui.playScope,'global');
});

test('stepping empty-handed writes the blank pad state, even after a keyboard chord', async () => {
  const {ui,session} = editor([[1,0]]); session.maps.length=1;
  await ui.onKey(key('>')); assert.equal(session.frame,1); assert.equal(session.length,1);
  assert.deepEqual(ui.frameInput(),[0,0]);
  await ui.onKey(key('>')); assert.deepEqual(session.inputs,[[1,0],[0,0]]);
  assert.equal(session.frame,2);
  await ui.onKey(key(' ')); await ui.onKeyUp(key(' ')); assert.deepEqual(session.inputs,[[1,0],[0,0],[16,0]]);
  assert.equal(session.frame,3);
  assert.deepEqual(ui.frameInput(),[0,0]);
  await ui.onKey(key('.'));
  assert.deepEqual(session.inputs.at(-1),[0,0]);
  session.maps.push({id:'next',inputs:[],frame:0}); session.activeMapIndex=1;
  assert.deepEqual(ui.frameInput(),[0,0]);
});

test('rapid edits following an asynchronous back-step apply to the requested frame in order', async () => {
  const {ui,session} = editor([[0,0],[0,0]]); session.frame=1;
  let finishSeek;
  session.seekAsync = frame => new Promise(resolve => {finishSeek=()=>{session.frame=frame;resolve();};});
  const back=ui.onKey(key(','));
  const up=ui.onKey(key('ArrowUp'));
  const fire=ui.onKey(key(' '));
  assert.deepEqual(session.inputs,[[0,0],[0,0]]);
  finishSeek(); await Promise.all([back,up,fire]);
  await ui.onKeyUp(key('ArrowUp')); await ui.onKeyUp(key(' '));
  assert.deepEqual(session.inputs,[[17,0],[0,0]]);
});

test('paused game steps read held keys only and preserve the other seat on recorded frames', async () => {
  const {ui,session} = editor([[0,5],[0,0]]);
  ui.onKey(key('ArrowUp',{zone:'game'})); ui.onKey(key(' ',{zone:'game'})); ui.onKeyUp(key(' '));
  await ui.onKey(key('>',{zone:'game'})); await ui.onKey(key('.', {zone:'game'}));
  ui.onKeyUp(key('ArrowUp')); await ui.onKey(key('.', {zone:'game'}));
  assert.deepEqual(session.inputs, [[1,5],[1,0],[0,0]]);
});

test('J records the current map at its tail, space fires and a second J stops without changing other maps', async () => {
  const {ui,session,events,paused} = editor();
  await ui.onKey(key('j')); assert.equal(session.activeMapIndex,0); assert.equal(session.frame,2);
  assert.equal(ui.recording,true); assert.equal(paused(),false);
  ui.onKey(key(' ',{zone:'game'})); ui.tick(); ui.onKeyUp(key(' ')); ui.tick();
  assert.equal(ui.recording,true); await ui.onKey(key('j',{zone:'game'}));
  assert.equal(ui.recording,false); assert.equal(paused(),true);
  assert.deepEqual(session.inputs,[[1,0],[4,0],[16,0],[0,0]]);
  assert.deepEqual(session.maps[1].inputs,[]);
  assert.equal(events.filter(x=>x==='begin').length,1); assert.equal(events.filter(x=>x==='end').length,1);
  await ui.history('undo'); assert.deepEqual(session.inputs,[[1,0],[4,0]]);
});

test('live overwrite only changes the selected manual seat', async () => {
  const {ui,session} = editor([[1,18],[4,11]]);
  ui.recordMode='overwrite'; await ui.startRecording();
  ui.onKey(key('ArrowDown',{zone:'game'})); ui.tick();
  ui.stopRecording(); assert.deepEqual(session.inputs,[[2,18],[4,11]]);
});

test('both AI seats can be edited and changing the selected color cancels a held chord', async () => {
  const { ui, session } = editor([[1, 4], [0, 0]]);
  session.config.controllers = ['laika', 'hybrid'];
  assert.equal(ui.actionMask(session.inputs[0][0], 0), 0, 'dormant player input must not light the pad');
  ui.toggleFrameBit(0, 8);
  assert.deepEqual(session.inputs[0], [40, 4]);
  await ui.onKey(key('ArrowUp'));
  await ui.onKey(key('x'));
  await ui.onKeyUp(key('ArrowUp'));
  assert.deepEqual(session.inputs[0], [40, 4], 'held red input must not leak across seats');
  assert.equal(ui.inputSeat(), 1);
  await ui.onKey(key('ArrowDown'));
  await ui.onKeyUp(key('ArrowDown'));
  assert.deepEqual(session.inputs[0], [40, 34], 'the previous player mask is not included in the black override');
  ui.toggleAiOverride();
  assert.deepEqual(session.inputs[0], [40, 2], 'the black side returns to its AI');
  assert.equal(ui.actionMask(session.inputs[0][1], 1), 0);
  ui.toggleAiOverride();
  assert.deepEqual(session.inputs[0], [40, 32], 'forcing an idle input is an explicit action');
});

test('recording two AI lets both play until physical input takes over the selected color', async () => {
  const { ui, session } = editor([]);
  session.config.controllers = ['laika', 'hybrid'];
  ui.editSeat = 1;
  await ui.startRecording();
  ui.tick();
  await ui.onKey(key(' ', { zone: 'game' }));
  ui.tick();
  await ui.onKeyUp(key(' ', { zone: 'game' }));
  ui.tick();
  assert.deepEqual(session.inputs, [[0, 0], [0, 48], [0, 0]]);
});

test('J/blur while initial archive is pending cancels the request, including keyup while waiting', async () => {
  const {ui,events} = editor();
  let release; ui.hooks.persistDraft = () => new Promise(resolve=>{release=resolve;});
  ui.onKey(key('ArrowUp',{zone:'game'}));
  const pending = ui.onKey(key('j',{zone:'game'}));
  ui.onKeyUp(key('ArrowUp',{zone:'game'})); assert.deepEqual(ui.keys,[0,0]);
  await ui.onKey(key('j',{zone:'game'})); release(); await pending;
  assert.equal(ui.recording,false); assert.equal(events.includes('begin'),false);
});

test('game input held before J is captured from the first recorded frame and released only by its keyup', async () => {
  const {ui,session} = editor([]);
  ui.onKey(key('w',{zone:'game'}));
  await ui.onKey(key('j',{zone:'game'})); ui.tick(); ui.tick();
  ui.onKeyUp(key('w',{zone:'game'})); ui.tick(); ui.stopRecording();
  assert.deepEqual(session.inputs,[[1,0],[1,0],[0,0]]);
});

test('recording stops on RoundEnd flags immediately, before NewRound could move to the next map',async () => {
  const {ui,session,paused}=editor([]);
  const step = session.step.bind(session); session.step = input => {step(input); return 64;};
  await ui.startRecording(); ui.tick();
  assert.equal(paused(),true); assert.equal(ui.recording,false);
  assert.equal(session.activeMapIndex,0); assert.equal(session.frame,1);
});

test('G plays from selected frame and stops on settlement, leaving later inputs untouched',async () => {
  const {ui,session,paused}=editor();
  session.replayStep = ({roundOnly}) => {assert.equal(roundOnly,true); session.frame++; session.roundEnded=true; return true;};
  await ui.onKey(key('g')); ui.tick();
  assert.equal(paused(),true); assert.equal(session.activeMapIndex,0); assert.equal(session.frame,1);
  assert.deepEqual(session.inputs,[[1,0],[4,0]]);
});

test('selecting overwrite starts after archiving and the first recorded frame does the write', async () => {
  const { ui, session, events } = editor();
  ui.recordMode = 'overwrite';
  ui.review = async () => { events.push('review'); return false; };
  const before = session.exportProject();
  await ui.startRecording();
  assert.deepEqual(session.exportProject(), before);
  assert.equal(ui.recording, true);
  ui.keys = [8, 0]; ui.tick(); ui.stopRecording();
  assert.deepEqual(events.filter(event => ['backup', 'begin', 'write', 'end'].includes(event)),
    ['backup', 'begin', 'write', 'end']);
  assert.deepEqual(session.inputs, [[8, 0], [4, 0]]);
  await ui.history('undo');
  assert.deepEqual(session.exportProject(), before);
  assert.ok(!events.includes('review'));
});

test('recording controls select separate frame and live policies without starting a recording', async () => {
  const { ui, session, events } = editor();
  function buttons(field, values) {
    return values.map(value => Object.assign(new Element(), { dataset: { [field]: value } }));
  }
  const modes = buttons('captureMode', ['frame', 'live']);
  const frameWrites = buttons('frameWrite', ['toggle', 'overwrite']);
  const liveWrites = buttons('liveWrite', ['append', 'overwrite']);
  const groups = { '[data-capture-mode]': modes, '[data-frame-write]': frameWrites, '[data-live-write]': liveWrites };
  ui.panelRoot.querySelectorAll = selector => groups[selector] ?? [];
  ui.bind();
  const click = button => button.listeners.get('click')();
  await click(frameWrites[1]);
  await click(modes[1]); await click(liveWrites[1]);
  await click(modes[0]);
  assert.equal(ui.captureMode, 'frame');
  assert.equal(ui.frameOverwrite, true);
  assert.equal(ui.recordMode, 'overwrite');
  assert.equal(ui.recording, false);
  assert.ok(!events.includes('begin'));
  await ui.onKey(key('ArrowRight')); await ui.onKeyUp(key('ArrowRight'));
  assert.deepEqual(session.inputs[0], [8, 0]);
  assert.equal(session.frame, 1);
  await click(frameWrites[0]);
  await ui.onKey(key('ArrowUp')); await ui.onKeyUp(key('ArrowUp'));
  assert.deepEqual(session.inputs[1], [5, 0]);
  assert.equal(ui.recordMode, 'overwrite');
});

test('project library button opens the dialog, saves the entered name and restores timeline focus on close', async () => {
  const { ui, events } = editor();
  const dialog = ui.$('tas-library');
  dialog.showModal = () => { dialog.open = true; events.push('showModal'); };
  ui.refreshProjectLibrary = async () => { events.push('refreshLibrary'); };
  ui.hooks.saveProject = async name => { events.push('save:' + name); };
  ui.bind();
  await ui.$('tas-library-toggle').listeners.get('click')();
  const shortcut = key('j');
  await ui.onKey(shortcut);
  assert.equal(shortcut.prevented, undefined);
  assert.equal(ui.recording, false);
  ui.$('tas-project-name').value = '  Run 2  ';
  await ui.$('tas-project-save').listeners.get('click')();
  dialog.open = false;
  dialog.listeners.get('close')();
  assert.deepEqual(events, ['showModal', 'refreshLibrary', 'save:Run 2', 'refreshLibrary', 'focus:timeline']);
});

test('cancelled New project, import and seed changes keep the complete old project', async () => {
  const { ui, session, events } = editor();
  ui.review = async () => false;
  const before = session.exportProject();
  ui.$('tas-seed').value = '88'; await ui.create();
  assert.equal(ui.$('tas-new-dialog').open, true);
  ui.$('tas-new-dialog').close();
  ui.$('tas-seed').value = '88'; await ui.applySeed();
  await ui.importFile({ name: 'replacement.json', size: 2, text: async () => JSON.stringify(before) });
  assert.deepEqual(session.exportProject(), before);
  assert.ok(!events.includes('create')); assert.ok(!events.includes('begin'));
  assert.equal(ui.$('tas-seed').value, 7);
});

test('storage failure blocks destructive operations before any transaction or replacement', async () => {
  const { ui, session, events } = editor();
  ui.hooks.persistDraft = async () => { throw new Error('disk unavailable'); };
  const before = session.exportProject();
  ui.$('tas-seed').value = '88';
  await assert.rejects(ui.applySeed(), /disk unavailable/);
  await ui.create();
  ui.hooks.createNamedProject = async () => { throw new Error('disk unavailable'); };
  await ui.createNamedProject();
  assert.equal(ui.$('tas-new-status').textContent, 'disk unavailable');
  assert.equal(ui.$('tas-new-dialog').open, true);
  assert.deepEqual(session.exportProject(), before);
  assert.ok(!events.includes('begin')); assert.ok(!events.includes('create'));
});

test('input fields and IME/combinations keep native editing; Ctrl Z/Y work outside fields', async () => {
  const { ui, events } = editor();
  for (const target of [new Element('input'), new Element('textarea'), new Element('select'), { isContentEditable: true }]) {
    const event = key('z', { ctrlKey: true, target }); ui.onKey(event); assert.equal(event.prevented, undefined);
  }
  ui.onKey(key('w', { isComposing: true })); ui.onKey(key('w', { altKey: true }));
  assert.deepEqual(ui.keys, [0, 0]);
  let operation; ui.history = async value => { operation = value; };
  ui.onKey(key('z', { ctrlKey: true })); await Promise.resolve(); assert.equal(operation, 'undo');
  ui.onKey(key('y', { ctrlKey: true })); await Promise.resolve(); assert.equal(operation, 'redo');
  assert.ok(!events.includes('write'));
});

test('stopping or losing focus during async recording preparation cancels the pending arm request', async () => {
  const { ui, events, paused } = editor();
  let releaseBackup;
  ui.hooks.persistDraft = () => new Promise(resolve => { releaseBackup = resolve; });
  const pending = ui.startRecording();
  assert.equal(ui.busy, true);
  ui.stopRecording(); // Same entry point as window blur, pause, seek and mode exit.
  releaseBackup();
  await pending;
  assert.equal(ui.recording, false, 'an old asynchronous request must not re-arm after stop');
  assert.equal(paused(), true);
  assert.equal(ui.busy, false);
  assert.ok(!events.includes('begin'));
});

test('draft loading stays busy and keeps its outer transaction open until asynchronous restore finishes', async () => {
  const { ui, session, events } = editor();
  let finishRestore, signalStarted, draftButton;
  const started = new Promise(resolve => { signalStarted = resolve; });
  ui.hooks.listDrafts = async () => [{ id: 'draft' }];
  ui.hooks.restoreDraft = () => new Promise(resolve => { finishRestore = () => resolve(session); signalStarted(); });
  ui.protect = async () => true;
  ui.setSession = restored => { assert.equal(restored, session); };
  const list = ui.$('tas-draft-list');
  list.replaceChildren = () => {};
  list.append = button => { draftButton = button; };
  const documentBefore = globalThis.document;
  try {
    globalThis.document = { createElement: () => new Element() };
    await ui.showDrafts();
    const operation = draftButton.listeners.get('click')();
    await started;
    assert.equal(ui.busy, true);
    assert.ok(events.includes('begin'));
    assert.ok(!events.includes('end'));
    finishRestore(); await operation;
    assert.equal(ui.busy, false);
    assert.ok(events.includes('end'));
  } finally {
    if (documentBefore === undefined) delete globalThis.document;
    else globalThis.document = documentBefore;
  }
});

test('an archive failure in mutate blocks input editing before a transaction begins', async () => {
  const { ui, session, events } = editor();
  const before = session.exportProject();
  ui.hooks.persistDraft = async () => { throw new Error('archive failed'); };
  await assert.rejects(ui.mutate('load slot', () => session.edit(0,[0,0])), /archive failed/);
  assert.deepEqual(session.exportProject(), before);
  assert.ok(!events.includes('begin'));
  assert.ok(!events.includes('edit'));
  assert.equal(ui.busy, false);
});

test('the stage play/pause command during recording preparation only cancels and never resumes playback', async () => {
  const { ui, paused } = editor();
  let releaseBackup;
  ui.hooks.persistDraft = () => new Promise(resolve => { releaseBackup = resolve; });
  const pending = ui.startRecording();
  ui.togglePlayback();
  assert.equal(paused(), true);
  releaseBackup(); await pending;
  assert.equal(ui.recording, false);
  assert.equal(paused(), true);
});

test('a failed live step rolls back the whole recording transaction instead of committing partial input', async () => {
  const { ui, session, events, paused } = editor();
  await ui.startRecording();
  // Append preparation first navigates read-only to the tail; snapshot the
  // actual transaction boundary, before either successful or partial writes.
  const before = session.exportProject();
  ui.keys = [1, 0]; ui.tick();
  const originalStep = session.step.bind(session);
  session.step = input => { originalStep(input); throw new Error('partial live step'); };
  const originalError = console.error;
  console.error = () => {};
  try {
    try { ui.tick(); } catch { /* Inspect the old synchronous failure path too. */ }
    if (ui.recordingRollback) await ui.recordingRollback;
  } finally { console.error = originalError; }
  assert.deepEqual(session.exportProject(), before, 'both successful and partial live writes must roll back');
  assert.equal(ui.recording, false);
  assert.equal(ui.recordingTransaction, false);
  assert.equal(ui.busy, false);
  assert.equal(paused(), true);
  assert.ok(events.includes('cancel'));
  assert.ok(!events.includes('end'));
});

test('blank page pointer clicks select project playback without editing the current frame', async () => {
  for (const zone of ['global', 'game', 'timeline']) {
    const {ui,session,events,paused} = editor();
    ui.lastZone = zone;
    const blank = new Element('div');
    const pointer = {target:blank,button:0,preventDefault(){this.prevented=true;}};
    ui.onPointerDown(pointer);
    assert.equal(ui.lastZone, 'global');
    assert.ok(events.includes('focus:global'));
    await ui.onKey(key(' ', {target:blank}));
    assert.equal(paused(),false);
    assert.deepEqual(session.inputs,[[1,0],[4,0]]);
  }
});

test('losing DOM focus without a pointer click preserves the last interaction context', async () => {
  for (const zone of ['global', 'game', 'timeline']) {
    const {ui,session,paused}=editor();
    ui.lastZone=zone;
    await ui.onKey(key(' ',{target:new Element('div')}));
    if (zone === 'game') assert.equal(ui.keys[0],16);
    await ui.onKeyUp(key(' ',{target:new Element('div')}));
    if (zone === 'global') assert.equal(paused(),false);
    if (zone === 'game') assert.equal(ui.keys[0],0);
    if (zone === 'timeline') assert.deepEqual(session.inputs[0],[17,0]);
  }
});

test('clicking unadorned game or editor space selects that context without requiring numbered focus keys', () => {
  for (const [selector,zone] of [['#stage','game'],['#tas-panel','timeline']]) {
    const {ui,events}=editor();
    ui.lastZone='global';
    const blank=new Element('div');
    blank.closest=match=>match===selector ? blank : null;
    ui.onPointerDown({target:blank,button:0,preventDefault(){}});
    assert.equal(ui.lastZone,zone);
    assert.ok(events.includes(`focus:${zone}`));
  }
});

test('G plays the current round from each zone and page whitespace, Q and E navigate adjacent maps', async () => {
  for (const zone of ['game','timeline','global',null]) {
    const {ui,paused}=editor();
    const target=new Element('div');
    target.closest=selector=>selector==='[data-tas-zone]' && zone ? {dataset:{tasZone:zone}} : null;
    ui.lastZone='game';
    await ui.onKey(key('g',{target}));
    assert.equal(ui.playScope,'map'); assert.equal(paused(),false);
    const navigation=[];
    ui.navigateMap=async direction=>navigation.push(direction);
    await ui.onKey(key('q',{target})); await ui.onKey(key('e',{target}));
    assert.deepEqual(navigation,[-1,1]);
  }
});

test('space on native buttons and links keeps its normal activation, while editor fields and menus retain their own keys', async () => {
  const {ui,session,paused}=editor();
  for (const tag of ['button','summary','a']) {
    const target=new Element(tag);
    target.closest=selector=>selector==='[data-tas-zone]' ? {dataset:{tasZone:'global'}} : selector.includes(tag) ? target : null;
    const event=key(' ',{target});
    await ui.onKey(event); assert.equal(event.prevented,undefined); assert.equal(paused(),true);
  }
  for (const tag of ['input','textarea','select']) {
    const target=new Element(tag);
    for (const value of [' ','g','q','e']) {
      const event=key(value,{target}); await ui.onKey(event); assert.equal(event.prevented,undefined);
    }
  }
  const menu=new Element('div');
  menu.closest=selector=>selector==='[role="listbox"]' ? menu : null;
  const event=key('g',{target:menu}); await ui.onKey(event); assert.equal(event.prevented,undefined);
  assert.deepEqual(session.inputs,[[1,0],[4,0]]);
});

test('terminal actions append once on release and advance, while the next pending frame remains blank', async () => {
  const {ui,session} = editor([]); session.maps.length = 1;
  await ui.onKey(key('ArrowUp'));
  await ui.onKeyUp(key('ArrowUp'));
  assert.equal(session.frame, 1);
  assert.deepEqual(session.inputs, [[1,0]]);
  assert.deepEqual(ui.frameInput(), [0,0]);
  await ui.onKey(key('ArrowUp'));
  await ui.onKeyUp(key('ArrowUp'));
  assert.equal(session.frame, 2);
  assert.deepEqual(session.inputs, [[1,0],[1,0]]);
  assert.deepEqual(ui.frameInput(), [0,0]);
  session.frame = 0;
  await ui.onKey(key('ArrowUp'));
  await ui.onKeyUp(key('ArrowUp'));
  assert.equal(session.frame, 0, 'editing a recorded frame keeps its cursor');
  assert.deepEqual(session.inputs, [[0,0],[1,0]], 'only the selected recorded row changes');
});

test('11-16 direction keys still edit after clicking ordinary buttons or a closed picker', async () => {
  for (const control of ['button','closed-picker','global-range']) {
    const {ui,session} = editor([[0,0],[0,0]]); session.maps.length=1;
    const target = new Element(control === 'global-range' ? 'input' : 'button');
    if (control === 'global-range') target.id = 'tas-global-range';
    target.getAttribute = attribute => attribute === 'aria-expanded' ? 'false' : null;
    target.closest = selector => {
      if (selector === '[data-tas-zone]') return {dataset:{tasZone:'global'}};
      if (control === 'closed-picker' && selector.includes('.controller-trigger')) return target;
      return null;
    };
    const event = key('ArrowUp',{target});
    await ui.onKey(event);
    await ui.onKeyUp(key('ArrowUp',{target}));
    assert.equal(event.prevented,true,control);
    assert.deepEqual(session.inputs,[[1,0],[0,0]],control);
    assert.equal(session.frame,0);
  }
});

test('11-16 opened picker and numeric editor keep navigation; unused number keys do not change the operation zone', async () => {
  const {ui,session,events} = editor([[0,0]]);
  const menu = new Element('button');
  menu.getAttribute = attribute => attribute === 'aria-hidden' ? 'false' : null;
  menu.closest = selector => selector.includes('[role="listbox"]') ? menu : null;
  const menuKey = key('ArrowUp',{target:menu});
  await ui.onKey(menuKey); assert.equal(menuKey.prevented,undefined);
  const fieldKey = key('ArrowUp',{target:new Element('input')});
  await ui.onKey(fieldKey); assert.equal(fieldKey.prevented,undefined);
  await ui.onKey(key('1')); await ui.onKey(key('2')); await ui.onKey(key('3'));
  assert.equal(events.some(value=>value.startsWith('focus:')),false);
  assert.deepEqual(session.inputs,[[0,0]]);
});

test('11-16 a normal button cannot inherit game-only held controls after the game was clicked', async () => {
  const {ui,session} = editor([[0,0],[0,0]]);
  ui.lastZone = 'game';
  const button = new Element('button');
  button.closest = selector => selector === 'button, summary, a[href]' ? button : null;
  await ui.onKey(key('ArrowUp',{target:button}));
  await ui.onKeyUp(key('ArrowUp',{target:button}));
  assert.deepEqual(session.inputs,[[1,0],[0,0]]);
  assert.deepEqual(ui.keys,[0,0]);
});
