import { startProcessing, startFailureLogs } from './lib/startProcessing';
import { useState, useEffect, useRef } from 'react';
import { Youtube, Upload, FileVideo, X, Languages, KeyRound, Trash2, AlertTriangle } from 'lucide-react';
import ProcessingModal from './components/ProcessingModal';
import ProjectThumb from './components/ProjectThumb';
import TranscriptionPicker from './components/TranscriptionPicker';
import {
  phaseFromLogs,
  addProject,
  updateProject,
  deleteProject,
  getProjects,
  isTranslateProject,
  coverFromString,
  thumbFromPayload,
  captureVideoFrame,
  progressFromLogs,
  fetchVideoTitle,
  MISSING_FOLDER_PROMPT,
} from './lib/projectHistory';
import { getApiUrl } from './config';
import { aiHeaders, hasAiKey } from './lib/aiSettings';
import { decrypt } from './lib/secretBox';
import { DEFAULT_ENGINE, transcriptionValue, parseTranscriptionValue } from './lib/transcriptionModels';
import { SOURCE_LANGUAGES, TARGET_LANGUAGES } from './lib/translateLanguages';

const MAX_POLL_FAILURES = 5;
const OTHER = '__other__';

const isYouTubeAuthFailure = (data) => {
  if (data?.failure_category === 'youtube_auth_required') return true;
  const text = [...(data?.logs || []), data?.error || ''].join('\n').toLowerCase();
  return text.includes('youtube_auth_required') || text.includes('sign in to confirm') || text.includes('http error 403');
};

// Open a finished translation in the subtitle editor (main.jsx routes it).
const openTranslation = (id) => {
  const params = new URLSearchParams();
  params.set('translateJob', id);
  window.location.search = params.toString();
};

const projectsHere = () => getProjects().filter(isTranslateProject);

