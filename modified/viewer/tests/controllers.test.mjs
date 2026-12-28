import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  AI_CONTROLLERS, POLICY_CONTROLLERS, CONTROLLER_NAMES,
  UPSTREAM_BUILTIN_IDS, DEFAULT_AUTO_LOAD_MODELS, BUILTIN_LAZY_FINGERPRINTS,
  isPolicyController, isObserverController, hasEvalHeadController,
  normalizeControllerId, observerAssetUrls,
  registerAiController, unregisterAiController, unloadPolicy,
  policyFingerprints, policyForController,
} from '../src/controllers.js';
import { HybridPolicy } from '../src/hybrid.js';
import { HybridPolicy as FablePolicy } from '../src/vendor/fable-hybrid.js';
import { TasSession } from '../src/tas.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const staticControllers = POLICY_CONTROLLERS.filter(({ manifest }) => manifest);
const policies = new Map(await Promise.all(staticControllers.map(async ({ id, manifest, weights }) => {
  const [description, bytes] = await Promise.all([
    readFile(new URL(`../${manifest}`, import.meta.url)), readFile(new URL(`../${weights}`, import.meta.url)),
  ]);
  const values = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  return [id, new (id === 'fable' ? FablePolicy : HybridPolicy)(JSON.parse(description), values)];
})));
const fingerprints = await policyFingerprints(policies, sha256);

test('twenty-five built-in AIs put neural models first (sorted by tier & version) and algorithmic AIs below a divider', async () => {
  assert.deepEqual(AI_CONTROLLERS.map(({ id }) => id), [
    't10', 't08r2', 't05', 'r21', 'v71',
    'neon3', 'neon3agg', 'neon2', 'prism2', 'neon15', 'neon1',
    'anchor3', 'challenge_u38', 'fable', 'hybridnight2', 'anchor2', 'hybrid_src', 'hybridnight', 'anchor', 'hybrid',
    'infinity_g1', 'infinity_g2',
    'infinity', 'killfield', 'laika',
  ]);
  assert.equal(CONTROLLER_NAMES.t10, 'T1.0 网络');
  assert.equal(CONTROLLER_NAMES.t08r2, 'T0.8r2 网络');
  assert.equal(CONTROLLER_NAMES.t05, 'T0.5 网络');
  assert.equal(CONTROLLER_NAMES.r21, 'R2.1 网络');
  assert.equal(CONTROLLER_NAMES.anchor3, 'Anchor V3');
  assert.equal(CONTROLLER_NAMES.hybridnight2, 'HybridNight 2');
  assert.equal(CONTROLLER_NAMES.hybrid_src, 'Hybrid (源版)');
  assert.equal(CONTROLLER_NAMES.challenge_u38, 'KataRun2 u38');
  assert.equal(CONTROLLER_NAMES.infinity_g1, 'Infinity G1');
  assert.equal(CONTROLLER_NAMES.infinity_g2, 'Infinity G2');
  assert.equal(CONTROLLER_NAMES.infinity, 'Infinity (纯搜索)');
  assert.equal(CONTROLLER_NAMES.anchor2, 'Anchor2');
  assert.deepEqual(UPSTREAM_BUILTIN_IDS, ['anchor3', 'hybridnight2', 'hybrid_src']);
  assert.deepEqual(DEFAULT_AUTO_LOAD_MODELS, ['anchor3', 'hybridnight2', 'hybrid_src', 'hybrid']);
  assert.equal(isObserverController('t10'), true);
  assert.equal(isObserverController('t08r2'), true);
  assert.equal(isObserverController('t05'), true);
  assert.equal(isObserverController('r21'), true);
  assert.equal(isObserverController('hybrid'), false);
  assert.equal(hasEvalHeadController('t10'), true);
  assert.equal(hasEvalHeadController('t08r2'), true);
  assert.equal(hasEvalHeadController('t05'), true);
  assert.equal(hasEvalHeadController('r21'), false);
  assert.equal(isPolicyController('laika'), false);
  assert.equal(isPolicyController('killfield'), false);
  // Every non-engine neural model must report an exact or estimated parameter count.
  for (const spec of AI_CONTROLLERS) {
    if (spec.kind === 'engine' || spec.pureSearch) continue;
    const count = spec.parameterCount ?? spec.parameterEstimate;
    assert.ok(Number.isSafeInteger(count) && count > 0, `missing parameter count for ${spec.id}`);
  }
  const fixture = JSON.parse(await readFile(new URL('../assets/hybrid-parity.json', import.meta.url)));
  const observation = Float32Array.from(fixture.obs);
  const dodge = Float32Array.from(fixture.dodge);
  for (const { id } of staticControllers) {
    const policy = policyForController(policies, id);
    assert.equal(fingerprints[id], BUILTIN_LAZY_FINGERPRINTS[id], `lazy fingerprint must match live hash for ${id}`);
    const beforeWeights = sha256(policy.weights);
    const beforeKeys = Object.keys(policy);
    const logits = policy.logits(observation, fixture.mask, dodge);
    assert.equal(logits.length, 18, id);
    assert.ok([...logits].every(Number.isFinite), id);
    const action = policy.act(observation, fixture.mask, dodge);
    assert.equal(policy.act(observation, fixture.mask, dodge), action, id);
    assert.ok(action >= 0 && action < 18, id);
    assert.equal(sha256(policy.weights), beforeWeights, id);
    assert.deepEqual(Object.keys(policy), beforeKeys, id);
  }
  assert.notEqual(fingerprints.anchor, fingerprints.anchor2, 'preserve the actual distinct selected files');
  assert.notEqual(fingerprints.hybrid, fingerprints.hybrid_src, 'local Hybrid and upstream Hybrid (v17b) have distinct weights');
  assert.notEqual(fingerprints.fable, fingerprints.hybrid_src, 'Fable search policy differs from pure upstream Hybrid');
});

