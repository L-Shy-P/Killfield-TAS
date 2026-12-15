import assert from 'node:assert/strict';
import test from 'node:test';
import { TasUI } from '../src/tas-ui.js';

function editor(session) {
  let paused = false;
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    language: 'zh', session, busy: false, recording: false, recordingTransaction: false,
    held: [17, 0], keys: [0, 0], taps: [0, 0], keyBindings: new Map(), unsaved: false,
    hooks: { pause(value) { paused = value; }, resetClock() {} },
    refresh() {}, status() {}, $: () => ({ value: '' }),
  });
  return { ui, paused: () => paused };
}

test('a zero event flag from a successful replay is not confused with the false tail sentinel', () => {
  const { ui, paused } = editor({ replayStep: () => 0 });
  ui.advance();
  assert.equal(paused(), false);
  assert.deepEqual(ui.held, [17, 0]);
  assert.equal(ui.unsaved, false);
});

test('ordinary replay stops at the tail without issuing any write or changing held settings', () => {
  const { ui, paused } = editor({ replayStep: () => false, step() { throw new Error('must never write'); } });
  ui.advance();
  assert.equal(paused(), true);
  assert.deepEqual(ui.held, [17, 0]);
});

test('seeking to an input frame never copies recorded controls into the manual latch', () => {
  const session = { config: { seed: 3, controllers: ['manual', 'manual'] }, currentInput: () => [31, 31] };
  const { ui } = editor(session);
  ui.afterSeek();
  assert.deepEqual(ui.held, [17, 0]);
  assert.deepEqual(ui.keys, [0, 0]);
});

test('custom review defaults to cancel, supports cancellation, and accepts only explicit confirmation', async () => {
  const savedDocument = globalThis.document;
  const nodes = [];
  class Node {
    constructor(tag) { this.tag = tag; this.children = []; this.handlers = new Map(); }
    append(...children) { this.children.push(...children); }
    addEventListener(type, handler) { this.handlers.set(type, handler); }
    showModal() { this.shown = true; }
    focus() { this.focused = true; }
    close() { this.handlers.get('close')?.(); }
    remove() { this.removed = true; }
  }
  try {
    globalThis.document = { createElement(tag) { const node = new Node(tag); nodes.push(node); return node; }, body: new Node('body') };
    const { ui } = editor({});
    let promise = ui.review('New project', 'Archived 2 maps and 100 frames');
    const dialog = nodes.find(node => node.tag === 'dialog');
    const cancel = dialog.children[2].children[0];
    assert.equal(cancel.focused, true);
    assert.equal(ui.dialogOpen, true);
    cancel.handlers.get('click')();
    assert.equal(await promise, false);
    assert.equal(ui.dialogOpen, false);
    promise = ui.review('Replace project', 'Archived');
    const second = nodes.filter(node => node.tag === 'dialog')[1];
    second.children[2].children[1].handlers.get('click')();
    assert.equal(await promise, true);
  } finally {
    if (savedDocument === undefined) delete globalThis.document; else globalThis.document = savedDocument;
  }
});

test('draft rows show the project label and save reason without repeating an identical title', async () => {
  const savedDocument = globalThis.document;
  try {
    globalThis.document = { createElement: () => ({ addEventListener() {} }) };
    const { ui } = editor({});
    const list = { children: [], replaceChildren() { this.children = []; }, append(node) { this.children.push(node); } };
    ui.$ = () => list;
    ui.hooks.listDrafts = async () => [
      { id: 'new', label: 'TAS project', reason: '新建工程前' },
      { id: 'auto', label: 'TAS project', reason: '自动保存' },
      { id: 'same', label: '同名', reason: '同名' },
    ];
    await ui.showDrafts();
    assert.match(list.children[0].textContent, /TAS project · 新建工程前/);
    assert.match(list.children[1].textContent, /TAS project · 自动保存/);
    assert.equal(list.children[2].textContent.match(/同名/g).length, 1);
    assert.match(ui.words.slotNote, /槽位随工程下载/);
    ui.language = 'en';
    assert.match(ui.words.slotNote, /included in project exports/);
  } finally {
    if (savedDocument === undefined) delete globalThis.document; else globalThis.document = savedDocument;
  }
});

