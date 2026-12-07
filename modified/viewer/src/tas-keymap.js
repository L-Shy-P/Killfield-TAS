/** User-rebindable TAS editor keys.
 *
 *  Every action starts with the defaults the editor shipped with, and a binding
 *  is a plain list of `KeyboardEvent.code` values ("KeyW", "ArrowUp", "Slash").
 *  Custom bindings replace that list for the action, so a user can move a key
 *  off an action that conflicts with their muscle memory — and removing the last
 *  key of an action is rejected instead of silently disabling a feature.
 *
 *  Codes are used rather than `key` because a physical key keeps its meaning
 *  across layouts and IME state; `key` is only consulted as a fallback for
 *  synthetic events that carry no code.
 */

const STORAGE_KEY = 'killfield-tas-keymap-v1';

/** Groups only drive the settings dialog's section order. */
export const KEY_GROUPS = [
  { id: 'edit', zh: '编辑与录制', en: 'Editing & capture' },
  { id: 'view', zh: '播放与视图', en: 'Playback & view' },
  { id: 'drive', zh: '驾驶按键', en: 'Driving keys' },
];

/**
 * `codes` are the shipped defaults; `legacy` are extra `KeyboardEvent.key`
 * spellings accepted for the same action (native keypad, IME punctuation).
 * `bit` marks the five driving actions and carries their action-mask bit.
 */
export const KEY_ACTIONS = Object.freeze([
  { id: 'record', group: 'edit', zh: '开始 / 停止实时录制', en: 'Start / stop live recording', codes: ['KeyJ'] },
  { id: 'seat', group: 'edit', zh: '切换编辑方', en: 'Switch editing seat', codes: ['KeyX'] },
  { id: 'intent', group: 'edit', zh: '采纳 AI 建议', en: 'Adopt AI suggestion', codes: ['KeyI'] },
  { id: 'assist-render', group: 'edit', zh: '显示 / 隐藏辅助', en: 'Toggle assist overlay', codes: ['KeyI'], requiresShift: true },
  { id: 'auto-advance', group: 'edit', zh: '自动步进开关', en: 'Toggle auto-advance', codes: ['Slash'], legacy: ['/'] },
  { id: 'prev-map', group: 'edit', zh: '上一张地图', en: 'Previous map', codes: ['KeyQ'] },
  { id: 'next-map', group: 'edit', zh: '下一张地图', en: 'Next map', codes: ['KeyE'] },
  { id: 'playback', group: 'view', zh: '全局播放 / 暂停', en: 'Global play / pause', codes: ['KeyG'] },
  { id: 'fullscreen', group: 'view', zh: '全屏', en: 'Fullscreen', codes: ['KeyF'] },
  { id: 'step-back', group: 'view', zh: '后退一帧', en: 'Step back one frame', codes: ['Comma'], legacy: [',', '<'] },
  { id: 'step-forward', group: 'view', zh: '前进一帧', en: 'Step forward one frame', codes: ['Period'], legacy: ['.', '>'] },
  { id: 'forward', group: 'drive', zh: '前进', en: 'Forward', codes: ['KeyW', 'ArrowUp'], bit: 1 },
  { id: 'reverse', group: 'drive', zh: '后退', en: 'Reverse', codes: ['KeyS', 'ArrowDown'], bit: 2 },
  { id: 'left', group: 'drive', zh: '左转', en: 'Turn left', codes: ['KeyA', 'ArrowLeft'], bit: 4 },
  { id: 'right', group: 'drive', zh: '右转', en: 'Turn right', codes: ['KeyD', 'ArrowRight'], bit: 8 },
  { id: 'fire', group: 'drive', zh: '开火', en: 'Fire', codes: ['Space', 'NumpadAdd'], bit: 16 },
]);

const BY_ID = new Map(KEY_ACTIONS.map(action => [action.id, action]));

export function keyAction(id) { return BY_ID.get(id) ?? null; }

export function actionName(action, language) {
  if (!action) return '';
  return language === 'zh' ? action.zh : action.en;
}

