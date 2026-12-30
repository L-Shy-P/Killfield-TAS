import { HybridPolicy as FablePolicy } from './vendor/fable-hybrid.js?v=3493a5d9';
import { FABLE_IMPLEMENTATION } from './fable.js?v=fable-20261118';
import { HybridPolicy as PrismHybridPolicy } from './prism-hybrid.js?v=t05-perf-20261128';
import { loadPrism2 } from './prism2.js?v=tas-release-20261225a';
import { loadV4, getV4WasmBytes, unloadV4 } from './v4bot.js?v=ux9-perf-20261203';
import { loadR21, loadT05, loadT08r2, loadT10, unloadSharedObserver, createObserverPolicy, readResponseBytes } from './r21.js?v=tas-release-20261229b';
import { loadV7, unloadV7 } from './v7.js?v=tas-release-20261208a';
import { loadInfinity, loadInfinityGuide, loadInfinityG2, unloadInfinity, unloadInfinityGuide, unloadInfinityG2 } from './infinity.js?v=tas-release-20261228c';
import { loadLocalBridge, unloadLocalBridge } from './local-bridge.js?v=tas-release-20261229f';
import { HybridPolicy } from './hybrid.js?v=tas-release-20261225a';
import { readBrowserModel } from './portable-ai.js?v=tas-perf-resume-20261202';

/** 运行时控制器注册表，观看、对战和 TAS 共用。
 * 排序规则：神经网络优先、大模型优先、高版本号优先、强力 AI 优先；
 * 纯算法 / 搜索 AI（Infinity 纯搜索、Killfield、Laika）始终排在分割线下方，Killfield 倒数第二、Laika 最后。
 */
const BASE_CONTROLLERS = [
  { id: 't10', name: 'T1.0 网络', nameZh: 'T1.0 网络', nameEn: 'T1.0 Net', kind: 'policy', stateful: 't10', hasEval: true, parameterEstimate: 115497000 },
  { id: 't08r2', name: 'T0.8r2 网络', nameZh: 'T0.8r2 网络', nameEn: 'T0.8r2 Net', kind: 'policy', stateful: 't08r2', hasEval: true, parameterEstimate: 129500000 },
  { id: 't05', name: 'T0.5 网络', nameZh: 'T0.5 网络', nameEn: 'T0.5 Net', kind: 'policy', stateful: 't05', hasEval: true, parameterEstimate: 115400000 },
  { id: 'r21', name: 'R2.1 网络', nameZh: 'R2.1 网络', nameEn: 'R2.1 Net', kind: 'policy', stateful: 'r21', parameterCount: 12207025 },
  { id: 'v71', name: 'V7.1 (9.25B)', kind: 'v7', tas: false, engine: 'kfv7', parameterCount: 11645399 },
  { id: 'neon3', name: 'Neon 3', kind: 'policy', stateful: 'neon', neonKind: 3, parameterEstimate: 2410000 },
  { id: 'neon3agg', name: 'Neon 3激进版', nameZh: 'Neon 3 激进版', nameEn: 'Neon 3 Aggro', kind: 'policy', stateful: 'neon', neonKind: 4, parameterEstimate: 2410000 },
  { id: 'neon2', name: 'Neon 2', kind: 'policy', stateful: 'neon', neonKind: 2, parameterEstimate: 1766000 },
  { id: 'prism2', name: 'Prism 2', kind: 'policy', stateful: 'prism2', parameterCount: 791671 },
  { id: 'neon15', name: 'Neon 1.5', kind: 'policy', stateful: 'neon', neonKind: 1, parameterEstimate: 496000 },
  { id: 'neon1', name: 'Neon 1', kind: 'policy', stateful: 'neon', neonKind: 0, parameterEstimate: 334200 },
  { id: 'anchor3', name: 'Anchor V3', kind: 'policy', manifest: 'assets/anchor_v3.json', weights: 'assets/anchor_v3.bin', parameterCount: 268669, upstream: true },
  { id: 'challenge_u38', name: 'KataRun2 u38', kind: 'policy', manifest: 'assets/challenge_u38.json', weights: 'assets/challenge_u38.bin', parameterCount: 268669, upstream: true },
  { id: 'fable', name: 'Fable 5.2', kind: 'policy', manifest: 'assets/fable_hybrid.json', weights: 'assets/fable_hybrid.bin', parameterCount: 261501 },
  { id: 'hybridnight2', name: 'HybridNight 2', kind: 'policy', manifest: 'assets/hybrid_night2.json', weights: 'assets/hybrid_night2.bin', parameterCount: 261501, upstream: true },
  { id: 'anchor2', name: 'Anchor2', kind: 'policy', manifest: 'assets/anchor2.json', weights: 'assets/anchor2.bin', parameterCount: 261501 },
  { id: 'hybrid_src', name: 'Hybrid (源版)', nameZh: 'Hybrid (源版)', nameEn: 'Hybrid (Upstream)', kind: 'policy', manifest: 'assets/fable_hybrid.json', weights: 'assets/fable_hybrid.bin', parameterCount: 261501, upstream: true },
  { id: 'hybridnight', name: 'HybridNight', kind: 'policy', manifest: 'assets/hybrid_night.json', weights: 'assets/hybrid_night.bin', parameterCount: 261501 },
  { id: 'anchor', name: 'Anchor', kind: 'policy', manifest: 'assets/anchor.json', weights: 'assets/anchor.bin', parameterCount: 261501 },
  { id: 'hybrid', name: 'Hybrid', kind: 'policy', manifest: 'assets/hybrid.json', weights: 'assets/hybrid.bin', parameterCount: 228280 },
  { id: 'infinity_g1', name: 'Infinity G1', nameZh: 'Infinity G1', nameEn: 'Infinity G1', kind: 'policy', stateful: 'infinity_g1', parameterCount: 112874, assetBytes: 451496 },
  { id: 'infinity_g2', name: 'Infinity G2', nameZh: 'Infinity G2', nameEn: 'Infinity G2', kind: 'policy', stateful: 'infinity_g2', parameterCount: 70656, assetBytes: 606172 },
  // ---- 纯算法 / 搜索 AI（始终位于分割线下方） ----
  { id: 'infinity', name: 'Infinity (纯搜索)', nameZh: 'Infinity (纯搜索)', nameEn: 'Infinity (Search)', kind: 'policy', stateful: 'infinity', pureSearch: true, assetBytes: 315747 },
  { id: 'killfield', name: 'Killfield', kind: 'engine' },
  { id: 'laika', name: 'Laika', kind: 'engine' },
];

