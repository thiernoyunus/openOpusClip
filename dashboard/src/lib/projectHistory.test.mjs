import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { deleteProject, fillProjectDetails, getProjects, clipsNotice, phaseFromLogs, stagesFromLogs } from './projectHistory.js';

const key = 'openshorts_projects';
const originalFetch = globalThis.fetch;
const originalStorage = globalThis.localStorage;
const projects = [
  { id: 'clip-1', title: 'Saved clip', status: 'complete', clipCount: 2 },
  { id: 'trailer-1', title: 'Saved trailer', kind: 'trailer', status: 'completed' },
];

beforeEach(() => {
  const values = new Map([[key, JSON.stringify(projects)]]);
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

test('a generate-more run is not credited with the first run\'s finished steps', () => {
  const run = (...names) => names.flatMap((n) => [`OPENSHORTS_STAGE:${n}:start`, `OPENSHORTS_STAGE:${n}:done`]);
  const logs = [...run('download', 'transcribe', 'analyze', 'extract', 'finalize'), 'Generating more clips...'];
  assert.ok(stagesFromLogs(logs).every((r) => r.state === 'pending'));
  assert.equal(phaseFromLogs([...logs, 'OPENSHORTS_STAGE:analyze:start']), 'Finding the best moments');
});

test('log lines before the first stage marker do not move the checklist', () => {
  assert.ok(stagesFromLogs(['Queued best clip ever.mp4...']).every((r) => r.state === 'pending'));
  assert.ok(stagesFromLogs([], 'complete').every((r) => r.state === 'done'));
});

test('a trailer made from a link gets the video title and stays a trailer', async () => {
  // The first one is from before `kind` existed: only its prefix marks it.
  localStorage.setItem(key, JSON.stringify([{ id: 'old', title: 'Trailer · https://youtu.be/abcdefghijk' }, projects[0]]));
  globalThis.fetch = async () => Response.json({ title: 'Real title' });
  for (const id of ['old', 'clip-1']) {
    await new Promise((done) => {
      fillProjectDetails(id, { type: 'url', payload: 'https://youtu.be/abcdefghijk' }, done);
    });
  }
  assert.deepEqual(getProjects().map((p) => p.title), ['Trailer · Real title', 'Real title']);
});

test('a generate-more run only speaks up when clips are missing', () => {
  const run = (last) => clipsNotice(['Generating more clips...', last]);
  assert.equal(run('Added 4 new clip(s).'), null);
  assert.equal(clipsNotice(['Process finished successfully in 3.0s.']), null);
  assert.equal(clipsNotice(['📦 Only 9 of 40.', 'Process finished successfully in 3.0s.']), 'Only 9 of 40.');
  assert.equal(clipsNotice(['📦 Only 9 of 40.', 'Generating more clips...', 'Added 3 new clip(s).']), null);
  const partial = 'Added 3 new clip(s). 1 more could not be finished because the disk is full.';
  assert.equal(run(partial), partial);
});
