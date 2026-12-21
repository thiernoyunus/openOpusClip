import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { deleteProject, getProjects } from './projectHistory.js';

const key = 'openshorts_projects';
const originalFetch = globalThis.fetch;
const originalStorage = globalThis.localStorage;
const projects = [
  { id: 'clip-1', title: 'Saved clip', status: 'complete', clipCount: 2 },
  { id: 'trailer-1', title: 'Saved trailer', kind: 'trailer', status: 'completed' },
];

beforeEach(() => {
  const values = new Map([
    [key, JSON.stringify(projects)],
    ['openshorts_projects_migrated_v1', '1'],
  ]);
  globalThis.localStorage = {
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, value) => values.set(name, String(value)),
    removeItem: (name) => values.delete(name),
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.localStorage = originalStorage;
});

test('a failed or unconfirmed deletion leaves the saved clip and trailer intact', async () => {
  const failures = [
    () => { throw new Error('offline'); },
    () => new Response('', { status: 404 }),
    () => new Response('', { status: 409 }),
    () => new Response('', { status: 500 }),
    () => new Response('not JSON', { status: 200 }),
    () => Response.json({ success: true, removed: false, cancelled: false }),
    () => Response.json({ success: true, removed: false, cancelled: true }),
    () => Response.json({ success: false, removed: true }),
    () => Response.json({ success: true }),
  ];
  const saved = localStorage.getItem(key);
  for (const fail of failures) {
    globalThis.fetch = async () => fail();
    await assert.rejects(deleteProject((path) => path, 'clip-1'));
    assert.equal(localStorage.getItem(key), saved);
    assert.deepEqual(getProjects(), projects);
  }
});

test('a confirmed deletion removes only the requested card and keeps concurrent additions', async () => {
  let finish;
  globalThis.fetch = (url, options) => {
    assert.equal(url, '/api/jobs/clip%2F1');
    assert.deepEqual(options, { method: 'DELETE' });
    return new Promise((resolve) => { finish = resolve; });
  };
  const initial = [{ ...projects[0], id: 'clip/1' }, projects[1]];
  localStorage.setItem(key, JSON.stringify(initial));
  const deleting = deleteProject((path) => path, 'clip/1');
  const newProject = { id: 'new', title: 'New clip', status: 'processing' };
  localStorage.setItem(key, JSON.stringify([newProject, ...initial]));
  finish(Response.json({ success: true, removed: true, cancelled: false }));
  assert.deepEqual(await deleting, [newProject, projects[1]]);
  assert.deepEqual(getProjects(), [newProject, projects[1]]);
});

test('a folder already deleted outside the app drops the card only after the person agrees', async () => {
  globalThis.fetch = async () => Response.json({ success: true, removed: false, missing: true, cancelled: false });
  const saved = localStorage.getItem(key);

  // No onMissing handler: same as before, the card is kept.
  await assert.rejects(deleteProject((path) => path, 'trailer-1'));
  assert.equal(localStorage.getItem(key), saved);

  // The person says no: nothing changes and no error is shown.
  assert.equal(await deleteProject((path) => path, 'trailer-1', { onMissing: () => false }), null);
  assert.equal(localStorage.getItem(key), saved);

  // The person says yes: only that card goes.
  assert.deepEqual(await deleteProject((path) => path, 'trailer-1', { onMissing: () => true }), [projects[0]]);
  assert.deepEqual(getProjects(), [projects[0]]);
});

test('a folder that exists but could not be removed is never treated as missing', async () => {
  globalThis.fetch = async () => Response.json({ success: true, removed: false, missing: false });
  let asked = false;
  await assert.rejects(deleteProject((path) => path, 'clip-1', { onMissing: () => { asked = true; return true; } }));
  assert.equal(asked, false);
  assert.deepEqual(getProjects(), projects);
});