/** 源仓库（Cichlider/killfield）自带的三个模型 ID。 */
export const UPSTREAM_BUILTIN_IDS = Object.freeze(['anchor3', 'hybridnight2', 'hybrid_src']);
/** 启动时默认自动加载的模型（源仓库三款轻量模型 + 默认 Hybrid，总计约 4 MB 内存）。 */
export const DEFAULT_AUTO_LOAD_MODELS = Object.freeze(['anchor3', 'hybridnight2', 'hybrid_src', 'hybrid']);

/** 可变的注册表；导入模型时按参数量级插入合适位置，引用方无需重新导入模块。 */
export const AI_CONTROLLERS = BASE_CONTROLLERS.map((spec) => ({ ...spec }));
export const CONTROLLER_NAMES = Object.create(null);

export function syncControllerLanguage(language = 'zh') {
  const en = language === 'en';
  for (const spec of AI_CONTROLLERS) {
    if (en && spec.nameEn) spec.name = spec.nameEn;
    else if (!en && spec.nameZh) spec.name = spec.nameZh;
  }
  for (const key of Object.keys(CONTROLLER_NAMES)) delete CONTROLLER_NAMES[key];
  for (const { id, name } of AI_CONTROLLERS) CONTROLLER_NAMES[id] = name;
}
export const TAS_CONTROLLER_IDS = ['manual'];
export const LEGACY_TAS_CONTROLLER_IDS = Object.freeze(['manual', 'hybrid', 'laika', 'killfield']);
export const POLICY_CONTROLLERS = [];

function refreshRegistry() {
  for (const key of Object.keys(CONTROLLER_NAMES)) delete CONTROLLER_NAMES[key];
  for (const { id, name } of AI_CONTROLLERS) CONTROLLER_NAMES[id] = name;
  TAS_CONTROLLER_IDS.length = 1;
  POLICY_CONTROLLERS.length = 0;
  for (const spec of AI_CONTROLLERS) {
    if (spec.tas !== false) TAS_CONTROLLER_IDS.push(spec.id);
    if (spec.kind === 'policy') POLICY_CONTROLLERS.push(spec);
  }
}
refreshRegistry();

export const isPolicyController = (id) => POLICY_CONTROLLERS.some((controller) => controller.id === id);
export const isStatefulController = (id) => POLICY_CONTROLLERS.some((controller) => controller.id === id && !!controller.stateful);
export const isLocalBridgeController = (id) => POLICY_CONTROLLERS.some((controller) => controller.id === id && controller.stateful === 'local-bridge');
export const isObserverController = (id) => POLICY_CONTROLLERS.some((controller) => controller.id === id &&
  (controller.stateful === 'r21' || controller.stateful === 't05' || controller.stateful === 't08r2' || controller.stateful === 't10' || controller.stateful === 'observer' || controller.stateful === 'local-bridge'));
