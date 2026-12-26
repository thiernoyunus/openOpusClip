import assert from 'node:assert/strict';
import { pollTask } from './pollTask.js';

const answer = (replies) => {
  globalThis.fetch = async () => {
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    if (reply instanceof Error) throw reply;
    return Response.json(reply.body ?? {}, { status: reply.status ?? 200 });
  };
};
const poll = () => pollTask('/task', { intervalMs: 0, lostMessage: 'lost' });
const done = { body: { status: 'done', outputUrl: '/out/a.mp4' } };

answer([{ status: 502 }, new Error('connection dropped'), { body: { status: 'rendering' } }, done]);
assert.equal((await poll()).outputUrl, '/out/a.mp4');

answer([{ status: 404 }, done]);
await assert.rejects(poll(), /lost/);

answer([{ status: 502 }]);
await assert.rejects(poll(), /lost/);

answer([{ body: { status: 'error', error: 'out of memory' } }]);
await assert.rejects(poll(), /out of memory/);