test('unloadPolicy releases individual policies and shared Neon pack, and imported models insert in sorted order before engine AIs', () => {
  const bag = new Map([
    ['hybrid', { dummy: true }],
    ['neon1', { dummy: true }],
    ['neon2', { dummy: true }],
    ['neon3', { dummy: true }],
  ]);
  assert.deepEqual(unloadPolicy(bag, 'hybrid'), ['hybrid']);
  assert.equal(bag.has('hybrid'), false);
  const removedNeons = unloadPolicy(bag, 'neon3');
  assert.deepEqual(removedNeons.sort(), ['neon1', 'neon2', 'neon3']);
  assert.equal(bag.size, 0);

  assert.equal(registerAiController({
    id: 'imported-test-mid',
    name: 'Test 5M Net',
    kind: 'policy',
    imported: true,
    parameterEstimate: 5000000,
  }), true);
  try {
    const ids = AI_CONTROLLERS.map((c) => c.id);
    assert.ok(ids.indexOf('imported-test-mid') > ids.indexOf('v71'));
    assert.ok(ids.indexOf('imported-test-mid') < ids.indexOf('neon3'));
    assert.equal(ids.at(-2), 'killfield');
    assert.equal(ids.at(-1), 'laika');
  } finally {
    assert.equal(unregisterAiController('imported-test-mid'), true);
  }
});

