import assert from 'node:assert/strict';
import test from 'node:test';
import { TasUI, timelineWindow, TIMELINE_ROW_HEIGHT, timelineScrubPosition } from '../src/tas-ui.js';

test('virtual timeline reaches zero, a distant frame and the append row with bounded DOM work', () => {
  const first = timelineWindow(100_000, 0, 300);
  assert.equal(first.start, 0);
  assert.equal(first.total, 100_001);
  assert.ok(first.end >= 10);
  const distant = timelineWindow(100_000, 50_000 * TIMELINE_ROW_HEIGHT, 300);
  assert.ok(distant.start <= 50_000 && distant.end >= 50_010);
  assert.ok(distant.start > first.end, 'scrolling must reach rows beyond the former 11-row cursor window');
  assert.ok(distant.end - distant.start < 100, 'test fixture must stay virtual rather than rendering the whole movie');
  const last = timelineWindow(100_000, 1e12, 300);
  assert.equal(last.end, 100_001);
  assert.ok(last.start <= 100_000);
  assert.deepEqual(timelineWindow(0, 0, 300), { start: 0, end: 1, total: 1 });
  assert.equal(timelineWindow(12, -1000, 0).start, 0);
});

test('a partial last row remains in the visible window after a rapid scroll jump', () => {
  assert.deepEqual(timelineWindow(10, 26, 28, 27, 0), { start: 0, end: 2, total: 11 });
  assert.deepEqual(timelineWindow(10, 26, 29, 27, 0), { start: 0, end: 3, total: 11 });
  assert.deepEqual(timelineWindow(10, 1e9, 29, 27, 0), { start: 9, end: 11, total: 11 });
});

test('native scroll positions map to a continuous playhead and retain exact endpoints', () => {
  assert.deepEqual(timelineScrubPosition(0, 300, 101, 100, 20), { frame: 0, y: 0 });
  const middle = timelineScrubPosition(500, 300, 101, 100, 20);
  assert.equal(middle.frame, (500 + middle.y) / 27);
  assert.equal(timelineScrubPosition(2427, 300, 101, 100, 20).frame, 100);
  assert.equal(timelineScrubPosition(0, 300, 4, 3, 2).frame, 2);
});

// Minimal node tree for verifying identity and the exact DOM properties the
// renderer changes. Simulation and input still go through TasUI.refreshRows.
class TestNode {
  constructor() {
    this.children = []; this.dataset = {}; this.style = {}; this.attributes = {};
    this.ownerDocument = { createElement: () => new TestNode() };
    this.classList = { toggle() {} };
    this.rebuilds = 0;
  }
  set innerHTML(value) { this.rebuilds++; this.replaceChildren(); }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  append(...nodes) { nodes.forEach(node => this.insertBefore(node, null)); }
  insertBefore(node, next) {
    node.remove();
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, node);
    node.parent = this;
    node.parentNode = this;
  }
  remove() {
    if (this.parent) {
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
      this.parentNode = null;
    }
  }
  setAttribute(key, value) { this.attributes[key] = value; }
}

function scrollingEditor() {
  const rows = new TestNode();
  const wrap = { scrollTop: 500 * TIMELINE_ROW_HEIGHT, clientHeight: 300 };
  const session = {
    activeMapIndex: 0, maps: [{ id: 'm0', completed: false }], frame: 7, length: 1000,
    inputs: Array.from({ length: 1000 }, (_, frame) => [frame === 999 ? 16 : 0, 0]),
    config: { controllers: ['manual', 'manual'] },
    seek() { throw new Error('scrolling must never seek'); },
    step() { throw new Error('scrolling must never simulate'); },
  };
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    language: 'zh', session, busy: false, collapsedSeats: [false, false], hooks: { paused: () => true },
    panelRoot: { querySelector: () => wrap }, $: () => rows,
  });
  const row = frame => rows.children.find(node => Number(node.dataset.tasRow) === frame);
  return { rows, wrap, session, ui, row };
}

test('scrolling renders far history and spacers without moving or replaying the simulation cursor', () => {
  const { rows, wrap, session, ui, row } = scrollingEditor();
  ui.refreshRows();
  const rendered = rows.children.filter(node => node.dataset.tasRow !== undefined).map(node => Number(node.dataset.tasRow));
  assert.ok(rendered.includes(500));
  assert.ok(!rendered.includes(7));
  assert.ok(rendered.length < 100);
  assert.equal(rows.children[0].className, 'tas-spacer');
  assert.equal(session.frame, 7);
  wrap.scrollTop = 1000 * TIMELINE_ROW_HEIGHT;
  ui.refreshRows();
  assert.equal(row(500), undefined);
  assert.match(row(1000).children[0].children[0].textContent, /1000 \+/);
  const fire = row(1000).children[6].children[0];
  assert.equal(fire.attributes['aria-label'], '帧 1000 红方 开火');
  assert.equal(fire.attributes['aria-pressed'], 'false', 'pending tail is neutral');
  assert.equal(session.frame, 7);
});

