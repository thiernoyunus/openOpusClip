import { startProcessing } from './startProcessing.js';

// Starts a job for a local video by uploading it with the job's options.
export async function postVideoJob(url, file, fields, headers) {
  const body = new FormData();
  body.append('file', file);
  Object.entries(fields).forEach(([k, v]) => body.append(k, String(v)));
  return startProcessing(url, { method: 'POST', headers, body });
}