test('map info exposes existing cursor clamp and trimmed history metadata only when present', () => {
  const session = { maps: [{ id: 'm0' }], activeMapIndex: 0, frame: 0, length: 5, cursorClamped: null, historyTrimmed: 0 };
  const { ui } = editor(session);
  const host = { dataset: { maps: 'zh/', active: '0' } }, info = {}, select = {};
  ui.$ = id => id === 'tas-map-picker' ? host : id === 'tas-map-info' ? info : select;
  ui.refreshMaps();
  assert.doesNotMatch(info.textContent, /定位|裁剪|保留/);
  session.cursorClamped = { mapIndex: 0, requested: 99, actual: 0 };
  session.historyTrimmed = 3;
  ui.refreshMaps();
  assert.match(info.textContent, /99 → 0（输入保留）/);
  assert.match(info.textContent, /已清理 3 条较早的撤销记录，草稿仍可恢复/);
  ui.language = 'en'; host.dataset.maps = 'en/';
  ui.refreshMaps();
  assert.match(info.textContent, /99 → 0 \(inputs kept\)/);
  assert.match(info.textContent, /3 old undo entries trimmed \(drafts kept\)/);
});

test('project controls reflect map limits and the styled rail follows preview and zero-length positions', () => {
  const project = {
    maps: [{}, {}], activeMapIndex: 0, frame: 30,
    globalTimeline: () => ({ length: 100, frame: 30, segments: [{ start: 0 }, { start: 40 }] }),
  };
  const { ui } = editor(project);
  const nodes = new Map();
  const properties = new Map();
  ui.$ = id => {
    if (!nodes.has(id)) nodes.set(id, {
      value: 0, dataset: {}, setAttribute() {},
      style: { setProperty(name, value) { properties.set(name, value); } },
    });
    return nodes.get(id);
  };
  ui.hooks.paused = () => true;
  ui.refreshGlobal();
  assert.equal(ui.$('tas-map-prev').disabled, false, 'inside the first map, previous jumps back to its start');
  assert.equal(ui.$('tas-map-next').disabled, false);
  assert.equal(properties.get('--tas-progress'), '30%');
  assert.match(ui.$('tas-global-ticks').innerHTML, /left:calc\(40 \* var\(--tas-frame-width\)\)/);
  assert.equal(properties.get('--tas-frame-width'), '1%', 'the map boundary is at frame 40 of 100');
  ui.globalPreview = true;
  ui.$('tas-global-range').value = 75;
  project.activeMapIndex = 1;
  ui.refreshGlobal();
  assert.equal(ui.$('tas-global-range').value, 75, 'dragging keeps the preview until seek commits');
  assert.equal(properties.get('--tas-progress'), '75%');
  assert.equal(ui.$('tas-map-prev').disabled, false);
  assert.equal(ui.$('tas-map-next').disabled, true);
  ui.globalPreview = false;
  project.playableLength = 60;
  project.frame = 60;
  let enumerations = 0;
  project.globalTimeline = () => {
    enumerations++;
    return { length: 100, frame: 100, segments: [{ start: 0 }, { start: 40 }] };
  };
  ui.refreshGlobal();
  ui.recording = true;
  for (let i = 1; i <= 10; i++) {
    project.playableLength = project.frame = 60 + i;
    ui.refreshGlobal(true);
    assert.equal(ui.$('tas-global-range').value, 100 + i);
    assert.equal(ui.$('tas-global-range').max, 100 + i);
  }
  assert.equal(enumerations, 1, 'appending to the last map does not enumerate all map boundaries again');
  assert.equal(properties.get('--tas-frame-width'), `${100 / 110}%`);
  project.globalTimeline = () => ({ length: 0, frame: 0, segments: [] });
  ui.refreshGlobal();
  assert.equal(properties.get('--tas-progress'), '0%');
  assert.equal(ui.$('tas-global-ticks').innerHTML, '');
});

