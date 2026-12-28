/**
 * Headless bit-exact Killfield TAS engine, project store, spatial analyzer,
 * visual SVG/PNG renderer, and deterministic maneuver search library for AI agents.
 *
 * Uses the exact same Rust WASM engine (`modified/viewer/kf_engine.wasm`),
 * `TasProject`, `tas-scoring.js`, and real AI controllers as the browser viewer —
 * zero external npm dependencies, 100% deterministic parity with the web editor.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import * as C from '../modified/viewer/src/constants.js';
import {
  AI_CONTROLLERS,
  BUILTIN_LAZY_FINGERPRINTS,
  CONTROLLER_NAMES,
  controllerSpec,
  isObserverController,
  isPolicyController,
  isStatefulController,
  policyFingerprints,
  policyForController,
  registerAiController,
} from '../modified/viewer/src/controllers.js';
import { FableControllers } from '../modified/viewer/src/fable.js';
import { HybridPolicy } from '../modified/viewer/src/hybrid.js';
import { HybridPolicy as PrismHybridPolicy } from '../modified/viewer/src/prism-hybrid.js';
import { InfinityController, InfinityGuideV1, InfinityGuideV2 } from '../modified/viewer/src/infinity.js';
import { createPrism2Factory } from '../modified/viewer/src/prism2.js';
import {
  R21Controller,
  createObserverPolicy,
  r21ActionToMask,
  r21MaskToAction,
} from '../modified/viewer/src/r21.js';
import { StatefulControllers } from '../modified/viewer/src/stateful-controllers.js';
import { TAS_ACTION_MASK, TAS_OVERRIDE_BIT, TAS_RANKED_EDIT_BIT } from '../modified/viewer/src/tas.js';
import { TasProject, mapSeed } from '../modified/viewer/src/tas-project.js';
import { MOVE_COMBOS, evaluateMovementAndFire, scoreAction, winProbability } from '../modified/viewer/src/tas-scoring.js';
import createV4Module from '../modified/viewer/src/v4bot_core.js';
import { HybridPolicy as FablePolicy } from '../modified/viewer/src/vendor/fable-hybrid.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');
export const VIEWER_DIR = path.join(REPO_ROOT, 'modified', 'viewer');
export const PROJECTS_DIR = path.join(REPO_ROOT, 'userdata', 'tas-projects');
export const MODELS_DIR = path.join(REPO_ROOT, 'userdata', 'models');

const HEADER_SLOTS = 18;
const PAINT_SLOTS = 12 * 10;
const HEADER = HEADER_SLOTS + PAINT_SLOTS;
const HYBRID_OBS_DIM = 1028;
const HYBRID_BULLET_SLOTS = 10;
const HYBRID_DODGE_OFFSET = 1018;
const HYBRID_DODGE_DIM = 9;
const KILLFIELD_RAYS = 512;

const OBSERVER_SEARCH_DEFAULT = Object.freeze({
  settle: true,
  safety: true,
  shadow: false,
  safetyHorizon: 12,
  settleMs: 6,
});

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// ------------------------------------------------------------------ Action DSL

const KEY_ALIASES = new Map([
  ['up', 1], ['u', 1], ['w', 1], ['fwd', 1], ['forward', 1], ['↑', 1],
  ['down', 2], ['d', 2], ['s', 2], ['back', 2], ['rev', 2], ['reverse', 2], ['↓', 2],
  ['left', 4], ['l', 4], ['a', 4], ['ccw', 4], ['←', 4],
  ['right', 8], ['r', 8], ['cw', 8], ['→', 8],
  ['fire', 16], ['f', 16], ['shoot', 16], ['space', 16], ['•', 16], ['*', 16],
  ['none', 0], ['idle', 0], ['stop', 0], ['hold', 0], ['0', 0], ['-', 0], ['.', 0],
]);

/**
 * Parse a human/LLM action expression into `{ mask, releaseAi }`.
 * Examples:
 *   "up+right+fire" -> { mask: 25, releaseAi: false }
 *   "↑→•"           -> { mask: 25, releaseAi: false }
 *   "none" / "0"    -> { mask: 0, releaseAi: false }
 *   "ai" / "auto"   -> { mask: 0, releaseAi: true }
 *   17              -> { mask: 17, releaseAi: false }
 */
export function parseActionSpec(spec) {
  if (typeof spec === 'number' && Number.isInteger(spec)) {
    return { mask: spec & TAS_ACTION_MASK, releaseAi: false };
  }
  const raw = String(spec ?? '').trim().toLowerCase();
  if (!raw || raw === 'none' || raw === 'idle' || raw === '0' || raw === '-' || raw === 'stop') {
    return { mask: 0, releaseAi: false };
  }
  if (raw === 'ai' || raw === 'auto' || raw === 'release' || raw === 'reset') {
    return { mask: 0, releaseAi: true };
  }
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    if (n >= 0 && n <= 31) return { mask: n, releaseAi: false };
    throw new Error(`Action bitmask out of range (0..31): ${spec}`);
  }
  // Support compact glyph sequences like "↑→•" as well as "+" / "|" / space-separated words.
  const glyphOnly = raw.replace(/[↑↓←→•]/g, '') === '';
  const tokens = glyphOnly
    ? [...raw]
    : raw.split(/[+|/,\s]+/).filter(Boolean);
  let mask = 0;
  for (const token of tokens) {
    if (!KEY_ALIASES.has(token)) {
      throw new Error(`Unknown action token "${token}" in "${spec}". Valid: up, down, left, right, fire, none, ai (or ↑↓←→•)`);
    }
    mask |= KEY_ALIASES.get(token);
  }
  return { mask: mask & TAS_ACTION_MASK, releaseAi: false };
}

export function formatActionMask(mask, { ascii = false } = {}) {
  if (mask == null || mask === 255) return '?';
  const m = mask & TAS_ACTION_MASK;
  if (m === 0) return ascii ? 'none' : '·';
  if (ascii) {
    const parts = [];
    if (m & 1) parts.push('up');
    if (m & 2) parts.push('down');
    if (m & 4) parts.push('left');
    if (m & 8) parts.push('right');
    if (m & 16) parts.push('fire');
    return parts.join('+');
  }
  let out = '';
  if (m & 1) out += '↑';
  if (m & 2) out += '↓';
  if (m & 4) out += '←';
  if (m & 8) out += '→';
  if (m & 16) out += '•';
  return out;
}

/**
 * Parse a concise range edit DSL or JSON array into normalized `{ from, to, seat, mask, releaseAi }` ops.
 * DSL examples:
 *   "0-15:up+right, 16:up+fire, 17-30:left"
 *   "red@10-20:up+fire; black@15:ai"
 * `roles` maps the red / black names onto seat indices for projects whose
 * recorded display pairing differs from the default; numeric prefixes always
 * name the seat itself.
 */
export function parseOpsSpec(opsInput, defaultSeat = 0, roles = ['red', 'black']) {
  const seatForTag = (tag) => {
    const s = String(tag).toLowerCase();
    if (s === '0') return 0;
    if (s === '1') return 1;
    if (s === 'red' || s === 'r') return roles[1] === 'red' ? 1 : 0;
    if (s === 'black' || s === 'b') return roles[1] === 'black' ? 1 : 0;
    return null;
  };
  if (Array.isArray(opsInput)) {
    return opsInput.map((item) => {
      const from = Number(item.from ?? item.frame);
      const to = Number(item.to ?? from);
      const seat = item.seat === undefined || item.seat === null ? defaultSeat : (seatForTag(item.seat) ?? defaultSeat);
      const parsed = parseActionSpec(item.action ?? item.mask ?? 0);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from) {
        throw new Error(`Invalid frame range in op: ${JSON.stringify(item)}`);
      }
      return { from, to, seat, ...parsed };
    });
  }
  const text = String(opsInput ?? '').trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    return parseOpsSpec(JSON.parse(text), defaultSeat, roles);
  }
  const ops = [];
  for (const chunk of text.split(/[;,]+/).map(s => s.trim()).filter(Boolean)) {
    const colon = chunk.indexOf(':');
    if (colon < 0) {
      throw new Error(`Invalid op "${chunk}". Expected "<frame[-end]>:<action>" e.g. "10-25:up+right"`);
    }
    let lhs = chunk.slice(0, colon).trim();
    const rhs = chunk.slice(colon + 1).trim();
    let seat = defaultSeat;
    const atIdx = lhs.indexOf('@');
    if (atIdx >= 0) {
      const sTag = lhs.slice(0, atIdx).trim().toLowerCase();
      lhs = lhs.slice(atIdx + 1).trim();
      const resolved = seatForTag(sTag);
      if (resolved === null) throw new Error(`Invalid seat prefix "${sTag}" in "${chunk}" (use red/black or 0/1)`);
      seat = resolved;
    }
    const rangeMatch = lhs.match(/^(\d+)(?:\s*(?:-|\.\.)\s*(\d+))?$/);
    if (!rangeMatch) throw new Error(`Invalid frame range "${lhs}" in "${chunk}"`);
    const from = Number(rangeMatch[1]);
    const to = rangeMatch[2] != null ? Number(rangeMatch[2]) : from;
    if (to < from) throw new Error(`Frame range end < start in "${chunk}"`);
    const parsed = parseActionSpec(rhs);
    ops.push({ from, to, seat, ...parsed });
  }
  return ops;
}

// ------------------------------------------------------------------ Project Store

function walkJsonFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.json')) out.push(full);
  }
  return out;
}

export function listProjects(projectsDir = PROJECTS_DIR) {
  const files = walkJsonFiles(projectsDir);
  const items = [];
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const proj = data.project ?? (data.format === 'killfield-tas' ? data : null);
      if (!proj || !Array.isArray(proj.maps)) continue;
      const totalFrames = proj.maps.reduce((sum, m) => sum + (m.inputs?.length ?? 0), 0);
      items.push({
        id: data.id ?? path.basename(file, '.json'),
        title: data.title ?? path.basename(file, '.json'),
        file,
        relPath: path.relative(REPO_ROOT, file).replace(/\\/g, '/'),
        revision: data.revision ?? 0,
        updatedAt: data.updatedAt ?? fs.statSync(file).mtime.toISOString(),
        controllers: proj.config?.controllers ?? ['manual', 'hybrid'],
        mapCount: proj.maps.length,
        frameCount: totalFrames,
        activeMapIndex: proj.activeMapIndex ?? 0,
      });
    } catch {
      // Ignore non-project JSON files
    }
  }
  items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return items;
}