export const hasEvalHeadController = (id) => POLICY_CONTROLLERS.some((controller) => controller.id === id && !!controller.hasEval);
export const isV7Controller = (id) => AI_CONTROLLERS.some((controller) => controller.id === id && controller.kind === 'v7');
export const isTasController = (id) => TAS_CONTROLLER_IDS.includes(id);
export const controllerSpec = (id) => AI_CONTROLLERS.find((controller) => controller.id === id) ?? null;
export const isAlgorithmicController = (specOrId) => {
  const spec = typeof specOrId === 'string' ? controllerSpec(specOrId) : specOrId;
  return !!spec && (spec.kind === 'engine' || !!spec.pureSearch);
};
export const isInfinityController = (id) => {
  const spec = controllerSpec(id);
  return spec?.stateful === 'infinity' || spec?.stateful === 'infinity_g1' || spec?.stateful === 'infinity_g2';
};
/** Insert a single silent `{ separator: true }` item between neural and pure-algorithmic options. */
export function insertAlgorithmicSeparator(items) {
  const out = [];
  let sawNeural = false;
  let inserted = false;
  for (const item of items) {
    if (item?.separator) continue;
    const spec = controllerSpec(item?.id ?? item?.value);
    if (!spec) { out.push(item); continue; }
    if (isAlgorithmicController(spec)) {
      if (sawNeural && !inserted) {
        out.push({ separator: true });
        inserted = true;
      }
    } else {
      sawNeural = true;
    }
    out.push(item);
  }
  return out;
}

function effectiveParamCount(spec) {
  const raw = spec?.parameterCount ?? spec?.parameterEstimate
    ?? spec?.browserEntry?.parameterCount ?? spec?.browserEntry?.parameterEstimate ?? 0;
  if (Number.isFinite(raw) && raw > 0) return raw;
  const weightBytes = spec?.assetSizes?.['kfnet.bin'] ?? spec?.bytes ?? 0;
  if (spec?.kfrVersion >= 1 && weightBytes > 40) {
    const width = spec.kfrVersion < 3 ? 4 : spec.kfrDtype === 1 ? 1 : [2, 3].includes(spec.kfrDtype) ? 2 : 0;
    if (width) return Math.floor(weightBytes / width);
  }
  return spec?.stateful === 'observer' ? 12000000 : 250000;
}

function magnitudeTier(params) {
  return params > 0 ? Math.floor(Math.log10(params)) : -1;
}

/** 注册一个控制器（内置或导入）。重复 id 返回 false。导入项按参数量级排序并始终位于引擎模型之前。 */
export function registerAiController(spec) {
  if (!spec || typeof spec.id !== 'string' || !spec.id || typeof spec.name !== 'string') return false;
  if (AI_CONTROLLERS.some((controller) => controller.id === spec.id)) return false;
  const copy = { ...spec };
  if (copy.pinTop) {
    const order = Number.isFinite(copy.pinOrder) ? copy.pinOrder : 0;
    let insertAt = AI_CONTROLLERS.findIndex((existing) => {
      if (!existing.pinTop) return true;
      const exOrder = Number.isFinite(existing.pinOrder) ? existing.pinOrder : 0;
      return order < exOrder;
    });
    if (insertAt < 0) insertAt = AI_CONTROLLERS.length;
    AI_CONTROLLERS.splice(insertAt, 0, copy);
  } else if (copy.imported) {
    const params = effectiveParamCount(copy);
    const tier = magnitudeTier(params);
    let insertAt = AI_CONTROLLERS.findIndex((existing) => {
      if (existing.pinTop) return false;
      if (isAlgorithmicController(existing)) return true;
      const exParams = effectiveParamCount(existing);
      const exTier = magnitudeTier(exParams);
      if (tier !== exTier) return tier > exTier;
      return params > exParams;
    });
    if (insertAt < 0) insertAt = AI_CONTROLLERS.length;
    AI_CONTROLLERS.splice(insertAt, 0, copy);
  } else {
    AI_CONTROLLERS.push(copy);
  }
  refreshRegistry();
  return true;
}

/** 移除一个导入的控制器。内置项不可移除。 */
export function unregisterAiController(id) {
  if (BASE_CONTROLLERS.some((controller) => controller.id === id)) return false;
  const index = AI_CONTROLLERS.findIndex((controller) => controller.id === id);
  if (index < 0) return false;
  AI_CONTROLLERS.splice(index, 1);
  refreshRegistry();
  return true;
}

const STATIC_POLICY_CONTROLLERS = () => POLICY_CONTROLLERS.filter((c) => !c.stateful && !c.imported);
const NEON_CONTROLLERS = () => POLICY_CONTROLLERS.filter((c) => c.stateful === 'neon');

