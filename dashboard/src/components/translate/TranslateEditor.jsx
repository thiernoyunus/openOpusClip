import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft, Play, Pause, Download, Scissors, Merge, Trash2, Plus, Sparkles, Minimize2,
  Undo2, Redo2, Search, ZoomIn, ZoomOut, Flag, AlertTriangle, Check, Loader2,
} from 'lucide-react';
import Tip from './Tip';
import { getApiUrl } from '../../config';
import { aiHeaders } from '../../lib/aiSettings';
import { isRtl } from '../../lib/translateLanguages';
import SubtitleTimeline from './SubtitleTimeline';
import { createClock, cueAt, useActiveCue, useClockTime } from './playClock';
import ExportPanel from './ExportPanel';
import { SUBTITLE_PRESETS, lineStyle, fontPxFor } from './subtitleStyles';
import {
  RULES, cps, issues, wrap, splitCue, mergeCues, newUid, fmtTime, parseTime, plain, findPattern, replaceText,
} from './subtitleRules';

const HISTORY_MAX = 100;

// Rule checks per subtitle, remembered: subtitles are never changed in place.
const issueCache = new WeakMap();
const issuesOf = (c) => {
  let out = issueCache.get(c);
  if (!out) issueCache.set(c, out = issues(c));
  return out;
};

const withUids = (cues) => cues.map((c) => ({ ...c, uid: c.uid || newUid() }));
const stripUids = (cues) => cues.map(({ uid, ...c }) => c); // eslint-disable-line no-unused-vars

// One editable time box (start or end of a subtitle).
function TimeBox({ value, onCommit }) {
  const [draft, setDraft] = useState(null);
  const cancelled = useRef(false);
  return (
    <input
      value={draft ?? fmtTime(value)}
      onChange={(e) => setDraft(e.target.value)}
      onFocus={(e) => e.target.select()}
      onBlur={() => {
        const t = parseTime(draft);
        if (!cancelled.current && draft != null && t != null) onCommit(t);
        cancelled.current = false;
        setDraft(null);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') { cancelled.current = true; e.currentTarget.blur(); }
      }}
      className="w-[84px] bg-transparent border border-transparent hover:border-edge focus:border-sky-400 rounded px-1 py-0.5 text-[11px] font-mono text-muted focus:text-fg outline-none"
    />
  );
}

function ClockTime({ clock }) {
  return fmtTime(useClockTime(clock));
}