export function resolveProjectFile(query, projectsDir = PROJECTS_DIR) {
  if (!query) throw new Error('Project identifier or file path is required.');
  // 1. Direct file path
  const direct = path.resolve(query);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  const underRepo = path.resolve(REPO_ROOT, query);
  if (fs.existsSync(underRepo) && fs.statSync(underRepo).isFile()) return underRepo;
  // 2. Match by ID, exact title, filename, or unambiguous substring
  const list = listProjects(projectsDir);
  const q = String(query).trim();
  const exactId = list.find(p => p.id === q);
  if (exactId) return exactId.file;
  const exactTitle = list.find(p => p.title === q || path.basename(p.file, '.json') === q);
  if (exactTitle) return exactTitle.file;
  const lower = q.toLowerCase();
  const prefix = list.filter(p => p.id.toLowerCase().startsWith(lower) || p.title.toLowerCase().includes(lower));
  if (prefix.length === 1) return prefix[0].file;
  if (prefix.length > 1) {
    throw new Error(`Ambiguous project "${query}". Matches:\n` + prefix.map(p => `  - ${p.id}  "${p.title}" (${p.relPath})`).join('\n'));
  }
  throw new Error(`Project not found: "${query}". Run "node tools/tas-cli.mjs list" to see available projects.`);
}

export function loadProjectEnvelope(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (raw.project && Array.isArray(raw.project.maps)) {
    return { envelope: raw, project: raw.project, isRawExport: false };
  }
  if (raw.format === 'killfield-tas' && Array.isArray(raw.maps)) {
    return {
      envelope: {
        id: path.basename(filePath, '.json'),
        title: path.basename(filePath, '.json'),
        revision: 0,
        updatedAt: new Date().toISOString(),
        mapCount: raw.maps.length,
        frameCount: raw.maps.reduce((s, m) => s + (m.inputs?.length ?? 0), 0),
        project: raw,
      },
      project: raw,
      isRawExport: true,
    };
  }
  throw new Error(`Unrecognized Killfield TAS project JSON: ${filePath}`);
}