// Verified SHA-256 fingerprints of built-in lazy-loaded models (matches files.sha256.json).
// Replaced with live hashes automatically whenever a model is loaded on demand.
export const BUILTIN_LAZY_FINGERPRINTS = Object.freeze({
  hybrid: '6787af7e9c6dabd4fd4d9fe1017faf41c278820c774020deb8a5a330fd2e7fe3/a6919c8f41469595081520e23c2733b0aadb2093987b3964c3893c8efb9a5c2d',
  hybrid_src: 'c0dd42f6b5c8362f18c9d68b115136deab4c75a2b1d8613053ffe873a5020bae/96d48cdfcd9a86e6cdcb841af5f6da173f47aa7e26a7fd167b80292a11bad83c',
  hybridnight: 'efaa038254ecaff9858ffa7ea5891b5f06a39eaf8bc7513d25a957a9cb88f627/d76e0ff8a66f4f401a32417d44efc5d529b983088a0c6672bc7bb53cc995703a',
  hybridnight2: 'ab3198e6fa22b328a1ce5683efbd7ea5c6b5267475c9d7fac8277dc0c09c2a77/de3b1d7ecec51f933db3dcaff5f6911ff6b275410bafaaeb3a06150e62dad7a0',
  fable: `c0dd42f6b5c8362f18c9d68b115136deab4c75a2b1d8613053ffe873a5020bae/96d48cdfcd9a86e6cdcb841af5f6da173f47aa7e26a7fd167b80292a11bad83c/${FABLE_IMPLEMENTATION}`,
  anchor: '67ab7b9abc943abe22583d2ae6baed956d982829df34a294144e7cad53b20692/4e111e47bdd42807ad276d3cb8e33afd025839624e80263de5e83bf23bccfd49',
  anchor2: 'c990278364d0a310ecd5efd0c68e809df7090666c0b1c735592d8844e4a3b3a2/b5b899c1e20bdf7c45f751fa2505a4c75593ebfb2bbc5b4ae1f308fc69f8d014',
  anchor3: 'aacede016fd7a1677f9957fc3ff53af3e9823bc3abda0dc647281b5aff94c63a/15d9e08949a11814598e9c72ca4efa6601ee39b72762eb73283fb2aff0993156',
  t10: 't10-v1/adb7c378309e912972cf88884c9361b651bc10db453f20c3dda9cf7a5b60c145/2f112cc7ab8cdf42b77a78235a52025820bd199662d851ccc3f37b4472422ae9',
  t08r2: 't08r2-v1/0580591f09cf3a94958f87a5132f7fdeab282ca9855178aa2e9bb11e694b5404/7b8760ae71ce4ab98880462c1379fe4bfcaff2da609dc50039134e307d9d0d9a',
  t05: 't05-v1/b8605b8adbdf1f22e43f63526d32e9cd0e996aecd73ebdf78bb25cc3c2b74297/2c2fe18260c170afda01ebe566146e47538f00696b212f50c0638d2826771936',
  r21: 'r21-v1/1f1d85230e03cd185c5403ac5d8989280b813de6bf7dce8d018b8f091dba76fd/7b45cc4a86ab43f8beb5330d3679ddc722e24e59e97d53346de0b7375c242140',
  challenge_u38: '482dd47b003459ed01397651c9007d190d9e73348288678c96713023b8a1f096/2684e35f365a76b5f4fb8835406d18947350d4939790d030cd743cd0ea591e10',
  infinity_g1: 'infinity-g1-v1/6b4b937c91496ade50f16053148493625c678902da677c1f7b556c172430c203/be5e057323ff900e0c44866dfebe10e1b881a3d20fceea74ba51b1f80e3aadb3',
  infinity_g2: 'infinity-g2-v1/6b4b937c91496ade50f16053148493625c678902da677c1f7b556c172430c203/963640991fcb244d37d97d1fafa7af8c1270df976e922514ee9ae074f0d922dc/066013146d97688cc59abde3399ef1e110e4bff9c0fdef0f370e4070af774777',
  infinity: 'infinity-v1/6b4b937c91496ade50f16053148493625c678902da677c1f7b556c172430c203',
  prism2: 'prism2-v1/897b32fde505fa3d60d52efed3383162e7219cf43d346a50e4e0d1c5fe18ca29/96d48cdfcd9a86e6cdcb841af5f6da173f47aa7e26a7fd167b80292a11bad83c/15d9e08949a11814598e9c72ca4efa6601ee39b72762eb73283fb2aff0993156/de3b1d7ecec51f933db3dcaff5f6911ff6b275410bafaaeb3a06150e62dad7a0',
  neon1: 'neon-live-v1/0/e8330b68f25fc5fdf9f4721a8c56cdf8dd7366ac24041f9c3bfb1af9f01fad61',
  neon15: 'neon-live-v1/1/e8330b68f25fc5fdf9f4721a8c56cdf8dd7366ac24041f9c3bfb1af9f01fad61',
  neon2: 'neon-live-v1/2/e8330b68f25fc5fdf9f4721a8c56cdf8dd7366ac24041f9c3bfb1af9f01fad61',
  neon3: 'neon-live-v1/3/e8330b68f25fc5fdf9f4721a8c56cdf8dd7366ac24041f9c3bfb1af9f01fad61',
  neon3agg: 'neon-live-v1/4/e8330b68f25fc5fdf9f4721a8c56cdf8dd7366ac24041f9c3bfb1af9f01fad61',
});

const lazyLoads = new WeakMap();
const loaderClasses = new WeakMap();
const fingerprints = new WeakMap();

async function fetchBinaryWithProgress(url, { onProgress, signal } = {}) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`模型资源加载失败 (${res.status}): ${url}`);
  let lastReport = -Infinity;
  return readResponseBytes(res, onProgress && ((loaded, total) => {
    const now = performance.now();
    if (!(total && loaded >= total) && now - lastReport < 60) return;
    lastReport = now;
    onProgress({ stage: 'download', loaded, total });
  }));
}

