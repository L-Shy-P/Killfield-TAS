/** Original Killfield controller picker, shared by static and dynamic UI.
 * The select remains the value/change-event source. Only the popup is portaled
 * to the page root, so scrollable TAS panels cannot clip its options.
 */
const records = new WeakMap();
let active = null;
let listening = false;
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

export function pickerMarkup({ id, label, options, value, theme = '', compact = false }) {
  const choices = options.map((option) => typeof option === 'string' ? { value: option, label: option } : option);
  const selected = choices.find((option) => !option.separator && String(option.value) === String(value)) ?? choices.find((option) => !option.separator);
  if (!selected) throw new Error('Picker needs at least one option');
  const classes = ['controller-picker', compact ? 'picker-compact' : '', theme ? `role-${theme}` : ''].filter(Boolean).join(' ');
  return `<div class="${classes}" data-theme-picker data-select-id="${escapeHtml(id)}" data-label-id="${escapeHtml(id)}-label">
    <span id="${escapeHtml(id)}-label">${escapeHtml(label)}</span>
    <button type="button" class="controller-trigger" aria-haspopup="listbox" aria-expanded="false"><span>${escapeHtml(selected.label)}</span><i aria-hidden="true"></i></button>
    <div id="${escapeHtml(id)}-menu" class="controller-menu" role="listbox" aria-hidden="true">${choices.map((option) => option.separator ? '<div class="controller-menu-sep" role="separator" aria-hidden="true"></div>' : `<button type="button" role="option" data-value="${escapeHtml(option.value)}" aria-selected="${String(option.value) === String(selected.value)}"${option.disabled ? ' disabled' : ''}>${escapeHtml(option.label)}</button>`).join('')}</div>
    <select id="${escapeHtml(id)}" class="native-controller-select" tabindex="-1" aria-hidden="true">${choices.filter((option) => !option.separator).map((option) => `<option value="${escapeHtml(option.value)}"${String(option.value) === String(selected.value) ? ' selected' : ''}${option.disabled ? ' disabled' : ''}>${escapeHtml(option.label)}</option>`).join('')}</select>
  </div>`;
}

function allPickers(root) {
  return [...(root.matches?.('[data-theme-picker]') ? [root] : []), ...root.querySelectorAll('[data-theme-picker]')];
}

function optionButtons(record) { return [...record.menu.querySelectorAll('[role="option"]')]; }
function enabledButtons(record) { return optionButtons(record).filter((button) => !button.disabled); }

const MAX_POPUP_HEIGHT = 272;

export function pickerPopupWidth(triggerRight, preferredWidth, viewportWidth, margin = 8) {
  const width = Math.min(Math.max(0, viewportWidth - 2 * margin), preferredWidth);
  return { width, left: Math.max(margin, Math.min(triggerRight - width, viewportWidth - width - margin)) };
}

function position(record) {
  if (!record.picker.isConnected || record.select.disabled || record.trigger.disabled) { closePickers(); return; }
  const box = record.trigger.getBoundingClientRect();
  const viewport = document.documentElement;
  if (box.bottom <= 0 || box.top >= viewport.clientHeight) { closePickers(); return; }
  const minWidth = (record.picker.classList.contains('play-map-picker')
    || record.picker.classList.contains('watch-map-picker')
    || record.select.id === 'tas-map-gen-mode') ? 216 : 158;
  const preferred = Math.max(record.picker.getBoundingClientRect().width + 2, box.width, minWidth);
  const { width, left } = pickerPopupWidth(box.right, preferred, viewport.clientWidth);
  const popup = record.popup;
  const below = viewport.clientHeight - box.bottom - 14;
  const above = box.top - 14;
  popup.style.width = width + 'px';
  const desired = Math.min(record.menu.scrollHeight + 2, MAX_POPUP_HEIGHT);
  const aboveMenu = desired > below && above > below;
  const maxHeight = Math.max(64, Math.min(MAX_POPUP_HEIGHT, aboveMenu ? above : below));
  record.menu.style.maxHeight = Math.max(0, maxHeight - 2) + 'px';
  const renderedHeight = Math.min(popup.offsetHeight || desired, maxHeight);
  const top = aboveMenu
    ? Math.max(8, box.top - renderedHeight - 6)
    : Math.min(viewport.clientHeight - renderedHeight - 8, box.bottom + 6);
  // While a modal animates its transform it is the fixed containing block.
  // Use that temporary coordinate system; after it settles, return to viewport coordinates.
  const surface = popup.parentElement;
  if (surface?.matches('dialog[open]') && getComputedStyle(surface).transform !== 'none') {
    popup.style.left = popup.style.top = '0px';
    const zero = popup.getBoundingClientRect();
    const sx = zero.width / Math.max(1, popup.offsetWidth) || 1;
    const sy = zero.height / Math.max(1, popup.offsetHeight) || 1;
    popup.style.left = (left - zero.left) / sx + 'px';
    popup.style.top = (top - zero.top) / sy + 'px';
  } else {
    popup.style.left = left + 'px';
    popup.style.top = top + 'px';
  }
}