export function saveProjectEnvelope(filePath, envelope, exportedProject, { isRawExport = false, create = false, actionCache = null } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const frameCount = exportedProject.maps.reduce((sum, m) => sum + (m.inputs?.length ?? 0), 0);
  const resolvedSource = envelope.source === 'match' || envelope.source === 'tas'
    ? envelope.source
    : (exportedProject.tas === false ? 'match' : 'tas');
  const payload = isRawExport
    ? exportedProject
    : {
        id: envelope.id ?? crypto.randomUUID(),
        title: envelope.title ?? path.basename(filePath, '.json'),
        revision: crypto.randomUUID(),
        updatedAt: new Date().toISOString(),
        source: resolvedSource,
        favorite: !!envelope.favorite,
        archived: !!envelope.archived,
        ...(envelope.matchMeta ? { matchMeta: envelope.matchMeta } : {}),
        mapCount: exportedProject.maps.length,
        frameCount,
        project: exportedProject,
        ...(actionCache ? { actionCache } : {}),
      };
  const contents = JSON.stringify(payload);
  if (create) {
    fs.writeFileSync(filePath, contents, { encoding: 'utf8', flag: 'wx' });
  } else {
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmp, contents, 'utf8');
      fs.renameSync(tmp, filePath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  return payload;
}

// ------------------------------------------------------------------ Headless WASM & Model Runtime

function discoverImportedModels(modelsDir = MODELS_DIR) {
  const discovered = [];
  if (!fs.existsSync(modelsDir)) return discovered;
  for (const entry of fs.readdirSync(modelsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const metaPath = path.join(modelsDir, entry.name, 'meta.json');
    if (!fs.existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (!meta?.id || !meta?.name) continue;
      const spec = {
        id: meta.id,
        name: meta.name,
        kind: 'policy',
        imported: true,
        stateful: meta.kind === 'observer' ? 'observer' : undefined,
        hasEval: !!meta.hasEval,
        meta,
        dir: path.join(modelsDir, entry.name),
      };
      registerAiController(spec);
      discovered.push(spec);
    } catch {
      // ignore malformed model metadata
    }
  }
  return discovered;
}

/** Extract an embedded base64 slice from a linked HTML observer bundle (zero-copy T1.0 support). */
function readLinkedBase64Slice(sourceFile, byteStart, byteEnd) {
  const fd = fs.openSync(sourceFile, 'r');
  try {
    const len = byteEnd - byteStart;
    const raw = Buffer.allocUnsafe(len);
    fs.readSync(fd, raw, 0, len, byteStart);
    const cleaned = raw.toString('latin1').replace(/\s+/g, '');
    return new Uint8Array(Buffer.from(cleaned, 'base64'));
  } finally {
    fs.closeSync(fd);
  }
}

function mapSeedForRound(config, roundIndex) {
  return mapSeed(config, roundIndex) ?? ((config.seed ?? 0) >>> 0);
}

export class HeadlessTasRuntime {
  constructor() {
    this.engineBytes = null;
    this.engineModule = null;
    this.engineSha = null;
    this.policies = new Map();
    this.importedSpecs = new Map();
    this.identity = null;
    this._initialized = false;
  }

  async init() {
    if (this._initialized) return;
    for (const spec of discoverImportedModels()) {
      this.importedSpecs.set(spec.id, spec);
    }
    const wasmPath = path.join(VIEWER_DIR, 'kf_engine.wasm');
    this.engineBytes = await fsp.readFile(wasmPath);
    this.engineModule = await WebAssembly.compile(this.engineBytes);
    this.engineSha = sha256Hex(this.engineBytes);
    this.identity = {
      engine: this.engineSha,
      ...BUILTIN_LAZY_FINGERPRINTS,
    };
    for (const [id, spec] of this.importedSpecs) {
      if (spec.meta?.fingerprint) this.identity[id] = spec.meta.fingerprint;
    }
    // Load the 5 lightweight built-in static policies so `this.identity` matches browser `tasIdentity` 1:1.
    const staticIds = AI_CONTROLLERS.filter(c => c.kind === 'policy' && c.manifest && c.weights && !c.imported).map(c => c.id);
    await Promise.all(staticIds.map(id => this.ensureController(id)));
    this._initialized = true;
  }

  async ensureControllers(ids = []) {
    await this.init();
    for (const id of ids) {
      if (id && id !== 'manual' && id !== 'laika' && id !== 'killfield' && id !== 'off' && id !== 'follow') {
        await this.ensureController(id);
      }
    }
  }

  async ensureController(id) {
    if (this.policies.has(id)) return this.policies.get(id);
    const spec = controllerSpec(id);
    if (!spec) throw new Error(`Unknown controller: "${id}"`);
    if (spec.kind !== 'policy') return null;

    if (spec.manifest && spec.weights) {
      const [descBuf, wBuf] = await Promise.all([
        fsp.readFile(path.join(VIEWER_DIR, spec.manifest)),
        fsp.readFile(path.join(VIEWER_DIR, spec.weights)),
      ]);
      const PolicyCls = spec.id === 'fable' ? FablePolicy : HybridPolicy;
      const policy = new PolicyCls(
        JSON.parse(descBuf.toString('utf8')),
        new Float32Array(wBuf.buffer.slice(wBuf.byteOffset, wBuf.byteOffset + wBuf.byteLength)),
      );
      this.policies.set(id, policy);
      const fps = await policyFingerprints(new Map([[id, policy]]), sha256Hex);
      Object.assign(this.identity, fps);
      return policy;
    }

    if (spec.stateful === 't10' || spec.stateful === 't08r2' || spec.stateful === 't05' || spec.stateful === 'r21') {
      const dirMap = { t10: 't10', t08r2: 't08r2', t05: 't05', r21: 'r21' };
      const labelMap = { t10: 'T1.0', t08r2: 'T0.8r2', t05: 'T0.5', r21: 'R2.1' };
      const sub = dirMap[spec.stateful];
      const baseDir = path.join(VIEWER_DIR, 'assets', sub);
      const wasmPath = path.join(baseDir, 'kfbot.wasm');
      const isValidWeights = (p) => {
        try {
          const st = fs.statSync(p);
          if (!st.isFile() || st.size === 0) return false;
          if (st.size <= 512) {
            const head = fs.readFileSync(p, 'utf8');
            if (head.startsWith('version https://git-lfs.github.com/spec/v1')) return false;
          }
          return true;
        } catch {
          return false;
        }
      };
      const weightCandidates = [
        path.join(baseDir, 'kfnet.bin'),
        path.join(REPO_ROOT, 'userdata', 'builtin-models', 'assets', sub, 'kfnet.bin'),
        ...(process.env.LOCALAPPDATA
          ? [path.join(process.env.LOCALAPPDATA, 'Killfield TAS', 'userdata', 'builtin-models', 'assets', sub, 'kfnet.bin')]
          : []),
      ];
      const weightsPath = weightCandidates.find(isValidWeights);
      if (!fs.existsSync(wasmPath) || !weightsPath) {
        throw new Error(`Missing model weights for ${spec.name}: tried ${weightCandidates.join(', ')}`);
      }
      const [wasmBuf, wt] = await Promise.all([fsp.readFile(wasmPath), fsp.readFile(weightsPath)]);
      const weights = new Uint8Array(wt.buffer.slice(wt.byteOffset, wt.byteOffset + wt.byteLength));
      const mod = await WebAssembly.compile(wasmBuf);
      const search = spec.stateful === 'r21' ? null : OBSERVER_SEARCH_DEFAULT;
      const factory = {
        fingerprint: `${spec.stateful}-v1/${sha256Hex(wasmBuf)}/${sha256Hex(weights)}`,
        create: (readBuf, ctx) => new R21Controller(mod, weights, readBuf, {
          seat: ctx.seat ?? 0,
          seed: ctx.seed ?? 0,
          argmax: true,
          label: labelMap[spec.stateful],
          search,
          matrix: spec.stateful === 'r21',
          deterministicClock: true,
        }),
      };
      this.policies.set(id, factory);
      this.identity[id] = factory.fingerprint;
      return factory;
    }

    if (spec.stateful === 'infinity' || spec.stateful === 'infinity_g1' || spec.stateful === 'infinity_g2') {
      const infDir = path.join(VIEWER_DIR, 'assets', 'infinity');
      const wasmBuf = await fsp.readFile(path.join(infDir, 'kf_infinity.wasm'));
      const mod = await WebAssembly.compile(wasmBuf);
      if (spec.stateful === 'infinity') {
        const entry = {
          fingerprint: `infinity-v1/${sha256Hex(wasmBuf)}`,
          wasmBytes: wasmBuf,
          module: mod,
          create: (readBuf, ctx = {}) => new InfinityController(mod, readBuf, {
            seat: ctx.seat ?? 0, adaptive: true, label: 'Infinity',
          }),
        };
        this.policies.set(id, entry);
        this.identity[id] = entry.fingerprint;
        return entry;
      }
      if (spec.stateful === 'infinity_g1') {
        const [metaRaw, wBuf] = await Promise.all([
          fsp.readFile(path.join(infDir, 'infinity_guide_v1.json'), 'utf8'),
          fsp.readFile(path.join(infDir, 'infinity_guide_v1.bin')),
        ]);
        const guide = new InfinityGuideV1(
          JSON.parse(metaRaw),
          new Float32Array(wBuf.buffer.slice(wBuf.byteOffset, wBuf.byteOffset + wBuf.byteLength)),
        );
        const entry = {
          fingerprint: `infinity-g1-v1/${sha256Hex(wasmBuf)}/${sha256Hex(wBuf)}`,
          wasmBytes: wasmBuf, weights: wBuf, module: mod,
          create: (readBuf, ctx = {}) => new InfinityController(mod, readBuf, {
            seat: ctx.seat ?? 0, adaptive: true, guideV1: guide, label: 'Infinity G1',
          }),
        };
        this.policies.set(id, entry);
        this.identity[id] = entry.fingerprint;
        return entry;
      }
      const [treeBuf, metaRaw, wBuf] = await Promise.all([
        fsp.readFile(path.join(infDir, 'infinity_g2_tree.wasm')),
        fsp.readFile(path.join(infDir, 'infinity_guide_v2.json'), 'utf8'),
        fsp.readFile(path.join(infDir, 'infinity_guide_v2.bin')),
      ]);
      const treeMod = await WebAssembly.compile(treeBuf);
      const guide = new InfinityGuideV2(
        JSON.parse(metaRaw),
        new Float32Array(wBuf.buffer.slice(wBuf.byteOffset, wBuf.byteOffset + wBuf.byteLength)),
        treeMod,
      );
      const entry = {
        fingerprint: `infinity-g2-v1/${sha256Hex(wasmBuf)}/${sha256Hex(treeBuf)}/${sha256Hex(wBuf)}`,
        wasmBytes: wasmBuf, treeWasmBytes: treeBuf, weights: wBuf, module: mod,
        create: (readBuf, ctx = {}) => new InfinityController(mod, readBuf, {
          seat: ctx.seat ?? 0, adaptive: true, guideV2: guide, label: 'Infinity G2',
        }),
      };
      this.policies.set(id, entry);
      this.identity[id] = entry.fingerprint;
      return entry;
    }

    if (spec.stateful === 'prism2') {
      const readPolicy = async (relJson, relBin, Cls) => {
        const [jBuf, wBuf] = await Promise.all([
          fsp.readFile(path.join(VIEWER_DIR, relJson)),
          fsp.readFile(path.join(VIEWER_DIR, relBin)),
        ]);
        return new Cls(
          JSON.parse(jBuf.toString('utf8')),
          new Float32Array(wBuf.buffer.slice(wBuf.byteOffset, wBuf.byteOffset + wBuf.byteLength)),
        );
      };
      const [wasmBuf, fable, anchorV3, hybridNight2] = await Promise.all([
        fsp.readFile(path.join(VIEWER_DIR, 'assets', 'prism2.wasm')),
        this.ensureController('fable'),
        readPolicy('assets/anchor_v3.json', 'assets/anchor_v3.bin', PrismHybridPolicy),
        readPolicy('assets/hybrid_night2.json', 'assets/hybrid_night2.bin', PrismHybridPolicy),
      ]);
      const { instance } = await WebAssembly.instantiate(wasmBuf, {});
      const create = createPrism2Factory(instance.exports, fable, anchorV3, hybridNight2);
      const entry = {
        create,
        wasmBytes: wasmBuf,
        components: [fable, anchorV3, hybridNight2],
      };
      this.policies.set(id, entry);
      const fps = await policyFingerprints(new Map([[id, entry]]), sha256Hex);
      Object.assign(this.identity, fps);
      return entry;
    }

    if (spec.stateful === 'neon') {
      if (!this._v4Runtime) {
        const wasmPath = path.join(VIEWER_DIR, 'src', 'v4bot_core.wasm');
        const wasmBytes = await fsp.readFile(wasmPath);
        const mod = await new Promise((resolve, reject) => {
          createV4Module({
            instantiateWasm(imports, receive) {
              WebAssembly.instantiate(wasmBytes, imports).then(({ instance }) => receive(instance)).catch(reject);
            },
          }).then(resolve, reject);
        });
        if (!mod._v4_init()) throw new Error('v4 weights failed to load');
        const obsPtr = mod._malloc(1038 * 4);
        let renderPtr = 0;
        let renderCap = 0;
        const ensureRender = (floats) => {
          if (floats > renderCap) {
            if (renderPtr) mod._free(renderPtr);
            renderCap = Math.max(floats, 1024);
            renderPtr = mod._malloc(renderCap * 4);
          }
          return renderPtr;
        };
        this._v4Runtime = { mod, wasmBytes, obsPtr, ensureRender };
      }
      const { mod, wasmBytes, obsPtr, ensureRender } = this._v4Runtime;
      const kind = spec.neonKind ?? 3;
      const create = (getRenderBuffer) => {
        const handle = mod._v4_new(kind, 750);
        return {
          act(observation, _mask, _dodge, seat = 0) {
            const buf = getRenderBuffer();
            const rPtr = ensureRender(buf.length);
            new Float32Array(mod.HEAPF32.buffer, rPtr, buf.length).set(buf);
            new Float32Array(mod.HEAPF32.buffer, obsPtr, 1038).set(observation);
            return mod._v4_act_live(handle, seat, rPtr, obsPtr);
          },
          capture() { return mod._v4_snapshot(handle); },
          restore(snap) {
            if (snap && mod._v4_restore(handle, snap) !== 1) throw new Error('Neon snapshot restore failed');
          },
          release(snap) { if (snap) mod._v4_snapshot_free(snap); },
          close() { mod._v4_free(handle); },
        };
      };
      const entry = { create, wasmBytes };
      this.policies.set(id, entry);
      const fps = await policyFingerprints(new Map([[id, entry]]), sha256Hex);
      Object.assign(this.identity, fps);
      return entry;
    }

    if (spec.imported) {
      const imp = this.importedSpecs.get(id);
      const meta = imp.meta;
      if (meta.kind === 'observer') {
        let wasmBytes;
        let weightBytes;
        if (meta.linkedSource?.path) {
          const srcPath = meta.linkedSource.path;
          wasmBytes = readLinkedBase64Slice(srcPath, meta.linkedSource.wasmStart, meta.linkedSource.wasmEnd);
          weightBytes = readLinkedBase64Slice(srcPath, meta.linkedSource.weightsStart, meta.linkedSource.weightsEnd);
        } else {
          const [wb, wt] = await Promise.all([
            fsp.readFile(path.join(imp.dir, 'bot.wasm')),
            fsp.readFile(path.join(imp.dir, 'weights.bin')),
          ]);
          wasmBytes = new Uint8Array(wb.buffer.slice(wb.byteOffset, wb.byteOffset + wb.byteLength));
          weightBytes = new Uint8Array(wt.buffer.slice(wt.byteOffset, wt.byteOffset + wt.byteLength));
        }
        const factory = await createObserverPolicy(wasmBytes, weightBytes, {
          label: meta.name,
          search: meta.search ?? OBSERVER_SEARCH_DEFAULT,
          matrix: !!meta.matrix,
          fingerprint: meta.fingerprint,
        });
        this.policies.set(id, factory);
        this.identity[id] = factory.fingerprint;
        return factory;
      }
      // Imported Hybrid-family weights
      const [descBuf, wBuf] = await Promise.all([
        fsp.readFile(path.join(imp.dir, 'manifest.json')),
        fsp.readFile(path.join(imp.dir, 'weights.bin')),
      ]);
      const policy = new HybridPolicy(
        JSON.parse(descBuf.toString('utf8')),
        new Float32Array(wBuf.buffer.slice(wBuf.byteOffset, wBuf.byteOffset + wBuf.byteLength)),
      );
      this.policies.set(id, policy);
      const fps = await policyFingerprints(new Map([[id, policy]]), sha256Hex);
      Object.assign(this.identity, fps);
      return policy;
    }

    throw new Error(`Unsupported controller loader for "${id}"`);
  }

  /** Instantiate an isolated WASM engine + `TasProject` session ready for exact simulation & editing. */
  async openSession(projectData, { extraControllers = [], initialMapIndex = null, actionCache = null } = {}) {
    await this.init();
    const needed = new Set(extraControllers);
    const addCtrlList = (arr) => { if (Array.isArray(arr)) arr.forEach(c => needed.add(c)); };
    addCtrlList(projectData?.config?.controllers);
    for (const m of projectData?.maps ?? []) {
      addCtrlList(m.controllers);
      for (const s of m.controllerSegments ?? []) addCtrlList(s.controllers);
      for (const track of m.generators ?? []) {
        for (const entry of track ?? []) {
          if (Array.isArray(entry) && entry[1]) needed.add(entry[1]);
        }
      }
    }
    await this.ensureControllers([...needed]);

    const wasm = (await WebAssembly.instantiate(this.engineModule, {})).exports;
    const fableRuntime = new FableControllers(this.engineModule);
    let intentFableRuntime = null;

    let handle = null;
    let currentRound = 1;
    let frozen = false;
    let matchSeed = 0;
    let seatController = ['manual', 'hybrid'];
    let tasMapConfig = null;
    let hybridSeats = [];

    const readBuf = () => new Float32Array(wasm.memory.buffer, wasm.kf_render_ptr(handle), wasm.kf_render_len(handle));
    const readHybridObs = (seat) => {
      const ptr = wasm.kf_hybrid_observation(handle, seat);
      const len = wasm.kf_hybrid_observation_len();
      const buf = new Float32Array(wasm.memory.buffer, ptr, len);
      const mask = new Array(HYBRID_BULLET_SLOTS);
      for (let i = 0; i < HYBRID_BULLET_SLOTS; i++) mask[i] = buf[HYBRID_OBS_DIM + i] > 0.5;
      const dodge = buf.subarray(HYBRID_DODGE_OFFSET, HYBRID_DODGE_OFFSET + HYBRID_DODGE_DIM);
      return { buf, mask, dodge };
    };
    const resolvePolicy = (id) => this.policies.get(id) ?? policyForController(this.policies, id);
    const statefulRuntime = new StatefulControllers(resolvePolicy, readBuf, () => ({ seed: matchSeed }));
    const intentStatefulRuntime = new StatefulControllers(resolvePolicy, readBuf, () => ({ seed: matchSeed }));
    const primeStatefulRuntime = new StatefulControllers(resolvePolicy, readBuf, () => ({ seed: matchSeed }));

    const policyAction = (seat, controller, opp, fableRt, statefulRt) => {
      if (isStatefulController(controller)) {
        const obs = readHybridObs(seat);
        return statefulRt.act(seat, controller, obs.buf, obs.mask, obs.dodge);
      }
      const obs = readHybridObs(seat);
      const pol = resolvePolicy(controller);
      if (controller === 'fable') {
        const logits = pol.logits(obs.buf, obs.mask, obs.dodge);
        return fableRt.choose(wasm, handle, seat, logits, opp);
      }
      return pol.act(obs.buf, obs.mask, obs.dodge);
    };

    const newGame = (config) => {
      const controllers = config.controllers;
      const laikaMask = controllers.reduce((bits, c, seat) => bits | (c === 'laika' ? (1 << seat) : 0), 0);
      const g = wasm.kf_new(mapSeedForRound(config, 0), laikaMask);
      const pSeats = [];
      controllers.forEach((c, seat) => {
        if (isPolicyController(c)) pSeats.push({ seat, controller: c });
        if (c === 'killfield') wasm.kf_attach_mpc(g, seat, seat === 0 ? 7 : 11, KILLFIELD_RAYS, controllers[1 - seat] === 'laika' ? 0 : 1);
      });
      return { game: g, policySeats: pSeats };
    };

    const updateGenerators = (prev, next) => {
      if (prev[0] === next[0] && prev[1] === next[1]) return null;
      const changed = [prev[0] !== next[0], prev[1] !== next[1]];
      if (changed[0]) { fableRuntime.clearSeat(0); if (!statefulRuntime.hasSeat(0, next[0])) statefulRuntime.clearSeat(0); }
      if (changed[1]) { fableRuntime.clearSeat(1); if (!statefulRuntime.hasSeat(1, next[1])) statefulRuntime.clearSeat(1); }
      for (let seat = 0; seat < 2; seat++) {
        const c = next[seat];
        const oppLaika = next[1 - seat] === 'laika';
        if (changed[seat] || (c === 'killfield' && (prev[1 - seat] === 'laika') !== oppLaika)) {
          wasm.kf_tas_set_generator(handle, seat, c === 'laika' ? 1 : c === 'killfield' ? 2 : 0, Number(!oppLaika));
        }
      }
      return next.flatMap((c, seat) => isPolicyController(c) ? [{ seat, controller: c }] : []);
    };

    const seatCanAct = (seat) => {
      if (frozen) return false;
      const buf = readBuf();
      if (buf[14] > 0.5) return false;
      const tankBase = HEADER + (buf[5] | 0) * 4;
      for (let i = 0; i < (buf[6] | 0); i++) {
        const o = tankBase + i * 6;
        if ((buf[o + 4] | 0) === seat) return buf[o + 3] >= 0.5;
      }
      return false;
    };

    const adapter = {
      wasm,
      getHandle: () => handle,
      roundEnded: () => frozen,
      roundTail: () => wasm.kf_tas_round_tail(handle),
      ammo: () => [wasm.kf_tas_ammo(handle, 0), wasm.kf_tas_ammo(handle, 1)],
      bulletCount: () => readBuf()[7] | 0,
      deadSeats: () => {
        const buf = readBuf();
        const base = HEADER + (buf[5] | 0) * 4;
        return [0, 1].filter(s => buf[base + s * 6 + 3] < 0.5);
      },
      readRender: () => readBuf(),
      frameActions: () => wasm.kf_tas_actions(handle),
      frameSyncMask: () => statefulRuntime.lastSyncMask(),
      intentPose: (seat) => {
        const buf = readBuf();
        const tankBase = HEADER + (buf[5] | 0) * 4;
        for (let i = 0; i < (buf[6] | 0); i++) {
          const o = tankBase + i * 6;
          if ((buf[o + 4] | 0) === seat && buf[o + 3] >= 0.5) {
            return { x: buf[o], y: buf[o + 1], rotation: buf[o + 2], size: buf[o + 5] };
          }
        }
        return null;
      },
      evaluateDirectPolicy(seat, source) {
        if (!seatCanAct(seat)) return null;
        if (isStatefulController(source) || source === 'fable') return undefined;
        const obs = readHybridObs(seat);
        const pol = resolvePolicy(source);
        if (typeof pol.logits === 'function') {
          const logits = pol.logits(obs.buf, obs.mask, obs.dodge);
          let best = 0;
          for (let i = 1; i < logits.length; i++) if (logits[i] > logits[best]) best = i;
          return { mask: r21ActionToMask(best), logits: Float32Array.from(logits) };
        }
        return r21ActionToMask(pol.act(obs.buf, obs.mask, obs.dodge));
      },
      evaluateAdvisoryPolicy(seat, source, opponent) {
        if (!seatCanAct(seat)) return null;
        if (source === 'fable') {
          intentFableRuntime ??= new FableControllers(this.engineModule);
          const obs = readHybridObs(seat);
          const pol = resolvePolicy('fable');
          const logits = pol.logits(obs.buf, obs.mask, obs.dodge);
          let bestRaw = 0;
          for (let i = 1; i < logits.length; i++) if (logits[i] > logits[bestRaw]) bestRaw = i;
          const action = intentFableRuntime.choose(wasm, handle, seat, logits, opponent);
          return { mask: r21ActionToMask(action), logits: Float32Array.from(logits), searchOverride: action !== bestRaw };
        }
        if (isStatefulController(source)) {
          const action = policyAction(seat, source, opponent, intentFableRuntime, intentStatefulRuntime);
          const details = intentStatefulRuntime.lastAnalysis(seat);
          return details
            ? { mask: r21ActionToMask(action), logits: details.logits, eval: details.eval ?? null, searchOverride: !!details.searchOverride }
            : r21ActionToMask(action);
        }
        return adapter.evaluateDirectPolicy(seat, source);
      },
      observeAdvisoryPolicy(seat, source, opponent) {
        if (!seatCanAct(seat)) return null;
        if (isStatefulController(source) && intentStatefulRuntime.observeOnly(seat, source)) return undefined;
        return adapter.evaluateAdvisoryPolicy(seat, source, opponent);
      },
      applyAdvisoryAction(seat, mask) {
        if (mask === 255 || mask == null) return;
        intentStatefulRuntime.applied(seat, r21MaskToAction(mask));
      },
      captureAdvisorySeat(seat) {
        const slot = intentStatefulRuntime.slots[seat];
        const stateful = slot ? {
          controller: slot.controller,
          snap: slot.instance.capture ? slot.instance.capture() : null,
          release: slot.instance.release ? (s) => slot.instance.release(s) : null,
        } : null;
        const brain = intentFableRuntime?.brains?.[seat] ?? null;
        const fable = brain ? {
          round: brain.round,
          plan: brain.plan === null ? null : [...brain.plan],
          winLine: brain.winLine === null ? null : [...brain.winLine],
          winHold: brain.winHold,
        } : null;
        return { stateful, fable };
      },
      restoreAdvisorySeat(seat, saved) {
        if (!saved?.stateful) intentStatefulRuntime.clearSeat(seat);
        else intentStatefulRuntime.ensure(seat, saved.stateful.controller).restore?.(saved.stateful.snap);
        if (!saved?.fable) {
          if (intentFableRuntime) intentFableRuntime.brains[seat] = null;
        } else {
          intentFableRuntime ??= new FableControllers(this.engineModule);
          const brain = intentFableRuntime.brainFor(seat);
          brain.round = saved.fable.round;
          brain.plan = saved.fable.plan === null ? null : Uint8Array.from(saved.fable.plan);
          brain.winLine = saved.fable.winLine === null ? null : Uint8Array.from(saved.fable.winLine);
          brain.winHold = saved.fable.winHold;
        }
      },
      releaseAdvisorySeat(_seat, saved) {
        if (saved?.stateful?.release && saved.stateful.snap != null) saved.stateful.release(saved.stateful.snap);
      },
      resetAdvisorySeat(seat) {
        if (seat === undefined) {
          intentStatefulRuntime.reset();
          intentFableRuntime?.reset();
          return;
        }
        intentStatefulRuntime.clearSeat(seat);
        if (intentFableRuntime) intentFableRuntime.brains[seat] = null;
      },
      hasStatefulSeat(seat, controller, expectedLastFrame = null) {
        return statefulRuntime.hasSeat(seat, controller, expectedLastFrame);
      },
      resetPrimeSeat(seat) {
        if (seat === undefined) primeStatefulRuntime.reset();
        else primeStatefulRuntime.clearSeat(seat);
      },
      observePrimeSeat(seat, controller) {
        if (isObserverController(controller) && primeStatefulRuntime.observeOnly(seat, controller, 0)) return;
        if (!seatCanAct(seat)) return;
        const obs = readHybridObs(seat);
        primeStatefulRuntime.act(seat, controller, obs.buf, obs.mask, obs.dodge);
      },
      applyPrimeAction(seat, mask) {
        if (mask === 255 || mask == null) return;
        primeStatefulRuntime.applied(seat, r21MaskToAction(mask));
      },
      capturePrimeSeat(seat) {
        return primeStatefulRuntime.captureSeat(seat);
      },
      installStatefulSeat(seat, saved) {
        statefulRuntime.restoreSeat(seat, saved);
      },
      releaseStatefulSeat(saved) {
        statefulRuntime.releaseSeat(saved);
      },
      reset(config) {
        matchSeed = mapSeedForRound(config, 0);
        if (handle !== null) wasm.kf_free(handle);
        seatController = config.controllers.slice();
        tasMapConfig = config;
        const res = newGame(config);
        handle = res.game;
        hybridSeats = res.policySeats;
        fableRuntime.reset();
        statefulRuntime.reset(seatController);
        primeStatefulRuntime.reset();
        adapter.resetAdvisorySeat();
        const buf = readBuf();
        currentRound = buf[9];
        frozen = buf[14] > 0.5;
      },
      capture() {
        const engine = wasm.kf_snapshot(handle);
        if (!engine) throw new Error('TAS snapshot allocation failed');
        return {
          engine,
          js: {
            currentRound, frozen, matchSeed,
            seatController: seatController.slice(),
            hybridSeats: hybridSeats.map(e => ({ ...e })),
            tasMapConfig,
            fable: fableRuntime.capture(),
            stateful: statefulRuntime.capture(),
          },
        };
      },
      restore(snapshot) {
        if (wasm.kf_restore(handle, snapshot.engine) !== 1) throw new Error('TAS restore failed');
        const st = snapshot.js;
        ({ currentRound, frozen, matchSeed, tasMapConfig } = st);
        seatController = st.seatController.slice();
        hybridSeats = st.hybridSeats.map(e => ({ ...e }));
        fableRuntime.restore(st.fable);
        statefulRuntime.restore(st.stateful);
      },
      release(snapshot) {
        wasm.kf_snapshot_free(snapshot.engine);
        statefulRuntime.release(snapshot.js.stateful);
      },
      step(inputs, options = {}) {
        const intentSeat = options.intentSeat;
        const primeLaika = intentSeat !== undefined && options.controllers[intentSeat] === 'laika' && seatController[intentSeat] !== 'laika';
        const nextPolicySeats = updateGenerators(seatController, options.controllers ?? seatController);
        if (nextPolicySeats) {
          seatController = options.controllers.slice();
          hybridSeats = nextPolicySeats;
        }
        if (primeLaika) wasm.kf_tas_plan_laika_now(handle, intentSeat);
        const nextRoundSeed = tasMapConfig.mapSeeds ? mapSeedForRound(tasMapConfig, currentRound) : null;

        // Mirror viewer.js tick({ tasInputs }) + advanceGame() bit-for-bit!
        const rec = options.recordedActions ?? null;
        let overrides = null;
        for (let seat = 0; seat < 2; seat++) {
          const ctrl = seatController[seat];
          const raw = inputs[seat] ?? 0;
          if (ctrl === 'manual') {
            const m = raw & TAS_ACTION_MASK;
            wasm.kf_set_input(handle, seat, (m & 1) ? 1 : 0, (m & 2) ? 1 : 0, (m & 4) ? 1 : 0, (m & 8) ? 1 : 0, (m & 16) ? 1 : 0, 0);
          } else if (raw & TAS_OVERRIDE_BIT) {
            overrides ??= [0, 0];
            overrides[seat] = raw;
          } else if (rec !== null) {
            const m = (rec >> (8 * seat)) & 255;
            if (m !== 255) {
              overrides ??= [0, 0];
              overrides[seat] = m | TAS_OVERRIDE_BIT;
            }
          }
        }
        // Drive policy seats that aren't overridden and aren't replaying recorded actions
        if (!frozen) {
          const preBuf = readBuf();
          const preEnded = preBuf[14] > 0.5;
          if (!preEnded) {
            for (const { seat, controller } of hybridSeats) {
              const raw = inputs[seat] ?? 0;
              if (raw & TAS_OVERRIDE_BIT) {
                if (isStatefulController(controller)) statefulRuntime.observeOnly(seat, controller);
                continue;
              }
              if (rec !== null && ((rec >> (8 * seat)) & 255) !== 255) {
                const syncTransition = (rec & (1 << (16 + seat))) ? 1 : ((rec & (1 << (18 + seat))) ? 2 : 0);
                if (isStatefulController(controller)) statefulRuntime.observeOnly(seat, controller, syncTransition);
                continue;
              }
              const action = policyAction(seat, controller, seatController[1 - seat], fableRuntime, statefulRuntime);
              wasm.kf_set_hybrid_action(handle, seat, action);
            }
          }
        }
        const flags = overrides
          ? wasm.kf_tas_override_step(handle, nextRoundSeed ?? 0, Number(nextRoundSeed !== null), overrides[0], overrides[1])
          : (nextRoundSeed === null ? wasm.kf_step(handle) : wasm.kf_tas_step(handle, nextRoundSeed));
        const packed = wasm.kf_tas_actions(handle);
        for (let seat = 0; seat < 2; seat++) {
          const m = (packed >> (8 * seat)) & 255;
          if (m !== 255 && isStatefulController(seatController[seat])) {
            statefulRuntime.applied(seat, r21MaskToAction(m));
          }
        }
        const postBuf = readBuf();
        if (flags & 1) {
          currentRound = postBuf[9];
          matchSeed = mapSeedForRound(tasMapConfig, Math.max(0, currentRound - 1));
          fableRuntime.reset();
          statefulRuntime.reset(seatController);
        }
        frozen = postBuf[14] > 0.5;
        return flags;
      },
    };

    const baseConfig = projectData?.config ?? { seed: 20261130, controllers: ['manual', 'hybrid'] };
    const project = new TasProject(adapter, baseConfig, this.identity, { checkpointInterval: 30, maxCheckpoints: 20 });
    if (projectData?.maps?.length) {
      let importData = projectData;
      if (initialMapIndex != null && Number.isInteger(initialMapIndex) && initialMapIndex >= 0 && initialMapIndex < projectData.maps.length) {
        importData = {
          ...projectData,
          activeMapIndex: initialMapIndex,
          maps: projectData.maps.map((m, i) => (i === initialMapIndex ? { ...m, cursor: 0 } : m)),
        };
      }
      await project.importProjectAsync(importData, {
        acceptIncompatibleIdentity: true,
        ...(actionCache ? { actionCache } : {}),
      });
    }
    return {
      project,
      adapter,
      dispose: () => {
        project.dispose();
        statefulRuntime.reset();
        intentStatefulRuntime.reset();
        if (handle !== null) { wasm.kf_free(handle); handle = null; }
      },
    };
  }
}

// ------------------------------------------------------------------ Spatial & Physics Analysis

function raySegmentHit(ox, oy, dx, dy, x1, y1, x2, y2) {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const denom = dx * vy - dy * vx;
  if (Math.abs(denom) < 1e-9) return null;
  const qx = x1 - ox;
  const qy = y1 - oy;
  const t = (qx * vy - qy * vx) / denom;
  const u = (qx * dy - qy * dx) / denom;
  if (t >= 0 && u >= -1e-6 && u <= 1 + 1e-6) return t;
  return null;
}

function raycastWalls(ox, oy, dx, dy, walls) {
  let best = Infinity;
  for (let i = 0; i < walls.length; i++) {
    const w = walls[i];
    const t = raySegmentHit(ox, oy, dx, dy, w.x1, w.y1, w.x2, w.y2);
    if (t !== null && t < best) best = t;
  }
  return best;
}

function hasLineOfSight(x1, y1, x2, y2, walls) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-6) return true;
  const hit = raycastWalls(x1, y1, dx / dist, dy / dist, walls);
  return hit >= dist - 1.0;
}

