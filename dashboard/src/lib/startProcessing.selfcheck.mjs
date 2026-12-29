import assert from 'node:assert/strict';
import { startFailure, startProcessing } from './startProcessing.js';

const body = new FormData();
body.append('file', new Blob(['abc']), 'video.mp4');
const calls = [];
let reply = () => Response.json({ detail: 'Saving this video needs about 200 MiB. Free up disk space.' }, { status: 507 });
globalThis.fetch = async (url) => {
  calls.push(url);
  return reply();
};
const failure = () => startProcessing('/api/process', { body }).then(assert.fail, startFailure);

assert.match((await failure()).text, /Free up disk space/);
assert.deepEqual(calls, ['/api/process/space?size=3']);

reply = () => Response.json({ detail: 'File too large. Max size 9MB' }, { status: 413 });
assert.equal((await failure()).text, 'File too large. Max size 9MB');

// Neither a browser's network error nor a crashed server's page is shown as the reason.
reply = () => { throw new TypeError('Failed to fetch'); };
assert.match((await failure()).text, /not answering/);
reply = () => new Response('Internal Server Error', { status: 500 });
assert.doesNotMatch((await failure()).text, /Internal Server Error/);
