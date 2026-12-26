// Check before the browser sends a large file. Older servers may lack this route.
export async function startProcessing(url, options) {
  const file = options.body instanceof FormData && options.body.get('file');
  if (file) {
    const check = await fetch(`${url}/space?size=${file.size}`, { cache: 'no-store' });
    if (!check.ok && check.status !== 404 && check.status !== 405) await fail(check);
  }
  const response = await fetch(url, options);
  if (!response.ok) await fail(response);
  return response.json();
}

async function fail(response) {
  const raw = await response.text();
  let detail;
  try {
    detail = JSON.parse(raw).detail;
  } catch {
    // Some servers return plain text.
  }
  const error = new Error(typeof detail === 'string' ? detail : raw || response.statusText);
  error.status = response.status;
  if (response.status === 507 && typeof detail === 'string') error.storageMessage = detail;
  throw error;
}

export function startFailureLogs(error) {
  return [
    `Error starting job: ${error.message}`,
    ...(error.storageMessage ? [`💾 ${error.storageMessage}`] : []),
  ];
}
