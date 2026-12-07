/** Custom key bindings: defaults, rebinding, conflicts and persistence. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TasKeymap, KEY_ACTIONS, DEFAULT_KEYMAP, isBindableCode, codeLabel, keyForCode,
} from '../src/tas-keymap.js';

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

test('an action can never be left without a key', () => {
  const keymap = new TasKeymap(memoryStorage());
  assert.deepEqual(keymap.removeCode('record', 'KeyJ'), { ok: false, reason: 'last' });
  assert.deepEqual(keymap.codesFor('record'), ['KeyJ']);
  // With two keys, removing one is allowed.
  keymap.setCodes('forward', ['KeyW', 'ArrowUp']);
  keymap.removeCode('forward', 'ArrowUp');
  assert.deepEqual(keymap.codesFor('forward'), ['KeyW']);
  // Using the defaults again clears the custom flag instead of freezing a copy.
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