test('cursor and action changes keep the same timeline buttons, including when the tape grows or scrolls', () => {
  const { rows, wrap, session, ui, row } = scrollingEditor();
  wrap.scrollTop = 1000 * TIMELINE_ROW_HEIGHT;
  session.frame = 999;
  ui.refreshRows();
  const replacements = rows.rebuilds;
  const before = row(999);
  session.frame = 1000;
  ui.refreshRows();
  assert.equal(rows.rebuilds, replacements, 'moving the cursor must not replace the table body');
  assert.equal(row(999), before);
  assert.ok(!before.className.includes('current'));
  const pending = row(1000);
  const forward = pending.children[2].children[0];
  const source = ui.timelineView.rows.get(1000).seats[0].source;
  session.inputs.push([1, 0]); session.length++;
  ui.refreshRows();
  assert.equal(row(1000), pending);
  assert.equal(row(1000).children[2].children[0], forward);
  assert.equal(forward.attributes['aria-pressed'], 'true');
  assert.equal(forward.textContent, '↑');
  assert.equal(pending.children[0].children[0].textContent, '1000');
  assert.match(pending.className, /\bcurrent\b/);
  assert.equal(row(1001).children[0].children[0].textContent, '1001 +');
  wrap.scrollTop -= TIMELINE_ROW_HEIGHT;
  session.config.controllers[0] = 'hybrid';
  ui.refreshRows();
  assert.equal(row(1000), pending);
  assert.equal(forward.disabled, false, 'the AI seat remains editable');
  assert.equal(source.textContent, 'Hybrid');
  assert.equal(forward.textContent, '·', 'ordinary player input is dormant while AI controls');
  assert.equal(forward.attributes['aria-pressed'], 'false');
  session.frameActions = frame => frame === 1000 ? 4 : undefined;
  ui.refreshRows();
  assert.equal(pending.children[4].children[0].textContent, '←', 'actual generator turn appears in its cell');
  session.inputs[1000] = [33, 0];
  ui.refreshRows();
  assert.equal(forward.textContent, '↑');
  assert.equal(source.dataset.kind, 'takeover');
  assert.equal(forward.dataset.aiInput, undefined, 'takeover does not change empty cell styles');
  assert.equal(forward.attributes['aria-pressed'], 'true');
  ui.language = 'en';
  ui.refreshRows();
  assert.equal(row(1000).children[2].children[0].attributes['aria-label'], 'Frame 1000 Red Forward');
});

test('batched playback only updates the old and new cursor rows; recording updates every overwritten visible frame', () => {
  const { ui, session, wrap, row } = scrollingEditor();
  wrap.scrollTop = 0;
  session.frame = 2;
  ui.refreshRows();
  const updated = [];
  const render = ui.updateTimelineRow.bind(ui);
  ui.updateTimelineRow = (node, frame, ...args) => {
    updated.push(frame);
    render(node, frame, ...args);
  };
  session.frame = 6;
  ui.refreshRows(true);
  assert.deepEqual(updated.sort((a,b) => a-b), [2, 6]);
  assert.match(row(6).className, /current/);
  updated.length = 0;
  ui.recording = true;
  for (let i = 6; i < 10; i++) session.inputs[i] = [8, 0];
  session.frame = 10;
  ui.refreshRows(true);
  assert.deepEqual(updated.sort((a,b) => a-b), [6, 7, 8, 9, 10]);
  for (let i = 6; i < 10; i++) assert.equal(row(i).children[5].children[0].textContent, '→');
});

test('ten simulation ticks schedule one editor paint and keep controls untouched until the paint', () => {
  const { ui, session } = scrollingEditor();
  const draws = [], full = [];
  Object.assign(ui, {
    active: true, renderedMap: session.maps[0], hooks: { paused: () => false },
    refreshFrameView() { draws.push(session.frame); },
    refresh() { full.push(session.frame); },
  });
  session.replayStep = () => { session.frame++; return true; };
  for (let i = 0; i < 10; i++) ui.tick();
  assert.deepEqual(full, []);
  assert.deepEqual(draws, []);
  ui.busy = true;
  ui.flushPlaybackUI();
  assert.deepEqual(draws, []);
  ui.busy = false;
  ui.flushPlaybackUI(); ui.flushPlaybackUI();
  assert.deepEqual(draws, [17]);
  session.maps.push({ id: 'next' });
  session.activeMapIndex = 1;
  ui.tick(); ui.flushPlaybackUI();
  assert.deepEqual(full, [18], 'map changes must also refresh the controls and map strip');
});