test('scrubbing keeps the thumb on the target until the newest seek is committed', async () => {
  const requests = [];
  const project = {
    maps: [{}], activeMapIndex: 0, frame: 80, length: 8000,
    globalTimeline() { return { length: this.length, frame: this.frame, segments: [{ start: 0 }] }; },
    seekGlobalAsync(frame, { signal }) {
      return new Promise((resolve, reject) => {
        requests.push({ frame, finish: () => { this.frame = frame; resolve(); } });
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  };
  const { ui } = editor(project);
  const nodes = new Map();
  ui.$ = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '0', dataset: {}, setAttribute() {}, style: { setProperty() {} } });
    return nodes.get(id);
  };
  ui.hooks.paused = () => true;
  ui.refresh = () => ui.refreshGlobal();
  ui.withSeek = async action => {
    ui.busy = true;
    try { await action({}); }
    finally { ui.busy = false; ui.refresh(); }
  };
  let commits = 0;
  ui.afterSeek = () => { commits++; };
  ui.refresh();
  const range = ui.$('tas-global-range');
  range.value = 7300;
  const pending = ui.seekGlobal(7300);
  assert.equal(range.value, 7300, 'stopRecording must not reset the selected frame to 80');
  assert.match(ui.$('tas-global-position').textContent, /^7300 /);
  assert.equal(ui.$('tas-global-label').textContent, '正在定位');
  ui.commitGlobalPosition(450);
  await Promise.resolve();
  assert.equal(range.value, 450);
  assert.deepEqual(requests.map(request => request.frame), [7300, 450]);
  assert.equal(project.frame, 80, 'the cancelled request never changed the committed cursor');
  requests[1].finish();
  await pending;
  assert.equal(range.value, 450);
  assert.equal(commits, 1);
  assert.equal(ui.$('tas-global-label').textContent, '全局进度');
});

test('project files live in the project dialog and recording options are directly selectable', () => {
  const savedDocument = globalThis.document;
  const savedWindow = globalThis.window;
  const savedAnimationFrame = globalThis.requestAnimationFrame;
  const nodes = new Map();
  const root = () => ({ innerHTML: '', querySelector: () => null, querySelectorAll: () => [] });
  const ui = Object.create(TasUI.prototype);
  Object.assign(ui, {
    language: 'zh', speed: 1, recordMode: 'append', active: false, session: null,
    configRoot: root(), panelRoot: root(), toolsRoot: root(), hooks: {}, bind() {}, refresh() {},
    assist: { enabled: false, render: true, scope: 'new', sources: ['follow', 'follow'], surfaces: {pad: true} },
    $(id) { if (!nodes.has(id)) nodes.set(id, { innerHTML: '', value: '' }); return nodes.get(id); },
  });
  try {
    globalThis.document = { activeElement: null, body: {}, addEventListener() {} };
    globalThis.window = { addEventListener() {} };
    globalThis.requestAnimationFrame = () => 0;
    ui.build();
    const markup = ui.panelRoot.innerHTML;
    const tools = ui.toolsRoot.innerHTML;
    const dialog = markup.match(/<dialog id="tas-library"[^>]*>([\s\S]*?)<\/dialog>/)?.[1];
    assert.ok(dialog, 'project settings are in a modal dialog');
    for (const id of ['tas-new','tas-import','tas-export','tas-project-list','tas-project-name','tas-project-path']) assert.ok(dialog.includes(`id="${id}"`));
    assert.match(tools, /id="tas-library-toggle"[^>]*aria-haspopup="dialog"/);
    assert.doesNotMatch(ui.configRoot.innerHTML, /id="tas-new"/);
    assert.equal(ui.$('tas-help').textContent, '快捷键');
    assert.match(markup, /id="tas-auto-advance"[^>]*aria-keyshortcuts="\/"/);
    for (const option of ['data-capture-mode="frame"', 'data-capture-mode="live"', 'data-frame-write="overwrite"', 'data-live-write="overwrite"']) assert.ok(markup.includes(option));
    assert.doesNotMatch(tools, /tas-assist-open|tas-record/);
    assert.doesNotMatch(tools, /<select[^>]*tas-record-mode|id="tas-import"/);
    assert.doesNotMatch(markup, /id="tas-seed-toggle"/);
    assert.match(markup, /id="tas-map-picker"[^>]*><\/nav>\s+<form id="tas-seed-controls" class="tas-map-seed">/);
    assert.match(markup, /id="tas-seed"[\s\S]*?id="tas-random-seed"[\s\S]*?id="tas-apply-seed"/);
    const secondController = ui.configRoot.innerHTML.split('<select id="tas-controller-1"')[1];
    assert.match(secondController, /<option value="hybrid" selected>/);
    assert.doesNotMatch(ui.words.hint, /1 游戏|2 全局|3 时间轴/);
    ui.session = { config: { seed: 8, controllers: ['manual', 'laika'] } };
    ui.build();
    assert.match(ui.configRoot.innerHTML.split('<select id="tas-controller-1"')[1], /<option value="laika" selected>/);
  } finally {
    if (savedDocument === undefined) delete globalThis.document; else globalThis.document = savedDocument;
    if (savedWindow === undefined) delete globalThis.window; else globalThis.window = savedWindow;
    if (savedAnimationFrame === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = savedAnimationFrame;
  }
});