function normalizeDeg(deg) {
  let d = ((deg % 360) + 540) % 360 - 180;
  return d;
}

/**
 * Parse a WASM render buffer (plus optional previous-frame buffer for bullet velocities)
 * into a comprehensive, LLM-intuitive spatial & tactical snapshot.
 * `roles` only relabels `tanks[].name` for projects whose recorded display
 * pairing differs from the default; every geometric quantity (distances, aim
 * errors, scores) stays keyed by seat index because that is what the engine
 * simulated.
 */
export function analyzeRenderBuffer(buf, prevBuf = null, ammo = null, roles = ['red', 'black']) {
  const cols = buf[0] | 0;
  const rows = buf[1] | 0;
  const scale = buf[2];
  const halfT = buf[3];
  const worldW = cols * scale;
  const worldH = rows * scale;
  const nWalls = buf[5] | 0;
  const nTanks = buf[6] | 0;
  const nBullets = buf[7] | 0;
  const round = buf[9] | 0;
  const scores = [buf[10] | 0, buf[11] | 0];
  const roundEnded = buf[14] > 0.5;

  const walls = [];
  for (let i = 0; i < nWalls; i++) {
    const o = HEADER + i * 4;
    walls.push({ x1: buf[o], y1: buf[o + 1], x2: buf[o + 2], y2: buf[o + 3] });
  }
  const tankBase = HEADER + nWalls * 4;
  const tanks = [null, null];
  for (let i = 0; i < nTanks; i++) {
    const o = tankBase + i * 6;
    const seat = buf[o + 4] | 0;
    const x = buf[o];
    const y = buf[o + 1];
    const rot = buf[o + 2];
    const alive = buf[o + 3] >= 0.5;
    const size = buf[o + 5];
    const rad = (rot - 90) * C.DEG;
    const fx = Math.cos(rad);
    const fy = Math.sin(rad);
    const clearance = alive ? {
      front: Math.round(raycastWalls(x, y, fx, fy, walls) * 10) / 10,
      back: Math.round(raycastWalls(x, y, -fx, -fy, walls) * 10) / 10,
      left: Math.round(raycastWalls(x, y, fy, -fx, walls) * 10) / 10,
      right: Math.round(raycastWalls(x, y, -fy, fx, walls) * 10) / 10,
    } : null;
    tanks[seat] = {
      seat,
      name: roles[seat === 1 ? 1 : 0] ?? (seat === 0 ? 'red' : 'black'),
      alive,
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      col: Math.floor(x / scale),
      row: Math.floor(y / scale),
      rotation: Math.round(rot * 10) / 10,
      facing: [Math.round(fx * 1000) / 1000, Math.round(fy * 1000) / 1000],
      size: Math.round(size * 1000) / 1000,
      ammo: ammo ? ammo[seat] : null,
      clearance,
    };
  }

  // Extract bullets and estimate velocities from prevBuf via nearest-neighbor matching
  const prevBullets = [];
  if (prevBuf && prevBuf[9] === buf[9]) {
    const pBase = HEADER + (prevBuf[5] | 0) * 4 + (prevBuf[6] | 0) * 6;
    const pCount = prevBuf[7] | 0;
    for (let i = 0; i < pCount; i++) {
      prevBullets.push({ x: prevBuf[pBase + i * 2], y: prevBuf[pBase + i * 2 + 1], used: false });
    }
  }
  const bulletBase = tankBase + nTanks * 6;
  const maxStep = C.BULLETSPEED * (scale / 50) * 2.2;
  const bullets = [];
  for (let i = 0; i < nBullets; i++) {
    const x = buf[bulletBase + i * 2];
    const y = buf[bulletBase + i * 2 + 1];
    let vx = null;
    let vy = null;
    let bestD = maxStep;
    let bestIdx = -1;
    for (let j = 0; j < prevBullets.length; j++) {
      if (prevBullets[j].used) continue;
      const d = Math.hypot(x - prevBullets[j].x, y - prevBullets[j].y);
      if (d < bestD && d > 0.2) { bestD = d; bestIdx = j; }
    }
    if (bestIdx >= 0) {
      prevBullets[bestIdx].used = true;
      vx = Math.round((x - prevBullets[bestIdx].x) * 10) / 10;
      vy = Math.round((y - prevBullets[bestIdx].y) * 10) / 10;
    }
    const distRed = tanks[0]?.alive ? Math.round(Math.hypot(x - tanks[0].x, y - tanks[0].y) * 10) / 10 : null;
    const distBlack = tanks[1]?.alive ? Math.round(Math.hypot(x - tanks[1].x, y - tanks[1].y) * 10) / 10 : null;
    let threat = null;
    if (vx !== null && vy !== null) {
      const spd = Math.hypot(vx, vy);
      if (spd > 0.5) {
        const ux = vx / spd;
        const uy = vy / spd;
        for (const t of tanks) {
          if (!t?.alive) continue;
          const rx = t.x - x;
          const ry = t.y - y;
          const proj = rx * ux + ry * uy;
          if (proj > 0 && proj < spd * 18) {
            const perp = Math.abs(rx * uy - ry * ux);
            const hitR = t.size * C.TANK_BASE_HEIGHT * 0.55;
            if (perp <= hitR && hasLineOfSight(x, y, t.x, t.y, walls)) {
              const eta = Math.round(proj / spd);
              if (!threat || eta < threat.etaFrames) {
                threat = { target: t.name, etaFrames: eta, missDist: Math.round(perp * 10) / 10 };
              }
            }
          }
        }
      }
    }
    bullets.push({
      id: i,
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      col: Math.floor(x / scale),
      row: Math.floor(y / scale),
      vx, vy,
      distRed,
      distBlack,
      threat,
    });
  }

  // Relative tactical relationship between Red and Black
  let tactical = null;
  if (tanks[0]?.alive && tanks[1]?.alive) {
    const dx = tanks[1].x - tanks[0].x;
    const dy = tanks[1].y - tanks[0].y;
    const dist = Math.hypot(dx, dy);
    const angleRedToBlack = Math.atan2(dy, dx) / C.DEG + 90;
    const angleBlackToRed = Math.atan2(-dy, -dx) / C.DEG + 90;
    const los = hasLineOfSight(tanks[0].x, tanks[0].y, tanks[1].x, tanks[1].y, walls);
    tactical = {
      distance: Math.round(dist * 10) / 10,
      distanceCells: Math.round((dist / scale) * 100) / 100,
      directLineOfSight: los,
      redAimErrorDeg: Math.round(normalizeDeg(angleRedToBlack - tanks[0].rotation) * 10) / 10,
      blackAimErrorDeg: Math.round(normalizeDeg(angleBlackToRed - tanks[1].rotation) * 10) / 10,
    };
  }

  return {
    maze: { cols, rows, scale: Math.round(scale * 100) / 100, worldW: Math.round(worldW * 10) / 10, worldH: Math.round(worldH * 10) / 10, wallCount: nWalls },
    round,
    scores,
    roundEnded,
    tanks,
    bullets,
    tactical,
    walls,
  };
}

