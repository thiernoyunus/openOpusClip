import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { postVideoJob } from './postVideoJob.js';

const file = new File(['video'], 'clip.mp4');
const realFetch = globalThis.fetch;
let sent;
let space;

const answer = (...statuses) => {
  globalThis.fetch = async (url, { headers, body }) => {
    if (url.includes('/space?')) return new Response('{}', { status: space });
    sent.push({ headers, body: Object.fromEntries(body) });
    return new Response('{}', { status: statuses.shift() });
  };
};
const run = () => postVideoJob('/api/process', file, { acknowledged: true }, { 'X-Gemini-Key': 'k' });

beforeEach(() => { sent = []; space = 200; });
afterEach(() => {
  globalThis.fetch = realFetch;
  delete globalThis.openOpusFiles;
});

test('a browser uploads the file', async () => {
  answer(200);
  await run();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.file.name, 'clip.mp4');
  assert.equal(sent[0].body.acknowledged, 'true');
  assert.equal(sent[0].headers['X-Gemini-Key'], 'k');
});

test('the desktop app sends the token and no file', async () => {
  globalThis.openOpusFiles = { handOver: async (f) => (f === file ? 'token' : null) };
  answer(200);
  await run();
  assert.deepEqual(sent.map((s) => s.body), [{ local_file: 'token', acknowledged: 'true' }]);
});

test('a refused or failed hand-over uploads the file', async () => {
  for (const handOver of [async () => null, async () => { throw new Error('no'); }]) {
    globalThis.openOpusFiles = { handOver };
    sent = [];
    answer(200);
    await run();
    assert.equal(sent.length, 1);
    assert.ok(sent[0].body.file);
  }
});

test('a lost copy uploads the file, other errors are shown as they are', async () => {
  globalThis.openOpusFiles = { handOver: async () => 'token' };
  answer(410, 200);
  await run();
  assert.equal(sent.length, 2);
  assert.ok(sent[1].body.file);
  sent = [];
  answer(400);
  await assert.rejects(run(), { status: 400 });
  assert.equal(sent.length, 1);
});

test('a full disk is reported before anything is uploaded', async () => {
  globalThis.openOpusFiles = { handOver: async () => null };
  space = 507;
  answer(200);
  await assert.rejects(run(), { status: 507 });
  assert.equal(sent.length, 0);
});

test('a hand-over that does not fit on the disk says so and uploads nothing', async () => {
  globalThis.openOpusFiles = { handOver: async () => ({ diskFull: 'Free up space.' }) };
  answer(200);
  await assert.rejects(run(), { status: 507, storageMessage: 'Free up space.' });
  assert.equal(sent.length, 0);
});
