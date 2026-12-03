import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { R21Controller, createObserverPolicy, r21ActionToMask, r21MaskToAction } from '../src/r21.js';
import { readHtmlBotFile, readModelEntries } from '../src/portable-ai.js';
import { TasProject } from '../src/tas-project.js';

const [t08WasmBuf, t08WeightsBuf, r21WasmBuf, r21WeightsBuf, engineBytes] = await Promise.all([
  readFile(new URL('../assets/t08r2/kfbot.wasm', import.meta.url)),
  readFile(new URL('../assets/t08r2/kfnet.bin', import.meta.url)),
  readFile(new URL('../assets/r21/kfbot.wasm', import.meta.url)),
  readFile(new URL('../assets/r21/kfnet.bin', import.meta.url)),
  readFile(new URL('../kf_engine.wasm', import.meta.url)),
]);
const t08Module = await WebAssembly.compile(t08WasmBuf);
const t08Weights = new Uint8Array(t08WeightsBuf.buffer, t08WeightsBuf.byteOffset, t08WeightsBuf.byteLength);
const engineModule = await WebAssembly.compile(engineBytes);
const T08_SEARCH = { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 };

test('T0.8r2 (KFR2 v4) runs deterministically and exports 18-action logits + WDL eval with heads=true', async () => {
  const eng = (await WebAssembly.instantiate(engineModule, {})).exports;
  const game = eng.kf_new(3708652973, 2);
  const rb = () => new Float32Array(eng.memory.buffer, eng.kf_render_ptr(game), eng.kf_render_len(game));
  const botPlain = new R21Controller(t08Module, t08Weights, rb, {
    seat: 0, seed: 3708652973, argmax: true, label: 'T0.8r2', heads: false, search: T08_SEARCH, deterministicClock: true,
  });
  const botHeads = new R21Controller(t08Module, t08Weights, rb, {
    seat: 0, seed: 3708652973, argmax: true, label: 'T0.8r2', heads: true, search: T08_SEARCH, deterministicClock: true,
  });
  try {
    for (let f = 0; f < 10; f++) {
      const a0 = botPlain.act(null, null, null, 0);
      const a1 = botHeads.act(null, null, null, 0);
      assert.equal(a1, a0, `frame ${f} action must match bit-identically with heads=true`);
      assert.ok(a0 >= 0 && a0 < 18);
      const analysis = botHeads.lastAnalysis();
      assert.equal(analysis?.logits?.length, 18, 'T0.8r2 exports 18-action logits');
      assert.ok(analysis?.eval && analysis.eval.win >= 0 && analysis.eval.win <= 1, 'T0.8r2 exports valid WDL eval');
      const m = r21ActionToMask(a0);
      eng.kf_set_input(game, 0, m & 1 ? 1 : 0, m & 2 ? 1 : 0, m & 4 ? 1 : 0, m & 8 ? 1 : 0, m & 16 ? 1 : 0, 0);
      eng.kf_step(game);
      const act = eng.kf_tas_actions(game) & 255;
      if (act !== 255) {
        botPlain.applied(r21MaskToAction(act));
        botHeads.applied(r21MaskToAction(act));
      }
    }
  } finally {
    botPlain.close();
    botHeads.close();
    eng.kf_free(game);
  }
});

test('R21Controller seat 1 exports genuine seat-1 logits and symmetric WDL eval (not seat 0 copy)', async () => {
  const eng = (await WebAssembly.instantiate(engineModule, {})).exports;
  const game = eng.kf_new(4251033042, 0);
  const rb = () => new Float32Array(eng.memory.buffer, eng.kf_render_ptr(game), eng.kf_render_len(game));
  // Drive asymmetric positions so Red and Black face totally different tactical states.
  for (let f = 0; f < 20; f++) {
    eng.kf_set_input(game, 0, 1, 0, 1, 0, 0, 0);
    eng.kf_set_input(game, 1, 0, 1, 0, 1, 0, 0);
    eng.kf_step(game);
  }
  const c0 = new R21Controller(t08Module, t08Weights, rb, { seat: 0, seed: 4251033042, argmax: true, heads: true, search: T08_SEARCH });
  const c1 = new R21Controller(t08Module, t08Weights, rb, { seat: 1, seed: 4251033042, argmax: true, heads: true, search: T08_SEARCH });
  try {
    const a0 = c0.act(null, null, null, 0);
    const a1 = c1.act(null, null, null, 1);
    const d0 = c0.lastAnalysis();
    const d1 = c1.lastAnalysis();
    assert.ok(d0?.logits?.length === 18 && d1?.logits?.length === 18);
    // Logits for seat 0 and seat 1 MUST differ (regression test for upstream slot-0 buffer overwrite).
    let maxDiff = 0;
    for (let i = 0; i < 18; i++) maxDiff = Math.max(maxDiff, Math.abs(d0.logits[i] - d1.logits[i]));
    assert.ok(maxDiff > 1.0, `seat 0 and seat 1 must produce genuinely distinct logits (maxDiff=${maxDiff})`);
    // Seat 1 argmax must agree with seat 1's chosen action (unless searchOverride).
    let best1 = 0;
    for (let i = 1; i < 18; i++) if (d1.logits[i] > d1.logits[best1]) best1 = i;
    assert.ok(best1 === a1 || d1.searchOverride, `seat 1 logits argmax (${best1}) must match action (${a1})`);
    // WDL symmetry: Red's win == Black's loss, Red's loss == Black's win!
    assert.ok(Math.abs(d0.eval.win - d1.eval.loss) < 1e-4, 'WDL symmetry: seat0.win == seat1.loss');
    assert.ok(Math.abs(d0.eval.loss - d1.eval.win) < 1e-4, 'WDL symmetry: seat0.loss == seat1.win');
  } finally {
    c0.close();
    c1.close();
    eng.kf_free(game);
  }
});