function headingArrow(deg) {
  const a = ((deg % 360) + 360) % 360;
  if (a < 45 || a >= 315) return '^';
  if (a < 135) return '>';
  if (a < 225) return 'v';
  return '<';
}

/** Build a crisp ASCII top-down maze map showing walls, coordinates, tanks (R/B + heading), and bullets (*). */
export function renderAsciiMaze(state) {
  const { cols, rows, scale } = state.maze;
  const hWalls = Array.from({ length: rows + 1 }, () => Array(cols).fill(false));
  const vWalls = Array.from({ length: rows }, () => Array(cols + 1).fill(false));
  for (const w of state.walls) {
    if (Math.abs(w.y1 - w.y2) < 1.5) {
      const r = Math.round(w.y1 / scale);
      const c0 = Math.round(Math.min(w.x1, w.x2) / scale);
      const c1 = Math.round(Math.max(w.x1, w.x2) / scale);
      for (let c = c0; c < c1; c++) if (r >= 0 && r <= rows && c >= 0 && c < cols) hWalls[r][c] = true;
    } else if (Math.abs(w.x1 - w.x2) < 1.5) {
      const c = Math.round(w.x1 / scale);
      const r0 = Math.round(Math.min(w.y1, w.y2) / scale);
      const r1 = Math.round(Math.max(w.y1, w.y2) / scale);
      for (let r = r0; r < r1; r++) if (r >= 0 && r < rows && c >= 0 && c <= cols) vWalls[r][c] = true;
    }
  }
  const cellText = Array.from({ length: rows }, () => Array(cols).fill('   '));
  for (const b of state.bullets) {
    if (b.row >= 0 && b.row < rows && b.col >= 0 && b.col < cols) cellText[b.row][b.col] = ' * ';
  }
  for (const t of state.tanks) {
    if (!t?.alive) continue;
    if (t.row >= 0 && t.row < rows && t.col >= 0 && t.col < cols) {
      const label = (t.seat === 0 ? 'R' : 'B') + headingArrow(t.rotation);
      const cur = cellText[t.row][t.col];
      cellText[t.row][t.col] = cur.includes('*') ? `${label}*` : ` ${label}`;
    }
  }
  const lines = [];
  lines.push('    ' + Array.from({ length: cols }, (_, c) => String(c).padStart(2, ' ').padEnd(4, ' ')).join(''));
  for (let r = 0; r <= rows; r++) {
    let top = '   ';
    for (let c = 0; c < cols; c++) top += '+' + (hWalls[r][c] ? '---' : '   ');
    top += '+';
    lines.push(top);
    if (r < rows) {
      let mid = String(r).padStart(2, ' ') + ' ';
      for (let c = 0; c < cols; c++) mid += (vWalls[r][c] ? '|' : ' ') + cellText[r][c];
      mid += vWalls[r][cols] ? '|' : ' ';
      lines.push(mid);
    }
  }
  return lines.join('\n');
}

