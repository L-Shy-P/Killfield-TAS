/** Custom key bindings: defaults, rebinding, conflicts and persistence. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TasKeymap, KEY_ACTIONS, DEFAULT_KEYMAP, isBindableCode, isPhysicalCode, isReservedNumpadCode, codeLabel, keyForCode,
} from '../src/tas-keymap.js';
import { Keyboard } from '../src/input.js';

function memoryStorage(initial) {
  const data = new Map(initial ? Object.entries(initial) : []);
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
    snapshot: () => Object.fromEntries(data),
  };
}

test('the default keymap reproduces the shipped shortcuts exactly', () => {
  const keymap = new TasKeymap(memoryStorage());
  for (const action of KEY_ACTIONS) {
    assert.deepEqual(keymap.codesFor(action.id), action.codes, `${action.id} keeps its default keys`);
    assert.equal(keymap.isCustom(action.id), false);
  }
  // The editor must behave identically to the hard-coded version out of the box.
  assert.equal(keymap.actionForCode('KeyJ'), 'record');
  assert.equal(keymap.actionForCode('KeyX'), 'seat');
  assert.equal(keymap.actionForCode('KeyQ'), 'prev-map');
  assert.equal(keymap.actionForCode('KeyE'), 'next-map');
  assert.equal(keymap.actionForCode('KeyG'), 'playback');
  assert.equal(keymap.actionForCode('KeyF'), 'fullscreen');
  assert.equal(keymap.actionForCode('KeyI'), 'intent');
  assert.equal(keymap.actionForCode('Slash'), 'auto-advance');
  assert.equal(keymap.actionForCode('Comma'), 'step-back');
  assert.equal(keymap.actionForCode('Period'), 'step-forward');
  assert.equal(keymap.moveBitFor('KeyW'), 1);
  assert.equal(keymap.moveBitFor('ArrowUp'), 1);
  assert.equal(keymap.moveBitFor('KeyS'), 2);
  assert.equal(keymap.moveBitFor('KeyA'), 4);
  assert.equal(keymap.moveBitFor('KeyD'), 8);
  assert.equal(keymap.moveBitFor('Space'), 16);
  assert.equal(keymap.moveBitFor('NumpadAdd'), 16);
  assert.equal(keymap.moveBitFor('KeyZ'), 0, 'unbound keys drive nothing');
  assert.deepEqual(keymap.conflicts(), []);
});

test('rebinding one action leaves the others untouched', () => {
  const keymap = new TasKeymap(memoryStorage());
  assert.deepEqual(keymap.setCodes('record', ['KeyK']), { ok: true });
  assert.equal(keymap.actionForCode('KeyK'), 'record');
  assert.equal(keymap.actionForCode('KeyJ'), null, 'the old key is released');
  assert.equal(keymap.actionForCode('KeyX'), 'seat', 'other actions are unaffected');
  assert.equal(keymap.isCustom('record'), true);
  assert.deepEqual(keymap.codesFor('record'), ['KeyK']);
});

test('a driving action keeps its bit after being rebound', () => {
  const keymap = new TasKeymap(memoryStorage());
  keymap.setCodes('forward', ['KeyU']);
  assert.equal(keymap.moveBitFor('KeyU'), 1);
  assert.equal(keymap.moveBitFor('KeyW'), 0);
  // Rebinding must not restructure the action table itself.
  assert.deepEqual(keymap.codesFor('reverse'), ['KeyS', 'ArrowDown']);
});

test('an action can be unbound by removing its last key and persists across reload', () => {
  const storage = memoryStorage();
  const keymap = new TasKeymap(storage);
  assert.deepEqual(keymap.removeCode('record', 'KeyJ'), { ok: true });
  assert.deepEqual(keymap.codesFor('record'), []);
  assert.equal(keymap.isCustom('record'), true);
  assert.equal(keymap.resolve('KeyJ', 'j'), null, 'unbound action never triggers');

  // Unbinding an action with legacy aliases (like step-back '<') also suppresses fallbacks.
  assert.deepEqual(keymap.removeCode('step-back', 'Comma'), { ok: true });
  assert.equal(keymap.resolve(undefined, '<'), null);
  assert.equal(keymap.legacyKeysFor('step-back').size, 0);

  // Reloading from storage preserves the intentional empty binding.
  const reloaded = new TasKeymap(storage);
  assert.deepEqual(reloaded.codesFor('record'), []);
  assert.equal(reloaded.isCustom('record'), true);

  // With two keys, removing one leaves the other; restoring defaults clears custom flag.
  keymap.setCodes('forward', ['KeyW', 'ArrowUp']);
  keymap.removeCode('forward', 'ArrowUp');
  assert.deepEqual(keymap.codesFor('forward'), ['KeyW']);
  keymap.setCodes('forward', ['KeyW', 'ArrowUp']);
  assert.equal(keymap.isCustom('forward'), false);
});

test('modifiers, Esc and duplicates are refused', () => {
  const keymap = new TasKeymap(memoryStorage());
  for (const code of ['ShiftLeft', 'ControlRight', 'AltLeft', 'MetaLeft', 'Escape', 'Tab', 'CapsLock']) {
    assert.equal(isBindableCode(code), false, `${code} is reserved`);
    assert.equal(keymap.addCode('record', code).ok, false);
  }
  assert.equal(isBindableCode('KeyK'), true);
  keymap.setCodes('record', ['KeyK']);
  assert.deepEqual(keymap.addCode('record', 'KeyK'), { ok: false, reason: 'duplicate' });
  assert.deepEqual(keymap.addCode('record', 'KeyL'), { ok: true });
  assert.deepEqual(keymap.codesFor('record'), ['KeyK', 'KeyL']);
});

test('conflicts name both owners and stay deterministic', () => {
  const keymap = new TasKeymap(memoryStorage());
  // Deliberately collide the record key with the seat key.
  keymap.setCodes('record', ['KeyX']);
  const conflicts = keymap.conflicts();
  assert.equal(conflicts.length, 1);
  const [code, owners] = conflicts[0];
  assert.equal(code, 'KeyX');
  assert.deepEqual(owners, ['record', 'seat'], 'reported in action-table order');
  // Dispatch resolves the same way every time: the first action wins.
  assert.equal(keymap.actionForCode('KeyX'), 'record');
});

test('Shift-distinguished shortcuts are not conflicts', () => {
  const keymap = new TasKeymap(memoryStorage());
  // intent and assist-render share KeyI by design; Shift is the discriminator.
  assert.deepEqual(keymap.codesFor('intent'), ['KeyI']);
  assert.deepEqual(keymap.codesFor('assist-render'), ['KeyI']);
  assert.deepEqual(keymap.conflicts(), [], 'a shared key with a modifier is not a clash');
  assert.equal(keymap.actionForCode('KeyI'), 'intent', 'the plain key goes to the base action');
});

test('bindings persist and reload, and a corrupt stored value is ignored', () => {
  const storage = memoryStorage();
  const first = new TasKeymap(storage);
  first.setCodes('record', ['KeyK']);
  first.setCodes('fire', ['KeyJ']);

  const second = new TasKeymap(storage);
  assert.deepEqual(second.codesFor('record'), ['KeyK']);
  assert.deepEqual(second.codesFor('fire'), ['KeyJ']);
  assert.equal(second.moveBitFor('KeyJ'), 16);

  const broken = memoryStorage({ 'killfield-tas-keymap-v1': '{not json' });
  assert.deepEqual(new TasKeymap(broken).codesFor('record'), ['KeyJ'], 'falls back to defaults');

  // Unknown actions and non-bindable stored codes are filtered out.
  const junk = memoryStorage({ 'killfield-tas-keymap-v1': JSON.stringify({ nope: ['KeyA'], record: ['ShiftLeft'] }) });
  const third = new TasKeymap(junk);
  assert.deepEqual(third.codesFor('record'), ['KeyJ']);
  assert.equal(third.isCustom('record'), false);
});

test('reset restores defaults and clears stored preferences', () => {
  const storage = memoryStorage();
  const keymap = new TasKeymap(storage);
  keymap.setCodes('record', ['KeyK']);
  keymap.setCodes('seat', ['KeyL']);
  assert.equal(keymap.resetAction('record'), true);
  assert.deepEqual(keymap.codesFor('record'), ['KeyJ']);
  assert.deepEqual(keymap.codesFor('seat'), ['KeyL'], 'the other rebind survives');
  assert.equal(keymap.resetAll(), true);
  assert.deepEqual(keymap.codesFor('seat'), ['KeyX']);
  assert.equal(keymap.custom.size, 0);
  assert.deepEqual(storage.snapshot(), {}, 'the preference key is removed once nothing is custom');
});

test('change listeners fire on every write', () => {
  const keymap = new TasKeymap(memoryStorage());
  let count = 0;
  const off = keymap.onChange(() => { count++; });
  keymap.setCodes('record', ['KeyK']);
  keymap.setCodes('record', ['KeyL']);
  keymap.setCodes('record', ['KeyL', 'KeyM']);
  keymap.removeCode('record', 'KeyM');
  assert.equal(count, 4);
  off();
  keymap.setCodes('record', ['KeyN']);
  assert.equal(count, 4, 'unsubscribed listeners stop firing');
});

test('events without a code still resolve through the key spelling', () => {
  const keymap = new TasKeymap(memoryStorage());
  assert.equal(keymap.resolve(undefined, 'j'), 'record');
  assert.equal(keymap.resolve(undefined, ','), 'step-back');
  assert.equal(keymap.resolve(undefined, '.'), 'step-forward');
  assert.equal(keymap.resolve(undefined, ' '), 'fire');
  // A custom binding is reachable by both spellings.
  keymap.setCodes('record', ['KeyK']);
  assert.equal(keymap.resolve('KeyK', 'k'), 'record');
  assert.equal(keymap.resolve(undefined, 'k'), 'record');
  // Synthetic IME punctuation keeps working because the defaults stay known.
  assert.equal(keymap.legacyKeysFor('step-back').has('<'), true);
});

test('labels stay readable for every default code', () => {
  assert.equal(codeLabel('KeyW'), 'W');
  assert.equal(codeLabel('ArrowUp'), '↑');
  // The ten-key pad and the space bar must read as themselves, not "Num Add".
  assert.equal(codeLabel('Space'), 'Space');
  assert.equal(codeLabel('Space', 'zh'), '空格');
  assert.equal(codeLabel('NumpadAdd'), 'NUM +');
  assert.equal(codeLabel('NumpadAdd', 'zh'), '小键盘+');
  assert.equal(codeLabel('NumpadSubtract', 'zh'), '小键盘−');
  assert.equal(codeLabel('Numpad5', 'zh'), '小键盘5');
  assert.equal(keyForCode('KeyW'), 'w');
  assert.equal(keyForCode('Space'), ' ');
  // Every default in the table must survive a label round-trip, in both languages.
  for (const action of KEY_ACTIONS) {
    for (const code of action.codes) {
      assert.notEqual(codeLabel(code), '—', `${code} has a label`);
      assert.notEqual(codeLabel(code, 'zh'), '—', `${code} has a Chinese label`);
      assert.ok(!/Add|Subtract|Multiply|Divide/.test(codeLabel(code, 'zh')), `${code} avoids raw code words`);
    }
  }
  assert.deepEqual(Object.keys(DEFAULT_KEYMAP).sort(), KEY_ACTIONS.map(a => a.id).sort());
});

test('replaceCode replaces one key in place, rejects duplicates/invalid codes, and detects conflicts', () => {
  const keymap = new TasKeymap(memoryStorage());
  assert.deepEqual(keymap.codesFor('forward'), ['KeyW', 'ArrowUp']);
  const ok = keymap.replaceCode('forward', 'KeyW', 'KeyI');
  assert.equal(ok.ok, true);
  assert.deepEqual(keymap.codesFor('forward'), ['KeyI', 'ArrowUp'], 'keeps slot order');
  assert.equal(keymap.isCustom('forward'), true);

  // Replacing with an already-bound key on the same action is refused as duplicate.
  assert.deepEqual(keymap.replaceCode('forward', 'KeyI', 'ArrowUp'), { ok: false, reason: 'duplicate' });
  // Replacing with itself is a harmless no-op success.
  assert.deepEqual(keymap.replaceCode('forward', 'KeyI', 'KeyI'), { ok: true, unchanged: true });
  // Modifiers/Esc/Tab are refused.
  assert.deepEqual(keymap.replaceCode('forward', 'KeyI', 'Escape'), { ok: false, reason: 'unbindable' });
  assert.deepEqual(keymap.replaceCode('forward', 'KeyI', 'ShiftLeft'), { ok: false, reason: 'unbindable' });

  // Conflict detection flags both owners cleanly.
  keymap.replaceCode('record', 'KeyJ', 'KeyI');
  assert.equal(keymap.isCodeConflicting('forward', 'KeyI'), true);
  assert.equal(keymap.isCodeConflicting('record', 'KeyI'), true);
  assert.equal(keymap.isCodeConflicting('forward', 'ArrowUp'), false);
  assert.equal(keymap.matchesAction('record', 'KeyI', 'i'), true);
  assert.equal(keymap.matchesAction('record', 'KeyJ', 'j'), false);
  assert.match(keymap.formatActionKeys('assist-render', 'zh'), /Shift\+I/);
});

test('Play/Watch Keyboard honors custom TasKeymap bindings for driving, fire and hotkeys', () => {
  const keymap = new TasKeymap(memoryStorage());
  keymap.setCodes('forward', ['KeyI']);
  keymap.setCodes('fire', ['KeyK']);
  keymap.setCodes('playback', ['KeyP']);
  keymap.setCodes('fullscreen', ['KeyV']);
  keymap.setCodes('record', ['KeyO']);

  const listeners = new Map();
  const target = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  const actions = [];
  let now = 0;
  const kb = new Keyboard(target, () => now, { keymap });
  kb.onPause = () => actions.push('pause');
  kb.onFullscreen = () => actions.push('fullscreen');
  kb.onRecord = () => actions.push('record');
  const fireEvt = (type, code, key = '') => {
    now += 10;
    const ev = { code, key, altKey: false, ctrlKey: false, metaKey: false, repeat: false, target: {}, preventDefault() {} };
    listeners.get(type)?.(ev);
  };

  // Rebound forward (KeyI) drives forward; old KeyW is released!
  fireEvt('keydown', 'KeyW', 'w');
  assert.equal(kb.sampleStrengths().forward, 0, 'old KeyW no longer drives forward');
  fireEvt('keydown', 'KeyI', 'i');
  assert.equal(kb.sampleStrengths().forward, 1, 'custom KeyI drives forward');
  fireEvt('keyup', 'KeyI', 'i');
  assert.equal(kb.sampleStrengths().forward, 0);

  // Rebound fire (KeyK) fires!
  fireEvt('keydown', 'KeyK', 'k');
  assert.equal(kb.sampleStrengths().fire, 1, 'custom KeyK fires');
  fireEvt('keyup', 'KeyK', 'k');
  assert.equal(kb.sampleStrengths().fire, 0);

  // Rebound playback / fullscreen / record hotkeys route cleanly.
  fireEvt('keydown', 'KeyP', 'p');
  fireEvt('keydown', 'KeyV', 'v');
  fireEvt('keydown', 'KeyO', 'o');
  assert.deepEqual(actions, ['pause', 'fullscreen', 'record']);
  kb.dispose?.();
});

test('physical codes never bleed across Numpad, Arrow, Digit or punctuation keys and auto-heal reserved numpad bindings', () => {
  const storage = memoryStorage({
    'killfield-tas-keymap-v1': JSON.stringify({
      'step-back': ['Numpad4'],
      'step-forward': ['ArrowRight', 'Digit6'],
      'prev-map': ['Home', 'Digit7'],
      'next-map': ['End', 'Digit1'],
    }),
  });
  const keymap = new TasKeymap(storage);
  // Corrupted Numpad4 binding on step-back auto-heals back to shipped Comma default.
  assert.deepEqual(keymap.codesFor('step-back'), ['Comma']);
  // Reserved all-in-one numpad keys cannot be bound, while NumpadAdd (+) and Numpad0 stay bindable.
  assert.equal(isReservedNumpadCode('Numpad4'), true);
  assert.equal(isBindableCode('Numpad4'), false);
  assert.equal(isBindableCode('NumpadDivide'), false);
  assert.equal(isBindableCode('NumpadDecimal'), false);
  assert.equal(isBindableCode('NumpadEnter'), false);
  assert.equal(isBindableCode('NumpadAdd'), true);
  assert.equal(isBindableCode('Numpad0'), true);
  assert.equal(isPhysicalCode('Numpad4'), true);
  assert.equal(isPhysicalCode('w'), false);

  // Even when step-back is bound to ArrowLeft + Digit4, Numpad4 MUST NOT resolve to step-back!
  keymap.setCodes('step-back', ['ArrowLeft', 'Digit4']);
  assert.equal(keymap.resolve('ArrowLeft', 'ArrowLeft'), 'step-back');
  assert.equal(keymap.resolve('Digit4', '4'), 'step-back');
  assert.equal(keymap.resolve('Numpad4', 'ArrowLeft'), null, 'Numpad4 with NumLock off never triggers ArrowLeft step-back');
  assert.equal(keymap.resolve('Numpad4', '4'), null, 'Numpad4 with NumLock on never triggers Digit4 step-back');
  assert.equal(keymap.matchesAction('step-back', 'Numpad4', 'ArrowLeft'), false);
  assert.equal(keymap.resolve('Numpad6', 'ArrowRight'), null, 'Numpad6 never triggers ArrowRight step-forward');
  assert.equal(keymap.resolve('Numpad6', '6'), null, 'Numpad6 never triggers Digit6 step-forward');
  assert.equal(keymap.resolve('Numpad7', 'Home'), null);
  assert.equal(keymap.resolve('Numpad1', 'End'), null);
  assert.equal(keymap.resolve('NumpadDivide', '/'), null, 'NumpadDivide never bleeds into Slash auto-advance');
  assert.equal(keymap.resolve('NumpadDecimal', '.'), null, 'NumpadDecimal never bleeds into Period step-forward');
  assert.equal(keymap.resolve('NumpadDecimal', 'Delete'), null);
});

test('Play Keyboard supports full Numpad 1-9 9-grid driving with NumLock ON and OFF without hotkey bleed', () => {
  const keymap = new TasKeymap(memoryStorage());
  keymap.setCodes('playback', ['ArrowLeft', 'Digit4']);
  const listeners = new Map();
  const target = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  let pausedCalls = 0;
  let now = 0;
  const kb = new Keyboard(target, () => now, { keymap });
  kb.onPause = () => { pausedCalls++; };
  const fireEvt = (type, code, key) => {
    now += 10;
    const ev = { code, key, altKey: false, ctrlKey: false, metaKey: false, repeat: false, target: {}, preventDefault() { this.prevented = true; } };
    listeners.get(type)?.(ev);
    return ev;
  };

  // Numpad4 with NumLock OFF (key='ArrowLeft') turns left and does NOT trigger ArrowLeft pause!
  const down4 = fireEvt('keydown', 'Numpad4', 'ArrowLeft');
  assert.equal(down4.prevented, true);
  assert.equal(pausedCalls, 0);
  assert.equal(kb.sampleStrengths().turnLeft, 1);
  // Release even if NumLock toggled mid-hold (key='4') -> still releases cleanly by physical code!
  fireEvt('keyup', 'Numpad4', '4');
  assert.equal(kb.sampleStrengths().turnLeft, 0);

  // Numpad9 drives forward + turnRight in both NumLock ON and OFF.
  fireEvt('keydown', 'Numpad9', 'PageUp');
  assert.equal(kb.sampleStrengths().forward, 1);
  assert.equal(kb.sampleStrengths().turnRight, 1);
  fireEvt('keyup', 'Numpad9', '9');
  assert.equal(kb.sampleStrengths().forward, 0);
  assert.equal(kb.sampleStrengths().turnRight, 0);
});