// Legacy imported model IDs promoted to first-class built-ins.
export const LEGACY_CONTROLLER_ALIASES = Object.freeze({
  'imported-obs-dfcac7be0ab9': 't10',
});

export function normalizeControllerId(id) {
  if (typeof id !== 'string') return id;
  return LEGACY_CONTROLLER_ALIASES[id] ?? id;
}

/** 返回观测式模型（含内置与本地磁盘导入）的 URL 配置，供后台 Worker 直接流式拉取（避免跨线程复制 200MB+ 权重）。 */
export function observerAssetUrls(id) {
  id = normalizeControllerId(id);
  const assetHref = (rel) => new URL(`../${rel}`, import.meta.url).href;
  if (id === 't10') {
    return {
      wasmUrl: assetHref('assets/t10/kfbot.wasm'),
      weightsUrl: assetHref('assets/t10/kfnet.bin'),
      search: { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 },
      matrix: false,
      label: 'T1.0',
    };
  }
  if (id === 't08r2') {
    return {
      wasmUrl: assetHref('assets/t08r2/kfbot.wasm'),
      weightsUrl: assetHref('assets/t08r2/kfnet.bin'),
      search: { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 },
      matrix: false,
      label: 'T0.8r2',
    };
  }
  if (id === 't05') {
    return {
      wasmUrl: assetHref('assets/t05/kfbot.wasm'),
      weightsUrl: assetHref('assets/t05/kfnet.bin'),
      search: { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 },
      matrix: false,
      label: 'T0.5',
    };
  }
  if (id === 'r21') {
    return {
      wasmUrl: assetHref('assets/r21/kfbot.wasm'),
      weightsUrl: assetHref('assets/r21/kfnet.bin'),
      search: null,
      matrix: false,
      label: 'R2.1',
    };
  }
  const spec = controllerSpec(id);
  if (spec?.stateful === 'observer' && spec.assets?.wasmUrl && spec.assets?.weightsUrl) {
    return {
      wasmUrl: spec.assets.wasmUrl,
      weightsUrl: spec.assets.weightsUrl,
      search: spec.search ?? null,
      matrix: !!spec.matrix,
      label: spec.name,
    };
  }
  return null;
}

// Boot loads only the configured auto-load set (defaults to upstream repo models + Hybrid).
export async function loadCorePolicies(PolicyClass = HybridPolicy, FablePolicyClass = FablePolicy, initialIds = DEFAULT_AUTO_LOAD_MODELS) {
  const map = new Map();
  loaderClasses.set(map, { PolicyClass, FablePolicyClass });
  const ids = [...new Set(initialIds ?? [])].filter((id) => isPolicyController(id));
  await Promise.all(ids.map((id) => ensurePolicyLoaded(map, id)));
  return map;
}

