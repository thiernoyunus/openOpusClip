import { useEffect, useState } from 'react';
import Tip from './Tip';
import { X, Download, Film, FileText, Loader2 } from 'lucide-react';
import { getApiUrl } from '../../config';
import { fmtTime } from './subtitleRules';

const ASPECTS = [
  { value: 'original', label: 'Same as the video' },
  { value: '9:16', label: '9:16 · Reels / Shorts / TikTok' },
  { value: '1:1', label: '1:1 · Square' },
  { value: '4:5', label: '4:5 · Portrait' },
  { value: '16:9', label: '16:9 · Landscape' },
];

// Export: the video with subtitles burned in (its SRT comes with it), or just
// the subtitle files. "Only the marked part" uses the In/Out marks.
export default function ExportPanel({ jobId, style, range, targetLanguage, beforeExport, onClose }) {
  const hasRange = range && (range.start != null || range.end != null);
  const [part, setPart] = useState(hasRange ? 'range' : 'all');
  const [aspect, setAspect] = useState('original');
  const [task, setTask] = useState(null); // {id, status, video_url, srt_url, error}
  const busy = task?.status === 'running';
  // A finished export belongs to the options it was made with.
  const choose = (setter) => (v) => { setter(v); setTask((t) => (t?.status === 'running' ? t : null)); };
  const pickPart = choose(setPart);
  const pickAspect = choose(setAspect);

  const span = part === 'range' && hasRange ? { start: range.start ?? null, end: range.end ?? null } : { start: null, end: null };
  const q = new URLSearchParams();
  if (span.start != null) q.set('start', String(span.start));
  if (span.end != null) q.set('end', String(span.end));
  const fileUrl = (format, original) => {
    const p = new URLSearchParams(q);
    p.set('format', format);
    p.set('original', original);
    return getApiUrl(`/api/translate/${jobId}/download?${p.toString()}`);
  };

  useEffect(() => {
    if (!task?.id || task.status !== 'running') return undefined;
    // Give up after about a minute of failed checks so Export can be tried again.
    let failures = 0;
    // Apply a poll answer only while this same export is still running, so a
    // late reply can't bring back links after the options changed.
    const id = task.id;
    const apply = (patch) => setTask((t) => (t?.id === id && t.status === 'running' ? { ...t, ...patch } : t));
    const fail = (error) => apply({ status: 'error', error });
    const iv = setInterval(async () => {
      try {
        const res = await fetch(getApiUrl(`/api/translate/${jobId}/export/${task.id}`));
        if (res.status === 404) {
          fail('This export was lost (the app may have restarted). Please export again.');
          return;
        }
        if (!res.ok) throw new Error(`status ${res.status}`);
        const data = await res.json();
        failures = 0;
        apply(data);
      } catch {
        failures += 1;
        if (failures >= 40) fail('Lost contact with the app while exporting. Please export again.');
      }
    }, 1500);
    return () => clearInterval(iv);
  }, [task, jobId]);

  const exportVideo = async () => {
    setTask({ status: 'running' });
    try {
      if (!(await beforeExport())) throw new Error('Your latest changes could not be saved, so the export was not started.');
      const res = await fetch(getApiUrl(`/api/translate/${jobId}/export`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ style, aspect, ...span }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `Export failed (${res.status})`);
      const { task_id: id } = await res.json();
      setTask({ id, status: 'running' });
    } catch (e) {
      setTask({ status: 'error', error: e.message });
    }
  };

  const fileLink = (label, format, original) => (
    <a
      href={fileUrl(format, original)}
      onClick={async (e) => {
        // Save first so the file has the latest edits, then download.
        e.preventDefault();
        if (!(await beforeExport())) {
          setTask({ status: 'error', error: 'Your latest changes could not be saved. Try again in a moment.' });
          return;
        }
        window.location.href = fileUrl(format, original);
      }}
      className="flex items-center gap-2 px-3 py-2 rounded-lg border border-edge hover:bg-white/5 text-sm text-fg"
    >
      <FileText size={15} className="text-muted" /> {label}
    </a>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4" onClick={onClose}>
      <div className="bg-surface border border-edge rounded-xl w-full max-w-lg shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between p-5 pb-3">
          <h2 className="text-base font-medium text-fg">Export</h2>
          <button onClick={onClose} aria-label="Close" className="text-muted hover:text-fg"><X size={18} /></button>
        </div>
        <div className="px-5 pb-5 space-y-5">
          <div>
            <span className="block text-xs font-medium text-zinc-400 mb-2">What to export</span>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" disabled={busy} onClick={() => pickPart('all')} className={`px-3 py-2 rounded-lg border text-sm disabled:opacity-40 ${part === 'all' ? 'border-fg text-fg' : 'border-edge text-muted hover:text-fg'}`}>
                Whole video
              </button>
              <Tip text={hasRange ? 'Only the part between your start and end marks' : 'To export just a part, use “Set start” and “Set end” under the video first'}>
              <button
                type="button"
                disabled={!hasRange || busy}
                onClick={() => pickPart('range')}
                className={`px-3 py-2 rounded-lg border text-sm disabled:opacity-40 ${part === 'range' ? 'border-fg text-fg' : 'border-edge text-muted hover:text-fg'}`}
              >
                {hasRange ? `Marked part ${fmtTime(range.start ?? 0, false)} to ${range.end != null ? fmtTime(range.end, false) : 'end'}` : 'Marked part'}
              </button>
              </Tip>
            </div>
          </div>

          <div className="border border-edge rounded-lg p-4">
            <div className="flex items-center gap-2 text-sm text-fg mb-3"><Film size={15} /> Video with subtitles</div>
            <select value={aspect} disabled={busy} onChange={(e) => pickAspect(e.target.value)} className="input-field cursor-pointer disabled:opacity-60">
              {ASPECTS.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
            </select>
            <p className="text-[11px] text-muted mt-2">
              Other shapes keep the whole picture on a blurred fill, so nothing of the speaker is cut off. The SRT file comes with it.
            </p>
            {task?.status === 'done' ? (
              <div className="grid grid-cols-2 gap-2 mt-3">
                <a href={getApiUrl(task.video_url)} download className="flex items-center justify-center gap-2 py-2.5 rounded-lg bg-fg text-[#18181b] text-sm font-medium">
                  <Download size={15} /> Video (MP4)
                </a>
                <a href={getApiUrl(task.srt_url)} download className="flex items-center justify-center gap-2 py-2.5 rounded-lg border border-edge text-sm text-fg hover:bg-white/5">
                  <Download size={15} /> Subtitles (SRT)
                </a>
              </div>
            ) : (
              busy ? <ExportProgress task={task} /> : (
                <button
                  type="button"
                  onClick={exportVideo}
                  className="w-full mt-3 py-2.5 rounded-lg bg-fg text-[#18181b] font-medium text-sm hover:bg-white flex items-center justify-center gap-2"
                >
                  <Film size={15} /> Export video
                </button>
              )
            )}
            {task?.status === 'error' && <p className="text-xs text-red-400 mt-2 break-words">{task.error}</p>}
          </div>

          <div className="border border-edge rounded-lg p-4">
            <div className="flex items-center gap-2 text-sm text-fg mb-3"><FileText size={15} /> Subtitle files only</div>
            <div className="grid grid-cols-2 gap-2">
              {fileLink(`SRT · ${targetLanguage || 'translation'}`, 'srt', '0')}
              {fileLink('SRT · original language', 'srt', 'only')}
              {fileLink('SRT · both (bilingual)', 'srt', '1')}
              {fileLink('VTT · for the web', 'vtt', '0')}
            </div>
            <p className="text-[11px] text-muted mt-2">SRT opens in CapCut, Premiere, YouTube and most editors.</p>
          </div>
        </div>
      </div>
    </div>
  );
}

function fmtLeft(sec) {
  if (sec < 60) return `about ${Math.max(5, Math.round(sec / 5) * 5)} seconds left`;
  const m = Math.round(sec / 60);
  return m < 60 ? `about ${m} minute${m === 1 ? '' : 's'} left` : `about ${Math.floor(m / 60)} h ${m % 60} min left`;
}

function ExportProgress({ task }) {
  // Mounted when the export starts, so counting seconds here gives the time spent.
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const iv = setInterval(() => setElapsed((n) => n + 1), 1000);
    return () => clearInterval(iv);
  }, []);
  const pct = Math.round((task.progress || 0) * 100);
  const el = elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed / 60)}m ${String(elapsed % 60).padStart(2, '0')}s`;
  const note = !task.id ? 'Saving your changes…'
    : task.progress == null ? 'Getting the video ready…'
    : task.progress >= 0.99 ? 'Finishing up…'
    : task.eta_seconds != null ? fmtLeft(task.eta_seconds) : 'Working out the time left…';
  return (
    <div className="mt-3" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <div className="flex items-center justify-between text-sm text-fg mb-1.5">
        <span className="flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Exporting video</span>
        <span className="font-mono">{pct}%</span>
      </div>
      <div className="h-2 rounded-full bg-white/10 overflow-hidden">
        <div className="h-full bg-fg rounded-full transition-[width] duration-700 ease-out" style={{ width: `${pct}%` }} />
      </div>
      <div className="flex items-center justify-between text-[11px] text-muted mt-1.5">
        <span>{note}</span>
        <span>{el} so far</span>
      </div>
    </div>
  );
}