// ------------------------------------------------------------------ Visual SVG & Zero-Dep PNG Renderer

function tankPolyPoints(x, y, rotDeg, scaleFactor) {
  const th = rotDeg * C.DEG;
  const c = Math.cos(th);
  const s = Math.sin(th);
  const bw2 = C.TANK_BASE_WIDTH / 2;
  const bh2 = C.TANK_BASE_HEIGHT / 2;
  const hw = C.TANK_SHAPE_BARREL_HALF_WIDTH;
  const tip = C.TANK_SHAPE_BARREL_TIP_Y;
  const toWorld = (lx, ly) => [x + scaleFactor * (lx * c - ly * s), y + scaleFactor * (lx * s + ly * c)];
  const hull = [[-bw2, -bh2], [bw2, -bh2], [bw2, bh2], [-bw2, bh2]].map(([lx, ly]) => toWorld(lx, ly));
  const barrel = [[-hw, tip], [hw, tip], [hw, -bh2 + 6], [-hw, -bh2 + 6]].map(([lx, ly]) => toWorld(lx, ly));
  const outline = [
    [-bw2, bh2], [-bw2, -bh2], [-hw, -bh2], [-hw, tip],
    [hw, tip], [hw, -bh2], [bw2, -bh2], [bw2, bh2],
  ].map(([lx, ly]) => toWorld(lx, ly));
  return { hull, barrel, outline };
}

