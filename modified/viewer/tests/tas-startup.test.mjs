import assert from 'node:assert/strict';
import test from 'node:test';
import { ProjectLibrary, selectStartupTasProject } from '../src/tas-project-library.js';

test('selectStartupTasProject prioritizes requested, then diskLastId, then localLastId', () => {
  const available = [
    { id: 'empty-stub', title: 'Empty', source: 'tas', archived: false, frameCount: 0 },
    { id: 'real-tas', title: 'Main TAS', source: 'tas', archived: false, frameCount: 120 },
    { id: 'match-15-8', title: '15-8', source: 'match', archived: false, frameCount: 12048 },
    { id: 'archived-tas', title: 'Old', source: 'tas', archived: true, frameCount: 500 },
    { id: 'bad-file', title: 'Broken', error: 'Invalid JSON' },
  ];

  // Explicit requestedId wins
  assert.equal(selectStartupTasProject({
    available,
    requestedId: 'archived-tas',
    diskLastId: 'match-15-8',
    localLastId: 'real-tas',
  })?.id, 'archived-tas');

  // diskLastId wins over localLastId and works even for read-only match recordings
  assert.equal(selectStartupTasProject({
    available,
    diskLastId: 'match-15-8',
    localLastId: 'real-tas',
  })?.id, 'match-15-8');

  // localLastId is used when diskLastId is empty or missing from available
  assert.equal(selectStartupTasProject({
    available,
    diskLastId: 'deleted-id',
    localLastId: 'real-tas',
  })?.id, 'real-tas');

  // When no lastId is recorded, prefer non-archived TAS with frames over a newer 0-frame stub
  assert.equal(selectStartupTasProject({ available })?.id, 'real-tas');
});

test('selectStartupTasProject falls back gracefully and ignores error entries', () => {
  assert.equal(selectStartupTasProject({
    available: [{ id: 'broken', error: 'corrupt' }],
  }), null);
  assert.equal(selectStartupTasProject({ available: [] }), null);

  assert.equal(selectStartupTasProject({
    available: [
      { id: 'm1', source: 'match', archived: false, frameCount: 0 },
      { id: 'm2', source: 'match', archived: false, frameCount: 40 },
    ],
  })?.id, 'm2');

  assert.equal(selectStartupTasProject({
    available: [
      { id: 'arch', source: 'tas', archived: true, frameCount: 99 },
    ],
  })?.id, 'arch');
});

test('ProjectLibrary propagates disk lastProjectId and posts updates to /active', async () => {
  const calls = [];
  let storedLast = 'proj-a';
  const fetcher = async (url, options = {}) => {
    calls.push({ url, method: options.method || 'GET', body: options.body });
    if (url === '/api/tas/projects' && !options.method) {
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : '') },
        json: async () => ({
          mode: 'disk',
          location: 'C:\\data\\tas-projects',
          lastProjectId: storedLast,
          projects: [
            { id: 'proj-a', title: 'A', updatedAt: '2026-12-27T01:00:00Z', source: 'tas', frameCount: 10 },
          ],
        }),
      };
    }
    if (url === '/api/tas/projects/active' && options.method === 'POST') {
      storedLast = JSON.parse(options.body).id;
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : '') },
        json: async () => ({ lastProjectId: storedLast }),
      };
    }
    throw new Error(`Unexpected request: ${options.method || 'GET'} ${url}`);
  };

  const lib = new ProjectLibrary({ fetcher, indexedDB: null });
  const listing = await lib.list();
  assert.equal(listing.mode, 'disk');
  assert.equal(listing.lastProjectId, 'proj-a');

  await lib.setLastProjectId('proj-b');
  assert.equal(storedLast, 'proj-b');
  assert.equal(lib.diskLastProjectId, 'proj-b');
  assert.equal(calls.some((c) => c.url === '/api/tas/projects/active' && c.method === 'POST'), true);
});
