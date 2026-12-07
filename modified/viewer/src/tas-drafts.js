/** Save-before-edit archives plus a throttled live draft. The launcher stores
 * disk drafts outside the release assets, so upgrades and ports do not erase
 * user work. Browser storage is an explicitly reported fallback.
 */
const KEY = 'killfield-tas-drafts-v2';
const READ_TIMEOUT_MS = 4000;
const clone = value => JSON.parse(JSON.stringify(value));
const metadata = record => Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'project' && key !== 'actionCache'));

export class DraftRepository {
  constructor({ fetcher = globalThis.fetch?.bind(globalThis), storage, onStatus = () => {}, id } = {}) {
    this.fetcher = fetcher;
    try { this.storage = storage ?? globalThis.localStorage; }
    catch (error) { console.error('TAS browser draft storage unavailable', error); this.storage = null; }
    this.onStatus = onStatus;
    this.liveId = id ?? globalThis.crypto.randomUUID().replaceAll('-', '');
    this.lastStatus = { mode: 'idle', updatedAt: null, error: null };
    this.queue = Promise.resolve();
    this._serverUnavailable = false;
  }

  _status(value) { this.lastStatus = value; this.onStatus(value); }

  _localRecords() {
    if (!this.storage) return {};
    const raw = this.storage.getItem(KEY);
    if (raw === null) return {};
    const records = JSON.parse(raw);
    if (!records || typeof records !== 'object' || Array.isArray(records)) throw new Error('Invalid browser draft catalog');
    return records;
  }

  _writeLocalCatalog(catalog, keepId) {
    try {
      this.storage.setItem(KEY, JSON.stringify(catalog));
      return;
    } catch (firstError) {
      // Static hosts fall back to localStorage (~5 MB). Strip bulky action caches and
      // prune oldest archived drafts so quota pressure never bricks new saves/edits.
      let pruned = false;
      for (const entry of Object.values(catalog)) {
        if (entry && 'actionCache' in entry) {
          delete entry.actionCache;
          pruned = true;
        }
      }
      if (pruned) {
        try {
          this.storage.setItem(KEY, JSON.stringify(catalog));
          return;
        } catch {}
      }
      const evictable = Object.entries(catalog)
        .filter(([id, entry]) => id !== keepId && id !== this.liveId && entry?.archive)
        .sort((a, b) => (a[1]?.updatedAt ?? '').localeCompare(b[1]?.updatedAt ?? ''));
      for (const [oldId] of evictable) {
        delete catalog[oldId];
        try {
          this.storage.setItem(KEY, JSON.stringify(catalog));
          return;
        } catch {}
      }
      throw firstError;
    }
  }