/** Human label for a `KeyboardEvent.code`, independent of keyboard layout. */
export function codeLabel(code, language = 'en') {
  if (!code) return '—';
  const zh = language === 'zh';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) {
    // A ten-key pad reads far better with its own name than with "Num Add".
    const key = {
      Add: '+', Subtract: '−', Multiply: '×', Divide: '÷', Decimal: '.', Enter: '↵',
    }[code.slice(6)] ?? code.slice(6);
    return `${zh ? '小键盘' : 'NUM '}${key}`;
  }
  const named = {
    Space: zh ? '空格' : 'Space',
    Slash: '/', Comma: ',', Period: '.', Backslash: '\\', Semicolon: ';', Quote: "'", Backquote: '`',
    BracketLeft: '[', BracketRight: ']', Minus: '-', Equal: '=',
    Backspace: '⌫', Delete: 'Del', Tab: 'Tab', Enter: 'Enter', Escape: 'Esc',
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  };
  if (named[code]) return named[code];
  if (code.startsWith('Shift')) return 'Shift';
  if (code.startsWith('Control')) return 'Ctrl';
  if (code.startsWith('Alt')) return 'Alt';
  return code;
}

/** A code the keymap may take. Modifiers and bare modifier keys are refused so
 *  a binding can never swallow Ctrl/Meta combinations or lock a modifier on. */
export function isBindableCode(code) {
  if (!code || typeof code !== 'string') return false;
  if (['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight',
    'MetaLeft', 'MetaRight', 'CapsLock', 'Tab', 'Escape', 'ContextMenu'].includes(code)) return false;
  return true;
}

export class TasKeymap {
  constructor(storage = globalThis.localStorage) {
    this.storage = storage;
    /** actionId -> string[] of codes, only for actions the user changed. */
    this.custom = new Map();
    this.listeners = new Set();
    this._reverse = null;
    this.load();
  }

