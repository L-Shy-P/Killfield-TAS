import assert from 'node:assert/strict';
import test from 'node:test';
import { TasUI, isDeckGeometrySwap, deckSwapKeyframes } from '../src/tas-ui.js';
import { TasKeymap } from '../src/tas-keymap.js';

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
  assert.equal(session.frame,1,'older frame edits and auto-steps to next frame');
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
  assert.equal(session.frame, 1);
  assert.ok(!events.includes('backup'));
  await ui.onKey(key('>', {code:'Period', shiftKey:true}));
  assert.deepEqual(session.inputs, [[21,0],[4,0]]);
  assert.equal(session.frame, 2);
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
  await ui.onKey(key('ArrowDown', { shiftKey: true }));
  await ui.onKeyUp(key('ArrowDown', { shiftKey: true }));
  assert.equal(session.frame, 0, 'holding Shift keeps cursor on frame 0');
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

test('round playback stops on settlement while G always toggles global playback even at round end',async () => {
  const {ui,session,paused}=editor();
  session.replayStep = ({roundOnly}) => {assert.equal(roundOnly,true); session.frame++; session.roundEnded=true; return true;};
  ui.togglePlayback('map'); ui.tick();
  assert.equal(paused(),true); assert.equal(ui.activeMapIndex ?? session.activeMapIndex,0); assert.equal(session.frame,1);
  assert.deepEqual(session.inputs,[[1,0],[4,0]]);
  let globalRoundOnly = null;
  session.replayStep = ({roundOnly}) => { globalRoundOnly = roundOnly; session.frame++; return true; };
  await ui.onKey(key('g'));
  assert.equal(ui.playScope,'global'); assert.equal(paused(),false);
  ui.tick();
  assert.equal(globalRoundOnly,false);
  await ui.onKey(key('g'));
  assert.equal(paused(),true);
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

test('the capture-mode buttons and the J key agree in every direction', async () => {
  const { ui, session } = editor([[1, 0]]);
  session.maps.length = 1;
  function buttons(field, values) {
    return values.map(value => Object.assign(new Element(), { dataset: { [field]: value } }));
  }
  const modes = buttons('captureMode', ['frame', 'live']);
  const groups = { '[data-capture-mode]': modes };
  ui.panelRoot.querySelectorAll = selector => groups[selector] ?? [];
  ui.bind();
  const click = button => button.listeners.get('click')();
  const [frameButton, liveButton] = modes;

  // Symptom 1: clicking "实时" must actually enter live mode.
  ui.captureMode = 'frame';
  await click(liveButton);
  assert.equal(ui.captureMode, 'live', 'clicking 实时 selects live mode');
  assert.equal(ui.recording, false, 'and does not start a capture on its own');

  // Symptom 2a: from frame mode, J switches to live and starts recording.
  await click(frameButton);
  assert.equal(ui.captureMode, 'frame');
  await ui.onKey(key('j'));
  assert.equal(ui.captureMode, 'live', 'J from frame mode moves the button to live');
  assert.equal(ui.recording, true);

  // Symptom 2b: pressing J again stops, and must NOT leave the button on live
  // while the frame options are what the user sees — it stays in live mode,
  // which is the mode J belongs to.
  await ui.onKey(key('j'));
  assert.equal(ui.recording, false);
  assert.equal(ui.captureMode, 'live', 'stopping with J stays in live mode');

  // Symptom 3: while recording, each button lands on exactly the mode it names.
  await ui.onKey(key('j'));
  assert.equal(ui.recording, true);
  await click(frameButton);
  assert.equal(ui.recording, false, 'clicking 逐帧 stops the capture');
  assert.equal(ui.captureMode, 'frame', 'and lands on frame mode');

  await ui.onKey(key('j'));
  assert.equal(ui.recording, true);
  await click(liveButton);
  assert.equal(ui.recording, false, 'clicking 实时 while recording also stops it');
  assert.equal(ui.captureMode, 'live', 'and stays on live mode, not frame');

  // Choosing the mode a capture already uses still ends it: an explicit mode
  // choice means "I am done recording", never "keep the tape running".
  await ui.onKey(key('j'));
  assert.equal(ui.recording, true);
  await click(liveButton);
  assert.equal(ui.recording, false, 'an explicit mode choice always commits the capture');
  assert.equal(ui.captureMode, 'live');
});

test('focus moving onto a capture-mode button does not pre-empt its click', async () => {
  const { ui } = editor([[1, 0]]);
  ui.recording = true;
  const target = new Element();
  // A real closest() understands comma-separated selector lists.
  target.closest = selector => selector.split(',').map(part => part.trim()).includes('[data-capture-mode]') ? target : null;
  ui.focusZone = () => 'timeline';
  ui.onFocusIn({ target, relatedTarget: null });
  assert.equal(ui.recording, true, 'the button decides; focus alone must not stop the capture');

  // Any other control still stops the capture when focus leaves the game.
  const other = new Element();
  other.closest = () => null;
  ui.onFocusIn({ target: other, relatedTarget: null });
  assert.equal(ui.recording, false);
});

test('a rebound key reaches the editor and the old key is released', async () => {
  const { ui, session } = editor([[1, 0], [4, 0]]);
  ui.keymap = new TasKeymap({ getItem: () => null, setItem() {}, removeItem() {} });
  ui.keymap.setCodes('record', ['KeyK']);
  // The new key starts a live capture exactly like J did.
  await ui.onKey(key('k'));
  assert.equal(ui.recording, true, 'KeyK now starts recording');
  await ui.onKey(key('k'));
  assert.equal(ui.recording, false, 'and stops it again');

  // The released key must no longer be captured by the editor.
  const used = new Set();
  ui.startRecording = () => { used.add('record'); };
  await ui.onKey(key('j'));
  assert.equal(used.size, 0, 'J is released after the rebind');

  // Seat switching follows its own rebound key too.
  ui.keymap.setCodes('seat', ['KeyY']);
  const before = ui.editSeat;
  await ui.onKey(key('y'));
  assert.equal(ui.editSeat, 1 - before, 'KeyY switches the editing seat');
  await ui.onKey(key('x'));
  assert.equal(ui.editSeat, 1 - before, 'and X no longer does');
});

test('a rebound driving key still edits the selected frame', async () => {
  const { ui, session } = editor([[0, 0], [0, 0]]);
  ui.keymap = new TasKeymap({ getItem: () => null, setItem() {}, removeItem() {} });
  ui.keymap.setCodes('fire', ['KeyK']);
  await ui.onKey(key('k'));
  await ui.onKeyUp(key('k'));
  assert.deepEqual(session.inputs[0], [16, 0], 'the rebound fire key writes the fire bit');

  // The released default no longer fires.
  await ui.onKey(key(' '));
  await ui.onKeyUp(key(' '));
  assert.deepEqual(session.inputs[0], [16, 0], 'space is released');
});

test('switching 逐帧/实时 never animates the swapping buttons against each other', () => {
  const frameGroup = { el: {} };
  const liveGroup = { el: {} };
  // The mode-dependent write group and action button are different elements in
  // the same flex row. Animating their own width/translate makes the neighbours
  // shove one another, so a cross-element swap must stay purely a cross-fade.
  assert.equal(isDeckGeometrySwap(frameGroup, liveGroup.el, { morphSwap: true }), true);
  assert.equal(isDeckGeometrySwap(null, liveGroup.el, { morphSwap: true }), false, 'nothing to animate from');
  assert.equal(isDeckGeometrySwap(frameGroup, frameGroup.el, { morphSwap: true }), false, 'same element reuses its box');
  // Controls that keep their identity across the switch still get geometry
  // animation, so the eval picker and the seat selector keep gliding.
  assert.equal(isDeckGeometrySwap({ el: {} }, { el2: 1 }, { width: true, move: true }), false);
});

test('the round-actions row glides instead of snapping when controls swap', () => {
  const ui = Object.create(TasUI.prototype);
  const made = [];
  const node = (left, width) => {
    const record = { animations: [] };
    record.hidden = false;
    record.getBoundingClientRect = () => ({ left: record._left ?? left, width: record._w ?? width });
    record.animate = (frames, options) => { record.animations.push({ frames, options }); return { finished: Promise.resolve() }; };
    record._left = left;
    record._w = width;
    made.push(record);
    return record;
  };
  const trim = node(100, 60);
  const ghost = node(100, 80);
  ghost.hidden = true;
  const quick = node(170, 90);
  const row = { children: [trim, ghost, quick] };
  ui.$ = (id) => (id === 'tas-round-actions' ? row : null);
  ui.active = true;
  ui.session = {};
  ui.busy = false;
  ui.recording = false;
  ui.panelRoot = { classList: { contains: () => false } };
  globalThis.matchMedia = () => ({ matches: false });

  // Trim pill is showing; the ghost bar is not.
  const before = ui.snapshotRoundActions();
  assert.equal(before.size, 2, 'only the visible controls are measured');

  // The swap: trim hides, the ghost bar takes its place, quick-advance shifts left.
  trim.hidden = true;
  ghost.hidden = false;
  ghost._left = 100;
  quick._left = 186;

  ui.animateRoundActionsHandoff(before);
  assert.equal(trim.animations.length, 0, 'a hidden control is never animated');
  const quickAnim = quick.animations.at(-1);
  assert.ok(quickAnim, 'the surviving neighbour animates');
  // 170 -> 186, so it starts 16px to the left of where it now sits.
  assert.deepEqual(quickAnim.frames, [
    { transform: 'translateX(-16px)' },
    { transform: 'translateX(0px)' },
  ]);
  const ghostAnim = ghost.animations.at(-1);
  assert.ok(ghostAnim, 'the revealed control opens in place');
  assert.equal(ghostAnim.frames[0].opacity, 0);
  assert.equal(ghostAnim.frames[1].opacity, 1);
});

test('a settled row does not animate when nothing moved', () => {
  const ui = Object.create(TasUI.prototype);
  const quiet = {
    hidden: false,
    getBoundingClientRect: () => ({ left: 50, width: 40 }),
    animations: [],
    animate(frames) { this.animations.push(frames); return { finished: Promise.resolve() }; },
  };
  const row = { children: [quiet] };
  ui.$ = (id) => (id === 'tas-round-actions' ? row : null);
  const before = ui.snapshotRoundActions();
  ui.animateRoundActionsHandoff(before);
  assert.equal(quiet.animations.length, 0, 'a control that did not move stays still');
  // No snapshot means no motion at all (first render, playback ticks).
  ui.animateRoundActionsHandoff(null);
  assert.equal(quiet.animations.length, 0);
});

test('undo and redo pick the row animation that matches what changed', () => {
  const ui = Object.create(TasUI.prototype);
  // `session` always holds the state *after* the undo step.
  ui.session = { length: 40, ghostCount: 0, frame: 40 };

  // Undoing a delete raises the length again: the restored rows fade back in.
  ui.animateTapeChange({ length: 28, ghosts: 12, frame: 28 }, 'undo');
  assert.equal(ui._ghostFadeAnim.kind, 'restore');
  assert.equal(ui._ghostFadeAnim.from, 28, 'restoration starts where the tape used to end');
  assert.equal(ui._rowFlashAnim, null, 'a length change is not also a pulse');

  // Undoing a restore lowers it: those rows fade out into ghost rows.
  ui.session = { length: 28, ghostCount: 12, frame: 28 };
  ui.animateTapeChange({ length: 40, ghosts: 0, frame: 40 }, 'undo');
  assert.equal(ui._ghostFadeAnim.kind, 'trim');
  assert.equal(ui._ghostFadeAnim.from, 28, 'trimming starts at the new end');

  // A rewrite in place keeps the length, so the touched row pulses instead.
  ui.session = { length: 40, ghostCount: 0, frame: 40 };
  ui.animateTapeChange({ length: 40, ghosts: 0, frame: 40 }, 'undo');
  assert.equal(ui._ghostFadeAnim, null, 'no ghost stretch to animate');
  assert.equal(ui._rowFlashAnim.frame, 40);
  assert.equal(ui._rowFlashAnim.kind, 'undo');

  // Without a shape nothing is animated at all.
  ui._rowFlashAnim = null;
  ui.animateTapeChange(null, 'redo');
  assert.equal(ui._rowFlashAnim, null);
  assert.equal(ui._ghostFadeAnim, null);
});

test('tapeShape reports the three numbers the animation needs', () => {
  const ui = Object.create(TasUI.prototype);
  assert.equal(ui.tapeShape(), null, 'no session, nothing to compare');
  ui.session = { length: 12, ghostCount: 3, frame: 5 };
  assert.deepEqual(ui.tapeShape(), { length: 12, ghosts: 3, frame: 5 });
  ui.session = {};
  assert.deepEqual(ui.tapeShape(), { length: 0, ghosts: 0, frame: 0 }, 'a partial session degrades to zeros');
});

/** Minimal class list that records what was set, so DOM-writing helpers are
 *  actually exercised instead of short-circuiting on a missing API. */
function classListStub() {
  const classes = new Set(['keep']);
  return {
    classes,
    add: (...names) => names.forEach(name => classes.add(name)),
    remove: (...names) => names.forEach(name => classes.delete(name)),
    toggle(name, on) { if (on === undefined) { classes.has(name) ? classes.delete(name) : classes.add(name); } else if (on) classes.add(name); else classes.delete(name); return classes.has(name); },
    contains: (name) => classes.has(name),
  };
}

test('seat-role markup is rewritten through a real class list without throwing', () => {
  const ui = Object.create(TasUI.prototype);
  const seatRole = ['black', 'red'];
  ui.language = 'zh';
  ui.session = { roles: seatRole };
  ui.panelRoot = { querySelector: () => null, querySelectorAll: () => [] };
  ui.configRoot = null;

  const pickers = [0, 1].map(() => ({ classList: classListStub(), dataset: {}, querySelector: () => null }));
  ui.$ = (id) => {
    const match = /^tas-controller-(\d)$/.exec(id);
    if (!match) return null;
    const index = Number(match[1]);
    return { closest: () => pickers[index] };
  };

  // The colours follow the recorded pairing, and nothing throws on the way.
  assert.doesNotThrow(() => ui.syncSeatRoleMarkup());
  assert.equal(pickers[0].classList.contains('role-black'), true);
  assert.equal(pickers[0].classList.contains('role-red'), false);
  assert.equal(pickers[1].classList.contains('role-red'), true);
  assert.equal(pickers[1].classList.contains('role-black'), false);
  // Pre-existing classes on the picker are preserved.
  assert.equal(pickers[0].classList.contains('keep'), true);

  // Flipping the pairing must clear the old class, not stack both.
  ui.session = { roles: ['red', 'black'] };
  ui.syncSeatRoleMarkup();
  assert.equal(pickers[0].classList.contains('role-red'), true);
  assert.equal(pickers[0].classList.contains('role-black'), false);
});

test('seat-role markup tolerates a headless host without class lists', () => {
  const ui = Object.create(TasUI.prototype);
  ui.language = 'zh';
  ui.session = { roles: ['black', 'red'] };
  ui.$ = () => ({ closest: () => ({ dataset: {}, querySelector: () => null }) });
  ui.panelRoot = { querySelector: () => null, querySelectorAll: () => [] };
  ui.configRoot = null;
  assert.doesNotThrow(() => ui.syncSeatRoleMarkup(), 'a partial node must never be fatal');
});

test('the delete slot animates its own width and is skipped by the row handoff', () => {
  const ui = Object.create(TasUI.prototype);
  const animations = [];
  const child = { hidden: false, animate: () => { animations.push('child'); return { finished: Promise.resolve() }; } };
  const ghost = { hidden: true, animate: () => { animations.push('ghost'); return { finished: Promise.resolve() }; } };
  const slot = {
    dataset: {},
    _width: 120,
    get offsetWidth() { return this._width; },
    children: [child, ghost],
    animate(frames, options) { animations.push({ frames, options }); return { finished: Promise.resolve() }; },
  };
  ui.$ = (id) => (id === 'tas-delete-slot' ? slot : null);

  // First sighting only records the state; nothing is animated from nothing.
  ui.animateDeleteSlot(true);
  assert.equal(animations.length, 0, 'no baseline yet');

  // Same kind of control ("删除") with a new width stays still. Animating every
  // width delta made the pill twitch whenever the restore count changed by one.
  slot._width = 130;
  ui.animateDeleteSlot(true);
  assert.equal(animations.length, 0, 'a width-only change does not animate');

  // A real swap (删除 → 恢复残影) animates the slot's own box.
  child.hidden = true;
  ghost.hidden = false;
  slot._width = 168;
  ui.animateDeleteSlot(true);
  const widthAnim = animations.find(entry => entry?.frames);
  assert.ok(widthAnim, 'the slot animates its width on a kind change');
  assert.deepEqual(widthAnim.frames, [{ width: '130px' }, { width: '168px' }]);
  assert.equal(slot.dataset.selfAnimating, '1', 'the row handoff must skip this node meanwhile');
  // The pill itself never fades: that fade on top of the width animation read as
  // a flash, so only the slot's box is animated.
  assert.equal(animations.some(entry => entry === 'child' || entry === 'ghost'), false, 'children do not fade');

  // With motion disallowed the width is still tracked, but nothing animates.
  animations.length = 0;
  child.hidden = false;
  ghost.hidden = true;
  slot._width = 90;
  ui.animateDeleteSlot(false);
  assert.equal(animations.length, 0);
  assert.equal(ui._deleteSlotWidth, 90, 'the baseline still follows the layout');
});

test('a held Ctrl+Z repaints a few times per burst instead of once per step', async () => {
  const ui = Object.create(TasUI.prototype);
  let depth = 12;
  let paints = 0;
  let steps = 0;
  Object.assign(ui, {
    session: { length: 12, canUndo: true, canRedo: false },
    seeking: false,
    busy: false,
    refresh() { paints++; },
    // The drain's scheduling is what this test pins; the step itself is stubbed.
    async history() { steps++; depth--; return true; },
    _historyQueue: ['undo', 'undo', 'undo', 'undo', 'undo', 'undo', 'undo', 'undo'],
  });
  await ui._drainHistoryQueue();
  assert.equal(steps, 8, 'every queued step still runs');
  // One paint at the burst start and one at the end is the ideal; the point is
  // that it must not be one full table pass per step.
  assert.ok(paints >= 2, `expected the burst to paint at least twice, got ${paints}`);
  assert.ok(paints < steps, `8 steps must not repaint ${paints} times`);
  assert.equal(ui._historyQueue.length, 0, 'the queue drains completely');
  assert.equal(ui._historyRunning, false, 'and releases the burst lock');
});

test('yieldToPaint resolves without rAF and keeps bursts interruptible', async () => {
  const ui = Object.create(TasUI.prototype);
  const saved = globalThis.requestAnimationFrame;
  delete globalThis.requestAnimationFrame;
  try {
    await ui.yieldToPaint();
    let called = false;
    globalThis.requestAnimationFrame = (fn) => { called = true; fn(); return 1; };
    await ui.yieldToPaint();
    assert.equal(called, true, 'rAF is used when the host provides it');
  } finally {
    if (saved === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = saved;
  }
});

test('a cross-mode swap morphs colour only, so the middle and right never blink together', () => {
  const from = { color: 'rgb(1,1,1)', bg: 'rgb(2,2,2)', border: 'rgb(3,3,3)' };
  const next = { color: 'rgb(9,9,9)', bg: 'rgb(2,2,2)', border: 'rgb(3,3,3)' };
  const keys = deckSwapKeyframes(from, next, true);
  assert.ok(keys, 'a real colour change still morphs');
  // Nothing may animate opacity: two neighbours fading at once reads as a blink.
  for (const kf of keys) {
    assert.equal('opacity' in kf, false, 'the swap never touches opacity');
  }
  assert.equal(keys[0].color, 'rgb(1,1,1)');
  assert.equal(keys[1].color, 'rgb(9,9,9)');
  assert.equal('backgroundColor' in keys[0], false, 'unchanged properties are left alone');

  // Nothing changed → no animation at all, so the swap is a clean cut.
  assert.equal(deckSwapKeyframes({ color: 'a', bg: 'b', border: 'c' }, { color: 'a', bg: 'b', border: 'c' }, true), null);
  // Styling morphs are opt-in per control.
  assert.equal(deckSwapKeyframes(from, next, false), null);
  assert.equal(deckSwapKeyframes(null, next, true), null);
});

test('switching assist off cross-fades the readout and glides the card height', async () => {
  const ui = Object.create(TasUI.prototype);
  ui.active = true;
  ui.assist = { render: true, surfaces: { score: true, pad: true, timeline: true, canvas: true } };
  ui.hooks = { renderDirty() {}, intentWake() {} };
  const animations = [];
  let surfaceHeight = 240;
  const surface = {
    style: { removeProperty() {} },
    getBoundingClientRect: () => ({ height: surfaceHeight }),
    animate(frames) { animations.push({ target: 'surface', frames }); return { finished: Promise.resolve() }; },
  };
  ui.panelRoot = { querySelector: (sel) => (sel === '.tas-deck-surface' ? surface : null) };
  ui.refresh = () => { ui.refreshed = (ui.refreshed ?? 0) + 1; };
  const deck = { animate: (frames) => { animations.push({ target: 'deck', frames }); return { finished: Promise.resolve() }; } };
  ui.$ = (id) => (id === 'tas-tactical-deck' ? deck : null);
  globalThis.matchMedia = () => ({ matches: false });

  // Baseline: the first call only records the current state.
  ui.afterAssistChange();
  assert.equal(animations.length, 0, 'no animation without a real flip');

  // Switching off clears the readout, which makes the card shorter.
  ui.assist.render = false;
  const originalRefresh = ui.refresh;
  ui.refresh = () => { surfaceHeight = 180; originalRefresh(); };
  ui.afterAssistChange();
  const deckAnim = animations.find(entry => entry.target === 'deck');
  assert.ok(deckAnim, 'the readout cross-fades when assist is switched off');
  assert.equal(deckAnim.frames[0].opacity, 0.25, 'it dips rather than blinking to zero');
  assert.equal(deckAnim.frames[1].opacity, 1);
  // The card's height glides, so the timeline below does not snap upward.
  const heightAnim = animations.find(entry => entry.target === 'surface');
  assert.ok(heightAnim, 'the card height animates');
  assert.equal(heightAnim.frames[0].height, '240px');
  assert.equal(heightAnim.frames[1].height, '180px');
  assert.equal(heightAnim.frames[0].overflow, 'hidden', 'the shrinking card clips while it moves');
  assert.equal(ui.refreshed, 2, 'the content still updates exactly once per change');
});

test('the review bar fades out before it leaves the layout', async () => {
  const ui = Object.create(TasUI.prototype);
  ui.assist = { render: false, surfaces: { score: true } };
  const bar = {
    hidden: false,
    style: { removeProperty() {} },
    animate(frames) { this.frames = frames; return { finished: Promise.resolve() }; },
  };
  globalThis.matchMedia = () => ({ matches: false });

  ui.hideReviewBar(bar);
  assert.ok(bar.frames, 'the bar animates');
  assert.equal(bar.frames[0].opacity, 1);
  assert.equal(bar.frames[1].opacity, 0);
  assert.equal(bar.hidden, false, 'it is not dropped from layout until the fade ends');
  await bar.finished?.finished ?? new Promise(r => setTimeout(r, 0));
  await new Promise(r => setTimeout(r, 0));
  assert.equal(bar.hidden, true, 'and only then does it collapse');

  // Re-enabling mid-fade must win: the bar comes back and stays.
  ui.assist.render = true;
  bar.hidden = false;
  ui.showReviewBar(bar);
  assert.equal(bar.hidden, false);
  assert.equal(ui._reviewBarHiding, false);

  // With the CSS grid collapse wrapper present, hiding collapses the track
  // cleanly before dropping the bar, and showing re-expands it smoothly.
  const collapse = { dataset: { collapsed: '0' }, get offsetHeight() { return 34; } };
  ui.active = true;
  ui.$ = (id) => (id === 'tas-review-collapse' ? collapse : null);
  ui.assist.render = false;
  ui.hideReviewBar(bar);
  assert.equal(collapse.dataset.collapsed, '1', 'grid collapse starts immediately on hide');
  assert.equal(bar.hidden, false, 'bar stays mounted while collapsing');
  await new Promise(r => setTimeout(r, 0));
  await new Promise(r => setTimeout(r, 0));
  assert.equal(bar.hidden, true, 'bar hides only after the collapse finishes');

  ui.assist.render = true;
  ui.showReviewBar(bar);
  assert.equal(bar.hidden, false);
  assert.equal(collapse.dataset.collapsed, '0', 'grid collapse re-expands on show');
});

test('the shortcuts list is the key editor: one list, no second copy', () => {
  const ui = Object.create(TasUI.prototype);
  ui.language = 'zh';
  ui.keymap = new TasKeymap({ getItem: () => null, setItem() {}, removeItem() {} });
  ui._shortcutGroups = [
    ['逐帧编辑', [
      [[['Del']], '清空本帧当前方输入'],
      [[['Ctrl', 'Z']], '撤销 / 重做'],
    ]],
    ['编辑与切换', [
      [[['X']], '切换编辑方', 'seat'],
      [[['Shift', 'I']], '显示 / 隐藏操作辅助', 'intent', 'Shift'],
    ]],
  ];
  const html = ui.shortcutListHtml();
  // Bindable rows carry editable chips; static rows keep plain key caps.
  assert.match(html, /data-key-add="seat"/);
  assert.match(html, /data-key-remove="seat"/);
  assert.match(html, /data-key-add="intent"/);
  // A Shift-distinguished action shows its modifier inside the chip.
  assert.match(html, /kbd-mod">Shift/);
  // Rows without an action stay read-only key caps and get no editor.
  assert.equal((html.match(/data-key-add=/g) ?? []).length, 2, 'only the two bindable rows are editable');
  assert.match(html, /kbd-key">Del/);
  assert.match(html, /kbd-key">Ctrl/);
  // The list labels which rows can be edited, and offers one reset for all keys.
  assert.match(html, /tas-help-editable/);
  assert.match(html, /id="tas-keys-reset"/);
  assert.equal(html.includes('tas-keys-host'), false, 'the duplicate editor host is gone');
});

test('rebinding from the list refreshes the list instead of a second panel', () => {
  const ui = Object.create(TasUI.prototype);
  ui.language = 'zh';
  ui.keymap = new TasKeymap({ getItem: () => null, setItem() {}, removeItem() {} });
  ui._shortcutGroups = [['编辑与切换', [[[['X']], '切换编辑方', 'seat']]]];
  let refreshed = 0;
  let rerendered = 0;
  ui.refresh = () => { refreshed++; };
  const host = {
    innerHTML: '',
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  ui.$ = (id) => (id === 'tas-help-sections' ? host : null);
  const originalHtml = ui.shortcutListHtml.bind(ui);
  ui.shortcutListHtml = () => { rerendered++; return originalHtml(); };

  ui.afterKeymapChange();
  assert.equal(rerendered, 1, 'the shared list is rebuilt');
  assert.equal(refreshed, 1, 'and the editor state is refreshed');
  assert.match(host.innerHTML, /data-key-add="seat"/, 'the rebuilt markup is installed in place');
});

test('the timeline stays editable while a model is still loading', async () => {
  const { ui, session } = editor([[1, 0], [4, 0]]);
  session.config.controllers = ['laika', 'manual'];
  session.frame = 0;
  let releaseLoad;
  let loaded = false;
  const loads = [];
  ui.hooks.hasUnloadedControllers = () => !loaded;
  ui.hooks.ensureControllers = (ids, opts) => new Promise(resolve => {
    loads.push({ ids, opts });
    releaseLoad = () => { loaded = true; resolve(); };
  });

  // Rewriting an already recorded frame must land immediately, without waiting
  // for the model: it is pure tape editing, no simulation is involved.
  ui.toggleFrameBit(0, 8);
  assert.deepEqual(session.inputs[0], [40, 0], 'editing a recorded frame never waits for a model');
  assert.equal(loads.length, 0, 'no model load was even requested');

  // Appending a brand new frame at the tail does need the controllers, so it
  // queues behind the load — but nothing else is locked while it waits.
  session.frame = session.length;
  await ui.onKey(key('ArrowUp'));
  await ui.onKeyUp(key('ArrowUp'));
  assert.equal(loads.length, 1, 'advancing a new frame requests the model');
  assert.equal(loads[0].opts.showLoader, false, 'and never covers the canvas with a stage overlay');
  assert.equal(ui.busy, false, 'the editor is not locked while the model loads');
  assert.equal(session.length, 2, 'no frame was simulated before the model arrived');

  releaseLoad();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(session.length, 3, 'the queued frame lands once the model is ready');
});

test('model loading progress is reported without covering the canvas', () => {
  const { ui } = editor([[1, 0]]);
  const seen = [];
  ui.status = message => seen.push(message);
  ui.noteModelProgress({ name: 'T0.5', loaded: 50, total: 100 });
  assert.match(seen.at(-1), /T0\.5/);
  assert.match(seen.at(-1), /50%/);
  assert.match(seen.at(-1), /时间线可继续编辑/);
  ui.noteModelProgress({ name: 'T0.5', stage: 'compile' });
  assert.match(seen.at(-1), /推理内核/);
  ui.noteModelProgress({ name: 'T0.5' });
  assert.match(seen.at(-1), /后台载入/);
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

test('G toggles global playback and <> step frames from every zone, sliders, selects and open menus, while Q/E navigate maps', async () => {
  for (const zone of ['game','timeline','global',null]) {
    const {ui,paused}=editor();
    const target=new Element('div');
    target.closest=selector=>selector==='[data-tas-zone]' && zone ? {dataset:{tasZone:zone}} : null;
    ui.lastZone='game';
    await ui.onKey(key('g',{target}));
    assert.equal(ui.playScope,'global'); assert.equal(paused(),false);
    // Pressing G again pauses regardless of active scope.
    ui.playScope = 'map';
    await ui.onKey(key('g',{target}));
    assert.equal(paused(),true);
    const navigation=[];
    ui.navigateMap=async direction=>navigation.push(direction);
    await ui.onKey(key('q',{target})); await ui.onKey(key('e',{target}));
    assert.deepEqual(navigation,[-1,1]);
  }
  // Unambiguous G and <> also work on round/global range sliders, selects, numeric-only fields and open menus.
  for (const makeTarget of [
    () => Object.assign(new Element('input'), { id: 'tas-round-range', type: 'range' }),
    () => Object.assign(new Element('input'), { id: 'tas-frame', type: 'text' }),
    () => new Element('select'),
    () => { const m = new Element('div'); m.closest = s => s === '[role="listbox"]' ? m : null; return m; },
  ]) {
    const {ui,session,paused}=editor();
    const target = makeTarget();
    await ui.onKey(key('g', { target }));
    assert.equal(ui.playScope, 'global'); assert.equal(paused(), false);
    await ui.onKey(key('g', { target }));
    assert.equal(paused(), true);
    await ui.onKey(key('.', { code: 'Period', target }));
    assert.equal(session.frame, 1);
    await ui.onKey(key(',', { code: 'Comma', target }));
    assert.equal(session.frame, 0);
  }
});

test('space on native buttons and links keeps its normal activation, while free-text fields and menus retain ambiguous keys', async () => {
  const {ui,session,paused}=editor();
  for (const tag of ['button','summary','a']) {
    const target=new Element(tag);
    target.closest=selector=>selector==='[data-tas-zone]' ? {dataset:{tasZone:'global'}} : selector.includes(tag) ? target : null;
    const event=key(' ',{target});
    await ui.onKey(event); assert.equal(event.prevented,undefined); assert.equal(paused(),true);
  }
  for (const tag of ['input','textarea']) {
    const target=new Element(tag);
    for (const value of [' ','g','q','e']) {
      const event=key(value,{target}); await ui.onKey(event); assert.equal(event.prevented,undefined);
    }
  }
  const sel=new Element('select');
  for (const value of [' ','q','e']) {
    const event=key(value,{target:sel}); await ui.onKey(event); assert.equal(event.prevented,undefined);
  }
  const menu=new Element('div');
  menu.closest=selector=>selector==='[role="listbox"]' ? menu : null;
  const event=key('q',{target:menu}); await ui.onKey(event); assert.equal(event.prevented,undefined);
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
  await ui.onKey(key('ArrowUp', { shiftKey: true }));
  await ui.onKeyUp(key('ArrowUp', { shiftKey: true }));
  assert.equal(session.frame, 0, 'holding Shift keeps cursor on recorded frame');
  assert.deepEqual(session.inputs, [[0,0],[1,0]], 'only the selected recorded row changes');
  await ui.onKey(key('ArrowRight'));
  await ui.onKeyUp(key('ArrowRight'));
  assert.equal(session.frame, 1, 'without Shift, auto-step advances after editing recorded frame');
  assert.deepEqual(session.inputs, [[8,0],[1,0]]);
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
    assert.equal(session.frame,1);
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

test('12-05 rapid tapping and holding Ctrl+Z / Ctrl+Y undo and redo multiple steps without dropping taps', async () => {
  const { ui, session, events } = editor([]);
  session.maps.length = 1;
  // Create 4 undoable frame commits.
  for (const mask of [1, 2, 4, 8]) {
    session.beginTransaction('edit');
    session.step([mask, 0]);
    session.endTransaction();
  }
  assert.equal(session.length, 4);
  // Simulate slow disk backup so taps 2 & 3 arrive while tap 1 is still awaiting backup.
  let releaseBackup;
  ui.hooks.persistDraft = () => new Promise(resolve => {
    events.push('backup');
    releaseBackup = () => resolve({ id: 'archived' });
  });
  const p1 = ui.onKey(key('z', { code: 'KeyZ', ctrlKey: true }));
  const p2 = ui.onKey(key('z', { code: 'KeyZ', ctrlKey: true }));
  const p3 = ui.onKey(key('z', { code: 'KeyZ', ctrlKey: true }));
  assert.equal(events.filter(e => e === 'backup').length, 1, 'burst only archives once');
  releaseBackup();
  await Promise.all([p1, p2, p3]);
  assert.equal(session.length, 1, 'all 3 rapid Ctrl+Z taps undid');
  // Held Ctrl+Z (event.repeat: true) also works to undo the 4th step.
  ui.hooks.persistDraft = async () => ({ id: 'archived' });
  await ui.onKey(key('z', { code: 'KeyZ', ctrlKey: true, repeat: true }));
  assert.equal(session.length, 0, 'held repeat Ctrl+Z continues undoing');
  // Rapid Ctrl+Y redoes multiple steps cleanly.
  const r1 = ui.onKey(key('y', { code: 'KeyY', ctrlKey: true }));
  const r2 = ui.onKey(key('y', { code: 'KeyY', ctrlKey: true }));
  await Promise.all([r1, r2]);
  assert.equal(session.length, 2, 'rapid Ctrl+Y redid both steps');
});

test('12-05 numpad all-in-one 9-grid movement, fire chording, stepping, skip, playback and adopt', async () => {
  const { ui, session, paused } = editor([]);
  session.maps.length = 1;
  // 1) Numpad 9 writes up-right (9 = 1|8) in a single keypress even with NumLock off (key='PageUp').
  await ui.onKey(key('PageUp', { code: 'Numpad9' }));
  await ui.onKeyUp(key('PageUp', { code: 'Numpad9' }));
  assert.deepEqual(session.inputs, [[9, 0]]);
  assert.equal(session.frame, 1);

  // 2) Numpad 9 + Numpad + chord writes up-right + fire (25 = 1|8|16) in either press order.
  await ui.onKey(key('9', { code: 'Numpad9' }));
  await ui.onKey(key('+', { code: 'NumpadAdd' }));
  await ui.onKeyUp(key('9', { code: 'Numpad9' }));
  assert.equal(session.frame, 1, 'chord waits until both keys release');
  await ui.onKeyUp(key('+', { code: 'NumpadAdd' }));
  assert.deepEqual(session.inputs, [[9, 0], [25, 0]]);
  assert.equal(session.frame, 2);

  // Reverse press order (+ then 1 -> down-left 6 | fire 16 = 22).
  await ui.onKey(key('+', { code: 'NumpadAdd' }));
  await ui.onKey(key('1', { code: 'Numpad1' }));
  await ui.onKeyUp(key('+', { code: 'NumpadAdd' }));
  await ui.onKeyUp(key('1', { code: 'Numpad1' }));
  assert.deepEqual(session.inputs, [[9, 0], [25, 0], [22, 0]]);
  assert.equal(session.frame, 3);

  // 3) Numpad 5 writes explicit idle (0) and advances.
  await ui.onKey(key('5', { code: 'Numpad5' }));
  await ui.onKeyUp(key('5', { code: 'Numpad5' }));
  assert.deepEqual(session.inputs, [[9, 0], [25, 0], [22, 0], [0, 0]]);
  assert.equal(session.frame, 4);

  // 4) Numpad / steps backward WITHOUT toggling autoAdvance, while main Slash '/' toggles autoAdvance.
  ui.autoAdvance = true;
  await ui.onKey(key('/', { code: 'NumpadDivide' }));
  await ui.onKeyUp(key('/', { code: 'NumpadDivide' }));
  assert.equal(session.frame, 3);
  assert.equal(ui.autoAdvance, true, 'NumpadDivide must not toggle auto-step');
  await ui.onKey(key('/', { code: 'Slash' }));
  assert.equal(ui.autoAdvance, false, 'main Slash still toggles auto-step');
  ui.autoAdvance = true;

  // 5) Numpad * steps forward; Numpad . clears mousePad and writes an idle frame even with NumLock off (key='Delete').
  await ui.onKey(key('*', { code: 'NumpadMultiply' }));
  await ui.onKeyUp(key('*', { code: 'NumpadMultiply' }));
  assert.equal(session.frame, 4);
  ui.mousePad = [17, 0];
  await ui.onKey(key('Delete', { code: 'NumpadDecimal' }));
  await ui.onKeyUp(key('Delete', { code: 'NumpadDecimal' }));
  assert.equal(session.frame, 5);
  assert.deepEqual(session.inputs[4], [0, 0], 'NumpadDecimal skips with idle frame even when NumLock off');

  // 6) Numpad - toggles global playback.
  assert.equal(paused(), true);
  await ui.onKey(key('-', { code: 'NumpadSubtract' }));
  assert.equal(paused(), false);
  assert.equal(ui.playScope, 'global');
  await ui.onKey(key('-', { code: 'NumpadSubtract' }));
  assert.equal(paused(), true);

  // 7) NumpadEnter and safe main Enter adopt AI suggestion, while button-focused main Enter does not hijack the button.
  let adopted = 0;
  ui.applyCurrentSeatIntent = () => { adopted++; };
  await ui.onKey(key('Enter', { code: 'NumpadEnter' }));
  assert.equal(adopted, 1);
  await ui.onKey(key('Enter', { code: 'Enter' }));
  assert.equal(adopted, 2);
  const btn = new Element('button');
  btn.closest = sel => sel.includes('button') ? btn : null;
  const btnEnter = key('Enter', { code: 'Enter', target: btn });
  await ui.onKey(btnEnter);
  assert.equal(adopted, 2, 'main Enter on focused button leaves native activation intact');
  assert.equal(btnEnter.prevented, undefined);
});

test('12-05 quick-advance button updates between idle, step, next-round and next-map modes', () => {
  const { ui, session } = editor([[1, 0]]);
  session.maps.length = 1;
  const btn = ui.$('tas-quick-advance');
  btn.dataset = {};
  // Reviewing recorded frame 0 of length 1 -> step
  session.frame = 0;
  session.roundEnded = false;
  ui.refreshQuickAdvance();
  assert.equal(btn.dataset.mode, 'step');
  assert.match(btn.textContent, /下一帧/);
  // At pending tail (frame === length) -> idle
  session.frame = 1;
  ui.refreshQuickAdvance();
  assert.equal(btn.dataset.mode, 'idle');
  assert.match(btn.textContent, /空操作下一帧/);
  // Round settled on last map -> next-round
  session.roundEnded = true;
  ui.refreshQuickAdvance();
  assert.equal(btn.dataset.mode, 'next-round');
  assert.match(btn.textContent, /进入下一局/);
  // Round settled when next map already exists -> next-map
  session.maps.push({ id: 'map1', inputs: [], frame: 0 });
  ui.refreshQuickAdvance();
  assert.equal(btn.dataset.mode, 'next-map');
  assert.match(btn.textContent, /进入下一局/);
});

test('12-06 Plan 1: auto-step covers recorded frames in both toggle & overwrite modes, and holding Shift stays in place (including Windows Shift+Numpad)', async () => {
  const { ui, session } = editor([[1, 0], [2, 0], [4, 0]]);
  session.maps.length = 1;
  ui.autoAdvance = true;
  ui.frameOverwrite = false;

  // 1) Editing recorded frame 0 without Shift advances to frame 1.
  await ui.onKey(key('9', { code: 'Numpad9' }));
  await ui.onKeyUp(key('9', { code: 'Numpad9' }));
  assert.deepEqual(session.inputs[0], [9, 0]);
  assert.equal(session.frame, 1, 'auto-step advances recorded frame 0 -> 1');

  // 2) Holding Shift on keydown/keyup edits recorded frame 1 and stays on frame 1.
  await ui.onKey(key('ArrowRight', { shiftKey: true }));
  await ui.onKeyUp(key('ArrowRight', { shiftKey: true }));
  assert.deepEqual(session.inputs[1], [10, 0], 'toggle mode toggles bit 8 on top of bit 2');
  assert.equal(session.frame, 1, 'holding Shift keeps cursor on frame 1');

  // 3) Pressing Shift only before release also holds on the current frame.
  await ui.onKey(key(' ', { code: 'Space' }));
  await ui.onKeyUp(key(' ', { code: 'Space', shiftKey: true }));
  assert.deepEqual(session.inputs[1], [26, 0]);
  assert.equal(session.frame, 1, 'Shift held at release prevents stepping');

  // 4) Windows Shift+Numpad with NumLock ON (synthetic Shift-up: shiftKey=false, NumLock=true, key='PageUp').
  const numLockEvent = {
    code: 'Numpad9',
    shiftKey: false,
    getModifierState: (mod) => mod === 'NumLock',
  };
  await ui.onKey(key('PageUp', numLockEvent));
  await ui.onKeyUp(key('PageUp', numLockEvent));
  assert.deepEqual(session.inputs[1], [25, 0], 'Numpad9 replaces move bits while preserving fire bit');
  assert.equal(session.frame, 1, 'Windows NumLock+Shift+Numpad holds on frame 1');

  // 5) Shift+Delete clears frame 1 without stepping; plain Delete clears and steps to frame 2.
  await ui.onKey(key('Delete', { code: 'Delete', shiftKey: true }));
  assert.deepEqual(session.inputs[1], [0, 0]);
  assert.equal(session.frame, 1, 'Shift+Delete stays on frame 1');
  await ui.onKey(key('Delete', { code: 'Delete' }));
  assert.equal(session.frame, 2, 'plain Delete advances to frame 2');

  // 6) Shift+Enter adopts AI without stepping; plain NumpadEnter adopts and steps.
  let lastAdoptOpts = null;
  ui.applyCurrentSeatIntent = (opts) => { lastAdoptOpts = opts; };
  await ui.onKey(key('Enter', { code: 'NumpadEnter', shiftKey: true }));
  assert.equal(lastAdoptOpts?.holdFrame, true);
  await ui.onKey(key('Enter', { code: 'NumpadEnter' }));
  assert.equal(lastAdoptOpts?.holdFrame, false);

  // 7) Ctrl+Delete triggers truncateFromCurrentFrame; when a ghost exists on the pending row,
  //    Shift+Enter adopts the greyed ghost action instead of falling back to AI.
  let truncated = 0, ghostAdopted = 0;
  ui.truncateFromCurrentFrame = () => { truncated++; return 1; };
  await ui.onKey(key('Delete', { code: 'Delete', ctrlKey: true }));
  assert.equal(truncated, 1, 'Ctrl+Delete trims frames from cursor');
  session.frame = session.length;
  session.ghostInputAt = () => [25, 0];
  ui.applySeatGhost = () => { ghostAdopted++; return true; };
  await ui.onKey(key('Enter', { code: 'Enter', shiftKey: true }));
  assert.equal(ghostAdopted, 1, 'Shift+Enter adopts greyed ghost action when ghost exists');
  await ui.onKey(key('Enter', { code: 'NumpadEnter', shiftKey: true, repeat: true }));
  assert.equal(ghostAdopted, 2, 'holding Shift+NumpadEnter repeats ghost adoption');
});

test('12-06 Wave 9: history() uses inert seeking freeze instead of flashing controls disabled, and clears cleanly', async () => {
  const { ui, session } = editor([]);
  session.maps.length = 1;
  session.beginTransaction('edit');
  session.step([9, 0]);
  session.endTransaction();
  const snapshots = [];
  ui.refresh = () => { snapshots.push({ busy: ui.busy, seeking: !!ui.seeking }); };
  await ui.history('undo');
  assert.equal(session.length, 0);
  // Every busy refresh during history must have seeking=true (inert freeze, never :disabled flicker!).
  assert.ok(snapshots.some(s => s.busy && s.seeking), 'history freezes via seeking/inert while running');
  assert.ok(snapshots.every(s => !s.busy || s.seeking), 'history never refreshes busy without seeking');
  assert.deepEqual(snapshots.at(-1), { busy: false, seeking: false }, 'final paint restores interactive state cleanly');
});

test('12-10 deferRefresh history skips per-step refresh/autoSave/intentWake and flushes once after burst', async () => {
  const { ui, session } = editor([]);
  session.maps.length = 1;
  for (let i = 0; i < 4; i++) {
    session.beginTransaction(`edit-${i}`);
    session.step([1 << (i % 4), 0]);
    session.endTransaction();
  }
  let refreshes = 0;
  let saves = 0;
  let wakes = 0;
  ui.refresh = () => { refreshes++; };
  ui.autoSave = () => { saves++; };
  ui.hooks.intentWake = () => { wakes++; };

  // A direct deferred step performs zero repaints, saves, or intent wakes.
  await ui.history('undo', { skipBackup: true, deferRefresh: true });
  assert.equal(session.length, 3);
  assert.equal(refreshes, 0, 'deferred step skips per-step refresh');
  assert.equal(saves, 0, 'deferred step skips per-step autoSave');
  assert.equal(wakes, 0, 'deferred step skips per-step intentWake');

  // Draining a 3-step burst saves once and wakes intent once at the end.
  ui._historyQueue = ['undo', 'undo', 'undo'];
  await ui._drainHistoryQueue();
  assert.equal(session.length, 0);
  assert.equal(saves, 1, 'burst flushes autoSave exactly once');
  assert.equal(wakes, 1, 'burst wakes advisory worker exactly once');
  assert.ok(refreshes >= 1 && refreshes <= 2, `burst repaints minimally (got ${refreshes})`);
});

test('12-10 Shift+I toggles assist-render independently of intent and honors rebinding', async () => {
  const { ui } = editor([[1, 0]]);
  ui.assist = { enabled: true, render: true, mode: 'frame', sources: ['follow', 'follow'], surfaces: { pad: true, timeline: true, canvas: true, score: true } };
  let toggled = 0;
  ui.setAssistRender = (next) => { toggled++; ui.assist.render = next; };
  ui.hotkeys().replaceCode('assist-render', 'KeyI', 'KeyU');

  // Old Shift+I no longer toggles assist-render; new Shift+U does!
  await ui.onKey(key('I', { code: 'KeyI', shiftKey: true }));
  assert.equal(toggled, 0, 'old Shift+I is released after rebind');
  await ui.onKey(key('U', { code: 'KeyU', shiftKey: true }));
  assert.equal(toggled, 1, 'rebound Shift+U toggles assist-render');
  assert.equal(ui.assist.render, false);
});

test('12-10 setSession defaults editSeat to the human player for Play-mode recordings', () => {
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    active: false,
    assist: { enabled: false, mode: 'frame', rolloutAnchor: 'first_diff', sources: ['follow', 'follow'] },
    hooks: {},
    finishMiddleTimelineScroll() {},
    stopRecording() {},
    clearKeyboard() {},
    syncAssistSourceSelect() {},
    syncGeneratorPickers() {},
    afterSeek() {},
    $: () => ({}),
  });
  ui.setSession({ config: { controllers: ['hybrid', 'manual'] }, roles: ['black', 'red'] });
  assert.equal(ui.editSeat, 1, 'Play recording (Black Hybrid vs Red Player) focuses seat 1 (Red Player)');
  ui.setSession({ config: { controllers: ['manual', 'hybrid'] }, roles: ['red', 'black'] });
  assert.equal(ui.editSeat, 0, 'Standard TAS project focuses seat 0 (Red Player)');
});

test('12-10 applyControllers loads unloaded models in background without blocking the timeline', async () => {
  const { ui, session } = editor([[1, 0]]);
  session.config.controllers = ['manual', 'hybrid'];
  let appliedControllers = null;
  session.setControllersAtCursor = (next) => { appliedControllers = [...next]; session.config.controllers = [...next]; };
  let releaseLoad;
  let loaded = false;
  ui.$('tas-controller-0').value = 'manual';
  ui.$('tas-controller-1').value = 't05';
  ui.hooks.hasUnloadedControllers = (ids) => !loaded && ids.includes('t05');
  ui.hooks.preloadControllers = () => new Promise(resolve => { releaseLoad = () => { loaded = true; resolve(); }; });

  await ui.applyControllers();
  assert.equal(ui.busy, false, 'editor stays unlocked while model downloads in background');
  assert.equal(appliedControllers, null, 'controller switch waits until download completes');

  releaseLoad();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(appliedControllers, ['manual', 't05'], 'controller auto-applies once background download completes');
  assert.equal(ui.busy, false);
});

test('12-15 numpad 4 and all numpad keys stay isolated from custom Arrow/Digit bindings, IME Process, sliders and Ctrl+Delete', async () => {
  const { ui, session } = editor([[1, 0], [2, 0]]);
  session.maps.length = 1;
  session.frame = 2; // Tail frame 2 so any accidental step-back would jump to frame 1!
  ui.keymap = new TasKeymap(null);
  ui.keymap.setCodes('step-back', ['ArrowLeft', 'Digit4']);
  ui.keymap.setCodes('step-forward', ['ArrowRight', 'Digit6']);
  ui.keymap.setCodes('auto-advance', []);

  // 1) Numpad4 with NumLock ON (key='4'): must write left (4) and advance 2 -> 3, NOT step back!
  await ui.onKey(key('4', { code: 'Numpad4', getModifierState: m => m === 'NumLock' }));
  await ui.onKeyUp(key('4', { code: 'Numpad4', getModifierState: m => m === 'NumLock' }));
  assert.deepEqual(session.inputs[2], [4, 0]);
  assert.equal(session.frame, 3, 'Numpad4 with NumLock ON must advance, never step back');

  // 2) Numpad4 with NumLock OFF (key='ArrowLeft'): must write left (4) and advance 3 -> 4, NOT trigger ArrowLeft step-back!
  await ui.onKey(key('ArrowLeft', { code: 'Numpad4', getModifierState: () => false }));
  await ui.onKeyUp(key('ArrowLeft', { code: 'Numpad4', getModifierState: () => false }));
  assert.deepEqual(session.inputs[3], [4, 0]);
  assert.equal(session.frame, 4, 'Numpad4 with NumLock OFF must write left, never trigger ArrowLeft step-back');

  // 3) Numpad4 under Chinese IME (key='Process', NumLock ON, no Shift): must still auto-advance 4 -> 5!
  await ui.onKey(key('Process', { code: 'Numpad4', isComposing: true, getModifierState: m => m === 'NumLock' }));
  await ui.onKeyUp(key('Process', { code: 'Numpad4', getModifierState: m => m === 'NumLock' }));
  assert.deepEqual(session.inputs[4], [4, 0]);
  assert.equal(session.frame, 5, 'Chinese IME Process key must not falsely trigger Shift-hold');

  // 4) Windows Shift+Numpad4 with NumLock ON (shiftKey=false, NumLock=true, key='ArrowLeft'): stays on frame 5!
  const winShift4 = { code: 'Numpad4', shiftKey: false, getModifierState: m => m === 'NumLock' };
  await ui.onKey(key('ArrowLeft', winShift4));
  await ui.onKeyUp(key('ArrowLeft', winShift4));
  assert.deepEqual(session.inputs[5], [4, 0]);
  assert.equal(session.frame, 5, 'Windows Shift+Numpad4 edits in place without stepping back or forward');

  // 5) Numpad6 with NumLock OFF (key='ArrowRight'): writes right (8) and advances 5 -> 6, NOT ArrowRight step-forward!
  await ui.onKey(key('ArrowRight', { code: 'Numpad6', getModifierState: () => false }));
  await ui.onKeyUp(key('ArrowRight', { code: 'Numpad6', getModifierState: () => false }));
  assert.deepEqual(session.inputs[5], [8, 0]);
  assert.equal(session.frame, 6);

  // 6) Actual ArrowLeft still triggers custom step-back (6 -> 5)!
  await ui.onKey(key('ArrowLeft', { code: 'ArrowLeft' }));
  await ui.onKeyUp(key('ArrowLeft', { code: 'ArrowLeft' }));
  assert.equal(session.frame, 5, 'real ArrowLeft still triggers custom step-back');

  // 7) Ctrl+NumpadDecimal with NumLock OFF (key='Delete') must NOT truncate frames!
  let truncated = 0;
  ui.truncateFromCurrentFrame = () => { truncated++; return 1; };
  await ui.onKey(key('Delete', { code: 'NumpadDecimal', ctrlKey: true }));
  assert.equal(truncated, 0, 'Ctrl+NumpadDecimal must not invoke Ctrl+Delete truncation');

  // 8) Unbound auto-advance (Slash=[]) does not toggle on Slash, while NumpadDivide still steps back (5 -> 4).
  ui.autoAdvance = true;
  await ui.onKey(key('/', { code: 'Slash' }));
  assert.equal(ui.autoAdvance, true, 'unbound Slash must not toggle auto-advance');
  await ui.onKey(key('/', { code: 'NumpadDivide' }));
  await ui.onKeyUp(key('/', { code: 'NumpadDivide' }));
  assert.equal(session.frame, 4, 'NumpadDivide still steps back cleanly');

  // 9) Range slider focused during playback must not swallow Numpad4 (NumLock OFF)!
  ui.hooks.pause(false);
  const slider = new Element('input');
  slider.id = 'tas-round-range';
  slider.type = 'range';
  slider.closest = selector => selector === '[data-tas-zone]' ? { dataset: { tasZone: 'timeline' } } : null;
  await ui.onKey(key('ArrowLeft', { code: 'Numpad4', target: slider, getModifierState: () => false }));
  await ui.onKeyUp(key('ArrowLeft', { code: 'Numpad4', target: slider, getModifierState: () => false }));
  assert.deepEqual(session.inputs[4], [4, 0], 'Numpad4 stops playback and writes left even from focused range slider');
});
