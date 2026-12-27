/**
 * Killfield TAS Project Compatibility, Custom-Map Envelope & Partial-Preservation Spec (v1).
 *
 * Design principles:
 * 1. Plain seeded projects omit forward-only metadata (`minAppVersion`, `features`) so
 *    older versions of Killfield TAS can still open them seamlessly.
 * 2. Projects using extended features (such as per-map `customMap`) attach a lightweight
 *    compatibility envelope (`schemaVersion`, `appVersion`, `minAppVersion`, `features`,
 *    optional `extensions`) and warn exporters that older builds cannot load those parts.
 * 3. When loading a file produced by a newer version, containing unknown features/models,
 *    or suffering partial corruption, `analyzeAndSalvageProject()` preserves the maximum
 *    valid subset and emits a structured CompatibilityReport classifying every issue by:
 *      - `version_too_new`     (版本过高)
 *      - `unsupported_feature` (当前版本不支持的新特性)
 *      - `missing_controller`  (未知或缺少 AI 模型)
 *      - `corrupt_data`        (数据损坏或字段错误)
 *    along with the exact origin (`source`) and fallback action taken.
 */
import { TAS_FORMAT, TAS_FPS, TAS_MAX_FRAMES, TAS_GENERATOR_INPUT_MASK, isTasSeed, seatRolesValue } from './tas.js?v=tas-release-20261227a';
import { TAS_CONTROLLER_IDS, isPolicyController, normalizeControllerId } from './controllers.js?v=tas-release-20261225a';
import { sanitizeMapEntry, analyseCustomMap, canonicalMapHash } from './map-library.js?v=tas-release-20261225a';

export const CURRENT_PROJECT_SCHEMA_VERSION = 1;
export const CURRENT_APP_VERSION = '0.2.4';
export const MAX_SUPPORTED_PROJECT_VERSION = 7;

export const COMPAT_CAUSES = Object.freeze({
  VERSION_TOO_NEW: 'version_too_new',
  UNSUPPORTED_FEATURE: 'unsupported_feature',
  MISSING_CONTROLLER: 'missing_controller',
  CORRUPT_DATA: 'corrupt_data',
});

export const KNOWN_PROJECT_FEATURES = new Set([
  'custom-maps',
  'generators',
  'recorded-strengths',
  'ranked-replay',
  'action-cache-v3',
]);

const KNOWN_TOP_KEYS = new Set([
  'format', 'version', 'fps', 'identity', 'config', 'activeMapIndex',
  'maps', 'slots', 'inputs', 'frame', 'tas',
  'schemaVersion', 'appVersion', 'minAppVersion', 'features', 'extensions',
]);

const KNOWN_MAP_KEYS = new Set([
  'id', 'frame', 'inputs', 'generators', 'completed', 'endFrame', 'paddingFrames',
  'length', 'customMap', 'extensions',
]);

/** Compare semver strings like "0.2.3" vs "0.3.0". Returns >0 if a > b, <0 if a < b, 0 if equal. */
export function compareSemver(a, b) {
  const parse = (v) => String(v ?? '').replace(/^v/i, '').split('.').slice(0, 3).map((n) => {
    const x = parseInt(n, 10);
    return Number.isFinite(x) ? x : 0;
  });
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

/** Sanitize and validate an embedded `map.customMap` payload into a compact, deterministic object. */
export function sanitizeEmbeddedCustomMap(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, map: null, reason: 'not_object' };
  const clean = sanitizeMapEntry(raw, { fallbackName: raw.name || '' });
  if (!clean) return { ok: false, map: null, reason: 'invalid_geometry' };
  const analysis = analyseCustomMap(clean);
  if (!analysis.ok) {
    return { ok: false, map: null, reason: analysis.warnings[0] || 'unplayable_map', analysis };
  }
  // Keep deterministic embedded representation (strip ephemeral local timestamps/library weights).
  const compact = {
    name: clean.name,
    width: clean.width,
    height: clean.height,
    cells: clean.cells,
    tankSpawns: clean.tankSpawns,
    colours: clean.colours,
    ...(clean.useThemeColors ? { useThemeColors: true } : {}),
  };
  return { ok: true, map: compact, hash: canonicalMapHash(compact), analysis };
}

/** Count how many maps (including optional slots) embed custom maps. */
export function countEmbeddedCustomMaps(projectData) {
  let mainCount = 0;
  for (const m of projectData?.maps ?? []) {
    if (m?.customMap && typeof m.customMap === 'object') mainCount++;
  }
  let slotCount = 0;
  for (const s of projectData?.slots ?? []) {
    for (const m of s?.project?.maps ?? []) {
      if (m?.customMap && typeof m.customMap === 'object') slotCount++;
    }
  }
  return { mainCount, slotCount, total: mainCount + slotCount };
}

/** Attach forward/backward compatibility metadata ONLY when extended features are present.
 *  Plain seeded projects stay byte-compatible with legacy Killfield TAS builds. */
export function attachCompatEnvelope(projectData, { appVersion = CURRENT_APP_VERSION } = {}) {
  if (!projectData || typeof projectData !== 'object') return projectData;
  const { total: customCount } = countEmbeddedCustomMaps(projectData);
  if (customCount > 0) {
    projectData.schemaVersion = CURRENT_PROJECT_SCHEMA_VERSION;
    projectData.appVersion = appVersion;
    projectData.minAppVersion = '0.2.3';
    projectData.features = [
      {
        id: 'custom-maps',
        label: '自制地图 / Custom maps',
        minAppVersion: '0.2.3',
        fallback: 'seed',
      },
    ];
  } else {
    delete projectData.schemaVersion;
    delete projectData.appVersion;
    delete projectData.minAppVersion;
    delete projectData.features;
  }
  return projectData;
}