// One subtitle in the list. Memoized: a project can have over a thousand, and
// an edit or a new selection changes only one or two of them.
const SubtitleRow = memo(function SubtitleRow({ c, i, active, current, editing, busy, srcRtl, tgtRtl, actions }) {
  const probs = issuesOf(c);
  const lines = String(c.text || '').split('\n');
  const speed = cps(c);
  return (
    <div
      data-row={i}
      onClick={() => actions.current.select(i, c)}
      className={`px-3 py-2.5 border-b border-edge/60 cursor-pointer ${active ? 'bg-white/[0.06]' : 'hover:bg-white/[0.03]'} ${current ? 'border-l-2 border-l-sky-400' : 'border-l-2 border-l-transparent'}`}
    >
      <div className="flex items-center gap-1 text-[11px] text-muted">
        <span className="w-7 text-zinc-500">{i + 1}</span>
        <TimeBox value={c.start} onCommit={(t) => actions.current.setTime(i, 'start', t)} />
        <span>→</span>
        <TimeBox value={c.end} onCommit={(t) => actions.current.setTime(i, 'end', t)} />
        <div className="flex-1" />
        <Tip text="Reading speed, characters per second (20 or less is comfortable)"><span className={`cursor-help ${speed > RULES.maxCps ? 'text-amber-400' : ''}`}>{Math.round(speed)} cps</span></Tip>
        {probs.length > 0 && <Tip text={probs.join(', ')}><span className="ml-1 inline-flex cursor-help"><AlertTriangle size={12} className="text-amber-400" /></span></Tip>}
      </div>
      {c.source && <div dir={srcRtl ? 'rtl' : 'auto'} className="mt-1 text-xs text-zinc-500 leading-relaxed">{c.source}</div>}
      {editing ? (
        <textarea
          autoFocus
          maxLength={1000}
          dir={tgtRtl ? 'rtl' : 'auto'}
          defaultValue={c.text}
          rows={Math.max(2, lines.length)}
          onBlur={(e) => {
            // A long typed line gets broken like broadcast subtitles;
            // lines you broke yourself are kept.
            let text = e.target.value;
            if (text.split('\n').some((l) => l.length > RULES.maxLine)) text = wrap(text);
            if (text !== c.text) actions.current.updateCue(i, { text });
            actions.current.setEditing(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { e.currentTarget.value = c.text; e.currentTarget.blur(); }
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.blur();
          }}
          className="mt-1 w-full bg-surface border border-sky-400/60 rounded-md px-2 py-1.5 text-sm leading-snug outline-none resize-none"
        />
      ) : (
        <div
          dir={tgtRtl ? 'rtl' : 'auto'}
          onDoubleClick={() => actions.current.setEditing(i)}
          onClick={() => { if (active) actions.current.setEditing(i); }}
          className={`mt-1 text-sm leading-snug whitespace-pre-wrap rounded-md px-2 py-1.5 border ${active ? 'border-edge bg-surface' : 'border-transparent'} ${plain(c.text) ? '' : 'text-zinc-600 italic'}`}
        >
          {plain(c.text) ? c.text : 'No translation, click to write one'}
        </div>
      )}
      {active && (
        <div className="mt-1.5 flex items-center gap-0.5 text-muted">
          <span className="text-[10px] mr-auto">{lines.map((l) => l.length).join(' · ')} chars{probs.length ? ` · ${probs.join(', ')}` : ''}</span>
          <IconBtn title="Translate again" tip="Translate again: ask the AI for a fresh translation of this line" busy={busy} onClick={() => actions.current.askAi(i, '')}><Sparkles size={14} /></IconBtn>
          <IconBtn title="Make it shorter" tip="Make it shorter: the AI rewrites it with fewer words, same meaning" busy={busy} onClick={() => actions.current.askAi(i, 'Make it noticeably shorter so it is easy to read, keep the meaning.')}><Minimize2 size={14} /></IconBtn>
          <IconBtn title="Re-break the lines" tip="Re-break the lines: split the text into two even lines" onClick={() => actions.current.updateCue(i, { text: wrap(c.text) })}><span className="text-[10px] font-semibold">¶</span></IconBtn>
          <IconBtn title="Split at the playhead" tip="Split in two where the playhead is" onClick={() => actions.current.split(i)}><Scissors size={14} /></IconBtn>
          <IconBtn title="Merge with the next one" tip="Join with the next subtitle" onClick={() => actions.current.merge(i)}><Merge size={14} /></IconBtn>
          <IconBtn title="Add a subtitle after this one" tip="Add a new empty subtitle after this one" onClick={() => actions.current.addAfter(i)}><Plus size={14} /></IconBtn>
          <IconBtn title="Delete" tip="Delete this subtitle" onClick={() => actions.current.remove(i)}><Trash2 size={14} /></IconBtn>
        </div>
      )}
    </div>
  );
});

// The subtitle editor for a translated lecture: video with a live subtitle
// preview, the list of subtitles (original + translation side by side), and a
// timeline to move and stretch them. Saves on its own as you go.
export default function TranslateEditor({ jobId, onClose }) {
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [cues, setCues] = useState([]);
  const [style, setStyle] = useState({ preset: 'netflix', size: 1, position: 'bottom', show_source: false });
  const [range, setRange] = useState({ start: null, end: null });
  const [selected, setSelected] = useState(0);
  const [editing, setEditing] = useState(null);
  const [clock] = useState(createClock);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [zoom, setZoom] = useState(60);
  const [tab, setTab] = useState('subtitles');
  const [saveState, setSaveState] = useState('saved');
  const [showExport, setShowExport] = useState(false);
  const [aiBusy, setAiBusy] = useState(null);
  const [aiError, setAiError] = useState(null);
  const [find, setFind] = useState('');
  const [replace, setReplace] = useState('');
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [stage, setStage] = useState({ w: 0, h: 0 });
  const [natural, setNatural] = useState({ w: 16, h: 9 });

  const videoRef = useRef(null);
  const frameRef = useRef(null);
  const listRef = useRef(null);
  const past = useRef([]);
  const future = useRef([]);
  const saveTimer = useRef(null);
  const dirty = useRef(false);
  const latest = useRef({ cues, style, range });
  useEffect(() => { latest.current = { cues, style, range }; });
  const [hist, setHist] = useState({ past: 0, future: 0 });
  const syncHist = () => setHist({ past: past.current.length, future: future.current.length });

  // Load
  useEffect(() => {
    let cancelled = false;
    fetch(getApiUrl(`/api/translate/${jobId}`))
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Could not load this translation (${r.status})`))))
      .then((d) => {
        if (cancelled) return;
        setData(d);
        setCues(withUids(d.cues || []));
        if (d.style) setStyle((s) => ({ ...s, ...d.style }));
        if (d.range) setRange(d.range);
        setDuration(d.duration || 0);
      })
      .catch((e) => !cancelled && setLoadError(e.message));
    return () => { cancelled = true; };
  }, [jobId]);

  // Save (debounced). Only one PUT runs at a time; waiting callers (Back,
  // Export) get the running save and any follow-up it needs.
  const inflight = useRef(null);
  const saveNow = useCallback(async () => {
    clearTimeout(saveTimer.current);
    while (inflight.current) await inflight.current;
    // Loops when an edit lands while saving, so the latest edit is on disk.
    while (dirty.current) {
      dirty.current = false;
      setSaveState('saving');
      let failed = false;
      const run = (async () => {
        try {
          const { cues: c, style: s, range: r } = latest.current;
          const res = await fetch(getApiUrl(`/api/translate/${jobId}`), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cues: stripUids(c), style: s, range: r }),
          });
          if (!res.ok) throw new Error();
          setSaveState(dirty.current ? 'pending' : 'saved');
        } catch {
          failed = true;
          dirty.current = true;
          setSaveState('error');
        }
      })();
      inflight.current = run;
      try { await run; } finally { inflight.current = null; }
      if (failed) return false;
    }
    return true;
  }, [jobId]);
  // Back / Export wait for the save. If it fails, stay so nothing is lost
  // unless the person chooses to leave anyway.
  const saveOrAsk = useCallback(async () => {
    if (await saveNow()) return true;
    if (!window.confirm('Your latest changes could not be saved. Leave without them?')) return false;
    dirty.current = false; // or the beforeunload check below keeps the page open
    return true;
  }, [saveNow]);
  const scheduleSave = useCallback(() => {
    dirty.current = true;
    setSaveState('pending');
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(saveNow, 900);
  }, [saveNow]);
  useEffect(() => () => { clearTimeout(saveTimer.current); }, []);
  useEffect(() => {
    const warn = (e) => {
      if (dirty.current || inflight.current) { saveNow(); e.preventDefault(); e.returnValue = ''; }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [saveNow]);

  // Edits. `commit` records an undo step; live drags call setCues directly.
  const commit = useCallback((next, snapshotFrom) => {
    past.current = [...past.current.slice(-HISTORY_MAX + 1), snapshotFrom ?? latest.current.cues];
    future.current = [];
    latest.current = { ...latest.current, cues: next };
    setCues(next);
    syncHist();
    scheduleSave();
  }, [scheduleSave]);
  const dragStart = useRef(null);
  const updateCue = (i, patch, record = true) => {
    const next = latest.current.cues.map((c, k) => (k === i ? { ...c, ...patch } : c));
    if (record) commit(next);
    else {
      if (!dragStart.current) dragStart.current = latest.current.cues;
      latest.current = { ...latest.current, cues: next };
      setCues(next);
    }
  };
  const endDrag = () => {
    if (dragStart.current) {
      commit(latest.current.cues, dragStart.current);
      dragStart.current = null;
    }
  };
  const undo = () => {
    const prev = past.current.pop();
    if (!prev) return;
    future.current.push(latest.current.cues);
    latest.current = { ...latest.current, cues: prev };
    setCues(prev);
    syncHist();
    scheduleSave();
  };
  const redo = () => {
    const next = future.current.pop();
    if (!next) return;
    past.current.push(latest.current.cues);
    latest.current = { ...latest.current, cues: next };
    setCues(next);
    syncHist();
    scheduleSave();
  };
  const changeStyle = (patch) => {
    const next = { ...latest.current.style, ...patch };
    latest.current = { ...latest.current, style: next };
    setStyle(next);
    scheduleSave();
  };
  const changeRange = (patch) => {
    const next = { ...latest.current.range, ...patch };
    latest.current = { ...latest.current, range: next };
    setRange(next);
    scheduleSave();
  };

  // Playback
  const seek = (t) => {
    const v = videoRef.current;
    if (v) v.currentTime = Math.max(0, Math.min(duration || t, t));
    clock.set(t);
  };
  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) v.play(); else v.pause();
  };
  useEffect(() => {
    let raf;
    const tick = () => {
      const v = videoRef.current;
      if (v && !v.paused) clock.set(v.currentTime);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [clock]);

  const activeIndex = useActiveCue(clock, cues);
  // While playing, the subtitle on screen is the selected one.
  const sel = playing && activeIndex >= 0 ? activeIndex : selected;
  useEffect(() => {
    const row = listRef.current?.querySelector(`[data-row="${sel}"]`);
    row?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  // Size the picture to fit its area, so the subtitle preview sits on the
  // picture itself (not on black bars) and scales with it.
  useEffect(() => {
    const el = frameRef.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [data]);

  // Keyboard: space = play/pause, Cmd/Ctrl+Z = undo, Shift for redo.
  useEffect(() => {
    const onKey = (e) => {
      const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !typing) {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
      } else if (e.code === 'Space' && !typing) {
        e.preventDefault();
        togglePlay();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Subtitle actions
  const split = (i) => {
    const c = cues[i];
    const currentTime = clock.get();
    const at = currentTime > c.start + 0.2 && currentTime < c.end - 0.2 ? currentTime : (c.start + c.end) / 2;
    const parts = splitCue(c, at);
    if (!parts) return;
    const [a, b] = parts;
    commit([...cues.slice(0, i), a, b, ...cues.slice(i + 1)]);
  };
  const merge = (i) => {
    if (i >= cues.length - 1) return;
    commit([...cues.slice(0, i), mergeCues(cues[i], cues[i + 1]), ...cues.slice(i + 2)]);
  };
  const remove = (i) => {
    commit(cues.filter((_, k) => k !== i));
    setSelected(Math.max(0, Math.min(i, cues.length - 2)));
  };
  const addAfter = (i) => {
    const prevEnd = i >= 0 ? cues[i].end : 0;
    const nextStart = i + 1 < cues.length ? cues[i + 1].start : (duration || prevEnd + 3);
    const start = Math.max(prevEnd + RULES.minGap, i >= 0 ? prevEnd + RULES.minGap : clock.get());
    const end = Math.min(nextStart - RULES.minGap, start + 2);
    if (end - start < 0.3) return;
    const cue = { uid: newUid(), start: +start.toFixed(3), end: +end.toFixed(3), source: '', text: '' };
    commit([...cues.slice(0, i + 1), cue, ...cues.slice(i + 1)]);
    setSelected(i + 1);
    setEditing(i + 1);
  };
  const setTime = (i, key, t) => {
    const c = cues[i];
    if (!Number.isFinite(t) || t < 0) return;
    if (key === 'start' && t >= c.end) return;
    if (key === 'end' && t <= c.start) return;
    const moved = { ...c, [key]: +t.toFixed(3) };
    // A typed time can move a subtitle past its neighbours.
    const next = cues.map((x, k) => (k === i ? moved : x)).sort((a, b) => a.start - b.start);
    commit(next);
    setSelected(next.indexOf(moved));
  };
  const askAi = async (i, instruction) => {
    const asked = cues[i];
    const uid = asked?.uid;
    setAiBusy(i);
    setAiError(null);
    try {
      const res = await fetch(getApiUrl(`/api/translate/${jobId}/retranslate`), {
        method: 'POST',
        headers: { ...aiHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ index: i, instruction, cues: stripUids(cues) }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.detail || `Failed (${res.status})`);
      // Apply to the same subtitle even if lines were added or removed meanwhile.
      // Skip the answer if that line was edited, split or merged meanwhile.
      const now = latest.current.cues.findIndex((c) => c.uid === uid);
      const cur = latest.current.cues[now];
      const unchanged = cur && cur.text === asked.text && cur.source === asked.source
        && cur.start === asked.start && cur.end === asked.end;
      if (body.text && unchanged) updateCue(now, { text: body.text });
      else if (body.text) setAiError('That line changed while the AI was working, so its answer was not applied.');
    } catch (e) {
      setAiError(e.message);
    } finally {
      setAiBusy(null);
    }
  };
  const replaceAll = () => {
    if (!find) return;
    commit(cues.map((c) => {
      const text = replaceText(c.text, find, replace);
      return text === c.text ? c : { ...c, text };
    }));
  };

  const problemCount = useMemo(() => cues.filter((c) => issuesOf(c).length).length, [cues]);
  const findRe = useMemo(() => (find ? findPattern(find) : null), [find]);
  const findCount = useMemo(() => (findRe ? cues.filter((c) => findRe.test(c.text)).length : 0), [cues, findRe]);
  const rows = useMemo(() => cues.map((c, i) => ({ c, i })).filter(({ c }) => !onlyProblems || issuesOf(c).length)
    .filter(({ c }) => !findRe || findRe.test(c.text) || findRe.test(c.source || '')), [cues, onlyProblems, findRe]);

  // The latest handlers behind one stable object, so an unchanged row can skip
  // re-rendering.
  const actions = useRef({});
  useLayoutEffect(() => {
    actions.current = {
      setEditing: (i) => setEditing(i),
      select: (i, c) => { setSelected(i); if (!playing) seek(c.start + 0.001); },
      setTime, updateCue, askAi, split, merge, addAfter, remove,
    };
  });

  if (loadError) {
    return (
      <div className="h-screen flex flex-col items-center justify-center gap-4 bg-background text-fg">
        <p className="text-sm text-red-400">{loadError}</p>
        <button onClick={onClose} className="text-sm text-muted hover:text-fg">Back</button>
      </div>
    );
  }
  if (!data) {
    return <div className="h-screen flex items-center justify-center bg-background text-muted text-sm"><Loader2 className="animate-spin mr-2" size={16} /> Loading subtitles…</div>;
  }

  const srcRtl = isRtl(data.source_language);
  const tgtRtl = isRtl(data.target_language);
  const shown = activeIndex >= 0 ? cues[activeIndex] : null;
  const scale = Math.min(stage.w / natural.w, stage.h / natural.h) || 0;
  const box = { w: Math.floor(natural.w * scale), h: Math.floor(natural.h * scale) };
  const fontPx = fontPxFor(box.w, box.h, style.size);

  return (
    <div className="h-screen flex flex-col bg-background text-fg overflow-hidden">
      {/* Top bar */}
      <div className="h-12 shrink-0 border-b border-edge flex items-center gap-3 px-3">
        <button onClick={async () => { if (await saveOrAsk()) onClose(); }} className="p-1.5 rounded-lg hover:bg-white/5 text-muted hover:text-fg" aria-label="Back"><ArrowLeft size={18} /></button>
        <div className="min-w-0">
          <div className="ph-mask text-sm truncate">{data.title || 'Translation'}</div>
          <div className="text-[11px] text-muted">{data.source_language && data.source_language !== 'auto' ? `${data.source_language} → ` : ''}{data.target_language} · {cues.length} subtitles</div>
        </div>
        <div className="flex-1" />
        <Tip text="Undo (Ctrl/Cmd+Z)" side="bottom"><span className="inline-flex"><button onClick={undo} disabled={!hist.past} aria-label="Undo" className="p-1.5 rounded-lg hover:bg-white/5 text-muted hover:text-fg disabled:opacity-30 disabled:pointer-events-none"><Undo2 size={16} /></button></span></Tip>
        <Tip text="Redo (Shift+Ctrl/Cmd+Z)" side="bottom"><span className="inline-flex"><button onClick={redo} disabled={!hist.future} aria-label="Redo" className="p-1.5 rounded-lg hover:bg-white/5 text-muted hover:text-fg disabled:opacity-30 disabled:pointer-events-none"><Redo2 size={16} /></button></span></Tip>
        <span className="text-[11px] text-muted w-16 text-right">
          {saveState === 'saved' ? <span className="inline-flex items-center gap-1"><Check size={12} /> Saved</span> : saveState === 'error' ? <span className="text-red-400">Not saved</span> : 'Saving…'}
        </span>
        <button onClick={async () => { if (await saveNow()) setShowExport(true); }} className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-fg text-[#18181b] text-sm font-medium hover:bg-white">
          <Download size={15} /> Export
        </button>
      </div>

      <div className="flex-1 min-h-0 flex">
        {/* Video + preview */}
        <div className="flex-1 min-w-0 flex flex-col">
          <div ref={frameRef} className="flex-1 min-h-0 flex items-center justify-center bg-canvas m-4">
            <div className="relative" style={{ width: box.w, height: box.h }}>
              <video
                ref={videoRef}
                src={getApiUrl(data.video_url)}
                className="w-full h-full object-contain bg-black"
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  setDuration(v.duration || data.duration || 0);
                  if (v.videoWidth) setNatural({ w: v.videoWidth, h: v.videoHeight });
                }}
                onPlay={() => setPlaying(true)}
                onPause={(e) => {
                  setPlaying(false);
                  const i = cueAt(latest.current.cues, e.currentTarget.currentTime);
                  if (i >= 0) setSelected(i);
                }}
                onSeeked={(e) => clock.set(e.currentTarget.currentTime)}
                onClick={togglePlay}
                playsInline
              />
              {shown && plain(shown.text) && (
                <div
                  className={`absolute inset-x-[8%] flex flex-col items-center text-center pointer-events-none ${style.position === 'top' ? 'top-[6%]' : style.position === 'middle' ? 'top-1/2 -translate-y-1/2' : 'bottom-[6%]'}`}
                >
                  {style.show_source && shown.source && (
                    <span dir={srcRtl ? 'rtl' : 'auto'} style={{ ...lineStyle(style.preset, fontPx * 0.8), color: '#e0e0e0' }} className="mb-[0.2em]">{shown.source}</span>
                  )}
                  <span dir={tgtRtl ? 'rtl' : 'auto'} style={lineStyle(style.preset, fontPx)}>{shown.text}</span>
                </div>
              )}
            </div>
          </div>

          {/* Transport */}
          <div className="h-10 shrink-0 border-t border-edge flex items-center gap-3 px-3 text-xs">
            <button onClick={togglePlay} className="p-1.5 rounded-lg hover:bg-white/5" aria-label={playing ? 'Pause' : 'Play'}>{playing ? <Pause size={16} /> : <Play size={16} />}</button>
            <span className="font-mono text-muted"><ClockTime clock={clock} /> / {fmtTime(duration, false)}</span>
            <div className="flex-1" />
            <Tip text="Export just a part of the video: move the playhead and set where the part starts and ends. It shows as a band on the timeline, and Export offers it as “Marked part”.">
              <span className="text-muted cursor-help">Export a part:</span>
            </Tip>
            <Tip text="The marked part starts at the playhead">
              <button onClick={() => changeRange({ start: +clock.get().toFixed(3) })} className="flex items-center gap-1 px-2 py-1 rounded border border-edge hover:bg-white/5"><Flag size={12} /> {range.start != null ? `Start ${fmtTime(range.start, false)}` : 'Set start'}</button>
            </Tip>
            <Tip text="The marked part ends at the playhead">
              <button onClick={() => changeRange({ end: +clock.get().toFixed(3) })} className="flex items-center gap-1 px-2 py-1 rounded border border-edge hover:bg-white/5"><Flag size={12} /> {range.end != null ? `End ${fmtTime(range.end, false)}` : 'Set end'}</button>
            </Tip>
            {(range.start != null || range.end != null) && (
              <Tip text="Remove the marks and go back to exporting the whole video">
                <button onClick={() => changeRange({ start: null, end: null })} className="text-muted hover:text-fg">Clear</button>
              </Tip>
            )}
            <div className="w-px h-5 bg-edge mx-1" />
            <Tip text="Zoom out on the timeline"><button onClick={() => setZoom((z) => Math.max(8, z / 1.5))} className="p-1 rounded hover:bg-white/5 text-muted" aria-label="Zoom out"><ZoomOut size={15} /></button></Tip>
            <Tip text="Zoom in on the timeline"><button onClick={() => setZoom((z) => Math.min(400, z * 1.5))} className="p-1 rounded hover:bg-white/5 text-muted" aria-label="Zoom in"><ZoomIn size={15} /></button></Tip>
          </div>

          <SubtitleTimeline
            cues={cues}
            duration={duration}
            clock={clock}
            selected={sel}
            zoom={zoom}
            range={range}
            playing={playing}
            onSeek={seek}
            onSelect={setSelected}
            onChange={(i, patch) => updateCue(i, patch, false)}
            onCommit={endDrag}
          />
        </div>

        {/* Side panel */}
        <div className="w-[420px] shrink-0 border-l border-edge flex flex-col min-h-0">
          <div className="flex border-b border-edge text-sm">
            {[['subtitles', 'Subtitles'], ['style', 'Style']].map(([k, label]) => (
              <button key={k} onClick={() => setTab(k)} className={`flex-1 py-2.5 ${tab === k ? 'text-fg border-b-2 border-fg' : 'text-muted hover:text-fg'}`}>{label}</button>
            ))}
          </div>

          {tab === 'subtitles' ? (
            <>
              <div className="p-3 border-b border-edge space-y-2">
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
                    <input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Find" className="w-full bg-surface border border-edge rounded-lg pl-8 pr-2 py-1.5 text-xs outline-none focus:border-sky-400" />
                  </div>
                  <input value={replace} onChange={(e) => setReplace(e.target.value)} placeholder="Replace with" className="flex-1 bg-surface border border-edge rounded-lg px-2 py-1.5 text-xs outline-none focus:border-sky-400" />
                  <button onClick={replaceAll} disabled={!find || !findCount} className="px-2 py-1.5 rounded-lg border border-edge text-xs hover:bg-white/5 disabled:opacity-40">All{findCount ? ` (${findCount})` : ''}</button>
                </div>
                <label className="flex items-center gap-2 text-[11px] text-muted cursor-pointer select-none">
                  <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} className="accent-amber-400" />
                  Only show subtitles that break the rules ({problemCount})
                </label>
                {aiError && <p className="text-[11px] text-red-400">{aiError}</p>}
              </div>
              {/* contain: strict keeps a moving playhead from making the browser re-check every row here. */}
              <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto custom-scrollbar [contain:strict]">
                {rows.map(({ c, i }) => (
                  <SubtitleRow
                    key={c.uid}
                    c={c}
                    i={i}
                    active={i === sel}
                    current={i === activeIndex}
                    editing={editing === i}
                    busy={aiBusy === i}
                    srcRtl={srcRtl}
                    tgtRtl={tgtRtl}
                    actions={actions}
                  />
                ))}
                {cues.length === 0 && (
                  <button onClick={() => addAfter(-1)} className="m-3 text-sm text-muted hover:text-fg flex items-center gap-2"><Plus size={14} /> Add a subtitle</button>
                )}
              </div>
            </>
          ) : (
            <div className="p-4 space-y-5 overflow-y-auto custom-scrollbar">
              <div>
                <span className="block text-xs font-medium text-zinc-400 mb-2">Look</span>
                <div className="grid grid-cols-2 gap-2">
                  {SUBTITLE_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      onClick={() => changeStyle({ preset: p.id })}
                      className={`rounded-lg border p-2 text-left ${style.preset === p.id ? 'border-fg' : 'border-edge hover:border-white/30'}`}
                    >
                      <div className="h-14 rounded bg-gradient-to-br from-zinc-600 to-zinc-800 flex items-end justify-center pb-2">
                        <span style={lineStyle(p.id, 13)}>Subtitle text</span>
                      </div>
                      <div className="text-xs text-fg mt-1.5">{p.name}</div>
                      <div className="text-[10px] text-muted">{p.help}</div>
                    </button>
                  ))}
                </div>
              </div>
              <label className="block">
                <span className="block text-xs font-medium text-zinc-400 mb-2">Size</span>
                <input type="range" min="0.6" max="1.6" step="0.05" value={style.size} onChange={(e) => changeStyle({ size: Number(e.target.value) })} className="w-full accent-white" />
              </label>
              <div>
                <span className="block text-xs font-medium text-zinc-400 mb-2">Position</span>
                <div className="grid grid-cols-3 gap-2">
                  {['bottom', 'middle', 'top'].map((p) => (
                    <button key={p} onClick={() => changeStyle({ position: p })} className={`py-1.5 rounded-lg border text-xs capitalize ${style.position === p ? 'border-fg text-fg' : 'border-edge text-muted hover:text-fg'}`}>{p}</button>
                  ))}
                </div>
                <p className="text-[11px] text-muted mt-2">Broadcasters keep subtitles at the bottom and move them to the top only when they would cover text on screen.</p>
              </div>
              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input type="checkbox" checked={!!style.show_source} onChange={(e) => changeStyle({ show_source: e.target.checked })} className="mt-0.5 accent-white" />
                <span>
                  <span className="block text-xs text-fg">Show the original above the translation</span>
                  <span className="block text-[11px] text-muted mt-0.5">Bilingual subtitles, e.g. the Arabic and the English together.</span>
                </span>
              </label>
              <div className="text-[11px] text-muted border-t border-edge pt-4 leading-relaxed">
                The subtitles follow broadcast rules: at most two lines of {RULES.maxLine} characters, on screen
                between {RULES.minDuration.toFixed(2)} and {RULES.maxDuration} seconds, and no faster than {RULES.maxCps} characters a second.
                Lines that break a rule are marked in amber.
              </div>
            </div>
          )}
        </div>
      </div>

      {showExport && (
        <ExportPanel
          jobId={jobId}
          style={style}
          range={range}
          targetLanguage={data.target_language}
          beforeExport={saveNow}
          onClose={() => setShowExport(false)}
        />
      )}
    </div>
  );
}

function IconBtn({ title, tip, onClick, busy, children }) {
  return (
    <Tip text={tip || title}>
      <button
        type="button"
        aria-label={title}
        disabled={busy}
        onClick={(e) => { e.stopPropagation(); onClick(); }}
        className="p-1.5 rounded hover:bg-white/10 hover:text-fg disabled:opacity-50"
      >
        {busy ? <Loader2 size={14} className="animate-spin" /> : children}
      </button>
    </Tip>
  );
}
