const API = '/api/tas/projects';
const DATABASE = 'killfield-tas-projects-v1';
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,100}$/;
const DATABASE_OPEN_TIMEOUT_MS = 1500;
const BROWSER_READ_TIMEOUT_MS = 4000;
const SERVER_READ_TIMEOUT_MS = 6000;

class ProjectServerUnavailable extends Error {
  constructor(message, { definitive = false } = {}) {
    super(message);
    this.definitive = definitive;
  }
}

function withReadTimeout(result, timeoutMs, error, abort) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(error);
      try { abort(); } catch {}
    }, timeoutMs);
  });
  return Promise.race([result, timeout]).finally(() => clearTimeout(timer));
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error || new Error('Project storage transaction aborted'));
  });
}

function localFolder(now = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function countsFor(project) {
  if (project?.format !== 'killfield-tas' || ![1, 2, 3, 4, 5, 6, 7].includes(project.version)) {
    throw new Error('Not a TAS project');
  }
  const { maps = [], inputs = [] } = project;
  if (!Array.isArray(maps) || !Array.isArray(inputs) || maps.some(map => !map || (map.inputs !== undefined && !Array.isArray(map.inputs)))) {
    throw new Error('Invalid TAS timeline');
  }
  return {
    mapCount: maps.length || 1,
    frameCount: maps.length ? maps.reduce((count, map) => count + (map.inputs?.length || 0), 0) : inputs.length,
  };
}

/** Named projects are stored separately from the session's recovery drafts. */
export class ProjectLibrary {
  constructor({ onStatus = () => {}, fetcher = globalThis.fetch?.bind(globalThis), indexedDB = globalThis.indexedDB } = {}) {
    this.onStatus = onStatus;
    this.fetcher = fetcher;
    this.indexedDB = indexedDB;
    this.browserLocation = `IndexedDB · ${globalThis.location?.origin ?? 'local browser'} · ${DATABASE}`;
    this.lastStatus = { mode: 'idle', location: '', path: '', updatedAt: null, error: '' };
    this.locations = new Map();
    this.revisions = new Map();
    this.pending = Promise.resolve();
    this._serverUnavailable = false;
  }

  _status(mode, record = {}, error = '') {
    this.lastStatus = {
      mode,
      location: record.mode === 'browser' || mode === 'browser' ? this.browserLocation : (this.diskLocation || ''),
      path: record.path || '',
      updatedAt: record.updatedAt || null,
      error,
    };
    this.onStatus(this.lastStatus);
  }

  _track(record) {
    this.locations.set(record.id, record.mode);
    this.revisions.set(record.id, record.revision);
    if (record.mode === 'disk') {
      // The server reports the project root; a date folder must not replace it.
      this.diskLocation = record.location || this.diskLocation || record.path.replace(/[/\\][^/\\]+$/, '');
    }
    this._status(record.mode, record);
    return record;
  }

  async _request(path = API, options) {
    if (options?.method) return this._fetchProject(path, options);
    const delays = [0, 120, 280];
    let lastError;
    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (delays[attempt]) await new Promise(resolve => setTimeout(resolve, delays[attempt]));
      const controller = new AbortController();
      try {
        return await withReadTimeout(
          this._fetchProject(path, { ...options, signal: controller.signal }),
          SERVER_READ_TIMEOUT_MS,
          new ProjectServerUnavailable('Project server read timed out'),
          () => controller.abort(),
        );
      } catch (error) {
        lastError = error;
        const transient = (error instanceof ProjectServerUnavailable && !error.definitive)
          || (typeof error?.status === 'number' && error.status >= 500 && error.status < 600);
        if (!transient || attempt === delays.length - 1) throw error;
      }
    }
    throw lastError;
  }

  async _fetchProject(path, options) {
    if (!this.fetcher || this._serverUnavailable) {
      throw new ProjectServerUnavailable('Project server unavailable', { definitive: true });
    }
    let response;
    try { response = await this.fetcher(path, { cache: 'no-store', ...options }); }
    catch (error) { throw new ProjectServerUnavailable(error.message); }
    if ([405, 501].includes(response.status) || (path === API && !options?.method && response.status === 404)) {
      this._serverUnavailable = true;
      throw new ProjectServerUnavailable('Project server unavailable', { definitive: true });
    }
    const isJson = (response.headers?.get?.('Content-Type') || '').includes('application/json');
    if (!isJson && (response.ok || response.status === 404)) {
      this._serverUnavailable = true;
      throw new ProjectServerUnavailable('Project server unavailable', { definitive: true });
    }
    const data = isJson ? await response.json() : {};
    if (!response.ok) {
      const error = new Error(data.error || `Project server HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async _listDisk() {
    const listing = await this._request();
    if (listing.mode !== 'disk' || typeof listing.location !== 'string' || !Array.isArray(listing.projects)) {
      throw new ProjectServerUnavailable('Project server unavailable');
    }
    this.diskLocation = listing.location;
    return listing.projects;
  }

  async _database() {
    if (!this.indexedDB) throw new Error('IndexedDB is unavailable');
    if (this.database) return this.database;
    const opening = new Promise((resolve, reject) => {
      let settled = false;
      const fail = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error('Opening project storage timed out')), DATABASE_OPEN_TIMEOUT_MS);
      try {
        const request = this.indexedDB.open(DATABASE, 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('metadata', { keyPath: 'id' });
          request.result.createObjectStore('projects');
        };
        request.onblocked = () => fail(new Error('Another tab is blocking project storage'));
        request.onerror = () => fail(request.error || new Error('Could not open project storage'));
        request.onsuccess = () => {
          const db = request.result;
          if (settled) {
            db.close();
            return;
          }
          settled = true;
          clearTimeout(timer);
          db.onversionchange = () => {
            db.close();
            if (this.database === opening) this.database = null;
          };
          db.onclose = () => {
            if (this.database === opening) this.database = null;
          };
          resolve(db);
        };
      } catch (error) {
        fail(error);
      }
    });
    this.database = opening;
    opening.catch(() => {
      if (this.database === opening) this.database = null;
    });
    return opening;
  }

  async _readBrowser(stores, read) {
    const db = await this._database();
    const transaction = db.transaction(stores);
    return withReadTimeout(
      read(transaction), BROWSER_READ_TIMEOUT_MS,
      new Error('Reading project storage timed out'), () => transaction.abort(),
    );
  }

  async list() {
    try {
      const [disk, browser] = await Promise.allSettled([
        this._listDisk(),
        this._readBrowser('metadata', transaction => requestResult(transaction.objectStore('metadata').getAll())),
      ]);
      const hasDisk = disk.status === 'fulfilled';
      if (!hasDisk && (!(disk.reason instanceof ProjectServerUnavailable) || browser.status === 'rejected')) {
        throw disk.reason instanceof ProjectServerUnavailable ? browser.reason : disk.reason;
      }
      const records = new Map();
      for (const rows of [browser, disk]) {
        for (const row of rows.value || []) {
          records.set(row.id, row);
          this.locations.set(row.id, row.mode);
        }
      }
      const projects = [...records.values()].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
      const mode = hasDisk ? 'disk' : 'browser';
      return { projects, mode, location: hasDisk ? this.diskLocation : this.browserLocation };
    } catch (error) {
      this._status('error', {}, error.message);
      throw error;
    }
  }

  async _openBrowser(id) {
    const [record, raw] = await this._readBrowser(['metadata', 'projects'], transaction => Promise.all([
      requestResult(transaction.objectStore('metadata').get(id)),
      requestResult(transaction.objectStore('projects').get(id)),
    ]));
    if (!record || !raw) throw new Error('Project not found');
    if (raw.__kfProjectWrap === 1 && raw.project) {
      return { ...record, project: raw.project, ...(raw.actionCache ? { actionCache: raw.actionCache } : {}) };
    }
    return { ...record, project: raw };
  }

  async open(id) {
    try {
      if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('Invalid project ID');
      await this.pending.catch(() => {});
      const mode = this.locations.get(id);
      if (mode !== 'browser') {
        try {
          const record = await this._request(`${API}/${encodeURIComponent(id)}`);
          if (record.mode !== 'disk' || record.id !== id || !record.project || typeof record.path !== 'string') {
            throw new ProjectServerUnavailable('Project server unavailable');
          }
          return this._track(record);
        }
        catch (error) {
          if (mode === 'disk' || (!(error instanceof ProjectServerUnavailable) && error.status !== 404)) throw error;
        }
      }
      return this._track(await this._openBrowser(id));
    } catch (error) {
      this._status('error', {}, error.message);
      throw error;
    }
  }

  async _saveBrowser({id, title, project, revision, actionCache}, counts) {
    const db = await this._database();
    const transaction = db.transaction(['metadata', 'projects'], 'readwrite');
    const done = transactionDone(transaction);
    const metadata = transaction.objectStore('metadata');
    try {
      const current = await requestResult(metadata.get(id));
      if ((current?.revision ?? null) !== revision) throw new Error('Project changed since it was opened');
      const record = {
        id, title, ...counts, mode: 'browser', updatedAt: new Date().toISOString(),
        revision: globalThis.crypto.randomUUID(), path: this.browserLocation, folder: localFolder(),
      };
      metadata.put(record);
      const stored = actionCache ? { __kfProjectWrap: 1, project, actionCache } : project;
      transaction.objectStore('projects').put(stored, id);
      await done;
      return record;
    } catch (error) {
      try { transaction.abort(); } catch {} // The failed request may have already aborted the transaction.
      await done.catch(() => {});
      throw error;
    }
  }

  async save({ id, title, project, actionCache = null }) {
    try {
      const counts = countsFor(project);
      const captured = structuredClone(project);
      const capturedCache = actionCache ? structuredClone(actionCache) : null;
      const name = typeof title === 'string' ? title.trim() : '';
      if (!name || [...name].length > 120) throw new Error('Expected a project name of 1–120 characters');
      if (id === undefined) id = globalThis.crypto.randomUUID();
      if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('Invalid project ID');
      const work = async () => {
        const payload = {
          id, title: name, project: captured, revision: this.revisions.get(id) ?? null,
          ...(capturedCache ? { actionCache: capturedCache } : {}),
        };
        let mode = this.locations.get(id) || (this.diskLocation ? 'disk' : null);
        if (!mode) {
          try {
            await this._listDisk();
            mode = 'disk';
          } catch (error) {
            if (!(error instanceof ProjectServerUnavailable)) throw error;
            mode = 'browser';
          }
        }
        this.locations.set(id, mode);
        if (mode === 'disk') {
          return this._track(await this._request(API, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
          }));
        }
        return this._track(await this._saveBrowser(payload, counts));
      };
      this.pending = this.pending.catch(() => {}).then(work);
      return await this.pending;
    } catch (error) {
      this._status('error', { ...this.lastStatus, mode: this.locations.get(id) }, error.message);
      throw error;
    }
  }

  async delete(id) {
    try {
      if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new Error('Invalid project ID');
      await this.pending.catch(() => {});
      const mode = this.locations.get(id) || (this.diskLocation ? 'disk' : null);
      let diskDeleted = false;
      if (mode !== 'browser') {
        try {
          await this._request(`${API}/${encodeURIComponent(id)}`, { method: 'DELETE' });
          diskDeleted = true;
        } catch (error) {
          if (mode === 'disk') {
            if (error.status !== 404) throw error;
            diskDeleted = true;
          } else if (!(error instanceof ProjectServerUnavailable) && error.status !== 404) {
            throw error;
          }
        }
      }
      if (!diskDeleted) {
        const db = await this._database();
        const transaction = db.transaction(['metadata', 'projects'], 'readwrite');
        const done = transactionDone(transaction);
        transaction.objectStore('metadata').delete(id);
        transaction.objectStore('projects').delete(id);
        await done;
      }
      this.locations.delete(id);
      this.revisions.delete(id);
      this._status('idle', { mode: diskDeleted ? 'disk' : 'browser' });
      return { id, deleted: true };
    } catch (error) {
      this._status('error', {}, error.message);
      throw error;
    }
  }

  async reveal(id = null) {
    return this._request(`${API}/reveal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(id ? { id } : {}),
    });
  }

  saveBeforeUnload({ id, title, project, actionCache = null }, sender = globalThis.navigator?.sendBeacon?.bind(globalThis.navigator)) {
    if (!id || !this.revisions.has(id)) return false;
    if (this.locations.get(id) === 'browser') {
      this.save({ id, title, project, actionCache }).catch(() => {});
      return false;
    }
    try {
      const body = { id, title, project, revision: this.revisions.get(id), ...(actionCache ? { actionCache } : {}) };
      const blob = new Blob([JSON.stringify(body)], { type: 'application/json' });
      return !!sender?.(API, blob);
    } catch {
      return false;
    }
  }
}