/** Produce user-facing warnings before exporting/sharing a project with non-legacy features. */
export function describeExportLegacyWarnings(projectData, lang = 'zh') {
  const zh = lang === 'zh';
  const warnings = [];
  const { mainCount, slotCount } = countEmbeddedCustomMaps(projectData);
  if (mainCount > 0 || slotCount > 0) {
    const detail = slotCount > 0
      ? (zh ? `${mainCount} 张主地图（另含快存槽 ${slotCount} 处）` : `${mainCount} main map(s) (+${slotCount} in save slots)`)
      : (zh ? `${mainCount} 张自制地图` : `${mainCount} custom map(s)`);
    warnings.push(zh
      ? `此工程包含 ${detail}（扩展特性 custom-maps）：旧版 Killfield TAS（v0.2.2 及以下）无法识别自制地图，导入时可能报错或退回随机种子，请提醒接收方升级至 v0.2.3+。`
      : `This project embeds ${detail} (feature: custom-maps). Older Killfield TAS builds (≤ v0.2.2) cannot load embedded custom maps; ask recipients to upgrade to v0.2.3+.`);
  }
  return warnings;
}

function causeLabel(cause, zh) {
  switch (cause) {
    case COMPAT_CAUSES.VERSION_TOO_NEW: return zh ? '版本过高' : 'Newer version';
    case COMPAT_CAUSES.UNSUPPORTED_FEATURE: return zh ? '新特性不支持' : 'Unsupported feature';
    case COMPAT_CAUSES.MISSING_CONTROLLER: return zh ? '缺少/未知模型' : 'Missing AI model';
    default: return zh ? '数据错误' : 'Data error';
  }
}

export function formatCompatibilityCauseLabel(cause, lang = 'zh') {
  return causeLabel(cause, lang === 'zh');
}

function clampFrameInput(rawInput, maxMask, allowStrengths) {
  if (!Array.isArray(rawInput) || rawInput.length < 2) {
    return { input: [0, 0], repaired: true };
  }
  const m0 = Number(rawInput[0]);
  const m1 = Number(rawInput[1]);
  if (!Number.isInteger(m0) || !Number.isInteger(m1) || m0 < 0 || m0 > maxMask || m1 < 0 || m1 > maxMask) {
    // Clamp out-of-range corrupt masks into safe 5-bit action range (0..31) so they never invent internal override/edit bits.
    const clean0 = Number.isFinite(m0) ? Math.max(0, Math.min(31, Math.trunc(m0))) : 0;
    const clean1 = Number.isFinite(m1) ? Math.max(0, Math.min(31, Math.trunc(m1))) : 0;
    return { input: [clean0, clean1], repaired: true };
  }
  if (!allowStrengths || rawInput.length === 2) {
    return { input: [m0, m1], repaired: rawInput.length > 2 && !allowStrengths };
  }
  // Preserve valid recorded strengths / instant turn if structurally sound, else drop extras cleanly.
  const out = [m0, m1];
  if (rawInput.length >= 3) {
    if (Array.isArray(rawInput[2]) && rawInput[2].every((x) => typeof x === 'number' && Number.isFinite(x))) {
      out.push([...rawInput[2]]);
    } else {
      return { input: [m0, m1], repaired: true };
    }
  }
  if (rawInput.length >= 4) {
    if (typeof rawInput[3] === 'number' && Number.isFinite(rawInput[3]) && rawInput[3] >= -360 && rawInput[3] <= 360) {
      out.push(rawInput[3]);
    } else {
      return { input: out, repaired: true };
    }
  }
  return { input: out, repaired: rawInput.length > 4 };
}

/**
 * Inspect an arbitrary parsed TAS project JSON and build the maximum compatible salvaged project
 * alongside a detailed CompatibilityReport explaining every degraded/ignored item and its origin.
 */
