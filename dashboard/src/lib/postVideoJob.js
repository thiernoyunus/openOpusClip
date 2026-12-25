// Starts a job for a local video. The desktop app hands the file over by path,
// so nothing is uploaded; a browser, or any failed hand-over, uploads it.
export async function postVideoJob(url, file, fields, headers) {
  const post = (name, value) => {
    const body = new FormData();
    body.append(name, value);
    Object.entries(fields).forEach(([k, v]) => body.append(k, String(v)));
    return fetch(url, { method: 'POST', headers, body });
  };

  const token = await globalThis.openOpusFiles?.handOver(file).catch(() => null);
  if (token) {
    const res = await post('local_file', token);
    if (res.status !== 410) return res; // 410: the handed-over copy is gone
  }
  return post('file', file);
}
