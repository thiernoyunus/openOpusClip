import { getApiUrl } from '../config';
import { aiHeaders } from './aiSettings';
import { postVideoJob } from './postVideoJob';
import { startProcessing } from './startProcessing';

// Starts a job for `source` ({ type: 'url' | 'file', payload }) and returns its
// id. `fields` are the /api/process options.
export async function submitJob(source, fields, sonioxKey) {
  const endpoint = getApiUrl('/api/process');
  const headers = aiHeaders();
  // Soniox is bring-your-own key: only sent when that engine is selected.
  if (fields.transcription_engine === 'soniox' && sonioxKey) headers['X-Soniox-Key'] = sonioxKey;
  const started = source.type === 'url'
    ? await startProcessing(endpoint, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: source.payload, ...fields }),
      })
    : await postVideoJob(endpoint, source.payload, fields, headers);
  return started.job_id;
}
