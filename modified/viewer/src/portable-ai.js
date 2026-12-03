// 便携式 AI 模型库：支持导入
//   1) 单文件 KillfieldBot 独立 HTML（内嵌 *-kfbot.wasm + *-kfnet.bin，如 T0.8r2 / T0.5 / R2.1 等）
//   2) Hybrid 家族权重（manifest.json + 权重 .bin）
// 导入后保存到 IndexedDB，刷新页面后仍可在观看、对战、TAS 与 AI 评分中使用。
const DB_NAME = "killfield-ai-models";
const STORE = "models";
const METADATA_STORE = "metadata";
const DB_VERSION = 2;
const SCAN_CHUNK = 4 * 1024 * 1024;
const SCAN_OVERLAP = 256;
const B64_CHUNK = 3 * 1024 * 1024; // Exact multiple of 4 base64 characters.
const MAX_BROWSER_IDB_BYTES = 96 * 1024 * 1024; // Avoid Chromium renderer/IPC OOM on 200MB+ weights.
const MODELS_API = "/api/models";

async function listDiskModels() {
  if (typeof fetch !== "function" || (typeof location !== "undefined" && location.protocol === "file:")) return [];
  try {
    const res = await fetch(MODELS_API, { cache: "no-store", signal: AbortSignal.timeout?.(4000) });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.models) ? data.models : [];
  } catch {
    return [];
  }
}

