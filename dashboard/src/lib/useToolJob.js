import { useCallback, useEffect, useRef, useState } from 'react';
import { getApiUrl } from '../config';
import {
  addProject, fillProjectDetails, getProjects, phaseFromLogs, progressFromLogs, thumbFromPayload, updateProject,
} from './projectHistory';
import { startFailureLogs } from './startProcessing';
import { submitJob } from './submitJob';

const MAX_POLL_FAILURES = 5;

// null when the server no longer knows the job; throws while it can't be reached.
async function fetchStatus(id) {
  const res = await fetch(getApiUrl(`/api/status/${id}`));
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new Error(`Status check failed (${res.status})`);
  return res.json();
}

// What a status reply changes on the job's card.
function cardPatch(data) {
  if (data.status === 'completed') {
    return { status: 'completed', clipCount: data.result?.clips?.length || 0, duration_seconds: data.duration_seconds ?? null };
  }
  if (data.status === 'failed') return { status: 'error' };
  return {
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
      setStatus(completed ? 'complete' : 'error');
      if (completed) {
        onCompleted?.(jobId, data);
        return;
      }
      const reason = data ? data.error || data.logs?.at(-1) || 'Process failed' : 'Job expired or server restarted';
      setLogs((prev) => [...prev, `Error: ${reason}`]);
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

  // `source` and `fields` as in submitJob; `card` holds extra fields for the
  // project's card.
  const start = async (source, fields, { sonioxKey, kind, titlePrefix = '', card = {} }) => {
    const name = source.payload.name || source.payload;
    setSubmitting(true);
    setJobId(null);
    pollFailures.current = 0;
    setStatus('processing');
    setYoutubeAuthRequired(false);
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
      setLogs(startFailureLogs(e));
    } finally {
      setSubmitting(false);
    }
  };

  // Show an unfinished or failed job again; following it fills in the logs, or
  // the reason it failed, from the server.
  const reopen = (id) => {
    setJobId(id);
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

  const signInToYouTube = async (retry) => {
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
      await retry();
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
      youtubeAuthRequired,
      youtubeAuthBusy: youtubeAuthBusy || submitting,
      youtubeAuthError,
    },
  };
}
