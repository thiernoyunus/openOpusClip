import { useCallback, useEffect, useRef, useState } from 'react';
import { getApiUrl } from '../config';
import {
  addProject, fillProjectDetails, getProjects, phaseFromLogs, progressFromLogs, thumbFromPayload, updateProject,
} from './projectHistory';
import { aiHeaders } from './aiSettings';
import { readErrorMessage } from './readErrorMessage';
import { readSecret } from './secretBox';
import { startFailure } from './startProcessing';
import { submitJob } from './submitJob';

const MAX_POLL_FAILURES = 5;
const NOT_FOUND = {
  title: 'This project could not be found',
  text: 'Its folder may have been moved or deleted. Close the app and open it again. If it is still missing, start again with the original video.',
};

// null when the server no longer knows the job; throws while it can't be reached.
async function fetchStatus(id) {
  const res = await fetch(getApiUrl(`/api/status/${id}`));
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new Error(`Status check failed (${res.status})`);
  return res.json();
}

// What a status reply changes on the job's card.
export function cardPatch(data) {
  const clips = (data.result?.clips || []).filter((c) => !c.deleted);
  const readyClips = clips.filter((c) => !c.pending).length;
  if (data.status === 'completed') {
    return { status: 'completed', clipCount: clips.length, readyClips, duration_seconds: data.duration_seconds ?? null };
  }
  if (data.status === 'failed') return { status: 'error', failureTitle: data.failure?.title, clipCount: clips.length, readyClips };
  return {
    status: 'processing',
    clipCount: clips.length,
    readyClips,
    progress: progressFromLogs(data.logs, data.status),
    phase: data.logs?.length ? phaseFromLogs(data.logs) : undefined,
  };
}