async function deleteDiskModel(id) {
  if (typeof fetch !== "function" || (typeof location !== "undefined" && location.protocol === "file:")) return false;
  try {
    const res = await fetch(`${MODELS_API}/${encodeURIComponent(id)}`, { method: "DELETE" });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}

function uploadDiskModelFile(file, displayName = "", { onProgress } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof XMLHttpRequest === "undefined" || (typeof location !== "undefined" && location.protocol === "file:")) {
      resolve({ unsupported: true });
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${MODELS_API}/import`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name || "model.html"));
    if (displayName) xhr.setRequestHeader("X-Display-Name", encodeURIComponent(displayName));
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress?.({ stage: "upload", ratio: ev.loaded / ev.total });
      }
    };
    xhr.upload.onload = () => {
      onProgress?.({ stage: "server_extract", ratio: 1 });
    };
    xhr.onload = () => {
      let parsed = null;
      try { parsed = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status === 200 && Array.isArray(parsed?.models)) {
        resolve({ models: parsed.models });
        return;
      }
      if (xhr.status === 404 || xhr.status === 405 || xhr.status === 501) {
        resolve({ unsupported: true });
        return;
      }
      reject(new Error(parsed?.error || `本地导入失败 (HTTP ${xhr.status})`));
    };
    xhr.onerror = () => resolve({ unsupported: true });
    xhr.send(file);
  });
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("当前浏览器不支持 IndexedDB，模型库不可用"));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
      if (!db.objectStoreNames.contains(METADATA_STORE)) db.createObjectStore(METADATA_STORE, { keyPath: "id" });
    };
    let blocked = false;
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) {
        db.close();
        return;
      }
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error("模型库打开失败"));
    request.onblocked = () => {
      blocked = true;
      reject(new Error("请关闭仍在使用旧模型库的页面后刷新"));
    };
  });
}

function withModelStores(mode, action) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE, METADATA_STORE], mode);
    const models = transaction.objectStore(STORE);
    const metadata = transaction.objectStore(METADATA_STORE);
    let result;
    transaction.oncomplete = () => { db.close(); resolve(result); };
    transaction.onabort = transaction.onerror = () => { db.close(); reject(transaction.error); };
    try { result = action(models, metadata); }
    catch (error) { transaction.abort(); reject(error); }
  }));
}

function modelMetadata(entry) {
  const { weights, wasmBytes, manifest, ...meta } = entry;
  return {
    ...meta,
    storage: "browser",
    parameterCount: entry.parameterCount ?? (entry.kind === "hybrid" ? manifest?.floats : undefined),
    parameterEstimate: entry.parameterEstimate ?? (weights && entry.kind === "observer" ? observerParameterEstimate(weights) : undefined),
  };
}

function observerParameterEstimate(value) {
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : value;
  if (!bytes || bytes.byteLength < 16 ||
      bytes[0] !== 75 || bytes[1] !== 70 || bytes[2] !== 82 || bytes[3] !== 50) return undefined;
  const head = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = head.getUint32(4, true);
  if (version < 1 || version > 4) return undefined;
  if (version < 3) return Math.floor((bytes.byteLength - 16) / 4);
  const dtype = head.getUint32(8, true);
  const width = dtype === 1 ? 1 : dtype === 2 || dtype === 3 ? 2 : 0;
  return width && bytes.byteLength > 40 ? Math.floor((bytes.byteLength - 40) / width) : undefined;
}

export async function readBrowserModel(id) {
  const request = await withModelStores("readonly", (models) => models.get(id));
  const entry = request.result;
  if (!entry) return null;
  const meta = modelMetadata(entry);
  await withModelStores("readwrite", (_, index) => index.put(meta)).catch(() => {});
  return { ...entry, ...meta };
}

export async function listImportedModels() {
  const [diskList, browserIndex] = await Promise.all([
    listDiskModels(),
    withModelStores("readonly", (models, index) => ({ keys: models.getAllKeys(), index: index.getAll() })).catch(() => null),
  ]);
  const records = new Map((browserIndex?.index.result ?? []).map(entry => [entry.id, entry]));
  const byId = new Map();
  for (const id of browserIndex?.keys.result ?? []) {
    if (typeof id !== "string") continue;
    // Pre-index entries are identifiable by their saved key. Open just the chosen model to index it.
    const kind = id.startsWith("imported-obs-") ? "observer" : "hybrid";
    byId.set(id, records.get(id) ?? { id, name: id, kind, storage: "browser", arch: "IndexedDB" });
  }
  for (const item of diskList) if (item?.id) byId.set(item.id, item);
  return [...byId.values()];
}

export async function saveImportedModel(entry) {
  if (entry?.storage === "disk") return entry;
  if ((entry?.bytes ?? 0) > MAX_BROWSER_IDB_BYTES) {
    const mb = Math.round((entry.bytes ?? 0) / (1024 * 1024));
    throw new Error(`该模型体积较大（${mb} MB），超过浏览器 IndexedDB 安全上限；请重启一次 launch.py 后再拖入导入，将直接流式写入本地磁盘。`);
  }
  const metadata = modelMetadata(entry);
  await withModelStores("readwrite", (models, index) => {
    models.put(entry);
    index.put(metadata);
  });
  return metadata;
}

export async function deleteImportedModel(id, storage = "") {
  if (storage === "disk") await deleteDiskModel(id);
  else await deleteDiskModel(id).catch(() => false);
  await withModelStores("readwrite", (models, index) => {
    models.delete(id);
    index.delete(id);
  }).catch(() => {});
}

async function sha256Hex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", view);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

function decodeBase64Chunk(cleanB64, out, writeOffset) {
  const bin = atob(cleanB64);
  const len = bin.length;
  for (let i = 0; i < len; i++) out[writeOffset + i] = bin.charCodeAt(i);
  return writeOffset + len;
}

async function decodeFileBase64Range(file, start, end, onProgress) {
  const totalSpan = Math.max(0, end - start);
  const maxBytes = Math.ceil((totalSpan / 4) * 3) + 4;
  const out = new Uint8Array(maxBytes);
  const decoder = new TextDecoder("latin1");
  let writeOffset = 0;
  let carry = "";
  let pos = start;
  while (pos < end) {
    const next = Math.min(end, pos + B64_CHUNK);
    const buf = await file.slice(pos, next).arrayBuffer();
    let chunk = decoder.decode(buf);
    if (/[\s]/.test(chunk)) chunk = chunk.replace(/\s+/g, "");
    const combined = carry + chunk;
    const usable = combined.length - (combined.length % 4);
    if (usable > 0) {
      writeOffset = decodeBase64Chunk(combined.slice(0, usable), out, writeOffset);
    }
    carry = combined.slice(usable);
    pos = next;
    onProgress?.(pos - start, totalSpan);
  }
  if (carry.length) {
    const padded = carry + "=".repeat((4 - (carry.length % 4)) % 4);
    writeOffset = decodeBase64Chunk(padded, out, writeOffset);
  }
  return out.subarray(0, writeOffset);
}

/** 扫描单文件 HTML 中的 KillfieldBot 内嵌 WASM 与权重位置（流式分块扫描，支持 300MB+ HTML 不爆内存）。 */
export async function scanHtmlBotBundles(file, { onProgress } = {}) {
  const size = file.size ?? 0;
  const latin1 = new TextDecoder("latin1");
  const utf8 = new TextDecoder("utf-8");

  // 1. Read head (first 160 KB) as UTF-8 to auto-detect display labels (<option value="r21">T0.8r2 网络</option>).
  const headSlice = await file.slice(0, Math.min(size, 160 * 1024)).arrayBuffer();
  const headText = utf8.decode(headSlice);
  const labels = new Map();
  for (const re of [
    /<option[^>]*\bvalue="([^"]+)"[^>]*>([^<]+)<\/option>/gi,
    /data-value="([^"]+)"[^>]*>([^<]+)<\/button>/gi,
  ]) {
    let m;
    while ((m = re.exec(headText))) {
      const key = m[1].trim();
      const val = m[2].trim();
      if (key && val && !labels.has(key)) labels.set(key, val);
    }
  }

  // 2. Stream-scan byte offsets for <script ... id="<prefix>-kfbot.wasm"> and id="<prefix>-kfnet.bin">
  //    plus globalThis.KF_PAGE_SEARCH / KF_PAGE_MATRIX flags.
  const assets = new Map(); // prefix -> { wasm?: {start,end}, weights?: {start,end} }
  let pageSearch = null;
  let pageMatrix = false;
  let active = null; // { prefix, kind, start }

  const openTagRe = /<script\b[^>]*\bid=["']([a-zA-Z0-9_-]+)-(kfbot\.wasm|kfnet\.bin)["'][^>]*>/gi;
  let pos = 0;
  while (pos < size) {
    const chunkStart = pos;
    const chunkEnd = Math.min(size, pos + SCAN_CHUNK);
    const readEnd = Math.min(size, chunkEnd + SCAN_OVERLAP);
    const buf = await file.slice(chunkStart, readEnd).arrayBuffer();
    const text = latin1.decode(buf);

    // Search for KF_PAGE_SEARCH / KF_PAGE_MATRIX only in chunks that could contain small script tags
    if (!active) {
      if (text.includes("KF_PAGE_SEARCH")) {
        const sm = /KF_PAGE_SEARCH\s*=\s*(true|false)/i.exec(text);
        if (sm) pageSearch = sm[1].toLowerCase() === "true";
      }
      if (text.includes("KF_PAGE_MATRIX")) {
        const mm = /KF_PAGE_MATRIX\s*=\s*(true|false)/i.exec(text);
        if (mm) pageMatrix = mm[1].toLowerCase() === "true";
      }
    }

    let cursor = 0;
    while (cursor < text.length) {
      if (active) {
        const closeIdx = text.indexOf("</script>", cursor);
        if (closeIdx < 0) break;
        const absClose = chunkStart + closeIdx;
        if (absClose >= active.start) {
          let entry = assets.get(active.prefix);
          if (!entry) assets.set(active.prefix, entry = {});
          entry[active.kind] = { start: active.start, end: absClose };
        }
        active = null;
        cursor = closeIdx + 9;
        continue;
      }
      openTagRe.lastIndex = cursor;
      const m = openTagRe.exec(text);
      if (!m) break;
      const matchStart = chunkStart + m.index;
      // Ignore matches wholly inside the overlap tail; they will be processed at the start of next chunk.
      if (matchStart >= chunkEnd) break;
      const afterTag = m.index + m[0].length;
      const commaIdx = text.indexOf(",", afterTag);
      const dataIdx = text.indexOf("base64,", afterTag);
      const payloadLocal = dataIdx >= 0 && dataIdx < afterTag + 96
        ? dataIdx + 7
        : (commaIdx >= 0 && commaIdx < afterTag + 96 ? commaIdx + 1 : afterTag);
      active = {
        prefix: m[1],
        kind: m[2] === "kfbot.wasm" ? "wasm" : "weights",
        start: chunkStart + payloadLocal,
      };
      cursor = payloadLocal;
    }
    pos = chunkEnd;
    onProgress?.({ stage: "scan", ratio: size ? pos / size : 1 });
  }

  const bundles = [];
  for (const [prefix, pair] of assets.entries()) {
    if (pair.wasm && pair.weights) {
      bundles.push({
        prefix,
        label: labels.get(prefix) || prefix.toUpperCase(),
        wasm: pair.wasm,
        weights: pair.weights,
        pageSearch: pageSearch !== false,
        pageMatrix,
      });
    }
  }
  return bundles;
}

/** 从单个 KillfieldBot 独立 HTML 文件提取全部兼容的观测式 AI（支持单模型或双模型合包）。 */
export async function readHtmlBotFile(file, displayName = "", { onProgress } = {}) {
  const bundles = await scanHtmlBotBundles(file, {
    onProgress: (p) => onProgress?.({ stage: "scan", ratio: (p.ratio ?? 0) * 0.25 }),
  });
  if (!bundles.length) {
    throw new Error("未在该 HTML 中检测到内嵌的 KillfieldBot 模型（缺少 *-kfbot.wasm 与 *-kfnet.bin）");
  }
  const results = [];
  const baseFileName = (file.name || "ImportedBot").replace(/\.html?$/i, "");
  for (let i = 0; i < bundles.length; i++) {
    const bundle = bundles[i];
    const baseProgress = 0.25 + (i / bundles.length) * 0.72;
    const spanProgress = 0.72 / bundles.length;
    onProgress?.({ stage: "decode", label: bundle.label, ratio: baseProgress });
    const wasmBytes = await decodeFileBase64Range(file, bundle.wasm.start, bundle.wasm.end);
    if (wasmBytes.byteLength < 8 || wasmBytes[0] !== 0x00 || wasmBytes[1] !== 0x61 || wasmBytes[2] !== 0x73 || wasmBytes[3] !== 0x6d) {
      throw new Error(`模型 ${bundle.label} 的 WASM 头无效`);
    }
    const weightsBytes = await decodeFileBase64Range(file, bundle.weights.start, bundle.weights.end, (done, total) => {
      const frac = total > 0 ? done / total : 1;
      onProgress?.({ stage: "decode", label: bundle.label, ratio: baseProgress + frac * spanProgress * 0.85 });
    });

    onProgress?.({ stage: "verify", label: bundle.label, ratio: baseProgress + spanProgress * 0.92 });
    const module = await WebAssembly.compile(wasmBytes);
    const exportNames = new Set(WebAssembly.Module.exports(module).map((e) => e.name));
    for (const req of ["kf_alloc", "kf_free", "kf_init", "kf_new_round", "kf_observe", "kf_decide", "kf_input", "kf_hw", "kf_vw"]) {
      if (!exportNames.has(req)) {
        throw new Error(`模型 ${bundle.label} 缺少必需导出 ${req}，暂不兼容`);
      }
    }
    const magic = weightsBytes.byteLength >= 8
      ? String.fromCharCode(weightsBytes[0], weightsBytes[1], weightsBytes[2], weightsBytes[3])
      : "";
    const kfrVersion = magic === "KFR2" ? weightsBytes[4] : 0;
    const hasSearch = exportNames.has("kf_search_config");
    const hasLogits = exportNames.has("kf_logits");
    const hasEval = exportNames.has("kf_evaluation") && exportNames.has("kf_configure");
    const hasMatrix = exportNames.has("kf_matrix_config");

    const [wasmHash, weightsHash] = await Promise.all([sha256Hex(wasmBytes), sha256Hex(weightsBytes)]);
    const combinedHash = await sha256Hex(new TextEncoder().encode(`${wasmHash}/${weightsHash}`));
    const id = `imported-obs-${combinedHash.slice(0, 12)}`;
    const detected = bundle.label || baseFileName;
    const name = (displayName
      ? (bundles.length > 1 ? `${displayName} · ${detected}` : displayName)
      : detected).slice(0, 60);

    // Reuse backing ArrayBuffer when tightly trimmed to avoid doubling 100MB+ peak RAM.
    const wasmBuf = wasmBytes.byteOffset === 0 && wasmBytes.byteLength === wasmBytes.buffer.byteLength
      ? wasmBytes.buffer
      : wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength);
    const weightsBuf = weightsBytes.byteOffset === 0 && weightsBytes.byteLength === weightsBytes.buffer.byteLength
      ? weightsBytes.buffer
      : weightsBytes.buffer.slice(weightsBytes.byteOffset, weightsBytes.byteOffset + weightsBytes.byteLength);
    const search = hasSearch
      ? { settle: bundle.pageSearch, safety: bundle.pageSearch, shadow: false, safetyHorizon: 12, settleMs: 6 }
      : null;

    results.push({
      id,
      name,
      kind: "observer",
      arch: kfrVersion ? `KFR2 v${kfrVersion}` : "Observer WASM",
      wasmBytes: wasmBuf,
      weights: weightsBuf,
      search,
      matrix: bundle.pageMatrix && hasMatrix,
      hasLogits,
      hasEval,
      bytes: wasmBuf.byteLength + weightsBuf.byteLength,
      source: file.name || "HTML",
      createdAt: Date.now(),
    });
  }
  onProgress?.({ stage: "done", ratio: 1 });
  return results;
}

/** 读取用户选中的模型文件：支持单文件 KillfieldBot HTML，或 Hybrid manifest (.json) + 权重 (.bin)。返回条目数组。 */
export async function readModelEntries(files, displayName = "", { onProgress } = {}) {
  const list = Array.from(files ?? []);
  if (!list.length) {
    throw new Error("请拖入或选择单文件 AI HTML，或 Hybrid 的 manifest（.json）+ 权重（.bin）");
  }
  const htmlFiles = list.filter((file) => /\.html?$/i.test(file.name));
  if (htmlFiles.length) {
    const all = [];
    for (const htmlFile of htmlFiles) {
      const entries = await readHtmlBotFile(htmlFile, displayName, { onProgress });
      all.push(...entries);
    }
    return all;
  }
  const manifestFile = list.find((file) => /\.json$/i.test(file.name));
  const weightFile = list.find((file) => /\.(bin|f32|dat)$/i.test(file.name));
  if (!manifestFile || !weightFile) {
    throw new Error("请提供单文件 AI（.html），或同时提供 Hybrid 的 manifest（.json）与权重文件（.bin）");
  }
  let manifest;
  try {
    manifest = JSON.parse(await manifestFile.text());
  } catch {
    throw new Error("manifest 不是有效的 JSON 文件");
  }
  if (manifest.schema !== 24 || manifest.observation !== 1028 || manifest.actions !== 18) {
    throw new Error("这不是 Hybrid 家族模型（需要 schema 24 / observation 1028 / actions 18）");
  }
  const weights = await weightFile.arrayBuffer();
  if (Number.isFinite(manifest.floats) && weights.byteLength !== manifest.floats * 4) {
    throw new Error(`权重长度不符：manifest 声明 ${manifest.floats} 个 float，文件为 ${weights.byteLength / 4} 个`);
  }
  const hash = await sha256Hex(weights);
  const id = `imported-${hash.slice(0, 12)}`;
  const name = (displayName || manifest.name || manifest.model || weightFile.name.replace(/\.[^.]+$/, "")).slice(0, 60);
  return [{
    id,
    name,
    kind: "hybrid",
    arch: "hybrid",
    manifest,
    weights,
    bytes: weights.byteLength,
    source: `${manifestFile.name} + ${weightFile.name}`,
    createdAt: Date.now(),
  }];
}

/** 智能导入入口：超大 .html / KFR2 .bin 优先流式直传本地磁盘服务（零浏览器 OOM），小模型兼容浏览器 IndexedDB；
 *  遇到原始 PyTorch .pt 训练检查点时立即给出清晰指引。 */
export async function importModelFiles(files, displayName = "", { onProgress } = {}) {
  const list = Array.from(files ?? []);
  if (!list.length) {
    throw new Error("请拖入或选择单文件 AI (.html)、KFR2 权重 (.bin) 或 Hybrid manifest (.json) + 权重 (.bin)");
  }
  const ptFile = list.find((file) => /\.(pt|pth|ckpt)$/i.test(file.name));
  if (ptFile) {
    throw new Error(
      `检测到 PyTorch 原始训练检查点「${ptFile.name}」。此类 .pt 文件含完整 FP32 与训练状态（约 900MB+），浏览器 WASM 无法直接推理；` +
      `请直接拖入作者发布的单文件 .html（如 KillfieldBot-T1.0-33.6B-bf16.html）或导出的 KFR2 权重 kfnet.bin。`,
    );
  }
  const htmlFiles = list.filter((file) => /\.html?$/i.test(file.name));
  const manifestFile = list.find((file) => /\.json$/i.test(file.name));
  const standaloneBin = !manifestFile && !htmlFiles.length
    ? list.find((file) => /\.bin$/i.test(file.name))
    : null;

  if (htmlFiles.length || standaloneBin) {
    const streamTargets = htmlFiles.length ? htmlFiles : [standaloneBin];
    const diskResults = [];
    let diskUnavailable = false;
    for (const file of streamTargets) {
      const res = await uploadDiskModelFile(file, displayName, { onProgress });
      if (res?.models) {
        diskResults.push(...res.models);
      } else if (res?.unsupported) {
        diskUnavailable = true;
        break;
      }
    }
    if (!diskUnavailable && diskResults.length) {
      return { entries: diskResults, persisted: true };
    }
    // Fallback to in-browser parsing only when server endpoint is unavailable (e.g. old launch.py not restarted).
    if (standaloneBin) {
      throw new Error("单独导入 KFR2 .bin 权重需要新版 launch.py 本地服务，请重启一次 launch.py 后再试。");
    }
    const oversized = htmlFiles.find((f) => (f.size ?? 0) > MAX_BROWSER_IDB_BYTES * 1.35);
    if (oversized) {
      const mb = Math.round((oversized.size ?? 0) / (1024 * 1024));
      throw new Error(
        `「${oversized.name}」体积较大（${mb} MB），若在浏览器内解码写入 IndexedDB 会触发内存溢出。` +
        `请先重启一次 launch.py 本地服务后再拖入，系统将直接流式解压到本地磁盘（不占浏览器内存）。`,
      );
    }
  }
  const entries = await readModelEntries(list, displayName, { onProgress });
  return { entries, persisted: false };
}

/** 兼容旧单条目接口：返回第一条解析结果。 */
export async function readModelFiles(files, displayName = "", options = {}) {
  const entries = await readModelEntries(files, displayName, options);
  return entries[0];
}