// The Translate tab: a whole lecture in, translated TV-style subtitles out.
// No moment finding and no reframing, unlike the Clip Generator and Trailer.
export default function TranslatePage({ onGoToSettings }) {
  const sonioxKey = (() => {
    const stored = localStorage.getItem('soniox_key_v1');
    return stored ? decrypt(stored) : '';
  })();

  const [mode, setMode] = useState('url');
  const [url, setUrl] = useState('');
  const [file, setFile] = useState(null);
  const [source, setSource] = useState('Auto-detect');
  const [target, setTarget] = useState('English');
  const [otherTarget, setOtherTarget] = useState('');
  const [notes, setNotes] = useState('');
  const [whisperModel, setWhisperModel] = useState('base');
  const [transcriptionEngine, setTranscriptionEngine] = useState(DEFAULT_ENGINE);
  const [submitting, setSubmitting] = useState(false);

  const [jobId, setJobId] = useState(null);
  const [status, setStatus] = useState('idle');
  const [logs, setLogs] = useState([]);
  const [showModal, setShowModal] = useState(false);
  const [projects, setProjects] = useState(projectsHere);
  const [youtubeAuthRequired, setYoutubeAuthRequired] = useState(false);
  const [youtubeAuthBusy, setYoutubeAuthBusy] = useState(false);
  const [youtubeAuthError, setYoutubeAuthError] = useState(null);
  const pollFailures = useRef(0);

  const sonioxBlocked = transcriptionEngine === 'soniox' && !sonioxKey;
  const targetLanguage = target === OTHER ? otherTarget.trim() : target;

  // Poll the running job; open the editor when it's done.
  useEffect(() => {
    if (status !== 'processing' || !jobId) return;
    let cancelled = false;
    const poll = async () => {
      let res;
      try {
        res = await fetch(getApiUrl(`/api/status/${jobId}`));
      } catch {
        res = null;
      }
      if (cancelled) return;
      if (res && (res.status === 404 || res.status === 410)) {
        setStatus('error');
        updateProject(jobId, { status: 'expired' });
        setProjects(projectsHere());
        setLogs((prev) => [...prev, 'Error: Job expired or server restarted']);
        return;
      }
      try {
        if (!res || !res.ok) throw new Error(`Status check failed${res ? ` (${res.status})` : ''}`);
        const data = await res.json();
        if (cancelled) return;
        pollFailures.current = 0;
        if (data.logs) setLogs(data.logs);
        if (data.status === 'completed') {
          setYoutubeAuthRequired(false);
          setStatus('complete');
          updateProject(jobId, { status: 'completed', duration_seconds: data.duration_seconds ?? null });
          setProjects(projectsHere());
        } else if (data.status === 'failed') {
          setYoutubeAuthRequired(isYouTubeAuthFailure(data));
          setStatus('error');
          updateProject(jobId, { status: 'error' });
          setProjects(projectsHere());
          const errorMsg = data.error || (data.logs?.length ? data.logs[data.logs.length - 1] : 'Process failed');
          setLogs((prev) => [...prev, 'Error: ' + errorMsg]);
        }
      } catch (e) {
        if (cancelled) return;
        // A dropped connection is not a failed job: say so once, keep trying.
        pollFailures.current += 1;
        if (pollFailures.current === MAX_POLL_FAILURES) {
          setLogs((prev) => [...prev, `Lost contact with the app (${e.message}). Still trying…`]);
        }
      }
    };
    poll();
    const interval = setInterval(poll, 2000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [status, jobId]);

  // Keep cards of jobs left running (page reloaded) up to date.
  const resumeIds = projects.filter((p) => p.status === 'processing' && p.id !== jobId).map((p) => p.id).join(',');
  useEffect(() => {
    if (!resumeIds) return;
    const ids = resumeIds.split(',');
    let cancelled = false;
    const tick = async () => {
      for (const id of ids) {
        try {
          const res = await fetch(getApiUrl(`/api/status/${id}`));
          if (!res.ok) continue;
          const data = await res.json();
          if (cancelled) return;
          if (data.status === 'completed') updateProject(id, { status: 'completed' });
          else if (data.status === 'failed') updateProject(id, { status: 'error' });
          else updateProject(id, { progress: progressFromLogs(data.logs, data.status), phase: data.logs?.length ? phaseFromLogs(data.logs) : undefined });
        } catch { /* try again next tick */ }
      }
      if (!cancelled) setProjects(projectsHere());
    };
    tick();
    const iv = setInterval(tick, 2500);
    return () => { cancelled = true; clearInterval(iv); };
  }, [resumeIds, jobId]);

  const submit = async () => {
    if (!hasAiKey()) {
      alert('Add your AI provider key in Settings to translate.');
      onGoToSettings?.();
      return;
    }
    if (sonioxBlocked || submitting || !targetLanguage) return;
    if (mode === 'url' && !url) return;
    if (mode === 'file' && !file) return;

    setSubmitting(true);
    setJobId(null);
    setStatus('processing');
    setYoutubeAuthRequired(false);
    setYoutubeAuthError(null);
    setLogs([mode === 'file' ? 'Preparing upload…' : 'Starting video…']);
    setShowModal(true);

    try {
      const authHeaders = { ...aiHeaders() };
      if (transcriptionEngine === 'soniox' && sonioxKey) authHeaders['X-Soniox-Key'] = sonioxKey;
      const fields = {
        mode: 'translate',
        acknowledged: true,
        whisper_model: whisperModel,
        transcription_engine: transcriptionEngine,
        source_language: source === 'Auto-detect' ? 'auto' : source,
        target_language: targetLanguage,
        translate_notes: notes,
      };
      let body;
      let headers = authHeaders;
      if (mode === 'url') {
        headers = { ...authHeaders, 'Content-Type': 'application/json' };
        body = JSON.stringify({ url, ...fields });
      } else {
        body = new FormData();
        body.append('file', file);
        Object.entries(fields).forEach(([k, v]) => body.append(k, String(v)));
      }
      const resData = await startProcessing(getApiUrl('/api/process'), { method: 'POST', headers, body });
      setJobId(resData.job_id);
      addProject({
        id: resData.job_id,
        title: `${mode === 'url' ? url : file?.name || 'Lecture'}`,
        type: mode,
        model: whisperModel,
        src: mode === 'url' ? url : null,
        thumb: thumbFromPayload({ type: mode, payload: mode === 'url' ? url : file }),
        startedAt: Date.now(),
        kind: 'translate',
      });
      // Keep the options so reopening the card can retry with the same ones.
      updateProject(resData.job_id, {
        targetLanguage,
        options: { source, target, otherTarget, notes, transcriptionEngine, whisperModel },
      });
      setProjects(projectsHere());
      if (mode === 'url') {
        fetchVideoTitle({ type: 'url', payload: url }).then((t) => {
          if (!t) return;
          updateProject(resData.job_id, { title: t });
          setProjects(projectsHere());
        });
      }
      if (mode === 'file' && file) {
        captureVideoFrame(file).then((th) => {
          if (!th) return;
          updateProject(resData.job_id, { thumb: th });
          setProjects(projectsHere());
        });
      }
      setLogs([`Queued ${mode === 'url' ? url : file?.name || 'video'}…`]);
    } catch (e) {
      setStatus('error');
      setLogs(startFailureLogs(e));
    } finally {
      setSubmitting(false);
    }
  };

  const handleYouTubeSignIn = async () => {
    if (!window.openOpusYouTube?.signIn) {
      setYoutubeAuthError('YouTube sign-in is available in the desktop app.');
      return false;
    }
    setYoutubeAuthBusy(true);
    setYoutubeAuthError(null);
    try {
      const result = await window.openOpusYouTube.signIn();
      if (!result?.signedIn) throw new Error('No signed-in YouTube session was saved. Sign in, close the window, and try again.');
      setYoutubeAuthRequired(false);
      await submit();
      return true;
    } catch (e) {
      setYoutubeAuthError(e.message || 'YouTube sign-in did not finish.');
      return false;
    } finally {
      setYoutubeAuthBusy(false);
    }
  };

  const handleDrop = (e) => {
    e.preventDefault();
    const dropped = Array.from(e.dataTransfer.files || []).filter((f) => f.type.startsWith('video/') || f.type.startsWith('audio/'));
    if (dropped.length > 0) {
      setFile(dropped[0]);
      setMode('file');
    }
  };

  const hasInput = mode === 'url' ? url.trim().length > 0 : !!file;
  const submitDisabled = sonioxBlocked || submitting || !targetLanguage || !hasInput;

  return (
    <>
      <div className="max-w-lg mx-auto">
        <div className="mb-8">
          <h1 className="text-3xl font-black bg-gradient-to-b from-white to-white/60 bg-clip-text text-transparent">
            Translate
          </h1>
          <p className="text-zinc-400 mt-2 leading-relaxed">
            Translate a whole lecture or talk into subtitles, the way TV and Netflix do them. Paste a
            YouTube link or upload a video, then fix any line and its timing in the subtitle editor and
            export the video, the SRT file, or both.
          </p>
        </div>

        {!hasAiKey() && (
          <div className="mb-6 p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl flex items-center justify-between gap-4">
            <div className="flex items-center gap-3 text-sm text-amber-200">
              <KeyRound size={16} className="shrink-0 text-amber-400" />
              <span>
                <span className="font-semibold">AI key required.</span>{' '}
                <span className="text-amber-200/80">The AI model in Settings does the translating.</span>
              </span>
            </div>
            <button type="button" onClick={() => onGoToSettings?.()} className="shrink-0 text-xs font-medium px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black transition-colors">
              Settings
            </button>
          </div>
        )}

        <div className="bg-surface border border-edge rounded-xl p-5 animate-[fadeIn_0.6s_ease-out]">
          <div className="flex gap-5 mb-5 border-b border-edge pb-3 text-sm">
            {[['url', Youtube, 'YouTube URL'], ['file', Upload, 'Upload File']].map(([m, Icon, label]) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={`flex items-center gap-2 pb-2 transition-all ${mode === m ? 'text-fg border-b-2 border-fg -mb-[14px]' : 'text-muted hover:text-fg'}`}
              >
                <Icon size={17} />
                {label}
              </button>
            ))}
          </div>

          <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
            {mode === 'url' ? (
              <input
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://www.youtube.com/watch?v=..."
                className="input-field"
                required
              />
            ) : (
              <div
                className={`border-2 border-dashed rounded-xl p-8 text-center transition-all ${file ? 'border-primary/50 bg-primary/5' : 'border-zinc-700 hover:border-zinc-500 bg-white/5'}`}
                onDragOver={(e) => e.preventDefault()}
                onDrop={handleDrop}
              >
                {file ? (
                  <div className="flex items-center justify-center gap-3 bg-black/30 border border-white/10 rounded-lg px-3 py-2 text-left text-white">
                    <FileVideo size={16} className="text-primary shrink-0" />
                    <span className="ph-mask font-medium text-sm truncate flex-1">{file.name}</span>
                    <span className="text-xs text-zinc-500 shrink-0">{(file.size / 1024 / 1024).toFixed(1)} MB</span>
                    <button type="button" onClick={() => setFile(null)} className="p-1 hover:bg-white/10 rounded-full shrink-0" aria-label="Remove selected video">
                      <X size={16} />
                    </button>
                  </div>
                ) : (
                  <label className="cursor-pointer block">
                    <input type="file" accept="video/*" onChange={(e) => setFile(e.target.files?.[0] || null)} className="hidden" />
                    <Upload className="mx-auto mb-3 text-zinc-500" size={24} />
                    <p className="text-zinc-400">Click to upload a lecture or drag and drop</p>
                    <p className="text-xs text-zinc-600 mt-1">One MP4 or MOV file</p>
                  </label>
                )}
              </div>
            )}

            {hasInput && (
              <div className="animate-[optionsReveal_0.28s_ease-out]">
                <div className="grid grid-cols-2 gap-3 mt-5">
                  <label className="block">
                    <span className="block text-xs font-medium text-zinc-400 mb-2">Spoken language</span>
                    <select value={source} onChange={(e) => setSource(e.target.value)} className="input-field cursor-pointer">
                      {SOURCE_LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
                    </select>
                  </label>
                  <label className="block">
                    <span className="block text-xs font-medium text-zinc-400 mb-2">Translate into</span>
                    <select value={target} onChange={(e) => setTarget(e.target.value)} className="input-field cursor-pointer">
                      {TARGET_LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
                      <option value={OTHER}>Other…</option>
                    </select>
                  </label>
                </div>
                {target === OTHER && (
                  <input
                    value={otherTarget}
                    onChange={(e) => setOtherTarget(e.target.value)}
                    placeholder="Type a language, e.g. Wolof"
                    maxLength={40}
                    className="input-field mt-3"
                  />
                )}

                <label className="block mt-5">
                  <span className="block text-xs font-medium text-zinc-400 mb-2">Notes for the translator (optional)</span>
                  <textarea
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    rows={3}
                    maxLength={2000}
                    placeholder={"Who is speaking, terms to keep, how to spell names.\ne.g. The speaker is Shaykh Ahmad. Keep \"tawhid\" and \"sunnah\" as they are."}
                    className="input-field resize-y"
                  />
                </label>

                <div className="block mt-5">
                  <span className="block text-xs font-medium text-zinc-400 mb-2">Transcription</span>
                  <TranscriptionPicker
                    value={transcriptionValue(transcriptionEngine, whisperModel)}
                    onChange={(v) => {
                      const next = parseTranscriptionValue(v, whisperModel);
                      setTranscriptionEngine(next.engine);
                      setWhisperModel(next.whisperModel);
                    }}
                  />
                  {sonioxBlocked && (
                    <span className="block text-[11px] text-amber-400/90 mt-2">Add your Soniox API key in Settings to use this engine.</span>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={submitDisabled}
                  className="w-full mt-5 py-3 rounded-lg bg-fg text-[#18181b] font-medium text-sm hover:bg-white active:scale-[0.99] transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                >
                  <Languages size={16} />
                  Translate video
                </button>
              </div>
            )}
          </form>
        </div>
      </div>

      <div className="max-w-5xl mx-auto mt-10">
        <div className="text-sm text-fg mb-3">
          Recent translations {projects.length > 0 && <span className="text-muted">({projects.length})</span>}
        </div>
        {projects.length === 0 ? (
          <div className="border border-edge rounded-lg py-12 text-center">
            <p className="text-sm text-muted">Your translated videos will appear here.</p>
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
            {projects.map((p) => {
              const done = p.status === 'completed' || p.status === 'complete';
              const failed = p.status === 'error' || p.status === 'expired';
              const proc = !done && !failed;
              const phaseLabel = p.id === jobId ? phaseFromLogs(logs) : (p.phase || 'Processing');
              return (
                <div key={p.id} className="text-left group relative">
                  <button
                    type="button"
                    onClick={done ? () => openTranslation(p.id) : () => {
                      // Reopen the progress window; polling fills in the logs
                      // (or the failure reason) from the server.
                      setJobId(p.id);
                      // Bring back its link so "Sign in & retry" can resend it.
                      if (p.type === 'url' && p.src) { setMode('url'); setUrl(p.src); }
                      const o = p.options;
                      if (o) {
                        if (o.source) setSource(o.source);
                        if (o.target) setTarget(o.target);
                        setOtherTarget(o.otherTarget || '');
                        setNotes(o.notes || '');
                        if (o.transcriptionEngine) setTranscriptionEngine(o.transcriptionEngine);
                        if (o.whisperModel) setWhisperModel(o.whisperModel);
                      }
                      setLogs([]);
                      pollFailures.current = 0;
                      setStatus('processing');
                      setShowModal(true);
                    }}
                    className="text-left w-full block"
                  >
                    <ProjectThumb
                      cover={p.thumb || coverFromString(p.src || p.title)}
                      processing={proc}
                      progress={p.id === jobId ? progressFromLogs(logs, status) : (p.progress ?? 0.03)}
                      fallback={<Languages size={20} className="text-zinc-700" />}
                    >
                      {proc && (
                        <div className="absolute inset-0 flex items-center justify-center p-2">
                          <span className="flex items-center gap-2 max-w-full min-w-0 bg-black/70 border border-viral/50 text-viral text-xs px-2.5 py-1.5 rounded-lg">
                            <span className="w-3 h-3 shrink-0 rounded-full border-2 border-viral/30 border-t-viral animate-spin" />
                            <span className="truncate">{phaseLabel}…</span>
                          </span>
                        </div>
                      )}
                      {failed && (
                        <div className="absolute inset-0 bg-black/55 flex items-center justify-center">
                          <span className="flex items-center gap-1.5 text-red-400 text-xs"><AlertTriangle size={13} /> Failed</span>
                        </div>
                      )}
                    </ProjectThumb>
                    <div className="mt-2">
                      <div className="ph-mask text-xs text-fg truncate group-hover:text-white transition-colors">{p.title}</div>
                      <div className="text-[11px] text-muted mt-1">
                        {done ? 'Ready' : failed ? 'Failed' : 'Processing'}
                        {p.targetLanguage ? ` · ${p.targetLanguage}` : ''}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    title="Delete translation"
                    aria-label="Delete translation"
                    onClick={async (e) => {
                      e.stopPropagation();
                      if (!window.confirm('Delete this translation? This permanently deletes the project and its files.')) return;
                      try {
                        const remaining = await deleteProject(getApiUrl, p.id, { onMissing: () => window.confirm(MISSING_FOLDER_PROMPT) });
                        if (!remaining) return;
                        setProjects(remaining.filter(isTranslateProject));
                        if (p.id === jobId) { setJobId(null); setStatus('idle'); setShowModal(false); }
                      } catch (error) {
                        window.alert(error.status === 409
                          ? 'This translation is still processing. You can delete it once it finishes.'
                          : 'Could not confirm this translation was deleted. Its card has been kept.');
                      }
                    }}
                    className="absolute top-2 right-2 p-1.5 rounded-lg bg-black/60 border border-edge text-muted opacity-0 group-hover:opacity-100 hover:text-red-400 hover:border-red-400/50 transition-all"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <ProcessingModal
        open={showModal}
        onClose={() => setShowModal(false)}
        logs={logs}
        status={status}
        phase={phaseFromLogs(logs)}
        youtubeAuthRequired={youtubeAuthRequired}
        canRetryYouTube={mode === 'url'}
        youtubeAuthBusy={youtubeAuthBusy || submitting}
        youtubeAuthError={youtubeAuthError}
        onYouTubeSignIn={handleYouTubeSignIn}
        doneTitle="Your subtitles are ready"
        doneText="Open the subtitle editor to check the translation"
        viewLabel="Open editor"
        onViewClips={() => jobId && openTranslation(jobId)}
      />
    </>
  );
}