export async function ensurePolicyLoaded(policies, id, { onProgress, signal } = {}) {
  if (!id || !isPolicyController(id) || policies.has(id)) return policies.get(id) ?? null;
  const spec = controllerSpec(id);
  if (!spec) return null;
  if (signal?.aborted) {
    const err = signal.reason instanceof Error ? signal.reason : new Error('Aborted');
    if (err.name !== 'AbortError') err.name = 'AbortError';
    throw err;
  }
  const group = spec.imported || !spec.stateful ? spec.id : spec.stateful;
  const emit = (info) => onProgress?.({ id, name: spec.name, ...info });
  let mapInFlight = lazyLoads.get(policies);
  if (!mapInFlight) lazyLoads.set(policies, mapInFlight = new Map());
  if (!mapInFlight.has(group)) {
    const task = (async () => {
      if (spec.browserEntry) {
        const entry = await readBrowserModel(id);
        if (!entry?.weights) throw new Error(`模型文件不可用: ${spec.name}`);
        const { PolicyClass } = loaderClasses.get(policies) ?? { PolicyClass: HybridPolicy };
        const policy = entry.kind === 'observer'
          ? await createObserverPolicy(entry.wasmBytes, entry.weights, {
            label: entry.name, search: entry.search ?? null, matrix: !!entry.matrix,
          })
          : new PolicyClass(entry.manifest, new Float32Array(entry.weights));
        const { name, arch, parameterCount, parameterEstimate } = entry;
        Object.assign(spec.browserEntry, { name, arch, parameterCount, parameterEstimate });
        Object.assign(spec, { name, arch, parameterCount, parameterEstimate, hasEval: !!policy.hasEval, hasLogits: !!policy.hasLogits });
        refreshRegistry();
        policies.set(id, policy);
      } else if (!spec.stateful) {
        const { PolicyClass, FablePolicyClass } = loaderClasses.get(policies) ?? { PolicyClass: HybridPolicy, FablePolicyClass: FablePolicy };
        const Policy = id === 'fable' ? FablePolicyClass : PolicyClass;
        policies.set(id, await Policy.load(spec.manifest, spec.weights));
      } else if (spec.stateful === 'local-bridge') {
        const policy = await loadLocalBridge(spec, { onProgress: emit, signal });
        Object.assign(spec, {
          hasLogits: !!policy.hasLogits,
          hasEval: !!policy.hasEval,
          device: policy.device,
          slots: policy.slots,
        });
        policies.set(spec.id, policy);
      } else if (spec.stateful === 'observer' && spec.assets?.wasmUrl && spec.assets?.weightsUrl) {
        const [wasmBytes, weights] = await Promise.all([
          fetchBinaryWithProgress(spec.assets.wasmUrl, { signal }),
          fetchBinaryWithProgress(spec.assets.weightsUrl, { onProgress: emit, signal }),
        ]);
        emit({ stage: 'compile' });
        const policy = await createObserverPolicy(wasmBytes, weights, {
          label: spec.name,
          search: spec.search ?? null,
          matrix: !!spec.matrix,
        });
        policies.set(spec.id, { ...policy, assets: spec.assets });
      } else if (group === 't10') {
        const t10 = await loadT10();
        policies.set('t10', {
          create: t10.create, wasmBytes: t10.wasmBytes, weights: t10.weights, module: t10.module,
          search: { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 },
          matrix: false, label: 'T1.0', hasLogits: true, hasEval: true,
        });
      } else if (group === 't08r2') {
        const t08 = await loadT08r2();
        policies.set('t08r2', {
          create: t08.create, wasmBytes: t08.wasmBytes, weights: t08.weights, module: t08.module,
          search: { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 },
          matrix: false, label: 'T0.8r2', hasLogits: true, hasEval: true,
        });
      } else if (group === 't05') {
        const t05 = await loadT05();
        policies.set('t05', {
          create: t05.create, wasmBytes: t05.wasmBytes, weights: t05.weights, module: t05.module,
          search: { settle: true, safety: true, shadow: false, safetyHorizon: 12, settleMs: 6 },
          matrix: false, label: 'T0.5', hasLogits: true, hasEval: true,
        });
      } else if (group === 'r21') {
        const r21 = await loadR21();
        policies.set('r21', {
          create: r21.create, wasmBytes: r21.wasmBytes, weights: r21.weights, module: r21.module,
          search: null, matrix: false, label: 'R2.1', hasLogits: true, hasEval: false,
        });
      } else if (group === 'infinity') {
        const inf = await loadInfinity();
        policies.set('infinity', {
          create: inf.create, wasmBytes: inf.wasmBytes, module: inf.module,
          label: 'Infinity', pureSearch: true, hasLogits: false, hasEval: false,
        });
      } else if (group === 'infinity_g1') {
        const g1 = await loadInfinityGuide();
        policies.set('infinity_g1', {
          create: g1.create, wasmBytes: g1.wasmBytes, weights: g1.weights, module: g1.module,
          label: 'Infinity G1', hasLogits: false, hasEval: false,
        });
      } else if (group === 'infinity_g2') {
        const g2 = await loadInfinityG2();
        policies.set('infinity_g2', {
          create: g2.create, wasmBytes: g2.wasmBytes, treeWasmBytes: g2.treeWasmBytes, weights: g2.weights, module: g2.module,
          label: 'Infinity G2', hasLogits: false, hasEval: false,
        });
      } else if (group === 'prism2') {
        const [fable, anchorV3, hybridNight2] = await Promise.all([
          ensurePolicyLoaded(policies, 'fable', { signal }),
          PrismHybridPolicy.load('assets/anchor_v3.json', 'assets/anchor_v3.bin'),
          PrismHybridPolicy.load('assets/hybrid_night2.json', 'assets/hybrid_night2.bin'),
        ]);
        const prismFactory = await loadPrism2(fable, anchorV3, hybridNight2);
        policies.set('prism2', {
          create: prismFactory,
          wasmBytes: prismFactory.wasmBytes,
          components: [fable, anchorV3, hybridNight2],
        });
      } else if (group === 'neon') {
        const neons = NEON_CONTROLLERS();
        const [v4Bytes, ...neonFactories] = await Promise.all([
          getV4WasmBytes(),
          ...neons.map(({ neonKind }) => loadV4(neonKind)),
        ]);
        neons.forEach(({ id: neonId, neonKind }, index) => {
          policies.set(neonId, { create: neonFactories[index], neonKind, wasmBytes: v4Bytes });
        });
      }
    })().finally(() => { mapInFlight.delete(group); });
    mapInFlight.set(group, task);
  }
  // Attach streaming byte progress listener for observer models even if download is already in-flight.
  let progressWaiter = null;
  if (onProgress || signal) {
    if (group === 't10') progressWaiter = loadT10({ onProgress: emit, signal });
    else if (group === 't08r2') progressWaiter = loadT08r2({ onProgress: emit, signal });
    else if (group === 't05') progressWaiter = loadT05({ onProgress: emit, signal });
    else if (group === 'r21') progressWaiter = loadR21({ onProgress: emit, signal });
    else if (spec.storage !== 'disk') emit({ stage: 'download', loaded: 0, total: 0 });
  }
  const waitTask = mapInFlight.get(group);
  if (signal) {
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        const err = signal.reason instanceof Error ? signal.reason : new Error('Aborted');
        if (err.name !== 'AbortError') err.name = 'AbortError';
        reject(err);
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.all([waitTask, progressWaiter].filter(Boolean)).then(
        () => { signal.removeEventListener('abort', onAbort); resolve(); },
        (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
      );
    });
  } else {
    await waitTask;
    if (progressWaiter) await progressWaiter;
  }
  return policies.get(id) ?? null;
}