test('old three-AI, six-AI, pre-T0.5, and legacy-imported-T1.0 projects upgrade cleanly while rejecting tampering', () => {
  const adapter = { reset() {}, capture: () => ({}), restore() {}, release() {}, step() {} };
  const identity = { engine: 'current-engine', ...fingerprints };
  const session = new TasSession(adapter, { seed: 11, controllers: ['manual', 'laika'] }, identity);
  try {
    const legacy = session.exportProject();
    legacy.identity = { engine: identity.engine, hybrid: identity.hybrid };
    session.importProject(legacy);
    assert.deepEqual(session.exportProject().identity, identity, 'export upgrades to the complete fingerprint set');
    for (const controller of ['fable', 'hybridnight', 'anchor', 'anchor2']) {
      assert.throws(() => session.importProject({ ...legacy, config: { seed: 11, controllers: [controller, 'manual'] } }), /fingerprint/);
    }
    assert.throws(() => session.importProject({ ...legacy, identity: { ...legacy.identity, hybrid: 'wrong' } }), /differs/);
    assert.throws(() => session.importProject({ ...legacy, identity: { ...legacy.identity, engine: 'wrong' } }), /differs/);
    const changedUnusedModel = session.exportProject();
    changedUnusedModel.identity.anchor = 'wrong';
    assert.throws(() => session.importProject(changedUnusedModel), /differs/, 'new projects verify every registered model');
    const sixAi = session.exportProject();
    sixAi.identity = {
      engine: identity.engine,
      hybrid: identity.hybrid,
      hybridnight: identity.hybridnight,
      anchor: identity.anchor,
      anchor2: identity.anchor2,
    };
    session.importProject(sixAi);
    assert.deepEqual(session.exportProject().identity, identity, 'old six-AI projects upgrade without losing tapes');
    const invalid = structuredClone(sixAi);
    invalid.identity.anchor2 = 'wrong';
    assert.throws(() => session.importProject(invalid), /differs/);
    assert.throws(() => session.importProject({ ...sixAi, config: { seed: 11, controllers: ['fable', 'manual'] } }), /fingerprint/);

    // Modern projects with missing new built-ins AND obsolete unused imported-* keys (e.g. promoted T1.0) upgrade cleanly.
    const fullIdentity = {
      ...identity,
      prism2: 'p2', r21: 'r21', neon1: 'n1', neon15: 'n15', neon2: 'n2', neon3: 'n3', neon3agg: 'n3a',
      t05: 't05', t08r2: 't08r2', t10: 't10',
    };
    const modern = new TasSession(adapter, { seed: 11, controllers: ['r21', 'laika'] }, fullIdentity);
    try {
      const preT05 = modern.exportProject();
      delete preT05.identity.t05;
      delete preT05.identity.t08r2;
      delete preT05.identity.t10;
      delete preT05.identity.anchor3;
      delete preT05.identity.hybridnight2;
      delete preT05.identity.hybrid_src;
      modern.importProject(preT05);
      assert.deepEqual(modern.exportProject().identity, fullIdentity, 'pre-T0.5 projects upgrade seamlessly');
      assert.throws(() => modern.importProject({ ...preT05, config: { seed: 11, controllers: ['t05', 'laika'] } }), /fingerprint/);

      const withRetiredImport = modern.exportProject();
      delete withRetiredImport.identity.t10;
      withRetiredImport.identity['imported-obs-dfcac7be0ab9'] = 'observer-v1/old/old';
      modern.importProject(withRetiredImport);
      assert.deepEqual(modern.exportProject().identity, fullIdentity, 'unused retired imported-* keys upgrade cleanly');

      const tampered = structuredClone(preT05);
      tampered.identity.r21 = 'wrong';
      assert.throws(() => modern.importProject(tampered), /differs/);
    } finally { modern.dispose(); }
  } finally { session.dispose(); }
});

test('legacy imported T1.0 controller alias normalizes to built-in t10 and resolves absolute asset URLs', () => {
  assert.equal(normalizeControllerId('imported-obs-dfcac7be0ab9'), 't10');
  assert.equal(normalizeControllerId('t10'), 't10');
  assert.equal(normalizeControllerId('follow'), 'follow');
  const fromAlias = observerAssetUrls('imported-obs-dfcac7be0ab9');
  const fromBuiltin = observerAssetUrls('t10');
  assert.deepEqual(fromAlias, fromBuiltin);
  assert.ok(fromBuiltin.wasmUrl.endsWith('/assets/t10/kfbot.wasm'));
  assert.ok(fromBuiltin.weightsUrl.endsWith('/assets/t10/kfnet.bin'));
  assert.ok(/^(file:|https?:)/.test(fromBuiltin.weightsUrl), 'resolved via import.meta.url rather than page-relative path');
});
