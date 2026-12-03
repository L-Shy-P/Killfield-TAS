/** Local IndexedDB cache for TAS AI intent & action-scoring tracks.
 *  Keyed by (128-bit chained map key, seat, source) so any edit to inputs,
 *  seeds, controllers, or weights automatically invalidates stale scores.
 *  Zero bytes are added to saved TAS project JSON files.
 */
const DB_NAME = 'killfield-tas-intent-cache-v1';
const STORE_NAME = 'tracks';
const ACTION_STORE_NAME = 'actions';
const MAGIC = 0x4b464943; // 'KFIC'
const FORMAT_VERSION = 1;
const MAX_ENTRIES = 48;
const MAX_ACTION_ENTRIES = 64;
const DB_OPEN_TIMEOUT_MS = 750;
const TRANSACTION_TIMEOUT_MS = 2000;

const FLAG_LOGITS = 1;
const FLAG_EVAL = 2;
const FLAG_SEARCH_OVERRIDE = 4;

export function encodeIntentTrack(entries) {
  if (!Array.isArray(entries) || !entries.length) return null;
  let totalBytes = 10;
  let validCount = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e === undefined) {
      totalBytes += 1;
    } else if (e === null) {
      totalBytes += 1;
    } else {
      validCount++;
      totalBytes += 3; // tag + mask + flags
      if (e.logits?.length === 18) totalBytes += 72;
      if (e.eval && Number.isFinite(e.eval.win)) totalBytes += 20;
    }
  }
  if (!validCount) return null;
  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  view.setUint32(0, MAGIC, true);
  view.setUint16(4, FORMAT_VERSION, true);
  view.setUint32(6, entries.length, true);
  let off = 10;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e === undefined) {
      view.setUint8(off++, 0);
      continue;
    }
    if (e === null) {
      view.setUint8(off++, 1);
      continue;
    }
    view.setUint8(off++, 2);
    view.setUint8(off++, e.mask & 255);
    const hasLogits = e.logits?.length === 18;
    const hasEval = !!(e.eval && Number.isFinite(e.eval.win));
    const flags = (hasLogits ? FLAG_LOGITS : 0) | (hasEval ? FLAG_EVAL : 0) | (e.searchOverride ? FLAG_SEARCH_OVERRIDE : 0);
    view.setUint8(off++, flags);
    if (hasLogits) {
      for (let k = 0; k < 18; k++) {
        view.setFloat32(off, e.logits[k], true);
        off += 4;
      }
    }
    if (hasEval) {
      view.setFloat32(off, e.eval.win, true); off += 4;
      view.setFloat32(off, e.eval.loss, true); off += 4;
      view.setFloat32(off, e.eval.draw, true); off += 4;
      view.setFloat32(off, e.eval.timeout ?? 0, true); off += 4;
      view.setFloat32(off, e.eval.value ?? 0, true); off += 4;
    }
  }
  return buf;
}

export function decodeIntentTrack(buffer, source) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 10) return null;
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== MAGIC || view.getUint16(4, true) !== FORMAT_VERSION) return null;
  const length = view.getUint32(6, true);
  if (length > 200000) return null;
  const entries = new Array(length);
  let off = 10;
  for (let i = 0; i < length; i++) {
    if (off >= buffer.byteLength) return null;
    const tag = view.getUint8(off++);
    if (tag === 0) continue;
    if (tag === 1) { entries[i] = null; continue; }
    if (tag !== 2 || off + 2 > buffer.byteLength) return null;
    const mask = view.getUint8(off++);
    const flags = view.getUint8(off++);
    const entry = { source, mask };
    if (flags & FLAG_LOGITS) {
      if (off + 72 > buffer.byteLength) return null;
      const logits = new Float32Array(18);
      for (let k = 0; k < 18; k++) {
        logits[k] = view.getFloat32(off, true);
        off += 4;
      }
      entry.logits = logits;
    }
    if (flags & FLAG_EVAL) {
      if (off + 20 > buffer.byteLength) return null;
      entry.eval = {
        win: view.getFloat32(off, true),
        loss: view.getFloat32(off + 4, true),
        draw: view.getFloat32(off + 8, true),
        timeout: view.getFloat32(off + 12, true),
        value: view.getFloat32(off + 16, true),
      };
      off += 20;
    }
    if (flags & FLAG_SEARCH_OVERRIDE) entry.searchOverride = true;
    entries[i] = entry;
  }
  return entries;
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error('Intent cache transaction aborted'));
    tx.onerror = () => reject(tx.error || new Error('Intent cache transaction failed'));
  });
}