export function closePickers(except = null, { focus = false } = {}) {
  if (!active || active.picker === except) return;
  const record = active;
  active = null;
  record.picker.classList.remove('open');
  record.trigger.setAttribute('aria-expanded', 'false');
  if (focus && record.trigger.isConnected) record.trigger.focus();
  record.menu.inert = true;
  record.menu.setAttribute('aria-hidden', 'true');
  optionButtons(record).forEach((button) => { button.tabIndex = -1; });
  // Keep the closing surface at its viewport position until its fade finishes.
  // Opening the same picker again cancels this particular return to its owner.
  record.popup.dataset.closed = '1';
  const exit = record.popup.getAnimations().map(animation => animation.finished);
  record.exit = exit;
  const dock = () => {
    if (record.exit !== exit) return;
    record.exit = null;
    record.menu.classList.remove('picker-popup', 'role-red', 'role-black');
    record.menu.removeAttribute('style');
    if (record.placeholder.parentNode && record.picker.isConnected) record.placeholder.replaceWith(record.menu);
    else { record.menu.remove(); record.placeholder.remove(); }
    record.popup.remove();
  };
  if (exit.length) Promise.allSettled(exit).then(dock);
  else dock();
}

function open(record, focus = false, last = false) {
  if (record.select.disabled || record.trigger.disabled) return;
  closePickers(record.picker);
  if (active !== record) {
    record.exit = null;
    if (!record.placeholder.parentNode) {
      record.menu.replaceWith(record.placeholder);
      const surface = record.picker.closest('dialog[open]') ?? document.fullscreenElement ?? document.body;
      record.popup.append(record.menu);
      surface.append(record.popup);
    }
    record.menu.classList.add('picker-popup');
    record.popup.dataset.closed = '0';
    for (const theme of ['red', 'black']) record.menu.classList.toggle(`role-${theme}`, record.picker.classList.contains(`role-${theme}`));
    record.picker.classList.add('open');
    record.trigger.setAttribute('aria-expanded', 'true');
    record.menu.inert = false;
    record.menu.setAttribute('aria-hidden', 'false');
    active = record;
    syncRecord(record);
    position(record);
    const dialog = record.popup.parentElement?.closest('dialog[open]');
    if (dialog) {
      const animation = dialog.getAnimations().map(item => item.finished);
      if (animation.length) Promise.allSettled(animation).then(() => { if (active === record) position(record); });
    }
  }
  if (focus) {
    const choices = enabledButtons(record);
    const current = choices.find((button) => button.dataset.value === record.select.value);
    (last ? choices.at(-1) : current ?? choices[0])?.focus();
  }
}

