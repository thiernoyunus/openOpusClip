import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, Download, Loader2, Pencil, Plus } from 'lucide-react';
import { outputDurationFrames } from '@remotion-src/lib/edl';
import { getApiUrl } from '../config';
import { aiHeaders, hasAiKey } from '../lib/aiSettings';
import { clipsNotice, formatJobDuration, getProjects, updateProject, waitingNotice } from '../lib/projectHistory';
import { readErrorMessage } from '../lib/readErrorMessage';
import { prepareClipFile } from '../lib/renderClip';
import { saveVideo } from '../lib/saveVideo';
import { cardPatch } from '../lib/useToolJob';
import RemotionPreview from './RemotionPreview';

const seconds = (clip, framing) => (framing ? outputDurationFrames(framing, 30) / 30 : clip.end - clip.start);

// The trailers of one episode: watch them, then edit or download one, or have
// another one made. Opened at /?trailerJob=<id>#trailer.
export default function TrailerPicker({ jobId, onBack, onEdit, onGoToSettings }) {
  const [job, setJob] = useState(null); // the /api/status reply
  const [problem, setProblem] = useState('');
  const [chosen, setChosen] = useState(null); // a clip number, null = the first one ready
  const [played, setPlayed] = useState(false); // start by itself once one was clicked
  const [framings, setFramings] = useState({}); // by clip number: cuts, layout and captions
  const [progress, setProgress] = useState(null); // percent while a download is prepared
  const [asking, setAsking] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch(getApiUrl(`/api/status/${jobId}`));
    if (res.status === 404 || res.status === 410) throw new Error('This project could not be found. Its folder may have been moved or deleted.');
    if (!res.ok) throw new Error('The app is not answering. Close it, open it again and try once more.');
    const data = await res.json();
    setJob(data);
    setProblem('');
    updateProject(jobId, cardPatch(data));
  }, [jobId]);

  const busy = job?.status === 'processing' || job?.status === 'queued';
  useEffect(() => {
    const run = () => load().catch((e) => setProblem(e instanceof TypeError ? 'The app is not answering. Close it, open it again and try once more.' : e.message));
    run();
    if (!busy) return undefined;
    const timer = setInterval(run, 2500);
    return () => clearInterval(timer);
  }, [load, busy]);

  const slots = (job?.result?.clips || []).map((clip, index) => ({ clip, index })).filter(({ clip }) => !clip.deleted);
  const trailers = slots.filter(({ clip }) => !clip.pending);
  const waiting = busy ? Math.max(1, slots.length - trailers.length) : 0;
  const current = trailers.find(({ index }) => index === chosen) || trailers[0];
  const framing = current && framings[current.index];

  const framingUrl = current?.clip.framing_url;
  const currentIndex = current?.index;
  useEffect(() => {
    if (!framingUrl) return undefined;
    let alive = true;
    fetch(getApiUrl(framingUrl), { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error('This trailer could not be loaded. Please try again.'))))
      .then((f) => { if (alive) setFramings((all) => ({ ...all, [currentIndex]: f })); })
      .catch((e) => { if (alive) setProblem(e.message); });
    return () => { alive = false; };
  }, [framingUrl, currentIndex]);

  const download = async () => {
    setProblem('');
    setProgress(0);
    try {
      const { downloadUrl } = await prepareClipFile({
        clip: current.clip, jobId, clipIndex: current.index,
        onProgress: (p) => setProgress(Math.round(p)), onRendered: () => load().catch(() => {}),
      });
      await saveVideo(downloadUrl, `trailer-${trailers.indexOf(current) + 1}.mp4`);
    } catch (e) {
      setProblem(`Download failed: ${e.message}`);
    } finally {
      setProgress(null);
    }
  };

  const makeAnother = async () => {
    if (!hasAiKey()) {
      onGoToSettings();
      return;
    }
    setProblem('');
    setAsking(true);
    try {
      const res = await fetch(getApiUrl(`/api/jobs/${jobId}/more-clips`), { method: 'POST', headers: aiHeaders() });
      if (!res.ok) throw new Error(await readErrorMessage(res, 'Could not make another trailer. Please try once more.'));
      await load();
    } catch (e) {
      setProblem(e.message);
    } finally {
      setAsking(false);
    }
  };

  const title = (getProjects().find((p) => p.id === jobId)?.title || 'Trailers').replace(/^Trailer · /, '');
  const notice = problem || (busy ? waitingNotice(job.logs) : job?.failure?.text || clipsNotice(job?.logs));

  return (
    <div className="max-w-6xl mx-auto">
      <div className="flex items-center gap-2 mb-5">
        <button type="button" onClick={onBack} aria-label="Back to trailers" className="w-9 h-9 shrink-0 rounded-lg flex items-center justify-center text-muted hover:text-fg hover:bg-white/5">
          <ArrowLeft size={18} />
        </button>
        <h1 className="ph-mask text-lg font-semibold truncate">{title}</h1>
      </div>

      {notice && <p role="status" className="mb-4 text-sm text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">{notice}</p>}
      {!job && !problem && <p className="text-sm text-muted">Loading…</p>}

      {job && (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1.75fr)_minmax(0,1fr)] items-start">
          <div>
            <div className="h-[min(56vh,520px)] rounded-xl overflow-hidden bg-black border border-edge flex items-center justify-center">
              {framing ? (
                <RemotionPreview
                  key={current.index}
                  videoUrl={getApiUrl(current.clip.video_url)}
                  sourceVideoUrl={getApiUrl(current.clip.source_url)}
                  framing={framing}
                  subtitles={framing.subtitles ?? null}
                  durationInSeconds={seconds(current.clip, framing)}
                  autoPlay={played}
                />
              ) : <Loader2 size={22} className="animate-spin text-muted" />}
            </div>
            {current && (
              <div className="flex flex-wrap items-start justify-between gap-4 mt-4">
                <div className="flex-1 min-w-[240px]">
                  <h2 className="ph-mask font-semibold">{current.clip.video_title_for_youtube_short}</h2>
                  {current.clip.trailer_opening && (
                    <p className="ph-mask text-sm text-muted mt-1 line-clamp-2">Opens with “{current.clip.trailer_opening}”</p>
                  )}
                </div>
                <div className="flex gap-2">
                  <button type="button" onClick={download} disabled={progress !== null} className="flex items-center gap-2 px-4 py-2.5 rounded-lg text-sm font-medium border border-edge hover:bg-white/5 disabled:opacity-60">
                    {progress === null ? <Download size={15} /> : <Loader2 size={15} className="animate-spin" />}
                    {progress === null ? 'Download' : `Preparing ${progress}%`}
                  </button>
                  <button type="button" onClick={() => onEdit(current.index)} className="flex items-center gap-2 px-4 py-2.5 rounded-lg text-sm font-medium bg-fg text-[#18181b] hover:bg-white">
                    <Pencil size={15} /> Edit this trailer
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="space-y-2.5">
            {trailers.map(({ clip, index }, k) => (
              <button
                key={index}
                type="button"
                aria-pressed={index === current.index}
                onClick={() => { setChosen(index); setPlayed(true); }}
                className={`w-full text-left flex items-center gap-3 p-2 rounded-xl border transition-colors ${index === current.index ? 'border-fg bg-surface2' : 'border-edge bg-surface hover:border-white/25'}`}
              >
                <span className="relative w-28 shrink-0 aspect-video rounded-md overflow-hidden bg-black">
                  <video src={`${getApiUrl(clip.video_url)}#t=1`} muted playsInline preload="metadata" tabIndex={-1} className="w-full h-full object-cover pointer-events-none" />
                  <span className="absolute right-1 bottom-1 bg-black/80 text-[11px] px-1.5 py-0.5 rounded tabular-nums">{formatJobDuration(seconds(clip, framings[index]))}</span>
                </span>
                <span className="min-w-0">
                  <span className="ph-mask block text-sm font-medium leading-snug line-clamp-2">{clip.video_title_for_youtube_short}</span>
                  <span className="block text-xs text-muted mt-0.5">Trailer {k + 1}</span>
                </span>
              </button>
            ))}
            {Array.from({ length: waiting }, (_, k) => (
              <div key={`waiting-${k}`} className="flex items-center gap-3 p-2 rounded-xl border border-edge bg-surface">
                <span className="w-28 shrink-0 aspect-video rounded-md bg-surface2 flex items-center justify-center"><Loader2 size={16} className="animate-spin text-viral" /></span>
                <span className="text-sm text-muted">Making trailer {trailers.length + k + 1}…</span>
              </div>
            ))}
            {!busy && trailers.length > 0 && (
              <button type="button" onClick={makeAnother} disabled={asking} className="w-full flex items-center justify-center gap-2 py-4 rounded-xl border-2 border-dashed border-edge text-sm font-medium text-muted hover:text-fg hover:border-white/25 disabled:opacity-50">
                {asking ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />} Make another trailer
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
