import assert from 'node:assert/strict';
import test from 'node:test';
import { DraftRepository } from '../src/tas-drafts.js';

function memoryStorage() {
  const data = new Map();
  return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
}
const project = () => ({ format: 'killfield-tas', version: 2, maps: [{ inputs: [[1, 0]] }] });

test('draft capture happens before a queued write and cannot observe later input edits', async () => {
  const received = [];
  const repo = new DraftRepository({ id: 'session', fetcher: async (_url, options) => {
    const payload = JSON.parse(options.body);
    received.push(payload);
    return { ok: true, json: async () => ({ id: 'saved', updatedAt: 'now' }) };
  } });
  const value = project();
  const pending = repo.save(value, 'before overwrite');
  value.maps[0].inputs[0][0] = 31;
  await pending;
  assert.equal(received[0].project.maps[0].inputs[0][0], 1);
  assert.equal(received[0].archive, true);
  assert.equal(repo.lastStatus.mode, 'disk');
});

test('browser fallback persists across repository instances and preserves an archived branch', async () => {
  const storage = memoryStorage();
  const fetcher = async () => ({ ok: false, status: 404 });
  const repo = new DraftRepository({ id: 'current', storage, fetcher });
  const before = await repo.save(project(), 'before edit');
  const changed = project();
  changed.maps[0].inputs[0][0] = 16;
  await repo.save(changed, 'autosave', { archive: false });
  const reopened = new DraftRepository({ storage, fetcher });
  assert.equal((await reopened.list()).length, 2);
  assert.equal((await reopened.read(before.id)).project.maps[0].inputs[0][0], 1);
  assert.equal((await reopened.read('current')).project.maps[0].inputs[0][0], 16);
  assert.equal(repo.lastStatus.mode, 'browser');
});

test('disk and browser failures reject save-before-edit instead of claiming a safe archive', async () => {
  const repo = new DraftRepository({ storage: { getItem: () => null, setItem() { throw new Error('quota'); } },
    fetcher: async () => ({ ok: false, status: 500 }) });
  await assert.rejects(repo.save(project(), 'new project'), /Draft not saved/);
  assert.equal(repo.lastStatus.mode, 'error');
});

test('close-time archive captures the last frame synchronously without reusing the live autosave ID', async () => {
  const storage = memoryStorage();
  const repo = new DraftRepository({ id: 'current', storage, fetcher: async () => ({ ok: false, status: 404 }) });
  const sent = [];
  const value = project();
  repo.saveBeforeUnload(value, (url, blob) => { sent.push({ url, blob }); return true; });
  value.maps[0].inputs[0][0] = 31;
  const record = JSON.parse(await sent[0].blob.text());
  assert.equal(record.archive, true);
  assert.notEqual(record.id, 'current');
  assert.equal(record.project.maps[0].inputs[0][0], 1);
  assert.equal((await repo.read(record.id)).project.maps[0].inputs[0][0], 1);
});

test('static-host 404 memoizes server absence and quota eviction prunes actionCache & oldest archives', async () => {
  let fetches = 0;
  const fetcher = async () => {
    fetches++;
    return { ok: false, status: 404, headers: { get: () => 'text/html' } };
  };
  const data = new Map();
  const MAX_CHARS = 700;
  const boundedStorage = {
    getItem: key => data.get(key) ?? null,
    setItem(key, value) {
      if (value.length > MAX_CHARS) throw new Error('QuotaExceededError');
      data.set(key, value);
    },
  };
  const repo = new DraftRepository({ id: 'live', storage: boundedStorage, fetcher });
  await repo.save(project(), 'archive-1', { archive: true, actionCache: { big: 'x'.repeat(500) } });
  assert.equal(fetches, 1);
  // Second save must NOT re-fetch /api/tas/drafts once 404 HTML proved static hosting.
  await repo.save(project(), 'archive-2', { archive: true });
  await repo.save(project(), 'archive-3', { archive: true });
  await repo.save(project(), 'live-save', { archive: false });
  assert.equal(fetches, 1, 'static host 404 stops redundant draft server requests');
  const listed = await repo.list();
  assert.equal(fetches, 1, 'list also skips dead disk endpoint once server absence is confirmed');
  assert.ok(listed.some(r => r.id === 'live'), 'live draft is preserved across quota eviction');
});

test('12-12 DraftRepository tags projectId/controllers, deduplicates rolling undo drafts, and supports delete & clear', async () => {
  const storage = memoryStorage();
  const fetcher = async () => ({ ok: false, status: 404, headers: { get: () => 'text/html' } });
  const repo = new DraftRepository({ id: 'live', storage, fetcher });
  await repo.save(project(), 'undo', { archive: true, label: 'My Run', projectId: 'proj-1', controllers: ['manual', 't05'] });
  await repo.save(project(), 'undo', { archive: true, label: 'My Run', projectId: 'proj-1', controllers: ['manual', 't05'] });
  const afterUndo = await repo.list();
  assert.equal(afterUndo.length, 1, 'repeated undo backups reuse one rolling slot per project instead of flooding drafts');
  assert.equal(afterUndo[0].projectId, 'proj-1');
  assert.deepEqual(afterUndo[0].controllers, ['manual', 't05']);

  const extra = await repo.save(project(), 'import', { archive: true, label: 'Other Run', projectId: 'proj-2' });
  assert.equal((await repo.list()).length, 2);
  await repo.delete(extra.id);
  assert.equal((await repo.list()).length, 1);
  await repo.clear();
  assert.equal((await repo.list()).length, 0);
});
