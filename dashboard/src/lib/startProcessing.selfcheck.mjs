import assert from 'node:assert/strict';
import { startFailureLogs, startProcessing } from './startProcessing.js';
import { friendlyFailureFromLogs } from './projectHistory.js';

const body = new FormData();
body.append('file', new Blob(['abc']), 'video.mp4');
const calls = [];
globalThis.fetch = async (url) => {
  calls.push(url);
  return Response.json({ detail: 'Saving this video needs about 200 MiB. Free up disk space.' }, { status: 507 });
};
await assert.rejects(startProcessing('/api/process', { body }), (error) => {
  assert.match(friendlyFailureFromLogs(startFailureLogs(error)), /Free up disk space/);
  return true;
});
assert.deepEqual(calls, ['/api/process/space?size=3']);
assert.equal(friendlyFailureFromLogs(['💾 Saved trailer metadata to file', 'Error: bad video']), null);
assert.equal(friendlyFailureFromLogs(startFailureLogs(new Error('Internal Server Error'))), null);
assert.match(friendlyFailureFromLogs(['💾 OpenShorts ran out of disk space. Free up disk space.']), /Free up/);