  async _request(path, options) {
    if (!this.fetcher || this._serverUnavailable) throw new Error('Draft server unavailable');
    const fetchDraft = async requestOptions => {
      const response = await this.fetcher(path, { cache: 'no-store', ...requestOptions });
      const contentType = response.headers?.get?.('Content-Type') ?? null;
      const isHtmlOrText = contentType !== null && !contentType.includes('application/json');
      if ([405, 501].includes(response.status) || ((response.status === 404 || response.ok) && isHtmlOrText) ||
          (path === '/api/tas/drafts' && response.status === 404)) {
        this._serverUnavailable = true;
        throw new Error(`Draft server HTTP ${response.status}`);
      }
      if (!response.ok) throw new Error(`Draft server HTTP ${response.status}`);
      const value = await response.json();
      if (value.error) throw new Error(value.error);
      return value;
    };
    if (options?.method) return fetchDraft(options);

    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Draft server read timed out'));
        controller.abort();
      }, READ_TIMEOUT_MS);
    });
    try {
      return await Promise.race([fetchDraft({ ...options, signal: controller.signal }), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Capture immediately; waiting for an earlier disk write cannot race edits. */
  save(project, reason, { archive = true, label = 'TAS project', actionCache = null } = {}) {
    const captured = clone(project);
    const capturedCache = actionCache ? clone(actionCache) : null;
    const payload = {
      project: captured, reason, archive, label, id: this.liveId,
      ...(capturedCache ? { actionCache: capturedCache } : {}),
    };
    const work = async () => {
      try {
        const saved = await this._request('/api/tas/drafts', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        });
        this._status({ mode: 'disk', updatedAt: saved.updatedAt, error: null });
        return saved;
      } catch (serverError) {
        // Never tell the user an archive exists when neither store accepted it.
        console.warn('TAS disk draft unavailable; trying browser storage', serverError);
        try {
          if (!this.storage) throw new Error('Browser storage is unavailable');
          const id = archive ? globalThis.crypto.randomUUID().replaceAll('-', '') : this.liveId;
          const maps = captured.maps ?? [];
          const record = {
            id, label, reason, archive, updatedAt: new Date().toISOString(), project: captured,
            ...(capturedCache ? { actionCache: capturedCache } : {}),
            mapCount: maps.length || 1,
            frameCount: maps.length ? maps.reduce((n, map) => n + (map.inputs?.length ?? 0), 0) : captured.inputs?.length ?? 0,
          };
          const catalog = this._localRecords();
          catalog[id] = record;
          this._writeLocalCatalog(catalog, id);
          this._status({ mode: 'browser', updatedAt: record.updatedAt, error: serverError.message });
          return metadata(record);
        } catch (storageError) {
          const error = new Error(`草稿未保存，已停止危险操作 / Draft not saved: ${storageError.message}`, { cause: storageError });
          this._status({ mode: 'error', updatedAt: this.lastStatus.updatedAt, error: error.message });
          throw error;
        }
      }
    };
    // Keep later explicit saves possible after a reported failure.
    const pending = this.queue.then(work, error => {
      console.error('Earlier TAS draft write failed', error);
      return work();
    });
    this.queue = pending;
    return pending;
  }

  async list() {
    let local = [];
    try { local = Object.values(this._localRecords()).map(metadata); }
    catch (error) { console.error('Cannot read browser TAS drafts', error); }
    try {
      const response = await this._request('/api/tas/drafts');
      const merged = new Map(local.map(record => [record.id, record]));
      for (const record of response.drafts) {
        if (!merged.has(record.id) || record.updatedAt > merged.get(record.id).updatedAt) merged.set(record.id, record);
      }
      return [...merged.values()].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    } catch (error) {
      console.warn('Cannot list disk TAS drafts; using browser drafts', error);
      if (!local.length) this._status({ mode: 'browser', updatedAt: this.lastStatus.updatedAt, error: error.message });
      return local.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    }
  }

  async read(id) {
    try { return await this._request(`/api/tas/drafts/${encodeURIComponent(id)}`); }
    catch (error) {
      console.warn('Cannot read disk TAS draft; trying browser copy', error);
      const record = this._localRecords()[id];
      if (!record) throw new Error('草稿不存在或无法读取 / Draft not found', { cause: error });
      return clone(record);
    }
  }

  saveBeforeUnload(project, sender = globalThis.navigator?.sendBeacon?.bind(globalThis.navigator), { actionCache = null } = {}) {
    const captured = clone(project);
    const capturedCache = actionCache ? clone(actionCache) : null;
    const id = globalThis.crypto.randomUUID().replaceAll('-', '');
    const payload = {
      id, archive: true, label: 'TAS project', reason: '关闭页面前 / Before close', project: captured,
      ...(capturedCache ? { actionCache: capturedCache } : {}),
    };
    // A unique archive prevents a slower in-flight autosave overwriting it.
    try {
      if (this.storage) {
        const catalog = this._localRecords();
        catalog[id] = { ...payload, updatedAt: new Date().toISOString(), mapCount: captured.maps?.length || 1,
          frameCount: captured.maps?.reduce((n, map) => n + (map.inputs?.length ?? 0), 0) ?? captured.inputs?.length ?? 0 };
        this._writeLocalCatalog(catalog, id);
      }
    } catch (error) { console.error('TAS close-time browser draft failed', error); }
    if (this._serverUnavailable) return;
    try {
      if (sender && !sender('/api/tas/drafts', new Blob([JSON.stringify(payload)], { type: 'application/json' }))) {
        console.error('TAS close-time disk draft could not be queued');
      }
    } catch (error) { console.error('TAS close-time disk draft failed', error); }
  }
}
