import { startProcessing } from './startProcessing.js';

// Starts a job for a local video. The desktop app hands the file over by path,
// so nothing is uploaded; a browser, or any failed hand-over, uploads it.
export async function postVideoJob(url, file, fields, headers) {
  const start = (name, value) => {
    const body = new FormData();
    body.append(name, value);
    Object.entries(fields).forEach(([k, v]) => body.append(k, String(v)));
    return startProcessing(url, { method: 'POST', headers, body });
  };

  const token = await globalThis.openOpusFiles?.handOver(file).catch(() => null);
  if (token?.diskFull) {
    const error = new Error(token.diskFull);
    throw Object.assign(error, { status: 507, storageMessage: token.diskFull });
  }
  if (token) {
    try {
      return await start('local_file', token);
    } catch (error) {
      if (error.status !== 410) throw error; // 410: the handed-over copy is gone
    }
  }
  return start('file', file);
}
