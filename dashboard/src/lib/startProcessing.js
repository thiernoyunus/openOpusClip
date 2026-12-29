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

// What the failure screen says when a video could not even be started. Same shape
// as `failure` in the status reply (failures.py), which covers the rest.
export function startFailure(error) {
  if (error.storageMessage) return { title: 'Not enough disk space', text: error.storageMessage };
  // No answer at all, or one without the server's own explanation.
  if (!error.status) {
    return {
      title: 'The app could not start this video',
      text: 'The part of the app that makes the videos is not answering. Close the app, open it again and try once more.',
    };
  }
  if (error.status >= 500) {
    return { title: 'The app could not start this video', text: 'Try again. If it happens again, copy the technical details below and send them to us.' };
  }
  return { title: 'The app could not start this video', text: error.message };
}