/** Generate a crisp high-resolution SVG of a single frame with optional trails, grid labels, and AI intent ghosts. */
export function renderFrameSvg(state, { frame = 0, trails = null, ghosts = null, showGrid = true, width = 760 } = {}) {
  const pad = 26;
  const { worldW, worldH, cols, rows, scale } = state.maze;
  const zoom = (width - pad * 2) / Math.max(1, worldW);
  const height = Math.round(worldH * zoom + pad * 2 + 24);
  const tx = (x) => (pad + x * zoom).toFixed(1);
  const ty = (y) => (pad + 20 + y * zoom).toFixed(1);
  const pts = (arr) => arr.map(([x, y]) => `${tx(x)},${ty(y)}`).join(' ');

  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`);
  out.push(`<rect width="100%" height="100%" fill="#f7f7f5"/>`);
  out.push(`<rect x="${tx(0)}" y="${ty(0)}" width="${(worldW * zoom).toFixed(1)}" height="${(worldH * zoom).toFixed(1)}" fill="#efeee9"/>`);

  // Header caption
  const rInfo = state.tanks[0]?.alive ? `R(${state.tanks[0].col},${state.tanks[0].row} ${Math.round(state.tanks[0].rotation)}°)` : 'R(KO)';
  const bInfo = state.tanks[1]?.alive ? `B(${state.tanks[1].col},${state.tanks[1].row} ${Math.round(state.tanks[1].rotation)}°)` : 'B(KO)';
  out.push(`<text x="${pad}" y="17" font-family="ui-monospace,Consolas,monospace" font-size="12" fill="#2c3035">Frame ${frame} · ${rInfo} vs ${bInfo} · Bullets ${state.bullets.length}</text>`);

  if (showGrid) {
    for (let c = 0; c < cols; c++) {
      out.push(`<text x="${tx((c + 0.5) * scale)}" y="${(pad + 14).toFixed(1)}" text-anchor="middle" font-family="monospace" font-size="10" fill="#8b8e93">${c}</text>`);
    }
    for (let r = 0; r < rows; r++) {
      out.push(`<text x="${(pad - 9).toFixed(1)}" y="${(pad + 24 + (r + 0.5) * scale * zoom).toFixed(1)}" text-anchor="middle" font-family="monospace" font-size="10" fill="#8b8e93">${r}</text>`);
    }
  }

  // Optional motion trails
  if (trails) {
    for (const [seat, color] of [[0, 'rgba(200,35,46,0.45)'], [1, 'rgba(23,25,28,0.38)']]) {
      const seq = trails[seat];
      if (seq && seq.length > 1) {
        out.push(`<polyline fill="none" stroke="${color}" stroke-width="2.2" stroke-dasharray="4 3" points="${pts(seq)}"/>`);
      }
    }
  }

  // Walls
  const wallStroke = Math.max(3, 5 * (scale / 50) * zoom);
  for (const w of state.walls) {
    out.push(`<line x1="${tx(w.x1)}" y1="${ty(w.y1)}" x2="${tx(w.x2)}" y2="${ty(w.y2)}" stroke="#424a54" stroke-width="${wallStroke.toFixed(1)}" stroke-linecap="square"/>`);
  }

  // Bullets
  const bulletR = Math.max(2.6, 3.8 * (scale / 50) * zoom);
  for (const b of state.bullets) {
    if (b.vx != null && b.vy != null) {
      out.push(`<line x1="${tx(b.x)}" y1="${ty(b.y)}" x2="${tx(b.x + b.vx * 3)}" y2="${ty(b.y + b.vy * 3)}" stroke="#d97706" stroke-width="1.5" opacity="0.7"/>`);
    }
    out.push(`<circle cx="${tx(b.x)}" cy="${ty(b.y)}" r="${bulletR.toFixed(1)}" fill="#17191c"/>`);
  }

  // Tanks
  for (const t of state.tanks) {
    if (!t?.alive) continue;
    const geom = tankPolyPoints(t.x, t.y, t.rotation, t.size);
    const fill = t.seat === 0 ? '#c8232e' : '#1f2328';
    const turret = t.seat === 0 ? '#e03540' : '#3a3f46';
    out.push(`<polygon points="${pts(geom.hull)}" fill="${fill}" stroke="#111" stroke-width="1.8" stroke-linejoin="round"/>`);
    out.push(`<polygon points="${pts(geom.barrel)}" fill="${turret}" stroke="#111" stroke-width="1.5" stroke-linejoin="round"/>`);
    out.push(`<circle cx="${tx(t.x)}" cy="${ty(t.y)}" r="${(t.size * 22 * zoom).toFixed(1)}" fill="${turret}" stroke="#111" stroke-width="1.5"/>`);
  }

  // Optional AI intent ghosts (green outer contour)
  if (ghosts) {
    for (const g of ghosts) {
      if (!g) continue;
      const geom = tankPolyPoints(g.x, g.y, g.rotation, g.size);
      out.push(`<polygon points="${pts(geom.outline)}" fill="none" stroke="#1f8a58" stroke-width="2.2" stroke-linejoin="round"/>`);
    }
  }

  out.push('</svg>');
  return out.join('\n');
}

// --- Zero-dependency PNG rasterizer (RGB24 + zlib) so multimodal LLMs can inspect PNG directly ---

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function encodePngRgba(width, height, rgb) {
  const raw = Buffer.allocUnsafe(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * 3);
    raw[rowOff] = 0; // filter None
    rgb.copy(raw, rowOff + 1, y * width * 3, (y + 1) * width * 3);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

class PixelCanvas {
  constructor(width, height, bg = [247, 247, 245]) {
    this.width = width;
    this.height = height;
    this.buf = Buffer.allocUnsafe(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      this.buf[i * 3] = bg[0];
      this.buf[i * 3 + 1] = bg[1];
      this.buf[i * 3 + 2] = bg[2];
    }
  }
  blend(x, y, r, g, b, a = 1) {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= this.width || iy < 0 || iy >= this.height) return;
    const off = (iy * this.width + ix) * 3;
    if (a >= 0.999) {
      this.buf[off] = r; this.buf[off + 1] = g; this.buf[off + 2] = b;
    } else {
      const ia = 1 - a;
      this.buf[off] = Math.round(this.buf[off] * ia + r * a);
      this.buf[off + 1] = Math.round(this.buf[off + 1] * ia + g * a);
      this.buf[off + 2] = Math.round(this.buf[off + 2] * ia + b * a);
    }
  }
  fillRect(x, y, w, h, col, a = 1) {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width - 1, Math.ceil(x + w));
    const y1 = Math.min(this.height - 1, Math.ceil(y + h));
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) this.blend(px, py, col[0], col[1], col[2], a);
    }
  }
  fillCircle(cx, cy, radius, col, a = 1) {
    const r2 = radius * radius;
    const x0 = Math.max(0, Math.floor(cx - radius - 1));
    const x1 = Math.min(this.width - 1, Math.ceil(cx + radius + 1));
    const y0 = Math.max(0, Math.floor(cy - radius - 1));
    const y1 = Math.min(this.height - 1, Math.ceil(cy + radius + 1));
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const d2 = (px - cx) ** 2 + (py - cy) ** 2;
        if (d2 <= r2) this.blend(px, py, col[0], col[1], col[2], a);
      }
    }
  }
  drawLine(x1, y1, x2, y2, thickness, col, a = 1) {
    const dist = Math.hypot(x2 - x1, y2 - y1);
    const steps = Math.max(1, Math.ceil(dist * 1.5));
    const rad = Math.max(0.6, thickness * 0.5);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      this.fillCircle(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, rad, col, a);
    }
  }
  fillPoly(points, col, a = 1) {
    let minY = Infinity, maxY = -Infinity;
    for (const [, py] of points) { if (py < minY) minY = py; if (py > maxY) maxY = py; }
    const y0 = Math.max(0, Math.floor(minY));
    const y1 = Math.min(this.height - 1, Math.ceil(maxY));
    for (let py = y0; py <= y1; py++) {
      const xs = [];
      for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        const [xi, yi] = points[i];
        const [xj, yj] = points[j];
        if ((yi > py) !== (yj > py)) xs.push(xj + ((py - yj) / (yi - yj)) * (xi - xj));
      }
      xs.sort((u, v) => u - v);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const a0 = Math.max(0, Math.floor(xs[k]));
        const a1 = Math.min(this.width - 1, Math.ceil(xs[k + 1]));
        for (let px = a0; px <= a1; px++) this.blend(px, py, col[0], col[1], col[2], a);
      }
    }
  }
  strokePoly(points, thickness, col, a = 1) {
    for (let i = 0; i < points.length; i++) {
      const [x1, y1] = points[i];
      const [x2, y2] = points[(i + 1) % points.length];
      this.drawLine(x1, y1, x2, y2, thickness, col, a);
    }
  }
  toPngBuffer() {
    return encodePngRgba(this.width, this.height, this.buf);
  }
}

// Tiny 3x5 bitmap digits for crisp frame numbers & grid indices directly in PNGs
const DIGITS_3X5 = {
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '001', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
  'F': ['111', '100', '110', '100', '100'],
  'R': ['110', '101', '110', '101', '101'],
  'B': ['110', '101', '110', '101', '110'],
  '-': ['000', '000', '111', '000', '000'],
  ':': ['000', '010', '000', '010', '000'],
  ' ': ['000', '000', '000', '000', '000'],
};

function drawBitmapText(canvas, text, x, y, scale, col) {
  let cx = Math.round(x);
  for (const ch of String(text).toUpperCase()) {
    const g = DIGITS_3X5[ch];
    if (g) {
      for (let r = 0; r < 5; r++) {
        for (let c = 0; c < 3; c++) {
          if (g[r][c] === '1') canvas.fillRect(cx + c * scale, y + r * scale, scale - 1, scale - 1, col);
        }
      }
    }
    cx += 4 * scale;
  }
}

function paintPanelToCanvas(canvas, state, ox, oy, panelW, panelH, { frame = 0, trails = null, ghosts = null, showGrid = true } = {}) {
  const padL = 22, padT = 24, padR = 12, padB = 12;
  const { worldW, worldH, cols, rows, scale } = state.maze;
  const zoom = Math.min((panelW - padL - padR) / Math.max(1, worldW), (panelH - padT - padB) / Math.max(1, worldH));
  const mx = ox + padL + ((panelW - padL - padR) - worldW * zoom) * 0.5;
  const my = oy + padT + ((panelH - padT - padB) - worldH * zoom) * 0.5;
  const px = (x) => mx + x * zoom;
  const py = (y) => my + y * zoom;

  canvas.fillRect(mx, my, worldW * zoom, worldH * zoom, [239, 238, 233]);
  drawBitmapText(canvas, `F${frame}`, ox + 10, oy + 7, 2, [44, 48, 53]);

  if (showGrid) {
    for (let c = 0; c < cols; c++) drawBitmapText(canvas, String(c), px((c + 0.4) * scale), my - 11, 1, [120, 124, 130]);
    for (let r = 0; r < rows; r++) drawBitmapText(canvas, String(r), mx - 13, py((r + 0.42) * scale), 1, [120, 124, 130]);
  }

  if (trails) {
    for (const [seat, col] of [[0, [200, 35, 46]], [1, [23, 25, 28]]]) {
      const seq = trails[seat];
      if (seq && seq.length > 1) {
        for (let i = 1; i < seq.length; i++) {
          canvas.drawLine(px(seq[i - 1][0]), py(seq[i - 1][1]), px(seq[i][0]), py(seq[i][1]), 2.0, col, 0.45);
        }
      }
    }
  }

  const wallW = Math.max(2.6, 5 * (scale / 50) * zoom);
  for (const w of state.walls) {
    canvas.drawLine(px(w.x1), py(w.y1), px(w.x2), py(w.y2), wallW, [66, 74, 84]);
  }

  const bR = Math.max(2.4, 3.8 * (scale / 50) * zoom);
  for (const b of state.bullets) {
    if (b.vx != null && b.vy != null) {
      canvas.drawLine(px(b.x), py(b.y), px(b.x + b.vx * 3), py(b.y + b.vy * 3), 1.5, [217, 119, 6], 0.75);
    }
    canvas.fillCircle(px(b.x), py(b.y), bR, [23, 25, 28]);
  }

  for (const t of state.tanks) {
    if (!t?.alive) continue;
    const geom = tankPolyPoints(t.x, t.y, t.rotation, t.size);
    const hullPts = geom.hull.map(([x, y]) => [px(x), py(y)]);
    const barrelPts = geom.barrel.map(([x, y]) => [px(x), py(y)]);
    const fill = t.seat === 0 ? [200, 35, 46] : [31, 35, 40];
    const turret = t.seat === 0 ? [224, 53, 64] : [58, 63, 70];
    canvas.fillPoly(hullPts, fill);
    canvas.strokePoly(hullPts, 1.5, [17, 17, 17]);
    canvas.fillPoly(barrelPts, turret);
    canvas.strokePoly(barrelPts, 1.3, [17, 17, 17]);
    canvas.fillCircle(px(t.x), py(t.y), Math.max(3, t.size * 22 * zoom), turret);
  }

  if (ghosts) {
    for (const g of ghosts) {
      if (!g) continue;
      const geom = tankPolyPoints(g.x, g.y, g.rotation, g.size);
      const pts = geom.outline.map(([x, y]) => [px(x), py(y)]);
      canvas.strokePoly(pts, 2.2, [31, 138, 88]);
    }
  }
}

/** Render one or more frames as a crisp PNG Buffer (auto-tiling contact sheet when multiple frames are passed). */
export function renderFramesPng(panels, { panelWidth = 520, panelHeight = 420, showGrid = true } = {}) {
  const n = panels.length;
  const cols = n === 1 ? 1 : n <= 4 ? 2 : Math.min(4, Math.ceil(Math.sqrt(n)));
  const rows = Math.ceil(n / cols);
  const w = n === 1 ? Math.max(panelWidth, 640) : cols * panelWidth;
  const h = n === 1 ? Math.max(panelHeight, 500) : rows * panelHeight;
  const canvas = new PixelCanvas(w, h, [247, 247, 245]);
  for (let i = 0; i < n; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    const pw = n === 1 ? w : panelWidth;
    const ph = n === 1 ? h : panelHeight;
    paintPanelToCanvas(canvas, panels[i].state, c * pw, r * ph, pw, ph, {
      frame: panels[i].frame,
      trails: panels[i].trails,
      ghosts: panels[i].ghosts,
      showGrid,
    });
  }
  return canvas.toPngBuffer();
}

// ------------------------------------------------------------------ Deterministic Local Search

const CANDIDATE_MOVES = [
  { name: 'none', mask: 0 },
  { name: 'up', mask: 1 },
  { name: 'down', mask: 2 },
  { name: 'left', mask: 4 },
  { name: 'right', mask: 8 },
  { name: 'up+left', mask: 5 },
  { name: 'up+right', mask: 9 },
  { name: 'down+left', mask: 6 },
  { name: 'down+right', mask: 10 },
];

/**
 * Fast deterministic WASM branch search from frame `fromFrame` over `horizon` frames.
 * Probes 1-phase & 2-phase maneuver plans (plus optional fire bursts) using `adapter.capture/restore`
 * without mutating the project's saved inputs.
 */
export async function searchManeuvers(project, adapter, {
  seat = 0,
  fromFrame = 0,
  horizon = 35,
  goal = 'win',
  includeFire = true,
  topK = 5,
} = {}) {
  await project.seekAsync(fromFrame);
  const baseSnap = adapter.capture();
  const baseInputs = project.maps[project.activeMapIndex].inputs;
  const controllers = project.controllersAt(fromFrame);
  const isAi = controllers[seat] !== 'manual';

  // Generate compact high-signal candidate maneuver plans:
  // - All 9 constant moves (with/without fire at t=0, t=5, t=10)
  // - Key 2-segment split maneuvers (turn/dodge then push/shoot)
  const plans = [];
  for (const m of CANDIDATE_MOVES) {
    plans.push([{ dur: horizon, mask: m.mask }]);
    if (includeFire) {
      plans.push([{ dur: 1, mask: m.mask | 16 }, { dur: horizon - 1, mask: m.mask }]);
      if (horizon >= 12) {
        plans.push([{ dur: 6, mask: m.mask }, { dur: 1, mask: m.mask | 16 }, { dur: horizon - 7, mask: m.mask }]);
      }
    }
  }
  const half = Math.max(4, Math.floor(horizon / 2));
  const splitMoves = [1, 2, 4, 8, 5, 9, 6, 10];
  for (const m1 of splitMoves) {
    for (const m2 of splitMoves) {
      if (m1 === m2) continue;
      plans.push([{ dur: half, mask: m1 }, { dur: horizon - half, mask: m2 }]);
      if (includeFire) {
        plans.push([{ dur: half, mask: m1 }, { dur: 1, mask: m2 | 16 }, { dur: Math.max(0, horizon - half - 1), mask: m2 }]);
      }
    }
  }

  const results = [];
  try {
    for (const plan of plans) {
      adapter.restore(baseSnap);
      let selfDeadAt = null;
      let oppDeadAt = null;
      let minBulletDist = Infinity;
      let endState = null;
      let stepIdx = 0;
      const expanded = [];
      for (const seg of plan) {
        for (let k = 0; k < seg.dur && stepIdx < horizon; k++, stepIdx++) {
          const f = fromFrame + stepIdx;
          const orig = (baseInputs[f] ?? [0, 0]).slice(0, 2);
          orig[seat] = isAi ? (seg.mask | TAS_OVERRIDE_BIT) : seg.mask;
          expanded.push(seg.mask);
          adapter.step(orig, { controllers: project.controllersAt(f), silent: true, background: true });
          const st = analyzeRenderBuffer(adapter.readRender());
          endState = st;
          if (!st.tanks[seat]?.alive && selfDeadAt === null) selfDeadAt = f + 1;
          if (!st.tanks[1 - seat]?.alive && oppDeadAt === null) oppDeadAt = f + 1;
          for (const b of st.bullets) {
            const d = seat === 0 ? b.distRed : b.distBlack;
            if (d != null && d < minBulletDist) minBulletDist = d;
          }
          if (st.roundEnded) break;
        }
        if (endState?.roundEnded) break;
      }

      // Compute objective score tailored to the agent's goal
      const aliveEnd = selfDeadAt === null ? 1 : 0;
      const oppKilled = oppDeadAt !== null ? 1 : 0;
      const survivalFrames = selfDeadAt === null ? horizon : (selfDeadAt - fromFrame);
      const aimBonus = endState?.tactical
        ? (endState.tactical.directLineOfSight ? 25 : 0) - Math.abs(seat === 0 ? endState.tactical.redAimErrorDeg : endState.tactical.blackAimErrorDeg) * 0.15
        : 0;
      const clearanceBonus = Math.min(80, Number.isFinite(minBulletDist) ? minBulletDist : 80) * 0.4;

      let score = 0;
      if (goal === 'survive') {
        score = aliveEnd * 1000 + survivalFrames * 20 + clearanceBonus + oppKilled * 200;
      } else if (goal === 'kill') {
        score = oppKilled * 1500 + aliveEnd * 800 - (oppDeadAt ?? (fromFrame + horizon)) * 5 + aimBonus + clearanceBonus * 0.3;
      } else {
        // 'win': strongly prefer killing opponent while surviving!
        score = (oppKilled && aliveEnd ? 3000 : 0) + aliveEnd * 1000 + oppKilled * 600 + survivalFrames * 10 + aimBonus + clearanceBonus * 0.3;
      }

      // Compress plan into concise ops DSL string
      const dslParts = [];
      let curF = fromFrame;
      for (const seg of plan) {
        if (seg.dur <= 0) continue;
        const endF = Math.min(fromFrame + horizon - 1, curF + seg.dur - 1);
        const range = curF === endF ? `${curF}` : `${curF}-${endF}`;
        dslParts.push(`${range}:${formatActionMask(seg.mask, { ascii: true })}`);
        curF = endF + 1;
        if (curF >= fromFrame + horizon) break;
      }
      results.push({
        score: Math.round(score * 10) / 10,
        alive: aliveEnd === 1,
        selfDeadAt,
        oppDeadAt,
        survivalFrames,
        minBulletDist: Number.isFinite(minBulletDist) ? Math.round(minBulletDist * 10) / 10 : null,
        ops: dslParts.join(', '),
      });
    }
  } finally {
    adapter.restore(baseSnap);
    adapter.release(baseSnap);
  }

  results.sort((a, b) => b.score - a.score);
  // Deduplicate identical ops strings
  const seen = new Set();
  const top = [];
  for (const r of results) {
    if (seen.has(r.ops)) continue;
    seen.add(r.ops);
    top.push(r);
    if (top.length >= topK) break;
  }
  return top;
}

// ------------------------------------------------------------------ Helper exports

export {
  AI_CONTROLLERS,
  CONTROLLER_NAMES,
  MOVE_COMBOS,
  TAS_ACTION_MASK,
  TAS_OVERRIDE_BIT,
  TAS_RANKED_EDIT_BIT,
  evaluateMovementAndFire,
  mapSeed,
  r21ActionToMask,
  r21MaskToAction,
  scoreAction,
  winProbability,
};