test('single-file HTML AI parser extracts embedded observer bot and runs via createObserverPolicy', async () => {
  // Build a realistic standalone KillfieldBot HTML bundle in memory using R2.1 assets (~6 MB).
  const html = `<!doctype html><html><body>
    <select><option value="custom1">测试单文件AI</option></select>
    <script type="application/octet-stream" id="custom1-kfbot.wasm">data:application/wasm;base64,${r21WasmBuf.toString('base64')}</script>
    <script type="application/octet-stream" id="custom1-kfnet.bin">data:application/octet-stream;base64,${r21WeightsBuf.toString('base64')}</script>
    <script>globalThis.KF_PAGE_SEARCH = true;</script>
  </body></html>`;
  const rawBytes = new TextEncoder().encode(html);
  const fakeFile = {
    name: 'KillfieldBot-Test.html',
    size: rawBytes.byteLength,
    slice(start, end) {
      const sub = rawBytes.subarray(start, end);
      return { async arrayBuffer() { return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength); } };
    },
  };
  const entries = await readModelEntries([fakeFile]);
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.kind, 'observer');
  assert.equal(entry.name, '测试单文件AI');
  assert.ok(entry.id.startsWith('imported-obs-'));
  assert.equal(entry.wasmBytes.byteLength, r21WasmBuf.byteLength);
  assert.equal(entry.weights.byteLength, r21WeightsBuf.byteLength);

  // Compile and step the imported observer policy against the real WASM engine!
  const policy = await createObserverPolicy(entry.wasmBytes, entry.weights, { label: entry.name });
  const eng = (await WebAssembly.instantiate(engineModule, {})).exports;
  const game = eng.kf_new(12345, 2);
  const rb = () => new Float32Array(eng.memory.buffer, eng.kf_render_ptr(game), eng.kf_render_len(game));
  const ctrl = policy.create(rb, { seat: 0, seed: 12345, argmax: true });
  try {
    const a = ctrl.act(null, null, null, 0);
    assert.ok(a >= 0 && a < 18, `imported HTML bot produced valid action ${a}`);
  } finally {
    ctrl.close();
    eng.kf_free(game);
  }
});

test('actionCache keys stay invariant when unrelated built-in or imported models are added to identity', async () => {
  const eng = (await WebAssembly.instantiate(engineModule, {})).exports;
  let game = null;
  const rb = () => new Float32Array(eng.memory.buffer, eng.kf_render_ptr(game), eng.kf_render_len(game));
  const adapter = {
    roundEnded: () => rb()[14] > 0.5,
    frameActions: () => eng.kf_tas_actions(game),
    reset(cfg) { if (game !== null) eng.kf_free(game); game = eng.kf_new(cfg.seed, 2); },
    capture: () => ({ engine: eng.kf_snapshot(game) }),
    restore(s) { eng.kf_restore(game, s.engine); },
    release(s) { eng.kf_snapshot_free(s.engine); },
    step(inputs) {
      const m = inputs[0] & 31;
      eng.kf_set_input(game, 0, m & 1 ? 1 : 0, m & 2 ? 1 : 0, m & 4 ? 1 : 0, m & 8 ? 1 : 0, m & 16 ? 1 : 0, 0);
      return eng.kf_step(game);
    },
  };
  const baseIdentity = { engine: 'eng-hash', hybrid: 'hyb-hash', t05: 't05-hash' };
  const extendedIdentity = { engine: 'eng-hash', hybrid: 'hyb-hash', t05: 't05-hash', t08r2: 'brand-new-t08r2', 'imported-obs-abc': 'user-html-ai' };
  const p1 = new TasProject(adapter, { seed: 42, controllers: ['manual', 'laika'] }, baseIdentity);
  const p2 = new TasProject(adapter, { seed: 42, controllers: ['manual', 'laika'] }, extendedIdentity);
  try {
    p1.step([1, 0]);
    p1.step([9, 0]);
    const exported = p1.exportProject();
    const cache = p1.exportActionCache();
    assert.ok(cache?.maps?.[0]?.key);
    await p2.importProjectAsync(exported, { actionCache: cache });
    assert.equal(p2.mapCacheKey(0), cache.maps[0].key, 'adding unrelated models must never invalidate existing actionCache keys');
  } finally {
    p1.dispose();
    p2.dispose();
    if (game !== null) eng.kf_free(game);
  }
});