export function analyzeAndSalvageProject(raw, {
  supportedControllers = TAS_CONTROLLER_IDS,
  knownIdentity = null,
  currentAppVersion = CURRENT_APP_VERSION,
  lang = 'zh',
  isSlot = false,
  slotLabel = '',
} = {}) {
  const zh = lang === 'zh';
  const issues = [];
  const pushIssue = (cause, source, title, detail, fallback, severity = 'warn') => {
    issues.push({ cause, severity, source, title, detail, fallback });
  };
  const prefixSrc = (src) => (isSlot ? `${slotLabel} · ${src}` : src);

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      salvaged: false,
      project: null,
      report: {
        hasIssues: true, preservedMaps: 0, totalMaps: 0, preservedFrames: 0, repairedFrames: 0,
        fileAppVersion: null, fileSchemaVersion: null, fileMinAppVersion: null,
        issues: [{
          cause: COMPAT_CAUSES.CORRUPT_DATA, severity: 'error',
          source: zh ? '文件根节点' : 'File root',
          title: zh ? '工程文件结构损坏' : 'Corrupt project root',
          detail: zh ? '文件内容不是有效的 JSON 对象，无法提取任何兼容数据。' : 'Payload is not a JSON object.',
          fallback: zh ? '无法导入' : 'Cannot import',
        }],
      },
    };
  }

  if (raw.format !== TAS_FORMAT) {
    return {
      ok: false,
      salvaged: false,
      project: null,
      report: {
        hasIssues: true, preservedMaps: 0, totalMaps: 0, preservedFrames: 0, repairedFrames: 0,
        fileAppVersion: typeof raw.appVersion === 'string' ? raw.appVersion : null,
        fileSchemaVersion: Number.isInteger(raw.schemaVersion) ? raw.schemaVersion : null,
        fileMinAppVersion: typeof raw.minAppVersion === 'string' ? raw.minAppVersion : null,
        issues: [{
          cause: COMPAT_CAUSES.CORRUPT_DATA, severity: 'error',
          source: zh ? '文件格式标识 (format)' : 'File format header',
          title: zh ? '非 Killfield TAS 工程文件' : 'Not a Killfield TAS project',
          detail: zh ? `期望 format="${TAS_FORMAT}"，实际为 "${String(raw.format ?? '')}"。` : `Expected format="${TAS_FORMAT}", got "${String(raw.format ?? '')}".`,
          fallback: zh ? '无法导入' : 'Cannot import',
        }],
      },
    };
  }

  const fileAppVersion = typeof raw.appVersion === 'string' ? raw.appVersion : null;
  const fileSchemaVersion = Number.isInteger(raw.schemaVersion) ? raw.schemaVersion : null;
  const fileMinAppVersion = typeof raw.minAppVersion === 'string' ? raw.minAppVersion : null;
  const rawVersion = raw.version;

  // 1. Check forward version headers
  let adaptedVersion = rawVersion;
  if (typeof rawVersion === 'number' && rawVersion > MAX_SUPPORTED_PROJECT_VERSION) {
    adaptedVersion = 6;
    pushIssue(
      COMPAT_CAUSES.VERSION_TOO_NEW,
      prefixSrc(zh ? '文件头 (version)' : 'File header (version)'),
      zh ? `工程格式版本过高（v${rawVersion} > 当前支持 v${MAX_SUPPORTED_PROJECT_VERSION}）` : `Project format v${rawVersion} is newer than supported v${MAX_SUPPORTED_PROJECT_VERSION}`,
      zh ? `该文件由更高版本保存${fileAppVersion ? `（来源版本 v${fileAppVersion}）` : ''}，已按当前最高兼容格式解析可读部分。` : `Saved by a newer build${fileAppVersion ? ` (v${fileAppVersion})` : ''}; readable sections will be preserved.`,
      zh ? '按 v6 兼容结构加载兼容地图与帧输入' : 'Adapted to v6 compatible layout',
    );
  } else if (!Number.isInteger(rawVersion) || rawVersion < 1) {
    adaptedVersion = 6;
    pushIssue(
      COMPAT_CAUSES.CORRUPT_DATA,
      prefixSrc(zh ? '文件头 (version)' : 'File header (version)'),
      zh ? '工程版本号缺失或损坏' : 'Missing or invalid project version',
      zh ? `字段 version="${String(rawVersion)}" 无效。` : `Invalid version="${String(rawVersion)}".`,
      zh ? '按标准多图工程格式尝试恢复' : 'Attempting recovery as multi-map project',
    );
  }

  if (fileSchemaVersion !== null && fileSchemaVersion > CURRENT_PROJECT_SCHEMA_VERSION) {
    pushIssue(
      COMPAT_CAUSES.VERSION_TOO_NEW,
      prefixSrc(zh ? '文件头 (schemaVersion)' : 'File header (schemaVersion)'),
      zh ? `扩展规范版本过高（schema v${fileSchemaVersion} > 当前 v${CURRENT_PROJECT_SCHEMA_VERSION}）` : `Schema v${fileSchemaVersion} exceeds supported v${CURRENT_PROJECT_SCHEMA_VERSION}`,
      zh ? '文件可能包含当前版本尚未定义的新结构，将忽略无法识别的字段。' : 'File may contain newer schema structures; unknown fields will be ignored.',
      zh ? '保留已识别的标准字段' : 'Retained recognized standard fields',
    );
  }

  if (fileMinAppVersion && compareSemver(fileMinAppVersion, currentAppVersion) > 0) {
    pushIssue(
      COMPAT_CAUSES.VERSION_TOO_NEW,
      prefixSrc(zh ? '文件头 (minAppVersion)' : 'File header (minAppVersion)'),
      zh ? `文件声明需要 Killfield TAS v${fileMinAppVersion}+（当前为 v${currentAppVersion}）` : `Requires Killfield TAS v${fileMinAppVersion}+ (current: v${currentAppVersion})`,
      zh ? '请升级软件以完整体验该工程的新特性，当前将尽量保留兼容部分。' : 'Upgrade the app for full fidelity; loading compatible subset.',
      zh ? '部分保留模式载入' : 'Loaded in partial-preservation mode',
    );
  }

  // 2. Inspect declared `features[]`, `extensions`, and unknown top-level keys
  if (Array.isArray(raw.features)) {
    for (const f of raw.features) {
      const id = typeof f === 'string' ? f : (typeof f?.id === 'string' ? f.id : '');
      if (!id) continue;
      if (!KNOWN_PROJECT_FEATURES.has(id)) {
        const label = typeof f === 'object' && f?.label ? f.label : id;
        const reqVer = typeof f === 'object' && f?.minAppVersion ? ` (v${f.minAppVersion}+)` : '';
        pushIssue(
          COMPAT_CAUSES.UNSUPPORTED_FEATURE,
          prefixSrc(zh ? `扩展特性 (${id})` : `Feature (${id})`),
          zh ? `包含当前版本不支持的特性「${label}」${reqVer}` : `Unsupported feature “${label}”${reqVer}`,
          zh ? '该特性由更高版本或插件引入，当前版本无法执行对应行为。' : 'Introduced by a newer build or extension.',
          zh ? '已安全跳过该特性，保留其余兼容数据' : 'Skipped feature; preserved compatible data',
        );
      }
    }
  }

  if (raw.extensions && typeof raw.extensions === 'object' && !Array.isArray(raw.extensions)) {
    const extKeys = Object.keys(raw.extensions);
    if (extKeys.length) {
      pushIssue(
        COMPAT_CAUSES.UNSUPPORTED_FEATURE,
        prefixSrc(zh ? `顶层扩展区 (${extKeys.join(', ')})` : `Top-level extensions (${extKeys.join(', ')})`),
        zh ? `检测到 ${extKeys.length} 项未知扩展数据` : `${extKeys.length} unknown extension namespace(s)`,
        zh ? `未识别的扩展键：${extKeys.join(', ')}。` : `Unrecognized extension keys: ${extKeys.join(', ')}.`,
        zh ? '已忽略扩展数据，主体工程保持完整' : 'Ignored unknown extensions',
      );
    }
  }

  const unknownTop = Object.keys(raw).filter((k) => !KNOWN_TOP_KEYS.has(k));
  if (unknownTop.length) {
    pushIssue(
      COMPAT_CAUSES.UNSUPPORTED_FEATURE,
      prefixSrc(zh ? '文件顶层附加字段' : 'Unknown top-level fields'),
      zh ? `存在 ${unknownTop.length} 个未识别顶层字段（${unknownTop.slice(0, 4).join(', ')}${unknownTop.length > 4 ? '…' : ''}）` : `${unknownTop.length} unknown top-level field(s)`,
      zh ? '可能来自高版本新增配置项或第三方工具写入。' : 'Likely added by a newer version or third-party tool.',
      zh ? '已忽略未识别字段' : 'Ignored unrecognized fields',
    );
  }

  // 3. Explicit TAS flag (optional; missing means read-only recording)
  let isTasFlag = false;
  if (raw.tas !== undefined) {
    if (typeof raw.tas === 'boolean') {
      isTasFlag = raw.tas;
    } else {
      pushIssue(
        COMPAT_CAUSES.CORRUPT_DATA,
        prefixSrc(zh ? 'TAS 标识 (tas)' : 'TAS flag (tas)'),
        zh ? 'TAS 标识字段格式无效' : 'Invalid TAS flag value',
        zh ? `tas=${JSON.stringify(raw.tas)} 不是布尔值。` : `tas=${JSON.stringify(raw.tas)} is not a boolean.`,
        zh ? '已按只读录像处理' : 'Treated as read-only recording',
      );
    }
  }

  // 4. FPS & Identity
  let fps = raw.fps;
  if (fps !== TAS_FPS) {
    pushIssue(
      COMPAT_CAUSES.CORRUPT_DATA,
      prefixSrc(zh ? '帧率配置 (fps)' : 'Frame rate (fps)'),
      zh ? `帧率异常（${String(fps)} ≠ ${TAS_FPS}）` : `Unexpected FPS (${String(fps)} ≠ ${TAS_FPS})`,
      zh ? `Killfield 物理引擎固定为 ${TAS_FPS} FPS。` : `Engine physics run at fixed ${TAS_FPS} FPS.`,
      zh ? `已强制按 ${TAS_FPS} FPS 载入` : `Normalized to ${TAS_FPS} FPS`,
    );
    fps = TAS_FPS;
  }

  const identity = {};
  if (raw.identity && typeof raw.identity === 'object' && !Array.isArray(raw.identity)) {
    for (const [k, v] of Object.entries(raw.identity)) {
      if (typeof v === 'string' && v.length <= 1024) identity[k] = v;
    }
  }
  if (!identity.engine || !identity.hybrid) {
    if (knownIdentity?.engine && knownIdentity?.hybrid) {
      identity.engine = identity.engine || knownIdentity.engine;
      identity.hybrid = identity.hybrid || knownIdentity.hybrid;
      pushIssue(
        COMPAT_CAUSES.CORRUPT_DATA,
        prefixSrc(zh ? '指纹区 (identity)' : 'Identity header'),
        zh ? '缺少引擎或基础模型指纹' : 'Missing engine/base policy fingerprints',
        zh ? '文件 identity 字段不完整，已用当前运行环境指纹补齐。' : 'Incomplete identity metadata; filled with current runtime fingerprints.',
        zh ? '已补齐当前指纹（AI 决策可能与原版有微小差异）' : 'Filled from current runtime',
      );
    } else {
      return {
        ok: false, salvaged: false, project: null,
        report: {
          hasIssues: true, preservedMaps: 0, totalMaps: 0, preservedFrames: 0, repairedFrames: 0,
          fileAppVersion, fileSchemaVersion, fileMinAppVersion,
          issues: [...issues, {
            cause: COMPAT_CAUSES.CORRUPT_DATA, severity: 'error',
            source: prefixSrc(zh ? '指纹区 (identity)' : 'Identity header'),
            title: zh ? '缺少必要的引擎指纹且无法补全' : 'Missing required engine identity',
            detail: zh ? '文件未提供 engine/hybrid 指纹。' : 'No engine/hybrid identity provided.',
            fallback: zh ? '无法导入' : 'Cannot import',
          }],
        },
      };
    }
  }

  // 4. Config: seed, controllers, mapSeeds, roles, ranked
  const rawCfg = (raw.config && typeof raw.config === 'object') ? raw.config : {};
  let seed = rawCfg.seed;
  if (!isTasSeed(seed)) {
    seed = 1;
    pushIssue(
      COMPAT_CAUSES.CORRUPT_DATA,
      prefixSrc(zh ? '基础配置 (config.seed)' : 'Config seed'),
      zh ? '主地图种子损坏或越界' : 'Invalid primary seed',
      zh ? `原值 "${String(rawCfg.seed)}" 不是合法的 32 位无符号整数。` : `Value "${String(rawCfg.seed)}" is not a valid u32 seed.`,
      zh ? '已回退为默认种子 1' : 'Fell back to seed 1',
    );
  }

  const supportedSet = new Set(supportedControllers);
  const rawControllers = Array.isArray(rawCfg.controllers) && rawCfg.controllers.length === 2
    ? rawCfg.controllers
    : ['manual', 'hybrid'];
  if (!Array.isArray(rawCfg.controllers) || rawCfg.controllers.length !== 2) {
    pushIssue(
      COMPAT_CAUSES.CORRUPT_DATA,
      prefixSrc(zh ? '基础配置 (config.controllers)' : 'Config controllers'),
      zh ? '双方控制器配置缺失' : 'Missing controllers pair',
      zh ? 'config.controllers 不是长度为 2 的数组。' : 'config.controllers is not a 2-element array.',
      zh ? '已回退为 [manual, hybrid]' : 'Fell back to [manual, hybrid]',
    );
  }

  const controllers = rawControllers.map((c, seat) => {
    const norm = normalizeControllerId(c);
    const seatName = seat === 0 ? (zh ? '席位 0' : 'Seat 0') : (zh ? '席位 1' : 'Seat 1');
    if (!supportedSet.has(norm)) {
      pushIssue(
        COMPAT_CAUSES.MISSING_CONTROLLER,
        prefixSrc(zh ? `初始控制器 · ${seatName}` : `Initial controller · ${seatName}`),
        zh ? `不支持或未安装的模型「${String(c)}」` : `Unknown or uninstalled AI model “${String(c)}”`,
        zh ? '该模型可能属于更高版本内置模型，或需要用户先在模型库导入对应权重。' : 'Model may come from a newer build or an unimported custom weight file.',
        zh ? '已安全降级为「玩家 (manual)」，原帧输入已保留' : 'Fell back to manual while preserving recorded inputs',
      );
      return 'manual';
    }
    if (isPolicyController(norm) && !identity[norm]) {
      if (knownIdentity?.[norm]) {
        identity[norm] = knownIdentity[norm];
      } else {
        pushIssue(
          COMPAT_CAUSES.MISSING_CONTROLLER,
          prefixSrc(zh ? `初始控制器 · ${seatName}` : `Initial controller · ${seatName}`),
          zh ? `模型「${norm}」缺少指纹信息` : `Missing fingerprint for “${norm}”`,
          zh ? '文件 identity 中未携带该模型指纹且本地不可用。' : 'Identity fingerprint missing and model unavailable locally.',
          zh ? '已安全降级为「玩家 (manual)」' : 'Fell back to manual',
        );
        return 'manual';
      }
    }
    return norm;
  });

  const config = { seed, controllers };
  if (rawCfg.mapSeeds !== undefined) {
    if (Array.isArray(rawCfg.mapSeeds)) {
      let badSeeds = 0;
      config.mapSeeds = rawCfg.mapSeeds.slice(0, TAS_MAX_FRAMES).map((s, idx) => {
        if (s === null || isTasSeed(s)) return s;
        badSeeds++;
        return ((seed + Math.imul(idx, 0x9e3779b9)) >>> 0);
      });
      if (badSeeds > 0) {
        pushIssue(
          COMPAT_CAUSES.CORRUPT_DATA,
          prefixSrc(zh ? '分图种子表 (config.mapSeeds)' : 'Per-map seeds'),
          zh ? `${badSeeds} 项分图种子损坏` : `${badSeeds} invalid per-map seed(s)`,
          zh ? '部分地图种子不是合法整数。' : 'Some per-map seeds were malformed.',
          zh ? '损坏项已按主种子派生补齐' : 'Derived replacement seeds from primary seed',
        );
      }
    } else {
      pushIssue(
        COMPAT_CAUSES.CORRUPT_DATA,
        prefixSrc(zh ? '分图种子表 (config.mapSeeds)' : 'Per-map seeds'),
        zh ? 'mapSeeds 格式错误' : 'Invalid mapSeeds array',
        zh ? '已忽略损坏的 mapSeeds。' : 'Ignored malformed mapSeeds.',
        zh ? '退回单一主种子序列' : 'Fell back to primary seed',
      );
    }
  }
  if (rawCfg.roles !== undefined && rawCfg.roles !== null) {
    try {
      const cleanRoles = seatRolesValue(rawCfg.roles);
      if (cleanRoles && (cleanRoles[0] !== 'red' || cleanRoles[1] !== 'black')) config.roles = cleanRoles;
    } catch {
      pushIssue(
        COMPAT_CAUSES.CORRUPT_DATA,
        prefixSrc(zh ? '阵营显示映射 (config.roles)' : 'Seat roles'),
        zh ? '阵营显示映射无效' : 'Invalid seat role mapping',
        zh ? `roles=${JSON.stringify(rawCfg.roles)} 不合法。` : `Invalid roles=${JSON.stringify(rawCfg.roles)}.`,
        zh ? '已恢复默认左红右黑映射' : 'Restored default red/black roles',
      );
    }
  }
  if (rawCfg.ranked !== undefined) config.ranked = JSON.parse(JSON.stringify(rawCfg.ranked));

  // 5. Salvage maps (also support v1 single-tape files cleanly)
  const rawMaps = Array.isArray(raw.maps)
    ? raw.maps
    : (Array.isArray(raw.inputs) ? [{ id: 'map-1', frame: Number.isInteger(raw.frame) ? raw.frame : 0, inputs: raw.inputs }] : null);
  if (!rawMaps || !rawMaps.length) {
    return {
      ok: false, salvaged: false, project: null,
      report: {
        hasIssues: true, preservedMaps: 0, totalMaps: 0, preservedFrames: 0, repairedFrames: 0,
        fileAppVersion, fileSchemaVersion, fileMinAppVersion,
        issues: [...issues, {
          cause: COMPAT_CAUSES.CORRUPT_DATA, severity: 'error',
          source: prefixSrc(zh ? '地图时间线 (maps)' : 'Map timelines'),
          title: zh ? '找不到任何可读取的地图或输入序列' : 'No readable maps or input tapes found',
          detail: zh ? 'maps 与 inputs 均为空或损坏。' : 'Both maps and inputs are missing or empty.',
          fallback: zh ? '无法导入' : 'Cannot import',
        }],
      },
    };
  }

  const seenIds = new Set();
  const maps = [];
  let preservedFrames = 0;
  let totalRepairedFrames = 0;
  let hasAnyGenerators = false;
  let hasAnyStrengths = false;
  const allowStrengths = adaptedVersion >= 5;

  for (let i = 0; i < rawMaps.length; i++) {
    const rm = rawMaps[i];
    const mapLabel = zh ? `地图 ${i + 1}` : `Map ${i + 1}`;
    if (!rm || typeof rm !== 'object') {
      pushIssue(
        COMPAT_CAUSES.CORRUPT_DATA,
        prefixSrc(mapLabel),
        zh ? `${mapLabel} 数据损坏，已跳过` : `${mapLabel} is corrupt and was skipped`,
        zh ? '该地图条目不是有效对象。' : 'Map entry is not an object.',
        zh ? '跳过损坏地图，保留其余地图' : 'Skipped corrupt map entry',
      );
      continue;
    }

    // Detect unknown per-map extension fields
    const unknownMapKeys = Object.keys(rm).filter((k) => !KNOWN_MAP_KEYS.has(k));
    if (unknownMapKeys.length) {
      pushIssue(
        COMPAT_CAUSES.UNSUPPORTED_FEATURE,
        prefixSrc(`${mapLabel} (${unknownMapKeys.slice(0, 3).join(', ')})`),
        zh ? `${mapLabel} 包含未识别的扩展字段` : `${mapLabel} has unrecognized extension field(s)`,
        zh ? `字段：${unknownMapKeys.join(', ')}。` : `Fields: ${unknownMapKeys.join(', ')}.`,
        zh ? '已忽略未识别字段，保留本图输入与配置' : 'Ignored unknown fields; preserved map inputs',
      );
    }
    if (rm.extensions && typeof rm.extensions === 'object' && Object.keys(rm.extensions).length) {
      const keys = Object.keys(rm.extensions);
      pushIssue(
        COMPAT_CAUSES.UNSUPPORTED_FEATURE,
        prefixSrc(`${mapLabel} · extensions`),
        zh ? `${mapLabel} 包含未知扩展 (${keys.join(', ')})` : `${mapLabel} has unknown extensions (${keys.join(', ')})`,
        zh ? '当前版本未实现该地图级扩展。' : 'Map-level extension is unsupported in this version.',
        zh ? '已忽略扩展内容' : 'Ignored extension block',
      );
    }

    let id = (typeof rm.id === 'string' && rm.id && !seenIds.has(rm.id)) ? rm.id : `map-${maps.length + 1}`;
    while (seenIds.has(id)) id = `map-${maps.length + 1}-${seenIds.size}`;
    seenIds.add(id);

    const rawInputs = Array.isArray(rm.inputs) ? rm.inputs : [];
    if (!Array.isArray(rm.inputs)) {
      pushIssue(
        COMPAT_CAUSES.CORRUPT_DATA,
        prefixSrc(`${mapLabel} · inputs`),
        zh ? `${mapLabel} 输入序列缺失` : `${mapLabel} inputs missing`,
        zh ? 'inputs 字段不是数组。' : 'inputs is not an array.',
        zh ? '以空输入序列保留该地图' : 'Kept map with empty input tape',
      );
    }
    const maxLen = Math.min(rawInputs.length, TAS_MAX_FRAMES);
    if (rawInputs.length > TAS_MAX_FRAMES) {
      pushIssue(
        COMPAT_CAUSES.CORRUPT_DATA,
        prefixSrc(`${mapLabel} · inputs`),
        zh ? `${mapLabel} 帧数超出上限（${rawInputs.length} > ${TAS_MAX_FRAMES}）` : `${mapLabel} exceeds frame limit`,
        zh ? `已截断至最大允许帧数 ${TAS_MAX_FRAMES}。` : `Truncated to ${TAS_MAX_FRAMES} frames.`,
        zh ? `保留前 ${TAS_MAX_FRAMES} 帧` : `Kept first ${TAS_MAX_FRAMES} frames`,
      );
    }

    const inputs = [];
    let mapRepaired = 0;
    for (let f = 0; f < maxLen; f++) {
      const { input, repaired } = clampFrameInput(rawInputs[f], TAS_GENERATOR_INPUT_MASK, allowStrengths);
      if (repaired) mapRepaired++;
      if (input.length > 2) hasAnyStrengths = true;
      inputs.push(input);
    }
    if (mapRepaired > 0) {
      totalRepairedFrames += mapRepaired;
      pushIssue(
        COMPAT_CAUSES.CORRUPT_DATA,
        prefixSrc(`${mapLabel} · inputs`),
        zh ? `${mapLabel} 有 ${mapRepaired} 帧输入损坏` : `${mapLabel} had ${mapRepaired} corrupt frame(s)`,
        zh ? '部分帧按键掩码越界或格式异常。' : 'Some frame masks/strengths were out of range.',
        zh ? '损坏帧已修正为安全按键，其余帧原样保留' : 'Clamped corrupt frames; preserved remaining frames',
      );
    }
    preservedFrames += inputs.length;

    let paddingFrames = Number.isInteger(rm.paddingFrames) && rm.paddingFrames >= 0 && rm.paddingFrames <= TAS_MAX_FRAMES
      ? rm.paddingFrames : 0;
    let endFrame = rm.endFrame ?? null;
    if (endFrame !== null && (!Number.isInteger(endFrame) || endFrame < 1 || endFrame > TAS_MAX_FRAMES)) {
      endFrame = null;
      pushIssue(
        COMPAT_CAUSES.CORRUPT_DATA,
        prefixSrc(`${mapLabel} · endFrame`),
        zh ? `${mapLabel} 结束帧边界损坏` : `${mapLabel} invalid endFrame`,
        zh ? `endFrame="${String(rm.endFrame)}" 无效。` : `Invalid endFrame="${String(rm.endFrame)}".`,
        zh ? '已清除异常边界，播放时重新演算' : 'Cleared boundary for recomputation',
      );
    }
    let frame = Number.isInteger(rm.frame) && rm.frame >= 0 ? rm.frame : 0;
    if (frame > inputs.length + paddingFrames) {
      const origFrame = frame;
      frame = inputs.length + paddingFrames;
      pushIssue(
        COMPAT_CAUSES.CORRUPT_DATA,
        prefixSrc(`${mapLabel} · frame`),
        zh ? `${mapLabel} 游标帧越界（${origFrame} > ${frame}）` : `${mapLabel} cursor out of range`,
        zh ? '保存的当前帧位置超过本图长度。' : 'Saved cursor exceeded tape length.',
        zh ? `已回退游标至第 ${frame} 帧` : `Clamped cursor to frame ${frame}`,
      );
    }

    // Salvage mid-round generators
    let cleanGenerators;
    if (rm.generators !== undefined) {
      if (Array.isArray(rm.generators) && rm.generators.length === 2) {
        let badEntries = 0;
        const tracks = rm.generators.map((track, seat) => {
          if (!Array.isArray(track)) { badEntries++; return []; }
          const outTrack = [];
          let lastAt = -1;
          for (const entry of track) {
            if (!Array.isArray(entry) || entry.length !== 2 || !Number.isInteger(entry[0]) || entry[0] < 0 || entry[0] > TAS_MAX_FRAMES || entry[0] <= lastAt) {
              badEntries++;
              continue;
            }
            const ctrl = normalizeControllerId(entry[1]);
            if (!supportedSet.has(ctrl)) {
              pushIssue(
                COMPAT_CAUSES.MISSING_CONTROLLER,
                prefixSrc(`${mapLabel} · ${seat === 0 ? (zh ? '席位 0' : 'Seat 0') : (zh ? '席位 1' : 'Seat 1')} @${entry[0]}`),
                zh ? `局内切换了未知模型「${String(entry[1])}」` : `Mid-round switch to unknown model “${String(entry[1])}”`,
                zh ? `第 ${entry[0]} 帧引用的 AI 当前版本不可用。` : `Model referenced at frame ${entry[0]} is unavailable.`,
                zh ? '该切换段已降级为玩家手动 (manual)' : 'Degraded switch to manual',
              );
              outTrack.push([entry[0], 'manual']);
              lastAt = entry[0];
              continue;
            }
            if (isPolicyController(ctrl) && !identity[ctrl]) {
              if (knownIdentity?.[ctrl]) identity[ctrl] = knownIdentity[ctrl];
              else {
                pushIssue(
                  COMPAT_CAUSES.MISSING_CONTROLLER,
                  prefixSrc(`${mapLabel} · ${seat === 0 ? (zh ? '席位 0' : 'Seat 0') : (zh ? '席位 1' : 'Seat 1')} @${entry[0]}`),
                  zh ? `局内切换模型「${ctrl}」缺少指纹` : `Mid-round model “${ctrl}” missing fingerprint`,
                  zh ? `第 ${entry[0]} 帧的 AI 模型缺少校验指纹。` : `Fingerprint missing at frame ${entry[0]}.`,
                  zh ? '该切换段已降级为玩家手动 (manual)' : 'Degraded switch to manual',
                );
                outTrack.push([entry[0], 'manual']);
                lastAt = entry[0];
                continue;
              }
            }
            outTrack.push([entry[0], ctrl]);
            lastAt = entry[0];
          }
          return outTrack;
        });
        if (badEntries > 0) {
          pushIssue(
            COMPAT_CAUSES.CORRUPT_DATA,
            prefixSrc(`${mapLabel} · generators`),
            zh ? `${mapLabel} 有 ${badEntries} 条损坏的 AI 切换记录` : `${mapLabel} had ${badEntries} invalid generator switch(es)`,
            zh ? '帧号乱序或格式异常。' : 'Out-of-order or malformed switch entries.',
            zh ? '已丢弃损坏条目，保留有效切换' : 'Dropped bad entries; kept valid switches',
          );
        }
        if (tracks.some((tr) => tr.length)) {
          cleanGenerators = tracks;
          hasAnyGenerators = true;
        }
      } else {
        pushIssue(
          COMPAT_CAUSES.CORRUPT_DATA,
          prefixSrc(`${mapLabel} · generators`),
          zh ? `${mapLabel} AI 切换表格式损坏` : `${mapLabel} generators malformed`,
          zh ? 'generators 字段不是双席位数组。' : 'generators is not a 2-seat array.',
          zh ? '已忽略局内 AI 切换，保留初始控制器与按键' : 'Ignored generators; preserved inputs',
        );
      }
    }

    // Salvage embedded customMap
    let cleanCustomMap;
    if (rm.customMap !== undefined && rm.customMap !== null) {
      const checked = sanitizeEmbeddedCustomMap(rm.customMap);
      if (checked.ok) {
        cleanCustomMap = checked.map;
      } else {
        pushIssue(
          COMPAT_CAUSES.CORRUPT_DATA,
          prefixSrc(`${mapLabel} · ${zh ? '自制地图 (customMap)' : 'Custom map'}`),
          zh ? `${mapLabel} 嵌入的自制地图数据损坏或不可游玩（${checked.reason}）` : `${mapLabel} embedded customMap is corrupt/unplayable (${checked.reason})`,
          zh ? '格子矩阵、尺寸或出生点校验未通过，无法在引擎中重建。' : 'Grid geometry or spawns failed validation.',
          zh ? '该地图已回退为对应种子迷宫，其余地图与帧输入均已保留' : 'Fell back to seeded maze for this map; preserved inputs',
        );
      }
    }

    maps.push({
      id,
      frame,
      inputs,
      ...(cleanGenerators ? { generators: cleanGenerators } : {}),
      ...(cleanCustomMap ? { customMap: cleanCustomMap } : {}),
      completed: rm.completed === true,
      endFrame,
      paddingFrames,
    });
  }

  if (!maps.length) {
    return {
      ok: false, salvaged: false, project: null,
      report: {
        hasIssues: true, preservedMaps: 0, totalMaps: rawMaps.length, preservedFrames: 0, repairedFrames: totalRepairedFrames,
        fileAppVersion, fileSchemaVersion, fileMinAppVersion, issues,
      },
    };
  }

  let activeMapIndex = raw.activeMapIndex;
  if (!Number.isInteger(activeMapIndex) || activeMapIndex < 0 || activeMapIndex >= maps.length) {
    if (raw.activeMapIndex !== undefined) {
      pushIssue(
        COMPAT_CAUSES.CORRUPT_DATA,
        prefixSrc(zh ? '当前地图索引 (activeMapIndex)' : 'Active map index'),
        zh ? `当前地图索引越界（${String(raw.activeMapIndex)}）` : `activeMapIndex out of range (${String(raw.activeMapIndex)})`,
        zh ? `共保留 ${maps.length} 张有效地图。` : `${maps.length} valid map(s) preserved.`,
        zh ? '已定位到地图 1' : 'Reset to Map 1',
      );
    }
    activeMapIndex = 0;
  }

  // 6. Salvage save slots individually (one corrupt slot never kills the main project!)
  const slots = [];
  if (!isSlot && Array.isArray(raw.slots)) {
    const slotNames = new Set();
    for (let si = 0; si < raw.slots.length && slots.length < 8; si++) {
      const s = raw.slots[si];
      const sName = typeof s?.name === 'string' ? s.name.trim().slice(0, 64) : '';
      if (!sName || slotNames.has(sName) || !s?.project) {
        pushIssue(
          COMPAT_CAUSES.CORRUPT_DATA,
          zh ? `快存槽 #${si + 1}` : `Save slot #${si + 1}`,
          zh ? '快存槽名称或内容无效' : 'Invalid save slot metadata',
          zh ? '槽位名称重复/为空或缺少工程体。' : 'Duplicate/empty slot name or missing project.',
          zh ? '已跳过该损坏槽位，主工程不受影响' : 'Skipped corrupt slot; main project preserved',
        );
        continue;
      }
      const sub = analyzeAndSalvageProject(s.project, {
        supportedControllers, knownIdentity: { ...(knownIdentity ?? {}), ...identity },
        currentAppVersion, lang, isSlot: true, slotLabel: zh ? `快存槽「${sName}」` : `Slot “${sName}”`,
      });
      if (!sub.ok || !sub.project) {
        pushIssue(
          COMPAT_CAUSES.CORRUPT_DATA,
          zh ? `快存槽「${sName}」` : `Save slot “${sName}”`,
          zh ? `快存槽「${sName}」完全损坏无法恢复` : `Save slot “${sName}” is unrecoverable`,
          zh ? '该槽位内部数据严重损坏。' : 'Slot payload could not be salvaged.',
          zh ? '已丢弃该损坏槽位，主工程已完整保留' : 'Dropped corrupt slot; preserved main project',
        );
        continue;
      }
      if (sub.report.issues.length) issues.push(...sub.report.issues);
      slotNames.add(sName);
      slots.push({ name: sName, project: { ...sub.project, slots: [] } });
    }
  }

  // Choose clean valid version matching salvaged capabilities
  const hasRankedEditBit = maps.some((m) => m.inputs.some((inp) => (inp[0] | inp[1]) & 64));
  const version = (hasAnyGenerators || hasRankedEditBit) ? 6
    : config.ranked ? 5
      : hasAnyStrengths ? 7
        : 4;

  const project = {
    format: TAS_FORMAT,
    version,
    fps,
    identity,
    config,
    activeMapIndex,
    maps,
    slots,
    ...(isTasFlag ? { tas: true } : {}),
  };

  return {
    ok: true,
    salvaged: issues.length > 0,
    project,
    report: {
      hasIssues: issues.length > 0,
      preservedMaps: maps.length,
      totalMaps: rawMaps.length,
      preservedFrames,
      repairedFrames: totalRepairedFrames,
      fileAppVersion,
      fileSchemaVersion,
      fileMinAppVersion,
      issues,
    },
  };
}