export class IntentCache {
  constructor({ indexedDB = globalThis.indexedDB } = {}) {
    this.indexedDB = indexedDB ?? null;
    this.dbPromise = null;
  }

  _db() {
    if (!this.indexedDB) return Promise.resolve(null);
    if (this.dbPromise) return this.dbPromise;
    const opening = new Promise(resolve => {
      let settled = false;
      const finish = db => {
        if (settled) {
          db?.close();
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(db);
      };
      const timer = setTimeout(() => finish(null), DB_OPEN_TIMEOUT_MS);
      try {
        const req = this.indexedDB.open(DB_NAME, 2);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(ACTION_STORE_NAME)) {
            db.createObjectStore(ACTION_STORE_NAME, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            if (this.dbPromise === opening) this.dbPromise = null;
          };
          db.onclose = () => {
            if (this.dbPromise === opening) this.dbPromise = null;
          };
          finish(db);
        };
        req.onblocked = req.onerror = () => finish(null);
      } catch {
        finish(null);
      }
    });
    this.dbPromise = opening;
    opening.then(db => {
      if (!db && this.dbPromise === opening) this.dbPromise = null;
    });
    return opening;
  }

  async _run(storeName, mode, operation) {
    const db = await this._db();
    if (!db || !db.objectStoreNames.contains(storeName)) return null;
    const tx = db.transaction(storeName, mode);
    const done = txDone(tx);
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => {
        resolve(null);
        try { tx.abort(); } catch {}
      }, TRANSACTION_TIMEOUT_MS);
    });
    try {
      const result = Promise.all([
        Promise.resolve().then(() => operation(tx.objectStore(storeName))),
        done,
      ]).then(([value]) => value);
      return await Promise.race([result, timeout]);
    } catch (error) {
      try { tx.abort(); } catch {}
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async _store(storeName, id, fields, limit) {
    return !!(await this._run(storeName, 'readwrite', async store => {
      store.put({ id, updatedAt: Date.now(), ...fields });
      const count = await reqPromise(store.count());
      // Most saves fit without cloning the payloads of other cached projects.
      if (count > limit) {
        const all = await reqPromise(store.getAll());
        all.sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0));
        for (const row of all.filter(row => row.id !== id).slice(0, count - limit)) {
          store.delete(row.id);
        }
      }
      return true;
    }));
  }

  key(mapKey, seat, source) {
    // v2 invalidates pre-fix observer seat-1 caches whose WASM logits came from slot 0.
    return `v2:${mapKey}:${seat}:${source}`;
  }

  async load(mapKey, seat, source) {
    if (!mapKey || !source) return null;
    try {
      const row = await this._run(STORE_NAME, 'readonly', store =>
        reqPromise(store.get(this.key(mapKey, seat, source))));
      if (!row?.data) return null;
      return decodeIntentTrack(row.data, source);
    } catch {
      return null;
    }
  }

  async save(mapKey, seat, source, entries) {
    if (!mapKey || !source) return false;
    const encoded = encodeIntentTrack(entries);
    if (!encoded) return false;
    try {
      return await this._store(STORE_NAME, this.key(mapKey, seat, source), { data: encoded }, MAX_ENTRIES);
    } catch {
      return false;
    }
  }

  /** 读取工程级别的浏览器本地帧动作缓存（即使未重启本地 Python 服务也能秒开）。 */
  async loadActionCache(projectId) {
    if (!projectId) return null;
    try {
      const row = await this._run(ACTION_STORE_NAME, 'readonly', store =>
        reqPromise(store.get(String(projectId))));
      return row?.actionCache ?? null;
    } catch {
      return null;
    }
  }

  /** 保存工程级别的帧动作缓存到浏览器 IndexedDB，并按 LRU 限制条数。 */
  async saveActionCache(projectId, actionCache) {
    if (!projectId || !actionCache?.maps?.length) return false;
    try {
      return await this._store(ACTION_STORE_NAME, String(projectId), { actionCache }, MAX_ACTION_ENTRIES);
    } catch {
      return false;
    }
  }
}