/** 卸载策略并释放底层共享权重 / WASM 缓存，返回本次一并释放的全部控制器 ID 列表。 */
export function unloadPolicy(policies, id) {
  if (!policies || !id) return [];
  const spec = controllerSpec(id);
  if (!spec || spec.kind !== 'policy') return [];
  if (spec.stateful === 'neon') {
    const removed = [];
    for (const neon of NEON_CONTROLLERS()) {
      if (policies.delete(neon.id)) removed.push(neon.id);
    }
    unloadV4();
    return removed.length ? removed : [id];
  }
  const existing = policies.get(id);
  policies.delete(id);
  if (id === 'infinity') {
    unloadInfinity();
    return [id];
  }
  if (id === 'infinity_g1') {
    unloadInfinityGuide();
    return [id];
  }
  if (id === 'infinity_g2') {
    unloadInfinityG2();
    return [id];
  }
  if (spec.stateful === 'local-bridge') {
    unloadLocalBridge(spec.id);
    return [spec.id];
  }
  if (isObserverController(id)) {
    unloadSharedObserver(id, existing?.module ?? null);
  }
  return [id];
}

export async function loadPolicies(PolicyClass, FablePolicyClass = FablePolicy) {
  // 并发启动所有静态/状态模型与 wasm 的拉取与编译。
  const map = await loadCorePolicies(PolicyClass, FablePolicyClass);
  await Promise.all([
    ...STATIC_POLICY_CONTROLLERS().map(({ id }) => ensurePolicyLoaded(map, id)),
    ensurePolicyLoaded(map, 'prism2'),
    ensurePolicyLoaded(map, 'r21'),
    ensurePolicyLoaded(map, 't05'),
    ensurePolicyLoaded(map, 't08r2'),
    ensurePolicyLoaded(map, 't10'),
    ensurePolicyLoaded(map, 'neon3'),
  ]);
  return map;
}

// Register the library index without opening weights. A browser entry is looked up by ID on demand.
export async function loadImportedPolicies(policies, HybridPolicyClass, entries) {
  if (!loaderClasses.has(policies)) {
    loaderClasses.set(policies, { PolicyClass: HybridPolicyClass, FablePolicyClass: FablePolicy });
  }
  const registered = [];
  for (const entry of entries) {
    const localBridge = entry.kind === 'local-bridge';
    const observer = entry.kind === 'observer';
    const disk = observer && entry.storage === 'disk' && entry.assets?.wasmUrl && entry.assets?.weightsUrl;
    const spec = {
      id: entry.id,
      name: entry.name,
      nameZh: entry.nameZh ?? entry.name,
      nameEn: entry.nameEn ?? entry.name,
      kind: 'policy',
      imported: true,
      stateful: localBridge ? 'local-bridge' : (observer ? 'observer' : undefined),
      hasLogits: !!entry.hasLogits,
      hasEval: !!entry.hasEval,
      tas: entry.tas !== false,
      arch: entry.arch,
      archEn: entry.archEn ?? entry.arch,
      fingerprint: entry.fingerprint,
      parameterCount: entry.parameterCount,
      parameterEstimate: entry.parameterEstimate,
      bytes: entry.bytes,
      assetSizes: entry.assetSizes,
      kfrVersion: entry.kfrVersion,
      kfrDtype: entry.kfrDtype,
      pinTop: !!entry.pinTop,
      pinOrder: Number.isFinite(entry.pinOrder) ? entry.pinOrder : 0,
    };
    if (localBridge) {
      Object.assign(spec, {
        storage: 'local-bridge',
        bridgeUrl: entry.bridgeUrl || `/api/models/bridge/${encodeURIComponent(entry.id)}`,
        device: entry.device ?? null,
        slots: entry.slots ?? null,
      });
    } else if (disk) {
      Object.assign(spec, { storage: 'disk', assets: entry.assets, search: entry.search ?? null, matrix: !!entry.matrix });
    } else {
      const { weights, wasmBytes, manifest, ...metadata } = entry;
      spec.browserEntry = weights || wasmBytes || manifest ? metadata : entry;
    }
    if (registerAiController(spec)) registered.push(spec.id);
  }
  return registered;
}

export function policyForController(policies, id) {
  if (!isPolicyController(id) || !policies.has(id)) throw new Error(`Policy not loaded: ${id}`);
  return policies.get(id);
}