  load() {
    this.custom.clear();
    let raw = null;
    try { raw = this.storage?.getItem(STORAGE_KEY) ?? null; } catch { /* private mode */ }
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          for (const [id, codes] of Object.entries(parsed)) {
            if (!BY_ID.has(id) || !Array.isArray(codes)) continue;
            const clean = [...new Set(codes.filter(isBindableCode))];
            if (clean.length) this.custom.set(id, clean);
          }
        }
      } catch { /* ignore a corrupt preference */ }
    }
    this._reverse = null;
  }

  save() {
    try {
      if (!this.custom.size) this.storage?.removeItem?.(STORAGE_KEY);
      else this.storage?.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(this.custom)));
    } catch { /* optional */ }
    this._reverse = null;
    for (const listener of this.listeners) {
      try { listener(this); } catch (error) { console.error(error); }
    }
  }

  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Codes currently bound to an action, defaults included. */
  codesFor(id) {
    const custom = this.custom.get(id);
    if (custom) return custom;
    return BY_ID.get(id)?.codes ?? [];
  }

  /** `KeyboardEvent.key` spellings that should also trigger the action. The
   *  defaults stay available even after a rebind so punctuation typed through an
   *  IME keeps working; a custom code is also accepted by its `key` form. */
  legacyKeysFor(id) {
    const action = BY_ID.get(id);
    const legacy = new Set(action?.legacy ?? []);
    if (!this.custom.has(id)) for (const code of action?.codes ?? []) legacy.add(keyForCode(code));
    else for (const code of this.custom.get(id) ?? []) legacy.add(keyForCode(code));
    legacy.delete('');
    return legacy;
  }

  isCustom(id) { return this.custom.has(id); }

  /** Replace one action's bindings. An empty list is refused. */
  setCodes(id, codes) {
    if (!BY_ID.has(id)) return { ok: false, reason: 'unknown-action' };
    const clean = [...new Set((codes ?? []).filter(isBindableCode))];
    if (!clean.length) return { ok: false, reason: 'empty' };
    const defaults = BY_ID.get(id).codes;
    if (clean.length === defaults.length && clean.every((code, index) => code === defaults[index])) {
      this.custom.delete(id);
    } else {
      this.custom.set(id, clean);
    }
    this.save();
    return { ok: true };
  }

  addCode(id, code) {
    if (!isBindableCode(code)) return { ok: false, reason: 'unbindable' };
    const codes = this.codesFor(id);
    if (codes.includes(code)) return { ok: false, reason: 'duplicate' };
    return this.setCodes(id, [...codes, code]);
  }

  removeCode(id, code) {
    const codes = this.codesFor(id).filter(entry => entry !== code);
    if (!codes.length) return { ok: false, reason: 'last' };
    return this.setCodes(id, codes);
  }

  resetAction(id) {
    if (!this.custom.delete(id)) return false;
    this.save();
    return true;
  }

  resetAll() {
    if (!this.custom.size) return false;
    this.custom.clear();
    this.save();
    return true;
  }

  /** Every `[code, actionId[]]` that more than one action would answer.
   *  Actions marked `requiresShift` share their key deliberately — the Shift
   *  modifier is what separates them — so they never count as a conflict. */
  conflicts() {
    const owners = new Map();
    for (const action of KEY_ACTIONS) {
      if (action.requiresShift) continue;
      for (const code of this.codesFor(action.id)) {
        if (!owners.has(code)) owners.set(code, []);
        owners.get(code).push(action.id);
      }
    }
    return [...owners].filter(([, ids]) => ids.length > 1);
  }

  _buildReverse() {
    const map = new Map();
    // Sorted so a conflict always resolves the same way, which keeps tests and
    // muscle memory stable: the first action in KEY_ACTIONS order wins. The
    // Shift-distinguished actions are resolved inside their base action instead.
    for (const action of KEY_ACTIONS) {
      if (action.requiresShift) continue;
      for (const code of this.codesFor(action.id)) if (!map.has(code)) map.set(code, action.id);
    }
    this._reverse = map;
  }

  /** Action a physical key triggers, or null. */
  actionForCode(code) {
    if (!code) return null;
    if (!this._reverse) this._buildReverse();
    return this._reverse.get(code) ?? null;
  }

  /** Fallback for events without a usable code (synthetic tests, some IMEs). */
  actionForKey(key) {
    const normalized = normalizeKey(key);
    if (!normalized) return null;
    for (const action of KEY_ACTIONS) {
      if (this.legacyKeysFor(action.id).has(normalized)) return action.id;
    }
    return null;
  }

  /** Combined lookup: physical code first, then the `key` spelling. */
  resolve(code, key) {
    return this.actionForCode(code) ?? this.actionForKey(key);
  }

  /** Action-mask bit for a driving key, or 0 when the key drives nothing. */
  moveBitFor(code, key) {
    const id = this.resolve(code, key);
    if (!id) return 0;
    return BY_ID.get(id)?.bit ?? 0;
  }

  /** True when the physical key belongs to any action at all. This replaces the
   *  old "is this a known code" guard used to skip IME-composition events. */
  ownsCode(code) {
    return !!this.actionForCode(code);
  }
}

/** `KeyboardEvent.key` -> the lowercase spelling used by `legacy`. */
export function normalizeKey(key) {
  if (!key) return '';
  if (key === ' ') return ' ';
  return String(key).toLowerCase();
}

/** Best-effort `KeyboardEvent.key` for a code, used to accept both spellings. */
export function keyForCode(code) {
  if (!code) return '';
  if (code.startsWith('Key')) return code.slice(3).toLowerCase();
  if (code.startsWith('Digit')) return code.slice(5);
  const table = {
    Space: ' ', Slash: '/', Comma: ',', Period: '.', Semicolon: ';', Quote: "'",
    Backquote: '`', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
    Minus: '-', Equal: '=', Enter: 'enter', Backspace: 'backspace', Delete: 'delete',
    Tab: 'tab', Escape: 'escape', NumpadAdd: '+', NumpadSubtract: '-',
    NumpadMultiply: '*', NumpadDivide: '/', NumpadDecimal: '.', NumpadEnter: 'enter',
    ArrowUp: 'arrowup', ArrowDown: 'arrowdown', ArrowLeft: 'arrowleft', ArrowRight: 'arrowright',
  };
  if (table[code]) return table[code];
  if (code.startsWith('Numpad')) return code.slice(6);
  return '';
}

export const DEFAULT_KEYMAP = Object.freeze(
  Object.fromEntries(KEY_ACTIONS.map(action => [action.id, [...action.codes]])),
);
