import assert from 'node:assert/strict';
import test from 'node:test';
import { pickerMarkup, pickerPopupWidth } from '../src/themed-picker.js';

test('the shared picker keeps value, theme, disabled options and escapes labels', () => {
  const markup = pickerMarkup({
    id: 'slot', label: '<slot>', compact: true, theme: 'red', value: '2',
    options: [{ value: '1', label: 'one' }, { value: '2', label: 'two', disabled: true }],
  });
  assert.match(markup, /role-red/);
  assert.match(markup, /picker-compact/);
  assert.match(markup, /&lt;slot&gt;/);
  assert.match(markup, /<option value="2" selected disabled>/);
  assert.match(markup, /<span>two<\/span>/);
  assert.match(markup, /aria-haspopup="listbox"/);
});

test('an empty picker reports an error instead of rendering an inert control', () => {
  assert.throws(() => pickerMarkup({ id: 'empty', label: 'empty', options: [] }), /at least one/);
});

test('popup right-aligns to the trigger and only compromises near viewport edges', () => {
  assert.deepEqual(pickerPopupWidth(295, 222, 1280), { left: 73, width: 222 });
  assert.deepEqual(pickerPopupWidth(100, 222, 1280), { left: 8, width: 222 });
  assert.deepEqual(pickerPopupWidth(1278, 222, 1280), { left: 1050, width: 222 });
  assert.deepEqual(pickerPopupWidth(118, 222, 120), { left: 8, width: 104 });
});