/** 所有已加载策略的确定性 SHA-256 指纹（用于 TAS 校验）；并发哈希提速启动，可选包含内置懒加载模型指纹。 */
export async function policyFingerprints(policies, sha256, { includeLazyBuiltins = false } = {}) {
  const enc = new TextEncoder();
  let v4HashPromise = null;
  const loaded = POLICY_CONTROLLERS.filter((spec) => policies.has(spec.id));
  const entries = await Promise.all(loaded.map(async (spec) => {
    const policy = policies.get(spec.id);
    let byModel = fingerprints.get(policy);
    if (!byModel) fingerprints.set(policy, byModel = new Map());
    if (!byModel.has(spec.id)) {
      const work = computeFingerprint(spec, policy);
      byModel.set(spec.id, work);
      work.catch(() => byModel.delete(spec.id));
    }
    return byModel.get(spec.id);
  }));

  async function computeFingerprint(spec, policy) {
    if (spec.stateful === 'neon') {
      v4HashPromise ??= sha256(policy.wasmBytes);
      const h = await v4HashPromise;
      return [spec.id, `neon-live-v1/${spec.neonKind}/${h}`];
    }
    if (spec.stateful === 'local-bridge') {
      return [spec.id, spec.fingerprint || `local-bridge-v1/${spec.id}`];
    }
    if (spec.stateful === 'r21' || spec.stateful === 't05' || spec.stateful === 't08r2' || spec.stateful === 't10' || spec.stateful === 'observer') {
      const [wasmHash, weightsHash] = await Promise.all([
        sha256(policy.wasmBytes), sha256(policy.weights),
      ]);
      return [spec.id, `${spec.stateful}-v1/${wasmHash}/${weightsHash}`];
    }
    if (spec.stateful === 'infinity') {
      const h = await sha256(policy.wasmBytes);
      return [spec.id, `infinity-v1/${h}`];
    }
    if (spec.stateful === 'infinity_g1') {
      const [wasmHash, weightsHash] = await Promise.all([sha256(policy.wasmBytes), sha256(policy.weights)]);
      return [spec.id, `infinity-g1-v1/${wasmHash}/${weightsHash}`];
    }
    if (spec.stateful === 'infinity_g2') {
      const [wasmHash, treeHash, weightsHash] = await Promise.all([
        sha256(policy.wasmBytes), sha256(policy.treeWasmBytes), sha256(policy.weights),
      ]);
      return [spec.id, `infinity-g2-v1/${wasmHash}/${treeHash}/${weightsHash}`];
    }
    if (spec.stateful === 'prism2') {
      const hashes = await Promise.all([
        sha256(policy.wasmBytes),
        ...policy.components.map((c) => sha256(c.weights)),
      ]);
      return [spec.id, `prism2-v1/${hashes.join('/')}`];
    }
    const [manifestHash, weightsHash] = await Promise.all([
      sha256(enc.encode(JSON.stringify(policy.manifest))),
      sha256(policy.weights),
    ]);
    return [spec.id, `${manifestHash}/${weightsHash}${spec.id === 'fable' ? `/${FABLE_IMPLEMENTATION}` : ''}`];
  }
  const result = Object.fromEntries(entries);
  if (includeLazyBuiltins) {
    for (const [id, fp] of Object.entries(BUILTIN_LAZY_FINGERPRINTS)) {
      if (!Object.hasOwn(result, id)) result[id] = fp;
    }
  }
  for (const spec of POLICY_CONTROLLERS) {
    if (spec.imported && spec.fingerprint && !Object.hasOwn(result, spec.id)) {
      result[spec.id] = spec.fingerprint;
    }
  }
  return result;
}

/** 用同一份注册表填充观看/对战的模型选择器。 */
export function populateAiPicker(picker, selected, filter = () => true) {
  const select = picker.querySelector('select');
  const menu = picker.querySelector('.controller-menu');
  const choices = AI_CONTROLLERS.filter(filter);
  select.replaceChildren(...choices.map(({ id, name }) => {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = name;
    return option;
  }));
  select.value = Object.hasOwn(CONTROLLER_NAMES, selected) && choices.some(({ id }) => id === selected)
    ? selected : (choices[0]?.id ?? BASE_CONTROLLERS[0].id);
  const divided = insertAlgorithmicSeparator(choices);
  menu.replaceChildren(...divided.map((item) => {
    if (item.separator) {
      const sep = document.createElement('div');
      sep.className = 'controller-menu-sep';
      sep.setAttribute('role', 'separator');
      sep.setAttribute('aria-hidden', 'true');
      return sep;
    }
    const { id, name } = item;
    const option = document.createElement('button');
    option.type = 'button';
    option.setAttribute('role', 'option');
    option.dataset.value = id;
    option.setAttribute('aria-selected', String(id === select.value));
    option.textContent = name;
    return option;
  }));
}

/** V7 运行时（每个对局单独实例化）的懒加载入口与卸载入口。 */
export async function loadV7Runtime(onProgress = null) {
  return loadV7(onProgress);
}

export function unloadV7Runtime() {
  unloadV7();
}