// The jobs of one tool page (Trailer, Translate): starts them, follows them and
// keeps their cards. `isMine` picks the page's projects and `onCompleted(id, data)`
// runs when the job in front finishes; define both outside the component.
export function useToolJob(isMine, onCompleted) {
  const [jobId, setJobId] = useState(null);
  const [status, setStatus] = useState('idle'); // idle | processing | complete | error
  const [logs, setLogs] = useState([]);
  const [submitting, setSubmitting] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const [projects, setAll] = useState(() => getProjects().filter(isMine));
  const setProjects = useCallback((list) => setAll(list.filter(isMine)), [isMine]);
  const [failure, setFailure] = useState(null);
  const [retryFrom, setRetryFrom] = useState(null);
  const [retryBusy, setRetryBusy] = useState(false);
  const [retryError, setRetryError] = useState(null);
  const [youtubeAuthRequired, setYoutubeAuthRequired] = useState(false);
  const [youtubeAuthBusy, setYoutubeAuthBusy] = useState(false);
  const [youtubeAuthError, setYoutubeAuthError] = useState(null);
  const pollFailures = useRef(0);
  const notFound = useRef({}); // background checks in a row that found no job, by id
  // Show a card as failed without saving that: a 404 can be temporary, so the
  // saved card keeps its status and is checked again next time.
  const showExpired = useCallback((ids) => {
    setProjects(getProjects().map((p) => (ids.includes(p.id) ? { ...p, status: 'expired' } : p)));
  }, [setProjects]);

  // Follow the job in front.
  useEffect(() => {
    if (status !== 'processing' || !jobId) return undefined;
    let cancelled = false;
    const poll = async () => {
      let data;
      try {
        data = await fetchStatus(jobId);
      } catch (e) {
        if (cancelled) return;
        // A dropped connection is not a failed job: say so once, keep trying.
        pollFailures.current += 1;
        if (pollFailures.current === MAX_POLL_FAILURES) {
          setLogs((prev) => [...prev, `Lost contact with the app (${e.message}). Still trying…`]);
        }
        return;
      }
      if (cancelled) return;
      pollFailures.current = 0;
      if (data?.logs) setLogs(data.logs);
      const completed = data?.status === 'completed';
      if (data && !completed && data.status !== 'failed') return;
      if (data) setProjects(updateProject(jobId, cardPatch(data)));
      else showExpired([jobId]);
      setYoutubeAuthRequired(data?.failure_category === 'youtube_auth_required');
      setFailure(completed ? null : data ? data.failure : NOT_FOUND);
      setRetryFrom(completed ? null : data?.retry_from || null);
      setStatus(completed ? 'complete' : 'error');
      if (completed) {
        onCompleted?.(jobId, data);
        return;
      }
      if (!data) setLogs((prev) => [...prev, 'The server does not know this project.']);
    };
    poll();
    const interval = setInterval(poll, 2000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [status, jobId, setProjects, showExpired, onCompleted]);

  // Keep the cards of other running jobs up to date (page reloaded or reopened).
  // Keyed on the set of ids, so it restarts only when that set changes.
  const resumeIds = projects.filter((p) => p.status === 'processing' && p.id !== jobId).map((p) => p.id).join(',');
  useEffect(() => {
    if (!resumeIds) return undefined;
    let cancelled = false;
    const tick = async () => {
      for (const id of resumeIds.split(',')) {
        try {
          const data = await fetchStatus(id);
          if (cancelled) return;
          notFound.current[id] = data ? 0 : (notFound.current[id] || 0) + 1;
          if (data) updateProject(id, cardPatch(data));
        } catch { /* try again next tick */ }
      }
      if (!cancelled) showExpired(Object.keys(notFound.current).filter((id) => notFound.current[id] >= MAX_POLL_FAILURES));
    };
    tick();
    const interval = setInterval(tick, 2500);
    return () => { cancelled = true; clearInterval(interval); };
  }, [resumeIds, showExpired]);

  const clearFailure = () => {
    setFailure(null);
    setRetryFrom(null);
    setRetryError(null);
    setYoutubeAuthRequired(false);
  };

  // Rerun the failed job in front from where it stopped, with the AI model and
  // keys chosen now.
  const retry = async () => {
    setRetryBusy(true);
    setRetryError(null);
    try {
      const headers = aiHeaders();
      const sonioxKey = readSecret('soniox_key_v1');
      if (sonioxKey) headers['X-Soniox-Key'] = sonioxKey;
      const res = await fetch(getApiUrl(`/api/jobs/${jobId}/retry`), { method: 'POST', headers });
      if (!res.ok) throw new Error(await readErrorMessage(res, 'Could not start again. Please try once more.'));
      clearFailure();
      setProjects(updateProject(jobId, { status: 'processing', failureTitle: undefined }));
      setLogs(['Trying again…']);
      pollFailures.current = 0;
      setStatus('processing');
    } catch (e) {
      setRetryError(e instanceof TypeError ? 'The app is not answering. Close it, open it again and try once more.' : e.message);
    } finally {
      setRetryBusy(false);
    }
  };

  // `source` and `fields` as in submitJob; `card` holds extra fields for the
  // project's card.
  const start = async (source, fields, { sonioxKey, kind, titlePrefix = '', card = {} }) => {
    const name = source.payload.name || source.payload;
    setSubmitting(true);
    setJobId(null);
    pollFailures.current = 0;
    setStatus('processing');
    clearFailure();
    setYoutubeAuthError(null);
    setLogs([source.type === 'file' ? 'Preparing upload…' : 'Starting video…']);
    setShowModal(true);
    try {
      const id = await submitJob(source, fields, sonioxKey);
      setJobId(id);
      addProject({
        id,
        title: `${titlePrefix}${name}`,
        type: source.type,
        model: fields.whisper_model,
        src: source.type === 'url' ? source.payload : null,
        thumb: thumbFromPayload(source),
        startedAt: Date.now(),
        kind,
      });
      setProjects(updateProject(id, card));
      fillProjectDetails(id, source, setProjects);
      setLogs([`Queued ${name}…`]);
    } catch (e) {
      setStatus('error');
      setFailure(startFailure(e));
      setLogs([`Error starting job: ${e.message}`]);
    } finally {
      setSubmitting(false);
    }
  };

  // Show an unfinished or failed job again; following it fills in the logs, or
  // the reason it failed, from the server.
  const reopen = (id) => {
    setJobId(id);
    clearFailure();
    setLogs([]);
    pollFailures.current = 0;
    setStatus('processing');
    setShowModal(true);
  };

  const handleDeleted = (id, remaining) => {
    setProjects(remaining);
    if (id !== jobId) return;
    setJobId(null);
    setStatus('idle');
    setShowModal(false);
  };

  // `restart` sends the form again, for a job the server cannot retry.
  const signInToYouTube = async (restart) => {
    if (!window.openOpusYouTube?.signIn) {
      setYoutubeAuthError('YouTube sign-in is available in the desktop app.');
      return;
    }
    setYoutubeAuthBusy(true);
    setYoutubeAuthError(null);
    try {
      const result = await window.openOpusYouTube.signIn();
      if (!result?.signedIn) throw new Error('No signed-in YouTube session was saved. Sign in, close the window, and try again.');
      setYoutubeAuthRequired(false);
      await (retryFrom ? retry() : restart());
    } catch (e) {
      setYoutubeAuthError(e.message || 'YouTube sign-in did not finish.');
    } finally {
      setYoutubeAuthBusy(false);
    }
  };

  return {
    jobId, status, logs, submitting, projects, setProjects, showModal,
    start, reopen, handleDeleted, signInToYouTube,
    // Props for ProcessingModal.
    modal: {
      onClose: () => setShowModal(false),
      logs,
      status,
      failure,
      retryFrom,
      retryBusy,
      retryError,
      onRetry: retry,
      youtubeAuthRequired,
      youtubeAuthBusy: youtubeAuthBusy || submitting,
      youtubeAuthError,
    },
  };
}