function syncRecord(record) {
  const { select, trigger, picker, menu } = record;
  const optByValue = new Map();
  const opts = select.options;
  for (let i = 0; i < opts.length; i++) optByValue.set(opts[i].value, opts[i]);
  const selected = optByValue.get(select.value);
  const nextLabelText = selected?.textContent ?? '';
  const span = trigger.querySelector('span');
  if (span && span.textContent !== nextLabelText) span.textContent = nextLabelText;
  const label = document.getElementById(picker.dataset.labelId)?.textContent ?? '';
  const nextAria = `${label}: ${nextLabelText}`;
  if (trigger.getAttribute('aria-label') !== nextAria) trigger.setAttribute('aria-label', nextAria);
  if (trigger.disabled !== select.disabled) trigger.disabled = select.disabled;
  const disabledStr = String(select.disabled);
  if (trigger.getAttribute('aria-disabled') !== disabledStr) trigger.setAttribute('aria-disabled', disabledStr);
  picker.classList.toggle('picker-disabled', select.disabled);
  if (menu.id && trigger.getAttribute('aria-controls') !== menu.id) trigger.setAttribute('aria-controls', menu.id);
  const buttons = optionButtons(record);
  const isOpen = active === record;
  for (let i = 0; i < buttons.length; i++) {
    const button = buttons[i];
    const val = button.dataset.value;
    const option = optByValue.get(val);
    if (option) {
      if (button.textContent !== option.textContent) button.textContent = option.textContent;
      const nextDis = select.disabled || option.disabled;
      if (button.disabled !== nextDis) button.disabled = nextDis;
    }
    const selStr = String(val === select.value);
    if (button.getAttribute('aria-selected') !== selStr) button.setAttribute('aria-selected', selStr);
    const nextTab = isOpen && !button.disabled ? 0 : -1;
    if (button.tabIndex !== nextTab) button.tabIndex = nextTab;
  }
  if (isOpen && select.disabled) closePickers();
}

function choose(record, button) {
  if (button.disabled || record.select.disabled) return;
  record.select.value = button.dataset.value;
  syncRecord(record);
  closePickers(null, { focus: true });
  record.select.dispatchEvent(new Event('change', { bubbles: true }));
}

function listen() {
  if (listening) return;
  listening = true;
  document.addEventListener('pointerdown', (event) => {
    if (active && !active.picker.contains(event.target) && !active.menu.contains(event.target)) closePickers();
  });
  document.addEventListener('keydown', (event) => {
    if (!active) return;
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); closePickers(null, { focus: true }); return;
    }
    if (event.key === 'Tab') {
      // Return focus to the trigger before the browser computes tab order.
      closePickers(null, { focus: true }); return;
    }
    if (!active.menu.contains(event.target) || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const choices = enabledButtons(active);
    const index = choices.indexOf(document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length;
    choices[next]?.focus();
  });
  window.addEventListener('resize', () => { if (active) position(active); });
  document.addEventListener('scroll', (event) => {
    if (active && event.target !== active.menu) position(active);
  }, true);
}

export function mountPickers(root = document) {
  listen();
  if (active && !active.picker.isConnected) closePickers();
  allPickers(root).forEach((picker) => {
    if (records.has(picker)) return;
    const select = document.getElementById(picker.dataset.selectId);
    const trigger = picker.querySelector('.controller-trigger');
    const menu = picker.querySelector('.controller-menu');
    if (!select || !trigger || !menu) throw new Error('Incomplete themed picker');
    if (!menu.id) menu.id = `${select.id}-menu`;
    if (picker.dataset.labelId) menu.setAttribute('aria-labelledby', picker.dataset.labelId);
    const popup = document.createElement('div');
    popup.className = 'picker-popup-surface';
    const record = { picker, select, trigger, menu, popup, placeholder: document.createComment('picker popup') };
    records.set(picker, record);
    trigger.addEventListener('click', () => { if (active === record) closePickers(); else open(record); });
    trigger.addEventListener('keydown', (event) => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation(); open(record, true, event.key === 'ArrowUp' || event.key === 'End');
      if (event.key === 'Home' && active === record) enabledButtons(record)[0]?.focus();
    });
    menu.addEventListener('click', (event) => {
      const button = event.target.closest('[role="option"]');
      if (button && menu.contains(button)) choose(record, button);
    });
    select.addEventListener('change', () => syncRecord(record));
    syncRecord(record);
  });
  syncPickers(root);
}

export function syncPickers(root = document) {
  if (active && !active.picker.isConnected) closePickers();
  allPickers(root).forEach((picker) => { const record = records.get(picker); if (record) syncRecord(record); });
}
